import { terminalTone } from './terminalTone.ts';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import AuthGate, { type AuthAdminInfo } from './components/AuthGate.tsx';
import {
  AI_PROVIDER_META,
  AdminAccountRowItem,
  AiInstructionRowItem,
  AiProviderRowItem,
  ButtonTemplateRowItem,
  CustomEmojiMark,
  EmojiRowItem,
  ForceSubRowItem,
  GRADS,
  Icon,
  MappedEmoji,
  MappedEmojiText,
  MessageTemplateRowItem,
  RuntimeClock,
  TelegramAvatar,
  UserRowItem,
  XKIRO_DEFAULT_MODELS,
  findMappingForEmoji,
  getInMemorySessionToken,
  nf,
  normEmojiKey,
  setInMemorySessionToken,
  type AdminAccountItem,
  type AdminPermissionKey,
  type AiInstructionItem,
  type AiProviderKind,
  type BotEmojiItem,
  type ButtonTemplateItem,
  type ForceSubItem,
  type MessageTemplateItem,
  type SafeAiProviderItem,
  type UserItem
} from './components/AdminListRows.tsx';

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

interface DashboardStats {
  totalUsers: number;
  onlineUsers: number;
  offlineUsers: number;
  forceSubCount: number;
  postEmojiCount: number;
  botEmojiCount: number;
  startTime: number;
}

interface PaletteItem {
  n: string;
  def?: number;
  v: string[];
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
  groq: boolean;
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
  | { type: 'add-ai-instruction' }
  | { type: 'edit-ai-instruction'; item: AiInstructionItem }
  | { type: 'add-ai-provider' }
  | { type: 'edit-ai-provider'; item: SafeAiProviderItem };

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

const OWNER_TIMEOUT_OPTIONS = [3, 5, 7, 10, 15, 30];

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

interface BotInfo {
  id: number | null;
  name: string;
  username: string;
  connected: boolean;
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

async function terminalResponseError(res: Response): Promise<string> {
  const status = 'HTTP ' + res.status;
  const challenge = 'Cloudflare verification required (' + status + '). Reopen the app to verify. If this repeats, check Cloudflare events for the terminal API.';
  if (res.headers.get('cf-mitigated') === 'challenge') return challenge;
  const type = res.headers.get('content-type') || '';
  if (/^application\/json\b/i.test(type)) return '';
  const sample = (await res.text()).slice(0, 4096);
  if (/challenges\.cloudflare\.com|<title>Just a moment|cf-chl-/i.test(sample)) return challenge;
  return 'Terminal API returned an unexpected response (' + status + '). Check the connection and reconnect.';
}

export default function App() {
  // Auth & Gate State
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [miniAppDenied, setMiniAppDenied] = useState<{
    denied: boolean;
    message: string;
    telegramUserId?: string;
  } | null>(null);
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

  // User Feedback state (More -> User Feedback)
  const [fbCampaigns, setFbCampaigns] = useState<Array<{
    id: string;
    promptText: string;
    sentCount: number;
    failedCount: number;
    createdAt: string;
    totalResponses: number;
    buttons: Array<{ label: string; style: string; requireText: boolean; count: number }>;
    responses: Array<{
      userId: number;
      userName: string;
      username: string;
      buttonIndex: number;
      buttonLabel: string;
      comment: string;
      respondedAt: string;
    }>;
  }>>([]);
  const [fbLoading, setFbLoading] = useState(false);
  const [fbError, setFbError] = useState('');
  const [fbNotice, setFbNotice] = useState('');
  const [fbTemplatesOpen, setFbTemplatesOpen] = useState(false);
  const [fbPromptTpl, setFbPromptTpl] = useState('Please enter your feedback:');
  const [fbThanksTpl, setFbThanksTpl] = useState('Thanks for your feedback! Thanks for our service.');
  const [fbHeaderTpl, setFbHeaderTpl] = useState('📊 Feedback Stats (/feedall)');
  const [fbSavingTpl, setFbSavingTpl] = useState(false);

  const fetchUserFeedback = async () => {
    setFbLoading(true);
    setFbError('');
    try {
      const res = await fetch('/api/feedback', { credentials: 'include' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Failed to load feedback');
      setFbCampaigns(Array.isArray(data.campaigns) ? data.campaigns : []);
      if (data.templates) {
        setFbPromptTpl(data.templates.promptText || 'Please enter your feedback:');
        setFbThanksTpl(data.templates.thankYouText || 'Thanks for your feedback! Thanks for our service.');
        setFbHeaderTpl(data.templates.summaryHeader || '📊 Feedback Stats (/feedall)');
      }
    } catch (err: any) {
      setFbError(String(err?.message || 'Error'));
    } finally {
      setFbLoading(false);
    }
  };

  const saveFeedbackTemplatesUi = async () => {
    setFbSavingTpl(true);
    setFbNotice('');
    setFbError('');
    try {
      const res = await fetch('/api/feedback/templates', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          promptText: fbPromptTpl,
          thankYouText: fbThanksTpl,
          summaryHeader: fbHeaderTpl
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Save failed');
      setFbNotice('Saved');
      setTimeout(() => setFbNotice(''), 2000);
    } catch (err: any) {
      setFbError(String(err?.message || 'Save failed'));
    } finally {
      setFbSavingTpl(false);
    }
  };
  const [aiEnabled, setAiEnabled] = useState(true);
  const [aiInstructionItems, setAiInstructionItems] = useState<AiInstructionItem[]>([]);
  const [aiOwnerPresence, setAiOwnerPresence] = useState<OwnerPauseStateView | null>(null);
  const [aiQuotaPause, setAiQuotaPause] = useState<AiQuotaPauseView | null>(null);
  const [aiProviders, setAiProviders] = useState<SafeAiProviderItem[]>([]);
  const [aiProviderCatalog, setAiProviderCatalog] = useState<AiProviderCatalogItem[]>(() =>
    (['xkiro', 'gemini', 'openai', 'anthropic', 'groq', 'xai'] as AiProviderKind[]).map((kind) => ({
      provider: kind,
      name: AI_PROVIDER_META[kind].name,
      badge: AI_PROVIDER_META[kind].badge,
      defaultModel: AI_PROVIDER_META[kind].defaultModel,
      models: AI_PROVIDER_META[kind].models,
      supportsMultiModelFallback: kind === 'xkiro' || kind === 'groq',
      description: ''
    }))
  );
  const [aiXkiroModels, setAiXkiroModels] = useState<string[]>(XKIRO_DEFAULT_MODELS);
  const [aiEnvFallbacks, setAiEnvFallbacks] = useState<EnvAiFallbackAvailability>({
    xkiro: false,
    gemini: false,
    openai: false,
    anthropic: false,
    groq: false,
    xai: false
  });
  const [aiEnginePrimaryLabel, setAiEnginePrimaryLabel] = useState('');
  const [aiEngineConfirmedOnline, setAiEngineConfirmedOnline] = useState(false);
  const [aiHasAnyKey, setAiHasAnyKey] = useState(false);
  const [aiRuleLabelInput, setAiRuleLabelInput] = useState('');
  const [aiRuleTextInput, setAiRuleTextInput] = useState('');
  const [aiRuleEnabledInput, setAiRuleEnabledInput] = useState(true);
  const [provTypeInput, setProvTypeInput] = useState<AiProviderKind>('xkiro');
  const [provLabelInput, setProvLabelInput] = useState('');
  const [provModelInput, setProvModelInput] = useState('');
  const [provBaseUrlInput, setProvBaseUrlInput] = useState('');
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

  // Authentic Termux / VS Code-style Multi-Session Terminal state
  const [termSessions, setTermSessions] = useState<
    Array<{
      id: string;
      name: string;
      cwd: string;
      mode: 'idle' | 'running' | 'tlog';
      pid: number | null;
      lineCount: number;
      lastSeq: number;
    }>
  >([]);
  const [termActiveId, setTermActiveId] = useState<string>('');
  const [termLines, setTermLines] = useState<
    Array<{ seq: number; type: 'cmd' | 'stdout' | 'stderr' | 'sys' | 'log'; text: string; ts: string }>
  >([]);
  const [termCmdHistory, setTermCmdHistory] = useState<string[]>([]);
  const [terminalIssue, setTerminalIssue] = useState('');
  const terminalPaused = useRef(false);
  const [termInput, setTermInput] = useState('');
  const [termCursorPos, setTermCursorPos] = useState<number>(0);
  const [termFocused, setTermFocused] = useState<boolean>(false);
  const [termInputMode, setTermInputMode] = useState<'keyboard' | 'keys'>('keyboard');
  const [termCtrlArmed, setTermCtrlArmed] = useState<boolean>(false);
  const [termEditor, setTermEditor] = useState<{
    path: string;
    content: string;
    originalContent: string;
    saving: boolean;
    status: string;
    isNew: boolean;
  } | null>(null);
  const [termCmdCursor, setTermCmdCursor] = useState<number>(-1);
  const termLastSeqRef = useRef<number>(0);
  const termOutRef = useRef<HTMLDivElement | null>(null);
  const termInputRef = useRef<HTMLInputElement | null>(null);
  const termNanoRef = useRef<HTMLTextAreaElement | null>(null);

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
    const terminal = url.startsWith('/api/terminal/');
    if (terminal && terminalPaused.current) throw new Error('Reconnect the terminal first.');
    const reqEpoch = authEpochRef.current;
    const headers = new Headers(options.headers || {});
    headers.set('X-Requested-With', 'XMLHttpRequest');
    const tok = getInMemorySessionToken();
    if (tok && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${tok}`);
    }
    if (terminal) headers.set('Accept', 'application/json');
    const res = await fetch(url, {
      ...options,
      credentials: 'same-origin',
      headers
    });
    if (terminal) {
      const issue = await terminalResponseError(res);
      if (issue) {
        if (reqEpoch === authEpochRef.current) {
          terminalPaused.current = true;
          setTerminalIssue(issue);
        }
        throw new Error(issue);
      }
    }
    if (res.status === 401 && reqEpoch === authEpochRef.current && authenticatedRef.current) {
      authEpochRef.current += 1;
      setInMemorySessionToken(null);
      safeWriteTabMarker(false);
      setAuthenticated(false);
      setAuthAdmin(null);
      setSheet(null);
      setSkipLoading(true);
      setGateOpen(true);
    }
    return res;
  }, []);

  const handleAuthSuccess = useCallback(
    (admin: AuthAdminInfo, remember: boolean, sessionToken?: string) => {
      authEpochRef.current += 1;
      setInMemorySessionToken(sessionToken || null);
      safeWriteTabMarker(!remember);
      setMiniAppDenied(null);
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

  useEffect(() => {
    let active = true;
    const mountEpoch = authEpochRef.current;

    const readTgMiniApp = () => {
      const tgApp = (window as any)?.Telegram?.WebApp;
      const platform = String(tgApp?.platform || '').trim();
      let initData = typeof tgApp?.initData === 'string' ? tgApp.initData.trim() : '';
      let hasHashWebAppParams = false;

      try {
        const hashParams = new URLSearchParams(String(window.location.hash || '').replace(/^#/, ''));
        const hashInitData = hashParams.get('tgWebAppData');
        if (hashInitData && hashInitData.trim()) {
          hasHashWebAppParams = true;
          if (!initData) initData = hashInitData.trim();
        }
        if (hashParams.has('tgWebAppPlatform') || hashParams.has('tgWebAppVersion')) {
          hasHashWebAppParams = true;
        }
      } catch {}

      try {
        const searchParams = new URLSearchParams(String(window.location.search || ''));
        const searchInitData = searchParams.get('tgWebAppData');
        if (searchInitData && searchInitData.trim()) {
          hasHashWebAppParams = true;
          if (!initData) initData = searchInitData.trim();
        }
      } catch {}

      const hasWebviewProxy = Boolean((window as any)?.TelegramWebviewProxy);
      const knownPlatform = Boolean(platform && platform !== 'unknown');
      const inMiniApp = Boolean(initData || hasHashWebAppParams || knownPlatform || hasWebviewProxy);
      return { tgApp, inMiniApp, initData };
    };

    const fetchWithTimeout = async (url: string, init: RequestInit, timeoutMs = 8000): Promise<Response> => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(url, { ...init, signal: controller.signal });
      } finally {
        window.clearTimeout(timer);
      }
    };

    const waitAndReadTgMiniApp = async () => {
      const initial = readTgMiniApp();
      if (initial.initData || (window as any)?.Telegram?.WebApp) {
        return initial;
      }
      const scriptEl = document.querySelector('script[src*="telegram-web-app.js"]');
      if (!scriptEl) return initial;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        scriptEl.addEventListener('load', finish, { once: true });
        scriptEl.addEventListener('error', finish, { once: true });
        setTimeout(finish, 900);
      });
      return readTgMiniApp();
    };

    let safetyTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (active && mountEpoch === authEpochRef.current) {
        setSkipLoading(true);
        setAuthChecked(true);
      }
    }, 9500);

    const checkSession = async () => {
      let inMiniAppAttempt = false;
      try {
        const tgCtx = await waitAndReadTgMiniApp();
        if (!active || mountEpoch !== authEpochRef.current) return;

        if (tgCtx.inMiniApp) {
          inMiniAppAttempt = true;
          try {
            tgCtx.tgApp?.ready?.();
            tgCtx.tgApp?.expand?.();
          } catch {}

          const r = await fetchWithTimeout(
            '/api/auth/telegram-webapp',
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'XMLHttpRequest'
              },
              credentials: 'same-origin',
              body: JSON.stringify({ initData: tgCtx.initData })
            },
            8000
          );
          const data = await r.json().catch(() => null);
          if (!active || mountEpoch !== authEpochRef.current) return;

          if (r.ok && data?.ok && data?.admin) {
            setSkipLoading(true);
            handleAuthSuccess(
              data.admin,
              true,
              typeof data.sessionToken === 'string' ? data.sessionToken : undefined
            );
            setGateOpen(false);
            return;
          }

          setInMemorySessionToken(null);
          safeWriteTabMarker(false);
          setAuthenticated(false);
          setAuthAdmin(null);
          setNeedsBootstrap(false);
          setSkipLoading(true);
          setMiniAppDenied({
            denied: true,
            message:
              data?.error ||
              'Access Denied: Your Telegram account is not an authorized admin.',
            telegramUserId:
              typeof data?.telegramUserId === 'string' ? data.telegramUserId : undefined
          });
          setGateOpen(true);
          return;
        }

        const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
        const sessionToken = getInMemorySessionToken();
        if (sessionToken) {
          headers.Authorization = `Bearer ${sessionToken}`;
        }
        const r = await fetchWithTimeout(
          '/api/auth/me',
          {
            credentials: 'same-origin',
            headers
          },
          7000
        );
        const data = await r.json().catch(() => null);
        if (!active || !data || mountEpoch !== authEpochRef.current) return;

        if (data.authenticated) {
          const storageWorks = isSessionStorageAvailable();
          const tabMarker = storageWorks ? safeReadTabMarker() : '1';

          // When Remember me was unchecked and sessionStorage is available, end session if tab closed
          if (data.ephemeral && storageWorks && tabMarker !== '1') {
            await fetchWithTimeout(
              '/api/auth/logout',
              {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
              },
              4000
            ).catch(() => {});
            if (!active || mountEpoch !== authEpochRef.current) return;
            setInMemorySessionToken(null);
            setAuthenticated(false);
            setAuthAdmin(null);
            setNeedsBootstrap(false);
          } else {
            setSkipLoading(true);
            setAuthenticated(true);
            setAuthAdmin(data.admin);
            setNeedsBootstrap(false);
            setGateOpen(false);
          }
        } else {
          setInMemorySessionToken(null);
          setAuthenticated(false);
          setAuthAdmin(null);
          setNeedsBootstrap(Boolean(data.needsBootstrap));
        }
      } catch (err: any) {
        if (!active || mountEpoch !== authEpochRef.current) return;
        const isAbort = err?.name === 'AbortError';
        setAuthenticated(false);
        setSkipLoading(true);
        if (inMiniAppAttempt) {
          setMiniAppDenied({
            denied: true,
            message: isAbort
              ? 'Connection timed out while verifying your Telegram session. Please close and reopen the Mini App or retry.'
              : 'Network error while verifying your Telegram session. Please try again.'
          });
          setGateOpen(true);
        }
      } finally {
        if (safetyTimer) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        if (active) setAuthChecked(true);
      }
    };
    checkSession();
    return () => {
      active = false;
      if (safetyTimer) clearTimeout(safetyTimer);
    };
  }, [handleAuthSuccess]);

  const handleGateDismissed = useCallback(() => {
    setGateOpen(false);
  }, []);

  const handleLogout = useCallback(async () => {
    authEpochRef.current += 1;
    const tokenForLogout = getInMemorySessionToken();
    setInMemorySessionToken(null);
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

  const usersSigRef = useRef('');
  const subsSigRef = useRef('');
  const emsSigRef = useRef('');
  const adminsSigRef = useRef('');

  const fetchDashboard = useCallback(async () => {
    try {
      const r = await apiFetch('/api/dashboard');
      if (!r.ok) return;
      const data = await r.json();
      setDash((prev) =>
        prev.totalUsers === data.totalUsers &&
        prev.onlineUsers === data.onlineUsers &&
        prev.offlineUsers === data.offlineUsers &&
        prev.forceSubCount === data.forceSubCount &&
        prev.postEmojiCount === data.postEmojiCount &&
        prev.botEmojiCount === data.botEmojiCount &&
        prev.startTime === data.startTime
          ? prev
          : data
      );
    } catch {}
  }, [apiFetch]);

  const fetchSubs = useCallback(async () => {
    try {
      const r = await apiFetch('/api/force-sub');
      if (!r.ok) return;
      const data = await r.json();
      const items: ForceSubItem[] = Array.isArray(data.items) ? data.items : [];
      const sig = items.map((s) => `${s.chat_id}:${s.username || ''}:${s.title || ''}`).join('|');
      if (sig === subsSigRef.current) return;
      subsSigRef.current = sig;
      setSubs(items);
    } catch {}
  }, [apiFetch]);

  const fetchUsers = useCallback(async () => {
    try {
      const r = await apiFetch('/api/users');
      if (!r.ok) return;
      const data = await r.json();
      const items: UserItem[] = Array.isArray(data.items) ? data.items : [];
      const sig = items
        .map(
          (u) =>
            `${u.id}:${u.banned ? 1 : 0}:${u.uses}:${u.channels}:${u.groups}:${u.name}:${u.username}:${u.lastSeen}`
        )
        .join('|');
      if (sig === usersSigRef.current) return;
      usersSigRef.current = sig;
      setUsers(items);
    } catch {}
  }, [apiFetch]);

  const fetchEms = useCallback(async () => {
    try {
      const r = await apiFetch('/api/bot-emojis');
      if (!r.ok) return;
      const data = await r.json();
      const items: BotEmojiItem[] = Array.isArray(data.items) ? data.items : [];
      const sig = items.map((m) => `${m.standard_emoji_key}:${m.custom_emoji_id}`).join('|');
      if (sig === emsSigRef.current) return;
      emsSigRef.current = sig;
      setEms(items);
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
      const items: AdminAccountItem[] = Array.isArray(data.items) ? data.items : [];
      const sig = items
        .map((a) => `${a.adminId}:${a.isSuper ? 1 : 0}:${JSON.stringify(a.permissions || {})}`)
        .join('|');
      if (sig === adminsSigRef.current) return;
      adminsSigRef.current = sig;
      setAdmins(items);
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
        groq: Boolean(data.envFallbacks.groq),
        xai: Boolean(data.envFallbacks.xai)
      });
    }
    if (data.engineSummary && typeof data.engineSummary === 'object') {
      setAiHasAnyKey(Boolean(data.engineSummary.hasAnyKey));
      setAiEnginePrimaryLabel(
        typeof data.engineSummary.primaryLabel === 'string' ? data.engineSummary.primaryLabel : ''
      );
      setAiEngineConfirmedOnline(Boolean(data.engineSummary.isConfirmedOnline));
    } else if (typeof data.hasGeminiKey === 'boolean') {
      setAiHasAnyKey(data.hasGeminiKey);
      setAiEngineConfirmedOnline(false);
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

  // Expire the banner even if polling stops or the server becomes unreachable.
  useEffect(() => {
    if (!aiLiveActivity.active) return;
    const id = setTimeout(() => setAiLiveActivity(prev =>
      prev === aiLiveActivity ? {...prev, active:false, phase:'idle'} : prev), 8000);
    return () => clearTimeout(id);
  }, [aiLiveActivity]);

  const fetchAiLiveStatus = useCallback(async () => {
    try {
      const r = await apiFetch('/api/ai-manage/live-status');
      if (!r.ok) return;
      const data = await r.json();
      if (data?.liveActivity && typeof data.liveActivity === 'object') {
        const next = data.liveActivity as LiveAiActivityView;
        setAiLiveActivity(prev => !next.active && !prev.active ? prev : next);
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
        setBotInfo((prev) =>
          prev.id === data.id &&
          prev.name === data.name &&
          prev.username === data.username &&
          prev.connected === data.connected
            ? prev
            : data
        );
      }
    } catch {}
  }, [apiFetch]);

  const curRef = useRef(cur);
  curRef.current = cur;
  const sheetTypeRef = useRef<string | null>(null);
  sheetTypeRef.current = sheet ? sheet.type : null;

  useEffect(() => {
    if (!authenticated || !authAdmin) return;

    const canDash = authAdmin.isSuper || Boolean(authAdmin.permissions?.dashboard);
    const canSub = authAdmin.isSuper || Boolean(authAdmin.permissions?.force_sub);
    const canUsers = authAdmin.isSuper || Boolean(authAdmin.permissions?.users);
    const canEmoji = authAdmin.isSuper || Boolean(authAdmin.permissions?.emoji);
    const canTpl = authAdmin.isSuper || Boolean(authAdmin.permissions?.templates);
    const canAdmins = authAdmin.isSuper || Boolean(authAdmin.permissions?.admins);

    // Fetch header & active landing view immediately without blocking main thread
    fetchBotInfo();
    if (canDash && curRef.current === 0) fetchDashboard();
    else if (canSub && curRef.current === 1) fetchSubs();
    else if (canUsers && curRef.current === 2) fetchUsers();

    // Defer secondary tab prefetches slightly so first paint & tap response are instant
    const warmTimer = setTimeout(() => {
      if (canDash && curRef.current !== 0) fetchDashboard();
      if (canSub && curRef.current !== 1) fetchSubs();
      if (canUsers && curRef.current !== 2) fetchUsers();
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
    }, 220);

    // Visibility-aware throttled polling for active tab only
    const pollTimer = setInterval(() => {
      if (document.hidden) return;
      if (curRef.current === 0 && canDash) fetchDashboard();
      if ((curRef.current === 2 || sheetTypeRef.current === 'user') && canUsers) fetchUsers();
    }, 10000);

    const botTimer = setInterval(() => {
      if (!document.hidden) fetchBotInfo();
    }, 60000);

    return () => {
      clearTimeout(warmTimer);
      clearInterval(pollTimer);
      clearInterval(botTimer);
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
      if (!document.hidden) fetchAiManage();
    }, 12000);
    const livePoll = setInterval(() => {
      if (!document.hidden) fetchAiLiveStatus();
    }, 2500);
    return () => {
      clearInterval(aiPoll);
      clearInterval(livePoll);
    };
  }, [authenticated, authAdmin, cur, fetchAiManage, fetchAiLiveStatus]);

  const view = useCallback(
    (p: number, t: string, n: number) => {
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
      if (p === 0) fetchDashboard();
      else if (p === 1) fetchSubs();
      else if (p === 2) fetchUsers();
      else if (p === 4) fetchEms();
      else if (p === 7) fetchMsgTemplates();
      else if (p === 8) fetchBtnTemplates();
    },
    [fetchDashboard, fetchSubs, fetchUsers, fetchEms, fetchMsgTemplates, fetchBtnTemplates]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.key === 'Enter' && target && target.matches('[role=button]')) {
        target.click();
      }
      if (e.key === 'Escape') {
        setSheet(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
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
    } else if (cur === 10 && aiSubSection === 'all_api') {
      openAddAiProvider();
    } else if (cur === 10 && aiSubSection === 'instructions') {
      openAddAiRule();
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

  const handleRemoveSub = useCallback(
    (chatId: string) => {
      setRemovingChatId(chatId);
      setTimeout(async () => {
        try {
          const r = await apiFetch(`/api/force-sub/${encodeURIComponent(chatId)}`, {
            method: 'DELETE'
          });
          if (r.ok) {
            const data = await r.json();
            if (Array.isArray(data.items)) {
              subsSigRef.current = '';
              setSubs(data.items);
            } else {
              subsSigRef.current = '';
              setSubs((prev) => prev.filter((s) => s.chat_id !== chatId));
            }
            fetchDashboard();
          }
        } finally {
          setRemovingChatId(null);
        }
      }, 160);
    },
    [apiFetch, fetchDashboard]
  );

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
      emsSigRef.current = '';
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
      emsSigRef.current = '';
      if (Array.isArray(data.items)) setEms(data.items);
      else await fetchEms();
      setSheet(null);
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteEmoji = useCallback(
    async (key: string) => {
      try {
        const r = await apiFetch(`/api/bot-emojis/${encodeURIComponent(key)}`, {
          method: 'DELETE'
        });
        const data = await r.json();
        if (r.ok) {
          emsSigRef.current = '';
          if (Array.isArray(data.items)) setEms(data.items);
          else setEms((prev) => prev.filter((item) => item.standard_emoji_key !== key));
          await fetchDashboard();
        }
      } catch {}
    },
    [apiFetch, fetchDashboard]
  );

  const handleSelectUser = useCallback((userId: number, gradIdx: number) => {
    setSheetError('');
    setSheet({ type: 'user', userId, gradIdx });
  }, []);

  const handleOpenEditEmoji = useCallback((m: BotEmojiItem) => {
    setSheetError('');
    setEditEmojiIdInput(m.custom_emoji_id);
    setSheet({ type: 'edit-emoji', item: m });
  }, []);

  const handleOpenEditMsgTemplate = useCallback((m: MessageTemplateItem) => {
    setSheetError('');
    setEditMsgText(m.text);
    setSheet({ type: 'edit-message', item: m });
  }, []);

  const handleOpenEditBtnTemplate = useCallback((b: ButtonTemplateItem) => {
    setSheetError('');
    setEditBtnLabel(b.label);
    setEditBtnEmoji(b.emoji || '');
    setEditBtnStyle(b.style || 'primary');
    setSheet({ type: 'edit-button', item: b });
  }, []);

  const handleOpenEditAdmin = useCallback((a: AdminAccountItem) => {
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
  }, []);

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

  const handleDeleteAdmin = useCallback(
    async (adminId: string) => {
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
        adminsSigRef.current = '';
        if (Array.isArray(data.items)) setAdmins(data.items);
        else setAdmins((prev) => prev.filter((a) => a.adminId !== adminId));
        setSheet((prev) => (prev?.type === 'edit-admin' && prev.item.adminId === adminId ? null : prev));
      } catch {
        setSheetError('Network error');
      } finally {
        setSubmitting(false);
      }
    },
    [apiFetch]
  );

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

  const openAddAiProvider = (presetKind?: AiProviderKind, presetModel?: string) => {
    const hasXkiro = aiProviders.some((p) => p.provider === 'xkiro');
    const defaultKind: AiProviderKind = presetKind || (hasXkiro ? 'groq' : 'xkiro');
    setProvTypeInput(defaultKind);
    setProvLabelInput(`${AI_PROVIDER_META[defaultKind].badge} Primary`);
    setProvModelInput(presetModel || AI_PROVIDER_META[defaultKind].defaultModel);
    setProvBaseUrlInput('');
    setProvKeyInput('');
    setProvEnabledInput(true);
    setSheetError('');
    setAiProvError('');
    setSheet({ type: 'add-ai-provider' });
  };

  const aiProvidersRef = useRef(aiProviders);
  aiProvidersRef.current = aiProviders;

  const openEditAiProvider = useCallback((item: SafeAiProviderItem, overrideModel?: string) => {
    setProvTypeInput(item.provider);
    setProvLabelInput(item.label);
    setProvModelInput(overrideModel || item.model || AI_PROVIDER_META[item.provider].defaultModel);
    setProvBaseUrlInput(item.baseUrl || '');
    setProvKeyInput('');
    setProvEnabledInput(item.enabled);
    setSheetError('');
    setAiProvError('');
    setSheet({ type: 'edit-ai-provider', item });
  }, []);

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

  const handleSaveAiProvider = async () => {
    const label = provLabelInput.trim();
    const model = provModelInput.trim();
    const baseUrl = provBaseUrlInput.trim();
    const apiKey = provKeyInput.trim();
    const isAdd = sheet?.type === 'add-ai-provider';
    const isEdit = sheet?.type === 'edit-ai-provider';
    if (!isAdd && !isEdit) return;

    if (baseUrl && !/^https?:\/\/\S+$/i.test(baseUrl)) {
      setSheetError('Base URL must start with http:// or https://');
      return;
    }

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
        baseUrl,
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

  const handleToggleAiProvider = useCallback(
    async (item: SafeAiProviderItem) => {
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
    },
    [apiFetch, applyAiPayload]
  );

  const handleMoveAiProvider = useCallback(
    async (id: string, delta: -1 | 1) => {
      const list = aiProvidersRef.current;
      const idx = list.findIndex((p) => p.id === id);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
      const nextOrder = list.map((p) => p.id);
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
    },
    [apiFetch, applyAiPayload]
  );

  const handleDeleteAiProvider = useCallback(
    async (id: string) => {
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
    },
    [apiFetch, applyAiPayload]
  );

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

  // Termux / VS Code-style Multi-Session Terminal handlers
  const scrollTerminalToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      if (termOutRef.current) {
        termOutRef.current.scrollTop = termOutRef.current.scrollHeight;
      }
    });
  }, []);

  const pollActiveTerminalSession = useCallback(
    async (sessionId: string, reset = false) => {
      if (!can('admins') || !sessionId) return;
      const since = reset ? 0 : termLastSeqRef.current;
      try {
        const resp = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(sessionId)}/poll?since=${since}`);
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data?.session) return;
        const incoming = Array.isArray(data.lines) ? data.lines : [];
        if (reset) {
          setTermLines(incoming);
          termLastSeqRef.current = incoming.length ? incoming[incoming.length - 1].seq : 0;
          if (incoming.length) scrollTerminalToBottom();
        } else if (incoming.length > 0) {
          setTermLines((prev) => {
            const seen = new Set(prev.map((l) => l.seq));
            const uniqueNew = incoming.filter((l: any) => l && !seen.has(l.seq));
            if (uniqueNew.length === 0) return prev;
            return [...prev, ...uniqueNew].sort((a, b) => a.seq - b.seq).slice(-1000);
          });
          const maxSeq = Math.max(...incoming.map((l: any) => Number(l?.seq) || 0));
          if (maxSeq > termLastSeqRef.current) termLastSeqRef.current = maxSeq;
          scrollTerminalToBottom();
        }
        setTermSessions((prev) => {
          const exists = prev.some((s) => s.id === data.session.id);
          return exists
            ? prev.map((s) => (s.id === data.session.id ? data.session : s))
            : [...prev, data.session];
        });
        if (Array.isArray(data.cmdHistory)) {
          setTermCmdHistory(data.cmdHistory);
        }
      } catch {
        // Ignore transient poll errors
      }
    },
    [can, apiFetch, scrollTerminalToBottom]
  );

  const loadTerminalSessions = useCallback(async () => {
    if (!can('admins')) return;
    try {
      const resp = await apiFetch('/api/terminal/sessions');
      const data = await resp.json();
      if (!resp.ok) {
        const detail = String(data?.error || 'No response details');
        setTermLines((prev) => [...prev, {
          seq: termLastSeqRef.current + 0.5,
          type: 'stderr',
          text: `Terminal API request failed (HTTP ${resp.status}): ${detail}`,
          ts: new Date().toISOString()
        }]);
        return;
      }
      const list = Array.isArray(data?.sessions) ? data.sessions : [];
      setTermSessions(list);
      const targetId = list.some((s: any) => s.id === termActiveId) ? termActiveId : list[0]?.id || '';
      if (targetId) {
        setTermActiveId(targetId);
        termLastSeqRef.current = 0;
        await pollActiveTerminalSession(targetId, true);
      }
    } catch {
      // Ignore
    }
  }, [can, apiFetch, termActiveId, pollActiveTerminalSession]);

  const handleCreateTermSession = useCallback(async () => {
    if (!can('admins')) return;
    try {
      const resp = await apiFetch('/api/terminal/sessions', { method: 'POST' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.session) return;
      setTermSessions(Array.isArray(data.sessions) ? data.sessions : []);
      setTermActiveId(data.session.id);
      termLastSeqRef.current = 0;
      setTermLines([]);
      await pollActiveTerminalSession(data.session.id, true);
    } catch {
      // Ignore
    }
  }, [can, apiFetch, pollActiveTerminalSession]);

  const handleSwitchTermSession = useCallback(
    async (sessionId: string) => {
      setTermActiveId(sessionId);
      setTermCmdCursor(-1);
      termLastSeqRef.current = 0;
      setTermLines([]);
      await pollActiveTerminalSession(sessionId, true);
    },
    [pollActiveTerminalSession]
  );

  const handleCloseTermSession = useCallback(
    async (sessionId: string) => {
      try {
        const resp = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
          method: 'DELETE'
        });
        const data = await resp.json().catch(() => ({}));
        const remaining = Array.isArray(data?.sessions) ? data.sessions : [];
        setTermSessions(remaining);
        if (sessionId === termActiveId) {
          const nextId = remaining[0]?.id || '';
          setTermActiveId(nextId);
          termLastSeqRef.current = 0;
          setTermLines([]);
          if (nextId) await pollActiveTerminalSession(nextId, true);
        }
      } catch {
        // Ignore
      }
    },
    [apiFetch, termActiveId, pollActiveTerminalSession]
  );

  const handleExecTermCommand = useCallback(
    async (overrideCmd?: string) => {
      const sid = termActiveId;
      const cmdToRun = String(overrideCmd !== undefined ? overrideCmd : termInput).trim();
      if (!sid || terminalPaused.current) return;
      if (!cmdToRun) {
        scrollTerminalToBottom();
        return;
      }
      setTermInput('');
      setTermCursorPos(0);
      setTermCmdCursor(-1);
      try {
        const resp = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(sid)}/exec`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: cmdToRun })
        });
        const data = await resp.json();
        if (data?.cleared) {
          setTermLines([]);
          termLastSeqRef.current = 0;
        }
        if (data?.openEditor?.path) {
          setTermEditor({
            path: String(data.openEditor.path),
            content: String(data.openEditor.content || ''),
            originalContent: String(data.openEditor.content || ''),
            saving: false,
            status: data.openEditor.isNew ? '[ New File ]' : `[ Read ${String(data.openEditor.content || '').split('\n').length} lines ]`,
            isNew: Boolean(data.openEditor.isNew)
          });
          return;
        }
        if (!resp.ok) {
          const errMsg = String(data?.error || data?.immediateOutput || `Request failed (HTTP ${resp.status})`);
          setTermLines((prev) => [
            ...prev,
            { seq: termLastSeqRef.current + 0.5, type: 'stderr', text: errMsg, ts: new Date().toISOString() }
          ]);
          scrollTerminalToBottom();
          return;
        }
        await pollActiveTerminalSession(sid, false);
        // Fast follow-up poll so short commands display output without waiting for the slow idle interval
        window.setTimeout(() => {
          pollActiveTerminalSession(sid, false);
        }, 250);
      } catch (err: any) {
        const errMsg = String(err?.message || 'Terminal request failed (network error).');
        setTermLines((prev) => [
          ...prev,
          { seq: termLastSeqRef.current + 0.5, type: 'stderr', text: errMsg, ts: new Date().toISOString() }
        ]);
      }
      scrollTerminalToBottom();
    },
    [termActiveId, termInput, apiFetch, pollActiveTerminalSession, scrollTerminalToBottom]
  );

  const handleSaveNanoEditor = useCallback(async () => {
    if (!termActiveId || !termEditor || termEditor.saving) return;
    setTermEditor((prev) => (prev ? { ...prev, saving: true, status: 'Saving...' } : prev));
    try {
      const resp = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(termActiveId)}/file`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: termEditor.path, content: termEditor.content })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.ok) {
        setTermEditor((prev) => (prev ? { ...prev, saving: false, status: `[ Error: ${data?.error || 'Save failed'} ]` } : prev));
        return;
      }
      setTermEditor((prev) =>
        prev
          ? {
              ...prev,
              saving: false,
              isNew: false,
              originalContent: prev.content,
              status: `[ Wrote ${prev.content.split('\n').length} lines ]`
            }
          : prev
      );
      await pollActiveTerminalSession(termActiveId, false);
    } catch {
      setTermEditor((prev) => (prev ? { ...prev, saving: false, status: '[ Network error saving file ]' } : prev));
    }
  }, [termActiveId, termEditor, apiFetch, pollActiveTerminalSession]);

  const handleCloseNanoEditor = useCallback(() => {
    setTermEditor(null);
    setTermCtrlArmed(false);
    setTimeout(() => {
      scrollTerminalToBottom();
    }, 30);
  }, [scrollTerminalToBottom]);

  const handleInterruptTerm = useCallback(
    async (signal: 'SIGINT' | 'SIGTSTP' | 'EOF' = 'SIGINT') => {
      if (!termActiveId) return;
      try {
        await apiFetch(`/api/terminal/sessions/${encodeURIComponent(termActiveId)}/interrupt`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signal })
        });
        setTermInput('');
        setTermCursorPos(0);
        await pollActiveTerminalSession(termActiveId, false);
      } catch {
        // Ignore
      }
      scrollTerminalToBottom();
    },
    [termActiveId, apiFetch, pollActiveTerminalSession, scrollTerminalToBottom]
  );

  const handleClearTerm = useCallback(async () => {
    if (!termActiveId) return;
    try {
      await apiFetch(`/api/terminal/sessions/${encodeURIComponent(termActiveId)}/clear`, {
        method: 'POST'
      });
      setTermLines([]);
      termLastSeqRef.current = 0;
      setTermInput('');
      setTermCursorPos(0);
    } catch {
      // Ignore
    }
  }, [termActiveId, apiFetch]);

  const handleControlCombo = useCallback(
    (keyLower: string) => {
      setTermCtrlArmed(false);
      if (termEditor) {
        if (keyLower === 's' || keyLower === 'o') {
          handleSaveNanoEditor();
        } else if (keyLower === 'x') {
          handleCloseNanoEditor();
        }
        return true;
      }
      if (keyLower === 'c') {
        handleInterruptTerm('SIGINT');
        return true;
      }
      if (keyLower === 'z') {
        handleInterruptTerm('SIGTSTP');
        return true;
      }
      if (keyLower === 'd') {
        handleInterruptTerm('EOF');
        return true;
      }
      if (keyLower === 'l') {
        handleClearTerm();
        return true;
      }
      return false;
    },
    [termEditor, handleSaveNanoEditor, handleCloseNanoEditor, handleInterruptTerm, handleClearTerm]
  );

  const handleTabCompleteTerm = useCallback(async () => {
    if (!termActiveId) return;
    try {
      const resp = await apiFetch(`/api/terminal/sessions/${encodeURIComponent(termActiveId)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: termInput })
      });
      const data = await resp.json().catch(() => ({}));
      if (data?.completed && typeof data.completed === 'string') {
        setTermInput(data.completed);
        setTermCursorPos(data.completed.length);
        requestAnimationFrame(() => {
          const el = termInputRef.current;
          if (el && document.activeElement === el) el.setSelectionRange(data.completed.length, data.completed.length);
        });
      }
      if (Array.isArray(data?.suggestions) && data.suggestions.length > 1) {
        setTermLines((prev) => [
          ...prev,
          {
            seq: (termLastSeqRef.current || 0) + 0.1,
            type: 'sys',
            text: data.suggestions.join('  '),
            ts: ''
          }
        ]);
        scrollTerminalToBottom();
      }
    } catch {
      // Ignore
    }
  }, [termActiveId, termInput, apiFetch, scrollTerminalToBottom]);

  const handleTermArrowKey = useCallback(
    (dir: 'up' | 'down' | 'left' | 'right') => {
      const el = termInputRef.current;
      if (dir === 'left' || dir === 'right') {
        const curPos = el?.selectionStart ?? termCursorPos;
        const nextPos = dir === 'left' ? Math.max(0, curPos - 1) : Math.min(termInput.length, curPos + 1);
        setTermCursorPos(nextPos);
        if (el && document.activeElement === el) {
          requestAnimationFrame(() => el.setSelectionRange(nextPos, nextPos));
        }
        return;
      }
      if (termCmdHistory.length === 0) return;
      if (dir === 'up') {
        const nextCursor = termCmdCursor < termCmdHistory.length - 1 ? termCmdCursor + 1 : termCmdHistory.length - 1;
        const nextVal = termCmdHistory[termCmdHistory.length - 1 - nextCursor];
        setTermCmdCursor(nextCursor);
        setTermInput(nextVal);
        setTermCursorPos(nextVal.length);
        if (el && document.activeElement === el) {
          requestAnimationFrame(() => el.setSelectionRange(nextVal.length, nextVal.length));
        }
      } else {
        const nextCursor = termCmdCursor - 1;
        const nextVal = nextCursor >= 0 ? termCmdHistory[termCmdHistory.length - 1 - nextCursor] : '';
        setTermCmdCursor(nextCursor);
        setTermInput(nextVal);
        setTermCursorPos(nextVal.length);
        if (el && document.activeElement === el) {
          requestAnimationFrame(() => el.setSelectionRange(nextVal.length, nextVal.length));
        }
      }
      scrollTerminalToBottom();
    },
    [termCursorPos, termInput.length, termCmdHistory, termCmdCursor, scrollTerminalToBottom]
  );

  useEffect(() => {
    if (terminalIssue || cur !== 12 || !termActiveId || !can('admins')) return;
    const activeSess = termSessions.find((s) => s.id === termActiveId);
    // Keep live polling gentle: frequent XHRs can trigger Cloudflare challenges on API routes.
    const intervalMs = activeSess && (activeSess.mode === 'tlog' || activeSess.mode === 'running') ? 2500 : 7000;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (document.hidden || polling || terminalPaused.current) return;
      polling = true;
      try { await pollActiveTerminalSession(termActiveId, false); }
      finally { polling = false; }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [terminalIssue, cur, termActiveId, termSessions, can, pollActiveTerminalSession]);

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

  const openAddAiRule = () => {
    setAiRuleLabelInput('');
    setAiRuleTextInput('');
    setAiRuleEnabledInput(true);
    setSheetError('');
    setAiError('');
    setAiNotice('');
    setSheet({ type: 'add-ai-instruction' });
  };

  const openEditAiRule = useCallback((item: AiInstructionItem) => {
    setAiRuleLabelInput(item.label || '');
    setAiRuleTextInput(item.text);
    setAiRuleEnabledInput(item.enabled !== false);
    setSheetError('');
    setAiError('');
    setAiNotice('');
    setSheet({ type: 'edit-ai-instruction', item });
  }, []);

  const handleSaveAiRule = async () => {
    const isAdd = sheet?.type === 'add-ai-instruction';
    const isEdit = sheet?.type === 'edit-ai-instruction';
    if (!isAdd && !isEdit) return;
    const trimmed = aiRuleTextInput.trim();
    const cleanLabel = aiRuleLabelInput.trim().slice(0, 80);
    if (!trimmed) {
      setSheetError('Prompt text cannot be empty');
      return;
    }
    if (trimmed.length > 2000) {
      setSheetError('Prompt text cannot exceed 2000 characters');
      return;
    }
    setSubmitting(true);
    setSheetError('');
    setAiError('');
    setAiNotice('');
    try {
      const url = isEdit
        ? `/api/ai-manage/items/${encodeURIComponent(sheet.item.id)}`
        : '/api/ai-manage/items';
      const method = isEdit ? 'PATCH' : 'POST';
      const bodyPayload: Record<string, unknown> = {
        text: trimmed,
        enabled: aiRuleEnabledInput
      };
      if (isEdit) {
        bodyPayload.label = cleanLabel;
      } else if (cleanLabel) {
        bodyPayload.label = cleanLabel;
      }
      const r = await apiFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload)
      });
      const data = await r.json();
      if (!r.ok) {
        setSheetError(data.error || 'Could not save AI prompt');
        return;
      }
      applyAiPayload(data);
      setSheet(null);
      setAiNotice(isEdit ? 'AI prompt updated' : 'AI prompt added');
    } catch {
      setSheetError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleAiRule = useCallback(
    async (item: AiInstructionItem) => {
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
        setAiNotice(!item.enabled ? 'Prompt enabled' : 'Prompt paused');
      } catch {
        setAiError('Network error');
      } finally {
        setAiSaving(false);
      }
    },
    [apiFetch, applyAiPayload]
  );

  const handleDeleteAiRule = useCallback(
    async (id: string) => {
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
    },
    [apiFetch, applyAiPayload]
  );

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

  const deferredQuery = useDeferredValue(query);
  const deferredMsgQuery = useDeferredValue(msgQuery);
  const deferredBtnQuery = useDeferredValue(btnQuery);

  const styleByValue = useMemo(() => {
    const m = new Map<string, { label: string; color: string }>();
    for (const opt of STYLE_OPTIONS) {
      m.set(opt.value, { label: opt.label, color: opt.color });
    }
    return m;
  }, []);

  const filteredUsers = useMemo(() => {
    const k = deferredQuery.trim().toLowerCase();
    return users
      .map((u, i) => ({ u, i }))
      .filter(
        ({ u }) =>
          (mode === 'ban' ? u.banned : !u.banned) &&
          (!k || (u.name + u.username + u.id).toLowerCase().includes(k))
      );
  }, [users, mode, deferredQuery]);

  const filteredMessages = useMemo(() => {
    const k = deferredMsgQuery.trim().toLowerCase();
    if (!k) return msgTemplates;
    return msgTemplates.filter(
      (m) =>
        m.label.toLowerCase().includes(k) ||
        m.category.toLowerCase().includes(k) ||
        m.text.toLowerCase().includes(k)
    );
  }, [msgTemplates, deferredMsgQuery]);

  const filteredButtons = useMemo(() => {
    const k = deferredBtnQuery.trim().toLowerCase();
    return btnTemplates.filter(
      (b) =>
        b.kind === btnKindTab &&
        (!k ||
          b.label.toLowerCase().includes(k) ||
          b.groupName.toLowerCase().includes(k) ||
          b.emoji.includes(k))
    );
  }, [btnTemplates, btnKindTab, deferredBtnQuery]);

  const pct = dash.totalUsers > 0 ? dash.onlineUsers / dash.totalUsers : 0;
  const dashOffset = 226.2 * (1 - pct);
  const pctLabel = `${Math.round(pct * 100)}%`;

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
          <symbol id="terminal" viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path d="M7.5 9.5L11 12l-3.5 2.5M13 15h3.5" />
          </symbol>
        </defs>
      </svg>

      {gateOpen ? (
        <AuthGate
          authChecked={authChecked}
          authenticated={authenticated}
          needsBootstrap={needsBootstrap}
          miniAppDenied={miniAppDenied}
          skipLoading={skipLoading}
          accentColors={activeAccents}
          onAuthSuccess={handleAuthSuccess}
          onGateDismissed={handleGateDismissed}
        />
      ) : null}

      <div className="bg" aria-hidden="true" />

      <div className={`app${cur === 12 ? ' term-locked' : ''}`}>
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
          {cur === 0 ? (
            <section className="pg on" id="p0">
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
                        <RuntimeClock
                          startTime={dash.startTime}
                          active={cur === 0 && can('dashboard') && !gateOpen}
                        />
                        <span>Runtime</span>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </section>
          ) : null}

          {cur === 1 ? (
            <section className="pg on" id="p1">
              {!can('force_sub') ? (
                <div className="empty">Access restricted for this admin</div>
              ) : (
                <div id="fl">
                  {subs.length ? (
                    subs.map((s, i) => (
                      <ForceSubRowItem
                        key={s.chat_id}
                        item={s}
                        index={i}
                        removing={removingChatId === s.chat_id}
                        onRemove={handleRemoveSub}
                      />
                    ))
                  ) : (
                    <div className="empty">No channels yet</div>
                  )}
                </div>
              )}
            </section>
          ) : null}

          {cur === 2 ? (
            <section className="pg on" id="p2">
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
                        <UserRowItem
                          key={u.id}
                          user={u}
                          origIdx={i}
                          rankIdx={r}
                          showMedal={mode === 'active'}
                          onSelect={handleSelectUser}
                        />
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
          ) : null}

          {cur === 3 ? (
            <section className="pg on" id="p3">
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
              {can('admins') ? (
                <div
                  className="g row"
                  id="goTerm"
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    loadTerminalSessions();
                    view(12, 'Terminal', 3);
                  }}
                >
                  <div className="ic" style={{ background: 'linear-gradient(140deg,#16a34a,#0f172a)' }}>
                    <Icon name="terminal" />
                  </div>
                  <div className="tx">
                    <b>Terminal</b>
                  </div>
                  <span className="arr">
                    <Icon name="chev" />
                  </span>
                </div>
              ) : null}
              {can('admins') ? (
                <div
                  className="g row"
                  id="goFeedback"
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    fetchUserFeedback();
                    view(13, 'User Feedback', 3);
                  }}
                >
                  <div className="ic" style={{ background: 'linear-gradient(140deg,#0ea5e9,#6366f1)' }}>
                    <Icon name="msg" />
                  </div>
                  <div className="tx">
                    <b>User Feedback</b>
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
          ) : null}

          {cur === 4 ? (
            <section className="pg on" id="p4">
              <div id="el">
                {ems.length ? (
                  ems.map((m) => (
                    <EmojiRowItem
                      key={m.standard_emoji_key}
                      item={m}
                      onEdit={handleOpenEditEmoji}
                      onDelete={handleDeleteEmoji}
                    />
                  ))
                ) : (
                  <div className="empty">No mappings yet</div>
                )}
              </div>
            </section>
          ) : null}

          {cur === 5 ? (
            <section className="pg on" id="p5">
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
          ) : null}

          {/* Page 6: Message Template Menu */}
          {cur === 6 ? (
            <section className="pg on" id="p6">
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
          ) : null}

          {/* Page 7: Edit Message List */}
          {cur === 7 ? (
            <section className="pg on" id="p7">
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
                    <MessageTemplateRowItem
                      key={m.key}
                      item={m}
                      index={idx}
                      emojiMap={emojiMap}
                      onSelect={handleOpenEditMsgTemplate}
                    />
                  ))
                ) : (
                  <div className="empty">No matching messages</div>
                )}
              </div>
            </section>
          ) : null}

          {/* Page 8: Edit Button List */}
          {cur === 8 ? (
            <section className="pg on" id="p8">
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
                    const stOpt = styleByValue.get(b.style) || STYLE_OPTIONS[0];
                    return (
                      <ButtonTemplateRowItem
                        key={b.key}
                        item={b}
                        emojiMap={emojiMap}
                        styleColor={stOpt.color}
                        styleLabel={stOpt.label}
                        onSelect={handleOpenEditBtnTemplate}
                      />
                    );
                  })
                ) : (
                  <div className="empty">No matching buttons</div>
                )}
              </div>
            </section>
          ) : null}

          {/* Page 9: Admin Management */}
          {cur === 9 ? (
            <section className="pg on" id="p9">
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
                        const enabledCount = PERMISSION_DEFS.filter(
                          (p) => a.isSuper || a.permissions?.[p.key]
                        ).length;
                        return (
                          <AdminAccountRowItem
                            key={a.adminId}
                            item={a}
                            index={idx}
                            authenticated={authenticated}
                            selfAdminId={authAdmin?.adminId}
                            enabledCount={enabledCount}
                            totalPermCount={PERMISSION_DEFS.length}
                            onEdit={handleOpenEditAdmin}
                            onDelete={handleDeleteAdmin}
                          />
                        );
                      })
                    ) : (
                      <div className="empty">No admins yet</div>
                    )}
                  </div>
                </>
              )}
            </section>
          ) : null}

          {/* Page 10: AI Management */}
          {cur === 10 ? (
            <section className="pg on" id="p10">
              {!can('admins') ? (
                <div className="empty">Access restricted for this admin</div>
              ) : (
                <>
                  {aiLiveActivity.active ? (
                    <div className="g ai-live-banner" role="status" aria-live="polite">
                      <div className="ai-live-top">
                        <span className="ai-live-label">{aiLiveActivity.label || aiLiveActivity.phase}</span>
                        <span className="ai-live-meta">
                          {aiLiveActivity.source === 'business_inbox'
                            ? 'Business Inbox'
                            : '/ai Agent'}
                        </span>
                      </div>
                      {aiLiveActivity.detail ? (
                        <div className="ai-live-detail">{aiLiveActivity.detail}</div>
                      ) : null}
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
                              ? aiLiveActivity.label
                              : !aiEnabled
                                ? 'Disabled'
                                : aiOwnerPresence?.paused
                                  ? 'Paused · Owner online'
                                  : aiQuotaPause?.paused
                                    ? 'Paused · Quota limit'
                                    : aiEnginePrimaryLabel === 'Local automation' ? aiEnginePrimaryLabel
                                    : aiHasAnyKey
                                      ? `${aiEngineConfirmedOnline ? 'Online' : 'Active'} · ${aiEnginePrimaryLabel || 'Ready'}`
                                      : 'No API key'}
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
                            {aiEnginePrimaryLabel === 'Local automation' ? 'Local automation · AI disabled' : aiHasAnyKey
                              ? `${aiEngineConfirmedOnline ? 'Online · ' : ''}${aiEnginePrimaryLabel || 'Ready'} · ${aiEnginePrimaryLabel.startsWith('Local ·') ? 'No API key required' : aiProviders.length + ' keys'}`
                              : `${aiProviderCatalog.length} providers`}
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
                            {aiInstructionItems.filter((it) => it.enabled !== false).length} active ·{' '}
                            {aiInstructionItems.length} rules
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
                            className={`ai-status-text ${
                              aiOwnerPresence?.paused ? 'warn' : 'ok'
                            }`}
                          >
                            {aiOwnerPresence?.paused
                              ? aiOwnerPresence.reason === 'manual_online'
                                ? 'Paused'
                                : `Paused · ${Math.max(1, Math.ceil((aiOwnerPresence.remainingSeconds || 0) / 60))}m`
                              : aiOwnerPresence?.manualStatus === 'offline'
                                ? 'Forced Active'
                                : 'Auto Ready'}
                          </span>
                        </div>
                        <div className="ai-seg3">
                          {(
                            [
                              { id: 'auto', label: 'Auto' },
                              { id: 'online', label: 'Online' },
                              { id: 'offline', label: 'Offline' }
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
                            Timeout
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
                      </div>
                    </>
                  ) : null}

                  {aiSubSection === 'all_api' ? (
                    <>
                      <div className="g ai-card ai-subhead-card">
                        <div className="ai-card-head" style={{ marginBottom: 0 }}>
                          <div className="ai-subhead-left">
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
                            <div className="ai-subhead-meta">
                              <b>All AI API</b>
                              <small>
                                {aiProviders.filter((p) => p.enabled).length} enabled
                                <span aria-hidden="true"> · </span>
                                {aiProviders.length} added
                              </small>
                            </div>
                          </div>
                          {aiQuotaPause?.paused ||
                          aiProviders.some((p) => p.inCooldown || Boolean(p.lastError)) ? (
                            <button
                              type="button"
                              className="ai-mini-btn"
                              disabled={aiSaving}
                              onClick={handleClearAiCooldowns}
                            >
                              Reset
                            </button>
                          ) : null}
                        </div>

                        {aiQuotaPause?.paused ? (
                          <span className="ai-msg err" style={{ marginTop: 10, marginBottom: 0 }}>
                            Quota paused ({Math.max(1, Math.ceil((aiQuotaPause.remainingSeconds || 0) / 60))}m left)
                          </span>
                        ) : null}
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
                        <div className="g ai-card ai-prov-card">
                          <div className="ai-prov-list">
                            {aiProviders.map((prov, idx) => (
                              <AiProviderRowItem
                                key={prov.id}
                                prov={prov}
                                index={idx}
                                totalCount={aiProviders.length}
                                xkiroModelCount={aiXkiroModels.length}
                                aiSaving={aiSaving}
                                onMove={handleMoveAiProvider}
                                onToggle={handleToggleAiProvider}
                                onEdit={openEditAiProvider}
                                onDelete={handleDeleteAiProvider}
                              />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="g ai-card ai-empty-card">
                          <div className="ai-empty-note">
                            <b style={{ display: 'block', color: 'var(--t)', marginBottom: 4 }}>
                              No custom AI API added
                            </b>
                            <span>
                              Tap + below to add xKiro, Groq, Gemini, OpenAI, Claude, or Grok.
                              {Object.values(aiEnvFallbacks).some(Boolean)
                                ? ' Built-in .env fallback key is ready.'
                                : ''}
                            </span>
                          </div>
                        </div>
                      )}
                    </>
                  ) : null}

                  {aiSubSection === 'instructions' ? (
                    <>
                      <div className="g ai-card ai-subhead-card">
                        <div className="ai-card-head" style={{ marginBottom: 0 }}>
                          <div className="ai-subhead-left">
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
                            <div className="ai-subhead-meta">
                              <b>Instructions / AI Prompt</b>
                              <small>
                                {aiInstructionItems.filter((it) => it.enabled !== false).length} active
                                <span aria-hidden="true"> · </span>
                                {aiInstructionItems.length} saved
                              </small>
                            </div>
                          </div>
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
                        {aiError ? (
                          <span className="ai-msg err" style={{ marginTop: 10, marginBottom: 0 }}>
                            {aiError}
                          </span>
                        ) : null}
                        {!aiError && aiNotice ? (
                          <span className="ai-msg ok" style={{ marginTop: 10, marginBottom: 0 }}>
                            {aiNotice}
                          </span>
                        ) : null}
                      </div>

                      {aiLoading && aiInstructionItems.length === 0 ? (
                        <div className="g ai-card ai-empty-card">
                          <div className="ai-empty-note">Loading AI prompts...</div>
                        </div>
                      ) : aiInstructionItems.length > 0 ? (
                        <div className="g ai-card ai-prov-card">
                          <div className="ai-rules">
                            {aiInstructionItems.map((rule, idx) => (
                              <AiInstructionRowItem
                                key={rule.id}
                                rule={rule}
                                index={idx}
                                aiSaving={aiSaving}
                                onToggle={handleToggleAiRule}
                                onEdit={openEditAiRule}
                                onDelete={handleDeleteAiRule}
                              />
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="g ai-card ai-empty-card">
                          <div className="ai-empty-note">
                            <b style={{ display: 'block', color: 'var(--t)', marginBottom: 4 }}>
                              No AI prompts saved
                            </b>
                            Tap + below to add your first AI prompt or instruction rule.
                          </div>
                        </div>
                      )}
                    </>
                  ) : null}
                </>
              )}
            </section>
          ) : null}

          {/* Page 11: Link Setup (/ap) */}
          {cur === 11 ? (
            <section className="pg on" id="p11">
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
          ) : null}

          {/* Page 12: Authentic Termux / VS Code-style Multi-Session Terminal */}
          {cur === 12 ? (
            <section className="pg on" id="p12">
              {!can('admins') ? (
                <div className="empty">Access restricted for this admin</div>
              ) : (
                (() => {
                  const activeSess = termSessions.find((s) => s.id === termActiveId) || termSessions[0] || null;
                  const isTlog = activeSess?.mode === 'tlog';
                  const isRunning = activeSess?.mode === 'running';
                  return (
                    <div className="term-window">
                      <div className="term-topbar">
                        <div className="term-dots" aria-hidden="true">
                          <span className="term-dot-win red" />
                          <span className="term-dot-win yellow" />
                          <span className="term-dot-win green" />
                        </div>
                        <span className="term-title-bar">Bot Terminal</span>
                        {isRunning ? (
                          <span className="term-mode-pill run">RUNNING</span>
                        ) : null}
                      </div>

                      {terminalIssue && (
                        <div role="alert" style={{padding: '10px 14px', color: '#ffb4a8', fontSize: 13}}>
                          {terminalIssue} Check command history before repeating a command.
                          <button type="button" style={{display: 'block', padding: '8px 0', color: '#85eac7'}}
                            onClick={() => {
                              terminalPaused.current = false;
                              setTerminalIssue('');
                              void loadTerminalSessions();
                            }}>Reconnect</button>
                        </div>
                      )}
                      <div className="term-tabs">
                        {termSessions.map((sess) => (
                          <div
                            key={sess.id}
                            className={`term-tab${sess.id === termActiveId ? ' on' : ''}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => handleSwitchTermSession(sess.id)}
                          >
                            <span>
                              {sess.name}
                              {sess.mode === 'tlog' ? ' •' : sess.mode === 'running' ? ' *' : ''}
                            </span>
                            {termSessions.length > 1 ? (
                              <span
                                className="term-tab-close"
                                role="button"
                                aria-label={`Close ${sess.name}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleCloseTermSession(sess.id);
                                }}
                              >
                                ×
                              </span>
                            ) : null}
                          </div>
                        ))}
                        <button
                          type="button"
                          className="term-tab-add"
                          aria-label="New terminal session"
                          onClick={handleCreateTermSession}
                        >
                          +
                        </button>
                      </div>

                      {termEditor ? (
                        <div className="term-nano">
                          <div className="term-nano-head">
                            <span>GNU nano</span>
                            <span>{termEditor.path}</span>
                            <span>{termEditor.content !== termEditor.originalContent ? 'Modified' : ''}</span>
                          </div>
                          <textarea
                            ref={termNanoRef}
                            className="term-nano-ta"
                            readOnly={termInputMode === 'keys'}
                            inputMode={termInputMode === 'keyboard' ? 'text' : 'none'}
                            tabIndex={termInputMode === 'keyboard' ? 0 : -1}
                            spellCheck={false}
                            autoCapitalize="none"
                            autoComplete="off"
                            autoCorrect="off"
                            value={termEditor.content}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              if (termCtrlArmed && nextVal.length === termEditor.content.length + 1) {
                                const typed = nextVal.slice(-1).toLowerCase();
                                if (handleControlCombo(typed)) return;
                              }
                              setTermEditor((prev) => (prev ? { ...prev, content: nextVal } : prev));
                            }}
                            onKeyDown={(e) => {
                              if ((e.ctrlKey || termCtrlArmed) && e.key.length === 1) {
                                const k = e.key.toLowerCase();
                                if (k === 's' || k === 'o' || k === 'x') {
                                  e.preventDefault();
                                  handleControlCombo(k);
                                  return;
                                }
                              }
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                if (termCtrlArmed) setTermCtrlArmed(false);
                                else handleCloseNanoEditor();
                              }
                            }}
                          />
                          {termEditor.status ? <div className="term-nano-status">{termEditor.status}</div> : null}
                          <div className="term-nano-bar">
                            <button type="button" className="term-nano-btn" onClick={handleSaveNanoEditor}>
                              <b>^S</b> Save
                            </button>
                            <button type="button" className="term-nano-btn" onClick={handleSaveNanoEditor}>
                              <b>^O</b> Write Out
                            </button>
                            <button type="button" className="term-nano-btn" onClick={handleCloseNanoEditor}>
                              <b>^X</b> Exit
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div
                          className="term-screen"
                          ref={termOutRef}
                          onClick={() => {
                            if (termInputMode !== 'keyboard') return;
                            const sel = window.getSelection()?.toString() || '';
                            if (!sel) {
                              termInputRef.current?.focus({ preventScroll: true });
                              scrollTerminalToBottom();
                            }
                          }}
                        >
                          {termLines.map((ln, idx) => (
                            <div key={`${ln.seq}-${idx}`} className={`term-line ${terminalTone(ln)}`}>
                              {ln.text || '\u00A0'}
                            </div>
                          ))}

                          {(() => {
                            const safePos = Math.max(0, Math.min(termCursorPos, termInput.length));
                            const beforeCursor = termInput.slice(0, safePos);
                            const atCursor = safePos < termInput.length ? termInput[safePos] : '';
                            const afterCursor = safePos < termInput.length ? termInput.slice(safePos + 1) : '';
                            return (
                              <div className={`term-line term-inline-prompt${isTlog ? ' tlog' : ''}`}>
                                <span className={`term-prompt-inline${isTlog ? ' tlog' : ''}`}>
                                  {isTlog ? '[tlog] > ' : '$ '}
                                </span>
                                <span className="term-typed-text">{beforeCursor}</span>
                                <span className={`term-cursor${termFocused ? ' blink' : ' idle'}`}>
                                  {atCursor || '\u00A0'}
                                </span>
                                <span className="term-typed-text">{afterCursor}</span>
                              </div>
                            );
                          })()}

                          <input
                            ref={termInputRef}
                            className="term-hidden-input"
                            type="text"
                            readOnly={termInputMode === 'keys'}
                            inputMode={termInputMode === 'keyboard' ? 'text' : 'none'}
                            tabIndex={termInputMode === 'keyboard' ? 0 : -1}
                            aria-label="Terminal command input"
                            autoCapitalize="none"
                            autoComplete="off"
                            autoCorrect="off"
                            spellCheck={false}
                            enterKeyHint="send"
                            value={termInput}
                            onFocus={() => {
                              if (termInputMode !== 'keyboard') {
                                termInputRef.current?.blur();
                                return;
                              }
                              setTermFocused(true);
                              scrollTerminalToBottom();
                            }}
                            onBlur={() => setTermFocused(false)}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              if (termCtrlArmed && nextVal.length === termInput.length + 1) {
                                const typed = nextVal.slice(-1).toLowerCase();
                                if (handleControlCombo(typed)) return;
                              }
                              setTermInput(nextVal);
                              setTermCursorPos(e.target.selectionStart ?? nextVal.length);
                              scrollTerminalToBottom();
                            }}
                            onSelect={(e) => {
                              const target = e.currentTarget;
                              setTermCursorPos(target.selectionStart ?? target.value.length);
                            }}
                            onKeyUp={(e) => {
                              const target = e.currentTarget;
                              setTermCursorPos(target.selectionStart ?? target.value.length);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                setTermCtrlArmed(false);
                                handleExecTermCommand();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                setTermCtrlArmed(false);
                              } else if ((e.ctrlKey || termCtrlArmed) && e.key.length === 1) {
                                const k = e.key.toLowerCase();
                                const sel = window.getSelection()?.toString() || '';
                                if (k === 'c' && sel && !termCtrlArmed) return;
                                if (handleControlCombo(k)) {
                                  e.preventDefault();
                                  return;
                                }
                                if (termCtrlArmed) setTermCtrlArmed(false);
                              } else if (e.key === 'Tab') {
                                e.preventDefault();
                                handleTabCompleteTerm();
                              } else if (e.key === 'ArrowUp') {
                                e.preventDefault();
                                handleTermArrowKey('up');
                              } else if (e.key === 'ArrowDown') {
                                e.preventDefault();
                                handleTermArrowKey('down');
                              } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                                requestAnimationFrame(() => {
                                  const el = termInputRef.current;
                                  if (el) setTermCursorPos(el.selectionStart ?? el.value.length);
                                });
                              }
                            }}
                          />
                        </div>
                      )}

                      <div className="term-ctrl-bar">
                        <button
                          type="button"
                          className={`term-key mode${termInputMode === 'keyboard' ? ' kb' : ' keys'}`}
                          aria-pressed={termInputMode === 'keyboard'}
                          title={termInputMode === 'keyboard' ? 'Keyboard mode active (tap to switch to Key/Mouse mode)' : 'Key/Mouse mode active (tap to switch to Keyboard mode)'}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setTermInputMode((prev) => {
                              const next = prev === 'keyboard' ? 'keys' : 'keyboard';
                              if (next === 'keys') {
                                termInputRef.current?.blur();
                                termNanoRef.current?.blur();
                              }
                              return next;
                            });
                          }}
                        >
                          {termInputMode === 'keyboard' ? 'KB' : 'Keys'}
                        </button>
                        <button
                          type="button"
                          className={`term-key ctrl${termCtrlArmed ? ' armed' : ''}`}
                          aria-pressed={termCtrlArmed}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setTermCtrlArmed((v) => !v);
                          }}
                        >
                          Ctrl
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (termCtrlArmed) {
                              setTermCtrlArmed(false);
                            } else if (termEditor) {
                              handleCloseNanoEditor();
                            }
                          }}
                        >
                          Esc
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (termEditor) {
                              const el = termNanoRef.current;
                              if (el) {
                                const start = el.selectionStart ?? termEditor.content.length;
                                const end = el.selectionEnd ?? start;
                                const next = `${termEditor.content.slice(0, start)}  ${termEditor.content.slice(end)}`;
                                setTermEditor((prev) => (prev ? { ...prev, content: next } : prev));
                                requestAnimationFrame(() => el.setSelectionRange(start + 2, start + 2));
                              }
                            } else {
                              handleTabCompleteTerm();
                            }
                          }}
                        >
                          Tab
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleTermArrowKey('up')}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleTermArrowKey('down')}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleTermArrowKey('left')}
                        >
                          ←
                        </button>
                        <button
                          type="button"
                          className="term-key"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleTermArrowKey('right')}
                        >
                          →
                        </button>
                        <button
                          type="button"
                          className="term-key enter"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (termEditor) handleSaveNanoEditor();
                            else handleExecTermCommand();
                          }}
                        >
                          Enter
                        </button>
                        <button
                          type="button"
                          className="term-key clear"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (termEditor) handleCloseNanoEditor();
                            else handleClearTerm();
                          }}
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  );
                })()
              )}
            </section>
          ) : null}

          {/* Page 13: User Feedback */}
          {cur === 13 && can('admins') ? (
            <section className="page on" style={{ paddingBottom: 100 }}>
              <div
                className="g"
                style={{
                  padding: '12px 14px',
                  marginBottom: 12,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  boxSizing: 'border-box'
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <b style={{ fontSize: 15, whiteSpace: 'nowrap' }}>User Feedback</b>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      padding: '2px 8px',
                      borderRadius: 999,
                      background: 'rgba(99,102,241,0.18)',
                      border: '1px solid rgba(99,102,241,0.32)',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {fbCampaigns.reduce((sum, c) => sum + c.totalResponses, 0)} total
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => setFbTemplatesOpen((o) => !o)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      height: 36,
                      padding: '0 12px',
                      borderRadius: 12,
                      border: '1px solid rgba(255,255,255,0.16)',
                      background: fbTemplatesOpen ? 'rgba(99,102,241,0.28)' : 'rgba(255,255,255,0.08)',
                      color: 'inherit',
                      fontSize: 12,
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      cursor: 'pointer'
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                    </svg>
                    {fbTemplatesOpen ? 'Hide Templates' : 'Templates'}
                  </button>
                  <button
                    type="button"
                    onClick={fetchUserFeedback}
                    disabled={fbLoading}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                      height: 36,
                      padding: '0 12px',
                      borderRadius: 12,
                      border: '1px solid rgba(255,255,255,0.16)',
                      background: 'rgba(255,255,255,0.08)',
                      color: 'inherit',
                      fontSize: 12,
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                      cursor: fbLoading ? 'default' : 'pointer',
                      opacity: fbLoading ? 0.6 : 1
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
                      <path d="M21 3v5h-5" />
                    </svg>
                    {fbLoading ? '...' : 'Refresh'}
                  </button>
                </div>
              </div>

              {fbError ? (
                <div className="g" style={{ padding: '10px 12px', marginBottom: 12, color: '#ef4444', fontSize: 13 }}>
                  {fbError}
                </div>
              ) : null}
              {fbNotice ? (
                <div className="g" style={{ padding: '10px 12px', marginBottom: 12, color: '#22c55e', fontSize: 13 }}>
                  {fbNotice}
                </div>
              ) : null}

              {fbTemplatesOpen ? (
                <div
                  className="g"
                  style={{
                    padding: 14,
                    marginBottom: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 12,
                    boxSizing: 'border-box',
                    overflow: 'hidden'
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', minWidth: 0 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.85 }}>Comment Prompt</span>
                    <input
                      value={fbPromptTpl}
                      onChange={(e) => setFbPromptTpl(e.target.value)}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '10px 12px',
                        borderRadius: 12,
                        border: '1px solid rgba(255,255,255,0.16)',
                        background: 'rgba(15,23,42,0.55)',
                        color: 'inherit',
                        fontSize: 13,
                        outline: 'none'
                      }}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', minWidth: 0 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.85 }}>Thank You</span>
                    <input
                      value={fbThanksTpl}
                      onChange={(e) => setFbThanksTpl(e.target.value)}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '10px 12px',
                        borderRadius: 12,
                        border: '1px solid rgba(255,255,255,0.16)',
                        background: 'rgba(15,23,42,0.55)',
                        color: 'inherit',
                        fontSize: 13,
                        outline: 'none'
                      }}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', minWidth: 0 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, opacity: 0.85 }}>/feedall Header</span>
                    <input
                      value={fbHeaderTpl}
                      onChange={(e) => setFbHeaderTpl(e.target.value)}
                      style={{
                        width: '100%',
                        boxSizing: 'border-box',
                        padding: '10px 12px',
                        borderRadius: 12,
                        border: '1px solid rgba(255,255,255,0.16)',
                        background: 'rgba(15,23,42,0.55)',
                        color: 'inherit',
                        fontSize: 13,
                        outline: 'none'
                      }}
                    />
                  </label>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 2 }}>
                    <button
                      type="button"
                      onClick={saveFeedbackTemplatesUi}
                      disabled={fbSavingTpl}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                        height: 38,
                        padding: '0 18px',
                        borderRadius: 12,
                        border: '1px solid rgba(99,102,241,0.45)',
                        background: 'linear-gradient(135deg,var(--a,#6366f1),var(--b,#0ea5e9))',
                        color: '#fff',
                        fontSize: 13,
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        cursor: fbSavingTpl ? 'default' : 'pointer',
                        opacity: fbSavingTpl ? 0.65 : 1
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
                        <polyline points="17 21 17 13 7 13 7 21" />
                        <polyline points="7 3 7 8 15 8" />
                      </svg>
                      {fbSavingTpl ? 'Saving...' : 'Save Templates'}
                    </button>
                  </div>
                </div>
              ) : null}

              {fbCampaigns.length === 0 && !fbLoading ? (
                <div className="g" style={{ padding: 20, textAlign: 'center', fontSize: 13, opacity: 0.72 }}>
                  No feedback campaigns yet
                </div>
              ) : null}

              {fbCampaigns.map((camp) => (
                <div
                  key={camp.id}
                  className="g"
                  style={{
                    padding: 14,
                    marginBottom: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    boxSizing: 'border-box'
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                    <b style={{ fontSize: 14, lineHeight: 1.35, minWidth: 0, wordBreak: 'break-word' }}>{camp.promptText}</b>
                    <span style={{ fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap', flexShrink: 0 }}>
                      {camp.totalResponses} / {camp.sentCount}
                    </span>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {camp.buttons.map((b, idx) => (
                      <div
                        key={idx}
                        style={{
                          padding: '5px 10px',
                          borderRadius: 10,
                          background: 'rgba(255,255,255,0.08)',
                          border: '1px solid rgba(255,255,255,0.1)',
                          fontSize: 12,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          whiteSpace: 'nowrap'
                        }}
                      >
                        <span>{b.label}</span>
                        <b>[{b.count}]</b>
                      </div>
                    ))}
                  </div>

                  {camp.responses.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8 }}>
                      {camp.responses.map((r) => (
                        <div
                          key={`${camp.id}-${r.userId}`}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 3,
                            fontSize: 12,
                            padding: '8px 10px',
                            borderRadius: 10,
                            background: 'rgba(255,255,255,0.04)'
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span>
                              <b>{r.userName}</b>
                              {r.username ? <span style={{ opacity: 0.65 }}> @{r.username}</span> : null}
                            </span>
                            <span style={{ opacity: 0.85, whiteSpace: 'nowrap' }}>{r.buttonLabel}</span>
                          </div>
                          {r.comment ? (
                            <div style={{ opacity: 0.9, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{r.comment}</div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null}
        </main>

        <button
          className={`fab${
            (cur === 1 && can('force_sub')) ||
            (cur === 4 && can('emoji')) ||
            (cur === 10 &&
              (aiSubSection === 'all_api' || aiSubSection === 'instructions') &&
              can('admins'))
              ? ' on'
              : ''
          }`}
          id="fab"
          aria-label={
            cur === 10 && aiSubSection === 'all_api'
              ? 'Add AI API'
              : cur === 10 && aiSubSection === 'instructions'
                ? 'Add AI Prompt'
                : 'Add'
          }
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
            {sheet?.type === 'add-ai-instruction' || sheet?.type === 'edit-ai-instruction' ? (
              <>
                <div className="sh-h">
                  <div
                    className="ic"
                    style={{ background: 'linear-gradient(140deg,var(--b),var(--a))' }}
                  >
                    <Icon name="bot" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <b style={{ display: 'block' }}>
                      {sheet.type === 'edit-ai-instruction' ? 'Edit AI Prompt' : 'Add AI Prompt'}
                    </b>
                    <small style={{ color: 'var(--t2)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
                      {aiRuleTextInput.length} / 2000 · Applies to Inbox &amp; /ai Agent
                    </small>
                  </div>
                </div>
                <span className="var-label">Optional Label / Title</span>
                <input
                  className="fld"
                  maxLength={80}
                  value={aiRuleLabelInput}
                  onChange={(e) => setAiRuleLabelInput(e.target.value)}
                  placeholder="e.g. Support Tone, Pricing Rule (optional)"
                />
                <span className="var-label">Prompt Text</span>
                <textarea
                  className="msg-ta"
                  maxLength={2000}
                  value={aiRuleTextInput}
                  onChange={(e) => setAiRuleTextInput(e.target.value)}
                  placeholder="Enter AI instruction or prompt text..."
                />
                <div
                  className="perm-all"
                  role="button"
                  tabIndex={0}
                  style={{ borderBottom: 'none', marginBottom: 10 }}
                  onClick={() => setAiRuleEnabledInput((prev) => !prev)}
                >
                  <b>Enabled</b>
                  <span className={`sw-pill${aiRuleEnabledInput ? ' on' : ''}`} />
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
                    onClick={handleSaveAiRule}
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
                      {sheet.type === 'edit-ai-provider' ? 'Edit AI API' : 'Add AI API'}
                    </b>
                    <small style={{ color: 'var(--t2)', fontSize: 12 }}>
                      Encrypted at rest · Failover by priority
                    </small>
                  </div>
                </div>
                <span className="var-label">Provider</span>
                <div className="ai-prov-kind-grid">
                  {(['xkiro', 'groq', 'gemini', 'openai', 'anthropic', 'xai'] as AiProviderKind[]).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      className={`ai-prov-kind-btn${provTypeInput === kind ? ' on' : ''}`}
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
                      {AI_PROVIDER_META[kind].badge}
                    </button>
                  ))}
                </div>
                <span className="var-label">
                  {provTypeInput === 'xkiro'
                    ? 'Model Preset (auto-failover across presets)'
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
                  placeholder={`Model name (or type custom, default: ${AI_PROVIDER_META[provTypeInput].defaultModel})`}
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
                <input
                  className="fld"
                  placeholder="Optional Base URL (leave blank for default)"
                  style={{ direction: 'ltr' }}
                  value={provBaseUrlInput}
                  onChange={(e) => setProvBaseUrlInput(e.target.value)}
                />
                <input
                  className="fld"
                  placeholder={`Display Label (e.g. ${AI_PROVIDER_META[provTypeInput].badge} Primary)`}
                  value={provLabelInput}
                  onChange={(e) => setProvLabelInput(e.target.value)}
                />
                <div
                  className="perm-all"
                  role="button"
                  tabIndex={0}
                  style={{ borderBottom: 'none', marginBottom: 10 }}
                  onClick={() => setProvEnabledInput((prev) => !prev)}
                >
                  <b>Enabled</b>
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
