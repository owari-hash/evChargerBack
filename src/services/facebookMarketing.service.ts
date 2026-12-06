import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { badRequest, notFound } from '../lib/errors';
import { UPLOADS_ROOT } from '../lib/uploads';
import { ChargePoint } from '../models/ChargePoint';
import { FacebookConfig, type FacebookConfigDoc } from '../models/FacebookConfig';
import { FacebookPost, type FacebookPostDoc } from '../models/FacebookPost';
import { FacebookInteraction } from '../models/FacebookInteraction';
import { connectionManager } from '../ocpp/manager';

const FACEBOOK_UPLOADS_DIR = path.join(UPLOADS_ROOT, 'facebook');
const GRAPH_API_VERSION = 'v21.0';
const TEXT_MODELS = [
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
] as const;
const IMAGE_MODELS = [
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-lite-image',
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
] as const;

function isTransientGeminiError(err: unknown): boolean {
  const anyErr = err as { status?: number; statusCode?: number; message?: string };
  const code = anyErr?.status ?? anyErr?.statusCode;
  if (code === 503 || code === 429 || code === 500) return true;
  const msg = String(anyErr?.message ?? '');
  return /high demand|unavailable|503|429|rate limit|overloaded/i.test(msg);
}

async function createWithFallback(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ai: any,
  models: readonly string[],
  params: Record<string, unknown>,
) {
  let lastErr: unknown;
  for (const model of models) {
    try {
      return await Promise.race([
        ai.interactions.create({ ...params, model }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Model ${model} timed out after 25s`)), 25_000),
        ),
      ]);
    } catch (err) {
      lastErr = err;
      logger.warn({ model, err: err instanceof Error ? err.message : String(err) }, 'Gemini model attempt failed');
      if (!isTransientGeminiError(err) && !(err instanceof Error && err.message.includes('timed out'))) {
        throw err;
      }
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw badRequest(`Gemini AI түр ачаалалтай байна, дахин оролдоно уу. (${msg.slice(0, 120)})`);
}

function ensureUploadDir() {
  if (!existsSync(FACEBOOK_UPLOADS_DIR)) {
    mkdirSync(FACEBOOK_UPLOADS_DIR, { recursive: true });
  }
}

export async function ensureFacebookConfig(): Promise<FacebookConfigDoc> {
  let doc = await FacebookConfig.findById('default');
  if (!doc) {
    doc = await FacebookConfig.create({
      _id: 'default',
      n8nSecret: randomBytes(16).toString('hex'),
      metaVerifyToken: randomBytes(12).toString('hex'),
    });
  } else {
    let dirty = false;
    if (!doc.n8nSecret) {
      doc.n8nSecret = randomBytes(16).toString('hex');
      dirty = true;
    }
    if (!doc.metaVerifyToken) {
      doc.metaVerifyToken = randomBytes(12).toString('hex');
      dirty = true;
    }
    if (dirty) await doc.save();
  }
  return doc;
}

async function resolveGeminiKey(): Promise<string> {
  const doc = await FacebookConfig.findById('default').select('+geminiApiKey').lean();
  const key = doc?.geminiApiKey?.trim() || env.GEMINI_API_KEY?.trim() || '';
  if (!key) {
    throw badRequest('GEMINI_API_KEY тохируулаагүй байна. Facebook тохиргоо эсвэл .env дээр оруулна уу.');
  }
  return key;
}

async function resolveCloudflareCredentials(): Promise<{ accountId: string; apiToken: string } | null> {
  const doc = await FacebookConfig.findById('default').select('+cloudflareApiToken').lean();
  const accountId = doc?.cloudflareAccountId?.trim() || env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const apiToken = doc?.cloudflareApiToken?.trim() || env.CLOUDFLARE_API_TOKEN?.trim() || '';
  if (!accountId || !apiToken) return null;
  return { accountId, apiToken };
}

async function generateImageWithCloudflare(
  prompt: string,
  accountId: string,
  apiToken: string,
): Promise<{ data: string; mimeType: string }> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt, steps: 4 }),
      signal: AbortSignal.timeout(25_000),
    },
  );

  const payload = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: { image?: string };
    errors?: Array<{ message?: string }>;
  };

  if (!res.ok || !payload.success || !payload.result?.image) {
    const errMsg = payload.errors?.[0]?.message || `HTTP ${res.status}`;
    throw badRequest(`Cloudflare Workers AI зураг үүсгэж чадсангүй: ${errMsg}`);
  }

  return { data: payload.result.image, mimeType: 'image/jpeg' };
}

async function generateMarketingImage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  aiBeta: any,
  prompt: string,
): Promise<{ url: string; filename: string } | null> {
  const cf = await resolveCloudflareCredentials();
  if (cf) {
    try {
      const img = await generateImageWithCloudflare(prompt, cf.accountId, cf.apiToken);
      return saveBase64Image(img.data, img.mimeType);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Cloudflare Workers AI image generation failed; falling back to Gemini',
      );
    }
  }

  const imgInteraction = await createWithFallback(aiBeta, IMAGE_MODELS, {
    response_modalities: ['image'],
    input: prompt,
    store: false,
  });

  const img = extractImageFromInteraction(imgInteraction);
  if (!img) return null;
  return saveBase64Image(img.data, img.mimeType);
}

async function loadNetworkContext(): Promise<string> {
  const [totalStations, sampleStations] = await Promise.all([
    ChargePoint.countDocuments({ showOnKiosk: { $ne: false } }),
    ChargePoint.find({ showOnKiosk: { $ne: false } })
      .select('cpId name address tariffPerKwh tariffZones')
      .limit(8)
      .lean(),
  ]);

  const onlineCount = connectionManager.size;
  const stationNames = sampleStations
    .map((s) => `${s.name || s.cpId}${s.address ? ` (${s.address})` : ''}`)
    .join(', ');

  return [
    `Нийт станцын тоо: ${totalStations}`,
    `Одоо онлайн байгаа станц: ${onlineCount}`,
    stationNames ? `Станцуудын жишээ: ${stationNames}` : '',
    'Вэбсайт: https://eplug.mn',
  ]
    .filter(Boolean)
    .join('\n');
}

function saveBase64Image(base64Data: string, mimeType = 'image/png'): { filename: string; url: string } {
  ensureUploadDir();
  const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? '.jpg' : mimeType.includes('webp') ? '.webp' : '.png';
  const filename = `${Date.now()}-${randomBytes(6).toString('hex')}${ext}`;
  const fullPath = path.join(FACEBOOK_UPLOADS_DIR, filename);
  writeFileSync(fullPath, Buffer.from(base64Data, 'base64'));
  return {
    filename,
    url: `${env.PUBLIC_BASE_URL}${env.API_BASE_PATH}/facebook/media/${filename}`,
  };
}

function extractImageFromInteraction(interaction: unknown): { data: string; mimeType: string } | null {
  const anyInt = interaction as {
    output_image?: { data?: string; mime_type?: string } | null;
    steps?: Array<{
      type?: string;
      content?: Array<{ type?: string; data?: string; mime_type?: string }>;
    }>;
  };

  if (anyInt?.output_image?.data) {
    return {
      data: anyInt.output_image.data,
      mimeType: anyInt.output_image.mime_type || 'image/png',
    };
  }

  for (const step of anyInt?.steps ?? []) {
    if (step.type === 'model_output') {
      for (const c of step.content ?? []) {
        if (c.type === 'image' && c.data) {
          return { data: c.data, mimeType: c.mime_type || 'image/png' };
        }
      }
    }
  }

  return null;
}

async function generateCaptionAndOptionalImage(params: {
  topic: string;
  customPrompt?: string;
  tone?: string;
  generateImage?: boolean;
}): Promise<{
  caption: string;
  imagePrompt: string;
  imageUrl?: string;
  imageFilename?: string;
  imageError?: string;
}> {
  const apiKey = await resolveGeminiKey();
  const cfg = await ensureFacebookConfig();
  const networkContext = await loadNetworkContext();

  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const aiBeta = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });

  const toneText =
    params.tone === 'professional'
      ? 'мэргэжлийн, итгэл төрүүлэхүйц'
      : params.tone === 'promo'
      ? 'урамшуулал, уриалга шингэсэн анхаарал татахуйц'
      : 'найрсаг, цэвэрхэн, орчин үеийн';

  const textPrompt = `Чи Eplug (https://eplug.mn) цахилгаан машины цэнэглэх сүлжээний сошиал медиа маркетер байна.
Брэндийн мэдээлэл: ${cfg.brandContext}
Бодит сүлжээний мэдээлэл:
${networkContext}

Сэдэв: ${params.topic}
${params.customPrompt ? `Нэмэлт заавар: ${params.customPrompt}` : ''}
Өнгө аяс: ${toneText}

Дараах JSON форматаар ЗӨВХӨН цэвэр JSON буцаа (markdown код блок битгий тавь):
{
  "caption": "Монгол хэл дээрх сонирхолтой, зөв найруулгатай Facebook пост текст (2-4 богино догол мөр, товч emoji, төгсгөлд нь #Eplug #ЦахилгаанМашин #EV #Улаанбаатар зэрэг 3-5 hashtag болон eplug.mn холбоос)",
  "imagePrompt": "Detailed English prompt for a sleek, photorealistic, high-contrast promotional visual of a modern electric vehicle fast charging at an Eplug emerald-green and dark-slate station in Ulaanbaatar, no text overlay, 16:9 commercial photography"
}`;

  const textInteraction = await createWithFallback(ai, TEXT_MODELS, {
    input: textPrompt,
    store: false,
  });

  const rawText = (textInteraction.output_text ?? '').trim();
  const cleanedJson = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  let caption = rawText;
  let imagePrompt = `Photorealistic commercial photograph of a modern electric SUV charging at a sleek emerald-green and dark-slate EV fast charging station at dusk in Ulaanbaatar, glowing LED indicators, clean minimalist composition, no text.`;

  try {
    const parsed = JSON.parse(cleanedJson) as { caption?: string; imagePrompt?: string };
    if (parsed.caption) caption = parsed.caption.trim();
    if (parsed.imagePrompt) imagePrompt = parsed.imagePrompt.trim();
  } catch {
    // Keep rawText as caption
  }

  let imageUrl: string | undefined;
  let imageFilename: string | undefined;
  let imageError: string | undefined;

  if (params.generateImage !== false) {
    try {
      const saved = await generateMarketingImage(aiBeta, imagePrompt);
      if (saved) {
        imageUrl = saved.url;
        imageFilename = saved.filename;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err: msg }, 'Image generation failed; keeping text draft');
      imageError = /limit:\s*0|free tier|429/i.test(msg)
        ? 'Зураг үүсгэж чадсангүй: Gemini Free Tier дээр зураг үүсгэх эрх (0/day) хязгаартай байна. Тохиргоо хэсэгт Cloudflare Workers AI эсвэл Gemini Billing холбоно уу.'
        : `Зураг үүсгэж чадсангүй: ${msg.slice(0, 140)}`;
    }
  }

  return { caption, imagePrompt, imageUrl, imageFilename, imageError };
}

export async function startFacebookPostGeneration(params: {
  topic: string;
  customPrompt?: string;
  tone?: string;
  generateImage?: boolean;
  createdBy?: string;
  source?: 'ADMIN_GEMINI' | 'N8N';
}): Promise<FacebookPostDoc> {
  // Validate Gemini key upfront before returning 202
  await resolveGeminiKey();

  const post = await FacebookPost.create({
    topic: params.topic,
    prompt: params.customPrompt,
    caption: 'Gemini AI бэлдэж байна...',
    status: 'GENERATING',
    source: params.source ?? 'ADMIN_GEMINI',
    createdBy: params.createdBy,
  });

  void (async () => {
    try {
      const result = await generateCaptionAndOptionalImage(params);

      await FacebookPost.findByIdAndUpdate(post._id, {
        $set: {
          caption: result.caption,
          imagePrompt: result.imagePrompt,
          imageUrl: result.imageUrl,
          imageFilename: result.imageFilename,
          error: result.imageError,
          status: 'DRAFT',
        },
      });
    } catch (err) {
      await FacebookPost.findByIdAndUpdate(post._id, {
        $set: {
          status: 'FAILED',
          error: err instanceof Error ? err.message : String(err),
        },
      }).catch(() => undefined);
    }
  })();

  return post;
}

export async function generateFacebookPostWithGemini(params: {
  topic: string;
  customPrompt?: string;
  tone?: string;
  generateImage?: boolean;
  createdBy?: string;
  source?: 'ADMIN_GEMINI' | 'N8N';
}): Promise<FacebookPostDoc> {
  const result = await generateCaptionAndOptionalImage(params);

  const post = await FacebookPost.create({
    topic: params.topic,
    prompt: params.customPrompt,
    caption: result.caption,
    imagePrompt: result.imagePrompt,
    imageUrl: result.imageUrl,
    imageFilename: result.imageFilename,
    error: result.imageError,
    status: 'DRAFT',
    source: params.source ?? 'ADMIN_GEMINI',
    createdBy: params.createdBy,
  });

  return post;
}

export async function regeneratePostImage(postId: string): Promise<FacebookPostDoc> {
  const post = await FacebookPost.findById(postId);
  if (!post) throw notFound('Facebook post not found');

  const apiKey = await resolveGeminiKey();
  const { GoogleGenAI } = await import('@google/genai');
  const aiBeta = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });

  const prompt =
    post.imagePrompt ||
    `Photorealistic commercial photograph of a modern electric car fast charging at a sleek emerald-green Eplug charging station, clean modern lighting, no text.`;

  const saved = await generateMarketingImage(aiBeta, prompt);
  if (!saved) {
    throw badRequest('AI зураг үүсгэж чадсангүй');
  }

  post.imageUrl = saved.url;
  post.imageFilename = saved.filename;
  post.error = undefined;
  await post.save();
  return post;
}

/**
 * If an operator pastes a User Access Token instead of a Page Access Token,
 * exchange/resolve it via `/{pageId}?fields=access_token` so we store the
 * actual Page Access Token. Falls back to the original token if already a Page token.
 */
export async function resolvePageAccessToken(pageId: string, token: string): Promise<string> {
  const cleanId = pageId.trim();
  const cleanToken = token.trim();
  if (!cleanId || !cleanToken) return cleanToken;

  try {
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(cleanId)}?fields=access_token&access_token=${encodeURIComponent(cleanToken)}`,
    );
    if (!res.ok) return cleanToken;
    const data = (await res.json().catch(() => ({}))) as { access_token?: string };
    return data.access_token?.trim() || cleanToken;
  } catch {
    return cleanToken;
  }
}

export async function verifyPostOnGraphApi(
  fbPostId: string,
  pageAccessToken: string,
  pageId?: string,
): Promise<{
  ok: boolean;
  isPublished?: boolean;
  isHidden?: boolean;
  privacyValue?: string;
  inPageFeed?: boolean;
  permalinkUrl?: string;
  error?: string;
}> {
  try {
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(fbPostId)}?fields=id,is_published,is_hidden,privacy,permalink_url&access_token=${encodeURIComponent(pageAccessToken)}`,
    );
    const data = (await res.json().catch(() => ({}))) as {
      id?: string;
      is_published?: boolean;
      is_hidden?: boolean;
      privacy?: { value?: string };
      permalink_url?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      return { ok: false, error: data.error?.message || `Graph API HTTP ${res.status}` };
    }

    let inPageFeed: boolean | undefined;
    if (pageId) {
      try {
        const feedRes = await fetch(
          `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(pageId)}/feed?fields=id,is_published,is_hidden&limit=15&access_token=${encodeURIComponent(pageAccessToken)}`,
        );
        if (feedRes.ok) {
          const feedData = (await feedRes.json().catch(() => ({}))) as {
            data?: Array<{ id?: string }>;
          };
          inPageFeed = Boolean(feedData.data?.some((item) => item.id === fbPostId));
        }
      } catch {
        // Non-fatal: feed check is best-effort
      }
    }

    return {
      ok: true,
      isPublished: data.is_published,
      isHidden: data.is_hidden,
      privacyValue: data.privacy?.value,
      inPageFeed,
      permalinkUrl: data.permalink_url,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function verifyPublishedFacebookPost(postId: string): Promise<{
  post: FacebookPostDoc;
  verification: Awaited<ReturnType<typeof verifyPostOnGraphApi>>;
}> {
  const post = await FacebookPost.findById(postId);
  if (!post) throw notFound('Facebook post not found');
  if (!post.fbPostId) throw badRequest('Энэ пост Facebook дээр нийтлэгдээгүй байна.');

  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken');
  if (!cfg?.pageAccessToken) throw badRequest('Page Access Token тохируулаагүй байна.');

  const verification = await verifyPostOnGraphApi(post.fbPostId, cfg.pageAccessToken, cfg.pageId);
  if (verification.permalinkUrl) post.fbPermalink = verification.permalinkUrl;
  if (verification.isPublished !== undefined) post.fbIsPublished = verification.isPublished;
  if (verification.isHidden !== undefined) post.fbIsHidden = verification.isHidden;
  post.fbVerifiedAt = new Date();
  await post.save();

  return { post, verification };
}

export async function republishToFacebookPage(postId: string): Promise<{
  post: FacebookPostDoc;
  oldDeleted: boolean;
}> {
  const post = await FacebookPost.findById(postId);
  if (!post) throw notFound('Facebook post not found');

  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken');
  if (!cfg?.pageId || !cfg.pageAccessToken) {
    throw badRequest('Facebook Page ID болон Page Access Token тохируулаагүй байна.');
  }

  let oldDeleted = false;
  if (post.fbPostId) {
    try {
      const delRes = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(post.fbPostId)}?access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
        { method: 'DELETE' },
      );
      oldDeleted = delRes.ok;
      if (!delRes.ok) {
        const body = await delRes.text().catch(() => '');
        logger.warn({ postId, oldFbPostId: post.fbPostId, status: delRes.status, body }, 'Could not delete old Facebook post before republishing');
      }
    } catch (err) {
      logger.warn({ postId, oldFbPostId: post.fbPostId, err: err instanceof Error ? err.message : String(err) }, 'Error deleting old Facebook post before republishing');
    }
  }

  const republished = await publishToFacebookPage(postId);
  return { post: republished, oldDeleted };
}

export async function publishToFacebookPage(postId: string): Promise<FacebookPostDoc> {
  const post = await FacebookPost.findById(postId);
  if (!post) throw notFound('Facebook post not found');

  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken');
  if (!cfg?.pageId || !cfg.pageAccessToken) {
    throw badRequest('Facebook Page ID болон Page Access Token тохируулаагүй байна.');
  }

  try {
    let res: Response;

    if (post.imageFilename && existsSync(path.join(FACEBOOK_UPLOADS_DIR, post.imageFilename))) {
      const imgBuffer = readFileSync(path.join(FACEBOOK_UPLOADS_DIR, post.imageFilename));
      const ext = path.extname(post.imageFilename).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      const form = new FormData();
      form.append('source', new Blob([imgBuffer], { type: mime }), post.imageFilename);
      form.append('caption', post.caption);
      form.append('published', 'true');

      res = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(cfg.pageId)}/photos?access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
        { method: 'POST', body: form },
      );
    } else {
      res = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(cfg.pageId)}/feed?access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: post.caption }),
        },
      );
    }

    const body = (await res.json().catch(() => ({}))) as {
      id?: string;
      post_id?: string;
      error?: { message?: string };
    };

    if (!res.ok) {
      const msg = body.error?.message || `Facebook Graph API алдаа (${res.status})`;
      post.status = 'FAILED';
      post.error = msg;
      await post.save();
      throw badRequest(msg);
    }

    const fbId = body.post_id || body.id || '';
    post.status = 'PUBLISHED';
    post.fbPostId = fbId;
    post.fbPermalink = fbId ? `https://www.facebook.com/${fbId}` : undefined;
    post.publishedAt = new Date();
    post.error = undefined;

    if (fbId) {
      const verification = await verifyPostOnGraphApi(fbId, cfg.pageAccessToken, cfg.pageId);
      if (verification.permalinkUrl) {
        post.fbPermalink = verification.permalinkUrl;
      }
      if (verification.isPublished !== undefined) {
        post.fbIsPublished = verification.isPublished;
      }
      if (verification.isHidden !== undefined) {
        post.fbIsHidden = verification.isHidden;
      }
      post.fbVerifiedAt = new Date();
      logger.info(
        {
          postId: String(post._id),
          fbPostId: fbId,
          isPublished: verification.isPublished,
          isHidden: verification.isHidden,
          privacyValue: verification.privacyValue,
          inPageFeed: verification.inPageFeed,
          permalinkUrl: post.fbPermalink,
          verifyError: verification.error,
        },
        'Facebook post published and checked via Graph API',
      );
    }

    await post.save();

    cfg.lastPublishedAt = new Date();
    await cfg.save();

    return post;
  } catch (err) {
    if (post.status !== 'FAILED') {
      post.status = 'FAILED';
      post.error = err instanceof Error ? err.message : String(err);
      await post.save();
    }
    throw err;
  }
}

export async function triggerN8nWebhook(postId: string): Promise<{ ok: boolean; status: number }> {
  const post = await FacebookPost.findById(postId);
  if (!post) throw notFound('Facebook post not found');

  const cfg = await ensureFacebookConfig();
  if (!cfg.n8nWebhookUrl) {
    throw badRequest('n8n Webhook URL тохируулаагүй байна.');
  }

  const res = await fetch(cfg.n8nWebhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cfg.n8nSecret ? { 'x-eplug-secret': cfg.n8nSecret } : {}),
    },
    body: JSON.stringify({
      event: 'eplug.facebook.post',
      postId: String(post._id),
      topic: post.topic,
      caption: post.caption,
      imageUrl: post.imageUrl,
      status: post.status,
      createdAt: post.createdAt,
    }),
  });

  if (!res.ok) {
    throw badRequest(`n8n webhook алдаа буцаалаа (${res.status})`);
  }

  return { ok: true, status: res.status };
}

export function buildN8nWorkflowTemplate(apiBaseUrl: string, n8nSecret: string) {
  const cleanBase = apiBaseUrl.replace(/\/+$/, '');
  return {
    name: 'Eplug — Gemini AI Auto Facebook Post',
    nodes: [
      {
        parameters: {
          rule: {
            interval: [{ field: 'days', daysInterval: 1, triggerAtHour: 10 }],
          },
        },
        name: 'Daily Schedule (10:00)',
        type: 'n8n-nodes-base.scheduleTrigger',
        typeVersion: 1.2,
        position: [260, 300],
      },
      {
        parameters: {
          method: 'POST',
          url: `${cleanBase}/api/facebook/n8n/auto-post`,
          sendHeaders: true,
          headerParameters: {
            parameters: [
              { name: 'x-eplug-secret', value: n8nSecret },
              { name: 'Content-Type', value: 'application/json' },
            ],
          },
          sendBody: true,
          specifyBody: 'json',
          jsonBody: JSON.stringify(
            {
              topic: 'Цахилгаан машин цэнэглэх зөвлөгөө ба Eplug сүлжээний мэдээлэл',
              tone: 'friendly',
              publishImmediately: true,
            },
            null,
            2,
          ),
        },
        name: 'Eplug Gemini AI + Facebook Publish',
        type: 'n8n-nodes-base.httpRequest',
        typeVersion: 4.2,
        position: [540, 300],
      },
    ],
    connections: {
      'Daily Schedule (10:00)': {
        main: [[{ node: 'Eplug Gemini AI + Facebook Publish', type: 'main', index: 0 }]],
      },
    },
    active: false,
    settings: { executionOrder: 'v1' },
  };
}

const AUTO_TOPICS = [
  'Шөнийн хямдралтай цэнэглэлтийн тариф (00:00–06:00)',
  'Eplug 120kW+ хурдан цэнэглэгчийн давуу тал ба байршил',
  'Цахилгаан машины батерейг зөв арчлах 3 зөвлөгөө',
  'QPay болон Toki ашиглан хялбар цэнэглэх заавар',
  'Өвлийн улиралд цахилгаан машин цэнэглэхэд анхаарах зүйлс',
];

let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;

function mnDateParts(now = new Date()) {
  const mn = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return {
    dateKey: mn.toISOString().slice(0, 10),
    hour: mn.getUTCHours(),
  };
}

export function startFacebookAutoPostScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(async () => {
    if (schedulerRunning) return;
    schedulerRunning = true;
    try {
      const cfg = await FacebookConfig.findById('default').select('+pageAccessToken +geminiApiKey');
      if (!cfg || !cfg.autoPostEnabled || cfg.scheduleMode === 'OFF') return;
      if (!cfg.pageId || !cfg.pageAccessToken) return;
      if (!cfg.geminiApiKey && !env.GEMINI_API_KEY) return;

      const now = new Date();
      const { dateKey, hour } = mnDateParts(now);
      if (hour !== (cfg.scheduleHour ?? 10)) return;

      if (cfg.lastPublishedAt) {
        const lastKey = mnDateParts(cfg.lastPublishedAt).dateKey;
        if (lastKey === dateKey) return;
        if (cfg.scheduleMode === 'WEEKLY') {
          const diffDays = (now.getTime() - cfg.lastPublishedAt.getTime()) / (1000 * 60 * 60 * 24);
          if (diffDays < 6.5) return;
        }
      }

      const dayIndex = Math.floor(now.getTime() / (1000 * 60 * 60 * 24)) % AUTO_TOPICS.length;
      const topic = AUTO_TOPICS[dayIndex]!;

      logger.info({ topic, scheduleMode: cfg.scheduleMode }, 'running built-in Facebook AI auto-post');
      const draft = await generateFacebookPostWithGemini({
        topic,
        tone: cfg.defaultTone || 'friendly',
        generateImage: true,
        source: 'ADMIN_GEMINI',
        createdBy: 'auto-scheduler',
      });
      await publishToFacebookPage(String(draft._id));
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : err }, 'Facebook auto-post tick failed');
    } finally {
      schedulerRunning = false;
    }
  }, 60_000);
  schedulerTimer.unref();
}

// ---------------------------------------------------------------------------
// AI Comment Auto-Reply, Messenger Bot, Insights & New Station Event Post
// ---------------------------------------------------------------------------

export async function generateAiSupportReply(
  channel: 'COMMENT' | 'MESSENGER',
  incomingText: string,
  senderName?: string,
): Promise<string> {
  const apiKey = await resolveGeminiKey();
  const cfg = await ensureFacebookConfig();
  const networkContext = await loadNetworkContext();

  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey });

  const prompt = `Чи Eplug (https://eplug.mn) цахилгаан машины цэнэглэх сүлжээний найрсаг хэрэглэгчийн туслах байна.
Брэндийн мэдээлэл: ${cfg.brandContext}
Бодит сүлжээний мэдээлэл:
${networkContext}

Суваг: ${channel === 'COMMENT' ? 'Facebook постын сэтгэгдэл (богино, тодорхой 1-2 өгүүлбэрээр хариул)' : 'Facebook Messenger чат (тодорхой, найрсаг 2-4 өгүүлбэрээр хариул)'}
${senderName ? `Хэрэглэгч: ${senderName}` : ''}
Хэрэглэгчийн бичсэн зүйл: "${incomingText}"

Зөвхөн Монгол хэлээр шууд хариулах текстийг буцаа (JSON эсвэл илүү тайлбар битгий бич). Хэрэв мэдээлэл тодорхойгүй бол https://eplug.mn сайт руу орж шууд газрын зураг болон тариф харахыг зөвлө.`;

  const res = await createWithFallback(ai, TEXT_MODELS, {
    input: prompt,
    store: false,
  });
  return (res.output_text ?? '').trim() || 'Сайн байна уу! Дэлгэрэнгүй мэдээлэл болон ойролцоох станцуудыг https://eplug.mn сайтаас шууд хараарай ⚡';
}

async function replyToComment(commentId: string, message: string, pageAccessToken: string): Promise<void> {
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(commentId)}/comments?access_token=${encodeURIComponent(pageAccessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Comment reply failed (${res.status}): ${body.slice(0, 200)}`);
  }
}

async function replyToMessenger(recipientId: string, text: string, pageAccessToken: string): Promise<void> {
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/me/messages?access_token=${encodeURIComponent(pageAccessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientId },
        message: { text },
      }),
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Messenger reply failed (${res.status}): ${body.slice(0, 200)}`);
  }
}

export async function handleFacebookWebhookPayload(payload: {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        item?: string;
        verb?: string;
        comment_id?: string;
        post_id?: string;
        message?: string;
        from?: { id?: string; name?: string };
      };
    }>;
    messaging?: Array<{
      sender?: { id?: string };
      recipient?: { id?: string };
      message?: { mid?: string; text?: string; is_echo?: boolean };
    }>;
  }>;
}): Promise<{ processed: number }> {
  if (payload.object !== 'page') return { processed: 0 };

  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken +geminiApiKey');
  if (!cfg?.pageId || !cfg.pageAccessToken) return { processed: 0 };

  let processed = 0;

  for (const entry of payload.entry ?? []) {
    // 1. Page feed comments
    if (cfg.autoReplyComments) {
      for (const change of entry.changes ?? []) {
        const v = change.value;
        if (
          change.field !== 'feed' ||
          v?.item !== 'comment' ||
          v?.verb !== 'add' ||
          !v.comment_id ||
          !v.message?.trim()
        ) {
          continue;
        }
        // Never reply to our own Page comments
        if (v.from?.id === cfg.pageId) continue;
        if (await FacebookInteraction.exists({ externalId: v.comment_id })) continue;

        try {
          const replyText = await generateAiSupportReply('COMMENT', v.message, v.from?.name);
          await replyToComment(v.comment_id, replyText, cfg.pageAccessToken);
          await FacebookInteraction.create({
            channel: 'COMMENT',
            externalId: v.comment_id,
            senderId: v.from?.id,
            senderName: v.from?.name,
            fbPostId: v.post_id,
            incomingText: v.message,
            replyText,
            status: 'REPLIED',
          });
          processed += 1;
        } catch (err) {
          await FacebookInteraction.create({
            channel: 'COMMENT',
            externalId: v.comment_id,
            senderId: v.from?.id,
            senderName: v.from?.name,
            fbPostId: v.post_id,
            incomingText: v.message,
            status: 'FAILED',
            error: err instanceof Error ? err.message : String(err),
          }).catch(() => undefined);
        }
      }
    }

    // 2. Messenger DMs
    if (cfg.autoReplyMessenger) {
      for (const msgEvent of entry.messaging ?? []) {
        const senderId = msgEvent.sender?.id;
        const text = msgEvent.message?.text?.trim();
        const mid = msgEvent.message?.mid;
        if (!senderId || !text || !mid || msgEvent.message?.is_echo || senderId === cfg.pageId) {
          continue;
        }
        if (await FacebookInteraction.exists({ externalId: mid })) continue;

        try {
          const replyText = await generateAiSupportReply('MESSENGER', text);
          await replyToMessenger(senderId, replyText, cfg.pageAccessToken);
          await FacebookInteraction.create({
            channel: 'MESSENGER',
            externalId: mid,
            senderId,
            incomingText: text,
            replyText,
            status: 'REPLIED',
          });
          processed += 1;
        } catch (err) {
          await FacebookInteraction.create({
            channel: 'MESSENGER',
            externalId: mid,
            senderId,
            incomingText: text,
            status: 'FAILED',
            error: err instanceof Error ? err.message : String(err),
          }).catch(() => undefined);
        }
      }
    }
  }

  return { processed };
}

export async function syncAndReplyRecentComments(): Promise<{ checkedPosts: number; replied: number }> {
  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken');
  if (!cfg?.pageId || !cfg.pageAccessToken) {
    throw badRequest('Facebook Page ID болон Page Access Token тохируулаагүй байна.');
  }

  const published = await FacebookPost.find({
    status: 'PUBLISHED',
    fbPostId: { $exists: true, $ne: '' },
  })
    .sort({ publishedAt: -1 })
    .limit(10)
    .lean();

  let replied = 0;
  for (const post of published) {
    if (!post.fbPostId) continue;
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(post.fbPostId)}/comments?fields=id,message,from&limit=25&access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
    );
    if (!res.ok) continue;
    const data = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id: string; message?: string; from?: { id?: string; name?: string } }>;
    };

    for (const c of data.data ?? []) {
      if (!c.id || !c.message?.trim() || c.from?.id === cfg.pageId) continue;
      if (await FacebookInteraction.exists({ externalId: c.id })) continue;

      try {
        const replyText = await generateAiSupportReply('COMMENT', c.message, c.from?.name);
        await replyToComment(c.id, replyText, cfg.pageAccessToken);
        await FacebookInteraction.create({
          channel: 'COMMENT',
          externalId: c.id,
          senderId: c.from?.id,
          senderName: c.from?.name,
          fbPostId: post.fbPostId,
          incomingText: c.message,
          replyText,
          status: 'REPLIED',
        });
        replied += 1;
      } catch (err) {
        await FacebookInteraction.create({
          channel: 'COMMENT',
          externalId: c.id,
          senderId: c.from?.id,
          senderName: c.from?.name,
          fbPostId: post.fbPostId,
          incomingText: c.message,
          status: 'FAILED',
          error: err instanceof Error ? err.message : String(err),
        }).catch(() => undefined);
      }
    }
  }

  return { checkedPosts: published.length, replied };
}

export async function syncFacebookInsights(): Promise<{
  page: { name?: string; fanCount: number; followersCount: number } | null;
  totals: { likes: number; comments: number; shares: number };
}> {
  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken');
  if (!cfg?.pageId || !cfg.pageAccessToken) {
    return { page: null, totals: { likes: 0, comments: 0, shares: 0 } };
  }

  let page: { name?: string; fanCount: number; followersCount: number } | null = null;
  try {
    const pageRes = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(cfg.pageId)}?fields=name,fan_count,followers_count&access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
    );
    if (pageRes.ok) {
      const p = (await pageRes.json()) as {
        name?: string;
        fan_count?: number;
        followers_count?: number;
      };
      page = {
        name: p.name,
        fanCount: p.fan_count ?? 0,
        followersCount: p.followers_count ?? p.fan_count ?? 0,
      };
    }
  } catch {
    // ignore transient Graph API errors
  }

  const published = await FacebookPost.find({
    status: 'PUBLISHED',
    fbPostId: { $exists: true, $ne: '' },
  })
    .sort({ publishedAt: -1 })
    .limit(20);

  let totalLikes = 0;
  let totalComments = 0;
  let totalShares = 0;

  for (const post of published) {
    if (!post.fbPostId) continue;
    try {
      const res = await fetch(
        `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(post.fbPostId)}?fields=likes.summary(true),comments.summary(true),shares&access_token=${encodeURIComponent(cfg.pageAccessToken)}`,
      );
      if (res.ok) {
        const d = (await res.json()) as {
          likes?: { summary?: { total_count?: number } };
          comments?: { summary?: { total_count?: number } };
          shares?: { count?: number };
        };
        const likes = d.likes?.summary?.total_count ?? 0;
        const comments = d.comments?.summary?.total_count ?? 0;
        const shares = d.shares?.count ?? 0;
        post.metrics = { likes, comments, shares, syncedAt: new Date() };
        await post.save();
      }
    } catch {
      // keep existing metrics
    }
    totalLikes += post.metrics?.likes ?? 0;
    totalComments += post.metrics?.comments ?? 0;
    totalShares += post.metrics?.shares ?? 0;
  }

  return {
    page,
    totals: { likes: totalLikes, comments: totalComments, shares: totalShares },
  };
}

export async function notifyNewStationOnFacebook(station: {
  cpId: string;
  name?: string;
  address?: string;
  showOnKiosk?: boolean;
}): Promise<void> {
  if (station.showOnKiosk === false) return;
  const cfg = await FacebookConfig.findById('default').select('+pageAccessToken +geminiApiKey');
  if (!cfg?.autoPostOnNewStation || !cfg.pageId || !cfg.pageAccessToken) return;
  if (!cfg.geminiApiKey && !env.GEMINI_API_KEY) return;

  const title = station.name?.trim() || station.cpId;
  const topic = `Шинэ цэнэглэх станц нээгдлээ: ${title}${station.address ? ` (${station.address})` : ''}`;

  const draft = await generateFacebookPostWithGemini({
    topic,
    customPrompt: `Шинээр нээгдсэн "${title}" станцыг жолооч нарт зарлаж, байршил болон https://eplug.mn дээрээс сул эсэхийг шууд харах боломжтойг онцол.`,
    tone: 'promo',
    generateImage: true,
    source: 'ADMIN_GEMINI',
    createdBy: 'new-station-event',
  });
  await publishToFacebookPage(String(draft._id));
}
