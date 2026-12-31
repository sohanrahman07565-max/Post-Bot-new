import { createHash } from 'node:crypto';
import { workerEnabled, workerAction, sandboxPlan, launchSandbox, removeSandbox, safePath } from './sandbox.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  db,
  encryptAiApiKey,
  decryptAiApiKey,
  listAllPolls,
  searchActivityLogs,
  readApConfig,
  clearAllAiCooldowns,
  logActivityEvent,
  getBotSetting,
  getSafeAiProviders,
  readAiInboxConfig,
  getOwnerPauseState
} from './db.ts';

export type TerminalLineType = 'cmd' | 'stdout' | 'stderr' | 'sys' | 'log';

export interface TerminalOutputLine {
  seq: number;
  type: TerminalLineType;
  text: string;
  ts: string;
}

export interface TerminalSessionSummary {
  id: string;
  name: string;
  cwd: string;
  mode: 'idle' | 'running' | 'tlog';
  pid: number | null;
  lineCount: number;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalSessionPollResult {
  ok: boolean;
  session: TerminalSessionSummary;
  lines: TerminalOutputLine[];
  cmdHistory: string[];
}

export interface TerminalExecResult {
  ok: boolean;
  sessionId: string;
  command: string;
  output: string;
  stdout: string;
  stderr: string;
  cwd: string;
  exitCode: number | null;
  durationMs: number;
  source: 'web_terminal' | 'ai_agent';
  mode: 'idle' | 'running' | 'tlog';
  cleared?: boolean;
  stillRunning?: boolean;
  timedOut?: boolean;
  pid?: number | null;
}

interface InternalServerLogEntry {
  seq: number;
  ts: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

interface InternalTerminalSession {
  id: string;
  name: string;
  cwd: string;
  mode: 'idle' | 'running' | 'tlog';
  pid: number | null;
  child: ChildProcess | null;
  lines: TerminalOutputLine[];
  nextSeq: number;
  cmdHistory: string[];
  tlogTimer: NodeJS.Timeout | null;
  tlogLastSeq: number;
  lastExitCode?: number;
  flushPartial?: () => void;
  createdAt: string;
  updatedAt: string;
}

const WORKSPACE_ROOT = path.resolve(process.cwd());
function resolveTerminalHomeDir(): string {
  const candidates = [
    path.join(os.homedir(), 'bot-terminal-home'),
    path.join('/tmp', 'bot-terminal-home')
  ];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      return path.resolve(dir);
    } catch {
      // Try next fallback directory
    }
  }
  return WORKSPACE_ROOT;
}
const TERM_HOME = resolveTerminalHomeDir();
export function getTerminalHomeDir(): string {
  try {
    fs.mkdirSync(TERM_HOME, { recursive: true });
  } catch {
    // Ignore
  }
  return TERM_HOME;
}

const CORE_PROTECTED_NAMES = new Set([
  'server',
  'src',
  'server.ts',
  'start.sh',
  'index.js',
  'package.json',
  'package-lock.json',
  'vite.config.ts',
  'tsconfig.json',
  'index.html',
  'metadata.json'
]);

function isCoreBotPath(absPath: string): boolean {
  const resolved = path.resolve(absPath);
  const rootPrefix = WORKSPACE_ROOT.endsWith(path.sep) ? WORKSPACE_ROOT : WORKSPACE_ROOT + path.sep;
  if (resolved === WORKSPACE_ROOT) return true;
  if (!resolved.startsWith(rootPrefix)) return false;
  const rel = path.relative(WORKSPACE_ROOT, resolved);
  const firstSeg = rel.split(path.sep)[0] || '';
  if (CORE_PROTECTED_NAMES.has(firstSeg)) return true;
  if (/^\.env(?:\.(?!example\b)[A-Za-z0-9_-]+)?$/i.test(path.basename(resolved))) return true;
  return false;
}

const MAX_SESSION_LINES = 1000;
const MAX_SERVER_LOGS = 600;
const MAX_CMD_HISTORY = 100;
const MAX_AI_OUTPUT_CHARS = 12000;
const AI_EXEC_TIMEOUT_MS = 25000;

const BUILTIN_COMMANDS = [
  'tlog',
  'nano',
  'pkg',
  'apt',
  'apt-get',
  'pip',
  'pip3',
  'npm',
  'node',
  'npx',
  'python',
  'python3',
  'help',
  'clear',
  'cls',
  'cd',
  'pwd',
  'exit',
  'status',
  'stats',
  'users',
  'user',
  'ban',
  'unban',
  'polls',
  'admins',
  'ai',
  'emojis',
  'logs',
  'ap',
  'config',
  'env',
  'npm',
  'npx',
  'node',
  'ls',
  'cat',
  'head',
  'tail',
  'grep',
  'find',
  'mkdir',
  'touch',
  'rm',
  'cp',
  'mv',
  'git',
  'ps',
  'free',
  'df',
  'uptime',
  'uname',
  'whoami',
  'date',
  'echo'
];

// ================= Live Server Log Ring Buffer =================
const serverLogBuffer: InternalServerLogEntry[] = [];
let nextServerLogSeq = 1;
let consoleHookInstalled = false;

export function stripAnsi(raw: string): string {
  return String(raw ?? '')
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '')
    .replace(/\[(?:\?\d{1,4}[hl]|(?:\d{1,3};)*\d{1,3}m)/g, '');
}

export function redactSecrets(raw: string): string {
  let text = stripAnsi(String(raw ?? ''));
  if (!text) return text;
  const secretKeyPattern = /(TOKEN|SECRET|PASSCODE|PASSWORD|API_KEY|PRIVATE_KEY)/i;
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 6) continue;
    if (secretKeyPattern.test(k)) {
      text = text.split(v).join('[REDACTED]');
    }
  }
  // Mask any Telegram bot token pattern (including user bot tokens in error messages / logs)
  text = text.replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_BOT_TOKEN]');
  return text;
}

function formatLogArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function pushServerLog(level: 'info' | 'warn' | 'error', args: unknown[]): void {
  const rawText = args.map(formatLogArg).join(' ');
  const safeText = redactSecrets(rawText);
  const ts = new Date().toISOString().slice(11, 19);
  const splitLines = safeText.split(/\r?\n/);
  for (const ln of splitLines) {
    serverLogBuffer.push({
      seq: nextServerLogSeq++,
      ts,
      level,
      text: ln
    });
    if (serverLogBuffer.length > MAX_SERVER_LOGS) {
      serverLogBuffer.shift();
    }
  }
}

export function installServerLogCapture(): void {
  if (consoleHookInstalled) return;
  consoleHookInstalled = true;

  const origLog = console.log.bind(console);
  const origInfo = console.info.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.log = (...args: unknown[]) => {
    pushServerLog('info', args);
    origLog(...args);
  };
  console.info = (...args: unknown[]) => {
    pushServerLog('info', args);
    origInfo(...args);
  };
  console.warn = (...args: unknown[]) => {
    pushServerLog('warn', args);
    origWarn(...args);
  };
  console.error = (...args: unknown[]) => {
    pushServerLog('error', args);
    origError(...args);
  };
}

// Install immediately when terminal module loads
installServerLogCapture();

export function getRecentServerLogs(limit = 50): string[] {
  const slice = serverLogBuffer.slice(-Math.max(1, Math.min(200, limit)));
  if (!slice.length) {
    return ['[tlog] No live server log lines captured yet. Waiting for activity...'];
  }
  return slice.map((e) => `[${e.ts}] [${e.level.toUpperCase()}] ${e.text}`);
}

// ================= Persistent History Table =================
let tableReady = false;

export function ensureTerminalHistoryTable(): void {
  if (tableReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command TEXT NOT NULL,
      output TEXT NOT NULL,
      exit_code INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'web_terminal',
      actor_id TEXT NOT NULL DEFAULT 'admin',
      actor_name TEXT NOT NULL DEFAULT 'Admin',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  tableReady = true;
}

function saveHistoryRecord(params: {
  command: string;
  output: string;
  exitCode: number;
  source: 'web_terminal' | 'ai_agent';
  actorId: string;
  actorName: string;
  durationMs: number;
}): void {
  try {
    ensureTerminalHistoryTable();
    const safeOut = redactSecrets(String(params.output || '')).slice(0, 8000);
    db.prepare(
      `INSERT INTO terminal_history (command, output, exit_code, source, actor_id, actor_name, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).run(
      String(params.command || '').slice(0, 500),
      safeOut,
      Number(params.exitCode) || 0,
      params.source,
      String(params.actorId || 'admin'),
      String(params.actorName || 'Admin').slice(0, 80),
      Math.max(0, Math.floor(params.durationMs || 0))
    );
    db.prepare(
      `DELETE FROM terminal_history WHERE id NOT IN (SELECT id FROM terminal_history ORDER BY id DESC LIMIT 200)`
    ).run();
  } catch {
    // Non-fatal
  }
}

export function listTerminalHistory(limit = 80) {
  ensureTerminalHistoryTable();
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 80)));
  const rows = db
    .prepare(
      `SELECT id, command, output, exit_code, source, actor_id, actor_name, duration_ms, created_at
       FROM terminal_history
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit) as any[];
  return rows.reverse().map((r) => ({
    id: Number(r.id),
    command: String(r.command || ''),
    output: String(r.output || ''),
    exitCode: Number(r.exit_code || 0),
    source: r.source === 'ai_agent' ? ('ai_agent' as const) : ('web_terminal' as const),
    actorId: String(r.actor_id || 'admin'),
    actorName: String(r.actor_name || 'Admin'),
    durationMs: Number(r.duration_ms || 0),
    createdAt: String(r.created_at || '')
  }));
}

export function clearTerminalHistory(): number {
  ensureTerminalHistoryTable();
  const info = db.prepare(`DELETE FROM terminal_history`).run();
  return Number(info.changes || 0);
}

// ================= Multi-Session Manager =================
const sessions = new Map<string, InternalTerminalSession>();
let nextSessionNum = 1;

function formatShortCwd(absPath: string): string {
  const resolved = path.resolve(absPath);
  if (resolved === TERM_HOME) return '~';
  const homePrefix = TERM_HOME.endsWith(path.sep) ? TERM_HOME : TERM_HOME + path.sep;
  if (resolved.startsWith(homePrefix)) {
    return `~/${path.relative(TERM_HOME, resolved)}`;
  }
  return resolved;
}

function appendLine(session: InternalTerminalSession, type: TerminalLineType, text: string): void {
  const safe = redactSecrets(String(text ?? ''));
  const ts = new Date().toISOString().slice(11, 19);
  session.lines.push({
    seq: session.nextSeq++,
    type,
    text: safe,
    ts
  });
  if (session.lines.length > MAX_SESSION_LINES) {
    session.lines.splice(0, session.lines.length - MAX_SESSION_LINES);
  }
  session.updatedAt = new Date().toISOString();
}

function appendMultiLine(session: InternalTerminalSession, type: TerminalLineType, text: string): void {
  const clean = String(text ?? '').replace(/\r\n/g, '\n');
  const parts = clean.split('\n');
  for (const part of parts) {
    appendLine(session, type, part);
  }
}

function toSummary(session: InternalTerminalSession): TerminalSessionSummary {
  return {
    id: session.id,
    name: session.name,
    cwd: formatShortCwd(session.cwd),
    mode: session.mode,
    pid: session.pid,
    lineCount: session.lines.length,
    lastSeq: session.nextSeq - 1,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  };
}

export function createTerminalSession(customName?: string): TerminalSessionSummary {
  const num = nextSessionNum++;
  const id = `s${num}`;
  const now = new Date().toISOString();
  const session: InternalTerminalSession = {
    id,
    name: String(customName || `term ${num}`).trim().slice(0, 24) || `term ${num}`,
    cwd: getTerminalHomeDir(),
    mode: 'idle',
    pid: null,
    child: null,
    lines: [],
    nextSeq: 1,
    cmdHistory: [],
    tlogTimer: null,
    tlogLastSeq: 0,
    createdAt: now,
    updatedAt: now
  };
  sessions.set(id, session);
  return toSummary(session);
}

export function getOrCreateSession(sessionId?: string): InternalTerminalSession {
  if (sessionId && sessions.has(sessionId)) {
    return sessions.get(sessionId)!;
  }
  if (sessions.size === 0) {
    const created = createTerminalSession('term 1');
    return sessions.get(created.id)!;
  }
  return sessions.values().next().value!;
}

export function listTerminalSessions(): TerminalSessionSummary[] {
  if (sessions.size === 0) {
    createTerminalSession('term 1');
  }
  return Array.from(sessions.values()).map(toSummary);
}

function stopSessionTlog(session: InternalTerminalSession): void {
  if (session.tlogTimer) {
    clearInterval(session.tlogTimer);
    session.tlogTimer = null;
  }
  if (session.mode === 'tlog') {
    session.mode = 'idle';
  }
}

function killChildTree(child: ChildProcess | null, signal: NodeJS.Signals = 'SIGINT'): void {
  if (!child || child.killed) return;
  if (signal === 'SIGKILL') void removeSandbox(child);
  const pid = child.pid;
  try {
    if (pid) {
      // Negative PID targets the entire detached process group
      process.kill(-pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited
    }
  }
}

export function interruptTerminalSession(
  sessionId: string,
  signalType: 'SIGINT' | 'SIGTSTP' | 'EOF' = 'SIGINT'
): { ok: boolean; stopped: string; session: TerminalSessionSummary } {
  const session = getOrCreateSession(sessionId);
  let stopped = 'none';

  if (signalType === 'EOF') {
    if (session.child && session.mode === 'running' && session.child.stdin && !session.child.stdin.destroyed) {
      session.child.stdin.end();
      appendLine(session, 'sys', '^D  (EOF sent)');
      stopped = 'eof';
    } else if (session.mode === 'tlog' || session.tlogTimer) {
      stopSessionTlog(session);
      appendLine(session, 'sys', '^D  Stopped live log stream (tlog).');
      stopped = 'tlog';
    } else {
      appendLine(session, 'sys', '^D  Use × in the tab bar to close this session.');
    }
    return { ok: true, stopped, session: toSummary(session) };
  }

  const label = signalType === 'SIGTSTP' ? '^Z' : '^C';
  if (session.mode === 'tlog' || session.tlogTimer) {
    stopSessionTlog(session);
    appendLine(session, 'sys', `${label}  Stopped live log stream (tlog).`);
    stopped = 'tlog';
  } else if (session.child && session.mode === 'running') {
    const child = session.child;
    stopped = `pid:${child.pid || 'process'}`;
    appendLine(session, 'sys', signalType === 'SIGTSTP' ? '^Z  [Stopped]' : '^C');
    killChildTree(child, signalType === 'SIGTSTP' ? 'SIGTERM' : 'SIGINT');
    setTimeout(() => {
      if (session.child === child) {
        killChildTree(child, 'SIGTERM');
      }
    }, 600);
    setTimeout(() => {
      if (session.child === child) {
        killChildTree(child, 'SIGKILL');
        session.child = null;
        session.pid = null;
        session.mode = 'idle';
      }
    }, 1800);
  } else {
    appendLine(session, 'sys', label);
  }

  return { ok: true, stopped, session: toSummary(session) };
}

function resolveSafeEditorPath(sessionId: string, rawPath: string): { ok: boolean; error?: string; resolved?: string; displayPath?: string } {
  const session = getOrCreateSession(sessionId);
  const input = String(rawPath || '').trim();
  if (!input) {
    return { ok: false, error: 'Usage: nano <filename>' };
  }
  const expanded = input === '~' ? TERM_HOME : input.replace(/^~(?=\/|$)/, TERM_HOME);
  const resolved = path.resolve(session.cwd, expanded);
  const homePrefix = TERM_HOME.endsWith(path.sep) ? TERM_HOME : TERM_HOME + path.sep;
  const inHome = resolved === TERM_HOME || resolved.startsWith(homePrefix);
  const inTmp = resolved === '/tmp' || resolved.startsWith('/tmp/');
  if (isCoreBotPath(resolved) && !inHome && !inTmp) {
    const base = path.basename(resolved);
    if (/^\.env(?:\.(?!example\b)[A-Za-z0-9_-]+)?$/i.test(base)) {
      return { ok: false, error: 'Access denied: the main bot\'s .env file is protected. Work inside your HOME (~) project folder.' };
    }
    return { ok: false, error: 'Protected: core bot source files cannot be edited via nano.' };
  }
  if (!inHome || !safePath(TERM_HOME, resolved)) {
    return { ok: false, error: 'Access denied: edit files inside your HOME (~) directory.' };
  }
  const displayPath = inHome ? `~/${path.relative(TERM_HOME, resolved)}` : resolved;
  return { ok: true, resolved, displayPath };
}

const MAX_EDITOR_BYTES = 512 * 1024;

export function readTerminalFile(
  sessionId: string,
  rawPath: string
): { ok: boolean; error?: string; path?: string; content?: string; isNew?: boolean } {
  const check = resolveSafeEditorPath(sessionId, rawPath);
  if (!check.ok || !check.resolved || !check.displayPath) {
    return { ok: false, error: check.error || 'Invalid path' };
  }
  if (!fs.existsSync(check.resolved)) {
    return { ok: true, path: check.displayPath, content: '', isNew: true };
  }
  const stat = fs.statSync(check.resolved);
  if (stat.isDirectory()) {
    return { ok: false, error: `${check.displayPath} is a directory.` };
  }
  if (stat.size > MAX_EDITOR_BYTES) {
    return { ok: false, error: `File is too large for inline editor (${Math.round(stat.size / 1024)}KB > 512KB).` };
  }
  const content = fs.readFileSync(check.resolved, 'utf8');
  return { ok: true, path: check.displayPath, content, isNew: false };
}

export function writeTerminalFile(
  sessionId: string,
  rawPath: string,
  content: string,
  actor: { id: string; name: string }
): { ok: boolean; error?: string; path?: string; bytes?: number } {
  const check = resolveSafeEditorPath(sessionId, rawPath);
  if (!check.ok || !check.resolved || !check.displayPath) {
    return { ok: false, error: check.error || 'Invalid path' };
  }
  const safeContent = typeof content === 'string' ? content : '';
  const bytes = Buffer.byteLength(safeContent, 'utf8');
  if (bytes > MAX_EDITOR_BYTES) {
    return { ok: false, error: 'File exceeds 512KB inline editor limit.' };
  }
  if (fs.existsSync(check.resolved) && fs.statSync(check.resolved).isDirectory()) {
    return { ok: false, error: `${check.displayPath} is a directory.` };
  }
  const parentDir = path.dirname(check.resolved);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  fs.writeFileSync(check.resolved, safeContent, 'utf8');
  const session = getOrCreateSession(sessionId);
  appendLine(session, 'sys', `[nano] Wrote ${bytes} bytes to ${check.displayPath}`);
  logActivityEvent({
    actorRole: 'admin',
    actorId: actor.id,
    actorName: actor.name,
    actionType: 'terminal_command',
    targetType: 'terminal_file',
    targetId: check.displayPath,
    details: `Saved file via inline nano editor (${bytes} bytes)`
  });
  return { ok: true, path: check.displayPath, bytes };
}

export function closeTerminalSession(sessionId: string): { ok: boolean; remaining: TerminalSessionSummary[] } {
  const session = sessions.get(sessionId);
  if (session) {
    stopSessionTlog(session);
    if (session.child) {
      killChildTree(session.child, 'SIGTERM');
      session.child = null;
    }
    sessions.delete(sessionId);
  }
  if (sessions.size === 0) {
    createTerminalSession('term 1');
  }
  return { ok: true, remaining: listTerminalSessions() };
}

export function clearTerminalSession(sessionId: string): TerminalSessionSummary {
  const session = getOrCreateSession(sessionId);
  session.lines = [];
  session.updatedAt = new Date().toISOString();
  return toSummary(session);
}

export function pollTerminalSession(sessionId: string, sinceSeq = 0): TerminalSessionPollResult {
  const session = getOrCreateSession(sessionId);
  const safeSince = Math.max(0, Number(sinceSeq) || 0);
  const newLines = session.lines.filter((l) => l.seq > safeSince);
  return {
    ok: true,
    session: toSummary(session),
    lines: newLines,
    cmdHistory: session.cmdHistory.slice(-50)
  };
}

// ================= Autocomplete (Tab) =================
export function autocompleteTerminalInput(
  sessionId: string,
  partialInput: string
): { ok: boolean; completed: string; suggestions: string[] } {
  const session = getOrCreateSession(sessionId);
  const raw = String(partialInput || '');
  const trimmedStart = raw.replace(/^\s+/, '');
  const parts = trimmedStart.split(/\s+/);

  if (parts.length <= 1 && !/\s$/.test(raw)) {
    const prefix = (parts[0] || '').toLowerCase();
    const matches = BUILTIN_COMMANDS.filter((c) => c.startsWith(prefix));
    if (matches.length === 1) {
      return { ok: true, completed: `${matches[0]} `, suggestions: matches };
    }
    if (matches.length > 1) {
      const common = longestCommonPrefix(matches);
      return { ok: true, completed: common || raw, suggestions: matches.slice(0, 16) };
    }
    return { ok: true, completed: raw, suggestions: [] };
  }

  const endsWithSpace = /\s$/.test(raw);
  const targetToken = endsWithSpace ? '' : parts[parts.length - 1] || '';
  const basePrefix = endsWithSpace ? raw : raw.slice(0, raw.length - targetToken.length);
  const dirPart = targetToken.includes('/') ? targetToken.slice(0, targetToken.lastIndexOf('/') + 1) : '';
  const namePrefix = targetToken.slice(dirPart.length);
  const searchDir = path.resolve(session.cwd, dirPart || '.');

  try {
    const inside = searchDir === WORKSPACE_ROOT || searchDir.startsWith(WORKSPACE_ROOT + path.sep);
    if (!inside) return { ok: true, completed: raw, suggestions: [] };
    const entries = fs.readdirSync(searchDir, { withFileTypes: true });
    const matches = entries
      .filter((e) => e.name.startsWith(namePrefix) && !(e.name === '.env' || (e.name.startsWith('.env.') && e.name !== '.env.example')))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (matches.length === 1) {
      return { ok: true, completed: `${basePrefix}${dirPart}${matches[0]}`, suggestions: matches };
    }
    if (matches.length > 1) {
      const common = longestCommonPrefix(matches);
      return { ok: true, completed: `${basePrefix}${dirPart}${common}`, suggestions: matches.slice(0, 16) };
    }
  } catch {
    // Ignore unreadable dirs
  }
  return { ok: true, completed: raw, suggestions: [] };
}

function longestCommonPrefix(strs: string[]): string {
  if (!strs.length) return '';
  let prefix = strs[0];
  for (let i = 1; i < strs.length; i++) {
    while (!strs[i].startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
      if (!prefix) return '';
    }
  }
  return prefix;
}

// ================= Built-in Bot CLI =================
function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

function runBuiltinCli(
  cmdLower: string,
  args: string[],
  actor: { id: string; name: string; source: 'web_terminal' | 'ai_agent' }
): { handled: boolean; output?: string; exitCode?: number } {
  if (cmdLower === 'help' || cmdLower === '?') {
    return {
      handled: true,
      exitCode: 0,
      output: [
        'Live Logs & Sessions:',
        '  tlog                    Stream live main server & bot logs (Ctrl+C to stop)',
        '  clear | cls             Clear current terminal screen',
        '  cd <dir>                Change working directory',
        '  exit                    Stop active stream/process or close session',
        '',
        'Bot CLI Commands:',
        '  status | stats          Bot, DB, AI & system summary',
        '  users [limit|search]    List or search bot users',
        '  user <userId>           Inspect a specific user',
        '  ban <userId>            Ban a user (audited)',
        '  unban <userId>          Unban a user (audited)',
        '  polls [limit]           List published polls & votes',
        '  admins                  List admin accounts & permissions',
        '  ai [status]             Show AI providers & Online/Active status',
        '  ai reset-cooldowns      Clear AI provider cooldowns',
        '  emojis [limit]          List recent bot emoji mappings',
        '  logs [limit]            Show recent 7-day audit logs',
        '  ap [status]             Inspect saved /ap link config',
        '  config [key]            Inspect bot_settings entries',
        '  env                     Show env var status (secrets masked)',
        '',
        'Full Shell / Packages / Services:',
        '  npm install <pkg>, node <file>, npx ..., git ..., ls, cat, etc.',
        '  Use + in the header to open parallel sessions for separate bots/services.'
      ].join('\n')
    };
  }

  if (cmdLower === 'status' || cmdLower === 'stats') {
    const userStats =
      (db
        .prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN COALESCE(banned, 0) = 1 THEN 1 ELSE 0 END), 0) AS banned,
                  COALESCE(SUM(CASE WHEN datetime(last_seen) >= datetime('now', '-24 hours') THEN 1 ELSE 0 END), 0) AS active24h,
                  COALESCE(SUM(COALESCE(uses, 0)), 0) AS uses
           FROM bot_users`
        )
        .get() as any) || {};
    const pollsCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM polls`).get() as any)?.cnt || 0;
    const forceSubCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM force_sub_chats`).get() as any)?.cnt || 0;
    const botEmojiCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM bot_emoji_mappings`).get() as any)?.cnt || 0;
    const vaultCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM premium_emojis`).get() as any)?.cnt || 0;
    const providers = getSafeAiProviders();
    const enabledCount = providers.filter((p: any) => p.enabled).length;
    const mem = process.memoryUsage();
    return {
      handled: true,
      exitCode: 0,
      output: [
        '=== Bot & System Status ===',
        `Users:       ${userStats.total || 0} total | ${userStats.active24h || 0} active (24h) | ${userStats.banned || 0} banned`,
        `Total Uses:  ${userStats.uses || 0}`,
        `Polls:       ${pollsCount}`,
        `Force Sub:   ${forceSubCount}`,
        `Emojis:      ${botEmojiCount} mapped | ${vaultCount} vault`,
        `AI APIs:     ${enabledCount}/${providers.length} enabled`,
        `Sessions:    ${sessions.size} active`,
        `Node:        ${process.version} (${os.platform()} ${os.arch()})`,
        `Uptime:      ${formatDuration(process.uptime())}`,
        `Memory RSS:  ${formatBytes(mem.rss)} (Heap: ${formatBytes(mem.heapUsed)})`
      ].join('\n')
    };
  }

  if (cmdLower === 'users') {
    const arg0 = args[0] || '';
    const isNum = /^\d+$/.test(arg0);
    const limit = isNum ? Math.max(1, Math.min(100, Number(arg0))) : 20;
    const search = !isNum ? arg0.trim() : '';
    const rows = search
      ? (db
          .prepare(
            `SELECT user_id, name, username, banned, uses, last_seen FROM bot_users
             WHERE CAST(user_id AS TEXT) LIKE ? OR name LIKE ? OR COALESCE(username, '') LIKE ?
             ORDER BY datetime(last_seen) DESC LIMIT ?`
          )
          .all(`%${search}%`, `%${search}%`, `%${search}%`, limit) as any[])
      : (db
          .prepare(
            `SELECT user_id, name, username, banned, uses, last_seen FROM bot_users
             ORDER BY datetime(last_seen) DESC LIMIT ?`
          )
          .all(limit) as any[]);
    const total = (db.prepare(`SELECT COUNT(*) AS cnt FROM bot_users`).get() as any)?.cnt || 0;
    if (!rows.length) {
      return { handled: true, exitCode: 0, output: `No users matched (total: ${total}).` };
    }
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Showing ${rows.length} of ${total} user(s)${search ? ` matching "${search}"` : ''}:`,
        ...rows.map((u) => {
          const un = u.username ? `@${String(u.username).replace(/^@/, '')}` : '-';
          return `  ${u.user_id} | ${u.name} (${un}) | uses=${u.uses || 0}${Number(u.banned) === 1 ? ' [BANNED]' : ''} | last=${u.last_seen}`;
        })
      ].join('\n')
    };
  }

  if (cmdLower === 'user') {
    const targetId = Number(args[0]);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return { handled: true, exitCode: 1, output: 'Usage: user <telegram_user_id>' };
    }
    const u = db.prepare(`SELECT user_id, name, username, banned, uses, last_seen FROM bot_users WHERE user_id = ?`).get(targetId) as any;
    if (!u) return { handled: true, exitCode: 1, output: `User ${targetId} not found.` };
    const targets = (db.prepare(`SELECT COUNT(*) AS cnt FROM user_targets WHERE user_id = ?`).get(targetId) as any)?.cnt || 0;
    const polls = (db.prepare(`SELECT COUNT(*) AS cnt FROM polls WHERE creator_id = ?`).get(targetId) as any)?.cnt || 0;
    return {
      handled: true,
      exitCode: 0,
      output: [
        `User ID:     ${u.user_id}`,
        `Name:        ${u.name}`,
        `Username:    ${u.username ? `@${String(u.username).replace(/^@/, '')}` : 'none'}`,
        `Banned:      ${Number(u.banned) === 1 ? 'YES' : 'NO'}`,
        `Uses:        ${u.uses || 0}`,
        `Targets:     ${targets}`,
        `Polls:       ${polls}`,
        `Last Seen:   ${u.last_seen}`
      ].join('\n')
    };
  }

  if (cmdLower === 'ban' || cmdLower === 'unban') {
    const targetId = Number(args[0]);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return { handled: true, exitCode: 1, output: `Usage: ${cmdLower} <telegram_user_id>` };
    }
    const banVal = cmdLower === 'ban' ? 1 : 0;
    const info = db.prepare(`UPDATE bot_users SET banned = ? WHERE user_id = ?`).run(banVal, targetId);
    if (!info.changes) return { handled: true, exitCode: 1, output: `User ${targetId} not found.` };
    logActivityEvent({
      actorRole: actor.source === 'ai_agent' ? 'ai' : 'admin',
      actorId: actor.id,
      actorName: actor.name,
      actionType: banVal ? 'user_banned' : 'user_unbanned',
      targetType: 'user',
      targetId: String(targetId),
      details: `${banVal ? 'Banned' : 'Unbanned'} user ${targetId} via Terminal (${actor.source})`
    });
    return { handled: true, exitCode: 0, output: `User ${targetId} ${banVal ? 'BANNED' : 'UNBANNED'}.` };
  }

  if (cmdLower === 'polls') {
    const limit = Math.max(1, Math.min(50, Number(args[0]) || 15));
    const polls = listAllPolls(limit);
    if (!polls.length) return { handled: true, exitCode: 0, output: 'No published polls found.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Published Polls (${polls.length}):`,
        ...polls.map(
          (p) => `  ${p.id} | ${p.channelTitle || p.channelId} | votes=${p.totalVotes} | btns=${p.buttons.length} | style=${p.textStyle} | msg=#${p.channelMessageId}`
        )
      ].join('\n')
    };
  }

  if (cmdLower === 'admins') {
    const rows = db.prepare(`SELECT admin_id, role, name, permissions_json FROM admin_accounts ORDER BY updated_at DESC`).all() as any[];
    if (!rows.length) return { handled: true, exitCode: 0, output: 'No admin accounts recorded.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Admin Accounts (${rows.length}):`,
        ...rows.map((r) => `  ${r.admin_id} | role=${r.role} | ${r.name || '-'} | perms=${r.permissions_json || '[]'}`)
      ].join('\n')
    };
  }

  if (cmdLower === 'ai') {
    const sub = String(args[0] || 'status').toLowerCase();
    if (sub === 'reset-cooldowns' || sub === 'clear-cooldowns') {
      clearAllAiCooldowns();
      logActivityEvent({
        actorRole: actor.source === 'ai_agent' ? 'ai' : 'admin',
        actorId: actor.id,
        actorName: actor.name,
        actionType: 'ai_config_updated',
        targetType: 'ai',
        targetId: 'cooldowns',
        details: 'Cleared AI provider cooldowns via Terminal'
      });
      return { handled: true, exitCode: 0, output: 'Cleared all AI provider cooldowns.' };
    }
    const cfg = readAiInboxConfig();
    const ownerPresence = getOwnerPauseState();
    const providers = getSafeAiProviders();
    return {
      handled: true,
      exitCode: 0,
      output: [
        '=== AI Status ===',
        `Inbox AI:    ${cfg.enabled ? 'ENABLED' : 'PAUSED'}`,
        `Owner Mode:  ${ownerPresence.manualStatus} (${ownerPresence.paused ? 'PAUSED' : 'ACTIVE'})`,
        `Providers:   ${providers.length}`,
        ...providers.map((p: any, i: number) => {
          const badge = !p.enabled
            ? 'DISABLED'
            : p.isOnline || p.runtimeStatus === 'online'
              ? 'ONLINE'
              : p.cooldownUntil && p.cooldownUntil > Date.now()
                ? 'COOLDOWN'
                : 'ACTIVE';
          return `  ${i + 1}. [${badge}] ${p.label || p.provider} | model=${p.model}`;
        })
      ].join('\n')
    };
  }

  if (cmdLower === 'emojis') {
    const limit = Math.max(1, Math.min(100, Number(args[0]) || 20));
    const total = (db.prepare(`SELECT COUNT(*) AS cnt FROM bot_emoji_mappings`).get() as any)?.cnt || 0;
    const rows = db.prepare(`SELECT standard_emoji, custom_emoji_id, updated_at FROM bot_emoji_mappings ORDER BY updated_at DESC LIMIT ?`).all(limit) as any[];
    if (!rows.length) return { handled: true, exitCode: 0, output: 'No bot emoji mappings found.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Showing ${rows.length} of ${total} bot emoji mapping(s):`,
        ...rows.map((r) => `  ${r.standard_emoji} -> ${r.custom_emoji_id} (${r.updated_at})`)
      ].join('\n')
    };
  }

  if (cmdLower === 'logs') {
    const limit = Math.max(1, Math.min(50, Number(args[0]) || 15));
    const logs = searchActivityLogs({ limit }).events || [];
    if (!logs.length) return { handled: true, exitCode: 0, output: 'No activity logs found.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Recent Audit Logs (${logs.length}):`,
        ...logs.map((l: any) => `  [${l.createdAt || l.created_at}] ${l.actorRole || l.actor_role}:${l.actionType || l.action_type} — ${l.details || ''}`)
      ].join('\n')
    };
  }

  if (cmdLower === 'ap') {
    const cfg = readApConfig();
    if (!cfg) return { handled: true, exitCode: 0, output: 'No /ap configuration saved.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        '=== /ap Configuration ===',
        `URL:         ${cfg.url}`,
        `Button:      ${cfg.buttonText} (${cfg.buttonStyle || 'primary'})`,
        `Open Mode:   ${cfg.openMode || 'external'}`,
        `Message:     ${String(cfg.message || '').slice(0, 240)}`
      ].join('\n')
    };
  }

  if (cmdLower === 'config') {
    const key = args[0];
    if (key) {
      const val = getBotSetting(key);
      if (val === null || val === undefined) return { handled: true, exitCode: 1, output: `Setting "${key}" not found.` };
      return { handled: true, exitCode: 0, output: `${key} = ${String(val)}` };
    }
    const rows = db.prepare(`SELECT key, category, updated_at FROM bot_settings ORDER BY key ASC LIMIT 50`).all() as any[];
    if (!rows.length) return { handled: true, exitCode: 0, output: 'No custom bot_settings entries found.' };
    return {
      handled: true,
      exitCode: 0,
      output: [
        `Stored Settings Keys (${rows.length}):`,
        ...rows.map((r) => `  ${r.key} [${r.category || 'general'}] (${r.updated_at})`)
      ].join('\n')
    };
  }

  if (cmdLower === 'env') {
    const keys = [
      'NODE_ENV', 'PORT', 'BOT_TOKEN', 'ADMIN_IDS', 'GEMINI_API_KEY',
      'GROQ_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY',
      'XKIRO_API_KEY', 'OPENROUTER_API_KEY', 'WEB_APP_URL', 'DB_PATH'
    ];
    return {
      handled: true,
      exitCode: 0,
      output: [
        '=== Environment Status (Secrets Masked) ===',
        ...keys.map((k) => {
          const val = process.env[k];
          const isSecret = /TOKEN|KEY|SECRET|PASS/i.test(k);
          if (!val) return `  ${k}: UNSET`;
          return isSecret ? `  ${k}: SET ([REDACTED])` : `  ${k}: ${val}`;
        })
      ].join('\n')
    };
  }

  return { handled: false };
}

function triesToReadSecretEnv(rawCmd: string, cwd: string): boolean {
  const s = String(rawCmd || '');
  const mentionsEnv = /(?:^|\s|\/)\.env(?:\.(?!example\b)[A-Za-z0-9_-]+)?(?:\s|$|;|&&|\|\|)/i.test(s) &&
    /\b(?:cat|head|tail|less|more|grep|awk|sed|bat|nl|od|xxd|strings|printenv)\b/i.test(s);
  if (!mentionsEnv) return false;
  // Allow reading/editing project .env files inside the user's HOME (~) or /tmp workspace
  const homePrefix = TERM_HOME.endsWith(path.sep) ? TERM_HOME : TERM_HOME + path.sep;
  const inHomeOrTmp = cwd === TERM_HOME || cwd.startsWith(homePrefix) || cwd === '/tmp' || cwd.startsWith('/tmp/');
  if (inHomeOrTmp && !s.includes(WORKSPACE_ROOT) && !/(?:^|\s)\.\.\/\.\./.test(s)) {
    return false;
  }
  // Block dumping the main bot's root .env file
  return true;
}

function triesToModifyCoreBotFiles(rawCmd: string, cwd: string): boolean {
  const s = String(rawCmd || '');
  const isDestructive = /\b(?:rm|mv|chmod|chown|truncate|unlink|tee|cp)\b|sed\s+-[a-z]*i|>>?\s*[^\s&|]+/i.test(s);
  if (!isDestructive) return false;

  // AI shell commands execute in a Docker container with only the selected
  // user workspace mounted at /project. Relative names such as package.json,
  // index.js, server/ or src/ therefore refer to the user's own project here,
  // not to this host bot's source tree. The old basename-only check incorrectly
  // blocked normal file operations on those common project files.
  const homePrefix = TERM_HOME.endsWith(path.sep) ? TERM_HOME : TERM_HOME + path.sep;
  const resolvedCwd = path.resolve(cwd);
  const insideTerminalHome = resolvedCwd === TERM_HOME || resolvedCwd.startsWith(homePrefix);
  if (insideTerminalHome) {
    // Still reject commands that explicitly target the host repository path.
    return s.includes(WORKSPACE_ROOT);
  }

  // Outside the isolated user workspace, preserve the host bot's core protection.
  if (s.includes(WORKSPACE_ROOT) && !s.includes(TERM_HOME)) return true;
  if (isCoreBotPath(cwd)) return true;

  const mentionsCore = /(?:^|[\s/"'])(?:server\.ts|start\.sh|index\.js|package\.json|vite\.config\.ts|tsconfig\.json|server\/|src\/)(?:$|[\s/"'])/i.test(s);
  if (mentionsCore) {
    const homeScopedOnly = /(?:~|bot-terminal-home)\/[^/\s]+\/(?:index\.js|package\.json|src\/|server\/)/i.test(s) && !s.includes(WORKSPACE_ROOT);
    if (!homeScopedOnly) return true;
  }
  return false;
}

export async function extractZipToFolder(
  zipFilePath: string,
  folderName: string,
  ownerUserId?: string | number,
  memberUpload = false
): Promise<{ ok: boolean; targetDir?: string; folderName?: string; files?: string[]; error?: string }> {
  const safeZip = path.resolve(zipFilePath);
  if (!fs.existsSync(safeZip)) {
    return { ok: false, error: 'ZIP file not found.' };
  }
  const cleanFolder = String(folderName || 'project')
    .replace(/\.zip$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'project';
  const baseDir = ownerUserId ? getUserWorkspaceDir(ownerUserId) : getTerminalHomeDir();
  const targetDir = path.join(baseDir, cleanFolder);
  if (cleanFolder === '.' || cleanFolder === '..' || !safePath(TERM_HOME, targetDir)) return { ok:false, error:'Unsafe ZIP destination' };
  fs.mkdirSync(targetDir, { recursive: true });

  // Validate ZIP entries via python3 zipfile to block zip-slip path traversal
  const pyCheck =
    'import sys, zipfile, os; ' +
    'zp, td = sys.argv[1], os.path.realpath(sys.argv[2]); ' +
    'zf = zipfile.ZipFile(zp, "r"); ' +
    'bad = [n for n in zf.namelist() if os.path.isabs(n) or not os.path.realpath(os.path.join(td, n)).startswith(td + os.sep) and os.path.realpath(os.path.join(td, n)) != td]; ' +
    (memberUpload ? 'bad = bad or len(zf.infolist()) > 2000 or sum(i.file_size for i in zf.infolist()) > 52428800 or any(i.flag_bits & 1 or (i.external_attr >> 16) & 61440 == 40960 for i in zf.infolist()); ' : '') +
    'print("BAD" if bad else "OK"); ' +
    'sys.exit(2 if bad else 0); ' +
    '';

  const checkOk = await new Promise<boolean>((resolve) => {
    const p = spawn('python3', ['-c', pyCheck, safeZip, targetDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout?.on('data', (d) => { out += d.toString(); });
    p.on('close', (code) => resolve(code === 0 && out.includes('OK')));
    p.on('error', () => resolve(false));
  });

  if (!checkOk) {
    return { ok: false, error: 'ZIP archive rejected: contains unsafe file paths or is corrupted.' };
  }

  const extractRes = await new Promise<{ ok: boolean; err: string }>((resolve) => {
    const p = spawn('python3', ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1], "r").extractall(sys.argv[2])', safeZip, targetDir], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let err = '';
    p.stderr?.on('data', (d) => { err += d.toString(); });
    p.on('close', (code) => resolve({ ok: code === 0, err }));
    p.on('error', (e) => resolve({ ok: false, err: e.message }));
  });

  if (!extractRes.ok) {
    return { ok: false, error: extractRes.err || 'Failed to extract ZIP archive.' };
  }

  let files: string[] = [];
  try {
    files = fs.readdirSync(targetDir).slice(0, 60);
  } catch {
    files = [];
  }
  // GitHub archives usually contain a single wrapper directory.
  const root = projectRoot(targetDir);
  if (root !== targetDir) files = fs.readdirSync(root).slice(0, 60);
  return { ok: true, targetDir: root, folderName: path.relative(baseDir, root), files };
}

function projectRoot(original: string) {
  let dir = original;
  for (let depth = 0; depth < 4 && safePath(TERM_HOME, dir); depth++) {
    const entries = fs.readdirSync(dir, {withFileTypes:true}).filter(e => e.name !== '__MACOSX' && e.name !== '.DS_Store');
    if (dir !== original && entries.some(e => e.isFile() && /^(package\.json|requirements\.txt|pyproject\.toml|start\.sh|(?:bot|main|app|index)\.(?:py|js|mjs|ts))$/i.test(e.name))) return dir;
    if (entries.length !== 1 || !entries[0].isDirectory() || entries[0].name.startsWith('.')) break;
    dir = path.join(dir, entries[0].name);
  }
  return original;
}

function workspacePath(owner: string, cwd: string, value: string) {
  const base = getUserWorkspaceDir(owner);
  const raw = value.replace(/^(['"])(.*)\1$/, '$2');
  const candidate = raw === '~' ? base
    : /^~\/users\//.test(raw) ? path.resolve(TERM_HOME, raw.slice(2))
    : raw.startsWith('~/') ? path.resolve(base, raw.slice(2))
    : raw === '/project' || raw.startsWith('/project/') ? path.resolve(cwd, '.' + raw.slice(8))
    : path.resolve(cwd, raw);
  if (safePath(base, candidate) && fs.statSync(candidate, {throwIfNoEntry:false})?.isDirectory()) return candidate;
  if (!path.isAbsolute(raw) && !raw.startsWith('~') && !raw.startsWith('..')) {
    const fromBase = path.resolve(base, raw);
    if (safePath(base, fromBase) && fs.statSync(fromBase, {throwIfNoEntry:false})?.isDirectory()) return fromBase;
  }
  return null;

}

// ================= Session Command Execution =================
export function startCommandInSession(
  sessionId: string,
  rawCommand: string,
  actor: { id: string; name: string; source: 'web_terminal' | 'ai_agent' }
): {
  ok: boolean;
  session: TerminalSessionSummary;
  cleared?: boolean;
  immediateOutput?: string;
  exitCode?: number;
  openEditor?: { path: string; content: string; isNew: boolean };
} {
  const session = getOrCreateSession(sessionId);
  const cmd = String(rawCommand || '').trim();
  if (!cmd) {
    return { ok: false, session: toSummary(session), immediateOutput: '', exitCode: 1 };
  }

  // Stop any previous tlog stream before starting a new command
  if (session.tlogTimer) {
    stopSessionTlog(session);
  }

  if (session.mode === 'running' && session.child) {
    appendLine(session, 'stderr', 'A foreground process is already running in this session. Press Ctrl+C first or open a new session (+).');
    return { ok: false, session: toSummary(session), immediateOutput: 'Session busy', exitCode: 1 };
  }

  // Record history for arrow-key recall
  if (session.cmdHistory[session.cmdHistory.length - 1] !== cmd) {
    session.cmdHistory.push(cmd);
    if (session.cmdHistory.length > MAX_CMD_HISTORY) session.cmdHistory.shift();
  }

  // Print prompt + command (redact secrets such as BOT_TOKEN=...)
  appendLine(session, 'cmd', `${formatShortCwd(session.cwd)} $ ${redactSecrets(cmd)}`);

  const parts = cmd.split(/\s+/);
  const cmdLower = parts[0].toLowerCase();
  const args = parts.slice(1);

  const hasShellChain = /[;&|]/.test(cmd);

  if ((cmdLower === 'clear' || cmdLower === 'cls') && !hasShellChain) {
    session.lines = [];
    session.updatedAt = new Date().toISOString();
    return { ok: true, session: toSummary(session), cleared: true, exitCode: 0 };
  }

  if (cmdLower === 'exit' && !hasShellChain) {
    const msg = 'Session idle. Use × in header to close this tab.';
    appendLine(session, 'sys', msg);
    return { ok: true, session: toSummary(session), immediateOutput: msg, exitCode: 0 };
  }

  if (cmdLower === 'cd' && !hasShellChain) {
    const target = args[0] || '~';
    const expanded = target === '~' ? TERM_HOME : target.replace(/^~(?=\/|$)/, TERM_HOME);
    let resolved = path.resolve(session.cwd, expanded);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      // Prevent path-doubling errors like `cd users/123/proj` when already inside `~/users/123/...`
      const fromHome = path.resolve(TERM_HOME, expanded.replace(/^\/+/, ''));
      if (fs.existsSync(fromHome) && fs.statSync(fromHome).isDirectory()) {
        resolved = fromHome;
      } else {
        const msg = `cd: no such directory: ${target}`;
        appendLine(session, 'stderr', msg);
        return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
      }
    }
    if (!safePath(TERM_HOME, resolved)) {
      return { ok: false, session: toSummary(session), immediateOutput: 'Stay inside the workspace.', exitCode: 1 };
    }
    session.cwd = resolved;
    return { ok: true, session: toSummary(session), exitCode: 0 };
  }

  // Friendly typo suggestions for common package manager commands (e.g. `pgk`)
  if (cmdLower === 'pgk' || cmdLower === 'pkk' || cmdLower === 'atp' || cmdLower === 'nmp' || cmdLower === 'pyhton' || cmdLower === 'pyton') {
    const suggested =
      cmdLower === 'atp'
        ? 'apt'
        : cmdLower === 'nmp'
          ? 'npm'
          : cmdLower === 'pyhton' || cmdLower === 'pyton'
            ? 'python3'
            : 'pkg';
    const msg = [
      `Command "${parts[0]}" not found. Did you mean "${suggested}"?`,
      ...(suggested === 'pkg'
        ? [
            '  Termux-style: pkg install python   (mapped automatically to Linux apt/python3 here)',
            '  Linux/Server: apt update && apt install -y python3 python3-pip',
            '  Already ready: python3 --version  |  npm install <pkg>  |  nano <file>'
          ]
        : [
            `  Try: ${suggested} ${args.join(' ')}`.trim()
          ])
    ].join('\n');
    appendMultiLine(session, 'sys', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 127 };
  }

  // Termux-style `pkg` compatibility guidance & safe mapping to Linux `apt` / `python3` / built-in `nano`
  // Only intercept single unchained `pkg` commands here; chained commands (`pkg update && pkg upgrade -y`, pipes, etc.)
  // fall through to bash where our real `pkg()` shell function executes every step in full.
  if (cmdLower === 'pkg' && !hasShellChain) {
    const sub = (args[0] || '').toLowerCase();
    const rest = args.slice(1);
    if (!sub || sub === 'help' || sub === '--help') {
      const guide = [
        'pkg (Termux wrapper on Linux container):',
        '  pkg update                  -> apt-get update',
        '  pkg upgrade                 -> apt-get upgrade -y',
        '  pkg install <package...>    -> apt-get install -y (auto-maps python -> python3)',
        '  pkg search <query>          -> apt-cache search <query>',
        '  pkg list-installed          -> dpkg -l',
        'Built-in / Ready tools:',
        '  python3, node, npm, nano <file> (built-in editor), tlog (live logs)',
        '  For Python packages: apt update && apt install -y python3-pip  then  pip3 install <pkg>'
      ].join('\n');
      appendMultiLine(session, 'sys', guide);
      return { ok: true, session: toSummary(session), immediateOutput: guide, exitCode: 0 };
    }
    if (sub === 'install' || sub === 'i' || sub === 'add') {
      if (rest.length === 0) {
        const msg = 'Usage: pkg install <package...>  (e.g. pkg install python3-pip)';
        appendLine(session, 'sys', msg);
        return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
      }
      const mapped = rest.map((p) => {
        const low = p.toLowerCase();
        if (low === 'python') return 'python3';
        if (low === 'python-pip' || low === 'pip') return 'python3-pip';
        return p;
      });
      if (mapped.length === 1 && mapped[0].toLowerCase() === 'nano') {
        const msg = 'Built-in inline "nano <filename>" editor is already ready to use — no install needed!';
        appendLine(session, 'sys', msg);
        return { ok: true, session: toSummary(session), immediateOutput: msg, exitCode: 0 };
      }
      if (mapped.length === 1 && mapped[0].toLowerCase() === 'python3') {
        const msg = 'python3 is already installed! Run "python3 --version" (or "python --version"). For pip: "apt update && apt install -y python3-pip".';
        appendLine(session, 'sys', msg);
        return { ok: true, session: toSummary(session), immediateOutput: msg, exitCode: 0 };
      }
      appendLine(session, 'sys', `[pkg] Mapping to Linux package manager: apt-get update && apt-get install -y ${mapped.join(' ')}`);
      const safePkgs = mapped.map((p) => p.replace(/[^A-Za-z0-9._+-]/g, '')).filter(Boolean);
      if (safePkgs.length === 0) {
        const msg = 'Invalid package name(s).';
        appendLine(session, 'stderr', msg);
        return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
      }
      const mappedCmd = `apt-get update && apt-get install -y ${safePkgs.join(' ')}`;
      return runShellCommand(session, mappedCmd, cmd, actor);
    }
    if (sub === 'update') {
      appendLine(session, 'sys', '[pkg] Running: apt-get update');
      return runShellCommand(session, 'apt-get update', cmd, actor);
    }
    if (sub === 'upgrade') {
      appendLine(session, 'sys', '[pkg] Running: apt-get update && apt-get upgrade -y');
      return runShellCommand(session, 'apt-get update && apt-get upgrade -y', cmd, actor);
    }
    if (sub === 'search' && rest.length > 0) {
      const q = rest.join(' ').replace(/[^A-Za-z0-9._+-]/g, '');
      return runShellCommand(session, `apt-cache search ${q}`, cmd, actor);
    }
    if (sub === 'list-installed') {
      return runShellCommand(session, 'dpkg -l | head -n 60', cmd, actor);
    }
    const msg = `Unknown pkg subcommand "${sub}". Type "pkg" for usage or use "apt" / "npm" / "pip3".`;
    appendLine(session, 'sys', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
  }

  // Built-in inline GNU nano editor (since container does not ship curses nano)
  // Also gracefully handle missing-space typos like `nano.env` -> `nano .env`
  const nanoTypoMatch = cmd.match(/^nano(\.[A-Za-z0-9._-]+)(?:\s+(.*))?$/i);
  if (cmdLower === 'nano' || nanoTypoMatch) {
    let targetFile = nanoTypoMatch
      ? nanoTypoMatch[1]
      : args.filter((a) => !a.startsWith('-')).join(' ').trim();
    if (nanoTypoMatch) {
      appendLine(session, 'sys', `[nano] Interpreted "${parts[0]}" as "nano ${targetFile}"`);
    }
    if (!targetFile) {
      const msg = 'Usage: nano <filename>  (Ctrl+S/O save, Ctrl+X or Esc exit)';
      appendLine(session, 'sys', msg);
      return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
    }
    if (actor.source === 'ai_agent') {
      const msg = 'nano is an interactive editor for the web terminal. Use shell commands (cat/node/python) or manage_project_file for automated edits.';
      appendLine(session, 'sys', msg);
      return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
    }
    const fileRes = readTerminalFile(session.id, targetFile);
    if (!fileRes.ok || fileRes.path === undefined) {
      const msg = `nano: ${fileRes.error || 'Could not open file'}`;
      appendLine(session, 'stderr', msg);
      return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
    }
    appendLine(session, 'sys', `[nano] Opened ${fileRes.path}${fileRes.isNew ? ' (New File)' : ''}`);
    return {
      ok: true,
      session: toSummary(session),
      openEditor: { path: fileRes.path, content: fileRes.content || '', isNew: Boolean(fileRes.isNew) },
      exitCode: 0
    };
  }

  // Live server logs stream (`tlog`)
  if (cmdLower === 'tlog') {
    session.mode = 'tlog';
    appendLine(session, 'sys', 'Streaming live server & bot logs (press Ctrl+C to stop)...');
    const tail = serverLogBuffer.slice(-60);
    if (tail.length === 0) {
      appendLine(session, 'log', '[tlog] Waiting for live server logs...');
      session.tlogLastSeq = nextServerLogSeq - 1;
    } else {
      for (const e of tail) {
        appendLine(session, e.level === 'error' ? 'stderr' : 'log', `[${e.ts}] [${e.level.toUpperCase()}] ${e.text}`);
      }
      session.tlogLastSeq = tail[tail.length - 1].seq;
    }
    session.tlogTimer = setInterval(() => {
      if (session.mode !== 'tlog') {
        stopSessionTlog(session);
        return;
      }
      const fresh = serverLogBuffer.filter((e) => e.seq > session.tlogLastSeq);
      for (const e of fresh) {
        appendLine(session, e.level === 'error' ? 'stderr' : 'log', `[${e.ts}] [${e.level.toUpperCase()}] ${e.text}`);
        session.tlogLastSeq = e.seq;
      }
    }, 450);

    logActivityEvent({
      actorRole: actor.source === 'ai_agent' ? 'ai' : 'admin',
      actorId: actor.id,
      actorName: actor.name,
      actionType: 'terminal_command',
      targetType: 'terminal',
      targetId: 'tlog',
      details: `Started live tlog stream in session ${session.id}`
    });
    return { ok: true, session: toSummary(session), exitCode: 0 };
  }

  // Built-in Bot CLI
  const builtin = runBuiltinCli(cmdLower, args, actor);
  if (builtin.handled) {
    const out = String(builtin.output || '');
    const code = Number(builtin.exitCode || 0);
    if (out) appendMultiLine(session, code === 0 ? 'stdout' : 'stderr', out);
    saveHistoryRecord({
      command: cmd,
      output: out,
      exitCode: code,
      source: actor.source,
      actorId: actor.id,
      actorName: actor.name,
      durationMs: 2
    });
    return { ok: code === 0, session: toSummary(session), immediateOutput: out, exitCode: code };
  }

  // Protect the main bot's root .env secrets from direct printing (project .env inside ~/ is allowed)
  if (triesToReadSecretEnv(cmd, session.cwd)) {
    const msg = 'Access denied: the main bot\'s .env file is protected. Work inside your HOME (~) project folder or use "env" to inspect configured variable status safely.';
    appendLine(session, 'stderr', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 126 };
  }

  // Protect main bot core source files from accidental edits/destructive commands
  if (triesToModifyCoreBotFiles(cmd, session.cwd)) {
    const msg = 'Protected: main bot core source files cannot be modified or deleted from the terminal. Work inside your clean HOME (~) folder.';
    appendLine(session, 'stderr', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 126 };
  }

  return runShellCommand(session, cmd, cmd, actor);
}

function findNestedPackageJsonDir(startDir: string, maxDepth = 3): string | null {
  try {
    if (fs.existsSync(path.join(startDir, 'package.json'))) return startDir;
  } catch {
    return null;
  }
  const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (depth >= maxDepth) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === '__pycache__' || ent.name === '.uploads') {
        continue;
      }
      const next = path.join(dir, ent.name);
      if (isCoreBotPath(next)) continue;
      if (fs.existsSync(path.join(next, 'package.json'))) {
        return next;
      }
      queue.push({ dir: next, depth: depth + 1 });
    }
  }
  return null;
}

function runShellCommand(
  session: InternalTerminalSession,
  execCmd: string,
  displayCmd: string,
  actor: { id: string; name: string; source: 'web_terminal' | 'ai_agent' }
): {
  ok: boolean;
  session: TerminalSessionSummary;
  cleared?: boolean;
  immediateOutput?: string;
  exitCode?: number;
  openEditor?: { path: string; content: string; isNew: boolean };
} {
  // Spawn real interactive shell command (supports npm install, node, services, pipes, etc.)
  const startedAt = Date.now();
  const captured: string[] = [];
  session.mode = 'running';
  const cmd = displayCmd;

  // Smart project root resolution for npm install / start / run (including chained commands like `export X=1 && npm install && npm start`)
  let effectiveCwd = session.cwd;
  if (actor.source === 'ai_agent' && effectiveCwd !== TERM_HOME &&
      !safePath(getUserWorkspaceDir(actor.id), effectiveCwd)) {
    session.mode = 'idle';
    const msg = 'Select a project in your own user workspace.';
    appendLine(session, 'stderr', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
  }
  if (effectiveCwd === TERM_HOME) {
    effectiveCwd = getUserWorkspaceDir(actor.id);
    session.cwd = effectiveCwd;
    appendLine(session, 'sys', 'Using ' + formatShortCwd(effectiveCwd));
  }
  if (
    effectiveCwd !== path.join(TERM_HOME, 'users') &&
    /\bnpm\s+(install|i|ci|start|run)\b/i.test(execCmd) &&
    !/\bcd\s+/.test(execCmd) &&
    !fs.existsSync(path.join(effectiveCwd, 'package.json'))
  ) {
    const found = findNestedPackageJsonDir(effectiveCwd, 3);
    if (found && !isCoreBotPath(found)) {
      effectiveCwd = found;
      session.cwd = found;
      appendLine(session, 'sys', `[auto] Located package.json in ${formatShortCwd(found)}`);
    }
  }

  let child: ChildProcess;
  try {
    if (actor.source === 'ai_agent') {
      // A foreground test launch can steal updates from a running Telegram poller.
      const launch = /\b(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:start|dev|serve)\b|\b(?:node|tsx|ts-node|bun|python[23]?)\s+(?:--?\S+\s+)*["']?(?:[\w./-]+\/)?(?:index|main|bot|app|server)\.(?:[cm]?[jt]s|py)\b|\b(?:ba)?sh\s+["']?(?:\.\/)?(?:start|run|bot)\.sh\b|(?:^|\s)\.\/(?:start|run|bot)\.sh\b/i;
      if (/getUpdates\b/i.test(execCmd) && /api\.telegram\.org|curl|wget|fetch\s*\(|\.getUpdates\s*\(/i.test(execCmd))
        throw Error('Do not poll getUpdates to check health. Use manage_user_bot list and logs.');
      if (launch.test(execCmd) && !/^\s*node\s+(?:--check|-c)\s+[\w./-]+\s*$/.test(execCmd))
        throw Error('Use manage_user_bot list and start for bot entry points, never a second terminal launch.');
    }
    child = launchSandbox(sandboxPlan(TERM_HOME, effectiveCwd, execCmd, false));
  } catch (error) {
    session.mode = 'idle';
    const msg = (error as Error).message;
    appendLine(session, 'stderr', msg);
    return { ok: false, session: toSummary(session), immediateOutput: msg, exitCode: 1 };
  }

  session.child = child;
  session.pid = child.pid || null;
  session.lastExitCode = undefined;

  let stdoutBuf = '';
  let stderrBuf = '';

  const flushLines = (type: 'stdout' | 'stderr', chunk: Buffer, isStdout: boolean) => {
    const combined = (isStdout ? stdoutBuf : stderrBuf) + chunk.toString('utf8');
    const lines = combined.split(/\r?\n/);
    const remainder = (lines.pop() ?? '').slice(-8192);
    if (isStdout) stdoutBuf = remainder;
    else stderrBuf = remainder;
    for (const ln of lines) {
      const safe = redactSecrets(ln.slice(0,4096));
      appendLine(session, type, safe);
      if (captured.length < 300) captured.push(safe);
    }
  };

  session.flushPartial = () => {
    if (stdoutBuf) {
      const safe = redactSecrets(stdoutBuf);
      appendLine(session, 'stdout', safe);
      if (captured.length < 300) captured.push(safe);
      stdoutBuf = '';
    }
    if (stderrBuf) {
      const safe = redactSecrets(stderrBuf);
      appendLine(session, 'stderr', safe);
      if (captured.length < 300) captured.push(safe);
      stderrBuf = '';
    }
  };

  child.stdout?.on('data', (d: Buffer) => flushLines('stdout', d, true));
  child.stderr?.on('data', (d: Buffer) => flushLines('stderr', d, false));

  child.on('error', (err) => {
    appendLine(session, 'stderr', `spawn error: ${err.message}`);
    if (session.child === child) {
      session.child = null;
      session.pid = null;
      session.mode = 'idle';
      session.lastExitCode = 1;
      session.flushPartial = undefined;
    }
  });

  child.on('close', (code, signal) => {
    if (stdoutBuf) {
      const safe = redactSecrets(stdoutBuf);
      appendLine(session, 'stdout', safe);
      if (captured.length < 300) captured.push(safe);
      stdoutBuf = '';
    }
    if (stderrBuf) {
      const safe = redactSecrets(stderrBuf);
      appendLine(session, 'stderr', safe);
      if (captured.length < 300) captured.push(safe);
      stderrBuf = '';
    }
    const exitCode = code ?? (signal ? 130 : 0);
    if (signal) {
      appendLine(session, 'sys', `[process terminated: ${signal}]`);
    } else if (exitCode !== 0) {
      appendLine(session, 'sys', `[exit ${exitCode}]`);
    } else {
      appendLine(session, 'sys', '[exit 0]');
    }
    if (session.child === child) {
      session.child = null;
      session.pid = null;
      session.mode = 'idle';
      session.lastExitCode = exitCode;
      session.flushPartial = undefined;
    }

    const durationMs = Date.now() - startedAt;
    saveHistoryRecord({
      command: cmd,
      output: captured.join('\n'),
      exitCode,
      source: actor.source,
      actorId: actor.id,
      actorName: actor.name,
      durationMs
    });
    logActivityEvent({
      actorRole: actor.source === 'ai_agent' ? 'ai' : 'admin',
      actorId: actor.id,
      actorName: actor.name,
      actionType: 'terminal_command',
      targetType: 'terminal',
      targetId: displayCmd.split(/\s+/)[0].toLowerCase(),
      details: `Executed "${cmd.slice(0, 120)}" in ${session.id} (exit ${exitCode})`
    });
  });

  return { ok: true, session: toSummary(session), exitCode: 0 };
}

// Synchronous/awaited wrapper for /ai Admin Agent & legacy /api/terminal/exec
const agentSessions = new Map<string, string>();

export async function runTerminalCommandSafe(
  rawCommand: string,
  actor: { id: string; name: string; source: 'web_terminal' | 'ai_agent' },
  sessionId?: string,
  stopWaiting?: () => boolean
): Promise<TerminalExecResult> {
  const startedAt = Date.now();
  const cmd = String(rawCommand || '').trim();
  if (actor.source === 'ai_agent') {
    const ownId = agentSessions.get(actor.id);
    if (!ownId || !sessions.has(ownId)) {
      agentSessions.set(actor.id, createTerminalSession('AI ' + actor.id).id);
    }
    sessionId = agentSessions.get(actor.id);
  }
  const session = getOrCreateSession(sessionId);

  if (!cmd) {
    return {
      ok: false,
      sessionId: session.id,
      command: cmd,
      output: 'Empty command.',
      stdout: '',
      stderr: 'Empty command.',
      cwd: formatShortCwd(session.cwd),
      exitCode: 1,
      durationMs: 0,
      source: actor.source,
      mode: session.mode
    };
  }

  // If AI invokes `tlog`, return a snapshot of recent live server logs instead of hanging forever
  if (actor.source === 'ai_agent' && cmd.toLowerCase().split(/\s+/)[0] === 'tlog') {
    const out = getRecentServerLogs(50).join('\n') || '(no recent server logs)';
    return {
      ok: true,
      sessionId: session.id,
      command: cmd,
      output: out,
      stdout: out,
      stderr: '',
      cwd: formatShortCwd(session.cwd),
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      source: actor.source,
      mode: session.mode
    };
  }

  if (actor.source === 'ai_agent') {
    pushServerLog('info', [`[AI -> Terminal ${session.id}] $ ${redactSecrets(cmd)}`]);
  }

  const startSeq = session.nextSeq;
  let shellCmd = cmd;
  if (actor.source === 'ai_agent' && session.mode === 'idle') {
    const base = getUserWorkspaceDir(actor.id);
    const selected = getRememberedUserWorkspaceProject(actor.id);
    if (session.cwd === TERM_HOME || !safePath(base, session.cwd) || !fs.existsSync(session.cwd)) {
      session.cwd = workspacePath(actor.id, base, selected) || base;
    }
    // Resolve a leading workspace cd before binding the directory to /project.
    const change = cmd.match(/^cd(?:\s+("[^"]+"|'[^']+'|[^;&|\s]+))?\s*(?:&&\s*([\s\S]+))?$/);
    if (change) {
      const dir = workspacePath(actor.id, session.cwd, change[1] || '~');
      if (!dir || !change[2]) {
        const msg = dir ? formatShortCwd(dir) : 'Directory not found in your workspace. Current folder: ' + formatShortCwd(session.cwd);
        if (dir) session.cwd = dir;
        appendLine(session, 'cmd', redactSecrets(cmd));
        appendLine(session, dir ? 'stdout' : 'stderr', msg);
        return {ok: !!dir, command: redactSecrets(cmd), sessionId: session.id, mode: session.mode, source: actor.source,
          cwd: formatShortCwd(session.cwd), output: msg, stdout: dir ? msg : '', stderr: dir ? '' : msg,
          exitCode: dir ? 0 : 1, durationMs: Date.now() - startedAt};
      }
      session.cwd = dir;
      shellCmd = change[2];
    }
  }
  const started = startCommandInSession(session.id, shellCmd, actor);
  const cwdAfter = formatShortCwd(session.cwd);

  if (started.cleared) {
    return {
      ok: true,
      sessionId: session.id,
      command: cmd,
      output: '(terminal cleared)',
      stdout: '',
      stderr: '',
      cwd: cwdAfter,
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      source: actor.source,
      mode: 'idle',
      cleared: true
    };
  }

  if (started.immediateOutput !== undefined || started.session.mode !== 'running') {
    const exitCode = Number(started.exitCode ?? (started.ok ? 0 : 1));
    const safeRaw = redactSecrets(started.immediateOutput || '').slice(0, MAX_AI_OUTPUT_CHARS);
    const stdout = started.ok ? safeRaw : '';
    const stderr = started.ok ? '' : safeRaw;
    const output = safeRaw || (started.ok ? '(completed with no output)' : `(command failed with exit code ${exitCode})`);
    if (actor.source === 'ai_agent') {
      pushServerLog(started.ok ? 'info' : 'warn', [
        `[AI <- Terminal ${session.id}] (exit=${exitCode}, cwd=${cwdAfter})\n${output.slice(0, 1200)}`
      ]);
    }
    return {
      ok: started.ok,
      sessionId: session.id,
      command: cmd,
      output,
      stdout,
      stderr,
      cwd: cwdAfter,
      exitCode,
      durationMs: Date.now() - startedAt,
      source: actor.source,
      mode: started.session.mode
    };
  }

  // Foreground scripts (including node/python) must return their real exit status.
  // Only manage_user_bot owns persistent processes.
  const child = session.child;
  const isAgent = actor.source === 'ai_agent';
  const maxWait = /\b(install|update|upgrade)\b/.test(cmd) ? 45000 : AI_EXEC_TIMEOUT_MS;
  let lastSeq = session.nextSeq;
  let lastOutputAt = Date.now();
  let interrupted = '';
  while (child && session.child === child) {
    if (lastSeq !== session.nextSeq) {
      lastSeq = session.nextSeq;
      lastOutputAt = Date.now();
    }
    if (!isAgent && Date.now() - startedAt >= maxWait) break;
    if (isAgent && (stopWaiting?.() || Date.now() - lastOutputAt >= 300000)) {
      interrupted = stopWaiting?.() ? 'Command cancelled' : 'No output for 5 minutes. Use manage_user_bot for services.';
      await removeSandbox(child);
      if (session.child === child) killChildTree(child, 'SIGKILL');
      appendLine(session, 'stderr', interrupted);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  // Flush any partial stdout/stderr lines lacking a trailing newline
  try {
    session.flushPartial?.();
  } catch {
    // Ignore
  }

  const newLines = session.lines.filter((l) => l.seq > startSeq && l.type !== 'cmd');
  const collect = (lines: typeof newLines) => redactSecrets(lines.map(l => l.text).join('\n')).slice(-MAX_AI_OUTPUT_CHARS);
  const stdoutText = collect(newLines.filter(l => l.type === 'stdout' || l.type === 'log'));
  const stderrText = collect(newLines.filter(l => l.type === 'stderr'));
  const combinedText = collect(newLines);
  const finalCwd = formatShortCwd(session.cwd);
  if (session.mode === 'running' && !interrupted) {
    return { ok:false, sessionId:session.id, command:cmd, output:combinedText || 'Still running',
      stdout:stdoutText, stderr:stderrText, cwd:finalCwd, exitCode:null, durationMs:Date.now()-startedAt,
      source:actor.source, mode:session.mode, stillRunning:true, timedOut:true, pid:session.pid };
  }
  const exitCode = interrupted ? 124 : Number(session.lastExitCode ?? 1);
  const ok = exitCode === 0;
  const finalOut = combinedText || (ok ? '(completed with no output)' : `(command failed with exit code ${exitCode})`);

  if (actor.source === 'ai_agent') {
    pushServerLog(ok ? 'info' : 'warn', [
      `[AI <- Terminal ${session.id}] (exit=${exitCode}, cwd=${finalCwd})\n${finalOut.slice(0, 1200)}`
    ]);
  }

  return {
    ok,
    sessionId: session.id,
    command: cmd,
    output: finalOut,
    stdout: stdoutText,
    stderr: stderrText,
    cwd: finalCwd,
    exitCode,
    durationMs: Date.now() - startedAt,
    source: actor.source,
    mode: session.mode
  };
}

// ================= Per-User Isolated Workspaces & Managed User Bots =================
function sanitizeSegment(raw: string | number | undefined, fallback: string): string {
  const s = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return !s || s === '.' || s === '..' ? fallback : s;
}

let userWorkspacesTableReady = false;
function ensureUserWorkspacesTable(): void {
  if (userWorkspacesTableReady) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_workspaces (
        user_id TEXT PRIMARY KEY,
        project_folder TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )
    `);
    userWorkspacesTableReady = true;
  } catch {
    // Ignore transient DB init errors
  }
}

export function rememberUserWorkspaceProject(userId: string | number, projectFolder: string): void {
  try {
    ensureUserWorkspacesTable();
    const safeUid = sanitizeSegment(userId, '');
    if (!safeUid) return;
    const clean = String(projectFolder || '').trim().replace(/^~(?=\/|$)/, '').replace(/^\/+/, '');
    const id = agentSessions.get(safeUid);
    const terminal = id && sessions.get(id);
    if (terminal && terminal.mode === 'idle') {
      const base = getUserWorkspaceDir(safeUid);
      terminal.cwd = workspacePath(safeUid, base, clean) || base;
    }
    db.prepare(`
      INSERT INTO user_workspaces (user_id, project_folder, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        project_folder = excluded.project_folder,
        updated_at = excluded.updated_at
    `).run(safeUid, clean, new Date().toISOString());
  } catch {
    // Ignore
  }
}

export function getRememberedUserWorkspaceProject(userId: string | number): string {
  try {
    ensureUserWorkspacesTable();
    const safeUid = sanitizeSegment(userId, '');
    if (!safeUid) return '';
    const row = db
      .prepare('SELECT project_folder FROM user_workspaces WHERE user_id = ?')
      .get(safeUid) as { project_folder?: string } | undefined;
    const rel = String(row?.project_folder || '').trim();
    if (!rel) return '';
    const base = getUserWorkspaceDir(safeUid);
    const resolved = path.resolve(base, rel.replace(/^\/+/, ''));
    if ((resolved === base || resolved.startsWith(base + path.sep)) && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      if (!safePath(base, resolved)) return '';
      return path.relative(base, projectRoot(resolved));
    }
  } catch {
    // Ignore
  }
  return '';
}

export function getUserWorkspaceDir(userId: string | number): string {
  const safeUid = sanitizeSegment(userId, 'shared');
  const dir = path.join(getTerminalHomeDir(), 'users', safeUid);
  if (!safePath(TERM_HOME, dir)) throw new Error('Invalid user workspace');
  fs.mkdirSync(dir, { recursive: true });
  return path.resolve(dir);
}

function resolveIsolatedProjectDir(opts: {
  remember?: boolean;
  targetUserId?: string | number;
  projectFolder?: string;
}): { ok: boolean; dir?: string; relPath?: string; error?: string } {
  const home = getTerminalHomeDir();
  const homePrefix = home.endsWith(path.sep) ? home : home + path.sep;
  let base = home;
  if (opts.targetUserId) {
    base = getUserWorkspaceDir(opts.targetUserId);
  }
  let dir = base;
  const requestedFolder = String(opts.projectFolder || '').trim() ||
    (opts.targetUserId ? getRememberedUserWorkspaceProject(opts.targetUserId) : '');
  if (requestedFolder) {
    const prefix = '~/' + path.relative(home, base) + '/';
    if (requestedFolder.startsWith('~/users/') && !requestedFolder.startsWith(prefix)) return {ok:false,error:'Outside user workspace'};
    const clean = requestedFolder.startsWith(prefix) ? requestedFolder.slice(prefix.length) : requestedFolder.replace(/^~(?=\/|$)/, '');
    const resolved = path.resolve(base, clean.replace(/^\/+/, ''));
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      return { ok: false, error: 'Project folder must stay inside the user workspace.' };
    }
    if (!safePath(base, resolved)) return {ok:false,error:'Invalid project path'};
    dir = resolved;
    if (!fs.statSync(dir, {throwIfNoEntry:false})?.isDirectory()) {
      return {ok:false, error:'Project directory does not exist. List the workspace to find the actual path.'};
    }
    if (opts.remember !== false && opts.targetUserId && opts.projectFolder && String(opts.projectFolder).trim() && fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const rel = path.relative(base, resolved).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) {
        rememberUserWorkspaceProject(opts.targetUserId, rel);
      }
    }
  }
  if (dir !== home && !dir.startsWith(homePrefix)) {
    return { ok: false, error: 'Workspace path must stay inside HOME (~).' };
  }
  if (!safePath(home, dir) || isCoreBotPath(dir)) {
    return { ok: false, error: 'Protected: cannot access main bot core source files.' };
  }
  return { ok: true, dir, relPath: path.relative(home, dir) || '.' };
}

// Only infer a repository alias for inspection. Edits require a resolved path.
function inspectFolder(owner: string, requested: string) {
  const base = getUserWorkspaceDir(owner);
  const prefix = '~/users/' + owner + '/';
  const name = requested.startsWith(prefix) ? requested.slice(prefix.length) : requested;
  if (!/^[a-z0-9_.-]+$/i.test(name) || name === '.' || name === '..') return requested;
  const exact = path.join(base, name);
  const normalize = (value: string) => value.toLowerCase().replace(/-(main|master)$/, '');
  if (safePath(base,exact) && fs.statSync(exact,{throwIfNoEntry:false})?.isDirectory() &&
      fs.readdirSync(exact).length) return path.relative(base,projectRoot(exact));
  const matches = fs.readdirSync(base,{withFileTypes:true}).filter(e =>
    e.isDirectory() && !e.name.startsWith('.') && normalize(e.name) === normalize(name) &&
    fs.readdirSync(path.join(base,e.name)).length);
  return matches.length === 1 ? path.relative(base,projectRoot(path.join(base,matches[0].name))) : requested;
}

export function manageIsolatedProjectFile(opts: {
  action: 'list' | 'read' | 'write' | 'patch';
  targetUserId?: string | number;
  projectFolder?: string;
  filePath?: string;
  content?: string;
  oldText?: string;
  offset?: number;
  search?: string;
  actor: { id: string; name: string };
}) {
  const owner = sanitizeSegment(opts.targetUserId || opts.actor.id,'shared');
  const base = getUserWorkspaceDir(owner);
  const requested = opts.projectFolder?.trim() || '';
  const editing = opts.action === 'patch' || opts.action === 'write';
  const folder = editing ? requested : inspectFolder(owner,requested);
  const checkDir = resolveIsolatedProjectDir({targetUserId:owner, projectFolder:folder});
  if (!checkDir.ok || !checkDir.dir) {
    const projects = fs.readdirSync(base,{withFileTypes:true})
      .filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).slice(0,20);
    return {ok:false, error:checkDir.error, projects, selected:getRememberedUserWorkspaceProject(owner)};
  }
  const baseDir = checkDir.dir;
  const projectFolder = path.relative(base,baseDir) || '.';
  const offset = Number.isSafeInteger(opts.offset) && opts.offset! > 0 ? opts.offset! : 0;
  if (opts.action === 'list') {
    const files: string[] = [];
    const dirs = [baseDir];
    const skip = new Set(['node_modules','.git','__pycache__','.uploads','.npm','.cache','.venv','.python','.node_video_bot_deps']);
    let seen = 0;
    let truncated = false;
    // Visit source files before descending into subfolders or package caches.
    for (const dir of dirs) {
      const entries = fs.readdirSync(dir, {withFileTypes:true});
      for (const ent of entries) {
        if (skip.has(ent.name) || ent.isSymbolicLink()) continue;
        const full = path.join(dir,ent.name);
        if (ent.isDirectory()) dirs.push(full);
        if (seen++ < offset) continue;
        if (files.length >= 20) { truncated = true; break; }
        files.push(path.relative(baseDir,full) + (ent.isDirectory() ? '/' : ''));
      }
      if (truncated) break;
    }
    return {ok:true,projectFolder,base:'~/' + checkDir.relPath,files,empty:seen===0,
      nextOffset:truncated ? seen-1 : null};
  }
  const file = String(opts.filePath || '').trim();
  if (!file) return {ok:false,error:'filePath is required.'};
  const prefix = '~/' + checkDir.relPath + '/';
  const relative = file.startsWith(prefix) ? file.slice(prefix.length) : file.replace(/^\/project\//,'');
  const target = path.resolve(baseDir,relative);
  if (!safePath(TERM_HOME,target) || !target.startsWith(baseDir+path.sep) || isCoreBotPath(target) ||
      relative.startsWith('~/') || /(^|\/)\.env(?:\.|$)/.test(target)) {
    return {ok:false,error:'Use a project-relative source path. Secret files and outside paths are protected.'};
  }
  const displayRel = path.relative(TERM_HOME,target);
  const stat = fs.statSync(target,{throwIfNoEntry:false});
  if (stat && !stat.isFile()) return {ok:false,error:'Expected a regular file.'};
  if (stat && stat.size > 4*1024*1024) return {ok:false,error:'Source exceeds 4 MiB. Use a scoped terminal command.'};
  if (!stat && opts.action !== 'write') return {ok:false,error:'File not found: ~/'+displayRel,projectFolder};
  const original = stat ? fs.readFileSync(target,'utf8') : '';
  if (original.includes('\0') || original.includes('\uFFFD')) return {ok:false,error:'Expected a UTF-8 source file.'};
  if (opts.action === 'read') {
    const source = redactSecrets(original);
    const match = opts.search ? source.indexOf(opts.search,offset) : offset;
    if (match < 0) return {ok:false,error:'Text not found in file',projectFolder,bytes:stat!.size};
    const start = opts.search ? Math.max(0,match-180) : offset;
    const content = source.slice(start,start+1100);
    const end = start+content.length;
    return {ok:true,projectFolder,path:'~/'+displayRel,bytes:stat!.size,empty:stat!.size===0,
      offset:start, nextOffset:end<source.length ? end : null,content};
  }
  if (typeof opts.content !== 'string' || /\[REDACTED(?:_BOT_TOKEN)?\]/.test(opts.content))
    return {ok:false,error:'Provide literal replacement content without redaction markers.'};
  let nextContent = opts.content;
  if (opts.action === 'patch') {
    const old = opts.oldText;
    if (!old || !original.includes(old) || original.indexOf(old) !== original.lastIndexOf(old))
      return {ok:false,error:'oldText must match exactly once. Read fresh surrounding lines before patching.'};
    nextContent = original.replace(old,()=>opts.content!);
  } else if (stat && original.length) {
    return {ok:false,error:'Existing source file. Use patch with unique oldText to preserve the rest.'};
  }
  const bytes = Buffer.byteLength(nextContent,'utf8');
  if (bytes > 4*1024*1024) return {ok:false,error:'File would exceed 4 MiB.'};
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const tmp = target+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(tmp,nextContent,{flag:'wx',mode:stat ? stat.mode & 0o777 : 0o600});
  try { fs.renameSync(tmp,target); } finally { fs.rmSync(tmp,{force:true}); }
  logActivityEvent({
    actorRole: 'ai',
    actorId: opts.actor.id,
    actorName: opts.actor.name,
    actionType: 'terminal_command',
    targetType: 'user_project_file',
    targetId: `~/${displayRel}`,
    details: `AI updated isolated project file (${bytes} bytes)`
  });
  return { ok: true, projectFolder, path: `~/${displayRel}`, bytes };
}

interface ManagedBotProcess {
  encryptedLaunch: string;
  identities: string[];
  owner: string;
  projectKey: string;
  cwd: string;
  command: string;
  pid: number | null;
  child: ChildProcess | null;
  status: 'running' | 'stopped' | 'crashed';
  exitCode: number | null;
  startedAt: string;
  logs: string[];
}

const managedBotProcesses = new Map<string, ManagedBotProcess>();
const MAX_MANAGED_LOGS = 100;

function alive(proc: ManagedBotProcess) {
  if (proc.status !== 'running' || !proc.pid || !proc.child ||
      proc.child.exitCode !== null || proc.child.signalCode !== null) return false;
  try { process.kill(proc.pid, 0); return true; } catch { return false; }
}

// Keep only fingerprints in memory. Never return credentials in process listings.
function botIdentities(env: NodeJS.ProcessEnv) {
  return [...new Set(['BOT_TOKEN','TELEGRAM_BOT_TOKEN','TOKEN']
    .map(k => env[k]?.trim()).filter((v): v is string => !!v)
    .map(token => createHash('sha256').update(token).digest('hex')))];
}

export function runningTokenOwner(owner: string, token: string) {
  const [id] = botIdentities({BOT_TOKEN:token});
  for (const proc of managedBotProcesses.values()) {
    if (proc.status === 'running' && proc.identities.includes(id))
      return proc.owner === owner && alive(proc) ? 'own' : 'busy';
  }
  return null;
}

function currentRun(proc: ManagedBotProcess, acquiredSlot?: string) {
  const slot = proc.owner + ':' + proc.projectKey;
  if (!alive(proc) || (slot !== acquiredSlot && changingProjects.has(slot))) {
    return {ok:false, error:'Bot is starting or stopping. Check status shortly; do not start another copy.'};
  }
  return {ok:true, alreadyRunning:true, status:'running', projectKey:proc.projectKey,
    pid:proc.pid, cwd:formatShortCwd(proc.cwd), command:redactSecrets(proc.command),
    logs:proc.logs.slice(-8)};
}

function pushManagedLog(proc: ManagedBotProcess, line: string): void {
  const safe = redactSecrets(String(line || '').slice(0,4096).trimEnd());
  if (!safe) return;
  const ts = new Date().toISOString().slice(11, 19);
  proc.logs.push(`[${ts}] ${safe}`);
  if (proc.logs.length > MAX_MANAGED_LOGS) {
    proc.logs.splice(0, proc.logs.length - MAX_MANAGED_LOGS);
  }
}

export function listManagedBotProcesses(owner?: string): Array<{
  projectKey: string;
  cwd: string;
  command: string;
  pid: number | null;
  status: 'running' | 'stopped' | 'crashed';
  exitCode: number | null;
  startedAt: string;
}> {
  return Array.from(managedBotProcesses.values()).filter(p => !owner || p.owner === owner).map((p) => ({
    projectKey: p.projectKey,
    cwd: formatShortCwd(p.cwd),
    command: redactSecrets(p.command),
    pid: p.pid,
    status: p.status === 'running' && !alive(p) ? 'crashed' : p.status,
    exitCode: p.exitCode,
    startedAt: p.startedAt
  }));
}

async function stopManagedBotInternal(proc: ManagedBotProcess, alreadyRemoved = false): Promise<void> {
  if (!proc.child || proc.status !== 'running') {
    proc.child = null;
    proc.pid = null;
    proc.status = 'stopped';
    return;
  }
  const child = proc.child;
  if (!workerEnabled() || !alreadyRemoved) await removeSandbox(child);
  await new Promise<void>((resolve) => {
    const start = Date.now();
    const t = setInterval(() => {
      if (proc.child !== child || proc.status !== 'running' || Date.now() - start > 1500) {
        clearInterval(t);
        if (proc.child === child && proc.status === 'running') {
          if (workerEnabled() && alreadyRemoved) child.kill('SIGKILL');
          else killChildTree(child, 'SIGKILL');
        }
        resolve();
      }
    }, 100);
  });
  proc.child = null;
  proc.pid = null;
  proc.status = 'stopped';
}

const changingProjects = new Set<string>();

let supervisorClosing = false;
export function prepareManagedBotShutdown() {
  supervisorClosing = true;
}

function ensureManagedRuns() {
  db.exec(`CREATE TABLE IF NOT EXISTS managed_bot_runs (
    slot TEXT PRIMARY KEY, launch TEXT NOT NULL
  )`);
}

function forgetManagedRun(slot: string) {
  return db.prepare('DELETE FROM managed_bot_runs WHERE slot = ?').run(slot).changes;
}

// Restore only verified launches, never infer a command from arbitrary project files.
export async function restoreManagedBots(explicit = false) {
  if (workerEnabled() && !explicit) {
    // A main-bot restart must not wake a sleeping machine.
    try { await workerAction('online'); } catch { return; }
  }
  ensureManagedRuns();
  const rows = db.prepare('SELECT slot, launch FROM managed_bot_runs').all();
  const failures:string[] = [];
  await Promise.all(rows.map(async ({slot, launch}) => {
    try {
      const {owner, key, folder, command, extraEnv} = JSON.parse(decryptAiApiKey(launch) || 'null');
      if (slot !== owner + ':' + key || sanitizeSegment(owner, '') !== owner ||
          sanitizeSegment(key, '') !== key || !owner || !key || !folder || !command) throw Error();
      if (workerEnabled()) {
        const home = getUserWorkspaceDir(owner);
        const local = path.resolve(home,folder);
        if (!safePath(home,local)) throw Error('Invalid saved project');
        const relative = path.relative(TERM_HOME,local);
        const previous = managedBotProcesses.get(slot);
        if (explicit && previous?.status === 'running' && !changingProjects.has(slot)) {
          const state = await workerAction('check','dark-bot-'+createHash('sha256').update(relative).digest('hex').slice(0,24));
          if (state !== 'running' || !alive(previous)) {
            previous.status = 'stopped';
            if (previous.child) killChildTree(previous.child,'SIGTERM');
            previous.child = null;
          }
        }
        if (!fs.existsSync(local) || !fs.readdirSync(local).length) {
          fs.mkdirSync(local,{recursive:true});
          await workerAction('recover',relative,local);
        }
      }
      for (const delay of [0, 2000, 5000, 10000]) {
        if (delay) await new Promise(r => setTimeout(r, delay));
        if (supervisorClosing || changingProjects.has(slot) ||
            managedBotProcesses.get(slot)?.status === 'running' ||
            db.prepare('SELECT launch FROM managed_bot_runs WHERE slot = ?').get(slot)?.launch !== launch) return;
        const result = await manageUserBotProcess({
          action: 'start', targetUserId: owner, projectKey: key, projectFolder: folder,
          command, extraEnv, actor: {id: owner, name: 'Bot recovery'}
        }, true);
        if (result.ok) {
          console.info('[USER BOT] Restored', slot);
          return;
        }
        // The previous container may still be releasing its name, or Docker may be booting.
        if (result.exitCode !== 125 && !/capacity reached/i.test(result.error || '')) break;
      }
    } catch {
      // Do not expose commands or credentials in the main bot log.
    }
    failures.push(slot);
    console.warn('[USER BOT] Restore failed', slot, '- check project logs and Docker');
  }));
  return {total:rows.length, failed:failures.length};
}

let waking:Promise<string>|undefined;
export function resumeUserWorker() {
  if (!waking) waking = (async () => {
    await workerAction('wake');
    const result = await restoreManagedBots(true);
    return 'InstaBox worker চালু আছে। সংরক্ষিত বট ' + (result?.total || 0) + 'টি। চালু করতে সমস্যা হয়েছে ' + (result?.failed || 0) + 'টির।';
  })().finally(()=>{waking=undefined;});
  return waking;
}

export async function manageUserBotProcess(opts: {
  action: 'list' | 'start' | 'restart' | 'stop' | 'logs';
  projectKey?: string;
  targetUserId?: string | number;
  projectFolder?: string;
  command?: string;
  extraEnv?: Record<string, string>;
  actor: { id: string; name: string };
}, restoring = false): Promise<{
  ok: boolean;
  error?: string;
  projectKey?: string;
  status?: string;
  pid?: number | null;
  command?: string;
  cwd?: string;
  logs?: string[];
  exitCode?: number | null;
  alreadyRunning?: boolean;
  processes?: ReturnType<typeof listManagedBotProcesses>;
}> {
  const owner = sanitizeSegment(opts.targetUserId || opts.actor.id, 'shared');
  if (opts.action === 'list') {
    return { ok: true, processes: listManagedBotProcesses(owner) };
  }

  const folder = opts.projectFolder || getRememberedUserWorkspaceProject(owner);
  const key = sanitizeSegment(
    opts.projectKey || `${owner}_${folder || 'bot'}`,
    'user_bot'
  );
  const slot = owner + ':' + key;
  const existing = managedBotProcesses.get(slot) || null;

  if (opts.action === 'logs') {
    if (!existing) return { ok: false, error: `No managed process found for "${key}".` };
    return { ok: true, projectKey: key, status: existing.status === 'running' && !alive(existing) ? 'crashed' : existing.status, pid: existing.pid, exitCode: existing.exitCode,
      cwd: formatShortCwd(existing.cwd), logs: existing.logs.slice(-60) };
  }

  if (opts.action === 'start' && existing?.status === 'running' && !opts.projectFolder)
    return currentRun(existing);
  if (changingProjects.has(slot)) return { ok: false, error: 'Project is already starting or stopping.' };
  changingProjects.add(slot);
  try {
    ensureManagedRuns();
    if (opts.action === 'stop') {
      if (workerEnabled()) {
        const row = db.prepare('SELECT launch FROM managed_bot_runs WHERE slot = ?').get(slot);
        if (row || existing) {
          const saved = row && JSON.parse(decryptAiApiKey(row.launch) || 'null');
          if (row && (saved?.owner !== owner || saved?.key !== key)) return {ok:false,error:'Invalid saved launch'};
          const rel = existing ? path.relative(TERM_HOME,existing.cwd) : path.join('users',owner,saved.folder);
          try { await workerAction('remove','dark-bot-'+createHash('sha256').update(rel).digest('hex').slice(0,24)); }
          catch (e) { return {ok:false,error:(e as Error).message}; }
        }
      }
      const removed = forgetManagedRun(slot);
      if (!existing && removed) return { ok: true, projectKey: key, status: 'stopped', pid: null };
      if (!existing) return { ok: false, error: `No managed process found for "${key}".` };
      await stopManagedBotInternal(existing,workerEnabled());
      pushManagedLog(existing, '[Process stopped cleanly]');
      logActivityEvent({
        actorRole: 'ai',
        actorId: opts.actor.id,
        actorName: opts.actor.name,
        actionType: 'terminal_command',
        targetType: 'user_bot_process',
        targetId: key,
        details: 'Stopped managed user bot process'
      });
      return { ok: true, projectKey: key, status: existing.status, pid: null };
    }

    // Start or Restart
    let targetCwd = existing?.cwd || '';
    if (!existing || opts.projectFolder) {
      const dirCheck = resolveIsolatedProjectDir({
        targetUserId: owner,
        projectFolder: opts.projectFolder,
        remember: !restoring
      });
      if (!dirCheck.ok || !dirCheck.dir) {
        return { ok: false, error: dirCheck.error || 'Invalid project directory' };
      }
      targetCwd = dirCheck.dir;
    }
    if (!restoring && targetCwd && targetCwd !== getUserWorkspaceDir(owner) && fs.statSync(targetCwd, {throwIfNoEntry:false})?.isDirectory()) {
      targetCwd = projectRoot(targetCwd);
    }
    const runCmd = String(opts.command || existing?.command || '').trim();
    if (!targetCwd || !fs.existsSync(targetCwd)) {
      return { ok: false, error: `Project folder not found for "${key}".` };
    }
    const findProject = () => [...managedBotProcesses.values()].find(p =>
      p.owner === owner && p.cwd === targetCwd && p.status === 'running');
    if (existing?.status === 'running' && existing.cwd !== targetCwd)
      return {ok:false,error:'Project key belongs to another running folder. List bots first.'};
    const active = findProject();
    if (active && opts.action === 'start') return currentRun(active, slot);
    if (!runCmd) {
      return { ok: false, error: 'Please specify the command to run this bot (e.g. "node index.js" or "python3 bot.py").' };
    }
    if (triesToModifyCoreBotFiles(runCmd, targetCwd)) {
      return { ok: false, error: 'Protected: command cannot modify main bot core source files.' };
    }

    if (!restoring && /\bnpm\s+(install|i|ci|start|run)\b/i.test(runCmd) && !fs.existsSync(path.join(targetCwd, 'package.json'))) {
      const nested = findNestedPackageJsonDir(targetCwd, 3);
      if (nested) {
        targetCwd = nested;
      }
    }

    // A manual stop removes auto-recovery. Reuse the encrypted launch environment
    // only for the same owner's unchanged managed command and folder.
    let extraEnv = opts.extraEnv;
    let plan: ReturnType<typeof sandboxPlan>;
    try {
      if (!extraEnv && existing && !opts.command && !opts.projectFolder && existing.cwd === targetCwd) {
        const saved = JSON.parse(decryptAiApiKey(existing.encryptedLaunch) || 'null');
        if (saved?.owner === owner && saved.key === key && saved.command === runCmd) extraEnv = saved.extraEnv;
      }
      plan = sandboxPlan(TERM_HOME, targetCwd, runCmd, true, extraEnv);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    const identities = botIdentities(plan.env);
    const conflict = () => [...managedBotProcesses.values()].some(p => p !== existing &&
      p.status === 'running' && p.identities.some(id => identities.includes(id)));
    const duplicate = {ok:false, error:'This bot token is already active. Do not start a second polling process.'};
    const sameFolder = findProject();
    if (sameFolder && opts.action === 'start') return currentRun(sameFolder, slot);
    if (sameFolder && sameFolder !== existing)
      return {ok:false, error:'Project already running. Use its existing key for an explicit restart.'};
    if (conflict()) return duplicate;
    const folderPath = path.relative(getUserWorkspaceDir(owner), targetCwd) || '.';
    const launch = encryptAiApiKey(JSON.stringify({
      owner, key, folder: folderPath, command: runCmd, extraEnv
    }));
    if (!decryptAiApiKey(launch)) return {ok:false, error:'Cannot persist bot launch settings.'};
    if (workerEnabled() && opts.action === 'restart') {
      try { await workerAction('remove',plan.name); }
      catch (e) { return {ok:false,error:(e as Error).message}; }
    }
    if (existing?.status === 'running') {
      if (opts.action === 'start') return currentRun(existing, slot);
      forgetManagedRun(slot);
      await stopManagedBotInternal(existing,workerEnabled());
      if (conflict() || findProject()) return duplicate;
    }
    let child: ChildProcess;
    try {
      child = launchSandbox(plan);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
    child.on('error', err => {
      proc.status = 'crashed';
      pushManagedLog(proc, 'Sandbox unavailable. Run bash setup-sandbox.sh on the VPS. ' + err.message);
    });

    const proc: ManagedBotProcess = {
      encryptedLaunch: launch,
      identities, owner,
      projectKey: key,
      cwd: targetCwd,
      command: runCmd,
      pid: child.pid || null,
      child,
      status: 'running',
      exitCode: null,
      startedAt: new Date().toISOString(),
      logs: []
    };
    pushManagedLog(proc, `[${opts.action === 'restart' ? 'Restarted' : 'Started'}] ${runCmd} (pid=${proc.pid || '?'})`);
    managedBotProcesses.set(slot, proc);

    let persisted = false;
    let ready = false;
    child.stdout?.on('data', (d: Buffer) => {
      for (const ln of d.toString('utf8').split(/\r?\n/, 100)) {
        if (ln.trim()) pushManagedLog(proc, ln);
      }
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (d.toString().includes('runner-ready')) ready = true;
      for (const ln of d.toString('utf8').split(/\r?\n/, 100)) {
        if (ln.trim()) pushManagedLog(proc, `[err] ${ln}`);
      }
    });
    child.on('close', (code) => {
      if (proc.child === child) {
        proc.child = null;
        proc.pid = null;
        proc.exitCode = code ?? null;
        if (proc.status === 'running') {
          proc.status = code === 0 ? 'stopped' : 'crashed';
        }
        if (persisted && !supervisorClosing && !workerEnabled()) {
          try {
            db.prepare('DELETE FROM managed_bot_runs WHERE slot = ? AND launch = ?').run(slot, launch);
          } catch { console.warn('[USER BOT] Failed to clear launch', slot); }
        }
        pushManagedLog(proc, `[Exited code=${code ?? 'signal'}]`);
      }
    });

    // Brief startup verification so immediate crashes/missing deps are reported clearly
    const startupChecks=workerEnabled() ? (plan.prepare ? 5000 : 1800) : 100;
    for (let i = 0; i < startupChecks && !ready && proc.status === 'running'; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    // runner-ready confirms Docker only. Allow setup scripts to finish and
    // surface later failures instead of treating an installer as a healthy bot.
    const startedWaiting = Date.now();
    while (ready && proc.status === 'running') {
      const elapsed = Date.now() - startedWaiting;
      const tail = proc.logs.slice(-20).join('\n');
      if (/bot running\b|polling started|listening on/i.test(tail) && elapsed >= 1000) break;
      const installing = /package setup|installing|updating yt-dlp|starting bot/i.test(tail);
      if (elapsed >= (installing ? 90000 : 5000)) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (!ready && proc.status === 'running') {
      if (!workerEnabled()) await removeSandbox(child);
      killChildTree(child, 'SIGTERM');
      proc.status = 'crashed';
      pushManagedLog(proc, 'Docker startup timed out');
    }

    // Verify the OS process PID is actually alive before reporting success
    let isAlive = false;
    if (proc.status === 'running' && proc.pid && proc.pid > 0) {
      try {
        process.kill(proc.pid, 0);
        isAlive = true;
      } catch {
        isAlive = false;
      }
    }
    if (!isAlive && proc.status === 'running') {
      proc.status = 'crashed';
      proc.child = null;
      proc.pid = null;
      pushManagedLog(proc, '[Process failed alive check after startup]');
    }

    if (isAlive && proc.status === 'running') {
      try {
        db.prepare('INSERT OR REPLACE INTO managed_bot_runs (slot, launch) VALUES (?, ?)').run(slot, launch);
        persisted = true;
      } catch {
        await stopManagedBotInternal(proc);
        return {ok:false, error:'Cannot save user bot for automatic recovery.'};
      }
    }

    logActivityEvent({
      actorRole: 'ai',
      actorId: opts.actor.id,
      actorName: opts.actor.name,
      actionType: 'terminal_command',
      targetType: 'user_bot_process',
      targetId: key,
      details: `${opts.action === 'restart' ? 'Restarted' : 'Started'} user bot (${redactSecrets(runCmd)}, status=${proc.status}, verified=${isAlive})`
    });

    return {
      ok: isAlive && proc.status === 'running',
      projectKey: key,
      status: proc.status,
      pid: isAlive ? proc.pid : null,
      exitCode: proc.exitCode,
      command: redactSecrets(proc.command),
      cwd: formatShortCwd(proc.cwd),
      logs: proc.logs.slice(-30),
      error: !isAlive ? `Process is not running (status=${proc.status}${proc.exitCode !== null ? `, code=${proc.exitCode}` : ''}). Check logs.` : undefined
    };
  } finally {
    changingProjects.delete(slot);
  }
}
