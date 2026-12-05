import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import AuthGate, { type AuthAdminInfo } from './components/AuthGate.tsx';

type AdminPermissionKey = 'dashboard' | 'force_sub' | 'users' | 'emoji' | 'templates' | 'admins';

interface AdminAccountItem {
  adminId: string;
  name: string;
  username: string;
  isSuper: boolean;
  permissions: Record<AdminPermissionKey, boolean>;
  createdAt?: string;
  updatedAt?: string;
}

const PERMISSION_DEFS: Array<{ key: AdminPermissionKey; label: string }> = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'force_sub', label: 'Force Sub' },
  { key: 'users', label: 'Users' },
  { key: 'emoji', label: 'Emoji' },
  { key: 'templates', label: 'Message Template' },
  { key: 'admins', label: 'Admin' }
];

function buildAllPermsMap(val: boolean): Record<AdminPermissionKey, boolean> {
  return {
    dashboard: val,
    force_sub: val,
    users: val,
    emoji: val,
    templates: val,
    admins: val
  };
}

const TAB_ACTIVE_FLAG = 'panel_tab_active';

// Strictly in-memory fallback token (never stored in localStorage/sessionStorage)
// so embedded iframes blocking third-party cookies still remain logged in during the session.
let inMemorySessionToken: string | null = null;

function isSessionStorageAvailable(): boolean {
  try {
    const k = '__tg_probe__';
    sessionStorage.setItem(k, '1');
    const ok = sessionStorage.getItem(k) === '1';
    sessionStorage.removeItem(k);
    return ok;
  } catch {
    return false;
  }
}

function safeReadTabMarker(): string {
  try {
    return sessionStorage.getItem(TAB_ACTIVE_FLAG) || '';
  } catch {
    return '';
  }
}

function safeWriteTabMarker(active: boolean) {
  try {
    if (active) {
      sessionStorage.setItem(TAB_ACTIVE_FLAG, '1');
    } else {
      sessionStorage.removeItem(TAB_ACTIVE_FLAG);
    }
  } catch {}
}

async function fetchAuthorizedImageBlobUrl(url: string): Promise<string | null> {
  if (!inMemorySessionToken) return null;
  try {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${inMemorySessionToken}`
      }
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

interface DashboardStats {
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  forceSubCount: number;
  postEmojiCount: number;
  botEmojiCount: number;
  startTime: number;
}

interface ForceSubItem {
  chat_id: string;
  username: string | null;
  title: string;
  invite_link: string | null;
}

interface UserItem {
  id: number;
  name: string;
  username: string;
  lastSeen: string;
  banned: boolean;
  uses: number;
  channels: number;
  groups: number;
  isAdmin: boolean;
}

interface BotEmojiItem {
  standard_emoji_key: string;
  standard_emoji: string;
  custom_emoji_id: string;
  fallback_emoji: string;
}

interface TemplateVariable {
  token: string;
  label: string;
}

interface MessageTemplateItem {
  key: string;
  label: string;
  category: string;
  text: string;
  defaultText: string;
  variables: TemplateVariable[];
  updatedAt: string;
}

interface ButtonTemplateItem {
  key: string;
  kind: 'inline' | 'keyboard';
  groupName: string;
  label: string;
  emoji: string;
  style: 'primary' | 'success' | 'danger' | 'default';
  defaultLabel: string;
  defaultEmoji: string;
  defaultStyle: 'primary' | 'success' | 'danger' | 'default';
  updatedAt: string;
}

interface PaletteItem {
  n: string;
  def?: number;
  v: string[];
}

interface AiInstructionItem {
  id: string;
  text: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

type AiProviderKind = 'xkiro' | 'gemini' | 'openai' | 'anthropic' | 'xai';

interface SafeAiProviderItem {
  id: string;
  provider: AiProviderKind;
  label: string;
  model: string;
  enabled: boolean;
  priority: number;
  hasCustomKey: boolean;
  maskedKey: string;
  envAvailable: boolean;
  usesEnvFallback: boolean;
  inCooldown: boolean;
  quotaCooldownUntil?: string;
  lastError?: string;
  lastSuccessAt?: string;
}

interface OwnerPauseStateView {
  paused: boolean;
  reason: 'manual_online' | 'manual_offline' | 'owner_active' | 'idle';
  manualStatus: 'auto' | 'online' | 'offline';
  pauseTimeoutMinutes: number;
  lastOwnerActivityAt?: string | null;
  expiresAt?: string | null;
  remainingSeconds: number;
}

interface AiQuotaPauseView {
  paused: boolean;
  until?: string | null;
  remainingSeconds: number;
}

interface EnvAiFallbackAvailability {
  xkiro: boolean;
  gemini: boolean;
  openai: boolean;
  anthropic: boolean;
  xai: boolean;
}

interface LiveAiActivityView {
  active: boolean;
  phase: 'working' | 'thinking' | 'writing' | 'idle';
  label: string;
  detail: string;
  source: 'telegram_ai' | 'business_inbox' | null;
  updatedAt: number;
}

interface AiProviderCatalogItem {
  provider: AiProviderKind;
  name: string;
  badge: string;
  defaultModel: string;
  models: string[];
  supportsMultiModelFallback: boolean;
  description: string;
}

type AiSubSection = 'overview' | 'all_api' | 'instructions';

type ApButtonStyle = 'primary' | 'success' | 'danger' | 'default';
type ApOpenMode = 'browser' | 'mini_app';

type SheetState =
  | null
  | { type: 'add-sub' }
  | { type: 'add-emoji' }
  | { type: 'edit-emoji'; item: BotEmojiItem }
  | { type: 'user'; userId: number; gradIdx: number }
  | { type: 'create-palette' }
  | { type: 'edit-message'; item: MessageTemplateItem }
  | { type: 'edit-button'; item: ButtonTemplateItem }
  | { type: 'add-admin' }
  | { type: 'edit-admin'; item: AdminAccountItem }
  | { type: 'edit-ai-instruction'; item: AiInstructionItem }
  | { type: 'add-ai-provider' }
  | { type: 'edit-ai-provider'; item: SafeAiProviderItem };

const GRADS = [
  'var(--b),var(--c)',
  'var(--a),var(--b)',
  'var(--d),var(--c)',
  'var(--c),var(--b)',
  'var(--a),var(--d)'
];

const MEDALS = [
  'linear-gradient(140deg,#ffe08a,#e6a817)',
  'linear-gradient(140deg,#f1f5ff,#a9b6d4)',
  'linear-gradient(140deg,#f6c39a,#c27a3e)'
];

const BUILTIN_PALS: PaletteItem[] = [
  { n: 'Aurora', def: 1, v: ['#4de1d0', '#8a7bff', '#ff7aa8', '#ffb86b'] },
  { n: 'Ocean', v: ['#38bdf8', '#3b82f6', '#22d3ee', '#818cf8'] },
  { n: 'Sunset', v: ['#fbbf24', '#f97316', '#ef4444', '#fb7185'] },
  { n: 'Forest', v: ['#34d399', '#10b981', '#84cc16', '#22d3ee'] },
  { n: 'Rose', v: ['#fb7185', '#e11d48', '#f472b6', '#fda4af'] },
  { n: 'Violet', v: ['#a78bfa', '#7c3aed', '#e879f9', '#60a5fa'] },
  { n: 'Gold', v: ['#fcd34d', '#f59e0b', '#fb923c', '#fde68a'] },
  { n: 'Mint', v: ['#5eead4', '#14b8a6', '#67e8f9', '#86efac'] },
  { n: 'Candy', v: ['#f0abfc', '#60a5fa', '#f472b6', '#fde047'] },
  { n: 'Mono', v: ['#cbd5e1', '#64748b', '#94a3b8', '#e2e8f0'] }
];

const TITLES = ['Dashboard', 'Force Sub', 'Users', 'More'];

const STYLE_OPTIONS: Array<{
  value: 'primary' | 'success' | 'danger' | 'default';
  label: string;
  color: string;
}> = [
  { value: 'primary', label: 'Primary', color: '#4f7cff' },
  { value: 'success', label: 'Success', color: '#27c27a' },
  { value: 'danger', label: 'Danger', color: '#ff4d6d' },
  { value: 'default', label: 'Default', color: '#8f9bb8' }
];

const AP_COLOR_LABELS: Record<ApButtonStyle, string> = {
  primary: 'Blue',
  success: 'Green',
  danger: 'Red',
  default: 'Neutral'
};

const XKIRO_DEFAULT_MODELS = [
  'qwen/qwen3.8-omni-flash:free',
  'qwen/qwen3.8-max:free',
  'qwen/qwen3.7-flash:free',
  'qwen/qwen3.6-plus:free',
  'qwen/qwen3.5-omni-flash:free'
];

const AI_PROVIDER_META: Record<
  AiProviderKind,
  { name: string; badge: string; defaultModel: string; models: string[]; color: string }
> = {
  xkiro: {
    name: 'xKiro Gateway (xkiro.com)',
    badge: 'xKiro',
    defaultModel: 'qwen/qwen3.8-omni-flash:free',
    models: XKIRO_DEFAULT_MODELS,
    color: 'linear-gradient(135deg,#00c2ff,#7b61ff)'
  },
  gemini: {
    name: 'Google Gemini',
    badge: 'Gemini',
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-4-hydrogen'],
    color: 'linear-gradient(135deg,#4f7cff,#22d3ee)'
  },
  openai: {
    name: 'OpenAI / ChatGPT',
    badge: 'OpenAI',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    color: 'linear-gradient(135deg,#10a37f,#27c27a)'
  },
  anthropic: {
    name: 'Anthropic / Claude',
    badge: 'Claude',
    defaultModel: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-3-7-sonnet-latest', 'claude-sonnet-4-20250514'],
    color: 'linear-gradient(135deg,#d97757,#ff9f43)'
  },
  xai: {
    name: 'xAI / Grok',
    badge: 'Grok',
    defaultModel: 'grok-3-mini-fast',
    models: ['grok-3-mini-fast', 'grok-3-latest', 'grok-2-latest'],
    color: 'linear-gradient(135deg,#6c5cff,#ff5f93)'
  }
};

const OWNER_TIMEOUT_OPTIONS = [3, 5, 7, 10, 15, 30];

const EMOJI_SPLIT_RE =
  /((?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?)*))/gu;

function normEmojiKey(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[\uFE0E\uFE0F\u200D]/g, '');
}

const nf = (n: number) => Number(n || 0).toLocaleString('en-US');

function formatRuntimeShort(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatLastSeen(raw: string): string {
  if (!raw) return '—';
  const iso = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return raw;
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  const timeStr = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (sameDay) return `Today, ${timeStr}`;
  const dateStr = dt.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${dateStr}, ${timeStr}`;
}

function h2x(h: number, s: number, v: number): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return (
    '#' +
    [f(5), f(3), f(1)]
      .map((x) => Math.round(x * 255).toString(16).padStart(2, '0'))
      .join('')
  );
}

function x2h(x: string): { h: number; s: number; v: number } {
  const r = parseInt(x.slice(1, 3), 16) / 255;
  const g = parseInt(x.slice(3, 5), 16) / 255;
  const b = parseInt(x.slice(5, 7), 16) / 255;
  const M = Math.max(r, g, b);
  const m = Math.min(r, g, b);
  const d = M - m;
  let h = 0;
  if (d) {
    h = M === r ? ((g - b) / d) % 6 : M === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: M ? d / M : 0, v: M };
}

function Icon({ name, className = 'i' }: { name: string; className?: string }) {
  return (
    <svg className={className}>
      <use href={`#${name}`} />
    </svg>
  );
}

function CustomEmojiMark({
  customEmojiId,
  fallbackEmoji
}: {
  customEmojiId: string;
  fallbackEmoji: string;
}) {
  const [imgErr, setImgErr] = useState(false);
  const [blobSrc, setBlobSrc] = useState<string | null>(null);
  const triedFallbackRef = useRef(false);

  useEffect(() => {
    setImgErr(false);
    triedFallbackRef.current = false;
    setBlobSrc((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, [customEmojiId]);

  useEffect(() => {
    return () => {
      if (blobSrc) URL.revokeObjectURL(blobSrc);
    };
  }, [blobSrc]);

  if (!customEmojiId || imgErr) {
    return (
      <span className="cem-badge" title={`Custom Emoji ID: ${customEmojiId}`}>
        <span className="cem-star">✦</span>
        <span>{fallbackEmoji || '✨'}</span>
      </span>
    );
  }

  const directUrl = `/api/custom-emoji-preview/${encodeURIComponent(customEmojiId)}`;

  return (
    <img
      className="cem-img"
      src={blobSrc || directUrl}
      alt={fallbackEmoji || customEmojiId}
      title={`Custom Emoji ID: ${customEmojiId}`}
      onError={async () => {
        if (!triedFallbackRef.current && inMemorySessionToken) {
          triedFallbackRef.current = true;
          const url = await fetchAuthorizedImageBlobUrl(directUrl);
          if (url) {
            setBlobSrc(url);
            return;
          }
        }
        setImgErr(true);
      }}
    />
  );
}

function findMappingForEmoji(
  emoji: string,
  emojiMap: Map<string, BotEmojiItem>
): BotEmojiItem | null {
  const trimmed = String(emoji || '').trim();
  if (!trimmed) return null;
  const direct = emojiMap.get(trimmed);
  if (direct) return direct;
  const nk = normEmojiKey(trimmed);
  if (nk && emojiMap.has(nk)) return emojiMap.get(nk) || null;
  return null;
}

function MappedEmoji({
  emoji,
  emojiMap
}: {
  emoji: string;
  emojiMap: Map<string, BotEmojiItem>;
}) {
  const trimmed = String(emoji || '').trim();
  if (!trimmed) return <span style={{ opacity: 0.4 }}>—</span>;
  const mapped = findMappingForEmoji(trimmed, emojiMap);
  if (mapped?.custom_emoji_id) {
    return (
      <span className="cem-wrap">
        <CustomEmojiMark
          customEmojiId={mapped.custom_emoji_id}
          fallbackEmoji={mapped.fallback_emoji || trimmed}
        />
      </span>
    );
  }
  return <span>{trimmed}</span>;
}

function MappedEmojiText({
  text,
  emojiMap
}: {
  text: string;
  emojiMap: Map<string, BotEmojiItem>;
}) {
  const parts = useMemo(() => String(text || '').split(EMOJI_SPLIT_RE), [text]);
  return (
    <>
      {parts.map((part, idx) => {
        if (!part) return null;
        if (idx % 2 === 1) {
          const mapped = findMappingForEmoji(part, emojiMap);
          if (mapped?.custom_emoji_id) {
            return (
              <span key={idx} className="cem-wrap">
                <CustomEmojiMark
                  customEmojiId={mapped.custom_emoji_id}
                  fallbackEmoji={mapped.fallback_emoji || part}
                />
              </span>
            );
          }
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      })}
    </>
  );
}

interface BotInfo {
  id: number | null;
  name: string;
  username: string;
  connected: boolean;
}

function TelegramAvatar({
  target,
  name,
  sizeClass = 'av',
  style,
  children
}: {
  target: 'bot' | number;
  name: string;
  sizeClass?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  const [blobSrc, setBlobSrc] = useState<string | null>(null);
  const triedFallbackRef = useRef(false);

  useEffect(() => {
    setFailed(false);
    triedFallbackRef.current = false;
    setBlobSrc((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }, [target]);

  useEffect(() => {
    return () => {
      if (blobSrc) URL.revokeObjectURL(blobSrc);
    };
  }, [blobSrc]);

  const initial = (String(name || '').trim()[0] || (target === 'bot' ? 'B' : 'U')).toUpperCase();
  const directUrl = `/api/telegram-avatar/${encodeURIComponent(String(target))}`;

  return (
    <div className={sizeClass} style={style}>
      <span>{initial}</span>
      {!failed ? (
        <img
          className="av-img"
          src={blobSrc || directUrl}
          alt={name || 'Avatar'}
          loading="lazy"
          onError={async () => {
            if (!triedFallbackRef.current && inMemorySessionToken) {
              triedFallbackRef.current = true;
              const url = await fetchAuthorizedImageBlobUrl(directUrl);
              if (url) {
                setBlobSrc(url);
                return;
              }
            }
            setFailed(true);
          }}
        />
      ) : null}
      {children}
    </div>
  );
}

function readStoredPalIdx(): number {
  try {
    return Number(localStorage.getItem('pal')) || 0;
  } catch {
    return 0;
  }
}

function readStoredCustomPals(): PaletteItem[] {
  try {
    const parsed = JSON.parse(localStorage.getItem('cpal') || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p) => p && Array.isArray(p.v) && p.v.length > 1 && p.v.length < 5);
  } catch {
    return [];
  }
}

export default function App() {
  // Auth & Gate State
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [authAdmin, setAuthAdmin] = useState<AuthAdminInfo | null>(null);
  const [gateOpen, setGateOpen] = useState(true);
  const [skipLoading, setSkipLoading] = useState(false);

  const [cur, setCur] = useState(0);
  const [navIdx, setNavIdx] = useState(0);
  const [title, setTitle] = useState('Dashboard');
  const [mode, setMode] = useState<'active' | 'ban'>('active');
  const [query, setQuery] = useState('');

  const [botInfo, setBotInfo] = useState<BotInfo>({
    id: null,
    name: 'Telegram Bot',
    username: '',
    connected: false
  });
  const [dash, setDash] = useState<DashboardStats>({
    totalUsers: 0,
    onlineUsers: 0,
    offlineUsers: 0,
    forceSubCount: 0,
    postEmojiCount: 0,
    botEmojiCount: 0,
    startTime: Date.now()
  });
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [subs, setSubs] = useState<ForceSubItem[]>([]);
  const [removingChatId, setRemovingChatId] = useState<string | null>(null);
  const [users, setUsers] = useState<UserItem[]>([]);
  const [ems, setEms] = useState<BotEmojiItem[]>([]);
  const [admins, setAdmins] = useState<AdminAccountItem[]>([]);

  // Message & Button Templates state
  const [msgTemplates, setMsgTemplates] = useState<MessageTemplateItem[]>([]);
  const [btnTemplates, setBtnTemplates] = useState<ButtonTemplateItem[]>([]);
  const [msgQuery, setMsgQuery] = useState('');
  const [btnQuery, setBtnQuery] = useState('');
  const [btnKindTab, setBtnKindTab] = useState<'inline' | 'keyboard'>('inline');

  const [sheet, setSheet] = useState<SheetState>(null);
  const [sheetError, setSheetError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Sheet form states
  const [subInput, setSubInput] = useState('');
  const [stdEmojiInput, setStdEmojiInput] = useState('');
  const [customEmojiIdInput, setCustomEmojiIdInput] = useState('');
  const [editEmojiIdInput, setEditEmojiIdInput] = useState('');
  const [editMsgText, setEditMsgText] = useState('');
  const [editBtnLabel, setEditBtnLabel] = useState('');
  const [editBtnEmoji, setEditBtnEmoji] = useState('');
  const [editBtnStyle, setEditBtnStyle] = useState<'primary' | 'success' | 'danger' | 'default'>(
    'primary'
  );
  const [adminIdInput, setAdminIdInput] = useState('');
  const [adminPasswordInput, setAdminPasswordInput] = useState('');
  const [adminPermsInput, setAdminPermsInput] = useState<Record<AdminPermissionKey, boolean>>(() =>
    buildAllPermsMap(true)
  );

  // AI Management state
  const [aiSubSection, setAiSubSection] = useState<AiSubSection>('overview');
  const [aiEnabled, setAiEnabled] = useState(true);
  const [aiInstructionItems, setAiInstructionItems] = useState<AiInstructionItem[]>([]);
  const [aiOwnerPresence, setAiOwnerPresence] = useState<OwnerPauseStateView | null>(null);
  const [aiQuotaPause, setAiQuotaPause] = useState<AiQuotaPauseView | null>(null);
  const [aiProviders, setAiProviders] = useState<SafeAiProviderItem[]>([]);
  const [aiProviderCatalog, setAiProviderCatalog] = useState<AiProviderCatalogItem[]>(() =>
    (['xkiro', 'gemini', 'openai', 'anthropic', 'xai'] as AiProviderKind[]).map((kind) => ({
      provider: kind,
      name: AI_PROVIDER_META[kind].name,
      badge: AI_PROVIDER_META[kind].badge,
      defaultModel: AI_PROVIDER_META[kind].defaultModel,
      models: AI_PROVIDER_META[kind].models,
      supportsMultiModelFallback: kind === 'xkiro',
      description: ''
    }))
  );
  const [aiXkiroModels, setAiXkiroModels] = useState<string[]>(XKIRO_DEFAULT_MODELS);
  const [aiEnvFallbacks, setAiEnvFallbacks] = useState<EnvAiFallbackAvailability>({
    xkiro: false,
    gemini: false,
    openai: false,
    anthropic: false,
    xai: false
  });
  const [xkiroQuickKey, setXkiroQuickKey] = useState('');
  const [aiEnginePrimaryLabel, setAiEnginePrimaryLabel] = useState('');
  const [aiHasAnyKey, setAiHasAnyKey] = useState(false);
  const [aiNewRuleInput, setAiNewRuleInput] = useState('');
  const [editAiRuleText, setEditAiRuleText] = useState('');
  const [editAiRuleEnabled, setEditAiRuleEnabled] = useState(true);
  const [provTypeInput, setProvTypeInput] = useState<AiProviderKind>('xkiro');
  const [provLabelInput, setProvLabelInput] = useState('');
  const [provModelInput, setProvModelInput] = useState('');
  const [provKeyInput, setProvKeyInput] = useState('');
  const [provEnabledInput, setProvEnabledInput] = useState(true);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiNotice, setAiNotice] = useState('');
  const [aiError, setAiError] = useState('');
  const [aiProvNotice, setAiProvNotice] = useState('');
  const [aiProvError, setAiProvError] = useState('');
  const [aiLiveActivity, setAiLiveActivity] = useState<LiveAiActivityView>({
    active: false,
    phase: 'idle',
    label: '',
    detail: '',
    source: null,
    updatedAt: 0
  });

  // /ap Link Setup state
  const [apMessage, setApMessage] = useState('');
  const [apUrl, setApUrl] = useState('');
  const [apButtonText, setApButtonText] = useState('');
  const [apButtonStyle, setApButtonStyle] = useState<ApButtonStyle>('primary');
  const [apOpenMode, setApOpenMode] = useState<ApOpenMode>('browser');
  const [apConfigured, setApConfigured] = useState(false);
  const [apLoading, setApLoading] = useState(false);
  const [apSaving, setApSaving] = useState(false);
  const [apNotice, setApNotice] = useState('');
  const [apError, setApError] = useState('');

  // Design palette state
  const [customPals, setCustomPals] = useState<PaletteItem[]>(readStoredCustomPals);
  const [selPal, setSelPal] = useState<number>(readStoredPalIdx);
  const [palCols, setPalCols] = useState<string[]>(['#4de1d0', '#8a7bff', '#ff7aa8', '#ffb86b']);
  const [palAct, setPalAct] = useState(0);
  const [palHsv, setPalHsv] = useState(() => x2h('#4de1d0'));
  const [palHex, setPalHex] = useState('#4de1d0');

  const mainRef = useRef<HTMLElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const svpRef = useRef<HTMLDivElement | null>(null);
  const hbarRef = useRef<HTMLDivElement | null>(null);
  const subFieldRef = useRef<HTMLInputElement | null>(null);
  const stdFieldRef = useRef<HTMLInputElement | null>(null);
  const cidFieldRef = useRef<HTMLInputElement | null>(null);
  const adminIdFieldRef = useRef<HTMLInputElement | null>(null);
  const msgTaRef = useRef<HTMLTextAreaElement | null>(null);
  const aiTaRef = useRef<HTMLTextAreaElement | null>(null);

  const dragStateRef = useRef<{
    x: number;
    w: number;
    base: number;
    id: number;
  } | null>(null);
  const movedRef = useRef(false);
  const [dragNavHighlight, setDragNavHighlight] = useState<number | null>(null);

  const allPals = useMemo(() => BUILTIN_PALS.concat(customPals), [customPals]);

  const emojiMap = useMemo(() => {
    const map = new Map<string, BotEmojiItem>();
    for (const item of ems) {
      if (item.standard_emoji) {
        map.set(item.standard_emoji.trim(), item);
        const nk = normEmojiKey(item.standard_emoji);
        if (nk) map.set(nk, item);
      }
      if (item.standard_emoji_key) {
        map.set(item.standard_emoji_key.trim(), item);
      }
    }
    return map;
  }, [ems]);

  const activeAccents = useMemo<[string, string]>(() => {
    const target = allPals[selPal] || allPals[0];
    return [target.v[1] || target.v[0] || '#8a7bff', target.v[0] || target.v[1] || '#4de1d0'];
  }, [allPals, selPal]);

  const applyPalette = useCallback(
    (idx: number, palsList: PaletteItem[], persist: boolean) => {
      const target = palsList[idx] || palsList[0];
      const finalIdx = palsList[idx] ? idx : 0;
      const rootStyle = document.documentElement.style;
      ['--a', '--b', '--c', '--d'].forEach((cssVar, j) => {
        if (target.def) {
          rootStyle.removeProperty(cssVar);
        } else {
          rootStyle.setProperty(cssVar, target.v[j % target.v.length]);
        }
      });
      const accentPrimary = target.v[1] || target.v[0] || '#8a7bff';
      const accentSecondary = target.v[0] || target.v[1] || '#4de1d0';
      rootStyle.setProperty('--accent', accentPrimary);
      rootStyle.setProperty('--accent2', accentSecondary);
      setSelPal(finalIdx);
      try {
        localStorage.setItem('theme_accents', JSON.stringify([accentPrimary, accentSecondary]));
        if (persist) {
          localStorage.setItem('pal', String(finalIdx));
        }
      } catch {}
    },
    []
  );

  useEffect(() => {
    applyPalette(selPal, allPals, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const authEpochRef = useRef(0);
  const authenticatedRef = useRef(authenticated);
  authenticatedRef.current = authenticated;

  const can = useCallback(
    (perm: AdminPermissionKey): boolean => {
      if (!authAdmin) return false;
      if (authAdmin.isSuper) return true;
      return Boolean(authAdmin.permissions?.[perm]);
    },
    [authAdmin]
  );

  const apiFetch = useCallback(async (url: string, options: RequestInit = {}) => {
    const reqEpoch = authEpochRef.current;
    const headers = new Headers(options.headers || {});
    headers.set('X-Requested-With', 'XMLHttpRequest');
    if (inMemorySessionToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${inMemorySessionToken}`);
    }
    const res = await fetch(url, {
      ...options,
      credentials: 'same-origin',
      headers
    });
    if (res.status === 401 && reqEpoch === authEpochRef.current && authenticatedRef.current) {
      authEpochRef.current += 1;
      inMemorySessionToken = null;
      safeWriteTabMarker(false);
      setAuthenticated(false);
      setAuthAdmin(null);
      setSheet(null);
      setSkipLoading(true);
      setGateOpen(true);
    }
    return res;
  }, []);

  useEffect(() => {
    let active = true;
    const mountEpoch = authEpochRef.current;
    const checkSession = async () => {
      try {
        const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
        if (inMemorySessionToken) {
          headers.Authorization = `Bearer ${inMemorySessionToken}`;
        }
        const r = await fetch('/api/auth/me', {
          credentials: 'same-origin',
          headers
        });
        const data = await r.json().catch(() => null);
        if (!active || !data || mountEpoch !== authEpochRef.current) return;

        if (data.authenticated) {
          const storageWorks = isSessionStorageAvailable();
          const tabMarker = storageWorks ? safeReadTabMarker() : '1';

          // When Remember me was unchecked and sessionStorage is available, end session if tab closed
          if (data.ephemeral && storageWorks && tabMarker !== '1') {
            await fetch('/api/auth/logout', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'X-Requested-With': 'XMLHttpRequest' }
            }).catch(() => {});
            if (!active || mountEpoch !== authEpochRef.current) return;
            inMemorySessionToken = null;
            setAuthenticated(false);
            setAuthAdmin(null);
            setNeedsBootstrap(false);
          } else {
            setAuthenticated(true);
            setAuthAdmin(data.admin);
            setNeedsBootstrap(false);
          }
        } else {
          inMemorySessionToken = null;
          setAuthenticated(false);
          setAuthAdmin(null);
          setNeedsBootstrap(Boolean(data.needsBootstrap));
        }
      } catch {
        if (!active || mountEpoch !== authEpochRef.current) return;
        setAuthenticated(false);
      } finally {
        if (active) setAuthChecked(true);
      }
    };
    checkSession();
    return () => {
      active = false;
    };
  }, []);

  const handleAuthSuccess = useCallback(
    (admin: AuthAdminInfo, remember: boolean, sessionToken?: string) => {
      authEpochRef.current += 1;
      inMemorySessionToken = sessionToken || null;
      safeWriteTabMarker(!remember);
      setAuthAdmin(admin);
      setNeedsBootstrap(false);
      setAuthenticated(true);
      setAuthChecked(true);
      const landingIdx =
        admin.isSuper || admin.permissions?.dashboard
          ? 0
          : admin.permissions?.force_sub
            ? 1
            : admin.permissions?.users
              ? 2
              : 3;
      setCur(landingIdx);
      setNavIdx(landingIdx);
      setTitle(TITLES[landingIdx]);
      if (pillRef.current) {
        pillRef.current.style.transition = '';
        pillRef.current.style.transform = `translateX(${landingIdx * 100}%)`;
      }
    },
    []
  );

  const handleGateDismissed = useCallback(() => {
    setGateOpen(false);
  }, []);

  const handleLogout = useCallback(async () => {
    authEpochRef.current += 1;
    const tokenForLogout = inMemorySessionToken;
    inMemorySessionToken = null;
    safeWriteTabMarker(false);
    setSheet(null);
    setAuthenticated(false);
    setAuthAdmin(null);
    setSkipLoading(true);
    setGateOpen(true);
    try {
      const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
      if (tokenForLogout) {
        headers.Authorization = `Bearer ${tokenForLogout}`;
      }
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers
      });
    } catch {}
  }, []);

  const fetchDashboard = useCallback(async () => {
    try {
      const r = await apiFetch('/api/dashboard');
      if (!r.ok) return;
      const data = await r.json();
      setDash(data);
    } catch {}
  }, [apiFetch]);

  const fetchSubs = useCallback(async () => {
    try {
      const r = await apiFetch('/api/force-sub');
      if (!r.ok) return;
      const data = await r.json();
      setSubs(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const fetchUsers = useCallback(async () => {
    try {
      const r = await apiFetch('/api/users');
      if (!r.ok) return;
      const data = await r.json();
      setUsers(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const fetchEms = useCallback(async () => {
    try {
      const r = await apiFetch('/api/bot-emojis');
      if (!r.ok) return;
      const data = await r.json();
      setEms(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const fetchMsgTemplates = useCallback(async () => {
    try {
      const r = await apiFetch('/api/templates/messages');
      if (!r.ok) return;
      const data = await r.json();
      setMsgTemplates(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const fetchBtnTemplates = useCallback(async () => {
    try {
      const r = await apiFetch('/api/templates/buttons');
      if (!r.ok) return;
      const data = await r.json();
      setBtnTemplates(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const fetchAdmins = useCallback(async () => {
    try {
      const r = await apiFetch('/api/admins');
      if (!r.ok) return;
      const data = await r.json();
      setAdmins(Array.isArray(data.items) ? data.items : []);
    } catch {}
  }, [apiFetch]);

  const applyAiPayload = useCallback((data: any) => {
    if (!data || typeof data !== 'object') return;
    if (typeof data.enabled === 'boolean') {
      setAiEnabled(data.enabled);
    }
    if (Array.isArray(data.instructionItems)) {
      setAiInstructionItems(data.instructionItems);
    }
    if (data.ownerPresence && typeof data.ownerPresence === 'object') {
      setAiOwnerPresence(data.ownerPresence as OwnerPauseStateView);
    }
    if (data.quotaPause && typeof data.quotaPause === 'object') {
      setAiQuotaPause(data.quotaPause as AiQuotaPauseView);
    }
    if (Array.isArray(data.providers)) {
      setAiProviders(data.providers as SafeAiProviderItem[]);
    }
    if (Array.isArray(data.providerCatalog) && data.providerCatalog.length > 0) {
      setAiProviderCatalog(data.providerCatalog as AiProviderCatalogItem[]);
    }
    if (Array.isArray(data.xkiroModels) && data.xkiroModels.length > 0) {
      setAiXkiroModels(data.xkiroModels.map((m: unknown) => String(m || '')).filter(Boolean));
    }
    if (data.envFallbacks && typeof data.envFallbacks === 'object') {
      setAiEnvFallbacks({
        xkiro: Boolean(data.envFallbacks.xkiro),
        gemini: Boolean(data.envFallbacks.gemini),
        openai: Boolean(data.envFallbacks.openai),
        anthropic: Boolean(data.envFallbacks.anthropic),
        xai: Boolean(data.envFallbacks.xai)
      });
    }
    if (data.engineSummary && typeof data.engineSummary === 'object') {
      setAiHasAnyKey(Boolean(data.engineSummary.hasAnyKey));
      setAiEnginePrimaryLabel(
        typeof data.engineSummary.primaryLabel === 'string' ? data.engineSummary.primaryLabel : ''
      );
    } else if (typeof data.hasGeminiKey === 'boolean') {
      setAiHasAnyKey(data.hasGeminiKey);
    }
    if (data.liveActivity && typeof data.liveActivity === 'object') {
      setAiLiveActivity(data.liveActivity as LiveAiActivityView);
    }
  }, []);

  const fetchAiManage = useCallback(async () => {
    setAiLoading(true);
    try {
      const r = await apiFetch('/api/ai-manage');
      if (!r.ok) return;
      const data = await r.json();
      applyAiPayload(data);
    } catch {} finally {
      setAiLoading(false);
    }
  }, [apiFetch, applyAiPayload]);

  const fetchAiLiveStatus = useCallback(async () => {
    try {
      const r = await apiFetch('/api/ai-manage/live-status');
      if (!r.ok) return;
      const data = await r.json();
      if (data?.liveActivity && typeof data.liveActivity === 'object') {
        setAiLiveActivity(data.liveActivity as LiveAiActivityView);
      }
    } catch {}
  }, [apiFetch]);

  const applyApPayload = useCallback((data: Record<string, unknown>) => {
    const cfg =
      data.config && typeof data.config === 'object'
        ? (data.config as Record<string, unknown>)
        : data;
    setApMessage(typeof cfg.message === 'string' ? cfg.message : '');
    setApUrl(typeof cfg.url === 'string' ? cfg.url : '');
    setApButtonText(typeof cfg.buttonText === 'string' ? cfg.buttonText : '');
    const st = cfg.buttonStyle;
    setApButtonStyle(
      st === 'primary' || st === 'success' || st === 'danger' || st === 'default' ? st : 'primary'
    );
    setApOpenMode(cfg.openMode === 'mini_app' ? 'mini_app' : 'browser');
    setApConfigured(Boolean(data.configured));
  }, []);

  const fetchApConfig = useCallback(async () => {
    setApLoading(true);
    try {
      const r = await apiFetch('/api/ap-config');
      if (!r.ok) return;
      const data = await r.json();
      if (data && typeof data === 'object') {
        applyApPayload(data as Record<string, unknown>);
      }
    } catch {} finally {
      setApLoading(false);
    }
  }, [apiFetch, applyApPayload]);

  const fetchBotInfo = useCallback(async () => {
    try {
      const r = await apiFetch('/api/bot-info');
      if (!r.ok) return;
      const data = await r.json();
      if (data && typeof data.name === 'string') {
        setBotInfo(data);
      }
    } catch {}
  }, [apiFetch]);

  useEffect(() => {
    if (!authenticated || !authAdmin) return;

    const canDash = authAdmin.isSuper || Boolean(authAdmin.permissions?.dashboard);
    const canSub = authAdmin.isSuper || Boolean(authAdmin.permissions?.force_sub);
    const canUsers = authAdmin.isSuper || Boolean(authAdmin.permissions?.users);
    const canEmoji = authAdmin.isSuper || Boolean(authAdmin.permissions?.emoji);
    const canTpl = authAdmin.isSuper || Boolean(authAdmin.permissions?.templates);
    const canAdmins = authAdmin.isSuper || Boolean(authAdmin.permissions?.admins);

    fetchBotInfo();
    if (canDash) fetchDashboard();
    if (canSub) fetchSubs();
    if (canUsers) fetchUsers();
    if (canEmoji) fetchEms();
    if (canTpl) {
      fetchMsgTemplates();
      fetchBtnTemplates();
    }
    if (canAdmins) {
      fetchAdmins();
      fetchAiManage();
    }
    if (canAdmins || canTpl) {
      fetchApConfig();
    }

    const pollTimer = setInterval(() => {
      if (canDash) fetchDashboard();
      if (canUsers) fetchUsers();
    }, 2500);

    const botTimer = setInterval(() => {
      fetchBotInfo();
    }, 30000);

    const runtimeTimer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);

    return () => {
      clearInterval(pollTimer);
      clearInterval(botTimer);
      clearInterval(runtimeTimer);
    };
  }, [
    authenticated,
    authAdmin,
    fetchBotInfo,
    fetchDashboard,
    fetchSubs,
    fetchUsers,
    fetchEms,
    fetchMsgTemplates,
    fetchBtnTemplates,
    fetchAdmins,
    fetchAiManage,
    fetchApConfig
  ]);

  useEffect(() => {
    if (!authenticated || !authAdmin || cur !== 10) return;
    const canAdmins = authAdmin.isSuper || Boolean(authAdmin.permissions?.admins);
    if (!canAdmins) return;
    fetchAiManage();
    const aiPoll = setInterval(() => {
      fetchAiManage();
    }, 5000);
    const livePoll = setInterval(() => {
      fetchAiLiveStatus();
    }, 1000);
    return () => {
      clearInterval(aiPoll);
      clearInterval(livePoll);
    };
  }, [authenticated, authAdmin, cur, fetchAiManage, fetchAiLiveStatus]);

  const view = useCallback((p: number, t: string, n: number) => {
    setCur(p);
    setNavIdx(n);
    setTitle(t);
    setDragNavHighlight(null);
    if (pillRef.current) {
      pillRef.current.style.transition = '';
      pillRef.current.style.transform = `translateX(${n * 100}%)`;
    }
    if (mainRef.current) {
      mainRef.current.scrollTop = 0;
    }
  }, []);

  useEffect(() => {
    let liftTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTapAt = 0;
    let lastTapX = -1;
    let lastTapY = -1;

    const getClientCoords = (
      ev: PointerEvent | TouchEvent | MouseEvent
    ): { clientX: number; clientY: number } | null => {
      if ('touches' in ev && ev.touches && ev.touches.length > 0) {
        return { clientX: ev.touches[0].clientX, clientY: ev.touches[0].clientY };
      }
      if ('changedTouches' in ev && ev.changedTouches && ev.changedTouches.length > 0) {
        return { clientX: ev.changedTouches[0].clientX, clientY: ev.changedTouches[0].clientY };
      }
      if ('clientX' in ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        return { clientX: ev.clientX, clientY: ev.clientY };
      }
      return null;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      const coords = getClientCoords(e);
      if (!coords) return;

      const now = Date.now();
      if (
        now - lastTapAt < 60 &&
        Math.abs(coords.clientX - lastTapX) < 4 &&
        Math.abs(coords.clientY - lastTapY) < 4
      ) {
        return;
      }
      lastTapAt = now;
      lastTapX = coords.clientX;
      lastTapY = coords.clientY;

      const target = e.target as HTMLElement | null;
      if (!target) return;

      const btnTarget = target.closest('button,[role=button]') as HTMLElement | null;
      if (btnTarget && !(btnTarget as HTMLButtonElement).disabled) {
        const computed = getComputedStyle(btnTarget);
        if (computed.position === 'static') {
          btnTarget.style.position = 'relative';
        }
        if (computed.overflow !== 'hidden') {
          btnTarget.style.overflow = 'hidden';
        }

        const rect = btnTarget.getBoundingClientRect();
        const baseW = btnTarget.offsetWidth || rect.width;
        const baseH = btnTarget.offsetHeight || rect.height;
        const scaleX = baseW > 0 && rect.width > 0 ? rect.width / baseW : 1;
        const scaleY = baseH > 0 && rect.height > 0 ? rect.height / baseH : 1;
        const x = (coords.clientX - rect.left) / scaleX - btnTarget.clientLeft;
        const y = (coords.clientY - rect.top) / scaleY - btnTarget.clientTop;
        const d = Math.max(baseW, baseH) * 2;

        const s = document.createElement('span');
        s.className = 'rp';
        s.style.cssText = `width:${d}px;height:${d}px;left:${x}px;top:${y}px`;
        btnTarget.appendChild(s);

        const cleanup = () => s.remove();
        s.addEventListener('animationend', cleanup, { once: true });
        setTimeout(cleanup, 700);
      }

      const cardTarget = target.closest('.hero,.tile,.stat') as HTMLElement | null;
      if (cardTarget) {
        document.querySelectorAll('.lift').forEach((x) => x !== cardTarget && x.classList.remove('lift'));
        cardTarget.classList.add('lift');
        if (liftTimer) clearTimeout(liftTimer);
        liftTimer = setTimeout(() => cardTarget.classList.remove('lift'), 700);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.key === 'Enter' && target && target.matches('[role=button]')) {
        target.click();
      }
      if (e.key === 'Escape') {
        setSheet(null);
      }
    };

    document.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      if (liftTimer) clearTimeout(liftTimer);
    };
  }, []);

  // Draggable bottom nav pill
  const handleNavPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    const pl = pillRef.current;
    if (!pl) return;
    dragStateRef.current = {
      x: e.clientX,
      w: pl.offsetWidth,
      base: navIdx * pl.offsetWidth,
      id: e.pointerId
    };
    movedRef.current = false;
  };

  const handleNavPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const dg = dragStateRef.current;
    const nv = navRef.current;
    const pl = pillRef.current;
    if (!dg || !nv || !pl) return;

    const dx = e.clientX - dg.x;
    if (!movedRef.current && Math.abs(dx) < 8) return;
    if (!movedRef.current) {
      movedRef.current = true;
      try {
        nv.setPointerCapture(dg.id);
      } catch {}
      pl.style.transition = 'none';
    }
    const px = Math.max(0, Math.min(3 * dg.w, dg.base + dx));
    pl.style.transform = `translateX(${px}px) scale(1.12,.92)`;
    const k = Math.round(px / dg.w);
    setDragNavHighlight(k);
  };

  const endNavDrag = () => {
    const dg = dragStateRef.current;
    const pl = pillRef.current;
    if (!dg || !pl) return;
    dragStateRef.current = null;
    if (!movedRef.current) return;

    pl.style.transition = '';
    const m = pl.style.transform.match(/translateX\(([-\d.]+)px/);
    const k = Math.round((m ? +m[1] : 0) / dg.w);
    if (k === navIdx) {
      pl.style.transform = `translateX(${k * 100}%)`;
      setDragNavHighlight(null);
    } else {
      view(k, TITLES[k], k);
    }
    setTimeout(() => {
      movedRef.current = false;
    }, 0);
  };

  const handleNavClickCapture = (e: React.MouseEvent<HTMLElement>) => {
    if (movedRef.current) {
      e.stopPropagation();
      e.preventDefault();
    }
  };

  const openAddAdminSheet = () => {
    setSheetError('');
    setAdminIdInput('');
    setAdminPasswordInput('');
    setAdminPermsInput(buildAllPermsMap(true));
    setSheet({ type: 'add-admin' });
    setTimeout(() => adminIdFieldRef.current?.focus(), 60);
  };

  const openFabSheet = () => {
    setSheetError('');
    if (cur === 1) {
      setSubInput('');
      setSheet({ type: 'add-sub' });
      setTimeout(() => subFieldRef.current?.focus(), 60);
    } else if (cur === 4) {
      setStdEmojiInput('');
      setCustomEmojiIdInput('');
      setSheet({ type: 'add-emoji' });
      setTimeout(() => stdFieldRef.current?.focus(), 60);
    } else if (cur === 9) {
      openAddAdminSheet();
    }
  };

  const handleAddSub = async () => {
    const v = subInput.trim();
    if (!v) {
      subFieldRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch('/api/force-sub', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: v })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not add channel');
        return;
      }
      if (Array.isArray(data.items)) setSubs(data.items);
      else await fetchSubs();
      await fetchDashboard();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveSub = (chatId: string) => {
    setRemovingChatId(chatId);
    setTimeout(async () => {
      try {
        const r = await apiFetch(`/api/force-sub/${encodeURIComponent(chatId)}`, {
          method: 'DELETE'
        });
        if (r.ok) {
          const data = await r.json();
          if (Array.isArray(data.items)) setSubs(data.items);
          else setSubs((prev) => prev.filter((s) => s.chat_id !== chatId));
          fetchDashboard();
        }
      } finally {
        setRemovingChatId(null);
      }
    }, 350);
  };

  const handleAddEmoji = async () => {
    const e = stdEmojiInput.trim();
    const id = customEmojiIdInput.trim();
    if (!e) {
      stdFieldRef.current?.focus();
      return;
    }
    if (!id) {
      cidFieldRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch('/api/bot-emojis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ standard_emoji: e, custom_emoji_id: id })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not add mapping');
        return;
      }
      if (Array.isArray(data.items)) setEms(data.items);
      else await fetchEms();
      await fetchDashboard();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveEmojiEdit = async () => {
    if (!sheet || sheet.type !== 'edit-emoji') return;
    const v = editEmojiIdInput.trim();
    if (!v) return;
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(
        `/api/bot-emojis/${encodeURIComponent(sheet.item.standard_emoji_key)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ custom_emoji_id: v })
        }
      );
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not save mapping');
        return;
      }
      if (Array.isArray(data.items)) setEms(data.items);
      else await fetchEms();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteEmoji = async (key: string) => {
    try {
      const r = await apiFetch(`/api/bot-emojis/${encodeURIComponent(key)}`, {
        method: 'DELETE'
      });
      const data = await r.json();
      if (r.ok) {
        if (Array.isArray(data.items)) setEms(data.items);
        else setEms((prev) => prev.filter((item) => item.standard_emoji_key !== key));
        await fetchDashboard();
      }
    } catch {}
  };

  const handleToggleBan = async (user: UserItem) => {
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/users/${user.id}/ban`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ banned: !user.banned })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not update user');
        return;
      }
      setUsers((prev) =>
        prev.map((u) => (u.id === user.id ? { ...u, banned: Boolean(data.banned) } : u))
      );
      await fetchDashboard();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  // Message template handlers
  const insertVariableIntoMessage = (token: string) => {
    const el = msgTaRef.current;
    if (!el) {
      setEditMsgText((prev) => `${prev}${token}`);
      return;
    }
    const start = el.selectionStart ?? editMsgText.length;
    const end = el.selectionEnd ?? editMsgText.length;
    const next = editMsgText.slice(0, start) + token + editMsgText.slice(end);
    setEditMsgText(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + token.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleSaveMessageTemplate = async () => {
    if (!sheet || sheet.type !== 'edit-message') return;
    if (!editMsgText.trim()) {
      setSheetError('Message text cannot be empty');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/templates/messages/${encodeURIComponent(sheet.item.key)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: editMsgText })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not save message template');
        return;
      }
      if (Array.isArray(data.items)) setMsgTemplates(data.items);
      else await fetchMsgTemplates();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetMessageTemplate = async () => {
    if (!sheet || sheet.type !== 'edit-message') return;
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/templates/messages/${encodeURIComponent(sheet.item.key)}/reset`, {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not reset message template');
        return;
      }
      if (Array.isArray(data.items)) {
        setMsgTemplates(data.items);
        const updated = data.items.find((x: MessageTemplateItem) => x.key === sheet.item.key);
        if (updated) {
          setEditMsgText(updated.text);
        }
      }
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  // Button template handlers
  const handleSaveButtonTemplate = async () => {
    if (!sheet || sheet.type !== 'edit-button') return;
    const label = editBtnLabel.trim();
    if (!label) {
      setSheetError('Button name cannot be empty');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/templates/buttons/${encodeURIComponent(sheet.item.key)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label,
          emoji: editBtnEmoji.trim(),
          style: editBtnStyle
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not save button template');
        return;
      }
      if (Array.isArray(data.items)) setBtnTemplates(data.items);
      else await fetchBtnTemplates();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetButtonTemplate = async () => {
    if (!sheet || sheet.type !== 'edit-button') return;
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/templates/buttons/${encodeURIComponent(sheet.item.key)}/reset`, {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not reset button template');
        return;
      }
      if (Array.isArray(data.items)) {
        setBtnTemplates(data.items);
      }
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  // Admin management handlers
  const handleAddAdmin = async () => {
    const id = adminIdInput.trim();
    const pw = adminPasswordInput;
    if (!/^\d{4,20}$/.test(id)) {
      setSheetError('Enter a valid numeric Telegram User ID');
      adminIdFieldRef.current?.focus();
      return;
    }
    if (pw.length < 4) {
      setSheetError('Password must be at least 4 characters');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch('/api/admins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminId: id,
          password: pw,
          permissions: adminPermsInput
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not add admin');
        return;
      }
      if (Array.isArray(data.items)) setAdmins(data.items);
      else await fetchAdmins();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveAdminEdit = async () => {
    if (!sheet || sheet.type !== 'edit-admin') return;
    const pw = adminPasswordInput;
    if (pw && pw.length < 4) {
      setSheetError('Password must be at least 4 characters');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/admins/${encodeURIComponent(sheet.item.adminId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: pw || undefined,
          permissions: adminPermsInput
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not update admin');
        return;
      }
      if (Array.isArray(data.items)) setAdmins(data.items);
      else await fetchAdmins();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteAdmin = async (adminId: string) => {
    setSubmitting(true);
    setSheetError('');
    try {
      const r = await apiFetch(`/api/admins/${encodeURIComponent(adminId)}`, {
        method: 'DELETE'
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not delete admin');
        return;
      }
      if (Array.isArray(data.items)) setAdmins(data.items);
      else setAdmins((prev) => prev.filter((a) => a.adminId !== adminId));
      setSheet((prev) => (prev?.type === 'edit-admin' && prev.item.adminId === adminId ? null : prev));
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateOwnerPresence = async (next: {
    manualStatus?: 'auto' | 'online' | 'offline';
    pauseTimeoutMinutes?: number;
  }) => {
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch('/api/ai-manage', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerPresence: next })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not update Owner Presence settings');
        return;
      }
      applyAiPayload(data);
      setAiNotice(
        next.manualStatus
          ? next.manualStatus === 'online'
            ? 'Owner Online: Inbox AI paused'
            : next.manualStatus === 'offline'
              ? 'Owner Offline: Inbox AI forced active'
              : 'Auto Online/Offline detection enabled'
          : `Auto-resume timeout set to ${next.pauseTimeoutMinutes}m`
      );
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleQuickSaveXkiro = async () => {
    const apiKey = xkiroQuickKey.trim();
    if (!apiKey) {
      setAiProvError('Paste your xKiro API Key first');
      return;
    }
    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'xkiro',
          label: 'xKiro Gateway',
          model: XKIRO_DEFAULT_MODELS[0],
          apiKey,
          enabled: true
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not save xKiro API Key');
        return;
      }
      applyAiPayload(data);
      setXkiroQuickKey('');
      setAiProvNotice('xKiro connected with automatic multi-model fallback');
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const openAddAiProvider = (presetKind?: AiProviderKind, presetModel?: string) => {
    const hasXkiro = aiProviders.some((p) => p.provider === 'xkiro');
    const defaultKind: AiProviderKind = presetKind || (hasXkiro ? 'gemini' : 'xkiro');
    setProvTypeInput(defaultKind);
    setProvLabelInput(`${AI_PROVIDER_META[defaultKind].badge} Primary`);
    setProvModelInput(presetModel || AI_PROVIDER_META[defaultKind].defaultModel);
    setProvKeyInput('');
    setProvEnabledInput(true);
    setSheetError('');
    setAiProvError('');
    setSheet({ type: 'add-ai-provider' });
  };

  const openEditAiProvider = (item: SafeAiProviderItem, overrideModel?: string) => {
    setProvTypeInput(item.provider);
    setProvLabelInput(item.label);
    setProvModelInput(overrideModel || item.model || AI_PROVIDER_META[item.provider].defaultModel);
    setProvKeyInput('');
    setProvEnabledInput(item.enabled);
    setSheetError('');
    setAiProvError('');
    setSheet({ type: 'edit-ai-provider', item });
  };

  const handleSetPrimaryAiProvider = async (id: string) => {
    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/providers/${encodeURIComponent(id)}/primary`, {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not set primary provider');
        return;
      }
      applyAiPayload(data);
      setAiProvNotice('Primary AI provider updated');
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleQuickSelectCatalogModel = async (
    kind: AiProviderKind,
    chosenModel: string
  ) => {
    const existing = aiProviders.find((p) => p.provider === kind);
    const hasEnv = aiEnvFallbacks[kind];
    if (!existing && !hasEnv) {
      openAddAiProvider(kind, chosenModel);
      return;
    }

    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const url = existing
        ? `/api/ai-manage/providers/${encodeURIComponent(existing.id)}`
        : '/api/ai-manage/providers';
      const method = existing ? 'PATCH' : 'POST';
      const r = await apiFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: kind,
          label: existing?.label || `${AI_PROVIDER_META[kind].badge} Primary`,
          model: chosenModel,
          enabled: true
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not update AI model');
        return;
      }
      applyAiPayload(data);
      setAiProvNotice(`${AI_PROVIDER_META[kind].badge} model switched to ${chosenModel}`);
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleSaveAiProvider = async () => {
    const label = provLabelInput.trim();
    const model = provModelInput.trim();
    const apiKey = provKeyInput.trim();
    const isAdd = sheet?.type === 'add-ai-provider';
    const isEdit = sheet?.type === 'edit-ai-provider';
    if (!isAdd && !isEdit) return;

    if (isAdd && !apiKey && !aiEnvFallbacks[provTypeInput]) {
      setSheetError(
        `Enter a ${AI_PROVIDER_META[provTypeInput].badge} API key (no .env fallback detected for this provider)`
      );
      return;
    }

    setSubmitting(true);
    setSheetError('');
    setAiProvError('');
    setAiProvNotice('');
    try {
      const url = isEdit
        ? `/api/ai-manage/providers/${encodeURIComponent(sheet.item.id)}`
        : '/api/ai-manage/providers';
      const method = isEdit ? 'PATCH' : 'POST';
      const bodyPayload: Record<string, unknown> = {
        provider: provTypeInput,
        label: label || undefined,
        model: model || undefined,
        enabled: provEnabledInput
      };
      if (apiKey) bodyPayload.apiKey = apiKey;

      const r = await apiFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload)
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not save AI provider');
        return;
      }
      applyAiPayload(data);
      setSheet(null);
      setAiProvNotice(isEdit ? 'AI provider updated' : 'AI provider added');
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleAiProvider = async (item: SafeAiProviderItem) => {
    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/providers/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !item.enabled })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not toggle AI provider');
        return;
      }
      applyAiPayload(data);
      setAiProvNotice(`${item.label} ${!item.enabled ? 'enabled' : 'disabled'}`);
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleMoveAiProvider = async (id: string, delta: -1 | 1) => {
    const idx = aiProviders.findIndex((p) => p.id === id);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= aiProviders.length) return;
    const nextOrder = aiProviders.map((p) => p.id);
    const [moved] = nextOrder.splice(idx, 1);
    nextOrder.splice(targetIdx, 0, moved);

    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/providers/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: nextOrder })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not reorder providers');
        return;
      }
      applyAiPayload(data);
      setAiProvNotice('Failover priority updated');
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleDeleteAiProvider = async (id: string) => {
    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/providers/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not delete AI provider');
        return;
      }
      applyAiPayload(data);
      setSheet((prev) => (prev?.type === 'edit-ai-provider' && prev.item.id === id ? null : prev));
      setAiProvNotice('AI provider removed');
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleClearAiCooldowns = async () => {
    setAiSaving(true);
    setAiProvError('');
    setAiProvNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/providers/clear-cooldowns', {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiProvError(data.error || 'Could not clear cooldowns');
        return;
      }
      applyAiPayload(data);
      setAiProvNotice('Provider cooldowns reset');
    } catch {
      setAiProvError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  // AI Management handlers
  const handleToggleAiEnabled = async () => {
    const nextEnabled = !aiEnabled;
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch('/api/ai-manage', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not update Auto-Reply setting');
        return;
      }
      applyAiPayload(data);
      setAiNotice(data.enabled ? 'AI Auto-Reply turned ON' : 'AI Auto-Reply turned OFF');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleAddAiInstruction = async () => {
    const trimmed = aiNewRuleInput.trim();
    if (!trimmed) {
      setAiError('Enter an instruction or memory rule before adding');
      setAiNotice('');
      aiTaRef.current?.focus();
      return;
    }
    if (trimmed.length > 2000) {
      setAiError('Each instruction item cannot exceed 2000 characters');
      setAiNotice('');
      return;
    }
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed, enabled: true })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not add instruction item');
        return;
      }
      applyAiPayload(data);
      setAiNewRuleInput('');
      setAiNotice('Instruction item added');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleToggleAiRule = async (item: AiInstructionItem) => {
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/items/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !item.enabled })
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not update instruction rule');
        return;
      }
      applyAiPayload(data);
      setAiNotice(!item.enabled ? 'Rule enabled' : 'Rule paused');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const openEditAiRule = (item: AiInstructionItem) => {
    setEditAiRuleText(item.text);
    setEditAiRuleEnabled(item.enabled !== false);
    setSheetError('');
    setSheet({ type: 'edit-ai-instruction', item });
  };

  const handleSaveEditAiRule = async () => {
    if (sheet?.type !== 'edit-ai-instruction') return;
    const trimmed = editAiRuleText.trim();
    if (!trimmed) {
      setSheetError('Instruction text cannot be empty');
      return;
    }
    if (trimmed.length > 2000) {
      setSheetError('Instruction text cannot exceed 2000 characters');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/items/${encodeURIComponent(sheet.item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed, enabled: editAiRuleEnabled })
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not update instruction rule');
        return;
      }
      applyAiPayload(data);
      setSheet(null);
      setAiNotice('Instruction updated');
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteAiRule = async (id: string) => {
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch(`/api/ai-manage/items/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not delete instruction rule');
        return;
      }
      applyAiPayload(data);
      setAiNotice('Instruction removed');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleClearAiInstructions = async () => {
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/clear', {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not clear AI instructions');
        return;
      }
      applyAiPayload(data);
      setAiNotice('All custom instructions cleared');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleResetAiInstructions = async () => {
    setAiSaving(true);
    setAiError('');
    setAiNotice('');
    try {
      const r = await apiFetch('/api/ai-manage/reset', {
        method: 'POST'
      });
      const data = await r.json();
      if (!r.ok) {
        setAiError(data.error || 'Could not reset AI instruction');
        return;
      }
      applyAiPayload(data);
      setAiNotice('Reset to default AI instruction');
    } catch {
      setAiError('Network error');
    } finally {
      setAiSaving(false);
    }
  };

  const handleSaveApConfig = async () => {
    const message = apMessage.trim();
    const url = apUrl.trim();
    const buttonText = apButtonText.trim();
    setApError('');
    setApNotice('');

    if (!message || !url || !buttonText) {
      setApError('Message, URL, and Button Label are required');
      return;
    }
    if (!/^(https?:\/\/|tg:\/\/)\S+/i.test(url)) {
      setApError('Enter a valid URL starting with https://, http://, or tg://');
      return;
    }
    if (apOpenMode === 'mini_app' && !/^https:\/\//i.test(url)) {
      setApError('Telegram Mini App requires an https:// URL');
      return;
    }

    setApSaving(true);
    try {
      const r = await apiFetch('/api/ap-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message,
          url,
          buttonText,
          buttonStyle: apButtonStyle,
          openMode: apOpenMode
        })
      });
      const data = await r.json();
      if (!r.ok) {
        setApError(data.error || 'Could not save /ap link configuration');
        return;
      }
      applyApPayload(data);
      setApNotice('/ap link setup saved');
    } catch {
      setApError('Network error');
    } finally {
      setApSaving(false);
    }
  };

  const handleClearApConfig = async () => {
    setApSaving(true);
    setApError('');
    setApNotice('');
    try {
      const r = await apiFetch('/api/ap-config', { method: 'DELETE' });
      const data = await r.json();
      if (!r.ok) {
        setApError(data.error || 'Could not clear /ap link configuration');
        return;
      }
      applyApPayload(data);
      setApNotice('/ap link setup cleared');
    } catch {
      setApError('Network error');
    } finally {
      setApSaving(false);
    }
  };

  // Design palette helpers
  const openCreatePalette = () => {
    const baseCols = (allPals[selPal] || allPals[0]).v.slice(0, 4);
    const firstHex = baseCols[0] || '#4de1d0';
    setPalCols(baseCols);
    setPalAct(0);
    setPalHsv(x2h(firstHex));
    setPalHex(firstHex);
    setSheetError('');
    setSheet({ type: 'create-palette' });
  };

  const pickPaletteChip = (idx: number, nextCols?: string[]) => {
    const list = nextCols || palCols;
    const hex = list[idx] || '#4de1d0';
    setPalAct(idx);
    setPalHsv(x2h(hex));
    setPalHex(hex);
  };

  const updateActiveHsv = (nextHsv: { h: number; s: number; v: number }, skipHex = false) => {
    const hex = h2x(nextHsv.h, nextHsv.s, nextHsv.v);
    setPalHsv(nextHsv);
    setPalCols((prev) => prev.map((c, idx) => (idx === palAct ? hex : c)));
    if (!skipHex) setPalHex(hex);
  };

  const handleDragBox = (
    el: HTMLDivElement | null,
    e: React.PointerEvent<HTMLDivElement>,
    cb: (x: number, y: number) => void
  ) => {
    if (!el) return;
    el.setPointerCapture(e.pointerId);
    const apply = (ev: PointerEvent | React.PointerEvent<HTMLDivElement>) => {
      const r = el.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
      const y = Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height));
      cb(x, y);
    };
    apply(e);
    const onMove = (ev: PointerEvent) => apply(ev);
    const onEnd = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onEnd);
      el.removeEventListener('pointercancel', onEnd);
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onEnd);
    el.addEventListener('pointercancel', onEnd);
  };

  const handleSaveCustomPalette = () => {
    const nextCus = [...customPals, { n: 'Custom', v: palCols.slice() }];
    setCustomPals(nextCus);
    try {
      localStorage.setItem('cpal', JSON.stringify(nextCus));
    } catch {}
    const merged = BUILTIN_PALS.concat(nextCus);
    applyPalette(merged.length - 1, merged, true);
    setSheet(null);
  };

  const handleDeleteCustomPalette = (idx: number, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextCus = customPals.slice();
    nextCus.splice(idx - BUILTIN_PALS.length, 1);
    setCustomPals(nextCus);
    try {
      localStorage.setItem('cpal', JSON.stringify(nextCus));
    } catch {}
    const merged = BUILTIN_PALS.concat(nextCus);
    const nextSel = selPal === idx ? 0 : selPal > idx ? selPal - 1 : selPal;
    applyPalette(nextSel, merged, true);
  };

  const filteredUsers = useMemo(() => {
    const k = query.trim().toLowerCase();
    return users
      .map((u, i) => ({ u, i }))
      .filter(
        ({ u }) =>
          (mode === 'ban' ? u.banned : !u.banned) &&
          (!k || (u.name + u.username + u.id).toLowerCase().includes(k))
      );
  }, [users, mode, query]);

  const filteredMessages = useMemo(() => {
    const k = msgQuery.trim().toLowerCase();
    if (!k) return msgTemplates;
    return msgTemplates.filter(
      (m) =>
        m.label.toLowerCase().includes(k) ||
        m.category.toLowerCase().includes(k) ||
        m.text.toLowerCase().includes(k)
    );
  }, [msgTemplates, msgQuery]);

  const filteredButtons = useMemo(() => {
    const k = btnQuery.trim().toLowerCase();
    return btnTemplates.filter(
      (b) =>
        b.kind === btnKindTab &&
        (!k ||
          b.label.toLowerCase().includes(k) ||
          b.groupName.toLowerCase().includes(k) ||
          b.emoji.includes(k))
    );
  }, [btnTemplates, btnKindTab, btnQuery]);

  const pct = dash.totalUsers > 0 ? dash.onlineUsers / dash.totalUsers : 0;
  const dashOffset = 226.2 * (1 - pct);
  const pctLabel = `${Math.round(pct * 100)}%`;
  const runtimeLabel = formatRuntimeShort(nowTick - (dash.startTime || nowTick));

  const activeSheetUser =
    sheet && sheet.type === 'user' ? users.find((u) => u.id === sheet.userId) || null : null;

  const activeNav = dragNavHighlight !== null ? dragNavHighlight : navIdx;

  const editBtnMapping = useMemo(
    () => (editBtnEmoji.trim() ? findMappingForEmoji(editBtnEmoji.trim(), emojiMap) : null),
    [editBtnEmoji, emojiMap]
  );

  const profileNumericId =
    authAdmin && /^\d{4,20}$/.test(authAdmin.adminId) ? Number(authAdmin.adminId) : null;
  const profileDisplayName =
    authAdmin?.name?.trim() ||
    authAdmin?.username?.trim() ||
    (authAdmin?.adminId ? `Admin ${authAdmin.adminId}` : 'Admin');
  const profileRoleLabel = authAdmin?.isSuper ? 'Owner' : 'Admin';

  return (
    <>
      <svg className="absolute w-0 h-0 overflow-hidden pointer-events-none" aria-hidden="true">
        <defs>
          <symbol id="home" viewBox="0 0 24 24">
            <path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />
          </symbol>
          <symbol id="lock" viewBox="0 0 24 24">
            <rect x="5" y="11" width="14" height="9" rx="2.5" />
            <path d="M8 11V8a4 4 0 0 1 8 0v3" />
          </symbol>
          <symbol id="users" viewBox="0 0 24 24">
            <circle cx="9" cy="8" r="3.5" />
            <path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14a6 6 0 0 1 3.5 6" />
          </symbol>
          <symbol id="spark" viewBox="0 0 24 24">
            <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z" />
          </symbol>
          <symbol id="trash" viewBox="0 0 24 24">
            <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" />
          </symbol>
          <symbol id="edit" viewBox="0 0 24 24">
            <path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4" />
          </symbol>
          <symbol id="search" viewBox="0 0 24 24">
            <circle cx="11" cy="11" r="6.5" />
            <path d="M16 16l4.5 4.5" />
          </symbol>
          <symbol id="plus" viewBox="0 0 24 24">
            <path d="M12 5v14M5 12h14" />
          </symbol>
          <symbol id="clock" viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="8.5" />
            <path d="M12 7.5V12l3 2" />
          </symbol>
          <symbol id="chev" viewBox="0 0 24 24">
            <path d="M9 6l6 6-6 6" />
          </symbol>
          <symbol id="more" viewBox="0 0 24 24">
            <rect x="4" y="4" width="6.5" height="6.5" rx="2" />
            <rect x="13.5" y="4" width="6.5" height="6.5" rx="2" />
            <rect x="4" y="13.5" width="6.5" height="6.5" rx="2" />
            <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="2" />
          </symbol>
          <symbol id="pal" viewBox="0 0 24 24">
            <path d="M12 3a9 9 0 1 0 0 18c1.4 0 2-1 1.6-2-.5-1.3.3-2.5 1.7-2.5H17a4 4 0 0 0 4-4A9 9 0 0 0 12 3z" />
            <circle cx="7.5" cy="11" r="1" />
            <circle cx="10.5" cy="7.5" r="1" />
            <circle cx="15" cy="7.5" r="1" />
          </symbol>
          <symbol id="tpl" viewBox="0 0 24 24">
            <rect x="4" y="4" width="16" height="14" rx="3" />
            <path d="M8 9h8M8 13h5M8 18l-3 3v-3" />
          </symbol>
          <symbol id="msg" viewBox="0 0 24 24">
            <path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z" />
            <path d="M8 10h8M8 14h5" />
          </symbol>
          <symbol id="btnic" viewBox="0 0 24 24">
            <rect x="3" y="7" width="18" height="10" rx="3.5" />
            <path d="M8 12h8" />
          </symbol>
          <symbol id="check" viewBox="0 0 24 24">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </symbol>
          <symbol id="arrowl" viewBox="0 0 24 24">
            <path d="M15 6l-6 6 6 6" />
          </symbol>
          <symbol id="shield" viewBox="0 0 24 24">
            <path d="M12 3l7 3v5c0 4.5-3 8.3-7 9.8C8 19.3 5 15.5 5 11V6l7-3z" />
            <circle cx="12" cy="10.5" r="2" />
            <path d="M8.8 16a3.6 3.6 0 0 1 6.4 0" />
          </symbol>
          <symbol id="logout" viewBox="0 0 24 24">
            <path d="M10 17l-5-5 5-5M5 12h11M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" />
          </symbol>
          <symbol id="bot" viewBox="0 0 24 24">
            <rect x="4" y="7" width="16" height="12" rx="4" />
            <path d="M12 3v4M9 12.5h.01M15 12.5h.01M9.5 16h5" />
          </symbol>
          <symbol id="link" viewBox="0 0 24 24">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
          </symbol>
        </defs>
      </svg>

      {gateOpen ? (
        <AuthGate
          authChecked={authChecked}
          authenticated={authenticated}
          needsBootstrap={needsBootstrap}
          skipLoading={skipLoading}
          accentColors={activeAccents}
          onAuthSuccess={handleAuthSuccess}
          onGateDismissed={handleGateDismissed}
        />
      ) : null}

      <div className="bg">
        <i />
        <i />
        <i />
      </div>

      <div className="app">
        <header className="g">
          <div className="hl">
            {authenticated ? (
              <TelegramAvatar target="bot" name={botInfo.name} sizeClass="bav" />
            ) : (
              <div className="bav">{(botInfo.name[0] || 'B').toUpperCase()}</div>
            )}
            <div className="bt">
              <b>{botInfo.name}</b>
            </div>
          </div>
          <h1 id="ttl">{title}</h1>
        </header>

        <button
          className="g bk2"
          id="back"
          hidden={cur < 4}
          aria-label="Back"
          onClick={() => {
            if (cur === 7 || cur === 8) {
              view(6, 'Message Template', 3);
            } else if (cur === 10 && aiSubSection !== 'overview') {
              setAiSubSection('overview');
              setTitle('AI Management');
            } else {
              view(3, 'More', 3);
            }
          }}
        >
          <Icon name="arrowl" />
          Back
        </button>

        <main ref={mainRef}>
          <section className={`pg${cur === 0 ? ' on' : ''}`} id="p0">
            {!can('dashboard') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <>
                <div className="g hero">
                  <div className="hero-head">
                    <div
                      className="ic"
                      style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                    >
                      <Icon name="users" />
                    </div>
                    <span className="hl2">Users</span>
                  </div>
                  <b id="hu">{nf(dash.totalUsers)}</b>
                  <div className="ring">
                    <svg viewBox="0 0 86 86">
                      <defs>
                        <linearGradient id="rg" x1="0" y1="0" x2="1" y2="1">
                          <stop offset="0" stopColor="#3ddc84" />
                          <stop offset="1" stopColor="#4de1d0" />
                        </linearGradient>
                      </defs>
                      <circle
                        cx="43"
                        cy="43"
                        r="36"
                        fill="none"
                        stroke="rgba(128,140,170,.28)"
                        strokeWidth="8"
                      />
                      <circle
                        id="ron"
                        cx="43"
                        cy="43"
                        r="36"
                        fill="none"
                        stroke="url(#rg)"
                        strokeWidth="8"
                        strokeLinecap="round"
                        strokeDasharray="226.2"
                        strokeDashoffset={dashOffset}
                      />
                    </svg>
                    <em id="rp">{pctLabel}</em>
                  </div>
                </div>

                <div className="g stat">
                  <div className="st">
                    <i className="lamp on" />
                    <div>
                      <b id="on">{nf(dash.onlineUsers)}</b>
                      <small>Online users</small>
                    </div>
                  </div>
                  <div className="sep" />
                  <div className="st">
                    <i className="lamp off" />
                    <div>
                      <b id="off">{nf(dash.offlineUsers)}</b>
                      <small>Offline users</small>
                    </div>
                  </div>
                </div>

                <div className="grid">
                  <div className="g tile">
                    <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--c))' }}>
                      <Icon name="lock" />
                    </div>
                    <div>
                      <b id="hf">{nf(dash.forceSubCount)}</b>
                      <span>Force Sub</span>
                    </div>
                  </div>
                  <div className="g tile">
                    <div className="ic" style={{ background: 'linear-gradient(140deg,var(--d),var(--c))' }}>
                      <Icon name="spark" />
                    </div>
                    <div>
                      <b id="hp">{nf(dash.postEmojiCount)}</b>
                      <span>Post Emoji</span>
                    </div>
                  </div>
                  <div className="g tile">
                    <div className="ic" style={{ background: 'linear-gradient(140deg,var(--a),var(--b))' }}>
                      <Icon name="spark" />
                    </div>
                    <div>
                      <b id="hb">{nf(dash.botEmojiCount)}</b>
                      <span>Bot Emoji</span>
                    </div>
                  </div>
                  <div className="g tile">
                    <div className="ic" style={{ background: 'linear-gradient(140deg,var(--c),var(--d))' }}>
                      <Icon name="clock" />
                    </div>
                    <div>
                      <b style={{ fontSize: 24, lineHeight: 1.2 }}>{runtimeLabel}</b>
                      <span>Runtime</span>
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>

          <section className={`pg${cur === 1 ? ' on' : ''}`} id="p1">
            {!can('force_sub') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <div id="fl">
                {subs.length ? (
                  subs.map((s, i) => {
                    const displayTitle = s.title || s.username || s.chat_id;
                    const displaySub = s.username || s.chat_id;
                    return (
                      <div
                        key={s.chat_id}
                        className={`g row${removingChatId === s.chat_id ? ' out' : ''}`}
                      >
                        <div
                          className="av"
                          style={{ background: `linear-gradient(140deg,${GRADS[i % 5]})` }}
                        >
                          {displayTitle[0]?.toUpperCase() || 'C'}
                        </div>
                        <div className="tx">
                          <b>{displayTitle}</b>
                          <small>{displaySub}</small>
                        </div>
                        <button
                          className="btn r"
                          aria-label="Remove"
                          onClick={() => handleRemoveSub(s.chat_id)}
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    );
                  })
                ) : (
                  <div className="empty">No channels yet</div>
                )}
              </div>
            )}
          </section>

          <section className={`pg${cur === 2 ? ' on' : ''}`} id="p2">
            {!can('users') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <>
                <label className="g search">
                  <Icon name="search" />
                  <input
                    id="q"
                    placeholder="Search"
                    autoComplete="off"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <div className="g seg" id="seg">
                  <div
                    className="pill"
                    id="sp"
                    style={{ transform: `translateX(${mode === 'ban' ? 100 : 0}%)` }}
                  />
                  <button
                    data-m="active"
                    className={mode === 'active' ? 'on' : ''}
                    onClick={() => setMode('active')}
                  >
                    Active user
                  </button>
                  <button
                    data-m="ban"
                    className={mode === 'ban' ? 'on' : ''}
                    onClick={() => setMode('ban')}
                  >
                    Ban user
                  </button>
                </div>
                <div id="ul">
                  {filteredUsers.length ? (
                    filteredUsers.map(({ u, i }, r) => (
                      <div
                        key={u.id}
                        className={`g row${u.banned ? ' ban' : ''}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setSheetError('');
                          setSheet({ type: 'user', userId: u.id, gradIdx: i });
                        }}
                      >
                        <TelegramAvatar
                          target={u.id}
                          name={u.name}
                          sizeClass="av"
                          style={{ background: `linear-gradient(140deg,${GRADS[i % 5]})` }}
                        >
                          {mode === 'active' && r < 3 ? (
                            <span className="rk" style={{ background: MEDALS[r] }}>
                              {r + 1}
                            </span>
                          ) : null}
                        </TelegramAvatar>
                        <div className="tx">
                          <b>{u.name}</b>
                          <small>{u.banned ? 'Banned' : u.username || 'No username'}</small>
                        </div>
                        <div className="use">
                          <b>{nf(u.uses)}</b>
                          <small>uses</small>
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="empty">
                      {mode === 'ban' ? 'No banned users' : 'No active users'}
                    </div>
                  )}
                </div>
              </>
            )}
          </section>

          <section className={`pg${cur === 3 ? ' on' : ''}`} id="p3">
            {authAdmin ? (
              <div className="g row more-prof" id="moreProfile">
                {authenticated && profileNumericId ? (
                  <TelegramAvatar
                    target={profileNumericId}
                    name={profileDisplayName}
                    sizeClass="av more-prof-av"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  />
                ) : (
                  <div
                    className="av more-prof-av"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  >
                    {(profileDisplayName[0] || 'A').toUpperCase()}
                  </div>
                )}
                <div className="tx">
                  <b>{profileDisplayName}</b>
                </div>
                <span className="more-prof-role-box">{profileRoleLabel}</span>
              </div>
            ) : null}
            {can('admins') ? (
              <div
                className="g row"
                id="goAd"
                role="button"
                tabIndex={0}
                onClick={() => {
                  fetchAdmins();
                  view(9, 'Admin', 3);
                }}
              >
                <div className="ic" style={{ background: 'linear-gradient(140deg,var(--c),var(--b))' }}>
                  <Icon name="shield" />
                </div>
                <div className="tx">
                  <b>Admin</b>
                </div>
                <span className="arr">
                  <Icon name="chev" />
                </span>
              </div>
            ) : null}
            {can('admins') ? (
              <div
                className="g row"
                id="goAi"
                role="button"
                tabIndex={0}
                onClick={() => {
                  setAiNotice('');
                  setAiError('');
                  setAiProvNotice('');
                  setAiProvError('');
                  setAiSubSection('overview');
                  fetchAiManage();
                  view(10, 'AI Management', 3);
                }}
              >
                <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}>
                  <Icon name="bot" />
                </div>
                <div className="tx">
                  <b>AI Management</b>
                </div>
                <span className="arr">
                  <Icon name="chev" />
                </span>
              </div>
            ) : null}
            {can('admins') || can('templates') ? (
              <div
                className="g row"
                id="goAp"
                role="button"
                tabIndex={0}
                onClick={() => {
                  setApNotice('');
                  setApError('');
                  fetchApConfig();
                  view(11, 'Link Setup (/ap)', 3);
                }}
              >
                <div className="ic" style={{ background: 'linear-gradient(140deg,var(--a),var(--c))' }}>
                  <Icon name="link" />
                </div>
                <div className="tx">
                  <b>Link Setup (/ap)</b>
                </div>
                <span className="arr">
                  <Icon name="chev" />
                </span>
              </div>
            ) : null}
            {can('emoji') ? (
              <div
                className="g row"
                id="goEm"
                role="button"
                tabIndex={0}
                onClick={() => view(4, 'Emoji', 3)}
              >
                <div className="ic" style={{ background: 'linear-gradient(140deg,var(--a),var(--b))' }}>
                  <Icon name="spark" />
                </div>
                <div className="tx">
                  <b>Emoji</b>
                </div>
                <span className="arr">
                  <Icon name="chev" />
                </span>
              </div>
            ) : null}
            {can('templates') ? (
              <div
                className="g row"
                id="goTpl"
                role="button"
                tabIndex={0}
                onClick={() => view(6, 'Message Template', 3)}
              >
                <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--c))' }}>
                  <Icon name="tpl" />
                </div>
                <div className="tx">
                  <b>Message Template</b>
                </div>
                <span className="arr">
                  <Icon name="chev" />
                </span>
              </div>
            ) : null}
            <div
              className="g row"
              id="goDe"
              role="button"
              tabIndex={0}
              onClick={() => view(5, 'Design', 3)}
            >
              <div className="ic" style={{ background: 'linear-gradient(140deg,var(--c),var(--d))' }}>
                <Icon name="pal" />
              </div>
              <div className="tx">
                <b>Design</b>
              </div>
              <span className="arr">
                <Icon name="chev" />
              </span>
            </div>
            <div
              className="g row"
              id="goLogout"
              role="button"
              tabIndex={0}
              onClick={handleLogout}
            >
              <div className="ic" style={{ background: 'linear-gradient(140deg,var(--d),var(--c))' }}>
                <Icon name="logout" />
              </div>
              <div className="tx">
                <b>Logout</b>
              </div>
              <span className="arr">
                <Icon name="chev" />
              </span>
            </div>
          </section>

          <section className={`pg${cur === 4 ? ' on' : ''}`} id="p4">
            <div id="el">
              {ems.length ? (
                ems.map((m) => (
                  <div key={m.standard_emoji_key} className="g row">
                    <div className="em">{m.standard_emoji}</div>
                    <span className="arr">
                      <Icon name="chev" />
                    </span>
                    <div className="em" style={{ width: 'auto' }}>
                      <CustomEmojiMark
                        customEmojiId={m.custom_emoji_id}
                        fallbackEmoji={m.fallback_emoji || m.standard_emoji}
                      />
                    </div>
                    <div className="tx">
                      <small
                        style={{
                          direction: 'ltr',
                          display: 'block',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis'
                        }}
                      >
                        {m.custom_emoji_id}
                      </small>
                    </div>
                    <button
                      className="btn"
                      aria-label="Edit"
                      onClick={() => {
                        setSheetError('');
                        setEditEmojiIdInput(m.custom_emoji_id);
                        setSheet({ type: 'edit-emoji', item: m });
                      }}
                    >
                      <Icon name="edit" />
                    </button>
                    <button
                      className="btn r"
                      aria-label="Delete"
                      onClick={() => handleDeleteEmoji(m.standard_emoji_key)}
                    >
                      <Icon name="trash" />
                    </button>
                  </div>
                ))
              ) : (
                <div className="empty">No mappings yet</div>
              )}
            </div>
          </section>

          <section className={`pg${cur === 5 ? ' on' : ''}`} id="p5">
            <div id="pl">
              <button
                className="g sw add"
                aria-label="New design"
                onClick={openCreatePalette}
              >
                <Icon name="plus" />
              </button>
              {allPals.map((p, i) => (
                <button
                  key={`${p.n}-${i}`}
                  className={`g sw${i === selPal ? ' on' : ''}`}
                  aria-label={p.n}
                  style={{ background: `linear-gradient(135deg,${p.v.join(',')})` }}
                  onClick={() => applyPalette(i, allPals, true)}
                >
                  {i === selPal ? <Icon name="check" /> : null}
                  {i >= BUILTIN_PALS.length ? (
                    <span
                      className="x"
                      role="button"
                      aria-label="Delete"
                      onClick={(e) => handleDeleteCustomPalette(i, e)}
                    >
                      <Icon name="trash" />
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </section>

          {/* Page 6: Message Template Menu */}
          <section className={`pg${cur === 6 ? ' on' : ''}`} id="p6">
            <div
              className="g row"
              id="goEditMsg"
              role="button"
              tabIndex={0}
              onClick={() => {
                setMsgQuery('');
                view(7, 'Edit Message', 3);
              }}
            >
              <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}>
                <Icon name="msg" />
              </div>
              <div className="tx">
                <b>Edit Message</b>
              </div>
              <span className="arr">
                <Icon name="chev" />
              </span>
            </div>
            <div
              className="g row"
              id="goEditBtn"
              role="button"
              tabIndex={0}
              onClick={() => {
                setBtnQuery('');
                view(8, 'Edit Button', 3);
              }}
            >
              <div className="ic" style={{ background: 'linear-gradient(140deg,var(--a),var(--d))' }}>
                <Icon name="btnic" />
              </div>
              <div className="tx">
                <b>Edit Button</b>
              </div>
              <span className="arr">
                <Icon name="chev" />
              </span>
            </div>
          </section>

          {/* Page 7: Edit Message List */}
          <section className={`pg${cur === 7 ? ' on' : ''}`} id="p7">
            <label className="g search">
              <Icon name="search" />
              <input
                placeholder="Search messages"
                autoComplete="off"
                value={msgQuery}
                onChange={(e) => setMsgQuery(e.target.value)}
              />
            </label>
            <div id="ml">
              {filteredMessages.length ? (
                filteredMessages.map((m, idx) => (
                  <div
                    key={m.key}
                    className="g row"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setSheetError('');
                      setEditMsgText(m.text);
                      setSheet({ type: 'edit-message', item: m });
                    }}
                  >
                    <div
                      className="ic"
                      style={{
                        flex: 'none',
                        background: `linear-gradient(140deg,${GRADS[idx % 5]})`
                      }}
                    >
                      <Icon name="msg" />
                    </div>
                    <div className="tx">
                      <b>{m.label}</b>
                      <small style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <MappedEmojiText text={m.text.replace(/\n+/g, ' • ')} emojiMap={emojiMap} />
                      </small>
                    </div>
                    <span className="arr">
                      <Icon name="edit" />
                    </span>
                  </div>
                ))
              ) : (
                <div className="empty">No matching messages</div>
              )}
            </div>
          </section>

          {/* Page 8: Edit Button List */}
          <section className={`pg${cur === 8 ? ' on' : ''}`} id="p8">
            <div className="g seg" id="btnSeg">
              <div
                className="pill"
                style={{ transform: `translateX(${btnKindTab === 'keyboard' ? 100 : 0}%)` }}
              />
              <button
                className={btnKindTab === 'inline' ? 'on' : ''}
                onClick={() => setBtnKindTab('inline')}
              >
                Inline Buttons
              </button>
              <button
                className={btnKindTab === 'keyboard' ? 'on' : ''}
                onClick={() => setBtnKindTab('keyboard')}
              >
                Keyboard Buttons
              </button>
            </div>
            <label className="g search">
              <Icon name="search" />
              <input
                placeholder="Search buttons"
                autoComplete="off"
                value={btnQuery}
                onChange={(e) => setBtnQuery(e.target.value)}
              />
            </label>
            <div id="bl">
              {filteredButtons.length ? (
                filteredButtons.map((b) => {
                  const stOpt =
                    STYLE_OPTIONS.find((opt) => opt.value === b.style) || STYLE_OPTIONS[0];
                  return (
                    <div
                      key={b.key}
                      className="g row"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setSheetError('');
                        setEditBtnLabel(b.label);
                        setEditBtnEmoji(b.emoji || '');
                        setEditBtnStyle(b.style || 'primary');
                        setSheet({ type: 'edit-button', item: b });
                      }}
                    >
                      <div className="em">
                        <MappedEmoji emoji={b.emoji} emojiMap={emojiMap} />
                      </div>
                      <div className="tx">
                        <b>
                          <MappedEmojiText text={b.label} emojiMap={emojiMap} />
                        </b>
                        <small style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span>{b.groupName}</span>
                          <span>•</span>
                          <span
                            className="st-dot"
                            style={{ background: stOpt.color, display: 'inline-block' }}
                          />
                          <span>{stOpt.label}</span>
                        </small>
                      </div>
                      <span className="arr">
                        <Icon name="edit" />
                      </span>
                    </div>
                  );
                })
              ) : (
                <div className="empty">No matching buttons</div>
              )}
            </div>
          </section>
          {/* Page 9: Admin Management */}
          <section className={`pg${cur === 9 ? ' on' : ''}`} id="p9">
            {!can('admins') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <>
                <button
                  type="button"
                  className="g row add-admin-top"
                  id="addAdminTop"
                  onClick={openAddAdminSheet}
                >
                  <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}>
                    <Icon name="plus" />
                  </div>
                  <div className="tx">
                    <b>Add Admin</b>
                  </div>
                  <span className="arr">
                    <Icon name="chev" />
                  </span>
                </button>
                <div id="al">
                {admins.length ? (
                  admins.map((a, idx) => {
                    const numericTarget = /^\d{4,20}$/.test(a.adminId) ? Number(a.adminId) : 'bot';
                    const enabledCount = PERMISSION_DEFS.filter(
                      (p) => a.isSuper || a.permissions?.[p.key]
                    ).length;
                    const openEditAdmin = () => {
                      setSheetError('');
                      setAdminPasswordInput('');
                      setAdminPermsInput(
                        a.isSuper
                          ? buildAllPermsMap(true)
                          : {
                              dashboard: Boolean(a.permissions?.dashboard),
                              force_sub: Boolean(a.permissions?.force_sub),
                              users: Boolean(a.permissions?.users),
                              emoji: Boolean(a.permissions?.emoji),
                              templates: Boolean(a.permissions?.templates),
                              admins: Boolean(a.permissions?.admins)
                            }
                      );
                      setSheet({ type: 'edit-admin', item: a });
                    };
                    return (
                      <div key={a.adminId} className="g row">
                        {authenticated && numericTarget !== 'bot' ? (
                          <TelegramAvatar
                            target={numericTarget}
                            name={a.name}
                            sizeClass="av"
                            style={{ background: `linear-gradient(140deg,${GRADS[idx % 5]})` }}
                          />
                        ) : (
                          <div
                            className="av"
                            style={{ background: `linear-gradient(140deg,${GRADS[idx % 5]})` }}
                          >
                            {(a.name[0] || 'A').toUpperCase()}
                          </div>
                        )}
                        <div className="tx">
                          <b>{a.name}</b>
                          <small>
                            {a.username ? `${a.username} • ` : ''}ID: {a.adminId} •{' '}
                            {a.isSuper
                              ? 'All permissions'
                              : `${enabledCount}/${PERMISSION_DEFS.length} permissions`}
                          </small>
                        </div>
                        <button className="btn" aria-label="Edit" onClick={openEditAdmin}>
                          <Icon name="edit" />
                        </button>
                        {!a.isSuper && a.adminId !== authAdmin?.adminId ? (
                          <button
                            className="btn r"
                            aria-label="Delete"
                            onClick={() => handleDeleteAdmin(a.adminId)}
                          >
                            <Icon name="trash" />
                          </button>
                        ) : null}
                      </div>
                    );
                  })
                ) : (
                  <div className="empty">No admins yet</div>
                )}
                </div>
              </>
            )}
          </section>

          {/* Page 10: AI Management */}
          <section className={`pg${cur === 10 ? ' on' : ''}`} id="p10">
            {!can('admins') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <>
                <div className="ai-subnav" role="tablist" aria-label="AI Management Sections">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiSubSection === 'overview'}
                    className={`ai-subnav-btn${aiSubSection === 'overview' ? ' on' : ''}`}
                    onClick={() => {
                      setAiSubSection('overview');
                      setTitle('AI Management');
                    }}
                  >
                    Overview
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiSubSection === 'all_api'}
                    className={`ai-subnav-btn${aiSubSection === 'all_api' ? ' on' : ''}`}
                    onClick={() => {
                      setAiSubSection('all_api');
                      setTitle('All AI API');
                    }}
                  >
                    All AI API
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={aiSubSection === 'instructions'}
                    className={`ai-subnav-btn${aiSubSection === 'instructions' ? ' on' : ''}`}
                    onClick={() => {
                      setAiSubSection('instructions');
                      setTitle('Instructions / AI Prompt');
                    }}
                  >
                    Instructions
                  </button>
                </div>

                {aiLiveActivity.active ? (
                  <div className="g ai-live-banner" role="status" aria-live="polite">
                    <div className="ai-live-top">
                      <span className="ai-live-label">{aiLiveActivity.label || '🧠 Thinking...'}</span>
                      <span className="ai-live-meta">
                        {aiLiveActivity.source === 'business_inbox'
                          ? 'Business Inbox'
                          : '/ai Admin Agent'}
                      </span>
                    </div>
                    {aiLiveActivity.detail ? (
                      <div className="ai-live-detail">{aiLiveActivity.detail}</div>
                    ) : null}
                    <div className="ai-live-steps">
                      <div
                        className={`ai-live-step${aiLiveActivity.phase === 'thinking' ? ' on' : ''}`}
                      >
                        🧠 Thinking
                      </div>
                      <div
                        className={`ai-live-step${aiLiveActivity.phase === 'working' ? ' on' : ''}`}
                      >
                        ⚙️ Working
                      </div>
                      <div
                        className={`ai-live-step${aiLiveActivity.phase === 'writing' ? ' on' : ''}`}
                      >
                        ✍️ Writing
                      </div>
                    </div>
                  </div>
                ) : null}

                {aiSubSection === 'overview' ? (
                  <>
                    <button
                      type="button"
                      className="g row ai-toggle-row"
                      id="aiAutoToggle"
                      disabled={aiSaving}
                      onClick={handleToggleAiEnabled}
                    >
                      <div className="ic" style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}>
                        <Icon name="bot" />
                      </div>
                      <div className="tx">
                        <b>AI Auto-Reply</b>
                        <small>
                          {aiLiveActivity.active
                            ? `${aiLiveActivity.label} · ${aiLiveActivity.detail || 'Processing'}`
                            : !aiEnabled
                              ? 'Disabled manually for inbox replies'
                              : aiOwnerPresence?.paused
                                ? 'Silently paused — Owner is online'
                                : aiQuotaPause?.paused
                                  ? 'Silently paused — All AI quotas exhausted'
                                  : aiHasAnyKey
                                    ? `Active (${aiEnginePrimaryLabel || 'Configured AI'})`
                                    : 'No active AI API key configured'}
                        </small>
                      </div>
                      <span className={`sw-pill${aiEnabled ? ' on' : ''}`} />
                    </button>

                    <div
                      className="g row"
                      id="goAiAllApi"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setAiSubSection('all_api');
                        setTitle('All AI API');
                      }}
                    >
                      <div className="ic" style={{ background: 'linear-gradient(140deg,#00c2ff,#7b61ff)' }}>
                        <Icon name="spark" />
                      </div>
                      <div className="tx">
                        <b>All AI API</b>
                        <small>
                          {aiHasAnyKey
                            ? `${aiEnginePrimaryLabel || 'Ready'} · ${aiProviders.length} configured · ${aiProviderCatalog.length} providers`
                            : `Configure xKiro, Gemini, OpenAI, Claude, or Grok`}
                        </small>
                      </div>
                      <span className="arr">
                        <Icon name="chev" />
                      </span>
                    </div>

                    <div
                      className="g row"
                      id="goAiInstructions"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setAiSubSection('instructions');
                        setTitle('Instructions / AI Prompt');
                      }}
                    >
                      <div className="ic" style={{ background: 'linear-gradient(140deg,var(--a),var(--b))' }}>
                        <Icon name="tpl" />
                      </div>
                      <div className="tx">
                        <b>Instructions / AI Prompt</b>
                        <small>
                          {aiInstructionItems.filter((it) => it.enabled !== false).length} active /{' '}
                          {aiInstructionItems.length} rules · Applied to Inbox &amp; /ai Agent
                        </small>
                      </div>
                      <span className="arr">
                        <Icon name="chev" />
                      </span>
                    </div>

                    <div className="g ai-card">
                      <div className="ai-card-head">
                        <b>Owner Online Auto-Pause</b>
                        <span
                          className={`ai-status-pill ${
                            aiOwnerPresence?.paused ? 'warn' : 'ok'
                          }`}
                        >
                          {aiOwnerPresence?.paused
                            ? aiOwnerPresence.reason === 'manual_online'
                              ? 'Manual Pause'
                              : `Paused (${Math.max(1, Math.ceil((aiOwnerPresence.remainingSeconds || 0) / 60))}m left)`
                            : aiOwnerPresence?.manualStatus === 'offline'
                              ? 'Forced Active'
                              : 'Auto Ready'}
                        </span>
                      </div>
                      <span className="ai-hint">
                        Automatically pauses Business Inbox AI whenever you reply directly in chat, and resumes once inactive.
                      </span>
                      <div className="ai-seg3">
                        {(
                          [
                            { id: 'auto', label: 'Auto Detect' },
                            { id: 'online', label: 'Online (Pause)' },
                            { id: 'offline', label: 'Offline (Active)' }
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={aiSaving}
                            className={`ai-seg3-btn${
                              (aiOwnerPresence?.manualStatus || 'auto') === opt.id ? ' on' : ''
                            }`}
                            onClick={() => handleUpdateOwnerPresence({ manualStatus: opt.id })}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <div className="ai-timeout-row">
                        <small style={{ fontSize: 12, color: 'var(--t2)', fontWeight: 600 }}>
                          Auto-resume inactivity:
                        </small>
                        <div className="ai-timeout-chips">
                          {OWNER_TIMEOUT_OPTIONS.map((mins) => (
                            <button
                              key={mins}
                              type="button"
                              disabled={aiSaving}
                              className={`ai-tchip${
                                (aiOwnerPresence?.pauseTimeoutMinutes ?? 7) === mins ? ' on' : ''
                              }`}
                              onClick={() =>
                                handleUpdateOwnerPresence({ pauseTimeoutMinutes: mins })
                              }
                            >
                              {mins}m
                            </button>
                          ))}
                        </div>
                      </div>
                      {aiOwnerPresence?.lastOwnerActivityAt ? (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--t2)',
                            marginTop: 8,
                            fontVariantNumeric: 'tabular-nums'
                          }}
                        >
                          Last owner message: {formatLastSeen(aiOwnerPresence.lastOwnerActivityAt)}
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}

                {aiSubSection === 'all_api' ? (
                  <>
                    <div className="g ai-card">
                      <div className="ai-card-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            className="ai-sub-back"
                            onClick={() => {
                              setAiSubSection('overview');
                              setTitle('AI Management');
                            }}
                          >
                            ← Back
                          </button>
                          <b>All AI API</b>
                        </div>
                        <div className="ai-list-act">
                          {aiQuotaPause?.paused || aiProviders.some((p) => p.inCooldown) ? (
                            <button
                              type="button"
                              className="ai-mini-btn"
                              disabled={aiSaving}
                              onClick={handleClearAiCooldowns}
                            >
                              Reset Cooldowns
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="ai-mini-btn"
                            id="aiAddProviderBtn"
                            disabled={aiSaving}
                            onClick={() => openAddAiProvider()}
                          >
                            + Add Key
                          </button>
                        </div>
                      </div>

                      {aiQuotaPause?.paused ? (
                        <span className="ai-msg err" style={{ marginBottom: 8 }}>
                          All AI providers exhausted — Business Inbox AI is silently paused (
                          {Math.max(1, Math.ceil((aiQuotaPause.remainingSeconds || 0) / 60))}m cooldown left).
                        </span>
                      ) : null}

                      <span className="ai-hint">
                        Select any supported AI provider and model below, paste your API key, and switch your active #1 primary engine anytime with automatic failover.
                      </span>

                      {!aiProviders.some((p) => p.provider === 'xkiro') ? (
                        <div className="ai-xkiro-box">
                          <div className="ai-xkiro-top">
                            <b>xKiro One-Key Setup (xkiro.com)</b>
                            <span className="ai-status-pill ok">{aiXkiroModels.length} Free Models</span>
                          </div>
                          <span className="ai-hint" style={{ marginBottom: 4 }}>
                            Enter one xKiro API key to auto-failover across {aiXkiroModels[0]} and {aiXkiroModels.length - 1} more free models.
                          </span>
                          <div className="ai-xkiro-row">
                            <input
                              className="fld"
                              type="password"
                              autoComplete="off"
                              style={{ direction: 'ltr' }}
                              placeholder="Paste single xKiro API Key..."
                              value={xkiroQuickKey}
                              onChange={(e) => {
                                setXkiroQuickKey(e.target.value);
                                if (aiProvError) setAiProvError('');
                              }}
                              onKeyDown={(e) => e.key === 'Enter' && handleQuickSaveXkiro()}
                            />
                            <button
                              type="button"
                              className="ai-xkiro-save"
                              disabled={aiSaving}
                              onClick={handleQuickSaveXkiro}
                            >
                              {aiSaving ? 'Saving...' : 'Connect'}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      <div className="ai-cat-list">
                        {aiProviderCatalog.map((cat) => {
                          const meta = AI_PROVIDER_META[cat.provider] || AI_PROVIDER_META.xkiro;
                          const matched = aiProviders.filter((p) => p.provider === cat.provider);
                          const primaryMatch = matched[0] || null;
                          const hasEnv = aiEnvFallbacks[cat.provider];
                          const activeModel = primaryMatch?.model || cat.defaultModel;
                          const isPrimary = Boolean(primaryMatch && primaryMatch.enabled && primaryMatch.priority === 0);
                          const statusLabel = primaryMatch
                            ? !primaryMatch.enabled
                              ? 'Disabled'
                              : primaryMatch.inCooldown
                                ? 'Cooldown'
                                : isPrimary
                                  ? 'Primary #1'
                                  : 'Ready'
                            : hasEnv
                              ? '.env Ready'
                              : 'Not Set';

                          return (
                            <div
                              key={cat.provider}
                              className={`ai-cat-item${isPrimary ? ' primary' : ''}`}
                            >
                              <div className="ai-cat-head">
                                <div className="ai-cat-title">
                                  <span className="ai-prov-kind" style={{ background: meta.color }}>
                                    {cat.badge}
                                  </span>
                                  <b>{cat.name}</b>
                                </div>
                                <span
                                  style={{
                                    fontSize: 12,
                                    fontWeight: 700,
                                    color:
                                      statusLabel === 'Not Set' || statusLabel === 'Disabled'
                                        ? 'var(--t2)'
                                        : statusLabel === 'Cooldown'
                                          ? 'var(--d)'
                                          : 'var(--a)'
                                  }}
                                >
                                  {statusLabel}
                                </span>
                              </div>

                              <div className="ai-cat-meta">
                                <span>Model: {activeModel}</span>
                                <span aria-hidden="true">·</span>
                                <span>
                                  {primaryMatch?.hasCustomKey
                                    ? `Key: ${primaryMatch.maskedKey}`
                                    : hasEnv
                                      ? 'Key: .env fallback'
                                      : 'No key saved'}
                                </span>
                              </div>

                              <div className="ai-preset-chips" style={{ marginBottom: 6 }}>
                                {cat.models.map((mName) => {
                                  const selected = activeModel === mName;
                                  return (
                                    <button
                                      key={mName}
                                      type="button"
                                      disabled={aiSaving}
                                      className={`ai-tchip${selected ? ' on' : ''}`}
                                      onClick={() => handleQuickSelectCatalogModel(cat.provider, mName)}
                                    >
                                      {mName.replace(/^qwen\//, '')}
                                    </button>
                                  );
                                })}
                              </div>

                              <div className="ai-cat-acts">
                                <button
                                  type="button"
                                  className="ai-mini-btn"
                                  disabled={aiSaving}
                                  onClick={() =>
                                    primaryMatch
                                      ? openEditAiProvider(primaryMatch)
                                      : openAddAiProvider(cat.provider, activeModel)
                                  }
                                >
                                  {primaryMatch?.hasCustomKey ? 'Update Key / Model' : 'Enter API Key'}
                                </button>
                                {primaryMatch && (!isPrimary || !primaryMatch.enabled) ? (
                                  <button
                                    type="button"
                                    className="ai-mini-btn"
                                    disabled={aiSaving}
                                    onClick={() => handleSetPrimaryAiProvider(primaryMatch.id)}
                                  >
                                    Use as Primary
                                  </button>
                                ) : null}
                                {primaryMatch ? (
                                  <button
                                    type="button"
                                    className="ai-mini-btn"
                                    disabled={aiSaving}
                                    onClick={() => handleToggleAiProvider(primaryMatch)}
                                  >
                                    {primaryMatch.enabled ? 'Disable' : 'Enable'}
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {aiProvError ? (
                        <span className="ai-msg err" style={{ marginTop: 10, marginBottom: 0 }}>
                          {aiProvError}
                        </span>
                      ) : null}
                      {!aiProvError && aiProvNotice ? (
                        <span className="ai-msg ok" style={{ marginTop: 10, marginBottom: 0 }}>
                          {aiProvNotice}
                        </span>
                      ) : null}
                    </div>

                    {aiProviders.length > 0 ? (
                      <div className="g ai-card">
                        <div className="ai-card-head">
                          <b>Failover Priority Order</b>
                          <small>{aiProviders.filter((p) => p.enabled).length} enabled</small>
                        </div>
                        <div className="ai-prov-list">
                          {aiProviders.map((prov, idx) => {
                            const meta = AI_PROVIDER_META[prov.provider] || AI_PROVIDER_META.xkiro;
                            const statusText = !prov.enabled
                              ? 'Disabled'
                              : prov.inCooldown
                                ? 'Cooldown'
                                : prov.hasCustomKey || prov.usesEnvFallback
                                  ? 'Ready'
                                  : 'No Key';
                            const statusCls = !prov.enabled
                              ? ''
                              : prov.inCooldown
                                ? 'warn'
                                : prov.hasCustomKey || prov.usesEnvFallback
                                  ? 'ok'
                                  : 'err';
                            return (
                              <div
                                key={prov.id}
                                className={`ai-prov-item${!prov.enabled ? ' off' : ''}`}
                              >
                                <div className="ai-prov-mv">
                                  <button
                                    type="button"
                                    className="ai-mv-btn"
                                    disabled={aiSaving || idx === 0}
                                    aria-label="Move provider up"
                                    onClick={() => handleMoveAiProvider(prov.id, -1)}
                                  >
                                    ▲
                                  </button>
                                  <button
                                    type="button"
                                    className="ai-mv-btn"
                                    disabled={aiSaving || idx === aiProviders.length - 1}
                                    aria-label="Move provider down"
                                    onClick={() => handleMoveAiProvider(prov.id, 1)}
                                  >
                                    ▼
                                  </button>
                                </div>
                                <div className="ai-prov-main">
                                  <div className="ai-prov-top">
                                    <span className="ai-prov-rank">#{idx + 1}</span>
                                    <span
                                      className="ai-prov-kind"
                                      style={{ background: meta.color }}
                                    >
                                      {meta.badge}
                                    </span>
                                    <span className="ai-prov-name">{prov.label}</span>
                                    <span className={`ai-status-pill ${statusCls}`}>
                                      {statusText}
                                    </span>
                                  </div>
                                  <div className="ai-prov-sub">
                                    <span>
                                      {prov.model || meta.defaultModel}
                                      {prov.provider === 'xkiro' ? ` +${Math.max(0, aiXkiroModels.length - 1)} fallback` : ''}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {prov.hasCustomKey
                                        ? prov.maskedKey || 'Encrypted Key'
                                        : prov.usesEnvFallback
                                          ? 'Using .env key'
                                          : 'Missing key'}
                                    </span>
                                  </div>
                                  {prov.lastError ? (
                                    <div className="ai-prov-err">{prov.lastError}</div>
                                  ) : null}
                                </div>
                                <div className="ai-prov-ctrls">
                                  <button
                                    type="button"
                                    className="ai-rule-sw"
                                    disabled={aiSaving}
                                    aria-label={prov.enabled ? 'Disable provider' : 'Enable provider'}
                                    onClick={() => handleToggleAiProvider(prov)}
                                  >
                                    <span className={`sw-pill${prov.enabled ? ' on' : ''}`} />
                                  </button>
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={aiSaving}
                                    aria-label="Edit provider"
                                    onClick={() => openEditAiProvider(prov)}
                                  >
                                    <Icon name="edit" />
                                  </button>
                                  <button
                                    type="button"
                                    className="btn r"
                                    disabled={aiSaving}
                                    aria-label="Delete provider"
                                    onClick={() => handleDeleteAiProvider(prov.id)}
                                  >
                                    <Icon name="trash" />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}

                {aiSubSection === 'instructions' ? (
                  <>
                    <div className="g ai-card">
                      <div className="ai-card-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            className="ai-sub-back"
                            onClick={() => {
                              setAiSubSection('overview');
                              setTitle('AI Management');
                            }}
                          >
                            ← Back
                          </button>
                          <b>Instructions / AI Prompt</b>
                        </div>
                        <small>{aiNewRuleInput.length} / 2000</small>
                      </div>
                      <textarea
                        ref={aiTaRef}
                        className="ai-ta"
                        id="aiRuleInput"
                        maxLength={2000}
                        value={aiNewRuleInput}
                        onChange={(e) => {
                          setAiNewRuleInput(e.target.value);
                          if (aiError) setAiError('');
                          if (aiNotice) setAiNotice('');
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            handleAddAiInstruction();
                          }
                        }}
                        placeholder="Add a reply rule, tone guideline, or memory point..."
                      />
                      <div className="ai-add-row">
                        <button
                          type="button"
                          className="go"
                          id="aiAddRuleBtn"
                          disabled={aiSaving}
                          onClick={handleAddAiInstruction}
                        >
                          {aiSaving ? 'Saving...' : 'Add Instruction'}
                        </button>
                      </div>
                      {aiError ? <span className="ai-msg err" style={{ marginTop: 10, marginBottom: 0 }}>{aiError}</span> : null}
                      {!aiError && aiNotice ? <span className="ai-msg ok" style={{ marginTop: 10, marginBottom: 0 }}>{aiNotice}</span> : null}
                    </div>

                    <div className="g ai-card">
                      <div className="ai-card-head" style={{ marginBottom: 4 }}>
                        <b>Saved Instructions</b>
                        <div className="ai-list-act">
                          <button
                            type="button"
                            className="ai-mini-btn danger"
                            id="aiClearBtn"
                            disabled={aiSaving || aiInstructionItems.length === 0}
                            onClick={handleClearAiInstructions}
                          >
                            Clear
                          </button>
                          <button
                            type="button"
                            className="ai-mini-btn"
                            id="aiResetBtn"
                            disabled={aiSaving}
                            onClick={handleResetAiInstructions}
                          >
                            Reset
                          </button>
                        </div>
                      </div>
                      <div className="ai-list-meta">
                        <span>
                          {aiInstructionItems.filter((it) => it.enabled !== false).length} active
                        </span>
                        <span aria-hidden="true">/</span>
                        <span>{aiInstructionItems.length} total</span>
                        <span aria-hidden="true">·</span>
                        <span>Applied to Inbox &amp; /ai Agent</span>
                      </div>

                      {aiLoading && aiInstructionItems.length === 0 ? (
                        <div className="ai-empty-note">Loading saved instructions...</div>
                      ) : aiInstructionItems.length > 0 ? (
                        <div className="ai-rules">
                          {aiInstructionItems.map((rule, idx) => (
                            <div
                              key={rule.id}
                              className={`ai-rule${rule.enabled === false ? ' off' : ''}`}
                            >
                              <div className="ai-rule-main">
                                <div className="ai-rule-meta">
                                  <span>{String(idx + 1).padStart(2, '0')}.</span>
                                  <span className="ai-rule-state">
                                    {rule.enabled === false ? 'Paused' : 'Active'}
                                  </span>
                                </div>
                                <div className="ai-rule-text">{rule.text}</div>
                              </div>
                              <div className="ai-rule-ctrls">
                                <button
                                  type="button"
                                  className="ai-rule-sw"
                                  disabled={aiSaving}
                                  aria-label={rule.enabled === false ? 'Enable rule' : 'Pause rule'}
                                  onClick={() => handleToggleAiRule(rule)}
                                >
                                  <span className={`sw-pill${rule.enabled !== false ? ' on' : ''}`} />
                                </button>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={aiSaving}
                                  aria-label="Edit rule"
                                  onClick={() => openEditAiRule(rule)}
                                >
                                  <Icon name="edit" />
                                </button>
                                <button
                                  type="button"
                                  className="btn r"
                                  disabled={aiSaving}
                                  aria-label="Delete rule"
                                  onClick={() => handleDeleteAiRule(rule.id)}
                                >
                                  <Icon name="trash" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="ai-empty-note">
                          No custom rules saved. Add a rule above or tap Reset to restore the default instruction.
                        </div>
                      )}
                    </div>
                  </>
                ) : null}
              </>
            )}
          </section>

          {/* Page 11: Link Setup (/ap) */}
          <section className={`pg${cur === 11 ? ' on' : ''}`} id="p11">
            {!can('admins') && !can('templates') ? (
              <div className="empty">Access restricted for this admin</div>
            ) : (
              <>
                <div className="g ai-card">
                  <div className="ai-card-head">
                    <b>/ap Message &amp; Link</b>
                    <small>{apLoading ? 'Loading...' : apConfigured ? 'Active' : 'Not set'}</small>
                  </div>
                  <span className="var-label">Message Text</span>
                  <textarea
                    className="msg-ta"
                    id="apMessageInput"
                    maxLength={4000}
                    value={apMessage}
                    onChange={(e) => {
                      setApMessage(e.target.value);
                      if (apError) setApError('');
                      if (apNotice) setApNotice('');
                    }}
                    placeholder="Message shown when /ap is sent..."
                  />
                  <span className="var-label">Link URL</span>
                  <input
                    className="fld"
                    id="apUrlInput"
                    style={{ direction: 'ltr' }}
                    autoComplete="off"
                    value={apUrl}
                    onChange={(e) => {
                      setApUrl(e.target.value);
                      if (apError) setApError('');
                      if (apNotice) setApNotice('');
                    }}
                    placeholder="https://example.com"
                  />
                  <span className="var-label">Button Label</span>
                  <input
                    className="fld"
                    id="apBtnLabelInput"
                    maxLength={80}
                    style={{ marginBottom: 0 }}
                    autoComplete="off"
                    value={apButtonText}
                    onChange={(e) => {
                      setApButtonText(e.target.value);
                      if (apError) setApError('');
                      if (apNotice) setApNotice('');
                    }}
                    placeholder="e.g. Open Link"
                  />
                </div>

                <div className="g ai-card">
                  <span className="var-label">Button Color</span>
                  <div className="st-chips">
                    {STYLE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`st-chip${apButtonStyle === opt.value ? ' on' : ''}`}
                        onClick={() => {
                          setApButtonStyle(opt.value);
                          if (apError) setApError('');
                          if (apNotice) setApNotice('');
                        }}
                      >
                        <i className="st-dot" style={{ background: opt.color }} />
                        <span>{AP_COLOR_LABELS[opt.value]}</span>
                      </button>
                    ))}
                  </div>

                  <span className="var-label">Open Mode</span>
                  <div className="g seg" style={{ marginBottom: 12 }}>
                    <div
                      className="pill"
                      style={{ transform: `translateX(${apOpenMode === 'mini_app' ? 100 : 0}%)` }}
                    />
                    <button
                      type="button"
                      className={apOpenMode === 'browser' ? 'on' : ''}
                      onClick={() => {
                        setApOpenMode('browser');
                        if (apError) setApError('');
                        if (apNotice) setApNotice('');
                      }}
                    >
                      Web Browser
                    </button>
                    <button
                      type="button"
                      className={apOpenMode === 'mini_app' ? 'on' : ''}
                      onClick={() => {
                        setApOpenMode('mini_app');
                        if (apError) setApError('');
                        if (apNotice) setApNotice('');
                      }}
                    >
                      Mini App
                    </button>
                  </div>

                  {apOpenMode === 'mini_app' && apUrl.trim() && !/^https:\/\//i.test(apUrl.trim()) ? (
                    <span className="ai-msg err">
                      Telegram Mini App requires an https:// URL
                    </span>
                  ) : (
                    <span className="ai-hint">
                      {apOpenMode === 'mini_app'
                        ? 'Opens inside Telegram as a Mini App (web_app).'
                        : 'Opens externally in the user’s Web Browser.'}
                    </span>
                  )}

                  {apError ? <span className="ai-msg err">{apError}</span> : null}
                  {!apError && apNotice ? <span className="ai-msg ok">{apNotice}</span> : null}

                  <div className="tpl-act">
                    <button
                      type="button"
                      className="go sec"
                      id="apClearBtn"
                      disabled={apSaving || !apConfigured}
                      onClick={handleClearApConfig}
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      className="go"
                      id="apSaveBtn"
                      disabled={apSaving}
                      onClick={handleSaveApConfig}
                    >
                      {apSaving ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </div>
              </>
            )}
          </section>
        </main>

        <button
          className={`fab${
            (cur === 1 && can('force_sub')) || (cur === 4 && can('emoji')) ? ' on' : ''
          }`}
          id="fab"
          aria-label="Add"
          onClick={openFabSheet}
        >
          <svg className="i" style={{ width: 28, height: 28 }}>
            <use href="#plus" />
          </svg>
        </button>

        <nav
          className="g"
          id="nav"
          ref={navRef}
          onPointerDown={handleNavPointerDown}
          onPointerMove={handleNavPointerMove}
          onPointerUp={endNavDrag}
          onPointerCancel={endNavDrag}
          onClickCapture={handleNavClickCapture}
        >
          <div className="pill" id="pill" ref={pillRef} />
          <button
            className={activeNav === 0 ? 'on' : ''}
            onClick={() => view(0, TITLES[0], 0)}
          >
            <Icon name="home" />
            Dashboard
          </button>
          <button
            className={activeNav === 1 ? 'on' : ''}
            onClick={() => view(1, TITLES[1], 1)}
          >
            <Icon name="lock" />
            Force Sub
          </button>
          <button
            className={activeNav === 2 ? 'on' : ''}
            onClick={() => view(2, TITLES[2], 2)}
          >
            <Icon name="users" />
            Users
          </button>
          <button
            className={activeNav === 3 ? 'on' : ''}
            onClick={() => view(3, TITLES[3], 3)}
          >
            <Icon name="more" />
            More
          </button>
        </nav>

        <div
          className={`scrim${sheet ? ' on' : ''}`}
          id="scrim"
          onClick={() => setSheet(null)}
        />
        <div className={`g sheet${sheet ? ' on' : ''}`} id="sheet">
          <div className="grab" />
          <div id="sb" className="sheet-scroll">
            {sheet?.type === 'add-sub' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  >
                    <Icon name="lock" />
                  </div>
                  <b>Add channel</b>
                </div>
                <input
                  ref={subFieldRef}
                  className="fld"
                  id="nf"
                  placeholder="@username or t.me link"
                  autoComplete="off"
                  value={subInput}
                  onChange={(e) => setSubInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddSub()}
                />
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <button className="go" id="add" disabled={submitting} onClick={handleAddSub}>
                  {submitting ? 'Adding...' : 'Add'}
                </button>
              </>
            ) : null}

            {sheet?.type === 'add-emoji' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--a),var(--b))' }}
                  >
                    <Icon name="spark" />
                  </div>
                  <b>Add mapping</b>
                </div>
                <input
                  ref={stdFieldRef}
                  className="fld"
                  id="se"
                  placeholder="Standard emoji"
                  autoComplete="off"
                  value={stdEmojiInput}
                  onChange={(e) => setStdEmojiInput(e.target.value)}
                />
                <input
                  ref={cidFieldRef}
                  className="fld"
                  id="ci"
                  placeholder="Premium emoji ID"
                  inputMode="numeric"
                  style={{ direction: 'ltr' }}
                  value={customEmojiIdInput}
                  onChange={(e) => setCustomEmojiIdInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddEmoji()}
                />
                {/^\d{5,30}$/.test(customEmojiIdInput.trim()) ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                    <small style={{ color: 'var(--t2)' }}>Custom preview:</small>
                    <CustomEmojiMark
                      customEmojiId={customEmojiIdInput.trim()}
                      fallbackEmoji={stdEmojiInput.trim() || '✨'}
                    />
                  </div>
                ) : null}
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <button className="go" id="am" disabled={submitting} onClick={handleAddEmoji}>
                  {submitting ? 'Adding...' : 'Add'}
                </button>
              </>
            ) : null}

            {sheet?.type === 'edit-emoji' ? (
              <>
                <div className="sh-h">
                  <div className="em" style={{ width: 'auto' }}>
                    {sheet.item.standard_emoji}
                  </div>
                  <CustomEmojiMark
                    customEmojiId={editEmojiIdInput.trim() || sheet.item.custom_emoji_id}
                    fallbackEmoji={sheet.item.standard_emoji}
                  />
                  <b>Edit emoji</b>
                </div>
                <input
                  className="fld"
                  id="ei"
                  value={editEmojiIdInput}
                  inputMode="numeric"
                  style={{ direction: 'ltr' }}
                  onChange={(e) => setEditEmojiIdInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSaveEmojiEdit()}
                />
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <button className="go" id="sv" disabled={submitting} onClick={handleSaveEmojiEdit}>
                  {submitting ? 'Saving...' : 'Save'}
                </button>
              </>
            ) : null}

            {sheet?.type === 'edit-message' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  >
                    <Icon name="msg" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>{sheet.item.label}</b>
                    <span className="chip" style={{ marginLeft: 0, marginTop: 4 }}>
                      {sheet.item.category}
                    </span>
                  </div>
                </div>
                <textarea
                  ref={msgTaRef}
                  className="msg-ta"
                  value={editMsgText}
                  onChange={(e) => setEditMsgText(e.target.value)}
                  placeholder="Enter bot message text..."
                />
                <span className="var-label">Tap variable to insert:</span>
                <div className="var-chips">
                  {sheet.item.variables.map((v) => (
                    <button
                      key={v.token}
                      type="button"
                      className="var-chip"
                      onClick={() => insertVariableIntoMessage(v.token)}
                    >
                      <b>{v.token}</b>
                      <span>{v.label}</span>
                    </button>
                  ))}
                </div>
                <span className="var-label">Preview (mapped custom emojis shown):</span>
                <div className="tpl-pv">
                  <MappedEmojiText text={editMsgText} emojiMap={emojiMap} />
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <div className="tpl-act">
                  <button
                    type="button"
                    className="go sec"
                    disabled={submitting}
                    onClick={handleResetMessageTemplate}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    className="go"
                    disabled={submitting}
                    onClick={handleSaveMessageTemplate}
                  >
                    {submitting ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </>
            ) : null}

            {sheet?.type === 'edit-button' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--a),var(--d))' }}
                  >
                    <Icon name="btnic" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>Edit Button</b>
                    <span className="chip" style={{ marginLeft: 0, marginTop: 4 }}>
                      {sheet.item.groupName} • {sheet.item.kind}
                    </span>
                  </div>
                </div>
                <span className="var-label">Emoji &amp; Button Text</span>
                <div className="btn-row">
                  <input
                    className="fld btn-em-fld"
                    placeholder="Emoji"
                    value={editBtnEmoji}
                    onChange={(e) => setEditBtnEmoji(e.target.value)}
                  />
                  <input
                    className="fld"
                    placeholder="Button text"
                    value={editBtnLabel}
                    onChange={(e) => setEditBtnLabel(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleSaveButtonTemplate()}
                  />
                </div>
                <div className="tpl-pv" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <MappedEmoji emoji={editBtnEmoji} emojiMap={emojiMap} />
                  <b>
                    <MappedEmojiText text={editBtnLabel || 'Button'} emojiMap={emojiMap} />
                  </b>
                  {editBtnMapping ? (
                    <span className="chip" style={{ marginLeft: 'auto' }}>
                      Premium #{editBtnMapping.custom_emoji_id}
                    </span>
                  ) : null}
                </div>
                <span className="var-label">Button Style</span>
                <div className="st-chips">
                  {STYLE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`st-chip${editBtnStyle === opt.value ? ' on' : ''}`}
                      onClick={() => setEditBtnStyle(opt.value)}
                    >
                      <span className="st-dot" style={{ background: opt.color }} />
                      {opt.label}
                    </button>
                  ))}
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <div className="tpl-act">
                  <button
                    type="button"
                    className="go sec"
                    disabled={submitting}
                    onClick={handleResetButtonTemplate}
                  >
                    Reset
                  </button>
                  <button
                    type="button"
                    className="go"
                    disabled={submitting}
                    onClick={handleSaveButtonTemplate}
                  >
                    {submitting ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </>
            ) : null}

            {sheet?.type === 'user' && activeSheetUser ? (
              <>
                <div className="sh-h">
                  <TelegramAvatar
                    target={activeSheetUser.id}
                    name={activeSheetUser.name}
                    sizeClass="av"
                    style={{
                      width: 56,
                      height: 56,
                      fontSize: 22,
                      background: `linear-gradient(140deg,${GRADS[sheet.gradIdx % 5]})`
                    }}
                  />
                  <b>
                    {activeSheetUser.name}
                    <span className="chip">
                      {activeSheetUser.isAdmin
                        ? 'Admin'
                        : activeSheetUser.banned
                          ? 'Banned'
                          : 'User'}
                    </span>
                  </b>
                </div>
                <div className="kv">
                  <span>Username</span>
                  <b>{activeSheetUser.username || '—'}</b>
                </div>
                <div className="kv">
                  <span>ID</span>
                  <b>{activeSheetUser.id}</b>
                </div>
                <div className="kv">
                  <span>Uses</span>
                  <b>{nf(activeSheetUser.uses)}</b>
                </div>
                <div className="kv">
                  <span>Channels</span>
                  <b>{activeSheetUser.channels}</b>
                </div>
                <div className="kv">
                  <span>Groups</span>
                  <b>{activeSheetUser.groups}</b>
                </div>
                <div className="kv">
                  <span>Last active</span>
                  <b>{formatLastSeen(activeSheetUser.lastSeen)}</b>
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginTop: 8 }}>
                    {sheetError}
                  </small>
                ) : null}
                {activeSheetUser.isAdmin ? null : (
                  <button
                    className={`go${activeSheetUser.banned ? '' : ' danger'}`}
                    id="bn"
                    style={{ marginTop: 14 }}
                    disabled={submitting}
                    onClick={() => handleToggleBan(activeSheetUser)}
                  >
                    {activeSheetUser.banned ? 'Unban user' : 'Ban user'}
                  </button>
                )}
              </>
            ) : null}

            {sheet?.type === 'create-palette' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--c),var(--d))' }}
                  >
                    <Icon name="pal" />
                  </div>
                  <b>New design</b>
                </div>
                <div
                  className="pv"
                  id="pv"
                  style={{ background: `linear-gradient(135deg,${palCols.join(',')})` }}
                />
                <div className="chips" id="ch">
                  {palCols.map((c, i) => (
                    <button
                      key={i}
                      className={`chip2${i === palAct ? ' on' : ''}`}
                      style={{ background: c }}
                      aria-label={`Color ${i + 1}`}
                      onClick={() => pickPaletteChip(i)}
                    />
                  ))}
                  {palCols.length < 4 ? (
                    <button
                      className="chip2 add"
                      aria-label="Add color"
                      onClick={() => {
                        const newCol = h2x(
                          (palHsv.h + 60) % 360,
                          Math.max(palHsv.s, 0.5),
                          Math.max(palHsv.v, 0.8)
                        );
                        const next = [...palCols, newCol];
                        setPalCols(next);
                        pickPaletteChip(next.length - 1, next);
                      }}
                    >
                      <Icon name="plus" />
                    </button>
                  ) : null}
                </div>
                <div
                  ref={svpRef}
                  className="svp"
                  id="svp"
                  style={{
                    background: `linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,${h2x(
                      palHsv.h,
                      1,
                      1
                    )})`
                  }}
                  onPointerDown={(e) =>
                    handleDragBox(svpRef.current, e, (x, y) =>
                      updateActiveHsv({ ...palHsv, s: x, v: 1 - y })
                    )
                  }
                >
                  <i
                    id="svt"
                    style={{
                      left: `${palHsv.s * 100}%`,
                      top: `${(1 - palHsv.v) * 100}%`,
                      background: palCols[palAct]
                    }}
                  />
                </div>
                <div
                  ref={hbarRef}
                  className="hbar"
                  id="hbar"
                  onPointerDown={(e) =>
                    handleDragBox(hbarRef.current, e, (x) =>
                      updateActiveHsv({ ...palHsv, h: x * 359.99 })
                    )
                  }
                >
                  <i
                    id="hut"
                    style={{
                      left: `${(palHsv.h / 360) * 100}%`,
                      background: h2x(palHsv.h, 1, 1)
                    }}
                  />
                </div>
                <div className="hexrow">
                  <input
                    className="fld"
                    id="hx"
                    maxLength={7}
                    autoComplete="off"
                    spellCheck={false}
                    value={palHex}
                    onChange={(e) => {
                      let v = e.target.value.trim();
                      setPalHex(v);
                      if (v[0] !== '#') v = '#' + v;
                      if (/^#[0-9a-f]{6}$/i.test(v)) {
                        updateActiveHsv(x2h(v.toLowerCase()), true);
                      }
                    }}
                  />
                  <button
                    className="btn r"
                    id="rmc"
                    aria-label="Remove color"
                    style={{ opacity: palCols.length > 2 ? 1 : 0.35 }}
                    onClick={() => {
                      if (palCols.length < 3) return;
                      const next = palCols.slice();
                      next.splice(palAct, 1);
                      const nextIdx = Math.min(palAct, next.length - 1);
                      setPalCols(next);
                      pickPaletteChip(nextIdx, next);
                    }}
                  >
                    <Icon name="trash" />
                  </button>
                </div>
                <button
                  className="go"
                  id="sc"
                  style={{ marginTop: 12 }}
                  onClick={handleSaveCustomPalette}
                >
                  Save
                </button>
              </>
            ) : null}

            {sheet?.type === 'add-admin' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--c),var(--b))' }}
                  >
                    <Icon name="shield" />
                  </div>
                  <b>Add admin</b>
                </div>
                <input
                  ref={adminIdFieldRef}
                  className="fld"
                  placeholder="Telegram User ID"
                  inputMode="numeric"
                  autoComplete="off"
                  style={{ direction: 'ltr' }}
                  value={adminIdInput}
                  onChange={(e) => setAdminIdInput(e.target.value)}
                />
                <input
                  className="fld"
                  type="password"
                  placeholder="Admin Login Password"
                  autoComplete="new-password"
                  value={adminPasswordInput}
                  onChange={(e) => setAdminPasswordInput(e.target.value)}
                />
                <div className="perm-box">
                  <div
                    className="perm-all"
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      const allOn = PERMISSION_DEFS.every((p) => adminPermsInput[p.key]);
                      setAdminPermsInput(buildAllPermsMap(!allOn));
                    }}
                  >
                    <b>All Permissions</b>
                    <span
                      className={`sw-pill${
                        PERMISSION_DEFS.every((p) => adminPermsInput[p.key]) ? ' on' : ''
                      }`}
                    />
                  </div>
                  <div className="perm-grid">
                    {PERMISSION_DEFS.map((p) => {
                      const on = Boolean(adminPermsInput[p.key]);
                      return (
                        <div
                          key={p.key}
                          className={`perm-item${on ? ' on' : ''}`}
                          role="button"
                          tabIndex={0}
                          onClick={() =>
                            setAdminPermsInput((prev) => ({
                              ...prev,
                              [p.key]: !prev[p.key]
                            }))
                          }
                        >
                          <span>{p.label}</span>
                          <span className={`sw-pill${on ? ' on' : ''}`} />
                        </div>
                      );
                    })}
                  </div>
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <button className="go" disabled={submitting} onClick={handleAddAdmin}>
                  {submitting ? 'Adding...' : 'Add'}
                </button>
              </>
            ) : null}

            {sheet?.type === 'edit-admin' ? (
              <>
                <div className="sh-h">
                  <TelegramAvatar
                    target={
                      /^\d{4,20}$/.test(sheet.item.adminId) ? Number(sheet.item.adminId) : 'bot'
                    }
                    name={sheet.item.name}
                    sizeClass="av"
                    style={{
                      width: 50,
                      height: 50,
                      fontSize: 19,
                      background: 'linear-gradient(140deg,var(--c),var(--b))'
                    }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>{sheet.item.name}</b>
                    <span className="chip" style={{ marginLeft: 0, marginTop: 4 }}>
                      {sheet.item.isSuper ? 'Super Admin' : `ID ${sheet.item.adminId}`}
                    </span>
                  </div>
                </div>
                <input
                  className="fld"
                  type="password"
                  placeholder="New login password (leave blank to keep)"
                  autoComplete="new-password"
                  value={adminPasswordInput}
                  onChange={(e) => setAdminPasswordInput(e.target.value)}
                />
                <div className="perm-box">
                  <div
                    className={`perm-all${sheet.item.isSuper ? ' disabled' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      if (sheet.item.isSuper) return;
                      const allOn = PERMISSION_DEFS.every((p) => adminPermsInput[p.key]);
                      setAdminPermsInput(buildAllPermsMap(!allOn));
                    }}
                  >
                    <b>All Permissions</b>
                    <span
                      className={`sw-pill${
                        sheet.item.isSuper || PERMISSION_DEFS.every((p) => adminPermsInput[p.key])
                          ? ' on'
                          : ''
                      }`}
                    />
                  </div>
                  <div className="perm-grid">
                    {PERMISSION_DEFS.map((p) => {
                      const on = sheet.item.isSuper || Boolean(adminPermsInput[p.key]);
                      return (
                        <div
                          key={p.key}
                          className={`perm-item${on ? ' on' : ''}${sheet.item.isSuper ? ' disabled' : ''}`}
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            if (sheet.item.isSuper) return;
                            setAdminPermsInput((prev) => ({
                              ...prev,
                              [p.key]: !prev[p.key]
                            }));
                          }}
                        >
                          <span>{p.label}</span>
                          <span className={`sw-pill${on ? ' on' : ''}`} />
                        </div>
                      );
                    })}
                  </div>
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                {!sheet.item.isSuper && sheet.item.adminId !== authAdmin?.adminId ? (
                  <div className="tpl-act">
                    <button
                      type="button"
                      className="go danger"
                      disabled={submitting}
                      onClick={() => handleDeleteAdmin(sheet.item.adminId)}
                    >
                      Delete
                    </button>
                    <button
                      type="button"
                      className="go"
                      disabled={submitting}
                      onClick={handleSaveAdminEdit}
                    >
                      {submitting ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="go"
                    disabled={submitting}
                    onClick={handleSaveAdminEdit}
                  >
                    {submitting ? 'Saving...' : 'Save'}
                  </button>
                )}
              </>
            ) : null}
            {sheet?.type === 'edit-ai-instruction' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  >
                    <Icon name="bot" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>Edit Instruction</b>
                    <small style={{ color: 'var(--t2)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
                      {editAiRuleText.length} / 2000
                    </small>
                  </div>
                </div>
                <textarea
                  className="msg-ta"
                  maxLength={2000}
                  value={editAiRuleText}
                  onChange={(e) => setEditAiRuleText(e.target.value)}
                  placeholder="Enter instruction or memory rule..."
                />
                <div
                  className="perm-all"
                  role="button"
                  tabIndex={0}
                  style={{ borderBottom: 'none', marginBottom: 10 }}
                  onClick={() => setEditAiRuleEnabled((prev) => !prev)}
                >
                  <b>Rule Active</b>
                  <span className={`sw-pill${editAiRuleEnabled ? ' on' : ''}`} />
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <div className="tpl-act">
                  <button
                    type="button"
                    className="go sec"
                    disabled={submitting}
                    onClick={() => setSheet(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="go"
                    disabled={submitting}
                    onClick={handleSaveEditAiRule}
                  >
                    {submitting ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </>
            ) : null}
            {sheet?.type === 'add-ai-provider' || sheet?.type === 'edit-ai-provider' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: AI_PROVIDER_META[provTypeInput].color }}
                  >
                    <Icon name="bot" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>
                      {sheet.type === 'edit-ai-provider' ? 'Edit AI Provider' : 'Add AI Provider'}
                    </b>
                    <small style={{ color: 'var(--t2)', fontSize: 12 }}>
                      Encrypted at rest · Failover by priority
                    </small>
                  </div>
                </div>
                <span className="var-label">Provider Engine</span>
                <div className="ai-prov-kind-grid">
                  {(['xkiro', 'gemini', 'openai', 'anthropic', 'xai'] as AiProviderKind[]).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className={`ai-prov-kind-btn${kind === 'xkiro' ? ' full' : ''}${provTypeInput === kind ? ' on' : ''}`}
                      onClick={() => {
                        setProvTypeInput(kind);
                        if (sheet.type === 'add-ai-provider' && (!provLabelInput.trim() || Object.values(AI_PROVIDER_META).some((m) => `${m.badge} Primary` === provLabelInput.trim()))) {
                          setProvLabelInput(`${AI_PROVIDER_META[kind].badge} Primary`);
                        }
                        const prevIsDefault = Object.values(AI_PROVIDER_META).some(
                          (m) => m.defaultModel === provModelInput.trim() || m.models.includes(provModelInput.trim())
                        );
                        if (!provModelInput.trim() || prevIsDefault) {
                          setProvModelInput(AI_PROVIDER_META[kind].defaultModel);
                        }
                      }}
                    >
                      {kind === 'xkiro' ? 'xKiro Gateway (xkiro.com — Auto Free Model Chain)' : AI_PROVIDER_META[kind].badge}
                    </button>
                  ))}
                </div>
                <span className="var-label">
                  {provTypeInput === 'xkiro'
                    ? 'xKiro Primary Model (auto-failover across all presets)'
                    : `${AI_PROVIDER_META[provTypeInput].badge} Model Presets`}
                </span>
                <div className="ai-preset-chips">
                  {(provTypeInput === 'xkiro'
                    ? aiXkiroModels
                    : aiProviderCatalog.find((c) => c.provider === provTypeInput)?.models ||
                      AI_PROVIDER_META[provTypeInput].models
                  ).map((preset) => {
                    const shortName = preset.replace(/^qwen\//, '');
                    const activePreset =
                      (provModelInput.trim() || AI_PROVIDER_META[provTypeInput].defaultModel) ===
                      preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        className={`ai-tchip${activePreset ? ' on' : ''}`}
                        onClick={() => setProvModelInput(preset)}
                      >
                        {shortName}
                      </button>
                    );
                  })}
                </div>
                <input
                  className="fld"
                  placeholder={provTypeInput === 'xkiro' ? 'Display Label (e.g. xKiro Primary)' : 'Display Label (e.g. Gemini Backup)'}
                  value={provLabelInput}
                  onChange={(e) => setProvLabelInput(e.target.value)}
                />
                <input
                  className="fld"
                  placeholder={
                    provTypeInput === 'xkiro'
                      ? `Optional custom model ID (default: ${AI_PROVIDER_META.xkiro.defaultModel})`
                      : `Model (default: ${AI_PROVIDER_META[provTypeInput].defaultModel})`
                  }
                  style={{ direction: 'ltr' }}
                  value={provModelInput}
                  onChange={(e) => setProvModelInput(e.target.value)}
                />
                <input
                  className="fld"
                  type="password"
                  autoComplete="off"
                  style={{ direction: 'ltr' }}
                  placeholder={
                    sheet.type === 'edit-ai-provider' && sheet.item.hasCustomKey
                      ? `New API Key (leave blank to keep ${sheet.item.maskedKey})`
                      : aiEnvFallbacks[provTypeInput]
                        ? `API Key (optional — .env fallback ready)`
                        : `Paste ${AI_PROVIDER_META[provTypeInput].badge} API Key`
                  }
                  value={provKeyInput}
                  onChange={(e) => setProvKeyInput(e.target.value)}
                />
                <div
                  className="perm-all"
                  role="button"
                  tabIndex={0}
                  style={{ borderBottom: 'none', marginBottom: 10 }}
                  onClick={() => setProvEnabledInput((prev) => !prev)}
                >
                  <b>Provider Enabled</b>
                  <span className={`sw-pill${provEnabledInput ? ' on' : ''}`} />
                </div>
                {sheetError ? (
                  <small style={{ color: 'var(--c)', display: 'block', marginBottom: 10 }}>
                    {sheetError}
                  </small>
                ) : null}
                <div className="tpl-act">
                  <button
                    type="button"
                    className="go sec"
                    disabled={submitting}
                    onClick={() => setSheet(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="go"
                    disabled={submitting}
                    onClick={handleSaveAiProvider}
                  >
                    {submitting ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </>
  );
}
