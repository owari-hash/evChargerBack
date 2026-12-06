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
    path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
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

export async function connectFigmaMcp(mcpUrl?: string): Promise<{
  connected: boolean;
  configPath: string;
  note: string;
}> {
  const cfg = await ensureAntigravityConfig();
  const targetUrl = (mcpUrl || cfg.figmaMcpUrl || 'https://mcp.figma.com/mcp').trim();
  const configPath = getMcpConfigPaths()[0];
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

  if (!mcpServers.figma && !mcpServers.figma_figma) {
    mcpServers.figma = { serverUrl: targetUrl };
  }
  parsed.mcpServers = mcpServers;
  writeFileSync(configPath, JSON.stringify(parsed, null, 2), 'utf8');

  cfg.figmaMcpUrl = targetUrl;
  cfg.mcpConnected = true;
  cfg.lastCheckedAt = new Date();
  cfg.lastStatusNote = `Figma MCP тохиргоо ${configPath} дээр холбогдлоо.`;
  await cfg.save();

  return {
    connected: true,
    configPath,
    note: cfg.lastStatusNote,
  };
}

export async function getAntigravityServerStatus() {
  const cfg = await ensureAntigravityConfig();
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
    agyInstalled,
    agyVersion,
    mcpConfigured,
    libraryDir: FIGMA_LIBRARY_DIR,
  };
}

function extractAgyOutput(rawStdout: string): string {
  const trimmed = rawStdout.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as {
      response?: string;
      text?: string;
      result?: string;
      message?: string;
      denied_actions?: Array<{ action?: string; display_name?: string }>;
    };
    const main = parsed.response || parsed.text || parsed.result || parsed.message || '';
    if (main) return main;
    if (parsed.denied_actions?.length) {
      const names = parsed.denied_actions.map((d) => d.display_name || d.action).filter(Boolean).join(', ');
      return `Хүсэлт гүйцэтгэхэд зөвшөөрөл хүрэлцсэнгүй (denied: ${names}).`;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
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
    createdBy: params.createdBy,
  });

  const fileKeyHint = normalizeFigmaFileKey(params.figmaFileKey || cfg.figmaFileKey || '');
  const beforeFiles = new Set(existsSync(FIGMA_LIBRARY_DIR) ? readdirSync(FIGMA_LIBRARY_DIR) : []);

  const systemContext = [
    `You are running inside the Eplug Admin automation runner on the server.`,
    fileKeyHint ? `Active Figma File Key: ${fileKeyHint}` : '',
    `If you export or save any poster/image from Figma, save the PNG/JPG directly into: ${FIGMA_LIBRARY_DIR}`,
    `User command: ${params.message.trim()}`,
  ]
    .filter(Boolean)
    .join('\n');

  const binary = resolveAgyBinary(cfg.agyBinaryPath);
  const child = spawn(binary, ['-p', systemContext, '--output-format', 'json', '--mode', 'auto'], {
    cwd: process.cwd(),
    env: process.env,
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
    assistantMsg.status = 'ERROR';
    assistantMsg.content =
      `Сервер дээр "${binary}" CLI олдсонгүй эсвэл ажиллаж чадсангүй (${err.message}).\n` +
      `Ubuntu сервер дээр: curl -fsSL https://antigravity.google/cli/install.sh | bash суулгаад "agy" нэвтэрнэ үү.`;
    await assistantMsg.save().catch(() => undefined);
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
          figmaFileKey: fileKeyHint || undefined,
          filename: f,
          imageUrl: `${env.PUBLIC_BASE_URL}/api/antigravity/media/${encodeURIComponent(f)}`,
          source: 'AGY_GENERATED',
          createdBy: params.createdBy,
        });
        createdAssetIds.push(String(asset._id));
      }

      if (code === 0) {
        assistantMsg.status = 'DONE';
        assistantMsg.content = extractAgyOutput(stdout) || 'Амжилттай гүйцэтгэлээ.';
        assistantMsg.assetIds = createdAssetIds;
      } else {
        assistantMsg.status = 'ERROR';
        assistantMsg.content =
          extractAgyOutput(stderr) ||
          extractAgyOutput(stdout) ||
          `Antigravity CLI алдаатай дууслаа (exit code ${code ?? 'unknown'}).`;
      }
      await assistantMsg.save();
    } catch (err) {
      logger.error({ err }, 'Failed to finalize Antigravity chat message');
    }
  });

  return {
    userMessage: userMsg.toJSON(),
    assistantMessage: assistantMsg.toJSON(),
  };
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
