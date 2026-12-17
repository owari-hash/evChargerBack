import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { conflict, notFound } from '../../lib/errors';
import {
  OcpiCdr,
  OcpiCommand,
  OcpiConnection,
  OcpiLocation,
  OcpiSession,
  OcpiTariff,
  Transaction,
} from '../../models';
import {
  CHARGER_MN_CODE,
  disconnectCredentials,
  ensureOcpiConnection,
  ocpiPublicVersionsUrl,
  performCredentialsHandshake,
  pushOcpiToken,
  rotateCredentialsToken,
  startOcpiSession,
  stopOcpiSession,
  syncCdrs,
  syncLocations,
  syncSessions,
  syncTariffs,
} from '../../services/ocpi.service';
import { asyncHandler, requireAdmin, requireAuth, requireOperator, validate } from '../middleware';

export const ocpiAdminRouter = Router();
ocpiAdminRouter.use(requireAuth, requireOperator);

ocpiAdminRouter.get(
  '/status',
  asyncHandler(async (_req, res) => {
    const conn = await ensureOcpiConnection();
    const [locationsCount, tariffsCount, activeSessionsCount, sessionsCount, cdrsCount, commandsCount] =
      await Promise.all([
        OcpiLocation.countDocuments({ connectionCode: CHARGER_MN_CODE }),
        OcpiTariff.countDocuments({ connectionCode: CHARGER_MN_CODE }),
        OcpiSession.countDocuments({ connectionCode: CHARGER_MN_CODE, status: 'ACTIVE' }),
        OcpiSession.countDocuments({ connectionCode: CHARGER_MN_CODE }),
        OcpiCdr.countDocuments({ connectionCode: CHARGER_MN_CODE }),
        OcpiCommand.countDocuments({ connectionCode: CHARGER_MN_CODE }),
      ]);

    const cdrsAgg = await OcpiCdr.aggregate([
      { $match: { connectionCode: CHARGER_MN_CODE } },
      {
        $group: {
          _id: null,
          totalEnergy: { $sum: '$totalEnergy' },
          totalInclVat: { $sum: '$totalCost.incl_vat' },
        },
      },
    ]);

    res.json({
      enabled: env.OCPI_ENABLED,
      publicVersionsUrl: ocpiPublicVersionsUrl(),
      connection: conn.toJSON(),
      counts: {
        locations: locationsCount,
        tariffs: tariffsCount,
        activeSessions: activeSessionsCount,
        sessions: sessionsCount,
        cdrs: cdrsCount,
        commands: commandsCount,
      },
      totals: {
        energyKwh: Number((cdrsAgg[0]?.totalEnergy ?? 0).toFixed(2)),
        revenueInclVat: Math.round(cdrsAgg[0]?.totalInclVat ?? 0),
      },
    });
  }),
);

const handshakeSchema = z.object({
  tokenA: z.string().min(1, 'Token A is required'),
  versionsUrl: z.string().url().optional(),
});

ocpiAdminRouter.post(
  '/handshake',
  requireAdmin,
  validate(handshakeSchema),
  asyncHandler(async (req, res) => {
    const conn = await performCredentialsHandshake(req.body.tokenA, req.body.versionsUrl);
    res.json({ connection: conn.toJSON() });
  }),
);

ocpiAdminRouter.post(
  '/rotate-token',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const conn = await rotateCredentialsToken();
    res.json({ connection: conn.toJSON() });
  }),
);

ocpiAdminRouter.post(
  '/disconnect',
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const conn = await disconnectCredentials();
    res.json({ connection: conn.toJSON() });
  }),
);

ocpiAdminRouter.post(
  '/sync/locations',
  asyncHandler(async (_req, res) => {
    res.json(await syncLocations());
  }),
);

ocpiAdminRouter.post(
  '/sync/tariffs',
  asyncHandler(async (_req, res) => {
    res.json(await syncTariffs());
  }),
);

const syncRangeSchema = z.object({
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});

ocpiAdminRouter.post(
  '/sync/sessions',
  validate(syncRangeSchema),
  asyncHandler(async (req, res) => {
    res.json(await syncSessions(req.body?.dateFrom, req.body?.dateTo));
  }),
);

ocpiAdminRouter.post(
  '/sync/cdrs',
  validate(syncRangeSchema),
  asyncHandler(async (req, res) => {
    res.json(await syncCdrs(req.body?.dateFrom, req.body?.dateTo));
  }),
);

ocpiAdminRouter.get(
  '/locations',
  asyncHandler(async (_req, res) => {
    const items = await OcpiLocation.find({ connectionCode: CHARGER_MN_CODE }).sort({ locationId: 1 }).lean();
    res.json({ items });
  }),
);

const updateLocationSchema = z.object({
  customName: z.string().max(120).nullable().optional(),
  mappedCpId: z.string().max(120).nullable().optional(),
  evseLabels: z.record(z.string(), z.string().max(80).nullable()).optional(),
});

ocpiAdminRouter.patch(
  '/locations/:locationId',
  validate(updateLocationSchema),
  asyncHandler(async (req, res) => {
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, unknown> = {};

    if (req.body.customName !== undefined) {
      const trimmed = req.body.customName?.trim() || '';
      if (trimmed) $set.customName = trimmed;
      else $unset.customName = 1;
    }
    if (req.body.mappedCpId !== undefined) {
      const trimmed = req.body.mappedCpId?.trim() || '';
      if (trimmed) $set.mappedCpId = trimmed;
      else $unset.mappedCpId = 1;
    }
    if (req.body.evseLabels !== undefined) {
      const cleaned: Record<string, string> = {};
      for (const [uid, val] of Object.entries(req.body.evseLabels as Record<string, string | null>)) {
        const trimmed = val?.trim() || '';
        if (trimmed) cleaned[uid] = trimmed;
      }
      if (Object.keys(cleaned).length > 0) $set.evseLabels = cleaned;
      else $unset.evseLabels = 1;
    }

    const updateDoc: Record<string, unknown> = {};
    if (Object.keys($set).length > 0) updateDoc.$set = $set;
    if (Object.keys($unset).length > 0) updateDoc.$unset = $unset;

    const updated = await OcpiLocation.findOneAndUpdate(
      { connectionCode: CHARGER_MN_CODE, locationId: req.params.locationId },
      Object.keys(updateDoc).length > 0 ? updateDoc : { $set: {} },
      { new: true },
    ).lean();
    if (!updated) throw notFound('OCPI location not found');
    res.json({ location: updated });
  }),
);

ocpiAdminRouter.get(
  '/tariffs',
  asyncHandler(async (_req, res) => {
    const items = await OcpiTariff.find({ connectionCode: CHARGER_MN_CODE }).sort({ tariffId: 1 }).lean();
    res.json({ items });
  }),
);

ocpiAdminRouter.get(
  '/sessions',
  asyncHandler(async (_req, res) => {
    const items = await OcpiSession.find({ connectionCode: CHARGER_MN_CODE })
      .sort({ lastUpdated: -1 })
      .limit(100)
      .lean();
    res.json({ items });
  }),
);

ocpiAdminRouter.get(
  '/cdrs',
  asyncHandler(async (_req, res) => {
    const items = await OcpiCdr.find({ connectionCode: CHARGER_MN_CODE })
      .sort({ startDateTime: -1 })
      .limit(100)
      .lean();
    res.json({ items });
  }),
);

ocpiAdminRouter.get(
  '/commands',
  asyncHandler(async (_req, res) => {
    const items = await OcpiCommand.find({ connectionCode: CHARGER_MN_CODE })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ items });
  }),
);

const startCommandSchema = z.object({
  locationId: z.string().min(1),
  evseUid: z.string().optional(),
  connectorId: z.string().optional(),
  tokenUid: z.string().min(1),
  contractId: z.string().optional(),
  authorizationReference: z.string().optional(),
});

ocpiAdminRouter.post(
  '/commands/start',
  validate(startCommandSchema),
  asyncHandler(async (req, res) => {
    const cmd = await startOcpiSession(req.body);
    res.json({ command: cmd.toJSON() });
  }),
);

const stopCommandSchema = z.object({
  sessionId: z.string().min(1),
});

ocpiAdminRouter.post(
  '/commands/stop',
  validate(stopCommandSchema),
  asyncHandler(async (req, res) => {
    const cmd = await stopOcpiSession(req.body.sessionId);
    res.json({ command: cmd.toJSON() });
  }),
);

const pushTokenSchema = z.object({
  uid: z.string().min(1),
  type: z.enum(['RFID', 'APP_USER', 'AD_HOC_USER', 'OTHER']).optional(),
  contractId: z.string().optional(),
  valid: z.boolean().optional(),
  whitelist: z.enum(['ALWAYS', 'ALLOWED', 'ALLOWED_OFFLINE', 'NEVER']).optional(),
  visualNumber: z.string().optional(),
});

ocpiAdminRouter.post(
  '/tokens',
  validate(pushTokenSchema),
  asyncHandler(async (req, res) => {
    const result = await pushOcpiToken(req.body);
    res.json({ result });
  }),
);

// ---------------------------------------------------------------------------
// OCPI CPO Partners (outgoing stations to external eMSP companies)
// ---------------------------------------------------------------------------

ocpiAdminRouter.get(
  '/cpo/partners',
  asyncHandler(async (_req, res) => {
    const partners = await OcpiConnection.find({ role: 'CPO' }).sort({ createdAt: -1 }).lean();
    const codes = partners.map((p) => p.code);
    const sessionAgg = codes.length > 0
      ? await Transaction.aggregate([
          { $match: { 'ocpiCpo.partnerCode': { $in: codes } } },
          {
            $group: {
              _id: '$ocpiCpo.partnerCode',
              sessions: { $sum: 1 },
              active: { $sum: { $cond: [{ $eq: ['$status', 'Active'] }, 1, 0] } },
              energyWh: { $sum: { $ifNull: ['$energyWh', 0] } },
              revenue: { $sum: { $ifNull: ['$cost', 0] } },
            },
          },
        ])
      : [];
    const statsMap = new Map(sessionAgg.map((s) => [String(s._id), s]));

    res.json({
      publicVersionsUrl: ocpiPublicVersionsUrl(),
      cpoCountryCode: 'MN',
      cpoPartyId: 'EPL',
      partners: partners.map((p) => {
        const st = statsMap.get(p.code);
        return {
          ...p,
          id: String(p._id),
          allowedChargePointIds: (p.allowedChargePointIds ?? []).map((id) => String(id)),
          stats: {
            sessions: st?.sessions ?? 0,
            active: st?.active ?? 0,
            energyKwh: Number(((st?.energyWh ?? 0) / 1000).toFixed(2)),
            revenue: Math.round(st?.revenue ?? 0),
          },
        };
      }),
    });
  }),
);

const createCpoPartnerSchema = z.object({
  name: z.string().trim().min(1),
  code: z.string().trim().min(2).max(40).regex(/^[a-z0-9_-]+$/i, 'Code must be alphanumeric/_/-'),
  emspCountryCode: z.string().trim().length(2).default('MN'),
  emspPartyId: z.string().trim().length(3),
  allowedChargePointIds: z.array(z.string()).optional().default([]),
});

ocpiAdminRouter.post(
  '/cpo/partners',
  requireAdmin,
  validate(createCpoPartnerSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createCpoPartnerSchema>;
    const code = body.code.toLowerCase();
    if (await OcpiConnection.exists({ code })) {
      throw conflict(`Partner code "${code}" already exists`);
    }
    const tokenA = crypto.randomBytes(24).toString('base64url');
    const doc = await OcpiConnection.create({
      code,
      name: body.name,
      role: 'CPO',
      cpoCountryCode: 'MN',
      cpoPartyId: 'EPL',
      emspCountryCode: body.emspCountryCode.toUpperCase(),
      emspPartyId: body.emspPartyId.toUpperCase(),
      versionsUrl: 'pending://handshake',
      allowedChargePointIds: body.allowedChargePointIds,
      tokenA,
      status: 'PENDING',
    });

    res.status(201).json({
      partner: doc.toJSON(),
      tokenA,
      publicVersionsUrl: ocpiPublicVersionsUrl(),
    });
  }),
);

const updateCpoPartnerSchema = z.object({
  name: z.string().trim().min(1).optional(),
  allowedChargePointIds: z.array(z.string()).optional(),
  regenerateTokenA: z.boolean().optional(),
});

ocpiAdminRouter.patch(
  '/cpo/partners/:id',
  requireAdmin,
  validate(updateCpoPartnerSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof updateCpoPartnerSchema>;
    const doc = await OcpiConnection.findOne({ _id: req.params.id, role: 'CPO' });
    if (!doc) throw notFound('OCPI CPO partner not found');

    if (body.name !== undefined) doc.name = body.name;
    if (body.allowedChargePointIds !== undefined) {
      doc.allowedChargePointIds = body.allowedChargePointIds as any;
    }
    let tokenA: string | undefined;
    if (body.regenerateTokenA) {
      tokenA = crypto.randomBytes(24).toString('base64url');
      doc.tokenA = tokenA;
      doc.status = 'PENDING';
    }
    await doc.save();

    res.json({
      partner: doc.toJSON(),
      ...(tokenA ? { tokenA } : {}),
    });
  }),
);

ocpiAdminRouter.delete(
  '/cpo/partners/:id',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const deleted = await OcpiConnection.findOneAndDelete({ _id: req.params.id, role: 'CPO' });
    if (!deleted) throw notFound('OCPI CPO partner not found');
    res.json({ ok: true });
  }),
);
