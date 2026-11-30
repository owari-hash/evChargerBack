import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { notFound, unauthorized } from '../../lib/errors';
import { FacebookConfig } from '../../models/FacebookConfig';
import { FacebookPost } from '../../models/FacebookPost';
import {
  buildN8nWorkflowTemplate,
  ensureFacebookConfig,
  generateFacebookPostWithGemini,
  publishToFacebookPage,
  regeneratePostImage,
  resolvePageAccessToken,
  triggerN8nWebhook,
} from '../../services/facebookMarketing.service';
import { asyncHandler, requireAuth, requireOperator, validate } from '../middleware';

export const facebookRouter = Router();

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

// All console endpoints require Operator+
facebookRouter.use(requireAuth, requireOperator);

facebookRouter.get(
  '/config',
  asyncHandler(async (_req, res) => {
    const cfg = await ensureFacebookConfig();
    const withSecrets = await FacebookConfig.findById('default')
      .select('+pageAccessToken +geminiApiKey')
      .lean();

    res.json({
      config: cfg.toJSON(),
      hasPageToken: Boolean(withSecrets?.pageAccessToken?.trim()),
      hasGeminiKey: Boolean(withSecrets?.geminiApiKey?.trim() || env.GEMINI_API_KEY?.trim()),
    });
  }),
);

const updateConfigSchema = z.object({
  pageId: z.string().trim().max(100).optional(),
  pageName: z.string().trim().max(120).optional(),
  pageAccessToken: z.string().trim().max(1000).optional(),
  geminiApiKey: z.string().trim().max(300).optional(),
  n8nWebhookUrl: z.string().trim().max(500).optional(),
  n8nSecret: z.string().trim().max(120).optional(),
  autoPostEnabled: z.boolean().optional(),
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
    if (body.n8nWebhookUrl !== undefined) $set.n8nWebhookUrl = body.n8nWebhookUrl;
    if (body.n8nSecret) $set.n8nSecret = body.n8nSecret;
    if (body.autoPostEnabled !== undefined) $set.autoPostEnabled = body.autoPostEnabled;
    if (body.scheduleMode !== undefined) $set.scheduleMode = body.scheduleMode;
    if (body.scheduleHour !== undefined) $set.scheduleHour = body.scheduleHour;
    if (body.defaultTone !== undefined) $set.defaultTone = body.defaultTone;
    if (body.brandContext !== undefined) $set.brandContext = body.brandContext;

    const updated = await FacebookConfig.findByIdAndUpdate('default', { $set }, { new: true });
    const withSecrets = await FacebookConfig.findById('default')
      .select('+pageAccessToken +geminiApiKey')
      .lean();

    res.json({
      config: updated?.toJSON(),
      hasPageToken: Boolean(withSecrets?.pageAccessToken?.trim()),
      hasGeminiKey: Boolean(withSecrets?.geminiApiKey?.trim() || env.GEMINI_API_KEY?.trim()),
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
    const post = await generateFacebookPostWithGemini({
      topic: body.topic,
      customPrompt: body.customPrompt,
      tone: body.tone,
      generateImage: body.generateImage,
      createdBy: req.user?.email,
      source: 'ADMIN_GEMINI',
    });
    res.status(201).json({ post: post.toJSON() });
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
