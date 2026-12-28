import 'dotenv/config';
import {execFile as runBackup} from 'node:child_process';
import {workerEnabled} from './sandbox.ts';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  db,
  BOT_START_TIME,
  ADMIN_IDS,
  isEnvAdmin,
  getAdminAccess,
  isAuthorizedAdmin,
  normKey,
  invalidateEmojiCache,
  rebuildEmojiMemoryCache,
  getForceSubChats,
  parseTelegramLinkOrId,
  buildFullPermissions,
  normalizePermissions,
  parsePermissionsJson,
  hashPassword,
  verifyPassword,
  hashSessionToken,
  DEFAULT_AI_INBOX_INSTRUCTIONS,
  DEFAULT_AI_INBOX_FALLBACK,
  readAiInboxConfig,
  saveAiInboxConfig,
  addAiInstructionItem,
  updateAiInstructionItem,
  deleteAiInstructionItem,
  clearAiInstructionItems,
  resetAiInstructionItems,
  AP_CONFIG_PATH,
  readApConfig,
  saveApConfig,
  normalizeAndValidateApUrl,
  sanitizeApButtonStyle,
  sanitizeApOpenMode,
  getSafeAiProviders,
  upsertAiProviderConfig,
  deleteAiProviderConfig,
  reorderAiProvidersConfig,
  clearAllAiCooldowns,
  setAiProviderAsPrimary,
  AI_PROVIDER_CATALOG,
  getEnvAiFallbackAvailability,
  getOwnerPauseState,
  setOwnerPresenceConfig,
  getAiQuotaPauseState,
  logActivityEvent,
  searchActivityLogs,
  XKIRO_FREE_MODEL_CHAIN,
  getFeedbackTemplates,
  saveFeedbackTemplates,
  listFeedbackCampaignsWithDetails,
  type AiInstructionItem,
  type AdminPermissionKey,
  type AdminPermissions
} from './db.ts';
import {
  buildProviderSafeStatusSummary,
  getLiveAiActivitySnapshot
} from './ai.ts';
import {
  restoreManagedBots,
  prepareManagedBotShutdown,
  listTerminalHistory,
  clearTerminalHistory,
  runTerminalCommandSafe,
  listTerminalSessions,
  createTerminalSession,
  closeTerminalSession,
  pollTerminalSession,
  startCommandInSession,
  interruptTerminalSession,
  clearTerminalSession,
  autocompleteTerminalInput,
  readTerminalFile,
  writeTerminalFile
} from './terminal.ts';
import {
  startTelegramBot,
  stopTelegramBot,
  getBotInstance,
  registerForceSubEntry
} from './bot.ts';
import {
  invalidateTemplateCache,
  listAllMessageTemplates,
  listAllButtonTemplates
} from './templates.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.resolve(path.dirname(__filename), '..');
const PORT = 3000;
const isProd = process.env.NODE_ENV === 'production';

async function createServer() {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '1mb' }));

  const avatarCacheDir = path.resolve(__dirname, 'data', 'avatar_cache');
  const avatarNegativeCache = new Map<string, number>();
  const userSyncCache = new Map<number, number>();
  let botMeCache: { id: number; name: string; username: string; fetchedAt: number } | null = null;

  async function callTelegramApi(method: string, payload: Record<string, unknown> = {}) {
    const bot = getBotInstance();
    if (bot) {
      return await bot.telegram.callApi(method as any, payload);
    }
    const token = String(process.env.BOT_TOKEN || '').trim();
    if (!token) {
      throw new Error('BOT_TOKEN not configured');
    }
    const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const json: any = await resp.json();
    if (!json?.ok) {
      throw new Error(json?.description || 'Telegram API error');
    }
    return json.result;
  }

  async function getCachedBotMe() {
    if (botMeCache && Date.now() - botMeCache.fetchedAt < 5 * 60 * 1000) {
      return botMeCache;
    }
    const me = (await callTelegramApi('getMe', {})) as any;
    if (!me || !me.id) return null;
    const fullName =
      [me.first_name, me.last_name].filter(Boolean).join(' ').trim() ||
      (me.username ? String(me.username) : 'Telegram Bot');
    botMeCache = {
      id: Number(me.id),
      name: fullName,
      username: me.username ? `@${String(me.username).replace(/^@/, '')}` : '',
      fetchedAt: Date.now()
    };
    return botMeCache;
  }

  function scheduleUserProfileSync(userIds: number[]) {
    const token = String(process.env.BOT_TOKEN || '').trim();
    if (!token && !getBotInstance()) return;
    const now = Date.now();
    const candidates = userIds
      .filter((uid) => Number.isFinite(uid) && uid > 0 && now - (userSyncCache.get(uid) || 0) > 30 * 60 * 1000)
      .slice(0, 6);
    if (!candidates.length) return;

    for (const uid of candidates) {
      userSyncCache.set(uid, now);
    }

    setImmediate(async () => {
      for (const uid of candidates) {
        try {
          const chat = (await callTelegramApi('getChat', { chat_id: uid })) as any;
          if (!chat) continue;
          const realName =
            [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim() ||
            (chat.username ? String(chat.username) : '');
          const realUsername = chat.username
            ? `@${String(chat.username).replace(/^@/, '')}`
            : null;
          if (realName) {
            db.prepare(`UPDATE bot_users SET name = ?, username = COALESCE(?, username) WHERE user_id = ?`).run(
              realName,
              realUsername,
              uid
            );
            db.prepare(`UPDATE admin_accounts SET name = ?, username = COALESCE(?, username) WHERE admin_id = ?`).run(
              realName,
              realUsername,
              String(uid)
            );
          }
        } catch {}
      }
    });
  }

  function parseCookies(req: express.Request): Record<string, string> {
    const header = String(req.headers.cookie || '');
    const out: Record<string, string> = {};
    for (const part of header.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) {
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    }
    return out;
  }

  function isHttpsRequest(req: express.Request): boolean {
    const xfProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const origin = String(req.headers.origin || '').toLowerCase();
    const referer = String(req.headers.referer || '').toLowerCase();
    return (
      req.secure ||
      xfProto === 'https' ||
      origin.startsWith('https://') ||
      referer.startsWith('https://')
    );
  }

  function setSessionCookie(req: express.Request, res: express.Response, token: string, remember: boolean) {
    const isHttps = isHttpsRequest(req);
    const parts = [
      `admin_sid=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      isHttps ? 'SameSite=None' : 'SameSite=Lax'
    ];
    if (isHttps) {
      parts.push('Secure', 'Partitioned');
    }
    if (remember) {
      parts.push(`Max-Age=${24 * 60 * 60}`);
    }
    res.append('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(req: express.Request, res: express.Response) {
    const isHttps = isHttpsRequest(req);
    const parts = [
      'admin_sid=',
      'Path=/',
      'HttpOnly',
      'Max-Age=0',
      isHttps ? 'SameSite=None' : 'SameSite=Lax'
    ];
    if (isHttps) {
      parts.push('Secure', 'Partitioned');
    }
    res.append('Set-Cookie', parts.join('; '));
  }

  function verifyCsrf(req: express.Request): boolean {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
    if (String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest') return true;
    const origin = String(req.headers.origin || '');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (origin && host) {
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    }
    return false;
  }

  function timingSafeStringMatch(a: string, b: string): boolean {
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  interface AuthSessionContext {
    adminId: string;
    name: string;
    username: string;
    isSuper: boolean;
    remember: boolean;
    permissions: AdminPermissions;
  }

  function getEnvAdminPassword(): string {
    return String(process.env.ADMIN_PASSWORD || '').trim();
  }

  function needsInitialBootstrap(): boolean {
    if (getEnvAdminPassword()) return false;
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM admin_accounts`).get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0) === 0;
  }

  async function resolveTelegramProfile(adminIdStr: string): Promise<{ name: string; username: string }> {
    let name = '';
    let username = '';
    if (/^\d{4,20}$/.test(adminIdStr)) {
      const uid = Number(adminIdStr);
      const cachedRow = db
        .prepare(`SELECT name, username FROM bot_users WHERE user_id = ?`)
        .get(uid) as { name?: string; username?: string } | undefined;
      if (cachedRow?.name) name = String(cachedRow.name);
      if (cachedRow?.username) username = String(cachedRow.username);

      try {
        const chat = (await callTelegramApi('getChat', { chat_id: uid })) as any;
        if (chat) {
          const tgName =
            [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim() ||
            (chat.username ? String(chat.username) : '');
          const tgUsername = chat.username ? `@${String(chat.username).replace(/^@/, '')}` : '';
          if (tgName) name = tgName;
          if (tgUsername) username = tgUsername;
        }
      } catch {}
    }
    return { name: name || `Admin ${adminIdStr}`, username };
  }

  function listAllAdmins() {
    const rows = db
      .prepare(
        `SELECT admin_id, name, username, permissions_json, is_super, created_at, updated_at
         FROM admin_accounts
         ORDER BY is_super DESC, rowid ASC`
      )
      .all() as any[];

    const numericIds: number[] = [];
    const items = rows.map((r) => {
      const aid = String(r.admin_id);
      if (/^\d{4,20}$/.test(aid)) numericIds.push(Number(aid));
      const isSuper = Boolean(r.is_super) || isEnvAdmin(aid);
      return {
        adminId: aid,
        name: String(r.name || `Admin ${aid}`),
        username: r.username ? String(r.username) : '',
        isSuper,
        permissions: parsePermissionsJson(r.permissions_json, isSuper),
        createdAt: String(r.created_at || ''),
        updatedAt: String(r.updated_at || '')
      };
    });

    if (numericIds.length) {
      scheduleUserProfileSync(numericIds);
    }
    return items;
  }

  function resolveAuthSession(req: express.Request): AuthSessionContext | null {
    const cookies = parseCookies(req);
    const rawCookieToken = cookies.admin_sid || '';
    const authHeader = String(req.headers.authorization || '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = rawCookieToken || bearerToken;
    if (!token) return null;

    const tokenHash = hashSessionToken(token);
    const sess = db
      .prepare(
        `SELECT token_hash, admin_id, remember, expires_at
         FROM admin_sessions
         WHERE token_hash = ? AND datetime(expires_at) > datetime('now')`
      )
      .get(tokenHash) as
      | { token_hash: string; admin_id: string; remember: number; expires_at: string }
      | undefined;

    if (!sess) return null;

    const adminId = String(sess.admin_id);
    const envPass = getEnvAdminPassword();

    const row = db
      .prepare(`SELECT admin_id, name, username, permissions_json, is_super FROM admin_accounts WHERE admin_id = ?`)
      .get(adminId) as
      | { admin_id: string; name: string; username: string | null; permissions_json: string; is_super: number }
      | undefined;

    if (row) {
      const isSuper = Boolean(row.is_super) || isEnvAdmin(row.admin_id);
      return {
        adminId: String(row.admin_id),
        name: String(row.name || `Admin ${row.admin_id}`),
        username: row.username ? String(row.username) : '',
        isSuper,
        remember: Boolean(sess.remember),
        permissions: parsePermissionsJson(row.permissions_json, isSuper)
      };
    }

    if (envPass && (adminId === '__env_admin__' || adminId === 'admin' || isEnvAdmin(adminId) || ADMIN_IDS.size === 0)) {
      let cachedName = adminId === '__env_admin__' ? 'Super Admin' : `Admin ${adminId}`;
      let cachedUsername = '';
      if (/^\d{4,20}$/.test(adminId)) {
        const uRow = db
          .prepare(`SELECT name, username FROM bot_users WHERE user_id = ?`)
          .get(Number(adminId)) as { name?: string; username?: string } | undefined;
        if (uRow?.name) cachedName = String(uRow.name);
        if (uRow?.username) cachedUsername = String(uRow.username);
      }
      return {
        adminId,
        name: cachedName,
        username: cachedUsername,
        isSuper: true,
        remember: Boolean(sess.remember),
        permissions: buildFullPermissions()
      };
    }

    db.prepare(`DELETE FROM admin_sessions WHERE token_hash = ?`).run(tokenHash);
    return null;
  }

  function createSessionForAdmin(req: express.Request, res: express.Response, adminId: string, remember: boolean): string {
    db.prepare(`DELETE FROM admin_sessions WHERE datetime(expires_at) <= datetime('now')`).run();
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(rawToken);
    const expiryExpr = remember ? "+24 hours" : "+12 hours";
    db.prepare(
      `INSERT INTO admin_sessions (token_hash, admin_id, remember, expires_at)
       VALUES (?, ?, ?, datetime('now', ?))`
    ).run(tokenHash, adminId, remember ? 1 : 0, expiryExpr);
    setSessionCookie(req, res, rawToken, remember);
    return rawToken;
  }

  function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
    if (!verifyCsrf(req)) {
      res.status(403).json({ error: 'Invalid request origin' });
      return;
    }
    const session = resolveAuthSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    (req as any).authAdmin = session;
    next();
  }

  function requirePermission(...perms: AdminPermissionKey[]) {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (!verifyCsrf(req)) {
        res.status(403).json({ error: 'Invalid request origin' });
        return;
      }
      const session = resolveAuthSession(req);
      if (!session) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      if (!session.isSuper && !perms.some((p) => Boolean(session.permissions[p]))) {
        res.status(403).json({ error: 'Insufficient permissions for this action' });
        return;
      }
      (req as any).authAdmin = session;
      next();
    };
  }

  // Auth Endpoints
  app.get('/api/auth/me', async (req, res) => {
    try {
      const needsBootstrap = needsInitialBootstrap();
      const session = resolveAuthSession(req);
      if (!session) {
        res.json({
          authenticated: false,
          needsBootstrap,
          ephemeral: false,
          admin: null
        });
        return;
      }
      let adminName = session.name;
      let adminUsername = session.username;
      if (/^\d{4,20}$/.test(session.adminId) && (!adminName || adminName === `Admin ${session.adminId}`)) {
        const profile = await resolveTelegramProfile(session.adminId);
        if (profile.name && profile.name !== `Admin ${session.adminId}`) {
          adminName = profile.name;
          adminUsername = profile.username || adminUsername;
          db.prepare(
            `UPDATE admin_accounts SET name = ?, username = COALESCE(?, username), updated_at = datetime('now') WHERE admin_id = ?`
          ).run(adminName, adminUsername || null, session.adminId);
        }
      }
      res.json({
        authenticated: true,
        needsBootstrap: false,
        ephemeral: !session.remember,
        admin: {
          adminId: session.adminId,
          name: adminName,
          username: adminUsername,
          isSuper: session.isSuper,
          permissions: session.permissions
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Auth check failed' });
    }
  });

  app.post('/api/auth/bootstrap', async (req, res) => {
    try {
      if (!verifyCsrf(req)) {
        res.status(403).json({ error: 'Invalid request origin' });
        return;
      }
      const rawAdminId = String(req.body?.adminId || '').trim();
      const adminId = /^\d{4,20}$/.test(rawAdminId) ? String(Number(rawAdminId)) : rawAdminId;
      const password = String(req.body?.password || '');
      const remember = Boolean(req.body?.remember);

      if (!adminId || adminId.length > 64) {
        res.status(400).json({ error: 'Enter a valid Admin ID or Telegram User ID' });
        return;
      }
      if (password.length < 4) {
        res.status(400).json({ error: 'Password must be at least 4 characters' });
        return;
      }

      const profile = await resolveTelegramProfile(adminId);
      const pwHash = hashPassword(password);
      const fullPermsJson = JSON.stringify(buildFullPermissions());

      db.exec('BEGIN IMMEDIATE');
      let bootstrapped = false;
      try {
        if (!needsInitialBootstrap()) {
          db.exec('ROLLBACK');
          res.status(409).json({ error: 'Initial admin is already configured' });
          return;
        }
        db.prepare(
          `INSERT INTO admin_accounts (admin_id, name, username, password_hash, permissions_json, is_super)
           VALUES (?, ?, ?, ?, ?, 1)`
        ).run(adminId, profile.name, profile.username || null, pwHash, fullPermsJson);
        db.exec('COMMIT');
        bootstrapped = true;
      } catch (e) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw e;
      }

      if (!bootstrapped) {
        res.status(409).json({ error: 'Setup already completed' });
        return;
      }

      const sessionToken = createSessionForAdmin(req, res, adminId, remember);
      res.json({
        ok: true,
        ephemeral: !remember,
        sessionToken,
        admin: {
          adminId,
          name: profile.name,
          username: profile.username,
          isSuper: true,
          permissions: buildFullPermissions()
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to setup admin' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      if (!verifyCsrf(req)) {
        res.status(403).json({ error: 'Invalid request origin' });
        return;
      }
      const rawAdminId = String(req.body?.adminId || '').trim();
      const adminId = /^\d{4,20}$/.test(rawAdminId) ? String(Number(rawAdminId)) : rawAdminId;
      const password = String(req.body?.password || '');
      const remember = Boolean(req.body?.remember);

      if (!adminId || !password) {
        res.status(400).json({ error: 'Enter Admin ID and Password' });
        return;
      }

      const envPass = getEnvAdminPassword();
      if (envPass && timingSafeStringMatch(password, envPass)) {
        const idAllowed = ADMIN_IDS.size === 0 || isEnvAdmin(adminId) || adminId === 'admin';
        if (idAllowed) {
          const resolvedId = adminId || '__env_admin__';
          const profile = /^\d{4,20}$/.test(resolvedId)
            ? await resolveTelegramProfile(resolvedId)
            : { name: resolvedId === '__env_admin__' ? 'Super Admin' : `Admin ${resolvedId}`, username: '' };
          const sessionToken = createSessionForAdmin(req, res, resolvedId, remember);
          res.json({
            ok: true,
            ephemeral: !remember,
            sessionToken,
            admin: {
              adminId: resolvedId,
              name: profile.name,
              username: profile.username,
              isSuper: true,
              permissions: buildFullPermissions()
            }
          });
          return;
        }
      }

      const row = db
        .prepare(
          `SELECT admin_id, name, username, password_hash, permissions_json, is_super
           FROM admin_accounts
           WHERE TRIM(admin_id) = ?`
        )
        .get(adminId) as
        | {
            admin_id: string;
            name: string;
            username: string | null;
            password_hash: string;
            permissions_json: string;
            is_super: number;
          }
        | undefined;

      if (!row || !verifyPassword(password, row.password_hash)) {
        res.status(401).json({ error: 'Invalid Admin ID or Password' });
        return;
      }

      const isSuper = Boolean(row.is_super) || isEnvAdmin(row.admin_id);
      const permissions = parsePermissionsJson(row.permissions_json, isSuper);
      let resolvedName = String(row.name || `Admin ${row.admin_id}`);
      let resolvedUsername = row.username ? String(row.username) : '';
      if (/^\d{4,20}$/.test(row.admin_id) && (!row.name || resolvedName === `Admin ${row.admin_id}`)) {
        const profile = await resolveTelegramProfile(row.admin_id);
        if (profile.name && profile.name !== `Admin ${row.admin_id}`) {
          resolvedName = profile.name;
          resolvedUsername = profile.username || resolvedUsername;
          db.prepare(
            `UPDATE admin_accounts SET name = ?, username = COALESCE(?, username), updated_at = datetime('now') WHERE admin_id = ?`
          ).run(resolvedName, resolvedUsername || null, row.admin_id);
        }
      }
      const sessionToken = createSessionForAdmin(req, res, String(row.admin_id), remember);
      logActivityEvent({
        actorRole: isSuper ? 'owner' : 'admin',
        actorId: String(row.admin_id),
        actorName: resolvedName,
        actionType: 'admin_panel_login',
        targetType: 'admin_panel',
        details: `Admin logged into Web Panel (${resolvedName})`
      });
      res.json({
        ok: true,
        ephemeral: !remember,
        sessionToken,
        admin: {
          adminId: String(row.admin_id),
          name: resolvedName,
          username: resolvedUsername,
          isSuper,
          permissions
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Login failed' });
    }
  });

  function verifyTelegramWebAppInitData(
    rawInitData: string,
    botToken: string
  ): {
    ok: true;
    user: { id: number; first_name?: string; last_name?: string; username?: string };
    authDate: number;
  } | { ok: false; error: string } {
    const cleanInit = String(rawInitData || '').trim();
    const cleanToken = String(botToken || '').trim();
    if (!cleanInit || !cleanToken) {
      return { ok: false, error: 'Missing Telegram Mini App verification data' };
    }
    const params = new URLSearchParams(cleanInit);
    const hashHex = String(params.get('hash') || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hashHex)) {
      return { ok: false, error: 'Invalid Telegram Mini App signature' };
    }

    const pairs: Array<[string, string]> = [];
    for (const [k, v] of params.entries()) {
      if (k === 'hash') continue;
      pairs.push([k, v]);
    }
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(cleanToken).digest();
    const computedHex = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    const aBuf = Buffer.from(computedHex, 'hex');
    const bBuf = Buffer.from(hashHex, 'hex');
    if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
      return { ok: false, error: 'Invalid Telegram Mini App signature' };
    }

    const authDate = Number(params.get('auth_date') || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate <= 0 || nowSec - authDate > 24 * 60 * 60 || authDate - nowSec > 300) {
      return { ok: false, error: 'Telegram Mini App session expired. Please reopen from Telegram.' };
    }

    const userRaw = params.get('user');
    if (!userRaw) {
      return { ok: false, error: 'Missing Telegram user payload' };
    }
    try {
      const userObj = JSON.parse(userRaw);
      const uid = Number(userObj?.id || 0);
      if (!Number.isSafeInteger(uid) || uid <= 0) {
        return { ok: false, error: 'Invalid Telegram user ID' };
      }
      return {
        ok: true,
        user: {
          id: uid,
          first_name: typeof userObj.first_name === 'string' ? userObj.first_name : undefined,
          last_name: typeof userObj.last_name === 'string' ? userObj.last_name : undefined,
          username: typeof userObj.username === 'string' ? userObj.username : undefined
        },
        authDate
      };
    } catch {
      return { ok: false, error: 'Invalid Telegram user payload' };
    }
  }

  app.post('/api/auth/telegram-webapp', async (req, res) => {
    try {
      if (!verifyCsrf(req)) {
        res.status(403).json({ ok: false, accessDenied: true, error: 'Invalid request origin' });
        return;
      }

      const initData = String(req.body?.initData || '').trim();
      const botToken = String(process.env.BOT_TOKEN || '').trim();
      if (!botToken) {
        res.status(503).json({
          ok: false,
          accessDenied: true,
          error: 'Bot token is not configured on the server.'
        });
        return;
      }

      const verified = verifyTelegramWebAppInitData(initData, botToken);
      if (!verified.ok) {
        clearSessionCookie(req, res);
        res.status(403).json({
          ok: false,
          accessDenied: true,
          error: verified.error
        });
        return;
      }

      const tgUid = verified.user.id;
      const access = getAdminAccess(tgUid);
      if (!access.isAdmin) {
        clearSessionCookie(req, res);
        res.status(403).json({
          ok: false,
          accessDenied: true,
          telegramUserId: String(tgUid),
          error: 'Access Denied: Your Telegram account is not an authorized admin.'
        });
        return;
      }

      const adminId = access.adminId || String(tgUid);
      const tgName =
        [verified.user.first_name, verified.user.last_name].filter(Boolean).join(' ').trim() ||
        (verified.user.username ? String(verified.user.username).replace(/^@/, '') : '');
      const tgUsername = verified.user.username
        ? `@${String(verified.user.username).replace(/^@/, '')}`
        : '';

      const existingRow = db
        .prepare(`SELECT name, username FROM admin_accounts WHERE admin_id = ?`)
        .get(adminId) as { name?: string; username?: string | null } | undefined;

      const resolvedName = tgName || (existingRow?.name ? String(existingRow.name) : `Admin ${adminId}`);
      const resolvedUsername =
        tgUsername || (existingRow?.username ? String(existingRow.username) : '');

      if (existingRow) {
        db.prepare(
          `UPDATE admin_accounts SET name = ?, username = COALESCE(?, username), updated_at = datetime('now') WHERE admin_id = ?`
        ).run(resolvedName, resolvedUsername || null, adminId);
      }

      const sessionToken = createSessionForAdmin(req, res, adminId, true);
      logActivityEvent({
        actorRole: access.isSuper ? 'owner' : 'admin',
        actorId: adminId,
        actorName: resolvedName,
        actionType: 'admin_panel_login',
        targetType: 'admin_panel',
        details: `Admin auto-logged in via Telegram Mini App (${resolvedName})`
      });

      res.json({
        ok: true,
        ephemeral: false,
        sessionToken,
        admin: {
          adminId,
          name: resolvedName,
          username: resolvedUsername,
          isSuper: access.isSuper,
          permissions: access.permissions
        }
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, accessDenied: true, error: err?.message || 'Telegram login failed' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    try {
      const cookies = parseCookies(req);
      const authHeader = String(req.headers.authorization || '');
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const token = cookies.admin_sid || bearerToken;
      if (token) {
        db.prepare(`DELETE FROM admin_sessions WHERE token_hash = ?`).run(hashSessionToken(token));
      }
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch {
      clearSessionCookie(req, res);
      res.json({ ok: true });
    }
  });

  // Admin Management Endpoints
  app.get('/api/admins', requirePermission('admins'), (_req, res) => {
    try {
      res.json({ items: listAllAdmins() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load admins' });
    }
  });

  app.post('/api/admins', requirePermission('admins'), async (req, res) => {
    try {
      const rawAdminId = String(req.body?.adminId || '').trim();
      const password = String(req.body?.password || '');
      if (!/^\d{4,20}$/.test(rawAdminId)) {
        res.status(400).json({ error: 'Enter a valid numeric Telegram User ID' });
        return;
      }
      const adminId = String(Number(rawAdminId));
      if (password.length < 4) {
        res.status(400).json({ error: 'Password must be at least 4 characters' });
        return;
      }

      const permissions = normalizePermissions(req.body?.permissions, false);
      const profile = await resolveTelegramProfile(adminId);
      const pwHash = hashPassword(password);

      db.prepare(
        `INSERT INTO admin_accounts (admin_id, name, username, password_hash, permissions_json, is_super, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, datetime('now'))
         ON CONFLICT(admin_id) DO UPDATE SET
           name = excluded.name,
           username = COALESCE(excluded.username, admin_accounts.username),
           password_hash = excluded.password_hash,
           permissions_json = CASE WHEN admin_accounts.is_super = 1 THEN admin_accounts.permissions_json ELSE excluded.permissions_json END,
           updated_at = datetime('now')`
      ).run(adminId, profile.name, profile.username || null, pwHash, JSON.stringify(permissions));

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'admin_added',
        targetType: 'admin',
        targetId: adminId,
        targetName: profile.name,
        details: `Added/updated admin ${profile.name} (${adminId}) from Web Panel`,
        metadata: { permissions }
      });

      res.json({ ok: true, items: listAllAdmins() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to add admin' });
    }
  });

  app.put('/api/admins/:adminId', requirePermission('admins'), async (req, res) => {
    try {
      const adminId = decodeURIComponent(String(req.params.adminId || '')).trim();
      const existing = db
        .prepare(`SELECT admin_id, is_super FROM admin_accounts WHERE admin_id = ?`)
        .get(adminId) as { admin_id: string; is_super: number } | undefined;

      if (!existing) {
        res.status(404).json({ error: 'Admin not found' });
        return;
      }

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      const password = String(req.body?.password || '');
      if (password && password.length < 4) {
        res.status(400).json({ error: 'Password must be at least 4 characters' });
        return;
      }

      const nextPerms = existing.is_super
        ? buildFullPermissions()
        : normalizePermissions(req.body?.permissions, false);

      if (adminId === authAdmin.adminId && !nextPerms.admins) {
        res.status(400).json({ error: 'You cannot remove your own Admin management permission' });
        return;
      }

      const profile = await resolveTelegramProfile(adminId);

      if (password) {
        const pwHash = hashPassword(password);
        db.prepare(
          `UPDATE admin_accounts
           SET name = ?, username = COALESCE(?, username), password_hash = ?, permissions_json = ?, updated_at = datetime('now')
           WHERE admin_id = ?`
        ).run(profile.name, profile.username || null, pwHash, JSON.stringify(nextPerms), adminId);
      } else {
        db.prepare(
          `UPDATE admin_accounts
           SET name = ?, username = COALESCE(?, username), permissions_json = ?, updated_at = datetime('now')
           WHERE admin_id = ?`
        ).run(profile.name, profile.username || null, JSON.stringify(nextPerms), adminId);
      }

      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'admin_updated',
        targetType: 'admin',
        targetId: adminId,
        targetName: profile.name,
        details: `Updated admin ${profile.name} (${adminId}) permissions/credentials from Web Panel`,
        metadata: { permissions: nextPerms, passwordChanged: Boolean(password) }
      });

      res.json({ ok: true, items: listAllAdmins() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update admin' });
    }
  });

  app.delete('/api/admins/:adminId', requirePermission('admins'), (req, res) => {
    try {
      const adminId = decodeURIComponent(String(req.params.adminId || '')).trim();
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      if (adminId === authAdmin.adminId) {
        res.status(400).json({ error: 'You cannot delete your currently signed-in admin account' });
        return;
      }

      const existing = db
        .prepare(`SELECT is_super FROM admin_accounts WHERE admin_id = ?`)
        .get(adminId) as { is_super: number } | undefined;

      if (!existing) {
        res.status(404).json({ error: 'Admin not found' });
        return;
      }

      if (existing.is_super) {
        const superCount = Number(
          (db.prepare(`SELECT COUNT(*) AS cnt FROM admin_accounts WHERE is_super = 1`).get() || {}).cnt || 0
        );
        if (superCount <= 1) {
          res.status(400).json({ error: 'Cannot delete the primary super admin' });
          return;
        }
      }

      db.prepare(`DELETE FROM admin_accounts WHERE admin_id = ?`).run(adminId);
      db.prepare(`DELETE FROM admin_sessions WHERE admin_id = ?`).run(adminId);
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'admin_removed',
        targetType: 'admin',
        targetId: adminId,
        details: `Removed admin account ${adminId} from Web Panel`
      });
      res.json({ ok: true, items: listAllAdmins() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete admin' });
    }
  });

  app.get('/api/bot-info', requireAuth, async (_req, res) => {
    try {
      const me = await getCachedBotMe();
      if (!me) {
        res.json({ id: null, name: 'Telegram Bot', username: '', connected: false });
        return;
      }
      res.json({
        id: me.id,
        name: me.name,
        username: me.username,
        connected: true
      });
    } catch {
      res.json({ id: null, name: 'Telegram Bot', username: '', connected: false });
    }
  });

  app.get('/api/telegram-avatar/:target', requireAuth, async (req, res) => {
    try {
      const target = String(req.params.target || '').trim();
      let resolvedUserId: number | null = null;
      if (target === 'bot') {
        const me = await getCachedBotMe();
        resolvedUserId = me ? me.id : null;
      } else if (/^\d{4,20}$/.test(target)) {
        resolvedUserId = Number(target);
      } else {
        res.status(400).json({ error: 'Invalid avatar target' });
        return;
      }

      if (!resolvedUserId) {
        res.status(404).json({ error: 'Avatar unavailable' });
        return;
      }

      const cacheKey = target === 'bot' ? 'bot' : String(resolvedUserId);
      const negTs = avatarNegativeCache.get(cacheKey);
      if (negTs && Date.now() - negTs < 5 * 60 * 1000) {
        res.status(404).json({ error: 'No profile photo' });
        return;
      }

      fs.mkdirSync(avatarCacheDir, { recursive: true });
      const avatarPath = path.resolve(avatarCacheDir, `${cacheKey}.jpg`);
      if (!avatarPath.startsWith(avatarCacheDir + path.sep)) {
        res.status(400).json({ error: 'Invalid cache path' });
        return;
      }

      if (fs.existsSync(avatarPath)) {
        const stat = fs.statSync(avatarPath);
        if (Date.now() - stat.mtimeMs < 30 * 60 * 1000 && stat.size > 0) {
          res.setHeader('Cache-Control', 'private, max-age=1800');
          res.type('image/jpeg').send(fs.readFileSync(avatarPath));
          return;
        }
      }

      const token = String(process.env.BOT_TOKEN || '').trim();
      if (!token) {
        if (fs.existsSync(avatarPath)) {
          res.setHeader('Cache-Control', 'private, max-age=1800');
          res.type('image/jpeg').send(fs.readFileSync(avatarPath));
          return;
        }
        res.status(404).json({ error: 'Avatar unavailable offline' });
        return;
      }

      const photosRes = (await callTelegramApi('getUserProfilePhotos', {
        user_id: resolvedUserId,
        limit: 1
      })) as any;

      const sizes = Array.isArray(photosRes?.photos?.[0]) ? photosRes.photos[0] : [];
      if (!sizes.length) {
        avatarNegativeCache.set(cacheKey, Date.now());
        res.status(404).json({ error: 'No profile photo' });
        return;
      }

      const chosen = sizes[sizes.length > 1 ? 1 : 0];
      const fileInfo = (await callTelegramApi('getFile', { file_id: chosen.file_id })) as any;
      const filePath = String(fileInfo?.file_path || '');
      if (!filePath) {
        avatarNegativeCache.set(cacheKey, Date.now());
        res.status(404).json({ error: 'No profile photo' });
        return;
      }

      const dlRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
      if (!dlRes.ok) {
        res.status(404).json({ error: 'Failed to load profile photo' });
        return;
      }

      const buf = Buffer.from(await dlRes.arrayBuffer());
      fs.writeFileSync(avatarPath, buf);
      avatarNegativeCache.delete(cacheKey);
      res.setHeader('Cache-Control', 'private, max-age=1800');
      res.type('image/jpeg').send(buf);
    } catch {
      res.status(404).json({ error: 'Avatar unavailable' });
    }
  });

  // Dashboard stats from shared SQLite database
  app.get('/api/dashboard', requirePermission('dashboard'), (_req, res) => {
    try {
      const totalUsers =
        Number((db.prepare(`SELECT COUNT(*) AS cnt FROM bot_users`).get() || {}).cnt) || 0;
      const onlineUsers =
        Number(
          (
            db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM bot_users WHERE COALESCE(banned, 0) = 0 AND datetime(last_seen) >= datetime('now', '-5 minutes')`
              )
              .get() || {}
          ).cnt
        ) || 0;
      const offlineUsers = Math.max(0, totalUsers - onlineUsers);
      const forceSubCount =
        Number((db.prepare(`SELECT COUNT(*) AS cnt FROM force_sub_chats`).get() || {}).cnt) || 0;
      const postEmojiCount =
        Number((db.prepare(`SELECT COUNT(*) AS cnt FROM post_emoji_mappings`).get() || {}).cnt) || 0;
      const botEmojiCount =
        Number((db.prepare(`SELECT COUNT(*) AS cnt FROM bot_emoji_mappings`).get() || {}).cnt) || 0;

      res.json({
        totalUsers,
        onlineUsers,
        offlineUsers,
        forceSubCount,
        postEmojiCount,
        botEmojiCount,
        startTime: BOT_START_TIME
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Database error' });
    }
  });

  // Force Sub channels
  app.get('/api/force-sub', requirePermission('force_sub'), (_req, res) => {
    try {
      res.json({ items: getForceSubChats() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Database error' });
    }
  });

  app.post('/api/force-sub', requirePermission('force_sub'), async (req, res) => {
    try {
      const input = String(req.body?.input || '').trim();
      if (!input) {
        res.status(400).json({ error: 'Channel @username, ID, or t.me link is required' });
        return;
      }

      const parsed = parseTelegramLinkOrId(input);
      if (!parsed || (!parsed.chatId && !parsed.inviteLink)) {
        res.status(400).json({ error: 'Invalid channel @username, ID, or t.me link' });
        return;
      }

      const bot = getBotInstance();
      const saved = await registerForceSubEntry(
        bot ? bot.telegram : null,
        parsed.chatId,
        parsed.username,
        parsed.inviteLink
      );

      if (!saved.ok) {
        res.status(400).json({ error: saved.message || 'Could not add channel' });
        return;
      }

      res.json({ ok: true, item: saved, items: getForceSubChats() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to add channel' });
    }
  });

  app.delete('/api/force-sub/:chatId', requirePermission('force_sub'), (req, res) => {
    try {
      const chatId = String(req.params.chatId || '').trim();
      if (!chatId) {
        res.status(400).json({ error: 'Missing chatId' });
        return;
      }

      const result = db.prepare(`DELETE FROM force_sub_chats WHERE chat_id = ?`).run(chatId);
      db.prepare(`DELETE FROM join_requests WHERE chat_id = ?`).run(chatId);
      if (result.changes) {
        const authAdmin = (req as any).authAdmin as AuthSessionContext;
        logActivityEvent({
          actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
          actorId: authAdmin?.adminId,
          actorName: authAdmin?.name,
          actionType: 'force_sub_removed',
          targetType: 'force_sub',
          targetId: chatId,
          details: `Removed Force Sub channel ${chatId} from Web Panel`
        });
      }
      res.json({ ok: true, deleted: Number(result.changes || 0), items: getForceSubChats() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete channel' });
    }
  });

  // User Feedback stats & editable templates
  app.get('/api/feedback', requirePermission('admins'), (_req, res) => {
    try {
      const campaigns = listFeedbackCampaignsWithDetails(30);
      const templates = getFeedbackTemplates();
      return res.json({ ok: true, campaigns, templates });
    } catch (err: any) {
      return res.status(500).json({ error: String(err?.message || 'Failed to load feedback') });
    }
  });

  app.put('/api/feedback/templates', requirePermission('admins'), (req, res) => {
    try {
      const body = req.body || {};
      const templates = saveFeedbackTemplates({
        promptText: typeof body.promptText === 'string' ? body.promptText : undefined,
        thankYouText: typeof body.thankYouText === 'string' ? body.thankYouText : undefined,
        summaryHeader: typeof body.summaryHeader === 'string' ? body.summaryHeader : undefined
      });
      return res.json({ ok: true, templates });
    } catch (err: any) {
      return res.status(500).json({ error: String(err?.message || 'Failed to save feedback templates') });
    }
  });

  // Users list & Ban/Unban
  app.get('/api/users', requirePermission('users'), (_req, res) => {
    try {
      const rows = db
        .prepare(
          `
          SELECT
            u.user_id,
            u.name,
            u.username,
            u.last_seen,
            COALESCE(u.banned, 0) AS banned,
            COALESCE(u.uses, 0) AS uses,
            COALESCE(SUM(CASE WHEN t.chat_type = 'channel' THEN 1 ELSE 0 END), 0) AS channels,
            COALESCE(SUM(CASE WHEN t.chat_type = 'group' THEN 1 ELSE 0 END), 0) AS groups
          FROM bot_users u
          LEFT JOIN user_targets t ON t.user_id = u.user_id
          GROUP BY u.user_id
          ORDER BY uses DESC, u.last_seen DESC
        `
        )
        .all();

      const items = rows.map((r: any) => ({
        id: Number(r.user_id),
        name: String(r.name || 'User'),
        username: r.username ? String(r.username) : '',
        lastSeen: String(r.last_seen || ''),
        banned: Boolean(r.banned),
        uses: Number(r.uses || 0),
        channels: Number(r.channels || 0),
        groups: Number(r.groups || 0),
        isAdmin: isAuthorizedAdmin(r.user_id)
      }));

      scheduleUserProfileSync(items.map((u) => u.id));

      res.json({ items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Database error' });
    }
  });

  app.patch('/api/users/:userId/ban', requirePermission('users'), (req, res) => {
    try {
      const userId = Number(req.params.userId);
      if (!Number.isFinite(userId) || userId <= 0) {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }

      const bannedVal = req.body?.banned ? 1 : 0;
      if (bannedVal && isAuthorizedAdmin(userId)) {
        res.status(400).json({ error: 'Cannot ban an admin user' });
        return;
      }
      const result = db
        .prepare(`UPDATE bot_users SET banned = ? WHERE user_id = ?`)
        .run(bannedVal, userId);

      if (!result.changes) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: bannedVal ? 'user_banned' : 'user_unbanned',
        targetType: 'user',
        targetId: String(userId),
        details: `${bannedVal ? 'Banned' : 'Unbanned'} user ${userId} from Web Panel`
      });

      res.json({ ok: true, id: userId, banned: Boolean(bannedVal) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update user' });
    }
  });

  // Bot Emoji Mappings (shared directly with bot_emoji_mappings + in-memory bot cache)
  app.get('/api/bot-emojis', requirePermission('emoji'), (_req, res) => {
    try {
      const items = db
        .prepare(
          `SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at
           FROM bot_emoji_mappings
           ORDER BY updated_at DESC`
        )
        .all();
      res.json({ items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Database error' });
    }
  });

  app.post('/api/bot-emojis', requirePermission('emoji'), (req, res) => {
    try {
      const standardEmoji = String(req.body?.standard_emoji || '').trim();
      const customEmojiId = String(req.body?.custom_emoji_id || '').trim();

      if (!standardEmoji) {
        res.status(400).json({ error: 'Standard emoji is required' });
        return;
      }
      if (!/^\d+$/.test(customEmojiId)) {
        res.status(400).json({ error: 'Premium emoji ID must be numeric' });
        return;
      }

      const key = normKey(standardEmoji) || standardEmoji;
      db.prepare(
        `INSERT OR REPLACE INTO bot_emoji_mappings (standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))`
      ).run(key, standardEmoji, customEmojiId, standardEmoji);

      invalidateEmojiCache();
      rebuildEmojiMemoryCache();
      logActivityEvent({
        actionType: 'emoji_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: standardEmoji,
        targetType: 'bot_emoji',
        details: `Added bot emoji mapping ${standardEmoji} -> ${customEmojiId} via Admin Panel`
      });

      const items = db
        .prepare(
          `SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at
           FROM bot_emoji_mappings
           ORDER BY updated_at DESC`
        )
        .all();
      res.json({ ok: true, items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to save emoji mapping' });
    }
  });

  app.put('/api/bot-emojis/:key', requirePermission('emoji'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || ''));
      const customEmojiId = String(req.body?.custom_emoji_id || '').trim();

      if (!key) {
        res.status(400).json({ error: 'Emoji key is required' });
        return;
      }
      if (!/^\d+$/.test(customEmojiId)) {
        res.status(400).json({ error: 'Premium emoji ID must be numeric' });
        return;
      }

      const result = db
        .prepare(
          `UPDATE bot_emoji_mappings
           SET custom_emoji_id = ?, updated_at = datetime('now')
           WHERE standard_emoji_key = ?`
        )
        .run(customEmojiId, key);

      if (!result.changes) {
        res.status(404).json({ error: 'Emoji mapping not found' });
        return;
      }

      invalidateEmojiCache();
      rebuildEmojiMemoryCache();
      logActivityEvent({
        actionType: 'emoji_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: key,
        targetType: 'bot_emoji',
        details: `Updated bot emoji mapping ${key} -> ${customEmojiId} via Admin Panel`
      });

      const items = db
        .prepare(
          `SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at
           FROM bot_emoji_mappings
           ORDER BY updated_at DESC`
        )
        .all();
      res.json({ ok: true, items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update emoji mapping' });
    }
  });

  app.delete('/api/bot-emojis/:key', requirePermission('emoji'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || ''));
      if (!key) {
        res.status(400).json({ error: 'Emoji key is required' });
        return;
      }

      const result = db
        .prepare(`DELETE FROM bot_emoji_mappings WHERE standard_emoji_key = ?`)
        .run(key);

      invalidateEmojiCache();
      rebuildEmojiMemoryCache();
      if (Number(result.changes || 0) > 0) {
        logActivityEvent({
          actionType: 'emoji_updated',
          actorId: (req as any).authAdmin?.adminId,
          actorName: (req as any).authAdmin?.name,
          actorRole: 'admin',
          targetId: key,
          targetType: 'bot_emoji',
          details: `Deleted bot emoji mapping ${key} via Admin Panel`
        });
      }

      const items = db
        .prepare(
          `SELECT standard_emoji_key, standard_emoji, custom_emoji_id, fallback_emoji, updated_at
           FROM bot_emoji_mappings
           ORDER BY updated_at DESC`
        )
        .all();
      res.json({ ok: true, deleted: Number(result.changes || 0), items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete emoji mapping' });
    }
  });

  // Message Templates API
  app.get('/api/templates/messages', requirePermission('templates'), (_req, res) => {
    try {
      res.json({ items: listAllMessageTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load message templates' });
    }
  });

  app.put('/api/templates/messages/:key', requirePermission('templates'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || '')).trim();
      const text = String(req.body?.text ?? '');
      if (!key || !text.trim()) {
        res.status(400).json({ error: 'Message text cannot be empty' });
        return;
      }
      if (text.length > 4096) {
        res.status(400).json({ error: 'Message text exceeds 4096 character Telegram limit' });
        return;
      }

      const result = db
        .prepare(
          `UPDATE bot_message_templates
           SET text = ?, updated_at = datetime('now')
           WHERE template_key = ?`
        )
        .run(text, key);

      if (!result.changes) {
        res.status(404).json({ error: 'Message template not found' });
        return;
      }

      invalidateTemplateCache();
      logActivityEvent({
        actionType: 'template_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: key,
        targetType: 'message_template',
        details: `Updated message template "${key}" via Admin Panel`
      });
      res.json({ ok: true, items: listAllMessageTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update message template' });
    }
  });

  app.post('/api/templates/messages/:key/reset', requirePermission('templates'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || '')).trim();
      const result = db
        .prepare(
          `UPDATE bot_message_templates
           SET text = default_text, updated_at = datetime('now')
           WHERE template_key = ?`
        )
        .run(key);

      if (!result.changes) {
        res.status(404).json({ error: 'Message template not found' });
        return;
      }

      invalidateTemplateCache();
      logActivityEvent({
        actionType: 'template_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: key,
        targetType: 'message_template',
        details: `Reset message template "${key}" via Admin Panel`
      });
      res.json({ ok: true, items: listAllMessageTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to reset message template' });
    }
  });

  // Button Templates API
  app.get('/api/templates/buttons', requirePermission('templates'), (_req, res) => {
    try {
      res.json({ items: listAllButtonTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load button templates' });
    }
  });

  app.put('/api/templates/buttons/:key', requirePermission('templates'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || '')).trim();
      const label = String(req.body?.label ?? '').trim();
      const emoji = String(req.body?.emoji ?? '').trim();
      const rawStyle = String(req.body?.style ?? 'primary').toLowerCase().trim();
      const allowedStyles = new Set(['primary', 'success', 'danger', 'default']);

      if (!key || !label) {
        res.status(400).json({ error: 'Button name is required' });
        return;
      }
      if (label.length > 64) {
        res.status(400).json({ error: 'Button name cannot exceed 64 characters' });
        return;
      }
      if (emoji.length > 32) {
        res.status(400).json({ error: 'Emoji value is too long' });
        return;
      }
      const style = allowedStyles.has(rawStyle) ? rawStyle : 'primary';

      const result = db
        .prepare(
          `UPDATE bot_button_templates
           SET label = ?, emoji = ?, style = ?, updated_at = datetime('now')
           WHERE button_key = ?`
        )
        .run(label, emoji, style, key);

      if (!result.changes) {
        res.status(404).json({ error: 'Button template not found' });
        return;
      }

      invalidateTemplateCache();
      logActivityEvent({
        actionType: 'template_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: key,
        targetType: 'button_template',
        details: `Updated button template "${key}" via Admin Panel`
      });
      res.json({ ok: true, items: listAllButtonTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update button template' });
    }
  });

  app.post('/api/templates/buttons/:key/reset', requirePermission('templates'), (req, res) => {
    try {
      const key = decodeURIComponent(String(req.params.key || '')).trim();
      const result = db
        .prepare(
          `UPDATE bot_button_templates
           SET label = default_label, emoji = default_emoji, style = default_style, updated_at = datetime('now')
           WHERE button_key = ?`
        )
        .run(key);

      if (!result.changes) {
        res.status(404).json({ error: 'Button template not found' });
        return;
      }

      invalidateTemplateCache();
      logActivityEvent({
        actionType: 'template_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: key,
        targetType: 'button_template',
        details: `Reset button template "${key}" via Admin Panel`
      });
      res.json({ ok: true, items: listAllButtonTemplates() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to reset button template' });
    }
  });

  // AI Management API (shared directly with Telegram Inbox AI & /ai Admin Agent)
  function buildAiManagePayload() {
    const cfg = readAiInboxConfig();
    const providerSummary = buildProviderSafeStatusSummary();
    const providers = getSafeAiProviders();
    const envFallbacks = getEnvAiFallbackAvailability();
    const ownerPresence = getOwnerPauseState();
    const quotaPause = getAiQuotaPauseState();
    const connectedBusinessAccounts = Object.values(cfg.connections || {}).filter(
      (c) => c && c.isEnabled && isAuthorizedAdmin(c.userId, 'admins')
    ).length;
    return {
      enabled: cfg.enabled,
      instructions: cfg.instructions,
      instructionItems: cfg.instructionItems,
      defaultInstructions: DEFAULT_AI_INBOX_INSTRUCTIONS,
      fallbackMessage: cfg.fallbackMessage,
      hasGeminiKey: providerSummary.hasAnyKey,
      connectedBusinessAccounts,
      ownerPresence,
      quotaPause,
      providers,
      providerCatalog: AI_PROVIDER_CATALOG,
      envFallbacks,
      xkiroModels: XKIRO_FREE_MODEL_CHAIN,
      engineSummary: providerSummary,
      liveActivity: getLiveAiActivitySnapshot(),
      updatedAt: cfg.updatedAt
    };
  }

  app.get('/api/ai-manage', requirePermission('admins'), (_req, res) => {
    try {
      res.json(buildAiManagePayload());
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load AI configuration' });
    }
  });

  app.get('/api/ai-manage/live-status', requirePermission('admins'), (_req, res) => {
    try {
      res.json({ ok: true, liveActivity: getLiveAiActivitySnapshot() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load live AI status' });
    }
  });

  app.put('/api/ai-manage', requirePermission('admins'), (req, res) => {
    try {
      const hasEnabled = typeof req.body?.enabled === 'boolean';
      const hasInstructionItems = Array.isArray(req.body?.instructionItems);
      const hasInstructions = req.body?.instructions !== undefined;
      const hasFallback = req.body?.fallbackMessage !== undefined;
      const hasOwnerPresence =
        req.body?.ownerPresence && typeof req.body.ownerPresence === 'object';

      if (!hasEnabled && !hasInstructionItems && !hasInstructions && !hasFallback && !hasOwnerPresence) {
        res.status(400).json({ error: 'No AI settings provided to update' });
        return;
      }

      const patch: {
        enabled?: boolean;
        instructionItems?: AiInstructionItem[];
        instructions?: string;
        fallbackMessage?: string;
      } = {};

      if (hasEnabled) {
        patch.enabled = Boolean(req.body.enabled);
      }

      if (hasInstructionItems) {
        const rawArr = req.body.instructionItems as any[];
        if (rawArr.length > 50) {
          res.status(400).json({ error: 'Maximum 50 instruction items allowed' });
          return;
        }
        const cleanedItems: AiInstructionItem[] = [];
        for (const entry of rawArr) {
          if (!entry || typeof entry !== 'object') continue;
          const txt = String(entry.text ?? '').trim();
          if (!txt) {
            res.status(400).json({ error: 'Instruction item text cannot be empty' });
            return;
          }
          if (txt.length > 2000) {
            res.status(400).json({ error: 'Each instruction item cannot exceed 2000 characters' });
            return;
          }
          const rawLabel = typeof entry.label === 'string' ? entry.label.trim().slice(0, 80) : '';
          cleanedItems.push({
            id: String(entry.id || '').trim() || crypto.randomBytes(6).toString('hex'),
            ...(rawLabel ? { label: rawLabel } : {}),
            text: txt,
            enabled: entry.enabled !== false,
            createdAt:
              typeof entry.createdAt === 'string' && entry.createdAt
                ? entry.createdAt
                : new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
        }
        patch.instructionItems = cleanedItems;
      } else if (hasInstructions) {
        const trimmed = String(req.body.instructions ?? '').trim();
        if (!trimmed) {
          res.status(400).json({ error: 'AI Instruction / Prompt cannot be empty' });
          return;
        }
        if (trimmed.length > 4000) {
          res.status(400).json({ error: 'AI Instruction / Prompt cannot exceed 4000 characters' });
          return;
        }
        patch.instructions = trimmed;
      }

      if (hasFallback) {
        const fb = String(req.body.fallbackMessage ?? '').trim();
        if (fb.length > 1000) {
          res.status(400).json({ error: 'Fallback message cannot exceed 1000 characters' });
          return;
        }
        if (fb) {
          patch.fallbackMessage = fb;
        }
      }

      if (Object.keys(patch).length > 0) {
        saveAiInboxConfig(patch);
      }

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      if (hasOwnerPresence) {
        const op = req.body.ownerPresence as Record<string, unknown>;
        const nextPresence = setOwnerPresenceConfig({
          ...(op.manualStatus !== undefined
            ? { manualStatus: String(op.manualStatus) as 'auto' | 'online' | 'offline' }
            : {}),
          ...(op.pauseTimeoutMinutes !== undefined
            ? { pauseTimeoutMinutes: Number(op.pauseTimeoutMinutes) }
            : {})
        });
        logActivityEvent({
          actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
          actorId: authAdmin?.adminId,
          actorName: authAdmin?.name,
          actionType: nextPresence.paused ? 'owner_online_paused' : 'owner_presence_updated',
          targetType: 'business_inbox',
          details: `Owner presence set to ${nextPresence.manualStatus} (${nextPresence.pauseTimeoutMinutes}m) from Web Panel`
        });
      }

      if (hasEnabled) {
        logActivityEvent({
          actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
          actorId: authAdmin?.adminId,
          actorName: authAdmin?.name,
          actionType: 'ai_config_updated',
          targetType: 'business_inbox',
          details: `AI Auto-Reply turned ${patch.enabled ? 'ON' : 'OFF'} from Web Panel`
        });
      }

      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to save AI configuration' });
    }
  });

  app.post('/api/ai-manage/providers', requirePermission('admins'), (req, res) => {
    try {
      const provider = String(req.body?.provider || '').trim().toLowerCase();
      const label = typeof req.body?.label === 'string' ? req.body.label : undefined;
      const model = typeof req.body?.model === 'string' ? req.body.model : undefined;
      const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined;
      const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
      const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : true;

      if (!['xkiro', 'gemini', 'openai', 'anthropic', 'groq', 'xai'].includes(provider)) {
        res.status(400).json({ error: 'Select a valid AI provider (xKiro, Gemini, OpenAI, Anthropic, Groq, or xAI)' });
        return;
      }

      const saved = upsertAiProviderConfig({
        provider,
        label,
        model,
        baseUrl,
        apiKey,
        enabled
      });

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_updated',
        targetType: 'ai_provider',
        targetId: saved.provider.id,
        targetName: saved.provider.label,
        details: `Added AI provider ${saved.provider.label} (${saved.provider.provider})`
      });

      res.json({ ok: true, provider: saved.provider, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to save AI provider' });
    }
  });

  app.patch('/api/ai-manage/providers/:id', requirePermission('admins'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const cur = readAiInboxConfig();
      const existing = cur.providers.find((p) => p.id === id);
      if (!existing) {
        res.status(404).json({ error: 'AI provider not found' });
        return;
      }

      const saved = upsertAiProviderConfig({
        id,
        provider: req.body?.provider ? String(req.body.provider) : existing.provider,
        label: typeof req.body?.label === 'string' ? req.body.label : existing.label,
        model: typeof req.body?.model === 'string' ? req.body.model : existing.model,
        baseUrl: typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : existing.baseUrl,
        apiKey: typeof req.body?.apiKey === 'string' && req.body.apiKey.trim() ? req.body.apiKey.trim() : undefined,
        enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : existing.enabled
      });

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_updated',
        targetType: 'ai_provider',
        targetId: saved.provider.id,
        targetName: saved.provider.label,
        details: `Updated AI provider ${saved.provider.label} (enabled: ${saved.provider.enabled})`
      });

      res.json({ ok: true, provider: saved.provider, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Failed to update AI provider' });
    }
  });

  app.delete('/api/ai-manage/providers/:id', requirePermission('admins'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const { deleted } = deleteAiProviderConfig(id);
      if (!deleted) {
        res.status(404).json({ error: 'AI provider not found' });
        return;
      }
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_removed',
        targetType: 'ai_provider',
        targetId: id,
        details: `Removed AI provider ${id} from Web Panel`
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete AI provider' });
    }
  });

  app.post('/api/ai-manage/providers/:id/primary', requirePermission('admins'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const { provider } = setAiProviderAsPrimary(id);
      if (!provider) {
        res.status(404).json({ error: 'AI provider not found' });
        return;
      }
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_updated',
        targetType: 'ai_provider',
        targetId: provider.id,
        targetName: provider.label,
        details: `Set ${provider.label} (${provider.provider}${provider.model ? ` · ${provider.model}` : ''}) as #1 Primary AI`
      });
      res.json({ ok: true, provider, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to set primary AI provider' });
    }
  });

  app.post('/api/ai-manage/providers/reorder', requirePermission('admins'), (req, res) => {
    try {
      const orderedIds = Array.isArray(req.body?.orderedIds)
        ? req.body.orderedIds.map((x: unknown) => String(x || '').trim()).filter(Boolean)
        : [];
      if (orderedIds.length === 0) {
        res.status(400).json({ error: 'orderedIds array is required' });
        return;
      }
      reorderAiProvidersConfig(orderedIds);
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_updated',
        targetType: 'ai_provider',
        details: `Reordered AI fallback priority (${orderedIds.length} providers)`
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to reorder AI providers' });
    }
  });

  app.post('/api/ai-manage/providers/clear-cooldowns', requirePermission('admins'), (req, res) => {
    try {
      clearAllAiCooldowns();
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ai_provider_updated',
        targetType: 'ai_provider',
        details: 'Cleared AI provider quota cooldowns manually from Web Panel'
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to clear cooldowns' });
    }
  });

  app.post('/api/ai-manage/items', requirePermission('admins'), (req, res) => {
    try {
      const text = String(req.body?.text ?? '').trim();
      if (!text) {
        res.status(400).json({ error: 'Instruction text cannot be empty' });
        return;
      }
      if (text.length > 2000) {
        res.status(400).json({ error: 'Instruction text cannot exceed 2000 characters' });
        return;
      }
      const cur = readAiInboxConfig();
      if (cur.instructionItems.length >= 50) {
        res.status(400).json({ error: 'Maximum 50 instruction items reached' });
        return;
      }
      const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : true;
      const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 80) : '';
      const { item } = addAiInstructionItem(text, enabled, label || undefined);
      logActivityEvent({
        actionType: 'ai_instruction_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: item.id,
        targetType: 'ai_config',
        details: `Added AI instruction rule via Admin Panel`
      });
      res.json({ ok: true, item, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to add instruction item' });
    }
  });

  app.patch('/api/ai-manage/items/:id', requirePermission('admins'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id) {
        res.status(400).json({ error: 'Instruction item ID is required' });
        return;
      }
      const updates: { text?: string; enabled?: boolean; label?: string } = {};
      if (req.body?.text !== undefined) {
        const cleanText = String(req.body.text ?? '').trim();
        if (!cleanText) {
          res.status(400).json({ error: 'Instruction text cannot be empty' });
          return;
        }
        if (cleanText.length > 2000) {
          res.status(400).json({ error: 'Instruction text cannot exceed 2000 characters' });
          return;
        }
        updates.text = cleanText;
      }
      if (req.body?.label !== undefined) {
        updates.label = String(req.body.label ?? '').trim().slice(0, 80);
      }
      if (typeof req.body?.enabled === 'boolean') {
        updates.enabled = req.body.enabled;
      }
      if (updates.text === undefined && updates.enabled === undefined && updates.label === undefined) {
        res.status(400).json({ error: 'Provide text, label, or enabled state to update' });
        return;
      }
      const { item } = updateAiInstructionItem(id, updates);
      if (!item) {
        res.status(404).json({ error: 'Instruction item not found' });
        return;
      }
      logActivityEvent({
        actionType: 'ai_instruction_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: id,
        targetType: 'ai_config',
        details: `Updated AI instruction rule ${id} via Admin Panel`
      });
      res.json({ ok: true, item, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to update instruction item' });
    }
  });

  app.delete('/api/ai-manage/items/:id', requirePermission('admins'), (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const { deleted } = deleteAiInstructionItem(id);
      if (!deleted) {
        res.status(404).json({ error: 'Instruction item not found' });
        return;
      }
      logActivityEvent({
        actionType: 'ai_instruction_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetId: id,
        targetType: 'ai_config',
        details: `Deleted AI instruction rule ${id} via Admin Panel`
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete instruction item' });
    }
  });

  app.post('/api/ai-manage/clear', requirePermission('admins'), (req, res) => {
    try {
      clearAiInstructionItems();
      logActivityEvent({
        actionType: 'ai_instruction_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetType: 'ai_config',
        details: 'Cleared all custom AI instructions via Admin Panel'
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to clear AI instructions' });
    }
  });

  app.post('/api/ai-manage/reset', requirePermission('admins'), (req, res) => {
    try {
      resetAiInstructionItems();
      logActivityEvent({
        actionType: 'ai_instruction_updated',
        actorId: (req as any).authAdmin?.adminId,
        actorName: (req as any).authAdmin?.name,
        actorRole: 'admin',
        targetType: 'ai_config',
        details: 'Reset AI instructions to default via Admin Panel'
      });
      res.json({ ok: true, ...buildAiManagePayload() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to reset AI instructions' });
    }
  });

  // 7-day rolling Activity & Audit Logs API
  app.get('/api/activity-logs', requirePermission('dashboard', 'admins'), (req, res) => {
    try {
      const result = searchActivityLogs({
        query: typeof req.query.q === 'string' ? req.query.q : undefined,
        actionType: typeof req.query.actionType === 'string' ? req.query.actionType : undefined,
        actorRole: typeof req.query.actorRole === 'string' ? req.query.actorRole : undefined,
        hoursBack: req.query.hoursBack ? Number(req.query.hoursBack) : undefined,
        daysBack: req.query.daysBack ? Number(req.query.daysBack) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 50
      });
      res.json({ ok: true, retentionDays: 7, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load activity logs' });
    }
  });

  // /ap Link Setup API (synced with /addlink & /ap Telegram command)
  app.get('/api/ap-config', requirePermission('admins', 'templates'), (_req, res) => {
    try {
      const cfg = readApConfig();
      res.json({
        configured: Boolean(cfg),
        config: cfg
          ? {
              message: cfg.message,
              url: cfg.url,
              buttonText: cfg.buttonText,
              buttonStyle: cfg.buttonStyle,
              openMode: cfg.openMode,
              updatedAt: cfg.updatedAt
            }
          : null
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load /ap link configuration' });
    }
  });

  app.put('/api/ap-config', requirePermission('admins', 'templates'), (req, res) => {
    try {
      const existing = readApConfig();
      const message = String(req.body?.message ?? '').trim();
      const rawUrl = String(req.body?.url ?? '').trim();
      const buttonText = String(req.body?.buttonText ?? '').trim();
      const buttonStyle = sanitizeApButtonStyle(req.body?.buttonStyle);
      const openMode = sanitizeApOpenMode(req.body?.openMode);

      if (!message) {
        res.status(400).json({ error: 'Message text cannot be empty' });
        return;
      }
      if (message.length > 2000) {
        res.status(400).json({ error: 'Message text cannot exceed 2000 characters' });
        return;
      }
      const checked = normalizeAndValidateApUrl(rawUrl);
      if (!checked.ok || !checked.url) {
        res.status(400).json({ error: 'Enter a valid HTTP/HTTPS or Telegram URL' });
        return;
      }
      if (!buttonText) {
        res.status(400).json({ error: 'Button label cannot be empty' });
        return;
      }
      if (buttonText.length > 64) {
        res.status(400).json({ error: 'Button label must be 64 characters or fewer' });
        return;
      }
      if (openMode === 'mini_app' && !/^https:\/\//i.test(checked.url)) {
        res.status(400).json({ error: 'Telegram Mini App requires an https:// URL' });
        return;
      }

      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      const saved = saveApConfig({
        message,
        url: checked.url,
        buttonText,
        buttonStyle,
        openMode,
        entities: existing && existing.message === message ? existing.entities : [],
        updatedBy: authAdmin?.adminId || null
      });

      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'ap_config_updated',
        targetType: 'ap_config',
        targetName: saved.buttonText,
        details: `/ap link configuration saved from Web Panel (${saved.openMode}, style: ${saved.buttonStyle})`,
        metadata: { url: saved.url, buttonStyle: saved.buttonStyle, openMode: saved.openMode }
      });

      res.json({
        ok: true,
        configured: true,
        config: {
          message: saved.message,
          url: saved.url,
          buttonText: saved.buttonText,
          buttonStyle: saved.buttonStyle,
          openMode: saved.openMode,
          updatedAt: saved.updatedAt
        }
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to save /ap link configuration' });
    }
  });

  app.delete('/api/ap-config', requirePermission('admins', 'templates'), (req, res) => {
    try {
      if (fs.existsSync(AP_CONFIG_PATH)) {
        fs.unlinkSync(AP_CONFIG_PATH);
        const authAdmin = (req as any).authAdmin as AuthSessionContext;
        logActivityEvent({
          actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
          actorId: authAdmin?.adminId,
          actorName: authAdmin?.name,
          actionType: 'ap_config_cleared',
          targetType: 'ap_config',
          details: `/ap link configuration cleared from Web Panel`
        });
      }
      res.json({ ok: true, configured: false, config: null });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to clear /ap link configuration' });
    }
  });

  // Termux / VS Code-style Multi-Session Admin Terminal (strict admin-only via requirePermission('admins'))
  app.get('/api/terminal/sessions', requirePermission('admins'), (_req, res) => {
    try {
      res.json({ ok: true, sessions: listTerminalSessions() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list terminal sessions' });
    }
  });

  app.post('/api/terminal/sessions', requirePermission('admins'), (req, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
      const session = createTerminalSession(name);
      res.json({ ok: true, session, sessions: listTerminalSessions() });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to create terminal session' });
    }
  });

  app.delete('/api/terminal/sessions/:id', requirePermission('admins'), (req, res) => {
    try {
      const result = closeTerminalSession(String(req.params.id || ''));
      res.json({ ok: true, sessions: result.remaining });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to close terminal session' });
    }
  });

  app.get('/api/terminal/sessions/:id/poll', requirePermission('admins'), (req, res) => {
    try {
      const since = Number(req.query.since) || 0;
      res.json(pollTerminalSession(String(req.params.id || ''), since));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to poll terminal session' });
    }
  });

  app.post('/api/terminal/sessions/:id/exec', requirePermission('admins'), (req, res) => {
    try {
      const rawCommand = String(req.body?.command || '').trim();
      if (!rawCommand) {
        res.status(400).json({ error: 'Command is required.' });
        return;
      }
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      const result = startCommandInSession(String(req.params.id || ''), rawCommand, {
        id: String(authAdmin?.adminId || 'admin'),
        name: String(authAdmin?.name || 'Admin'),
        source: 'web_terminal'
      });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Terminal execution failed' });
    }
  });

  app.post('/api/terminal/sessions/:id/interrupt', requirePermission('admins'), (req, res) => {
    try {
      const rawSig = String(req.body?.signal || 'SIGINT').toUpperCase();
      const signalType = rawSig === 'SIGTSTP' ? 'SIGTSTP' : rawSig === 'EOF' ? 'EOF' : 'SIGINT';
      const result = interruptTerminalSession(String(req.params.id || ''), signalType);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to interrupt terminal session' });
    }
  });

  app.post('/api/terminal/sessions/:id/clear', requirePermission('admins'), (req, res) => {
    try {
      const session = clearTerminalSession(String(req.params.id || ''));
      res.json({ ok: true, session });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to clear terminal session' });
    }
  });

  app.post('/api/terminal/sessions/:id/complete', requirePermission('admins'), (req, res) => {
    try {
      const partial = String(req.body?.input || '');
      res.json(autocompleteTerminalInput(String(req.params.id || ''), partial));
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Autocomplete failed' });
    }
  });

  app.get('/api/terminal/sessions/:id/file', requirePermission('admins'), (req, res) => {
    try {
      const filePath = String(req.query.path || '');
      const result = readTerminalFile(String(req.params.id || ''), filePath);
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Failed to read file' });
    }
  });

  app.put('/api/terminal/sessions/:id/file', requirePermission('admins'), (req, res) => {
    try {
      const filePath = String(req.body?.path || '');
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      const result = writeTerminalFile(String(req.params.id || ''), filePath, content, {
        id: String(authAdmin?.adminId || 'admin'),
        name: String(authAdmin?.name || 'Admin')
      });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Failed to save file' });
    }
  });

  // Legacy single-shot endpoints kept for compatibility
  app.get('/api/terminal/history', requirePermission('admins'), (req, res) => {
    try {
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));
      const history = listTerminalHistory(limit);
      res.json({ ok: true, history });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to load terminal history' });
    }
  });

  app.post('/api/terminal/exec', requirePermission('admins'), async (req, res) => {
    try {
      const rawCommand = String(req.body?.command || '').trim();
      if (!rawCommand) {
        res.status(400).json({ error: 'Command is required.' });
        return;
      }
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      const result = await runTerminalCommandSafe(rawCommand, {
        id: String(authAdmin?.adminId || 'admin'),
        name: String(authAdmin?.name || 'Admin'),
        source: 'web_terminal'
      });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Terminal execution failed' });
    }
  });

  app.post('/api/terminal/clear', requirePermission('admins'), (req, res) => {
    try {
      const cleared = clearTerminalHistory();
      const authAdmin = (req as any).authAdmin as AuthSessionContext;
      logActivityEvent({
        actorRole: authAdmin?.isSuper ? 'owner' : 'admin',
        actorId: authAdmin?.adminId,
        actorName: authAdmin?.name,
        actionType: 'terminal_cleared',
        targetType: 'terminal',
        details: `Cleared ${cleared} terminal history entry(s) from Web Panel`
      });
      res.json({ ok: true, cleared });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to clear terminal history' });
    }
  });

  // Safe server-side preview proxy for Telegram custom/premium emoji thumbnails
  const emojiCacheDir = path.resolve(__dirname, 'data', 'emoji_cache');
  app.get('/api/custom-emoji-preview/:customEmojiId', requireAuth, async (req, res) => {
    try {
      const customEmojiId = String(req.params.customEmojiId || '').trim();
      if (!/^\d{5,30}$/.test(customEmojiId)) {
        res.status(400).json({ error: 'Invalid custom emoji ID' });
        return;
      }

      fs.mkdirSync(emojiCacheDir, { recursive: true });
      const webpCachePath = path.resolve(emojiCacheDir, `${customEmojiId}.webp`);
      const pngCachePath = path.resolve(emojiCacheDir, `${customEmojiId}.png`);

      if (!webpCachePath.startsWith(emojiCacheDir + path.sep) || !pngCachePath.startsWith(emojiCacheDir + path.sep)) {
        res.status(400).json({ error: 'Invalid cache path' });
        return;
      }

      if (fs.existsSync(webpCachePath)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.type('image/webp').send(fs.readFileSync(webpCachePath));
        return;
      }
      if (fs.existsSync(pngCachePath)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.type('image/png').send(fs.readFileSync(pngCachePath));
        return;
      }

      const token = String(process.env.BOT_TOKEN || '').trim();
      const bot = getBotInstance();
      if (!token && !bot) {
        res.status(404).json({ error: 'Preview unavailable offline' });
        return;
      }

      const callTelegram = async (method: string, payload: any) => {
        if (bot) {
          return await bot.telegram.callApi(method as any, payload);
        }
        const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const json: any = await resp.json();
        if (!json?.ok) throw new Error(json?.description || 'Telegram API error');
        return json.result;
      };

      const stickers = (await callTelegram('getCustomEmojiStickers', {
        custom_emoji_ids: [customEmojiId]
      })) as any[];

      const st = Array.isArray(stickers) ? stickers[0] : null;
      if (!st) {
        res.status(404).json({ error: 'Custom emoji not found' });
        return;
      }

      const candidateFileIds = [st.thumbnail?.file_id, !st.is_animated && !st.is_video ? st.file_id : null].filter(
        Boolean
      ) as string[];

      for (const fileId of candidateFileIds) {
        const fileInfo = (await callTelegram('getFile', { file_id: fileId })) as any;
        const filePath = String(fileInfo?.file_path || '');
        if (!filePath || filePath.endsWith('.tgs') || filePath.endsWith('.webm')) {
          continue;
        }
        if (!token) continue;
        const dlRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
        if (!dlRes.ok) continue;
        const buf = Buffer.from(await dlRes.arrayBuffer());
        const isPng = filePath.toLowerCase().endsWith('.png');
        const targetPath = isPng ? pngCachePath : webpCachePath;
        fs.writeFileSync(targetPath, buf);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.type(isPng ? 'image/png' : 'image/webp').send(buf);
        return;
      }

      res.status(404).json({ error: 'Static preview unavailable' });
    } catch {
      res.status(404).json({ error: 'Preview unavailable' });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  // Expire directory entries only. Preserve bans, admins and user-owned content.
  function pruneInactiveBotUsers() {
    try {
      const owners = [...ADMIN_IDS];
      const result = db.prepare(`
        DELETE FROM bot_users
        WHERE datetime(last_seen) < datetime('now', '-15 days')
          AND banned = 0
          AND user_id NOT IN (
            SELECT CAST(TRIM(admin_id) AS INTEGER) FROM admin_accounts
            WHERE TRIM(admin_id) GLOB '[0-9]*'
          )
          ${owners.length ? `AND user_id NOT IN (${owners.map(() => '?').join(',')})` : ''}
      `).run(...owners);
      if (result.changes) console.info('[USERS] Removed inactive users:', result.changes);
    } catch (err) {
      console.error('[USERS] Inactivity cleanup failed', err);
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    restoreManagedBots().catch(() => console.error('[USER BOT] Cannot read saved launches'));
    if (workerEnabled() && process.env.WORKER_BACKUPS === '1') {
      const tick = () => runBackup('python3',['server/workerBackup.py','scheduled'],
        {timeout:900000}, (err,out) => {
          if (err) console.error('[BACKUP] Snapshot failed. Run bash worker.sh save for diagnostics.');
          else if (out.trim()) console.info('[BACKUP]',out.trim());
        });
      tick();
      const timer = setInterval(tick, 30*60*1000);
      timer.unref();
      server.once('close',()=>clearInterval(timer));
    }
    pruneInactiveBotUsers();
    const cleanup = setInterval(pruneInactiveBotUsers, 60 * 60 * 1000);
    cleanup.unref();
    server.once('close', () => clearInterval(cleanup));
    console.log(`[INFO] Admin Panel server listening on http://0.0.0.0:${PORT}`);
  });

  // Start Telegram bot in the same process sharing the SQLite database & memory cache
  startTelegramBot().catch((err) => {
    console.error('[BOT INIT ERROR]', err?.message || err);
  });

  const shutdown = (sig: string) => {
    prepareManagedBotShutdown();
    stopTelegramBot(sig);
    server.close(() => {
      try {
        db.close();
      } catch (_) {}
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

createServer();
