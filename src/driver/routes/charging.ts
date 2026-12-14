import { Router } from 'express';
import { verifyTaxpayer } from '../../services/ebarimt.service';
import { z } from 'zod';
import { env } from '../../config/env';
import { getCurrentUser, requireUser } from '../auth/session';
import { ensureChargeTag } from '../charge-tag';
import {
  connectorsInUseByOthers,
  decorateSessions,
  getStation,
  holdConnector,
  releaseConnectorHold,
  getTransaction,
  listSessionsForIdTag,
  listStations,
  remoteStart,
  type EbarimtChoice,
  remoteStop,
  unlockSessionConnector,
  requestEBarimt,
} from '../charging';
import {
  badRequest,
  DriverError,
  fieldErrors,
  forbidden,
  guard,
  HOUR,
  MINUTE,
  notFound,
  parseBody,
  parseQuery,
  route,
} from '../http';
import type { StoredUser } from '../store';
import type { ChargingSession } from '../types';
import { stationQuerySchema } from '../validation';
import { isInternalTag } from '../../services/wallet.service';
import { bus } from '../../realtime/events';
import { getWatch, startWatch, stopWatch } from '../station-watch';
import { isPartnerStationId, isPartnerTxId, startPartnerSession } from '../partner';
import { syncRecentOcpiSessionsIfStale } from '../../services/ocpi.service';
import {
  checkTopUp,
  createTopUp,
  getTopUp,
  getSavedCards,
  getTopUpQr,
  getWallet,
  listWalletEntries,
  removeSavedCard,
  walletConfig,
} from '../wallet';

/** Recorded on the OCPP command log, so an operator can see who sent it. */
const issuer = (user: StoredUser) => `driver:${user.phone ?? user.id}`;

// ---------------------------------------------------------------------------
// Stations — public; a signed-in driver additionally sees their own session.
// ---------------------------------------------------------------------------

export const stationRoutes = Router();

const STATION_NOT_FOUND = 'Тухайн цэнэглэх станцыг олсонгүй';

stationRoutes.get(
  '/',
  route(async (req) => listStations(parseQuery(req, stationQuerySchema))),
);

/**
 * GET /app-api/stations/status-stream — Server-Sent Events.
 *
 * Pushes `{ online, offline }` station counts for the site's top-bar badge:
 * once on connect, then whenever a charger connects, disconnects, boots or
 * reports a connector status (debounced), and every 30s to catch a charger
 * that simply went quiet. Public, like the station list it summarises.
 * Declared before `/:id` so the path is not taken for a station id.
 */
stationRoutes.get('/status-stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 5000\n\n');

  let last = '';
  let closed = false;
  const push = async () => {
    try {
      const { stations } = await listStations(stationQuerySchema.parse({ limit: 200 }));
      const offline = stations.filter((s) => s.availability === 'offline').length;
      const payload = JSON.stringify({ online: stations.length - offline, offline });
      if (closed || payload === last) return;
      last = payload;
      res.write(`event: counts\ndata: ${payload}\n\n`);
    } catch {
      // A failed read keeps the last counts on screen; the next event retries.
    }
  };

  let debounce: NodeJS.Timeout | undefined;
  const RELEVANT = new Set([
    'chargepoint.connected',
    'chargepoint.disconnected',
    'chargepoint.boot',
    'connector.status',
  ]);
  const off = bus.onAny((e) => {
    if (!RELEVANT.has(e.event)) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => void push(), 1000);
  });
  const tick = setInterval(() => void push(), 30_000);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
  void push();

  req.on('close', () => {
    closed = true;
    clearTimeout(debounce);
    clearInterval(tick);
    clearInterval(keepAlive);
    off();
    res.end();
  });
});

stationRoutes.get(
  '/:id',
  route(async (req) => {
    const station = await getStation(req.params.id!);
    if (!station) throw notFound(STATION_NOT_FOUND);
    // Lets a client decide whether to offer "start charging" before trying it.
    // Partner stations can only be started remotely, so for them it is always on.
    return { station, demo: false, remoteStartEnabled: station.partner || env.ENABLE_REMOTE_START };
  }),
);

/**
 * Everything the charging panel needs in one request — live connector states and
 * this driver's own session on this station. Polled every few seconds.
 */
stationRoutes.get(
  '/:id/live',
  route(async (req) => {
    const user = await getCurrentUser(req);
    if (isPartnerStationId(req.params.id!) && user?.idTag) {
      await syncRecentOcpiSessionsIfStale(2_500);
    }

    const station = await getStation(req.params.id!);
    if (!station) throw notFound(STATION_NOT_FOUND);

    // Signed out, the connector states are still worth showing.
    let session: ChargingSession | null = null;
    if (user?.idTag) {
      const mine = await listSessionsForIdTag(user.idTag, 10);
      const here = (s: ChargingSession) =>
        s.chargePointId === station.id || s.chargePointId === station.cpId;
      // Return active session, or recent completed session (< 15 min) so driver sees completion summary and e-Barimt
      const RECENT_STOP_WINDOW_MS = 15 * 60 * 1000;
      const isRecent = (s: ChargingSession) =>
        s.status === 'Active' ||
        Boolean(
          s.stopTimestamp &&
            Date.now() - new Date(s.stopTimestamp).getTime() < RECENT_STOP_WINDOW_MS,
        );

      session =
        mine.find((s) => s.status === 'Active' && here(s)) ??
        mine.find((s) => here(s) && isRecent(s)) ??
        null;
    }

    const taken = await connectorsInUseByOthers(station.id, user?.idTag ?? undefined);

    return {
      availability: station.availability,
      connectors: station.connectors.map((c) => ({
        ...c,
        inUseByOther: taken.has(c.connectorId),
      })),
      availableConnectors: station.availableConnectors,
      totalConnectors: station.totalConnectors,
      tariffPerKwh: station.tariffPerKwh,
      defaultTariffPerKwh: station.defaultTariffPerKwh,
      currentTariffZoneName: station.currentTariffZoneName,
      tariffZones: station.tariffZones,
      session:
        session && user?.idTag
          ? { ...session, isInternal: await isInternalTag(user.idTag) }
          : session,
    };
  }),
);

/**
 * "Notify me when a plug is free." GET reads the driver's watch on this
 * station, POST sets it (for WATCH_TTL_MS), DELETE cancels it. It fires once,
 * as a bell notification, when any plug here reports Available.
 */
stationRoutes.get(
  '/:id/watch',
  route(async (req) => {
    const user = await getCurrentUser(req);
    if (!user) return { watching: false, expiresAt: null };
    const station = await getStation(req.params.id!);
    if (!station) throw notFound(STATION_NOT_FOUND);
    return getWatch(user.id, station.id);
  }),
);

stationRoutes.post(
  '/:id/watch',
  route(async (req) => {
    const user = await requireUser(req);
    guard(req, `station-watch:${user.id}`, 30, HOUR);
    const station = await getStation(req.params.id!);
    if (!station) throw notFound(STATION_NOT_FOUND);
    return startWatch(user.id, { id: station.id, cpId: station.cpId ?? station.id });
  }),
);

stationRoutes.delete(
  '/:id/watch',
  route(async (req) => {
    const user = await requireUser(req);
    const station = await getStation(req.params.id!);
    if (!station) throw notFound(STATION_NOT_FOUND);
    return stopWatch(user.id, station.id);
  }),
);

const holdSchema = z.object({
  connectorId: z.coerce.number().int().min(1).max(64),
});

/**
 * "I scanned this gun and I'm at it." Called by the kiosk and app every few
 * seconds while the scanned gun is open and not yet started, so a second
 * driver scanning the same sticker sees it as in use. `{ held: false }` means
 * someone else already has it.
 */
stationRoutes.post(
  '/:id/hold',
  route(async (req) => {
    const user = await requireUser(req);
    const parsed = holdSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new DriverError(400, 'Тэмдэглэсэн талбаруудаа шалгана уу', fieldErrors(parsed.error));
    }
    // Partner stations have no scan holds; their own status says who has a gun.
    if (isPartnerStationId(req.params.id)) return { held: true };
    const idTag = user.idTag ?? (await ensureChargeTag(user));
    if (!idTag) return { held: false };
    return { held: await holdConnector(req.params.id!, parsed.data.connectorId, idTag) };
  }),
);

/** Lets go of this driver's scan hold, e.g. they went back to scan another gun. */
stationRoutes.post(
  '/:id/release',
  route(async (req) => {
    const user = await requireUser(req);
    const parsed = holdSchema.safeParse(req.body ?? {});
    if (!parsed.success || !user.idTag) return { released: false };
    if (isPartnerStationId(req.params.id)) return { released: true };
    await releaseConnectorHold(req.params.id!, parsed.data.connectorId, user.idTag);
    return { released: true };
  }),
);

const startSchema = z.object({
  connectorId: z.coerce.number().int().min(1).max(64).optional(),
  /** Personal or company e-barimt, issued automatically when the charge ends. */
  ebarimt: z
    .object({
      type: z.enum(['B2C_RECEIPT', 'B2B_RECEIPT']),
      customerTin: z.string().trim().max(20).optional(),
      customerRegNo: z.string().trim().max(20).optional(),
    })
    .optional(),
});

stationRoutes.post(
  '/:id/start',
  route(async (req) => {
    const user = await requireUser(req);
    const partner = isPartnerStationId(req.params.id);

    // ENABLE_REMOTE_START governs our own network; partner stations are only
    // ever started remotely, over OCPI.
    if (!partner && !env.ENABLE_REMOTE_START) {
      throw forbidden(
        'Энэ сүлжээнд алсаас эхлүүлэх боломж идэвхгүй байна. Цэнэглэлтийг станц дээр нь эхлүүлнэ үү.',
      );
    }

    guard(req, `station-start:${user.id}`, 10, HOUR);

    // Without a connector the station picks a free plug itself.
    const parsed = startSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new DriverError(400, 'Тэмдэглэсэн талбаруудаа шалгана уу', fieldErrors(parsed.error));
    }

    const idTag = user.idTag ?? (await ensureChargeTag(user));
    if (!idTag) {
      throw badRequest('Цэнэглэх эрх олгож чадсангүй. Түр хүлээгээд дахин оролдоно уу.');
    }

    // charger.mn bills and receipts these charges itself, so no e-barimt choice.
    if (partner) return startPartnerSession(req.params.id!, idTag, parsed.data.connectorId);

    // A company receipt needs a real TIN; checked now, not after the charge,
    // when the driver has already driven off.
    let ebarimt: EbarimtChoice | undefined;
    const choice = parsed.data.ebarimt;
    if (choice?.type === 'B2B_RECEIPT') {
      const rawInput = (choice.customerRegNo || choice.customerTin)?.trim();
      if (!rawInput || rawInput.length < 5) {
        throw badRequest('Байгууллагын регистрийн дугаарыг зөв оруулна уу');
      }
      const verified = await verifyTaxpayer(rawInput);
      if (!verified.valid) {
        throw badRequest(verified.error || 'Байгууллагын регистрийн дугаар хүчингүй байна');
      }
      const resolvedTin = verified.tin || rawInput;
      const resolvedRegNo =
        choice.customerRegNo?.trim() ||
        verified.regNo ||
        (verified.tin && rawInput !== verified.tin ? rawInput : undefined);
      ebarimt = {
        type: 'B2B_RECEIPT',
        customerTin: resolvedTin,
        customerRegNo: resolvedRegNo,
        customerName: verified.name,
      };
    } else if (choice) {
      ebarimt = { type: 'B2C_RECEIPT' };
    }

    return remoteStart(req.params.id!, idTag, parsed.data.connectorId, issuer(user), ebarimt);
  }),
);

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export const sessionRoutes = Router();

sessionRoutes.get(
  '/ebarimt/check-org/:code',
  route(async (req) => {
    const code = req.params.code?.trim();
    if (!code) throw badRequest('Байгууллагын регистрийн дугаараа оруулна уу');
    const result = await verifyTaxpayer(code);
    return {
      ok: true,
      result: {
        ...result,
        // Keep `tin` as the company register when available so existing clients
        // don't replace the register with the 11-digit TIN in UI or local storage.
        tin: result.regNo || result.tin,
        taxpayerTin: result.tin,
      },
    };
  }),
);


const sessionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

sessionRoutes.get(
  '/',
  route(async (req) => {
    const user = await requireUser(req);
    const { limit } = parseQuery(req, sessionsQuery);
    return { sessions: await decorateSessions(await listSessionsForIdTag(user.idTag, limit)) };
  }),
);

/** Native transactions are positive; partner (charger.mn) sessions negative. */
function transactionIdOf(raw: string | undefined, message: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id === 0) throw badRequest(message);
  return id;
}

sessionRoutes.post(
  '/:id/stop',
  route(async (req) => {
    const user = await requireUser(req);
    const transactionId = transactionIdOf(req.params.id, 'Цэнэглэлтийн энэ дугаар буруу байна');

    const session = await getTransaction(transactionId);
    if (!session) throw notFound('Тухайн цэнэглэлтийг олсонгүй');

    // Only the account whose tag started the charge may stop it.
    if (!user.idTag || user.idTag !== session.idTag) {
      throw forbidden('Энэ цэнэглэлт өөр бүртгэлд хамаарна');
    }

    const { status } = await remoteStop(transactionId, issuer(user));
    return { status };
  }),
);

/**
 * Frees the cable after a session has ended. Without it a driver on hardware
 * that latches the gun is left physically attached to the charger.
 */
sessionRoutes.post(
  '/:id/unlock',
  route(async (req) => {
    const user = await requireUser(req);
    const transactionId = transactionIdOf(req.params.id, 'Цэнэглэлтийн энэ дугаар буруу байна');

    const session = await getTransaction(transactionId);
    if (!session) throw notFound('Тухайн цэнэглэлтийг олсонгүй');

    // Only the account whose tag charged there may release that gun.
    if (!user.idTag || user.idTag !== session.idTag) {
      throw forbidden('Энэ цэнэглэлт өөр бүртгэлд хамаарна');
    }

    // charger.mn releases the gun itself when the session ends.
    if (isPartnerTxId(transactionId)) return { status: 'NotSupported' };
    const { status } = await unlockSessionConnector(transactionId, issuer(user));
    return { status };
  }),
);

const ebarimtSchema = z.object({
  type: z.enum(['B2C_RECEIPT', 'B2B_RECEIPT']).default('B2C_RECEIPT'),
  customerTin: z.string().optional(),
  customerRegNo: z.string().optional(),
  customerNo: z.string().optional(),
});

sessionRoutes.post(
  '/:id/ebarimt',
  route(async (req) => {
    const user = await requireUser(req);
    const transactionId = transactionIdOf(req.params.id, 'Гүйлгээний дугаар буруу байна');

    // Only the driver who charged may have the receipt — it carries their
    // money and can be issued to a company TIN.
    const owned = await getTransaction(transactionId);
    if (!owned) throw notFound('Тухайн цэнэглэлтийг олсонгүй');
    if (!user.idTag || user.idTag !== owned.idTag) {
      throw forbidden('Энэ цэнэглэлт өөр бүртгэлд хамаарна');
    }

    const parsed = ebarimtSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest('Тэмдэглэсэн талбаруудаа шалгана уу');

    const { type, customerTin, customerRegNo, customerNo } = parsed.data;
    const rawB2B = (customerRegNo || customerTin)?.trim();
    if (type === 'B2B_RECEIPT' && (!rawB2B || rawB2B.length < 5)) {
      throw badRequest('Байгууллагын регистрийн дугаарыг зөв оруулна уу');
    }

    const rawNo = customerNo?.trim() || user.ebarimtCustomerNo?.trim() || user.phone?.trim();
    const resolvedCustomerNo =
      type === 'B2C_RECEIPT' && rawNo && /^\d{8,9}$/.test(rawNo) ? rawNo : undefined;

    const session = await requestEBarimt(transactionId, {
      type,
      customerTin: customerTin?.trim() || rawB2B,
      customerRegNo: customerRegNo?.trim(),
      customerNo: resolvedCustomerNo,
    });
    return { session };
  }),
);

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

export const walletRoutes = Router();

walletRoutes.get(
  '/',
  route(async (req) => {
    const user = await requireUser(req);
    const requested = Number(req.query.limit ?? 10);
    // The receipts page reads up to 100 ledger entries in one go.
    const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 100) : 10;

    const [wallet, entries, cards] = await Promise.all([
      getWallet(user.id),
      listWalletEntries(user.id, limit),
      getSavedCards(user.id),
    ]);

    return { wallet, config: walletConfig(), entries: entries.data, total: entries.total, cards };
  }),
);

const topUpSchema = z.object({
  amount: z
    .number({ message: 'Дүнгээ оруулна уу' })
    .int('Дүн бүхэл тоо байх ёстой')
    .positive('Дүн 0-ээс их байх ёстой'),
  /**
   * `qpay` (default) returns a QR; `card` returns Golomt's `paymentUrl`;
   * `saved_card` charges `cardId` at once and returns the settled payment;
   * `toki` uses TokiPay (QR / phone push / deeplink).
   */
  method: z.enum(['qpay', 'card', 'saved_card', 'socialpay', 'toki']).default('qpay'),
  saveCard: z.boolean().optional(),
  cardId: z.string().regex(/^[a-f0-9]{24}$/i, 'Карт олдсонгүй').optional(),
  tokiMethod: z.enum(['QR', 'PHONE', 'DEEPLINK']).optional(),
  tokiPhoneNo: z.string().optional(),
  client: z.enum(['web', 'app']).optional(),
});

/**
 * Opens a QPay/Toki invoice and returns the QR. No money moves here — the balance
 * changes only once the provider confirms, which `GET /wallet/topup/:id` polls for.
 */
walletRoutes.post(
  '/topup',
  route(async (req) => {
    const user = await requireUser(req);
    // Every unpaid invoice costs a provider request; keep one driver from opening dozens.
    guard(req, 'wallet-topup', 12, 10 * MINUTE);
    guard(req, 'wallet-topup-hourly', 40, HOUR);

    const { amount, method, saveCard, cardId, tokiMethod, tokiPhoneNo, client } = parseBody(
      req,
      topUpSchema,
    );
    const config = walletConfig();
    const methodEnabled =
      method === 'card'
        ? config.cardTopUpEnabled
        : method === 'socialpay'
          ? config.socialPayEnabled
          : method === 'saved_card'
          ? config.savedCardsEnabled
          : method === 'toki'
          ? config.tokiEnabled
          : config.topUpEnabled;
    if (method === 'saved_card') {
      if (!cardId) throw badRequest('Картаа сонгоно уу', { cardId: 'Картаа сонгоно уу' });
      // Each charge reaches the card itself; keep a stolen session from draining it.
      guard(req, 'wallet-card-pay', 6, 10 * MINUTE);
    }

    if (!config.enabled || !methodEnabled) {
      throw badRequest('Цэнэглэх үйлчилгээ түр боломжгүй байна. Дараа дахин оролдоно уу.');
    }
    if (amount < config.minTopUp || amount > config.maxTopUp) {
      throw badRequest(
        `Цэнэглэх дүн ${config.minTopUp.toLocaleString('mn-MN')}₮ – ${config.maxTopUp.toLocaleString(
          'mn-MN',
        )}₮ хооронд байх ёстой`,
        { amount: 'Дүн зөвшөөрөгдөх хязгаараас гадуур байна' },
      );
    }

    const invoice = await createTopUp({
      userId: user.id,
      amount,
      description: `Хэтэвч цэнэглэлт — ${amount.toLocaleString('mn-MN')}₮`,
      receiverCode: user.phone || user.email,
      method,
      saveCard,
      cardId,
      tokiMethod,
      tokiPhoneNo,
      client,
    });

    // No QR — the client sends the driver to `paymentUrl` (or the deeplink).
    if (method === 'card' || method === 'socialpay') return { invoice };
    // A saved card settles in the call; the new balance comes along.
    if (method === 'saved_card') {
      const paid = invoice.status === 'PAID';
      return { invoice, paid, wallet: paid ? await getWallet(user.id).catch(() => null) : null };
    }

    // Sent along now so the client can render the QR in one round trip.
    const qr = await getTopUpQr(String(invoice.id));

    return {
      invoice: {
        ...invoice,
        qrText: qr?.qrText ?? invoice.qrText,
        qrImage: qr?.qrImage,
        shortUrl: qr?.shortUrl ?? invoice.shortUrl,
        deeplinks: qr?.deeplinks ?? invoice.deeplinks,
      },
    };
  }),
);

/**
 * Polls one top-up while the QR is on screen. Ownership is checked before QPay
 * is contacted, so a guessed invoice id cannot trigger a lookup.
 */
walletRoutes.get(
  '/topup/:id',
  route(async (req) => {
    const user = await requireUser(req);
    // Bounds polling at roughly one call a second per driver.
    guard(req, 'wallet-topup-check', 90, 2 * MINUTE);

    const existing = await getTopUp(req.params.id!);
    if (!existing) throw notFound('Нэхэмжлэх олдсонгүй');
    if (existing.purpose !== 'WALLET_TOPUP' || existing.walletOwnerId !== user.id) {
      throw forbidden('Энэ нэхэмжлэх таных биш байна');
    }

    // Settled invoices need no further QPay round trip.
    const invoice = existing.status === 'PAID' ? existing : await checkTopUp(req.params.id!);
    const paid = invoice.status === 'PAID';

    return {
      invoice,
      paid,
      // The fresh balance comes along, so a paid QR updates the screen in one step.
      wallet: paid ? await getWallet(user.id).catch(() => null) : null,
    };
  }),
);

/** The driver's saved bank cards (masked; tokens never leave the server). */
walletRoutes.get(
  '/cards',
  route(async (req) => {
    const user = await requireUser(req);
    return { cards: await getSavedCards(user.id) };
  }),
);

walletRoutes.delete(
  '/cards/:id',
  route(async (req) => {
    const user = await requireUser(req);
    const removed = await removeSavedCard(user.id, String(req.params.id ?? ''));
    if (!removed) throw notFound('Карт олдсонгүй');
    return { ok: true };
  }),
);
