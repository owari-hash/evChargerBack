import { createHmac, randomBytes } from 'node:crypto';
import { PartnerMerchant } from '../models/PartnerMerchant';
import { logger } from '../lib/logger';
import { computeSessionPriceBreakdown, partnerTariffIdFor } from './partnerTariff.service';
import { currentStationTariff } from './pricing.service';

export type PartnerWebhookEvent =
  | 'session.started'
  | 'session.updated'
  | 'session.stopped'
  | 'session.failed'
  | 'connector.status';

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000]; // 1m, 5m, 30m, 2h
const lastSessionUpdatedSentAt = new Map<number, number>();

export function signWebhookBody(secret: string, rawBody: string): string {
  const hex = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${hex}`;
}

async function postWithRetry(
  url: string,
  secret: string,
  rawBody: string,
  eventId: string,
  event: PartnerWebhookEvent,
  attempt = 0,
): Promise<void> {
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Eplug-Event': event,
      'X-Eplug-Event-Id': eventId,
    };
    if (secret) {
      headers['X-Eplug-Signature'] = signWebhookBody(secret, rawBody);
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return;
    throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (attempt < RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[attempt];
      logger.warn({ event, eventId, attempt: attempt + 1, delayMs: delay, err: msg }, 'Partner webhook failed; scheduling retry');
      setTimeout(() => {
        void postWithRetry(url, secret, rawBody, eventId, event, attempt + 1);
      }, delay).unref();
    } else {
      logger.error({ event, eventId, err: msg }, 'Partner webhook exhausted retries');
    }
  }
}

export async function emitPartnerWebhook(
  merchantId: unknown,
  event: PartnerWebhookEvent,
  data: Record<string, unknown>,
): Promise<void> {
  if (!merchantId) return;
  try {
    const merchant = await PartnerMerchant.findById(merchantId).select('+webhookSecret').lean();
    if (!merchant?.isActive || !merchant.webhookUrl) return;
    if (merchant.webhookEvents?.length && !merchant.webhookEvents.includes(event)) return;

    const eventId = `evt_${randomBytes(6).toString('hex')}`;
    const rawBody = JSON.stringify({
      event,
      event_id: eventId,
      sent_at: new Date().toISOString(),
      data,
    });

    void postWithRetry(merchant.webhookUrl, merchant.webhookSecret || '', rawBody, eventId, event, 0);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), event }, 'emitPartnerWebhook error');
  }
}

export async function emitConnectorStatusWebhooks(params: {
  cpId: string;
  connectorId: number;
  status: string;
  errorCode?: string;
}): Promise<void> {
  try {
    const merchants = await PartnerMerchant.find({
      isActive: true,
      webhookUrl: { $exists: true, $ne: '' },
      $or: [{ allowedStations: { $size: 0 } }, { allowedStations: params.cpId }],
    })
      .select('_id webhookEvents')
      .lean();

    for (const m of merchants) {
      if (m.webhookEvents?.length && !m.webhookEvents.includes('connector.status')) continue;
      void emitPartnerWebhook(m._id, 'connector.status', {
        cpId: params.cpId,
        connectorId: params.connectorId,
        status: params.status,
        errorCode: params.errorCode ?? 'NoError',
      });
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'emitConnectorStatusWebhooks error');
  }
}

export function canSendThrottledSessionUpdate(transactionId: number): boolean {
  const now = Date.now();
  const prev = lastSessionUpdatedSentAt.get(transactionId) ?? 0;
  if (now - prev < 30_000) return false;
  lastSessionUpdatedSentAt.set(transactionId, now);
  return true;
}

export function clearSessionUpdateThrottle(transactionId: number): void {
  lastSessionUpdatedSentAt.delete(transactionId);
}

export function buildPartnerSessionPayload(params: {
  tx: {
    _id: number;
    clientRef?: string | null;
    connectorId: number;
    status: string;
    startTimestamp: Date;
    stopTimestamp?: Date | null;
    energyWh?: number | null;
    cost?: number | null;
    stopPrice?: number | null;
    stopKw?: number | null;
    stopReason?: string | null;
    tariffId?: string | null;
    tariffPerKwh?: number | null;
    tariffZones?: any;
    startSocPercent?: number | null;
    lastSocPercent?: number | null;
    priceAdjusted?: { by?: string | null; real_kwh?: number | null; real_amount?: number | null } | null;
    priceBreakdown?: Array<{ from: string; to: string; period: string; kw_price: number; kwh: number; amount: number }>;
  };
  cp: { _id?: unknown; cpId: string; tariffPerKwh?: number | null; tariffZones?: any } | null;
}) {
  const { tx, cp } = params;
  const end = tx.stopTimestamp ?? new Date();
  const totalKwh = Number((Math.max(0, tx.energyWh ?? 0) / 1000).toFixed(2));
  const totalMinutes = Math.max(0, Math.round((end.getTime() - tx.startTimestamp.getTime()) / 60_000));
  const totalAmount = Math.round(tx.cost ?? 0);
  const priceNow = cp ? (currentStationTariff(cp, new Date()) ?? tx.tariffPerKwh ?? 0) : (tx.tariffPerKwh ?? 0);
  const tariffId = tx.tariffId || (cp ? partnerTariffIdFor(cp) : undefined);

  const statusMap: Record<string, string> = {
    Active: tx.stopTimestamp ? 'stopping' : 'running',
    Completed: 'stopped',
    Rejected: 'failed',
    Faulted: 'failed',
  };

  const breakdown =
    tx.priceBreakdown && tx.priceBreakdown.length > 0
      ? tx.priceBreakdown
      : tx.stopTimestamp
        ? computeSessionPriceBreakdown({
            startTimestamp: tx.startTimestamp,
            stopTimestamp: tx.stopTimestamp,
            energyWh: tx.energyWh ?? 0,
            targetTotalAmount: totalAmount,
            tariffZones: tx.tariffZones,
            fallbackTariffPerKwh: tx.tariffPerKwh,
          })
        : undefined;

  return {
    transactionId: tx._id,
    client_ref: tx.clientRef ?? null,
    cpId: cp?.cpId ?? '',
    connectorId: tx.connectorId,
    status: statusMap[tx.status] ?? 'running',
    started_at: tx.startTimestamp.toISOString(),
    stopped_at: tx.stopTimestamp ? tx.stopTimestamp.toISOString() : null,
    total_kwh: totalKwh,
    total_minutes: totalMinutes,
    total_amount: totalAmount,
    price_now: priceNow,
    stop_price: tx.stopPrice ?? null,
    stop_kw: tx.stopKw ?? null,
    battery: {
      start: tx.startSocPercent ?? null,
      now: tx.lastSocPercent ?? null,
    },
    stop_reason: tx.stopReason ?? null,
    ...(tx.stopTimestamp
      ? {
          tariff: tariffId ? { id: tariffId, name: tx.tariffZones?.length ? 'Цагийн тариф' : 'Үндсэн тариф' } : null,
          price_breakdown: breakdown ?? [],
          price_adjusted: tx.priceAdjusted?.by ? tx.priceAdjusted : null,
        }
      : {}),
  };
}
