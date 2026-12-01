import type { Types } from 'mongoose';
import { ChargePoint } from '../models/ChargePoint';
import { MeterValue } from '../models/MeterValue';
import { Transaction } from '../models/Transaction';
import { Connector } from '../models/Connector';
import { StationInputTelemetry } from '../models/StationInputTelemetry';
import { bus } from '../realtime/events';
import type { MeterValueEntry } from '../ocpp/schemas/common';
import { applySessionCost, capCostToBalance } from './pricing.service';
import { env } from '../config/env';
import { ocppLogger } from '../lib/logger';
import { connectionManager } from '../ocpp/manager';
import { resolveWalletOwnerForIdTag, balanceOf, isInternalTag } from './wallet.service';
import { evaluateTelemetryAlerts } from './powerMonitoring.service';
import {
  buildPartnerSessionPayload,
  canSendThrottledSessionUpdate,
  emitPartnerWebhook,
} from './partnerWebhook.service';

function toWh(value: number, unit?: string): number {
  return unit === 'kWh' ? value * 1000 : value;
}

function toW(value: number, unit?: string): number {
  return unit === 'kW' ? value * 1000 : value;
}

interface Extracted {
  energyWh?: number;
  powerW?: number;
  socPercent?: number;
  voltageV?: number;
  currentA?: number;
  temperatureC?: number;
  frequencyHz?: number;
  location?: string;
}

const PHASES = ['L1', 'L2', 'L3'];
const lastRemoteStopAttempts = new Map<number, number>();

/**
 * The station total for one measurand. Stations often list per-phase values
 * (L1/L2/L3, L1-N…) next to — or before — the total, so a value with a phase
 * is never taken as the total. Without a total, the three phases are summed.
 * For single-phase chargers or simulators reporting only L1, the reported phase is used.
 */
function total(
  values: MeterValueEntry['sampledValue'],
  measurand: string,
  convert: (value: number, unit?: string) => number,
): number | undefined {
  const matching = values.filter(
    (sv) => (sv.measurand ?? 'Energy.Active.Import.Register') === measurand && Number.isFinite(Number(sv.value)),
  );
  if (matching.length === 0) return undefined;

  const whole = matching.find((sv) => !sv.phase);
  if (whole) return convert(Number(whole.value), whole.unit);

  const perPhase = PHASES.map((p) => matching.find((sv) => sv.phase === p || sv.phase === `${p}-N`));
  if (perPhase.every(Boolean)) {
    return perPhase.reduce((sum, sv) => sum + convert(Number(sv!.value), sv!.unit), 0);
  }

  // Single-phase fallback (e.g. only L1 provided by simulator or 1-phase AC station)
  const present = matching.filter((sv) => sv.phase);
  if (present.length > 0) {
    return present.reduce((sum, sv) => sum + convert(Number(sv.value), sv.unit), 0);
  }

  return undefined;
}

function extract(entry: MeterValueEntry): Extracted {
  const vMatch = entry.sampledValue.find((sv) => sv.measurand === 'Voltage' && Number.isFinite(Number(sv.value)));
  const cMatch = entry.sampledValue.filter((sv) => sv.measurand === 'Current.Import' && Number.isFinite(Number(sv.value)));
  const currentTotal = cMatch.length > 0 ? cMatch.reduce((sum, sv) => sum + Number(sv.value), 0) : undefined;
  const tempMatch = entry.sampledValue.find((sv) => sv.measurand === 'Temperature' && Number.isFinite(Number(sv.value)));
  const freqMatch = entry.sampledValue.find((sv) => sv.measurand === 'Frequency' && Number.isFinite(Number(sv.value)));
  const inletMatch = entry.sampledValue.find((sv) => sv.location === 'Inlet');

  return {
    // Only the cumulative register says where the meter stands; an Interval
    // sample is a delta and would rewind the session's energy.
    energyWh: total(entry.sampledValue, 'Energy.Active.Import.Register', toWh),
    powerW: total(entry.sampledValue, 'Power.Active.Import', toW),
    socPercent: entry.sampledValue
      .filter((sv) => sv.measurand === 'SoC' && Number.isFinite(Number(sv.value)))
      .map((sv) => Number(sv.value))[0],
    voltageV: vMatch ? Number(vMatch.value) : undefined,
    currentA: currentTotal !== undefined ? Math.round(currentTotal * 10) / 10 : undefined,
    temperatureC: tempMatch ? Number(tempMatch.value) : undefined,
    frequencyHz: freqMatch ? Number(freqMatch.value) : undefined,
    location: inletMatch ? 'Inlet' : entry.sampledValue[0]?.location,
  };
}

/**
 * Persist a batch of MeterValue entries and roll the latest readings up onto
 * the transaction and connector documents for cheap dashboard queries.
 */
export async function storeMeterValues(
  chargePointId: Types.ObjectId,
  cpId: string,
  connectorId: number,
  transactionId: number | undefined,
  entries: MeterValueEntry[],
): Promise<void> {
  if (entries.length === 0) return;

  const docs = entries.map((entry) => ({
    chargePointId,
    connectorId,
    transactionId: transactionId ?? null,
    timestamp: entry.timestamp,
    sampledValue: entry.sampledValue.map((sv) => ({
      ...sv,
      numericValue: Number.isFinite(Number(sv.value)) ? Number(sv.value) : undefined,
    })),
  }));

  await MeterValue.insertMany(docs, { ordered: false });

  // Use the newest entry for the denormalised rollups.
  const latest = entries.reduce((a, b) => (a.timestamp > b.timestamp ? a : b));
  const { energyWh, powerW, socPercent, voltageV, currentA, temperatureC, frequencyHz, location } = extract(latest);

  // If this sample is from an upstream/inlet meter or connectorId 0, store station input telemetry
  if (location === 'Inlet' || (connectorId === 0 && powerW !== undefined && powerW > 0)) {
    const inputPowerKW = Math.round(((powerW ?? 0) / 1000) * 10) / 10;
    const inputEnergyKWh = energyWh !== undefined ? Math.round((energyWh / 1000) * 10) / 10 : undefined;
    void StationInputTelemetry.create({
      chargePointId,
      cpId,
      timestamp: latest.timestamp,
      inputPowerKW,
      inputEnergyKWh,
      voltageV,
      currentA,
      frequencyHz,
      measurementSource: location === 'Inlet' ? 'OCPP_INLET' : 'STATION_CONNECTOR_0',
      qualityStatus: 'GOOD',
    }).catch(() => undefined);
  }

  const connectorUpdate: Record<string, unknown> = {
    lastTelemetryAt: latest.timestamp,
    lastTelemetryQuality: 'GOOD',
  };
  if (energyWh !== undefined) connectorUpdate.lastMeterWh = energyWh;
  if (powerW !== undefined) connectorUpdate.lastPowerW = powerW;
  if (socPercent !== undefined) connectorUpdate.lastSocPercent = socPercent;
  if (voltageV !== undefined) connectorUpdate.lastVoltageV = voltageV;
  if (currentA !== undefined) connectorUpdate.lastCurrentA = currentA;
  if (temperatureC !== undefined) connectorUpdate.lastTemperatureC = temperatureC;
  if (frequencyHz !== undefined) connectorUpdate.lastFrequencyHz = frequencyHz;

  if (Object.keys(connectorUpdate).length > 0) {
    await Connector.updateOne(
      { chargePointId, connectorId },
      { $set: connectorUpdate },
      { upsert: false },
    ).catch(() => undefined);
  }

  let tx =
    transactionId !== undefined && transactionId > 0
      ? await Transaction.findById(transactionId)
      : null;
  if (!tx && connectorId > 0) {
    tx = await Transaction.findOne({ chargePointId, connectorId, status: 'Active' });
  }
  if (tx && tx.status === 'Active') {
      const prevMeterWh = tx.lastMeterWh ?? tx.meterStart;
      const prevTime = tx.lastMeterValueAt;
      if (energyWh !== undefined) {
        tx.lastMeterWh = energyWh;
        tx.energyWh = Math.max(0, Math.round(energyWh - tx.meterStart));
        applySessionCost(tx);
      }
      if (powerW !== undefined) {
        tx.lastPowerW = powerW;
      } else if (energyWh !== undefined && prevTime) {
        const dtSeconds =
          (new Date(latest.timestamp).getTime() - new Date(prevTime).getTime()) / 1000;
        if (dtSeconds > 0 && dtSeconds <= 120) {
          const deltaWh = energyWh - prevMeterWh;
          if (deltaWh >= 0) {
            tx.lastPowerW = Math.round((deltaWh / dtSeconds) * 3600);
          }
        }
      }
      if (socPercent !== undefined) tx.lastSocPercent = socPercent;
      // DC chargers report SoC 0 until the car's BMS handshake completes, so a
      // 0 is "not known yet", never the start. A start already stored as 0 is
      // repaired from the earliest real reading on record.
      if (!tx.startSocPercent) {
        const batchFirst = [...entries]
          .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
          .map((e) => extract(e).socPercent)
          .find((v) => v !== undefined && v > 0);
        if (batchFirst !== undefined) {
          const earliest = await MeterValue.findOne({
            transactionId: tx._id,
            sampledValue: { $elemMatch: { measurand: 'SoC', numericValue: { $gt: 0 } } },
          })
            .sort({ timestamp: 1 })
            .lean()
            .catch(() => null);
          const recorded = earliest?.sampledValue.find(
            (sv) => sv.measurand === 'SoC' && (sv.numericValue ?? 0) > 0,
          )?.numericValue;
          tx.startSocPercent = recorded ?? batchFirst;
        }
      }
      tx.lastMeterValueAt = latest.timestamp;

      // Check driver wallet balance to preemptively stop session before running into negative balance/debt
      if (
        env.WALLET_ENABLED &&
        typeof tx.cost === 'number' &&
        tx.cost > 0
      ) {
        try {
          const isInternal = await isInternalTag(tx.idTag);
          const owner = await resolveWalletOwnerForIdTag(tx.idTag);
          // CLIENT ownerType and internal cards charge without prepaid balance cut-off
          if (!isInternal && owner && owner.ownerType !== 'CLIENT') {
            const currentBalance = await balanceOf(owner);
            let cap =
              typeof tx.maxAllowedCost === 'number' && tx.maxAllowedCost > 0
                ? tx.maxAllowedCost
                : currentBalance;

            // If user topped up wallet during charging, refresh maxAllowedCost and maxAllowedEnergyKwh
            if (currentBalance > cap) {
              cap = currentBalance;
              tx.maxAllowedCost = cap;
              const tariff = tx.tariffPerKwh ?? 1000;
              if (tariff > 0) {
                tx.maxAllowedEnergyKwh = Math.floor((cap / tariff) * 1000) / 1000;
              }
              ocppLogger.info(
                {
                  txId: tx._id,
                  cpId,
                  idTag: tx.idTag,
                  newCap: cap,
                  maxAllowedEnergyKwh: tx.maxAllowedEnergyKwh,
                },
                'Wallet balance topped up during active session; increased prepaid limit',
              );
            }

            // Strictly prevent session cost from exceeding wallet limit
            capCostToBalance(tx, cap);

            // Dynamic buffer: estimated 35 seconds of charging output (covers 30s sampling + 15s ramp down), minimum 500 MNT
            const pW = tx.lastPowerW ?? 20000;
            const ratePerWh = (tx.tariffPerKwh ?? 1000) / 1000;
            const bufferMnt = Math.max(500, Math.round(((pW * 35) / 3600) * ratePerWh));

            // If cost has reached or is about to exceed available balance
            if (tx.cost >= cap - bufferMnt) {
              const now = Date.now();
              const lastAttempt = lastRemoteStopAttempts.get(tx._id) ?? 0;
              if (now - lastAttempt > 4000) {
                lastRemoteStopAttempts.set(tx._id, now);
                ocppLogger.warn(
                  {
                    txId: tx._id,
                    cpId,
                    idTag: tx.idTag,
                    cost: tx.cost,
                    balance: cap,
                    bufferMnt,
                  },
                  'Driver wallet balance exhausted; issuing RemoteStopTransaction to prevent negative balance',
                );
                tx.stoppedRemotely = true;

                connectionManager
                  .send<{ status: string }>(
                    cpId,
                    'RemoteStopTransaction',
                    { transactionId: tx._id },
                    'balance-enforcer',
                  )
                  .catch((err) => {
                    ocppLogger.error(
                      { err: (err as Error).message, txId: tx._id, cpId },
                      'Failed to send RemoteStopTransaction for exhausted balance',
                    );
                  });
              }
            } else {
              // Balance is sufficient; reset remote stop flag or previous attempt if driver topped up
              if (tx.stoppedRemotely) {
                tx.stoppedRemotely = false;
              }
              if (lastRemoteStopAttempts.has(tx._id)) {
                lastRemoteStopAttempts.delete(tx._id);
              }
            }
          }
        } catch (err) {
          ocppLogger.error(
            { err: (err as Error).message, txId: tx._id },
            'Failed checking balance exhaustion during meter values update',
          );
        }
      }

      // Partner stop_price / stop_kw limit enforcement
      const hitPriceLimit =
        typeof tx.stopPrice === 'number' && tx.stopPrice > 0 && (tx.cost ?? 0) >= tx.stopPrice;
      const hitKwLimit =
        typeof tx.stopKw === 'number' && tx.stopKw > 0 && (tx.energyWh ?? 0) / 1000 >= tx.stopKw;

      if (hitPriceLimit || hitKwLimit) {
        const now = Date.now();
        const lastAttempt = lastRemoteStopAttempts.get(tx._id) ?? 0;
        if (now - lastAttempt > 4000) {
          lastRemoteStopAttempts.set(tx._id, now);
          tx.stopReason = 'LimitReached';
          tx.stoppedRemotely = true;
          ocppLogger.info(
            { txId: tx._id, cpId, stopPrice: tx.stopPrice, stopKw: tx.stopKw, cost: tx.cost, energyWh: tx.energyWh },
            'Partner session limit reached; issuing RemoteStopTransaction',
          );
          connectionManager
            .send<{ status: string }>(
              cpId,
              'RemoteStopTransaction',
              { transactionId: tx._id },
              'partner-limit-enforcer',
            )
            .catch((err) => {
              ocppLogger.error(
                { err: (err as Error).message, txId: tx._id, cpId },
                'Failed to send RemoteStopTransaction for partner limit',
              );
            });
        }
      }

      await tx.save();

      if (tx.partnerMerchantId && canSendThrottledSessionUpdate(tx._id)) {
        void ChargePoint.findById(tx.chargePointId)
          .select('cpId tariffPerKwh tariffZones')
          .lean()
          .then((cpDoc) =>
            emitPartnerWebhook(
              tx.partnerMerchantId,
              'session.updated',
              buildPartnerSessionPayload({ tx: tx.toObject() as any, cp: cpDoc }),
            ),
          );
      }
    }

  bus.emitEvent('transaction.metervalue', cpId, {
    connectorId,
    transactionId: transactionId ?? null,
    timestamp: latest.timestamp,
    energyWh,
    powerW,
    socPercent,
    sampledValue: latest.sampledValue,
  });

  // Evaluate operational power and electrical thresholds for alerts
  void evaluateTelemetryAlerts({
    chargePointId,
    cpId,
    connectorId,
    activePowerKw: (powerW ?? 0) / 1000,
    voltageV,
    currentA,
    timestamp: new Date(latest.timestamp),
  }).catch(() => undefined);

  // Broadcast real-time power telemetry to monitoring clients
  bus.emitEvent('power.telemetry', cpId, {
    connectorId,
    transactionId: transactionId ?? null,
    timestamp: latest.timestamp,
    powerKw: powerW !== undefined ? Math.round((powerW / 1000) * 10) / 10 : undefined,
    energyKwh: energyWh !== undefined ? Math.round((energyWh / 1000) * 10) / 10 : undefined,
    socPercent,
    voltageV,
    currentA,
    temperatureC,
  });
}
