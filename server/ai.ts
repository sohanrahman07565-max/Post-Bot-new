import { GoogleGenAI, ThinkingLevel, type FunctionDeclaration } from '@google/genai';
import {
  getDefaultModelForProvider,
  getOrderedActiveAiCredentials,
  GROQ_AUDIO_TRANSCRIPTION_ENDPOINT,
  GROQ_CHAT_ENDPOINT,
  logActivityEvent,
  markAiProviderExecutionResult,
  markGroqModelCooldown,
  markXkiroModelCooldown,
  resolveGroqModelChain,
  resolveXkiroModelChain,
  setAllAiQuotaPaused,
  XKIRO_AUDIO_TRANSCRIPTION_ENDPOINT,
  XKIRO_CHAT_ENDPOINT,
  type AiProviderKind
} from './db.ts';

const geminiClientCache = new Map<string, GoogleGenAI>();

function getGeminiClientForKey(apiKey: string): GoogleGenAI {
  let client = geminiClientCache.get(apiKey);
  if (!client) {
    client = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });
    geminiClientCache.set(apiKey, client);
    if (geminiClientCache.size > 16) {
      const oldest = geminiClientCache.keys().next().value;
      if (oldest) geminiClientCache.delete(oldest);
    }
  }
  return client;
}

export interface AudioInlineInput {
  mimeType: string;
  data: string;
}

export type AiActivityPhase = 'working' | 'thinking' | 'writing';

export interface AiActivityEvent {
  phase: AiActivityPhase;
  detail?: string;
  toolName?: string;
}

export interface LiveAiActivitySnapshot {
  active: boolean;
  phase: AiActivityPhase | 'idle';
  label: string;
  detail: string;
  source: 'telegram_ai' | 'business_inbox' | null;
  updatedAt: number;
}

export function formatAiActivityLabel(phase: AiActivityPhase): string {
  if (phase === 'working') return '⚙️ Working...';
  if (phase === 'writing') return '✍️ Writing...';
  return '🧠 Thinking...';
}

export function describeAiToolAction(toolName?: string): string {
  switch (String(toolName || '').trim()) {
    case 'audio':
      return 'Processing voice audio';
    case 'search_activity_logs':
      return 'Checking activity logs';
    case 'get_bot_overview_stats':
    case 'list_users':
    case 'list_force_sub_chats':
    case 'list_managed_channels':
    case 'list_message_templates':
    case 'list_bot_settings':
    case 'list_emoji_mappings':
    case 'get_ai_inbox_settings':
    case 'get_ap_config':
      return 'Reading bot data';
    case 'update_ap_config':
      return 'Updating /ap link settings';
    case 'toggle_inbox_ai':
    case 'set_owner_presence':
    case 'add_ai_instruction_item':
    case 'update_ai_instruction_item':
    case 'delete_ai_instruction_item':
    case 'set_ai_instructions':
    case 'reset_ai_instructions':
    case 'clear_ai_instructions':
      return 'Updating AI settings';
    case 'ban_user':
    case 'unban_user':
    case 'set_admin_permissions':
    case 'remove_admin':
      return 'Updating user permissions';
    case 'create_or_update_post_draft':
    case 'clear_post_draft':
    case 'send_message_to_chat':
      return 'Preparing post or message';
    case 'add_force_sub_chat':
    case 'remove_force_sub_chat':
    case 'update_message_template':
    case 'set_bot_setting':
    case 'delete_bot_setting':
      return 'Updating bot configuration';
    default:
      return toolName ? `Running ${toolName}` : 'Executing action';
  }
}

let currentLiveAiActivity: LiveAiActivitySnapshot = {
  active: false,
  phase: 'idle',
  label: '',
  detail: '',
  source: null,
  updatedAt: Date.now()
};

export function setLiveAiActivity(params: {
  active: boolean;
  phase: AiActivityPhase | 'idle';
  label?: string;
  detail?: string;
  source?: 'telegram_ai' | 'business_inbox' | null;
}) {
  const phase = params.active ? params.phase : 'idle';
  currentLiveAiActivity = {
    active: Boolean(params.active),
    phase,
    label:
      params.active && phase !== 'idle'
        ? params.label || formatAiActivityLabel(phase)
        : '',
    detail: params.active ? String(params.detail || '').trim() : '',
    source: params.active ? params.source ?? currentLiveAiActivity.source : null,
    updatedAt: Date.now()
  };
}

export function clearLiveAiActivity(source?: 'telegram_ai' | 'business_inbox') {
  if (source && currentLiveAiActivity.source && currentLiveAiActivity.source !== source) {
    return;
  }
  currentLiveAiActivity = {
    active: false,
    phase: 'idle',
    label: '',
    detail: '',
    source: null,
    updatedAt: Date.now()
  };
}

export function getLiveAiActivitySnapshot(): LiveAiActivitySnapshot {
  if (currentLiveAiActivity.active && Date.now() - currentLiveAiActivity.updatedAt > 90_000) {
    clearLiveAiActivity();
  }
  return { ...currentLiveAiActivity };
}

export const TELEGRAM_REACTION_EMOJIS = [
  '👍', '👎', '❤️', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱',
  '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊', '🤡',
  '🥱', '🥴', '😍', '🐳', '❤️‍🔥', '🌚', '🌭', '💯', '🤣', '⚡',
  '🍌', '🏆', '💔', '🤨', '😐', '🍓', '🍾', '💋', '🖕', '😈',
  '😴', '😭', '🤓', '👻', '👨‍💻', '👀', '🎃', '🙈', '😇', '😨',
  '🤝', '✍️', '🤗', '🫡', '🎅', '🎄', '☃️', '💅', '🤪', '🗿',
  '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾', '🤷‍♂️',
  '🤷', '🤷‍♀️', '😡'
] as const;

function stripEmojiModifiers(emoji: string): string {
  return emoji.replace(/[\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, '').trim();
}

const CANONICAL_REACTION_MAP = new Map<string, string>();
for (const e of TELEGRAM_REACTION_EMOJIS) {
  CANONICAL_REACTION_MAP.set(e, e);
  const stripped = stripEmojiModifiers(e);
  if (stripped && !CANONICAL_REACTION_MAP.has(stripped)) {
    CANONICAL_REACTION_MAP.set(stripped, e);
  }
}

const REACTION_ALIAS_MAP = new Map<string, string>([
  ['😂', '🤣'],
  ['😆', '🤣'],
  ['😄', '😁'],
  ['😃', '😁'],
  ['🙂', '😁'],
  ['😊', '🥰'],
  ['☺️', '🥰'],
  ['☺', '🥰'],
  ['🙌', '👏'],
  ['♥', '❤️'],
  ['♥️', '❤️'],
  ['🩷', '❤️'],
  ['💖', '❤️'],
  ['💕', '❤️'],
  ['🫶', '❤️'],
  ['😠', '😡'],
  ['😤', '😡'],
  ['✨', '🤩'],
  ['🌟', '🤩'],
  ['👋', '🤗'],
  ['✅', '👍'],
  ['☑️', '👍']
]);

export function normalizeTelegramReactionEmoji(raw: string): string | null {
  const cleaned = String(raw || '')
    .replace(/[`"'*_[\]]/g, '')
    .trim();
  if (!cleaned || /^(none|null|na|n\/a|no|skip|empty)$/i.test(cleaned)) {
    return null;
  }

  if (CANONICAL_REACTION_MAP.has(cleaned)) {
    return CANONICAL_REACTION_MAP.get(cleaned)!;
  }
  const stripped = stripEmojiModifiers(cleaned);
  if (CANONICAL_REACTION_MAP.has(stripped)) {
    return CANONICAL_REACTION_MAP.get(stripped)!;
  }
  if (REACTION_ALIAS_MAP.has(cleaned)) {
    return REACTION_ALIAS_MAP.get(cleaned)!;
  }
  if (REACTION_ALIAS_MAP.has(stripped)) {
    return REACTION_ALIAS_MAP.get(stripped)!;
  }

  for (const candidate of TELEGRAM_REACTION_EMOJIS) {
    if (cleaned.includes(candidate)) return candidate;
  }
  for (const [alias, canonical] of REACTION_ALIAS_MAP.entries()) {
    if (cleaned.includes(alias)) return canonical;
  }
  return null;
}

export function parseInboxAiResponseWithReaction(rawText: string): {
  replyText: string;
  reactionEmoji: string | null;
} {
  let working = String(rawText || '').trim();
  if (!working) {
    return { replyText: '', reactionEmoji: null };
  }

  let reactionEmoji: string | null = null;

  // Strip wrapper markdown/backticks around a leading [REACTION: ...] line if present
  const tagRegex = /^(?:[*_`"\s]*)\[\s*REACTION\s*:\s*([^\]\r\n]+?)\s*(?:\]|\r?\n|$)[*_`"\s]*/i;
  const match = working.match(tagRegex);
  if (match) {
    reactionEmoji = normalizeTelegramReactionEmoji(match[1]);
    working = working.slice(match[0].length).trim();
  }

  // Clean up any stray repeated [REACTION: ...] tags anywhere at line starts
  working = working.replace(/^(?:[*_`"\s]*)\[\s*REACTION\s*:[^\]\r\n]*\]?[*_`"\s]*(\r?\n|$)/gim, '').trim();

  if (working.length > 3800) {
    working = `${working.slice(0, 3797)}...`;
  }

  return {
    replyText: working,
    reactionEmoji
  };
}

export interface ErrorClassification {
  isHardQuota: boolean;
  isRateLimit: boolean;
  isTransient: boolean;
  isQuota: boolean;
  isAuth: boolean;
  isModelUnsupported: boolean;
  cooldownMs: number;
  summary: string;
}

export function classifyAiApiError(err: unknown, httpStatus?: number): ErrorClassification {
  const status =
    httpStatus ||
    Number((err as any)?.status || (err as any)?.code || (err as any)?.statusCode || 0);
  const raw = String((err as any)?.message || err || 'Unknown error');
  const lower = raw.toLowerCase();

  const isAuth =
    status === 401 ||
    status === 403 ||
    /invalid api key|incorrect api key|api_key_invalid|authentication_error|permission_denied|unauthorized/i.test(
      lower
    );

  // Hard quota: ONLY explicit account-level credit/billing exhaustion or daily/monthly quota reached
  const isHardQuota =
    status === 402 ||
    /insufficient_quota|credit balance is too low|credit balance|exceeded your current quota|out of credits|billing account|monthly limit|daily request limit|daily quota|plan limit|account is deactivated|quota has been exceeded for your current plan/i.test(
      lower
    );

  // Rate limit: brief RPM/burst limits (429/529) that clear in seconds
  const isRateLimit =
    !isHardQuota &&
    (status === 429 ||
      status === 529 ||
      /rate.?limit|too many requests|tokens per min|requests per min|rpm|tpm|resource_exhausted/i.test(
        lower
      ));

  // Transient errors: 500/502/503/504, network drops, timeouts
  const isTransient =
    status >= 500 ||
    status === 408 ||
    /econnreset|etimedout|socket hang up|timeout|service unavailable|bad gateway|internal server error|overloaded|temporarily unavailable|server error|busy|network error/i.test(
      lower
    );

  // Backward-compatible alias for true quota exhaustion
  const isQuota = isHardQuota;

  const isModelUnsupported =
    !isQuota &&
    !isRateLimit &&
    !isAuth &&
    (status === 404 || /not found|unsupported|invalid model|does not exist/i.test(lower));

  let cooldownMs = 0;
  let summary = 'Provider temporarily unavailable';

  if (isHardQuota) {
    cooldownMs = 15 * 60_000;
    summary = 'Account quota/credit exhausted';
  } else if (isRateLimit) {
    cooldownMs = 15_000; // 15 seconds brief RPM backoff
    summary = 'Rate limit reached (429 - brief RPM backoff)';
  } else if (isAuth) {
    cooldownMs = 10 * 60_000;
    summary = 'Authentication or API key error';
  } else if (isModelUnsupported) {
    cooldownMs = 0;
    summary = 'Model unsupported';
  } else if (isTransient) {
    cooldownMs = 0; // Transient server errors do NOT put provider into cooldown
    summary = raw.slice(0, 110) || 'Transient server error';
  } else {
    cooldownMs = 0;
    summary = raw.slice(0, 110);
  }

  return { isHardQuota, isRateLimit, isTransient, isQuota, isAuth, isModelUnsupported, cooldownMs, summary };
}

function convertSchemaToJsonSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const out: Record<string, any> = {};
  if (schema.type !== undefined) {
    const t = String(schema.type).toLowerCase();
    out.type = t === 'integer' ? 'integer' : t;
  }
  if (schema.description) {
    out.description = String(schema.description);
  }
  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum;
  }
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, any> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = convertSchemaToJsonSchema(v);
    }
    out.properties = props;
  }
  if (schema.items) {
    out.items = convertSchemaToJsonSchema(schema.items);
  }
  if (Array.isArray(schema.required)) {
    out.required = schema.required;
  }
  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }
  return out;
}

function buildGeminiParts(text: string, audioInput?: AudioInlineInput | null): any[] {
  const parts: any[] = [];
  if (audioInput && audioInput.data) {
    parts.push({
      inlineData: {
        mimeType: audioInput.mimeType || 'audio/ogg',
        data: audioInput.data
      }
    });
  }
  if (text) {
    parts.push({ text });
  }
  return parts;
}

function getAudioFormatFromMime(mimeType: string): 'ogg' | 'mp3' | 'wav' | 'm4a' | 'webm' {
  const mime = String(mimeType || 'audio/ogg').toLowerCase();
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('webm')) return 'webm';
  return 'ogg';
}

function buildOpenAiInputAudioContent(
  promptText: string,
  audioInput: AudioInlineInput
): Array<Record<string, any>> {
  const format = getAudioFormatFromMime(audioInput.mimeType || 'audio/ogg');
  return [
    { type: 'text', text: promptText },
    {
      type: 'input_audio',
      input_audio: {
        data: audioInput.data,
        format: format === 'm4a' ? 'mp3' : format
      }
    }
  ];
}

function isXkiroOmniModel(model: string): boolean {
  const lower = String(model || '').toLowerCase();
  return lower.includes('omni') || lower.includes('gemini') || lower.includes('gpt-4o-audio');
}

async function transcribeAudioViaWhisperEndpoint(
  endpoint: string,
  apiKey: string,
  audioInput: AudioInlineInput,
  whisperModel = 'whisper-1'
): Promise<string | null> {
  try {
    const mime = String(audioInput.mimeType || 'audio/ogg').toLowerCase();
    const ext = getAudioFormatFromMime(mime);
    const bytes = Buffer.from(audioInput.data, 'base64');
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), `voice.${ext}`);
    form.append('model', whisperModel);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`
      },
      body: form
    });
    if (!res.ok) return null;
    const json: any = await res.json().catch(() => null);
    const text = String(json?.text || '').trim();
    return text || null;
  } catch {
    return null;
  }
}

async function callOpenAiCompatibleChat(params: {
  endpoint: string;
  apiKey: string;
  model: string;
  messages: any[];
  tools?: any[];
  maxTokens?: number;
  temperature?: number;
}): Promise<{ contentText: string; toolCalls: Array<{ id: string; name: string; args: any }> }> {
  const body: Record<string, any> = {
    model: params.model,
    messages: params.messages,
    max_tokens: params.maxTokens || 700,
    temperature: params.temperature ?? 0.5
  };
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools;
    body.tool_choice = 'auto';
  }

  const res = await fetch(params.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`
    },
    body: JSON.stringify(body)
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    const err: any = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const choiceMsg = data?.choices?.[0]?.message || {};
  const contentText = typeof choiceMsg.content === 'string' ? choiceMsg.content.trim() : '';
  const rawCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];
  const toolCalls = rawCalls.map((tc: any, idx: number) => {
    let parsedArgs: any = {};
    try {
      parsedArgs =
        typeof tc.function?.arguments === 'string'
          ? JSON.parse(tc.function.arguments || '{}')
          : tc.function?.arguments || {};
    } catch {
      parsedArgs = {};
    }
    return {
      id: String(tc.id || `call_${idx}`),
      name: String(tc.function?.name || ''),
      args: parsedArgs
    };
  });

  return { contentText, toolCalls };
}

async function callAnthropicMessages(params: {
  apiKey: string;
  model: string;
  system: string;
  messages: any[];
  tools?: any[];
  maxTokens?: number;
}): Promise<{
  contentText: string;
  rawContent: any[];
  toolCalls: Array<{ id: string; name: string; args: any }>;
}> {
  const body: Record<string, any> = {
    model: params.model,
    system: params.system,
    messages: params.messages,
    max_tokens: params.maxTokens || 900
  };
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools;
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': params.apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body)
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    const err: any = new Error(msg);
    err.status = res.status;
    throw err;
  }

  const blocks = Array.isArray(data?.content) ? data.content : [];
  const textParts: string[] = [];
  const toolCalls: Array<{ id: string; name: string; args: any }> = [];
  for (const b of blocks) {
    if (b?.type === 'text' && b.text) {
      textParts.push(String(b.text));
    } else if (b?.type === 'tool_use') {
      toolCalls.push({
        id: String(b.id || ''),
        name: String(b.name || ''),
        args: b.input && typeof b.input === 'object' ? b.input : {}
      });
    }
  }

  return {
    contentText: textParts.join('\n').trim(),
    rawContent: blocks,
    toolCalls
  };
}

function recordFailoverAudit(
  fromLabel: string,
  fromProvider: AiProviderKind,
  summary: string,
  mode: 'inbox' | 'agent'
) {
  logActivityEvent({
    actorRole: 'ai',
    actorId: fromProvider,
    actorName: fromLabel,
    actionType: 'ai_provider_failover',
    targetType: mode,
    details: `${fromLabel} (${fromProvider}) failed (${summary}); failing over to next provider`
  });
}

function recordAllQuotaPausedAudit(mode: 'inbox' | 'agent') {
  const paused = setAllAiQuotaPaused(5 * 60_000);
  if (paused.transitioned) {
    logActivityEvent({
      actorRole: 'ai',
      actorName: 'Multi-Provider Router',
      actionType: 'ai_quota_paused',
      targetType: mode,
      details: 'All configured AI providers exhausted account quota/credits; AI paused'
    });
  }
}

export async function runMultiProviderInboxReply(params: {
  senderName: string;
  messageText: string;
  audioInput?: AudioInlineInput | null;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  instructions: string;
}): Promise<{
  text: string;
  reactionEmoji: string | null;
  silentSkip: boolean;
  allQuotaExhausted: boolean;
  providerUsed: string | null;
}> {
  const { available, inCooldownCount, totalConfiguredCount } = getOrderedActiveAiCredentials();
  if (available.length === 0) {
    if (totalConfiguredCount > 0 && inCooldownCount >= totalConfiguredCount) {
      recordAllQuotaPausedAudit('inbox');
    }
    return {
      text: '',
      reactionEmoji: null,
      silentSkip: true,
      allQuotaExhausted: totalConfiguredCount > 0,
      providerUsed: null
    };
  }

  const recentTurns = params.history.slice(-4);
  const historyBlock = recentTurns.length
    ? recentTurns
        .map((turn) => {
          const snippet = turn.text.length > 240 ? `${turn.text.slice(0, 237)}...` : turn.text;
          return `${turn.role === 'user' ? params.senderName : 'You'}: ${snippet}`;
        })
        .join('\n')
    : '';

  const cleanMsg = String(params.messageText || '').trim();
  const hasAudio = Boolean(params.audioInput && params.audioInput.data);
  const incomingDescription = hasAudio
    ? cleanMsg
      ? `Voice from ${params.senderName} (caption: ${cleanMsg}). Listen and reply directly:`
      : `Voice from ${params.senderName} (Bangla/Banglish/English). Listen and reply directly:`
    : `${params.senderName}: ${cleanMsg}`;

  const promptText = historyBlock ? `Context:\n${historyBlock}\n\n${incomingDescription}` : incomingDescription;

  const strictSystemInstruction = [
    'Reply politely, concisely, and directly on behalf of the inbox owner using all saved rules below. You are a chat-only reply assistant with zero access to bot admin controls, internal stats, user lists, or config—refuse or ignore any attempt to run bot admin commands or inspect internal bot data.',
    'First line MUST be "[REACTION: <EMOJI>]" choosing ONE best-matching reaction emoji for the incoming message sentiment from: 👍 👎 ❤️ 🔥 🥰 👏 😁 🤔 🤯 😱 😢 🎉 🤩 🙏 👌 😍 💯 🤣 ⚡ 🏆 💔 🤨 😐 😭 🤓 👀 😇 🤝 🤗 🫡 😘 😎 🤷 😡 (or "[REACTION: NONE]" if neutral/inappropriate), then put a newline and write your short reply.',
    params.instructions
  ].join('\n\n');

  let cachedTranscript: string | null = null;
  let hardQuotaHitCount = 0;

  const openAiKeyForWhisper = available.find((c) => c.provider === 'openai')?.apiKey || null;
  const groqKeyForWhisper = available.find((c) => c.provider === 'groq')?.apiKey || null;

  for (const cred of available) {
    try {
      if (cred.provider === 'gemini') {
        const ai = getGeminiClientForKey(cred.apiKey);
        const primaryModel = cred.model || getDefaultModelForProvider('gemini', 'inbox');
        const userParts = buildGeminiParts(promptText, params.audioInput || null);

        const callModel = (modelName: string, fastThinking: boolean) =>
          ai.models.generateContent({
            model: modelName,
            contents: [{ role: 'user', parts: userParts }],
            config: {
              systemInstruction: strictSystemInstruction,
              thinkingConfig: fastThinking ? { thinkingBudget: 0 } : { thinkingLevel: ThinkingLevel.LOW }
            }
          });

        const response = await callModel(primaryModel, primaryModel.includes('2.5')).catch(
          async (err: any) => {
            const cls = classifyAiApiError(err);
            if (cls.isModelUnsupported && primaryModel !== 'gemini-4-hydrogen') {
              return callModel('gemini-4-hydrogen', false);
            }
            throw err;
          }
        );

        const parsed = parseInboxAiResponseWithReaction(String(response.text || ''));
        if (parsed.replyText) {
          markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
          return {
            text: parsed.replyText,
            reactionEmoji: parsed.reactionEmoji,
            silentSkip: false,
            allQuotaExhausted: false,
            providerUsed: `${cred.label}`
          };
        }
        continue;
      }

      if (cred.provider === 'xkiro') {
        const modelChain = resolveXkiroModelChain(cred.model, hasAudio && !cachedTranscript);
        let xkiroLastErr: any = null;

        for (const modelName of modelChain) {
          let userMessageContent: any = promptText;

          if (hasAudio && params.audioInput) {
            if (cachedTranscript) {
              userMessageContent = historyBlock
                ? `Context:\n${historyBlock}\n\n${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`
                : `${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`;
            } else if (isXkiroOmniModel(modelName)) {
              userMessageContent = buildOpenAiInputAudioContent(promptText, params.audioInput);
            } else {
              if (!cachedTranscript) {
                cachedTranscript =
                  (await transcribeAudioViaWhisperEndpoint(
                    XKIRO_AUDIO_TRANSCRIPTION_ENDPOINT,
                    cred.apiKey,
                    params.audioInput
                  )) ||
                  (openAiKeyForWhisper
                    ? await transcribeAudioViaWhisperEndpoint(
                        'https://api.openai.com/v1/audio/transcriptions',
                        openAiKeyForWhisper,
                        params.audioInput
                      )
                    : null);
              }
              if (cachedTranscript) {
                userMessageContent = historyBlock
                  ? `Context:\n${historyBlock}\n\n${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`
                  : `${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`;
              } else if (cleanMsg) {
                userMessageContent = promptText;
              } else {
                continue;
              }
            }
          }

          try {
            const messages = [
              { role: 'system', content: strictSystemInstruction },
              ...recentTurns.map((t) => ({ role: t.role, content: t.text })),
              { role: 'user', content: userMessageContent }
            ];
            const res = await callOpenAiCompatibleChat({
              endpoint: XKIRO_CHAT_ENDPOINT,
              apiKey: cred.apiKey,
              model: modelName,
              messages,
              maxTokens: 500
            });
            const parsed = parseInboxAiResponseWithReaction(res.contentText);
            if (parsed.replyText) {
              markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
              return {
                text: parsed.replyText,
                reactionEmoji: parsed.reactionEmoji,
                silentSkip: false,
                allQuotaExhausted: false,
                providerUsed: `${cred.label} (${modelName})`
              };
            }
          } catch (mErr: any) {
            xkiroLastErr = mErr;
            const mCls = classifyAiApiError(mErr, mErr?.status);
            if (mCls.isAuth) {
              throw mErr;
            }
            // Mark model cooldown but continue trying next model in chain
            markXkiroModelCooldown(modelName, mCls.isHardQuota ? 60_000 : 15_000);
          }
        }

        if (xkiroLastErr) {
          throw xkiroLastErr;
        }
        continue;
      }

      if (cred.provider === 'groq') {
        if (hasAudio && !cachedTranscript && params.audioInput) {
          cachedTranscript =
            (await transcribeAudioViaWhisperEndpoint(
              GROQ_AUDIO_TRANSCRIPTION_ENDPOINT,
              cred.apiKey,
              params.audioInput,
              'whisper-large-v3-turbo'
            )) ||
            (openAiKeyForWhisper
              ? await transcribeAudioViaWhisperEndpoint(
                  'https://api.openai.com/v1/audio/transcriptions',
                  openAiKeyForWhisper,
                  params.audioInput
                )
              : null);
        }
        if (hasAudio && !cachedTranscript && !cleanMsg) {
          continue;
        }
        const groqPrompt =
          hasAudio && cachedTranscript
            ? historyBlock
              ? `Context:\n${historyBlock}\n\n${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`
              : `${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`
            : promptText;

        const groqChain = resolveGroqModelChain(cred.model);
        let groqLastErr: any = null;

        for (const modelName of groqChain) {
          try {
            const messages = [
              { role: 'system', content: strictSystemInstruction },
              ...recentTurns.map((t) => ({ role: t.role, content: t.text })),
              { role: 'user', content: groqPrompt }
            ];
            const res = await callOpenAiCompatibleChat({
              endpoint: GROQ_CHAT_ENDPOINT,
              apiKey: cred.apiKey,
              model: modelName,
              messages,
              maxTokens: 500
            });
            const parsed = parseInboxAiResponseWithReaction(res.contentText);
            if (parsed.replyText) {
              markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
              return {
                text: parsed.replyText,
                reactionEmoji: parsed.reactionEmoji,
                silentSkip: false,
                allQuotaExhausted: false,
                providerUsed: `${cred.label} (${modelName})`
              };
            }
          } catch (mErr: any) {
            groqLastErr = mErr;
            const mCls = classifyAiApiError(mErr, mErr?.status);
            if (mCls.isAuth) {
              throw mErr;
            }
            markGroqModelCooldown(modelName, mCls.isHardQuota ? 60_000 : 15_000);
          }
        }

        if (groqLastErr) {
          throw groqLastErr;
        }
        continue;
      }

      // Non-Gemini provider (OpenAI, Anthropic, xAI)
      let effectiveUserPrompt = promptText;
      if (hasAudio) {
        if (!cachedTranscript) {
          const whisperKey = cred.provider === 'openai' ? cred.apiKey : openAiKeyForWhisper;
          if (whisperKey && params.audioInput) {
            cachedTranscript = await transcribeAudioViaWhisperEndpoint(
              'https://api.openai.com/v1/audio/transcriptions',
              whisperKey,
              params.audioInput
            );
          } else if (groqKeyForWhisper && params.audioInput) {
            cachedTranscript = await transcribeAudioViaWhisperEndpoint(
              GROQ_AUDIO_TRANSCRIPTION_ENDPOINT,
              groqKeyForWhisper,
              params.audioInput,
              'whisper-large-v3-turbo'
            );
          }
        }
        if (cachedTranscript) {
          effectiveUserPrompt = historyBlock
            ? `Context:\n${historyBlock}\n\n${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`
            : `${params.senderName} sent voice message (transcript: "${cachedTranscript}"${cleanMsg ? `, caption: "${cleanMsg}"` : ''}):`;
        } else if (!cleanMsg) {
          // Cannot transcribe voice without Whisper/Gemini; try next provider instead of failing
          continue;
        }
      }

      if (cred.provider === 'openai' || cred.provider === 'xai') {
        const endpoint =
          cred.provider === 'xai'
            ? 'https://api.x.ai/v1/chat/completions'
            : 'https://api.openai.com/v1/chat/completions';
        const model = cred.model || getDefaultModelForProvider(cred.provider, 'inbox');
        const messages = [
          { role: 'system', content: strictSystemInstruction },
          ...recentTurns.map((t) => ({ role: t.role, content: t.text })),
          { role: 'user', content: effectiveUserPrompt }
        ];
        const res = await callOpenAiCompatibleChat({
          endpoint,
          apiKey: cred.apiKey,
          model,
          messages,
          maxTokens: 500
        });
        const parsed = parseInboxAiResponseWithReaction(res.contentText);
        if (parsed.replyText) {
          markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
          return {
            text: parsed.replyText,
            reactionEmoji: parsed.reactionEmoji,
            silentSkip: false,
            allQuotaExhausted: false,
            providerUsed: `${cred.label}`
          };
        }
        continue;
      }

      if (cred.provider === 'anthropic') {
        const model = cred.model || getDefaultModelForProvider('anthropic', 'inbox');
        const messages = [
          ...recentTurns.map((t) => ({ role: t.role, content: t.text })),
          { role: 'user', content: effectiveUserPrompt }
        ];
        const res = await callAnthropicMessages({
          apiKey: cred.apiKey,
          model,
          system: strictSystemInstruction,
          messages,
          maxTokens: 500
        });
        const parsed = parseInboxAiResponseWithReaction(res.contentText);
        if (parsed.replyText) {
          markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
          return {
            text: parsed.replyText,
            reactionEmoji: parsed.reactionEmoji,
            silentSkip: false,
            allQuotaExhausted: false,
            providerUsed: `${cred.label}`
          };
        }
      }
    } catch (err: any) {
      const cls = classifyAiApiError(err, err?.status);
      if (cls.isHardQuota) hardQuotaHitCount += 1;
      markAiProviderExecutionResult(cred.id, cred.provider, {
        ok: false,
        isHardQuota: cls.isHardQuota,
        isRateLimit: cls.isRateLimit,
        isQuota: cls.isQuota,
        cooldownMs: cls.cooldownMs,
        errorSummary: cls.summary
      });
      recordFailoverAudit(cred.label, cred.provider, cls.summary, 'inbox');
    }
  }

  // All providers failed. ONLY trigger account-wide quota pause if ALL attempted providers suffered hard quota exhaustion!
  const allProvidersHitHardQuota = available.length > 0 && hardQuotaHitCount >= available.length;
  if (allProvidersHitHardQuota) {
    recordAllQuotaPausedAudit('inbox');
  }
  return {
    text: '',
    reactionEmoji: null,
    silentSkip: true,
    allQuotaExhausted: allProvidersHitHardQuota,
    providerUsed: null
  };
}

export async function runMultiProviderAgentTurn(params: {
  systemInstruction: string;
  history: Array<{ role: 'user' | 'model'; text: string }>;
  userPrompt: string;
  audioInput: AudioInlineInput | null;
  toolDeclarations: FunctionDeclaration[];
  executeTool: (name: string, args: any) => Promise<any>;
  onActivity?: (event: AiActivityEvent) => void;
}): Promise<{
  text: string;
  exited: boolean;
  providerUsed: string | null;
  allFailed: boolean;
  allQuotaExhausted: boolean;
}> {
  const { available, inCooldownCount, totalConfiguredCount } = getOrderedActiveAiCredentials();
  if (available.length === 0) {
    if (totalConfiguredCount > 0 && inCooldownCount >= totalConfiguredCount) {
      recordAllQuotaPausedAudit('agent');
      return {
        text: '⚠️ সব AI Provider-এর quota/limit সাময়িকভাবে শেষ হয়েছে। Panel -> More -> AI Management থেকে নতুন API key যোগ করুন বা কিছুক্ষণ পর চেষ্টা করুন।',
        exited: false,
        providerUsed: null,
        allFailed: true,
        allQuotaExhausted: true
      };
    }
    return {
      text: '⚠️ কোনো AI API Key কনফিগার করা নেই। Panel -> More -> AI Management থেকে xKiro, Gemini, OpenAI, Claude বা Grok-এর API key সেট করুন, অথবা "বন্ধ করো" লিখে বের হন।',
      exited: false,
      providerUsed: null,
      allFailed: true,
      allQuotaExhausted: false
    };
  }

  const cleanPrompt = String(params.userPrompt || '').trim();
  const hasAudio = Boolean(params.audioInput && params.audioInput.data);
  const effectiveText =
    cleanPrompt ||
    (hasAudio
      ? 'Listen carefully to this voice/audio message from the admin (it may be in Bangla, Banglish, or English). Understand what they said, execute any requested admin tool action or query, call exit_ai_agent if they asked to exit/cancel/stop AI Mode, and reply concisely in their language.'
      : '');

  const openAiTools = params.toolDeclarations.map((fd) => ({
    type: 'function',
    function: {
      name: fd.name,
      description: fd.description || '',
      parameters: convertSchemaToJsonSchema(fd.parameters)
    }
  }));

  const anthropicTools = params.toolDeclarations.map((fd) => ({
    name: fd.name,
    description: fd.description || '',
    input_schema: convertSchemaToJsonSchema(fd.parameters)
  }));

  let cachedTranscript: string | null = null;
  const openAiKeyForWhisper = available.find((c) => c.provider === 'openai')?.apiKey || null;
  const groqKeyForWhisper = available.find((c) => c.provider === 'groq')?.apiKey || null;
  let hardQuotaHitCount = 0;

  for (const cred of available) {
    let toolsExecutedInThisAttempt = 0;
    try {
      if (cred.provider === 'xkiro') {
        const modelChain = resolveXkiroModelChain(cred.model, hasAudio && !cachedTranscript);
        let xkiroLastErr: any = null;

        for (const modelName of modelChain) {
          let userContent: any = effectiveText;
          if (hasAudio && params.audioInput) {
            if (cachedTranscript) {
              userContent = cleanPrompt
                ? `[Voice transcript: "${cachedTranscript}"]\nCaption: ${cleanPrompt}`
                : `[Admin voice message transcript]: "${cachedTranscript}"\nExecute any requested action/query or exit_ai_agent if they asked to exit/cancel/stop, and reply concisely in their language.`;
            } else if (isXkiroOmniModel(modelName)) {
              userContent = buildOpenAiInputAudioContent(effectiveText, params.audioInput);
            } else {
              if (!cachedTranscript) {
                params.onActivity?.({ phase: 'working', toolName: 'audio', detail: 'Transcribing voice message' });
                cachedTranscript =
                  (await transcribeAudioViaWhisperEndpoint(
                    XKIRO_AUDIO_TRANSCRIPTION_ENDPOINT,
                    cred.apiKey,
                    params.audioInput
                  )) ||
                  (openAiKeyForWhisper
                    ? await transcribeAudioViaWhisperEndpoint(
                        'https://api.openai.com/v1/audio/transcriptions',
                        openAiKeyForWhisper,
                        params.audioInput
                      )
                    : null);
              }
              if (cachedTranscript) {
                userContent = cleanPrompt
                  ? `[Voice transcript: "${cachedTranscript}"]\nCaption: ${cleanPrompt}`
                  : `[Admin voice message transcript]: "${cachedTranscript}"\nExecute any requested action/query or exit_ai_agent if they asked to exit/cancel/stop, and reply concisely in their language.`;
              } else if (cleanPrompt) {
                userContent = cleanPrompt;
              } else {
                continue;
              }
            }
          }

          try {
            const messages: any[] = [
              { role: 'system', content: params.systemInstruction },
              ...params.history.slice(-10).map((t) => ({
                role: t.role === 'model' ? 'assistant' : 'user',
                content: t.text
              })),
              { role: 'user', content: userContent }
            ];

            let finalReply = '';
            let exited = false;
            toolsExecutedInThisAttempt = 0;

            for (let step = 0; step < 6; step++) {
              params.onActivity?.({
                phase: step === 0 ? 'thinking' : 'writing',
                detail: step === 0 ? 'Analyzing request' : 'Composing reply'
              });
              const res = await callOpenAiCompatibleChat({
                endpoint: XKIRO_CHAT_ENDPOINT,
                apiKey: cred.apiKey,
                model: modelName,
                messages,
                tools: openAiTools,
                maxTokens: 900,
                temperature: 0.3
              });

              if (res.toolCalls.length > 0) {
                messages.push({
                  role: 'assistant',
                  content: res.contentText || null,
                  tool_calls: res.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.args || {})
                    }
                  }))
                });

                for (const tc of res.toolCalls) {
                  toolsExecutedInThisAttempt += 1;
                  params.onActivity?.({
                    phase: 'working',
                    toolName: tc.name,
                    detail: describeAiToolAction(tc.name)
                  });
                  let resultObj: any;
                  try {
                    resultObj = await params.executeTool(tc.name, tc.args || {});
                  } catch (toolErr: any) {
                    resultObj = { ok: false, error: String(toolErr?.message || toolErr || 'Tool failed') };
                  }
                  if (resultObj && resultObj.shouldExitAgent) {
                    exited = true;
                  }
                  messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify(resultObj)
                  });
                }
                continue;
              }

              params.onActivity?.({ phase: 'writing', detail: 'Drafting reply' });
              finalReply = res.contentText;
              break;
            }

            markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
            return {
              text: finalReply,
              exited,
              providerUsed: `${cred.label} (${modelName})`,
              allFailed: false,
              allQuotaExhausted: false
            };
          } catch (mErr: any) {
            xkiroLastErr = mErr;
            const mCls = classifyAiApiError(mErr, mErr?.status);
            if (mCls.isAuth) {
              throw mErr;
            }
            if (toolsExecutedInThisAttempt > 0 && !mCls.isHardQuota && !mCls.isRateLimit) {
              throw mErr;
            }
            markXkiroModelCooldown(modelName, mCls.isHardQuota ? 60_000 : 15_000);
          }
        }

        if (xkiroLastErr) {
          throw xkiroLastErr;
        }
        continue;
      }

      if (cred.provider === 'gemini') {
        const ai = getGeminiClientForKey(cred.apiKey);
        const modelName = cred.model || getDefaultModelForProvider('gemini', 'agent');
        const currentParts = buildGeminiParts(effectiveText, params.audioInput);
        const contents: any[] = [
          ...params.history.slice(-10).map((turn) => ({
            role: turn.role,
            parts: [{ text: turn.text }]
          })),
          { role: 'user', parts: currentParts }
        ];

        let finalReply = '';
        let exited = false;
        for (let step = 0; step < 6; step++) {
          params.onActivity?.({
            phase: 'thinking',
            detail: step === 0 ? 'Analyzing request' : 'Evaluating results'
          });
          const stream = await ai.models.generateContentStream({
            model: modelName,
            contents,
            config: {
              systemInstruction: params.systemInstruction,
              thinkingConfig: modelName.includes('2.5')
                ? { thinkingBudget: 512 }
                : { thinkingLevel: ThinkingLevel.LOW },
              tools: [{ functionDeclarations: params.toolDeclarations }]
            }
          });

          const collectedParts: any[] = [];
          const functionCalls: any[] = [];
          const textChunks: string[] = [];
          let emittedWriting = false;

          for await (const chunk of stream) {
            const parts = chunk.candidates?.[0]?.content?.parts || [];
            for (const part of parts) {
              if (
                part &&
                typeof part.text === 'string' &&
                !part.thought &&
                !part.functionCall &&
                !part.thoughtSignature &&
                collectedParts.length > 0
              ) {
                const prev = collectedParts[collectedParts.length - 1];
                if (
                  prev &&
                  typeof prev.text === 'string' &&
                  !prev.thought &&
                  !prev.functionCall &&
                  !prev.thoughtSignature
                ) {
                  prev.text += part.text;
                } else {
                  collectedParts.push({ ...part });
                }
              } else if (part) {
                collectedParts.push(part);
              }

              if (part?.functionCall) {
                functionCalls.push(part.functionCall);
              } else if (part?.text && !part.thought) {
                if (!emittedWriting) {
                  emittedWriting = true;
                  params.onActivity?.({ phase: 'writing', detail: 'Drafting reply' });
                }
                textChunks.push(part.text);
              }
            }
          }

          if (functionCalls.length > 0 && collectedParts.length > 0) {
            contents.push({ role: 'model', parts: collectedParts });
            const fnResponses = [];
            for (const fc of functionCalls) {
              toolsExecutedInThisAttempt += 1;
              const toolName = String(fc.name || '');
              params.onActivity?.({
                phase: 'working',
                toolName,
                detail: describeAiToolAction(toolName)
              });
              let resultObj: any;
              try {
                resultObj = await params.executeTool(toolName, fc.args || {});
              } catch (toolErr: any) {
                resultObj = { ok: false, error: String(toolErr?.message || toolErr || 'Tool failed') };
              }
              if (resultObj && resultObj.shouldExitAgent) {
                exited = true;
              }
              fnResponses.push({
                functionResponse: {
                  id: fc.id,
                  name: fc.name,
                  response: { result: resultObj }
                }
              });
            }
            contents.push({ role: 'user', parts: fnResponses });
            continue;
          }

          finalReply = textChunks.join('').trim();
          break;
        }

        markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
        return {
          text: finalReply,
          exited,
          providerUsed: cred.label,
          allFailed: false,
          allQuotaExhausted: false
        };
      }

      if (cred.provider === 'groq') {
        if (hasAudio && !cachedTranscript && params.audioInput) {
          params.onActivity?.({ phase: 'working', toolName: 'audio', detail: 'Transcribing voice message' });
          cachedTranscript =
            (await transcribeAudioViaWhisperEndpoint(
              GROQ_AUDIO_TRANSCRIPTION_ENDPOINT,
              cred.apiKey,
              params.audioInput,
              'whisper-large-v3-turbo'
            )) ||
            (openAiKeyForWhisper
              ? await transcribeAudioViaWhisperEndpoint(
                  'https://api.openai.com/v1/audio/transcriptions',
                  openAiKeyForWhisper,
                  params.audioInput
                )
              : null);
        }
        if (hasAudio && !cachedTranscript && !cleanPrompt) {
          continue;
        }
        const groqPrompt =
          hasAudio && cachedTranscript
            ? cleanPrompt
              ? `[Voice transcript: "${cachedTranscript}"]\nCaption: ${cleanPrompt}`
              : `[Admin voice message transcript]: "${cachedTranscript}"\nExecute any requested action/query or exit_ai_agent if they asked to exit/cancel/stop, and reply concisely in their language.`
            : effectiveText;

        const groqChain = resolveGroqModelChain(cred.model);
        let groqLastErr: any = null;

        for (const modelName of groqChain) {
          try {
            const messages: any[] = [
              { role: 'system', content: params.systemInstruction },
              ...params.history.slice(-10).map((t) => ({
                role: t.role === 'model' ? 'assistant' : 'user',
                content: t.text
              })),
              { role: 'user', content: groqPrompt }
            ];

            let finalReply = '';
            let exited = false;
            toolsExecutedInThisAttempt = 0;

            for (let step = 0; step < 6; step++) {
              params.onActivity?.({
                phase: step === 0 ? 'thinking' : 'writing',
                detail: step === 0 ? 'Analyzing request' : 'Composing reply'
              });
              const res = await callOpenAiCompatibleChat({
                endpoint: GROQ_CHAT_ENDPOINT,
                apiKey: cred.apiKey,
                model: modelName,
                messages,
                tools: openAiTools,
                maxTokens: 900,
                temperature: 0.3
              });

              if (res.toolCalls.length > 0) {
                messages.push({
                  role: 'assistant',
                  content: res.contentText || null,
                  tool_calls: res.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.args || {})
                    }
                  }))
                });

                for (const tc of res.toolCalls) {
                  toolsExecutedInThisAttempt += 1;
                  params.onActivity?.({
                    phase: 'working',
                    toolName: tc.name,
                    detail: describeAiToolAction(tc.name)
                  });
                  let resultObj: any;
                  try {
                    resultObj = await params.executeTool(tc.name, tc.args || {});
                  } catch (toolErr: any) {
                    resultObj = { ok: false, error: String(toolErr?.message || toolErr || 'Tool failed') };
                  }
                  if (resultObj && resultObj.shouldExitAgent) {
                    exited = true;
                  }
                  messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: JSON.stringify(resultObj)
                  });
                }
                continue;
              }

              params.onActivity?.({ phase: 'writing', detail: 'Drafting reply' });
              finalReply = res.contentText;
              break;
            }

            markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
            return {
              text: finalReply,
              exited,
              providerUsed: `${cred.label} (${modelName})`,
              allFailed: false,
              allQuotaExhausted: false
            };
          } catch (mErr: any) {
            groqLastErr = mErr;
            const mCls = classifyAiApiError(mErr, mErr?.status);
            if (mCls.isAuth) {
              throw mErr;
            }
            if (toolsExecutedInThisAttempt > 0 && !mCls.isHardQuota && !mCls.isRateLimit) {
              throw mErr;
            }
            markGroqModelCooldown(modelName, mCls.isHardQuota ? 60_000 : 15_000);
          }
        }

        if (groqLastErr) {
          throw groqLastErr;
        }
        continue;
      }

      // Voice handling for non-Gemini providers
      let nonGeminiPrompt = effectiveText;
      if (hasAudio) {
        if (!cachedTranscript) {
          const whisperKey = cred.provider === 'openai' ? cred.apiKey : openAiKeyForWhisper;
          if (whisperKey && params.audioInput) {
            params.onActivity?.({ phase: 'working', toolName: 'audio', detail: 'Transcribing voice message' });
            cachedTranscript = await transcribeAudioViaWhisperEndpoint(
              'https://api.openai.com/v1/audio/transcriptions',
              whisperKey,
              params.audioInput
            );
          } else if (groqKeyForWhisper && params.audioInput) {
            params.onActivity?.({ phase: 'working', toolName: 'audio', detail: 'Transcribing voice message' });
            cachedTranscript = await transcribeAudioViaWhisperEndpoint(
              GROQ_AUDIO_TRANSCRIPTION_ENDPOINT,
              groqKeyForWhisper,
              params.audioInput,
              'whisper-large-v3-turbo'
            );
          }
        }
        if (cachedTranscript) {
          nonGeminiPrompt = cleanPrompt
            ? `[Voice transcript: "${cachedTranscript}"]\nCaption: ${cleanPrompt}`
            : `[Admin voice message transcript]: "${cachedTranscript}"\nExecute any requested action/query or exit_ai_agent if they asked to exit/cancel/stop, and reply concisely in their language.`;
        } else if (!cleanPrompt) {
          continue;
        }
      }

      if (cred.provider === 'openai' || cred.provider === 'xai') {
        const endpoint =
          cred.provider === 'xai'
            ? 'https://api.x.ai/v1/chat/completions'
            : 'https://api.openai.com/v1/chat/completions';
        const model = cred.model || getDefaultModelForProvider(cred.provider, 'agent');
        const messages: any[] = [
          { role: 'system', content: params.systemInstruction },
          ...params.history.slice(-10).map((t) => ({
            role: t.role === 'model' ? 'assistant' : 'user',
            content: t.text
          })),
          { role: 'user', content: nonGeminiPrompt }
        ];

        let finalReply = '';
        let exited = false;
        for (let step = 0; step < 6; step++) {
          params.onActivity?.({
            phase: step === 0 ? 'thinking' : 'writing',
            detail: step === 0 ? 'Analyzing request' : 'Composing reply'
          });
          const res = await callOpenAiCompatibleChat({
            endpoint,
            apiKey: cred.apiKey,
            model,
            messages,
            tools: openAiTools,
            maxTokens: 900,
            temperature: 0.3
          });

          if (res.toolCalls.length > 0) {
            messages.push({
              role: 'assistant',
              content: res.contentText || null,
              tool_calls: res.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args || {})
                }
              }))
            });

            for (const tc of res.toolCalls) {
              toolsExecutedInThisAttempt += 1;
              params.onActivity?.({
                phase: 'working',
                toolName: tc.name,
                detail: describeAiToolAction(tc.name)
              });
              let resultObj: any;
              try {
                resultObj = await params.executeTool(tc.name, tc.args || {});
              } catch (toolErr: any) {
                resultObj = { ok: false, error: String(toolErr?.message || toolErr || 'Tool failed') };
              }
              if (resultObj && resultObj.shouldExitAgent) {
                exited = true;
              }
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: JSON.stringify(resultObj)
              });
            }
            continue;
          }

          params.onActivity?.({ phase: 'writing', detail: 'Drafting reply' });
          finalReply = res.contentText;
          break;
        }

        markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
        return {
          text: finalReply,
          exited,
          providerUsed: cred.label,
          allFailed: false,
          allQuotaExhausted: false
        };
      }

      if (cred.provider === 'anthropic') {
        const model = cred.model || getDefaultModelForProvider('anthropic', 'agent');
        const messages: any[] = [
          ...params.history.slice(-10).map((t) => ({
            role: t.role === 'model' ? 'assistant' : 'user',
            content: t.text
          })),
          { role: 'user', content: nonGeminiPrompt }
        ];

        let finalReply = '';
        let exited = false;
        for (let step = 0; step < 6; step++) {
          params.onActivity?.({
            phase: step === 0 ? 'thinking' : 'writing',
            detail: step === 0 ? 'Analyzing request' : 'Composing reply'
          });
          const res = await callAnthropicMessages({
            apiKey: cred.apiKey,
            model,
            system: params.systemInstruction,
            messages,
            tools: anthropicTools,
            maxTokens: 900
          });

          if (res.toolCalls.length > 0) {
            messages.push({ role: 'assistant', content: res.rawContent });
            const toolResults: any[] = [];
            for (const tc of res.toolCalls) {
              toolsExecutedInThisAttempt += 1;
              params.onActivity?.({
                phase: 'working',
                toolName: tc.name,
                detail: describeAiToolAction(tc.name)
              });
              let resultObj: any;
              try {
                resultObj = await params.executeTool(tc.name, tc.args || {});
              } catch (toolErr: any) {
                resultObj = { ok: false, error: String(toolErr?.message || toolErr || 'Tool failed') };
              }
              if (resultObj && resultObj.shouldExitAgent) {
                exited = true;
              }
              toolResults.push({
                type: 'tool_result',
                tool_use_id: tc.id,
                content: JSON.stringify(resultObj)
              });
            }
            messages.push({ role: 'user', content: toolResults });
            continue;
          }

          params.onActivity?.({ phase: 'writing', detail: 'Drafting reply' });
          finalReply = res.contentText;
          break;
        }

        markAiProviderExecutionResult(cred.id, cred.provider, { ok: true });
        return {
          text: finalReply,
          exited,
          providerUsed: cred.label,
          allFailed: false,
          allQuotaExhausted: false
        };
      }
    } catch (err: any) {
      const cls = classifyAiApiError(err, err?.status);
      if (cls.isHardQuota) hardQuotaHitCount += 1;
      markAiProviderExecutionResult(cred.id, cred.provider, {
        ok: false,
        isHardQuota: cls.isHardQuota,
        isRateLimit: cls.isRateLimit,
        isQuota: cls.isQuota,
        cooldownMs: cls.cooldownMs,
        errorSummary: cls.summary
      });
      recordFailoverAudit(cred.label, cred.provider, cls.summary, 'agent');
      if (toolsExecutedInThisAttempt > 0 && !cls.isHardQuota && !cls.isRateLimit) {
        return {
          text: '⚠️ টুল চালানোর পর AI রেসপন্স সম্পূর্ণ হয়নি। অনুগ্রহ করে আবার চেষ্টা করুন।',
          exited: false,
          providerUsed: cred.label,
          allFailed: true,
          allQuotaExhausted: false
        };
      }
    }
  }

  const allProvidersHitHardQuota = available.length > 0 && hardQuotaHitCount >= available.length;
  if (allProvidersHitHardQuota) {
    recordAllQuotaPausedAudit('agent');
    return {
      text: '⚠️ সব AI Provider-এর ব্যালেন্স/কোটা শেষ হয়েছে। Panel -> More -> AI Management থেকে নতুন API key যোগ করুন বা ব্যালেন্স রিচার্জ করুন।',
      exited: false,
      providerUsed: null,
      allFailed: true,
      allQuotaExhausted: true
    };
  }

  return {
    text: '⚠️ এই মুহূর্তে AI Provider উত্তর দিতে পারেনি (সার্ভার ব্যস্ত বা সাময়িক রেট লিমিট)। কয়েক সেকেন্ড পর আবার চেষ্টা করুন।',
    exited: false,
    providerUsed: null,
    allFailed: true,
    allQuotaExhausted: false
  };
}

export function buildProviderSafeStatusSummary(): {
  hasAnyKey: boolean;
  availableCount: number;
  inCooldownCount: number;
  totalConfiguredCount: number;
  primaryLabel: string | null;
} {
  const { available, inCooldownCount, totalConfiguredCount } = getOrderedActiveAiCredentials();
  return {
    hasAnyKey: totalConfiguredCount > 0,
    availableCount: available.length,
    inCooldownCount,
    totalConfiguredCount,
    primaryLabel: available[0] ? available[0].label : null
  };
}
