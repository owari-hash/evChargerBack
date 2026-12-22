import { Router } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import { z } from 'zod';
import { env } from '../../config/env';
import { badRequest, forbidden } from '../../lib/errors';
import { ChargePoint } from '../../models/ChargePoint';
import { Client } from '../../models/Client';
import { DriverUser } from '../../driver/store';
import { IdTag } from '../../models/IdTag';
import { OcpiLocation } from '../../models/OcpiLocation';
import { OcpiSession } from '../../models/OcpiSession';
import { Payment } from '../../models/Payment';
import { Settlement } from '../../models/Settlement';
import { Transaction } from '../../models/Transaction';
import {
  ReportBankAccount,
  ReportPreset,
  ensureDefaultReportBankAccounts,
} from '../../models/ReportPreset';
import {
  StationMonthlyElectricity,
  StationProfitConfig,
} from '../../models/StationProfitConfig';
import { CHARGER_MN_CODE } from '../../services/ocpi.service';
import { resolveSessionPayments, type SessionPaymentInfo } from '../../services/session-payment.service';
import { maskPhone, resolveSessionDrivers, type SessionDriverInfo } from '../../services/session-driver.service';
import { asyncHandler, requireAuth, validate } from '../middleware';
import { describeStationFault } from '../../driver/station-faults';

export const reportsRouter = Router();
reportsRouter.use(requireAuth);

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Upper bound on per-session rows returned by /summary (station history, session log). */
const SUMMARY_SESSION_LIMIT = 2000;

const NO_PAYMENT_INFO: SessionPaymentInfo = {
  paymentMethod: 'UNPAID',
  walletPaid: 0,
  directPaid: 0,
  balanceAfter: null,
  walletOwnerType: null,
};

function driverFields(info: SessionDriverInfo | undefined) {
  return {
    driverName: info?.driverName ?? '',
    driverPhone: info?.driverPhone ?? '',
  };
}

function paymentFields(info: SessionPaymentInfo | undefined) {
  const p = info ?? NO_PAYMENT_INFO;
  return {
    paymentMethod: p.paymentMethod,
    walletPaid: p.walletPaid,
    directPaid: p.directPaid,
    balanceAfter: p.balanceAfter,
    walletOwnerType: p.walletOwnerType,
  };
}

const reportQuerySchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  chargePointId: z.string().optional(),
  clientId: z.string().optional(),
});

reportsRouter.get(
  '/summary',
  validate(reportQuerySchema, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof reportQuerySchema>;

    let targetClientId: string | undefined = q.clientId;
    if ((req.user?.role === 'CLIENT' || req.user?.clientId) && req.user.clientId) {
      targetClientId = req.user.clientId;
    }

    if (targetClientId && !isValidObjectId(targetClientId)) {
      throw badRequest('Invalid clientId');
    }

    // Resolve station filter if passed
    let stationFilterId: Types.ObjectId | null = null;
    let ocpiOnlyLocationId: string | null = null;
    if (q.chargePointId) {
      if (q.chargePointId.startsWith('ocpi-')) {
        ocpiOnlyLocationId = q.chargePointId.slice('ocpi-'.length);
      } else {
        const cp = await ChargePoint.findOne(
          isValidObjectId(q.chargePointId)
            ? { _id: q.chargePointId }
            : { cpId: q.chargePointId },
        ).lean();
        if (!cp) throw badRequest('Charge point not found');

        if (req.user?.role === 'CLIENT') {
          const isOwner = String(cp.clientId ?? '') === String(targetClientId);
          const isLinked = (cp.linkedClientIds ?? []).some(
            (cid) => String(cid) === String(targetClientId),
          );
          if (!isOwner && !isLinked) throw forbidden('Access denied for this station');
        }
        stationFilterId = cp._id as Types.ObjectId;
      }
    }

    // Build transaction query
    const txMatch: Record<string, unknown> = {
      status: 'Completed',
    };

    const stop: Record<string, Date> = {};
    if (q.from) stop.$gte = q.from;
    if (q.to) {
      let toDate = q.to;
      if (
        toDate &&
        toDate.getUTCHours() === 0 &&
        toDate.getUTCMinutes() === 0 &&
        toDate.getUTCSeconds() === 0 &&
        toDate.getUTCMilliseconds() === 0
      ) {
        toDate = new Date(toDate.getTime() + 24 * 60 * 60 * 1000);
      }
      stop.$lt = toDate;
    }
    if (Object.keys(stop).length) txMatch.stopTimestamp = stop;

    if (stationFilterId) {
      txMatch.chargePointId = stationFilterId;
    } else if (ocpiOnlyLocationId) {
      // Filtered specifically to an OCPI location; match nothing in native Transaction
      txMatch._id = null;
    }

    // Aggregate sessions grouped by station
    const pipeline: any[] = [
      { $match: txMatch },
      {
        $lookup: {
          from: 'chargepoints',
          localField: 'chargePointId',
          foreignField: '_id',
          as: 'cp',
        },
      },
      {
        $addFields: {
          effectiveClientId: {
            $cond: [
              { $eq: [{ $type: '$clientId' }, 'missing'] },
              { $first: '$cp.clientId' },
              '$clientId',
            ],
          },
          cpDoc: { $first: '$cp' },
        },
      },
    ];

    if (targetClientId) {
      const clientOid = new Types.ObjectId(targetClientId);
      pipeline.push({
        $match: {
          $or: [
            { effectiveClientId: clientOid },
            { 'cpDoc.clientId': clientOid },
            { 'cpDoc.linkedClientIds': clientOid },
          ],
        },
      });
    }

    // Facet for station breakdown, daily breakdown, connector breakdown, and overall totals
    pipeline.push({
      $facet: {
        byStation: [
          {
            $group: {
              _id: '$chargePointId',
              cpId: { $first: '$cpDoc.cpId' },
              name: { $first: '$cpDoc.name' },
              address: { $first: '$cpDoc.address' },
              tariffPerKwh: { $first: '$cpDoc.tariffPerKwh' },
              stationFeePercent: { $first: '$cpDoc.feePercent' },
              sessions: { $sum: 1 },
              energyWh: { $sum: { $ifNull: ['$energyWh', 0] } },
              energyCost: { $sum: { $ifNull: ['$energyCost', 0] } },
              feeAmount: { $sum: { $ifNull: ['$feeAmount', 0] } },
              gross: { $sum: { $ifNull: ['$cost', 0] } },
            },
          },
          { $sort: { gross: -1 } },
        ],
        byDate: [
          {
            $group: {
              _id: {
                $dateToString: {
                  format: '%Y-%m-%d',
                  date: '$stopTimestamp',
                  timezone: '+08:00',
                },
              },
              sessions: { $sum: 1 },
              energyWh: { $sum: { $ifNull: ['$energyWh', 0] } },
              energyCost: { $sum: { $ifNull: ['$energyCost', 0] } },
              feeAmount: { $sum: { $ifNull: ['$feeAmount', 0] } },
              gross: { $sum: { $ifNull: ['$cost', 0] } },
            },
          },
          { $sort: { _id: 1 } },
        ],
        byConnector: [
          {
            $group: {
              _id: {
                chargePointId: '$chargePointId',
                connectorId: '$connectorId',
              },
              cpId: { $first: '$cpDoc.cpId' },
              stationName: { $first: '$cpDoc.name' },
              sessions: { $sum: 1 },
              energyWh: { $sum: { $ifNull: ['$energyWh', 0] } },
              gross: { $sum: { $ifNull: ['$cost', 0] } },
              feeAmount: { $sum: { $ifNull: ['$feeAmount', 0] } },
            },
          },
          { $sort: { gross: -1 } },
        ],
        recentSessions: [
          { $sort: { stopTimestamp: -1 } },
          { $limit: SUMMARY_SESSION_LIMIT },
          {
            $project: {
              _id: 1,
              chargePointId: 1,
              cpId: '$cpDoc.cpId',
              stationName: '$cpDoc.name',
              connectorId: 1,
              idTag: 1,
              vehicleModel: 1,
              startTimestamp: 1,
              stopTimestamp: 1,
              energyWh: 1,
              tariffPerKwh: 1,
              energyCost: 1,
              feePercent: 1,
              feeAmount: 1,
              cost: 1,
            },
          },
        ],
        totals: [
          {
            $group: {
              _id: null,
              sessions: { $sum: 1 },
              energyWh: { $sum: { $ifNull: ['$energyWh', 0] } },
              energyCost: { $sum: { $ifNull: ['$energyCost', 0] } },
              feeAmount: { $sum: { $ifNull: ['$feeAmount', 0] } },
              gross: { $sum: { $ifNull: ['$cost', 0] } },
            },
          },
        ],
      },
    });

    const [aggregateResult] = await Transaction.aggregate(pipeline);
    const summarySessions = aggregateResult?.recentSessions ?? [];
    const [paymentByTx, driverByTag] = await Promise.all([
      resolveSessionPayments(summarySessions),
      resolveSessionDrivers(summarySessions, {
        maskContacts: req.user?.role === 'CLIENT' || Boolean(req.user?.clientId),
      }),
    ]);

    // Fetch settlements and client details if client is filtered or known
    let clientInfo: any = null;
    let paidTotal = 0;
    let lastPaidAt: Date | null = null;

    if (targetClientId) {
      const [client, paidAgg] = await Promise.all([
        Client.findById(targetClientId).select('name businessRegister feePercent payoutAccount').lean(),
        Settlement.aggregate([
          { $match: { clientId: new Types.ObjectId(targetClientId) } },
          { $group: { _id: '$clientId', paid: { $sum: '$amount' }, lastPaidAt: { $max: '$paidAt' } } },
        ]),
      ]);
      clientInfo = client;
      if (paidAgg.length > 0) {
        paidTotal = round2(paidAgg[0].paid ?? 0);
        lastPaidAt = paidAgg[0].lastPaidAt ?? null;
      }
    }

    const rawTotals = aggregateResult?.totals?.[0] ?? {
      sessions: 0,
      energyWh: 0,
      energyCost: 0,
      feeAmount: 0,
      gross: 0,
    };

    let totalEnergyWh = rawTotals.energyWh ?? 0;
    let totalEnergyKwh = round2(totalEnergyWh / 1000);
    let totalGross = round2(rawTotals.gross ?? 0);
    let totalFee = round2(rawTotals.feeAmount ?? 0);
    let totalSessions = rawTotals.sessions ?? 0;

    // Format stations with calculation formulas
    const stations = (aggregateResult?.byStation ?? []).map((s: any) => {
      const wh = s.energyWh ?? 0;
      const kwh = round2(wh / 1000);
      const gross = round2(s.gross ?? 0);
      const fee = round2(s.feeAmount ?? 0);
      const net = round2(gross - fee);
      const energyCost = round2(s.energyCost ?? (gross - fee));
      const feePct = s.stationFeePercent ?? clientInfo?.feePercent ?? 0;

      const stationSessions = (aggregateResult?.recentSessions ?? [])
        .filter((tx: any) => String(tx.chargePointId) === String(s._id))
        .map((tx: any) => ({
          id: tx._id,
          connectorId: tx.connectorId,
          idTag: tx.idTag,
          vehicleModel: tx.vehicleModel,
          startTimestamp: tx.startTimestamp,
          stopTimestamp: tx.stopTimestamp,
          energyKwh: round2((tx.energyWh ?? 0) / 1000),
          tariffPerKwh: tx.tariffPerKwh,
          cost: round2(tx.cost ?? 0),
          feeAmount: round2(tx.feeAmount ?? 0),
          clientNet: round2((tx.cost ?? 0) - (tx.feeAmount ?? 0)),
          ...paymentFields(paymentByTx.get(tx._id)),
          ...driverFields(driverByTag.get(tx.idTag)),
        }));

      return {
        chargePointId: String(s._id),
        cpId: s.cpId ?? String(s._id),
        name: s.name ?? s.cpId ?? 'Станц',
        address: s.address ?? '',
        tariffPerKwh: s.tariffPerKwh ?? 0,
        sessionsCount: s.sessions,
        energyWh: wh,
        energyKwh: kwh,
        energyCost,
        feePercent: feePct,
        feeAmount: fee,
        gross,
        clientNet: net,
        sessions: stationSessions,
        formula: {
          kwhFormula: `${wh} Вт.ц ÷ 1,000 = ${kwh} кВт.ц`,
          grossFormula: `${kwh} кВт.ц × ${s.tariffPerKwh ?? 0}₮ = ${gross}₮ (хэрэглэгч төлсөн)`,
          feeFormula: `${gross}₮ × ${feePct}% = ${fee}₮ (Eplug шимтгэл)`,
          energyCostFormula: `${gross}₮ - ${fee}₮ = ${energyCost}₮ (харилцагчийн орлого)`,
          netFormula: `${gross}₮ - ${fee}₮ = ${net}₮`,
          summaryDisplay: `Хэрэглэгч төлсөн (${gross.toLocaleString()}₮): Харилцагч (${net.toLocaleString()}₮) + Eplug шимтгэл (${fee.toLocaleString()}₮)`,
        },
      };
    });

    // Include any native ChargePoints with 0 sessions in the period
    if (!ocpiOnlyLocationId) {
      const cpFilter: Record<string, unknown> = {};
      if (stationFilterId) {
        cpFilter._id = stationFilterId;
      } else if (targetClientId) {
        const clientOid = new Types.ObjectId(targetClientId);
        cpFilter.$or = [{ clientId: clientOid }, { linkedClientIds: clientOid }];
      }
      const allCps = await ChargePoint.find(cpFilter)
        .select('_id cpId name address tariffPerKwh feePercent')
        .lean();
      const seenStationIds = new Set(stations.map((s: any) => String(s.chargePointId)));
      for (const cp of allCps) {
        const idStr = String(cp._id);
        if (seenStationIds.has(idStr)) continue;
        const feePct = cp.feePercent ?? clientInfo?.feePercent ?? 0;
        stations.push({
          chargePointId: idStr,
          cpId: cp.cpId ?? idStr,
          name: cp.name ?? cp.cpId ?? 'Станц',
          address: cp.address ?? '',
          tariffPerKwh: cp.tariffPerKwh ?? 0,
          sessionsCount: 0,
          energyWh: 0,
          energyKwh: 0,
          energyCost: 0,
          feePercent: feePct,
          feeAmount: 0,
          gross: 0,
          clientNet: 0,
          sessions: [],
          formula: {
            kwhFormula: '0 Вт.ц ÷ 1,000 = 0 кВт.ц',
            grossFormula: `0 кВт.ц × ${cp.tariffPerKwh ?? 0}₮ = 0₮`,
            feeFormula: `0₮ × ${feePct}% = 0₮`,
            energyCostFormula: '0₮',
            netFormula: '0₮',
            summaryDisplay: 'Цэнэглэлт байхгүй',
          },
        });
      }
    }

    // Format daily breakdown
    const daily = (aggregateResult?.byDate ?? []).map((d: any) => {
      const wh = d.energyWh ?? 0;
      const kwh = round2(wh / 1000);
      const gross = round2(d.gross ?? 0);
      const fee = round2(d.feeAmount ?? 0);
      return {
        date: d._id,
        sessionsCount: d.sessions,
        energyWh: wh,
        energyKwh: kwh,
        gross,
        fee,
        net: round2(gross - fee),
      };
    });

    // Format connector breakdown
    const connectors = (aggregateResult?.byConnector ?? []).map((c: any) => {
      const wh = c.energyWh ?? 0;
      const gross = round2(c.gross ?? 0);
      const fee = round2(c.feeAmount ?? 0);
      return {
        chargePointId: String(c._id.chargePointId),
        connectorId: c._id.connectorId,
        cpId: c.cpId,
        stationName: c.stationName ?? c.cpId,
        sessionsCount: c.sessions,
        energyKwh: round2(wh / 1000),
        gross,
        fee,
        net: round2(gross - fee),
      };
    });

    // Format recent sessions list with calculations
    const recentSessions = (aggregateResult?.recentSessions ?? []).map((tx: any) => {
      const wh = tx.energyWh ?? 0;
      const kwh = round2(wh / 1000);
      const cost = round2(tx.cost ?? 0);
      const feeAmount = round2(tx.feeAmount ?? 0);
      const net = round2(cost - feeAmount);
      return {
        id: tx._id,
        chargePointId: String(tx.chargePointId),
        cpId: tx.cpId,
        stationName: tx.stationName ?? tx.cpId,
        connectorId: tx.connectorId,
        idTag: tx.idTag,
        vehicleModel: tx.vehicleModel,
        startTimestamp: tx.startTimestamp,
        stopTimestamp: tx.stopTimestamp,
        energyWh: wh,
        energyKwh: kwh,
        tariffPerKwh: tx.tariffPerKwh,
        energyCost: round2(tx.energyCost ?? (cost - feeAmount)),
        feePercent: tx.feePercent,
        feeAmount,
        cost,
        clientNet: net,
        ...paymentFields(paymentByTx.get(tx._id)),
        ...driverFields(driverByTag.get(tx.idTag)),
      };
    });

    // Include OCPI (charger.mn) completed sessions & locations when enabled
    if (env.OCPI_ENABLED) {
      let includeOcpi = true;
      const ocpiLocFilter: Record<string, unknown> = { connectionCode: CHARGER_MN_CODE };
      if (stationFilterId) {
        const filteredNative = stations.find((s: any) => String(s.chargePointId) === String(stationFilterId));
        if (filteredNative?.cpId) {
          ocpiLocFilter.mappedCpId = filteredNative.cpId;
        } else {
          includeOcpi = false;
        }
      } else if (targetClientId) {
        const clientOid = new Types.ObjectId(targetClientId);
        const clientCps = await ChargePoint.find({
          $or: [{ clientId: clientOid }, { linkedClientIds: clientOid }],
        })
          .select('cpId')
          .lean();
        const cpIds = clientCps.map((c) => c.cpId);
        if (cpIds.length === 0) {
          includeOcpi = false;
        } else {
          ocpiLocFilter.mappedCpId = { $in: cpIds };
        }
      }
      if (ocpiOnlyLocationId) {
        ocpiLocFilter.locationId = ocpiOnlyLocationId;
      }

      if (includeOcpi) {
        const ocpiLocs = await OcpiLocation.find(ocpiLocFilter).lean();
        const allowedLocIds = ocpiLocs.map((l) => l.locationId);
        const locById = new Map(ocpiLocs.map((l) => [l.locationId, l]));
        const nativeByCpId = new Map<string, any>(
          stations.filter((s: any) => s.cpId).map((s: any) => [String(s.cpId), s]),
        );

        const ocpiSessionFilter: Record<string, unknown> = {
          connectionCode: CHARGER_MN_CODE,
          status: 'COMPLETED',
        };
        if (stationFilterId || targetClientId || ocpiOnlyLocationId) {
          if (allowedLocIds.length === 0) {
            ocpiSessionFilter.locationId = '__none__';
          } else {
            ocpiSessionFilter.locationId = { $in: allowedLocIds };
          }
        }
        if (Object.keys(stop).length > 0) {
          ocpiSessionFilter.$or = [
            { endDateTime: stop },
            { endDateTime: null, lastUpdated: stop },
            { endDateTime: { $exists: false }, lastUpdated: stop },
          ];
        }

        const ocpiSessions = await OcpiSession.find(ocpiSessionFilter)
          .sort({ endDateTime: -1, lastUpdated: -1 })
          .lean();

        const ocpiByStation = new Map<
          string,
          {
            locationId: string;
            name: string;
            address: string;
            sessionsCount: number;
            energyWh: number;
            gross: number;
            sessions: any[];
          }
        >();
        const dailyMap = new Map<string, any>(daily.map((d: any) => [d.date, d]));
        const connectorMap = new Map<string, any>(
          connectors.map((c: any) => [`${c.chargePointId}:${c.connectorId}`, c]),
        );

        for (const s of ocpiSessions) {
          const locId = s.locationId || 'unknown';
          const loc = locById.get(locId);
          const mappedNative = loc?.mappedCpId ? nativeByCpId.get(loc.mappedCpId) : undefined;
          const targetStationId = mappedNative ? String(mappedNative.chargePointId) : `ocpi-${locId}`;
          const targetCpId = mappedNative ? String(mappedNative.cpId) : loc?.mappedCpId || locId;
          const targetName = mappedNative
            ? String(mappedNative.name)
            : `${loc?.customName || loc?.name || locId} (charger.mn)`;

          const kwh = round2(s.priceAdjusted?.real_kwh ?? s.kwh ?? s.stopKw ?? 0);
          const wh = Math.round(kwh * 1000);
          const cost = round2(s.priceAdjusted?.real_amount ?? s.totalCost?.incl_vat ?? s.stopPrice ?? 0);
          const stopDt = s.endDateTime ?? s.lastUpdated ?? s.startDateTime ?? new Date();
          const connectorNum = Number.parseInt(String(s.connectorId ?? '1'), 10) || 1;
          const idTag = (s.cdrToken as { uid?: string } | undefined)?.uid ?? '';

          totalSessions += 1;
          totalEnergyWh += wh;
          totalEnergyKwh = round2(totalEnergyKwh + kwh);
          totalGross = round2(totalGross + cost);

          const mappedSession = {
            id: String(s._id),
            chargePointId: targetStationId,
            cpId: targetCpId,
            stationName: targetName,
            connectorId: connectorNum,
            idTag,
            vehicleModel: undefined,
            startTimestamp: s.startDateTime ?? stopDt,
            stopTimestamp: stopDt,
            energyWh: wh,
            energyKwh: kwh,
            tariffPerKwh: kwh > 0 ? Math.round(cost / kwh) : 0,
            energyCost: cost,
            feePercent: 0,
            feeAmount: 0,
            cost,
            clientNet: cost,
            paymentMethod: 'WALLET',
            walletPaid: cost,
            directPaid: 0,
            driverName: '',
            driverPhone: '',
          };

          if (mappedNative) {
            // Merge into existing native ChargePoint row (avoid duplicate station rows)
            mappedNative.sessionsCount += 1;
            mappedNative.energyWh += wh;
            mappedNative.energyKwh = round2(mappedNative.energyWh / 1000);
            mappedNative.gross = round2((mappedNative.gross ?? 0) + cost);
            mappedNative.energyCost = round2((mappedNative.energyCost ?? 0) + cost);
            mappedNative.clientNet = round2((mappedNative.clientNet ?? 0) + cost);
            mappedNative.sessions.push(mappedSession);
          } else {
            const stAgg = ocpiByStation.get(targetStationId) ?? {
              locationId: locId,
              name: targetName,
              address: loc?.address ?? '',
              sessionsCount: 0,
              energyWh: 0,
              gross: 0,
              sessions: [],
            };
            stAgg.sessionsCount += 1;
            stAgg.energyWh += wh;
            stAgg.gross = round2(stAgg.gross + cost);
            stAgg.sessions.push(mappedSession);
            ocpiByStation.set(targetStationId, stAgg);
          }

          if (recentSessions.length < SUMMARY_SESSION_LIMIT) {
            recentSessions.push(mappedSession);
          }

          const ubDate = new Date(new Date(stopDt).getTime() + 8 * 60 * 60 * 1000)
            .toISOString()
            .slice(0, 10);
          const dRow = dailyMap.get(ubDate) ?? {
            date: ubDate,
            sessionsCount: 0,
            energyWh: 0,
            energyKwh: 0,
            gross: 0,
            fee: 0,
            net: 0,
          };
          dRow.sessionsCount += 1;
          dRow.energyWh += wh;
          dRow.energyKwh = round2(dRow.energyKwh + kwh);
          dRow.gross = round2(dRow.gross + cost);
          dRow.net = round2(dRow.net + cost);
          dailyMap.set(ubDate, dRow);

          const connKey = `${targetStationId}:${connectorNum}`;
          const cRow = connectorMap.get(connKey) ?? {
            chargePointId: targetStationId,
            connectorId: connectorNum,
            cpId: targetCpId,
            stationName: targetName,
            sessionsCount: 0,
            energyKwh: 0,
            gross: 0,
            fee: 0,
            net: 0,
          };
          cRow.sessionsCount += 1;
          cRow.energyKwh = round2(cRow.energyKwh + kwh);
          cRow.gross = round2(cRow.gross + cost);
          cRow.net = round2(cRow.net + cost);
          connectorMap.set(connKey, cRow);
        }

        // Only add unmapped OCPI locations that don't already have a native ChargePoint row
        for (const loc of ocpiLocs) {
          if (loc.mappedCpId && nativeByCpId.has(loc.mappedCpId)) continue;
          const stationKey = `ocpi-${loc.locationId}`;
          if (!ocpiByStation.has(stationKey)) {
            ocpiByStation.set(stationKey, {
              locationId: loc.locationId,
              name: `${loc.customName || loc.name || loc.locationId} (charger.mn)`,
              address: loc.address ?? '',
              sessionsCount: 0,
              energyWh: 0,
              gross: 0,
              sessions: [],
            });
          }
        }

        for (const [stationKey, st] of ocpiByStation.entries()) {
          const kwh = round2(st.energyWh / 1000);
          stations.push({
            chargePointId: stationKey,
            cpId: locById.get(st.locationId)?.mappedCpId || st.locationId,
            name: st.name,
            address: st.address,
            tariffPerKwh: 0,
            sessionsCount: st.sessionsCount,
            energyWh: st.energyWh,
            energyKwh: kwh,
            energyCost: st.gross,
            feePercent: 0,
            feeAmount: 0,
            gross: st.gross,
            clientNet: st.gross,
            sessions: st.sessions,
            formula: {
              kwhFormula: `${st.energyWh} Вт.ц ÷ 1,000 = ${kwh} кВт.ц`,
              grossFormula: `${st.gross}₮ (OCPI роуминг)`,
              feeFormula: '0₮',
              energyCostFormula: `${st.gross}₮`,
              netFormula: `${st.gross}₮`,
              summaryDisplay: `OCPI (charger.mn): ${st.gross.toLocaleString()}₮`,
            },
          });
        }

        stations.sort((a: any, b: any) => (b.gross ?? 0) - (a.gross ?? 0));
        daily.splice(0, daily.length, ...[...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)));
        connectors.splice(0, connectors.length, ...[...connectorMap.values()].sort((a, b) => b.gross - a.gross));
        recentSessions.sort(
          (a: any, b: any) => new Date(b.stopTimestamp).getTime() - new Date(a.stopTimestamp).getTime(),
        );
      }
    }

    const totalNet = round2(totalGross - totalFee);
    const outstanding = round2(totalNet - paidTotal);

    // Breakdown by payment method, over the sessions returned above.
    const byPaymentMap = new Map<
      string,
      { method: string; sessionsCount: number; energyKwh: number; gross: number; walletPaid: number; directPaid: number }
    >();
    for (const s of recentSessions) {
      const b = byPaymentMap.get(s.paymentMethod) ?? {
        method: s.paymentMethod,
        sessionsCount: 0,
        energyKwh: 0,
        gross: 0,
        walletPaid: 0,
        directPaid: 0,
      };
      b.sessionsCount += 1;
      b.energyKwh = round2(b.energyKwh + s.energyKwh);
      b.gross = round2(b.gross + s.cost);
      b.walletPaid = round2(b.walletPaid + s.walletPaid);
      b.directPaid = round2(b.directPaid + s.directPaid);
      byPaymentMap.set(s.paymentMethod, b);
    }
    const byPaymentMethod = [...byPaymentMap.values()].sort((a, b) => b.gross - a.gross);

    res.json({
      period: {
        from: q.from ?? null,
        to: q.to ?? null,
      },
      client: clientInfo
        ? {
            id: String(clientInfo._id),
            name: clientInfo.name,
            businessRegister: clientInfo.businessRegister,
            feePercent: clientInfo.feePercent,
            payoutAccount: clientInfo.payoutAccount,
          }
        : null,
      totals: {
        sessionsCount: totalSessions,
        energyWh: totalEnergyWh,
        energyKwh: totalEnergyKwh,
        gross: totalGross,
        fee: totalFee,
        net: totalNet,
        paidTotal,
        outstanding,
        lastPaidAt,
        averageSessionKwh: totalSessions > 0 ? round2(totalEnergyKwh / totalSessions) : 0,
        averageSessionCost: totalSessions > 0 ? round2(totalGross / totalSessions) : 0,
      },
      formulasGuide: {
        energy: 'Эрчим хүч (кВт.ц) = Тоолуурын заалт (Вт.ц) ÷ 1,000',
        gross: 'Борлуулалтын нийт дүн (₮) = Цэнэглэсэн кВт.ц × Тариф (хэрэглэгчийн төлөх дүн)',
        fee: 'Eplug үйлчилгээний шимтгэл (₮) = Нийт борлуулалт × Шимтгэлийн хувь (%)',
        energyCost: 'Харилцагчийн орлого (₮) = Нийт борлуулалт - Eplug шимтгэл',
        clientNet: 'Харилцагчид олгох цэвэр орлого (₮) = Нийт борлуулалт - Шимтгэл',
        outstanding: 'Шилжүүлэх үлдэгдэл тооцоо (₮) = Харилцагчийн нийт цэвэр орлого - Шилжүүлсэн төлөлт',
      },
      stations,
      daily,
      connectors,
      recentSessions,
      byPaymentMethod,
      /** True when the period has more sessions than were returned per-session. */
      sessionsTruncated: totalSessions > recentSessions.length,
    });
  }),
);

const sessionsExportSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  chargePointId: z.string().min(1),
});

/**
 * GET /api/reports/sessions-export?chargePointId=&from=&to=
 * Every completed session of one station in the period (no 500-row cap), joined
 * with the driver account, the charge card and the payment that funded it.
 * Station-owner (CLIENT) accounts get driver contacts masked.
 */
reportsRouter.get(
  '/sessions-export',
  validate(sessionsExportSchema, 'query'),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as z.infer<typeof sessionsExportSchema>;
    const isClientUser = req.user?.role === 'CLIENT' || Boolean(req.user?.clientId);

    const cp = await ChargePoint.findOne(
      isValidObjectId(q.chargePointId) ? { _id: q.chargePointId } : { cpId: q.chargePointId },
    ).lean();
    if (!cp) throw badRequest('Charge point not found');

    const clientDoc = cp.clientId
      ? await Client.findById(cp.clientId).select('_id name businessRegister feePercent').lean()
      : null;

    const match: Record<string, unknown> = { chargePointId: cp._id, status: 'Completed' };

    if (isClientUser) {
      const clientId = String(req.user?.clientId ?? '');
      const isOwner = String(cp.clientId ?? '') === clientId;
      const isLinked = (cp.linkedClientIds ?? []).some((cid) => String(cid) === clientId);
      if (!clientId || (!isOwner && !isLinked)) throw forbidden('Access denied for this station');
      // A linked (non-owner) client only sees the sessions billed to them.
      if (!isOwner) match.clientId = new Types.ObjectId(clientId);
    }

    const stop: Record<string, Date> = {};
    if (q.from) stop.$gte = q.from;
    if (q.to) stop.$lt = q.to;
    if (Object.keys(stop).length) match.stopTimestamp = stop;

    const txs = await Transaction.find(match).sort({ stopTimestamp: 1 }).lean();
    const payInfoByTx = await resolveSessionPayments(txs);

    const tagIds = [...new Set(txs.map((t) => t.idTag).filter(Boolean))];
    const [tags, payments] = await Promise.all([
      IdTag.find({ _id: { $in: tagIds } }).lean(),
      Payment.find({ transactionId: { $in: txs.map((t) => t._id) } })
        .select('transactionId provider status paidAmount amount paidAt')
        .lean(),
    ]);

    const tagMap = new Map(tags.map((t) => [String(t._id), t]));
    const driverIds = tags
      .filter((t) => t.walletOwnerType === 'USER' && t.walletOwnerId && isValidObjectId(t.walletOwnerId))
      .map((t) => String(t.walletOwnerId));
    const drivers = await DriverUser.find({
      $or: [{ idTag: { $in: tagIds } }, { _id: { $in: driverIds } }],
    })
      .select('name phone email idTag vehicleBrand vehicleModel isInternal')
      .lean();
    const driverById = new Map(drivers.map((d) => [String(d._id), d]));
    const driverByTag = new Map(drivers.filter((d) => d.idTag).map((d) => [String(d.idTag), d]));

    const paymentByTx = new Map<number, (typeof payments)[number]>();
    for (const p of payments) {
      if (p.transactionId == null) continue;
      const prev = paymentByTx.get(p.transactionId);
      // A session can have several invoices; prefer the paid one.
      if (!prev || p.status === 'PAID') paymentByTx.set(p.transactionId, p);
    }

    const sessions = txs.map((t) => {
      const tag = tagMap.get(t.idTag);
      const driver =
        driverByTag.get(t.idTag) ??
        (tag?.walletOwnerType === 'USER' && tag.walletOwnerId
          ? driverById.get(String(tag.walletOwnerId))
          : undefined);
      const payment = paymentByTx.get(t._id);
      const energyKwh = round2((t.energyWh ?? 0) / 1000);
      const durationMin =
        t.stopTimestamp && t.startTimestamp
          ? Math.round((new Date(t.stopTimestamp).getTime() - new Date(t.startTimestamp).getTime()) / 60000)
          : null;
      const cost = round2(t.cost ?? 0);
      const fee = round2(t.feeAmount ?? 0);
      const phone = driver?.phone ?? tag?.ownerPhone ?? '';
      const email = driver?.email ?? tag?.ownerEmail ?? '';
      const vehicle =
        [driver?.vehicleBrand, driver?.vehicleModel].filter(Boolean).join(' ') || t.vehicleModel || '';

      return {
        id: t._id,
        connectorId: t.connectorId,
        idTag: t.idTag,
        driverName: driver?.name ?? tag?.ownerName ?? tag?.label ?? '',
        driverPhone: isClientUser ? maskPhone(phone) : phone,
        driverEmail: isClientUser ? '' : email,
        driverType: driver ? (driver.isInternal ? 'Дотоод' : 'Апп хэрэглэгч') : tag ? 'Карт' : 'Тодорхойгүй',
        vehicle,
        vehicleVin: isClientUser ? '' : (t.vehicleVin ?? ''),
        vehicleBatteryKwh: t.vehicleBatteryKwh ?? null,
        startTimestamp: t.startTimestamp,
        stopTimestamp: t.stopTimestamp ?? null,
        durationMin,
        meterStartWh: t.meterStart,
        meterStopWh: t.meterStop ?? null,
        energyKwh,
        avgPowerKw: durationMin && durationMin > 0 ? round2(energyKwh / (durationMin / 60)) : null,
        startSocPercent: t.startSocPercent ?? null,
        endSocPercent: t.lastSocPercent ?? null,
        tariffPerKwh: t.tariffPerKwh ?? null,
        energyCost: round2(t.energyCost ?? cost - fee),
        feePercent: t.feePercent ?? 0,
        feeAmount: fee,
        cost,
        clientNet: round2(cost - fee),
        stopReason: t.stopReason ?? '',
        startedRemotely: Boolean(t.startedRemotely),
        paymentProvider: payment?.provider ?? '',
        paymentStatus: payment?.status ?? '',
        paidAmount: payment ? round2(payment.paidAmount ?? 0) : null,
        ...paymentFields(payInfoByTx.get(t._id)),
        ebarimtStatus: t.ebarimt?.status ?? '',
        ebarimtReceiptId: t.ebarimt?.receiptId ?? '',
        refundAmount: t.refund?.amount != null ? round2(t.refund.amount) : null,
        stationError: t.stationError?.errorCode ?? '',
        stationErrorVendorCode: t.stationError?.vendorErrorCode ?? '',
        stationErrorTitle:
          describeStationFault(t.stationError?.errorCode, t.stationError?.vendorErrorCode)?.mn.title ?? '',
      };
    });

    const totalWh = txs.reduce((a, t) => a + (t.energyWh ?? 0), 0);
    const gross = round2(sessions.reduce((a, s) => a + s.cost, 0));
    const fee = round2(sessions.reduce((a, s) => a + s.feeAmount, 0));

    res.json({
      station: {
        id: String(cp._id),
        cpId: cp.cpId,
        name: cp.name ?? cp.cpId,
        address: cp.address ?? '',
        vendor: cp.chargePointVendor ?? '',
        model: cp.chargePointModel ?? '',
        serialNumber: cp.chargePointSerialNumber ?? '',
        tariffPerKwh: cp.tariffPerKwh ?? null,
        tariffZones: cp.tariffZones ?? [],
      },
      client: clientDoc
        ? {
            id: String(clientDoc._id),
            name: clientDoc.name,
            businessRegister: clientDoc.businessRegister,
            feePercent: clientDoc.feePercent,
          }
        : null,
      period: { from: q.from ?? null, to: q.to ?? null },
      contactsMasked: isClientUser,
      totals: {
        sessionsCount: sessions.length,
        driversCount: new Set(sessions.map((s) => s.idTag)).size,
        energyKwh: round2(totalWh / 1000),
        gross,
        fee,
        net: round2(gross - fee),
      },
      sessions,
    });
  }),
);

// ---------------------------------------------------------------------------
// Persisted Station Groups, Report Presets (meters, owners, recipients) & Bank Accounts
// ---------------------------------------------------------------------------

reportsRouter.get(
  '/presets',
  asyncHandler(async (_req, res) => {
    await ensureDefaultReportBankAccounts();
    const [presets, bankAccounts] = await Promise.all([
      ReportPreset.find().sort({ updatedAt: -1 }).lean(),
      ReportBankAccount.find().sort({ createdAt: 1 }).lean(),
    ]);
    const mapPreset = (p: Record<string, unknown>) => ({
      ...p,
      id: String(p._id),
    });
    res.json({
      presets: presets.map(mapPreset),
      bankAccounts: bankAccounts.map((a) => ({ ...a, id: String(a._id) })),
    });
  }),
);

const upsertPresetSchema = z.object({
  key: z.string().trim().min(1),
  name: z.string().trim().optional().default(''),
  isGroup: z.boolean().optional().default(false),
  stationIds: z.array(z.string()).optional().default([]),
  stationOwner: z.string().trim().optional().default(''),
  siteOwner: z.string().trim().optional().default(''),
  meters: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  simCost: z.string().optional().default('5000'),
  extraCosts: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  recipients: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  lastPeriodEnd: z.string().optional(),
  end: z.string().optional().default(''),
});

reportsRouter.put(
  '/presets',
  validate(upsertPresetSchema, 'body'),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof upsertPresetSchema>;
    const updatedBy = req.user?.email ?? req.user?.id ?? 'admin';
    const preset = await ReportPreset.findOneAndUpdate(
      { key: body.key },
      {
        $set: {
          name: body.name,
          isGroup: body.isGroup,
          stationIds: body.stationIds,
          stationOwner: body.stationOwner,
          siteOwner: body.siteOwner,
          meters: body.meters,
          simCost: body.simCost,
          extraCosts: body.extraCosts,
          recipients: body.recipients,
          ...(body.lastPeriodEnd !== undefined ? { lastPeriodEnd: body.lastPeriodEnd } : {}),
          end: body.end,
          updatedBy,
        },
      },
      { upsert: true, new: true },
    );
    res.json({ preset });
  }),
);

reportsRouter.delete(
  '/presets/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (isValidObjectId(id)) {
      await ReportPreset.deleteOne({ $or: [{ _id: id }, { key: id }] });
    } else {
      await ReportPreset.deleteOne({ key: id });
    }
    res.status(204).end();
  }),
);

const createBankAccountSchema = z.object({
  name: z.string().trim().min(1),
  bank: z.string().trim().optional().default(''),
  account: z.string().trim().min(1),
});

reportsRouter.post(
  '/bank-accounts',
  validate(createBankAccountSchema, 'body'),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createBankAccountSchema>;
    const updatedBy = req.user?.email ?? req.user?.id ?? 'admin';
    const doc = await ReportBankAccount.create({
      name: body.name,
      bank: body.bank,
      account: body.account,
      updatedBy,
    });
    res.status(201).json({ bankAccount: doc });
  }),
);

reportsRouter.delete(
  '/bank-accounts/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!isValidObjectId(id)) throw badRequest('Invalid bank account id');
    await ReportBankAccount.deleteOne({ _id: id });
    res.status(204).end();
  }),
);

// ---------------------------------------------------------------------------
// Persisted Station Profit Allocation Config & Monthly Electricity / Meter Readings
// ---------------------------------------------------------------------------

function resolveYearMonth(raw?: unknown): string {
  if (typeof raw === 'string' && /^\d{4}-\d{2}$/.test(raw.trim())) {
    return raw.trim();
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

reportsRouter.get(
  '/profit-configs',
  asyncHandler(async (req, res) => {
    if (req.user?.role === 'CLIENT') throw forbidden('Admin only');
    const yearMonth = resolveYearMonth(req.query.yearMonth);

    const [configs, monthly, priorMonths] = await Promise.all([
      StationProfitConfig.find({}).lean(),
      StationMonthlyElectricity.find({ yearMonth }).lean(),
      StationMonthlyElectricity.find({ yearMonth: { $lt: yearMonth } })
        .sort({ yearMonth: -1 })
        .lean(),
    ]);

    const previousReadings: Record<
      string,
      { yearMonth: string; dayCurr: number | null; peakCurr: number | null; nightCurr: number | null }
    > = {};
    for (const row of priorMonths) {
      if (!previousReadings[row.chargePointId]) {
        previousReadings[row.chargePointId] = {
          yearMonth: row.yearMonth,
          dayCurr: row.dayCurr ?? null,
          peakCurr: row.peakCurr ?? null,
          nightCurr: row.nightCurr ?? null,
        };
      }
    }

    res.json({
      yearMonth,
      configs: configs.map((c) => ({ ...c, id: String(c._id) })),
      monthly: monthly.map((m) => ({ ...m, id: String(m._id) })),
      previousReadings,
    });
  }),
);

const upsertProfitConfigSchema = z.object({
  yearMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  useMeterCalc: z.boolean().default(false),
  meterCoeff: z.number().min(1).default(40),
  dayTariff: z.number().min(0).default(278),
  peakTariff: z.number().min(0).default(417),
  nightTariff: z.number().min(0).default(168),
  vatPercent: z.number().min(0).default(10),
  baseFeePct: z.number().min(0).max(100).default(1),
  extraCost: z.number().min(0).default(0),
  splits: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().trim().min(1),
        percent: z.number().min(0).max(100),
      }),
    )
    .default([]),
  investment: z.number().min(0).default(0),
  dayCost: z.number().min(0).default(0),
  eveningCost: z.number().min(0).default(0),
  nightCost: z.number().min(0).default(0),
  dayPrev: z.number().min(0).nullable().optional().default(null),
  dayCurr: z.number().min(0).nullable().optional().default(null),
  dayDiff: z.number().min(0).default(0),
  peakPrev: z.number().min(0).nullable().optional().default(null),
  peakCurr: z.number().min(0).nullable().optional().default(null),
  peakDiff: z.number().min(0).default(0),
  nightPrev: z.number().min(0).nullable().optional().default(null),
  nightCurr: z.number().min(0).nullable().optional().default(null),
  nightDiff: z.number().min(0).default(0),
});

reportsRouter.put(
  '/profit-configs/:chargePointId',
  validate(upsertProfitConfigSchema, 'body'),
  asyncHandler(async (req, res) => {
    const { chargePointId } = req.params;
    if (!chargePointId) throw badRequest('chargePointId is required');

    if (req.user?.role === 'CLIENT') {
      throw forbidden('Admin only');
    }

    const body = req.body as z.infer<typeof upsertProfitConfigSchema>;
    const yearMonth = resolveYearMonth(body.yearMonth);
    const updatedBy = req.user?.email ?? req.user?.id ?? 'admin';

    const [config, monthly] = await Promise.all([
      StationProfitConfig.findOneAndUpdate(
        { chargePointId },
        {
          $set: {
            useMeterCalc: body.useMeterCalc,
            meterCoeff: body.meterCoeff,
            dayTariff: body.dayTariff,
            peakTariff: body.peakTariff,
            nightTariff: body.nightTariff,
            vatPercent: body.vatPercent,
            baseFeePct: body.baseFeePct,
            extraCost: body.extraCost,
            splits: body.splits,
            investment: body.investment,
            updatedBy,
          },
        },
        { upsert: true, new: true },
      ),
      StationMonthlyElectricity.findOneAndUpdate(
        { chargePointId, yearMonth },
        {
          $set: {
            dayCost: body.dayCost,
            eveningCost: body.eveningCost,
            nightCost: body.nightCost,
            dayPrev: body.dayPrev ?? null,
            dayCurr: body.dayCurr ?? null,
            dayDiff: body.dayDiff,
            peakPrev: body.peakPrev ?? null,
            peakCurr: body.peakCurr ?? null,
            peakDiff: body.peakDiff,
            nightPrev: body.nightPrev ?? null,
            nightCurr: body.nightCurr ?? null,
            nightDiff: body.nightDiff,
            updatedBy,
          },
        },
        { upsert: true, new: true },
      ),
    ]);

    res.json({ config, monthly, yearMonth });
  }),
);
