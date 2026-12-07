import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import { badRequest, notFound, unauthorized } from '../../lib/errors';
import {
  PartnerMerchant,
  verifyPartnerPassword,
} from '../../models/PartnerMerchant';
import {
  issuePartnerTokens,
  rotatePartnerRefreshToken,
  revokeAllPartnerTokens,
  requirePartnerAuth,
  requirePartnerScope,
} from '../middleware/partnerAuth';
import { asyncHandler, validate } from '../middleware';
import { randomBytes } from 'node:crypto';
import { env } from '../../config/env';
import { ChargePoint } from '../../models/ChargePoint';
import { Connector } from '../../models/Connector';
import { OcpiLocation } from '../../models/OcpiLocation';
import { OcpiSession } from '../../models/OcpiSession';
import { OcpiTariff } from '../../models/OcpiTariff';
import { Park } from '../../models/Park';
import { Transaction } from '../../models/Transaction';
import { connectionManager } from '../../ocpp/manager';
import { IdTag } from '../../models/IdTag';
import { toPartnerStation, type RawLocation } from '../../driver/partner';
import {
  CHARGER_MN_CODE,
  ocpiDriverTxId,
  startOcpiSession,
  stopOcpiSession,
} from '../../services/ocpi.service';
import {
  buildPartnerTariff,
  computeSessionPriceBreakdown,
  estimatePartnerPrice,
  partnerTariffIdFor,
} from '../../services/partnerTariff.service';
import { buildPartnerSessionPayload, emitPartnerWebhook } from '../../services/partnerWebhook.service';
import {
  canMerchantAccessStation,
  connectorCodeMap,
  toConnectorLookup,
} from '../../services/partnerConnectorCode';
import { normalizeConnectorCode } from '../../lib/connectorCode';
import {
  registerPendingPartnerStart,
  waitForPartnerStartTransaction,
} from '../../services/transaction.service';

function inferCurrentType(connectorType?: string | null): 'AC' | 'DC' {
  const t = (connectorType ?? '').toUpperCase();
  if (t.includes('CCS') || t.includes('CHADEMO') || t.includes('GBT_DC') || t === 'GBT') return 'DC';
  return 'AC';
}

async function loadMappedOcpiLookup(cpIds: string[]) {
  if (!env.OCPI_ENABLED || cpIds.length === 0) {
    return { ocpiByCpId: new Map<string, any>(), ocpiTariffs: new Map<string, any>() };
  }
  const [locs, tariffs] = await Promise.all([
    OcpiLocation.find({ connectionCode: CHARGER_MN_CODE, mappedCpId: { $in: cpIds } }).lean(),
    OcpiTariff.find({ connectionCode: CHARGER_MN_CODE }).lean(),
  ]);
  const ocpiByCpId = new Map(locs.filter((l) => l.mappedCpId).map((l) => [l.mappedCpId!, l]));

  // Build simple tariff map keyed by tariffId with incl_vat rates
  const tariffMap = new Map<string, { tariffPerKwh?: number; tariffZones?: any[] }>();
  for (const t of tariffs) {
    const els = (t as any).elements ?? [];
    const zones: any[] = [];
    let flat: number | undefined;
    for (const el of els) {
      const pc = (el.price_components ?? []).find((p: any) => p.type === 'ENERGY');
      if (!pc || typeof pc.price !== 'number') continue;
      const inclVat = Math.round(pc.price * (1 + (typeof pc.vat === 'number' ? pc.vat : 10) / 100));
      const sm = el.restrictions?.start_time;
      const em = el.restrictions?.end_time;
      if (sm && em) {
        const [sh, smin] = sm.split(':').map(Number);
        const [eh, emin] = em.split(':').map(Number);
        zones.push({ startMinute: sh * 60 + smin, endMinute: eh * 60 + emin, tariffPerKwh: inclVat });
      } else {
        flat = inclVat;
      }
    }
    tariffMap.set((t as any).tariffId, { tariffPerKwh: flat ?? zones[0]?.tariffPerKwh, tariffZones: zones });
  }
  return { ocpiByCpId, ocpiTariffs: tariffMap };
}

function buildEffectiveStationView(params: {
  st: any;
  nativeConnectors: any[];
  park?: any;
  ocpiLoc?: any;
  ocpiTariffs: Map<string, { tariffPerKwh?: number; tariffZones?: any[] }>;
  now: Date;
}) {
  const { st, nativeConnectors, park, ocpiLoc, ocpiTariffs, now } = params;
  const nativeOnline = connectionManager.isOnline(st.cpId);
  // Sticker codes live on the native Connector rows, keyed by connectorId —
  // the same numbering the charger.mn view uses (EVSE n ↔ connector n).
  const codeByConnectorId = connectorCodeMap(nativeConnectors);

  if (!nativeOnline && ocpiLoc) {
    const partnerSt = toPartnerStation(ocpiLoc as RawLocation, new Map());
    const evses = ((ocpiLoc.evses ?? []) as any[]).filter((e) => e.status !== 'REMOVED');
    const firstTariffId = evses.flatMap((e) => e.connectors ?? []).flatMap((c: any) => c.tariff_ids ?? [])[0];
    const ocpiTariffData = firstTariffId ? ocpiTariffs.get(firstTariffId) : undefined;
    const tariffSource = {
      _id: st._id,
      cpId: st.cpId,
      tariffPerKwh: ocpiTariffData?.tariffPerKwh ?? st.tariffPerKwh,
      tariffZones: ocpiTariffData?.tariffZones?.length ? ocpiTariffData.tariffZones : st.tariffZones,
    };
    const tariff = buildPartnerTariff(tariffSource, now);
    const isOnline = partnerSt.availability !== 'offline';

    return {
      id: String(st._id),
      cpId: st.cpId,
      name: ocpiLoc.customName?.trim() || ocpiLoc.name || st.name || st.cpId,
      address: ocpiLoc.address || st.address || '',
      latitude: partnerSt.latitude ?? st.latitude,
      longitude: partnerSt.longitude ?? st.longitude,
      vendor: st.chargePointVendor,
      model: st.chargePointModel,
      parkId: park ? park.code || String(park._id) : `PRK-${st.cpId}`,
      parkName: park ? park.name : ocpiLoc.customName?.trim() || ocpiLoc.name || st.name || st.cpId,
      tariffPerKwh: tariff?.price_now ?? tariffSource.tariffPerKwh,
      tariff,
      tariffSource,
      isOnline,
      connectors: partnerSt.connectors.map((c) => ({
        connectorId: c.connectorId,
        code: codeByConnectorId.get(c.connectorId) ?? null,
        type: c.type ?? 'GBT',
        currentType: inferCurrentType(c.type),
        powerKw: c.powerKw,
        status: isOnline ? c.status : 'Unavailable',
        errorCode: c.errorCode ?? 'NoError',
        tariff_id: tariff?.id ?? null,
        price_now: tariff?.price_now ?? null,
      })),
    };
  }

  const tariff = buildPartnerTariff(st, now);
  return {
    id: String(st._id),
    cpId: st.cpId,
    name: st.name || st.cpId,
    address: st.address || '',
    latitude: st.latitude,
    longitude: st.longitude,
    vendor: st.chargePointVendor,
    model: st.chargePointModel,
    parkId: park ? park.code || String(park._id) : `PRK-${st.cpId}`,
    parkName: park ? park.name : st.name || st.cpId,
    tariffPerKwh: tariff?.price_now ?? st.tariffPerKwh,
    tariff,
    tariffSource: st,
    isOnline: nativeOnline,
    connectors: nativeConnectors.map((c) => ({
      connectorId: c.connectorId,
      code: codeByConnectorId.get(c.connectorId) ?? null,
      type: c.connectorType,
      currentType: inferCurrentType(c.connectorType),
      powerKw: c.powerKw,
      status: nativeOnline ? c.status : 'Unavailable',
      errorCode: c.errorCode,
      tariff_id: tariff?.id ?? null,
      price_now: tariff?.price_now ?? null,
    })),
  };
}

export const partnerRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Хэт олон нэвтрэх оролдлого хийсэн байна. Түр хүлээнэ үү' },
});

// ---------------------------------------------------------------------------
// 0. Public Documentation & OpenAPI Spec
// ---------------------------------------------------------------------------

partnerRouter.get('/docs/openapi.json', (_req, res) => {
  const specPath = path.resolve(process.cwd(), 'docs', 'partner-openapi.json');
  if (fs.existsSync(specPath)) {
    res.setHeader('Content-Type', 'application/json');
    return fs.createReadStream(specPath).pipe(res);
  }
  return res.status(404).json({ error: 'OpenAPI specification file not found' });
});

// ---------------------------------------------------------------------------
// 1. Partner Auth: Login, Refresh, Revoke
// ---------------------------------------------------------------------------

const partnerLoginSchema = z.object({
  username: z.string().min(1, 'Хэрэглэгчийн нэр оруулна уу'),
  password: z.string().min(1, 'Нууц үг оруулна уу'),
});

partnerRouter.post(
  '/auth/login',
  loginLimiter,
  validate(partnerLoginSchema),
  asyncHandler(async (req, res) => {
    const { username, password } = req.body as z.infer<typeof partnerLoginSchema>;
    const merchant = await PartnerMerchant.findOne({ username: username.toLowerCase() }).select('+passwordHash');

    if (!merchant || !(await verifyPartnerPassword(password, merchant.passwordHash))) {
      throw unauthorized('Хэрэглэгчийн нэр эсвэл нууц үг буруу байна');
    }

    if (!merchant.isActive) {
      throw unauthorized('Мерчантын эрх хаагдсан байна. Eplug админтай холбогдоно уу');
    }

    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip;
    const userAgent = req.header('user-agent');

    merchant.lastLoginAt = new Date();
    await merchant.save();

    const tokenResponse = await issuePartnerTokens(merchant, clientIp, userAgent);
    res.json(tokenResponse);
  }),
);

const partnerRefreshSchema = z.object({
  refreshToken: z.string().min(1, 'refreshToken шаардлагатай'),
});

partnerRouter.post(
  '/auth/refresh',
  validate(partnerRefreshSchema),
  asyncHandler(async (req, res) => {
    const { refreshToken } = req.body as z.infer<typeof partnerRefreshSchema>;
    const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip;
    const userAgent = req.header('user-agent');

    const rotated = await rotatePartnerRefreshToken(refreshToken, clientIp, userAgent);
    res.json(rotated);
  }),
);

partnerRouter.post(
  '/auth/revoke',
  requirePartnerAuth,
  asyncHandler(async (req, res) => {
    await revokeAllPartnerTokens(String(req.partnerMerchant!._id));
    res.json({ ok: true, message: 'Бүх идэвхтэй токен цуцлагдлаа' });
  }),
);

// ---------------------------------------------------------------------------
// 2. Merchant Profile
// ---------------------------------------------------------------------------

partnerRouter.get(
  '/me',
  requirePartnerAuth,
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    res.json({
      id: String(m._id),
      name: m.name,
      code: m.code,
      username: m.username,
      scopes: m.allowedScopes,
      allowedStations: m.allowedStations,
      rateLimitPerMin: m.rateLimitPerMin,
      totalApiCalls: m.totalApiCalls,
      lastLoginAt: m.lastLoginAt,
    });
  }),
);

// ---------------------------------------------------------------------------
// 2b. Webhook Configuration
// ---------------------------------------------------------------------------

const webhookSchema = z.object({
  url: z.string().url('Зөв webhook URL оруулна уу'),
  events: z
    .array(z.enum(['session.started', 'session.updated', 'session.stopped', 'session.failed', 'connector.status']))
    .min(1)
    .optional(),
});

partnerRouter.get(
  '/webhook',
  requirePartnerAuth,
  asyncHandler(async (req, res) => {
    const merchant = await PartnerMerchant.findById(req.partnerMerchant!._id).select('+webhookSecret').lean();
    res.json({
      url: merchant?.webhookUrl ?? null,
      events: merchant?.webhookEvents ?? [],
      hasSecret: Boolean(merchant?.webhookSecret),
    });
  }),
);

partnerRouter.put(
  '/webhook',
  requirePartnerAuth,
  validate(webhookSchema),
  asyncHandler(async (req, res) => {
    const { url, events } = req.body as z.infer<typeof webhookSchema>;
    const existing = await PartnerMerchant.findById(req.partnerMerchant!._id).select('+webhookSecret');
    if (!existing) throw notFound('Мерчант олдсонгүй');

    if (!existing.webhookSecret) {
      existing.webhookSecret = randomBytes(24).toString('hex');
    }
    existing.webhookUrl = url;
    if (events) existing.webhookEvents = events;
    await existing.save();

    res.json({
      ok: true,
      url: existing.webhookUrl,
      events: existing.webhookEvents,
      secret: existing.webhookSecret,
    });
  }),
);

// ---------------------------------------------------------------------------
// 3. Stations API
// ---------------------------------------------------------------------------

partnerRouter.get(
  '/stations',
  requirePartnerAuth,
  requirePartnerScope('stations:read'),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const filter: Record<string, unknown> = {};

    // If merchant has station restrictions, scope to their allowed stations
    if (m.allowedStations && m.allowedStations.length > 0) {
      filter.$or = [
        { cpId: { $in: m.allowedStations } },
        { _id: { $in: m.allowedStations.filter((s) => s.match(/^[0-9a-fA-F]{24}$/)) } },
      ];
    }

    const stations = await ChargePoint.find(filter)
      .select('cpId name address latitude longitude chargePointVendor chargePointModel tariffPerKwh tariffZones parkId isOnline status')
      .lean();

    const stationDbIds = stations.map((s) => s._id);
    const cpIds = stations.map((s) => s.cpId);
    const parkIds = [...new Set(stations.map((s) => s.parkId).filter(Boolean))];
    const [connectors, parks, ocpiLookup] = await Promise.all([
      Connector.find({ chargePointId: { $in: stationDbIds } }).lean(),
      parkIds.length > 0 ? Park.find({ _id: { $in: parkIds } }).lean() : [],
      loadMappedOcpiLookup(cpIds),
    ]);
    const parkMap = new Map(parks.map((p) => [String(p._id), p]));

    const connectorsByStId = new Map<string, typeof connectors>();
    for (const c of connectors) {
      const key = String(c.chargePointId);
      const list = connectorsByStId.get(key) || [];
      list.push(c);
      connectorsByStId.set(key, list);
    }

    const now = new Date();
    const results = stations.map((st) => {
      const view = buildEffectiveStationView({
        st,
        nativeConnectors: connectorsByStId.get(String(st._id)) || [],
        park: st.parkId ? parkMap.get(String(st.parkId)) : undefined,
        ocpiLoc: ocpiLookup.ocpiByCpId.get(st.cpId),
        ocpiTariffs: ocpiLookup.ocpiTariffs,
        now,
      });
      const { tariffSource: _ts, ...publicView } = view;
      return publicView;
    });

    res.json({ stations: results, total: results.length });
  }),
);

partnerRouter.get(
  '/stations/:cpId',
  requirePartnerAuth,
  requirePartnerScope('stations:read'),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const cpId = req.params.cpId;

    if (m.allowedStations && m.allowedStations.length > 0) {
      if (!m.allowedStations.includes(cpId)) {
        throw notFound('Станц олдсонгүй эсвэл хандах эрхгүй байна');
      }
    }

    const st = await ChargePoint.findOne({ cpId }).lean();
    if (!st) throw notFound('Станц олдсонгүй');

    const [connectors, park, ocpiLookup] = await Promise.all([
      Connector.find({ chargePointId: st._id }).lean(),
      st.parkId ? Park.findById(st.parkId).lean() : null,
      loadMappedOcpiLookup([cpId]),
    ]);
    const view = buildEffectiveStationView({
      st,
      nativeConnectors: connectors,
      park,
      ocpiLoc: ocpiLookup.ocpiByCpId.get(cpId),
      ocpiTariffs: ocpiLookup.ocpiTariffs,
      now: new Date(),
    });
    const { tariffSource: _ts, ...publicView } = view;
    res.json(publicView);
  }),
);

/**
 * GET /partner/connectors/:code
 *
 * Resolves the code on an Eplug QR sticker (`https://eplug.mn/c/K7M4Q2`) to the
 * station and gun it is stuck on, so a partner app can scan Eplug stickers with
 * its own scanner and start the session through `POST /sessions/start`.
 * Takes the 6-character code (the last path segment of the sticker URL); case,
 * spaces and hyphens are forgiven. A station the merchant may not use answers exactly like an unknown
 * code, so the endpoint does not reveal which stations exist.
 */
partnerRouter.get(
  '/connectors/:code',
  requirePartnerAuth,
  requirePartnerScope('stations:read'),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const notFoundMsg = 'Энэ код олдсонгүй эсвэл хандах эрхгүй байна';

    const code = normalizeConnectorCode(String(req.params.code ?? '').slice(0, 16));
    if (!code) throw notFound(notFoundMsg);

    const connector = await Connector.findOne({ code }).lean();
    if (!connector) throw notFound(notFoundMsg);

    const st = await ChargePoint.findById(connector.chargePointId).lean();
    if (!st || !canMerchantAccessStation(m.allowedStations, st)) throw notFound(notFoundMsg);

    const [connectors, park, ocpiLookup] = await Promise.all([
      Connector.find({ chargePointId: st._id }).lean(),
      st.parkId ? Park.findById(st.parkId).lean() : null,
      loadMappedOcpiLookup([st.cpId]),
    ]);
    const view = buildEffectiveStationView({
      st,
      nativeConnectors: connectors,
      park,
      ocpiLoc: ocpiLookup.ocpiByCpId.get(st.cpId),
      ocpiTariffs: ocpiLookup.ocpiTariffs,
      now: new Date(),
    });

    const lookup = toConnectorLookup(view, connector.connectorId, code);
    if (!lookup) throw notFound(notFoundMsg);
    res.json(lookup);
  }),
);

// ---------------------------------------------------------------------------
// 3b. Parks API (Stations grouped by parking location)
// ---------------------------------------------------------------------------

async function buildPartnerParks(m: { allowedStations?: string[] }) {
  const filter: Record<string, unknown> = {};
  if (m.allowedStations && m.allowedStations.length > 0) {
    filter.$or = [
      { cpId: { $in: m.allowedStations } },
      { _id: { $in: m.allowedStations.filter((s) => s.match(/^[0-9a-fA-F]{24}$/)) } },
    ];
  }

  const stations = await ChargePoint.find(filter)
    .select('cpId name address latitude longitude tariffPerKwh tariffZones parkId isOnline')
    .lean();

  const stationIds = stations.map((s) => s._id);
  const cpIds = stations.map((s) => s.cpId);
  const parkIds = [...new Set(stations.map((s) => s.parkId).filter(Boolean))];
  const [connectors, parks, ocpiLookup] = await Promise.all([
    Connector.find({ chargePointId: { $in: stationIds } }).lean(),
    parkIds.length > 0 ? Park.find({ _id: { $in: parkIds } }).lean() : [],
    loadMappedOcpiLookup(cpIds),
  ]);

  const parkById = new Map(parks.map((p) => [String(p._id), p]));
  const connsBySt = new Map<string, typeof connectors>();
  for (const c of connectors) {
    const k = String(c.chargePointId);
    const list = connsBySt.get(k) ?? [];
    list.push(c);
    connsBySt.set(k, list);
  }

  const grouped = new Map<
    string,
    {
      id: string;
      name: string;
      address: string;
      latitude?: number | null;
      longitude?: number | null;
      image?: string | null;
      contactPhone?: string | null;
      openHours: string;
      isActive: boolean;
      tariff: ReturnType<typeof buildPartnerTariff>;
      stations: Array<Record<string, unknown>>;
    }
  >();

  const now = new Date();
  for (const st of stations) {
    const park = st.parkId ? parkById.get(String(st.parkId)) : undefined;
    const view = buildEffectiveStationView({
      st,
      nativeConnectors: connsBySt.get(String(st._id)) ?? [],
      park,
      ocpiLoc: ocpiLookup.ocpiByCpId.get(st.cpId),
      ocpiTariffs: ocpiLookup.ocpiTariffs,
      now,
    });
    const key = view.parkId;

    if (!grouped.has(key)) {
      grouped.set(key, {
        id: key,
        name: park?.name || view.name,
        address: park?.address || view.address,
        latitude: park?.latitude ?? view.latitude ?? null,
        longitude: park?.longitude ?? view.longitude ?? null,
        image: park?.image ?? null,
        contactPhone: park?.contactPhone ?? null,
        openHours: park?.openHours || '24/7',
        isActive: park ? park.isActive !== false : true,
        tariff: view.tariff,
        stations: [],
      });
    }

    const entry = grouped.get(key)!;
    if (!entry.tariff && view.tariff) entry.tariff = view.tariff;

    entry.stations.push({
      cpId: view.cpId,
      name: view.name,
      isOnline: view.isOnline,
      connectors: view.connectors.map((c) => ({
        connectorId: c.connectorId,
        type: c.type,
        currentType: c.currentType,
        powerKw: c.powerKw,
        status: c.status,
        tariffId: c.tariff_id,
        priceNow: c.price_now,
      })),
    });
  }

  return Array.from(grouped.values());
}

partnerRouter.get(
  '/parks',
  requirePartnerAuth,
  requirePartnerScope('stations:read'),
  asyncHandler(async (req, res) => {
    const parks = await buildPartnerParks(req.partnerMerchant!);
    res.json({ parks, total: parks.length });
  }),
);

partnerRouter.get(
  '/parks/:id',
  requirePartnerAuth,
  requirePartnerScope('stations:read'),
  asyncHandler(async (req, res) => {
    const parks = await buildPartnerParks(req.partnerMerchant!);
    const found = parks.find((p) => p.id === req.params.id);
    if (!found) throw notFound('Зогсоол олдсонгүй');
    res.json(found);
  }),
);

// ---------------------------------------------------------------------------
// 3c. Price Estimation API (POST /api/partner/price)
// ---------------------------------------------------------------------------

const priceEstimateSchema = z
  .object({
    cpId: z.string().min(1),
    connectorId: z.number().int().positive().default(1),
    amount: z.number().positive().optional(),
    kwh: z.number().positive().optional(),
    power_kw: z.number().positive().optional(),
    start_at: z.coerce.date().optional(),
  })
  .refine((d) => d.amount !== undefined || d.kwh !== undefined, {
    message: 'amount эсвэл kwh аль нэгийг заавал оруулна уу',
  });

partnerRouter.post(
  '/price',
  requirePartnerAuth,
  requirePartnerScope('tariffs:read'),
  validate(priceEstimateSchema),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const body = req.body as z.infer<typeof priceEstimateSchema>;

    if (m.allowedStations && m.allowedStations.length > 0 && !m.allowedStations.includes(body.cpId)) {
      throw notFound('Станц олдсонгүй эсвэл хандах эрхгүй байна');
    }

    const st = await ChargePoint.findOne({ cpId: body.cpId }).lean();
    if (!st) throw notFound('Станц олдсонгүй');

    const [conn, ocpiLookup] = await Promise.all([
      Connector.findOne({ chargePointId: st._id, connectorId: body.connectorId }).lean(),
      loadMappedOcpiLookup([body.cpId]),
    ]);
    const view = buildEffectiveStationView({
      st,
      nativeConnectors: conn ? [conn] : [],
      ocpiLoc: ocpiLookup.ocpiByCpId.get(body.cpId),
      ocpiTariffs: ocpiLookup.ocpiTariffs,
      now: new Date(),
    });
    const matchedConn = view.connectors.find((c) => c.connectorId === body.connectorId) ?? view.connectors[0];
    const powerKw = body.power_kw ?? matchedConn?.powerKw ?? null;

    const estimate = estimatePartnerPrice({
      cp: view.tariffSource,
      powerKw,
      amount: body.amount,
      kwh: body.kwh,
      startAt: body.start_at,
    });

    if (!estimate) {
      res.status(400).json({ error: 'Станцад тариф тохируулаагүй байна', code: 'PRICE_NOT_SET' });
      return;
    }

    res.json(estimate);
  }),
);

// ---------------------------------------------------------------------------
// 4. Remote Start & Stop Session API
// ---------------------------------------------------------------------------

const startSessionSchema = z.object({
  cpId: z.string().min(1, 'Станцын ID (cpId) шаардлагатай'),
  connectorId: z.number().int().positive().default(1),
  idTag: z.string().optional(),
  stop_price: z.number().nullable().optional(),
  stop_kw: z.number().nullable().optional(),
  client_ref: z.string().trim().max(120).optional(),
});

partnerRouter.post(
  '/sessions/start',
  requirePartnerAuth,
  requirePartnerScope('sessions:control'),
  validate(startSessionSchema),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const { cpId, connectorId, idTag, stop_price, stop_kw, client_ref } = req.body as z.infer<
      typeof startSessionSchema
    >;

    if (
      (stop_price != null && stop_price <= 0) ||
      (stop_kw != null && stop_kw <= 0)
    ) {
      res.status(400).json({ error: 'Хязгаарын утга 0-ээс их байх ёстой', code: 'INVALID_LIMIT' });
      return;
    }

    if (m.allowedStations && m.allowedStations.length > 0 && !m.allowedStations.includes(cpId)) {
      res.status(400).json({ error: `Станц "${cpId}" дээр цэнэглэлт эхлүүлэх эрх олгогдоогүй байна`, code: 'FORBIDDEN_STATION' });
      return;
    }

    const st = await ChargePoint.findOne({ cpId }).lean();
    if (!st) {
      res.status(404).json({ error: 'Станц олдсонгүй', code: 'STATION_NOT_FOUND' });
      return;
    }

    const [ocpiLookup] = await Promise.all([loadMappedOcpiLookup([cpId])]);
    const ocpiLoc = ocpiLookup.ocpiByCpId.get(cpId);
    const effectiveView = buildEffectiveStationView({
      st,
      nativeConnectors: [],
      ocpiLoc,
      ocpiTariffs: ocpiLookup.ocpiTariffs,
      now: new Date(),
    });
    const tariff = effectiveView.tariff;
    if (!tariff) {
      res.status(400).json({ error: 'Станцад тариф тохируулаагүй байна', code: 'PRICE_NOT_SET' });
      return;
    }

    if (client_ref) {
      const [existingNative, existingOcpi] = await Promise.all([
        Transaction.findOne({ partnerMerchantId: m._id, clientRef: client_ref }).lean(),
        OcpiSession.findOne({ partnerMerchantId: m._id, clientRef: client_ref }).lean(),
      ]);
      const existing = existingNative ?? existingOcpi;
      if (existing) {
        const existingTxId = existingNative ? existingNative._id : (existingOcpi!.driverTxId ?? ocpiDriverTxId(existingOcpi!.sessionId));
        const existingConnId = Number(existing.connectorId ?? 1);
        if (
          existingConnId !== connectorId ||
          (stop_price ?? null) !== (existing.stopPrice ?? null) ||
          (stop_kw ?? null) !== (existing.stopKw ?? null)
        ) {
          res.status(400).json({ error: 'client_ref өөр мэдээлэлтэй давхардлаа', code: 'DUPLICATE_REF' });
          return;
        }
        res.json({
          status: 'Accepted',
          transactionId: existingTxId,
          cpId,
          connectorId: existingConnId,
          idTag: existingNative ? existingNative.idTag : ((existingOcpi!.cdrToken as any)?.uid ?? ''),
          stop_price: existing.stopPrice ?? null,
          stop_kw: existing.stopKw ?? null,
          tariff_id: (existingNative as any)?.tariffId ?? tariff.id,
          startedAt: (existingNative ? existingNative.startTimestamp : existingOcpi!.startDateTime ?? new Date()).toISOString(),
        });
        return;
      }
    }

    const tagToUse = idTag || (client_ref ? `PM-${m.code.toUpperCase()}-${client_ref.slice(-12)}` : `PM-${m.code.toUpperCase()}`);

    // If station is offline on native OCPP but mapped to charger.mn (OCPI), start via OCPI!
    if (!connectionManager.isOnline(cpId) && ocpiLoc) {
      const evses = ((ocpiLoc.evses ?? []) as any[]).filter((e) => e.status !== 'REMOVED');
      const evse = evses[connectorId - 1];
      if (!evse || (evse.status !== 'AVAILABLE' && evse.status !== 'PREPARING')) {
        res.status(400).json({ error: 'Станцын хошуу бэлэн бус байна', code: 'START_REJECTED' });
        return;
      }

      const cmd = await startOcpiSession({
        locationId: ocpiLoc.locationId,
        evseUid: evse.uid,
        connectorId: evse.connectors?.[0]?.id,
        tokenUid: tagToUse,
        partnerMeta: {
          partnerMerchantId: m._id,
          clientRef: client_ref,
          stopPrice: stop_price ?? null,
          stopKw: stop_kw ?? null,
        },
      });

      if (cmd.immediateResult !== 'ACCEPTED') {
        void emitPartnerWebhook(m._id, 'session.failed', {
          client_ref: client_ref ?? null,
          cpId,
          connectorId,
          status: 'failed',
          reason: cmd.immediateResult ?? 'Rejected',
        });
        res.status(400).json({ error: 'Станц цэнэглэлтийг эхлүүлэхээс татгалзлаа', code: 'START_REJECTED' });
        return;
      }

      res.json({
        status: 'Accepted',
        transactionId: ocpiDriverTxId(cmd.commandId),
        cpId,
        connectorId,
        idTag: tagToUse,
        stop_price: stop_price ?? null,
        stop_kw: stop_kw ?? null,
        tariff_id: tariff.id,
        startedAt: new Date().toISOString(),
      });
      return;
    }

    if (!connectionManager.isOnline(cpId)) {
      res.status(400).json({ error: `Станц "${cpId}" одоогоор холболтгүй (offline) байна`, code: 'STATION_OFFLINE' });
      return;
    }

    // Ensure tag exists in IdTag registry
    const existingTag = await IdTag.findById(tagToUse);
    if (!existingTag) {
      await IdTag.create({
        _id: tagToUse,
        status: 'Accepted',
        driverName: `${m.name} (Partner)`,
      });
    }

    registerPendingPartnerStart(tagToUse, {
      partnerMerchantId: m._id,
      clientRef: client_ref,
      stopPrice: stop_price ?? null,
      stopKw: stop_kw ?? null,
      tariffId: tariff.id,
    });

    const waiter = waitForPartnerStartTransaction(tagToUse, 8000);
    const commandIssuer = `partner:${m.username}`;

    try {
      const result = await connectionManager.send(
        cpId,
        'RemoteStartTransaction',
        { idTag: tagToUse, connectorId },
        commandIssuer,
      );

      const accepted = (result as any)?.status === 'Accepted';
      if (!accepted) {
        void emitPartnerWebhook(m._id, 'session.failed', {
          client_ref: client_ref ?? null,
          cpId,
          connectorId,
          status: 'failed',
          reason: (result as any)?.status ?? 'Rejected',
        });
        res.status(400).json({
          error: 'Станц цэнэглэлтийг эхлүүлэхээс татгалзлаа',
          code: 'START_REJECTED',
          ocppResponse: result,
        });
        return;
      }

      const startedTx = await waiter;
      res.json({
        status: 'Accepted',
        transactionId: startedTx?.transactionId ?? null,
        cpId,
        connectorId,
        idTag: tagToUse,
        stop_price: stop_price ?? null,
        stop_kw: stop_kw ?? null,
        tariff_id: tariff.id,
        startedAt: startedTx?.startedAt?.toISOString() ?? new Date().toISOString(),
        ocppResponse: result,
      });
    } catch (err) {
      void emitPartnerWebhook(m._id, 'session.failed', {
        client_ref: client_ref ?? null,
        cpId,
        connectorId,
        status: 'failed',
        reason: err instanceof Error ? err.message : 'Timeout',
      });
      throw err;
    }
  }),
);

const stopSessionSchema = z.object({
  transactionId: z.number().int().refine((n) => n !== 0, 'Гүйлгээний дугаар (transactionId) шаардлагатай'),
});

partnerRouter.post(
  '/sessions/stop',
  requirePartnerAuth,
  requirePartnerScope('sessions:control'),
  validate(stopSessionSchema),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const { transactionId } = req.body as z.infer<typeof stopSessionSchema>;

    if (transactionId < 0) {
      const ocpiTx = await OcpiSession.findOne({ connectionCode: CHARGER_MN_CODE, driverTxId: transactionId }).lean();
      if (!ocpiTx) throw notFound('Цэнэглэлтийн сесс олдсонгүй');
      const cmd = await stopOcpiSession(ocpiTx.sessionId);
      res.json({
        ok: cmd.immediateResult === 'ACCEPTED',
        transactionId,
        cpId: ocpiTx.locationId ?? '',
        ocpiResponse: cmd.toJSON(),
      });
      return;
    }

    const tx = await Transaction.findById(transactionId).lean();
    if (!tx) throw notFound('Цэнэглэлтийн сесс олдсонгүй');

    const st = await ChargePoint.findById(tx.chargePointId).lean();
    if (!st) throw notFound('Станц олдсонгүй');

    if (m.allowedStations && m.allowedStations.length > 0) {
      if (!m.allowedStations.includes(st.cpId)) {
        throw badRequest(`Энэ станцын сессийг зогсоох эрхгүй байна`);
      }
    }

    if (!connectionManager.isOnline(st.cpId)) {
      throw badRequest(`Станц "${st.cpId}" одоогоор холболтгүй (offline) байна`);
    }

    const commandIssuer = `partner:${m.username}`;
    const result = await connectionManager.send(
      st.cpId,
      'RemoteStopTransaction',
      { transactionId },
      commandIssuer,
    );

    if ((result as any)?.status === 'Accepted') {
      await Transaction.findByIdAndUpdate(transactionId, { $set: { stoppedRemotely: true } });
    }

    res.json({
      ok: (result as any)?.status === 'Accepted',
      transactionId,
      cpId: st.cpId,
      ocppResponse: result,
    });
  }),
);

// ---------------------------------------------------------------------------
// 5. Active Sessions & Session Telemetry API
// ---------------------------------------------------------------------------

partnerRouter.get(
  '/sessions/active',
  requirePartnerAuth,
  requirePartnerScope('sessions:read'),
  asyncHandler(async (req, res) => {
    const m = req.partnerMerchant!;
    const filter: Record<string, unknown> = {
      stopTimestamp: null,
    };

    if (m.allowedStations && m.allowedStations.length > 0) {
      const allowedCps = await ChargePoint.find({ cpId: { $in: m.allowedStations } }).select('_id').lean();
      filter.chargePointId = { $in: allowedCps.map((c) => c._id) };
    }

    const activeTxs = await Transaction.find(filter)
      .populate('chargePointId', 'cpId name')
      .sort({ startTimestamp: -1 })
      .limit(50)
      .lean();

    res.json({
      sessions: activeTxs.map((tx: any) => ({
        transactionId: tx._id,
        cpId: tx.chargePointId?.cpId || '',
        stationName: tx.chargePointId?.name || '',
        connectorId: tx.connectorId,
        idTag: tx.idTag,
        startTimestamp: tx.startTimestamp,
        currentMeterWh: tx.lastMeterWh || tx.meterStart,
        energyKwh: Math.max(0, Math.round((((tx.lastMeterWh || tx.meterStart) - tx.meterStart) / 1000) * 100) / 100),
        currentSoc: tx.lastSocPercent,
      })),
      count: activeTxs.length,
    });
  }),
);

partnerRouter.get(
  '/sessions/:id',
  requirePartnerAuth,
  requirePartnerScope('sessions:read'),
  asyncHandler(async (req, res) => {
    const txId = Number(req.params.id);
    if (!Number.isInteger(txId)) throw badRequest('Буруу дугаар');

    if (txId < 0) {
      const ocpiTx = await OcpiSession.findOne({ connectionCode: CHARGER_MN_CODE, driverTxId: txId }).lean();
      if (!ocpiTx) throw notFound('Сесс олдсонгүй');
      const loc = ocpiTx.locationId
        ? await OcpiLocation.findOne({ connectionCode: CHARGER_MN_CODE, locationId: ocpiTx.locationId }).lean()
        : null;
      const cpId = loc?.mappedCpId || ocpiTx.locationId || '';
      const startDt = ocpiTx.startDateTime ? new Date(ocpiTx.startDateTime) : new Date(ocpiTx.createdAt ?? Date.now());
      const endDt = ocpiTx.endDateTime ? new Date(ocpiTx.endDateTime) : new Date();
      const totalKwh = Number((ocpiTx.kwh ?? 0).toFixed(2));
      const totalAmount = Math.round(ocpiTx.totalCost?.incl_vat ?? 0);
      const isActive = ocpiTx.status === 'ACTIVE' || ocpiTx.status === 'PENDING';
      const breakdown =
        (ocpiTx as any).priceBreakdown?.length
          ? (ocpiTx as any).priceBreakdown
          : !isActive
            ? computeSessionPriceBreakdown({
                startTimestamp: startDt,
                stopTimestamp: endDt,
                energyWh: totalKwh * 1000,
                targetTotalAmount: totalAmount,
                fallbackTariffPerKwh: totalKwh > 0 ? Math.round(totalAmount / totalKwh) : 0,
              })
            : undefined;

      res.json({
        transactionId: txId,
        client_ref: (ocpiTx as any).clientRef ?? null,
        cpId,
        connectorId: Number(ocpiTx.connectorId ?? 1),
        status: isActive ? 'running' : 'stopped',
        started_at: startDt.toISOString(),
        stopped_at: !isActive ? endDt.toISOString() : null,
        total_kwh: totalKwh,
        total_minutes: Math.max(0, Math.round((endDt.getTime() - startDt.getTime()) / 60_000)),
        total_amount: totalAmount,
        stop_reason: (ocpiTx as any).stopReason ?? null,
        tariff: { id: partnerTariffIdFor({ cpId }), name: 'OCPI тариф' },
        ...(breakdown ? { price_breakdown: breakdown } : {}),
        price_adjusted: (ocpiTx as any).priceAdjusted?.by ? (ocpiTx as any).priceAdjusted : null,
        battery: { start: null, now: ocpiTx.socPercent ?? null },
        stationName: loc?.customName?.trim() || loc?.name || cpId,
        energyKwh: totalKwh,
        durationMin: Math.max(0, Math.round((endDt.getTime() - startDt.getTime()) / 60_000)),
      });
      return;
    }

    const tx = await Transaction.findById(txId).lean();
    if (!tx) throw notFound('Сесс олдсонгүй');

    const cp = await ChargePoint.findById(tx.chargePointId).select('cpId name tariffPerKwh tariffZones').lean();
    const m = req.partnerMerchant!;
    const cpId = cp?.cpId;

    if (m.allowedStations && m.allowedStations.length > 0 && cpId) {
      if (!m.allowedStations.includes(cpId)) {
        throw notFound('Сесс олдсонгүй');
      }
    }

    const payload = buildPartnerSessionPayload({ tx: tx as any, cp });
    res.json({
      ...payload,
      stationName: cp?.name || '',
      idTag: tx.idTag,
      startTimestamp: tx.startTimestamp,
      stopTimestamp: tx.stopTimestamp,
      energyKwh: payload.total_kwh,
      durationMin: payload.total_minutes,
      stopReason: tx.stopReason,
    });
  }),
);
