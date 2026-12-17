import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { requireChargePoint, requireChargePointRef } from '../../lib/chargePointRef';
import { forbidden, notFound } from '../../lib/errors';
import { env } from '../../config/env';
import { ChargePoint } from '../../models/ChargePoint';
import { MeterValue } from '../../models/MeterValue';
import { OcpiLocation } from '../../models/OcpiLocation';
import { OcpiSession } from '../../models/OcpiSession';
import { Transaction } from '../../models/Transaction';
import { CHARGER_MN_CODE, ocpiDriverTxId } from '../../services/ocpi.service';
import { TRANSACTION_STATUSES } from '../../models/enums';
import { connectionManager } from '../../ocpp/manager';
import { closeFromLastMeter } from '../../services/transaction.service';
import { refundTransaction } from '../../services/refund.service';
import { issueEBarimtForPartnerSession, issueEBarimtForTransaction } from '../../services/ebarimt.service';
import { store } from '../../driver/store';
import { operatorStationFault } from '../../driver/station-faults';
import {
  asyncHandler,
  paginate,
  paginationSchema,
  requireAdmin,
  requireAuth,
  requireOperator,
  validate,
} from '../middleware';

export const transactionsRouter = Router();
transactionsRouter.use(requireAuth);

/** What the console shows for who was actually charging — name/phone and the
 * one vehicle on their account, looked up from the bare `idTag` on the log. */
type DriverSummary = { name?: string; phone?: string; vehicleBrand?: string; vehicleModel?: string };

function toDriverSummary(user: {
  name?: string;
  phone?: string;
  vehicleBrand?: string;
  vehicleModel?: string;
}): DriverSummary {
  return {
    name: user.name,
    phone: user.phone,
    vehicleBrand: user.vehicleBrand,
    vehicleModel: user.vehicleModel,
  };
}

function mapOcpiSessionRow(
  s: {
    sessionId: string;
    driverTxId?: number;
    locationId?: string;
    evseUid?: string;
    cdrToken?: { uid?: string };
    status?: string;
    startDateTime?: Date;
    endDateTime?: Date;
    createdAt?: Date;
    kwh?: number;
    maxAllowedCost?: number;
    maxAllowedEnergyKwh?: number;
    startSocPercent?: number;
    socPercent?: number;
    lastPowerW?: number;
    totalCost?: { excl_vat?: number; incl_vat?: number };
    ebarimt?: unknown;
  },
  locById: Map<string, { name?: string; customName?: string; mappedCpId?: string; evses?: Array<{ uid?: string }> }>,
  driversByIdTag: Map<string, { name?: string; phone?: string; vehicleBrand?: string; vehicleModel?: string }>,
) {
  const idTag = s.cdrToken?.uid ?? '';
  const driver = idTag ? driversByIdTag.get(idTag) : undefined;
  const loc = s.locationId ? locById.get(s.locationId) : undefined;
  const evseIdx = loc?.evses?.findIndex((e) => e?.uid === s.evseUid) ?? -1;
  const txId = s.driverTxId ?? ocpiDriverTxId(s.sessionId);
  const kwh = Number(s.kwh ?? 0);
  const cost = s.totalCost?.incl_vat != null ? Math.round(s.totalCost.incl_vat) : 0;
  const isActive = s.status === 'ACTIVE' || s.status === 'PENDING' || s.status === 'RESERVATION';
  const stationLabel = loc?.customName?.trim() || loc?.name || s.locationId || 'charger.mn';

  return {
    _id: txId,
    id: txId,
    transactionId: txId,
    cpId: loc?.mappedCpId || s.locationId || '',
    chargePointName: `${stationLabel} (charger.mn)`,
    chargePoint: s.locationId
      ? { id: `ocpi-${s.locationId}`, cpId: loc?.mappedCpId || s.locationId, name: `${stationLabel} (charger.mn)` }
      : null,
    connectorId: evseIdx >= 0 ? evseIdx + 1 : 1,
    idTag,
    driver: driver ? toDriverSummary(driver) : null,
    status: isActive ? 'Active' : 'Completed',
    startTimestamp: (s.startDateTime ?? s.createdAt ?? new Date()).toISOString(),
    stopTimestamp: !isActive && s.endDateTime ? s.endDateTime.toISOString() : undefined,
    meterStart: 0,
    meterStop: Math.round(kwh * 1000),
    lastMeterWh: Math.round(kwh * 1000),
    energyWh: Math.round(kwh * 1000),
    energyKwh: Number(kwh.toFixed(3)),
    cost,
    totalCost: cost,
    maxAllowedCost: s.maxAllowedCost,
    maxAllowedEnergyKwh: s.maxAllowedEnergyKwh,
    startSocPercent: s.startSocPercent,
    lastSocPercent: s.socPercent,
    lastPowerW: s.lastPowerW,
    tariffPerKwh: kwh > 0 && cost > 0 ? Math.round(cost / kwh) : undefined,
    stopReason: s.status === 'INVALID' ? 'EVDisconnected' : undefined,
    ebarimt: s.ebarimt,
    isOcpi: true,
    ocpiSessionId: s.sessionId,
  };
}

const listQuery = paginationSchema.extend({
  chargePointId: z.string().optional(),
  connectorId: z.coerce.number().int().optional(),
  idTag: z.string().optional(),
  status: z.enum(TRANSACTION_STATUSES).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

transactionsRouter.get(
  '/',
  validate(listQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof listQuery>;
    const filter: Record<string, unknown> = {};
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const clientOid = new Types.ObjectId(req.user.clientId);
      const stations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      }).select('_id').lean();
      const stationOids = stations.map((s) => s._id);
      const clientMatch = stationOids.length > 0
        ? { $or: [{ clientId: clientOid }, { chargePointId: { $in: stationOids } }] }
        : { clientId: clientOid };
      if (filter.$and) {
        (filter.$and as unknown[]).push(clientMatch);
      } else {
        filter.$and = [clientMatch];
      }
    }
    let selectedStationOids: Types.ObjectId[] | null = null;
    if (q.chargePointId) {
      const rawIds = q.chargePointId.split(',').map((s) => s.trim()).filter(Boolean);
      if (rawIds.length > 0) {
        selectedStationOids = await Promise.all(rawIds.map((id) => requireChargePointRef(id)));
        filter.chargePointId =
          selectedStationOids.length === 1 ? selectedStationOids[0] : { $in: selectedStationOids };
      }
    }
    if (q.connectorId !== undefined) filter.connectorId = q.connectorId;
    if (q.idTag) filter.idTag = q.idTag;
    if (q.status) filter.status = q.status;
    if (q.from || q.to) {
      let fromDate = q.from;
      let toDate = q.to;
      if (
        toDate &&
        toDate.getUTCHours() === 0 &&
        toDate.getUTCMinutes() === 0 &&
        toDate.getUTCSeconds() === 0 &&
        toDate.getUTCMilliseconds() === 0
      ) {
        toDate = new Date(toDate.getTime() + 24 * 60 * 60 * 1000 - 1);
      }
      filter.startTimestamp = {
        ...(fromDate ? { $gte: fromDate } : {}),
        ...(toDate ? { $lte: toDate } : {}),
      };
    }

    const { skip, limit } = paginate(q);

    // Include OCPI (charger.mn) sessions for operators/admins (or client-owned mapped stations)
    let includeOcpi = env.OCPI_ENABLED && q.connectorId === undefined;
    const ocpiFilter: Record<string, unknown> = { connectionCode: CHARGER_MN_CODE };
    if (includeOcpi && (req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const clientOid = new Types.ObjectId(req.user.clientId);
      const clientStations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      })
        .select('cpId')
        .lean();
      const clientCpIds = clientStations.map((s) => s.cpId);
      const mappedLocs =
        clientCpIds.length > 0
          ? await OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, mappedCpId: { $in: clientCpIds } })
              .select('locationId')
              .lean()
          : [];
      if (mappedLocs.length === 0) includeOcpi = false;
      else ocpiFilter.locationId = { $in: mappedLocs.map((l) => l.locationId) };
    }
    if (includeOcpi && selectedStationOids && selectedStationOids.length > 0) {
      const cps = await ChargePoint.find({ _id: { $in: selectedStationOids } }).select('cpId').lean();
      const selectedCpIds = cps.map((c) => c.cpId);
      const mapped =
        selectedCpIds.length > 0
          ? await OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, mappedCpId: { $in: selectedCpIds } })
              .select('locationId')
              .lean()
          : [];
      const mappedIds = mapped.map((l) => l.locationId);
      const existingAllowed = (ocpiFilter.locationId as { $in?: string[] } | undefined)?.$in;
      const finalIds = existingAllowed
        ? mappedIds.filter((id) => existingAllowed.includes(id))
        : mappedIds;
      if (finalIds.length === 0) includeOcpi = false;
      else ocpiFilter.locationId = finalIds.length === 1 ? finalIds[0] : { $in: finalIds };
    }
    if (includeOcpi && q.idTag) ocpiFilter['cdrToken.uid'] = q.idTag;
    if (includeOcpi && q.status) {
      if (q.status === 'Active') ocpiFilter.status = { $in: ['ACTIVE', 'PENDING', 'RESERVATION'] };
      else if (q.status === 'Completed') ocpiFilter.status = { $in: ['COMPLETED', 'INVALID'] };
      else includeOcpi = false;
    }
    if (includeOcpi && filter.startTimestamp) {
      ocpiFilter.startDateTime = filter.startTimestamp;
    }

    const fetchLimit = skip + limit;
    const [data, nativeTotal, ocpiRows, ocpiTotal] = await Promise.all([
      Transaction.find(filter).sort({ startTimestamp: -1 }).limit(fetchLimit).lean(),
      Transaction.countDocuments(filter),
      includeOcpi
        ? OcpiSession.find(ocpiFilter).sort({ startDateTime: -1, createdAt: -1 }).limit(fetchLimit).lean()
        : Promise.resolve([]),
      includeOcpi ? OcpiSession.countDocuments(ocpiFilter) : Promise.resolve(0),
    ]);

    const cpIds = [...new Set(data.map((t) => t.chargePointId).filter(Boolean))];
    const ocpiLocIds = [...new Set(ocpiRows.map((s) => s.locationId).filter(Boolean))] as string[];
    const allIdTags = [
      ...data.map((t) => t.idTag),
      ...ocpiRows.map((s) => (s.cdrToken as { uid?: string } | undefined)?.uid ?? '').filter(Boolean),
    ];

    const [driversByIdTag, chargePoints, ocpiLocs] = await Promise.all([
      store.findUsersByIdTags(allIdTags),
      cpIds.length > 0 ? ChargePoint.find({ _id: { $in: cpIds } }).select('_id cpId name').lean() : [],
      ocpiLocIds.length > 0
        ? OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, locationId: { $in: ocpiLocIds } })
            .select('locationId name customName mappedCpId evses')
            .lean()
        : [],
    ]);
    const cpMap = new Map(chargePoints.map((cp) => [String(cp._id), cp]));
    const locById = new Map(ocpiLocs.map((l) => [l.locationId, l as any]));

    const nativeMapped = data.map((t) => {
      const driver = driversByIdTag.get(t.idTag);
      const cp = cpMap.get(String(t.chargePointId));
      return {
        ...t,
        transactionId: t._id,
        id: t._id,
        driver: driver ? toDriverSummary(driver) : null,
        cpId: cp?.cpId,
        chargePointName: cp?.name || cp?.cpId,
        chargePoint: cp ? { id: String(cp._id), cpId: cp.cpId, name: cp.name } : null,
        stationFault: operatorStationFault(t),
      };
    });

    const ocpiMapped = ocpiRows.map((s) => mapOcpiSessionRow(s as any, locById, driversByIdTag));

    const merged = [...nativeMapped, ...ocpiMapped]
      .sort((a, b) => new Date(b.startTimestamp).getTime() - new Date(a.startTimestamp).getTime())
      .slice(skip, skip + limit);

    res.json({
      data: merged,
      total: nativeTotal + ocpiTotal,
      page: q.page,
      limit: q.limit,
    });
  }),
);

transactionsRouter.get(
  '/active',
  asyncHandler(async (req, res) => {
    const filter: Record<string, unknown> = { status: 'Active' };
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const clientOid = new Types.ObjectId(req.user.clientId);
      const stations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      }).select('_id').lean();
      const stationOids = stations.map((s) => s._id);
      const clientMatch = stationOids.length > 0
        ? { $or: [{ clientId: clientOid }, { chargePointId: { $in: stationOids } }] }
        : { clientId: clientOid };
      if (filter.$and) {
        (filter.$and as unknown[]).push(clientMatch);
      } else {
        filter.$and = [clientMatch];
      }
    }
    const [data, ocpiRows] = await Promise.all([
      Transaction.find(filter).sort({ startTimestamp: -1 }).lean(),
      env.OCPI_ENABLED && !(req.user?.role === 'CLIENT' || req.user?.clientId)
        ? OcpiSession.find({
            connectionCode: CHARGER_MN_CODE,
            status: { $in: ['ACTIVE', 'PENDING', 'RESERVATION'] },
          })
            .sort({ startDateTime: -1, createdAt: -1 })
            .lean()
        : Promise.resolve([]),
    ]);
    const cpIds = [...new Set(data.map((t) => t.chargePointId).filter(Boolean))];
    const ocpiLocIds = [...new Set(ocpiRows.map((s) => s.locationId).filter(Boolean))] as string[];
    const allIdTags = [
      ...data.map((t) => t.idTag),
      ...ocpiRows.map((s) => (s.cdrToken as { uid?: string } | undefined)?.uid ?? '').filter(Boolean),
    ];
    const [driversByIdTag, chargePoints, ocpiLocs] = await Promise.all([
      store.findUsersByIdTags(allIdTags),
      cpIds.length > 0 ? ChargePoint.find({ _id: { $in: cpIds } }).select('_id cpId name').lean() : [],
      ocpiLocIds.length > 0
        ? OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, locationId: { $in: ocpiLocIds } })
            .select('locationId name customName mappedCpId evses')
            .lean()
        : [],
    ]);
    const cpMap = new Map(chargePoints.map((cp) => [String(cp._id), cp]));
    const locById = new Map(ocpiLocs.map((l) => [l.locationId, l as any]));

    const nativeActive = data.map((t) => {
      const driver = driversByIdTag.get(t.idTag);
      const cp = cpMap.get(String(t.chargePointId));
      return {
        ...t,
        transactionId: t._id,
        id: t._id,
        driver: driver ? toDriverSummary(driver) : null,
        cpId: cp?.cpId,
        chargePointName: cp?.name || cp?.cpId,
        chargePoint: cp ? { id: String(cp._id), cpId: cp.cpId, name: cp.name } : null,
        stationFault: operatorStationFault(t),
      };
    });

    const ocpiActive = ocpiRows.map((s) => mapOcpiSessionRow(s as any, locById, driversByIdTag));
    res.json([...nativeActive, ...ocpiActive]);
  }),
);

transactionsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const rawId = String(req.params.id);
    const numId = Number(rawId);
    const tx = Number.isFinite(numId) ? await Transaction.findById(numId).lean() : null;

    if (!tx) {
      if (env.OCPI_ENABLED) {
        const ocpiOr: Record<string, unknown>[] = [{ sessionId: rawId }];
        if (Number.isFinite(numId)) {
          ocpiOr.unshift({ driverTxId: numId });
          if (numId < 0) ocpiOr.push({ sessionId: String(-numId) });
        }
        const ocpiSession = await OcpiSession.findOne({
          connectionCode: CHARGER_MN_CODE,
          $or: ocpiOr,
        }).lean();

        if (ocpiSession) {
          const loc = ocpiSession.locationId
            ? await OcpiLocation.findOne({
                connectionCode: CHARGER_MN_CODE,
                locationId: ocpiSession.locationId,
              })
                .select('locationId name customName mappedCpId evses.uid')
                .lean()
            : null;

          if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
            const clientOid = new Types.ObjectId(req.user.clientId);
            const hasAccess = loc?.mappedCpId
              ? await ChargePoint.exists({
                  cpId: loc.mappedCpId,
                  $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
                })
              : null;
            if (!hasAccess) throw forbidden('Access denied');
          }

          const idTag = (ocpiSession.cdrToken as { uid?: string } | undefined)?.uid ?? '';
          const driver = idTag ? await store.findUserByIdTag(idTag) : null;
          const locById = new Map(loc ? [[loc.locationId, loc as any]] : []);
          const driversByIdTag = new Map(driver && idTag ? [[idTag, driver as any]] : []);
          res.json(mapOcpiSessionRow(ocpiSession as any, locById, driversByIdTag));
          return;
        }
      }
      throw notFound('Transaction not found');
    }
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const isDirectClient = String(tx.clientId ?? '') === String(req.user.clientId);
      if (!isDirectClient) {
        const clientOid = new Types.ObjectId(req.user.clientId);
        const cp = await ChargePoint.findOne({
          _id: tx.chargePointId,
          $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
        }).select('_id').lean();
        if (!cp) {
          throw forbidden('Access denied');
        }
      }
    }
    const [driver, cp] = await Promise.all([
      store.findUserByIdTag(tx.idTag),
      ChargePoint.findById(tx.chargePointId).select('_id cpId name').lean(),
    ]);
    res.json({
      ...tx,
      transactionId: tx._id,
      id: tx._id,
      driver: driver ? toDriverSummary(driver) : null,
      cpId: cp?.cpId,
      chargePointName: cp?.name || cp?.cpId,
      chargePoint: cp ? { id: String(cp._id), cpId: cp.cpId, name: cp.name } : null,
      stationFault: operatorStationFault(tx),
    });
  }),
);

const mvQuery = paginationSchema.extend({ measurand: z.string().optional() });

transactionsRouter.get(
  '/:id/meter-values',
  validate(mvQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof mvQuery>;
    const txId = Number(req.params.id);
    const filter: Record<string, unknown> = { transactionId: txId };
    if (q.measurand) filter['sampledValue.measurand'] = q.measurand;

    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      MeterValue.find(filter).sort({ timestamp: 1 }).skip(skip).limit(limit).lean(),
      MeterValue.countDocuments(filter),
    ]);

    if (total === 0 && txId < 0 && env.OCPI_ENABLED) {
      const ocpiSession = await OcpiSession.findOne({
        connectionCode: CHARGER_MN_CODE,
        $or: [{ driverTxId: txId }, { sessionId: String(-txId) }],
      }).lean();

      if (ocpiSession) {
        const points: Array<{ timestamp: Date; powerW?: number; socPercent?: number; energyWh?: number }> = [];
        const history = (ocpiSession as { telemetryHistory?: typeof points }).telemetryHistory ?? [];
        if (history.length > 0) {
          points.push(...history);
        } else {
          const periods = (ocpiSession.raw as { charging_periods?: Array<{ start_date_time?: string; dimensions?: Array<{ type?: string; volume?: number }> }> } | undefined)?.charging_periods;
          if (Array.isArray(periods)) {
            let cumEnergyWh = 0;
            for (const p of periods) {
              const ts = p.start_date_time ? new Date(p.start_date_time) : undefined;
              if (!ts || Number.isNaN(ts.getTime())) continue;
              let powerW: number | undefined;
              let socPercent: number | undefined;
              for (const d of p.dimensions ?? []) {
                if (typeof d.volume !== 'number') continue;
                if (d.type === 'POWER' && d.volume >= 0) powerW = Math.round(d.volume * 1000);
                else if (d.type === 'STATE_OF_CHARGE') socPercent = Math.max(0, Math.min(100, Math.round(d.volume)));
                else if (d.type === 'ENERGY' && d.volume >= 0) cumEnergyWh += Math.round(d.volume * 1000);
              }
              if (powerW !== undefined || socPercent !== undefined || cumEnergyWh > 0) {
                points.push({ timestamp: ts, powerW, socPercent, energyWh: cumEnergyWh || undefined });
              }
            }
          }
          if (points.length === 0 && (ocpiSession.lastPowerW != null || ocpiSession.socPercent != null || (ocpiSession.kwh ?? 0) > 0)) {
            const startTs = ocpiSession.startDateTime ?? ocpiSession.createdAt ?? new Date();
            const endTs = ocpiSession.endDateTime ?? ocpiSession.lastUpdated ?? startTs;
            if (ocpiSession.startSocPercent != null || ocpiSession.lastPowerW != null) {
              points.push({
                timestamp: startTs,
                powerW: ocpiSession.lastPowerW ?? undefined,
                socPercent: ocpiSession.startSocPercent ?? ocpiSession.socPercent ?? undefined,
                energyWh: 0,
              });
            }
            if (endTs.getTime() !== startTs.getTime() || points.length === 0) {
              points.push({
                timestamp: endTs,
                powerW: ocpiSession.lastPowerW ?? undefined,
                socPercent: ocpiSession.socPercent ?? undefined,
                energyWh: Math.round((ocpiSession.kwh ?? 0) * 1000),
              });
            }
          }
        }

        const mapped = points
          .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
          .map((pt, idx) => {
            const sampledValue: Array<{ measurand: string; value: string; numericValue: number; unit: string }> = [];
            if (pt.powerW != null) {
              sampledValue.push({ measurand: 'Power.Active.Import', value: String(pt.powerW), numericValue: pt.powerW, unit: 'W' });
            }
            if (pt.socPercent != null) {
              sampledValue.push({ measurand: 'SoC', value: String(pt.socPercent), numericValue: pt.socPercent, unit: 'Percent' });
            }
            if (pt.energyWh != null) {
              sampledValue.push({ measurand: 'Energy.Active.Import.Register', value: String(pt.energyWh), numericValue: pt.energyWh, unit: 'Wh' });
            }
            return {
              id: `ocpi-mv-${txId}-${idx}`,
              transactionId: txId,
              connectorId: 1,
              timestamp: pt.timestamp,
              sampledValue,
            };
          })
          .filter((mv) => !q.measurand || mv.sampledValue.some((sv) => sv.measurand === q.measurand));

        res.json({
          data: mapped.slice(skip, skip + limit),
          total: mapped.length,
          page: q.page,
          limit: q.limit,
        });
        return;
      }
    }

    res.json({ data, total, page: q.page, limit: q.limit });
  }),
);

/** Remotely stop an active transaction (convenience wrapper over RemoteStopTransaction). */
transactionsRouter.post(
  '/:id/stop',
  requireOperator,
  asyncHandler(async (req, res) => {
    const tx = await Transaction.findById(Number(req.params.id));
    if (!tx) throw notFound('Transaction not found');
    if (tx.status !== 'Active') {
      res.json({ status: 'AlreadyStopped', transaction: tx.toJSON() });
      return;
    }
    const cp = await requireChargePoint(String(tx.chargePointId));
    const result = await connectionManager.send<{ status: string }>(
      cp.cpId,
      'RemoteStopTransaction',
      { transactionId: tx._id },
      req.user?.email,
    );
    if (result.status === 'Accepted') {
      tx.stoppedRemotely = true;
      await tx.save();
    }
    res.json(result);
  }),
);

/**
 * Force-close a transaction in the database without talking to the charge point.
 * Use when a charge point will never send the StopTransaction (e.g. it was
 * decommissioned while charging).
 */
const forceCloseSchema = z.object({
  meterStop: z.number().int().optional(),
  reason: z.string().optional(),
});

transactionsRouter.post(
  '/:id/force-close',
  requireOperator,
  validate(forceCloseSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof forceCloseSchema>;
    const tx = await Transaction.findById(Number(req.params.id));
    if (!tx) throw notFound('Transaction not found');

    const cp = await requireChargePoint(String(tx.chargePointId));
    // Closed from the last known meter; if the station still sends its own
    // StopTransaction later, the bill is corrected to the real reading.
    if (tx.status === 'Active') {
      await closeFromLastMeter(tx, cp.cpId, 'Other', body.meterStop ?? undefined);
    }

    res.json((await Transaction.findById(tx._id))?.toJSON());
  }),
);

const ebarimtSchema = z.object({
  type: z.enum(['B2C_RECEIPT', 'B2B_RECEIPT']).optional(),
  customerTin: z.string().optional(),
  customerRegNo: z.string().optional(),
  customerNo: z.string().optional(),
});

transactionsRouter.post(
  '/:id/ebarimt',
  requireOperator,
  validate(ebarimtSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof ebarimtSchema>;
    const id = Number(req.params.id);
    if (id < 0) {
      const ocpi = await issueEBarimtForPartnerSession(id, body);
      res.json({ ...ocpi.toJSON(), ebarimt: ocpi.ebarimt });
      return;
    }
    const tx = await issueEBarimtForTransaction(id, body);
    res.json(tx.toJSON());
  }),
);

/**
 * Буцаалт — refund a completed session to the driver's wallet and return its
 * e-barimt receipt. Admin only: it moves money.
 */
const refundSchema = z.object({
  reason: z.string().trim().min(1, 'Буцаалтын шалтгаан оруулна уу').max(255),
  accountNumber: z.string().trim().max(50).optional(),
});

transactionsRouter.post(
  '/:id/refund',
  requireAdmin,
  validate(refundSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof refundSchema>;
    const tx = await refundTransaction(Number(req.params.id), {
      reason: body.reason,
      accountNumber: body.accountNumber,
      refundedBy: req.user?.email ?? 'admin',
    });
    res.json(tx.toJSON());
  }),
);

/** Delete a transaction and its meter readings. Admin only. */
transactionsRouter.delete(
  '/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const tx = await Transaction.findById(Number(req.params.id));
    if (!tx) throw notFound('Transaction not found');
    await Transaction.deleteOne({ _id: tx._id });
    await MeterValue.deleteMany({ transactionId: tx._id }).catch(() => undefined);
    res.status(204).send();
  }),
);

