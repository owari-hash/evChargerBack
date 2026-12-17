import crypto from 'node:crypto';
import type { Types } from 'mongoose';
import { env } from '../config/env';
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors';
import { logger } from '../lib/logger';
import { ChargePoint } from '../models/ChargePoint';
import { Connector } from '../models/Connector';
import { OcpiConnection, type OcpiConnectionDoc } from '../models/OcpiConnection';
import { OcpiCpoToken } from '../models/OcpiCpoToken';
import { Transaction } from '../models/Transaction';
import { connectionManager } from '../ocpp/manager';
import { bus } from '../realtime/events';
import { computeSessionPriceBreakdown } from './partnerTariff.service';
import { calculateVat } from './ebarimt.service';
import {
  encodeOcpiToken,
  extractOcpiTokenCandidates,
  ocpiPublic221Url,
  ocpiPublicVersionsUrl,
  ocpiTimestamp,
} from './ocpi.service';

const cpoLogger = logger.child({ module: 'ocpi-cpo' });

const CPO_COUNTRY = 'MN';
const CPO_PARTY = 'EPL';

const OCPP_TO_OCPI_STATUS: Record<string, string> = {
  Available: 'AVAILABLE',
  Preparing: 'PREPARING',
  Charging: 'CHARGING',
  SuspendedEV: 'CHARGING',
  SuspendedEVSE: 'CHARGING',
  Finishing: 'CHARGING',
  Reserved: 'RESERVED',
  Unavailable: 'INOPERATIVE',
  Faulted: 'OUTOFORDER',
};

const CONNECTOR_TO_OCPI_STANDARD: Record<string, { standard: string; powerType: string }> = {
  GBT: { standard: 'GBT_DC', powerType: 'DC' },
  GBT_DC: { standard: 'GBT_DC', powerType: 'DC' },
  GBT_AC: { standard: 'GBT_AC', powerType: 'AC_3_PHASE' },
  CCS2: { standard: 'IEC_62196_T2_COMBO', powerType: 'DC' },
  CCS1: { standard: 'IEC_62196_T1_COMBO', powerType: 'DC' },
  CHADEMO: { standard: 'CHADEMO', powerType: 'DC' },
  Type2: { standard: 'IEC_62196_T2', powerType: 'AC_3_PHASE' },
  Type1: { standard: 'IEC_62196_T1', powerType: 'AC_1_PHASE' },
};

export function ocpiCpoEndpoints() {
  const base = ocpiPublic221Url();
  return [
    { identifier: 'credentials', role: 'SENDER', url: `${base}/credentials` },
    { identifier: 'credentials', role: 'RECEIVER', url: `${base}/credentials` },
    { identifier: 'locations', role: 'SENDER', url: `${base}/cpo/locations` },
    { identifier: 'tariffs', role: 'SENDER', url: `${base}/cpo/tariffs` },
    { identifier: 'sessions', role: 'SENDER', url: `${base}/cpo/sessions` },
    { identifier: 'cdrs', role: 'SENDER', url: `${base}/cpo/cdrs` },
    { identifier: 'tokens', role: 'RECEIVER', url: `${base}/cpo/tokens` },
    { identifier: 'commands', role: 'RECEIVER', url: `${base}/cpo/commands` },
  ];
}

// ---------------------------------------------------------------------------
// Pending OCPI CPO starts & token authorization
// ---------------------------------------------------------------------------

export interface PendingOcpiCpoStart {
  partnerCode: string;
  countryCode: string;
  partyId: string;
  tokenUid: string;
  tokenType: string;
  contractId?: string;
  authorizationReference?: string;
  authMethod: 'COMMAND' | 'WHITELIST';
  createdAt: number;
}

const pendingOcpiStarts = new Map<string, PendingOcpiCpoStart>();

export function hasPendingOcpiCpoStart(idTag: string): boolean {
  const entry = pendingOcpiStarts.get(idTag);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > 5 * 60_000) {
    pendingOcpiStarts.delete(idTag);
    return false;
  }
  return true;
}

export function takePendingOcpiCpoStart(idTag: string): PendingOcpiCpoStart | undefined {
  const entry = pendingOcpiStarts.get(idTag);
  if (!entry) return undefined;
  pendingOcpiStarts.delete(idTag);
  if (Date.now() - entry.createdAt > 5 * 60_000) return undefined;
  return entry;
}

/** Checks if an idTag belongs to an active OCPI CPO token (RFID whitelist tap). */
export async function findAuthorizedOcpiCpoToken(
  idTag: string,
  chargePointId?: Types.ObjectId,
): Promise<PendingOcpiCpoStart | null> {
  const token = await OcpiCpoToken.findOne({
    uid: idTag,
    valid: true,
    whitelist: { $in: ['ALWAYS', 'ALLOWED', 'ALLOWED_OFFLINE'] },
  }).lean();
  if (!token) return null;

  const conn = await OcpiConnection.findOne({ code: token.connectionCode, role: 'CPO', status: 'CONNECTED' })
    .select('code allowedChargePointIds')
    .lean();
  if (!conn) return null;

  if (
    chargePointId &&
    Array.isArray(conn.allowedChargePointIds) &&
    conn.allowedChargePointIds.length > 0 &&
    !conn.allowedChargePointIds.some((id) => String(id) === String(chargePointId))
  ) {
    return null;
  }

  return {
    partnerCode: conn.code,
    countryCode: token.countryCode,
    partyId: token.partyId,
    tokenUid: token.uid,
    tokenType: token.type,
    contractId: token.contractId,
    authMethod: 'WHITELIST',
    createdAt: Date.now(),
  };
}

/**
 * Builds a <= 20-char OCPP 1.6 idTag for a remote OCPI start so it fits OCPP
 * CiString20Type and never collides across partners.
 */
function buildOcppStartTag(partyId: string, uid: string): string {
  const cleanUid = uid.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanParty = partyId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase() || 'EXT';
  const raw = `OC_${cleanParty}_${cleanUid}`;
  return raw.slice(0, 20);
}

// ---------------------------------------------------------------------------
// Auth & Credentials Handshake (CPO role)
// ---------------------------------------------------------------------------

export async function verifyIncomingOcpiCpoToken(
  authHeader: string | undefined,
  allowTokenA = false,
): Promise<OcpiConnectionDoc | null> {
  const candidates = extractOcpiTokenCandidates(authHeader);
  if (candidates.length === 0) return null;

  const conns = await OcpiConnection.find({ role: 'CPO' }).select('+tokenA +tokenC +tokenB');
  for (const conn of conns) {
    if (conn.status === 'CONNECTED' && conn.tokenC && candidates.includes(conn.tokenC)) {
      return conn;
    }
    if (allowTokenA && conn.tokenA && candidates.includes(conn.tokenA)) {
      return conn;
    }
  }
  return null;
}

async function fetchPartnerEndpoints(versionsUrl: string, tokenB: string) {
  const headers = {
    Authorization: `Token ${encodeOcpiToken(tokenB)}`,
    Accept: 'application/json',
  };

  let vRes: Response;
  try {
    vRes = await fetch(versionsUrl, { headers, signal: AbortSignal.timeout(8_000) });
  } catch (err) {
    throw Object.assign(badRequest(`Cannot reach partner versions URL: ${(err as Error).message}`), {
      ocpiStatusCode: 3001,
    });
  }
  if (!vRes.ok) {
    throw Object.assign(badRequest(`Partner versions URL returned HTTP ${vRes.status}`), {
      ocpiStatusCode: 3001,
    });
  }
  const vJson = (await vRes.json().catch(() => null)) as {
    status_code?: number;
    data?: Array<{ version?: string; url?: string }>;
  } | null;
  const v221 = vJson?.data?.find((v) => v.version === '2.2.1');
  if (!v221?.url) {
    throw Object.assign(badRequest('Partner does not advertise OCPI 2.2.1'), { ocpiStatusCode: 3002 });
  }

  let dRes: Response;
  try {
    dRes = await fetch(v221.url, { headers, signal: AbortSignal.timeout(8_000) });
  } catch (err) {
    throw Object.assign(badRequest(`Cannot reach partner 2.2.1 endpoints: ${(err as Error).message}`), {
      ocpiStatusCode: 3001,
    });
  }
  if (!dRes.ok) {
    throw Object.assign(badRequest(`Partner 2.2.1 endpoints returned HTTP ${dRes.status}`), {
      ocpiStatusCode: 3003,
    });
  }
  const dJson = (await dRes.json().catch(() => null)) as {
    data?: { endpoints?: Array<{ identifier?: string; role?: string; url?: string }> };
  } | null;
  const eps = dJson?.data?.endpoints ?? [];
  const endpointsMap = new Map<string, string>();
  for (const ep of eps) {
    if (ep.identifier && ep.url && (!ep.role || ep.role === 'RECEIVER')) {
      endpointsMap.set(ep.identifier, ep.url);
    }
  }
  return endpointsMap;
}

function cpoCredentialsPayload(token: string) {
  return {
    token,
    url: ocpiPublicVersionsUrl(),
    roles: [
      {
        role: 'CPO',
        country_code: CPO_COUNTRY,
        party_id: CPO_PARTY,
        business_details: {
          name: 'Eplug.mn',
          website: 'https://www.eplug.mn',
        },
      },
    ],
  };
}

export async function handleCpoCredentialsPost(
  conn: OcpiConnectionDoc,
  body: {
    token?: string;
    url?: string;
    roles?: Array<{ role?: string; country_code?: string; party_id?: string }>;
  },
) {
  if (!body.token || !body.url || !Array.isArray(body.roles) || body.roles.length === 0) {
    throw Object.assign(badRequest('Missing token, url, or roles'), { ocpiStatusCode: 2001 });
  }
  const matchingRole = body.roles.find(
    (r) =>
      r.country_code?.toUpperCase() === conn.emspCountryCode.toUpperCase() &&
      r.party_id?.toUpperCase() === conn.emspPartyId.toUpperCase(),
  );
  if (!matchingRole) {
    throw Object.assign(
      badRequest(`roles must include ${conn.emspCountryCode}/${conn.emspPartyId}`),
      { ocpiStatusCode: 2001 },
    );
  }

  const endpoints = await fetchPartnerEndpoints(body.url, body.token);
  const newTokenC = crypto.randomBytes(24).toString('base64url');

  conn.versionsUrl = body.url;
  conn.tokenB = body.token;
  conn.tokenC = newTokenC;
  conn.tokenA = undefined;
  conn.endpoints = endpoints as unknown as typeof conn.endpoints;
  conn.status = 'CONNECTED';
  conn.lastHandshakeAt = new Date();
  conn.lastError = undefined;
  await conn.save();

  cpoLogger.info({ partner: conn.code, party: `${conn.emspCountryCode}/${conn.emspPartyId}` }, 'OCPI CPO partner connected');
  return cpoCredentialsPayload(newTokenC);
}

export async function handleCpoCredentialsPut(
  conn: OcpiConnectionDoc,
  body: {
    token?: string;
    url?: string;
    roles?: Array<{ role?: string; country_code?: string; party_id?: string }>;
  },
) {
  if (conn.status !== 'CONNECTED') throw unauthorized('Not connected');
  return handleCpoCredentialsPost(conn, body);
}

export function handleCpoCredentialsGet(conn: OcpiConnectionDoc) {
  return cpoCredentialsPayload(conn.tokenC ?? '');
}

export async function handleCpoCredentialsDelete(conn: OcpiConnectionDoc) {
  conn.status = 'DISCONNECTED';
  conn.tokenA = undefined;
  conn.tokenB = undefined;
  conn.tokenC = undefined;
  await conn.save();
}

// ---------------------------------------------------------------------------
// Station Scoping & Mapping (Locations + Tariffs)
// ---------------------------------------------------------------------------

async function allowedChargePointsFilter(conn: OcpiConnectionDoc): Promise<Record<string, unknown>> {
  const allowed = (conn.allowedChargePointIds ?? []).filter(Boolean);
  if (allowed.length > 0) {
    return { _id: { $in: allowed } };
  }
  return {};
}

function tariffIdForCp(cp: { tariffPerKwh?: number | null; tariffZones?: Array<unknown> }): string {
  if (cp.tariffZones && cp.tariffZones.length > 0) {
    return `eplug-zones-${Math.round(cp.tariffPerKwh ?? 1000)}`;
  }
  return `eplug-flat-${Math.round(cp.tariffPerKwh ?? 1000)}`;
}

function mapOcpiLocation(
  cp: any,
  connectors: any[],
) {
  const isOnline = connectionManager.isOnline(cp.cpId) || Boolean(cp.isOnline);
  const tariffId = tariffIdForCp(cp);

  const evses = connectors
    .filter((c) => (c.connectorId ?? 0) > 0)
    .sort((a, b) => a.connectorId - b.connectorId)
    .map((c) => {
      const std = CONNECTOR_TO_OCPI_STANDARD[c.connectorType ?? 'GBT'] ?? {
        standard: 'GBT_DC',
        powerType: 'DC',
      };
      const powerW = Math.round((c.powerKw ?? 60) * 1000);
      const status = !isOnline
        ? 'UNKNOWN'
        : OCPP_TO_OCPI_STATUS[c.status ?? 'Unavailable'] ?? 'INOPERATIVE';
      const voltage = std.powerType === 'DC' ? 750 : 380;
      const amperage = Math.max(1, Math.round(powerW / voltage));

      return {
        uid: `${cp.cpId}-${c.connectorId}`,
        evse_id: `MN*${CPO_PARTY}*E${cp.cpId.replace(/[^a-zA-Z0-9]/g, '')}*${c.connectorId}`,
        status,
        capabilities: ['REMOTE_START_STOP_CAPABLE', 'RFID_READER'],
        connectors: [
          {
            id: String(c.connectorId),
            standard: std.standard,
            format: 'CABLE',
            power_type: std.powerType,
            max_voltage: voltage,
            max_amperage: amperage,
            max_electric_power: powerW,
            tariff_ids: [tariffId],
            last_updated: ocpiTimestamp(c.statusTimestamp ? new Date(c.statusTimestamp) : new Date(cp.updatedAt ?? Date.now())),
          },
        ],
        last_updated: ocpiTimestamp(c.statusTimestamp ? new Date(c.statusTimestamp) : new Date(cp.updatedAt ?? Date.now())),
      };
    });

  return {
    country_code: CPO_COUNTRY,
    party_id: CPO_PARTY,
    id: cp.cpId,
    publish: true,
    name: cp.name || cp.cpId,
    address: cp.location?.address || cp.name || cp.cpId,
    city: 'Ulaanbaatar',
    country: 'MNG',
    coordinates: {
      latitude: String(cp.location?.lat ?? 47.918873),
      longitude: String(cp.location?.lng ?? 106.917701),
    },
    evses,
    operator: { name: 'Eplug.mn', website: 'https://www.eplug.mn' },
    time_zone: 'Asia/Ulaanbaatar',
    opening_times: { twentyfourseven: true },
    last_updated: ocpiTimestamp(cp.updatedAt ? new Date(cp.updatedAt) : new Date()),
  };
}

function minuteToHHMM(min: number): string {
  const m = ((min % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function exclVatFromInclVat(inclVat: number): number {
  return Math.round((inclVat / 1.1) * 10000) / 10000;
}

function mapOcpiTariffForCp(cp: any) {
  const id = tariffIdForCp(cp);
  const zones = Array.isArray(cp.tariffZones) && cp.tariffZones.length > 0 ? cp.tariffZones : null;

  const elements = zones
    ? zones.map((z: { startMinute: number; endMinute: number; tariffPerKwh: number }) => ({
        price_components: [
          {
            type: 'ENERGY',
            price: exclVatFromInclVat(z.tariffPerKwh),
            vat: 10,
            step_size: 1,
          },
        ],
        restrictions: {
          start_time: minuteToHHMM(z.startMinute),
          end_time: minuteToHHMM(z.endMinute),
        },
      }))
    : [
        {
          price_components: [
            {
              type: 'ENERGY',
              price: exclVatFromInclVat(cp.tariffPerKwh ?? 1000),
              vat: 10,
              step_size: 1,
            },
          ],
        },
      ];

  return {
    country_code: CPO_COUNTRY,
    party_id: CPO_PARTY,
    id,
    currency: 'MNT',
    type: 'REGULAR',
    elements,
    last_updated: ocpiTimestamp(cp.updatedAt ? new Date(cp.updatedAt) : new Date()),
  };
}

export async function listCpoLocations(
  conn: OcpiConnectionDoc,
  opts: { offset: number; limit: number; dateFrom?: Date; dateTo?: Date },
) {
  const filter: Record<string, unknown> = await allowedChargePointsFilter(conn);
  if (opts.dateFrom || opts.dateTo) {
    filter.updatedAt = {
      ...(opts.dateFrom ? { $gte: opts.dateFrom } : {}),
      ...(opts.dateTo ? { $lte: opts.dateTo } : {}),
    };
  }
  const [cps, total] = await Promise.all([
    ChargePoint.find(filter).sort({ cpId: 1 }).skip(opts.offset).limit(opts.limit).lean(),
    ChargePoint.countDocuments(filter),
  ]);
  const cpIds = cps.map((c) => c._id);
  const connectors = cpIds.length > 0
    ? await Connector.find({ chargePointId: { $in: cpIds }, connectorId: { $gt: 0 } }).lean()
    : [];
  const byCp = new Map<string, typeof connectors>();
  for (const c of connectors) {
    const k = String(c.chargePointId);
    const list = byCp.get(k);
    if (list) list.push(c);
    else byCp.set(k, [c]);
  }
  return {
    data: cps.map((cp) => mapOcpiLocation(cp, byCp.get(String(cp._id)) ?? [])),
    total,
  };
}

export async function getCpoLocation(conn: OcpiConnectionDoc, locationId: string) {
  const baseFilter = await allowedChargePointsFilter(conn);
  const cp = await ChargePoint.findOne({ ...baseFilter, cpId: locationId }).lean();
  if (!cp) throw notFound('Location not found');
  const connectors = await Connector.find({ chargePointId: cp._id, connectorId: { $gt: 0 } }).lean();
  return mapOcpiLocation(cp, connectors);
}

export async function getCpoEvse(conn: OcpiConnectionDoc, locationId: string, evseUid: string) {
  const loc = await getCpoLocation(conn, locationId);
  const evse = loc.evses.find((e) => e.uid === evseUid);
  if (!evse) throw notFound('EVSE not found');
  return evse;
}

export async function getCpoConnector(
  conn: OcpiConnectionDoc,
  locationId: string,
  evseUid: string,
  connectorId: string,
) {
  const evse = await getCpoEvse(conn, locationId, evseUid);
  const connector = evse.connectors.find((c) => c.id === connectorId);
  if (!connector) throw notFound('Connector not found');
  return connector;
}

export async function listCpoTariffs(
  conn: OcpiConnectionDoc,
  opts: { offset: number; limit: number; dateFrom?: Date; dateTo?: Date },
) {
  const filter: Record<string, unknown> = await allowedChargePointsFilter(conn);
  const cps = await ChargePoint.find(filter).lean();
  const byId = new Map<string, ReturnType<typeof mapOcpiTariffForCp>>();
  for (const cp of cps) {
    const t = mapOcpiTariffForCp(cp);
    if (!byId.has(t.id)) byId.set(t.id, t);
  }
  const all = [...byId.values()].filter((t) => {
    const ts = new Date(t.last_updated).getTime();
    if (opts.dateFrom && ts < opts.dateFrom.getTime()) return false;
    if (opts.dateTo && ts > opts.dateTo.getTime()) return false;
    return true;
  });
  return {
    data: all.slice(opts.offset, opts.offset + opts.limit),
    total: all.length,
  };
}

// ---------------------------------------------------------------------------
// Tokens RECEIVER
// ---------------------------------------------------------------------------

export async function upsertCpoToken(
  conn: OcpiConnectionDoc,
  countryCode: string,
  partyId: string,
  uid: string,
  type: string,
  body: Record<string, unknown>,
  isPatch = false,
) {
  if (
    countryCode.toUpperCase() !== conn.emspCountryCode.toUpperCase() ||
    partyId.toUpperCase() !== conn.emspPartyId.toUpperCase()
  ) {
    throw forbidden('Token country_code/party_id does not match partner');
  }

  const update: Record<string, unknown> = {
    lastUpdated: body.last_updated ? new Date(String(body.last_updated)) : new Date(),
  };
  if (body.contract_id !== undefined) update.contractId = String(body.contract_id);
  else if (!isPatch) update.contractId = `${countryCode}-${partyId}-${uid}`;
  if (body.issuer !== undefined) update.issuer = String(body.issuer);
  else if (!isPatch) update.issuer = conn.name;
  if (body.visual_number !== undefined) update.visualNumber = String(body.visual_number);
  if (body.group_id !== undefined) update.groupId = String(body.group_id);
  if (body.valid !== undefined) update.valid = Boolean(body.valid);
  else if (!isPatch) update.valid = true;
  if (body.whitelist !== undefined) update.whitelist = String(body.whitelist);
  else if (!isPatch) update.whitelist = 'ALLOWED';
  if (body.language !== undefined) update.language = String(body.language);

  const doc = await OcpiCpoToken.findOneAndUpdate(
    {
      connectionCode: conn.code,
      countryCode: countryCode.toUpperCase(),
      partyId: partyId.toUpperCase(),
      uid,
      type: type.toUpperCase(),
    },
    { $set: update },
    { upsert: !isPatch, new: true },
  );
  if (!doc) throw notFound('Token not found');
  return doc;
}

export async function getCpoToken(
  conn: OcpiConnectionDoc,
  countryCode: string,
  partyId: string,
  uid: string,
  type: string,
) {
  if (
    countryCode.toUpperCase() !== conn.emspCountryCode.toUpperCase() ||
    partyId.toUpperCase() !== conn.emspPartyId.toUpperCase()
  ) {
    throw forbidden('Token country_code/party_id does not match partner');
  }
  const doc = await OcpiCpoToken.findOne({
    connectionCode: conn.code,
    countryCode: countryCode.toUpperCase(),
    partyId: partyId.toUpperCase(),
    uid,
    type: type.toUpperCase(),
  }).lean();
  if (!doc) throw notFound('Token not found');
  return {
    country_code: doc.countryCode,
    party_id: doc.partyId,
    uid: doc.uid,
    type: doc.type,
    contract_id: doc.contractId,
    ...(doc.visualNumber ? { visual_number: doc.visualNumber } : {}),
    issuer: doc.issuer,
    ...(doc.groupId ? { group_id: doc.groupId } : {}),
    valid: doc.valid,
    whitelist: doc.whitelist,
    ...(doc.language ? { language: doc.language } : {}),
    last_updated: ocpiTimestamp(doc.lastUpdated ? new Date(doc.lastUpdated) : new Date()),
  };
}

// ---------------------------------------------------------------------------
// Sessions & CDRs SENDER
// ---------------------------------------------------------------------------

function mapTxToOcpiSession(tx: any, cp: any) {
  const kwh = Number(((tx.energyWh ?? 0) / 1000).toFixed(3));
  const inclVat = Math.round(tx.cost ?? 0);
  const vat = calculateVat(inclVat);
  const exclVat = Math.max(0, inclVat - vat);
  const status =
    tx.status === 'Active'
      ? 'ACTIVE'
      : kwh < 0.01
      ? 'INVALID'
      : 'COMPLETED';

  const dimensions: Array<{ type: string; volume: number }> = [];
  if (tx.lastSocPercent != null) {
    dimensions.push({ type: 'STATE_OF_CHARGE', volume: tx.lastSocPercent });
  }
  if (status === 'ACTIVE' && tx.lastPowerW != null && tx.lastPowerW > 0) {
    dimensions.push({ type: 'POWER', volume: Number((tx.lastPowerW / 1000).toFixed(2)) });
  }

  return {
    country_code: CPO_COUNTRY,
    party_id: CPO_PARTY,
    id: String(tx._id),
    start_date_time: ocpiTimestamp(new Date(tx.startTimestamp)),
    ...(tx.stopTimestamp ? { end_date_time: ocpiTimestamp(new Date(tx.stopTimestamp)) } : {}),
    kwh,
    cdr_token: {
      country_code: tx.ocpiCpo?.countryCode ?? 'MN',
      party_id: tx.ocpiCpo?.partyId ?? 'EXT',
      uid: tx.ocpiCpo?.tokenUid ?? tx.idTag,
      type: tx.ocpiCpo?.tokenType ?? 'APP_USER',
      contract_id: tx.ocpiCpo?.contractId ?? tx.idTag,
    },
    auth_method: tx.ocpiCpo?.authMethod ?? 'COMMAND',
    ...(tx.ocpiCpo?.authorizationReference ? { authorization_reference: tx.ocpiCpo.authorizationReference } : {}),
    location_id: cp?.cpId ?? String(tx.chargePointId),
    evse_uid: `${cp?.cpId ?? String(tx.chargePointId)}-${tx.connectorId}`,
    connector_id: String(tx.connectorId),
    currency: 'MNT',
    total_cost: { excl_vat: exclVat, incl_vat: inclVat },
    ...(dimensions.length > 0
      ? {
          charging_periods: [
            {
              start_date_time: ocpiTimestamp(new Date(tx.updatedAt ?? tx.startTimestamp)),
              dimensions,
            },
          ],
        }
      : {}),
    status,
    last_updated: ocpiTimestamp(new Date(tx.updatedAt ?? tx.stopTimestamp ?? tx.startTimestamp)),
  };
}

function mapTxToOcpiCdr(tx: any, cp: any, connector: any) {
  const kwh = Number(((tx.energyWh ?? 0) / 1000).toFixed(3));
  const inclVat = Math.round(tx.cost ?? 0);
  const vat = calculateVat(inclVat);
  const exclVat = Math.max(0, inclVat - vat);
  const start = new Date(tx.startTimestamp);
  const end = new Date(tx.stopTimestamp ?? tx.updatedAt ?? start);
  const totalTimeHours = Math.max(0, Number(((end.getTime() - start.getTime()) / 3_600_000).toFixed(4)));
  const tariff = mapOcpiTariffForCp(cp ?? { tariffPerKwh: tx.tariffPerKwh ?? 1000 });
  const std = CONNECTOR_TO_OCPI_STANDARD[connector?.connectorType ?? 'GBT'] ?? {
    standard: 'GBT_DC',
    powerType: 'DC',
  };

  const breakdown = Array.isArray(tx.priceBreakdown) && tx.priceBreakdown.length > 0
    ? tx.priceBreakdown
    : computeSessionPriceBreakdown({
        startTimestamp: start,
        stopTimestamp: end,
        energyWh: tx.energyWh ?? 0,
        targetTotalAmount: inclVat,
        tariffZones: tx.tariffZones,
        fallbackTariffPerKwh: tx.tariffPerKwh,
      });

  const chargingPeriods = breakdown.map((b: any) => ({
    start_date_time: ocpiTimestamp(new Date(b.start_at ?? start)),
    dimensions: [
      { type: 'ENERGY', volume: Number(b.kwh ?? kwh) },
      ...(totalTimeHours > 0 ? [{ type: 'TIME', volume: Number((totalTimeHours / breakdown.length).toFixed(4)) }] : []),
    ],
    tariff_id: tariff.id,
  }));

  return {
    country_code: CPO_COUNTRY,
    party_id: CPO_PARTY,
    id: String(tx._id),
    session_id: String(tx._id),
    start_date_time: ocpiTimestamp(start),
    end_date_time: ocpiTimestamp(end),
    cdr_token: {
      country_code: tx.ocpiCpo?.countryCode ?? 'MN',
      party_id: tx.ocpiCpo?.partyId ?? 'EXT',
      uid: tx.ocpiCpo?.tokenUid ?? tx.idTag,
      type: tx.ocpiCpo?.tokenType ?? 'APP_USER',
      contract_id: tx.ocpiCpo?.contractId ?? tx.idTag,
    },
    auth_method: tx.ocpiCpo?.authMethod ?? 'COMMAND',
    ...(tx.ocpiCpo?.authorizationReference ? { authorization_reference: tx.ocpiCpo.authorizationReference } : {}),
    cdr_location: {
      id: cp?.cpId ?? String(tx.chargePointId),
      name: cp?.name || cp?.cpId || 'Eplug.mn',
      address: cp?.location?.address || cp?.name || 'Ulaanbaatar',
      city: 'Ulaanbaatar',
      country: 'MNG',
      coordinates: {
        latitude: String(cp?.location?.lat ?? 47.918873),
        longitude: String(cp?.location?.lng ?? 106.917701),
      },
      evse_uid: `${cp?.cpId ?? String(tx.chargePointId)}-${tx.connectorId}`,
      evse_id: `MN*${CPO_PARTY}*E${(cp?.cpId ?? 'ST').replace(/[^a-zA-Z0-9]/g, '')}*${tx.connectorId}`,
      connector_id: String(tx.connectorId),
      connector_standard: std.standard,
      connector_format: 'CABLE',
      connector_power_type: std.powerType,
    },
    currency: 'MNT',
    tariffs: [tariff],
    charging_periods: chargingPeriods,
    total_cost: { excl_vat: exclVat, incl_vat: inclVat },
    total_energy: kwh,
    total_time: totalTimeHours,
    last_updated: ocpiTimestamp(end),
  };
}

export async function listCpoSessions(
  conn: OcpiConnectionDoc,
  opts: { offset: number; limit: number; dateFrom?: Date; dateTo?: Date },
) {
  const filter: Record<string, unknown> = { 'ocpiCpo.partnerCode': conn.code };
  if (opts.dateFrom || opts.dateTo) {
    filter.$or = [
      { status: 'Active' },
      {
        updatedAt: {
          ...(opts.dateFrom ? { $gte: opts.dateFrom } : {}),
          ...(opts.dateTo ? { $lte: opts.dateTo } : {}),
        },
      },
    ];
  }
  const [rows, total] = await Promise.all([
    Transaction.find(filter).sort({ startTimestamp: -1 }).skip(opts.offset).limit(opts.limit).lean(),
    Transaction.countDocuments(filter),
  ]);
  const cpIds = [...new Set(rows.map((r) => r.chargePointId))];
  const cps = cpIds.length > 0 ? await ChargePoint.find({ _id: { $in: cpIds } }).lean() : [];
  const cpMap = new Map(cps.map((c) => [String(c._id), c]));
  return {
    data: rows.map((r) => mapTxToOcpiSession(r, cpMap.get(String(r.chargePointId)))),
    total,
  };
}

export async function listCpoCdrs(
  conn: OcpiConnectionDoc,
  opts: { offset: number; limit: number; dateFrom?: Date; dateTo?: Date },
) {
  const filter: Record<string, unknown> = {
    'ocpiCpo.partnerCode': conn.code,
    status: 'Completed',
    energyWh: { $gte: 10 },
  };
  if (opts.dateFrom || opts.dateTo) {
    filter.stopTimestamp = {
      ...(opts.dateFrom ? { $gte: opts.dateFrom } : {}),
      ...(opts.dateTo ? { $lte: opts.dateTo } : {}),
    };
  }
  const [rows, total] = await Promise.all([
    Transaction.find(filter).sort({ stopTimestamp: -1 }).skip(opts.offset).limit(opts.limit).lean(),
    Transaction.countDocuments(filter),
  ]);
  const cpIds = [...new Set(rows.map((r) => r.chargePointId))];
  const [cps, connectors] = await Promise.all([
    cpIds.length > 0 ? ChargePoint.find({ _id: { $in: cpIds } }).lean() : [],
    cpIds.length > 0 ? Connector.find({ chargePointId: { $in: cpIds } }).lean() : [],
  ]);
  const cpMap = new Map(cps.map((c) => [String(c._id), c]));
  const connMap = new Map(connectors.map((c) => [`${c.chargePointId}:${c.connectorId}`, c]));
  return {
    data: rows.map((r) =>
      mapTxToOcpiCdr(
        r,
        cpMap.get(String(r.chargePointId)),
        connMap.get(`${r.chargePointId}:${r.connectorId}`),
      ),
    ),
    total,
  };
}

// ---------------------------------------------------------------------------
// Commands RECEIVER (START_SESSION / STOP_SESSION)
// ---------------------------------------------------------------------------

async function postCommandResult(
  responseUrl: string,
  tokenB: string | null | undefined,
  result: 'ACCEPTED' | 'REJECTED' | 'TIMEOUT' | 'FAILED' | 'UNKNOWN_SESSION',
) {
  if (!responseUrl || !tokenB) return;
  try {
    await fetch(responseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Token ${encodeOcpiToken(tokenB)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ result }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    cpoLogger.warn({ err, responseUrl, result }, 'Failed to POST OCPI CommandResult');
  }
}

export async function handleCpoStartSession(
  conn: OcpiConnectionDoc,
  body: {
    response_url?: string;
    token?: { uid?: string; type?: string; country_code?: string; party_id?: string; contract_id?: string; valid?: boolean };
    location_id?: string;
    evse_uid?: string;
    connector_id?: string;
    authorization_reference?: string;
  },
): Promise<{ result: 'ACCEPTED' | 'REJECTED'; timeout: number; message?: Array<{ language: string; text: string }> }> {
  const { response_url, token, location_id, evse_uid, connector_id, authorization_reference } = body;
  if (!response_url || !token?.uid || token.valid === false || !location_id) {
    return {
      result: 'REJECTED',
      timeout: 0,
      message: [{ language: 'en', text: 'Missing response_url, valid token, or location_id' }],
    };
  }

  const baseFilter = await allowedChargePointsFilter(conn);
  const cp = await ChargePoint.findOne({ ...baseFilter, cpId: location_id }).lean();
  if (!cp) {
    return {
      result: 'REJECTED',
      timeout: 0,
      message: [{ language: 'en', text: 'Location not found or not accessible' }],
    };
  }
  if (!connectionManager.isOnline(cp.cpId)) {
    return {
      result: 'REJECTED',
      timeout: 0,
      message: [{ language: 'en', text: 'Station is offline' }],
    };
  }

  let resolvedConnectorId = connector_id ? Number(connector_id) : undefined;
  if (!resolvedConnectorId && evse_uid) {
    const suffix = evse_uid.split('-').pop();
    const parsed = Number(suffix);
    if (Number.isInteger(parsed) && parsed > 0) resolvedConnectorId = parsed;
  }

  const connectors = await Connector.find({ chargePointId: cp._id, connectorId: { $gt: 0 } }).lean();
  const targetConn = resolvedConnectorId
    ? connectors.find((c) => c.connectorId === resolvedConnectorId)
    : connectors.find((c) => c.status === 'Available' || c.status === 'Preparing') ?? connectors[0];

  if (!targetConn || (targetConn.status !== 'Available' && targetConn.status !== 'Preparing')) {
    return {
      result: 'REJECTED',
      timeout: 0,
      message: [{ language: 'en', text: 'Connector is busy or unavailable' }],
    };
  }

  const idTag = buildOcppStartTag(conn.emspPartyId, token.uid);
  pendingOcpiStarts.set(idTag, {
    partnerCode: conn.code,
    countryCode: (token.country_code || conn.emspCountryCode).toUpperCase(),
    partyId: (token.party_id || conn.emspPartyId).toUpperCase(),
    tokenUid: token.uid,
    tokenType: (token.type || 'APP_USER').toUpperCase(),
    contractId: token.contract_id,
    authorizationReference: authorization_reference,
    authMethod: 'COMMAND',
    createdAt: Date.now(),
  });

  // Fire RemoteStartTransaction asynchronously and report CommandResult to response_url
  void (async () => {
    try {
      const res = await connectionManager.send<{ status: string }>(
        cp.cpId,
        'RemoteStartTransaction',
        { idTag, connectorId: targetConn.connectorId },
        `ocpi:${conn.code}`,
      );
      if (res.status === 'Accepted') {
        await postCommandResult(response_url, conn.tokenB, 'ACCEPTED');
      } else {
        pendingOcpiStarts.delete(idTag);
        await postCommandResult(response_url, conn.tokenB, 'REJECTED');
      }
    } catch {
      pendingOcpiStarts.delete(idTag);
      await postCommandResult(response_url, conn.tokenB, 'TIMEOUT');
    }
  })();

  return { result: 'ACCEPTED', timeout: 300 };
}

export async function handleCpoStopSession(
  conn: OcpiConnectionDoc,
  body: { response_url?: string; session_id?: string },
): Promise<{ result: 'ACCEPTED' | 'REJECTED' | 'UNKNOWN_SESSION'; timeout: number }> {
  const txId = Number(body.session_id);
  if (!body.response_url || !Number.isInteger(txId)) {
    return { result: 'UNKNOWN_SESSION', timeout: 0 };
  }
  const tx = await Transaction.findOne({ _id: txId, 'ocpiCpo.partnerCode': conn.code }).lean();
  if (!tx) return { result: 'UNKNOWN_SESSION', timeout: 0 };
  if (tx.status !== 'Active') return { result: 'REJECTED', timeout: 0 };

  const cp = await ChargePoint.findById(tx.chargePointId).select('cpId').lean();
  if (!cp || !connectionManager.isOnline(cp.cpId)) {
    return { result: 'REJECTED', timeout: 0 };
  }

  void (async () => {
    try {
      const res = await connectionManager.send<{ status: string }>(
        cp.cpId,
        'RemoteStopTransaction',
        { transactionId: tx._id },
        `ocpi:${conn.code}`,
      );
      await postCommandResult(
        body.response_url!,
        conn.tokenB,
        res.status === 'Accepted' ? 'ACCEPTED' : 'REJECTED',
      );
    } catch {
      await postCommandResult(body.response_url!, conn.tokenB, 'FAILED');
    }
  })();

  return { result: 'ACCEPTED', timeout: 60 };
}

// ---------------------------------------------------------------------------
// Outbound Push Worker (Locations PATCH, Sessions PUT/PATCH, CDRs POST)
// ---------------------------------------------------------------------------

const sessionPatchSentAt = new Map<number, number>();

async function pushWithRetry(
  url: string,
  method: 'POST' | 'PUT' | 'PATCH',
  tokenB: string,
  body: unknown,
  attempt = 0,
): Promise<void> {
  const retryDelaysMs = [30_000, 60_000, 120_000, 240_000, 480_000, 960_000];
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Token ${encodeOcpiToken(tokenB)}`,
        'Content-Type': 'application/json',
        'X-Request-ID': crypto.randomUUID(),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return;
    throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    if (attempt < retryDelaysMs.length) {
      setTimeout(() => {
        void pushWithRetry(url, method, tokenB, body, attempt + 1);
      }, retryDelaysMs[attempt]);
    } else {
      cpoLogger.warn({ err, url, method }, 'OCPI CPO push failed after retries');
    }
  }
}

async function getConnectedCpoPartnersForStation(chargePointId: Types.ObjectId) {
  const partners = await OcpiConnection.find({ role: 'CPO', status: 'CONNECTED' })
    .select('+tokenB')
    .lean();
  return partners.filter((p) => {
    if (!p.tokenB) return false;
    const allowed = (p.allowedChargePointIds ?? []) as unknown[];
    return allowed.length === 0 || allowed.some((id) => String(id) === String(chargePointId));
  });
}

let listenersStarted = false;

export function startOcpiCpoPushListeners(): void {
  if (listenersStarted || !env.OCPI_ENABLED) return;
  listenersStarted = true;

  bus.on('connector.status', (ev) => {
    const data = ev.data as { connectorId?: number; status?: string } | undefined;
    if (!ev.chargePointId || !data?.connectorId || data.connectorId <= 0) return;
    void (async () => {
      const cp = await ChargePoint.findOne({ cpId: ev.chargePointId }).select('_id cpId isOnline').lean();
      if (!cp) return;
      const partners = await getConnectedCpoPartnersForStation(cp._id as Types.ObjectId);
      if (partners.length === 0) return;
      const ocpiStatus = !cp.isOnline && !connectionManager.isOnline(cp.cpId)
        ? 'UNKNOWN'
        : OCPP_TO_OCPI_STATUS[data.status ?? 'Unavailable'] ?? 'INOPERATIVE';
      const payload = { status: ocpiStatus, last_updated: ocpiTimestamp() };

      for (const p of partners) {
        const eps = p.endpoints as unknown as Record<string, string> | undefined;
        const base = eps?.locations;
        if (!base || !p.tokenB) continue;
        const url = `${base.replace(/\/+$/, '')}/${CPO_COUNTRY}/${CPO_PARTY}/${encodeURIComponent(cp.cpId)}/${encodeURIComponent(`${cp.cpId}-${data.connectorId}`)}`;
        void pushWithRetry(url, 'PATCH', p.tokenB, payload);
      }
    })();
  });

  const pushAllConnectorsForStation = (cpId: string, offline: boolean) => {
    void (async () => {
      const cp = await ChargePoint.findOne({ cpId }).select('_id cpId').lean();
      if (!cp) return;
      const [partners, connectors] = await Promise.all([
        getConnectedCpoPartnersForStation(cp._id as Types.ObjectId),
        Connector.find({ chargePointId: cp._id, connectorId: { $gt: 0 } }).lean(),
      ]);
      if (partners.length === 0) return;
      for (const c of connectors) {
        const ocpiStatus = offline
          ? 'UNKNOWN'
          : OCPP_TO_OCPI_STATUS[c.status ?? 'Unavailable'] ?? 'INOPERATIVE';
        const payload = { status: ocpiStatus, last_updated: ocpiTimestamp() };
        for (const p of partners) {
          const eps = p.endpoints as unknown as Record<string, string> | undefined;
          const base = eps?.locations;
          if (!base || !p.tokenB) continue;
          const url = `${base.replace(/\/+$/, '')}/${CPO_COUNTRY}/${CPO_PARTY}/${encodeURIComponent(cp.cpId)}/${encodeURIComponent(`${cp.cpId}-${c.connectorId}`)}`;
          void pushWithRetry(url, 'PATCH', p.tokenB, payload);
        }
      }
    })();
  };

  bus.on('chargepoint.connected', (ev) => {
    if (ev.chargePointId) pushAllConnectorsForStation(ev.chargePointId, false);
  });
  bus.on('chargepoint.disconnected', (ev) => {
    if (ev.chargePointId) pushAllConnectorsForStation(ev.chargePointId, true);
  });

  bus.on('transaction.started', (ev) => {
    const data = ev.data as { transactionId?: number } | undefined;
    if (!data?.transactionId) return;
    void (async () => {
      const tx = await Transaction.findById(data.transactionId).lean();
      if (!tx?.ocpiCpo?.partnerCode) return;
      const partner = await OcpiConnection.findOne({
        code: tx.ocpiCpo.partnerCode,
        role: 'CPO',
        status: 'CONNECTED',
      }).select('+tokenB').lean();
      const eps = partner?.endpoints as unknown as Record<string, string> | undefined;
      if (!partner?.tokenB || !eps?.sessions) return;
      const cp = await ChargePoint.findById(tx.chargePointId).lean();
      const session = mapTxToOcpiSession(tx, cp);
      const url = `${eps.sessions.replace(/\/+$/, '')}/${CPO_COUNTRY}/${CPO_PARTY}/${tx._id}`;
      void pushWithRetry(url, 'PUT', partner.tokenB, session);
    })();
  });

  bus.on('transaction.metervalue', (ev) => {
    const data = ev.data as { transactionId?: number } | undefined;
    if (!data?.transactionId) return;
    const now = Date.now();
    const last = sessionPatchSentAt.get(data.transactionId) ?? 0;
    if (now - last < 55_000) return;
    sessionPatchSentAt.set(data.transactionId, now);

    void (async () => {
      const tx = await Transaction.findById(data.transactionId).lean();
      if (!tx?.ocpiCpo?.partnerCode || tx.status !== 'Active') return;
      const partner = await OcpiConnection.findOne({
        code: tx.ocpiCpo.partnerCode,
        role: 'CPO',
        status: 'CONNECTED',
      }).select('+tokenB').lean();
      const eps = partner?.endpoints as unknown as Record<string, string> | undefined;
      if (!partner?.tokenB || !eps?.sessions) return;
      const cp = await ChargePoint.findById(tx.chargePointId).lean();
      const session = mapTxToOcpiSession(tx, cp);
      const patch = {
        kwh: session.kwh,
        total_cost: session.total_cost,
        ...(session.charging_periods ? { charging_periods: session.charging_periods } : {}),
        last_updated: session.last_updated,
      };
      const url = `${eps.sessions.replace(/\/+$/, '')}/${CPO_COUNTRY}/${CPO_PARTY}/${tx._id}`;
      void pushWithRetry(url, 'PATCH', partner.tokenB, patch);
    })();
  });

  bus.on('transaction.stopped', (ev) => {
    const data = ev.data as { transactionId?: number } | undefined;
    if (!data?.transactionId) return;
    sessionPatchSentAt.delete(data.transactionId);

    void (async () => {
      const tx = await Transaction.findById(data.transactionId).lean();
      if (!tx?.ocpiCpo?.partnerCode) return;
      const partner = await OcpiConnection.findOne({
        code: tx.ocpiCpo.partnerCode,
        role: 'CPO',
        status: 'CONNECTED',
      }).select('+tokenB').lean();
      const eps = partner?.endpoints as unknown as Record<string, string> | undefined;
      if (!partner?.tokenB) return;

      const [cp, connector] = await Promise.all([
        ChargePoint.findById(tx.chargePointId).lean(),
        Connector.findOne({ chargePointId: tx.chargePointId, connectorId: tx.connectorId }).lean(),
      ]);

      if (eps?.sessions) {
        const session = mapTxToOcpiSession(tx, cp);
        const sUrl = `${eps.sessions.replace(/\/+$/, '')}/${CPO_COUNTRY}/${CPO_PARTY}/${tx._id}`;
        await pushWithRetry(sUrl, 'PUT', partner.tokenB, session);
      }

      if (eps?.cdrs && (tx.energyWh ?? 0) >= 10) {
        const cdr = mapTxToOcpiCdr(tx, cp, connector);
        const cUrl = eps.cdrs.replace(/\/+$/, '');
        void pushWithRetry(cUrl, 'POST', partner.tokenB, cdr);
      }
    })();
  });
}
