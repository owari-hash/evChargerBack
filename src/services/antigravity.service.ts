import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../config/env';
import { badRequest, notFound } from '../lib/errors';
import { logger } from '../lib/logger';
import { UPLOADS_ROOT } from '../lib/uploads';
import {
  AntigravityConfig,
  AntigravityMessage,
  FigmaLibraryAsset,
  type AntigravityConfigDoc,
} from '../models/AntigravityWorkspace';
import { FacebookPost } from '../models/FacebookPost';
import { publishToFacebookPage } from './facebookMarketing.service';

const execFileAsync = promisify(execFile);

export const FIGMA_LIBRARY_DIR = path.join(UPLOADS_ROOT, 'figma-library');
const FACEBOOK_UPLOADS_DIR = path.join(UPLOADS_ROOT, 'facebook');

export function normalizeFigmaFileKey(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/figma\.com\/(?:design|file|board|slides)\/([0-9a-zA-Z]{10,128})/);
  return match?.[1] ?? trimmed;
}

function resolveAgyBinary(configured?: string): string {
  const custom = (configured || '').trim();
  if (custom && custom !== 'agy' && existsSync(custom)) {
    return custom;
  }
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'agy'),
    path.join(home, '.antigravity', 'bin', 'agy'),
    path.join(home, 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return custom || 'agy';
}

function ensureDirs() {
  if (!existsSync(FIGMA_LIBRARY_DIR)) mkdirSync(FIGMA_LIBRARY_DIR, { recursive: true });
  if (!existsSync(FACEBOOK_UPLOADS_DIR)) mkdirSync(FACEBOOK_UPLOADS_DIR, { recursive: true });
}

function getMcpConfigPaths(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
  ];
}

export async function ensureAntigravityConfig(): Promise<AntigravityConfigDoc> {
  let doc = await AntigravityConfig.findById('default');
  if (!doc) {
    doc = await AntigravityConfig.create({ _id: 'default' });
  }
  return doc;
}

export function checkMcpConfigured(): boolean {
  for (const p of getMcpConfigPaths()) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8');
      if (/figma/i.test(raw)) return true;
    } catch {
      // ignore unreadable file
    }
  }
  return false;
}

export async function connectFigmaMcp(mcpUrl?: string, figmaToken?: string): Promise<{
  connected: boolean;
  configPath: string;
  note: string;
}> {
  const cfg = await ensureAntigravityConfig();
  const withSecret = await AntigravityConfig.findById('default').select('+figmaToken');
  const targetUrl = (mcpUrl || cfg.figmaMcpUrl || 'https://mcp.figma.com/mcp').trim();
  const effectiveToken = (figmaToken?.trim() || withSecret?.figmaToken?.trim() || '').trim();

  const paths = getMcpConfigPaths();
  for (const configPath of paths) {
    const dir = path.dirname(configPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    let parsed: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      try {
        parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }

    const mcpServers = (parsed.mcpServers && typeof parsed.mcpServers === 'object'
      ? parsed.mcpServers
      : {}) as Record<string, unknown>;

    const entry: Record<string, unknown> = { serverUrl: targetUrl };
    if (effectiveToken) {
      entry.headers = { 'X-Figma-Token': effectiveToken };
    }
    mcpServers.figma = entry;
    parsed.mcpServers = mcpServers;
    writeFileSync(configPath, JSON.stringify(parsed, null, 2), 'utf8');
  }

  cfg.figmaMcpUrl = targetUrl;
  if (figmaToken?.trim()) {
    cfg.figmaToken = figmaToken.trim();
  }
  cfg.mcpConnected = true;
  cfg.lastCheckedAt = new Date();
  cfg.lastStatusNote = effectiveToken
    ? `Figma MCP токентойгоо ${paths[0]} дээр холбогдлоо.`
    : `Figma MCP тохиргоо ${paths[0]} дээр бичигдлээ (токен оруулаагүй).`;
  await cfg.save();

  return {
    connected: true,
    configPath: paths[0],
    note: cfg.lastStatusNote,
  };
}

export async function getAntigravityServerStatus() {
  const cfg = await ensureAntigravityConfig();
  const withSecret = await AntigravityConfig.findById('default').select('+figmaToken').lean();
  const binary = resolveAgyBinary(cfg.agyBinaryPath);

  let agyInstalled = false;
  let agyVersion = '';
  try {
    const { stdout } = await execFileAsync(binary, ['--version'], { timeout: 4000 });
    agyInstalled = true;
    agyVersion = stdout.trim();
  } catch {
    agyInstalled = false;
  }

  let mcpConfigured = checkMcpConfigured();
  if (!mcpConfigured && cfg.autoConnectMcp) {
    try {
      await connectFigmaMcp(cfg.figmaMcpUrl);
      mcpConfigured = true;
    } catch {
      // ignore if filesystem is restricted
    }
  }

  cfg.mcpConnected = mcpConfigured;
  cfg.lastCheckedAt = new Date();
  await cfg.save();

  return {
    config: cfg.toJSON(),
    hasFigmaToken: Boolean(withSecret?.figmaToken?.trim()),
    agyInstalled,
    agyVersion,
    mcpConfigured,
    libraryDir: FIGMA_LIBRARY_DIR,
  };
}

function parseAgyEnvelope(rawStdout: string): { text: string; deniedActions: string[] } {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { text: '', deniedActions: [] };
  try {
    const parsed = JSON.parse(trimmed) as {
      response?: string;
      text?: string;
      result?: string;
      message?: string;
      denied_actions?: Array<{ action?: string; display_name?: string }>;
    };
    const text = parsed.response || parsed.text || parsed.result || parsed.message || '';
    const deniedActions = (parsed.denied_actions ?? [])
      .map((d) => d.display_name || d.action || '')
      .filter(Boolean);
    return { text, deniedActions };
  } catch {
    return { text: trimmed, deniedActions: [] };
  }
}

function executeAgyForMessage(params: {
  assistantMsgId: string;
  prompt: string;
  fileKeyHint: string;
  figmaToken?: string;
  binary: string;
  skipPermissions: boolean;
  createdBy?: string;
}) {
  const beforeFiles = new Set(existsSync(FIGMA_LIBRARY_DIR) ? readdirSync(FIGMA_LIBRARY_DIR) : []);

  const systemContext = [
    `You are running inside the Eplug Admin automation runner on the server.`,
    params.fileKeyHint ? `Active Figma File Key: ${params.fileKeyHint}` : '',
    `If you export or save any poster/image from Figma, save the PNG/JPG directly into: ${FIGMA_LIBRARY_DIR}`,
    `User command: ${params.prompt}`,
  ]
    .filter(Boolean)
    .join('\n');

  const args = ['-p', systemContext, '--output-format', 'json'];
  if (params.skipPermissions) args.push('--dangerously-skip-permissions');

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (params.figmaToken) {
    childEnv.FIGMA_ACCESS_TOKEN = params.figmaToken;
  }

  const child = spawn(params.binary, args, {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += String(d);
  });
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  child.on('error', async (err) => {
    logger.warn({ err: err.message }, 'Antigravity CLI spawn failed');
    await AntigravityMessage.findByIdAndUpdate(params.assistantMsgId, {
      $set: {
        status: 'ERROR',
        content:
          `Сервер дээр "${params.binary}" CLI олдсонгүй эсвэл ажиллаж чадсангүй (${err.message}).\n` +
          `Ubuntu сервер дээр: curl -fsSL https://antigravity.google/cli/install.sh | bash суулгаад "agy" нэвтэрнэ үү.`,
      },
    }).catch(() => undefined);
  });

  child.on('close', async (code) => {
    try {
      const afterFiles = existsSync(FIGMA_LIBRARY_DIR) ? readdirSync(FIGMA_LIBRARY_DIR) : [];
      const addedFiles = afterFiles.filter(
        (f) => !beforeFiles.has(f) && /\.(png|jpe?g|webp|gif)$/i.test(f),
      );
      const createdAssetIds: string[] = [];
      for (const f of addedFiles) {
        const asset = await FigmaLibraryAsset.create({
          title: path.parse(f).name,
          figmaFileKey: params.fileKeyHint || undefined,
          filename: f,
          imageUrl: `${env.PUBLIC_BASE_URL}/api/antigravity/media/${encodeURIComponent(f)}`,
          source: 'AGY_GENERATED',
          createdBy: params.createdBy,
        });
        createdAssetIds.push(String(asset._id));
      }

      const envOut = parseAgyEnvelope(stdout);
      if (code === 0) {
        if (!envOut.text && envOut.deniedActions.length > 0 && !params.skipPermissions) {
          await AntigravityMessage.findByIdAndUpdate(params.assistantMsgId, {
            $set: {
              status: 'AWAITING_APPROVAL',
              deniedActions: envOut.deniedActions,
              content: `Дараах үйлдлийг ажиллуулах зөвшөөрөл шаардлагатай: ${envOut.deniedActions.join(', ')}`,
            },
          });
          return;
        }
        await AntigravityMessage.findByIdAndUpdate(params.assistantMsgId, {
          $set: {
            status: 'DONE',
            deniedActions: [],
            content: envOut.text || 'Амжилттай гүйцэтгэлээ.',
            assetIds: createdAssetIds,
          },
        });
      } else {
        const errEnv = parseAgyEnvelope(stderr);
        await AntigravityMessage.findByIdAndUpdate(params.assistantMsgId, {
          $set: {
            status: 'ERROR',
            content:
              errEnv.text ||
              envOut.text ||
              `Antigravity CLI алдаатай дууслаа (exit code ${code ?? 'unknown'}).`,
          },
        });
      }
    } catch (err) {
      logger.error({ err }, 'Failed to finalize Antigravity chat message');
    }
  });
}

export async function startAntigravityChat(params: {
  message: string;
  figmaFileKey?: string;
  createdBy?: string;
}) {
  ensureDirs();
  const cfg = await ensureAntigravityConfig();
  if (params.figmaFileKey && params.figmaFileKey !== cfg.figmaFileKey) {
    cfg.figmaFileKey = params.figmaFileKey;
    await cfg.save();
  }

  if (cfg.autoConnectMcp && !checkMcpConfigured()) {
    await connectFigmaMcp(cfg.figmaMcpUrl).catch(() => undefined);
  }

  const userMsg = await AntigravityMessage.create({
    role: 'user',
    content: params.message.trim(),
    status: 'DONE',
    createdBy: params.createdBy,
  });

  const assistantMsg = await AntigravityMessage.create({
    role: 'assistant',
    content: 'Antigravity ажиллаж байна...',
    status: 'PENDING',
    originalPrompt: params.message.trim(),
    createdBy: params.createdBy,
  });

  const withSecret = await AntigravityConfig.findById('default').select('+figmaToken').lean();
  executeAgyForMessage({
    assistantMsgId: String(assistantMsg._id),
    prompt: params.message.trim(),
    fileKeyHint: normalizeFigmaFileKey(params.figmaFileKey || cfg.figmaFileKey || ''),
    figmaToken: withSecret?.figmaToken?.trim() || undefined,
    binary: resolveAgyBinary(cfg.agyBinaryPath),
    skipPermissions: !cfg.requireApproval,
    createdBy: params.createdBy,
  });

  return {
    userMessage: userMsg.toJSON(),
    assistantMessage: assistantMsg.toJSON(),
  };
}

export async function decideAntigravityApproval(params: {
  messageId: string;
  approve: boolean;
  createdBy?: string;
}) {
  const msg = await AntigravityMessage.findById(params.messageId);
  if (!msg) throw notFound('Message not found');
  if (msg.status !== 'AWAITING_APPROVAL') {
    throw badRequest('Энэ мессеж зөвшөөрөл хүлээх төлөвт биш байна.');
  }

  if (!params.approve) {
    msg.status = 'DONE';
    msg.deniedActions = [];
    msg.content = 'Хэрэглэгч үйлдлийг татгалзлаа.';
    await msg.save();
    return msg.toJSON();
  }

  const cfg = await ensureAntigravityConfig();
  const withSecret = await AntigravityConfig.findById('default').select('+figmaToken').lean();
  msg.status = 'PENDING';
  msg.deniedActions = [];
  msg.content = 'Зөвшөөрөгдлөө. Antigravity ажиллаж байна...';
  await msg.save();

  executeAgyForMessage({
    assistantMsgId: String(msg._id),
    prompt: msg.originalPrompt || msg.content,
    fileKeyHint: normalizeFigmaFileKey(cfg.figmaFileKey || ''),
    figmaToken: withSecret?.figmaToken?.trim() || undefined,
    binary: resolveAgyBinary(cfg.agyBinaryPath),
    skipPermissions: true,
    createdBy: params.createdBy,
  });

  return msg.toJSON();
}

export async function createFacebookPostFromLibraryAsset(params: {
  assetId: string;
  topic?: string;
  caption: string;
  publishImmediately?: boolean;
  createdBy?: string;
}) {
  ensureDirs();
  const asset = await FigmaLibraryAsset.findById(params.assetId);
  if (!asset) throw notFound('Figma library asset not found');

  const srcPath = path.join(FIGMA_LIBRARY_DIR, asset.filename);
  if (!existsSync(srcPath)) {
    throw badRequest('Зургийн файл сервер дээр олдсонгүй.');
  }

  const fbFilename = `figma-${Date.now()}-${path.basename(asset.filename)}`;
  copyFileSync(srcPath, path.join(FACEBOOK_UPLOADS_DIR, fbFilename));

  let post = await FacebookPost.create({
    topic: params.topic?.trim() || asset.title,
    caption: params.caption.trim(),
    imageFilename: fbFilename,
    imageUrl: `${env.PUBLIC_BASE_URL}/api/facebook/media/${encodeURIComponent(fbFilename)}`,
    status: 'DRAFT',
    source: 'ADMIN_MANUAL',
    createdBy: params.createdBy,
  });

  if (params.publishImmediately) {
    post = await publishToFacebookPage(String(post._id));
  }

  return post;
}
