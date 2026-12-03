import fs from 'node:fs';
import path from 'node:path';
import { Telegraf, Input } from 'telegraf';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { Transform } from 'node:stream';
import { createRequire } from 'node:module';
import {
  db,
  BOT_START_TIME,
  DB_PATH,
  isEnvAdmin,
  getDefaultCategory,
  normKey,
  exactPostMapIndex,
  exactVaultIndex,
  allCandidatePool,
  candidateLookupCache,
  botEmojiMemoryMap,
  invalidateEmojiCache,
  rebuildEmojiMemoryCache,
  ensureEmojiCacheReady,
  getForceSubChats,
  parseTelegramLinkOrId,
  isUserBanned,
  incrementUserUses,
  type EmojiCandidate
} from './db.ts';
import {
  formatMessageTemplate,
  getButtonTemplate,
  getButtonCombinedText
} from './templates.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
const execFileAsync = promisify(execFile);

const MATH_BOLD_UPPER_START = 0x1d5d4;
const MATH_BOLD_LOWER_START = 0x1d5ee;
const MATH_BOLD_DIGIT_START = 0x1d7ec;

function charToDarkBold(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCodePoint(MATH_BOLD_UPPER_START + (code - 0x41));
  }
  if (code >= 0x61 && code <= 0x7a) {
    return String.fromCodePoint(MATH_BOLD_LOWER_START + (code - 0x61));
  }
  if (code >= 0x30 && code <= 0x39) {
    return String.fromCodePoint(MATH_BOLD_DIGIT_START + (code - 0x30));
  }
  return ch;
}

function charFromDarkBold(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  if (code >= MATH_BOLD_UPPER_START && code < MATH_BOLD_UPPER_START + 26) {
    return String.fromCodePoint(0x41 + (code - MATH_BOLD_UPPER_START));
  }
  if (code >= MATH_BOLD_LOWER_START && code < MATH_BOLD_LOWER_START + 26) {
    return String.fromCodePoint(0x61 + (code - MATH_BOLD_LOWER_START));
  }
  if (code >= MATH_BOLD_DIGIT_START && code < MATH_BOLD_DIGIT_START + 10) {
    return String.fromCodePoint(0x30 + (code - MATH_BOLD_DIGIT_START));
  }
  return ch;
}

function toDarkBold(input: unknown): string {
  const str = String(input || '');
  if (!str) return '';
  let out = '';
  for (const ch of str) {
    out += charToDarkBold(ch);
  }
  return out;
}

function fromDarkBold(input: unknown): string {
  const str = String(input || '');
  if (!str) return '';
  let out = '';
  for (const ch of str) {
    out += charFromDarkBold(ch);
  }
  return out;
}

function formatUptime(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

let botMeCache: any = null;
let activeBotInstance: Telegraf | null = null;
let botRunningFlag = false;

export function getBotInstance(): Telegraf | null {
  return activeBotInstance;
}

export function isBotRunning(): boolean {
  return botRunningFlag;
}

async function getBotMeFast(ctx: any) {
  if (botMeCache) return botMeCache;
  botMeCache = await ctx.telegram.getMe();
  return botMeCache;
}

function withTimeout<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function runInBackground(fn: () => unknown): void {
  setImmediate(() => {
    Promise.resolve().then(fn).catch(() => {});
  });
}

function getUserDisplayName(from: any): string {
  if (!from) return 'User';
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return full || from.username || 'User';
}

function recordBotUser(from: any): void {
  if (!from || !from.id) return;
  const uid = Number(from.id);
  const name = getUserDisplayName(from);
  const username = from.username ? `@${String(from.username).replace(/^@/, '')}` : null;
  runInBackground(() => {
    db.prepare(`
      INSERT INTO bot_users (user_id, name, username, last_seen)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        name = excluded.name,
        username = excluded.username,
        last_seen = datetime('now')
    `).run(uid, name, username);
  });
}

const EMOJI_SEQUENCE_REGEX =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?)*)/gu;

const KEYWORD_EMOJI_GROUPS = [
  { emoji: '🔥', keys: ['fire', 'hot', 'trending', 'viral', 'lit', 'blaze', 'flame', 'hype', 'crazy', 'insane', 'wild', 'হট', 'ট্রেন্ডিং', 'ভাইরাল', 'আগুন', 'জমে গেছে', 'ধামাকা'] },
  { emoji: '🚀', keys: ['launch', 'release', 'rocket', 'boost', 'fast', 'speed', 'turbo', 'upgrade', 'start', 'begin', 'growth', 'scale', 'লঞ্চ', 'রিলিজ', 'স্পিড', 'দ্রুত', 'শুরু', 'উন্নতি', 'রকেট'] },
  { emoji: '🆕', keys: ['new', 'latest', 'fresh', 'modern', 'just in', 'arrived', 'নতুন', 'সর্বশেষ', 'এখনই এসেছে', 'লেটেস্ট', 'আপডেট'] },
  { emoji: '⚡', keys: ['instant', 'quick', 'flash', 'power', 'electric', 'lightning', 'rapid', 'তাৎক্ষণিক', 'ঝটপট', 'বিদ্যুৎ', 'পাওয়ার', 'ফাস্ট'] },
  { emoji: '🎁', keys: ['gift', 'bonus', 'reward', 'giveaway', 'prize', 'surprise', 'present', 'loot', 'বোনাস', 'গিফট', 'উপহার', 'পুরস্কার', 'গিভওয়ে', 'সারপ্রাইজ', 'লুট'] },
  { emoji: '🆓', keys: ['free', 'no cost', 'zero', 'complimentary', 'ফ্রি', 'বিনামূল্যে', 'খরচ ছাড়া', 'একদম ফ্রি'] },
  { emoji: '💰', keys: ['money', 'cash', 'earn', 'income', 'profit', 'rich', 'dollar', 'taka', 'bdt', 'usd', 'salary', 'payout', 'টাকা', 'অর্থ', 'আয়', 'লাভ', 'ইনকাম', 'বেতন', 'ক্যাশ', 'পয়সা'] },
  { emoji: '💎', keys: ['vip', 'premium', 'diamond', 'pro', 'exclusive', 'gold', 'platinum', 'royal', 'elite', 'প্রিমিয়াম', 'ভিআইপি', 'ডায়মন্ড', 'প্রো', 'এক্সক্লুসিভ', 'গোল্ড', 'রয়্যাল'] },
  { emoji: '🎉', keys: ['congrats', 'congratulations', 'celebrate', 'party', 'festival', 'happy', 'eid', 'anniversary', 'birthday', 'অভিনন্দন', 'উৎসব', 'পার্টি', 'ঈদ', 'জন্মদিন', 'আনন্দ', 'শুভেচ্ছা'] },
  { emoji: '⚠️', keys: ['warning', 'alert', 'caution', 'danger', 'risk', 'careful', 'notice', 'important', 'সতর্ক', 'সতর্কতা', 'বিপদ', 'ঝুঁকি', 'জরুরি', 'খেয়াল'] },
  { emoji: '🚨', keys: ['emergency', 'urgent', 'breaking', 'alarm', 'busted', 'leak', 'জরুরি', 'ব্রেকিং', 'অ্যালার্ম', 'লিক'] },
  { emoji: '❌', keys: ['no', 'not', 'wrong', 'false', 'error', 'fail', 'failed', 'ban', 'banned', 'block', 'blocked', 'stop', 'cancel', 'না', 'ভুল', 'ব্যর্থ', 'ব্যান', 'ব্লক', 'বন্ধ', 'ক্যানসেল', 'বাতিল'] },
  { emoji: '✅', keys: ['yes', 'ok', 'okay', 'done', 'success', 'successful', 'verified', 'approved', 'confirm', 'confirmed', 'active', 'working', 'হ্যাঁ', 'ঠিক আছে', 'সম্পন্ন', 'সফল', 'ভেরিফায়েড', 'নিশ্চিত', 'এক্টিভ', 'কাজ করছে'] },
  { emoji: '🔗', keys: ['link', 'url', 'website', 'site', 'web', 'domain', 'portal', 'লিংক', 'ওয়েবসাইট', 'সাইট', 'ডোমেইন', 'ইউআরএল'] },
  { emoji: '📥', keys: ['download', 'install', 'apk', 'file', 'zip', 'setup', 'get', 'ডাউনলোড', 'ইনস্টল', 'এপিকে', 'ফাইল', 'জীপ'] },
  { emoji: '📤', keys: ['upload', 'share', 'send', 'post', 'publish', 'forward', 'আপলোড', 'শেয়ার', 'পাঠান', 'পোস্ট', 'পাবলিশ', 'ফরওয়ার্ড'] },
  { emoji: '🔐', keys: ['password', 'pass', 'key', 'token', 'secret', 'private', 'secure', 'security', 'lock', 'locked', 'auth', 'login', 'পাসওয়ার্ড', 'কী', 'টোকেন', 'সিক্রেট', 'প্রাইভেট', 'নিরাপদ', 'লক', 'লগইন'] },
  { emoji: '🔓', keys: ['unlock', 'unlocked', 'open', 'access', 'public', 'আনলক', 'খোলা', 'এক্সেস', 'পাবলিক'] },
  { emoji: '🤖', keys: ['bot', 'ai', 'artificial', 'robot', 'auto', 'automation', 'script', 'tool', 'tools', 'বট', 'এআই', 'রোবট', 'অটো', 'স্ক্রিপ্ট', 'টুল', 'টুলস'] },
  { emoji: '📱', keys: ['mobile', 'phone', 'android', 'ios', 'iphone', 'app', 'apps', 'device', 'termux', 'মোবাইল', 'ফোন', 'অ্যান্ড্রয়েড', 'আইফোন', 'অ্যাপ', 'ডিভাইস', 'টার্মাক্স'] },
  { emoji: '💻', keys: ['pc', 'computer', 'laptop', 'windows', 'linux', 'code', 'coding', 'developer', 'programming', 'server', 'vps', 'পিসি', 'কম্পিউটার', 'ল্যাপটপ', 'কোড', 'কোডিং', 'ডেভেলপার', 'সার্ভার'] },
  { emoji: '🎮', keys: ['game', 'gaming', 'gamer', 'pubg', 'freefire', 'ff', 'bgmi', 'match', 'tournament', 'skin', 'গেম', 'গেমিং', 'গেমার', 'ফ্রিফায়ার', 'পাবজি', 'টুর্নামেন্ট', 'স্কিন'] },
  { emoji: '🎬', keys: ['movie', 'film', 'video', 'series', 'drama', 'anime', 'episode', 'watch', 'stream', 'hd', '4k', 'মুভি', 'ফিল্ম', 'ভিডিও', 'সিরিজ', 'নাটক', 'এনিমে', 'এপিসোড', 'দেখুন'] },
  { emoji: '🎵', keys: ['music', 'song', 'audio', 'sound', 'mp3', 'beat', 'dj', 'voice', 'গান', 'মিউজিক', 'অডিও', 'সাউন্ড', 'ভয়েস'] },
  { emoji: '📸', keys: ['photo', 'pic', 'picture', 'image', 'camera', 'selfie', 'gallery', 'wallpaper', 'ছবি', 'পিক', 'ইমেজ', 'ক্যামেরা', 'সেলফি', 'ওয়ালপেপার'] },
  { emoji: '📢', keys: ['channel', 'announce', 'announcement', 'news', 'info', 'information', 'broadcast', 'চ্যানেল', 'ঘোষণা', 'খবর', 'তথ্য', 'নোটিশ'] },
  { emoji: '👥', keys: ['group', 'community', 'member', 'members', 'team', 'friends', 'users', 'গ্রুপ', 'কমিউনিটি', 'মেম্বার', 'টিম', 'বন্ধু', 'ইউজার'] },
  { emoji: '👤', keys: ['account', 'profile', 'user', 'id', 'me', 'my', 'owner', 'admin', 'অ্যাকাউন্ট', 'প্রোফাইল', 'ইউজার', 'আইডি', 'আমি', 'অ্যাডমিন'] },
  { emoji: '🛒', keys: ['shop', 'store', 'buy', 'order', 'cart', 'sale', 'discount', 'offer', 'price', 'deal', 'শপ', 'স্টোর', 'কিনুন', 'অর্ডার', 'সেল', 'ডিসকাউন্ট', 'অফার', 'দাম', 'ডিল'] },
  { emoji: '💳', keys: ['payment', 'pay', 'bkash', 'nagad', 'rocket', 'card', 'wallet', 'bank', 'deposit', 'withdraw', 'পেমেন্ট', 'বিকাশ', 'নগদ', 'রকেট', 'কার্ড', 'ওয়ালেট', 'ব্যাংক', 'ডিপোজিট', 'উইথড্র'] },
  { emoji: '⏰', keys: ['time', 'timer', 'clock', 'schedule', 'soon', 'today', 'tomorrow', 'night', 'morning', 'limit', 'expire', 'সময়', 'টাইমার', 'শিগগিরই', 'আজ', 'আগামীকাল', 'রাত', 'সকাল', 'মেয়াদ'] },
  { emoji: '📍', keys: ['location', 'address', 'map', 'place', 'area', 'bd', 'bangladesh', 'india', 'লোকেশন', 'ঠিকানা', 'ম্যাপ', 'স্থান', 'এলাকা', 'বাংলাদেশ', 'ইন্ডিয়া'] },
  { emoji: '💡', keys: ['idea', 'tip', 'tips', 'trick', 'tricks', 'hack', 'guide', 'help', 'learn', 'tutorial', 'আইডিয়া', 'টিপস', 'ট্রিক', 'গাইড', 'হেল্প', 'সাহায্য', 'শিখুন', 'টিউটোরিয়াল'] },
  { emoji: '❤️', keys: ['love', 'like', 'heart', 'care', 'sweet', 'cute', 'dear', 'miss', 'ভালোবাসা', 'লাভ', 'হার্ট', 'পছন্দ', 'মিষ্টি', 'কিউট', 'প্রিয়', 'মিস'] },
  { emoji: '😂', keys: ['lol', 'haha', 'funny', 'joke', 'comedy', 'meme', 'memes', 'roast', 'হাহা', 'ফানি', 'জোকস', 'কৌতুক', 'মিম', 'মিমস', 'রোস্ট'] },
  { emoji: '😢', keys: ['sad', 'cry', 'crying', 'pain', 'hurt', 'sorry', 'miss', 'alone', 'broken', 'কান্না', 'কষ্ট', 'দুঃখ', 'সরি', 'একা', 'ভাঙা'] },
  { emoji: '🌟', keys: ['star', 'best', 'top', 'super', 'awesome', 'amazing', 'great', 'legend', 'king', 'queen', 'স্টার', 'সেরা', 'টপ', 'সুপার', 'অসাধারণ', 'কিং', 'কুইন'] },
  { emoji: '📌', keys: ['note', 'pin', 'pinned', 'mark', 'remember', 'point', 'নোট', 'পিন', 'মনে রাখুন', 'পয়েন্ট'] },
  { emoji: '📊', keys: ['stats', 'stat', 'data', 'report', 'chart', 'analytics', 'count', 'total', 'list', 'হিসাব', 'ডাটা', 'রিপোর্ট', 'লিস্ট', 'মোট'] },
  { emoji: '🦠', keys: ['virus', 'malware', 'bug', 'hacked', 'trojan', 'spyware', 'ভাইরাস', 'ম্যালওয়্যার', 'বাগ', 'হ্যাক'] }
];

const KEYWORD_TO_EMOJI_MAP = new Map<string, string>();
const SORTED_KEYWORDS: string[] = [];

for (const grp of KEYWORD_EMOJI_GROUPS) {
  for (const rawK of grp.keys) {
    const k = String(rawK || '').toLowerCase().trim();
    if (!k) continue;
    if (!KEYWORD_TO_EMOJI_MAP.has(k)) {
      KEYWORD_TO_EMOJI_MAP.set(k, grp.emoji);
      SORTED_KEYWORDS.push(k);
    }
  }
}
SORTED_KEYWORDS.sort((a, b) => b.length - a.length);

function injectSmartKeywordEmojis(text: string, existingEntities: any[] = []): string {
  const input = String(text || '');
  if (!input.trim()) return input;

  const hasCustomEmoji =
    Array.isArray(existingEntities) && existingEntities.some((e) => e && e.type === 'custom_emoji');
  const hasAnyStandardEmoji = EMOJI_SEQUENCE_REGEX.test(input);
  EMOJI_SEQUENCE_REGEX.lastIndex = 0;

  if (hasCustomEmoji || hasAnyStandardEmoji) {
    return input;
  }

  const lines = input.split('\n');
  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    const lowerLine = trimmed.toLowerCase();
    let matchedEmoji: string | null = null;

    for (const kw of SORTED_KEYWORDS) {
      const em = KEYWORD_TO_EMOJI_MAP.get(kw);
      if (!em) continue;

      const isAsciiWord = /^[a-z0-9_]+$/.test(kw);
      let hit = false;
      if (isAsciiWord) {
        const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, 'i');
        hit = re.test(lowerLine);
      } else {
        hit = lowerLine.includes(kw);
      }

      if (hit) {
        matchedEmoji = em;
        break;
      }
    }

    if (!matchedEmoji) return line;
    return `${line} ${matchedEmoji}`;
  });

  return outLines.join('\n');
}

function normalizeButtonCompareKey(str: unknown): string {
  return fromDarkBold(String(str || ''))
    .replace(/[\uFE0E\uFE0F\u200D]/g, '')
    .replace(EMOJI_SEQUENCE_REGEX, '')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const SIMILARITY_GROUPS = [
  ['🔥', '⚡', '💥', '🌟', '⭐', '✨', '💫', '☀️', '🌞', '🔆'],
  ['❤️', '💖', '💕', '💗', '💓', '💞', '💘', '💝', '♥️', '😍', '🥰', '😘', '🫶', '🌹', '🥀'],
  ['🎉', '🎊', '🥳', '🎈', '🎁', '🏆', '🥇', '👑', '💎', '🥂'],
  ['🚀', '✈️', '🛸', '🏎️', '⚡', '💨', '🌈', '🌍', '🌎', '🌏'],
  ['✅', '☑️', '✔️', '🟢', '💚', '👍', '👌', '💯', '🎯', '📌'],
  ['⚠️', '🚨', '❗', '‼️', '🔴', '🛑', '⛔', '❌', '💢', '📣'],
  ['💰', '💵', '💸', '🤑', '💳', '🏦', '📈', '💹', '🪙', '💎'],
  ['😂', '🤣', '😄', '😁', '😆', '😹', '🙃', '😜', '🤪', '😎'],
  ['😢', '😭', '😔', '😞', '🥺', '💔', '😿', '🌧️', '⛈️', '😓', '💦', '💧'],
  ['📚', '📖', '📝', '✏️', '📌', '📍', '💡', '🧠', '🔍', '📊', '🖼', '🖼️'],
  ['🎵', '🎶', '🎧', '🎤', '🎸', '🎹', '🔥', '✨', '💜', '🖤'],
  ['🍔', '🍕', '☕', '🍰', '🍓', '🍎', '🍉', '🍫', '🥤', '🍽️']
];

const SIMILARITY_LOOKUP = new Map<string, Set<string>>();
for (const grp of SIMILARITY_GROUPS) {
  const normGrp = grp.map((item) => normKey(item));
  for (const k of normGrp) {
    let bucket = SIMILARITY_LOOKUP.get(k);
    if (!bucket) {
      bucket = new Set();
      SIMILARITY_LOOKUP.set(k, bucket);
    }
    for (const member of normGrp) {
      bucket.add(member);
    }
  }
}

function getSimilarityGroupSet(emoji: string): Set<string> {
  return SIMILARITY_LOOKUP.get(normKey(emoji)) || new Set();
}

function findOrdinaryEmojiSpans(text: string, existingEntities: any[] = []) {
  const covered = existingEntities
    .filter((e) => e.type === 'custom_emoji')
    .map((e) => ({ start: e.offset, end: e.offset + e.length }));

  const isCovered = (start: number, end: number) =>
    covered.some((c) => Math.max(c.start, start) < Math.min(c.end, end));

  const spans: Array<{ start: number; end: number; emoji: string }> = [];
  EMOJI_SEQUENCE_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMOJI_SEQUENCE_REGEX.exec(text)) !== null) {
    const emoji = m[0];
    const start = m.index;
    const end = start + emoji.length;
    if (!isCovered(start, end)) spans.push({ start, end, emoji });
  }
  return spans;
}

function getMatchedCandidatesForStandardEmoji(standardEmoji: string): EmojiCandidate[] {
  ensureEmojiCacheReady();

  const norm = normKey(standardEmoji);
  if (candidateLookupCache.has(norm)) {
    return candidateLookupCache.get(norm) || [];
  }

  const matched: EmojiCandidate[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: EmojiCandidate | undefined) => {
    if (!item || !item.custom_emoji_id) return;
    if (seen.has(item.custom_emoji_id)) return;
    seen.add(item.custom_emoji_id);
    matched.push(item);
  };

  const directPost = exactPostMapIndex.get(norm);
  if (directPost) {
    for (const item of directPost) pushUnique(item);
  }

  const directVault = exactVaultIndex.get(norm);
  if (directVault) {
    for (const item of directVault) pushUnique(item);
  }

  const similarSet = getSimilarityGroupSet(standardEmoji);
  if (similarSet.size > 0) {
    for (const simKey of similarSet) {
      if (simKey === norm) continue;
      const simPost = exactPostMapIndex.get(simKey);
      if (simPost) {
        for (let i = 0; i < simPost.length && matched.length < 25; i++) {
          pushUnique(simPost[i]);
        }
      }
      const simVault = exactVaultIndex.get(simKey);
      if (simVault) {
        for (let i = 0; i < simVault.length && matched.length < 25; i++) {
          pushUnique(simVault[i]);
        }
      }
      if (matched.length >= 25) break;
    }
  }

  if (matched.length === 0 && allCandidatePool.length > 0) {
    let hash = 0;
    for (let i = 0; i < norm.length; i++) {
      hash = (hash * 31 + (norm.codePointAt(i) ?? 0)) >>> 0;
    }
    const poolLen = allCandidatePool.length;
    const stride = Math.max(1, Math.floor(poolLen / 16));
    const startIdx = hash % poolLen;
    for (let k = 0; k < 16 && matched.length < 16; k++) {
      pushUnique(allCandidatePool[(startIdx + k * stride) % poolLen]);
    }
  }

  candidateLookupCache.set(norm, matched);
  return matched;
}

function getBotManualMapping(standardEmoji: string) {
  ensureEmojiCacheReady();
  const key = normKey(standardEmoji);
  if (!key) return null;
  return botEmojiMemoryMap.get(key) || null;
}

function getBotManualMappingByKey(key: string) {
  if (!key) return null;
  return (
    db
      .prepare(
        `SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji FROM bot_emoji_mappings WHERE standard_emoji_key = ?`
      )
      .get(String(key)) || null
  );
}

function sanitizeButtonStyle(styleVal: unknown): 'primary' | 'success' | 'danger' | 'default' {
  const s = String(styleVal || '').toLowerCase();
  if (s === 'primary' || s === 'success' || s === 'danger') return s;
  if (s === 'default') return 'default';
  return 'primary';
}

function sanitizePerRow(val: unknown): 1 | 2 | 3 {
  const n = Number(val);
  if (n === 1 || n === 2 || n === 3) return n;
  return 1;
}

function resolvePremiumEmojiIdForButtonSpan(emojiChar: string): string | null {
  const key = normKey(emojiChar);
  const manual = (key && getBotManualMappingByKey(key)) || getBotManualMapping(emojiChar);
  if (manual && manual.custom_emoji_id) {
    return String(manual.custom_emoji_id);
  }
  return null;
}

function applyMappedEmojiToButton(btnObj: any): any {
  if (!btnObj || typeof btnObj !== 'object') return btnObj;
  const rawLabel = String(btnObj.text || '');
  const preservedStyle = sanitizeButtonStyle(btnObj.style);
  const explicitIcon = btnObj.icon_custom_emoji_id ? String(btnObj.icon_custom_emoji_id) : null;

  const spans = findOrdinaryEmojiSpans(rawLabel, []);
  if (!spans.length) {
    const out = { ...btnObj, text: rawLabel };
    if (preservedStyle !== 'default') out.style = preservedStyle;
    else delete out.style;
    if (explicitIcon) out.icon_custom_emoji_id = explicitIcon;
    return out;
  }

  let nextText = rawLabel;
  let deltaOffset = 0;
  let chosenIconId = explicitIcon;

  for (const sp of spans) {
    const resolvedId = resolvePremiumEmojiIdForButtonSpan(sp.emoji);
    const shouldStrip = Boolean(explicitIcon || resolvedId);
    if (!shouldStrip) {
      continue;
    }

    if (!chosenIconId && resolvedId) {
      chosenIconId = resolvedId;
    }

    const adjStart = sp.start + deltaOffset;
    const adjEnd = sp.end + deltaOffset;

    let fullEnd = adjEnd;
    while (
      fullEnd < nextText.length &&
      (nextText.charCodeAt(fullEnd) === 0xfe0f || nextText.charCodeAt(fullEnd) === 0xfe0e)
    ) {
      fullEnd++;
    }

    if (adjStart === 0 && fullEnd < nextText.length && nextText[fullEnd] === ' ') {
      fullEnd++;
    }

    const beforeLen = nextText.length;
    nextText = nextText.slice(0, adjStart) + nextText.slice(fullEnd);
    deltaOffset += nextText.length - beforeLen;
  }

  const cleanedLabel = nextText.replace(/\s{2,}/g, ' ').trim();
  const updated: any = {
    ...btnObj,
    text: cleanedLabel || rawLabel
  };

  if (preservedStyle !== 'default') {
    updated.style = preservedStyle;
  } else {
    delete updated.style;
  }

  if (chosenIconId) {
    updated.icon_custom_emoji_id = chosenIconId;
  } else {
    delete updated.icon_custom_emoji_id;
  }

  return updated;
}

function buildCustomButtonsInlineRows(customButtons: any[] = [], layoutPerRow: number | null = null) {
  if (!Array.isArray(customButtons) || !customButtons.length) return [];

  const formattedList: Array<{ btn: any; perRow: 1 | 2 | 3 }> = [];
  for (const b of customButtons) {
    if (!b || typeof b !== 'object') continue;
    const rawStyle = sanitizeButtonStyle(b.style || 'primary');
    const baseBtn: any = {
      text: toDarkBold(String(b.text || 'Button'))
    };
    if (rawStyle !== 'default') {
      baseBtn.style = rawStyle;
    }
    if (b.icon_custom_emoji_id) {
      baseBtn.icon_custom_emoji_id = String(b.icon_custom_emoji_id);
    }
    if (b.type === 'copy' && b.copy_text) {
      baseBtn.copy_text = { text: String(b.copy_text) };
    } else if (b.url) {
      baseBtn.url = String(b.url);
    } else {
      continue;
    }
    formattedList.push({
      btn: applyMappedEmojiToButton(baseBtn),
      perRow: sanitizePerRow(layoutPerRow || b.per_row || 1)
    });
  }

  const rows: any[] = [];
  for (const item of formattedList) {
    const perRow = item.perRow;
    if (perRow === 1 || rows.length === 0) {
      const r: any = [item.btn];
      r._perRow = perRow;
      rows.push(r);
      continue;
    }
    const lastRow = rows[rows.length - 1];
    const lastPerRow = lastRow._perRow || 1;
    if (lastPerRow === perRow && lastRow.length < perRow) {
      lastRow.push(item.btn);
    } else {
      const r: any = [item.btn];
      r._perRow = perRow;
      rows.push(r);
    }
  }

  return rows.map((r) => r.filter((item: any) => typeof item === 'object' && item.text));
}

function transformPostEmojis(
  rawText: string,
  rawEntities: any[] = [],
  options: { isRefresh?: boolean; usedCombinations?: string[] } = {}
) {
  ensureEmojiCacheReady();

  const { isRefresh = false, usedCombinations = [] } = options;
  const baseEntities = Array.isArray(rawEntities) ? rawEntities.map((e) => ({ ...e })) : [];
  const enrichedText = injectSmartKeywordEmojis(rawText, baseEntities);
  const spans = findOrdinaryEmojiSpans(enrichedText, baseEntities);

  if (spans.length === 0) {
    return { text: enrichedText, entities: baseEntities, combinationKey: 'NONE' };
  }

  const candidateLists = spans.map((s) => getMatchedCandidatesForStandardEmoji(s.emoji));
  const refreshCount = usedCombinations.length;
  const usedSet = new Set(usedCombinations);
  let chosen: Array<EmojiCandidate | null> = [];

  const randOffset = isRefresh ? Math.floor(Math.random() * 997) : 0;

  for (let shiftStep = 0; shiftStep < 25; shiftStep++) {
    const combo = spans.map((_span, idx) => {
      const list = candidateLists[idx];
      if (!list || list.length === 0) return null;
      if (!isRefresh && shiftStep === 0) return list[0];
      const pickIdx = (refreshCount * 7 + randOffset + shiftStep * 11 + idx * 3) % list.length;
      return list[pickIdx];
    });
    const sig = combo.map((c) => (c ? c.custom_emoji_id : 'KEEP')).join('|');
    if (!usedSet.has(sig) || shiftStep === 24) {
      chosen = combo;
      break;
    }
  }

  let newText = '';
  let cursor = 0;
  const edits: Array<{ origStart: number; origEnd: number; newStart: number; newLength: number }> = [];
  const emojiEntities: any[] = [];

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i];
    const pick = chosen[i];

    newText += enrichedText.slice(cursor, span.start);
    const newStart = newText.length;

    if (pick && pick.custom_emoji_id) {
      const surface = pick.fallback_emoji || span.emoji;
      newText += surface;
      edits.push({ origStart: span.start, origEnd: span.end, newStart, newLength: surface.length });
      emojiEntities.push({
        type: 'custom_emoji',
        offset: newStart,
        length: surface.length,
        custom_emoji_id: String(pick.custom_emoji_id)
      });
    } else {
      newText += span.emoji;
      edits.push({ origStart: span.start, origEnd: span.end, newStart, newLength: span.emoji.length });
    }
    cursor = span.end;
  }

  newText += enrichedText.slice(cursor);

  const mapStart = (origPos: number) => {
    let delta = 0;
    for (const ed of edits) {
      if (ed.origEnd <= origPos) delta += ed.newLength - (ed.origEnd - ed.origStart);
      else if (ed.origStart < origPos && origPos < ed.origEnd) return ed.newStart;
    }
    return origPos + delta;
  };

  const mapEnd = (origPos: number) => {
    let delta = 0;
    for (const ed of edits) {
      if (ed.origEnd <= origPos) delta += ed.newLength - (ed.origEnd - ed.origStart);
      else if (ed.origStart < origPos && origPos < ed.origEnd) return ed.newStart + ed.newLength;
    }
    return origPos + delta;
  };

  const shifted = baseEntities.map((ent) => {
    const s = mapStart(ent.offset);
    const e = mapEnd(ent.offset + ent.length);
    return { ...ent, offset: s, length: Math.max(0, e - s) };
  });

  const finalEntities = [...shifted, ...emojiEntities].sort(
    (a, b) => a.offset - b.offset || b.length - a.length
  );

  return {
    text: newText,
    entities: finalEntities,
    combinationKey: chosen.map((c) => (c ? c.custom_emoji_id : 'KEEP')).join('|')
  };
}

function renderBotText(text: string) {
  const normalizedDots = String(text || '').replace(/^(\s*)•(\s+)/gm, '$1👉$2');
  const bolded = toDarkBold(normalizedDots);
  const spans = findOrdinaryEmojiSpans(bolded, []);
  if (!spans.length) return { text: bolded, entities: [] as any[] };

  let output = '';
  let cursor = 0;
  const entities: any[] = [];
  for (const sp of spans) {
    output += bolded.slice(cursor, sp.start);
    const mapped = getBotManualMapping(sp.emoji) || getBotManualMappingByKey(normKey(sp.emoji));
    if (mapped?.custom_emoji_id) {
      const offset = output.length;
      output += sp.emoji;
      entities.push({
        type: 'custom_emoji',
        offset,
        length: sp.emoji.length,
        custom_emoji_id: String(mapped.custom_emoji_id)
      });
    } else {
      output += sp.emoji;
    }
    cursor = sp.end;
  }
  output += bolded.slice(cursor);
  return { text: output, entities };
}

async function importEmojisFromMessage(ctx: any, msg: any) {
  const text = msg.text || msg.caption || '';
  const entities = msg.entities || msg.caption_entities || [];
  const customIds = entities
    .filter((e: any) => e.type === 'custom_emoji' && e.custom_emoji_id)
    .map((e: any) => String(e.custom_emoji_id));

  const catId = getDefaultCategory().id;
  const insVault = db.prepare(`
    INSERT OR IGNORE INTO premium_emojis (custom_emoji_id, label, fallback_emoji, category_id)
    VALUES (?, ?, ?, ?)
  `);
  const insMap = db.prepare(`
    INSERT OR IGNORE INTO post_emoji_mappings (standard_emoji, custom_emoji_id, fallback_emoji)
    VALUES (?, ?, ?)
  `);

  let addedCount = 0;
  let totalPackEmojis = 0;
  const packNames = new Set<string>();

  if (customIds.length > 0) {
    db.exec('BEGIN');
    try {
      try {
        const stickers = (await ctx.telegram.callApi('getCustomEmojiStickers', {
          custom_emoji_ids: customIds
        })) as any[];
        const setNames = [...new Set((stickers || []).map((s) => s.set_name).filter(Boolean))];
        for (const setName of setNames) {
          packNames.add(setName);
          const stickerSet = await ctx.telegram.getStickerSet(setName);
          const packList = (stickerSet && stickerSet.stickers) || [];
          totalPackEmojis += packList.length;
          for (const st of packList as any[]) {
            if (!st.custom_emoji_id) continue;
            const fb = st.emoji || '✨';
            const r = insVault.run(String(st.custom_emoji_id), fb, fb, catId);
            insMap.run(fb, String(st.custom_emoji_id), fb);
            if (r.changes > 0) addedCount++;
          }
        }
      } catch (_) {}

      for (const e of entities) {
        if (e.type === 'custom_emoji' && e.custom_emoji_id) {
          const fb = text.slice(e.offset, e.offset + e.length) || '✨';
          const r = insVault.run(String(e.custom_emoji_id), fb, fb, catId);
          insMap.run(fb, String(e.custom_emoji_id), fb);
          if (r.changes > 0) addedCount++;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (_) {}
      throw err;
    }
    invalidateEmojiCache();
    rebuildEmojiMemoryCache();
  }

  return {
    addedCount,
    totalPackEmojis,
    packsCount: packNames.size,
    hadCustom: customIds.length > 0
  };
}

function recordJoinRequest(chatId: string, userId: number, inviteLink: string | null = null) {
  const uid = Number(userId);
  if (!uid) return;
  const cidStr = String(chatId || '').trim();
  if (cidStr) {
    db.prepare(`
      INSERT OR REPLACE INTO join_requests (chat_id, user_id, requested_at)
      VALUES (?, ?, datetime('now'))
    `).run(cidStr, uid);
  }
  if (inviteLink) {
    db.prepare(`
      INSERT OR REPLACE INTO join_requests (chat_id, user_id, requested_at)
      VALUES (?, ?, datetime('now'))
    `).run(String(inviteLink).trim(), uid);
  }
}

function hasPendingJoinRequest(chatInfoOrId: any, userId: number, resolvedNumericId: string | null = null): boolean {
  const uid = Number(userId);
  if (!uid) return false;

  const keys = new Set<string>();
  if (typeof chatInfoOrId === 'string' || typeof chatInfoOrId === 'number') {
    if (String(chatInfoOrId).trim()) keys.add(String(chatInfoOrId).trim());
  } else if (chatInfoOrId && typeof chatInfoOrId === 'object') {
    if (chatInfoOrId.chat_id) keys.add(String(chatInfoOrId.chat_id).trim());
    if (chatInfoOrId.username) {
      const u = String(chatInfoOrId.username).trim();
      keys.add(u);
      keys.add(u.toLowerCase());
      keys.add(u.replace(/^@/, ''));
      keys.add(`https://t.me/${u.replace(/^@/, '')}`);
    }
    if (chatInfoOrId.invite_link) {
      keys.add(String(chatInfoOrId.invite_link).trim());
    }
  }
  if (resolvedNumericId) {
    keys.add(String(resolvedNumericId).trim());
  }

  for (const k of keys) {
    if (!k) continue;
    const row = db
      .prepare(`SELECT 1 AS ok FROM join_requests WHERE LOWER(chat_id) = LOWER(?) AND user_id = ?`)
      .get(k, uid);
    if (row && row.ok) return true;
  }

  const allReqRows = db.prepare(`SELECT chat_id FROM join_requests WHERE user_id = ?`).all(uid);
  for (const r of allReqRows) {
    const reqCid = String(r.chat_id || '').trim();
    if (!reqCid) continue;
    if (keys.has(reqCid) || keys.has(reqCid.toLowerCase())) {
      return true;
    }
    if (typeof chatInfoOrId === 'object' && chatInfoOrId) {
      const fChat = db
        .prepare(`SELECT chat_id, username, invite_link FROM force_sub_chats WHERE chat_id = ? OR invite_link = ?`)
        .get(reqCid, reqCid);
      if (fChat) {
        if (
          (chatInfoOrId.chat_id && String(fChat.chat_id) === String(chatInfoOrId.chat_id)) ||
          (resolvedNumericId && String(fChat.chat_id) === String(resolvedNumericId)) ||
          (chatInfoOrId.invite_link && fChat.invite_link && String(fChat.invite_link) === String(chatInfoOrId.invite_link))
        ) {
          return true;
        }
      }
    }
  }

  return false;
}

function clearPendingJoinRequest(chatId: string, userId: number) {
  const uid = Number(userId);
  const cid = String(chatId || '').trim();
  if (!uid) return;
  if (cid) {
    db.prepare(`DELETE FROM join_requests WHERE LOWER(chat_id) = LOWER(?) AND user_id = ?`).run(cid, uid);
    const fRow = db
      .prepare(
        `SELECT chat_id, username, invite_link FROM force_sub_chats WHERE chat_id = ? OR LOWER(username) = LOWER(?) OR invite_link = ?`
      )
      .get(cid, cid, cid);
    if (fRow) {
      if (fRow.chat_id)
        db.prepare(`DELETE FROM join_requests WHERE chat_id = ? AND user_id = ?`).run(String(fRow.chat_id), uid);
      if (fRow.invite_link)
        db.prepare(`DELETE FROM join_requests WHERE chat_id = ? AND user_id = ?`).run(String(fRow.invite_link), uid);
      if (fRow.username)
        db.prepare(`DELETE FROM join_requests WHERE LOWER(chat_id) = LOWER(?) AND user_id = ?`).run(
          String(fRow.username),
          uid
        );
    }
  }
}

async function checkSingleForceSubChannel(ctx: any, userId: number, ch: any): Promise<boolean> {
  const configuredChatId = String(ch.chat_id || '').trim();
  const targets: string[] = [];
  let resolvedNumericId = /^-?\d+$/.test(configuredChatId) ? configuredChatId : null;

  if (!resolvedNumericId) {
    const lookupTargets: string[] = [];
    if (ch.username) lookupTargets.push(String(ch.username));
    if (configuredChatId && !lookupTargets.includes(configuredChatId)) {
      lookupTargets.push(configuredChatId);
    }

    for (const target of lookupTargets) {
      try {
        const info = (await withTimeout(ctx.telegram.getChat(target), 4000)) as any;
        if (info && info.id) {
          resolvedNumericId = String(info.id);
          if (info.title && ch.title === configuredChatId) {
            runInBackground(() => {
              db.prepare(`UPDATE force_sub_chats SET title = ?, chat_id = ? WHERE chat_id = ?`).run(
                info.title,
                resolvedNumericId,
                configuredChatId
              );
            });
          }
          break;
        }
      } catch (_) {}
    }
  }

  if (resolvedNumericId) targets.push(resolvedNumericId);
  if (ch.username && !targets.includes(String(ch.username))) {
    targets.push(String(ch.username));
  }
  if (configuredChatId && !targets.includes(configuredChatId)) {
    targets.push(configuredChatId);
  }

  for (const target of targets) {
    try {
      const member = (await withTimeout(ctx.telegram.getChatMember(target, Number(userId)), 5000)) as any;

      if (member) {
        const status = String(member.status || '').toLowerCase();
        if (
          ['member', 'administrator', 'creator'].includes(status) ||
          (status === 'restricted' && member.is_member === true)
        ) {
          return true;
        }

        if (['left', 'kicked'].includes(status)) {
          continue;
        }
      }
    } catch (_) {}
  }

  return hasPendingJoinRequest(ch, userId, resolvedNumericId);
}

async function getMissingForceSubChannels(ctx: any, userId: number) {
  if (isEnvAdmin(userId)) {
    return [];
  }

  const chats = getForceSubChats();
  if (!chats.length) {
    return [];
  }

  const checks = await Promise.all(
    chats.map(async (ch) => ({
      ch,
      joined: await checkSingleForceSubChannel(ctx, userId, ch)
    }))
  );

  return checks.filter((item) => !item.joined).map((item) => item.ch);
}

async function ensureJoinRequestInviteLink(ctx: any, chatInfo: any): Promise<string | null> {
  const chatId = String(chatInfo.chat_id);
  if (/^-?\d+$/.test(chatId)) {
    try {
      const created = (await withTimeout(
        ctx.telegram.callApi('createChatInviteLink', {
          chat_id: chatId,
          creates_join_request: true
        } as any),
        3000
      )) as any;
      if (created && created.invite_link) {
        db.prepare(`UPDATE force_sub_chats SET invite_link = ? WHERE chat_id = ?`).run(
          created.invite_link,
          chatId
        );
        return created.invite_link;
      }
    } catch (_) {}
  }

  if (chatInfo.invite_link) return chatInfo.invite_link;
  if (chatInfo.username) {
    const cleanUser = String(chatInfo.username).replace(/^@/, '');
    return `https://t.me/${cleanUser}`;
  }
  return null;
}

function stripUnsupportedButtonFields(markup: any, stripStyle = false, stripIcons = false) {
  if (!markup || typeof markup !== 'object') return markup;
  const clone = JSON.parse(JSON.stringify(markup));
  const cleanRows = (rows: any) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const btn of row) {
        if (btn && typeof btn === 'object') {
          if (stripStyle) delete btn.style;
          else if (btn.style) {
            const s = sanitizeButtonStyle(btn.style);
            if (s === 'default') delete btn.style;
            else btn.style = s;
          }
          if (stripIcons) delete btn.icon_custom_emoji_id;
        }
      }
    }
  };
  if (clone.reply_markup) {
    cleanRows(clone.reply_markup.inline_keyboard);
    cleanRows(clone.reply_markup.keyboard);
  }
  cleanRows(clone.inline_keyboard);
  cleanRows(clone.keyboard);
  return clone;
}

async function sendWithStyleFallback<T>(sendFn: (payload: any) => Promise<T>, payload: any): Promise<T> {
  try {
    return await sendFn(payload);
  } catch (err: any) {
    const msg = String((err && err.message) || '');
    if (
      msg.includes('Invalid button style') ||
      msg.includes('icon_custom_emoji_id') ||
      msg.includes("can't parse")
    ) {
      try {
        return await sendFn(stripUnsupportedButtonFields(payload, false, true));
      } catch (_) {
        return await sendFn(stripUnsupportedButtonFields(payload, true, true));
      }
    }
    throw err;
  }
}

function getCtxUserVars(ctx: any) {
  const from = ctx?.from || {};
  return {
    name: getUserDisplayName(from),
    username: from.username ? `@${String(from.username).replace(/^@/, '')}` : 'No username',
    user_id: from.id ? String(from.id) : ''
  };
}

function makeTemplateButton(key: string, extra: Record<string, any> = {}, suffix = '') {
  const tpl = getButtonTemplate(key);
  return applyMappedEmojiToButton({
    text: toDarkBold(getButtonCombinedText(key, suffix)),
    style: tpl.style,
    ...extra
  });
}

function attachCancelOnlyRow(rows: any[], cancelCallback = 'post:cancel') {
  const nextRows = Array.isArray(rows) ? rows.map((r) => [...r]) : [];
  nextRows.push([makeTemplateButton('inl_cancel', { callback_data: cancelCallback })]);
  return nextRows;
}

function attachBackCancelRow(
  rows: any[],
  backCallback = 'post:back_manager',
  cancelCallback = 'post:cancel'
) {
  const nextRows = Array.isArray(rows) ? rows.map((r) => [...r]) : [];
  nextRows.push([
    makeTemplateButton('inl_back', { callback_data: backCallback }),
    makeTemplateButton('inl_cancel', { callback_data: cancelCallback })
  ]);
  return nextRows;
}

async function sendForceSubPrompt(ctx: any, userId: number, alertFirst = false, targetChats: any[] | null = null) {
  if (isEnvAdmin(userId)) {
    return;
  }

  if (alertFirst && ctx.callbackQuery) {
    await ctx.answerCbQuery().catch(() => {});
  }

  const chats = Array.isArray(targetChats) && targetChats.length > 0 ? targetChats : getForceSubChats();
  const channelButtons: any[] = [];

  for (let i = 0; i < chats.length; i++) {
    const ch = chats[i];
    const url = await ensureJoinRequestInviteLink(ctx, ch);
    if (url) {
      channelButtons.push(makeTemplateButton('inl_fsub_join', { url }, ` ${i + 1}`));
    }
  }

  const rows: any[] = [];
  for (let i = 0; i < channelButtons.length; i += 2) {
    const pair = [channelButtons[i]];
    if (channelButtons[i + 1]) {
      pair.push(channelButtons[i + 1]);
    }
    rows.push(pair);
  }

  rows.push([makeTemplateButton('inl_fsub_verify', { callback_data: 'fsub:verify' })]);

  const rawMsgText = formatMessageTemplate(
    alertFirst ? 'fsub_prompt_retry' : 'fsub_prompt',
    getCtxUserVars(ctx)
  );

  const renderedMsg = renderBotText(rawMsgText);
  const kb = { inline_keyboard: rows };

  const msgPayload = {
    entities: renderedMsg.entities.length ? renderedMsg.entities : undefined,
    reply_markup: kb
  };

  if (ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      await sendWithStyleFallback((opts) => ctx.editMessageText(renderedMsg.text, opts), msgPayload);
      return;
    } catch (_) {}
  }

  await sendWithStyleFallback((opts) => ctx.reply(renderedMsg.text, opts), msgPayload);
}

function getUserTargets(userId: number, type: string | null = null) {
  if (type) {
    return db
      .prepare(
        `SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE user_id = ? AND chat_type = ? ORDER BY id DESC`
      )
      .all(Number(userId), String(type));
  }
  return db
    .prepare(
      `SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE user_id = ? ORDER BY id DESC`
    )
    .all(Number(userId));
}

function getUserTargetById(userId: number, targetRowId: number) {
  return db
    .prepare(
      `SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE id = ? AND user_id = ?`
    )
    .get(Number(targetRowId), Number(userId));
}

function removeUserTarget(userId: number, targetRowId: number) {
  return db
    .prepare(`DELETE FROM user_targets WHERE id = ? AND user_id = ?`)
    .run(Number(targetRowId), Number(userId));
}

async function verifyBotAdminInChat(ctx: any, chatId: string) {
  try {
    const me = await getBotMeFast(ctx);
    const member = (await withTimeout(ctx.telegram.getChatMember(chatId, me.id), 3500)) as any;
    if (!member || (member.status !== 'administrator' && member.status !== 'creator')) {
      return { ok: false, reason: 'Bot is not an admin in this chat.' };
    }
    if (member.status === 'administrator' && member.can_post_messages === false) {
      return { ok: false, reason: 'Bot lacks post messages permission.' };
    }
    let chatInfo: any = null;
    try {
      chatInfo = await withTimeout(ctx.telegram.getChat(chatId), 3000);
    } catch (_) {}
    return { ok: true, chat: chatInfo };
  } catch (err: any) {
    const rawErr = String((err && err.message) || '');
    if (
      rawErr.includes('not a member') ||
      rawErr.includes('chat not found') ||
      rawErr.includes('member list')
    ) {
      return { ok: false, reason: 'Bot is not an admin in this chat.' };
    }
    return { ok: false, reason: `Bot is not an admin in this chat (${rawErr || 'permission denied'}).` };
  }
}

function buildFinalPostContent(draft: any) {
  const text = draft.rendered_text || draft.raw_text || '';
  const entities = Array.isArray(draft.rendered_text ? draft.rendered_entities : draft.raw_entities)
    ? [...(draft.rendered_text ? draft.rendered_entities : draft.raw_entities)]
    : [];

  const layoutPerRow = (draft.btn_draft && draft.btn_draft.layout_per_row) || null;
  const customRows = buildCustomButtonsInlineRows(draft.custom_buttons || [], layoutPerRow);
  const replyMarkup = customRows.length > 0 ? { inline_keyboard: customRows } : undefined;

  return {
    text,
    entities,
    replyMarkup
  };
}

function getOrCreateDraft(userId: number) {
  let row = db.prepare(`SELECT * FROM post_drafts WHERE admin_id = ?`).get(userId);
  if (!row) {
    db.prepare(`INSERT INTO post_drafts (admin_id) VALUES (?)`).run(userId);
    row = db.prepare(`SELECT * FROM post_drafts WHERE admin_id = ?`).get(userId);
  }
  return {
    ...row,
    panel_is_media: Number(row.panel_is_media || 0),
    raw_entities: JSON.parse(row.raw_entities_json || '[]'),
    rendered_entities: JSON.parse(row.rendered_entities_json || '[]'),
    used_combinations: JSON.parse(row.used_combinations_json || '[]'),
    custom_buttons: JSON.parse(row.custom_buttons_json || '[]'),
    btn_draft: JSON.parse(row.btn_draft_json || '{}')
  };
}

function saveDraft(userId: number, patch: Record<string, any>) {
  const cur = getOrCreateDraft(userId);
  db.prepare(`
    UPDATE post_drafts
    SET step = @step,
        media_type = @media_type,
        media_file_id = @media_file_id,
        raw_text = @raw_text,
        raw_entities_json = @raw_entities_json,
        rendered_text = @rendered_text,
        rendered_entities_json = @rendered_entities_json,
        used_combinations_json = @used_combinations_json,
        custom_buttons_json = @custom_buttons_json,
        btn_draft_json = @btn_draft_json,
        pending_bot_emoji = @pending_bot_emoji,
        panel_chat_id = @panel_chat_id,
        panel_message_id = @panel_message_id,
        panel_is_media = @panel_is_media,
        preview_message_id = @preview_message_id,
        posted_chat_id = @posted_chat_id,
        posted_message_id = @posted_message_id,
        posted_target_title = @posted_target_title,
        updated_at = datetime('now')
    WHERE admin_id = @admin_id
  `).run({
    admin_id: userId,
    step: patch.step !== undefined ? patch.step : cur.step,
    media_type: patch.media_type !== undefined ? patch.media_type : cur.media_type,
    media_file_id: patch.media_file_id !== undefined ? patch.media_file_id : cur.media_file_id,
    raw_text: patch.raw_text !== undefined ? patch.raw_text : cur.raw_text,
    raw_entities_json:
      patch.raw_entities !== undefined ? JSON.stringify(patch.raw_entities) : cur.raw_entities_json,
    rendered_text: patch.rendered_text !== undefined ? patch.rendered_text : cur.rendered_text,
    rendered_entities_json:
      patch.rendered_entities !== undefined
        ? JSON.stringify(patch.rendered_entities)
        : cur.rendered_entities_json,
    used_combinations_json:
      patch.used_combinations !== undefined
        ? JSON.stringify(patch.used_combinations)
        : cur.used_combinations_json,
    custom_buttons_json:
      patch.custom_buttons !== undefined
        ? JSON.stringify(patch.custom_buttons)
        : cur.custom_buttons_json,
    btn_draft_json:
      patch.btn_draft !== undefined ? JSON.stringify(patch.btn_draft) : cur.btn_draft_json,
    pending_bot_emoji:
      patch.pending_bot_emoji !== undefined ? patch.pending_bot_emoji : cur.pending_bot_emoji,
    panel_chat_id: patch.panel_chat_id !== undefined ? patch.panel_chat_id : cur.panel_chat_id,
    panel_message_id:
      patch.panel_message_id !== undefined ? patch.panel_message_id : cur.panel_message_id,
    panel_is_media:
      patch.panel_is_media !== undefined ? Number(patch.panel_is_media ? 1 : 0) : cur.panel_is_media,
    preview_message_id:
      patch.preview_message_id !== undefined ? patch.preview_message_id : cur.preview_message_id,
    posted_chat_id:
      patch.posted_chat_id !== undefined ? patch.posted_chat_id : cur.posted_chat_id,
    posted_message_id:
      patch.posted_message_id !== undefined ? patch.posted_message_id : cur.posted_message_id,
    posted_target_title:
      patch.posted_target_title !== undefined ? patch.posted_target_title : cur.posted_target_title
  });
  return getOrCreateDraft(userId);
}

function isMessageNotModifiedError(err: any): boolean {
  return /message is not modified/i.test(String(err?.message || err?.description || err || ''));
}

function isUneditableMessageError(err: any): boolean {
  const msg = String(err?.message || err?.description || err || '');
  return /message to edit not found|message can't be edited|message_id_invalid|there is no text in the message to edit|there is no caption in the message to edit/i.test(
    msg
  );
}

function resolveChatIdFromCtx(ctx: any, draft: any, fallbackChatId: any = null) {
  return (
    (ctx && ctx.chat && ctx.chat.id) ||
    (ctx &&
      ctx.callbackQuery &&
      ctx.callbackQuery.message &&
      ctx.callbackQuery.message.chat &&
      ctx.callbackQuery.message.chat.id) ||
    (draft && draft.panel_chat_id) ||
    fallbackChatId
  );
}

function deleteMsgBackground(ctx: any, chatId: any, messageId: any) {
  if (!chatId || !messageId) return;
  runInBackground(() => ctx.telegram.deleteMessage(chatId, messageId));
}

async function deleteMsgNow(ctx: any, chatId: any, messageId: any) {
  if (!chatId || !messageId) return;
  await ctx.telegram.deleteMessage(chatId, Number(messageId)).catch(() => {});
}

async function clearDraftAndMessagesNow(_ctx: any, userId: number, _fallbackChatId: any = null) {
  return saveDraft(userId, {
    step: 'idle',
    media_type: 'none',
    media_file_id: null,
    raw_text: '',
    raw_entities: [],
    rendered_text: '',
    rendered_entities: [],
    used_combinations: [],
    custom_buttons: [],
    btn_draft: {},
    pending_bot_emoji: null,
    panel_message_id: null,
    panel_is_media: 0,
    preview_message_id: null,
    posted_chat_id: null,
    posted_message_id: null,
    posted_target_title: null
  });
}

const downloaderModeUsers = new Set<number>();

function buildMainKeyboard() {
  const myAccountBtn = makeTemplateButton('kb_my_account');

  const addChannelBtn = makeTemplateButton('kb_add_channel', {
    request_chat: {
      request_id: 101,
      chat_is_channel: true,
      chat_is_created: true,
      bot_is_member: true
    }
  });

  const myChannelBtn = makeTemplateButton('kb_my_channel');

  const addGroupBtn = makeTemplateButton('kb_add_group', {
    request_chat: {
      request_id: 102,
      chat_is_channel: false,
      chat_is_created: true,
      bot_is_member: true
    }
  });

  const videoDownloaderBtn = makeTemplateButton('kb_video_downloader');
  const helpGuideBtn = makeTemplateButton('kb_help_guide');
  const createPostBtn = makeTemplateButton('kb_create_post');

  return {
    reply_markup: {
      keyboard: [
        [myAccountBtn, addChannelBtn],
        [myChannelBtn, addGroupBtn],
        [videoDownloaderBtn, helpGuideBtn],
        [createPostBtn]
      ],
      resize_keyboard: true,
      is_persistent: true,
      one_time_keyboard: false
    }
  };
}

function buildPostManagerInlineKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          makeTemplateButton('inl_pm_preview', { callback_data: 'post:preview_chat' }),
          makeTemplateButton('inl_pm_refresh', { callback_data: 'post:refresh' })
        ],
        [
          makeTemplateButton('inl_pm_add_btn', { callback_data: 'btn:add_menu' }),
          makeTemplateButton('inl_pm_post_now', { callback_data: 'post:now_menu' })
        ]
      ],
      'post:back_to_input',
      'post:cancel'
    )
  };
}

function buildButtonTypeSelectionKeyboard(userId: number) {
  const draft = getOrCreateDraft(userId);
  const btnCount = (draft.custom_buttons || []).length;
  const topRows = [
    [
      makeTemplateButton('inl_btn_copy', { callback_data: 'btn:pick_type:copy' }),
      makeTemplateButton('inl_btn_link', { callback_data: 'btn:pick_type:link' })
    ]
  ];
  if (btnCount > 1) {
    topRows.push([makeTemplateButton('inl_btn_arrange', { callback_data: 'btn:arrange_menu' })]);
  }
  return {
    inline_keyboard: attachBackCancelRow(topRows, 'post:back_manager', 'post:cancel')
  };
}

function buildButtonColorSelectionKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          makeTemplateButton('inl_btn_color_primary', { callback_data: 'btn:pick_color:primary' }),
          makeTemplateButton('inl_btn_color_success', { callback_data: 'btn:pick_color:success' })
        ],
        [
          makeTemplateButton('inl_btn_color_danger', { callback_data: 'btn:pick_color:danger' }),
          makeTemplateButton('inl_btn_color_default', { callback_data: 'btn:pick_color:default' })
        ]
      ],
      'btn:add_menu',
      'post:cancel'
    )
  };
}

function buildArrangeButtonsKeyboard(draft: any) {
  const buttons = Array.isArray(draft.custom_buttons) ? draft.custom_buttons : [];
  const activePerRow = sanitizePerRow(
    (draft.btn_draft && draft.btn_draft.layout_per_row) ||
      (buttons[0] && buttons[0].per_row) ||
      1
  );

  const rows: any[] = [
    [
      applyMappedEmojiToButton({
        text: toDarkBold(`${activePerRow === 1 ? '✅ ' : ''}1/Line`),
        callback_data: 'btn:layout_row:1',
        style: activePerRow === 1 ? 'success' : 'primary'
      }),
      applyMappedEmojiToButton({
        text: toDarkBold(`${activePerRow === 2 ? '✅ ' : ''}2/Line`),
        callback_data: 'btn:layout_row:2',
        style: activePerRow === 2 ? 'success' : 'primary'
      }),
      applyMappedEmojiToButton({
        text: toDarkBold(`${activePerRow === 3 ? '✅ ' : ''}3/Line`),
        callback_data: 'btn:layout_row:3',
        style: activePerRow === 3 ? 'success' : 'primary'
      })
    ]
  ];

  buttons.forEach((b: any, idx: number) => {
    const label = `#${idx + 1} ${String(b.text || 'Button')}`;
    const moveRow: any[] = [];
    moveRow.push(
      applyMappedEmojiToButton({
        text: toDarkBold(label),
        callback_data: `btn:noop:${idx}`,
        style: 'default'
      })
    );
    if (idx > 0) {
      moveRow.push(
        applyMappedEmojiToButton({
          text: toDarkBold('⬆️'),
          callback_data: `btn:move_up:${idx}`,
          style: 'primary'
        })
      );
    }
    if (idx < buttons.length - 1) {
      moveRow.push(
        applyMappedEmojiToButton({
          text: toDarkBold('⬇️'),
          callback_data: `btn:move_down:${idx}`,
          style: 'primary'
        })
      );
    }
    rows.push(moveRow);
  });

  rows.push([makeTemplateButton('inl_btn_apply_done', { callback_data: 'btn:done' })]);

  return {
    inline_keyboard: attachBackCancelRow(rows, 'btn:add_menu', 'post:cancel')
  };
}

function buildAddMoreOrDoneKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          makeTemplateButton('inl_btn_add_more', { callback_data: 'btn:add_more' }),
          makeTemplateButton('inl_btn_done', { callback_data: 'btn:done' })
        ]
      ],
      'post:back_manager',
      'post:cancel'
    )
  };
}

function buildPostNowChoiceKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          makeTemplateButton('inl_post_direct', { callback_data: 'post:direct_choose' }),
          makeTemplateButton('inl_post_chelp', { url: 'https://t.me/chelpbot' })
        ]
      ],
      'post:back_manager',
      'post:cancel'
    )
  };
}

function buildPostedStatusKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [[makeTemplateButton('inl_post_delete', { callback_data: 'post:delete_sent' })]],
      'post:back_manager',
      'post:cancel'
    )
  };
}

function buildDeletedStatusKeyboard() {
  return {
    inline_keyboard: [[makeTemplateButton('inl_back', { callback_data: 'post:back_manager' })]]
  };
}

function getCreatePostPromptText(ctx?: any): string {
  return formatMessageTemplate('create_post_prompt', getCtxUserVars(ctx));
}

async function openCreatePostInputStep(ctx: any, userId: number, keepExistingContent = false) {
  const draft = getOrCreateDraft(userId);
  const chatId = resolveChatIdFromCtx(ctx, draft);

  const isCompletedOrIdle =
    draft.step === 'idle' || draft.step === 'posted' || draft.step === 'deleted';
  const startFreshPrompt = !keepExistingContent && isCompletedOrIdle;

  saveDraft(userId, {
    step: 'waiting_post',
    media_type: keepExistingContent ? draft.media_type : 'none',
    media_file_id: keepExistingContent ? draft.media_file_id : null,
    raw_text: keepExistingContent ? draft.raw_text : '',
    raw_entities: keepExistingContent ? draft.raw_entities : [],
    rendered_text: keepExistingContent ? draft.rendered_text : '',
    rendered_entities: keepExistingContent ? draft.rendered_entities : [],
    used_combinations: keepExistingContent ? draft.used_combinations : [],
    custom_buttons: keepExistingContent ? draft.custom_buttons : [],
    btn_draft: {},
    pending_bot_emoji: null,
    posted_chat_id: null,
    posted_message_id: null,
    posted_target_title: null,
    panel_message_id: startFreshPrompt ? null : draft.panel_message_id,
    panel_is_media: startFreshPrompt ? 0 : draft.panel_is_media,
    preview_message_id: keepExistingContent ? draft.preview_message_id : null
  });

  const hasSavedPost = keepExistingContent && Boolean(draft.raw_text || draft.media_file_id);
  const extraNote = hasSavedPost
    ? '\n\n💡 আগের পোস্টের পরিবর্তে নতুন পোস্ট বা ক্যাপশন পাঠান:'
    : '';

  const inlineRows = hasSavedPost
    ? attachBackCancelRow([], 'post:back_manager', 'post:cancel')
    : attachCancelOnlyRow([], 'post:cancel');

  return sendPanelMessage(
    ctx,
    userId,
    getCreatePostPromptText(ctx) + extraNote,
    { reply_markup: { inline_keyboard: inlineRows } },
    { forceNew: startFreshPrompt || Boolean(!keepExistingContent && chatId && draft.panel_is_media) }
  );
}

function getPostManagerBoxText(ctx?: any): string {
  return formatMessageTemplate('post_manager', getCtxUserVars(ctx));
}

async function sendPanelMessage(
  ctx: any,
  userId: number,
  rawText: string,
  markupExtra: any = buildMainKeyboard(),
  options: { forceNew?: boolean } = {}
) {
  const draft = getOrCreateDraft(userId);
  const chatId = resolveChatIdFromCtx(ctx, draft);
  const rendered = renderBotText(rawText);
  const isKeyboardMarkup = Boolean(markupExtra?.reply_markup?.keyboard);

  if (isKeyboardMarkup) {
    const sent = await sendWithStyleFallback(
      (opts) => ctx.telegram.sendMessage(chatId, rendered.text || '(Empty)', opts),
      {
        entities: rendered.entities.length ? rendered.entities : undefined,
        ...markupExtra
      }
    );
    if (chatId && draft.step === 'idle') {
      saveDraft(userId, { panel_chat_id: chatId, panel_message_id: null, panel_is_media: 0 });
    }
    return sent;
  }

  if (!options.forceNew && chatId && draft.panel_message_id) {
    try {
      if (draft.panel_is_media) {
        const captionText =
          rendered.text.length > 1024 ? `${rendered.text.slice(0, 1020)}...` : rendered.text;
        return await sendWithStyleFallback(
          (opts) =>
            ctx.telegram.editMessageCaption(
              chatId,
              draft.panel_message_id,
              undefined,
              captionText,
              opts
            ),
          {
            caption_entities: rendered.entities.length && rendered.text.length <= 1024 ? rendered.entities : [],
            ...markupExtra
          }
        );
      }
      return await sendWithStyleFallback(
        (opts) =>
          ctx.telegram.editMessageText(
            chatId,
            draft.panel_message_id,
            undefined,
            rendered.text || '(Empty)',
            opts
          ),
        {
          entities: rendered.entities.length ? rendered.entities : [],
          ...markupExtra
        }
      );
    } catch (err: any) {
      if (isMessageNotModifiedError(err)) {
        return { message_id: draft.panel_message_id };
      }
      if (!isUneditableMessageError(err)) {
        throw err;
      }
    }
  }

  const sent = await sendWithStyleFallback(
    (opts) => ctx.telegram.sendMessage(chatId, rendered.text || '(Empty)', opts),
    {
      entities: rendered.entities.length ? rendered.entities : undefined,
      ...markupExtra
    }
  );

  if (chatId && sent && (sent as any).message_id) {
    saveDraft(userId, {
      panel_chat_id: chatId,
      panel_message_id: (sent as any).message_id,
      panel_is_media: 0
    });
  }
  return sent;
}

async function editPanelMessage(ctx: any, chatId: any, messageId: any, rawText: string, markupExtra: any = {}) {
  const rendered = renderBotText(rawText);
  try {
    return await sendWithStyleFallback(
      (opts) => ctx.telegram.editMessageText(chatId, messageId, undefined, rendered.text, opts),
      {
        entities: rendered.entities.length ? rendered.entities : [],
        ...markupExtra
      }
    );
  } catch (err: any) {
    if (isMessageNotModifiedError(err)) {
      return { message_id: messageId };
    }
    throw err;
  }
}

async function createBotSourcePostMessage(ctx: any, sourceChatId: any, draft: any) {
  const built = buildFinalPostContent(draft);
  const hasMedia = draft.media_type !== 'none' && Boolean(draft.media_file_id);

  if (hasMedia) {
    const opts = {
      caption: built.text || undefined,
      caption_entities: built.text && built.entities.length ? built.entities : undefined,
      reply_markup: built.replyMarkup
    };
    if (draft.media_type === 'photo')
      return sendWithStyleFallback((o) => ctx.telegram.sendPhoto(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'video')
      return sendWithStyleFallback((o) => ctx.telegram.sendVideo(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'document')
      return sendWithStyleFallback((o) => ctx.telegram.sendDocument(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'audio')
      return sendWithStyleFallback((o) => ctx.telegram.sendAudio(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'voice')
      return sendWithStyleFallback((o) => ctx.telegram.sendVoice(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'animation')
      return sendWithStyleFallback((o) => ctx.telegram.sendAnimation(sourceChatId, draft.media_file_id, o), opts);
  }

  return sendWithStyleFallback(
    (o) => ctx.telegram.sendMessage(sourceChatId, built.text || '(Empty)', o),
    {
      entities: built.text && built.entities.length ? built.entities : undefined,
      reply_markup: built.replyMarkup
    }
  );
}

async function forwardBotPostToTarget(ctx: any, userId: number, target: any) {
  const draft = getOrCreateDraft(userId);
  const hasContent =
    Boolean((draft.rendered_text || draft.raw_text || '').trim()) ||
    (draft.media_type !== 'none' && Boolean(draft.media_file_id));

  if (!hasContent) {
    return sendPanelMessage(
      ctx,
      userId,
      '⚠️ পোস্টের কোনো লেখা বা মিডিয়া নেই। আগে পোস্ট তৈরি করুন।',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:back_manager', 'post:cancel')
        }
      }
    );
  }

  const check = await verifyBotAdminInChat(ctx, target.chat_id);
  if (!check.ok) {
    return sendPanelMessage(
      ctx,
      userId,
      `❌ ${target.title}-এ পাঠানো যায়নি: বটকে অ্যাডমিন ও পোস্ট পারমিশন দিন।`,
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:direct_choose', 'post:cancel')
        }
      }
    );
  }

  let sentToTarget: any = null;
  try {
    sentToTarget = await createBotSourcePostMessage(ctx, target.chat_id, draft);
  } catch (err: any) {
    return sendPanelMessage(
      ctx,
      userId,
      `❌ ${target.title}-এ পাঠানো যায়নি: ${String(err?.message || 'Error')}`,
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:direct_choose', 'post:cancel')
        }
      }
    );
  }

  if (!sentToTarget || !sentToTarget.message_id) {
    return sendPanelMessage(
      ctx,
      userId,
      '❌ পোস্ট পাঠাতে সমস্যা হয়েছে।',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:direct_choose', 'post:cancel')
        }
      }
    );
  }

  incrementUserUses(userId);
  saveDraft(userId, {
    step: 'posted',
    posted_chat_id: String(target.chat_id),
    posted_message_id: Number(sentToTarget.message_id),
    posted_target_title: String(target.title || target.chat_id)
  });

  return sendPanelMessage(
    ctx,
    userId,
    formatMessageTemplate('post_sent_success', {
      ...getCtxUserVars(ctx),
      target_title: target.title
    }),
    { reply_markup: buildPostedStatusKeyboard() }
  );
}

async function deleteSentPostFromTarget(ctx: any, userId: number) {
  const draft = getOrCreateDraft(userId);
  const targetTitle = draft.posted_target_title || draft.posted_chat_id || 'Channel';

  if (draft.posted_chat_id && draft.posted_message_id) {
    try {
      await ctx.telegram.deleteMessage(draft.posted_chat_id, Number(draft.posted_message_id));
    } catch (err: any) {
      const msg = String(err?.message || err?.description || '');
      if (!/message to delete not found/i.test(msg)) {
        await ctx.answerCbQuery().catch(() => {});
        return;
      }
    }
  }

  saveDraft(userId, {
    step: 'deleted',
    posted_chat_id: null,
    posted_message_id: null
  });

  await ctx.answerCbQuery().catch(() => {});

  return sendPanelMessage(
    ctx,
    userId,
    formatMessageTemplate('post_deleted_success', {
      ...getCtxUserVars(ctx),
      target_title: targetTitle
    }),
    { reply_markup: buildDeletedStatusKeyboard() }
  );
}

async function upsertPostEditorMessage(
  ctx: any,
  userId: number,
  options: { mediaChanged?: boolean; previousPanelId?: number | null } = {}
) {
  const draft = getOrCreateDraft(userId);
  const chatId = resolveChatIdFromCtx(ctx, draft);
  const built = buildFinalPostContent(draft);
  const hasMedia = draft.media_type !== 'none' && Boolean(draft.media_file_id);
  const managerKb = buildPostManagerInlineKeyboard();
  const displayPostText =
    built.text || (hasMedia ? '' : getPostManagerBoxText(ctx));

  if (!hasMedia) {
    if (chatId && draft.panel_message_id && !draft.panel_is_media) {
      try {
        return await sendWithStyleFallback(
          (o) =>
            ctx.telegram.editMessageText(
              chatId,
              draft.panel_message_id,
              undefined,
              displayPostText,
              o
            ),
          {
            entities: built.text && built.entities.length ? built.entities : [],
            reply_markup: managerKb
          }
        );
      } catch (err: any) {
        if (isMessageNotModifiedError(err)) {
          return { message_id: draft.panel_message_id };
        }
        if (!isUneditableMessageError(err)) {
          throw err;
        }
      }
    }

    const sentPost: any = await sendWithStyleFallback(
      (o) => ctx.telegram.sendMessage(chatId, displayPostText, o),
      {
        entities: built.text && built.entities.length ? built.entities : undefined,
        reply_markup: managerKb
      }
    );
    if (chatId && sentPost && sentPost.message_id) {
      saveDraft(userId, {
        panel_chat_id: chatId,
        panel_message_id: sentPost.message_id,
        panel_is_media: 0
      });
    }
    return sentPost;
  }

  if (chatId && draft.panel_message_id && draft.panel_is_media) {
    if (options.mediaChanged) {
      try {
        return await sendWithStyleFallback(
          (o) =>
            ctx.telegram.editMessageMedia(
              chatId,
              draft.panel_message_id,
              undefined,
              {
                type: draft.media_type,
                media: draft.media_file_id,
                caption: built.text || '',
                caption_entities: built.text && built.entities.length ? built.entities : []
              },
              o
            ),
          { reply_markup: managerKb }
        );
      } catch (err: any) {
        if (isMessageNotModifiedError(err)) {
          return { message_id: draft.panel_message_id };
        }
      }
    } else {
      try {
        return await sendWithStyleFallback(
          (o) =>
            ctx.telegram.editMessageCaption(
              chatId,
              draft.panel_message_id,
              undefined,
              built.text || '',
              o
            ),
          {
            caption_entities: built.text && built.entities.length ? built.entities : [],
            reply_markup: managerKb
          }
        );
      } catch (err: any) {
        if (isMessageNotModifiedError(err)) {
          return { message_id: draft.panel_message_id };
        }
        if (!isUneditableMessageError(err)) {
          throw err;
        }
      }
    }
  }

  let sentMedia: any = null;
  const mediaOpts = {
    caption: built.text || undefined,
    caption_entities: built.text && built.entities.length ? built.entities : undefined,
    reply_markup: managerKb
  };
  if (draft.media_type === 'photo')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendPhoto(chatId, draft.media_file_id, o), mediaOpts);
  else if (draft.media_type === 'video')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendVideo(chatId, draft.media_file_id, o), mediaOpts);
  else if (draft.media_type === 'document')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendDocument(chatId, draft.media_file_id, o), mediaOpts);
  else if (draft.media_type === 'audio')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendAudio(chatId, draft.media_file_id, o), mediaOpts);
  else if (draft.media_type === 'voice')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendVoice(chatId, draft.media_file_id, o), mediaOpts);
  else if (draft.media_type === 'animation')
    sentMedia = await sendWithStyleFallback((o) => ctx.telegram.sendAnimation(chatId, draft.media_file_id, o), mediaOpts);

  if (chatId && sentMedia && sentMedia.message_id) {
    const oldPromptId = options.previousPanelId ?? draft.panel_message_id;
    if (oldPromptId && Number(oldPromptId) !== Number(sentMedia.message_id)) {
      await deleteMsgNow(ctx, chatId, oldPromptId);
    }
    saveDraft(userId, {
      panel_chat_id: chatId,
      panel_message_id: sentMedia.message_id,
      panel_is_media: 1
    });
  }
  return sentMedia;
}

async function sendCleanPreviewMessage(ctx: any, userId: number) {
  const draft = getOrCreateDraft(userId);
  const chatId = resolveChatIdFromCtx(ctx, draft);
  if (!chatId) return null;

  const sentPreview: any = await createBotSourcePostMessage(ctx, chatId, draft);
  if (sentPreview && sentPreview.message_id) {
    saveDraft(userId, { preview_message_id: sentPreview.message_id });
  }
  return sentPreview;
}

async function openAddButtonTypeMenu(ctx: any, userId: number) {
  const cur = getOrCreateDraft(userId);
  const keepLayout =
    cur.btn_draft && cur.btn_draft.layout_per_row ? { layout_per_row: cur.btn_draft.layout_per_row } : {};
  saveDraft(userId, { step: 'choose_btn_type', btn_draft: keepLayout });
  const text = formatMessageTemplate('add_btn_type_menu', getCtxUserVars(ctx));

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildButtonTypeSelectionKeyboard(userId)
  });
}

async function openButtonColorMenu(ctx: any, userId: number, btnDraftPatch: Record<string, any> = {}) {
  const cur = getOrCreateDraft(userId);
  const nextDraft = { ...(cur.btn_draft || {}), ...btnDraftPatch };
  saveDraft(userId, { step: 'choose_btn_color', btn_draft: nextDraft });

  const text = formatMessageTemplate('choose_btn_color', getCtxUserVars(ctx));

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildButtonColorSelectionKeyboard()
  });
}

async function openArrangeButtonsMenu(ctx: any, userId: number) {
  const draft = getOrCreateDraft(userId);
  const buttons = Array.isArray(draft.custom_buttons) ? draft.custom_buttons : [];
  if (buttons.length < 2) {
    return openAddButtonTypeMenu(ctx, userId);
  }

  const activePerRow = sanitizePerRow(
    (draft.btn_draft && draft.btn_draft.layout_per_row) ||
      (buttons[0] && buttons[0].per_row) ||
      1
  );
  saveDraft(userId, {
    step: 'arrange_buttons',
    btn_draft: { ...(draft.btn_draft || {}), layout_per_row: activePerRow }
  });

  const orderLines = buttons.map(
    (b: any, idx: number) => `${idx + 1}. ${String(b.text || 'Button')} (${sanitizeButtonStyle(b.style || 'primary')})`
  );
  const text = [
    '🎛️ বাটন সাজান',
    `• প্রতি লাইনে বাটন: ${activePerRow}`,
    ...orderLines,
    '⬆️ / ⬇️ দিয়ে ক্রম ও লাইন ঠিক করুন 👇'
  ].join('\n');

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildArrangeButtonsKeyboard({
      ...draft,
      btn_draft: { ...(draft.btn_draft || {}), layout_per_row: activePerRow }
    })
  });
}

async function openPostNowMenu(ctx: any, userId: number) {
  saveDraft(userId, { step: 'post_now_menu', btn_draft: {} });
  const text = formatMessageTemplate('post_now_menu', getCtxUserVars(ctx));

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildPostNowChoiceKeyboard()
  });
}

async function openChannelSelectionStep(ctx: any, userId: number) {
  const targets = getUserTargets(userId);
  if (!targets.length) {
    return sendPanelMessage(
      ctx,
      userId,
      formatMessageTemplate('create_post_no_target', getCtxUserVars(ctx)),
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:now_menu', 'post:cancel')
        }
      }
    );
  }

  saveDraft(userId, { step: 'select_channel', btn_draft: {} });

  const rows = targets.map((t: any) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`${t.chat_type === 'group' ? '👥' : '📢'} ${t.title}`),
      callback_data: `send:to:${t.id}`,
      style: 'success'
    })
  ]);

  return sendPanelMessage(
    ctx,
    userId,
    `🚀 কোন চ্যানেল বা গ্রুপে পাঠাবেন (${targets.length})?`,
    {
      reply_markup: {
        inline_keyboard: attachBackCancelRow(rows, 'post:now_menu', 'post:cancel')
      }
    }
  );
}

async function openHelpAndGuide(ctx: any, userId: number) {
  const guideText = formatMessageTemplate('help_guide', getCtxUserVars(ctx));

  return sendPanelMessage(ctx, userId, guideText, buildMainKeyboard());
}

async function openAdminDashboard(ctx: any, userId: number) {
  const postEmojiCount =
    (db.prepare(`SELECT COUNT(*) AS cnt FROM post_emoji_mappings`).get() || {}).cnt || 0;
  const botEmojiCount =
    (db.prepare(`SELECT COUNT(*) AS cnt FROM bot_emoji_mappings`).get() || {}).cnt || 0;
  const totalUsersCount =
    (db.prepare(`SELECT COUNT(*) AS cnt FROM bot_users`).get() || {}).cnt || 0;
  const forceSubCount =
    (db.prepare(`SELECT COUNT(*) AS cnt FROM force_sub_chats`).get() || {}).cnt || 0;
  const uptimeStr = formatUptime(Date.now() - BOT_START_TIME);

  const dashText = [
    '🛡️ অ্যাডমিন ড্যাশবোর্ড',
    `• Force Sub: ${forceSubCount} | Users: ${totalUsersCount}`,
    `• Post Emoji: ${postEmojiCount} | Bot Emoji: ${botEmojiCount}`,
    `• Runtime: ${uptimeStr}`
  ].join('\n');

  const kb = {
    inline_keyboard: attachBackCancelRow(
      [
        [
          applyMappedEmojiToButton({
            text: toDarkBold('🔒 Force Sub'),
            callback_data: 'admin:fsub',
            style: 'primary'
          }),
          applyMappedEmojiToButton({
            text: toDarkBold('👥 All Users'),
            callback_data: 'admin:users',
            style: 'primary'
          })
        ],
        [
          applyMappedEmojiToButton({
            text: toDarkBold('✨ Edit Bot Emoji'),
            callback_data: 'admin:edit_bot_emoji',
            style: 'success'
          })
        ]
      ],
      'post:cancel',
      'post:cancel'
    )
  };

  return sendPanelMessage(ctx, userId, dashText, { reply_markup: kb });
}

async function openAdminForceSubMenu(ctx: any, userId: number) {
  const chats = getForceSubChats();
  const lines = [`🔒 Force Sub চ্যানেল (${chats.length})`];

  if (!chats.length) {
    lines.push('কোনো চ্যানেল যোগ করা নেই। /connect বা t.me লিংক দিন।');
  } else {
    chats.forEach((ch, idx) => {
      const label = ch.title || ch.username || ch.chat_id;
      lines.push(`${idx + 1}. ${label}`);
    });
    lines.push('মুছতে নিচের বাটনে চাপুন:');
  }

  const kbRows = chats.map((ch, idx) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`🗑️ Remove ${idx + 1}. ${ch.title || ch.username || ch.chat_id}`),
      callback_data: `admin:fsub_rm:${encodeURIComponent(String(ch.chat_id))}`,
      style: 'danger'
    })
  ]);

  return sendPanelMessage(ctx, userId, lines.join('\n'), {
    reply_markup: {
      inline_keyboard: attachBackCancelRow(kbRows, 'admin:dash', 'post:cancel')
    }
  });
}

async function openAllUsersList(ctx: any, userId: number) {
  const users = db
    .prepare(`SELECT user_id, name, username FROM bot_users ORDER BY rowid ASC LIMIT 50`)
    .all();

  if (!users.length) {
    return sendPanelMessage(ctx, userId, '👥 ইউজার লিস্ট (০)\nকোনো ইউজার পাওয়া যায়নি।', {
      reply_markup: {
        inline_keyboard: attachBackCancelRow([], 'admin:dash', 'post:cancel')
      }
    });
  }

  const lines = [`👥 সব ইউজার (${users.length}):`];
  const kbRows: any[] = [];

  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const cleanName = String(u.name || 'User').trim() || 'User';
    lines.push(`${i + 1}. ${cleanName}`);
    kbRows.push([
      applyMappedEmojiToButton({
        text: toDarkBold(`👤 ${i + 1}. ${cleanName}`),
        callback_data: `admin:user_profile:${u.user_id}`,
        style: 'primary'
      })
    ]);
  }

  return sendPanelMessage(ctx, userId, lines.join('\n'), {
    reply_markup: {
      inline_keyboard: attachBackCancelRow(kbRows, 'admin:dash', 'post:cancel')
    }
  });
}

async function openUserProfileView(ctx: any, adminUserId: number, targetUserId: number) {
  const row = db
    .prepare(`SELECT user_id, name, username, last_seen FROM bot_users WHERE user_id = ?`)
    .get(Number(targetUserId));

  if (!row) {
    return sendPanelMessage(ctx, adminUserId, '⚠️ User not found.', {
      reply_markup: {
        inline_keyboard: attachBackCancelRow([], 'admin:users', 'post:cancel')
      }
    });
  }

  const chCount = getUserTargets(row.user_id, 'channel').length;
  const grpCount = getUserTargets(row.user_id, 'group').length;
  const roleLabel = isEnvAdmin(row.user_id) ? 'Admin' : 'User';
  const usernameDisplay = row.username ? row.username : 'None';

  const profileText = [
    '👤 ইউজার প্রোফাইল',
    `• নাম: ${row.name || 'User'} (${roleLabel})`,
    `• Username: ${usernameDisplay} | ID: ${row.user_id}`,
    `• Channel: ${chCount} | Group: ${grpCount}`,
    `• সর্বশেষ সক্রিয়: ${row.last_seen || 'N/A'}`
  ].join('\n');

  return sendPanelMessage(ctx, adminUserId, profileText, {
    reply_markup: {
      inline_keyboard: attachBackCancelRow([], 'admin:users', 'post:cancel')
    }
  });
}

async function openEditBotEmojiMenu(ctx: any, userId: number) {
  const rows = db
    .prepare(
      `SELECT standard_emoji_key, standard_emoji, custom_emoji_id FROM bot_emoji_mappings ORDER BY updated_at DESC`
    )
    .all();

  if (!rows.length) {
    return sendPanelMessage(
      ctx,
      userId,
      '⚠️ No bot emoji mappings found to edit.\nUse /emoji to add one first.',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'admin:dash', 'post:cancel')
        }
      }
    );
  }

  const lines = ['✨ Select a mapped bot emoji to edit:', ''];
  rows.forEach((r: any, idx: number) => {
    lines.push(`${idx + 1}. ${r.standard_emoji} -> ID: ${r.custom_emoji_id}`);
  });

  const kbRows = rows.map((r: any) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`✏️ ${r.standard_emoji} (${r.custom_emoji_id})`),
      callback_data: `admin:pick_emoji:${encodeURIComponent(r.standard_emoji_key)}`,
      style: 'primary'
    })
  ]);

  return sendPanelMessage(ctx, userId, lines.join('\n'), {
    reply_markup: { inline_keyboard: attachBackCancelRow(kbRows, 'admin:dash', 'post:cancel') }
  });
}

async function openMyChannelsMenu(ctx: any, userId: number, editInPlace = false) {
  const allTargets = getUserTargets(userId);
  const spacer = 'ㅤ';
  const headerText = formatMessageTemplate('my_channels_header', {
    ...getCtxUserVars(ctx),
    total_targets: allTargets.length
  });
  const lines = [headerText, spacer, spacer];

  if (!allTargets.length) {
    lines.push(formatMessageTemplate('my_channels_empty', getCtxUserVars(ctx)));
  } else {
    allTargets.forEach((t: any, idx: number) => {
      const kind = t.chat_type === 'group' ? 'গ্রুপ' : 'চ্যানেল';
      lines.push(`${idx + 1}. ${kind} ${t.chat_id}`);
      lines.push(spacer, spacer);
    });
    lines.push('🗑️ মুছতে নিচের বাটন চাপুন 👇');
  }

  const inlineRows = allTargets.map((t: any) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`🗑️ Remove ${t.title}`),
      callback_data: `target:rm:${t.id}`,
      style: 'danger'
    })
  ]);

  const rendered = renderBotText(lines.join('\n'));
  const cbMsg = editInPlace && ctx.callbackQuery?.message;
  if (cbMsg) {
    try {
      return await sendWithStyleFallback(
        (o) => ctx.telegram.editMessageText(cbMsg.chat.id, cbMsg.message_id, undefined, rendered.text, o),
        {
          entities: rendered.entities.length ? rendered.entities : [],
          reply_markup: inlineRows.length ? { inline_keyboard: inlineRows } : { inline_keyboard: [] }
        }
      );
    } catch (err: any) {
      if (isMessageNotModifiedError(err)) return;
    }
  }

  return sendWithStyleFallback((o) => ctx.reply(rendered.text, o), {
    entities: rendered.entities.length ? rendered.entities : undefined,
    reply_markup: inlineRows.length ? { inline_keyboard: inlineRows } : undefined
  });
}

export async function registerForceSubEntry(
  telegramApi: any,
  chatId: string | null,
  username: string | null,
  inviteLink: string | null,
  customTitle: string | null = null
) {
  let finalChatId = String(chatId || '').trim();
  let finalUsername = username ? `@${String(username).replace(/^@/, '')}` : null;
  let finalInviteLink =
    inviteLink || (finalUsername ? `https://t.me/${finalUsername.slice(1)}` : null);
  let finalTitle = customTitle || finalUsername || finalChatId || 'Channel';

  const lookupTarget = finalChatId || finalUsername;
  if (lookupTarget && telegramApi) {
    try {
      const chatInfo = (await withTimeout(telegramApi.getChat(lookupTarget), 2500)) as any;
      if (chatInfo && chatInfo.id) finalChatId = String(chatInfo.id);
      if (chatInfo && chatInfo.title) finalTitle = chatInfo.title;
      if (chatInfo && chatInfo.username) {
        finalUsername = `@${chatInfo.username}`;
        if (!finalInviteLink) finalInviteLink = `https://t.me/${chatInfo.username}`;
      }
      if (chatInfo && chatInfo.invite_link && !finalInviteLink) {
        finalInviteLink = chatInfo.invite_link;
      }
    } catch (_) {}
  }

  if (!finalChatId && finalInviteLink) {
    finalChatId = finalInviteLink;
    finalTitle = customTitle || 'Private Channel';
  }

  if (!finalChatId) {
    return { ok: false as const, message: 'Invalid chat ID or link.' };
  }

  if (/^-?\d+$/.test(finalChatId) && telegramApi) {
    try {
      const reqLink = (await withTimeout(
        telegramApi.callApi('createChatInviteLink', {
          chat_id: finalChatId,
          creates_join_request: true
        }),
        3000
      )) as any;
      if (reqLink && reqLink.invite_link) {
        finalInviteLink = reqLink.invite_link;
      }
    } catch (_) {}
  }

  db.prepare(`
    INSERT OR REPLACE INTO force_sub_chats (chat_id, username, title, invite_link)
    VALUES (?, ?, ?, ?)
  `).run(finalChatId, finalUsername, finalTitle, finalInviteLink);

  return {
    ok: true as const,
    chatId: finalChatId,
    username: finalUsername,
    title: finalTitle,
    inviteLink: finalInviteLink
  };
}

// ---------------------------------------------------------------------------
// Video Downloader module
// ---------------------------------------------------------------------------
const DL_MAX_SIZE_MB = Number(process.env.MAX_FILE_MB || 49);
const DL_MAX_CONCURRENT = Math.max(
  1,
  Math.min(20, Number(process.env.MAX_PARALLEL || process.env.MAX_CONCURRENT_DOWNLOADS || 4))
);
const DL_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(os.tmpdir(), 'dl_jobs'));
const DL_CACHE_DB = path.resolve(process.env.CACHE_DB || path.join(path.dirname(DB_PATH), 'cache.db'));
const DL_UPDATE_EVERY_MS = 1500;
const DL_SEP = '❃──────✧❃✦❃✧──────❃';
const DL_SAD_REACTIONS = ['😢', '😭', '💔', '👎', '🤡', '🥱', '🤨', '😐', '🥴', '🙈', '🤷', '😨', '🤬', '💩', '😡'];

fs.mkdirSync(DL_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DL_CACHE_DB), { recursive: true });

export const dlRawCacheDb = new DatabaseSync(DL_CACHE_DB);
dlRawCacheDb.exec(`
  CREATE TABLE IF NOT EXISTS cache (
    cache_key TEXT PRIMARY KEY,
    kind TEXT,
    file_id TEXT
  )
`);

function dlCacheGet(cacheKey: string): [string, string] | null {
  const row = dlRawCacheDb
    .prepare('SELECT kind, file_id FROM cache WHERE cache_key = ?')
    .get(String(cacheKey)) as { kind: string; file_id: string } | undefined;
  return row ? [row.kind, row.file_id] : null;
}

function dlCachePut(cacheKey: string, kind: string, fileId: string) {
  dlRawCacheDb
    .prepare('INSERT OR REPLACE INTO cache (cache_key, kind, file_id) VALUES (?, ?, ?)')
    .run(String(cacheKey), String(kind), String(fileId));
}

const dlPending = new Map<string, any>();
const dlActiveJobs = new Map<string, AbortController>();
let dlActiveCount = 0;
const dlWaitQueue: Array<() => void> = [];

async function dlAcquireSlot() {
  if (dlActiveCount < DL_MAX_CONCURRENT) {
    dlActiveCount++;
    return;
  }
  await new Promise<void>((resolve) => dlWaitQueue.push(resolve));
  dlActiveCount++;
}

function dlReleaseSlot() {
  dlActiveCount = Math.max(0, dlActiveCount - 1);
  const next = dlWaitQueue.shift();
  if (next) next();
}

function dlWipe(folder: string) {
  if (!folder) return;
  fsPromises.rm(folder, { recursive: true, force: true }).catch(() => {});
}

function dlToken() {
  return crypto.randomBytes(5).toString('hex');
}

function dlExtractUrl(text = '') {
  const match = String(text || '').trim().match(/(?:https?:\/\/|www\.)[^\s<>]+/i);
  if (!match) return null;
  let value = match[0].replace(/[.,!?;:)\]}]+$/g, '');
  if (/^www\./i.test(value)) value = `https://${value}`;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function dlFmtMb(size: number) {
  if (!size) return '?';
  return `${(Number(size) / 1024 / 1024).toFixed(1)} MB`;
}

function dlProgressBar(percent: number) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.floor((p / 100) * 12);
  return '🟥'.repeat(filled) + '⬛'.repeat(12 - filled);
}

function dlMakeBtn(label: string, callbackData: string, style?: string) {
  return applyMappedEmojiToButton({
    text: label,
    callback_data: callbackData,
    ...(style ? { style } : {})
  });
}

async function dlReactRandom(ctx: any, message: any) {
  if (!message || !message.chat || !message.message_id) return;
  const emoji = DL_SAD_REACTIONS[Math.floor(Math.random() * DL_SAD_REACTIONS.length)];
  try {
    await ctx.telegram.callApi('setMessageReaction', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reaction: [{ type: 'emoji', emoji }]
    });
  } catch (_) {}
}

class DlStage {
  telegram: any;
  chatId: number;
  title: string;
  status: string;
  fake: boolean;
  jobId: string | null;
  percent: number;
  msg: any;
  timer: ReturnType<typeof setInterval> | null;
  running: boolean;
  last: string;

  constructor(
    telegram: any,
    chatId: number,
    title: string,
    status: string,
    fake = false,
    jobId: string | null = null
  ) {
    this.telegram = telegram;
    this.chatId = chatId;
    this.title = title;
    this.status = status;
    this.fake = fake;
    this.jobId = jobId;
    this.percent = 0.0;
    this.msg = null;
    this.timer = null;
    this.running = false;
    this.last = '';
  }

  rawText() {
    return `⁝ ${this.title} ⁝\n${DL_SEP}\n${dlProgressBar(this.percent)}\n⚡ ${this.percent.toFixed(
      0
    )}%\n${this.status}\n${DL_SEP}`;
  }

  markup() {
    if (!this.jobId) return undefined;
    return {
      inline_keyboard: [[makeTemplateButton('inl_dl_cancel', { callback_data: `dlcancel:${this.jobId}` })]]
    };
  }

  async begin() {
    this.percent = 0.0;
    const rendered = renderBotText(this.rawText());
    this.msg = await sendWithStyleFallback(
      (opts) => this.telegram.sendMessage(this.chatId, rendered.text, opts),
      {
        entities: rendered.entities.length ? rendered.entities : undefined,
        reply_markup: this.markup()
      }
    );
    this.last = this.rawText();
    this.running = true;
    this.timer = setInterval(() => {
      if (!this.running) return;
      if (this.fake) {
        this.percent += (90 - this.percent) * 0.2;
      }
      this.render().catch(() => {});
    }, DL_UPDATE_EVERY_MS);
  }

  async render() {
    if (!this.msg) return;
    const currentRaw = this.rawText();
    if (currentRaw === this.last) return;
    this.last = currentRaw;
    const rendered = renderBotText(currentRaw);
    await sendWithStyleFallback(
      (opts) =>
        this.telegram.editMessageText(this.chatId, this.msg.message_id, undefined, rendered.text, opts),
      {
        entities: rendered.entities.length ? rendered.entities : undefined,
        reply_markup: this.markup()
      }
    ).catch(() => {});
  }

  async end() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.percent = 100;
    await this.render();
    await new Promise((r) => setTimeout(r, 500));
    if (this.msg) {
      await this.telegram.deleteMessage(this.chatId, this.msg.message_id).catch(() => {});
      this.msg = null;
    }
  }

  async abort() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.msg) {
      await this.telegram.deleteMessage(this.chatId, this.msg.message_id).catch(() => {});
      this.msg = null;
    }
  }
}

function dlRunProcess(
  command: string,
  args: string[],
  opts: { signal?: AbortSignal; onLine?: (line: string) => void; cwd?: string } = {}
) {
  const { signal, onLine, cwd } = opts;
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    const abort = () => {
      try {
        child.kill('SIGTERM');
      } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    const emit = (chunk: Buffer) => {
      if (!onLine) return;
      for (const line of chunk.toString().split(/[\r\n]+/)) {
        const clean = line.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
        if (clean) onLine(clean);
      }
    };
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
      emit(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      emit(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new Error('Download cancelled'));
      if (code !== 0)
        return reject(new Error((stderr || stdout || `${command} exited ${code}`).slice(-1500)));
      resolve({ stdout, stderr });
    });
  });
}

async function dlInspectInfo(url: string) {
  const { stdout } = await dlRunProcess('yt-dlp', [
    '--dump-single-json',
    '--skip-download',
    '--no-warnings',
    '--no-playlist',
    '--socket-timeout',
    '30',
    url
  ]);
  const info = JSON.parse(stdout);
  const duration = Number(info.duration || 0);
  const byHeight = new Map<number, number>();

  for (const f of info.formats || []) {
    const h = Number(f.height || 0);
    if (!h || !f.vcodec || f.vcodec === 'none') continue;
    let size = Number(f.filesize || f.filesize_approx || 0);
    if (!size && f.tbr && duration) {
      size = ((Number(f.tbr) * 1000) / 8) * duration;
    }
    if ((!f.acodec || f.acodec === 'none') && duration) {
      size = (size || 0) + ((128 * 1000) / 8) * duration;
    }
    const prev = byHeight.get(h);
    if (!prev || (size || 0) > (prev || 0)) {
      byHeight.set(h, size || 0);
    }
  }

  const heights = [...byHeight.keys()].sort((a, b) => b - a);
  let chosen = heights;
  if (heights.length >= 3) {
    chosen = [heights[0], heights[Math.floor(heights.length / 2)], heights[heights.length - 1]];
  }

  return {
    title: String(info.title || 'Video').slice(0, 80),
    videoId: `${info.extractor_key || 'x'}:${info.id || url}`,
    qualities: chosen.map((h) => ({ height: h, size: byHeight.get(h) || 0 }))
  };
}

async function dlGetDuration(file: string): Promise<number> {
  const { stdout } = await dlRunProcess('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'json',
    file
  ]);
  const parsed = JSON.parse(stdout);
  const dur = Number(parsed?.format?.duration || 0);
  if (!Number.isFinite(dur) || dur <= 0) throw new Error('Invalid duration');
  return dur;
}

async function dlDownloadFile(
  url: string,
  mode: string,
  height: number | null,
  folder: string,
  stage: DlStage,
  signal: AbortSignal
) {
  const outtmpl = path.join(folder, '%(title).80s.%(ext)s');
  const args = [
    '--newline',
    '--no-warnings',
    '--no-playlist',
    '--socket-timeout',
    '30',
    '--output',
    outtmpl
  ];

  if (mode === 'a') {
    args.push(
      '--format',
      'bestaudio/best',
      '--extract-audio',
      '--audio-format',
      'mp3',
      '--audio-quality',
      '192K'
    );
  } else {
    const h = Number(height || 720);
    args.push(
      '--format',
      `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
      '--merge-output-format',
      'mp4'
    );
  }

  args.push(url);

  await dlRunProcess('yt-dlp', args, {
    signal,
    cwd: folder,
    onLine(line) {
      const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      if (pctMatch) {
        stage.percent = Math.max(0, Math.min(100, Number(pctMatch[1])));
      }
    }
  });

  const entries = await fsPromises.readdir(folder);
  const files: Array<{ full: string; size: number }> = [];
  for (const name of entries) {
    const full = path.join(folder, name);
    const st = await fsPromises.stat(full).catch(() => null);
    if (st && st.isFile()) files.push({ full, size: st.size });
  }
  files.sort((a, b) => b.size - a.size);
  return files[0]?.full || null;
}

async function dlCompressVideo(
  src: string,
  dst: string,
  targetMb: number,
  stage: DlStage,
  signal: AbortSignal
) {
  const duration = await dlGetDuration(src);
  const audioKbps = 96;
  const videoKbps = Math.max(Math.floor((targetMb * 8 * 1024) / duration) - audioKbps, 100);

  await dlRunProcess(
    'ffmpeg',
    [
      '-y',
      '-i',
      src,
      '-c:v',
      'libx264',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${videoKbps}k`,
      '-bufsize',
      `${videoKbps * 2}k`,
      '-preset',
      'veryfast',
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      dst
    ],
    {
      signal,
      onLine(line) {
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m && duration > 0) {
          const doneSec = Number(m[1]) / (line.startsWith('out_time_us=') ? 1000000 : 1000);
          stage.percent = Math.max(0, Math.min(100, (doneSec * 100) / duration));
        }
      }
    }
  );
}

async function dlUploadFile(
  ctx: any,
  filePath: string,
  chatId: number,
  stage: DlStage,
  asAudio: boolean,
  signal: AbortSignal
) {
  const total = (await fsPromises.stat(filePath)).size;
  let sent = 0;
  const source = fsSync.createReadStream(filePath);
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      if (signal?.aborted) {
        cb(new Error('Download cancelled'));
        return;
      }
      sent += chunk.length;
      if (total > 0) stage.percent = (sent * 100) / total;
      cb(null, chunk);
    }
  });
  source.on('error', (err) => meter.destroy(err));
  source.pipe(meter);

  const fieldName = asAudio ? 'audio' : 'video';
  const extra = asAudio ? {} : { supports_streaming: true };
  const sentMsg: any = asAudio
    ? await ctx.telegram.sendAudio(
        chatId,
        Input.fromReadableStream(meter, path.basename(filePath)),
        extra
      )
    : await ctx.telegram.sendVideo(
        chatId,
        Input.fromReadableStream(meter, path.basename(filePath)),
        extra
      );

  const mediaObj = sentMsg?.[fieldName] || {};
  return mediaObj.file_id || null;
}

setInterval(() => {
  const cutoff = Date.now() - 2 * 3600 * 1000;
  fsPromises
    .readdir(DL_DIR)
    .then(async (names) => {
      for (const name of names) {
        const full = path.join(DL_DIR, name);
        const st = await fsPromises.stat(full).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          dlWipe(full);
        }
      }
    })
    .catch(() => {});
}, 1800 * 1000);

export function configureBotHandlers(bot: Telegraf<any>): void {

  bot.on('chat_join_request', async (ctx: any) => {
    const req = ctx.chatJoinRequest;
    if (!req || !req.chat || !req.from) return;
    const chatId = String(req.chat.id);
    const userId = Number(req.from.id);
    const reqLink =
      req.invite_link && req.invite_link.invite_link ? String(req.invite_link.invite_link) : null;

    recordBotUser(req.from);
    recordJoinRequest(chatId, userId, reqLink);

    if (reqLink) {
      runInBackground(() => {
        db.prepare(`UPDATE force_sub_chats SET invite_link = ? WHERE chat_id = ?`).run(
          reqLink,
          chatId
        );
      });
    }
  });

  bot.on('chat_member', async (ctx: any) => {
    const upd = ctx.chatMember;
    if (!upd || !upd.chat || !upd.new_chat_member || !upd.new_chat_member.user) return;
    const chatId = String(upd.chat.id);
    const uid = Number(upd.new_chat_member.user.id);
    const status = upd.new_chat_member.status;

    if (['member', 'administrator', 'creator', 'left', 'kicked'].includes(status)) {
      clearPendingJoinRequest(chatId, uid);
    }
  });

  bot.use(async (ctx: any, next) => {
    const userId = ctx.from && ctx.from.id;
    if (!userId) return next();

    recordBotUser(ctx.from);

    if (isUserBanned(userId)) {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery().catch(() => {});
      }
      return;
    }

    if (isEnvAdmin(userId)) {
      return next();
    }

    if (ctx.callbackQuery && ctx.callbackQuery.data === 'fsub:verify') {
      return next();
    }

    const missing = await getMissingForceSubChannels(ctx, userId);
    if (missing.length > 0) {
      return sendForceSubPrompt(ctx, userId, false, missing);
    }

    return next();
  });

  bot.command('admin', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const chatId = ctx.chat && ctx.chat.id;
    deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);
    saveDraft(userId, { step: 'idle', pending_bot_emoji: null, btn_draft: {} });
    return openAdminDashboard(ctx, userId);
  });

  bot.command('emoji', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const chatId = ctx.chat && ctx.chat.id;
    deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);

    saveDraft(userId, {
      step: 'emoji_loop_target',
      pending_bot_emoji: null
    });

    return sendPanelMessage(
      ctx,
      userId,
      '✨ ইমোজি ম্যাপিং চালু: সাধারণ ইমোজি পাঠান (Cancel না করা পর্যন্ত চলবে):',
      {
        reply_markup: {
          inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
        }
      }
    );
  });

  bot.command('emojilist', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const rows = db
      .prepare(`SELECT standard_emoji, custom_emoji_id FROM bot_emoji_mappings ORDER BY updated_at DESC`)
      .all();

    if (!rows.length) {
      return sendPanelMessage(ctx, userId, 'No bot emoji mappings saved yet.', buildMainKeyboard());
    }

    const lines = rows.map((r: any) => `${r.standard_emoji} : ${r.custom_emoji_id}`).join('\n');
    return sendPanelMessage(ctx, userId, `Saved Bot Emoji Mappings:\n${lines}`, buildMainKeyboard());
  });

  bot.command('delemoji', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/).slice(1);
    if (!parts[0]) {
      return sendPanelMessage(ctx, userId, 'Usage: /delemoji <normal_emoji>', buildMainKeyboard());
    }
    const key = normKey(parts[0]);
    const res = db.prepare(`DELETE FROM bot_emoji_mappings WHERE standard_emoji_key = ?`).run(key);
    invalidateEmojiCache();
    return sendPanelMessage(
      ctx,
      userId,
      res.changes > 0 ? `Deleted bot emoji mapping: ${parts[0]}` : `Not found: ${parts[0]}`,
      buildMainKeyboard()
    );
  });

  bot.command('connect', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/).slice(1);
    const firstArg = parts[0] || '';
    const secondArg = parts[1] || '';

    if (!firstArg) {
      return sendPanelMessage(
        ctx,
        userId,
        'Usage: /connect <chat_id> <username>\nOr share a private channel post link.',
        buildMainKeyboard()
      );
    }

    let chatId: string | null = null;
    let username: string | null = null;
    let inviteLink: string | null = null;

    const parsedFirst = parseTelegramLinkOrId(firstArg);
    if (parsedFirst) {
      chatId = parsedFirst.chatId;
      username = parsedFirst.username;
      inviteLink = parsedFirst.inviteLink;
    }

    if (secondArg) {
      const parsedSecond = parseTelegramLinkOrId(secondArg);
      if (parsedSecond && parsedSecond.inviteLink && !parsedSecond.username) {
        inviteLink = parsedSecond.inviteLink;
      } else {
        const cleanU = secondArg.startsWith('@') ? secondArg : `@${secondArg}`;
        if (/^@[A-Za-z0-9_]{3,}$/.test(cleanU)) {
          username = cleanU;
          if (!inviteLink) inviteLink = `https://t.me/${cleanU.slice(1)}`;
          if (!chatId) chatId = cleanU;
        }
      }
    }

    const saved = await registerForceSubEntry(ctx.telegram, chatId, username, inviteLink);
    if (!saved.ok) {
      return sendPanelMessage(ctx, userId, 'Usage: /connect <chat_id> <username>', buildMainKeyboard());
    }

    return sendPanelMessage(
      ctx,
      userId,
      `✅ কানেক্ট হয়েছে: ${saved.title} | ID: ${saved.chatId}`,
      buildMainKeyboard()
    );
  });

  bot.command('disconnect', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const parts = (ctx.message.text || '').trim().split(/\s+/).slice(1);
    const targetRaw = (parts[0] || '').trim();

    if (!targetRaw) {
      return sendPanelMessage(ctx, userId, 'Usage: /disconnect <chat_id>', buildMainKeyboard());
    }

    const parsed = parseTelegramLinkOrId(targetRaw);
    const candidates = new Set([targetRaw]);
    if (parsed?.chatId) candidates.add(String(parsed.chatId));
    if (parsed?.username) candidates.add(String(parsed.username));
    if (parsed?.inviteLink) candidates.add(String(parsed.inviteLink));

    let totalChanges = 0;
    for (const c of candidates) {
      const res = db
        .prepare(
          `DELETE FROM force_sub_chats WHERE chat_id = ? OR LOWER(username) = LOWER(?) OR invite_link = ?`
        )
        .run(String(c), String(c), String(c));
      totalChanges += Number(res.changes || 0);
    }

    if (totalChanges > 0) {
      return sendPanelMessage(ctx, userId, `✅ ডিসকানেক্ট হয়েছে: ${targetRaw}`, buildMainKeyboard());
    }
    return sendPanelMessage(ctx, userId, `⚠️ লিস্টে পাওয়া যায়নি: ${targetRaw}`, buildMainKeyboard());
  });

  bot.command(['start', 'help'], async (ctx: any) => {
    const userId = ctx.from.id;

    const missing = await getMissingForceSubChannels(ctx, userId);
    if (missing.length > 0) {
      return sendForceSubPrompt(ctx, userId, false, missing);
    }

    await clearDraftAndMessagesNow(ctx, userId);

    return sendPanelMessage(
      ctx,
      userId,
      formatMessageTemplate('welcome_verified', getCtxUserVars(ctx)),
      buildMainKeyboard()
    );
  });

  bot.command('addemoji', async (ctx: any) => {
    const userId = ctx.from.id;
    if (!isEnvAdmin(userId)) return;
    const chatId = ctx.chat && ctx.chat.id;
    deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);
    saveDraft(userId, { step: 'adding_emojis', pending_bot_emoji: null });
    return sendPanelMessage(
      ctx,
      userId,
      '✨ প্যাক থেকে কাস্টম ইমোজি পাঠান; পুরো প্যাক ইমপোর্ট হবে (শেষ করতে /cancel)।',
      {
        reply_markup: {
          inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
        }
      }
    );
  });

  bot.command('cancel', async (ctx: any) => {
    const userId = ctx.from.id;
    const chatId = ctx.chat && ctx.chat.id;
    deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);
    await clearDraftAndMessagesNow(ctx, userId, chatId);

    return sendPanelMessage(
      ctx,
      userId,
      formatMessageTemplate('cancelled', getCtxUserVars(ctx)),
      buildMainKeyboard()
    );
  });

  bot.on('callback_query', async (ctx: any, next) => {
    const userId = ctx.from.id;
    const data = ctx.callbackQuery.data || '';
    if (/^(?:dlv|dla|dlcancel|songcancel|songpick|canceljob|cancel|fmt|mode):/.test(data))
      return next();

    if (data === 'fsub:verify') {
      const missing = await getMissingForceSubChannels(ctx, userId);
      if (missing.length > 0) {
        return sendForceSubPrompt(ctx, userId, true, missing);
      }
      await ctx.answerCbQuery().catch(() => {});
      if (ctx.callbackQuery.message) {
        deleteMsgBackground(
          ctx,
          ctx.callbackQuery.message.chat.id,
          ctx.callbackQuery.message.message_id
        );
      }
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('welcome_verified', getCtxUserVars(ctx)),
        buildMainKeyboard()
      );
    }

    if (data === 'admin:dash') {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      saveDraft(userId, { step: 'idle', pending_bot_emoji: null });
      return openAdminDashboard(ctx, userId);
    }

    if (data === 'admin:fsub') {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      return openAdminForceSubMenu(ctx, userId);
    }

    if (data.startsWith('admin:fsub_rm:')) {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      const targetChatId = decodeURIComponent(data.replace('admin:fsub_rm:', ''));
      db.prepare(`DELETE FROM force_sub_chats WHERE chat_id = ?`).run(String(targetChatId));
      ctx.answerCbQuery().catch(() => {});
      return openAdminForceSubMenu(ctx, userId);
    }

    if (data === 'admin:users') {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      return openAllUsersList(ctx, userId);
    }

    if (data.startsWith('admin:user_profile:')) {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      const targetUid = Number(data.replace('admin:user_profile:', ''));
      return openUserProfileView(ctx, userId, targetUid);
    }

    if (data === 'admin:edit_bot_emoji') {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      return openEditBotEmojiMenu(ctx, userId);
    }

    if (data.startsWith('admin:pick_emoji:')) {
      if (!isEnvAdmin(userId)) return ctx.answerCbQuery().catch(() => {});
      ctx.answerCbQuery().catch(() => {});
      const encodedKey = data.replace('admin:pick_emoji:', '');
      const key = decodeURIComponent(encodedKey);
      const existing = getBotManualMappingByKey(key);
      if (!existing) {
        return openEditBotEmojiMenu(ctx, userId);
      }

      saveDraft(userId, {
        step: 'await_edit_bot_emoji_id',
        pending_bot_emoji: existing.standard_emoji
      });

      return sendPanelMessage(
        ctx,
        userId,
        `✏️ Editing ${existing.standard_emoji} (Current ID: ${existing.custom_emoji_id})\nSend the new premium emoji ID or custom emoji:`,
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'admin:edit_bot_emoji', 'post:cancel')
          }
        }
      );
    }

    if (data.startsWith('target:rm:')) {
      const rowId = Number(data.replace('target:rm:', ''));
      const existing = getUserTargetById(userId, rowId);
      if (!existing) {
        ctx.answerCbQuery().catch(() => {});
        return;
      }
      removeUserTarget(userId, rowId);
      ctx.answerCbQuery().catch(() => {});
      return openMyChannelsMenu(ctx, userId, true);
    }

    if (data.startsWith('send:to:')) {
      const rowId = Number(data.replace('send:to:', ''));
      const target = getUserTargetById(userId, rowId);
      if (!target) {
        ctx.answerCbQuery().catch(() => {});
        return;
      }
      ctx.answerCbQuery().catch(() => {});
      return forwardBotPostToTarget(ctx, userId, target);
    }

    if (data === 'post:delete_sent') {
      return deleteSentPostFromTarget(ctx, userId);
    }

    if (data === 'post:preview_chat') {
      const draft = getOrCreateDraft(userId);
      const hasContent =
        Boolean((draft.rendered_text || draft.raw_text || '').trim()) ||
        (draft.media_type !== 'none' && Boolean(draft.media_file_id));

      if (!hasContent) {
        await ctx.answerCbQuery().catch(() => {});
        return;
      }

      await ctx.answerCbQuery().catch(() => {});
      return sendCleanPreviewMessage(ctx, userId);
    }

    if (data === 'post:refresh') {
      const draft = getOrCreateDraft(userId);
      if (!draft.raw_text) {
        await ctx.answerCbQuery().catch(() => {});
        return;
      }
      const baseEntities = Array.isArray(draft.raw_entities) ? draft.raw_entities : [];
      const enrichedText = injectSmartKeywordEmojis(draft.raw_text, baseEntities);
      const spans = findOrdinaryEmojiSpans(enrichedText, baseEntities);
      if (!spans.length) {
        await ctx.answerCbQuery().catch(() => {});
        return;
      }
      const res = transformPostEmojis(draft.raw_text, draft.raw_entities, {
        isRefresh: true,
        usedCombinations: draft.used_combinations
      });
      incrementUserUses(userId);
      saveDraft(userId, {
        step: 'preview',
        rendered_text: res.text,
        rendered_entities: res.entities,
        used_combinations: [...draft.used_combinations, res.combinationKey].slice(-80)
      });
      await ctx.answerCbQuery().catch(() => {});
      return upsertPostEditorMessage(ctx, userId);
    }

    ctx.answerCbQuery().catch(() => {});

    if (data === 'btn:add_menu') {
      return openAddButtonTypeMenu(ctx, userId);
    }

    if (data === 'btn:arrange_menu') {
      return openArrangeButtonsMenu(ctx, userId);
    }

    if (data.startsWith('btn:noop:')) {
      return;
    }

    if (data.startsWith('btn:layout_row:')) {
      const pickedRow = sanitizePerRow(data.replace('btn:layout_row:', ''));
      const draft = getOrCreateDraft(userId);
      const updatedButtons = (draft.custom_buttons || []).map((b: any) => ({
        ...b,
        per_row: pickedRow
      }));
      saveDraft(userId, {
        step: 'arrange_buttons',
        custom_buttons: updatedButtons,
        btn_draft: { ...(draft.btn_draft || {}), layout_per_row: pickedRow }
      });
      return openArrangeButtonsMenu(ctx, userId);
    }

    if (data.startsWith('btn:move_up:')) {
      const idx = Number(data.replace('btn:move_up:', ''));
      const draft = getOrCreateDraft(userId);
      const list = [...(draft.custom_buttons || [])];
      if (idx > 0 && idx < list.length) {
        const tmp = list[idx - 1];
        list[idx - 1] = list[idx];
        list[idx] = tmp;
        saveDraft(userId, { step: 'arrange_buttons', custom_buttons: list });
      }
      return openArrangeButtonsMenu(ctx, userId);
    }

    if (data.startsWith('btn:move_down:')) {
      const idx = Number(data.replace('btn:move_down:', ''));
      const draft = getOrCreateDraft(userId);
      const list = [...(draft.custom_buttons || [])];
      if (idx >= 0 && idx < list.length - 1) {
        const tmp = list[idx + 1];
        list[idx + 1] = list[idx];
        list[idx] = tmp;
        saveDraft(userId, { step: 'arrange_buttons', custom_buttons: list });
      }
      return openArrangeButtonsMenu(ctx, userId);
    }

    if (data === 'btn:pick_type:copy') {
      const cur = getOrCreateDraft(userId);
      const keepLayout =
        cur.btn_draft && cur.btn_draft.layout_per_row ? cur.btn_draft.layout_per_row : 1;
      saveDraft(userId, {
        step: 'await_btn_name',
        btn_draft: { type: 'copy', style: 'primary', per_row: keepLayout, layout_per_row: keepLayout }
      });
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('ask_btn_name_copy', getCtxUserVars(ctx)),
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
          }
        }
      );
    }

    if (data === 'btn:pick_type:link') {
      const cur = getOrCreateDraft(userId);
      const keepLayout =
        cur.btn_draft && cur.btn_draft.layout_per_row ? cur.btn_draft.layout_per_row : 1;
      saveDraft(userId, {
        step: 'await_btn_name',
        btn_draft: { type: 'link', style: 'success', per_row: keepLayout, layout_per_row: keepLayout }
      });
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('ask_btn_name_link', getCtxUserVars(ctx)),
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
          }
        }
      );
    }

    if (data === 'btn:back_to_name') {
      const cur = getOrCreateDraft(userId);
      const bd = cur.btn_draft || {};
      const btnType = bd.type === 'copy' ? 'copy' : 'link';
      saveDraft(userId, {
        step: 'await_btn_name',
        btn_draft: { ...bd, type: btnType }
      });
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate(btnType === 'copy' ? 'ask_btn_name_copy' : 'ask_btn_name_link', getCtxUserVars(ctx)),
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
          }
        }
      );
    }

    if (data === 'btn:back_to_value') {
      const cur = getOrCreateDraft(userId);
      const bd = cur.btn_draft || {};
      const btnType = bd.type === 'copy' ? 'copy' : 'link';
      saveDraft(userId, {
        step: btnType === 'copy' ? 'await_btn_copy_text' : 'await_btn_url',
        btn_draft: bd
      });
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate(btnType === 'copy' ? 'ask_btn_copy_text' : 'ask_btn_url', getCtxUserVars(ctx)),
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:back_to_name', 'post:cancel')
          }
        }
      );
    }

    if (data.startsWith('btn:pick_color:')) {
      const chosenColor = sanitizeButtonStyle(data.replace('btn:pick_color:', ''));
      const draft = getOrCreateDraft(userId);
      const bd = draft.btn_draft || {};

      if (!bd.text || (!bd.copy_text && !bd.url)) {
        return openAddButtonTypeMenu(ctx, userId);
      }

      const defaultRow = sanitizePerRow(
        bd.layout_per_row || (draft.custom_buttons[0] && draft.custom_buttons[0].per_row) || 1
      );
      const newBtn = {
        type: bd.type || 'link',
        style: chosenColor,
        per_row: defaultRow,
        text: bd.text,
        copy_text: bd.copy_text || undefined,
        url: bd.url || undefined,
        icon_custom_emoji_id: bd.icon_custom_emoji_id || null
      };

      const nextButtons = [...(draft.custom_buttons || []), newBtn];
      saveDraft(userId, {
        step: 'btn_added_menu',
        custom_buttons: nextButtons,
        btn_draft: { layout_per_row: defaultRow }
      });

      return sendPanelMessage(
        ctx,
        userId,
        `✅ বাটন যোগ হয়েছে (${newBtn.style.toUpperCase()} | মোট: ${nextButtons.length})। আরও যোগ করবেন নাকি Done?`,
        { reply_markup: buildAddMoreOrDoneKeyboard() }
      );
    }

    if (data === 'btn:add_more') {
      return openAddButtonTypeMenu(ctx, userId);
    }

    if (data === 'btn:done') {
      saveDraft(userId, { step: 'preview', btn_draft: {} });
      return upsertPostEditorMessage(ctx, userId);
    }

    if (data === 'post:back_to_input') {
      return openCreatePostInputStep(ctx, userId, true);
    }

    if (data === 'post:now_menu') {
      return openPostNowMenu(ctx, userId);
    }

    if (data === 'post:direct_choose') {
      return openChannelSelectionStep(ctx, userId);
    }

    if (data === 'post:back_manager') {
      const cur = getOrCreateDraft(userId);
      const hasPost =
        Boolean((cur.rendered_text || cur.raw_text || '').trim()) ||
        (cur.media_type !== 'none' && Boolean(cur.media_file_id));
      if (!hasPost) {
        return openCreatePostInputStep(ctx, userId, false);
      }
      saveDraft(userId, { step: 'preview', btn_draft: {} });
      return upsertPostEditorMessage(ctx, userId);
    }

    if (data === 'post:cancel') {
      const cur = getOrCreateDraft(userId);
      const hadPanel = Boolean(cur.panel_message_id);
      if (hadPanel) {
        await sendPanelMessage(
          ctx,
          userId,
          formatMessageTemplate('cancelled', getCtxUserVars(ctx)),
          { reply_markup: { inline_keyboard: [] } }
        ).catch(() => {});
        await clearDraftAndMessagesNow(ctx, userId);
        return;
      }
      await clearDraftAndMessagesNow(ctx, userId);
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('cancelled', getCtxUserVars(ctx)),
        buildMainKeyboard()
      );
    }
  });

  const matchesKeyboardBtn = (incomingKey: string, btnKey: string, fallbackKey: string) =>
    Boolean(incomingKey) &&
    (incomingKey === normalizeButtonCompareKey(getButtonCombinedText(btnKey)) ||
      incomingKey === fallbackKey);

  bot.on('message', async (ctx: any, next) => {
    const userId = ctx.from.id;
    const msg = ctx.message;
    const chatId = ctx.chat && ctx.chat.id;
    const draft = getOrCreateDraft(userId);
    const incomingText = (msg.text || '').trim();
    const incomingPanelKey = normalizeButtonCompareKey(incomingText);
    const isCreatePostBtn = matchesKeyboardBtn(incomingPanelKey, 'kb_create_post', 'create post');
    const isVideoDownloaderBtn = matchesKeyboardBtn(
      incomingPanelKey,
      'kb_video_downloader',
      'video downloader'
    );
    const isMyAccountBtn = matchesKeyboardBtn(incomingPanelKey, 'kb_my_account', 'my account');
    const isMyChannelBtn = matchesKeyboardBtn(incomingPanelKey, 'kb_my_channel', 'my channel');
    const isHelpGuideBtn =
      matchesKeyboardBtn(incomingPanelKey, 'kb_help_guide', 'help and guide') ||
      incomingPanelKey === 'help guide';

    if (downloaderModeUsers.has(userId) && !isCreatePostBtn && !isVideoDownloaderBtn && !isMyAccountBtn && !isMyChannelBtn && !isHelpGuideBtn) {
      return next();
    }

    if (isVideoDownloaderBtn) {
      downloaderModeUsers.add(userId);
      deleteMsgBackground(ctx, chatId, msg.message_id);
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('downloader_activated', getCtxUserVars(ctx)),
        buildMainKeyboard()
      );
    }

    if (isCreatePostBtn) {
      downloaderModeUsers.delete(userId);
      deleteMsgBackground(ctx, chatId, msg.message_id);
      const missing = await getMissingForceSubChannels(ctx, userId);
      if (missing.length > 0) return sendForceSubPrompt(ctx, userId, false, missing);
      if (getUserTargets(userId).length === 0) {
        return sendPanelMessage(
          ctx,
          userId,
          formatMessageTemplate('create_post_no_target', getCtxUserVars(ctx)),
          buildMainKeyboard()
        );
      }
      return openCreatePostInputStep(ctx, userId, false);
    }

    if (isMyAccountBtn) {
      downloaderModeUsers.delete(userId);
      deleteMsgBackground(ctx, chatId, msg.message_id);
      if (draft.step !== 'idle' && draft.step !== 'preview' && draft.step !== 'posted' && draft.step !== 'deleted') {
        saveDraft(userId, { step: 'idle', btn_draft: {}, pending_bot_emoji: null });
      }
      const chCount = getUserTargets(userId, 'channel').length;
      const grpCount = getUserTargets(userId, 'group').length;
      const infoText = formatMessageTemplate('my_account', {
        ...getCtxUserVars(ctx),
        channels: chCount,
        groups: grpCount
      });
      return sendPanelMessage(ctx, userId, infoText, buildMainKeyboard());
    }

    if (isMyChannelBtn) {
      downloaderModeUsers.delete(userId);
      deleteMsgBackground(ctx, chatId, msg.message_id);
      if (draft.step !== 'idle' && draft.step !== 'preview' && draft.step !== 'posted' && draft.step !== 'deleted') {
        saveDraft(userId, { step: 'idle', btn_draft: {}, pending_bot_emoji: null });
      }
      return openMyChannelsMenu(ctx, userId);
    }

    if (isHelpGuideBtn) {
      downloaderModeUsers.delete(userId);
      deleteMsgBackground(ctx, chatId, msg.message_id);
      return openHelpAndGuide(ctx, userId);
    }

    if (msg.chat_shared) {
      const shared = msg.chat_shared;
      const pickedChatId = String(shared.chat_id);
      const expectedType = Number(shared.request_id) === 102 ? 'group' : 'channel';
      deleteMsgBackground(ctx, chatId, msg.message_id);

      const check = await verifyBotAdminInChat(ctx, pickedChatId);
      if (!check.ok) {
        const errText = formatMessageTemplate('target_admin_error', {
          ...getCtxUserVars(ctx),
          target_type: expectedType
        });
        await sendPanelMessage(ctx, userId, errText, buildMainKeyboard());
        return;
      }

      const title =
        shared.title ||
        (check.chat && (check.chat.title || check.chat.username)) ||
        pickedChatId;
      const username = shared.username
        ? `@${String(shared.username).replace(/^@/, '')}`
        : check.chat && check.chat.username
          ? `@${String(check.chat.username).replace(/^@/, '')}`
          : null;

      db.prepare(`
        INSERT OR REPLACE INTO user_targets (user_id, chat_id, chat_type, title, username, created_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
      `).run(Number(userId), pickedChatId, expectedType, title, username);

      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('target_added_success', {
          ...getCtxUserVars(ctx),
          target_type: expectedType === 'group' ? 'Group' : 'Channel',
          target_title: title
        }),
        buildMainKeyboard()
      );
    }

    if (draft.step === 'await_btn_name') {
      const rawBtnName = (msg.text || '').trim();
      deleteMsgBackground(ctx, chatId, msg.message_id);

      if (!rawBtnName) {
        return sendPanelMessage(ctx, userId, '⚠️ সঠিক বাটনের নাম লিখুন:', {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
          }
        });
      }

      const entities = msg.entities || [];
      const customEnt = entities.find((e: any) => e.type === 'custom_emoji' && e.custom_emoji_id);
      const spans = findOrdinaryEmojiSpans(rawBtnName, entities);
      let iconId = customEnt ? String(customEnt.custom_emoji_id) : null;
      if (!iconId && spans.length > 0) {
        iconId = resolvePremiumEmojiIdForButtonSpan(spans[0].emoji);
      }

      const btnType = (draft.btn_draft && draft.btn_draft.type) || 'link';
      const btnStyle =
        (draft.btn_draft && draft.btn_draft.style) || (btnType === 'copy' ? 'primary' : 'success');
      const keepLayout = (draft.btn_draft && draft.btn_draft.layout_per_row) || 1;

      saveDraft(userId, {
        step: btnType === 'copy' ? 'await_btn_copy_text' : 'await_btn_url',
        btn_draft: {
          type: btnType,
          style: btnStyle,
          per_row: keepLayout,
          layout_per_row: keepLayout,
          text: rawBtnName,
          icon_custom_emoji_id: iconId
        }
      });

      if (btnType === 'copy') {
        return sendPanelMessage(
          ctx,
          userId,
          formatMessageTemplate('ask_btn_copy_text', getCtxUserVars(ctx)),
          {
            reply_markup: {
              inline_keyboard: attachBackCancelRow([], 'btn:back_to_name', 'post:cancel')
            }
          }
        );
      }

      return sendPanelMessage(ctx, userId, formatMessageTemplate('ask_btn_url', getCtxUserVars(ctx)), {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'btn:back_to_name', 'post:cancel')
        }
      });
    }

    if (draft.step === 'await_btn_copy_text') {
      const copyVal = (msg.text || '').trim();
      deleteMsgBackground(ctx, chatId, msg.message_id);

      if (!copyVal) {
        return sendPanelMessage(ctx, userId, '⚠️ কপি টেক্সট লিখুন:', {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:back_to_name', 'post:cancel')
          }
        });
      }

      return openButtonColorMenu(ctx, userId, { copy_text: copyVal });
    }

    if (draft.step === 'await_btn_url') {
      const urlVal = (msg.text || '').trim();
      deleteMsgBackground(ctx, chatId, msg.message_id);

      if (!/^https?:\/\/\S+$/i.test(urlVal)) {
        return sendPanelMessage(
          ctx,
          userId,
          '⚠️ সঠিক লিংক দিন (http:// বা https:// দিয়ে শুরু):',
          {
            reply_markup: {
              inline_keyboard: attachBackCancelRow([], 'btn:back_to_name', 'post:cancel')
            }
          }
        );
      }

      return openButtonColorMenu(ctx, userId, { url: urlVal });
    }

    if (draft.step === 'emoji_loop_target' || draft.step === 'emoji_loop_id') {
      const txt = (msg.text || '').trim();
      deleteMsgBackground(ctx, chatId, msg.message_id);

      if (/^\/cancel(\s|$)/i.test(txt)) {
        saveDraft(userId, { step: 'idle', pending_bot_emoji: null, panel_message_id: null, panel_is_media: 0 });
        return sendPanelMessage(ctx, userId, '❌ Emoji mode cancelled.', buildMainKeyboard());
      }

      if (draft.step === 'emoji_loop_target') {
        const spans = findOrdinaryEmojiSpans(txt, []);
        const targetEmoji = spans[0] ? spans[0].emoji : txt;
        if (!targetEmoji) {
          return sendPanelMessage(
            ctx,
            userId,
            '⚠️ Emoji loop active! Send a normal emoji (or tap Cancel):',
            {
              reply_markup: {
                inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
              }
            }
          );
        }

        saveDraft(userId, {
          step: 'emoji_loop_id',
          pending_bot_emoji: targetEmoji
        });

        return sendPanelMessage(
          ctx,
          userId,
          `✨ ইমোজি: ${targetEmoji} — এবার Premium Emoji ID বা কাস্টম ইমোজি পাঠান:`,
          {
            reply_markup: {
              inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
            }
          }
        );
      }

      if (draft.step === 'emoji_loop_id') {
        const entities = msg.entities || [];
        const customEnt = entities.find((e: any) => e.type === 'custom_emoji' && e.custom_emoji_id);
        let customEmojiId: string | null = null;
        let fallbackEmoji = draft.pending_bot_emoji || '✨';

        if (customEnt) {
          customEmojiId = String(customEnt.custom_emoji_id);
          fallbackEmoji =
            txt.slice(customEnt.offset, customEnt.offset + customEnt.length) || fallbackEmoji;
        } else if (/^\d+$/.test(txt)) {
          customEmojiId = txt;
        }

        if (!customEmojiId) {
          return sendPanelMessage(
            ctx,
            userId,
            '⚠️ Invalid ID/emoji! Send a numeric premium emoji ID or custom emoji (or tap Cancel):',
            {
              reply_markup: {
                inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
              }
            }
          );
        }

        const stdEmoji = draft.pending_bot_emoji || '✨';
        const key = normKey(stdEmoji);

        db.prepare(`
          INSERT OR REPLACE INTO bot_emoji_mappings (standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'))
        `).run(key, stdEmoji, customEmojiId, fallbackEmoji);

        invalidateEmojiCache();
        rebuildEmojiMemoryCache();

        saveDraft(userId, {
          step: 'emoji_loop_target',
          pending_bot_emoji: null
        });

        return sendPanelMessage(
          ctx,
          userId,
          `✅ সেভ হয়েছে: ${stdEmoji} -> ${customEmojiId}। পরের সাধারণ ইমোজি পাঠান:`,
          {
            reply_markup: {
              inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
            }
          }
        );
      }
    }

    if (draft.step === 'await_edit_bot_emoji_id') {
      const txt = (msg.text || '').trim();
      const entities = msg.entities || [];
      const customEnt = entities.find((e: any) => e.type === 'custom_emoji' && e.custom_emoji_id);
      deleteMsgBackground(ctx, chatId, msg.message_id);

      let customEmojiId: string | null = null;
      let fallbackEmoji = draft.pending_bot_emoji || '✨';

      if (customEnt) {
        customEmojiId = String(customEnt.custom_emoji_id);
        fallbackEmoji =
          txt.slice(customEnt.offset, customEnt.offset + customEnt.length) || fallbackEmoji;
      } else if (/^\d+$/.test(txt)) {
        customEmojiId = txt;
      }

      if (!customEmojiId) {
        return sendPanelMessage(
          ctx,
          userId,
          '⚠️ Send a valid numeric premium emoji ID or a custom emoji:',
          {
            reply_markup: {
              inline_keyboard: attachBackCancelRow([], 'admin:edit_bot_emoji', 'post:cancel')
            }
          }
        );
      }

      const stdEmoji = draft.pending_bot_emoji || '✨';
      const key = normKey(stdEmoji);

      db.prepare(`
        INSERT OR REPLACE INTO bot_emoji_mappings (standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(key, stdEmoji, customEmojiId, fallbackEmoji);

      invalidateEmojiCache();
      rebuildEmojiMemoryCache();

      saveDraft(userId, {
        step: 'idle',
        pending_bot_emoji: null,
        panel_message_id: null,
        panel_is_media: 0
      });

      return sendPanelMessage(
        ctx,
        userId,
        `✅ আপডেট হয়েছে: ${stdEmoji} -> ${customEmojiId}`,
        buildMainKeyboard()
      );
    }

    if (
      draft.step === 'idle' &&
      incomingText &&
      /^(?:https?:\/\/)?t\.me\/(?:c\/\d+\/\d+|\+[^\s]+|joinchat\/[^\s]+|[A-Za-z0-9_]{3,}(?:\/\d+)?)$/i.test(
        incomingText
      )
    ) {
      const parsedLink = parseTelegramLinkOrId(incomingText);
      if (parsedLink && (parsedLink.chatId || parsedLink.inviteLink)) {
        deleteMsgBackground(ctx, chatId, msg.message_id);
        const saved = await registerForceSubEntry(
          ctx.telegram,
          parsedLink.chatId,
          parsedLink.username,
          parsedLink.inviteLink
        );
        if (saved.ok) {
          return sendPanelMessage(
            ctx,
            userId,
            `✅ কানেক্ট হয়েছে: ${saved.title} (ID: ${saved.chatId})`,
            buildMainKeyboard()
          );
        }
      }
    }

    if (draft.step === 'adding_emojis') {
      deleteMsgBackground(ctx, chatId, msg.message_id);
      const result = await importEmojisFromMessage(ctx, msg);
      if (!result.hadCustom) {
        return sendPanelMessage(
          ctx,
          userId,
          '⚠️ Please send a custom/premium emoji from a pack. Keep sending until /cancel.',
          {
            reply_markup: {
              inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
            }
          }
        );
      }
      const packInfo =
        result.totalPackEmojis > 0
          ? `Pack total: ${result.totalPackEmojis} emojis | Newly added: ${result.addedCount}`
          : `Newly added: ${result.addedCount} emojis`;

      return sendPanelMessage(
        ctx,
        userId,
        `✅ প্যাক ইমপোর্ট হয়েছে! ${packInfo} — আরেকটি পাঠান বা /cancel দিন।`,
        {
          reply_markup: {
            inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
          }
        }
      );
    }

    if (draft.step !== 'waiting_post') {
      return;
    }

    let mediaType = 'none';
    let mediaFileId: string | null = null;
    if (msg.animation) {
      mediaType = 'animation';
      mediaFileId = msg.animation.file_id;
    } else if (msg.photo && msg.photo.length) {
      mediaType = 'photo';
      mediaFileId = msg.photo[msg.photo.length - 1].file_id;
    } else if (msg.video) {
      mediaType = 'video';
      mediaFileId = msg.video.file_id;
    } else if (msg.document) {
      mediaType = 'document';
      mediaFileId = msg.document.file_id;
    } else if (msg.audio) {
      mediaType = 'audio';
      mediaFileId = msg.audio.file_id;
    } else if (msg.voice) {
      mediaType = 'voice';
      mediaFileId = msg.voice.file_id;
    }

    const rawText = msg.text || msg.caption || '';
    const rawEntities = msg.entities || msg.caption_entities || [];

    if (!rawText && mediaType !== 'none') {
      deleteMsgBackground(ctx, chatId, msg.message_id);
      saveDraft(userId, {
        step: 'waiting_post',
        media_type: mediaType,
        media_file_id: mediaFileId
      });
      return sendPanelMessage(
        ctx,
        userId,
        formatMessageTemplate('media_saved_ask_caption', getCtxUserVars(ctx)),
        {
          reply_markup: {
            inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
          }
        }
      );
    }

    if (!rawText) return;

    deleteMsgBackground(ctx, chatId, msg.message_id);

    const mediaChanged =
      mediaType !== 'none' &&
      Boolean(mediaFileId) &&
      (mediaType !== draft.media_type || mediaFileId !== draft.media_file_id);

    const transformed = transformPostEmojis(rawText, rawEntities, { isRefresh: false });
    incrementUserUses(userId);

    saveDraft(userId, {
      step: 'preview',
      media_type: mediaType !== 'none' ? mediaType : draft.media_type,
      media_file_id: mediaFileId || draft.media_file_id,
      raw_text: rawText,
      raw_entities: rawEntities,
      rendered_text: transformed.text,
      rendered_entities: transformed.entities,
      used_combinations: [transformed.combinationKey],
      custom_buttons: draft.custom_buttons || [],
      btn_draft: {}
    });

    return upsertPostEditorMessage(ctx, userId, {
      mediaChanged,
      previousPanelId: draft.panel_message_id
    });
  });

  bot.command('dlstart', async (ctx: any) => {
    if (!downloaderModeUsers.has(ctx.from?.id)) return;
    const rendered = renderBotText(formatMessageTemplate('downloader_welcome', getCtxUserVars(ctx)));
    await sendWithStyleFallback((opts) => ctx.reply(rendered.text, opts), {
      entities: rendered.entities.length ? rendered.entities : undefined
    });
  });

  bot.on('message', async (ctx: any, next) => {
    const msg = ctx.message;
    const userId = ctx.from?.id;
    if (!msg || !userId || !downloaderModeUsers.has(userId)) return next();

    const rawText = (msg.text || msg.caption || '').trim();
    if (rawText.startsWith('/')) return next();

    const url = dlExtractUrl(rawText);
    if (!url) {
      await dlReactRandom(ctx, msg);
      return;
    }

    const chatId = msg.chat.id;
    const checkJobId = dlToken();
    const stage = new DlStage(
      ctx.telegram,
      chatId,
      'CHECKING URL',
      '🔗 Reading your link, please wait...',
      true,
      checkJobId
    );
    await stage.begin();

    try {
      const info = await dlInspectInfo(url);
      await stage.end();

      const key = dlToken();
      dlPending.set(key, {
        url,
        qualities: info.qualities,
        videoId: info.videoId,
        userMsgId: msg.message_id
      });

      const rows = info.qualities.map((q: any, idx: number) => {
        let label = `📥 ${q.height}p - ${dlFmtMb(q.size)}`;
        if (q.size && q.size > DL_MAX_SIZE_MB * 1024 * 1024) {
          label += ' (will compress)';
        }
        return [dlMakeBtn(label, `dlv:${idx}:${key}`, 'primary')];
      });
      rows.push([makeTemplateButton('inl_dl_audio', { callback_data: `dla:${key}` })]);

      const promptText = `${info.title}\n\nChoose a quality:`;
      const rendered = renderBotText(promptText);
      await sendWithStyleFallback(
        (opts) => ctx.telegram.sendMessage(chatId, rendered.text, opts),
        {
          entities: rendered.entities.length ? rendered.entities : undefined,
          reply_markup: { inline_keyboard: rows }
        }
      );
    } catch (_) {
      await stage.abort();
      await dlReactRandom(ctx, msg);
    }
  });

  bot.on('callback_query', async (ctx: any, next) => {
    const data = ctx.callbackQuery?.data || '';
    if (!/^(?:dlv|dla|dlcancel):/.test(data)) return next();

    await ctx.answerCbQuery().catch(() => {});
    const chatId = ctx.callbackQuery?.message?.chat?.id;
    const qMsgId = ctx.callbackQuery?.message?.message_id;
    const userId = ctx.from?.id;
    if (!chatId || !qMsgId) return;

    if (data.startsWith('dlcancel:')) {
      const jobId = data.split(':')[1];
      const ctrl = dlActiveJobs.get(jobId);
      if (ctrl) ctrl.abort();
      return;
    }

    const parts = data.split(':');
    const action = parts[0];
    let key = '';
    let height: number | null = null;
    let mode = 'v';

    if (action === 'dlv') {
      const idx = Number(parts[1]);
      key = parts[2];
      const item = dlPending.get(key);
      if (!item || !item.qualities[idx]) {
        const exp = renderBotText('This request has expired. Please send the link again.');
        await sendWithStyleFallback(
          (opts) => ctx.telegram.editMessageText(chatId, qMsgId, undefined, exp.text, opts),
          { entities: exp.entities.length ? exp.entities : undefined }
        ).catch(() => {});
        return;
      }
      height = item.qualities[idx].height;
      mode = 'v';
    } else if (action === 'dla') {
      key = parts[1];
      mode = 'a';
    }

    const item = dlPending.get(key);
    if (!item) {
      const exp = renderBotText('This request has expired. Please send the link again.');
      await sendWithStyleFallback(
        (opts) => ctx.telegram.editMessageText(chatId, qMsgId, undefined, exp.text, opts),
        { entities: exp.entities.length ? exp.entities : undefined }
      ).catch(() => {});
      return;
    }

    await ctx.telegram.deleteMessage(chatId, qMsgId).catch(() => {});
    if (item.userMsgId) {
      await ctx.telegram.deleteMessage(chatId, item.userMsgId).catch(() => {});
    }

    const cacheKey = `${item.videoId}|${mode}|${height}`;
    const cached = dlCacheGet(cacheKey);
    if (cached) {
      const [kind, fileId] = cached;
      try {
        if (kind === 'audio') {
          await ctx.telegram.sendAudio(chatId, fileId);
        } else {
          await ctx.telegram.sendVideo(chatId, fileId, { supports_streaming: true });
        }
        if (userId) incrementUserUses(userId);
        dlPending.delete(key);
        return;
      } catch (_) {}
    }

    const jobId = dlToken();
    const controller = new AbortController();
    dlActiveJobs.set(jobId, controller);
    const folder = path.join(DL_DIR, crypto.randomUUID());
    await fsPromises.mkdir(folder, { recursive: true });

    let currentStage: DlStage | null = null;
    await dlAcquireSlot();

    try {
      currentStage = new DlStage(
        ctx.telegram,
        chatId,
        'DOWNLOADING',
        '📥 Grabbing your file...',
        false,
        jobId
      );
      await currentStage.begin();

      let filePath = await dlDownloadFile(
        item.url,
        mode,
        height,
        folder,
        currentStage,
        controller.signal
      );
      await currentStage.end();
      currentStage = null;

      if (!filePath || !fsSync.existsSync(filePath)) {
        const errR = renderBotText('❌ Download failed.');
        await sendWithStyleFallback(
          (opts) => ctx.telegram.sendMessage(chatId, errR.text, opts),
          { entities: errR.entities.length ? errR.entities : undefined }
        );
        return;
      }

      const st = await fsPromises.stat(filePath);
      if (mode !== 'a' && st.size > DL_MAX_SIZE_MB * 1024 * 1024) {
        currentStage = new DlStage(
          ctx.telegram,
          chatId,
          'COMPRESSING',
          '🗜 Shrinking it to fit Telegram...',
          false,
          jobId
        );
        await currentStage.begin();
        const smallPath = path.join(folder, 'compressed.mp4');
        await dlCompressVideo(filePath, smallPath, DL_MAX_SIZE_MB - 2, currentStage, controller.signal);
        await currentStage.end();
        currentStage = null;
        await fsPromises.rm(filePath, { force: true }).catch(() => {});
        filePath = smallPath;
      }

      currentStage = new DlStage(
        ctx.telegram,
        chatId,
        'UPLOADING',
        '📤 Sending it to your chat...',
        false,
        jobId
      );
      await currentStage.begin();

      const isAudio = mode === 'a' || filePath.toLowerCase().endsWith('.mp3');
      const fileId = await dlUploadFile(ctx, filePath, chatId, currentStage, isAudio, controller.signal);
      await currentStage.end();
      currentStage = null;

      if (fileId) {
        dlCachePut(cacheKey, isAudio ? 'audio' : 'video', fileId);
      }
      if (userId) incrementUserUses(userId);
    } catch (err: any) {
      if (currentStage) await currentStage.abort();
      if (!controller.signal.aborted && !/cancelled/i.test(String(err?.message || ''))) {
        const failR = renderBotText('❌ Something went wrong. Please try another link.');
        await sendWithStyleFallback(
          (opts) => ctx.telegram.sendMessage(chatId, failR.text, opts),
          { entities: failR.entities.length ? failR.entities : undefined }
        ).catch(() => {});
      }
    } finally {
      dlActiveJobs.delete(jobId);
      dlPending.delete(key);
      dlWipe(folder);
      dlReleaseSlot();
    }
  });

  bot.catch((err: any) => {
    console.error('[BOT ERROR]', err.message);
  });
}

export async function startTelegramBot(): Promise<Telegraf | null> {
  rebuildEmojiMemoryCache();

  const token = (process.env.BOT_TOKEN || '').trim();
  if (!token) {
    console.warn(
      '[WARN] BOT_TOKEN is not configured. Admin panel and database are running; add BOT_TOKEN to Secrets/.env to enable the Telegram bot.'
    );
    return null;
  }

  const bot = new Telegraf(token);
  activeBotInstance = bot;
  configureBotHandlers(bot);

  (async () => {
    try {
      await execFileAsync('yt-dlp', ['--version']);
      await execFileAsync('ffmpeg', ['-version']);
      console.log(`🎬 Video Downloader module ready. Concurrent downloads: ${DL_MAX_CONCURRENT}`);
    } catch (e: any) {
      console.warn('[VIDEO DOWNLOADER] Install yt-dlp and FFmpeg to enable downloads:', e.message);
    }
  })();

  try {
    await bot.launch({
      allowedUpdates: ['message', 'callback_query', 'chat_join_request', 'chat_member']
    });
    botRunningFlag = true;
    console.log('[INFO] Post Maker bot running.');
  } catch (err: any) {
    botRunningFlag = false;
    console.error('[BOT LAUNCH ERROR]', err?.message || err);
  }

  return bot;
}
