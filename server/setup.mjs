import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = path.join(os.homedir(), '.node_video_bot_deps');
const termux = !!process.env.TERMUX_VERSION || process.env.PREFIX?.includes('com.termux');
const color = (code, text) => process.stdout.isTTY && !process.env.NO_COLOR
  ? '\x1b[1;38;5;' + code + 'm' + text + '\x1b[0m' : text;
const info = text => console.log(color(87, '◇  ' + text));
const ok = text => console.log(color(120, '  ✓ ' + text));
function step(n, text) {
  console.log(color(213, '\n' + n + '/5  ' + text));
  console.log(color(87, '     ' + '█'.repeat(n * 4) + '░'.repeat(20 - n * 4)));
}

function run(command, args, quiet = false) {
  const env = { ...process.env };
  delete env.BOT_TOKEN;
  delete env.TELEGRAM_BOT_TOKEN;
  const result = spawnSync(command, args, {
    stdio: quiet ? 'ignore' : 'inherit', env, timeout: quiet ? 20000 : 600000
  });
  if (!quiet && result.status !== 0) throw Error(command + ' failed. Check the installation log above.');
  return result.status === 0;
}

const works = (cmd, ...args) => run(cmd, args, true);
let refreshed = false;
function systemInstall(...packages) {
  info('Installing ' + packages.join(' + '));
  const manager = termux ? 'pkg' : 'apt-get';
  const install = args => termux || process.getuid?.() === 0
    ? run(manager, args) : run('sudo', ['-n', manager, ...args]);
  if (!refreshed) install(['update', '-y']);
  refreshed = true;
  install(['install', '-y', ...packages]);
}

function installNodePackages() {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const packages = Object.keys(pkg.dependencies);
  const missing = () => packages.filter(name => !fs.existsSync(path.join('node_modules', name, 'package.json')));
  const needed = missing();
  if (needed.length) {
    info('Installing ' + needed.join(', '));
    run('npm', ['install', '--no-audit', '--no-fund', '--no-package-lock', '--include=optional']);
    if (missing().length) throw Error('Missing Node packages: ' + missing().join(', '));
  }
  for (const name of packages) ok(name);
}

function mediaTools() {
  const ready = () => works('ffmpeg', '-version') && works('ffprobe', '-version');
  if (!ready()) {
    if (termux || (process.getuid?.() === 0 && works('apt-get', '--version'))) {
      try { systemInstall('ffmpeg'); } catch (err) {
        if (termux) throw err;
        info('Trying a local FFmpeg installation');
      }
    }
    if (!ready()) {
      // Unprivileged Linux hosting. Put both binaries on PATH for yt-dlp as well.
      const tools = path.join(home, 'media');
      fs.mkdirSync(tools, { recursive: true });
      const require = createRequire(path.join(tools, 'package.json'));
      const packages = ['@ffmpeg-installer/ffmpeg', '@ffprobe-installer/ffprobe'];
      const load = () => packages.map(name => require(name).path);
      let files;
      try { files = load(); } catch {
        info('Installing local FFmpeg + FFprobe');
        run('npm', ['install', '--prefix', tools, '--include=optional', '--no-audit', '--no-fund', ...packages]);
        files = load();
      }
      process.env.PATH = [...files.map(file => path.dirname(file)), process.env.PATH].join(path.delimiter);
    }
  }
  for (const cmd of ['ffmpeg', 'ffprobe']) {
    if (!works(cmd, '-version')) throw Error(cmd + ' is not executable. Install ffmpeg and restart.');
    ok(cmd);
  }
}

function downloader() {
  const configured = process.env.YTDLP_BIN || process.env.YT_DLP_PATH;
  const usable = cmd => works(cmd, '--js-runtimes', 'node', '--version');
  if (configured) {
    if (!usable(configured)) throw Error('Check YTDLP_BIN or YT_DLP_PATH in .env');
    process.env.YTDLP_BIN = configured.includes('/') ? path.resolve(configured) : configured;
    return ok('yt-dlp · configured executable');
  }
  const python = termux ? 'python' : 'python3';
  const target = path.join(home, 'ytdlp');
  const local = path.join(target, 'bin', 'yt-dlp');
  const legacy = path.join(home, 'bin', 'yt-dlp');
  process.env.PYTHONPATH = [target, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  const ejs = () => works(python, '-c', 'import yt_dlp_ejs');
  if (usable(local) && ejs()) process.env.YTDLP_BIN = local;
  else if (usable(legacy) && ejs()) process.env.YTDLP_BIN = legacy;
  else if (usable('yt-dlp') && ejs()) process.env.YTDLP_BIN = 'yt-dlp';
  else {
    if (!works(python, '--version')) systemInstall(python);
    if (!works(python, '-m', 'pip', '--version')) systemInstall(termux ? 'python-pip' : 'python3-pip');
    info('Installing yt-dlp + yt-dlp-ejs');
    run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade',
      '--target', target, 'yt-dlp', 'yt-dlp-ejs']);
    if (!usable(local) || !ejs()) throw Error('yt-dlp or EJS verification failed');
    process.env.YTDLP_BIN = local;
  }
  ok('yt-dlp + EJS');
}

export async function loadToken(file, replace, input = process.stdin) {
  const valid = token => /^\d+:[\w-]+$/.test(token || '');
  if (!replace && valid(process.env.BOT_TOKEN?.trim())) {
    ok('BOT_TOKEN loaded');
    return;
  }
  if (!input.isTTY) throw Error('Set BOT_TOKEN in .env or the hosting environment, then restart.');
  info('Paste your @BotFather token. Input is hidden.');
  const rl = createInterface({ input, output: new Writable({ write(_chunk, _enc, done) { done(); } }), terminal: true });
  rl.on('SIGINT', () => { rl.close(); process.exit(130); });
  let token;
  try {
    do {
      process.stdout.write(color(228, '  Bot token › '));
      token = (await rl.question('')).trim();
      console.log();
      if (!valid(token)) info('Invalid token format. Try again.');
    } while (!valid(token));
  } finally { rl.close(); }
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const rest = original.replace(/^[ \t]*(?:export[ \t]+)?BOT_TOKEN[ \t]*=.*(?:\r?\n|$)/gm, '');
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, 'BOT_TOKEN=' + token + '\n' + rest, { mode: 0o600 });
  process.env.BOT_TOKEN = token;
  ok('Token saved to .env');
}

export async function setup() {
  process.chdir(root);
  console.log(color(213, '\n╔════════════════════════════╗\n║   DARK TEAM PREMIUM BOT    ║\n╚════════════════════════════╝'));
  step(1, 'Runtime');
  ok('Node.js ' + process.version);
  const file = path.resolve('.env');
  const settings = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};
  step(2, 'Post Bot · packages');
  installNodePackages();
  step(3, 'Video Downloader · media');
  mediaTools();
  step(4, 'Video Downloader · packages');
  for (const key of ['YTDLP_BIN', 'YT_DLP_PATH']) {
    if (!process.env[key] && settings[key]) process.env[key] = settings[key];
  }
  downloader();
  step(5, 'Telegram · shared token');
  if (!process.env.BOT_TOKEN && settings.BOT_TOKEN) process.env.BOT_TOKEN = settings.BOT_TOKEN;
  await loadToken(file, process.argv.includes('--token'));
  ok('Setup complete');
}
