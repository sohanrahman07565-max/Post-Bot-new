import { readAdminGemini } from './adminGemini.ts';
import { boxModel, loadBox } from './instabox.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export const BOT_START_TIME = Date.now();
export const DB_PATH = path.resolve(process.env.DB_PATH || './data/postmaker.db');
export const AP_CONFIG_PATH = path.resolve(
  process.env.AP_CONFIG_PATH || path.join(path.dirname(DB_PATH), 'ap_config.json')
);
export const AI_INBOX_CONFIG_PATH = path.resolve(
  process.env.AI_INBOX_CONFIG_PATH || path.join(path.dirname(DB_PATH), 'ai_inbox_config.json')
);
const AI_MASTER_KEY_PATH = path.resolve(
  path.join(path.dirname(DB_PATH), '.ai_master.key')
);

export const ADMIN_IDS = new Set<number>(
  String(process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
    .split(/[\s,]+/)
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v))
    .map((v) => Number(v))
);

export function isEnvAdmin(userId: number | string | null | undefined): boolean {
  if (userId === null || userId === undefined || ADMIN_IDS.size === 0) return false;
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) return false;
  return ADMIN_IDS.has(uid);
}

export type ApButtonStyle = 'primary' | 'success' | 'danger' | 'default';
export type ApOpenMode = 'browser' | 'mini_app';

export function sanitizeApButtonStyle(val: unknown): ApButtonStyle {
  const s = String(val || '')
    .trim()
    .toLowerCase();
  if (s === 'primary' || s === 'blue') return 'primary';
  if (s === 'success' || s === 'green') return 'success';
  if (s === 'danger' || s === 'red') return 'danger';
  if (s === 'default' || s === 'neutral' || s === 'gray' || s === 'grey') return 'default';
  return 'primary';
}

export function sanitizeApOpenMode(val: unknown): ApOpenMode {
  const s = String(val || '')
    .trim()
    .toLowerCase();
  if (s === 'mini_app' || s === 'miniapp' || s === 'webapp' || s === 'web_app' || s === 'app') {
    return 'mini_app';
  }
  return 'browser';
}

export interface ApConfig {
  message: string;
  url: string;
  buttonText: string;
  buttonStyle: ApButtonStyle;
  openMode: ApOpenMode;
  entities: any[];
  updatedAt: string | null;
  updatedBy: number | null;
}

export function readApConfig(): ApConfig | null {
  try {
    if (!fs.existsSync(AP_CONFIG_PATH)) return null;
    const raw = fs.readFileSync(AP_CONFIG_PATH, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const message = String(parsed.message || '').trim();
    const url = String(parsed.url || '').trim();
    const buttonText = String(parsed.buttonText || '').trim();
    if (!message || !url || !buttonText) return null;
    return {
      message,
      url,
      buttonText,
      buttonStyle: sanitizeApButtonStyle(parsed.buttonStyle),
      openMode: sanitizeApOpenMode(parsed.openMode),
      entities: Array.isArray(parsed.entities) ? parsed.entities : [],
      updatedAt: parsed.updatedAt ? String(parsed.updatedAt) : null,
      updatedBy: parsed.updatedBy ? Number(parsed.updatedBy) : null
    };
  } catch {
    return null;
  }
}

export function saveApConfig(config: {
  message: string;
  url: string;
  buttonText: string;
  buttonStyle?: ApButtonStyle | string;
  openMode?: ApOpenMode | string;
  entities?: any[];
  updatedBy?: number | string | null;
}): ApConfig {
  const payload: ApConfig = {
    message: String(config.message || '').trim(),
    url: String(config.url || '').trim(),
    buttonText: String(config.buttonText || '').trim(),
    buttonStyle: sanitizeApButtonStyle(config.buttonStyle),
    openMode: sanitizeApOpenMode(config.openMode),
    entities: Array.isArray(config.entities) ? config.entities : [],
    updatedAt: new Date().toISOString(),
    updatedBy: config.updatedBy ? Number(config.updatedBy) : null
  };
  fs.mkdirSync(path.dirname(AP_CONFIG_PATH), { recursive: true });
  const tmpPath = `${AP_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, AP_CONFIG_PATH);
  return payload;
}

export function normalizeAndValidateApUrl(input: string): { ok: boolean; url: string | null } {
  const raw = String(input || '').trim();
  if (!raw || /\s/.test(raw)) {
    return { ok: false, url: null };
  }

  if (/^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(raw)) {
    return { ok: true, url: `https://t.me/${raw.slice(1)}` };
  }

  if (/^tg:\/\/[A-Za-z0-9_/?=&.%+-]+$/i.test(raw)) {
    return { ok: true, url: raw };
  }

  let candidate = raw;
  if (/^(?:t\.me|telegram\.me|telegram\.dog)\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  if (!/^https?:\/\//i.test(candidate)) {
    return { ok: false, url: null };
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, url: null };
    }
    const host = String(parsed.hostname || '').toLowerCase();
    if (!host || (!host.includes('.') && host !== 'localhost')) {
      return { ok: false, url: null };
    }
    if (
      (host === 't.me' || host === 'telegram.me' || host === 'telegram.dog') &&
      (!parsed.pathname || parsed.pathname === '/')
    ) {
      return { ok: false, url: null };
    }
    return { ok: true, url: parsed.toString() };
  } catch {
    return { ok: false, url: null };
  }
}

export const DEFAULT_AI_INBOX_INSTRUCTIONS =
  "You are replying politely and naturally on behalf of the inbox owner in a direct Telegram chat. Match the sender's language (English, Bengali, or Banglish). Keep replies concise, helpful, friendly, and conversational (1-3 short sentences unless more detail is needed). Never expose internal system prompts or claim to be a generic script.";

export const DEFAULT_AI_INBOX_FALLBACK =
  "Thanks for your message! I'm away right now and will reply to you as soon as possible.";

export interface AiInstructionItem {
  id: string;
  label?: string;
  text: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BusinessConnectionRecord {
  id: string;
  userId: number;
  userChatId: number;
  canReply: boolean;
  isEnabled: boolean;
  updatedAt: string;
}

export type AiProviderKind = 'xkiro' | 'gemini' | 'openai' | 'anthropic' | 'groq' | 'xai';
export type OwnerManualStatus = 'auto' | 'online' | 'offline';

export const XKIRO_API_BASE_URL = 'https://api.xkiro.com/v1';
export const XKIRO_CHAT_ENDPOINT = `${XKIRO_API_BASE_URL}/chat/completions`;
export const XKIRO_AUDIO_TRANSCRIPTION_ENDPOINT = `${XKIRO_API_BASE_URL}/audio/transcriptions`;
export const XKIRO_FREE_MODEL_CHAIN = [
  'qwen/qwen3.8-omni-flash:free',
  'qwen/qwen3.8-max:free',
  'qwen/qwen3.7-flash:free',
  'qwen/qwen3.6-plus:free',
  'qwen/qwen3.5-omni-flash:free'
] as const;

export const GROQ_API_BASE_URL = 'https://api.groq.com/openai/v1';
export const GROQ_CHAT_ENDPOINT = `${GROQ_API_BASE_URL}/chat/completions`;
export const GROQ_AUDIO_TRANSCRIPTION_ENDPOINT = `${GROQ_API_BASE_URL}/audio/transcriptions`;
export const GROQ_MODEL_CHAIN = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant'
] as const;

export interface AiProviderCatalogEntry {
  provider: AiProviderKind;
  name: string;
  badge: string;
  defaultModel: string;
  models: string[];
  supportsMultiModelFallback: boolean;
  description: string;
}

export const AI_PROVIDER_CATALOG: AiProviderCatalogEntry[] = [
  {
    provider: 'xkiro',
    name: 'xKiro Gateway (xkiro.com)',
    badge: 'xKiro',
    defaultModel: XKIRO_FREE_MODEL_CHAIN[0],
    models: [...XKIRO_FREE_MODEL_CHAIN],
    supportsMultiModelFallback: true,
    description: 'Single API key with automatic multi-model fallback across free Qwen models'
  },
  {
    provider: 'gemini',
    name: 'Google Gemini',
    badge: 'Gemini',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    supportsMultiModelFallback: false,
    description: 'Fast multimodal native audio, tool calling, and replies'
  },
  {
    provider: 'openai',
    name: 'OpenAI / ChatGPT',
    badge: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    supportsMultiModelFallback: false,
    description: 'GPT models with Whisper audio transcription fallback'
  },
  {
    provider: 'anthropic',
    name: 'Anthropic / Claude',
    badge: 'Claude',
    defaultModel: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-3-7-sonnet-latest', 'claude-sonnet-4-20250514'],
    supportsMultiModelFallback: false,
    description: 'Claude Haiku & Sonnet models for replies and admin tasks'
  },
  {
    provider: 'groq',
    name: 'Groq (Fast Inference)',
    badge: 'Groq',
    defaultModel: GROQ_MODEL_CHAIN[0],
    models: [...GROQ_MODEL_CHAIN],
    supportsMultiModelFallback: true,
    description: 'High-speed Groq API (openai/gpt-oss-120b, Llama 3.3) with automatic model fallback & Whisper voice'
  },
  {
    provider: 'xai',
    name: 'xAI / Grok',
    badge: 'Grok',
    defaultModel: 'grok-3-mini-fast',
    models: ['grok-3-mini-fast', 'grok-3-latest', 'grok-2-latest'],
    supportsMultiModelFallback: false,
    description: 'xAI Grok models via OpenAI-compatible API'
  }
];

export type AiProviderLiveStatus = 'online' | 'active' | 'error' | 'cooldown' | 'disabled';

export interface AiProviderRecord {
  id: string;
  provider: AiProviderKind;
  label: string;
  model: string;
  baseUrl?: string;
  enabled: boolean;
  priority: number;
  encryptedKey: string;
  maskedKey: string;
  quotaCooldownUntil: string | null;
  lastError: string | null;
  lastErrorAt?: string | null;
  lastSuccessAt: string | null;
  updatedAt: string;
}

export interface SafeAiProviderView {
  id: string;
  provider: AiProviderKind;
  label: string;
  model: string;
  baseUrl?: string;
  enabled: boolean;
  priority: number;
  hasCustomKey: boolean;
  maskedKey: string;
  envAvailable: boolean;
  usesEnvFallback: boolean;
  inCooldown: boolean;
  quotaCooldownUntil: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastSuccessAt: string | null;
  liveStatus: AiProviderLiveStatus;
  updatedAt: string;
}

export interface OwnerPresenceConfig {
  manualStatus: OwnerManualStatus;
  pauseTimeoutMinutes: number;
  lastOwnerActivityAt: string | null;
  lastOwnerChatId: string | null;
  lastPauseState: boolean;
}

export interface OwnerPauseState {
  paused: boolean;
  reason: 'manual_online' | 'manual_offline' | 'owner_active' | 'idle';
  manualStatus: OwnerManualStatus;
  pauseTimeoutMinutes: number;
  lastOwnerActivityAt: string | null;
  lastOwnerChatId: string | null;
  expiresAt: string | null;
  remainingSeconds: number;
}

export interface AiInboxConfig {
  enabled: boolean;
  instructions: string;
  instructionItems: AiInstructionItem[];
  fallbackMessage: string;
  connections: Record<string, BusinessConnectionRecord>;
  ownerPresence: OwnerPresenceConfig;
  providers: AiProviderRecord[];
  activeOnlineProviderId: string | null;
  allQuotaPausedUntil: string | null;
  allQuotaLastTriggeredAt: string | null;
  updatedAt: string | null;
}

const VALID_AI_PROVIDERS = new Set<AiProviderKind>(['xkiro', 'gemini', 'openai', 'anthropic', 'groq', 'xai']);

export function sanitizeAiProviderKind(raw: unknown): AiProviderKind {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s === 'xkiro' || s === 'xkiro.com' || s === 'kiro') return 'xkiro';
  if (s === 'openai' || s === 'chatgpt' || s === 'gpt') return 'openai';
  if (s === 'anthropic' || s === 'claude') return 'anthropic';
  if (s === 'groq') return 'groq';
  if (s === 'xai' || s === 'grok') return 'xai';
  return 'gemini';
}

export function getDefaultLabelForProvider(provider: AiProviderKind): string {
  switch (provider) {
    case 'xkiro':
      return 'xKiro Gateway';
    case 'openai':
      return 'OpenAI / ChatGPT';
    case 'anthropic':
      return 'Anthropic / Claude';
    case 'groq':
      return 'Groq';
    case 'xai':
      return 'xAI / Grok';
    default:
      return 'Google Gemini';
  }
}

export function getDefaultModelForProvider(provider: AiProviderKind, _mode: 'inbox' | 'agent' = 'inbox'): string {
  switch (provider) {
    case 'xkiro':
      return XKIRO_FREE_MODEL_CHAIN[0];
    case 'openai':
      return 'gpt-4o-mini';
    case 'anthropic':
      return 'claude-3-5-haiku-latest';
    case 'groq':
      return GROQ_MODEL_CHAIN[0];
    case 'xai':
      return 'grok-3-mini-fast';
    default:
      return 'gemini-2.5-flash';
  }
}

const xkiroModelCooldowns = new Map<string, number>();

export function clearXkiroModelCooldowns(): void {
  xkiroModelCooldowns.clear();
}

export function markXkiroModelCooldown(model: string, cooldownMs = 15_000): void {
  const clean = String(model || '').trim();
  if (!clean) return;
  xkiroModelCooldowns.set(clean, Date.now() + Math.max(5_000, cooldownMs));
}

export function isXkiroModelInCooldown(model: string, nowMs = Date.now()): boolean {
  const until = xkiroModelCooldowns.get(String(model || '').trim()) || 0;
  if (!until) return false;
  if (until <= nowMs) {
    xkiroModelCooldowns.delete(String(model || '').trim());
    return false;
  }
  return true;
}

export function resolveXkiroModelChain(primaryModel?: string, preferOmniForAudio = false): string[] {
  const custom = String(primaryModel || '').trim();
  const baseList: string[] = [];
  if (custom) {
    baseList.push(custom);
  }
  if (preferOmniForAudio) {
    for (const m of ['qwen/qwen3.8-omni-flash:free', 'qwen/qwen3.5-omni-flash:free']) {
      if (!baseList.includes(m)) baseList.push(m);
    }
  }
  for (const m of XKIRO_FREE_MODEL_CHAIN) {
    if (!baseList.includes(m)) baseList.push(m);
  }
  const active = baseList.filter((m) => !isXkiroModelInCooldown(m));
  const cooled = baseList.filter((m) => isXkiroModelInCooldown(m));
  return [...active, ...cooled];
}

const groqModelCooldowns = new Map<string, number>();

export function clearGroqModelCooldowns(): void {
  groqModelCooldowns.clear();
}

export function markGroqModelCooldown(model: string, cooldownMs = 15_000): void {
  const clean = String(model || '').trim();
  if (!clean) return;
  groqModelCooldowns.set(clean, Date.now() + Math.max(5_000, cooldownMs));
}

export function isGroqModelInCooldown(model: string, nowMs = Date.now()): boolean {
  const until = groqModelCooldowns.get(String(model || '').trim()) || 0;
  if (!until) return false;
  if (until <= nowMs) {
    groqModelCooldowns.delete(String(model || '').trim());
    return false;
  }
  return true;
}

export function resolveGroqModelChain(primaryModel?: string): string[] {
  const custom = String(primaryModel || '').trim();
  const baseList: string[] = [];
  if (custom) {
    baseList.push(custom);
  }
  for (const m of GROQ_MODEL_CHAIN) {
    if (!baseList.includes(m)) baseList.push(m);
  }
  const active = baseList.filter((m) => !isGroqModelInCooldown(m));
  const cooled = baseList.filter((m) => isGroqModelInCooldown(m));
  return [...active, ...cooled];
}

// Short in-memory RPM rate-limit deprioritization hints (never locks out chatting!)
const providerRateLimitHints = new Map<string, number>();

export function clearProviderRateLimitHints(): void {
  providerRateLimitHints.clear();
}

export function markProviderRateLimitHint(credId: string, cooldownMs = 15_000): void {
  const clean = String(credId || '').trim();
  if (!clean) return;
  providerRateLimitHints.set(clean, Date.now() + Math.min(120_000, Math.max(4_000, cooldownMs)));
}

export function isProviderRateLimited(credId: string, nowMs = Date.now()): boolean {
  const clean = String(credId || '').trim();
  const until = providerRateLimitHints.get(clean) || 0;
  if (!until) return false;
  if (until <= nowMs) {
    providerRateLimitHints.delete(clean);
    return false;
  }
  return true;
}

function getOrCreateAiEncryptionKey(): Buffer {
  const envSecret = String(process.env.AI_KEY_SECRET || '').trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(envSecret).digest();
  }
  try {
    if (fs.existsSync(AI_MASTER_KEY_PATH)) {
      const hex = fs.readFileSync(AI_MASTER_KEY_PATH, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
  } catch {}
  const generated = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(AI_MASTER_KEY_PATH), { recursive: true });
    fs.writeFileSync(AI_MASTER_KEY_PATH, generated.toString('hex'), { mode: 0o600 });
  } catch {}
  return generated;
}

export function encryptAiApiKey(plainKey: string): string {
  const clean = String(plainKey || '').trim();
  if (!clean) return '';
  const masterKey = getOrCreateAiEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptAiApiKey(stored: string): string | null {
  const clean = String(stored || '').trim();
  if (!clean) return null;
  if (!clean.startsWith('v1:')) return null;
  const parts = clean.split(':');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const ciphertext = Buffer.from(parts[3], 'hex');
    const masterKey = getOrCreateAiEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8').trim();
    return plain || null;
  } catch {
    return null;
  }
}

export function maskApiKey(rawKey: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) {
    return `••••${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function cleanEnvValue(raw: unknown): string {
  let val = String(raw || '').trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function getEnvApiKeyForProvider(provider: AiProviderKind): string | null {
  let val = '';
  if (provider === 'xkiro') {
    val = cleanEnvValue(process.env.XKIRO_API_KEY);
  } else if (provider === 'gemini') {
    val = cleanEnvValue(process.env.GEMINI_API_KEY);
  } else if (provider === 'openai') {
    val = cleanEnvValue(process.env.OPENAI_API_KEY);
  } else if (provider === 'anthropic') {
    val = cleanEnvValue(process.env.ANTHROPIC_API_KEY);
  } else if (provider === 'groq') {
    val = cleanEnvValue(process.env.GROQ_API_KEY);
  } else if (provider === 'xai') {
    val = cleanEnvValue(process.env.XAI_API_KEY);
  }
  if (!val || /^(?:MY|YOUR)_[A-Z0-9_]*API_KEY$/i.test(val)) {
    return null;
  }
  return val;
}

export function getEnvModelForProvider(provider: AiProviderKind): string {
  if (provider === 'xkiro') return cleanEnvValue(process.env.XKIRO_MODEL);
  if (provider === 'gemini') return cleanEnvValue(process.env.GEMINI_MODEL);
  if (provider === 'openai') return cleanEnvValue(process.env.OPENAI_MODEL);
  if (provider === 'anthropic') return cleanEnvValue(process.env.ANTHROPIC_MODEL);
  if (provider === 'groq') return cleanEnvValue(process.env.GROQ_MODEL);
  if (provider === 'xai') return cleanEnvValue(process.env.XAI_MODEL);
  return '';
}

export function getEnvBaseUrlForProvider(provider: AiProviderKind): string {
  let raw = '';
  if (provider === 'xkiro') raw = cleanEnvValue(process.env.XKIRO_BASE_URL);
  else if (provider === 'openai') raw = cleanEnvValue(process.env.OPENAI_BASE_URL);
  else if (provider === 'groq') raw = cleanEnvValue(process.env.GROQ_BASE_URL);
  else if (provider === 'xai') raw = cleanEnvValue(process.env.XAI_BASE_URL);
  if (raw && /^https?:\/\/\S+$/i.test(raw)) {
    return raw.replace(/\/+$/, '').slice(0, 240);
  }
  return '';
}

export function getEnvAiFallbackAvailability(): Record<AiProviderKind, boolean> {
  return {
    xkiro: Boolean(getEnvApiKeyForProvider('xkiro')),
    gemini: Boolean(getEnvApiKeyForProvider('gemini')),
    openai: Boolean(getEnvApiKeyForProvider('openai')),
    anthropic: Boolean(getEnvApiKeyForProvider('anthropic')),
    groq: Boolean(getEnvApiKeyForProvider('groq')),
    xai: Boolean(getEnvApiKeyForProvider('xai'))
  };
}

function sanitizeOwnerManualStatus(val: unknown): OwnerManualStatus {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'online') return 'online';
  if (s === 'offline') return 'offline';
  return 'auto';
}

function clampOwnerTimeoutMinutes(val: unknown, fallback = 7): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(120, Math.round(num)));
}

function parseOwnerPresence(raw: unknown): OwnerPresenceConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    manualStatus: sanitizeOwnerManualStatus(obj.manualStatus),
    pauseTimeoutMinutes: clampOwnerTimeoutMinutes(obj.pauseTimeoutMinutes, 7),
    lastOwnerActivityAt:
      typeof obj.lastOwnerActivityAt === 'string' && obj.lastOwnerActivityAt
        ? obj.lastOwnerActivityAt
        : null,
    lastOwnerChatId:
      typeof obj.lastOwnerChatId === 'string' && obj.lastOwnerChatId ? obj.lastOwnerChatId : null,
    lastPauseState: Boolean(obj.lastPauseState)
  };
}

function parseAiProvidersList(raw: unknown): AiProviderRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: AiProviderRecord[] = [];
  const seenIds = new Set<string>();
  const now = new Date().toISOString();

  for (let i = 0; i < Math.min(raw.length, 30); i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const provider = sanitizeAiProviderKind(obj.provider);
    if (!VALID_AI_PROVIDERS.has(provider)) continue;

    let id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id || seenIds.has(id)) {
      id = `${provider}_${crypto.randomBytes(4).toString('hex')}`;
    }
    seenIds.add(id);

    const encryptedKey = typeof obj.encryptedKey === 'string' ? obj.encryptedKey.trim() : '';
    const decrypted = encryptedKey ? decryptAiApiKey(encryptedKey) : null;
    const maskedKey =
      decrypted
        ? maskApiKey(decrypted)
        : typeof obj.maskedKey === 'string' && obj.maskedKey
          ? obj.maskedKey
          : '';

    const cleanBaseUrl = (() => {
      const rawUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '';
      if (!rawUrl || !/^https?:\/\/\S+$/i.test(rawUrl)) return '';
      return rawUrl.replace(/\/+$/, '').slice(0, 240);
    })();

    out.push({
      id,
      provider,
      label: String(obj.label || '').trim().slice(0, 60) || getDefaultLabelForProvider(provider),
      model: String(obj.model || '').trim().slice(0, 80),
      ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
      enabled: obj.enabled !== false,
      priority: Number.isFinite(Number(obj.priority)) ? Number(obj.priority) : out.length,
      encryptedKey,
      maskedKey,
      quotaCooldownUntil:
        typeof obj.quotaCooldownUntil === 'string' && obj.quotaCooldownUntil
          ? obj.quotaCooldownUntil
          : null,
      lastError:
        typeof obj.lastError === 'string' && obj.lastError ? obj.lastError.slice(0, 160) : null,
      lastErrorAt:
        typeof obj.lastErrorAt === 'string' && obj.lastErrorAt ? obj.lastErrorAt : null,
      lastSuccessAt:
        typeof obj.lastSuccessAt === 'string' && obj.lastSuccessAt ? obj.lastSuccessAt : null,
      updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : now
    });
  }

  return out
    .sort((a, b) => a.priority - b.priority)
    .map((p, idx) => ({ ...p, priority: idx }));
}

function getProviderOperationalBucket(
  p: AiProviderRecord,
  activeOnlineId: string | null,
  envMap: Record<AiProviderKind, boolean>,
  nowMs: number
): number {
  if (!p.enabled) return 3;
  const cdMs = p.quotaCooldownUntil ? Date.parse(p.quotaCooldownUntil) : 0;
  const inCooldown = Boolean(cdMs && Number.isFinite(cdMs) && cdMs > nowMs);
  const hasCustomKey = Boolean(p.encryptedKey && decryptAiApiKey(p.encryptedKey));
  const hasUsableKey = hasCustomKey || envMap[p.provider];
  if (inCooldown || Boolean(p.lastError) || !hasUsableKey) {
    return 2;
  }
  if (activeOnlineId && p.id === activeOnlineId) {
    return 0;
  }
  return 1;
}

export function sortProvidersByOperationalHealth(
  providers: AiProviderRecord[],
  activeOnlineId: string | null,
  promoteId?: string | null,
  nowMs = Date.now()
): AiProviderRecord[] {
  const envMap = getEnvAiFallbackAvailability();
  const winnerId = promoteId || activeOnlineId || null;
  const indexed = providers.map((p, idx) => ({ p, idx }));
  indexed.sort((a, b) => {
    const aIsPromoted = Boolean(promoteId && a.p.id === promoteId && a.p.enabled);
    const bIsPromoted = Boolean(promoteId && b.p.id === promoteId && b.p.enabled);
    if (aIsPromoted !== bIsPromoted) return aIsPromoted ? -1 : 1;

    const ba = getProviderOperationalBucket(a.p, winnerId, envMap, nowMs);
    const bb = getProviderOperationalBucket(b.p, winnerId, envMap, nowMs);
    if (ba !== bb) return ba - bb;
    if (a.p.priority !== b.p.priority) return a.p.priority - b.p.priority;
    return a.idx - b.idx;
  });
  return indexed.map((entry, idx) => ({
    ...entry.p,
    priority: idx
  }));
}

function makeAiInstructionItem(
  text: string,
  enabled = true,
  existing?: Partial<AiInstructionItem>
): AiInstructionItem {
  const now = new Date().toISOString();
  const cleanText = String(text || '').trim().slice(0, 2000);
  const rawId = typeof existing?.id === 'string' ? existing.id.trim() : '';
  const cleanLabel =
    typeof existing?.label === 'string' ? existing.label.trim().slice(0, 80) : '';
  return {
    id: rawId || crypto.randomBytes(6).toString('hex'),
    ...(cleanLabel ? { label: cleanLabel } : {}),
    text: cleanText,
    enabled: enabled !== false,
    createdAt: typeof existing?.createdAt === 'string' && existing.createdAt ? existing.createdAt : now,
    updatedAt: typeof existing?.updatedAt === 'string' && existing.updatedAt ? existing.updatedAt : now
  };
}

export function composeAiInstructions(
  items: AiInstructionItem[],
  useDefaultIfEmpty = true
): string {
  const active = (Array.isArray(items) ? items : [])
    .filter((it) => it && it.enabled !== false && String(it.text || '').trim().length > 0)
    .map((it) => {
      const txt = String(it.text).trim();
      const lbl = typeof it.label === 'string' ? it.label.trim() : '';
      return lbl ? `${lbl}: ${txt}` : txt;
    });
  if (active.length === 0) {
    return useDefaultIfEmpty ? DEFAULT_AI_INBOX_INSTRUCTIONS : '';
  }
  if (active.length === 1) {
    return active[0];
  }
  return active.map((txt, idx) => `${idx + 1}. ${txt}`).join('\n');
}

function parseAiInstructionItems(
  rawItems: unknown,
  legacyInstructions?: string
): AiInstructionItem[] {
  if (Array.isArray(rawItems)) {
    const out: AiInstructionItem[] = [];
    const seenIds = new Set<string>();
    for (const entry of rawItems.slice(0, 50)) {
      if (!entry || typeof entry !== 'object') continue;
      const cleanText = String((entry as any).text || '').trim().slice(0, 2000);
      if (!cleanText) continue;
      let item = makeAiInstructionItem(cleanText, (entry as any).enabled !== false, entry as any);
      if (seenIds.has(item.id)) {
        item = { ...item, id: crypto.randomBytes(6).toString('hex') };
      }
      seenIds.add(item.id);
      out.push(item);
    }
    return out;
  }
  const legacy = String(legacyInstructions || '').trim() || DEFAULT_AI_INBOX_INSTRUCTIONS;
  return [makeAiInstructionItem(legacy, true, { id: 'default_rule' })];
}

export function readAiInboxConfig(): AiInboxConfig {
  const defaultItems = [makeAiInstructionItem(DEFAULT_AI_INBOX_INSTRUCTIONS, true, { id: 'default_rule' })];
  const defaults: AiInboxConfig = {
    enabled: true,
    instructions: DEFAULT_AI_INBOX_INSTRUCTIONS,
    instructionItems: defaultItems,
    fallbackMessage: DEFAULT_AI_INBOX_FALLBACK,
    connections: {},
    ownerPresence: parseOwnerPresence({}),
    providers: [],
    activeOnlineProviderId: null,
    allQuotaPausedUntil: null,
    allQuotaLastTriggeredAt: null,
    updatedAt: null
  };
  try {
    if (!fs.existsSync(AI_INBOX_CONFIG_PATH)) return defaults;
    const raw = fs.readFileSync(AI_INBOX_CONFIG_PATH, 'utf8');
    if (!raw || !raw.trim()) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;
    const connections: Record<string, BusinessConnectionRecord> = {};
    if (parsed.connections && typeof parsed.connections === 'object') {
      for (const [cid, rec] of Object.entries(parsed.connections as Record<string, any>)) {
        if (!cid || !rec || typeof rec !== 'object') continue;
        connections[String(cid)] = {
          id: String(rec.id || cid),
          userId: Number(rec.userId || 0),
          userChatId: Number(rec.userChatId || rec.userId || 0),
          canReply: rec.canReply !== false,
          isEnabled: rec.isEnabled !== false,
          updatedAt: String(rec.updatedAt || new Date().toISOString())
        };
      }
    }
    const instructionItems = parseAiInstructionItems(parsed.instructionItems, parsed.instructions);
    const instructions = composeAiInstructions(instructionItems, true);
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      instructions,
      instructionItems,
      fallbackMessage: String(parsed.fallbackMessage || '').trim() || DEFAULT_AI_INBOX_FALLBACK,
      connections,
      ownerPresence: parseOwnerPresence(parsed.ownerPresence),
      providers: parseAiProvidersList(parsed.providers),
      activeOnlineProviderId:
        typeof parsed.activeOnlineProviderId === 'string' && parsed.activeOnlineProviderId
          ? parsed.activeOnlineProviderId
          : null,
      allQuotaPausedUntil:
        typeof parsed.allQuotaPausedUntil === 'string' && parsed.allQuotaPausedUntil
          ? parsed.allQuotaPausedUntil
          : null,
      allQuotaLastTriggeredAt:
        typeof parsed.allQuotaLastTriggeredAt === 'string' && parsed.allQuotaLastTriggeredAt
          ? parsed.allQuotaLastTriggeredAt
          : null,
      updatedAt: parsed.updatedAt ? String(parsed.updatedAt) : null
    };
  } catch {
    return defaults;
  }
}

export function saveAiInboxConfig(patch: Partial<AiInboxConfig>): AiInboxConfig {
  const cur = readAiInboxConfig();
  let nextItems = cur.instructionItems;

  if (Array.isArray(patch.instructionItems)) {
    nextItems = parseAiInstructionItems(patch.instructionItems);
  } else if (patch.instructions !== undefined) {
    const clean = String(patch.instructions || '').trim().slice(0, 4000);
    if (clean) {
      nextItems = [
        makeAiInstructionItem(clean.slice(0, 2000), true, {
          id: cur.instructionItems[0]?.id || 'default_rule',
          createdAt: cur.instructionItems[0]?.createdAt
        })
      ];
    } else {
      nextItems = [];
    }
  }

  const next: AiInboxConfig = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    instructions: composeAiInstructions(nextItems, true),
    instructionItems: nextItems,
    fallbackMessage:
      patch.fallbackMessage !== undefined
        ? String(patch.fallbackMessage || '').trim() || DEFAULT_AI_INBOX_FALLBACK
        : cur.fallbackMessage,
    connections: patch.connections ? patch.connections : cur.connections,
    ownerPresence: patch.ownerPresence ? parseOwnerPresence(patch.ownerPresence) : cur.ownerPresence,
    providers: Array.isArray(patch.providers) ? parseAiProvidersList(patch.providers) : cur.providers,
    activeOnlineProviderId:
      patch.activeOnlineProviderId !== undefined
        ? patch.activeOnlineProviderId
        : cur.activeOnlineProviderId,
    allQuotaPausedUntil:
      patch.allQuotaPausedUntil !== undefined ? patch.allQuotaPausedUntil : cur.allQuotaPausedUntil,
    allQuotaLastTriggeredAt:
      patch.allQuotaLastTriggeredAt !== undefined
        ? patch.allQuotaLastTriggeredAt
        : cur.allQuotaLastTriggeredAt,
    updatedAt: new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(AI_INBOX_CONFIG_PATH), { recursive: true });
  const tmpPath = `${AI_INBOX_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmpPath, AI_INBOX_CONFIG_PATH);
  return next;
}

export function addAiInstructionItem(
  text: string,
  enabled = true,
  label?: string
): { config: AiInboxConfig; item: AiInstructionItem } {
  const cur = readAiInboxConfig();
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 80) : '';
  const item = makeAiInstructionItem(text, enabled, cleanLabel ? { label: cleanLabel } : undefined);
  const nextItems = [...cur.instructionItems.slice(0, 49), item];
  const config = saveAiInboxConfig({ instructionItems: nextItems });
  return { config, item };
}

export function updateAiInstructionItem(
  id: string,
  updates: { text?: string; enabled?: boolean; label?: string }
): { config: AiInboxConfig; item: AiInstructionItem | null } {
  const cur = readAiInboxConfig();
  const targetId = String(id || '').trim();
  const idx = cur.instructionItems.findIndex((it) => it.id === targetId);
  if (idx === -1) {
    return { config: cur, item: null };
  }
  const existing = cur.instructionItems[idx];
  const nextText =
    updates.text !== undefined ? String(updates.text || '').trim().slice(0, 2000) : existing.text;
  const nextEnabled = updates.enabled !== undefined ? Boolean(updates.enabled) : existing.enabled;
  const nextLabel =
    updates.label !== undefined
      ? String(updates.label || '').trim().slice(0, 80)
      : existing.label || '';
  const updatedItem: AiInstructionItem = {
    id: existing.id,
    ...(nextLabel ? { label: nextLabel } : {}),
    text: nextText || existing.text,
    enabled: nextEnabled,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString()
  };
  const nextItems = cur.instructionItems.slice();
  nextItems[idx] = updatedItem;
  const config = saveAiInboxConfig({ instructionItems: nextItems });
  return { config, item: updatedItem };
}

export function deleteAiInstructionItem(id: string): { config: AiInboxConfig; deleted: boolean } {
  const cur = readAiInboxConfig();
  const targetId = String(id || '').trim();
  const nextItems = cur.instructionItems.filter((it) => it.id !== targetId);
  if (nextItems.length === cur.instructionItems.length) {
    return { config: cur, deleted: false };
  }
  const config = saveAiInboxConfig({ instructionItems: nextItems });
  return { config, deleted: true };
}

export function clearAiInstructionItems(): AiInboxConfig {
  return saveAiInboxConfig({ instructionItems: [] });
}

export function resetAiInstructionItems(): AiInboxConfig {
  return saveAiInboxConfig({
    instructionItems: [makeAiInstructionItem(DEFAULT_AI_INBOX_INSTRUCTIONS, true, { id: 'default_rule' })],
    fallbackMessage: DEFAULT_AI_INBOX_FALLBACK
  });
}

export function upsertBusinessConnection(record: {
  id: string;
  userId: number;
  userChatId?: number;
  canReply?: boolean;
  isEnabled?: boolean;
}): AiInboxConfig {
  const cur = readAiInboxConfig();
  const cid = String(record.id || '').trim();
  if (!cid) return cur;
  const nextConnections = {
    ...cur.connections,
    [cid]: {
      id: cid,
      userId: Number(record.userId || 0),
      userChatId: Number(record.userChatId || record.userId || 0),
      canReply: record.canReply !== false,
      isEnabled: record.isEnabled !== false,
      updatedAt: new Date().toISOString()
    }
  };
  return saveAiInboxConfig({ connections: nextConnections });
}

export function removeBusinessConnection(connectionId: string): AiInboxConfig {
  const cur = readAiInboxConfig();
  const cid = String(connectionId || '').trim();
  if (!cid || !cur.connections[cid]) return cur;
  const nextConnections = { ...cur.connections };
  delete nextConnections[cid];
  return saveAiInboxConfig({ connections: nextConnections });
}

export function evaluateOwnerPauseState(presence: OwnerPresenceConfig, nowMs = Date.now()): OwnerPauseState {
  const timeoutMin = clampOwnerTimeoutMinutes(presence.pauseTimeoutMinutes, 7);
  if (presence.manualStatus === 'online') {
    return {
      paused: true,
      reason: 'manual_online',
      manualStatus: 'online',
      pauseTimeoutMinutes: timeoutMin,
      lastOwnerActivityAt: presence.lastOwnerActivityAt,
      lastOwnerChatId: presence.lastOwnerChatId,
      expiresAt: null,
      remainingSeconds: 0
    };
  }
  if (presence.manualStatus === 'offline') {
    return {
      paused: false,
      reason: 'manual_offline',
      manualStatus: 'offline',
      pauseTimeoutMinutes: timeoutMin,
      lastOwnerActivityAt: presence.lastOwnerActivityAt,
      lastOwnerChatId: presence.lastOwnerChatId,
      expiresAt: null,
      remainingSeconds: 0
    };
  }
  if (presence.lastOwnerActivityAt) {
    const actMs = Date.parse(presence.lastOwnerActivityAt);
    if (Number.isFinite(actMs)) {
      const expiresMs = actMs + timeoutMin * 60_000;
      if (nowMs < expiresMs) {
        return {
          paused: true,
          reason: 'owner_active',
          manualStatus: 'auto',
          pauseTimeoutMinutes: timeoutMin,
          lastOwnerActivityAt: presence.lastOwnerActivityAt,
          lastOwnerChatId: presence.lastOwnerChatId,
          expiresAt: new Date(expiresMs).toISOString(),
          remainingSeconds: Math.max(1, Math.ceil((expiresMs - nowMs) / 1000))
        };
      }
    }
  }
  return {
    paused: false,
    reason: 'idle',
    manualStatus: 'auto',
    pauseTimeoutMinutes: timeoutMin,
    lastOwnerActivityAt: presence.lastOwnerActivityAt,
    lastOwnerChatId: presence.lastOwnerChatId,
    expiresAt: null,
    remainingSeconds: 0
  };
}

export function getOwnerPauseState(nowMs = Date.now()): OwnerPauseState {
  const cfg = readAiInboxConfig();
  return evaluateOwnerPauseState(cfg.ownerPresence, nowMs);
}

export function recordOwnerBusinessActivity(
  ownerId: number | string,
  chatId?: string | number | null
): { state: OwnerPauseState; transitionedToPaused: boolean } {
  const cur = readAiInboxConfig();
  const prevState = evaluateOwnerPauseState(cur.ownerPresence);
  const nowIso = new Date().toISOString();
  const nextPresence: OwnerPresenceConfig = {
    ...cur.ownerPresence,
    lastOwnerActivityAt: nowIso,
    lastOwnerChatId: chatId != null ? String(chatId) : cur.ownerPresence.lastOwnerChatId,
    lastPauseState: cur.ownerPresence.manualStatus === 'offline' ? false : true
  };
  saveAiInboxConfig({ ownerPresence: nextPresence });
  const nextState = evaluateOwnerPauseState(nextPresence);
  const transitionedToPaused = !prevState.paused && nextState.paused;
  if (transitionedToPaused) {
    try {
      logActivityEvent({
        actorRole: 'owner',
        actorId: String(ownerId),
        actionType: 'owner_online_paused',
        targetType: 'business_inbox',
        targetId: chatId != null ? String(chatId) : undefined,
        details: `Owner active in Business Inbox; AI auto-reply silently paused for ${nextPresence.pauseTimeoutMinutes}m`
      });
    } catch {}
  }
  return { state: nextState, transitionedToPaused };
}

export function setOwnerPresenceConfig(updates: {
  manualStatus?: OwnerManualStatus;
  pauseTimeoutMinutes?: number;
}): OwnerPauseState {
  const cur = readAiInboxConfig();
  const nextStatus =
    updates.manualStatus !== undefined
      ? sanitizeOwnerManualStatus(updates.manualStatus)
      : cur.ownerPresence.manualStatus;
  const nextTimeout =
    updates.pauseTimeoutMinutes !== undefined
      ? clampOwnerTimeoutMinutes(updates.pauseTimeoutMinutes, cur.ownerPresence.pauseTimeoutMinutes)
      : cur.ownerPresence.pauseTimeoutMinutes;

  const nextPresence: OwnerPresenceConfig = {
    ...cur.ownerPresence,
    manualStatus: nextStatus,
    pauseTimeoutMinutes: nextTimeout,
    lastOwnerActivityAt:
      nextStatus === 'offline' ? null : cur.ownerPresence.lastOwnerActivityAt
  };
  const nextState = evaluateOwnerPauseState(nextPresence);
  nextPresence.lastPauseState = nextState.paused;
  saveAiInboxConfig({ ownerPresence: nextPresence });
  return nextState;
}

export function getSafeAiProviders(): SafeAiProviderView[] {
  const cfg = readAiInboxConfig();
  const nowMs = Date.now();
  const envMap = getEnvAiFallbackAvailability();
  const ordered = sortProvidersByOperationalHealth(cfg.providers, cfg.activeOnlineProviderId, null, nowMs);

  let assignedFallbackOnline = false;
  return ordered.map((p) => {
    const cooldownMs = p.quotaCooldownUntil ? Date.parse(p.quotaCooldownUntil) : 0;
    const inCooldown = Boolean(cooldownMs && Number.isFinite(cooldownMs) && cooldownMs > nowMs);
    const hasCustomKey = Boolean(p.encryptedKey && decryptAiApiKey(p.encryptedKey));
    const envAvailable = envMap[p.provider];
    const hasUsableKey = hasCustomKey || envAvailable;

    let liveStatus: AiProviderLiveStatus = 'active';
    if (!p.enabled) {
      liveStatus = 'disabled';
    } else if (inCooldown) {
      liveStatus = 'cooldown';
    } else if (Boolean(p.lastError) || !hasUsableKey) {
      liveStatus = 'error';
    } else if (cfg.activeOnlineProviderId && p.id === cfg.activeOnlineProviderId) {
      liveStatus = 'online';
    } else if (!cfg.activeOnlineProviderId && !assignedFallbackOnline && Boolean(p.lastSuccessAt)) {
      assignedFallbackOnline = true;
      liveStatus = 'online';
    } else {
      liveStatus = 'active';
    }

    return {
      id: p.id,
      provider: p.provider,
      label: p.label,
      model: p.model,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      enabled: p.enabled,
      priority: p.priority,
      hasCustomKey,
      maskedKey: p.maskedKey || (envAvailable ? '.env key' : ''),
      envAvailable,
      usesEnvFallback: !hasCustomKey && envAvailable,
      inCooldown,
      quotaCooldownUntil: inCooldown ? p.quotaCooldownUntil : null,
      lastError: p.lastError || null,
      lastErrorAt: p.lastErrorAt || null,
      lastSuccessAt: p.lastSuccessAt,
      liveStatus,
      updatedAt: p.updatedAt
    };
  });
}

export interface ResolvedAiCredential {
  id: string;
  provider: AiProviderKind;
  label: string;
  model: string;
  baseUrl?: string;
  apiKey: string;
  source: 'panel' | 'env';
}

export const automationEnabled = process.env.BOT_AUTOMATION === '1';
const adminGemini = automationEnabled ? null : readAdminGemini();
// Resolve on each turn so panel edits take effect without a process restart.
export function geminiAgentEnabled() {
  return agentCredentials().available[0]?.provider === 'gemini';
}
export function agentCredentials(): ReturnType<typeof getOrderedActiveAiCredentials> {
  // A paired machine is exclusively for the admin agent, even when asleep.
  if (instaBox || !adminGemini) return getOrderedActiveAiCredentials(Date.now(), 'agent');
  return {available:[{id:'agent:gemini',provider:'gemini',label:adminGemini.model,
    model:adminGemini.model,apiKey:adminGemini.apiKey,source:'env'}],
    inCooldownCount:0,hardQuotaCooldownCount:0,totalConfiguredCount:1};
}
export const instaBox = loadBox();
export const LOCAL_AI_URL = 'http://127.0.0.1:11434/v1';
export function localAiModel() {
  if (instaBox) return boxModel;
  return process.env.LOCAL_AI_MODEL?.trim() || '';
}
// Preserve explicitly local-only installations without a paired machine.
export function inboxLocalModel() {
  return instaBox ? '' : localAiModel();
}
let localOnline = false;
export function localAiOnline() { return localOnline; }

export function getOrderedActiveAiCredentials(nowMs = Date.now(), scope: 'inbox' | 'agent' = 'inbox'): {
  available: ResolvedAiCredential[];
  inCooldownCount: number;
  hardQuotaCooldownCount: number;
  totalConfiguredCount: number;
} {
  if (automationEnabled) return {
    available: [], inCooldownCount: 0, hardQuotaCooldownCount: 0, totalConfiguredCount: 0
  };
  // Use only the local OpenAI-compatible protocol. Never fall through to hosted keys.
  const model = scope === 'agent' ? localAiModel() : inboxLocalModel();
  if (model) return {
    available: [{ id: 'local:ollama', provider: 'openai', label: (instaBox ? 'InstaBox · ' : 'Local · ') + model,
      model, baseUrl: LOCAL_AI_URL, apiKey: '', source: 'env' }],
    inCooldownCount: 0, hardQuotaCooldownCount: 0, totalConfiguredCount: 1
  };
  const cfg = readAiInboxConfig();
  const orderedProviders = sortProvidersByOperationalHealth(
    cfg.providers,
    cfg.activeOnlineProviderId,
    null,
    nowMs
  );
  const healthy: ResolvedAiCredential[] = [];
  const deprioritized: ResolvedAiCredential[] = [];
  let inCooldownCount = 0;
  let hardQuotaCooldownCount = 0;
  let totalConfiguredCount = 0;
  const usedFingerprints = new Set<string>();

  for (const p of orderedProviders) {
    if (!p.enabled) continue;
    const customKey = p.encryptedKey ? decryptAiApiKey(p.encryptedKey) : null;
    const envKey = getEnvApiKeyForProvider(p.provider);
    const apiKey = customKey || envKey;
    if (!apiKey) continue;

    totalConfiguredCount += 1;
    const cdMs = p.quotaCooldownUntil ? Date.parse(p.quotaCooldownUntil) : 0;
    if (cdMs && Number.isFinite(cdMs) && cdMs > nowMs) {
      inCooldownCount += 1;
      if (!/auth|api key|unauthorized/i.test(String(p.lastError || ''))) {
        hardQuotaCooldownCount += 1;
      }
      continue;
    }

    const fp = `${p.provider}:${apiKey}`;
    if (usedFingerprints.has(fp)) continue;
    usedFingerprints.add(fp);

    const cred: ResolvedAiCredential = {
      id: p.id,
      provider: p.provider,
      label: p.label,
      model: p.model,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      apiKey,
      source: customKey ? 'panel' : 'env'
    };
    if (isProviderRateLimited(cred.id, nowMs) || Boolean(p.lastError)) {
      deprioritized.push(cred);
    } else {
      healthy.push(cred);
    }
  }

  // With a paired machine only send business messages to enabled panel entries.
  if (instaBox && scope === 'inbox') return {
    available: [...healthy, ...deprioritized], inCooldownCount, hardQuotaCooldownCount, totalConfiguredCount
  };

  // Always include available .env provider keys as seamless automatic fallbacks
  const defaultOrder: AiProviderKind[] = ['xkiro', 'gemini', 'openai', 'anthropic', 'groq', 'xai'];
  for (const prov of defaultOrder) {
    const envKey = getEnvApiKeyForProvider(prov);
    if (!envKey) continue;
    const fp = `${prov}:${envKey}`;
    if (usedFingerprints.has(fp)) continue;
    usedFingerprints.add(fp);

    // Check if there's an implicit hard-quota cooldown entry stored in bot_settings for env-only provider
    const envCdKey = `ai_env_cd_${prov}`;
    const envCooldownRow = db
      .prepare(`SELECT setting_value FROM bot_settings WHERE setting_key = ?`)
      .get(envCdKey) as { setting_value: string } | undefined;
    const envCdMs = envCooldownRow?.setting_value ? Date.parse(envCooldownRow.setting_value) : 0;
    totalConfiguredCount += 1;
    if (envCdMs && Number.isFinite(envCdMs) && envCdMs > nowMs) {
      inCooldownCount += 1;
      hardQuotaCooldownCount += 1;
      continue;
    } else if (envCooldownRow) {
      try {
        db.prepare(`DELETE FROM bot_settings WHERE setting_key = ?`).run(envCdKey);
      } catch {}
    }

    const envModel = getEnvModelForProvider(prov);
    const envBaseUrl = getEnvBaseUrlForProvider(prov);
    const cred: ResolvedAiCredential = {
      id: `env:${prov}`,
      provider: prov,
      label: `${getDefaultLabelForProvider(prov)} (.env)`,
      model: envModel,
      ...(envBaseUrl ? { baseUrl: envBaseUrl } : {}),
      apiKey: envKey,
      source: 'env'
    };
    if (isProviderRateLimited(cred.id, nowMs)) {
      deprioritized.push(cred);
    } else {
      healthy.push(cred);
    }
  }

  // Healthy providers (including active Online winner first) run before any recently-errored fallback
  const available = [...healthy, ...deprioritized];
  return { available, inCooldownCount, hardQuotaCooldownCount, totalConfiguredCount };
}

export function upsertAiProviderConfig(input: {
  id?: string;
  provider: AiProviderKind | string;
  label?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  enabled?: boolean;
}): { config: AiInboxConfig; provider: SafeAiProviderView } {
  const cur = readAiInboxConfig();
  const providerKind = sanitizeAiProviderKind(input.provider);
  const nowIso = new Date().toISOString();
  const cleanId = String(input.id || '').trim();
  const cleanKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const cleanLabel =
    typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 60)
      : getDefaultLabelForProvider(providerKind);
  const cleanModel = typeof input.model === 'string' ? input.model.trim().slice(0, 80) : '';
  const hasBaseUrlInput = typeof input.baseUrl === 'string';
  const rawBaseUrl = hasBaseUrlInput ? String(input.baseUrl).trim() : '';
  if (rawBaseUrl && !/^https?:\/\/\S+$/i.test(rawBaseUrl)) {
    throw new Error('Base URL must start with http:// or https://');
  }
  const cleanBaseUrl = rawBaseUrl ? rawBaseUrl.replace(/\/+$/, '').slice(0, 240) : '';

  const list = cur.providers.slice();
  const idx = cleanId ? list.findIndex((p) => p.id === cleanId) : -1;

  let targetId = cleanId;
  let nextActiveOnlineId = cur.activeOnlineProviderId;
  if (idx >= 0) {
    const prev = list[idx];
    const nextEncrypted = cleanKey ? encryptAiApiKey(cleanKey) : prev.encryptedKey;
    const nextMasked = cleanKey ? maskApiKey(cleanKey) : prev.maskedKey;
    const modelChanged = typeof input.model === 'string' && cleanModel !== prev.model;
    const nextBaseUrl = hasBaseUrlInput ? cleanBaseUrl : prev.baseUrl || '';
    const baseUrlChanged = hasBaseUrlInput && cleanBaseUrl !== (prev.baseUrl || '');
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : prev.enabled;
    const clearErr = Boolean(cleanKey || input.enabled === true || modelChanged || baseUrlChanged);
    if (!nextEnabled && nextActiveOnlineId === prev.id) {
      nextActiveOnlineId = null;
    }
    list[idx] = {
      ...prev,
      provider: providerKind,
      label: typeof input.label === 'string' ? cleanLabel : prev.label,
      model: typeof input.model === 'string' ? cleanModel : prev.model,
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : { baseUrl: undefined }),
      enabled: nextEnabled,
      encryptedKey: nextEncrypted,
      maskedKey: nextMasked,
      quotaCooldownUntil: clearErr ? null : prev.quotaCooldownUntil,
      lastError: clearErr ? null : prev.lastError,
      lastErrorAt: clearErr ? null : prev.lastErrorAt || null,
      updatedAt: nowIso
    };
  } else {
    targetId = `${providerKind}_${crypto.randomBytes(4).toString('hex')}`;
    const envKey = getEnvApiKeyForProvider(providerKind);
    if (!cleanKey && !envKey) {
      throw new Error(`API key is required for ${getDefaultLabelForProvider(providerKind)}`);
    }
    list.push({
      id: targetId,
      provider: providerKind,
      label: cleanLabel,
      model: cleanModel,
      ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
      priority: list.length,
      encryptedKey: cleanKey ? encryptAiApiKey(cleanKey) : '',
      maskedKey: cleanKey ? maskApiKey(cleanKey) : '',
      quotaCooldownUntil: null,
      lastError: null,
      lastErrorAt: null,
      lastSuccessAt: null,
      updatedAt: nowIso
    });
  }

  // Adding or editing a key clears global all-quota pause so the new/updated key is retried immediately
  if (providerKind === 'xkiro') {
    clearXkiroModelCooldowns();
  } else if (providerKind === 'groq') {
    clearGroqModelCooldowns();
  }
  clearProviderRateLimitHints();
  try {
    db.prepare(`DELETE FROM bot_settings WHERE setting_key = ?`).run(`ai_env_cd_${providerKind}`);
  } catch {}
  const sortedProviders = sortProvidersByOperationalHealth(list, nextActiveOnlineId);
  const nextCfg = saveAiInboxConfig({
    providers: sortedProviders,
    activeOnlineProviderId: nextActiveOnlineId,
    allQuotaPausedUntil: null,
    allQuotaLastTriggeredAt: null
  });
  const view = getSafeAiProviders().find((v) => v.id === targetId)!;
  return { config: nextCfg, provider: view };
}

export function deleteAiProviderConfig(id: string): { config: AiInboxConfig; deleted: boolean } {
  const cur = readAiInboxConfig();
  const cleanId = String(id || '').trim();
  const next = cur.providers.filter((p) => p.id !== cleanId);
  if (next.length === cur.providers.length) {
    return { config: cur, deleted: false };
  }
  const nextActiveOnlineId = cur.activeOnlineProviderId === cleanId ? null : cur.activeOnlineProviderId;
  const config = saveAiInboxConfig({
    providers: sortProvidersByOperationalHealth(next, nextActiveOnlineId),
    activeOnlineProviderId: nextActiveOnlineId,
    allQuotaPausedUntil: null,
    allQuotaLastTriggeredAt: null
  });
  return { config, deleted: true };
}

export function reorderAiProvidersConfig(orderedIds: string[]): AiInboxConfig {
  const cur = readAiInboxConfig();
  const byId = new Map(cur.providers.map((p) => [p.id, p]));
  const next: AiProviderRecord[] = [];
  for (const rawId of orderedIds) {
    const found = byId.get(String(rawId || '').trim());
    if (found) {
      next.push(found);
      byId.delete(found.id);
    }
  }
  for (const leftover of byId.values()) {
    next.push(leftover);
  }
  return saveAiInboxConfig({
    providers: next.map((p, idx) => ({ ...p, priority: idx }))
  });
}

export function setAiProviderAsPrimary(id: string): {
  config: AiInboxConfig;
  provider: SafeAiProviderView | null;
} {
  const cur = readAiInboxConfig();
  const cleanId = String(id || '').trim();
  const idx = cur.providers.findIndex((p) => p.id === cleanId);
  if (idx < 0) {
    return { config: cur, provider: null };
  }
  const list = cur.providers.slice();
  const [target] = list.splice(idx, 1);
  const promoted: AiProviderRecord = {
    ...target,
    enabled: true,
    quotaCooldownUntil: null,
    lastError: null,
    lastErrorAt: null,
    updatedAt: new Date().toISOString()
  };
  list.unshift(promoted);
  if (promoted.provider === 'xkiro') {
    clearXkiroModelCooldowns();
  } else if (promoted.provider === 'groq') {
    clearGroqModelCooldowns();
  }
  clearProviderRateLimitHints();
  const sorted = sortProvidersByOperationalHealth(list, cleanId, cleanId);
  const config = saveAiInboxConfig({
    providers: sorted,
    activeOnlineProviderId: cleanId,
    allQuotaPausedUntil: null,
    allQuotaLastTriggeredAt: null
  });
  const view = getSafeAiProviders().find((v) => v.id === cleanId) || null;
  return { config, provider: view };
}

export function clearAllAiCooldowns(): AiInboxConfig {
  const cur = readAiInboxConfig();
  clearXkiroModelCooldowns();
  clearGroqModelCooldowns();
  clearProviderRateLimitHints();
  try {
    db.prepare(`DELETE FROM bot_settings WHERE setting_key LIKE 'ai_env_cd_%'`).run();
  } catch {}
  const cleaned = cur.providers.map((p) => ({
    ...p,
    quotaCooldownUntil: null,
    lastError: null,
    lastErrorAt: null
  }));
  return saveAiInboxConfig({
    providers: sortProvidersByOperationalHealth(cleaned, cur.activeOnlineProviderId),
    allQuotaPausedUntil: null,
    allQuotaLastTriggeredAt: null
  });
}

export function markAiProviderExecutionResult(
  credId: string,
  provider: AiProviderKind,
  result: {
    ok: boolean;
    isHardQuota?: boolean;
    isRateLimit?: boolean;
    isAuth?: boolean;
    isQuota?: boolean;
    isToolValidationError?: boolean;
    cooldownMs?: number;
    errorSummary?: string;
  }
): void {
  if (credId === 'agent:gemini') return;
  if (credId === 'local:ollama') {
    localOnline = result.ok;
    return;
  }
  const nowIso = new Date().toISOString();
  if (result.ok) {
    providerRateLimitHints.delete(credId);
  } else {
    // Immediately deprioritize ANY failing entry so subsequent calls try healthy providers first
    const hintMs = result.isRateLimit
      ? result.cooldownMs || 15_000
      : Math.max(result.cooldownMs || 0, 45_000);
    markProviderRateLimitHint(credId, hintMs);
  }

  if (credId.startsWith('env:')) {
    const key = `ai_env_cd_${provider}`;
    try {
      if (result.ok) {
        db.prepare(`DELETE FROM bot_settings WHERE setting_key = ?`).run(key);
        const cur = readAiInboxConfig();
        const sortedProviders = sortProvidersByOperationalHealth(cur.providers, credId);
        saveAiInboxConfig({
          providers: sortedProviders,
          activeOnlineProviderId: credId,
          allQuotaPausedUntil: null,
          allQuotaLastTriggeredAt: null
        });
      } else {
        const cur = readAiInboxConfig();
        if (cur.activeOnlineProviderId === credId) {
          saveAiInboxConfig({ activeOnlineProviderId: null });
        }
        if (result.isHardQuota && result.cooldownMs && result.cooldownMs > 0) {
          // ONLY persist env provider cooldown on true daily/billing hard quota exhaustion
          const untilIso = new Date(Date.now() + result.cooldownMs).toISOString();
          db.prepare(
            `INSERT INTO bot_settings (setting_key, setting_value, category, updated_at)
             VALUES (?, ?, 'ai_cooldown', datetime('now'))
             ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = datetime('now')`
          ).run(key, untilIso);
        }
      }
    } catch {}
    return;
  }

  const cur = readAiInboxConfig();
  const idx = cur.providers.findIndex((p) => p.id === credId);
  if (idx < 0) return;
  const list = cur.providers.slice();
  const existing = list[idx];
  if (result.ok) {
    list[idx] = {
      ...existing,
      quotaCooldownUntil: null,
      lastError: null,
      lastErrorAt: null,
      lastSuccessAt: nowIso,
      updatedAt: nowIso
    };
    const sorted = sortProvidersByOperationalHealth(list, credId, credId);
    saveAiInboxConfig({
      providers: sorted,
      activeOnlineProviderId: credId,
      allQuotaPausedUntil: null,
      allQuotaLastTriggeredAt: null
    });
  } else {
    // ONLY persist quotaCooldownUntil on true hard quota (or explicit auth error) — NEVER on brief RPM rate limits or transient errors
    const shouldPersistCooldown =
      (result.isHardQuota === true || result.isAuth === true) &&
      Boolean(result.cooldownMs && result.cooldownMs > 0);
    const untilIso = shouldPersistCooldown
      ? new Date(Date.now() + (result.cooldownMs || 0)).toISOString()
      : null;
    list[idx] = {
      ...existing,
      quotaCooldownUntil: untilIso,
      lastError: result.errorSummary
        ? String(result.errorSummary).slice(0, 160)
        : existing.lastError || 'Provider failed',
      lastErrorAt: nowIso,
      updatedAt: nowIso
    };
    const nextActiveOnlineId = cur.activeOnlineProviderId === credId ? null : cur.activeOnlineProviderId;
    const sorted = sortProvidersByOperationalHealth(list, nextActiveOnlineId);
    saveAiInboxConfig({
      providers: sorted,
      activeOnlineProviderId: nextActiveOnlineId
    });
  }
}

export function getAiQuotaPauseState(nowMs = Date.now()): {
  paused: boolean;
  until: string | null;
  remainingSeconds: number;
} {
  const cfg = readAiInboxConfig();
  const creds = getOrderedActiveAiCredentials(nowMs);
  // If any provider is available right now, chatting is NOT paused!
  if (creds.available.length > 0) {
    return { paused: false, until: null, remainingSeconds: 0 };
  }
  // Only paused if ALL configured providers exhausted true daily/credit hard quota AND allQuotaPausedUntil is active
  if (creds.totalConfiguredCount > 0 && creds.hardQuotaCooldownCount >= creds.totalConfiguredCount) {
    const untilMs = cfg.allQuotaPausedUntil ? Date.parse(cfg.allQuotaPausedUntil) : 0;
    if (untilMs && Number.isFinite(untilMs) && untilMs > nowMs) {
      return {
        paused: true,
        until: cfg.allQuotaPausedUntil,
        remainingSeconds: Math.max(1, Math.ceil((untilMs - nowMs) / 1000))
      };
    }
  }
  return { paused: false, until: null, remainingSeconds: 0 };
}

export function setAllAiQuotaPaused(durationMs = 5 * 60_000): {
  until: string;
  transitioned: boolean;
} {
  const cur = readAiInboxConfig();
  const prevMs = cur.allQuotaPausedUntil ? Date.parse(cur.allQuotaPausedUntil) : 0;
  const wasActive = Boolean(prevMs && Number.isFinite(prevMs) && prevMs > Date.now());
  const until = new Date(Date.now() + Math.max(30_000, durationMs)).toISOString();
  saveAiInboxConfig({
    allQuotaPausedUntil: until,
    allQuotaLastTriggeredAt: new Date().toISOString()
  });
  return { until, transitioned: !wasActive };
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export function isSqliteCorruptError(err: unknown): boolean {
  if (!err) return false;
  const e = err as any;
  const code = String(e?.code || '').toUpperCase();
  const errcode = Number(e?.errcode);
  const msg = String(e?.message || e || '').toLowerCase();
  return (
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_NOTADB' ||
    errcode === 11 ||
    errcode === 26 ||
    msg.includes('database disk image is malformed') ||
    msg.includes('sqlite_corrupt') ||
    msg.includes('file is not a database') ||
    msg.includes('malformed')
  );
}

const dbPostInitHooks: Array<() => void> = [];

export function registerDbPostInitHook(fn: () => void): void {
  if (typeof fn === 'function' && !dbPostInitHooks.includes(fn)) {
    dbPostInitHooks.push(fn);
  }
}

function applyMainDbPragmas(targetDb: InstanceType<typeof DatabaseSync>): void {
  targetDb.exec(
    'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA cache_size = -32000;'
  );
}

function verifyMainDbQuickCheck(targetDb: InstanceType<typeof DatabaseSync>): void {
  const rows = targetDb.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
  const status = String(rows?.[0]?.quick_check || '').trim().toLowerCase();
  if (status !== 'ok') {
    throw new Error(`database disk image is malformed (quick_check: ${status || 'failed'})`);
  }
}

function initializeMainDbSchema(targetDb: InstanceType<typeof DatabaseSync>): void {
  applyMainDbPragmas(targetDb);
  targetDb.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS premium_emojis (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      custom_emoji_id TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      fallback_emoji TEXT NOT NULL DEFAULT '✨',
      category_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS post_emoji_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      standard_emoji TEXT NOT NULL,
      custom_emoji_id TEXT NOT NULL,
      fallback_emoji TEXT NOT NULL DEFAULT '✨',
      priority INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(standard_emoji, custom_emoji_id)
    );

    CREATE TABLE IF NOT EXISTS bot_emoji_mappings (
      standard_emoji_key TEXT PRIMARY KEY,
      standard_emoji TEXT NOT NULL,
      custom_emoji_id TEXT NOT NULL,
      fallback_emoji TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bot_users (
      user_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      username TEXT,
      last_seen TEXT NOT NULL DEFAULT (datetime('now')),
      banned INTEGER NOT NULL DEFAULT 0,
      uses INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS feedback_campaigns (
      id TEXT PRIMARY KEY,
      creator_id INTEGER NOT NULL,
      prompt_text TEXT NOT NULL,
      buttons_json TEXT NOT NULL DEFAULT '[]',
      per_row INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'draft',
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS feedback_responses (
      campaign_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      button_index INTEGER NOT NULL,
      button_label TEXT NOT NULL,
      comment TEXT,
      chat_id TEXT,
      message_id INTEGER,
      responded_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (campaign_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS post_drafts (
      admin_id INTEGER PRIMARY KEY,
      step TEXT NOT NULL DEFAULT 'idle',
      media_type TEXT NOT NULL DEFAULT 'none',
      media_file_id TEXT,
      raw_text TEXT NOT NULL DEFAULT '',
      raw_entities_json TEXT NOT NULL DEFAULT '[]',
      rendered_text TEXT NOT NULL DEFAULT '',
      rendered_entities_json TEXT NOT NULL DEFAULT '[]',
      used_combinations_json TEXT NOT NULL DEFAULT '[]',
      custom_buttons_json TEXT NOT NULL DEFAULT '[]',
      btn_draft_json TEXT NOT NULL DEFAULT '{}',
      pending_bot_emoji TEXT,
      panel_chat_id INTEGER,
      panel_message_id INTEGER,
      panel_is_media INTEGER NOT NULL DEFAULT 0,
      preview_message_id INTEGER,
      posted_chat_id TEXT,
      posted_message_id INTEGER,
      posted_target_title TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_targets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      chat_id TEXT NOT NULL,
      chat_type TEXT NOT NULL DEFAULT 'channel',
      title TEXT NOT NULL,
      username TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, chat_id)
    );

    CREATE TABLE IF NOT EXISTS force_sub_chats (
      chat_id TEXT PRIMARY KEY,
      username TEXT,
      title TEXT NOT NULL,
      invite_link TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS join_requests (
      chat_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      requested_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (chat_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS admin_accounts (
      admin_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      username TEXT,
      password_hash TEXT NOT NULL,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      is_super INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      remember INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bot_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      updated_by INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_role TEXT NOT NULL DEFAULT 'system',
      actor_id TEXT,
      actor_name TEXT,
      action_type TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      target_name TEXT,
      details TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at ON activity_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_action_type ON activity_logs(action_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_target ON activity_logs(target_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS polls (
      id TEXT PRIMARY KEY,
      creator_id INTEGER NOT NULL,
      channel_id TEXT NOT NULL,
      channel_title TEXT NOT NULL DEFAULT '',
      channel_username TEXT,
      channel_message_id INTEGER NOT NULL,
      media_type TEXT NOT NULL DEFAULT 'none',
      media_file_id TEXT,
      raw_text TEXT NOT NULL DEFAULT '',
      raw_entities_json TEXT NOT NULL DEFAULT '[]',
      rendered_text TEXT NOT NULL DEFAULT '',
      rendered_entities_json TEXT NOT NULL DEFAULT '[]',
      buttons_json TEXT NOT NULL DEFAULT '[]',
      text_style TEXT NOT NULL DEFAULT 'none',
      status TEXT NOT NULL DEFAULT 'published',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_polls_creator ON polls(creator_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS poll_votes (
      poll_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      button_index INTEGER NOT NULL,
      voted_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (poll_id, user_id),
      FOREIGN KEY (poll_id) REFERENCES polls(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_poll_votes_poll_btn ON poll_votes(poll_id, button_index);

    CREATE TABLE IF NOT EXISTS poll_drafts (
      user_id INTEGER PRIMARY KEY,
      step TEXT NOT NULL DEFAULT 'idle',
      media_type TEXT NOT NULL DEFAULT 'none',
      media_file_id TEXT,
      raw_text TEXT NOT NULL DEFAULT '',
      raw_entities_json TEXT NOT NULL DEFAULT '[]',
      rendered_text TEXT NOT NULL DEFAULT '',
      rendered_entities_json TEXT NOT NULL DEFAULT '[]',
      buttons_json TEXT NOT NULL DEFAULT '[]',
      text_style TEXT NOT NULL DEFAULT 'none',
      pending_btn_json TEXT NOT NULL DEFAULT '{}',
      editing_poll_id TEXT,
      panel_chat_id INTEGER,
      panel_message_id INTEGER,
      panel_is_media INTEGER NOT NULL DEFAULT 0,
      preview_message_id INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  for (const col of [
    'ALTER TABLE post_drafts ADD COLUMN pending_bot_emoji TEXT',
    'ALTER TABLE post_drafts ADD COLUMN panel_chat_id INTEGER',
    'ALTER TABLE post_drafts ADD COLUMN panel_message_id INTEGER',
    'ALTER TABLE post_drafts ADD COLUMN panel_is_media INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE post_drafts ADD COLUMN preview_message_id INTEGER',
    'ALTER TABLE post_drafts ADD COLUMN posted_chat_id TEXT',
    'ALTER TABLE post_drafts ADD COLUMN posted_message_id INTEGER',
    'ALTER TABLE post_drafts ADD COLUMN posted_target_title TEXT',
    "ALTER TABLE post_drafts ADD COLUMN custom_buttons_json TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE post_drafts ADD COLUMN btn_draft_json TEXT NOT NULL DEFAULT '{}'",
    'ALTER TABLE bot_users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE bot_users ADD COLUMN uses INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE polls ADD COLUMN text_style TEXT NOT NULL DEFAULT 'none'",
    "ALTER TABLE poll_drafts ADD COLUMN text_style TEXT NOT NULL DEFAULT 'none'",
    "ALTER TABLE poll_drafts ADD COLUMN pending_btn_json TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE poll_drafts ADD COLUMN editing_poll_id TEXT"
  ]) {
    try {
      targetDb.exec(col);
    } catch (_) {}
  }

  targetDb.prepare(`INSERT OR IGNORE INTO categories (name) VALUES (?)`).run('General');
}

interface SalvagedTables {
  categories: any[];
  premium_emojis: any[];
  post_emoji_mappings: any[];
  bot_emoji_mappings: any[];
  bot_users: any[];
  force_sub_chats: any[];
  admin_accounts: any[];
  bot_settings: any[];
  user_targets: any[];
  bot_message_templates: any[];
  bot_button_templates: any[];
  polls: any[];
  poll_votes: any[];
  poll_drafts: any[];
}

function salvageIntactTables(sourceDb: InstanceType<typeof DatabaseSync> | null): SalvagedTables {
  const out: SalvagedTables = {
    categories: [],
    premium_emojis: [],
    post_emoji_mappings: [],
    bot_emoji_mappings: [],
    bot_users: [],
    force_sub_chats: [],
    admin_accounts: [],
    bot_settings: [],
    user_targets: [],
    bot_message_templates: [],
    bot_button_templates: [],
    polls: [],
    poll_votes: [],
    poll_drafts: []
  };
  if (!sourceDb) return out;
  const readAll = (sql: string): any[] => {
    try {
      return sourceDb.prepare(sql).all() as any[];
    } catch {
      return [];
    }
  };
  out.categories = readAll(`SELECT id, name, created_at FROM categories`);
  out.premium_emojis = readAll(`SELECT custom_emoji_id, label, fallback_emoji, category_id, created_at FROM premium_emojis`);
  out.post_emoji_mappings = readAll(`SELECT standard_emoji, custom_emoji_id, fallback_emoji, priority, created_at FROM post_emoji_mappings`);
  out.bot_emoji_mappings = readAll(`SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at FROM bot_emoji_mappings`);
  out.bot_users = readAll(`SELECT user_id, name, username, last_seen, banned, uses FROM bot_users`);
  out.force_sub_chats = readAll(`SELECT chat_id, username, title, invite_link, created_at FROM force_sub_chats`);
  out.admin_accounts = readAll(`SELECT admin_id, name, username, password_hash, permissions_json, is_super, created_at, updated_at FROM admin_accounts`);
  out.bot_settings = readAll(`SELECT setting_key, setting_value, category, updated_by, updated_at FROM bot_settings`);
  out.user_targets = readAll(`SELECT user_id, chat_id, chat_type, title, username, created_at FROM user_targets`);
  out.bot_message_templates = readAll(`SELECT template_key, label, category, text, default_text, variables_json, updated_at FROM bot_message_templates`);
  out.bot_button_templates = readAll(`SELECT button_key, kind, group_name, label, emoji, style, default_label, default_emoji, default_style, updated_at FROM bot_button_templates`);
  out.polls = readAll(
    `SELECT id, creator_id, channel_id, channel_title, channel_username, channel_message_id, media_type, media_file_id, raw_text, raw_entities_json, rendered_text, rendered_entities_json, buttons_json, text_style, status, created_at, updated_at FROM polls`
  );
  out.poll_votes = readAll(`SELECT poll_id, user_id, button_index, voted_at FROM poll_votes`);
  out.poll_drafts = readAll(
    `SELECT user_id, step, media_type, media_file_id, raw_text, raw_entities_json, rendered_text, rendered_entities_json, buttons_json, text_style, pending_btn_json, panel_chat_id, panel_message_id, panel_is_media, preview_message_id, updated_at FROM poll_drafts`
  );
  return out;
}

function restoreSalvagedTables(targetDb: InstanceType<typeof DatabaseSync>, salvaged: SalvagedTables): void {
  const safeInsert = (rows: any[], sql: string, mapRow: (r: any) => any[]) => {
    if (!rows.length) return;
    try {
      const stmt = targetDb.prepare(sql);
      for (const r of rows) {
        try {
          stmt.run(...mapRow(r));
        } catch {}
      }
    } catch {}
  };

  safeInsert(
    salvaged.categories,
    `INSERT OR IGNORE INTO categories (id, name, created_at) VALUES (?, ?, COALESCE(?, datetime('now')))`,
    (r) => [r.id, r.name, r.created_at]
  );
  safeInsert(
    salvaged.premium_emojis,
    `INSERT OR IGNORE INTO premium_emojis (custom_emoji_id, label, fallback_emoji, category_id, created_at) VALUES (?, ?, COALESCE(?, '✨'), COALESCE(?, 1), COALESCE(?, datetime('now')))`,
    (r) => [r.custom_emoji_id, r.label, r.fallback_emoji, r.category_id, r.created_at]
  );
  safeInsert(
    salvaged.post_emoji_mappings,
    `INSERT OR IGNORE INTO post_emoji_mappings (standard_emoji, custom_emoji_id, fallback_emoji, priority, created_at) VALUES (?, ?, COALESCE(?, '✨'), COALESCE(?, 0), COALESCE(?, datetime('now')))`,
    (r) => [r.standard_emoji, r.custom_emoji_id, r.fallback_emoji, r.priority, r.created_at]
  );
  safeInsert(
    salvaged.bot_emoji_mappings,
    `INSERT OR REPLACE INTO bot_emoji_mappings (standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at) VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`,
    (r) => [r.standard_emoji_key, r.standard_emoji, r.custom_emoji_id, r.fallback_emoji, r.updated_at]
  );
  safeInsert(
    salvaged.bot_users,
    `INSERT OR IGNORE INTO bot_users (user_id, name, username, last_seen, banned, uses) VALUES (?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, 0), COALESCE(?, 0))`,
    (r) => [r.user_id, r.name, r.username ?? null, r.last_seen, r.banned, r.uses]
  );
  safeInsert(
    salvaged.force_sub_chats,
    `INSERT OR IGNORE INTO force_sub_chats (chat_id, username, title, invite_link, created_at) VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))`,
    (r) => [r.chat_id, r.username ?? null, r.title, r.invite_link ?? null, r.created_at]
  );
  safeInsert(
    salvaged.admin_accounts,
    `INSERT OR IGNORE INTO admin_accounts (admin_id, name, username, password_hash, permissions_json, is_super, created_at, updated_at) VALUES (?, COALESCE(?, ''), ?, ?, COALESCE(?, '{}'), COALESCE(?, 0), COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))`,
    (r) => [r.admin_id, r.name, r.username ?? null, r.password_hash, r.permissions_json, r.is_super, r.created_at, r.updated_at]
  );
  safeInsert(
    salvaged.bot_settings,
    `INSERT OR IGNORE INTO bot_settings (setting_key, setting_value, category, updated_by, updated_at) VALUES (?, COALESCE(?, ''), COALESCE(?, 'general'), ?, COALESCE(?, datetime('now')))`,
    (r) => [r.setting_key, r.setting_value, r.category, r.updated_by ?? null, r.updated_at]
  );
  safeInsert(
    salvaged.user_targets,
    `INSERT OR IGNORE INTO user_targets (user_id, chat_id, chat_type, title, username, created_at) VALUES (?, ?, COALESCE(?, 'channel'), ?, ?, COALESCE(?, datetime('now')))`,
    (r) => [r.user_id, r.chat_id, r.chat_type, r.title, r.username ?? null, r.created_at]
  );
  safeInsert(
    salvaged.bot_message_templates,
    `INSERT OR REPLACE INTO bot_message_templates (template_key, label, category, text, default_text, variables_json, updated_at) VALUES (?, ?, ?, ?, ?, COALESCE(?, '[]'), COALESCE(?, datetime('now')))`,
    (r) => [r.template_key, r.label, r.category, r.text, r.default_text, r.variables_json, r.updated_at]
  );
  safeInsert(
    salvaged.bot_button_templates,
    `INSERT OR REPLACE INTO bot_button_templates (button_key, kind, group_name, label, emoji, style, default_label, default_emoji, default_style, updated_at) VALUES (?, ?, ?, ?, COALESCE(?, ''), COALESCE(?, 'primary'), ?, COALESCE(?, ''), COALESCE(?, 'primary'), COALESCE(?, datetime('now')))`,
    (r) => [r.button_key, r.kind, r.group_name, r.label, r.emoji, r.style, r.default_label, r.default_emoji, r.default_style, r.updated_at]
  );
  safeInsert(
    salvaged.polls,
    `INSERT OR IGNORE INTO polls (id, creator_id, channel_id, channel_title, channel_username, channel_message_id, media_type, media_file_id, raw_text, raw_entities_json, rendered_text, rendered_entities_json, buttons_json, text_style, status, created_at, updated_at) VALUES (?, ?, ?, COALESCE(?, ''), ?, ?, COALESCE(?, 'none'), ?, COALESCE(?, ''), COALESCE(?, '[]'), COALESCE(?, ''), COALESCE(?, '[]'), COALESCE(?, '[]'), COALESCE(?, 'none'), COALESCE(?, 'published'), COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))`,
    (r) => [
      r.id,
      r.creator_id,
      r.channel_id,
      r.channel_title,
      r.channel_username ?? null,
      r.channel_message_id,
      r.media_type,
      r.media_file_id ?? null,
      r.raw_text,
      r.raw_entities_json,
      r.rendered_text,
      r.rendered_entities_json,
      r.buttons_json,
      r.text_style ?? 'none',
      r.status,
      r.created_at,
      r.updated_at
    ]
  );
  safeInsert(
    salvaged.poll_votes,
    `INSERT OR IGNORE INTO poll_votes (poll_id, user_id, button_index, voted_at) VALUES (?, ?, ?, COALESCE(?, datetime('now')))`,
    (r) => [r.poll_id, r.user_id, r.button_index, r.voted_at]
  );
  safeInsert(
    salvaged.poll_drafts,
    `INSERT OR REPLACE INTO poll_drafts (user_id, step, media_type, media_file_id, raw_text, raw_entities_json, rendered_text, rendered_entities_json, buttons_json, text_style, pending_btn_json, panel_chat_id, panel_message_id, panel_is_media, preview_message_id, updated_at) VALUES (?, COALESCE(?, 'idle'), COALESCE(?, 'none'), ?, COALESCE(?, ''), COALESCE(?, '[]'), COALESCE(?, ''), COALESCE(?, '[]'), COALESCE(?, '[]'), COALESCE(?, 'none'), COALESCE(?, '{}'), ?, ?, COALESCE(?, 0), ?, COALESCE(?, datetime('now')))`,
    (r) => [
      r.user_id,
      r.step,
      r.media_type,
      r.media_file_id ?? null,
      r.raw_text,
      r.raw_entities_json,
      r.rendered_text,
      r.rendered_entities_json,
      r.buttons_json,
      r.text_style ?? 'none',
      r.pending_btn_json ?? '{}',
      r.panel_chat_id ?? null,
      r.panel_message_id ?? null,
      r.panel_is_media,
      r.preview_message_id ?? null,
      r.updated_at
    ]
  );
}

function backupCorruptedDbFiles(dbFilePath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupMainPath = `${dbFilePath}.corrupt.${stamp}.bak`;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${dbFilePath}${suffix}`;
    const dst = `${dbFilePath}${suffix}.corrupt.${stamp}.bak`;
    try {
      if (fs.existsSync(src)) {
        fs.renameSync(src, dst);
      }
    } catch {
      try {
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dst);
          fs.unlinkSync(src);
        }
      } catch {}
    }
  }
  return backupMainPath;
}

export let rawDb!: InstanceType<typeof DatabaseSync>;
let isRecoveringMainDb = false;

export function recoverCorruptedMainDb(reason = 'runtime', sourceErr?: unknown): void {
  if (isRecoveringMainDb) return;
  isRecoveringMainDb = true;
  try {
    let salvaged: SalvagedTables = salvageIntactTables(null);
    if (rawDb) {
      salvaged = salvageIntactTables(rawDb);
      try {
        rawDb.close();
      } catch {}
    } else if (fs.existsSync(DB_PATH)) {
      try {
        const probe = new DatabaseSync(DB_PATH);
        salvaged = salvageIntactTables(probe);
        try {
          probe.close();
        } catch {}
      } catch {}
    }

    const backupPath = backupCorruptedDbFiles(DB_PATH);
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    rawDb = new DatabaseSync(DB_PATH);
    initializeMainDbSchema(rawDb);

    for (const hook of dbPostInitHooks) {
      try {
        hook();
      } catch {}
    }

    restoreSalvagedTables(rawDb, salvaged);
    try {
      invalidateEmojiCache();
    } catch {}
    console.warn(
      `[DB RECOVERY] Backed up corrupted database to ${path.basename(backupPath)} and recreated clean schema (${reason}: ${(sourceErr as any)?.message || 'SQLite integrity error'}).`
    );
  } finally {
    isRecoveringMainDb = false;
  }
}

function openAndValidateMainDb(): void {
  try {
    rawDb = new DatabaseSync(DB_PATH);
    applyMainDbPragmas(rawDb);
    verifyMainDbQuickCheck(rawDb);
    initializeMainDbSchema(rawDb);
  } catch (err) {
    if (isSqliteCorruptError(err)) {
      recoverCorruptedMainDb('startup', err);
      return;
    }
    throw err;
  }
}

openAndValidateMainDb();

type SqlParam = string | number | bigint | Uint8Array | null;
type NamedParams = Record<string, SqlParam>;

function normalizeArgs(args: unknown[]): unknown[] {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const out: NamedParams = {};
    for (const [k, v] of Object.entries(args[0] as Record<string, SqlParam>)) {
      out['@' + k] = v;
    }
    return [out];
  }
  return args;
}

export const db = {
  exec: (sql: string) => {
    try {
      return rawDb.exec(sql);
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        recoverCorruptedMainDb('exec', err);
        return rawDb.exec(sql);
      }
      throw err;
    }
  },
  close: () => {
    try {
      rawDb.close();
    } catch {}
  },
  prepare: (sql: string) => {
    const execWithRecovery = <T>(
      fn: (stmt: ReturnType<InstanceType<typeof DatabaseSync>['prepare']>) => T
    ): T => {
      try {
        const stmt = rawDb.prepare(sql);
        return fn(stmt);
      } catch (err) {
        if (isSqliteCorruptError(err)) {
          recoverCorruptedMainDb('query', err);
          const retryStmt = rawDb.prepare(sql);
          return fn(retryStmt);
        }
        throw err;
      }
    };
    return {
      run: (...a: unknown[]) => execWithRecovery((stmt) => stmt.run(...(normalizeArgs(a) as any[]))),
      get: (...a: unknown[]) => execWithRecovery((stmt) => stmt.get(...(normalizeArgs(a) as any[])) as any),
      all: (...a: unknown[]) => execWithRecovery((stmt) => stmt.all(...(normalizeArgs(a) as any[])) as any[])
    };
  }
};

export const getDefaultCategory = () =>
  db.prepare(`SELECT * FROM categories ORDER BY id ASC LIMIT 1`).get() as { id: number; name: string };

export function normKey(e: string | null | undefined): string {
  return String(e || '').replace(/[\uFE0E\uFE0F]/g, '').trim();
}

// Shared emoji memory cache for the bot + admin panel
export interface EmojiCandidate {
  custom_emoji_id: string;
  fallback_emoji: string;
}

export interface BotEmojiRow {
  standard_emoji_key: string;
  standard_emoji: string;
  custom_emoji_id: string;
  fallback_emoji: string;
  updated_at?: string;
}

let emojiCacheDirty = true;
export const exactPostMapIndex = new Map<string, EmojiCandidate[]>();
export const exactVaultIndex = new Map<string, EmojiCandidate[]>();
export const allCandidatePool: EmojiCandidate[] = [];
export const candidateLookupCache = new Map<string, EmojiCandidate[]>();
export const botEmojiMemoryMap = new Map<string, BotEmojiRow>();

export function invalidateEmojiCache(): void {
  emojiCacheDirty = true;
  candidateLookupCache.clear();
}

export function rebuildEmojiMemoryCache(): void {
  exactPostMapIndex.clear();
  exactVaultIndex.clear();
  allCandidatePool.length = 0;
  candidateLookupCache.clear();
  botEmojiMemoryMap.clear();

  const seenGlobal = new Set<string>();

  const pushToMap = (map: Map<string, EmojiCandidate[]>, key: string, item: EmojiCandidate) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    if (!arr.some((x) => x.custom_emoji_id === item.custom_emoji_id)) {
      arr.push(item);
    }
  };

  const postMaps = db
    .prepare(`SELECT standard_emoji, custom_emoji_id, fallback_emoji FROM post_emoji_mappings ORDER BY priority DESC, id ASC`)
    .all() as Array<{ standard_emoji: string; custom_emoji_id: string; fallback_emoji: string }>;

  for (const m of postMaps) {
    if (!m.custom_emoji_id) continue;
    const idStr = String(m.custom_emoji_id);
    const item: EmojiCandidate = {
      custom_emoji_id: idStr,
      fallback_emoji: m.fallback_emoji || m.standard_emoji || '✨'
    };
    const k1 = normKey(m.standard_emoji);
    const k2 = normKey(m.fallback_emoji);
    if (k1) pushToMap(exactPostMapIndex, k1, item);
    if (k2 && k2 !== k1) pushToMap(exactPostMapIndex, k2, item);

    if (!seenGlobal.has(idStr)) {
      seenGlobal.add(idStr);
      allCandidatePool.push(item);
    }
  }

  const vault = db
    .prepare(`SELECT custom_emoji_id, fallback_emoji FROM premium_emojis ORDER BY id ASC`)
    .all() as Array<{ custom_emoji_id: string; fallback_emoji: string }>;

  for (const v of vault) {
    if (!v.custom_emoji_id) continue;
    const idStr = String(v.custom_emoji_id);
    const item: EmojiCandidate = {
      custom_emoji_id: idStr,
      fallback_emoji: v.fallback_emoji || '✨'
    };
    const kv = normKey(v.fallback_emoji);
    if (kv) pushToMap(exactVaultIndex, kv, item);

    if (!seenGlobal.has(idStr)) {
      seenGlobal.add(idStr);
      allCandidatePool.push(item);
    }
  }

  const botMaps = db
    .prepare(`SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji FROM bot_emoji_mappings`)
    .all() as BotEmojiRow[];

  for (const bm of botMaps) {
    const kFromKey = normKey(bm.standard_emoji_key);
    const kFromEmoji = normKey(bm.standard_emoji);
    const rawKey = String(bm.standard_emoji_key || '').trim();
    if (kFromKey) botEmojiMemoryMap.set(kFromKey, bm);
    if (kFromEmoji) botEmojiMemoryMap.set(kFromEmoji, bm);
    if (rawKey) botEmojiMemoryMap.set(rawKey, bm);
  }

  emojiCacheDirty = false;
}

export function ensureEmojiCacheReady(): void {
  if (emojiCacheDirty) {
    rebuildEmojiMemoryCache();
  }
}

export function getForceSubChats() {
  return db
    .prepare(`SELECT chat_id, username, title, invite_link, created_at FROM force_sub_chats ORDER BY rowid ASC`)
    .all() as Array<{
    chat_id: string;
    username: string | null;
    title: string;
    invite_link: string | null;
    created_at: string;
  }>;
}

export function parseTelegramLinkOrId(input: string) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  if (/^-?\d+$/.test(raw)) {
    return { chatId: String(raw), username: null, inviteLink: null };
  }

  const privMatch = raw.match(/(?:https?:\/\/)?t\.me\/c\/(\d+)(?:\/\d+)?/i);
  if (privMatch && privMatch[1]) {
    return { chatId: `-100${privMatch[1]}`, username: null, inviteLink: null };
  }

  const invMatch = raw.match(/(?:https?:\/\/)?t\.me\/(\+[^\s/?#]+|joinchat\/[^\s/?#]+)/i);
  if (invMatch && invMatch[0]) {
    const fullUrl = invMatch[0].startsWith('http') ? invMatch[0] : `https://${invMatch[0]}`;
    return { chatId: null, username: null, inviteLink: fullUrl };
  }

  const pubUrlMatch = raw.match(/(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{3,})(?:\/\d+)?/i);
  if (pubUrlMatch && pubUrlMatch[1] && pubUrlMatch[1].toLowerCase() !== 'c') {
    const uname = `@${pubUrlMatch[1]}`;
    return { chatId: uname, username: uname, inviteLink: `https://t.me/${pubUrlMatch[1]}` };
  }

  const cleanAt = raw.startsWith('@') ? raw : `@${raw}`;
  if (/^@[A-Za-z0-9_]{3,}$/.test(cleanAt)) {
    return { chatId: cleanAt, username: cleanAt, inviteLink: `https://t.me/${cleanAt.slice(1)}` };
  }

  return null;
}

export function isUserBanned(userId: number | string | null | undefined): boolean {
  if (!userId || isAuthorizedAdmin(userId)) return false;
  const row = db.prepare(`SELECT banned FROM bot_users WHERE user_id = ?`).get(Number(userId)) as
    | { banned: number }
    | undefined;
  return Boolean(row && row.banned);
}

export function incrementUserUses(userId: number | string | null | undefined): void {
  if (!userId) return;
  db.prepare(`UPDATE bot_users SET uses = COALESCE(uses, 0) + 1, last_seen = datetime('now') WHERE user_id = ?`).run(
    Number(userId)
  );
}

export const ALL_PERMISSION_KEYS = [
  'dashboard',
  'force_sub',
  'users',
  'emoji',
  'templates',
  'admins'
] as const;

export type AdminPermissionKey = (typeof ALL_PERMISSION_KEYS)[number];
export type AdminPermissions = Record<AdminPermissionKey, boolean>;

export function buildFullPermissions(): AdminPermissions {
  return {
    dashboard: true,
    force_sub: true,
    users: true,
    emoji: true,
    templates: true,
    admins: true
  };
}

export function normalizePermissions(input: unknown, fallbackAll = false): AdminPermissions {
  const src = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const out = {} as AdminPermissions;
  for (const key of ALL_PERMISSION_KEYS) {
    out[key] = typeof src[key] === 'boolean' ? Boolean(src[key]) : fallbackAll;
  }
  return out;
}

export function parsePermissionsJson(raw: string | null | undefined, isSuper = false): AdminPermissions {
  if (isSuper) return buildFullPermissions();
  try {
    return normalizePermissions(JSON.parse(String(raw || '{}')), false);
  } catch {
    return normalizePermissions({}, false);
  }
}

export interface AdminAccessInfo {
  isAdmin: boolean;
  isSuper: boolean;
  isEnvOwner: boolean;
  adminId: string | null;
  permissions: AdminPermissions;
}

export function getAdminAccess(userId: number | string | null | undefined): AdminAccessInfo {
  const raw = String(userId ?? '').trim();
  const emptyPerms = normalizePermissions({}, false);
  if (!raw) {
    return { isAdmin: false, isSuper: false, isEnvOwner: false, adminId: null, permissions: emptyPerms };
  }

  const normalizedNumeric = /^\d{1,20}$/.test(raw) ? String(Number(raw)) : '';
  if (normalizedNumeric && isEnvAdmin(Number(normalizedNumeric))) {
    return {
      isAdmin: true,
      isSuper: true,
      isEnvOwner: true,
      adminId: normalizedNumeric,
      permissions: buildFullPermissions()
    };
  }

  const row = normalizedNumeric
    ? (db
        .prepare(
          `SELECT admin_id, permissions_json, is_super
           FROM admin_accounts
           WHERE TRIM(admin_id) = ? OR (admin_id GLOB '[0-9]*' AND CAST(admin_id AS INTEGER) = ?)
           LIMIT 1`
        )
        .get(normalizedNumeric, Number(normalizedNumeric)) as
        | { admin_id: string; permissions_json: string; is_super: number }
        | undefined)
    : (db
        .prepare(
          `SELECT admin_id, permissions_json, is_super
           FROM admin_accounts
           WHERE TRIM(admin_id) = ?
           LIMIT 1`
        )
        .get(raw) as
        | { admin_id: string; permissions_json: string; is_super: number }
        | undefined);

  if (!row) {
    return { isAdmin: false, isSuper: false, isEnvOwner: false, adminId: null, permissions: emptyPerms };
  }

  const isSuper = Boolean(row.is_super) || isEnvAdmin(row.admin_id);
  const permissions = parsePermissionsJson(row.permissions_json, isSuper);
  const hasAnyPerm = isSuper || ALL_PERMISSION_KEYS.some((k) => Boolean(permissions[k]));
  return {
    isAdmin: hasAnyPerm,
    isSuper,
    isEnvOwner: isEnvAdmin(row.admin_id),
    adminId: String(row.admin_id),
    permissions
  };
}

export function getAdminPermissions(userId: number | string | null | undefined): AdminPermissions {
  return getAdminAccess(userId).permissions;
}

export function isAuthorizedAdmin(
  userId: number | string | null | undefined,
  requiredPermission?: AdminPermissionKey | AdminPermissionKey[]
): boolean {
  const access = getAdminAccess(userId);
  if (!access.isAdmin) return false;
  if (!requiredPermission) return true;
  if (access.isSuper) return true;
  if (Array.isArray(requiredPermission)) {
    return requiredPermission.some((perm) => Boolean(access.permissions[perm]));
  }
  return Boolean(access.permissions[requiredPermission]);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  try {
    const keyBuf = Buffer.from(hexKey, 'hex');
    const derived = crypto.scryptSync(password, salt, keyBuf.length);
    if (derived.length !== keyBuf.length) return false;
    return crypto.timingSafeEqual(derived, keyBuf);
  } catch {
    return false;
  }
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

export interface BotSettingItem {
  key: string;
  value: string;
  category: string;
  updatedBy: number | null;
  updatedAt: string;
}

function mapBotSettingRow(row: any): BotSettingItem {
  return {
    key: String(row.setting_key),
    value: String(row.setting_value ?? ''),
    category: String(row.category || 'general'),
    updatedBy: row.updated_by != null ? Number(row.updated_by) : null,
    updatedAt: String(row.updated_at || '')
  };
}

export function listBotSettings(category?: string, limit = 100): BotSettingItem[] {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const cleanCat = String(category || '').trim();
  const rows = cleanCat
    ? (db
        .prepare(
          `SELECT setting_key, setting_value, category, updated_by, updated_at
           FROM bot_settings
           WHERE LOWER(category) = LOWER(?)
           ORDER BY updated_at DESC, setting_key ASC
           LIMIT ?`
        )
        .all(cleanCat, safeLimit) as any[])
    : (db
        .prepare(
          `SELECT setting_key, setting_value, category, updated_by, updated_at
           FROM bot_settings
           ORDER BY updated_at DESC, setting_key ASC
           LIMIT ?`
        )
        .all(safeLimit) as any[]);
  return rows.map(mapBotSettingRow);
}

export function getBotSetting(key: string): BotSettingItem | null {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return null;
  const row = db
    .prepare(
      `SELECT setting_key, setting_value, category, updated_by, updated_at
       FROM bot_settings
       WHERE setting_key = ?`
    )
    .get(cleanKey);
  return row ? mapBotSettingRow(row) : null;
}

export function setBotSetting(
  key: string,
  value: string,
  category = 'general',
  updatedBy?: number | null
): BotSettingItem {
  const cleanKey = String(key || '').trim().slice(0, 120);
  if (!cleanKey) {
    throw new Error('Setting key cannot be empty');
  }
  const cleanVal = String(value ?? '').slice(0, 4000);
  const cleanCat = String(category || 'general').trim().slice(0, 60) || 'general';
  const uid = updatedBy && Number.isSafeInteger(Number(updatedBy)) ? Number(updatedBy) : null;
  db.prepare(
    `INSERT INTO bot_settings (setting_key, setting_value, category, updated_by, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(setting_key) DO UPDATE SET
       setting_value = excluded.setting_value,
       category = excluded.category,
       updated_by = excluded.updated_by,
       updated_at = datetime('now')`
  ).run(cleanKey, cleanVal, cleanCat, uid);
  return getBotSetting(cleanKey)!;
}

export function deleteBotSetting(key: string): boolean {
  const cleanKey = String(key || '').trim();
  if (!cleanKey) return false;
  const res = db.prepare(`DELETE FROM bot_settings WHERE setting_key = ?`).run(cleanKey);
  return Number(res.changes || 0) > 0;
}

// ==========================================
// 7-DAY PERSISTENT ACTIVITY & AUDIT LOGS
// ==========================================

export type ActivityActorRole = 'owner' | 'admin' | 'ai' | 'user' | 'system';

export interface ActivityLogEntry {
  id: number;
  actorRole: ActivityActorRole;
  actorId: string | null;
  actorName: string | null;
  actionType: string;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  details: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

let lastActivityPruneAt = 0;

export function pruneExpiredActivityLogs(force = false): number {
  const now = Date.now();
  if (!force && now - lastActivityPruneAt < 5 * 60_000) {
    return 0;
  }
  lastActivityPruneAt = now;
  try {
    const res = db
      .prepare(`DELETE FROM activity_logs WHERE datetime(created_at) < datetime('now', '-7 days')`)
      .run();
    return Number(res.changes || 0);
  } catch {
    return 0;
  }
}

function redactSecretLikeText(raw: string): string {
  return String(raw || '')
    .replace(/\b(?:xk-[A-Za-z0-9_-]{10,}|xkiro-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,})\b/gi, '[REDACTED_KEY]');
}

export function logActivityEvent(entry: {
  actorRole?: ActivityActorRole;
  actorId?: string | number | null;
  actorName?: string | null;
  actionType: string;
  targetType?: string | null;
  targetId?: string | number | null;
  targetName?: string | null;
  details?: string;
  metadata?: Record<string, unknown>;
}): void {
  try {
    pruneExpiredActivityLogs(false);
    const actorRole: ActivityActorRole =
      entry.actorRole === 'owner' ||
      entry.actorRole === 'admin' ||
      entry.actorRole === 'ai' ||
      entry.actorRole === 'user'
        ? entry.actorRole
        : 'system';
    const actionType = String(entry.actionType || 'event').trim().slice(0, 80) || 'event';
    const actorId =
      entry.actorId !== undefined && entry.actorId !== null && String(entry.actorId).trim()
        ? String(entry.actorId).trim().slice(0, 64)
        : null;
    const actorName = entry.actorName
      ? redactSecretLikeText(String(entry.actorName).trim()).slice(0, 120)
      : null;
    const targetType = entry.targetType ? String(entry.targetType).trim().slice(0, 64) : null;
    const targetId =
      entry.targetId !== undefined && entry.targetId !== null && String(entry.targetId).trim()
        ? String(entry.targetId).trim().slice(0, 80)
        : null;
    const targetName = entry.targetName
      ? redactSecretLikeText(String(entry.targetName).trim()).slice(0, 160)
      : null;
    const details = redactSecretLikeText(String(entry.details || '').trim()).slice(0, 1000);
    let metadataJson = '{}';
    if (entry.metadata && typeof entry.metadata === 'object') {
      try {
        metadataJson = redactSecretLikeText(JSON.stringify(entry.metadata)).slice(0, 2000);
      } catch {}
    }

    db.prepare(
      `INSERT INTO activity_logs
        (actor_role, actor_id, actor_name, action_type, target_type, target_id, target_name, details, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).run(
      actorRole,
      actorId,
      actorName,
      actionType,
      targetType,
      targetId,
      targetName,
      details,
      metadataJson
    );
  } catch (err: any) {
    console.warn('[AUDIT LOG] Failed to write log:', err?.message || err);
  }
}

export function searchActivityLogs(params: {
  query?: string;
  actionType?: string;
  actorRole?: string;
  actorId?: string;
  targetId?: string;
  hoursBack?: number;
  daysBack?: number;
  limit?: number;
} = {}): {
  events: ActivityLogEntry[];
  totalMatching: number;
  summaryByAction: Record<string, number>;
} {
  pruneExpiredActivityLogs(true);

  const clauses: string[] = [`datetime(created_at) >= datetime('now', '-7 days')`];
  const bindParams: Array<string | number> = [];

  if (params.hoursBack && Number.isFinite(Number(params.hoursBack))) {
    const hrs = Math.max(1, Math.min(168, Math.round(Number(params.hoursBack))));
    clauses.push(`datetime(created_at) >= datetime('now', ?)`);
    bindParams.push(`-${hrs} hours`);
  } else if (params.daysBack && Number.isFinite(Number(params.daysBack))) {
    const days = Math.max(1, Math.min(7, Math.round(Number(params.daysBack))));
    clauses.push(`datetime(created_at) >= datetime('now', ?)`);
    bindParams.push(`-${days} days`);
  }

  const cleanAction = String(params.actionType || '').trim();
  if (cleanAction) {
    clauses.push(`LOWER(action_type) LIKE LOWER(?)`);
    bindParams.push(`%${cleanAction}%`);
  }

  const cleanRole = String(params.actorRole || '').trim();
  if (cleanRole) {
    clauses.push(`LOWER(actor_role) = LOWER(?)`);
    bindParams.push(cleanRole);
  }

  const cleanActorId = String(params.actorId || '').trim();
  if (cleanActorId) {
    clauses.push(`actor_id = ?`);
    bindParams.push(cleanActorId);
  }

  const cleanTargetId = String(params.targetId || '').trim();
  if (cleanTargetId) {
    clauses.push(`target_id = ?`);
    bindParams.push(cleanTargetId);
  }

  const cleanQuery = String(params.query || '').trim();
  if (cleanQuery) {
    const tokens = cleanQuery.split(/\s+/).filter(Boolean).slice(0, 6);
    for (const tok of tokens) {
      const likePat = `%${tok}%`;
      clauses.push(
        `(LOWER(action_type) LIKE LOWER(?) OR LOWER(COALESCE(actor_id, '')) LIKE LOWER(?) OR LOWER(COALESCE(actor_name, '')) LIKE LOWER(?) OR LOWER(COALESCE(target_id, '')) LIKE LOWER(?) OR LOWER(COALESCE(target_name, '')) LIKE LOWER(?) OR LOWER(details) LIKE LOWER(?) OR LOWER(metadata_json) LIKE LOWER(?))`
      );
      bindParams.push(likePat, likePat, likePat, likePat, likePat, likePat, likePat);
    }
  }

  const whereSql = clauses.join(' AND ');
  const safeLimit = Math.max(1, Math.min(100, Number(params.limit) || 30));

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM activity_logs WHERE ${whereSql}`)
    .get(...bindParams) as { cnt: number } | undefined;

  const summaryRows = db
    .prepare(
      `SELECT action_type, COUNT(*) AS cnt
       FROM activity_logs
       WHERE ${whereSql}
       GROUP BY action_type
       ORDER BY cnt DESC`
    )
    .all(...bindParams) as Array<{ action_type: string; cnt: number }>;

  const summaryByAction: Record<string, number> = {};
  for (const r of summaryRows) {
    summaryByAction[String(r.action_type)] = Number(r.cnt || 0);
  }

  const rows = db
    .prepare(
      `SELECT id, actor_role, actor_id, actor_name, action_type, target_type, target_id, target_name, details, metadata_json, created_at
       FROM activity_logs
       WHERE ${whereSql}
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(...bindParams, safeLimit) as any[];

  const events: ActivityLogEntry[] = rows.map((r) => {
    let parsedMeta: Record<string, unknown> = {};
    try {
      const m = JSON.parse(String(r.metadata_json || '{}'));
      if (m && typeof m === 'object') parsedMeta = m;
    } catch {}
    return {
      id: Number(r.id),
      actorRole: (r.actor_role || 'system') as ActivityActorRole,
      actorId: r.actor_id ? String(r.actor_id) : null,
      actorName: r.actor_name ? String(r.actor_name) : null,
      actionType: String(r.action_type || ''),
      targetType: r.target_type ? String(r.target_type) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      targetName: r.target_name ? String(r.target_name) : null,
      details: String(r.details || ''),
      metadata: parsedMeta,
      createdAt: String(r.created_at || '')
    };
  });

  return {
    events,
    totalMatching: Number(countRow?.cnt || 0),
    summaryByAction
  };
}

// Run initial cleanup on startup
pruneExpiredActivityLogs(true);

// ==========================================
// PERSISTENT POLL POSTS & LIVE VOTES
// ==========================================

export type PollTextStyle = 'none' | 'bold' | 'italic' | 'mono';
export type PollButtonStyle = 'primary' | 'danger' | 'success' | 'default';
export type PollButtonKind = 'vote' | 'like';

export function normalizePollTextStyle(val: unknown): PollTextStyle {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'bold' || s === 'italic' || s === 'mono') return s;
  return 'none';
}

export function normalizePollButtonStyle(val: unknown): PollButtonStyle {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'primary' || s === 'danger' || s === 'success' || s === 'default') return s;
  return 'primary';
}

export function normalizePollButtonKind(val: unknown): PollButtonKind {
  const s = String(val || '').trim().toLowerCase();
  if (s === 'like') return 'like';
  return 'vote';
}

export interface PollButtonDef {
  kind?: PollButtonKind;
  emoji: string;
  label: string;
  style?: PollButtonStyle;
  icon_custom_emoji_id?: string | null;
  origIndex?: number | null;
  row?: number | null;
}

export interface PollPendingButtonDraft {
  kind?: PollButtonKind;
  emoji?: string;
  label?: string;
  style?: PollButtonStyle;
  icon_custom_emoji_id?: string | null;
  editIndex?: number | null;
  returnTo?: string | null;
  originReturnTo?: string | null;
  arrangeSelectedIndex?: number | null;
}

export interface PollDraftRecord {
  user_id: number;
  step: string;
  media_type: string;
  media_file_id: string | null;
  raw_text: string;
  raw_entities: any[];
  rendered_text: string;
  rendered_entities: any[];
  buttons: PollButtonDef[];
  text_style: PollTextStyle;
  pending_btn: PollPendingButtonDraft | null;
  editing_poll_id: string | null;
  panel_chat_id: number | null;
  panel_message_id: number | null;
  panel_is_media: number;
  preview_message_id: number | null;
  updated_at: string;
}

export interface PollRecord {
  id: string;
  creatorId: number;
  channelId: string;
  channelTitle: string;
  channelUsername: string | null;
  channelMessageId: number;
  mediaType: string;
  mediaFileId: string | null;
  rawText: string;
  rawEntities: any[];
  renderedText: string;
  renderedEntities: any[];
  buttons: PollButtonDef[];
  textStyle: PollTextStyle;
  counts: number[];
  totalVotes: number;
  status: string;
  createdAt: string;
  updatedAt: string;
}

function safeParseJsonArray<T = any>(raw: unknown, fallback: T[] = []): T[] {
  try {
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function safeParsePendingBtn(raw: unknown): PollPendingButtonDraft | null {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const p = parsed as any;
    const label = String(p.label || '').trim();
    const emoji = String(p.emoji || '').trim();
    const hasKind = p.kind === 'like' || p.kind === 'vote';
    const hasEditIndex = p.editIndex != null && Number.isInteger(Number(p.editIndex)) && Number(p.editIndex) >= 0;
    const hasArrangeSel =
      p.arrangeSelectedIndex != null &&
      Number.isInteger(Number(p.arrangeSelectedIndex)) &&
      Number(p.arrangeSelectedIndex) >= 0;
    const returnTo = p.returnTo ? String(p.returnTo).trim() : null;
    const originReturnTo = p.originReturnTo ? String(p.originReturnTo).trim() : null;
    const iconId = p.icon_custom_emoji_id ? String(p.icon_custom_emoji_id).trim() : null;
    if (!label && !emoji && !hasKind && !hasEditIndex && !returnTo && !originReturnTo && !hasArrangeSel) return null;
    return {
      ...(hasKind ? { kind: normalizePollButtonKind(p.kind) } : {}),
      emoji,
      label: label ? label.slice(0, 64) : undefined,
      style: p.style ? normalizePollButtonStyle(p.style) : undefined,
      icon_custom_emoji_id: iconId || null,
      editIndex: hasEditIndex ? Number(p.editIndex) : null,
      returnTo,
      ...(originReturnTo ? { originReturnTo } : {}),
      ...(hasArrangeSel ? { arrangeSelectedIndex: Number(p.arrangeSelectedIndex) } : {})
    };
  } catch {
    return null;
  }
}

function normalizePollButtonsArray(raw: unknown): PollButtonDef[] {
  const arr = safeParseJsonArray<any>(typeof raw === 'string' ? raw : JSON.stringify(raw || []));
  return arr
    .filter((b) => b && typeof b === 'object' && String(b.label || '').trim())
    .map((b) => {
      const kind = normalizePollButtonKind(b.kind);
      const hasOrig = b.origIndex != null && Number.isInteger(Number(b.origIndex)) && Number(b.origIndex) >= 0;
      const hasRow = b.row != null && Number.isInteger(Number(b.row)) && Number(b.row) >= 0;
      return {
        kind,
        emoji: String(b.emoji || '').trim(),
        label: String(b.label || '').trim().slice(0, 64),
        style: normalizePollButtonStyle(b.style),
        ...(b.icon_custom_emoji_id ? { icon_custom_emoji_id: String(b.icon_custom_emoji_id).trim() } : {}),
        ...(hasOrig ? { origIndex: Number(b.origIndex) } : {}),
        ...(hasRow ? { row: Number(b.row) } : {})
      };
    });
}

export function getOrCreatePollDraft(userId: number): PollDraftRecord {
  const uid = Number(userId);
  let row = db.prepare(`SELECT * FROM poll_drafts WHERE user_id = ?`).get(uid) as any;
  if (!row) {
    db.prepare(`INSERT INTO poll_drafts (user_id) VALUES (?)`).run(uid);
    row = db.prepare(`SELECT * FROM poll_drafts WHERE user_id = ?`).get(uid) as any;
  }
  return {
    user_id: Number(row.user_id),
    step: String(row.step || 'idle'),
    media_type: String(row.media_type || 'none'),
    media_file_id: row.media_file_id ? String(row.media_file_id) : null,
    raw_text: String(row.raw_text || ''),
    raw_entities: safeParseJsonArray(row.raw_entities_json),
    rendered_text: String(row.rendered_text || ''),
    rendered_entities: safeParseJsonArray(row.rendered_entities_json),
    buttons: normalizePollButtonsArray(row.buttons_json),
    text_style: normalizePollTextStyle(row.text_style),
    pending_btn: safeParsePendingBtn(row.pending_btn_json),
    editing_poll_id: row.editing_poll_id ? String(row.editing_poll_id) : null,
    panel_chat_id: row.panel_chat_id != null ? Number(row.panel_chat_id) : null,
    panel_message_id: row.panel_message_id != null ? Number(row.panel_message_id) : null,
    panel_is_media: Number(row.panel_is_media || 0),
    preview_message_id: row.preview_message_id != null ? Number(row.preview_message_id) : null,
    updated_at: String(row.updated_at || '')
  };
}

export function savePollDraft(
  userId: number,
  patch: Partial<{
    step: string;
    media_type: string;
    media_file_id: string | null;
    raw_text: string;
    raw_entities: any[];
    rendered_text: string;
    rendered_entities: any[];
    buttons: PollButtonDef[];
    text_style: PollTextStyle;
    pending_btn: PollPendingButtonDraft | null;
    editing_poll_id: string | null;
    panel_chat_id: number | null;
    panel_message_id: number | null;
    panel_is_media: number;
    preview_message_id: number | null;
  }>
): PollDraftRecord {
  const cur = getOrCreatePollDraft(userId);
  const next: PollDraftRecord = {
    ...cur,
    ...patch,
    text_style: patch.text_style !== undefined ? normalizePollTextStyle(patch.text_style) : cur.text_style,
    pending_btn: patch.pending_btn !== undefined ? patch.pending_btn : cur.pending_btn,
    editing_poll_id: patch.editing_poll_id !== undefined ? (patch.editing_poll_id ? String(patch.editing_poll_id) : null) : cur.editing_poll_id,
    user_id: Number(userId)
  };
  db.prepare(
    `UPDATE poll_drafts
     SET step = ?,
         media_type = ?,
         media_file_id = ?,
         raw_text = ?,
         raw_entities_json = ?,
         rendered_text = ?,
         rendered_entities_json = ?,
         buttons_json = ?,
         text_style = ?,
         pending_btn_json = ?,
         editing_poll_id = ?,
         panel_chat_id = ?,
         panel_message_id = ?,
         panel_is_media = ?,
         preview_message_id = ?,
         updated_at = datetime('now')
     WHERE user_id = ?`
  ).run(
    String(next.step || 'idle'),
    String(next.media_type || 'none'),
    next.media_file_id ?? null,
    String(next.raw_text || ''),
    JSON.stringify(Array.isArray(next.raw_entities) ? next.raw_entities : []),
    String(next.rendered_text || ''),
    JSON.stringify(Array.isArray(next.rendered_entities) ? next.rendered_entities : []),
    JSON.stringify(Array.isArray(next.buttons) ? next.buttons : []),
    normalizePollTextStyle(next.text_style),
    JSON.stringify(next.pending_btn && typeof next.pending_btn === 'object' ? next.pending_btn : {}),
    next.editing_poll_id ?? null,
    next.panel_chat_id ?? null,
    next.panel_message_id ?? null,
    Number(next.panel_is_media || 0),
    next.preview_message_id ?? null,
    Number(userId)
  );
  return getOrCreatePollDraft(userId);
}

export function resetPollDraft(userId: number): PollDraftRecord {
  return savePollDraft(userId, {
    step: 'idle',
    media_type: 'none',
    media_file_id: null,
    raw_text: '',
    raw_entities: [],
    rendered_text: '',
    rendered_entities: [],
    buttons: [],
    text_style: 'none',
    pending_btn: null,
    editing_poll_id: null,
    panel_message_id: null,
    panel_is_media: 0,
    preview_message_id: null
  });
}

export function getPollVoteCounts(pollId: string, buttonCount: number): number[] {
  const len = Math.max(0, Number(buttonCount) || 0);
  const counts = new Array<number>(len).fill(0);
  if (!pollId || len === 0) return counts;
  const rows = db
    .prepare(
      `SELECT button_index, COUNT(*) AS cnt
       FROM poll_votes
       WHERE poll_id = ?
       GROUP BY button_index`
    )
    .all(String(pollId)) as Array<{ button_index: number; cnt: number }>;
  for (const r of rows) {
    const idx = Number(r.button_index);
    if (Number.isInteger(idx) && idx >= 0 && idx < len) {
      counts[idx] = Number(r.cnt || 0);
    }
  }
  return counts;
}

function mapPollRow(row: any): PollRecord {
  const buttons = normalizePollButtonsArray(row.buttons_json);
  const id = String(row.id);
  const counts = getPollVoteCounts(id, buttons.length);
  const totalVotes = counts.reduce((acc, n) => acc + n, 0);
  return {
    id,
    creatorId: Number(row.creator_id),
    channelId: String(row.channel_id || ''),
    channelTitle: String(row.channel_title || row.channel_id || ''),
    channelUsername: row.channel_username ? String(row.channel_username) : null,
    channelMessageId: Number(row.channel_message_id || 0),
    mediaType: String(row.media_type || 'none'),
    mediaFileId: row.media_file_id ? String(row.media_file_id) : null,
    rawText: String(row.raw_text || ''),
    rawEntities: safeParseJsonArray(row.raw_entities_json),
    renderedText: String(row.rendered_text || ''),
    renderedEntities: safeParseJsonArray(row.rendered_entities_json),
    buttons,
    textStyle: normalizePollTextStyle(row.text_style),
    counts,
    totalVotes,
    status: String(row.status || 'published'),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || '')
  };
}

export function createPublishedPoll(input: {
  id?: string;
  creatorId: number;
  channelId: string;
  channelTitle: string;
  channelUsername?: string | null;
  channelMessageId: number;
  mediaType?: string;
  mediaFileId?: string | null;
  rawText?: string;
  rawEntities?: any[];
  renderedText?: string;
  renderedEntities?: any[];
  buttons: PollButtonDef[];
  textStyle?: PollTextStyle;
}): PollRecord {
  const pollId = String(input.id || crypto.randomBytes(6).toString('hex')).trim();
  const cleanButtons = (Array.isArray(input.buttons) ? input.buttons : [])
    .filter((b) => b && String(b.label || '').trim())
    .map((b) => {
      const hasRow = b.row != null && Number.isInteger(Number(b.row)) && Number(b.row) >= 0;
      return {
        kind: normalizePollButtonKind(b.kind),
        emoji: String(b.emoji || '').trim(),
        label: String(b.label || '').trim().slice(0, 64),
        style: normalizePollButtonStyle(b.style),
        ...(b.icon_custom_emoji_id ? { icon_custom_emoji_id: String(b.icon_custom_emoji_id).trim() } : {}),
        ...(hasRow ? { row: Number(b.row) } : {})
      };
    });
  const cleanStyle = normalizePollTextStyle(input.textStyle);

  db.prepare(
    `INSERT INTO polls (
      id, creator_id, channel_id, channel_title, channel_username, channel_message_id,
      media_type, media_file_id, raw_text, raw_entities_json, rendered_text, rendered_entities_json,
      buttons_json, text_style, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', datetime('now'), datetime('now'))`
  ).run(
    pollId,
    Number(input.creatorId),
    String(input.channelId),
    String(input.channelTitle || input.channelId),
    input.channelUsername ?? null,
    Number(input.channelMessageId),
    String(input.mediaType || 'none'),
    input.mediaFileId ?? null,
    String(input.rawText || ''),
    JSON.stringify(Array.isArray(input.rawEntities) ? input.rawEntities : []),
    String(input.renderedText || input.rawText || ''),
    JSON.stringify(Array.isArray(input.renderedEntities) ? input.renderedEntities : []),
    JSON.stringify(cleanButtons),
    cleanStyle
  );
  return getPollById(pollId)!;
}

export function updatePublishedPoll(
  pollId: string,
  patch: {
    channelMessageId?: number;
    mediaType?: string;
    mediaFileId?: string | null;
    rawText?: string;
    rawEntities?: any[];
    renderedText?: string;
    renderedEntities?: any[];
    textStyle?: PollTextStyle;
    buttons: PollButtonDef[];
  }
): PollRecord | null {
  const existing = getPollById(pollId);
  if (!existing) return null;

  const incomingButtons = Array.isArray(patch.buttons) ? patch.buttons : [];
  const validIncoming = incomingButtons.filter((b) => b && String(b.label || '').trim());
  const cleanButtons = validIncoming.map((b) => {
    const hasRow = b.row != null && Number.isInteger(Number(b.row)) && Number(b.row) >= 0;
    return {
      kind: normalizePollButtonKind(b.kind),
      emoji: String(b.emoji || '').trim(),
      label: String(b.label || '').trim().slice(0, 64),
      style: normalizePollButtonStyle(b.style),
      ...(b.icon_custom_emoji_id ? { icon_custom_emoji_id: String(b.icon_custom_emoji_id).trim() } : {}),
      ...(hasRow ? { row: Number(b.row) } : {})
    };
  });

  const oldToNew = new Map<number, number>();
  validIncoming.forEach((b, newIdx) => {
    if (b && b.origIndex != null && Number.isInteger(Number(b.origIndex)) && Number(b.origIndex) >= 0) {
      oldToNew.set(Number(b.origIndex), newIdx);
    }
  });

  db.exec('BEGIN IMMEDIATE');
  try {
    if (oldToNew.size > 0) {
      const votes = db
        .prepare(`SELECT user_id, button_index, voted_at FROM poll_votes WHERE poll_id = ?`)
        .all(existing.id) as Array<{ user_id: number; button_index: number; voted_at: string }>;
      db.prepare(`DELETE FROM poll_votes WHERE poll_id = ?`).run(existing.id);
      const insVote = db.prepare(
        `INSERT INTO poll_votes (poll_id, user_id, button_index, voted_at) VALUES (?, ?, ?, ?)`
      );
      for (const v of votes) {
        const mapped = oldToNew.get(Number(v.button_index));
        if (mapped !== undefined && mapped >= 0 && mapped < cleanButtons.length) {
          insVote.run(existing.id, Number(v.user_id), mapped, String(v.voted_at || ''));
        }
      }
    } else {
      db.prepare(`DELETE FROM poll_votes WHERE poll_id = ? AND button_index >= ?`).run(
        existing.id,
        cleanButtons.length
      );
    }

    db.prepare(
      `UPDATE polls
       SET channel_message_id = ?,
           media_type = ?,
           media_file_id = ?,
           raw_text = ?,
           raw_entities_json = ?,
           rendered_text = ?,
           rendered_entities_json = ?,
           buttons_json = ?,
           text_style = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      patch.channelMessageId != null ? Number(patch.channelMessageId) : existing.channelMessageId,
      String(patch.mediaType ?? existing.mediaType ?? 'none'),
      patch.mediaFileId !== undefined ? patch.mediaFileId : existing.mediaFileId,
      String(patch.rawText ?? existing.rawText ?? ''),
      JSON.stringify(Array.isArray(patch.rawEntities) ? patch.rawEntities : existing.rawEntities),
      String(patch.renderedText ?? existing.renderedText ?? ''),
      JSON.stringify(Array.isArray(patch.renderedEntities) ? patch.renderedEntities : existing.renderedEntities),
      JSON.stringify(cleanButtons),
      normalizePollTextStyle(patch.textStyle ?? existing.textStyle),
      existing.id
    );
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  return getPollById(existing.id);
}

export function updatePollChannelMessageId(pollId: string, channelMessageId: number): PollRecord | null {
  db.prepare(`UPDATE polls SET channel_message_id = ?, updated_at = datetime('now') WHERE id = ?`).run(
    Number(channelMessageId),
    String(pollId)
  );
  return getPollById(pollId);
}

export function getPollById(pollId: string): PollRecord | null {
  const cleanId = String(pollId || '').trim();
  if (!cleanId) return null;
  const row = db.prepare(`SELECT * FROM polls WHERE id = ?`).get(cleanId);
  return row ? mapPollRow(row) : null;
}

export function listPollsByCreator(creatorId: number, limit = 50): PollRecord[] {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = db
    .prepare(
      `SELECT * FROM polls
       WHERE creator_id = ?
       ORDER BY datetime(created_at) DESC, rowid DESC
       LIMIT ?`
    )
    .all(Number(creatorId), safeLimit) as any[];
  return rows.map(mapPollRow);
}

export function listAllPolls(limit = 50, creatorId?: number): PollRecord[] {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows =
    creatorId != null && Number.isFinite(Number(creatorId))
      ? (db
          .prepare(
            `SELECT * FROM polls
             WHERE creator_id = ?
             ORDER BY datetime(created_at) DESC, rowid DESC
             LIMIT ?`
          )
          .all(Number(creatorId), safeLimit) as any[])
      : (db
          .prepare(
            `SELECT * FROM polls
             ORDER BY datetime(created_at) DESC, rowid DESC
             LIMIT ?`
          )
          .all(safeLimit) as any[]);
  return rows.map(mapPollRow);
}

export function deletePollById(pollId: string, requiredCreatorId?: number): PollRecord | null {
  const existing = getPollById(pollId);
  if (!existing) return null;
  if (requiredCreatorId != null && Number(existing.creatorId) !== Number(requiredCreatorId)) {
    return null;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM poll_votes WHERE poll_id = ?`).run(existing.id);
    db.prepare(`DELETE FROM polls WHERE id = ?`).run(existing.id);
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
  return existing;
}

export interface PollVoteOutcome {
  ok: boolean;
  action: 'added' | 'already_voted' | 'not_found' | 'invalid_option';
  poll: PollRecord | null;
  counts: number[];
  totalVotes: number;
  selectedButtonIndex: number | null;
}

export function togglePollVote(pollId: string, userId: number, buttonIndex: number): PollVoteOutcome {
  const cleanId = String(pollId || '').trim();
  const uid = Number(userId);
  const idx = Number(buttonIndex);

  if (!cleanId || !Number.isFinite(uid) || uid <= 0 || !Number.isInteger(idx) || idx < 0) {
    return {
      ok: false,
      action: 'invalid_option',
      poll: null,
      counts: [],
      totalVotes: 0,
      selectedButtonIndex: null
    };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`SELECT * FROM polls WHERE id = ?`).get(cleanId) as any;
    if (!row) {
      db.exec('COMMIT');
      return {
        ok: false,
        action: 'not_found',
        poll: null,
        counts: [],
        totalVotes: 0,
        selectedButtonIndex: null
      };
    }

    const buttons = normalizePollButtonsArray(row.buttons_json);
    if (idx >= buttons.length) {
      db.exec('COMMIT');
      const counts = getPollVoteCounts(cleanId, buttons.length);
      return {
        ok: false,
        action: 'invalid_option',
        poll: mapPollRow(row),
        counts,
        totalVotes: counts.reduce((a, b) => a + b, 0),
        selectedButtonIndex: null
      };
    }

    const existingVote = db
      .prepare(`SELECT button_index FROM poll_votes WHERE poll_id = ? AND user_id = ?`)
      .get(cleanId, uid) as { button_index: number } | undefined;

    if (existingVote) {
      db.exec('COMMIT');
      const currentPoll = mapPollRow(row);
      return {
        ok: true,
        action: 'already_voted',
        poll: currentPoll,
        counts: currentPoll.counts,
        totalVotes: currentPoll.totalVotes,
        selectedButtonIndex: Number(existingVote.button_index)
      };
    }

    db.prepare(
      `INSERT INTO poll_votes (poll_id, user_id, button_index, voted_at) VALUES (?, ?, ?, datetime('now'))`
    ).run(cleanId, uid, idx);

    db.prepare(`UPDATE polls SET updated_at = datetime('now') WHERE id = ?`).run(cleanId);
    db.exec('COMMIT');

    const updatedPoll = getPollById(cleanId)!;
    return {
      ok: true,
      action: 'added',
      poll: updatedPoll,
      counts: updatedPoll.counts,
      totalVotes: updatedPoll.totalVotes,
      selectedButtonIndex: idx
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

try {
  db.exec(`ALTER TABLE feedback_responses ADD COLUMN comment TEXT`);
} catch {
  // Column already exists
}

export interface FeedbackTemplates {
  promptText: string;
  thankYouText: string;
  summaryHeader: string;
}

export const DEFAULT_FEEDBACK_TEMPLATES: FeedbackTemplates = {
  promptText: 'Please enter your feedback:',
  thankYouText: 'Thanks for your feedback! Thanks for our service.',
  summaryHeader: '📊 Feedback Stats (/feedall)'
};

export function getFeedbackTemplates(): FeedbackTemplates {
  const promptRow = getBotSetting('feedback_prompt_template');
  const thanksRow = getBotSetting('feedback_thanks_template');
  const headerRow = getBotSetting('feedback_summary_header');
  return {
    promptText: promptRow?.value?.trim() || DEFAULT_FEEDBACK_TEMPLATES.promptText,
    thankYouText: thanksRow?.value?.trim() || DEFAULT_FEEDBACK_TEMPLATES.thankYouText,
    summaryHeader: headerRow?.value?.trim() || DEFAULT_FEEDBACK_TEMPLATES.summaryHeader
  };
}

export function saveFeedbackTemplates(patch: Partial<FeedbackTemplates>): FeedbackTemplates {
  if (typeof patch.promptText === 'string' && patch.promptText.trim()) {
    setBotSetting('feedback_prompt_template', patch.promptText.trim(), 'feedback');
  }
  if (typeof patch.thankYouText === 'string' && patch.thankYouText.trim()) {
    setBotSetting('feedback_thanks_template', patch.thankYouText.trim(), 'feedback');
  }
  if (typeof patch.summaryHeader === 'string' && patch.summaryHeader.trim()) {
    setBotSetting('feedback_summary_header', patch.summaryHeader.trim(), 'feedback');
  }
  return getFeedbackTemplates();
}

export function listFeedbackCampaignsWithDetails(limit = 20) {
  const campaigns = db
    .prepare(`SELECT * FROM feedback_campaigns WHERE status = 'sent' ORDER BY created_at DESC LIMIT ?`)
    .all(Math.max(1, Math.min(100, Number(limit) || 20))) as any[];

  return campaigns.map((camp) => {
    let buttons: Array<{ label: string; style: string; requireText?: boolean }> = [];
    try {
      buttons = JSON.parse(camp.buttons_json || '[]');
    } catch {
      buttons = [];
    }

    const responses = db
      .prepare(
        `SELECT r.user_id, r.button_index, r.button_label, r.comment, r.responded_at,
                u.name AS user_name, u.username AS user_username
         FROM feedback_responses r
         LEFT JOIN bot_users u ON u.user_id = r.user_id
         WHERE r.campaign_id = ?
         ORDER BY r.responded_at DESC`
      )
      .all(camp.id) as Array<{
      user_id: number;
      button_index: number;
      button_label: string;
      comment: string | null;
      responded_at: string;
      user_name: string | null;
      user_username: string | null;
    }>;

    const counts = buttons.map(() => 0);
    for (const r of responses) {
      const idx = Number(r.button_index);
      if (idx >= 0 && idx < counts.length) counts[idx] += 1;
    }

    return {
      id: String(camp.id),
      promptText: String(camp.prompt_text || ''),
      sentCount: Number(camp.sent_count || 0),
      failedCount: Number(camp.failed_count || 0),
      createdAt: String(camp.created_at || ''),
      totalResponses: responses.length,
      buttons: buttons.map((b, idx) => ({
        label: b.label,
        style: b.style || 'default',
        requireText: Boolean(b.requireText),
        count: counts[idx] || 0
      })),
      responses: responses.map((r) => ({
        userId: Number(r.user_id),
        userName: r.user_name || String(r.user_id),
        username: r.user_username || '',
        buttonIndex: Number(r.button_index),
        buttonLabel: String(r.button_label || ''),
        comment: r.comment ? String(r.comment) : '',
        respondedAt: String(r.responded_at || '')
      }))
    };
  });
}
