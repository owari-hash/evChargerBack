import { existsSync } from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { badRequest, notFound, unauthorized } from '../../lib/errors';
import { imageUpload, UPLOADS_ROOT, uploadUrl } from '../../lib/uploads';
import { FacebookConfig } from '../../models/FacebookConfig';
import { FacebookInteraction } from '../../models/FacebookInteraction';
import { FacebookPost } from '../../models/FacebookPost';
import {
  buildN8nWorkflowTemplate,
  ensureFacebookConfig,
  generateFacebookPostWithGemini,
  handleFacebookWebhookPayload,
  publishToFacebookPage,
  regeneratePostImage,
  republishToFacebookPage,
  resolvePageAccessToken,
  startFacebookPostGeneration,
  syncAndReplyRecentComments,
  syncFacebookInsights,
  triggerN8nWebhook,
  verifyPublishedFacebookPost,
} from '../../services/facebookMarketing.service';
import { asyncHandler, requireAuth, requireOperator, validate } from '../middleware';

export const facebookRouter = Router();

/**
 * Meta Page Webhook verification (hub.mode=subscribe & hub.verify_token).
 */
facebookRouter.get(
  '/webhook',
  asyncHandler(async (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    const cfg = await ensureFacebookConfig();
    if (mode === 'subscribe' && token && token === cfg.metaVerifyToken) {
      res.status(200).send(String(challenge ?? ''));
      return;
    }
    res.status(403).send('Forbidden');
  }),
);

/**
 * Meta Page Webhook receiver for Feed comments & Messenger messages.
 */
facebookRouter.post(
  '/webhook',
  asyncHandler(async (req, res) => {
    // Respond 200 immediately as required by Meta Webhooks, process in background.
    const payload = req.body as Parameters<typeof handleFacebookWebhookPayload>[0];
    void handleFacebookWebhookPayload(payload).catch(() => undefined);
    res.status(200).send('EVENT_RECEIVED');
  }),
);

/**
 * Endpoint called by n8n's Schedule Trigger or external automation.
 * Authenticated via `x-eplug-secret` matching `FacebookConfig.n8nSecret`.
 */
const n8nAutoPostSchema = z.object({
  topic: z.string().min(1).max(200).default('Eplug хурдан цэнэглэх сүлжээний мэдээлэл'),
  customPrompt: z.string().max(1000).optional(),
  tone: z.enum(['friendly', 'professional', 'promo']).optional(),
  publishImmediately: z.boolean().optional().default(true),
});

facebookRouter.post(
  '/n8n/auto-post',
  validate(n8nAutoPostSchema),
  asyncHandler(async (req, res) => {
    const cfg = await ensureFacebookConfig();
    const headerSecret = req.header('x-eplug-secret')?.trim();
    if (!cfg.n8nSecret || headerSecret !== cfg.n8nSecret) {
      throw unauthorized('Invalid n8n secret');
    }

    const body = req.body as z.infer<typeof n8nAutoPostSchema>;
    let post = await generateFacebookPostWithGemini({
      topic: body.topic,
      customPrompt: body.customPrompt,
      tone: body.tone ?? cfg.defaultTone,
      generateImage: true,
      source: 'N8N',
      createdBy: 'n8n-scheduler',
    });

    if (body.publishImmediately) {
      post = await publishToFacebookPage(String(post._id));
    }

    res.json({ ok: true, post: post.toJSON() });
  }),
);

// Public media endpoint so generated images are reachable via /api/facebook/media/:filename
// even when nginx only proxies /api/* to the backend.
facebookRouter.get('/media/:filename', (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName) {
    res.status(404).end();
    return;
  }
  const filePath = path.join(UPLOADS_ROOT, 'facebook', safeName);
  if (!existsSync(filePath)) {
    res.status(404).end();
    return;
  }
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(filePath);
});

// All console endpoints require Operator+
facebookRouter.use(requireAuth, requireOperator);

facebookRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    const cfg = await ensureFacebookConfig();
    const withSecrets = await FacebookConfig.findById('default')
      .select('+pageAccessToken +geminiApiKey +cloudflareApiToken')
      .lean();

    res.json({
      config: cfg.toJSON(),
      hasPageToken: Boolean(withSecrets?.pageAccessToken?.trim()),
      hasGeminiKey: Boolean(withSecrets?.geminiApiKey?.trim() || env.GEMINI_API_KEY?.trim()),
      hasCloudflareAi: Boolean(
        (withSecrets?.cloudflareAccountId?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim()) &&
          (withSecrets?.cloudflareApiToken?.trim() || env.CLOUDFLARE_API_TOKEN?.trim()),
      ),
    });
  }),
);

const updateConfigSchema = z.object({
  pageId: z.string().trim().max(100).optional(),
  pageName: z.string().trim().max(120).optional(),
  pageAccessToken: z.string().trim().max(1000).optional(),
  geminiApiKey: z.string().trim().max(300).optional(),
  cloudflareAccountId: z.string().trim().max(120).optional(),
  cloudflareApiToken: z.string().trim().max(300).optional(),
  n8nWebhookUrl: z.string().trim().max(500).optional(),
  n8nSecret: z.string().trim().max(120).optional(),
  metaVerifyToken: z.string().trim().max(120).optional(),
  autoPostEnabled: z.boolean().optional(),
  autoReplyComments: z.boolean().optional(),
  autoReplyMessenger: z.boolean().optional(),
  autoPostOnNewStation: z.boolean().optional(),
  scheduleMode: z.enum(['OFF', 'DAILY', 'WEEKLY']).optional(),
  scheduleHour: z.number().int().min(0).max(23).optional(),
  defaultTone: z.string().trim().max(40).optional(),
  brandContext: z.string().trim().max(2000).optional(),
});

facebookRouter.put(
  '/config',
  validate(updateConfigSchema),
  asyncHandler(async (req, res) => {
    const cfg = await ensureFacebookConfig();
    const body = req.body as z.infer<typeof updateConfigSchema>;

    const $set: Record<string, unknown> = {};
    const effectivePageId = body.pageId !== undefined ? body.pageId : cfg.pageId;
    if (body.pageId !== undefined) $set.pageId = body.pageId;
    if (body.pageName !== undefined) $set.pageName = body.pageName;
    if (body.pageAccessToken) {
      $set.pageAccessToken = effectivePageId
        ? await resolvePageAccessToken(effectivePageId, body.pageAccessToken)
        : body.pageAccessToken;
    }
    if (body.geminiApiKey) $set.geminiApiKey = body.geminiApiKey;
    if (body.cloudflareAccountId !== undefined) $set.cloudflareAccountId = body.cloudflareAccountId;
    if (body.cloudflareApiToken) $set.cloudflareApiToken = body.cloudflareApiToken;
    if (body.n8nWebhookUrl !== undefined) $set.n8nWebhookUrl = body.n8nWebhookUrl;
    if (body.n8nSecret) $set.n8nSecret = body.n8nSecret;
    if (body.metaVerifyToken) $set.metaVerifyToken = body.metaVerifyToken;
    if (body.autoPostEnabled !== undefined) $set.autoPostEnabled = body.autoPostEnabled;
    if (body.autoReplyComments !== undefined) $set.autoReplyComments = body.autoReplyComments;
    if (body.autoReplyMessenger !== undefined) $set.autoReplyMessenger = body.autoReplyMessenger;
    if (body.autoPostOnNewStation !== undefined) $set.autoPostOnNewStation = body.autoPostOnNewStation;
    if (body.scheduleMode !== undefined) $set.scheduleMode = body.scheduleMode;
    if (body.scheduleHour !== undefined) $set.scheduleHour = body.scheduleHour;
    if (body.defaultTone !== undefined) $set.defaultTone = body.defaultTone;
    if (body.brandContext !== undefined) $set.brandContext = body.brandContext;

    const updated = await FacebookConfig.findByIdAndUpdate('default', { $set }, { new: true });
    const withSecrets = await FacebookConfig.findById('default')
      .select('+pageAccessToken +geminiApiKey +cloudflareApiToken')
      .lean();

    res.json({
      config: updated?.toJSON(),
      hasPageToken: Boolean(withSecrets?.pageAccessToken?.trim()),
      hasGeminiKey: Boolean(withSecrets?.geminiApiKey?.trim() || env.GEMINI_API_KEY?.trim()),
      hasCloudflareAi: Boolean(
        (withSecrets?.cloudflareAccountId?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim()) &&
          (withSecrets?.cloudflareApiToken?.trim() || env.CLOUDFLARE_API_TOKEN?.trim()),
      ),
    });
  }),
);

facebookRouter.get(
  '/posts',
  asyncHandler(async (_req, res) => {
    const items = await FacebookPost.find().sort({ createdAt: -1 }).limit(50).lean();
    res.json({
      items: items.map((p) => ({ ...p, id: String(p._id) })),
    });
  }),
);

facebookRouter.get(
  '/insights',
  asyncHandler(async (_req, res) => {
    const insights = await syncFacebookInsights();
    res.json(insights);
  }),
);

facebookRouter.get(
  '/interactions',
  asyncHandler(async (_req, res) => {
    const items = await FacebookInteraction.find().sort({ createdAt: -1 }).limit(50).lean();
    res.json({
      items: items.map((i) => ({ ...i, id: String(i._id) })),
    });
  }),
);

facebookRouter.post(
  '/sync-comments',
  asyncHandler(async (_req, res) => {
    const result = await syncAndReplyRecentComments();
    res.json(result);
  }),
);

const generateSchema = z.object({
  topic: z.string().min(1).max(200),
  customPrompt: z.string().max(1000).optional(),
  tone: z.enum(['friendly', 'professional', 'promo']).optional(),
  generateImage: z.boolean().optional().default(true),
});

facebookRouter.post(
  '/generate',
  validate(generateSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof generateSchema>;
    const post = await startFacebookPostGeneration({
      topic: body.topic,
      customPrompt: body.customPrompt,
      tone: body.tone,
      generateImage: body.generateImage,
      createdBy: req.user?.email,
      source: 'ADMIN_GEMINI',
    });
    res.status(202).json({ post: post.toJSON() });
  }),
);

const manualPostSchema = z.object({
  topic: z.string().trim().max(200).optional(),
  caption: z.string().trim().min(1, 'Постын текст оруулна уу').max(5000),
  publishImmediately: z.coerce.boolean().optional().default(false),
});

facebookRouter.post(
  '/posts',
  imageUpload('facebook'),
  asyncHandler(async (req, res) => {
    const parsed = manualPostSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Буруу өгөгдөл');
    }

    const { topic, caption, publishImmediately } = parsed.data;
    const derivedTopic =
      topic && topic.length > 0
        ? topic
        : caption.split(/\r?\n/)[0].slice(0, 80) || 'Гар аргаар нэмсэн пост';

    let post = await FacebookPost.create({
      topic: derivedTopic,
      caption,
      imageFilename: req.file?.filename,
      imageUrl: req.file ? uploadUrl('facebook', req.file.filename) : undefined,
      status: 'DRAFT',
      source: 'ADMIN_MANUAL',
      createdBy: req.user?.email,
    });

    if (publishImmediately) {
      post = await publishToFacebookPage(String(post._id));
    }

    res.status(201).json({ post: post.toJSON() });
  }),
);

facebookRouter.get(
  '/posts/:id',
  asyncHandler(async (req, res) => {
    const post = await FacebookPost.findById(req.params.id);
    if (!post) throw notFound('Facebook post not found');
    res.json({ post: post.toJSON() });
  }),
);

const updatePostSchema = z.object({
  caption: z.string().min(1).max(5000),
});

facebookRouter.patch(
  '/posts/:id',
  validate(updatePostSchema),
  asyncHandler(async (req, res) => {
    const post = await FacebookPost.findByIdAndUpdate(
      req.params.id,
      { $set: { caption: req.body.caption } },
      { new: true },
    );
    if (!post) throw notFound('Facebook post not found');
    res.json({ post: post.toJSON() });
  }),
);

facebookRouter.post(
  '/posts/:id/regenerate-image',
  asyncHandler(async (req, res) => {
    const post = await regeneratePostImage(req.params.id);
    res.json({ post: post.toJSON() });
  }),
);

facebookRouter.post(
  '/posts/:id/publish',
  asyncHandler(async (req, res) => {
    const post = await publishToFacebookPage(req.params.id);
    res.json({ post: post.toJSON() });
  }),
);

facebookRouter.post(
  '/posts/:id/republish',
  asyncHandler(async (req, res) => {
    const result = await republishToFacebookPage(req.params.id);
    res.json({ post: result.post.toJSON(), oldDeleted: result.oldDeleted });
  }),
);

facebookRouter.post(
  '/posts/:id/verify',
  asyncHandler(async (req, res) => {
    const result = await verifyPublishedFacebookPost(req.params.id);
    res.json({ post: result.post.toJSON(), verification: result.verification });
  }),
);

facebookRouter.post(
  '/posts/:id/send-n8n',
  asyncHandler(async (req, res) => {
    const result = await triggerN8nWebhook(req.params.id);
    res.json(result);
  }),
);

facebookRouter.delete(
  '/posts/:id',
  asyncHandler(async (req, res) => {
    const deleted = await FacebookPost.findByIdAndDelete(req.params.id);
    if (!deleted) throw notFound('Facebook post not found');
    res.json({ ok: true });
  }),
);

facebookRouter.get(
  '/n8n-workflow',
  asyncHandler(async (_req, res) => {
    const cfg = await ensureFacebookConfig();
    const workflow = buildN8nWorkflowTemplate(env.PUBLIC_BASE_URL, cfg.n8nSecret || '');
    res.json({ workflow });
  }),
);
