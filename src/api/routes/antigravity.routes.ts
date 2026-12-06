import { existsSync } from 'node:fs';
import path from 'node:path';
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
