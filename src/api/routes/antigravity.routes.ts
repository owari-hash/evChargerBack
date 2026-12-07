import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { badRequest, notFound } from '../../lib/errors';
import { imageUpload } from '../../lib/uploads';
import {
  AntigravityConfig,
  AntigravityMessage,
  FigmaLibraryAsset,
} from '../../models/AntigravityWorkspace';
import {
  connectFigmaMcp,
  createFacebookPostFromLibraryAsset,
  decideAntigravityApproval,
  ensureAntigravityConfig,
  FIGMA_LIBRARY_DIR,
  getAntigravityServerStatus,
  normalizeFigmaFileKey,
  startAntigravityChat,
} from '../../services/antigravity.service';
import { asyncHandler, requireAuth, requireOperator, validate } from '../middleware';

export const antigravityRouter = Router();

// Public media endpoint so Figma library images are reachable via /api/antigravity/media/:filename
antigravityRouter.get('/media/:filename', (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName) {
    res.status(404).end();
    return;
  }
  const filePath = path.join(FIGMA_LIBRARY_DIR, safeName);
  if (!existsSync(filePath)) {
    res.status(404).end();
    return;
  }
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(filePath);
});

// Public media endpoint so rendered Reel MP4s are playable via /api/antigravity/reel/media/:filename
const REEL_MAKER_URL = (process.env.REEL_MAKER_URL || 'http://127.0.0.1:9001').replace(/\/+$/, '');

antigravityRouter.get('/reel/media/:filename', async (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName || !safeName.endsWith('.mp4')) {
    res.status(404).end();
    return;
  }
  try {
    const upstream = await fetch(`${REEL_MAKER_URL}/api/reels/file/${encodeURIComponent(safeName)}`);
    if (!upstream.ok || !upstream.body) {
      res.status(upstream.status || 404).end();
      return;
    }
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    const len = upstream.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);
    Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
  } catch {
    res.status(502).end();
  }
});

antigravityRouter.use(requireAuth, requireOperator);

antigravityRouter.get(
  '/status',
  asyncHandler(async (_req, res) => {
    const status = await getAntigravityServerStatus();
    res.json(status);
  }),
);

const updateConfigSchema = z.object({
  agyBinaryPath: z.string().trim().min(1).max(200).optional(),
  figmaFileKey: z.string().trim().max(128).optional(),
  figmaMcpUrl: z.string().trim().max(300).optional(),
  figmaToken: z.string().trim().max(300).optional(),
  autoConnectMcp: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
});

antigravityRouter.put(
  '/config',
  validate(updateConfigSchema),
  asyncHandler(async (req, res) => {
    await ensureAntigravityConfig();
    const body = req.body as z.infer<typeof updateConfigSchema>;
    if (body.figmaFileKey !== undefined) {
      body.figmaFileKey = normalizeFigmaFileKey(body.figmaFileKey);
    }
    const updated = await AntigravityConfig.findByIdAndUpdate(
      'default',
      { $set: body },
      { new: true },
    );
    if (body.figmaToken) {
      await connectFigmaMcp(updated?.figmaMcpUrl, body.figmaToken);
    }
    res.json({ config: updated?.toJSON() });
  }),
);

const connectMcpSchema = z.object({
  figmaMcpUrl: z.string().trim().max(300).optional(),
  figmaToken: z.string().trim().max(300).optional(),
});

antigravityRouter.post(
  '/mcp/connect',
  validate(connectMcpSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof connectMcpSchema>;
    const result = await connectFigmaMcp(body.figmaMcpUrl, body.figmaToken);
    res.json(result);
  }),
);

antigravityRouter.get(
  '/messages',
  asyncHandler(async (_req, res) => {
    const items = await AntigravityMessage.find().sort({ createdAt: 1 }).limit(100).lean();
    res.json({
      items: items.map((m) => ({ ...m, id: String(m._id) })),
    });
  }),
);

const chatSchema = z.object({
  message: z.string().trim().min(1, 'Команд эсвэл асуулт бичнэ үү').max(4000),
  figmaFileKey: z.string().trim().max(128).optional(),
});

antigravityRouter.post(
  '/chat',
  validate(chatSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof chatSchema>;
    const result = await startAntigravityChat({
      message: body.message,
      figmaFileKey: body.figmaFileKey,
      createdBy: req.user?.email,
    });
    res.status(202).json(result);
  }),
);

antigravityRouter.delete(
  '/messages',
  asyncHandler(async (_req, res) => {
    await AntigravityMessage.deleteMany({});
    res.json({ ok: true });
  }),
);

const decisionSchema = z.object({
  approve: z.boolean(),
});

antigravityRouter.post(
  '/messages/:id/decision',
  validate(decisionSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof decisionSchema>;
    const message = await decideAntigravityApproval({
      messageId: req.params.id,
      approve: body.approve,
      createdBy: req.user?.email,
    });
    res.json({ message });
  }),
);

antigravityRouter.get(
  '/library',
  asyncHandler(async (_req, res) => {
    const items = await FigmaLibraryAsset.find().sort({ createdAt: -1 }).limit(100).lean();
    res.json({
      items: items.map((a) => ({ ...a, id: String(a._id) })),
    });
  }),
);

const uploadSchema = z.object({
  title: z.string().trim().max(200).optional(),
  figmaFileKey: z.string().trim().max(128).optional(),
  figmaNodeId: z.string().trim().max(64).optional(),
  figmaUrl: z.string().trim().max(500).optional(),
});

antigravityRouter.post(
  '/library/upload',
  imageUpload('figma-library'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw badRequest('Зургийн файл сонгоно уу');
    }
    const parsed = uploadSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Буруу өгөгдөл');
    }

    const title =
      parsed.data.title?.trim() ||
      path.parse(req.file.originalname).name ||
      'Figma Poster';

    const asset = await FigmaLibraryAsset.create({
      title,
      figmaFileKey: parsed.data.figmaFileKey || undefined,
      figmaNodeId: parsed.data.figmaNodeId || undefined,
      figmaUrl: parsed.data.figmaUrl || undefined,
      filename: req.file.filename,
      imageUrl: `${env.PUBLIC_BASE_URL}/api/antigravity/media/${encodeURIComponent(req.file.filename)}`,
      source: parsed.data.figmaUrl ? 'FIGMA_EXPORT' : 'UPLOAD',
      createdBy: req.user?.email,
    });

    res.status(201).json({ asset: asset.toJSON() });
  }),
);

const toFacebookSchema = z.object({
  topic: z.string().trim().max(200).optional(),
  caption: z.string().trim().min(1, 'Постын текст оруулна уу').max(5000),
  publishImmediately: z.coerce.boolean().optional().default(false),
});

antigravityRouter.post(
  '/library/:id/to-facebook',
  validate(toFacebookSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof toFacebookSchema>;
    const post = await createFacebookPostFromLibraryAsset({
      assetId: req.params.id,
      topic: body.topic,
      caption: body.caption,
      publishImmediately: body.publishImmediately,
      createdBy: req.user?.email,
    });
    res.status(201).json({ post: post.toJSON() });
  }),
);

antigravityRouter.delete(
  '/library/:id',
  asyncHandler(async (req, res) => {
    const deleted = await FigmaLibraryAsset.findByIdAndDelete(req.params.id);
    if (!deleted) throw notFound('Figma library asset not found');
    res.json({ ok: true });
  }),
);

// --- Reel Maker (port 9001) ---
function checkReelMcpConfigured(): boolean {
  const p = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
  if (!existsSync(p)) return false;
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers?.['reel-maker']);
  } catch {
    return false;
  }
}

antigravityRouter.get(
  '/reel/status',
  asyncHandler(async (_req, res) => {
    const mcpConfigured = checkReelMcpConfigured();
    try {
      const [healthRes, listRes] = await Promise.all([
        fetch(`${REEL_MAKER_URL}/health`, { signal: AbortSignal.timeout(3000) }),
        fetch(`${REEL_MAKER_URL}/api/reels`, { signal: AbortSignal.timeout(3000) }),
      ]);
      const health = healthRes.ok ? ((await healthRes.json()) as { ok?: boolean; port?: number }) : null;
      const list = listRes.ok
        ? ((await listRes.json()) as { compositions?: string[]; renderedFiles?: unknown[] })
        : null;
      res.json({
        online: Boolean(health?.ok),
        port: health?.port || 9001,
        mcpConfigured,
        compositions: list?.compositions || [],
        renderedFiles: list?.renderedFiles || [],
      });
    } catch {
      res.json({
        online: false,
        port: 9001,
        mcpConfigured,
        compositions: [],
        renderedFiles: [],
      });
    }
  }),
);

antigravityRouter.post(
  '/reel/connect',
  asyncHandler(async (_req, res) => {
    const p = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json');
    const dir = path.dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    let parsed: Record<string, unknown> = {};
    if (existsSync(p)) {
      try {
        parsed = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    const mcpServers =
      parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? (parsed.mcpServers as Record<string, unknown>)
        : {};
    mcpServers['reel-maker'] = { serverUrl: `${REEL_MAKER_URL}/mcp` };
    parsed.mcpServers = mcpServers;
    writeFileSync(p, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    res.json({ connected: true, serverUrl: `${REEL_MAKER_URL}/mcp` });
  }),
);

antigravityRouter.post(
  '/reel/sfx',
  asyncHandler(async (_req, res) => {
    const upstream = await fetch(`${REEL_MAKER_URL}/api/reels/sfx`, {
      method: 'POST',
      signal: AbortSignal.timeout(60000),
    });
    const data = await upstream.json();
    res.status(upstream.status).json(data);
  }),
);

const renderReelSchema = z.object({
  compositionId: z.string().trim().min(1).max(100).default('EplugReel'),
  outputFile: z.string().trim().min(1).max(120).default('eplug-reel.mp4'),
});

antigravityRouter.post(
  '/reel/render',
  validate(renderReelSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof renderReelSchema>;
    const upstream = await fetch(`${REEL_MAKER_URL}/api/reels/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180000),
    });
    const data = await upstream.json();
    res.status(upstream.status).json(data);
  }),
);
