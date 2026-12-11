import React, { useEffect, useMemo, useRef, useState } from 'react';

export type AdminPermissionKey = 'dashboard' | 'force_sub' | 'users' | 'emoji' | 'templates' | 'admins';

export interface AdminAccountItem {
  adminId: string;
  name: string;
  username: string;
  isSuper: boolean;
  permissions: Record<AdminPermissionKey, boolean>;
  createdAt?: string;
  updatedAt?: string;
}

export interface ForceSubItem {
  chat_id: string;
  username: string | null;
  title: string;
  invite_link: string | null;
}

export interface UserItem {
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

export interface BotEmojiItem {
  standard_emoji_key: string;
  standard_emoji: string;
  custom_emoji_id: string;
  fallback_emoji: string;
}

export interface TemplateVariable {
  token: string;
  label: string;
}

export interface MessageTemplateItem {
  key: string;
  label: string;
  category: string;
  text: string;
  defaultText: string;
  variables: TemplateVariable[];
  updatedAt: string;
}

export interface ButtonTemplateItem {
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

export interface AiInstructionItem {
  id: string;
  label?: string;
  text: string;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type AiProviderKind = 'xkiro' | 'gemini' | 'openai' | 'anthropic' | 'groq' | 'xai';

export interface SafeAiProviderItem {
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
  quotaCooldownUntil?: string;
  lastError?: string;
  lastErrorAt?: string | null;
  lastSuccessAt?: string;
  liveStatus?: 'online' | 'active' | 'error' | 'cooldown' | 'disabled';
}

export const GRADS = [
  'var(--b),var(--c)',
  'var(--a),var(--b)',
  'var(--d),var(--c)',
  'var(--c),var(--b)',
  'var(--a),var(--d)'
];

export const MEDALS = [
  'linear-gradient(140deg,#ffe08a,#e6a817)',
  'linear-gradient(140deg,#f1f5ff,#a9b6d4)',
  'linear-gradient(140deg,#f6c39a,#c27a3e)'
];

export const XKIRO_DEFAULT_MODELS = [
  'qwen/qwen3.8-omni-flash:free',
  'qwen/qwen3.8-max:free',
  'qwen/qwen3.7-flash:free',
  'qwen/qwen3.6-plus:free',
  'qwen/qwen3.5-omni-flash:free'
];

export const AI_PROVIDER_META: Record<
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
  groq: {
    name: 'Groq (Fast Inference)',
    badge: 'Groq',
    defaultModel: 'openai/gpt-oss-120b',
    models: [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant'
    ],
    color: 'linear-gradient(135deg,#f55036,#ff8f3f)'
  },
  xai: {
    name: 'xAI / Grok',
    badge: 'Grok',
    defaultModel: 'grok-3-mini-fast',
    models: ['grok-3-mini-fast', 'grok-3-latest', 'grok-2-latest'],
    color: 'linear-gradient(135deg,#6c5cff,#ff5f93)'
  }
};

// Strictly in-memory session token (never stored in localStorage/sessionStorage)
let inMemorySessionToken: string | null = null;

export function getInMemorySessionToken(): string | null {
  return inMemorySessionToken;
}

export function setInMemorySessionToken(token: string | null) {
  inMemorySessionToken = token;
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

export const nf = (n: number) => Number(n || 0).toLocaleString('en-US');

export function formatRuntimeShort(ms: number): string {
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

const EMOJI_SPLIT_RE =
  /((?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?)*))/gu;

export function normEmojiKey(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[\uFE0E\uFE0F\u200D]/g, '');
}

export function findMappingForEmoji(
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

export const Icon = React.memo(function Icon({
  name,
  className = 'i'
}: {
  name: string;
  className?: string;
}) {
  return (
    <svg className={className}>
      <use href={`#${name}`} />
    </svg>
  );
});

export const CustomEmojiMark = React.memo(function CustomEmojiMark({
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
      loading="lazy"
      decoding="async"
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
});

export const MappedEmoji = React.memo(function MappedEmoji({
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
});

export const MappedEmojiText = React.memo(function MappedEmojiText({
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
});

export const TelegramAvatar = React.memo(function TelegramAvatar({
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
          decoding="async"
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
});

export const RuntimeClock = React.memo(function RuntimeClock({
  startTime,
  active
}: {
  startTime: number;
  active: boolean;
}) {
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNowTick(Date.now());
    const id = setInterval(() => {
      if (!document.hidden) {
        setNowTick(Date.now());
      }
    }, 1000);
    return () => clearInterval(id);
  }, [active]);

  const label = formatRuntimeShort(nowTick - (startTime || nowTick));
  return <b style={{ fontSize: 24, lineHeight: 1.2 }}>{label}</b>;
});

export const ForceSubRowItem = React.memo(function ForceSubRowItem({
  item,
  index,
  removing,
  onRemove
}: {
  item: ForceSubItem;
  index: number;
  removing: boolean;
  onRemove: (chatId: string) => void;
}) {
  const displayTitle = item.title || item.username || item.chat_id;
  const displaySub = item.username || item.chat_id;
  return (
    <div className={`g row${removing ? ' out' : ''}`}>
      <div
        className="av"
        style={{ background: `linear-gradient(140deg,${GRADS[index % 5]})` }}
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
        onClick={() => onRemove(item.chat_id)}
      >
        <Icon name="trash" />
      </button>
    </div>
  );
});

export const UserRowItem = React.memo(function UserRowItem({
  user,
  origIdx,
  rankIdx,
  showMedal,
  onSelect
}: {
  user: UserItem;
  origIdx: number;
  rankIdx: number;
  showMedal: boolean;
  onSelect: (userId: number, gradIdx: number) => void;
}) {
  const avStyle = useMemo(
    () => ({ background: `linear-gradient(140deg,${GRADS[origIdx % 5]})` }),
    [origIdx]
  );
  return (
    <div
      className={`g row${user.banned ? ' ban' : ''}`}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(user.id, origIdx)}
    >
      <TelegramAvatar target={user.id} name={user.name} sizeClass="av" style={avStyle}>
        {showMedal && rankIdx < 3 ? (
          <span className="rk" style={{ background: MEDALS[rankIdx] }}>
            {rankIdx + 1}
          </span>
        ) : null}
      </TelegramAvatar>
      <div className="tx">
        <b>{user.name}</b>
        <small>{user.banned ? 'Banned' : user.username || 'No username'}</small>
      </div>
      <div className="use">
        <b>{nf(user.uses)}</b>
        <small>uses</small>
      </div>
    </div>
  );
});

export const EmojiRowItem = React.memo(function EmojiRowItem({
  item,
  onEdit,
  onDelete
}: {
  item: BotEmojiItem;
  onEdit: (item: BotEmojiItem) => void;
  onDelete: (key: string) => void;
}) {
  return (
    <div className="g row">
      <div className="em">{item.standard_emoji}</div>
      <span className="arr">
        <Icon name="chev" />
      </span>
      <div className="em" style={{ width: 'auto' }}>
        <CustomEmojiMark
          customEmojiId={item.custom_emoji_id}
          fallbackEmoji={item.fallback_emoji || item.standard_emoji}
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
          {item.custom_emoji_id}
        </small>
      </div>
      <button className="btn" aria-label="Edit" onClick={() => onEdit(item)}>
        <Icon name="edit" />
      </button>
      <button
        className="btn r"
        aria-label="Delete"
        onClick={() => onDelete(item.standard_emoji_key)}
      >
        <Icon name="trash" />
      </button>
    </div>
  );
});

export const MessageTemplateRowItem = React.memo(function MessageTemplateRowItem({
  item,
  index,
  emojiMap,
  onSelect
}: {
  item: MessageTemplateItem;
  index: number;
  emojiMap: Map<string, BotEmojiItem>;
  onSelect: (item: MessageTemplateItem) => void;
}) {
  const previewLine = useMemo(() => item.text.replace(/\n+/g, ' • '), [item.text]);
  const icStyle = useMemo(
    () => ({
      flex: 'none' as const,
      background: `linear-gradient(140deg,${GRADS[index % 5]})`
    }),
    [index]
  );
  return (
    <div
      className="g row"
      role="button"
      tabIndex={0}
      onClick={() => onSelect(item)}
    >
      <div className="ic" style={icStyle}>
        <Icon name="msg" />
      </div>
      <div className="tx">
        <b>{item.label}</b>
        <small
          style={{
            display: 'block',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          <MappedEmojiText text={previewLine} emojiMap={emojiMap} />
        </small>
      </div>
      <span className="arr">
        <Icon name="edit" />
      </span>
    </div>
  );
});

export const ButtonTemplateRowItem = React.memo(function ButtonTemplateRowItem({
  item,
  emojiMap,
  styleColor,
  styleLabel,
  onSelect
}: {
  item: ButtonTemplateItem;
  emojiMap: Map<string, BotEmojiItem>;
  styleColor: string;
  styleLabel: string;
  onSelect: (item: ButtonTemplateItem) => void;
}) {
  return (
    <div
      className="g row"
      role="button"
      tabIndex={0}
      onClick={() => onSelect(item)}
    >
      <div className="em">
        <MappedEmoji emoji={item.emoji} emojiMap={emojiMap} />
      </div>
      <div className="tx">
        <b>
          <MappedEmojiText text={item.label} emojiMap={emojiMap} />
        </b>
        <small style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span>{item.groupName}</span>
          <span>•</span>
          <span
            className="st-dot"
            style={{ background: styleColor, display: 'inline-block' }}
          />
          <span>{styleLabel}</span>
        </small>
      </div>
      <span className="arr">
        <Icon name="edit" />
      </span>
    </div>
  );
});

export const AdminAccountRowItem = React.memo(function AdminAccountRowItem({
  item,
  index,
  authenticated,
  selfAdminId,
  enabledCount,
  totalPermCount,
  onEdit,
  onDelete
}: {
  item: AdminAccountItem;
  index: number;
  authenticated: boolean;
  selfAdminId?: string;
  enabledCount: number;
  totalPermCount: number;
  onEdit: (item: AdminAccountItem) => void;
  onDelete: (adminId: string) => void;
}) {
  const numericTarget = /^\d{4,20}$/.test(item.adminId) ? Number(item.adminId) : 'bot';
  const avStyle = useMemo(
    () => ({ background: `linear-gradient(140deg,${GRADS[index % 5]})` }),
    [index]
  );
  return (
    <div className="g row">
      {authenticated && numericTarget !== 'bot' ? (
        <TelegramAvatar
          target={numericTarget}
          name={item.name}
          sizeClass="av"
          style={avStyle}
        />
      ) : (
        <div className="av" style={avStyle}>
          {(item.name[0] || 'A').toUpperCase()}
        </div>
      )}
      <div className="tx">
        <b>{item.name}</b>
        <small>
          {item.username ? `${item.username} • ` : ''}ID: {item.adminId} •{' '}
          {item.isSuper ? 'All permissions' : `${enabledCount}/${totalPermCount} permissions`}
        </small>
      </div>
      <button className="btn" aria-label="Edit" onClick={() => onEdit(item)}>
        <Icon name="edit" />
      </button>
      {!item.isSuper && item.adminId !== selfAdminId ? (
        <button
          className="btn r"
          aria-label="Delete"
          onClick={() => onDelete(item.adminId)}
        >
          <Icon name="trash" />
        </button>
      ) : null}
    </div>
  );
});

export const AiProviderRowItem = React.memo(function AiProviderRowItem({
  prov,
  index,
  totalCount,
  xkiroModelCount,
  aiSaving,
  onMove,
  onToggle,
  onEdit,
  onDelete
}: {
  prov: SafeAiProviderItem;
  index: number;
  totalCount: number;
  xkiroModelCount: number;
  aiSaving: boolean;
  onMove: (id: string, delta: -1 | 1) => void;
  onToggle: (item: SafeAiProviderItem) => void;
  onEdit: (item: SafeAiProviderItem) => void;
  onDelete: (id: string) => void;
}) {
  const meta = AI_PROVIDER_META[prov.provider] || AI_PROVIDER_META.xkiro;
  const hasKey = prov.hasCustomKey || prov.usesEnvFallback;
  const liveState =
    prov.liveStatus ||
    (!prov.enabled
      ? 'disabled'
      : prov.inCooldown
        ? 'cooldown'
        : prov.lastError || !hasKey
          ? 'error'
          : index === 0 && prov.lastSuccessAt
            ? 'online'
            : 'active');
  const isOnline = liveState === 'online';
  const statusText =
    liveState === 'disabled'
      ? 'Disabled'
      : liveState === 'cooldown'
        ? 'Cooldown'
        : liveState === 'error'
          ? hasKey
            ? 'Error'
            : 'No Key'
          : liveState === 'online'
            ? 'Online'
            : 'Active';
  const statusCls =
    liveState === 'online'
      ? 'online'
      : liveState === 'active'
        ? 'active'
        : liveState === 'cooldown'
          ? 'warn'
          : liveState === 'error'
            ? 'err'
            : 'disabled';
  const baseHost = prov.baseUrl
    ? prov.baseUrl.replace(/^https?:\/\//i, '').split('/')[0]
    : '';

  return (
    <div
      className={`ai-prov-item${!prov.enabled ? ' off' : ''}${isOnline ? ' primary' : ''}${liveState === 'error' ? ' err' : ''}`}
    >
      {totalCount > 1 ? (
        <div className="ai-prov-mv">
          <button
            type="button"
            className="ai-mv-btn"
            disabled={aiSaving || index === 0}
            aria-label="Move provider up"
            onClick={() => onMove(prov.id, -1)}
          >
            ▲
          </button>
          <button
            type="button"
            className="ai-mv-btn"
            disabled={aiSaving || index === totalCount - 1}
            aria-label="Move provider down"
            onClick={() => onMove(prov.id, 1)}
          >
            ▼
          </button>
        </div>
      ) : null}
      <div className="ai-prov-main">
        <div className="ai-prov-top">
          <span className="ai-prov-rank">#{index + 1}</span>
          <span className="ai-prov-kind" style={{ background: meta.color }}>
            {meta.badge}
          </span>
          <span className="ai-prov-name">{prov.label}</span>
          <span className={`ai-status-badge ${statusCls}`}>
            {isOnline ? <i className="ai-online-dot" aria-hidden="true" /> : null}
            {statusText}
          </span>
        </div>
        <div className="ai-prov-sub">
          <span>
            {prov.model || meta.defaultModel}
            {prov.provider === 'xkiro'
              ? ` +${Math.max(0, xkiroModelCount - 1)} fallback`
              : ''}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {prov.hasCustomKey
              ? prov.maskedKey || 'Saved Key'
              : prov.usesEnvFallback
                ? '.env key'
                : 'No key'}
          </span>
          {baseHost ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{baseHost}</span>
            </>
          ) : null}
        </div>
        {prov.lastError ? <div className="ai-prov-err">{prov.lastError}</div> : null}
      </div>
      <div className="ai-prov-ctrls">
        <button
          type="button"
          className="ai-rule-sw"
          disabled={aiSaving}
          aria-label={prov.enabled ? 'Disable provider' : 'Enable provider'}
          onClick={() => onToggle(prov)}
        >
          <span className={`sw-pill${prov.enabled ? ' on' : ''}`} />
        </button>
        <button
          type="button"
          className="btn"
          disabled={aiSaving}
          aria-label="Edit provider"
          onClick={() => onEdit(prov)}
        >
          <Icon name="edit" />
        </button>
        <button
          type="button"
          className="btn r"
          disabled={aiSaving}
          aria-label="Delete provider"
          onClick={() => onDelete(prov.id)}
        >
          <Icon name="trash" />
        </button>
      </div>
    </div>
  );
});

export const AiInstructionRowItem = React.memo(function AiInstructionRowItem({
  rule,
  index,
  aiSaving,
  onToggle,
  onEdit,
  onDelete
}: {
  rule: AiInstructionItem;
  index: number;
  aiSaving: boolean;
  onToggle: (item: AiInstructionItem) => void;
  onEdit: (item: AiInstructionItem) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className={`ai-rule${rule.enabled === false ? ' off' : ''}`}>
      <div className="ai-rule-main">
        <div className="ai-rule-meta">
          <span>#{String(index + 1).padStart(2, '0')}</span>
          <span aria-hidden="true">·</span>
          <span className="ai-rule-state">
            {rule.enabled === false ? 'Paused' : 'Active'}
          </span>
        </div>
        {rule.label ? <b className="ai-rule-title">{rule.label}</b> : null}
        <div className="ai-rule-text">{rule.text}</div>
      </div>
      <div className="ai-rule-ctrls">
        <button
          type="button"
          className="ai-rule-sw"
          disabled={aiSaving}
          aria-label={rule.enabled === false ? 'Enable prompt' : 'Pause prompt'}
          onClick={() => onToggle(rule)}
        >
          <span className={`sw-pill${rule.enabled !== false ? ' on' : ''}`} />
        </button>
        <button
          type="button"
          className="btn"
          disabled={aiSaving}
          aria-label="Edit prompt"
          onClick={() => onEdit(rule)}
        >
          <Icon name="edit" />
        </button>
        <button
          type="button"
          className="btn r"
          disabled={aiSaving}
          aria-label="Delete prompt"
          onClick={() => onDelete(rule.id)}
        >
          <Icon name="trash" />
        </button>
      </div>
    </div>
  );
});
