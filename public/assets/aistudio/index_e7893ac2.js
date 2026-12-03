'use strict';

try {
  require('dotenv').config();
} catch (_) {
  try {
    process.loadEnvFile('.env');
  } catch (_) {}
}

const fs = require('fs');
const path = require('path');
const { Telegraf, Input } = require('telegraf');
const axios = require('axios');
const FormData = require('form-data');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const { pipeline } = require('node:stream/promises');
const execFileAsync = promisify(execFile);
const { DatabaseSync } = require('node:sqlite');

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const DB_PATH = path.resolve(process.env.DB_PATH || './data/postmaker.db');
const BOT_START_TIME = Date.now();

const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || process.env.ADMIN_ID || '')
    .split(/[\s,]+/)
    .map((v) => v.trim())
    .filter((v) => /^\d+$/.test(v))
    .map((v) => Number(v))
);

function isEnvAdmin(userId) {
  if (!userId || ADMIN_IDS.size === 0) return false;
  return ADMIN_IDS.has(Number(userId));
}

if (!BOT_TOKEN) {
  console.error('[FATAL] BOT_TOKEN missing in .env');
  process.exit(1);
}

const MATH_BOLD_UPPER_START = 0x1d5d4;
const MATH_BOLD_LOWER_START = 0x1d5ee;
const MATH_BOLD_DIGIT_START = 0x1d7ec;

function charToDarkBold(ch) {
  const code = ch.codePointAt(0);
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

function charFromDarkBold(ch) {
  const code = ch.codePointAt(0);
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

function toDarkBold(input) {
  const str = String(input || '');
  if (!str) return '';
  let out = '';
  for (const ch of str) {
    out += charToDarkBold(ch);
  }
  return out;
}

function fromDarkBold(input) {
  const str = String(input || '');
  if (!str) return '';
  let out = '';
  for (const ch of str) {
    out += charFromDarkBold(ch);
  }
  return out;
}

function formatUptime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (mins > 0) parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const rawDb = new DatabaseSync(DB_PATH);
rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA cache_size = -32000;');

const db = {
  exec: (sql) => rawDb.exec(sql),
  close: () => rawDb.close(),
  prepare: (sql) => {
    const stmt = rawDb.prepare(sql);
    const norm = (args) => {
      if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
        const o = {};
        for (const [k, v] of Object.entries(args[0])) o['@' + k] = v;
        return [o];
      }
      return args;
    };
    return {
      run: (...a) => stmt.run(...norm(a)),
      get: (...a) => stmt.get(...norm(a)),
      all: (...a) => stmt.all(...norm(a))
    };
  }
};

db.exec(`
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
    last_seen TEXT NOT NULL DEFAULT (datetime('now'))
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
    preview_message_id INTEGER,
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
`);

for (const col of [
  'ALTER TABLE post_drafts ADD COLUMN pending_bot_emoji TEXT',
  'ALTER TABLE post_drafts ADD COLUMN panel_chat_id INTEGER',
  'ALTER TABLE post_drafts ADD COLUMN panel_message_id INTEGER',
  'ALTER TABLE post_drafts ADD COLUMN preview_message_id INTEGER',
  "ALTER TABLE post_drafts ADD COLUMN custom_buttons_json TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE post_drafts ADD COLUMN btn_draft_json TEXT NOT NULL DEFAULT '{}'"
]) {
  try { db.exec(col); } catch (_) {}
}

db.prepare(`INSERT OR IGNORE INTO categories (name) VALUES (?)`).run('General');
const getDefaultCategory = () => db.prepare(`SELECT * FROM categories ORDER BY id ASC LIMIT 1`).get();

let botMeCache = null;

async function getBotMeFast(ctx) {
  if (botMeCache) return botMeCache;
  botMeCache = await ctx.telegram.getMe();
  return botMeCache;
}

function withTimeout(promise, ms = 3000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function runInBackground(fn) {
  setImmediate(() => {
    Promise.resolve().then(fn).catch(() => {});
  });
}

function getUserDisplayName(from) {
  if (!from) return 'User';
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  return full || from.username || 'User';
}

function recordBotUser(from) {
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

const EMOJI_SEQUENCE_REGEX = /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\uFE0E)?(?:[\u{1F3FB}-\u{1F3FF}])?)*)/gu;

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

const KEYWORD_TO_EMOJI_MAP = new Map();
const SORTED_KEYWORDS = [];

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

function injectSmartKeywordEmojis(text, existingEntities = []) {
  const input = String(text || '');
  if (!input.trim()) return input;

  const hasCustomEmoji = Array.isArray(existingEntities) && existingEntities.some((e) => e && e.type === 'custom_emoji');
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
    let matchedEmoji = null;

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

function normKey(e) {
  return String(e || '').replace(/[\uFE0E\uFE0F]/g, '');
}

function normalizeButtonCompareKey(str) {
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

const SIMILARITY_LOOKUP = new Map();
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

function getSimilarityGroupSet(emoji) {
  return SIMILARITY_LOOKUP.get(normKey(emoji)) || new Set();
}

let emojiCacheDirty = true;
const exactPostMapIndex = new Map();
const exactVaultIndex = new Map();
const allCandidatePool = [];
const candidateLookupCache = new Map();
const botEmojiMemoryMap = new Map();

function invalidateEmojiCache() {
  emojiCacheDirty = true;
  candidateLookupCache.clear();
}

function rebuildEmojiMemoryCache() {
  exactPostMapIndex.clear();
  exactVaultIndex.clear();
  allCandidatePool.length = 0;
  candidateLookupCache.clear();
  botEmojiMemoryMap.clear();

  const seenGlobal = new Set();

  const pushToMap = (map, key, item) => {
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
    .all();

  for (const m of postMaps) {
    if (!m.custom_emoji_id) continue;
    const idStr = String(m.custom_emoji_id);
    const item = {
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
    .all();

  for (const v of vault) {
    if (!v.custom_emoji_id) continue;
    const idStr = String(v.custom_emoji_id);
    const item = {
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
    .all();

  for (const bm of botMaps) {
    if (bm.standard_emoji_key) {
      botEmojiMemoryMap.set(String(bm.standard_emoji_key), bm);
    }
  }

  emojiCacheDirty = false;
}

function ensureEmojiCacheReady() {
  if (emojiCacheDirty) {
    rebuildEmojiMemoryCache();
  }
}

function findOrdinaryEmojiSpans(text, existingEntities = []) {
  const covered = existingEntities
    .filter((e) => e.type === 'custom_emoji')
    .map((e) => ({ start: e.offset, end: e.offset + e.length }));

  const isCovered = (start, end) =>
    covered.some((c) => Math.max(c.start, start) < Math.min(c.end, end));

  const spans = [];
  EMOJI_SEQUENCE_REGEX.lastIndex = 0;
  let m;
  while ((m = EMOJI_SEQUENCE_REGEX.exec(text)) !== null) {
    const emoji = m[0];
    const start = m.index;
    const end = start + emoji.length;
    if (!isCovered(start, end)) spans.push({ start, end, emoji });
  }
  return spans;
}

function getMatchedCandidatesForStandardEmoji(standardEmoji) {
  ensureEmojiCacheReady();

  const norm = normKey(standardEmoji);
  if (candidateLookupCache.has(norm)) {
    return candidateLookupCache.get(norm);
  }

  const matched = [];
  const seen = new Set();

  const pushUnique = (item) => {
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
      hash = (hash * 31 + norm.codePointAt(i)) >>> 0;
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

function getBotManualMapping(standardEmoji) {
  ensureEmojiCacheReady();
  const key = normKey(standardEmoji);
  if (!key) return null;
  return botEmojiMemoryMap.get(key) || null;
}

function getBotManualMappingByKey(key) {
  if (!key) return null;
  return db
    .prepare(`SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji FROM bot_emoji_mappings WHERE standard_emoji_key = ?`)
    .get(String(key)) || null;
}

function sanitizeButtonStyle(styleVal) {
  const s = String(styleVal || '').toLowerCase();
  if (s === 'primary' || s === 'success' || s === 'danger') return s;
  if (s === 'default') return 'default';
  return 'primary';
}

function sanitizePerRow(val) {
  const n = Number(val);
  if (n === 1 || n === 2 || n === 3) return n;
  return 1;
}

function resolvePremiumEmojiIdForButtonSpan(emojiChar) {
  const key = normKey(emojiChar);
  const manual = (key && getBotManualMappingByKey(key)) || getBotManualMapping(emojiChar);
  if (manual && manual.custom_emoji_id) {
    return String(manual.custom_emoji_id);
  }
  return null;
}

function applyMappedEmojiToButton(btnObj) {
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

    if (!chosenIconId) {
      const resolvedId = resolvePremiumEmojiIdForButtonSpan(sp.emoji);
      if (resolvedId) {
        chosenIconId = resolvedId;
      }
    }
  }

  const cleanedLabel = nextText.replace(/\s{2,}/g, ' ').trim();
  const updated = {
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

function buildCustomButtonsInlineRows(customButtons = [], layoutPerRow = null) {
  if (!Array.isArray(customButtons) || !customButtons.length) return [];

  const formattedList = [];
  for (const b of customButtons) {
    if (!b || typeof b !== 'object') continue;
    const rawStyle = sanitizeButtonStyle(b.style || 'primary');
    const baseBtn = {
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

  const rows = [];
  for (const item of formattedList) {
    const perRow = item.perRow;
    if (perRow === 1 || rows.length === 0) {
      const r = [item.btn];
      r._perRow = perRow;
      rows.push(r);
      continue;
    }
    const lastRow = rows[rows.length - 1];
    const lastPerRow = lastRow._perRow || 1;
    if (lastPerRow === perRow && lastRow.length < perRow) {
      lastRow.push(item.btn);
    } else {
      const r = [item.btn];
      r._perRow = perRow;
      rows.push(r);
    }
  }

  return rows.map((r) => r.filter((item) => typeof item === 'object' && item.text));
}

function transformPostEmojis(rawText, rawEntities = [], options = {}) {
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
  let chosen = null;

  const randOffset = isRefresh ? Math.floor(Math.random() * 997) : 0;

  for (let shiftStep = 0; shiftStep < 25; shiftStep++) {
    const combo = spans.map((span, idx) => {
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
  const edits = [];
  const emojiEntities = [];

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

  const mapStart = (origPos) => {
    let delta = 0;
    for (const ed of edits) {
      if (ed.origEnd <= origPos) delta += ed.newLength - (ed.origEnd - ed.origStart);
      else if (ed.origStart < origPos && origPos < ed.origEnd) return ed.newStart;
    }
    return origPos + delta;
  };

  const mapEnd = (origPos) => {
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

function renderBotText(text) {
  const normalizedDots = String(text || '').replace(/^(\s*)•(\s+)/gm, '$1👉$2');
  const bolded = toDarkBold(normalizedDots);
  const spans = findOrdinaryEmojiSpans(bolded, []);
  if (!spans.length) return { text: bolded, entities: [] };

  let output = '';
  let cursor = 0;
  const entities = [];
  for (const sp of spans) {
    output += bolded.slice(cursor, sp.start);
    const mapped = getBotManualMapping(sp.emoji);
    if (mapped?.custom_emoji_id) {
      const offset = output.length;
      output += sp.emoji;
      entities.push({
        type: 'custom_emoji',
        offset,
        length: sp.emoji.length,
        custom_emoji_id: String(mapped.custom_emoji_id)
      });
    }
    cursor = sp.end;
  }
  output += bolded.slice(cursor);
  return { text: output, entities };
}

async function importEmojisFromMessage(ctx, msg) {
  const text = msg.text || msg.caption || '';
  const entities = msg.entities || msg.caption_entities || [];
  const customIds = entities
    .filter((e) => e.type === 'custom_emoji' && e.custom_emoji_id)
    .map((e) => String(e.custom_emoji_id));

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
  const packNames = new Set();

  if (customIds.length > 0) {
    db.exec('BEGIN');
    try {
      try {
        const stickers = await ctx.telegram.callApi('getCustomEmojiStickers', {
          custom_emoji_ids: customIds
        });
        const setNames = [...new Set((stickers || []).map((s) => s.set_name).filter(Boolean))];
        for (const setName of setNames) {
          packNames.add(setName);
          const stickerSet = await ctx.telegram.getStickerSet(setName);
          const packList = (stickerSet && stickerSet.stickers) || [];
          totalPackEmojis += packList.length;
          for (const st of packList) {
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
      try { db.exec('ROLLBACK'); } catch (_) {}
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

function parseTelegramLinkOrId(input) {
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

function getForceSubChats() {
  return db.prepare(`SELECT chat_id, username, title, invite_link FROM force_sub_chats ORDER BY rowid ASC`).all();
}

function recordJoinRequest(chatId, userId, inviteLink = null) {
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

function hasPendingJoinRequest(chatInfoOrId, userId, resolvedNumericId = null) {
  const uid = Number(userId);
  if (!uid) return false;

  const keys = new Set();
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

function clearPendingJoinRequest(chatId, userId) {
  const uid = Number(userId);
  const cid = String(chatId || '').trim();
  if (!uid) return;
  if (cid) {
    db.prepare(`DELETE FROM join_requests WHERE LOWER(chat_id) = LOWER(?) AND user_id = ?`).run(cid, uid);
    const fRow = db
      .prepare(`SELECT chat_id, username, invite_link FROM force_sub_chats WHERE chat_id = ? OR LOWER(username) = LOWER(?) OR invite_link = ?`)
      .get(cid, cid, cid);
    if (fRow) {
      if (fRow.chat_id) db.prepare(`DELETE FROM join_requests WHERE chat_id = ? AND user_id = ?`).run(String(fRow.chat_id), uid);
      if (fRow.invite_link) db.prepare(`DELETE FROM join_requests WHERE chat_id = ? AND user_id = ?`).run(String(fRow.invite_link), uid);
      if (fRow.username) db.prepare(`DELETE FROM join_requests WHERE LOWER(chat_id) = LOWER(?) AND user_id = ?`).run(String(fRow.username), uid);
    }
  }
}

async function checkSingleForceSubChannel(ctx, userId, ch) {
  const configuredChatId = String(ch.chat_id || '').trim();
  const targets = [];
  let resolvedNumericId = /^-?\d+$/.test(configuredChatId) ? configuredChatId : null;

  if (!resolvedNumericId) {
    const lookupTargets = [];
    if (ch.username) lookupTargets.push(String(ch.username));
    if (configuredChatId && !lookupTargets.includes(configuredChatId)) {
      lookupTargets.push(configuredChatId);
    }

    for (const target of lookupTargets) {
      try {
        const info = await withTimeout(ctx.telegram.getChat(target), 4000);
        if (info && info.id) {
          resolvedNumericId = String(info.id);
          if (info.title && ch.title === configuredChatId) {
            runInBackground(() => {
              db.prepare(`UPDATE force_sub_chats SET title = ?, chat_id = ? WHERE chat_id = ?`)
                .run(info.title, resolvedNumericId, configuredChatId);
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
      const member = await withTimeout(
        ctx.telegram.getChatMember(target, Number(userId)),
        5000
      );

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

async function getMissingForceSubChannels(ctx, userId) {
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

async function ensureJoinRequestInviteLink(ctx, chatInfo) {
  const chatId = String(chatInfo.chat_id);
  if (/^-?\d+$/.test(chatId)) {
    try {
      const created = await withTimeout(
        ctx.telegram.callApi('createChatInviteLink', {
          chat_id: chatId,
          creates_join_request: true
        }),
        3000
      );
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

function stripUnsupportedButtonFields(markup, stripStyle = false, stripIcons = false) {
  if (!markup || typeof markup !== 'object') return markup;
  const clone = JSON.parse(JSON.stringify(markup));
  const cleanRows = (rows) => {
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

async function sendWithStyleFallback(sendFn, payload) {
  try {
    return await sendFn(payload);
  } catch (err) {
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

function attachCancelOnlyRow(rows, cancelCallback = 'post:cancel') {
  const nextRows = Array.isArray(rows) ? rows.map((r) => [...r]) : [];
  nextRows.push([
    applyMappedEmojiToButton({ text: toDarkBold('❌ Cancel'), callback_data: cancelCallback, style: 'danger' })
  ]);
  return nextRows;
}

function attachBackCancelRow(rows, backCallback = 'post:back_manager', cancelCallback = 'post:cancel') {
  const nextRows = Array.isArray(rows) ? rows.map((r) => [...r]) : [];
  nextRows.push([
    applyMappedEmojiToButton({ text: toDarkBold('⬅️ Back'), callback_data: backCallback, style: 'primary' }),
    applyMappedEmojiToButton({ text: toDarkBold('❌ Cancel'), callback_data: cancelCallback, style: 'danger' })
  ]);
  return nextRows;
}

async function sendForceSubPrompt(ctx, userId, alertFirst = false, targetChats = null) {
  if (isEnvAdmin(userId)) {
    return;
  }

  if (alertFirst && ctx.callbackQuery) {
    await ctx
      .answerCbQuery('Please join or send request to all required channels first', { show_alert: true })
      .catch(() => {});
  }

  const chats = Array.isArray(targetChats) && targetChats.length > 0 ? targetChats : getForceSubChats();
  const channelButtons = [];

  for (let i = 0; i < chats.length; i++) {
    const ch = chats[i];
    const url = await ensureJoinRequestInviteLink(ctx, ch);
    if (url) {
      channelButtons.push(
        applyMappedEmojiToButton({
          text: toDarkBold(`📢 Join Channel ${i + 1}`),
          url,
          style: 'primary'
        })
      );
    }
  }

  const rows = [];
  for (let i = 0; i < channelButtons.length; i += 2) {
    const pair = [channelButtons[i]];
    if (channelButtons[i + 1]) {
      pair.push(channelButtons[i + 1]);
    }
    rows.push(pair);
  }

  rows.push([
    applyMappedEmojiToButton({
      text: toDarkBold('✅ Verify'),
      callback_data: 'fsub:verify',
      style: 'success'
    })
  ]);

  const userName = getUserDisplayName(ctx.from);

  const rawMsgText = `📢 ঘোষণা: Premium Post Bot সবার জন্য সম্পূর্ণ ফ্রি। টাকা দিয়ে কিনবেন না বা বিক্রি করবেন না। ❤️

👋 স্বাগতম ${userName}
${alertFirst
  ? '⚠️ আগে সব চ্যানেলে জয়েন বা রিকোয়েস্ট দিন।'
  : '🚀 চালিয়ে যেতে সব চ্যানেলে জয়েন বা রিকোয়েস্ট দিন।'}`;

  const renderedMsg = renderBotText(rawMsgText);
  const kb = { inline_keyboard: rows };

  const msgPayload = {
    entities: renderedMsg.entities.length ? renderedMsg.entities : undefined,
    reply_markup: kb
  };

  if (ctx.callbackQuery && ctx.callbackQuery.message) {
    try {
      await sendWithStyleFallback(
        (opts) => ctx.editMessageText(renderedMsg.text, opts),
        msgPayload
      );
      return;
    } catch (_) {}
  }

  await sendWithStyleFallback(
    (opts) => ctx.reply(renderedMsg.text, opts),
    msgPayload
  );
}

function getUserTargets(userId, type = null) {
  if (type) {
    return db
      .prepare(`SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE user_id = ? AND chat_type = ? ORDER BY id DESC`)
      .all(Number(userId), String(type));
  }
  return db
    .prepare(`SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE user_id = ? ORDER BY id DESC`)
    .all(Number(userId));
}

function getUserTargetById(userId, targetRowId) {
  return db
    .prepare(`SELECT id, user_id, chat_id, chat_type, title, username FROM user_targets WHERE id = ? AND user_id = ?`)
    .get(Number(targetRowId), Number(userId));
}

function removeUserTarget(userId, targetRowId) {
  return db
    .prepare(`DELETE FROM user_targets WHERE id = ? AND user_id = ?`)
    .run(Number(targetRowId), Number(userId));
}

async function verifyBotAdminInChat(ctx, chatId) {
  try {
    const me = await getBotMeFast(ctx);
    const member = await withTimeout(ctx.telegram.getChatMember(chatId, me.id), 3500);
    if (!member || (member.status !== 'administrator' && member.status !== 'creator')) {
      return { ok: false, reason: 'Bot is not an admin in this chat.' };
    }
    if (member.status === 'administrator' && member.can_post_messages === false) {
      return { ok: false, reason: 'Bot lacks post messages permission.' };
    }
    let chatInfo = null;
    try {
      chatInfo = await withTimeout(ctx.telegram.getChat(chatId), 3000);
    } catch (_) {}
    return { ok: true, chat: chatInfo };
  } catch (err) {
    const rawErr = String((err && err.message) || '');
    if (rawErr.includes('not a member') || rawErr.includes('chat not found') || rawErr.includes('member list')) {
      return { ok: false, reason: 'Bot is not an admin in this chat.' };
    }
    return { ok: false, reason: `Bot is not an admin in this chat (${rawErr || 'permission denied'}).` };
  }
}

function buildFinalPostContent(draft) {
  const text = draft.rendered_text || draft.raw_text || '';
  const entities = Array.isArray(
    draft.rendered_text ? draft.rendered_entities : draft.raw_entities
  )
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

function getOrCreateDraft(userId) {
  let row = db.prepare(`SELECT * FROM post_drafts WHERE admin_id = ?`).get(userId);
  if (!row) {
    db.prepare(`INSERT INTO post_drafts (admin_id) VALUES (?)`).run(userId);
    row = db.prepare(`SELECT * FROM post_drafts WHERE admin_id = ?`).get(userId);
  }
  return {
    ...row,
    raw_entities: JSON.parse(row.raw_entities_json || '[]'),
    rendered_entities: JSON.parse(row.rendered_entities_json || '[]'),
    used_combinations: JSON.parse(row.used_combinations_json || '[]'),
    custom_buttons: JSON.parse(row.custom_buttons_json || '[]'),
    btn_draft: JSON.parse(row.btn_draft_json || '{}')
  };
}

function saveDraft(userId, patch) {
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
        preview_message_id = @preview_message_id,
        updated_at = datetime('now')
    WHERE admin_id = @admin_id
  `).run({
    admin_id: userId,
    step: patch.step !== undefined ? patch.step : cur.step,
    media_type: patch.media_type !== undefined ? patch.media_type : cur.media_type,
    media_file_id: patch.media_file_id !== undefined ? patch.media_file_id : cur.media_file_id,
    raw_text: patch.raw_text !== undefined ? patch.raw_text : cur.raw_text,
    raw_entities_json: patch.raw_entities !== undefined ? JSON.stringify(patch.raw_entities) : cur.raw_entities_json,
    rendered_text: patch.rendered_text !== undefined ? patch.rendered_text : cur.rendered_text,
    rendered_entities_json: patch.rendered_entities !== undefined ? JSON.stringify(patch.rendered_entities) : cur.rendered_entities_json,
    used_combinations_json: patch.used_combinations !== undefined ? JSON.stringify(patch.used_combinations) : cur.used_combinations_json,
    custom_buttons_json: patch.custom_buttons !== undefined ? JSON.stringify(patch.custom_buttons) : cur.custom_buttons_json,
    btn_draft_json: patch.btn_draft !== undefined ? JSON.stringify(patch.btn_draft) : cur.btn_draft_json,
    pending_bot_emoji: patch.pending_bot_emoji !== undefined ? patch.pending_bot_emoji : cur.pending_bot_emoji,
    panel_chat_id: patch.panel_chat_id !== undefined ? patch.panel_chat_id : cur.panel_chat_id,
    panel_message_id: patch.panel_message_id !== undefined ? patch.panel_message_id : cur.panel_message_id,
    preview_message_id: patch.preview_message_id !== undefined ? patch.preview_message_id : cur.preview_message_id
  });
  return getOrCreateDraft(userId);
}

function deleteMsgBackground(ctx, chatId, messageId) {
  if (!chatId || !messageId) return;
  runInBackground(() => ctx.telegram.deleteMessage(chatId, messageId));
}

async function deleteMsgNow(ctx, chatId, messageId) {
  if (!chatId || !messageId) return;
  await ctx.telegram.deleteMessage(chatId, Number(messageId)).catch(() => {});
}

async function clearDraftAndMessagesNow(ctx, userId, fallbackChatId = null) {
  const draft = getOrCreateDraft(userId);
  const chatId =
    (ctx.chat && ctx.chat.id) ||
    (ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.chat && ctx.callbackQuery.message.chat.id) ||
    draft.panel_chat_id ||
    fallbackChatId;

  if (chatId) {
    if (draft.preview_message_id) {
      await deleteMsgNow(ctx, chatId, draft.preview_message_id);
    }
    if (draft.panel_message_id && Number(draft.panel_message_id) !== Number(draft.preview_message_id)) {
      await deleteMsgNow(ctx, chatId, draft.panel_message_id);
    }
  }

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
    preview_message_id: null
  });
}

const downloaderModeUsers = new Set();

function buildMainKeyboard() {
  const myAccountBtn = applyMappedEmojiToButton({
    text: toDarkBold('👤 My Account'),
    style: 'primary'
  });

  const addChannelBtn = applyMappedEmojiToButton({
    text: toDarkBold('➕ Add Channel'),
    style: 'primary',
    request_chat: {
      request_id: 101,
      chat_is_channel: true,
      chat_is_created: true,
      bot_is_member: true
    }
  });

  const myChannelBtn = applyMappedEmojiToButton({
    text: toDarkBold('📢 My Channel'),
    style: 'success'
  });

  const addGroupBtn = applyMappedEmojiToButton({
    text: toDarkBold('👥 Add Group'),
    style: 'success',
    request_chat: {
      request_id: 102,
      chat_is_channel: false,
      chat_is_created: true,
      bot_is_member: true
    }
  });

  const createPostBtn = applyMappedEmojiToButton({
    text: toDarkBold('✨ Create Post'),
    style: 'primary'
  });

  const helpGuideBtn = applyMappedEmojiToButton({
    text: toDarkBold('📖 Help & Guide'),
    style: 'success'
  });

  return {
    reply_markup: {
      keyboard: [
        [myAccountBtn, addChannelBtn],
        [myChannelBtn, addGroupBtn],
        [applyMappedEmojiToButton({ text: toDarkBold('🎬 Video Downloader'), style: 'success' }), helpGuideBtn],
        [createPostBtn]
      ],
      resize_keyboard: true
    }
  };
}

function buildPostManagerInlineKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          applyMappedEmojiToButton({ text: toDarkBold('✔️ Preview'), callback_data: 'post:preview_chat', style: 'primary' }),
          applyMappedEmojiToButton({ text: toDarkBold('🔄Refresh Emoji'), callback_data: 'post:refresh', style: 'primary' })
        ],
        [
          applyMappedEmojiToButton({ text: toDarkBold('➕ Add Button'), callback_data: 'btn:add_menu', style: 'primary' }),
          applyMappedEmojiToButton({ text: toDarkBold('🚀 Post Now'), callback_data: 'post:now_menu', style: 'success' })
        ]
      ],
      'post:back_to_input',
      'post:cancel'
    )
  };
}

function buildButtonTypeSelectionKeyboard(userId) {
  const draft = getOrCreateDraft(userId);
  const btnCount = (draft.custom_buttons || []).length;
  const topRows = [
    [
      applyMappedEmojiToButton({ text: toDarkBold('📋 Copy Button'), callback_data: 'btn:pick_type:copy', style: 'primary' }),
      applyMappedEmojiToButton({ text: toDarkBold('🔗 Link Button'), callback_data: 'btn:pick_type:link', style: 'success' })
    ]
  ];
  if (btnCount > 1) {
    topRows.push([
      applyMappedEmojiToButton({ text: toDarkBold('🎛️ Arrange Buttons'), callback_data: 'btn:arrange_menu', style: 'primary' })
    ]);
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
          applyMappedEmojiToButton({ text: toDarkBold('🔵 Primary'), callback_data: 'btn:pick_color:primary', style: 'primary' }),
          applyMappedEmojiToButton({ text: toDarkBold('🟢 Success'), callback_data: 'btn:pick_color:success', style: 'success' })
        ],
        [
          applyMappedEmojiToButton({ text: toDarkBold('🔴 Danger'), callback_data: 'btn:pick_color:danger', style: 'danger' }),
          applyMappedEmojiToButton({ text: toDarkBold('⚪ Default'), callback_data: 'btn:pick_color:default', style: 'default' })
        ]
      ],
      'btn:add_menu',
      'post:cancel'
    )
  };
}

function buildArrangeButtonsKeyboard(draft) {
  const buttons = Array.isArray(draft.custom_buttons) ? draft.custom_buttons : [];
  const activePerRow = sanitizePerRow((draft.btn_draft && draft.btn_draft.layout_per_row) || (buttons[0] && buttons[0].per_row) || 1);

  const rows = [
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

  buttons.forEach((b, idx) => {
    const label = `#${idx + 1} ${String(b.text || 'Button')}`;
    const moveRow = [];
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

  rows.push([
    applyMappedEmojiToButton({ text: toDarkBold('✅ Apply & Done'), callback_data: 'btn:done', style: 'success' })
  ]);

  return {
    inline_keyboard: attachBackCancelRow(rows, 'btn:add_menu', 'post:cancel')
  };
}

function buildAddMoreOrDoneKeyboard() {
  return {
    inline_keyboard: [
      [
        applyMappedEmojiToButton({ text: toDarkBold('➕ Add More Button'), callback_data: 'btn:add_more', style: 'primary' }),
        applyMappedEmojiToButton({ text: toDarkBold('✅ Done'), callback_data: 'btn:done', style: 'success' })
      ],
      [
        applyMappedEmojiToButton({ text: toDarkBold('❌ Cancel'), callback_data: 'post:cancel', style: 'danger' })
      ]
    ]
  };
}

function buildPostNowChoiceKeyboard() {
  return {
    inline_keyboard: attachBackCancelRow(
      [
        [
          applyMappedEmojiToButton({ text: toDarkBold('📤 Direct Post'), callback_data: 'post:direct_choose', style: 'success' }),
          applyMappedEmojiToButton({ text: toDarkBold('🤖 Post Channel Help Bot'), url: 'https://t.me/chelpbot', style: 'primary' })
        ]
      ],
      'post:back_manager',
      'post:cancel'
    )
  };
}

function getCreatePostPromptText() {
  return [
    '📝 পোস্টের টেক্সট বা মিডিয়া পাঠান 👇',
    '✨ সাধারণ ইমোজিগুলো অটো Premium ইমোজিতে বদলে যাবে।',
    '⚠️ ক্যাপশন সর্বোচ্চ ১০২৪ অক্ষরের মধ্যে রাখুন।'
  ].join('\n');
}

async function openCreatePostInputStep(ctx, userId, keepExistingContent = false) {
  const draft = getOrCreateDraft(userId);
  const chatId =
    (ctx.chat && ctx.chat.id) ||
    (ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.chat && ctx.callbackQuery.message.chat.id) ||
    draft.panel_chat_id;

  if (!keepExistingContent && chatId && draft.preview_message_id) {
    await deleteMsgNow(ctx, chatId, draft.preview_message_id);
  }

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
    preview_message_id: keepExistingContent ? draft.preview_message_id : null
  });

  const extraNote = keepExistingContent && (draft.raw_text || draft.media_file_id)
    ? '\n\n💡 আগের পোস্টের পরিবর্তে নতুন পোস্ট বা ক্যাপশন পাঠান:'
    : '';

  return sendPanelMessage(ctx, userId, getCreatePostPromptText() + extraNote, {
    reply_markup: {
      inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
    }
  });
}

function getPostManagerBoxText() {
  return [
    '👑 পোস্ট ম্যানেজার',
    '• Preview: পোস্টের প্রিভিউ দেখুন',
    '• Refresh Emoji: ইমোজি বদলান',
    '• Add Button: Copy বা Link বাটন দিন',
    '• Post Now: চ্যানেল বা গ্রুপে পাঠান'
  ].join('\n');
}

async function sendPanelMessage(ctx, userId, rawText, markupExtra = buildMainKeyboard()) {
  const draft = getOrCreateDraft(userId);
  const chatId =
    (ctx.chat && ctx.chat.id) ||
    (ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.chat && ctx.callbackQuery.message.chat.id) ||
    draft.panel_chat_id;
  const oldPanelId = draft.panel_message_id;
  const rendered = renderBotText(rawText);

  const sent = await sendWithStyleFallback(
    (opts) => ctx.telegram.sendMessage(chatId, rendered.text, opts),
    {
      entities: rendered.entities.length ? rendered.entities : undefined,
      ...markupExtra
    }
  );

  if (chatId && sent && sent.message_id) {
    saveDraft(userId, { panel_chat_id: chatId, panel_message_id: sent.message_id });
    if (oldPanelId && Number(oldPanelId) !== Number(sent.message_id)) {
      deleteMsgBackground(ctx, chatId, oldPanelId);
    }
  }
  return sent;
}

async function editPanelMessage(ctx, chatId, messageId, rawText, markupExtra = {}) {
  const rendered = renderBotText(rawText);
  return sendWithStyleFallback(
    (opts) => ctx.telegram.editMessageText(chatId, messageId, undefined, rendered.text, opts),
    {
      entities: rendered.entities.length ? rendered.entities : undefined,
      ...markupExtra
    }
  );
}

async function createBotSourcePostMessage(ctx, sourceChatId, draft) {
  const built = buildFinalPostContent(draft);
  const hasMedia = draft.media_type !== 'none' && Boolean(draft.media_file_id);

  if (hasMedia) {
    const opts = {
      caption: built.text || undefined,
      caption_entities: built.text && built.entities.length ? built.entities : undefined,
      reply_markup: built.replyMarkup
    };
    if (draft.media_type === 'photo') return sendWithStyleFallback((o) => ctx.telegram.sendPhoto(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'video') return sendWithStyleFallback((o) => ctx.telegram.sendVideo(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'document') return sendWithStyleFallback((o) => ctx.telegram.sendDocument(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'audio') return sendWithStyleFallback((o) => ctx.telegram.sendAudio(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'voice') return sendWithStyleFallback((o) => ctx.telegram.sendVoice(sourceChatId, draft.media_file_id, o), opts);
    if (draft.media_type === 'animation') return sendWithStyleFallback((o) => ctx.telegram.sendAnimation(sourceChatId, draft.media_file_id, o), opts);
  }

  return sendWithStyleFallback(
    (o) => ctx.telegram.sendMessage(sourceChatId, built.text || '(Empty)', o),
    {
      entities: built.text && built.entities.length ? built.entities : undefined,
      reply_markup: built.replyMarkup
    }
  );
}

async function forwardBotPostToTarget(ctx, userId, target) {
  const draft = getOrCreateDraft(userId);
  const hasContent =
    Boolean((draft.rendered_text || draft.raw_text || '').trim()) ||
    (draft.media_type !== 'none' && Boolean(draft.media_file_id));

  if (!hasContent) {
    return sendPanelMessage(ctx, userId, '⚠️ পোস্টের কোনো লেখা বা মিডিয়া নেই। আগে পোস্ট তৈরি করুন।', buildMainKeyboard());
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

  const chatId = (ctx.chat && ctx.chat.id) || draft.panel_chat_id;
  let sourceChatId = chatId;
  let sourceMessageId = draft.preview_message_id;

  if (!sourceChatId || !sourceMessageId) {
    const created = await createBotSourcePostMessage(ctx, chatId, draft);
    sourceChatId = chatId;
    sourceMessageId = created && created.message_id;
    if (sourceMessageId) {
      saveDraft(userId, { preview_message_id: sourceMessageId });
    }
  }

  if (!sourceChatId || !sourceMessageId) {
    return sendPanelMessage(ctx, userId, '❌ পোস্ট পাঠাতে সমস্যা হয়েছে।', buildMainKeyboard());
  }

  await ctx.telegram.forwardMessage(target.chat_id, sourceChatId, sourceMessageId);
  await clearDraftAndMessagesNow(ctx, userId, chatId);

  return sendPanelMessage(
    ctx,
    userId,
    `✅ ${target.title}-এ পোস্ট পাঠানো হয়েছে এবং ড্রাফট ও প্রিভিউ মুছে ফেলা হয়েছে।`,
    buildMainKeyboard()
  );
}

async function sendOrEditPreview(ctx, userId, editPostOnly = false, loadingMsgId = null) {
  const draft = getOrCreateDraft(userId);
  const chatId = (ctx.chat && ctx.chat.id) || draft.panel_chat_id;
  const built = buildFinalPostContent(draft);
  const hasMedia = draft.media_type !== 'none' && Boolean(draft.media_file_id);
  const managerKb = buildPostManagerInlineKeyboard();

  if (chatId && draft.preview_message_id) {
    try {
      if (hasMedia) {
        await sendWithStyleFallback(
          (o) => ctx.telegram.editMessageCaption(chatId, draft.preview_message_id, undefined, built.text || '', o),
          {
            caption_entities: built.text ? built.entities : [],
            reply_markup: built.replyMarkup
          }
        );
      } else {
        await sendWithStyleFallback(
          (o) => ctx.telegram.editMessageText(chatId, draft.preview_message_id, undefined, built.text || '(Empty)', o),
          {
            entities: built.text ? built.entities : [],
            reply_markup: built.replyMarkup
          }
        );
      }

      if (loadingMsgId) {
        await deleteMsgNow(ctx, chatId, loadingMsgId);
      }

      if (editPostOnly) {
        return;
      }

      if (draft.panel_message_id) {
        await deleteMsgNow(ctx, chatId, draft.panel_message_id);
      }
      const renderedManager = renderBotText(getPostManagerBoxText());
      const sentManager = await sendWithStyleFallback(
        (o) => ctx.reply(renderedManager.text, o),
        {
          entities: renderedManager.entities.length ? renderedManager.entities : undefined,
          reply_markup: managerKb
        }
      );
      if (sentManager && sentManager.message_id) {
        saveDraft(userId, { panel_chat_id: chatId, panel_message_id: sentManager.message_id });
      }
      return;
    } catch (_) {
      await deleteMsgNow(ctx, chatId, draft.preview_message_id);
    }
  }

  if (chatId && draft.panel_message_id) {
    await deleteMsgNow(ctx, chatId, draft.panel_message_id);
  }

  let sentPost = null;
  if (hasMedia) {
    const opts = {
      caption: built.text || undefined,
      caption_entities: built.text && built.entities.length ? built.entities : undefined,
      reply_markup: built.replyMarkup
    };
    if (draft.media_type === 'photo') sentPost = await sendWithStyleFallback((o) => ctx.replyWithPhoto(draft.media_file_id, o), opts);
    else if (draft.media_type === 'video') sentPost = await sendWithStyleFallback((o) => ctx.replyWithVideo(draft.media_file_id, o), opts);
    else if (draft.media_type === 'document') sentPost = await sendWithStyleFallback((o) => ctx.replyWithDocument(draft.media_file_id, o), opts);
    else if (draft.media_type === 'audio') sentPost = await sendWithStyleFallback((o) => ctx.replyWithAudio(draft.media_file_id, o), opts);
    else if (draft.media_type === 'voice') sentPost = await sendWithStyleFallback((o) => ctx.replyWithVoice(draft.media_file_id, o), opts);
    else if (draft.media_type === 'animation') sentPost = await sendWithStyleFallback((o) => ctx.replyWithAnimation(draft.media_file_id, o), opts);
  } else {
    sentPost = await sendWithStyleFallback(
      (o) => ctx.reply(built.text || '(Empty)', o),
      {
        entities: built.text && built.entities.length ? built.entities : undefined,
        reply_markup: built.replyMarkup
      }
    );
  }

  if (loadingMsgId) {
    await deleteMsgNow(ctx, chatId, loadingMsgId);
  }

  const renderedManager = renderBotText(getPostManagerBoxText());
  const sentManager = await sendWithStyleFallback(
    (o) => ctx.reply(renderedManager.text, o),
    {
      entities: renderedManager.entities.length ? renderedManager.entities : undefined,
      reply_markup: managerKb
    }
  );

  if (chatId) {
    saveDraft(userId, {
      panel_chat_id: chatId,
      preview_message_id: sentPost && sentPost.message_id ? sentPost.message_id : null,
      panel_message_id: sentManager && sentManager.message_id ? sentManager.message_id : null
    });
  }
}

async function openAddButtonTypeMenu(ctx, userId) {
  const cur = getOrCreateDraft(userId);
  const keepLayout = cur.btn_draft && cur.btn_draft.layout_per_row ? { layout_per_row: cur.btn_draft.layout_per_row } : {};
  saveDraft(userId, { step: 'choose_btn_type', btn_draft: keepLayout });
  const text = [
    '🔘 কোন বাটন যোগ করবেন?',
    'নিচে Copy বা Link বাটন বেছে নিন 👇'
  ].join('\n');

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildButtonTypeSelectionKeyboard(userId)
  });
}

async function openButtonColorMenu(ctx, userId, btnDraftPatch = {}) {
  const cur = getOrCreateDraft(userId);
  const nextDraft = { ...(cur.btn_draft || {}), ...btnDraftPatch };
  saveDraft(userId, { step: 'choose_btn_color', btn_draft: nextDraft });

  const text = [
    '🎨 বাটনের রঙ বেছে নিন 👇'
  ].join('\n');

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildButtonColorSelectionKeyboard()
  });
}

async function openArrangeButtonsMenu(ctx, userId) {
  const draft = getOrCreateDraft(userId);
  const buttons = Array.isArray(draft.custom_buttons) ? draft.custom_buttons : [];
  if (buttons.length < 2) {
    return openAddButtonTypeMenu(ctx, userId);
  }

  const activePerRow = sanitizePerRow((draft.btn_draft && draft.btn_draft.layout_per_row) || (buttons[0] && buttons[0].per_row) || 1);
  saveDraft(userId, {
    step: 'arrange_buttons',
    btn_draft: { ...(draft.btn_draft || {}), layout_per_row: activePerRow }
  });

  const orderLines = buttons.map((b, idx) => `${idx + 1}. ${String(b.text || 'Button')} (${sanitizeButtonStyle(b.style || 'primary')})`);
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

async function openPostNowMenu(ctx, userId) {
  saveDraft(userId, { step: 'post_now_menu', btn_draft: {} });
  const text = [
    '🚀 আপনি কীভাবে পোস্ট করতে চান?',
    '',
    '👉 Direct Post: সরাসরি আপনার Group অথবা Channel-এ পোস্ট পাঠান।',
    '👉 Post Channel Help Bot: Forward Tag ছাড়া পোস্ট করতে Channel Help Bot-এর ইনবক্স খুলুন।'
  ].join('\n');

  return sendPanelMessage(ctx, userId, text, {
    reply_markup: buildPostNowChoiceKeyboard()
  });
}

async function openChannelSelectionStep(ctx, userId) {
  const targets = getUserTargets(userId);
  if (!targets.length) {
    return sendPanelMessage(
      ctx,
      userId,
      '⚠️ এখনো কোনো Group অথবা Channel যোগ করা হয়নি। পরবর্তী ধাপে যেতে আগে Add Channel অথবা Add Group ব্যবহার করে একটি যোগ করুন।',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'post:now_menu', 'post:cancel')
        }
      }
    );
  }

  saveDraft(userId, { step: 'select_channel', btn_draft: {} });

  const rows = targets.map((t) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`${t.chat_type === 'group' ? '👥' : '📢'} ${t.title}`),
      callback_data: `send:to:${t.id}`,
      style: 'success'
    })
  ]);

  const rendered = renderBotText(`🚀 কোন চ্যানেল বা গ্রুপে পাঠাবেন (${targets.length})?`);
  return sendWithStyleFallback(
    (o) => ctx.reply(rendered.text, o),
    {
      entities: rendered.entities.length ? rendered.entities : undefined,
      reply_markup: { inline_keyboard: attachBackCancelRow(rows, 'post:now_menu', 'post:cancel') }
    }
  );
}

async function openHelpAndGuide(ctx, userId) {
  const guideText = [
    '📖 হেল্প ও গাইড (ফ্রি বট ❤️)',
    '• Forward Tag ছাড়া পোস্ট করতে @ChannelHelpBot ব্যবহার করুন।',
    '• ১. এখানে পোস্ট ও Premium Emoji তৈরি করুন।',
    '• ২. পোস্টটি @ChannelHelpBot-এ ফরোয়ার্ড করে Publish দিন।'
  ].join('\n');

  return sendPanelMessage(ctx, userId, guideText, buildMainKeyboard());
}

async function openAdminDashboard(ctx, userId) {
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
          applyMappedEmojiToButton({ text: toDarkBold('🔒 Force Sub'), callback_data: 'admin:fsub', style: 'primary' }),
          applyMappedEmojiToButton({ text: toDarkBold('👥 All Users'), callback_data: 'admin:users', style: 'primary' })
        ],
        [
          applyMappedEmojiToButton({ text: toDarkBold('✨ Edit Bot Emoji'), callback_data: 'admin:edit_bot_emoji', style: 'success' })
        ]
      ],
      'post:cancel',
      'post:cancel'
    )
  };

  return sendPanelMessage(ctx, userId, dashText, { reply_markup: kb });
}

async function openAdminForceSubMenu(ctx, userId) {
  const chats = getForceSubChats();
  const lines = [
    `🔒 Force Sub চ্যানেল (${chats.length})`
  ];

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

async function openAllUsersList(ctx, userId) {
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
  const kbRows = [];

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

async function openUserProfileView(ctx, adminUserId, targetUserId) {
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

async function openEditBotEmojiMenu(ctx, userId) {
  const rows = db
    .prepare(`SELECT standard_emoji_key, standard_emoji, custom_emoji_id FROM bot_emoji_mappings ORDER BY updated_at DESC`)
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
  rows.forEach((r, idx) => {
    lines.push(`${idx + 1}. ${r.standard_emoji} -> ID: ${r.custom_emoji_id}`);
  });

  const kbRows = rows.map((r) => [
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

async function openMyChannelsMenu(ctx, userId) {
  const allTargets = getUserTargets(userId);
  // Use visible-height blank spacer lines (Hangul filler) because
  // Telegram clients may visually collapse consecutive empty lines.
  const spacer = 'ㅤ';
  const lines = [
    `📢 আপনার চ্যানেল ও গ্রুপ: ${allTargets.length} টি`,
    spacer,
    spacer
  ];

  if (!allTargets.length) {
    lines.push('কোনো চ্যানেল বা গ্রুপ যোগ করা নেই।');
  } else {
    allTargets.forEach((t, idx) => {
      const kind = t.chat_type === 'group' ? 'গ্রুপ' : 'চ্যানেল';
      lines.push(`${idx + 1}. ${kind} ${t.chat_id}`);
      lines.push(spacer, spacer);
    });
    lines.push('🗑️ মুছতে নিচের বাটন চাপুন 👇');
  }

  const inlineRows = allTargets.map((t) => [
    applyMappedEmojiToButton({
      text: toDarkBold(`🗑️ Remove ${t.title}`),
      callback_data: `target:rm:${t.id}`,
      style: 'danger'
    })
  ]);

  const rendered = renderBotText(lines.join('\n'));
  return sendWithStyleFallback(
    (o) => ctx.reply(rendered.text, o),
    {
      entities: rendered.entities.length ? rendered.entities : undefined,
      reply_markup: inlineRows.length ? { inline_keyboard: inlineRows } : undefined
    }
  );
}

async function registerForceSubEntry(ctx, userId, chatId, username, inviteLink, customTitle = null) {
  let finalChatId = String(chatId || '').trim();
  let finalUsername = username ? `@${String(username).replace(/^@/, '')}` : null;
  let finalInviteLink = inviteLink || (finalUsername ? `https://t.me/${finalUsername.slice(1)}` : null);
  let finalTitle = customTitle || finalUsername || finalChatId || 'Channel';

  const lookupTarget = finalChatId || finalUsername;
  if (lookupTarget) {
    try {
      const chatInfo = await withTimeout(ctx.telegram.getChat(lookupTarget), 2500);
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
    return { ok: false, message: 'Invalid chat ID or link.' };
  }

  if (/^-?\d+$/.test(finalChatId)) {
    try {
      const reqLink = await withTimeout(
        ctx.telegram.callApi('createChatInviteLink', {
          chat_id: finalChatId,
          creates_join_request: true
        }),
        3000
      );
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
    ok: true,
    chatId: finalChatId,
    username: finalUsername,
    title: finalTitle,
    inviteLink: finalInviteLink
  };
}

rebuildEmojiMemoryCache();

const bot = new Telegraf(BOT_TOKEN);

bot.on('chat_join_request', async (ctx) => {
  const req = ctx.chatJoinRequest;
  if (!req || !req.chat || !req.from) return;
  const chatId = String(req.chat.id);
  const userId = Number(req.from.id);
  const reqLink = req.invite_link && req.invite_link.invite_link ? String(req.invite_link.invite_link) : null;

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

bot.on('chat_member', async (ctx) => {
  const upd = ctx.chatMember;
  if (!upd || !upd.chat || !upd.new_chat_member || !upd.new_chat_member.user) return;
  const chatId = String(upd.chat.id);
  const uid = Number(upd.new_chat_member.user.id);
  const status = upd.new_chat_member.status;

  if (['member', 'administrator', 'creator', 'left', 'kicked'].includes(status)) {
    clearPendingJoinRequest(chatId, uid);
  }
});

bot.use(async (ctx, next) => {
  const userId = ctx.from && ctx.from.id;
  if (!userId) return next();

  recordBotUser(ctx.from);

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

bot.command('admin', async (ctx) => {
  const userId = ctx.from.id;
  if (!isEnvAdmin(userId)) return;
  const chatId = ctx.chat && ctx.chat.id;
  deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);
  saveDraft(userId, { step: 'idle', pending_bot_emoji: null, btn_draft: {} });
  return openAdminDashboard(ctx, userId);
});

bot.command('emoji', async (ctx) => {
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

bot.command('emojilist', async (ctx) => {
  const userId = ctx.from.id;
  if (!isEnvAdmin(userId)) return;
  const rows = db
    .prepare(`SELECT standard_emoji, custom_emoji_id FROM bot_emoji_mappings ORDER BY updated_at DESC`)
    .all();

  if (!rows.length) {
    return sendPanelMessage(ctx, userId, 'No bot emoji mappings saved yet.', buildMainKeyboard());
  }

  const lines = rows.map((r) => `${r.standard_emoji} : ${r.custom_emoji_id}`).join('\n');
  return sendPanelMessage(ctx, userId, `Saved Bot Emoji Mappings:\n${lines}`, buildMainKeyboard());
});

bot.command('delemoji', async (ctx) => {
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

bot.command('connect', async (ctx) => {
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

  let chatId = null;
  let username = null;
  let inviteLink = null;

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

  const saved = await registerForceSubEntry(ctx, userId, chatId, username, inviteLink);
  if (!saved.ok) {
    return sendPanelMessage(
      ctx,
      userId,
      'Usage: /connect <chat_id> <username>',
      buildMainKeyboard()
    );
  }

  return sendPanelMessage(
    ctx,
    userId,
    `✅ কানেক্ট হয়েছে: ${saved.title} | ID: ${saved.chatId}`,
    buildMainKeyboard()
  );
});

bot.command('disconnect', async (ctx) => {
  const userId = ctx.from.id;
  if (!isEnvAdmin(userId)) return;
  const parts = (ctx.message.text || '').trim().split(/\s+/).slice(1);
  const targetRaw = (parts[0] || '').trim();

  if (!targetRaw) {
    return sendPanelMessage(
      ctx,
      userId,
      'Usage: /disconnect <chat_id>',
      buildMainKeyboard()
    );
  }

  const parsed = parseTelegramLinkOrId(targetRaw);
  const candidates = new Set([targetRaw]);
  if (parsed?.chatId) candidates.add(String(parsed.chatId));
  if (parsed?.username) candidates.add(String(parsed.username));
  if (parsed?.inviteLink) candidates.add(String(parsed.inviteLink));

  let totalChanges = 0;
  for (const c of candidates) {
    const res = db
      .prepare(`DELETE FROM force_sub_chats WHERE chat_id = ? OR LOWER(username) = LOWER(?) OR invite_link = ?`)
      .run(String(c), String(c), String(c));
    totalChanges += res.changes || 0;
  }

  if (totalChanges > 0) {
    return sendPanelMessage(ctx, userId, `✅ ডিসকানেক্ট হয়েছে: ${targetRaw}`, buildMainKeyboard());
  }
  return sendPanelMessage(ctx, userId, `⚠️ লিস্টে পাওয়া যায়নি: ${targetRaw}`, buildMainKeyboard());
});

bot.command(['start', 'help'], async (ctx) => {
  const userId = ctx.from.id;

  const missing = await getMissingForceSubChannels(ctx, userId);
  if (missing.length > 0) {
    return sendForceSubPrompt(ctx, userId, false, missing);
  }

  await clearDraftAndMessagesNow(ctx, userId);

  const userName = getUserDisplayName(ctx.from);
  return sendPanelMessage(
    ctx,
    userId,
    `✅ ভেরিফায়েড! স্বাগতম ${userName} 🎉\nনিচের মেনু থেকে বেছে নিন 👇`,
    buildMainKeyboard()
  );
});

bot.command('addemoji', async (ctx) => {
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

bot.command('cancel', async (ctx) => {
  const userId = ctx.from.id;
  const chatId = ctx.chat && ctx.chat.id;
  deleteMsgBackground(ctx, chatId, ctx.message && ctx.message.message_id);
  await clearDraftAndMessagesNow(ctx, userId, chatId);

  return sendPanelMessage(ctx, userId, '❌ বাতিল করা হয়েছে।', buildMainKeyboard());
});

bot.on('callback_query', async (ctx, next) => {
  const userId = ctx.from.id;
  const data = ctx.callbackQuery.data || '';
  if (/^(?:dlv|dla|dlcancel|songcancel|songpick|canceljob|cancel|fmt|mode):/.test(data)) return next();

  if (data === 'fsub:verify') {
    const missing = await getMissingForceSubChannels(ctx, userId);
    if (missing.length > 0) {
      return sendForceSubPrompt(ctx, userId, true, missing);
    }
    await ctx.answerCbQuery('✅ ভেরিফায়েড!').catch(() => {});
    if (ctx.callbackQuery.message) {
      deleteMsgBackground(ctx, ctx.callbackQuery.message.chat.id, ctx.callbackQuery.message.message_id);
    }
    const userName = getUserDisplayName(ctx.from);
    return sendPanelMessage(
      ctx,
      userId,
      `✅ ভেরিফায়েড! স্বাগতম ${userName} 🎉\nনিচের মেনু থেকে বেছে নিন 👇`,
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
    const res = db.prepare(`DELETE FROM force_sub_chats WHERE chat_id = ?`).run(String(targetChatId));
    ctx.answerCbQuery(res.changes > 0 ? 'Removed' : 'Already removed').catch(() => {});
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
      ctx.answerCbQuery('Already removed', { show_alert: true }).catch(() => {});
      return;
    }
    removeUserTarget(userId, rowId);
    ctx.answerCbQuery(`Removed ${existing.title}`).catch(() => {});
    if (ctx.callbackQuery.message) {
      deleteMsgBackground(ctx, ctx.callbackQuery.message.chat.id, ctx.callbackQuery.message.message_id);
    }
    return openMyChannelsMenu(ctx, userId);
  }

  if (data.startsWith('send:to:')) {
    const rowId = Number(data.replace('send:to:', ''));
    const target = getUserTargetById(userId, rowId);
    if (!target) {
      ctx.answerCbQuery(toDarkBold('Target not found'), { show_alert: true }).catch(() => {});
      return;
    }
    ctx.answerCbQuery(toDarkBold(`Forwarding -> ${target.title}...`)).catch(() => {});
    return forwardBotPostToTarget(ctx, userId, target);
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
    const updatedButtons = (draft.custom_buttons || []).map((b) => ({ ...b, per_row: pickedRow }));
    saveDraft(userId, {
      step: 'arrange_buttons',
      custom_buttons: updatedButtons,
      btn_draft: { ...(draft.btn_draft || {}), layout_per_row: pickedRow }
    });
    await sendOrEditPreview(ctx, userId, true);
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
      await sendOrEditPreview(ctx, userId, true);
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
      await sendOrEditPreview(ctx, userId, true);
    }
    return openArrangeButtonsMenu(ctx, userId);
  }

  if (data === 'btn:pick_type:copy') {
    const cur = getOrCreateDraft(userId);
    const keepLayout = cur.btn_draft && cur.btn_draft.layout_per_row ? cur.btn_draft.layout_per_row : 1;
    saveDraft(userId, {
      step: 'await_btn_name',
      btn_draft: { type: 'copy', style: 'primary', per_row: keepLayout, layout_per_row: keepLayout }
    });
    return sendPanelMessage(
      ctx,
      userId,
      '📋 Copy Button\n\n👉 Please enter button name:',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
        }
      }
    );
  }

  if (data === 'btn:pick_type:link') {
    const cur = getOrCreateDraft(userId);
    const keepLayout = cur.btn_draft && cur.btn_draft.layout_per_row ? cur.btn_draft.layout_per_row : 1;
    saveDraft(userId, {
      step: 'await_btn_name',
      btn_draft: { type: 'link', style: 'success', per_row: keepLayout, layout_per_row: keepLayout }
    });
    return sendPanelMessage(
      ctx,
      userId,
      '🔗 Link Button\n\n👉 Please enter button name:',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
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

    const defaultRow = sanitizePerRow(bd.layout_per_row || (draft.custom_buttons[0] && draft.custom_buttons[0].per_row) || 1);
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
    await sendOrEditPreview(ctx, userId, true);
    const draft = getOrCreateDraft(userId);
    const chatId = (ctx.chat && ctx.chat.id) || draft.panel_chat_id;
    const renderedManager = renderBotText(getPostManagerBoxText());
    const sentManager = await sendWithStyleFallback(
      (o) => ctx.telegram.sendMessage(chatId, renderedManager.text, o),
      {
        entities: renderedManager.entities.length ? renderedManager.entities : undefined,
        reply_markup: buildPostManagerInlineKeyboard()
      }
    );
    if (chatId && sentManager && sentManager.message_id) {
      if (draft.panel_message_id && Number(draft.panel_message_id) !== Number(sentManager.message_id)) {
        await deleteMsgNow(ctx, chatId, draft.panel_message_id);
      }
      saveDraft(userId, { panel_chat_id: chatId, panel_message_id: sentManager.message_id });
    }
    return;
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
    saveDraft(userId, { step: 'preview', btn_draft: {} });
    return sendOrEditPreview(ctx, userId, false);
  }

  if (data === 'post:preview_chat') {
    const draft = getOrCreateDraft(userId);
    const hasContent =
      Boolean((draft.rendered_text || draft.raw_text || '').trim()) ||
      (draft.media_type !== 'none' && Boolean(draft.media_file_id));

    if (!hasContent) {
      return sendPanelMessage(ctx, userId, '⚠️ প্রিভিউ করার মতো কিছু নেই।', buildMainKeyboard());
    }

    return sendOrEditPreview(ctx, userId, false);
  }

  if (data === 'post:refresh') {
    const draft = getOrCreateDraft(userId);
    if (!draft.raw_text) return;
    const baseEntities = Array.isArray(draft.raw_entities) ? draft.raw_entities : [];
    const enrichedText = injectSmartKeywordEmojis(draft.raw_text, baseEntities);
    const spans = findOrdinaryEmojiSpans(enrichedText, baseEntities);
    if (!spans.length) {
      return;
    }
    const res = transformPostEmojis(draft.raw_text, draft.raw_entities, {
      isRefresh: true,
      usedCombinations: draft.used_combinations
    });
    saveDraft(userId, {
      step: 'preview',
      rendered_text: res.text,
      rendered_entities: res.entities,
      used_combinations: [...draft.used_combinations, res.combinationKey].slice(-80)
    });
    return sendOrEditPreview(ctx, userId, true);
  }

  if (data === 'post:cancel') {
    await clearDraftAndMessagesNow(ctx, userId);
    return sendPanelMessage(ctx, userId, '❌ Cancelled.', buildMainKeyboard());
  }
});

bot.on('message', async (ctx, next) => {
  const userId = ctx.from.id;
  const msg = ctx.message;
  const chatId = ctx.chat && ctx.chat.id;
  const draft = getOrCreateDraft(userId);
  const incomingPanelKey = normalizeButtonCompareKey(msg.text || '');
  if (downloaderModeUsers.has(userId) &&
      incomingPanelKey !== 'create post' &&
      incomingPanelKey !== 'video downloader') return next();

  if (incomingPanelKey === 'video downloader') {
    downloaderModeUsers.add(userId);
    deleteMsgBackground(ctx, chatId, msg.message_id);
    return sendPanelMessage(ctx, userId,
      '🎬 Video Downloader চালু হয়েছে।\nপাবলিক ভিডিও লিংক পাঠান। পোস্ট বটে ফিরতে “✨ Create Post” চাপুন।',
      buildMainKeyboard());
  }
  if (incomingPanelKey === 'create post') {
    downloaderModeUsers.delete(userId);
    deleteMsgBackground(ctx, chatId, msg.message_id);
    const missing = await getMissingForceSubChannels(ctx, userId);
    if (missing.length > 0) return sendForceSubPrompt(ctx, userId, false, missing);
    if (getUserTargets(userId).length === 0) {
      return sendPanelMessage(ctx, userId,
        '⚠️ পরবর্তী ধাপে যেতে আগে আপনার Group অথবা Channel যোগ করুন। বটকে সেখানে Admin হিসেবে যুক্ত করে Add Group অথবা Add Channel ব্যবহার করুন।',
        buildMainKeyboard());
    }
    if (chatId && draft.panel_message_id) await deleteMsgNow(ctx, chatId, draft.panel_message_id);
    saveDraft(userId, { panel_message_id: null });
    return openCreatePostInputStep(ctx, userId, false);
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
    const customEnt = entities.find((e) => e.type === 'custom_emoji' && e.custom_emoji_id);
    const spans = findOrdinaryEmojiSpans(rawBtnName, entities);
    let iconId = customEnt ? String(customEnt.custom_emoji_id) : null;
    if (!iconId && spans.length > 0) {
      iconId = resolvePremiumEmojiIdForButtonSpan(spans[0].emoji);
    }

    const btnType = (draft.btn_draft && draft.btn_draft.type) || 'link';
    const btnStyle = (draft.btn_draft && draft.btn_draft.style) || (btnType === 'copy' ? 'primary' : 'success');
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
        '📋 Copy বাটন: কপি করার টেক্সট পাঠান 👇',
        {
          reply_markup: {
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
          }
        }
      );
    }

    return sendPanelMessage(
      ctx,
      userId,
      '🔗 Link বাটন: লিংক পাঠান (https://...) 👇',
      {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
        }
      }
    );
  }

  if (draft.step === 'await_btn_copy_text') {
    const copyVal = (msg.text || '').trim();
    deleteMsgBackground(ctx, chatId, msg.message_id);

    if (!copyVal) {
      return sendPanelMessage(ctx, userId, '⚠️ কপি টেক্সট লিখুন:', {
        reply_markup: {
          inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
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
            inline_keyboard: attachBackCancelRow([], 'btn:add_menu', 'post:cancel')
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
      saveDraft(userId, { step: 'idle', pending_bot_emoji: null });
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
      const customEnt = entities.find((e) => e.type === 'custom_emoji' && e.custom_emoji_id);
      let customEmojiId = null;
      let fallbackEmoji = draft.pending_bot_emoji || '✨';

      if (customEnt) {
        customEmojiId = String(customEnt.custom_emoji_id);
        fallbackEmoji = txt.slice(customEnt.offset, customEnt.offset + customEnt.length) || fallbackEmoji;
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
    const customEnt = entities.find((e) => e.type === 'custom_emoji' && e.custom_emoji_id);
    deleteMsgBackground(ctx, chatId, msg.message_id);

    let customEmojiId = null;
    let fallbackEmoji = draft.pending_bot_emoji || '✨';

    if (customEnt) {
      customEmojiId = String(customEnt.custom_emoji_id);
      fallbackEmoji = txt.slice(customEnt.offset, customEnt.offset + customEnt.length) || fallbackEmoji;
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
      pending_bot_emoji: null
    });

    return sendPanelMessage(
      ctx,
      userId,
      `✅ আপডেট হয়েছে: ${stdEmoji} -> ${customEmojiId}`,
      buildMainKeyboard()
    );
  }

  if (msg.chat_shared) {
    const shared = msg.chat_shared;
    const pickedChatId = String(shared.chat_id);
    const expectedType = Number(shared.request_id) === 102 ? 'group' : 'channel';
    deleteMsgBackground(ctx, chatId, msg.message_id);

    const check = await verifyBotAdminInChat(ctx, pickedChatId);
    if (!check.ok) {
      const errText = `❌ এই ${expectedType}-এ বটকে অ্যাডমিন ও পোস্ট পারমিশন দিন।`;
      try {
        await ctx.reply(toDarkBold(errText), buildMainKeyboard());
      } catch (_) {}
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
      `✅ ${expectedType === 'group' ? 'Group' : 'Channel'} যোগ হয়েছে: ${title}`,
      buildMainKeyboard()
    );
  }

  const incomingText = (msg.text || '').trim();
  if (draft.step === 'idle' && incomingText && /^(?:https?:\/\/)?t\.me\/(?:c\/\d+\/\d+|\+[^\s]+|joinchat\/[^\s]+|[A-Za-z0-9_]{3,}(?:\/\d+)?)$/i.test(incomingText)) {
    const parsedLink = parseTelegramLinkOrId(incomingText);
    if (parsedLink && (parsedLink.chatId || parsedLink.inviteLink)) {
      deleteMsgBackground(ctx, chatId, msg.message_id);
      const saved = await registerForceSubEntry(
        ctx,
        userId,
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

  const btnKey = normalizeButtonCompareKey(incomingText);

  if (btnKey === 'my account') {
    deleteMsgBackground(ctx, chatId, msg.message_id);
    if (draft.step === 'waiting_post') {
      saveDraft(userId, { step: 'idle', media_type: 'none', media_file_id: null });
    }
    const fullName = getUserDisplayName(ctx.from);
    const chCount = getUserTargets(userId, 'channel').length;
    const grpCount = getUserTargets(userId, 'group').length;

    const infoText = [
      '👤 আমার অ্যাকাউন্ট',
      `• নাম: ${fullName} | ID: ${userId}`,
      `• Channel: ${chCount} | Group: ${grpCount}`
    ].join('\n');

    return sendPanelMessage(ctx, userId, infoText, buildMainKeyboard());
  }

  if (btnKey === 'my channel') {
    deleteMsgBackground(ctx, chatId, msg.message_id);
    if (draft.step === 'waiting_post') {
      saveDraft(userId, { step: 'idle', media_type: 'none', media_file_id: null });
    }
    return openMyChannelsMenu(ctx, userId);
  }

  if (btnKey === 'help and guide' || btnKey === 'help guide') {
    deleteMsgBackground(ctx, chatId, msg.message_id);
    return openHelpAndGuide(ctx, userId);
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
    const packInfo = result.totalPackEmojis > 0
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
  let mediaFileId = null;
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
    saveDraft(userId, { step: 'waiting_post', media_type: mediaType, media_file_id: mediaFileId });
    return sendPanelMessage(ctx, userId, '🖼 মিডিয়া সেভ হয়েছে। এবার পোস্টের টেক্সট বা ক্যাপশন পাঠান:', {
      reply_markup: {
        inline_keyboard: attachCancelOnlyRow([], 'post:cancel')
      }
    });
  }

  if (!rawText) return;

  deleteMsgBackground(ctx, chatId, msg.message_id);

  let loadingMsgId = null;
  try {
    if (chatId && draft.panel_message_id) {
      await editPanelMessage(ctx, chatId, draft.panel_message_id, '⏳ পোস্ট প্রসেস হচ্ছে...');
      loadingMsgId = draft.panel_message_id;
    } else if (chatId) {
      const renderedLoad = renderBotText('⏳ পোস্ট প্রসেস হচ্ছে...');
      const sentLoad = await sendWithStyleFallback(
        (o) => ctx.telegram.sendMessage(chatId, renderedLoad.text, o),
        { entities: renderedLoad.entities.length ? renderedLoad.entities : undefined }
      );
      if (sentLoad && sentLoad.message_id) {
        loadingMsgId = sentLoad.message_id;
      }
    }
  } catch (_) {}

  const transformed = transformPostEmojis(rawText, rawEntities, { isRefresh: false });

  saveDraft(userId, {
    step: 'preview',
    media_type: mediaType !== 'none' ? mediaType : draft.media_type,
    media_file_id: mediaFileId || draft.media_file_id,
    raw_text: rawText,
    raw_entities: rawEntities,
    rendered_text: transformed.text,
    rendered_entities: transformed.entities,
    used_combinations: [transformed.combinationKey],
    custom_buttons: [],
    btn_draft: {}
  });

  return sendOrEditPreview(ctx, userId, false, loadingMsgId);
});

// ---------------------------------------------------------------------------
// Video Downloader module (based on bot.py: quality picker, auto-compress,
// 12-block progress stages, file_id cache, and instant temp cleanup).
// ---------------------------------------------------------------------------
const DL_MAX_SIZE_MB = Number(process.env.MAX_FILE_MB || 49);
const DL_MAX_CONCURRENT = Math.max(1, Math.min(20, Number(process.env.MAX_PARALLEL || process.env.MAX_CONCURRENT_DOWNLOADS || 4)));
const DL_DIR = path.resolve(process.env.DOWNLOAD_DIR || path.join(os.tmpdir(), 'dl_jobs'));
const DL_CACHE_DB = path.resolve(process.env.CACHE_DB || path.join(path.dirname(DB_PATH), 'cache.db'));
const DL_UPDATE_EVERY_MS = 1500;
const DL_SEP = '❃──────✧❃✦❃✧──────❃';
const DL_SAD_REACTIONS = ['😢', '😭', '💔', '👎', '🤡', '🥱', '🤨', '😐', '🥴', '🙈', '🤷', '😨', '🤬', '💩', '😡'];

fs.mkdirSync(DL_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DL_CACHE_DB), { recursive: true });

const dlRawCacheDb = new DatabaseSync(DL_CACHE_DB);
dlRawCacheDb.exec(`
  CREATE TABLE IF NOT EXISTS cache (
    cache_key TEXT PRIMARY KEY,
    kind TEXT,
    file_id TEXT
  )
`);

function dlCacheGet(cacheKey) {
  const row = dlRawCacheDb.prepare('SELECT kind, file_id FROM cache WHERE cache_key = ?').get(String(cacheKey));
  return row ? [row.kind, row.file_id] : null;
}

function dlCachePut(cacheKey, kind, fileId) {
  dlRawCacheDb.prepare('INSERT OR REPLACE INTO cache (cache_key, kind, file_id) VALUES (?, ?, ?)').run(
    String(cacheKey),
    String(kind),
    String(fileId)
  );
}

const dlPending = new Map();
const dlActiveJobs = new Map();
let dlActiveCount = 0;
const dlWaitQueue = [];

async function dlAcquireSlot() {
  if (dlActiveCount < DL_MAX_CONCURRENT) {
    dlActiveCount++;
    return;
  }
  await new Promise((resolve) => dlWaitQueue.push(resolve));
  dlActiveCount++;
}

function dlReleaseSlot() {
  dlActiveCount = Math.max(0, dlActiveCount - 1);
  const next = dlWaitQueue.shift();
  if (next) next();
}

function dlWipe(folder) {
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

function dlFmtMb(size) {
  if (!size) return '?';
  return `${(Number(size) / 1024 / 1024).toFixed(1)} MB`;
}

function dlProgressBar(percent) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.floor((p / 100) * 12);
  return '🟥'.repeat(filled) + '⬛'.repeat(12 - filled);
}

function dlMakeBtn(label, callbackData, style) {
  return applyMappedEmojiToButton({
    text: label,
    callback_data: callbackData,
    ...(style ? { style } : {})
  });
}

async function dlReactRandom(ctx, message) {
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
  constructor(telegram, chatId, title, status, fake = false, jobId = null) {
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
    return `⁝ ${this.title} ⁝\n${DL_SEP}\n${dlProgressBar(this.percent)}\n⚡ ${this.percent.toFixed(0)}%\n${this.status}\n${DL_SEP}`;
  }

  markup() {
    if (!this.jobId) return undefined;
    return {
      inline_keyboard: [[dlMakeBtn('❌ Cancel', `dlcancel:${this.jobId}`, 'danger')]]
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
      (opts) => this.telegram.editMessageText(this.chatId, this.msg.message_id, undefined, rendered.text, opts),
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

function dlRunProcess(command, args, opts = {}) {
  const { signal, onLine, cwd } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const abort = () => {
      try { child.kill('SIGTERM'); } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    const emit = (chunk) => {
      if (!onLine) return;
      for (const line of chunk.toString().split(/[\r\n]+/)) {
        const clean = line.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
        if (clean) onLine(clean);
      }
    };
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      emit(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
      emit(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new Error('Download cancelled'));
      if (code !== 0) return reject(new Error((stderr || stdout || `${command} exited ${code}`).slice(-1500)));
      resolve({ stdout, stderr });
    });
  });
}

async function dlInspectInfo(url) {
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
  const byHeight = new Map();

  for (const f of info.formats || []) {
    const h = Number(f.height || 0);
    if (!h || !f.vcodec || f.vcodec === 'none') continue;
    let size = Number(f.filesize || f.filesize_approx || 0);
    if (!size && f.tbr && duration) {
      size = (Number(f.tbr) * 1000 / 8) * duration;
    }
    if ((!f.acodec || f.acodec === 'none') && duration) {
      size = (size || 0) + (128 * 1000 / 8) * duration;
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

async function dlGetDuration(file) {
  const { stdout } = await dlRunProcess('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'json',
    file
  ]);
  const parsed = JSON.parse(stdout);
  const dur = Number(parsed?.format?.duration || 0);
  if (!Number.isFinite(dur) || dur <= 0) throw new Error('Invalid duration');
  return dur;
}

async function dlDownloadFile(url, mode, height, folder, stage, signal) {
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
      '--format', 'bestaudio/best',
      '--extract-audio',
      '--audio-format', 'mp3',
      '--audio-quality', '192K'
    );
  } else {
    const h = Number(height || 720);
    args.push(
      '--format', `bestvideo[height<=${h}]+bestaudio/best[height<=${h}]/best`,
      '--merge-output-format', 'mp4'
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
  const files = [];
  for (const name of entries) {
    const full = path.join(folder, name);
    const st = await fsPromises.stat(full).catch(() => null);
    if (st && st.isFile()) files.push({ full, size: st.size });
  }
  files.sort((a, b) => b.size - a.size);
  return files[0]?.full || null;
}

async function dlCompressVideo(src, dst, targetMb, stage, signal) {
  const duration = await dlGetDuration(src);
  const audioKbps = 96;
  const videoKbps = Math.max(Math.floor((targetMb * 8 * 1024) / duration) - audioKbps, 100);

  await dlRunProcess('ffmpeg', [
    '-y',
    '-i', src,
    '-c:v', 'libx264',
    '-b:v', `${videoKbps}k`,
    '-maxrate', `${videoKbps}k`,
    '-bufsize', `${videoKbps * 2}k`,
    '-preset', 'veryfast',
    '-c:a', 'aac',
    '-b:a', `${audioKbps}k`,
    '-movflags', '+faststart',
    '-progress', 'pipe:1',
    '-nostats',
    dst
  ], {
    signal,
    onLine(line) {
      const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
      if (m && duration > 0) {
        const doneSec = Number(m[1]) / (line.startsWith('out_time_us=') ? 1000000 : 1000);
        stage.percent = Math.max(0, Math.min(100, (doneSec * 100) / duration));
      }
    }
  });
}

async function dlUploadFile(ctx, filePath, chatId, stage, asAudio, signal) {
  const total = (await fsPromises.stat(filePath)).size;
  let sent = 0;
  const { Transform } = require('node:stream');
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

  const methodName = asAudio ? 'sendAudio' : 'sendVideo';
  const fieldName = asAudio ? 'audio' : 'video';
  const extra = asAudio ? {} : { supports_streaming: true };
  const sentMsg = asAudio
    ? await ctx.telegram.sendAudio(chatId, Input.fromReadableStream(meter, path.basename(filePath)), extra)
    : await ctx.telegram.sendVideo(chatId, Input.fromReadableStream(meter, path.basename(filePath)), extra);

  const mediaObj = sentMsg?.[fieldName] || {};
  return mediaObj.file_id || null;
}

setInterval(() => {
  const cutoff = Date.now() - 2 * 3600 * 1000;
  fsPromises.readdir(DL_DIR).then(async (names) => {
    for (const name of names) {
      const full = path.join(DL_DIR, name);
      const st = await fsPromises.stat(full).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        dlWipe(full);
      }
    }
  }).catch(() => {});
}, 1800 * 1000);

bot.command('dlstart', async (ctx) => {
  if (!downloaderModeUsers.has(ctx.from?.id)) return;
  const rendered = renderBotText('Hello! Send me any video or audio link and I will download it for you.\n\nSupported: YouTube, Facebook, Instagram, TikTok, Twitter/X, Reddit, SoundCloud and many more sites.');
  await sendWithStyleFallback(
    (opts) => ctx.reply(rendered.text, opts),
    { entities: rendered.entities.length ? rendered.entities : undefined }
  );
});

bot.on('message', async (ctx, next) => {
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
  const stage = new DlStage(ctx.telegram, chatId, 'CHECKING URL', '🔗 Reading your link, please wait...', true, checkJobId);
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

    const rows = info.qualities.map((q, idx) => {
      let label = `📥 ${q.height}p - ${dlFmtMb(q.size)}`;
      if (q.size && q.size > DL_MAX_SIZE_MB * 1024 * 1024) {
        label += ' (will compress)';
      }
      return [dlMakeBtn(label, `dlv:${idx}:${key}`, 'primary')];
    });
    rows.push([dlMakeBtn('📥 Audio (MP3)', `dla:${key}`, 'success')]);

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

bot.on('callback_query', async (ctx, next) => {
  const data = ctx.callbackQuery?.data || '';
  if (!/^(?:dlv|dla|dlcancel):/.test(data)) return next();

  await ctx.answerCbQuery().catch(() => {});
  const chatId = ctx.callbackQuery?.message?.chat?.id;
  const qMsgId = ctx.callbackQuery?.message?.message_id;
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
  let height = null;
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
      dlPending.delete(key);
      return;
    } catch (_) {}
  }

  const jobId = dlToken();
  const controller = new AbortController();
  dlActiveJobs.set(jobId, controller);
  const folder = path.join(DL_DIR, crypto.randomUUID());
  await fsPromises.mkdir(folder, { recursive: true });

  let currentStage = null;
  await dlAcquireSlot();

  try {
    currentStage = new DlStage(ctx.telegram, chatId, 'DOWNLOADING', '📥 Grabbing your file...', false, jobId);
    await currentStage.begin();

    let filePath = await dlDownloadFile(item.url, mode, height, folder, currentStage, controller.signal);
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
      currentStage = new DlStage(ctx.telegram, chatId, 'COMPRESSING', '🗜 Shrinking it to fit Telegram...', false, jobId);
      await currentStage.begin();
      const smallPath = path.join(folder, 'compressed.mp4');
      await dlCompressVideo(filePath, smallPath, DL_MAX_SIZE_MB - 2, currentStage, controller.signal);
      await currentStage.end();
      currentStage = null;
      await fsPromises.rm(filePath, { force: true }).catch(() => {});
      filePath = smallPath;
    }

    currentStage = new DlStage(ctx.telegram, chatId, 'UPLOADING', '📤 Sending it to your chat...', false, jobId);
    await currentStage.begin();

    const isAudio = mode === 'a' || filePath.toLowerCase().endsWith('.mp3');
    const fileId = await dlUploadFile(ctx, filePath, chatId, currentStage, isAudio, controller.signal);
    await currentStage.end();
    currentStage = null;

    if (fileId) {
      dlCachePut(cacheKey, isAudio ? 'audio' : 'video', fileId);
    }
  } catch (err) {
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

(async () => {
  try {
    await execFileAsync('yt-dlp', ['--version']);
    await execFileAsync('ffmpeg', ['-version']);
    console.log(`🎬 Video Downloader module ready. Concurrent downloads: ${DL_MAX_CONCURRENT}`);
  } catch (e) {
    console.error('[VIDEO DOWNLOADER] Install yt-dlp and FFmpeg to enable downloads:', e.message);
  }
})();

bot.catch((err) => {
  console.error('[BOT ERROR]', err.message);
});

process.on('SIGINT', () => {
  bot.stop('SIGINT');
  db.close();
  dlRawCacheDb.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  bot.stop('SIGTERM');
  db.close();
  dlRawCacheDb.close();
  process.exit(0);
});

bot.launch({
  allowedUpdates: ['message', 'callback_query', 'chat_join_request', 'chat_member']
}).then(() => {
  console.log('[INFO] Post Maker bot running.');
});
