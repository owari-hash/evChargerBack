import type { Types } from 'mongoose';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { ChargePoint } from '../models/ChargePoint';
import { Reservation } from '../models/Reservation';
import { connectionManager } from '../ocpp/manager';
import { Payment } from '../models/Payment';
import { reconcilePendingPayments } from './payment.service';
import { OcpiConnection } from '../models/OcpiConnection';
import { CHARGER_MN_CODE, ocpiTimestamp, syncCdrs, syncLocations, syncSessions, syncTariffs } from './ocpi.service';

let timers: NodeJS.Timeout[] = [];

/**
 * Mark charge points offline when they stop sending heartbeats.
 *
 * The socket may stay half-open behind a NAT or mobile link, so a missed
 * heartbeat is a more reliable liveness signal than the TCP state alone.
 */
async function sweepOfflineChargePoints(): Promise<void> {
  // The registry knows stations by their OCPP identifier; the rows are matched
  // and updated by reference.
  const online = new Set(connectionManager.onlineCpIds());
  const candidates = await ChargePoint.find({ isOnline: true })
    .select('_id cpId heartbeatInterval lastSeenAt')
    .lean();

  const now = Date.now();
  const stale: Types.ObjectId[] = [];

  for (const cp of candidates) {
    if (online.has(cp.cpId)) continue;
    const grace = (cp.heartbeatInterval || env.OCPP_HEARTBEAT_INTERVAL) * 2 * 1000;
    const last = cp.lastSeenAt?.getTime() ?? 0;
    if (now - last > grace) stale.push(cp._id);
  }

  if (stale.length > 0) {
    await ChargePoint.updateMany(
      { _id: { $in: stale } },
      { $set: { isOnline: false, disconnectedAt: new Date() } },
    );
    logger.info({ count: stale.length }, 'marked charge points offline');
  }
}

/** Expire reservations whose expiryDate has passed. */
async function expireReservations(): Promise<void> {
  const result = await Reservation.updateMany(
    { state: 'Active', expiryDate: { $lte: new Date() } },
    { $set: { state: 'Expired' } },
  );
  if (result.modifiedCount > 0) {
    logger.info({ count: result.modifiedCount }, 'expired reservations');
  }
}

/**
 * Reconcile QPay invoices we never got a callback for, and retire the ones that
 * are past their expiry so they stop being polled forever.
 */
async function reconcileQpayPayments(): Promise<void> {
  if (!env.QPAY_ENABLED && !env.GOLOMT_ENABLED) return;

  // Golomt payments are left to the sweep below: a card can be charged right
  // before the page lapses, so they only expire after the bank is asked.
  const expired = await Payment.updateMany(
    {
      status: 'PENDING',
      paidAmount: { $lte: 0 },
      expiresAt: { $lte: new Date() },
      provider: { $ne: 'GOLOMT' },
    },
    { $set: { status: 'EXPIRED' } },
  );
  if (expired.modifiedCount > 0) {
    logger.info({ count: expired.modifiedCount }, 'expired qpay invoices');
  }

  const result = await reconcilePendingPayments(50);
  if (result.paid > 0) {
    logger.info(result, 'qpay reconciliation settled payments');
  }
}

/**
 * Reconcile OCPI 2.2.1 roaming data with charger.mn so missed pushes are recovered
 * and locations/tariffs stay fresh (at least once per day).
 */
async function reconcileOcpiRoaming(): Promise<void> {
  if (!env.OCPI_ENABLED) return;
  const conn = await OcpiConnection.findOne({ code: CHARGER_MN_CODE }).lean();
  if (!conn || conn.status !== 'CONNECTED') return;

  const lookback = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const dateFrom = ocpiTimestamp(lookback);
  await syncSessions(dateFrom);
  await syncCdrs(dateFrom);

  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  if (!conn.lastLocationSyncAt || new Date(conn.lastLocationSyncAt).getTime() < dayAgo) {
    await syncLocations();
  }
  if (!conn.lastTariffSyncAt || new Date(conn.lastTariffSyncAt).getTime() < dayAgo) {
    await syncTariffs();
  }
}

export function startMaintenanceJobs(): void {
  const run = (fn: () => Promise<void>, everyMs: number) => {
    const t = setInterval(() => {
      void fn().catch((err) => logger.error({ err }, 'maintenance job failed'));
    }, everyMs);
    t.unref();
    timers.push(t);
  };

  run(sweepOfflineChargePoints, 60_000);
  run(expireReservations, 60_000);
  if (env.QPAY_ENABLED || env.GOLOMT_ENABLED) run(reconcileQpayPayments, 120_000);
  if (env.OCPI_ENABLED) run(reconcileOcpiRoaming, env.OCPI_SYNC_INTERVAL_MS);
}

export function stopMaintenanceJobs(): void {
  for (const t of timers) clearInterval(t);
  timers = [];
}
