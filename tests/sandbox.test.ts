import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { sandboxPlan, safePath } from '../server/sandbox.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dark-test-'));
const project = path.join(home, 'users/1/bot');
const second = path.join(home, 'users/2/bot');
for (const dir of [project, second]) fs.mkdirSync(dir, {recursive:true});
test.after(() => fs.rmSync(home, {recursive:true, force:true}));
process.env.BOT_TOKEN = 'main-secret';
process.env.ADMIN_IDS = 'host-only';
fs.writeFileSync(path.join(project,'.env'), 'BOT_TOKEN=project-secret\nPORT=3000');

test('shell and managed bot receive project token and isolated resources', () => {
  for (const managed of [true,false]) {
    const { args, env, port } = sandboxPlan(home, project, 'node bot.js', managed);
    assert.equal(env.BOT_TOKEN, 'project-secret');
    assert.equal(env.ADMIN_IDS, undefined);
    assert.equal(env.DB_PATH, undefined);
    assert.ok(!args.join(' ').includes('secret'));
    assert.ok(args.includes('PORT=' + port) && port !== 3000);
    for (const flag of ['--memory=384m','--pids-limit=96','--cpus=0.5','--cap-drop=ALL','--rm']) assert.ok(args.includes(flag));
    assert.equal(args.filter(a => a === '--mount').length,1);
    assert.equal(args[args.indexOf('--mount') + 1], 'type=bind,src=' + project + ',dst=/project,bind-recursive=disabled');
    assert.ok(!args.some(a => /^(-p|--publish|--network=host)/.test(a)));
  }
});
test('stable names prevent duplicate launches and separate users', () => {
  const plan = sandboxPlan(home,project,'node bot.js',true);
  assert.equal(plan.name,sandboxPlan(home,project,'npm start',true).name);
  const other = sandboxPlan(home,second,'npm start',true);
  assert.notEqual(plan.name,other.name);
  assert.equal(other.env.BOT_TOKEN,undefined);
});
test('reject main token, global root, paths outside workspace and symlinks', () => {
  assert.throws(() => sandboxPlan(home,project,'echo main-secret',false));
  assert.throws(() => sandboxPlan(home,project,'npm start',true,{TOKEN:'main-secret'}));
  assert.throws(() => sandboxPlan(home,home,'ls',false));
  assert.throws(() => sandboxPlan(home,os.tmpdir(),'ls',false));
  const link = path.join(second,'.env');
  fs.symlinkSync(path.join(project,'.env'),link);
  assert.equal(safePath(home,link),false);
  assert.throws(() => sandboxPlan(home,second,'ls',false));
  fs.unlinkSync(link);
  fs.writeFileSync(link,'BOT_TOKEN=main-secret');
  assert.throws(() => sandboxPlan(home,second,'ls',true));
});
test('runner propagates crash and exits on supervisor EOF', async () => {
  for (const cmd of ['exit 17','read -t 5 < /dev/null || sleep 5']) {
    const { args } = sandboxPlan(home,project,cmd,true);
    const p = spawn('/bin/bash',args.slice(args.indexOf('/bin/bash')+1),{detached:true});
    const done = once(p,'exit');
    try {
      await once(p.stderr!, 'data');
      if (cmd.includes('sleep')) p.stdin.end();
      const [code] = await done;
      assert.equal(code,cmd === 'exit 17' ? 17 : 0);
    } finally {
      try {process.kill(-p.pid!, 'SIGKILL');} catch {}
    }
  }
});
test('Docker runtime smoke test', {skip:!process.env.TEST_DOCKER}, () => {
  const plan = sandboxPlan(home, project, 'test "$BOT_TOKEN" = project-secret && test -z "$ADMIN_IDS" && node -v && python -V',false);
  const result = spawnSync('docker',plan.args,{env:plan.env,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr);
});

test('managed Docker bot stays up and releases its name on stop', { skip: !process.env.TEST_DOCKER, timeout: 30000 }, async () => {
  const { launchSandbox, removeSandbox } = await import('../server/sandbox.ts');
  const plan = sandboxPlan(home, project, 'node -e "require(\'http\').createServer().listen(3000, () => console.log(\'listening\'))"', true);
  const child = launchSandbox(plan);
  const done = once(child, 'close');
  let errors = '';
  child.stderr.on('data', chunk => errors += chunk);
  try {
    const started = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }).then(([chunk]) => String(chunk)),
      done.then(() => 'exited')
    ]);
    assert.match(started, /listening/, errors);
  } finally {
    await removeSandbox(child);
    await done;
  }
  assert.notEqual(spawnSync('docker',['inspect',plan.name]).status, 0);
});

test('managed setup can use pip --target without a conflicting --user flag',()=>{
  assert.ok(!sandboxPlan(home,project,'bash start.sh',true).args.includes('PIP_USER=1'));
  assert.ok(!sandboxPlan(home,project,'pip install --target local sample',false).args.includes('PIP_USER=1'));
});

test('SQLite builds get temporary memory only on the designated worker',()=>{
  const old=process.env.USER_BOT_BACKEND;
  const dir=fs.mkdtempSync(path.join(home,'sqlite-'));
  try {
    process.env.USER_BOT_BACKEND='instabox';
    assert.ok(sandboxPlan(home,dir,'npm ci',false).args.includes('--memory=384m'));
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({dependencies:{'better-sqlite3':'^11.7.0'}}));
    for(const command of ['npm ci','npm install','npm rebuild better-sqlite3']){
      const plan=sandboxPlan(home,dir,command,false);
      assert.ok(plan.nativeBuild);
      assert.ok(plan.args.includes('--memory=1024m') && plan.args.includes('--memory-swap=1024m'));
      assert.ok(plan.args.includes('CFLAGS=-O0 -g0'));
    }
    const bot=sandboxPlan(home,dir,'npm start',true);
    assert.match(bot.prepare!,/SELECT 1/);
    assert.match(bot.prepare!,/npm rebuild better-sqlite3/);
    assert.ok(bot.args.includes('--memory=384m'));
    assert.ok(sandboxPlan(home,dir,'node --version',false).args.includes('--memory=384m'));
    delete process.env.USER_BOT_BACKEND;
    assert.ok(sandboxPlan(home,dir,'npm install',false).args.includes('--memory=384m'));
  } finally {
    if(old===undefined) delete process.env.USER_BOT_BACKEND;
    else process.env.USER_BOT_BACKEND=old;
  }
});
