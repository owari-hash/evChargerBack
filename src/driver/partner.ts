import { env } from '../config/env';
import { OcpiConnection, OcpiLocation, OcpiSession, OcpiTariff } from '../models';
import { Transaction } from '../models/Transaction';
import {
  CHARGER_MN_CODE,
  ocpiDriverTxId,
  refreshOcpiLocation,
  startOcpiSession,
  stopOcpiSession,
} from '../services/ocpi.service';
import { activeTariffZone, type TariffZone } from '../services/pricing.service';
import { hasBalanceToStart, isInternalTag } from '../services/wallet.service';
import { DriverNotification } from '../models/DriverNotification';
import type { OcpiCommandDoc } from '../models/OcpiCommand';
import { broadcastNotification } from '../realtime/notification-socket';
import { DriverError, driverLogger } from './http';
import { store } from './store';
import {
  CONNECTOR_TYPES,
  type ChargingSession,
  type ConnectorStatus,
  type ConnectorType,
  type EBarimtData,
  type Station,
  type StationAvailability,
  type StationConnector,
} from './types';

/**
 * Roaming (partner) stations: charger.mn's stations, synced over OCPI 2.2.1,
 * shown to drivers in the same shapes as our own. Their station ids carry the
 * `ocpi-` prefix and their sessions negative `transactionId`s, so the kiosk and
 * the app handle them with no code of their own.
 */

export const PARTNER_PREFIX = 'ocpi-';
const OPERATOR_NAME = 'charger.mn';

export const isPartnerStationId = (id: string | undefined): boolean =>
  Boolean(id?.startsWith(PARTNER_PREFIX));

export const isPartnerTxId = (id: number): boolean => id < 0;

const stationIdFor = (locationId: string) => `${PARTNER_PREFIX}${locationId}`;
const locationIdFor = (stationId: string) => stationId.slice(PARTNER_PREFIX.length);

interface OcpiConnector {
  id?: string;
  standard?: string;
  max_electric_power?: number;
  tariff_ids?: string[];
}

interface OcpiEvse {
  uid?: string;
  evse_id?: string;
  status?: string;
  capabilities?: string[];
  connectors?: OcpiConnector[];
  last_updated?: string;
}

export interface RawLocation {
  locationId: string;
  name?: string;
  customName?: string;
  evseLabels?: Record<string, string> | Map<string, string>;
  address?: string;
  city?: string;
  coordinates?: { latitude?: string; longitude?: string };
  evses?: OcpiEvse[];
  publish?: boolean;
  raw?: { operator?: { name?: string } };
}

interface PriceComponent {
  type?: string;
  price?: number;
  vat?: number;
}

export interface TariffElement {
  price_components?: PriceComponent[];
  restrictions?: { start_time?: string; end_time?: string };
}

const STANDARD_TYPES: Record<string, ConnectorType> = {
  IEC_62196_T2_COMBO: 'CCS2',
  IEC_62196_T2: 'Type2',
  IEC_62196_T1: 'Type1',
  CHADEMO: 'CHAdeMO',
  GBT_DC: 'GBT',
  GBT_AC: 'GBT',
  DOMESTIC_F: 'Schuko',
};

const EVSE_STATUS: Record<string, ConnectorStatus> = {
  AVAILABLE: 'Available',
  PREPARING: 'Preparing',
  CHARGING: 'Charging',
  BLOCKED: 'Unavailable',
  RESERVED: 'Reserved',
  OUTOFORDER: 'Faulted',
  INOPERATIVE: 'Unavailable',
  UNKNOWN: 'Unavailable',
  PLANNED: 'Unavailable',
  REMOVED: 'Unavailable',
};

// ---------------------------------------------------------------------------
// Tariffs: charger.mn prices are excl. VAT; drivers see and pay incl. VAT.
// ---------------------------------------------------------------------------

const hhmmToMinute = (v?: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};

function energyPriceInclVat(el: TariffElement): number | undefined {
  const c = el.price_components?.find((p) => p.type === 'ENERGY');
  if (typeof c?.price !== 'number') return undefined;
  return Math.round(c.price * (1 + (c.vat ?? 0) / 100));
}

export interface PartnerTariff {
  flat?: number;
  zones: TariffZone[];
}

export function toPartnerTariff(elements: TariffElement[]): PartnerTariff {
  const zones: TariffZone[] = [];
  let flat: number | undefined;
  for (const el of elements) {
    const price = energyPriceInclVat(el);
    if (price === undefined) continue;
    const start = hhmmToMinute(el.restrictions?.start_time);
    const end = hhmmToMinute(el.restrictions?.end_time);
    if (start === undefined || end === undefined) {
      flat ??= price;
    } else {
      zones.push({ startMinute: start, endMinute: end, tariffPerKwh: price });
    }
  }
  return { flat, zones: zones.sort((a, b) => a.startMinute - b.startMinute) };
}

async function loadTariffs(): Promise<Map<string, PartnerTariff>> {
  const rows = await OcpiTariff.find({ connectionCode: CHARGER_MN_CODE })
    .select('tariffId elements')
    .lean<Array<{ tariffId: string; elements?: TariffElement[] }>>();
  return new Map(rows.map((t) => [t.tariffId, toPartnerTariff(t.elements ?? [])]));
}

// ---------------------------------------------------------------------------
// Stations
// ---------------------------------------------------------------------------

/** Partner stations are shown only while the roaming link is live. */
async function partnerLinkUp(): Promise<boolean> {
  if (!env.OCPI_ENABLED) return false;
  const conn = await OcpiConnection.findOne({ code: CHARGER_MN_CODE }).select('status').lean();
  return conn?.status === 'CONNECTED';
}

export function toPartnerStation(loc: RawLocation, tariffs: Map<string, PartnerTariff>): Station {
  const evses = (loc.evses ?? []).filter((e) => e.status !== 'REMOVED');

  const connectors: StationConnector[] = evses.map((evse, i) => {
    const evseConnectors = evse.connectors ?? [];
    const mappedType = evseConnectors
      .map((c) => (c.standard ? STANDARD_TYPES[c.standard] : undefined))
      .find((t): t is ConnectorType => Boolean(t));
    const maxW = evseConnectors
      .map((c) => c.max_electric_power)
      .find((p): p is number => typeof p === 'number' && p > 0);
    const status = EVSE_STATUS[evse.status ?? 'UNKNOWN'] ?? 'Unavailable';
    const customLabel =
      evse.uid && loc.evseLabels
        ? loc.evseLabels instanceof Map
          ? loc.evseLabels.get(evse.uid)
          : loc.evseLabels[evse.uid]
        : undefined;
    return {
      // Position in the EVSE list; the start endpoint maps it back to the EVSE uid.
      connectorId: i + 1,
      status,
      errorCode: evse.status === 'OUTOFORDER' ? 'OtherError' : 'NoError',
      availability:
        evse.status === 'OUTOFORDER' || evse.status === 'INOPERATIVE' ? 'Inoperative' : 'Operative',
      type: mappedType,
      powerKw: maxW ? Math.round(maxW / 1000) : undefined,
      label: customLabel?.trim() || evse.evse_id || `#${i + 1}`,
      currentTransactionId: null,
      statusTimestamp: evse.last_updated,
    };
  });

  const lastSeenDates = evses
    .map((e) => (e.last_updated ? new Date(e.last_updated).getTime() : 0))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  const lastSeenAt = lastSeenDates.length
    ? new Date(Math.max(...lastSeenDates)).toISOString()
    : undefined;

  const isOnline = evses.some((e) => e.status && e.status !== 'UNKNOWN');
  const availableConnectors = connectors.filter(
    (c) => (c.status === 'Available' || c.status === 'Preparing') && c.availability === 'Operative',
  ).length;

  let availability: StationAvailability;
  if (!isOnline) availability = 'offline';
  else if (connectors.length === 0) availability = 'unknown';
  else availability = availableConnectors > 0 ? 'available' : 'busy';

  // One price for the station: the first tariff any of its plugs points at.
  const tariffId = evses.flatMap((e) => e.connectors ?? []).flatMap((c) => c.tariff_ids ?? [])[0];
  const tariff = tariffId ? tariffs.get(tariffId) : undefined;
  const zone = activeTariffZone(tariff?.zones, new Date());
  const tariffPerKwh = zone?.tariffPerKwh ?? tariff?.flat;

  const connectorTypes = [
    ...new Set(connectors.map((c) => c.type).filter((t): t is ConnectorType => Boolean(t))),
  ].sort((a, b) => CONNECTOR_TYPES.indexOf(a) - CONNECTOR_TYPES.indexOf(b));
  const powers = connectors.map((c) => c.powerKw).filter((p): p is number => typeof p === 'number');

  const lat = Number(loc.coordinates?.latitude);
  const lng = Number(loc.coordinates?.longitude);
  const operator = loc.raw?.operator?.name || OPERATOR_NAME;

  return {
    id: stationIdFor(loc.locationId),
    cpId: loc.locationId,
    name: loc.customName?.trim() || loc.name?.trim() || loc.locationId,
    description: `${operator} станц`,
    address: [loc.address, loc.city].filter(Boolean).join(', ') || undefined,
    latitude: Number.isFinite(lat) ? lat : undefined,
    longitude: Number.isFinite(lng) ? lng : undefined,
    tariffPerKwh,
    baseTariffPerKwh: tariffPerKwh,
    defaultTariffPerKwh: tariff?.flat ?? tariffPerKwh,
    tariffZones: tariff?.zones.length ? tariff.zones : undefined,
    feePercent: 0,
    vendor: operator,
    tags: ['partner', OPERATOR_NAME],
    operator,
    partner: true,
    isOnline,
    lastSeenAt,
    connectors,
    totalConnectors: connectors.length,
    availableConnectors,
    maxPowerKw: powers.length ? Math.max(...powers) : undefined,
    connectorTypes,
    availability,
  };
}

/** Every published partner station, or none while the roaming link is down. */
export async function listPartnerStations(): Promise<Station[]> {
  try {
    if (!(await partnerLinkUp())) return [];
    const [locations, tariffs] = await Promise.all([
      OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, publish: { $ne: false } }).lean<RawLocation[]>(),
      loadTariffs(),
    ]);
    return locations.map((loc) => toPartnerStation(loc, tariffs));
  } catch (err) {
    // A roaming problem must never take our own stations off the map.
    driverLogger.warn({ err }, 'partner stations failed to load');
    return [];
  }
}

export async function getPartnerStation(stationId: string): Promise<Station | null> {
  if (!isPartnerStationId(stationId) || !(await partnerLinkUp())) return null;
  const locId = locationIdFor(stationId);
  await refreshOcpiLocation(locId).catch(() => undefined);
  const loc = await OcpiLocation.findOne({
    connectionCode: CHARGER_MN_CODE,
    locationId: locId,
    publish: { $ne: false },
  }).lean<RawLocation>();
  return loc ? toPartnerStation(loc, await loadTariffs()) : null;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface RawOcpiSession {
  sessionId: string;
  driverTxId?: number;
  locationId?: string;
  evseUid?: string;
  status?: string;
  startDateTime?: Date;
  endDateTime?: Date;
  kwh?: number;
  maxAllowedCost?: number;
  maxAllowedEnergyKwh?: number;
  startSocPercent?: number;
  socPercent?: number;
  lastPowerW?: number;
  totalCost?: { excl_vat?: number; incl_vat?: number };
  cdrToken?: { uid?: string };
  ebarimt?: EBarimtData;
  createdAt?: Date;
}

const OCPI_STATUS: Record<string, ChargingSession['status']> = {
  ACTIVE: 'Active',
  PENDING: 'Active',
  RESERVATION: 'Active',
  COMPLETED: 'Completed',
  INVALID: 'Completed',
};

async function evseIndexes(locationIds: string[]): Promise<Map<string, { index: number; name?: string }>> {
  const locs = await OcpiLocation.find({
    connectionCode: CHARGER_MN_CODE,
    locationId: { $in: locationIds },
  })
    .select('locationId name customName evses')
    .lean<RawLocation[]>();
  const out = new Map<string, { index: number; name?: string }>();
  for (const loc of locs) {
    const displayName = loc.customName?.trim() || loc.name;
    out.set(loc.locationId, { index: 0, name: displayName });
    (loc.evses ?? [])
      .filter((e) => e.status !== 'REMOVED')
      .forEach((e, i) => out.set(`${loc.locationId}/${e.uid}`, { index: i + 1, name: displayName }));
  }
  return out;
}

function toDriverSession(
  s: RawOcpiSession,
  idTag: string,
  places: Map<string, { index: number; name?: string }>,
): ChargingSession {
  const kwh = Number(s.kwh ?? 0);
  const cost = s.totalCost?.incl_vat != null ? Math.round(s.totalCost.incl_vat) : undefined;
  const status = OCPI_STATUS[s.status ?? 'ACTIVE'] ?? 'Active';
  const place = places.get(`${s.locationId}/${s.evseUid}`) ?? places.get(s.locationId ?? '');
  return {
    transactionId: s.driverTxId ?? ocpiDriverTxId(s.sessionId),
    chargePointId: s.locationId ? stationIdFor(s.locationId) : `${PARTNER_PREFIX}unknown`,
    stationName: place?.name ? `${place.name} (${OPERATOR_NAME})` : OPERATOR_NAME,
    connectorId: place?.index || 1,
    idTag,
    status,
    startTimestamp: (s.startDateTime ?? s.createdAt ?? new Date()).toISOString(),
    stopTimestamp: status === 'Completed' ? s.endDateTime?.toISOString() : undefined,
    energyKwh: Number(kwh.toFixed(3)),
    maxAllowedCost: s.maxAllowedCost,
    maxAllowedEnergyKwh: s.maxAllowedEnergyKwh,
    lastPowerW: s.lastPowerW,
    lastSocPercent: s.socPercent,
    cost,
    energyCost: cost,
    feeAmount: 0,
    feePercent: 0,
    tariffPerKwh: kwh > 0 && cost !== undefined ? Math.round(cost / kwh) : undefined,
    // Under 0.01 kWh charger.mn closes the session as INVALID and bills nothing.
    plugError: s.status === 'INVALID' || undefined,
    stopReason: s.status === 'INVALID' ? 'EVDisconnected' : undefined,
    ebarimt: s.ebarimt
      ? { ...s.ebarimt, customerTin: s.ebarimt.customerRegNo || s.ebarimt.customerTin }
      : undefined,
  };
}

/** The driver's roaming sessions, newest first, as driver-API sessions. */
export async function listPartnerSessions(idTag: string, limit: number): Promise<ChargingSession[]> {
  try {
    const rows = await OcpiSession.find({ connectionCode: CHARGER_MN_CODE, 'cdrToken.uid': idTag })
      .sort({ startDateTime: -1, createdAt: -1 })
      .limit(limit)
      .lean<RawOcpiSession[]>();
    if (!rows.length) return [];
    const places = await evseIndexes([...new Set(rows.map((r) => r.locationId).filter(Boolean))] as string[]);
    return rows.map((r) => toDriverSession(r, idTag, places));
  } catch (err) {
    driverLogger.warn({ err, idTag }, 'failed to load partner sessions');
    return [];
  }
}

async function findPartnerSessionDoc(txId: number): Promise<RawOcpiSession | null> {
  return (
    (await OcpiSession.findOne({ connectionCode: CHARGER_MN_CODE, driverTxId: txId }).lean<RawOcpiSession>()) ??
    (await OcpiSession.findOne({
      connectionCode: CHARGER_MN_CODE,
      sessionId: String(-txId),
    }).lean<RawOcpiSession>())
  );
}

export async function getPartnerSession(txId: number): Promise<ChargingSession | null> {
  const s = await findPartnerSessionDoc(txId);
  if (!s?.cdrToken?.uid) return null;
  const places = s.locationId ? await evseIndexes([s.locationId]) : new Map();
  return toDriverSession(s, s.cdrToken.uid, places);
}

export async function hasActivePartnerSession(idTag: string): Promise<boolean> {
  return Boolean(
    await OcpiSession.exists({
      connectionCode: CHARGER_MN_CODE,
      'cdrToken.uid': idTag,
      status: { $in: ['ACTIVE', 'PENDING'] },
    }),
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function startPartnerSession(
  stationId: string,
  idTag: string,
  connectorId: number | undefined,
): Promise<{ status: string; message?: string }> {
  if (!(await partnerLinkUp())) {
    throw new DriverError(503, 'Түнш сүлжээтэй холбогдохгүй байна. Түр хүлээгээд дахин оролдоно уу.');
  }
  const loc = await OcpiLocation.findOne({
    connectionCode: CHARGER_MN_CODE,
    locationId: locationIdFor(stationId),
    publish: { $ne: false },
  }).lean<RawLocation>();
  if (!loc) throw new DriverError(404, 'Тухайн цэнэглэх станцыг олсонгүй');

  if ((await Transaction.exists({ idTag, status: 'Active' })) || (await hasActivePartnerSession(idTag))) {
    throw new DriverError(409, 'Танд цэнэглэлт явж байна. Эхлээд дуусгана уу.');
  }
  if (env.WALLET_ENABLED && !(await isInternalTag(idTag))) {
    const funds = await hasBalanceToStart(idTag);
    if (!funds.ok) {
      throw new DriverError(
        402,
        `Үлдэгдэл хүрэхгүй байна. Хамгийн багадаа ${funds.required.toLocaleString('mn-MN')}₮ хэрэгтэй. Хэтэвчээ цэнэглэнэ үү.`,
      );
    }
  }

  const evses = (loc.evses ?? []).filter((e) => e.status !== 'REMOVED');
  let evse: OcpiEvse | undefined;
  if (connectorId !== undefined) {
    evse = evses[connectorId - 1];
    if (!evse) throw new DriverError(400, 'Ийм дугаартай холбогч алга.');
    if (evse.status !== 'AVAILABLE' && evse.status !== 'PREPARING') {
      throw new DriverError(409, 'Энэ холбогч завгүй байна. Өөр холбогч сонгоно уу.');
    }
  } else {
    evse = evses.find((e) => e.status === 'AVAILABLE' || e.status === 'PREPARING');
    if (!evse) throw new DriverError(409, 'Сул холбогч алга байна. Түр хүлээгээд дахин оролдоно уу.');
  }

  const cmd = await startOcpiSession({
    locationId: loc.locationId,
    evseUid: evse.uid,
    connectorId: evse.connectors?.[0]?.id,
    tokenUid: idTag,
  });

  if (cmd.immediateResult !== 'ACCEPTED') {
    throw new DriverError(
      409,
      cmd.message || 'Станц цэнэглэлтийг эхлүүлэхээс татгалзлаа. Түр хүлээгээд дахин оролдоно уу.',
    );
  }
  // charger.mn waits up to 5 minutes for the cable before giving up.
  return {
    status: 'Accepted',
    message: 'Кабелиа машиндаа залгана уу. 5 минутын дотор залгавал цэнэглэлт автоматаар эхэлнэ.',
  };
}

export async function stopPartnerSession(txId: number): Promise<{ status: string }> {
  const s = await findPartnerSessionDoc(txId);
  if (!s) throw new DriverError(404, 'Тухайн цэнэглэлтийг олсонгүй');
  if (s.status !== 'ACTIVE' && s.status !== 'PENDING') return { status: 'AlreadyStopped' };

  const cmd = await stopOcpiSession(s.sessionId);
  switch (cmd.immediateResult) {
    case 'ACCEPTED':
      return { status: 'Accepted' };
    case 'REJECTED':
      return { status: 'AlreadyStopped' };
    default:
      return { status: 'Rejected' };
  }
}

// ---------------------------------------------------------------------------
// Late start failures
// ---------------------------------------------------------------------------

const START_FAILED_TEXT: Record<string, string> = {
  REJECTED: '5 минутын дотор кабель залгагдаагүй тул цэнэглэлт эхэлсэнгүй. Кабелиа залгаад дахин эхлүүлнэ үү.',
  TIMEOUT: 'Станц хариу өгсөнгүй. Түр хүлээгээд дахин оролдоно уу.',
  FAILED: 'Станцтай холбогдож чадсангүй. Түр хүлээгээд дахин оролдоно уу.',
};

/**
 * charger.mn accepted a START_SESSION, then reported later that it did not
 * start (cable never plugged in, charger silent). The driver's screen only
 * ever saw "Accepted", so tell them on the bell, the same way as other alerts.
 * Never throws: charger.mn is waiting for our 1000 reply.
 */
export async function notifyPartnerStartFailed(cmd: OcpiCommandDoc | null): Promise<void> {
  if (!cmd || cmd.commandType !== 'START_SESSION' || !cmd.tokenUid) return;
  const body = START_FAILED_TEXT[cmd.asyncResult ?? ''];
  if (!body) return; // ACCEPTED, or nothing worth telling the driver.
  try {
    const user = await store.findUserByIdTag(cmd.tokenUid);
    if (!user) return;
    const stationId = cmd.locationId ? stationIdFor(cmd.locationId) : undefined;
    const dedupeKey = `ocpi-start-failed:${cmd.commandId}`;
    if (await DriverNotification.exists({ userId: user.id, dedupeKey })) return;
    const doc = await DriverNotification.create({
      userId: user.id,
      kind: 'charge-start-failed',
      title: 'Цэнэглэлт эхэлсэнгүй',
      body,
      href: stationId ? `/stations/${stationId}` : undefined,
      dedupeKey,
      at: new Date(),
      isRead: false,
    });
    broadcastNotification(
      { userId: user.id, role: 'driver' },
      {
        id: String(doc._id),
        kind: doc.kind,
        title: doc.title,
        body: doc.body,
        imageUrl: null,
        href: doc.href ?? null,
        dedupeKey,
        at: doc.at ? doc.at.toISOString() : new Date().toISOString(),
        isRead: false,
      },
    );
  } catch (err) {
    driverLogger.warn({ err, commandId: cmd.commandId }, 'partner start-failed notification failed');
  }
}
