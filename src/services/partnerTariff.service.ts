import {
  activeTariffZone,
  currentStationTariff,
  tariffZoneAt,
  type TariffZone,
} from './pricing.service';

const MN_OFFSET_MS = 8 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_ESTIMATE_HOURS = 72;

export interface PartnerTariffZoneInput {
  name?: string | null;
  startMinute?: number | null;
  endMinute?: number | null;
  tariffPerKwh?: number | null;
}

function normalizeZones(zones?: readonly PartnerTariffZoneInput[] | null): TariffZone[] {
  if (!zones?.length) return [];
  return zones
    .filter(
      (z): z is PartnerTariffZoneInput & { startMinute: number; endMinute: number; tariffPerKwh: number } =>
        typeof z.startMinute === 'number' &&
        typeof z.endMinute === 'number' &&
        typeof z.tariffPerKwh === 'number' &&
        z.tariffPerKwh > 0,
    )
    .map((z) => ({
      name: z.name ?? undefined,
      startMinute: z.startMinute,
      endMinute: z.endMinute,
      tariffPerKwh: z.tariffPerKwh,
    }));
}

export interface PartnerTariffPeriod {
  start: string;
  end: string;
  kw_price: number;
}

export interface PartnerTariff {
  id: string;
  name: string;
  currency: 'MNT';
  periods: PartnerTariffPeriod[];
  price_now: number;
  price_min: number;
  price_max: number;
}

export interface PriceBreakdownItem {
  from: string;
  to: string;
  period: string;
  kw_price: number;
  kwh: number;
  amount: number;
}

function minuteToHHMM(min: number): string {
  if (min >= 1440) return '24:00';
  const clamped = Math.max(0, Math.min(1439, Math.round(min)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function partnerTariffIdFor(cp: { _id?: unknown; cpId: string }): string {
  return `TRF-${cp.cpId}`;
}

/**
 * Builds the ChargeX-compatible tariff object for a station from its
 * `tariffZones` and fallback `tariffPerKwh`. Returns null if no price is set.
 */
export function buildPartnerTariff(
  cp: {
    _id?: unknown;
    cpId: string;
    tariffPerKwh?: number | null;
    tariffZones?: readonly PartnerTariffZoneInput[] | null;
  },
  at: Date = new Date(),
): PartnerTariff | null {
  const zones = normalizeZones(cp.tariffZones);
  const fallback = typeof cp.tariffPerKwh === 'number' && cp.tariffPerKwh > 0 ? cp.tariffPerKwh : null;

  if (zones.length === 0 && fallback === null) return null;

  const periods: PartnerTariffPeriod[] =
    zones.length > 0
      ? [...zones]
          .sort((a, b) => a.startMinute - b.startMinute)
          .map((z) => ({
            start: minuteToHHMM(z.startMinute),
            end: minuteToHHMM(z.endMinute),
            kw_price: z.tariffPerKwh,
          }))
      : [{ start: '00:00', end: '24:00', kw_price: fallback! }];

  const prices = periods.map((p) => p.kw_price);
  if (fallback !== null && zones.length > 0) {
    // Include fallback in min/max only if zones don't cover full 24h
    const covered = zones.reduce(
      (sum, z) =>
        sum + (z.endMinute > z.startMinute ? z.endMinute - z.startMinute : 1440 - z.startMinute + z.endMinute),
      0,
    );
    if (covered < 1440) prices.push(fallback);
  }

  const priceNow = currentStationTariff({ tariffPerKwh: fallback, tariffZones: zones }, at) ?? fallback ?? prices[0];

  return {
    id: partnerTariffIdFor(cp),
    name: zones.length > 0 ? 'Цагийн тариф' : 'Үндсэн тариф',
    currency: 'MNT',
    periods,
    price_now: priceNow,
    price_min: Math.min(...prices),
    price_max: Math.max(...prices),
  };
}

function mnMinuteOfDay(at: Date): number {
  const shifted = new Date(at.getTime() + MN_OFFSET_MS);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

function nextZoneBoundaryAfter(
  at: Date,
  zones: TariffZone[],
): { nextAt: Date; periodLabel: string } {
  if (zones.length === 0) {
    return { nextAt: new Date(at.getTime() + DAY_MS), periodLabel: '00:00–24:00' };
  }
  const active = activeTariffZone(zones, at);
  const periodLabel = active
    ? `${minuteToHHMM(active.startMinute)}–${minuteToHHMM(active.endMinute)}`
    : '00:00–24:00';

  const curMin = mnMinuteOfDay(at);
  const shifted = new Date(at.getTime() + MN_OFFSET_MS);
  const secOffset = shifted.getUTCSeconds() * 1000 + shifted.getUTCMilliseconds();

  let bestDeltaMin = 1440;
  for (const z of zones) {
    for (const boundary of [z.startMinute, z.endMinute === 1440 ? 0 : z.endMinute]) {
      let delta = boundary - curMin;
      if (delta <= 0) delta += 1440;
      if (delta < bestDeltaMin) bestDeltaMin = delta;
    }
  }

  const nextAt = new Date(at.getTime() + bestDeltaMin * 60_000 - secOffset);
  return { nextAt, periodLabel };
}

/**
 * Estimates kWh, duration, and per-period breakdown for `POST /api/partner/price`.
 */
export function estimatePartnerPrice(params: {
  cp: { _id?: unknown; cpId: string; tariffPerKwh?: number | null; tariffZones?: readonly PartnerTariffZoneInput[] | null };
  powerKw?: number | null;
  amount?: number;
  kwh?: number;
  startAt?: Date;
}) {
  const startAt = params.startAt ?? new Date();
  const tariff = buildPartnerTariff(params.cp, startAt);
  if (!tariff) return null;

  const zones = normalizeZones(params.cp.tariffZones);
  const fallback = params.cp.tariffPerKwh ?? tariff.price_now;
  const powerKw = typeof params.powerKw === 'number' && params.powerKw > 0 ? params.powerKw : null;

  // If power_kw is unknown, we cannot project across future time boundaries -> assume start price.
  if (!powerKw) {
    const kwh = params.kwh ?? Number(((params.amount ?? 0) / tariff.price_now).toFixed(4));
    const amount = params.amount ?? Math.round(kwh * tariff.price_now);
    const { periodLabel } = nextZoneBoundaryAfter(startAt, zones);
    return {
      amount,
      kwh: Number(kwh.toFixed(4)),
      time: null,
      currency: 'MNT',
      start_at: startAt.toISOString(),
      end_at: null,
      power_kw: null,
      tariff,
      price_now: tariff.price_now,
      price_min: tariff.price_min,
      price_max: tariff.price_max,
      max_amount: params.amount ?? Math.round(kwh * tariff.price_max),
      min_kwh: params.amount ? Number((params.amount / tariff.price_max).toFixed(4)) : Number(kwh.toFixed(4)),
      breakdown: [
        {
          from: startAt.toISOString(),
          to: startAt.toISOString(),
          period: periodLabel,
          kw_price: tariff.price_now,
          kwh: Number(kwh.toFixed(4)),
          amount,
        },
      ],
      assumed_start_price: true,
      truncated: false,
    };
  }

  const maxEnd = new Date(startAt.getTime() + MAX_ESTIMATE_HOURS * 3600_000);
  const breakdown: PriceBreakdownItem[] = [];
  let cursor = startAt;
  let remainingAmount = params.amount ?? Number.POSITIVE_INFINITY;
  let remainingKwh = params.kwh ?? Number.POSITIVE_INFINITY;
  let totalKwh = 0;
  let totalAmount = 0;
  let truncated = false;

  while ((params.amount !== undefined ? remainingAmount > 0.01 : remainingKwh > 0.0001)) {
    if (cursor.getTime() >= maxEnd.getTime()) {
      truncated = true;
      break;
    }

    const rate = tariffZoneAt(zones, cursor, fallback) ?? tariff.price_now;
    const { nextAt, periodLabel } = nextZoneBoundaryAfter(cursor, zones);
    const segEnd = nextAt.getTime() > maxEnd.getTime() ? maxEnd : nextAt;
    const segHours = Math.max(0, (segEnd.getTime() - cursor.getTime()) / 3600_000);
    const maxSegKwh = powerKw * segHours;

    let segKwh: number;
    let segAmount: number;
    let actualEnd: Date;

    if (params.amount !== undefined) {
      const neededKwh = remainingAmount / rate;
      if (neededKwh <= maxSegKwh) {
        segKwh = neededKwh;
        segAmount = Math.round(remainingAmount);
        actualEnd = new Date(cursor.getTime() + (segKwh / powerKw) * 3600_000);
        remainingAmount = 0;
      } else {
        segKwh = maxSegKwh;
        segAmount = Math.round(segKwh * rate);
        actualEnd = segEnd;
        remainingAmount = Math.max(0, remainingAmount - segAmount);
      }
    } else {
      if (remainingKwh <= maxSegKwh) {
        segKwh = remainingKwh;
        segAmount = Math.round(segKwh * rate);
        actualEnd = new Date(cursor.getTime() + (segKwh / powerKw) * 3600_000);
        remainingKwh = 0;
      } else {
        segKwh = maxSegKwh;
        segAmount = Math.round(segKwh * rate);
        actualEnd = segEnd;
        remainingKwh = Math.max(0, remainingKwh - segKwh);
      }
    }

    if (segKwh > 0.00005) {
      breakdown.push({
        from: cursor.toISOString(),
        to: actualEnd.toISOString(),
        period: periodLabel,
        kw_price: rate,
        kwh: Number(segKwh.toFixed(4)),
        amount: segAmount,
      });
      totalKwh += segKwh;
      totalAmount += segAmount;
    }

    cursor = actualEnd;
    if (segHours <= 0) break;
  }

  const durationMin = Math.round((cursor.getTime() - startAt.getTime()) / 60_000);
  const finalAmount = params.amount ?? totalAmount;

  return {
    amount: finalAmount,
    kwh: Number(totalKwh.toFixed(4)),
    time: durationMin,
    currency: 'MNT',
    start_at: startAt.toISOString(),
    end_at: cursor.toISOString(),
    power_kw: powerKw,
    tariff,
    price_now: tariff.price_now,
    price_min: tariff.price_min,
    price_max: tariff.price_max,
    max_amount: params.amount ?? Math.round(totalKwh * tariff.price_max),
    min_kwh: params.amount ? Number((params.amount / tariff.price_max).toFixed(4)) : Number(totalKwh.toFixed(4)),
    breakdown,
    assumed_start_price: false,
    truncated,
  };
}

/**
 * Computes per-tariff-period breakdown for a completed (or running) session.
 * Uses time-proportional energy split across zone boundaries, adjusting any
 * rounding difference onto the last period so `sum(amount) === targetTotalAmount`.
 */
export function computeSessionPriceBreakdown(params: {
  startTimestamp: Date;
  stopTimestamp: Date;
  energyWh: number;
  targetTotalAmount: number;
  tariffZones?: readonly PartnerTariffZoneInput[] | null;
  fallbackTariffPerKwh?: number | null;
}): PriceBreakdownItem[] {
  const { startTimestamp, stopTimestamp, energyWh, targetTotalAmount, tariffZones, fallbackTariffPerKwh } = params;
  const totalMs = stopTimestamp.getTime() - startTimestamp.getTime();
  const totalKwh = Math.max(0, energyWh / 1000);
  if (totalMs <= 0 || totalKwh <= 0) return [];

  const zones = normalizeZones(tariffZones);
  const items: PriceBreakdownItem[] = [];
  let cursor = startTimestamp;

  while (cursor.getTime() < stopTimestamp.getTime()) {
    const rate = tariffZoneAt(zones, cursor, fallbackTariffPerKwh) ?? fallbackTariffPerKwh ?? 0;
    const { nextAt, periodLabel } = nextZoneBoundaryAfter(cursor, zones);
    const segEnd = nextAt.getTime() > stopTimestamp.getTime() ? stopTimestamp : nextAt;
    const segMs = segEnd.getTime() - cursor.getTime();
    if (segMs <= 0) break;

    const segKwh = totalKwh * (segMs / totalMs);
    const segAmount = Math.round(segKwh * rate);

    items.push({
      from: cursor.toISOString(),
      to: segEnd.toISOString(),
      period: periodLabel,
      kw_price: rate,
      kwh: Number(segKwh.toFixed(4)),
      amount: segAmount,
    });

    cursor = segEnd;
  }

  if (items.length > 0 && targetTotalAmount >= 0) {
    const currentSum = items.reduce((s, it) => s + it.amount, 0);
    const diff = Math.round(targetTotalAmount) - currentSum;
    if (diff !== 0) {
      items[items.length - 1].amount = Math.max(0, items[items.length - 1].amount + diff);
    }
  }

  return items;
}
