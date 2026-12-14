import { Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { cpIdsFor, requireChargePointRef } from '../../lib/chargePointRef';
import { z } from 'zod';
import { ChargePoint } from '../../models/ChargePoint';
import { ChargingProfile } from '../../models/ChargingProfile';
import { Connector } from '../../models/Connector';
import { OcpiLocation } from '../../models/OcpiLocation';
import { CHARGER_MN_CODE } from '../../services/ocpi.service';
import { overlayOcpiConnectors } from './chargePoints.routes';
import { DiagnosticsJob, FirmwareJob } from '../../models/Job';
import { MeterValue } from '../../models/MeterValue';
import { OcpiLocation } from '../../models/OcpiLocation';
import { OcpiSession } from '../../models/OcpiSession';
import { Reservation } from '../../models/Reservation';
import { SecurityEvent } from '../../models/Security';
import { Transaction } from '../../models/Transaction';
import { Payment } from '../../models/Payment';
import { RESERVATION_STATES } from '../../models/enums';
import { connectionManager } from '../../ocpp/manager';
import {
  asyncHandler,
  paginate,
  paginationSchema,
  requireAuth,
  requireOperator,
  validate,
} from '../middleware';

// ---------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------

export const reservationsRouter = Router();
reservationsRouter.use(requireAuth);

const reservationQuery = paginationSchema.extend({
  chargePointId: z.string().optional(),
  state: z.enum(RESERVATION_STATES).optional(),
});

reservationsRouter.get(
  '/',
  validate(reservationQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof reservationQuery>;
    const filter: Record<string, unknown> = {};
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const clientOid = new Types.ObjectId(req.user.clientId);
      const clientStations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      }).select('_id').lean();
      filter.chargePointId = { $in: clientStations.map((s) => s._id) };
    } else if (q.chargePointId) {
      filter.chargePointId = await requireChargePointRef(q.chargePointId);
    }
    if (q.state) filter.state = q.state;

    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      Reservation.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Reservation.countDocuments(filter),
    ]);
    res.json({
      data: data.map((r) => ({ ...r, reservationId: r._id, id: r._id })),
      total,
      page: q.page,
      limit: q.limit,
    });
  }),
);

// ---------------------------------------------------------------------------
// Charging profiles
// ---------------------------------------------------------------------------

export const chargingProfilesRouter = Router();
chargingProfilesRouter.use(requireAuth);

chargingProfilesRouter.get(
  '/',
  validate(paginationSchema.extend({ chargePointId: z.string().optional() }), 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof paginationSchema> & {
      chargePointId?: string;
    };
    const filter: Record<string, unknown> = {};
    if (q.chargePointId) filter.chargePointId = await requireChargePointRef(q.chargePointId);

    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      ChargingProfile.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      ChargingProfile.countDocuments(filter),
    ]);
    res.json({ data, total, page: q.page, limit: q.limit });
  }),
);

// ---------------------------------------------------------------------------
// Firmware / diagnostics jobs
// ---------------------------------------------------------------------------

export const jobsRouter = Router();
jobsRouter.use(requireAuth);

const jobQuery = paginationSchema.extend({ chargePointId: z.string().optional() });

jobsRouter.get(
  '/firmware',
  validate(jobQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof jobQuery>;
    const filter = q.chargePointId
      ? { chargePointId: await requireChargePointRef(q.chargePointId) }
      : {};
    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      FirmwareJob.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      FirmwareJob.countDocuments(filter),
    ]);
    res.json({ data, total, page: q.page, limit: q.limit });
  }),
);

jobsRouter.get(
  '/diagnostics',
  validate(jobQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof jobQuery>;
    const filter = q.chargePointId
      ? { chargePointId: await requireChargePointRef(q.chargePointId) }
      : {};
    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      DiagnosticsJob.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      DiagnosticsJob.countDocuments(filter),
    ]);
    res.json({ data, total, page: q.page, limit: q.limit });
  }),
);

// ---------------------------------------------------------------------------
// Meter values
// ---------------------------------------------------------------------------

export const meterValuesRouter = Router();
meterValuesRouter.use(requireAuth);

const meterQuery = paginationSchema.extend({
  chargePointId: z.string().optional(),
  connectorId: z.coerce.number().int().optional(),
  transactionId: z.coerce.number().int().optional(),
  measurand: z.string().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

meterValuesRouter.get(
  '/',
  validate(meterQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof meterQuery>;
    const filter: Record<string, unknown> = {};
    if (q.chargePointId) filter.chargePointId = await requireChargePointRef(q.chargePointId);
    if (q.connectorId !== undefined) filter.connectorId = q.connectorId;
    if (q.transactionId !== undefined) filter.transactionId = q.transactionId;
    if (q.measurand) filter['sampledValue.measurand'] = q.measurand;
    if (q.from || q.to) {
      filter.timestamp = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lte: q.to } : {}) };
    }

    const { skip, limit } = paginate(q);
    const [data, total] = await Promise.all([
      MeterValue.find(filter).sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
      MeterValue.countDocuments(filter),
    ]);
    res.json({ data, total, page: q.page, limit: q.limit });
  }),
);

// ---------------------------------------------------------------------------
// Dashboard statistics
// ---------------------------------------------------------------------------

export const statsRouter = Router();
statsRouter.use(requireAuth);

statsRouter.get(
  '/overview',
  asyncHandler(async (req, res) => {
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const isClient = (req.user?.role === 'CLIENT' || Boolean(req.user?.clientId)) && req.user?.clientId;
    const clientOid = isClient ? new Types.ObjectId(req.user!.clientId) : null;

    let stationIds: Types.ObjectId[] | null = null;
    if (clientOid) {
      const clientStations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      })
        .select('_id')
        .lean();
      stationIds = clientStations.map((s) => s._id as Types.ObjectId);
    }

    const cpFilter: Record<string, unknown> = clientOid ? { _id: { $in: stationIds } } : {};
    const cpOnlineFilter: Record<string, unknown> = { isOnline: true, ...cpFilter };
    const connMatch: Record<string, unknown> = { connectorId: { $gt: 0 } };
    if (stationIds) connMatch.chargePointId = { $in: stationIds };

    const txActiveFilter: Record<string, unknown> = { status: 'Active' };
    const tx24hFilter: Record<string, unknown> = { startTimestamp: { $gte: since24h } };
    const txAggMatch: Record<string, unknown> = {
      status: 'Completed',
      stopTimestamp: { $gte: since24h },
    };

    if (clientOid) {
      const clientMatch = stationIds && stationIds.length > 0
        ? { $or: [{ clientId: clientOid }, { chargePointId: { $in: stationIds } }] }
        : { clientId: clientOid };
      Object.assign(txActiveFilter, clientMatch);
      Object.assign(tx24hFilter, clientMatch);
      Object.assign(txAggMatch, clientMatch);
    }

    const [
      cpDocs,
      allConnectors,
      activeTransactions,
      transactions24h,
      energyAgg,
      criticalEvents,
      refundedTxAgg,
      refundedPayAgg,
    ] = await Promise.all([
      ChargePoint.find(cpFilter).select('_id cpId isOnline lastSeenAt').lean(),
      Connector.find(connMatch).lean(),
      Transaction.countDocuments(txActiveFilter),
      Transaction.countDocuments(tx24hFilter),
      Transaction.aggregate([
        { $match: txAggMatch },
        {
          $group: {
            _id: null,
            energyWh: { $sum: '$energyWh' },
            cost: { $sum: { $ifNull: ['$cost', 0] } },
            count: { $sum: 1 },
          },
        },
      ]),
      clientOid ? 0 : SecurityEvent.countDocuments({ isCritical: true, acknowledged: false }),
      Transaction.aggregate([
        {
          $match: {
            status: 'Refunded',
            ...(clientOid
              ? stationIds && stationIds.length > 0
                ? { $or: [{ clientId: clientOid }, { chargePointId: { $in: stationIds } }] }
                : { clientId: clientOid }
              : {}),
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            amount: { $sum: { $ifNull: ['$refund.amount', '$cost'] } },
          },
        },
      ]),
      Payment.aggregate([
        {
          $match: {
            status: 'REFUNDED',
            ...(stationIds && stationIds.length > 0 ? { chargePointId: { $in: stationIds } } : {}),
          },
        },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            amount: { $sum: { $ifNull: ['$paidAmount', '$amount'] } },
          },
        },
      ]),
    ]);

    const cpIds = cpDocs.map((c) => c.cpId);
    const ocpiLocs = cpIds.length > 0
      ? await OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, mappedCpId: { $in: cpIds } })
          .select('locationId mappedCpId evses')
          .lean()
      : [];
    const ocpiByCpId = new Map(
      ocpiLocs.filter((l) => l.mappedCpId).map((l) => [l.mappedCpId!, l]),
    );
    const connsByCpId = new Map<string, typeof allConnectors>();
    for (const c of allConnectors) {
      const k = String(c.chargePointId);
      const list = connsByCpId.get(k);
      if (list) list.push(c);
      else connsByCpId.set(k, [c]);
    }

    let online = 0;
    const connectorsMap: Record<string, number> = {};
    for (const cp of cpDocs) {
      const overlaid = overlayOcpiConnectors(
        connectionManager.isOnline(cp.cpId) || Boolean(cp.isOnline),
        cp.lastSeenAt,
        connsByCpId.get(String(cp._id)) ?? [],
        ocpiByCpId.get(cp.cpId),
      );
      if (overlaid.isOnline) online += 1;
      for (const c of overlaid.connectors) {
        if ((c.connectorId ?? 0) > 0 && c.status) {
          connectorsMap[c.status] = (connectorsMap[c.status] ?? 0) + 1;
        }
      }
    }
    const chargePoints = cpDocs.length;

    const ocpiLocIds = ocpiLocs.map((l) => l.locationId);
    const activeOcpiTransactions = await OcpiSession.countDocuments({
      connectionCode: CHARGER_MN_CODE,
      status: { $in: ['ACTIVE', 'PENDING', 'RESERVATION'] },
      ...(clientOid ? { locationId: { $in: ocpiLocIds } } : {}),
    });

    const txRefundCount = refundedTxAgg[0]?.count ?? 0;
    const txRefundAmount = refundedTxAgg[0]?.amount ?? 0;
    const payRefundCount = clientOid ? 0 : (refundedPayAgg[0]?.count ?? 0);
    const payRefundAmount = clientOid ? 0 : (refundedPayAgg[0]?.amount ?? 0);
    const totalRefundCount = txRefundCount + payRefundCount;
    const totalRefundAmount = txRefundAmount + payRefundAmount;

    res.json({
      chargePoints: { total: chargePoints, online, offline: chargePoints - online },
      liveConnections: connectionManager.size,
      connectors: connectorsMap,
      transactions: {
        active: activeTransactions + activeOcpiTransactions,
        last24h: transactions24h,
        completedLast24h: energyAgg[0]?.count ?? 0,
      },
      energyLast24hKwh: Number((((energyAgg[0]?.energyWh ?? 0) as number) / 1000).toFixed(3)),
      revenueLast24h: Number(((energyAgg[0]?.cost ?? 0) as number).toFixed(2)),
      refundedCount: totalRefundCount,
      refundedAmount: totalRefundAmount,
      unacknowledgedCriticalSecurityEvents: criticalEvents,
    });
  }),
);

const seriesQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  chargePointId: z.string().optional(),
});

statsRouter.get(
  '/energy-series',
  validate(seriesQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof seriesQuery>;
    const since = new Date(Date.now() - q.days * 24 * 60 * 60 * 1000);
    const match: Record<string, unknown> = {
      status: 'Completed',
      stopTimestamp: { $gte: since },
    };
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      match.clientId = new Types.ObjectId(req.user.clientId);
    }
    if (q.chargePointId) match.chargePointId = await requireChargePointRef(q.chargePointId);

    const data = await Transaction.aggregate([
      { $match: match },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$stopTimestamp' } },
          energyWh: { $sum: '$energyWh' },
          sessions: { $sum: 1 },
          cost: { $sum: { $ifNull: ['$cost', 0] } },
        },
      },
      { $sort: { _id: 1 } },
      {
        $project: {
          _id: 0,
          date: '$_id',
          energyKwh: { $divide: ['$energyWh', 1000] },
          sessions: 1,
          cost: 1,
        },
      },
    ]);
    res.json(data);
  }),
);

statsRouter.get(
  '/top-charge-points',
  validate(seriesQuery, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof seriesQuery>;
    const since = new Date(Date.now() - q.days * 24 * 60 * 60 * 1000);
    const topMatch: Record<string, unknown> = {
      status: 'Completed',
      stopTimestamp: { $gte: since },
    };
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      topMatch.clientId = new Types.ObjectId(req.user.clientId);
    }
    const data = await Transaction.aggregate([
      { $match: topMatch },
      {
        $group: {
          _id: '$chargePointId',
          energyWh: { $sum: '$energyWh' },
          sessions: { $sum: 1 },
          cost: { $sum: { $ifNull: ['$cost', 0] } },
        },
      },
      { $sort: { energyWh: -1 } },
      { $limit: 20 },
      {
        $project: {
          _id: 0,
          chargePointId: '$_id',
          energyKwh: { $divide: ['$energyWh', 1000] },
          sessions: 1,
          cost: 1,
        },
      },
    ]);

    // Grouping happens on the reference; the reply names the stations.
    const labels = await cpIdsFor(data.map((row: { chargePointId?: unknown }) => row.chargePointId as string));
    res.json(
      data.map((row: { chargePointId?: unknown }) => ({
        ...row,
        id: String(row.chargePointId),
        chargePointId: labels.get(String(row.chargePointId)) ?? String(row.chargePointId),
      })),
    );
  }),
);

// ---------------------------------------------------------------------------
// Connectors (flat listing across all charge points)
// ---------------------------------------------------------------------------

export const connectorsRouter = Router();
connectorsRouter.use(requireAuth);

connectorsRouter.get(
  '/',
  validate(
    paginationSchema.extend({ chargePointId: z.string().optional(), status: z.string().optional() }),
    'query',
  ),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof paginationSchema> & {
      chargePointId?: string;
      status?: string;
    };
    const filter: Record<string, unknown> = {};

    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      const clientOid = new Types.ObjectId(req.user.clientId);
      const clientStations = await ChargePoint.find({
        $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
      })
        .select('_id')
        .lean();
      filter.chargePointId = { $in: clientStations.map((s) => s._id) };
    } else if (q.chargePointId) {
      filter.chargePointId = await requireChargePointRef(q.chargePointId);
    }
    if (q.status) filter.status = q.status;

    const { skip, limit } = paginate(q);
    const baseFilter: Record<string, unknown> = {};
    if (filter.chargePointId) baseFilter.chargePointId = filter.chargePointId;

    const allConnectors = await Connector.find(baseFilter)
      .sort({ chargePointId: 1, connectorId: 1 })
      .lean();

    const cpObjIds = [...new Set(allConnectors.map((c) => String(c.chargePointId)))];
    const cps = cpObjIds.length > 0
      ? await ChargePoint.find({ _id: { $in: cpObjIds } }).select('_id cpId lastSeenAt').lean()
      : [];
    const cpById = new Map(cps.map((cp) => [String(cp._id), cp]));
    const cpIds = cps.map((cp) => cp.cpId);
    const ocpiLocs = cpIds.length > 0
      ? await OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, mappedCpId: { $in: cpIds } })
          .select('locationId mappedCpId evses')
          .lean()
      : [];
    const ocpiByCpId = new Map(
      ocpiLocs.filter((l) => l.mappedCpId).map((l) => [l.mappedCpId!, l]),
    );

    const byCp = new Map<string, typeof allConnectors>();
    for (const c of allConnectors) {
      const k = String(c.chargePointId);
      const list = byCp.get(k);
      if (list) list.push(c);
      else byCp.set(k, [c]);
    }

    const overlaidAll: any[] = [];
    for (const [cpKey, list] of byCp) {
      const cp = cpById.get(cpKey);
      const ocpiLoc = cp ? ocpiByCpId.get(cp.cpId) : undefined;
      const resOverlay = overlayOcpiConnectors(
        cp ? connectionManager.isOnline(cp.cpId) : false,
        cp?.lastSeenAt,
        list,
        ocpiLoc,
      );
      overlaidAll.push(...resOverlay.connectors);
    }

    const statusCounts: Record<string, number> = {};
    for (const c of overlaidAll) {
      if ((c.connectorId ?? 0) > 0 && c.status) {
        statusCounts[c.status] = (statusCounts[c.status] ?? 0) + 1;
      }
    }

    const filtered = q.status ? overlaidAll.filter((c) => c.status === q.status) : overlaidAll;
    const data = filtered.slice(skip, skip + limit);
    res.json({ data, total: filtered.length, page: q.page, limit: q.limit, statusCounts });
  }),
);

export { requireOperator };
