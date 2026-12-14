import crypto from 'node:crypto';
import { env } from '../config/env';
import { badRequest, notFound, serviceUnavailable, unauthorized } from '../lib/errors';
import { logger } from '../lib/logger';
import {
  buildPartnerTariff,
  computeSessionPriceBreakdown,
  partnerTariffIdFor,
} from './partnerTariff.service';
import {
  canSendThrottledSessionUpdate,
  clearSessionUpdateThrottle,
  emitConnectorStatusWebhooks,
  emitPartnerWebhook,
} from './partnerWebhook.service';
import {
  OcpiCdr,
  OcpiCommand,
  OcpiConnection,
  OcpiLocation,
  OcpiSession,
  OcpiTariff,
  type OcpiConnectionDoc,
} from '../models';
import type { OcpiCommandDoc } from '../models/OcpiCommand';
import { balanceOf, debit, findWallet, isInternalTag, resolveWalletOwnerForIdTag } from './wallet.service';

export const CHARGER_MN_CODE = 'charger_mn';

/**
 * The driver API's `transactionId` for a roaming session. Native transactions
 * are positive counters, so roaming ones are negative: `-4471` for charger.mn
 * session "4471", or a negative 31-bit hash when the id is not a number.
 */
export function ocpiDriverTxId(sessionId: string): number {
  if (/^\d{1,15}$/.test(sessionId) && Number(sessionId) > 0) return -Number(sessionId);
  let h = 0;
  for (const ch of sessionId) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  return -((Math.abs(h) % 2_000_000_000) + 1);
}

/** OCPI 2.2.1 UTC timestamp without milliseconds: YYYY-MM-DDTHH:mm:ssZ */
export function ocpiTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Encode a raw OCPI token as base64 for `Authorization: Token <base64>`. */
export function encodeOcpiToken(token: string): string {
  return Buffer.from(token, 'utf8').toString('base64');
}

/**
 * Decode an incoming `Authorization: Token <value>` header.
 * Supports OCPI 2.2.1 base64-encoded tokens and falls back to plain 2.1.1 tokens.
 */
export function extractOcpiTokenCandidates(authHeader: string | undefined): string[] {
  if (!authHeader) return [];
  const match = authHeader.match(/^Token\s+(.+)$/i);
  if (!match) return [];
  const raw = match[1].trim();
  if (!raw) return [];

  const candidates = [raw];
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    if (decoded && encodeOcpiToken(decoded).replace(/=+$/, '') === raw.replace(/=+$/, '')) {
      candidates.unshift(decoded);
    }
  } catch {
    // ignore non-base64
  }
  return candidates;
}

export function ocpiPublicVersionsUrl(): string {
  return `${env.PUBLIC_BASE_URL}${env.OCPI_BASE_PATH}/versions`;
}

export function ocpiPublic221Url(): string {
  return `${env.PUBLIC_BASE_URL}${env.OCPI_BASE_PATH}/2.2.1`;
}

export function ocpiEmspEndpoints() {
  const base221 = ocpiPublic221Url();
  return [
    { identifier: 'credentials', role: 'RECEIVER', url: `${base221}/credentials` },
    { identifier: 'credentials', role: 'SENDER', url: `${base221}/credentials` },
    { identifier: 'locations', role: 'RECEIVER', url: `${base221}/emsp/locations` },
    { identifier: 'sessions', role: 'RECEIVER', url: `${base221}/emsp/sessions` },
    { identifier: 'cdrs', role: 'RECEIVER', url: `${base221}/emsp/cdrs` },
    { identifier: 'commands', role: 'SENDER', url: `${base221}/emsp/commands` },
  ];
}

export async function ensureOcpiConnection(): Promise<OcpiConnectionDoc> {
  let conn = await OcpiConnection.findOne({ code: CHARGER_MN_CODE }).select('+tokenA +tokenB +tokenC');
  if (!conn) {
    conn = await OcpiConnection.create({
      code: CHARGER_MN_CODE,
      name: 'charger.mn',
      cpoCountryCode: env.OCPI_CHARGER_MN_COUNTRY_CODE,
      cpoPartyId: env.OCPI_CHARGER_MN_PARTY_ID,
      emspCountryCode: env.OCPI_COUNTRY_CODE,
      emspPartyId: env.OCPI_PARTY_ID,
      versionsUrl: env.OCPI_CHARGER_MN_VERSIONS_URL,
      status: 'DISCONNECTED',
    });
  }
  return conn;
}

export async function verifyIncomingOcpiToken(
  authHeader: string | undefined,
  allowTokenA = false,
): Promise<OcpiConnectionDoc> {
  const candidates = extractOcpiTokenCandidates(authHeader);
  if (candidates.length === 0) {
    throw unauthorized('Missing or invalid OCPI Authorization header');
  }

  const conn = await OcpiConnection.findOne({ code: CHARGER_MN_CODE }).select('+tokenA +tokenB +tokenC');
  if (!conn) {
    throw unauthorized('OCPI connection not configured');
  }

  const validB = conn.tokenB && candidates.includes(conn.tokenB);
  const validA = allowTokenA && conn.tokenA && candidates.includes(conn.tokenA);

  if (!validB && !validA) {
    throw unauthorized('Invalid OCPI token');
  }
  return conn;
}

interface OcpiEnvelope<T = unknown> {
  data?: T;
  status_code: number;
  status_message?: string;
  timestamp?: string;
}

async function ocpiFetch<T = unknown>(
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<{ body: OcpiEnvelope<T>; headers: Headers; status: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.OCPI_HTTP_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Authorization: `Token ${encodeOcpiToken(token)}`,
        'Content-Type': 'application/json',
        'X-Request-ID': crypto.randomUUID(),
        'X-Correlation-ID': crypto.randomUUID(),
        ...(init.headers ?? {}),
      },
    });

    const text = await res.text();
    let body: OcpiEnvelope<T>;
    try {
      body = JSON.parse(text) as OcpiEnvelope<T>;
    } catch {
      throw serviceUnavailable(`OCPI non-JSON response (${res.status}) from ${url}: ${text.slice(0, 200)}`);
    }

    if (!res.ok || body.status_code !== 1000) {
      throw badRequest(
        `OCPI error from ${url} (HTTP ${res.status}, status_code=${body.status_code}): ${body.status_message ?? 'Unknown error'}`,
        body,
      );
    }

    return { body, headers: res.headers, status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/i);
  return match ? match[1] : null;
}

async function resolveCpoEndpoints(versionsUrl: string, token: string): Promise<Map<string, string>> {
  const versionsRes = await ocpiFetch<Array<{ version: string; url: string }>>(versionsUrl, token);
  const v221 = versionsRes.body.data?.find((v) => v.version === '2.2.1');
  if (!v221?.url) {
    throw badRequest('CPO does not advertise OCPI 2.2.1 in /versions');
  }

  const detailsRes = await ocpiFetch<{
    version: string;
    endpoints: Array<{ identifier: string; role: string; url: string }>;
  }>(v221.url, token);

  const map = new Map<string, string>();
  for (const ep of detailsRes.body.data?.endpoints ?? []) {
    // Store by identifier; credentials can appear twice (SENDER/RECEIVER) with same URL
    map.set(ep.identifier, ep.url);
  }

  if (!map.has('credentials')) {
    throw badRequest('CPO 2.2.1 endpoints missing credentials');
  }
  return map;
}

/**
 * Perform OCPI 2.2.1 credentials handshake with charger.mn using one-time Token A.
 */
export async function performCredentialsHandshake(
  tokenA: string,
  versionsUrl?: string,
): Promise<OcpiConnectionDoc> {
  const conn = await ensureOcpiConnection();
  const targetVersionsUrl = (versionsUrl?.trim() || conn.versionsUrl || env.OCPI_CHARGER_MN_VERSIONS_URL).replace(
    /\/+$/,
    '',
  );

  const endpoints = await resolveCpoEndpoints(targetVersionsUrl, tokenA);
  const credentialsUrl = endpoints.get('credentials');
  if (!credentialsUrl) {
    throw badRequest('CPO credentials endpoint not found');
  }

  const tokenB = crypto.randomBytes(24).toString('base64url');
  // Persist tokenB BEFORE calling POST /credentials so when CPO immediately calls our /versions & /2.2.1
  // during the handshake, verifyIncomingOcpiToken succeeds!
  conn.tokenA = tokenA;
  conn.tokenB = tokenB;
  conn.versionsUrl = targetVersionsUrl;
  conn.emspCountryCode = env.OCPI_COUNTRY_CODE;
  conn.emspPartyId = env.OCPI_PARTY_ID;
  conn.endpoints = endpoints;
  conn.status = 'PENDING';
  conn.lastError = undefined;
  await conn.save();

  try {
    const res = await ocpiFetch<{
      token: string;
      url: string;
      roles?: Array<{ role: string; country_code: string; party_id: string }>;
    }>(credentialsUrl, tokenA, {
      method: 'POST',
      body: JSON.stringify({
        token: tokenB,
        url: ocpiPublicVersionsUrl(),
        roles: [
          {
            role: 'EMSP',
            country_code: env.OCPI_COUNTRY_CODE,
            party_id: env.OCPI_PARTY_ID,
            business_details: {
              name: env.OCPI_BUSINESS_NAME,
              website: env.OCPI_BUSINESS_WEBSITE,
            },
          },
        ],
      }),
    });

    const tokenC = res.body.data?.token;
    if (!tokenC) {
      throw badRequest('CPO did not return Token C in credentials response');
    }

    const cpoRole = res.body.data?.roles?.find((r) => r.role === 'CPO');
    if (cpoRole) {
      conn.cpoCountryCode = cpoRole.country_code;
      conn.cpoPartyId = cpoRole.party_id;
    }

    conn.tokenC = tokenC;
    conn.tokenA = undefined;
    conn.status = 'CONNECTED';
    conn.lastHandshakeAt = new Date();
    conn.lastError = undefined;
    await conn.save();

    logger.info({ code: conn.code, party: `${conn.cpoCountryCode}/${conn.cpoPartyId}` }, 'OCPI handshake completed');
    return conn;
  } catch (err) {
    conn.lastError = err instanceof Error ? err.message : String(err);
    conn.status = 'DISCONNECTED';
    await conn.save();
    throw err;
  }
}

/** Rotate Token B and Token C via PUT /credentials. */
export async function rotateCredentialsToken(): Promise<OcpiConnectionDoc> {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) {
    throw badRequest('OCPI connection is not active');
  }
  const credentialsUrl = conn.endpoints.get('credentials');
  if (!credentialsUrl) throw badRequest('CPO credentials endpoint not configured');

  const previousTokenB = conn.tokenB;
  const newTokenB = crypto.randomBytes(24).toString('base64url');
  conn.tokenB = newTokenB;
  await conn.save();

  try {
    const res = await ocpiFetch<{ token: string }>(credentialsUrl, conn.tokenC, {
      method: 'PUT',
      body: JSON.stringify({
        token: newTokenB,
        url: ocpiPublicVersionsUrl(),
        roles: [
          {
            role: 'EMSP',
            country_code: env.OCPI_COUNTRY_CODE,
            party_id: env.OCPI_PARTY_ID,
            business_details: {
              name: env.OCPI_BUSINESS_NAME,
              website: env.OCPI_BUSINESS_WEBSITE,
            },
          },
        ],
      }),
    });

    if (!res.body.data?.token) {
      throw badRequest('CPO did not return new Token C');
    }
    conn.tokenC = res.body.data.token;
    conn.lastHandshakeAt = new Date();
    conn.lastError = undefined;
    await conn.save();
    return conn;
  } catch (err) {
    conn.tokenB = previousTokenB;
    conn.lastError = err instanceof Error ? err.message : String(err);
    await conn.save();
    throw err;
  }
}

/** Disconnect via DELETE /credentials. */
export async function disconnectCredentials(): Promise<OcpiConnectionDoc> {
  const conn = await ensureOcpiConnection();
  const credentialsUrl = conn.endpoints.get('credentials');
  if (conn.tokenC && credentialsUrl) {
    try {
      await ocpiFetch(credentialsUrl, conn.tokenC, { method: 'DELETE' });
    } catch (err) {
      logger.warn({ err }, 'OCPI DELETE /credentials failed, clearing local state anyway');
    }
  }
  conn.tokenA = undefined;
  conn.tokenB = undefined;
  conn.tokenC = undefined;
  conn.status = 'DISCONNECTED';
  await conn.save();
  return conn;
}

/** Handle reverse handshake if charger.mn calls POST /ocpi/2.2.1/credentials with our Token A. */
export async function handleIncomingCredentialsPost(
  conn: OcpiConnectionDoc,
  body: { token: string; url: string; roles?: Array<{ role: string; country_code: string; party_id: string }> },
): Promise<{ token: string; url: string; roles: unknown[] }> {
  if (!body.token || !body.url) {
    throw badRequest('Missing token or url in credentials payload');
  }

  const endpoints = await resolveCpoEndpoints(body.url, body.token);
  const newTokenB = crypto.randomBytes(24).toString('base64url');
  const cpoRole = body.roles?.find((r) => r.role === 'CPO');

  conn.tokenC = body.token;
  conn.tokenB = newTokenB;
  conn.tokenA = undefined;
  conn.versionsUrl = body.url;
  conn.endpoints = endpoints;
  if (cpoRole) {
    conn.cpoCountryCode = cpoRole.country_code;
    conn.cpoPartyId = cpoRole.party_id;
  }
  conn.status = 'CONNECTED';
  conn.lastHandshakeAt = new Date();
  conn.lastError = undefined;
  await conn.save();

  return {
    token: newTokenB,
    url: ocpiPublicVersionsUrl(),
    roles: [
      {
        role: 'EMSP',
        country_code: env.OCPI_COUNTRY_CODE,
        party_id: env.OCPI_PARTY_ID,
        business_details: {
          name: env.OCPI_BUSINESS_NAME,
          website: env.OCPI_BUSINESS_WEBSITE,
        },
      },
    ],
  };
}

async function fetchPaginated<T>(baseUrl: string, token: string, query?: Record<string, string>): Promise<T[]> {
  const url = new URL(baseUrl);
  url.searchParams.set('limit', '100');
  url.searchParams.set('offset', '0');
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v) url.searchParams.set(k, v);
    }
  }

  const all: T[] = [];
  let nextUrl: string | null = url.toString();
  let guard = 0;

  while (nextUrl && guard < 100) {
    guard += 1;
    const { body, headers } = await ocpiFetch<T[]>(nextUrl, token);
    if (Array.isArray(body.data)) {
      all.push(...body.data);
    }
    nextUrl = parseNextLink(headers.get('link'));
  }

  return all;
}

export async function syncLocations(): Promise<{ count: number }> {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const url = conn.endpoints.get('locations');
  if (!url) throw badRequest('CPO locations endpoint not configured');

  const items = await fetchPaginated<Record<string, unknown>>(url, conn.tokenC);
  for (const loc of items) {
    const locationId = String(loc.id ?? '');
    if (!locationId) continue;
    await OcpiLocation.findOneAndUpdate(
      { connectionCode: conn.code, locationId },
      {
        $set: {
          countryCode: String(loc.country_code ?? conn.cpoCountryCode),
          partyId: String(loc.party_id ?? conn.cpoPartyId),
          publish: loc.publish !== false,
          name: loc.name ? String(loc.name) : undefined,
          address: loc.address ? String(loc.address) : undefined,
          city: loc.city ? String(loc.city) : undefined,
          country: loc.country ? String(loc.country) : undefined,
          coordinates: loc.coordinates,
          timeZone: loc.time_zone ? String(loc.time_zone) : 'Asia/Ulaanbaatar',
          evses: Array.isArray(loc.evses) ? loc.evses : [],
          lastUpdated: loc.last_updated ? new Date(String(loc.last_updated)) : new Date(),
          raw: loc,
        },
      },
      { upsert: true, new: true },
    );
  }

  conn.lastLocationSyncAt = new Date();
  await conn.save();
  return { count: items.length };
}

const lastLocationRefreshAt = new Map<string, number>();

/**
 * Fetches a single location (`GET /cpo/locations/{location_id}`) as recommended
 * by charger.mn/docs/#location-one when a driver selects a station, so live EVSE
 * status is fresh even if a PATCH webhook was missed.
 */
export async function refreshOcpiLocation(locationId: string, minIntervalMs = 15_000): Promise<void> {
  const now = Date.now();
  const prev = lastLocationRefreshAt.get(locationId) ?? 0;
  if (now - prev < minIntervalMs) return;
  lastLocationRefreshAt.set(locationId, now);

  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) return;
  const base = conn.endpoints.get('locations');
  if (!base) return;

  const url = `${base.replace(/\/+$/, '')}/${encodeURIComponent(locationId)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Token ${encodeOcpiToken(conn.tokenC)}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(4_000),
  });
  if (!res.ok) return;
  const json = (await res.json().catch(() => null)) as { status_code?: number; data?: Record<string, unknown> } | null;
  if (json?.status_code !== 1000 || !json.data) return;

  const loc = json.data;
  await OcpiLocation.findOneAndUpdate(
    { connectionCode: conn.code, locationId },
    {
      $set: {
        countryCode: String(loc.country_code ?? conn.cpoCountryCode),
        partyId: String(loc.party_id ?? conn.cpoPartyId),
        publish: loc.publish !== false,
        name: loc.name ? String(loc.name) : undefined,
        address: loc.address ? String(loc.address) : undefined,
        city: loc.city ? String(loc.city) : undefined,
        country: loc.country ? String(loc.country) : undefined,
        coordinates: loc.coordinates,
        timeZone: loc.time_zone ? String(loc.time_zone) : 'Asia/Ulaanbaatar',
        evses: Array.isArray(loc.evses) ? loc.evses : [],
        lastUpdated: loc.last_updated ? new Date(String(loc.last_updated)) : new Date(),
        raw: loc,
      },
    },
    { upsert: true },
  );
}

export async function syncTariffs(): Promise<{ count: number }> {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const url = conn.endpoints.get('tariffs');
  if (!url) throw badRequest('CPO tariffs endpoint not configured');

  const items = await fetchPaginated<Record<string, unknown>>(url, conn.tokenC);
  for (const t of items) {
    const tariffId = String(t.id ?? '');
    if (!tariffId) continue;
    await OcpiTariff.findOneAndUpdate(
      { connectionCode: conn.code, tariffId },
      {
        $set: {
          countryCode: String(t.country_code ?? conn.cpoCountryCode),
          partyId: String(t.party_id ?? conn.cpoPartyId),
          currency: String(t.currency ?? 'MNT'),
          type: String(t.type ?? 'REGULAR'),
          elements: Array.isArray(t.elements) ? t.elements : [],
          lastUpdated: t.last_updated ? new Date(String(t.last_updated)) : new Date(),
          raw: t,
        },
      },
      { upsert: true, new: true },
    );
  }

  conn.lastTariffSyncAt = new Date();
  await conn.save();
  return { count: items.length };
}

function extractTelemetryFromPeriods(periods: unknown): {
  firstSocPercent?: number;
  socPercent?: number;
  lastPowerW?: number;
} {
  if (!Array.isArray(periods)) return {};
  let firstSocPercent: number | undefined;
  let socPercent: number | undefined;
  let lastPowerW: number | undefined;

  for (let i = 0; i < periods.length; i++) {
    const dims = (periods[i] as { dimensions?: Array<{ type?: string; volume?: number }> })?.dimensions;
    if (!Array.isArray(dims)) continue;
    for (let j = 0; j < dims.length; j++) {
      const dim = dims[j];
      if (!dim || typeof dim.volume !== 'number') continue;
      if (dim.type === 'STATE_OF_CHARGE') {
        const clamped = Math.max(0, Math.min(100, Math.round(dim.volume)));
        if (firstSocPercent === undefined) firstSocPercent = clamped;
        socPercent = clamped;
      } else if (dim.type === 'POWER' && dim.volume >= 0) {
        lastPowerW = Math.round(dim.volume * 1000);
      }
    }
  }
  return { firstSocPercent, socPercent, lastPowerW };
}

async function resolveOcpiSessionTariffPerKwh(
  connectionCode: string,
  locationId?: string,
  evseUid?: string,
): Promise<number> {
  try {
    if (locationId) {
      const loc = await OcpiLocation.findOne({ connectionCode, locationId }).select('evses').lean();
      const evses = (loc?.evses ?? []) as Array<{ uid?: string; connectors?: Array<{ tariff_ids?: string[] }> }>;
      const evse = (evseUid ? evses.find((e) => e?.uid === evseUid) : evses[0]) ?? evses[0];
      const tariffId = evse?.connectors?.[0]?.tariff_ids?.[0];
      if (tariffId) {
        const tariff = await OcpiTariff.findOne({ connectionCode, tariffId }).select('elements').lean();
        const elements = (tariff?.elements ?? []) as Array<{
          price_components?: Array<{ type?: string; price?: number; vat?: number }>;
        }>;
        for (const el of elements) {
          const energy = el.price_components?.find((c) => c.type === 'ENERGY');
          if (energy && typeof energy.price === 'number' && energy.price > 0) {
            return Math.round(energy.price * (1 + (energy.vat ?? 0) / 100));
          }
        }
      }
    }
  } catch {
    // Fall back to default tariff below
  }
  return 1000;
}

async function processPartnerOcpiSessionLifecycle(
  doc: any,
  isNew: boolean,
): Promise<void> {
  if (!doc) return;

  // Populate initial prepaid limit (Боломжит кВт) once, matching native startTransaction
  const tokenUidForLimit = (doc.cdrToken as { uid?: string } | undefined)?.uid;
  if (doc.maxAllowedEnergyKwh == null && tokenUidForLimit) {
    try {
      const [isInternal, owner] = await Promise.all([
        isInternalTag(tokenUidForLimit),
        resolveWalletOwnerForIdTag(tokenUidForLimit),
      ]);
      if (!isInternal && owner && owner.ownerType !== 'CLIENT') {
        const balance = await balanceOf(owner);
        if (balance > 0) {
          const tariff = await resolveOcpiSessionTariffPerKwh(doc.connectionCode, doc.locationId, doc.evseUid);
          if (tariff > 0) {
            const maxAllowedEnergyKwh = Math.floor((balance / tariff) * 1000) / 1000;
            doc.maxAllowedCost = balance;
            doc.maxAllowedEnergyKwh = maxAllowedEnergyKwh;
            await OcpiSession.updateOne(
              { _id: doc._id },
              { $set: { maxAllowedCost: balance, maxAllowedEnergyKwh } },
            );
          }
        }
      }
    } catch (err) {
      logger.warn({ err, sessionId: doc.sessionId }, 'could not resolve initial wallet limit for OCPI session');
    }
  }

  // Link partner metadata from the originating START_SESSION OcpiCommand if not yet attached
  if (!doc.partnerMerchantId) {
    const tokenUid = (doc.cdrToken as { uid?: string } | undefined)?.uid;
    const cmd =
      (doc.authorizationReference
        ? await OcpiCommand.findOne({
            connectionCode: doc.connectionCode,
            commandType: 'START_SESSION',
            authorizationReference: doc.authorizationReference,
            partnerMerchantId: { $exists: true },
          })
            .sort({ createdAt: -1 })
            .lean()
        : null) ??
      (tokenUid
        ? await OcpiCommand.findOne({
            connectionCode: doc.connectionCode,
            commandType: 'START_SESSION',
            tokenUid,
            partnerMerchantId: { $exists: true },
          })
            .sort({ createdAt: -1 })
            .lean()
        : null);

    if (cmd?.partnerMerchantId) {
      doc.partnerMerchantId = cmd.partnerMerchantId;
      doc.clientRef = cmd.clientRef;
      doc.stopPrice = cmd.stopPrice;
      doc.stopKw = cmd.stopKw;
      await OcpiSession.updateOne(
        { _id: doc._id },
        {
          $set: {
            partnerMerchantId: cmd.partnerMerchantId,
            clientRef: cmd.clientRef,
            stopPrice: cmd.stopPrice,
            stopKw: cmd.stopKw,
          },
        },
      );
    }
  }

  if (!doc.partnerMerchantId) return;

  const loc = doc.locationId
    ? await OcpiLocation.findOne({ connectionCode: doc.connectionCode, locationId: doc.locationId }).lean()
    : null;
  const cpId = loc?.mappedCpId || doc.locationId || '';
  const txId = doc.driverTxId ?? ocpiDriverTxId(doc.sessionId);
  const startDt: Date = doc.startDateTime ? new Date(doc.startDateTime) : new Date(doc.createdAt ?? Date.now());
  const totalKwh = Number((doc.kwh ?? 0).toFixed(2));
  const rawAmount = Math.round(doc.totalCost?.incl_vat ?? 0);

  if (doc.status === 'ACTIVE') {
    const hitPrice = typeof doc.stopPrice === 'number' && doc.stopPrice > 0 && rawAmount >= doc.stopPrice;
    const hitKw = typeof doc.stopKw === 'number' && doc.stopKw > 0 && totalKwh >= doc.stopKw;
    if ((hitPrice || hitKw) && !doc.stoppedRemotely) {
      await OcpiSession.updateOne(
        { _id: doc._id },
        { $set: { stoppedRemotely: true, stopReason: 'LimitReached' } },
      );
      doc.stoppedRemotely = true;
      doc.stopReason = 'LimitReached';
      void stopOcpiSession(doc.sessionId).catch((err) =>
        logger.warn({ err, sessionId: doc.sessionId }, 'Failed to stop OCPI session on partner limit'),
      );
    }

    const payload = {
      transactionId: txId,
      client_ref: doc.clientRef ?? null,
      cpId,
      connectorId: Number(doc.connectorId ?? 1),
      status: 'running',
      started_at: startDt.toISOString(),
      stopped_at: null,
      total_kwh: totalKwh,
      total_minutes: Math.max(0, Math.round((Date.now() - startDt.getTime()) / 60_000)),
      total_amount: rawAmount,
      price_now: totalKwh > 0 && rawAmount > 0 ? Math.round(rawAmount / totalKwh) : 0,
      stop_price: doc.stopPrice ?? null,
      stop_kw: doc.stopKw ?? null,
      battery: { start: null, now: doc.socPercent ?? null },
      stop_reason: null,
    };

    if (isNew) {
      void emitPartnerWebhook(doc.partnerMerchantId, 'session.started', payload);
    } else if (canSendThrottledSessionUpdate(txId)) {
      void emitPartnerWebhook(doc.partnerMerchantId, 'session.updated', payload);
    }
    return;
  }

  if (doc.status === 'COMPLETED' || doc.status === 'INVALID') {
    clearSessionUpdateThrottle(txId);
    const stopDt: Date = doc.endDateTime ? new Date(doc.endDateTime) : new Date(doc.lastUpdated ?? Date.now());
    let finalAmount = rawAmount;
    let priceAdjusted = doc.priceAdjusted;
    let stopReason = doc.stopReason || (doc.status === 'INVALID' ? 'EVDisconnected' : 'Remote');

    if (
      typeof doc.stopPrice === 'number' &&
      doc.stopPrice > 0 &&
      (doc.stopReason === 'LimitReached' || rawAmount >= doc.stopPrice)
    ) {
      stopReason = 'LimitReached';
      if (rawAmount > doc.stopPrice) {
        priceAdjusted = { by: 'stop_price', real_kwh: totalKwh, real_amount: rawAmount };
        finalAmount = doc.stopPrice;
      }
    } else if (typeof doc.stopKw === 'number' && doc.stopKw > 0 && totalKwh >= doc.stopKw) {
      stopReason = 'LimitReached';
    }

    const breakdown = computeSessionPriceBreakdown({
      startTimestamp: startDt,
      stopTimestamp: stopDt,
      energyWh: totalKwh * 1000,
      targetTotalAmount: finalAmount,
      fallbackTariffPerKwh: totalKwh > 0 ? Math.round(finalAmount / totalKwh) : 0,
    });

    await OcpiSession.updateOne(
      { _id: doc._id },
      {
        $set: {
          stopReason,
          ...(priceAdjusted ? { priceAdjusted } : {}),
          priceBreakdown: breakdown,
        },
      },
    );

    void emitPartnerWebhook(doc.partnerMerchantId, 'session.stopped', {
      transactionId: txId,
      client_ref: doc.clientRef ?? null,
      cpId,
      connectorId: Number(doc.connectorId ?? 1),
      status: 'stopped',
      started_at: startDt.toISOString(),
      stopped_at: stopDt.toISOString(),
      total_kwh: totalKwh,
      total_minutes: Math.max(0, Math.round((stopDt.getTime() - startDt.getTime()) / 60_000)),
      total_amount: finalAmount,
      stop_reason: stopReason,
      tariff: { id: partnerTariffIdFor({ cpId }), name: 'OCPI тариф' },
      price_breakdown: breakdown,
      price_adjusted: priceAdjusted?.by ? priceAdjusted : null,
      battery: { start: null, now: doc.socPercent ?? null },
    });
  }
}

export async function upsertOcpiSession(
  connectionCode: string,
  s: Record<string, unknown>,
  fallbackCountry = 'MN',
  fallbackParty = 'CHR',
): Promise<void> {
  const sessionId = String(s.id ?? '');
  if (!sessionId) throw badRequest('Session missing id');
  const { firstSocPercent, socPercent, lastPowerW } = extractTelemetryFromPeriods(s.charging_periods);
  const existing = await OcpiSession.findOne({ connectionCode, sessionId })
    .select('_id startSocPercent')
    .lean();
  const existed = Boolean(existing);

  const doc = await OcpiSession.findOneAndUpdate(
    { connectionCode, sessionId },
    {
      $set: {
        countryCode: String(s.country_code ?? fallbackCountry),
        partyId: String(s.party_id ?? fallbackParty),
        driverTxId: ocpiDriverTxId(sessionId),
        startDateTime: s.start_date_time ? new Date(String(s.start_date_time)) : undefined,
        endDateTime: s.end_date_time ? new Date(String(s.end_date_time)) : undefined,
        kwh: typeof s.kwh === 'number' ? s.kwh : Number(s.kwh ?? 0),
        ...(existing?.startSocPercent == null && (firstSocPercent ?? socPercent) !== undefined
          ? { startSocPercent: firstSocPercent ?? socPercent }
          : {}),
        ...(socPercent !== undefined ? { socPercent } : {}),
        ...(lastPowerW !== undefined ? { lastPowerW } : {}),
        cdrToken: s.cdr_token,
        authMethod: s.auth_method ? String(s.auth_method) : undefined,
        authorizationReference: s.authorization_reference ? String(s.authorization_reference) : undefined,
        locationId: s.location_id ? String(s.location_id) : undefined,
        evseUid: s.evse_uid ? String(s.evse_uid) : undefined,
        connectorId: s.connector_id ? String(s.connector_id) : undefined,
        currency: String(s.currency ?? 'MNT'),
        totalCost: s.total_cost as { excl_vat?: number; incl_vat?: number } | undefined,
        status: String(s.status ?? 'ACTIVE'),
        lastUpdated: s.last_updated ? new Date(String(s.last_updated)) : new Date(),
        raw: s,
      },
      ...(lastPowerW !== undefined || socPercent !== undefined || s.kwh !== undefined
        ? {
            $push: {
              telemetryHistory: {
                $each: [
                  {
                    timestamp: s.last_updated ? new Date(String(s.last_updated)) : new Date(),
                    ...(lastPowerW !== undefined ? { powerW: lastPowerW } : {}),
                    ...(socPercent !== undefined ? { socPercent } : {}),
                    ...(s.kwh !== undefined ? { energyWh: Math.round(Number(s.kwh) * 1000) } : {}),
                  },
                ],
                $slice: -500,
              },
            },
          }
        : {}),
    },
    { upsert: true, new: true },
  );

  await processPartnerOcpiSessionLifecycle(doc, !existed);
}

export async function upsertOcpiCdr(
  connectionCode: string,
  c: Record<string, unknown>,
  fallbackCountry = 'MN',
  fallbackParty = 'CHR',
): Promise<void> {
  const cdrId = String(c.id ?? '');
  if (!cdrId) throw badRequest('CDR missing id');

  await OcpiCdr.findOneAndUpdate(
    { connectionCode, cdrId },
    {
      $set: {
        countryCode: String(c.country_code ?? fallbackCountry),
        partyId: String(c.party_id ?? fallbackParty),
        sessionId: c.session_id ? String(c.session_id) : cdrId,
        startDateTime: c.start_date_time ? new Date(String(c.start_date_time)) : undefined,
        endDateTime: c.end_date_time ? new Date(String(c.end_date_time)) : undefined,
        cdrToken: c.cdr_token,
        authMethod: c.auth_method ? String(c.auth_method) : undefined,
        authorizationReference: c.authorization_reference ? String(c.authorization_reference) : undefined,
        cdrLocation: c.cdr_location,
        currency: String(c.currency ?? 'MNT'),
        tariffs: Array.isArray(c.tariffs) ? c.tariffs : [],
        chargingPeriods: Array.isArray(c.charging_periods) ? c.charging_periods : [],
        totalCost: c.total_cost as { excl_vat?: number; incl_vat?: number } | undefined,
        totalEnergy: typeof c.total_energy === 'number' ? c.total_energy : Number(c.total_energy ?? 0),
        totalTime: typeof c.total_time === 'number' ? c.total_time : Number(c.total_time ?? 0),
        lastUpdated: c.last_updated ? new Date(String(c.last_updated)) : new Date(),
        raw: c,
      },
    },
    { upsert: true, new: true },
  );

  await billOcpiCdr(c);
}

/**
 * Charge a roaming CDR to the wallet of the driver whose tag started it.
 * Idempotent: charger.mn retries pushes and the reconciler re-pulls CDRs, but
 * the ledger's idempotency key lets each CDR debit the wallet once. Never
 * throws, so a billing problem cannot make us refuse charger.mn's push.
 */
async function billOcpiCdr(c: Record<string, unknown>): Promise<void> {
  if (!env.WALLET_ENABLED) return;
  const cdrId = String(c.id ?? '');
  const token = (c.cdr_token ?? {}) as { uid?: string; party_id?: string };
  const idTag = token.uid ? String(token.uid) : '';
  // Only sessions our own drivers started are ours to bill.
  if (!cdrId || !idTag || (token.party_id && token.party_id !== env.OCPI_PARTY_ID)) return;

  const cost = c.total_cost as { incl_vat?: number } | undefined;
  const amount = Math.round(Number(cost?.incl_vat ?? 0));
  if (!Number.isFinite(amount) || amount <= 0) return;

  const sessionId = c.session_id ? String(c.session_id) : cdrId;
  const kwh = Number(c.total_energy ?? 0).toFixed(2);
  try {
    if (await isInternalTag(idTag)) return;
    const owner = await resolveWalletOwnerForIdTag(idTag);
    if (!owner || owner.ownerType === 'CLIENT') return;

    // Same rule as native sessions: never take a wallet below zero.
    const wallet = await findWallet(owner);
    const debitAmount = Math.min(amount, Math.max(0, wallet?.balance ?? 0));
    if (debitAmount <= 0) {
      logger.warn({ cdrId, idTag, amount }, 'OCPI CDR: wallet empty, nothing debited');
      return;
    }
    await debit(
      owner,
      debitAmount,
      'CHARGE',
      {
        description: `charger.mn цэнэглэлт #${sessionId} · ${kwh} кВт·ц`,
        idempotencyKey: `ocpi-cdr:${cdrId}`,
        transactionId: ocpiDriverTxId(sessionId),
        idTag,
      },
      { allowNegative: false },
    );
  } catch (err) {
    logger.error({ err: (err as Error).message, cdrId, idTag }, 'OCPI CDR: wallet debit failed');
  }
}

export async function syncSessions(dateFrom?: string, dateTo?: string): Promise<{ count: number }> {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const url = conn.endpoints.get('sessions');
  if (!url) throw badRequest('CPO sessions endpoint not configured');

  // OCPI 2.2.1 requires/expects date_from on GET /sessions; default to last 90 days when omitted.
  const effectiveFrom = dateFrom?.trim() || new Date(Date.now() - 90 * 86_400_000).toISOString();
  const query: Record<string, string> = { date_from: effectiveFrom };
  if (dateTo?.trim()) query.date_to = dateTo.trim();
  const items = await fetchPaginated<Record<string, unknown>>(url, conn.tokenC, query);
  for (const s of items) {
    await upsertOcpiSession(conn.code, s, conn.cpoCountryCode, conn.cpoPartyId);
  }

  conn.lastSessionSyncAt = new Date();
  await conn.save();
  return { count: items.length };
}

let lastQuickSessionSyncAt = 0;
let quickSessionSyncInFlight: Promise<void> | null = null;

/**
 * Pulls the last 15 minutes of OCPI sessions on demand when a driver is polling
 * `/live` on a partner station, throttled and bounded so `/live` stays fast.
 */
export async function syncRecentOcpiSessionsIfStale(minIntervalMs = 2_500): Promise<void> {
  if (!env.OCPI_ENABLED) return;
  const now = Date.now();
  if (now - lastQuickSessionSyncAt < minIntervalMs && !quickSessionSyncInFlight) return;
  if (!quickSessionSyncInFlight) {
    lastQuickSessionSyncAt = now;
    const dateFrom = ocpiTimestamp(new Date(now - 15 * 60_000));
    quickSessionSyncInFlight = syncSessions(dateFrom)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        quickSessionSyncInFlight = null;
      });
  }
  await Promise.race([
    quickSessionSyncInFlight,
    new Promise<void>((resolve) => setTimeout(resolve, 3_500)),
  ]);
}

export async function syncCdrs(dateFrom?: string, dateTo?: string): Promise<{ count: number }> {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const url = conn.endpoints.get('cdrs');
  if (!url) throw badRequest('CPO cdrs endpoint not configured');

  // OCPI 2.2.1 requires/expects date_from on GET /cdrs; default to last 90 days when omitted.
  const effectiveFrom = dateFrom?.trim() || new Date(Date.now() - 90 * 86_400_000).toISOString();
  const query: Record<string, string> = { date_from: effectiveFrom };
  if (dateTo?.trim()) query.date_to = dateTo.trim();
  const items = await fetchPaginated<Record<string, unknown>>(url, conn.tokenC, query);
  for (const c of items) {
    await upsertOcpiCdr(conn.code, c, conn.cpoCountryCode, conn.cpoPartyId);
  }

  conn.lastCdrSyncAt = new Date();
  await conn.save();
  return { count: items.length };
}

export async function pushOcpiToken(input: {
  uid: string;
  type?: 'RFID' | 'APP_USER' | 'AD_HOC_USER' | 'OTHER';
  contractId?: string;
  valid?: boolean;
  whitelist?: 'ALWAYS' | 'ALLOWED' | 'ALLOWED_OFFLINE' | 'NEVER';
  visualNumber?: string;
}) {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const tokensBase =
    conn.endpoints.get('tokens') ??
    conn.endpoints.get('locations')?.replace(/\/locations\/?$/, '/tokens');
  if (!tokensBase) throw badRequest('CPO tokens endpoint not configured');

  const tokenType = input.type ?? 'RFID';
  const url = `${tokensBase.replace(/\/+$/, '')}/${encodeURIComponent(env.OCPI_COUNTRY_CODE)}/${encodeURIComponent(env.OCPI_PARTY_ID)}/${encodeURIComponent(input.uid)}?type=${encodeURIComponent(tokenType)}`;

  const payload = {
    country_code: env.OCPI_COUNTRY_CODE,
    party_id: env.OCPI_PARTY_ID,
    uid: input.uid,
    type: tokenType,
    contract_id: input.contractId ?? `${env.OCPI_COUNTRY_CODE}-${env.OCPI_PARTY_ID}-${input.uid}`,
    visual_number: input.visualNumber,
    issuer: env.OCPI_BUSINESS_NAME,
    valid: input.valid ?? true,
    whitelist: input.whitelist ?? 'ALLOWED',
    last_updated: ocpiTimestamp(),
  };

  const { body } = await ocpiFetch<Record<string, unknown>>(url, conn.tokenC, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return body;
}

export async function startOcpiSession(input: {
  locationId: string;
  evseUid?: string;
  connectorId?: string;
  tokenUid: string;
  contractId?: string;
  authorizationReference?: string;
  partnerMeta?: {
    partnerMerchantId: unknown;
    clientRef?: string;
    stopPrice?: number | null;
    stopKw?: number | null;
  };
}) {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const commandsBase = conn.endpoints.get('commands');
  if (!commandsBase) throw badRequest('CPO commands endpoint not configured');

  const commandId = crypto.randomUUID();
  const responseUrl = `${ocpiPublic221Url()}/emsp/commands/START_SESSION/${commandId}`;
  const authRef = input.authorizationReference ?? `EPL-${commandId.slice(0, 8).toUpperCase()}`;

  const cmd = await OcpiCommand.create({
    connectionCode: conn.code,
    commandId,
    commandType: 'START_SESSION',
    locationId: input.locationId,
    evseUid: input.evseUid,
    connectorId: input.connectorId,
    authorizationReference: authRef,
    tokenUid: input.tokenUid,
    ...(input.partnerMeta
      ? {
          partnerMerchantId: input.partnerMeta.partnerMerchantId,
          clientRef: input.partnerMeta.clientRef,
          stopPrice: input.partnerMeta.stopPrice ?? undefined,
          stopKw: input.partnerMeta.stopKw ?? undefined,
        }
      : {}),
    responseUrl,
    status: 'PENDING',
  });

  const payload: Record<string, unknown> = {
    response_url: responseUrl,
    token: {
      country_code: env.OCPI_COUNTRY_CODE,
      party_id: env.OCPI_PARTY_ID,
      uid: input.tokenUid,
      type: 'APP_USER',
      contract_id: input.contractId ?? `${env.OCPI_COUNTRY_CODE}-${env.OCPI_PARTY_ID}-${input.tokenUid}`,
      issuer: env.OCPI_BUSINESS_NAME,
      valid: true,
      whitelist: 'ALLOWED',
      last_updated: ocpiTimestamp(),
    },
    location_id: input.locationId,
    authorization_reference: authRef,
  };
  if (input.evseUid) payload.evse_uid = input.evseUid;
  if (input.connectorId) payload.connector_id = input.connectorId;

  const { body } = await ocpiFetch<{ result: string; timeout?: number; message?: Array<{ text: string }> }>(
    `${commandsBase.replace(/\/+$/, '')}/START_SESSION`,
    conn.tokenC,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );

  const immediateResult = body.data?.result ?? 'ACCEPTED';
  cmd.immediateResult = immediateResult;
  cmd.timeoutSeconds = body.data?.timeout;
  if (body.data?.message?.[0]?.text) cmd.message = body.data.message[0].text;
  if (immediateResult !== 'ACCEPTED') {
    cmd.status = immediateResult as typeof cmd.status;
  }
  await cmd.save();
  return cmd;
}

export async function stopOcpiSession(sessionId: string) {
  const conn = await ensureOcpiConnection();
  if (conn.status !== 'CONNECTED' || !conn.tokenC) throw badRequest('OCPI connection is not active');
  const commandsBase = conn.endpoints.get('commands');
  if (!commandsBase) throw badRequest('CPO commands endpoint not configured');

  const commandId = crypto.randomUUID();
  const responseUrl = `${ocpiPublic221Url()}/emsp/commands/STOP_SESSION/${commandId}`;

  const cmd = await OcpiCommand.create({
    connectionCode: conn.code,
    commandId,
    commandType: 'STOP_SESSION',
    sessionId,
    responseUrl,
    status: 'PENDING',
  });

  const { body } = await ocpiFetch<{ result: string; timeout?: number; message?: Array<{ text: string }> }>(
    `${commandsBase.replace(/\/+$/, '')}/STOP_SESSION`,
    conn.tokenC,
    {
      method: 'POST',
      body: JSON.stringify({
        response_url: responseUrl,
        session_id: sessionId,
      }),
    },
  );

  const immediateResult = body.data?.result ?? 'ACCEPTED';
  cmd.immediateResult = immediateResult;
  cmd.timeoutSeconds = body.data?.timeout;
  if (body.data?.message?.[0]?.text) cmd.message = body.data.message[0].text;
  if (immediateResult !== 'ACCEPTED') {
    cmd.status = immediateResult as typeof cmd.status;
  }
  await cmd.save();
  return cmd;
}

export async function handleLocationPatch(
  connectionCode: string,
  locationId: string,
  evseUid: string,
  patch: { status?: string; last_updated?: string },
): Promise<void> {
  const loc = await OcpiLocation.findOne({ connectionCode, locationId });
  if (!loc) {
    throw notFound(`OCPI location ${locationId} not found`);
  }

  const evses = Array.isArray(loc.evses) ? [...(loc.evses as Array<Record<string, unknown>>)] : [];
  const idx = evses.findIndex((e) => e.uid === evseUid);
  if (idx === -1) {
    throw notFound(`OCPI EVSE ${evseUid} not found in location ${locationId}`);
  }

  evses[idx] = {
    ...evses[idx],
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.last_updated ? { last_updated: patch.last_updated } : {}),
  };

  loc.evses = evses;
  if (patch.last_updated) loc.lastUpdated = new Date(patch.last_updated);
  loc.markModified('evses');
  await loc.save();

  if (loc.mappedCpId && patch.status) {
    const statusMap: Record<string, string> = {
      AVAILABLE: 'Available',
      PREPARING: 'Preparing',
      CHARGING: 'Charging',
      RESERVED: 'Reserved',
      OUTOFORDER: 'Faulted',
      INOPERATIVE: 'Unavailable',
      UNKNOWN: 'Unavailable',
    };
    void emitConnectorStatusWebhooks({
      cpId: loc.mappedCpId,
      connectorId: idx + 1,
      status: statusMap[patch.status] ?? 'Unavailable',
    });
  }
}

export async function handleSessionPatch(
  connectionCode: string,
  sessionId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const update: Record<string, unknown> = {};
  if (patch.kwh !== undefined) update.kwh = Number(patch.kwh);
  if (patch.total_cost !== undefined) update.totalCost = patch.total_cost;
  if (patch.status !== undefined) update.status = String(patch.status);
  if (patch.end_date_time !== undefined) update.endDateTime = new Date(String(patch.end_date_time));
  if (patch.last_updated !== undefined) update.lastUpdated = new Date(String(patch.last_updated));
  const { firstSocPercent, socPercent, lastPowerW } = extractTelemetryFromPeriods(patch.charging_periods);
  if (socPercent !== undefined) update.socPercent = socPercent;
  if (lastPowerW !== undefined) update.lastPowerW = lastPowerW;

  const existing = await OcpiSession.findOne({ connectionCode, sessionId })
    .select('_id startSocPercent')
    .lean();
  if (!existing) {
    await upsertOcpiSession(connectionCode, { id: sessionId, ...patch });
    return;
  }
  if (existing.startSocPercent == null && (firstSocPercent ?? socPercent) !== undefined) {
    update.startSocPercent = firstSocPercent ?? socPercent;
  }

  const updated = await OcpiSession.findOneAndUpdate(
    { connectionCode, sessionId },
    {
      $set: update,
      ...(lastPowerW !== undefined || socPercent !== undefined || patch.kwh !== undefined
        ? {
            $push: {
              telemetryHistory: {
                $each: [
                  {
                    timestamp: patch.last_updated ? new Date(String(patch.last_updated)) : new Date(),
                    ...(lastPowerW !== undefined ? { powerW: lastPowerW } : {}),
                    ...(socPercent !== undefined ? { socPercent } : {}),
                    ...(patch.kwh !== undefined ? { energyWh: Math.round(Number(patch.kwh) * 1000) } : {}),
                  },
                ],
                $slice: -500,
              },
            },
          }
        : {}),
    },
    { new: true },
  );
  if (updated) {
    await processPartnerOcpiSessionLifecycle(updated, false);
  }
}

export async function handleCommandResult(
  commandId: string,
  body: { result?: string; message?: Array<{ text?: string }> },
): Promise<OcpiCommandDoc | null> {
  const cmd = await OcpiCommand.findOne({ commandId });
  if (!cmd) return null;
  const result = body.result ?? 'FAILED';
  cmd.asyncResult = result;
  cmd.status = result as typeof cmd.status;
  if (body.message?.[0]?.text) cmd.message = body.message[0].text;
  cmd.asyncReceivedAt = new Date();
  await cmd.save();

  if (cmd.commandType === 'START_SESSION' && cmd.partnerMerchantId && result !== 'ACCEPTED') {
    const loc = cmd.locationId
      ? await OcpiLocation.findOne({ connectionCode: cmd.connectionCode, locationId: cmd.locationId }).lean()
      : null;
    void emitPartnerWebhook(cmd.partnerMerchantId, 'session.failed', {
      client_ref: cmd.clientRef ?? null,
      cpId: loc?.mappedCpId || cmd.locationId || '',
      connectorId: Number(cmd.connectorId ?? 1),
      status: 'failed',
      reason: result,
    });
  }
  return cmd;
}
