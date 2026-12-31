import os from 'node:os';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

export function workerEnabled() {
  return process.env.USER_BOT_BACKEND === 'instabox';
}

function workerEnv() {
  return {PATH: '/usr/local/bin:/usr/bin:/bin:' + path.join(os.homedir(), '.local/bin'), HOME:os.homedir()};
}

export function workerAction(...args: string[]):Promise<string> {
  return new Promise((resolve,reject) => {
    execFile('python3', ['server/worker.py', ...args], {env:workerEnv(),timeout:150000}, (error,stdout,stderr) => {
      if (!error) return resolve(stdout.trim());
      const cooldown = stderr.match(/Try again in (\d+) seconds/);
      reject(Error(cooldown ? 'InstaBox cooldown. ' + cooldown[1] + ' সেকেন্ড পরে আবার চেষ্টা করুন।' : 'InstaBox worker unavailable. Check pairing and machine status.'));
    });
  });
}

const image = 'dark-team-runner:1';
const tokenKeys = ['BOT_TOKEN', 'TOKEN', 'TELEGRAM_BOT_TOKEN'];
let active = 0;
const names = new WeakMap<ChildProcess, string>();
const dockerEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/nonexistent' };

export function safePath(home: string, file: string) {
  const relative = path.relative(home, file);
  if (relative.includes('\0')) return false;
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return false;
  let current = home;
  for (const component of ['', ...relative.split(path.sep)]) {
    current = path.join(current, component);
    let stat: fs.Stats | undefined;
    try { stat = fs.lstatSync(current, { throwIfNoEntry: false }); } catch { return false; }
    if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) return false;
  }
  return true;
}

function usesNativeSQLite(home:string,cwd:string) {
  const file=path.join(cwd,'package.json');
  if(!safePath(home,file)) return false;
  try {
    const stat=fs.statSync(file);
    return stat.isFile() && stat.size<=512000 &&
      typeof JSON.parse(fs.readFileSync(file,'utf8')).dependencies?.['better-sqlite3']==='string';
  } catch {return false}
}

// Probe an in-memory database. A successful npm exit alone does not prove
// that native install scripts produced a loadable binding for this Node ABI.
export const sqlitePrepare = `set -e
export MAKEFLAGS=-j1 CFLAGS="-O0 -g0" CXXFLAGS="-O0 -g0"
if [ -f /usr/local/include/node/node.h ]; then export npm_config_nodedir=/usr/local; fi
probe() { node -e 'const db=require("better-sqlite3")(":memory:"); if(db.prepare("SELECT 1 AS ok").get().ok!==1)process.exit(1); db.close()'; }
if [ ! -f node_modules/better-sqlite3/package.json ]; then
  echo "Installing project dependencies"
  if [ -f package-lock.json ]; then npm ci; else npm install; fi
fi
if ! probe >/dev/null 2>&1; then
  echo "Rebuilding better-sqlite3 for this Node runtime"
  npm rebuild better-sqlite3 --foreground-scripts
  probe
fi
echo "SQLite binding verified"`;

export function sandboxPlan(home: string, cwd: string, command: string, managed: boolean, extra: Record<string,string> = {}) {
  const rel = path.relative(home, cwd);
  if (!rel || rel === 'users' || !safePath(home, cwd) || cwd.includes(',') || !fs.statSync(cwd).isDirectory()) {
    throw new Error('Select a dedicated project folder in ~/ first (cd users/<id>/<project>).');
  }
  const file = path.join(cwd, '.env');
  if (!safePath(home, file)) throw new Error('Unsafe project .env');
  const stat = fs.statSync(file, {throwIfNoEntry:false});
  if (stat && (!stat.isFile() || stat.size > 65536)) throw new Error('Invalid project .env');
  const content = stat ? fs.readFileSync(file, 'utf8') : '';
  for (const key of tokenKeys) {
    const secret = process.env[key]?.trim();
    if (secret && [content, command, ...Object.values(extra)].some(v => v.includes(secret))) {
      throw new Error('Main bot token cannot be used for another bot.');
    }
  }
  const config = { ...parse(content), ...extra };
  const id = createHash('sha256').update(workerEnabled() ? rel : cwd).digest('hex').slice(0,24);
  const name = managed ? 'dark-bot-' + id : 'dark-shell-' + randomUUID();
  // Each container has its own network namespace. No host ports are published.
  const port = 10000 + parseInt(id.slice(0,8),16) % 50000;
  const env: NodeJS.ProcessEnv = { ...dockerEnv };
  const sqlite=workerEnabled() && usesNativeSQLite(home,cwd);
  const building=sqlite && !managed && /(?:^|[;&|]\s*)npm\s+(?:ci|install|i|rebuild)\b/.test(command.trim());
  const memory=building?'1024m':'384m';
  const args = ['run', '--rm', '--init', '--pull=never', '--name', name,
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=96',
    '--cpus=0.5', '--memory='+memory, '--memory-swap='+memory, '--log-driver=none',
    '--mount', 'type=bind,src=' + cwd + ',dst=/project,bind-recursive=disabled',
    '-w', '/project', '-e', 'HOME=/project', '-e', 'PORT=' + port,
    '-e', 'PYTHONUSERBASE=/project/.python'];
  // pip --user and --target are mutually exclusive. Managed setup scripts
  // (including yt-dlp bootstraps) choose their own install destination.
  if (!managed && !/(?:--target|--prefix|--root|(?:^|\s)-t\s)/.test(command)) args.push('-e','PIP_USER=1');
  if(building) args.push('-e','MAKEFLAGS=-j1','-e','CFLAGS=-O0 -g0','-e','CXXFLAGS=-O0 -g0');
  args.push('-i');
  for (const key of tokenKeys) {
    if (!config[key]) continue;
    env[key] = config[key];
    args.push('-e', key);
  }
  args.push(image, '/bin/bash', '-c');
  if (managed) {
    // Docker forwards EOF when the supervisor disappears (e.g. a PM2 restart).
    // Exit the container when either the bot or the supervisor goes away.
    args.push('echo runner-ready >&2; exec 3<&0; cat <&3 >/dev/null & watcher=$!; bash -c "$1" </dev/null & bot=$!; wait -n "$watcher" "$bot"', 'runner', command);
  } else {
    args.push(command);
  }
  return { name, args, env, port, cwd, relative:rel, managed, nativeBuild:building, prepare:sqlite && managed ? sqlitePrepare : undefined };
}

export function launchSandbox(plan: ReturnType<typeof sandboxPlan>) {
  const limit = Number(process.env.MAX_SANDBOXES) || 4;
  if (active >= limit) throw new Error('Sandbox capacity reached. Stop another bot first.');
  const remote = workerEnabled();
  const child = remote
    ? spawn('python3', ['server/worker.py','run'], {detached:true, env:{...plan.env,...workerEnv()}})
    : spawn('docker', plan.args, { detached: true, env: plan.env });
  if (remote) {
    const {args,name,cwd,relative,managed,prepare} = plan;
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({args,name,cwd,relative,managed,prepare}));
  }
  active++;
  // Bound output processing in the host even for very noisy user scripts.
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', () => {
      stream.pause();
      setTimeout(() => stream.resume(), 30);
    });
  }
  names.set(child, plan.name);
  child.once('close', () => { active--; names.delete(child); });
  return child;
}

export function removeSandbox(child: ChildProcess): Promise<void> {
  const name = names.get(child);
  if (!name) return Promise.resolve();
  if (workerEnabled()) return workerAction('remove',name).then(()=>{},()=>console.warn('[worker] Removal not confirmed'));
  return new Promise(resolve => {
    execFile('docker', ['rm', '-f', name], { env: dockerEnv, timeout: 5000 }, () => resolve());
  });
}
