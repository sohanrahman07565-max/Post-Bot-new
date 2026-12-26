import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

test('restore verified user bots once, preserve isolation and respect stop across restarts', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-test-'));
  process.env.HOME = home;
  process.env.DB_PATH = path.join(home, 'test.db');
  const realSpawn = cp.spawn;
  const children: cp.ChildProcess[] = [];
  const spawn = t.mock.method(cp, 'spawn', ((bin: string, args: string[], opts: cp.SpawnOptions) => {
    assert.equal(bin, 'docker');
    assert.equal(opts.env?.TOKEN, 'test-secret');
    assert.equal(args.at(-1), 'node index.js');
    const child = realSpawn('/bin/bash', ['-c', 'echo runner-ready >&2; echo "bot running"; exec cat']);
    children.push(child);
    return child;
  }) as typeof cp.spawn);
  const rm = t.mock.method(cp, 'execFile', ((bin: string, args: string[], opts: unknown, done: () => void) => {
    assert.equal(bin, 'docker');
    assert.equal(args[0], 'rm');
    children.at(-1)?.kill();
    done();
  }) as typeof cp.execFile);
  syncBuiltinESMExports();
  t.after(() => {
    children.forEach(c => c.kill());
    spawn.mock.restore();
    rm.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(home, {recursive: true, force: true});
  });
  const first = await import('../server/terminal.ts');
  const {db} = await import('../server/db.ts');
  const actor = {id: '123', name: 'test'};
  const folder = path.join(first.getUserWorkspaceDir(actor.id), 'demo');
  fs.mkdirSync(folder);
  const start = await first.manageUserBotProcess({action:'start', actor, projectFolder:'demo',
    projectKey:'demo', command:'node index.js', extraEnv:{TOKEN:'test-secret'}});
  assert.ok(start.ok, start.error);
  assert.ok(!db.prepare('SELECT launch FROM managed_bot_runs').get().launch.includes('test-secret'));
  first.prepareManagedBotShutdown();
  children[0].stdin?.end();
  await new Promise(resolve => children[0].once('close', resolve));
  // Fresh module has no process map. Only SQLite survives.
  const fresh = (suffix:string):Promise<typeof first> => import('../server/terminal.ts?' + suffix);
  const second = await fresh('second');
  await second.restoreManagedBots();
  await second.restoreManagedBots();
  assert.equal(children.length, 2);
  assert.equal(second.listManagedBotProcesses('123')[0].status, 'running');
  assert.equal(second.listManagedBotProcesses('456').length, 0);
  assert.ok((await second.manageUserBotProcess({action:'stop', actor, projectKey:'demo'})).ok);
  const third = await fresh('third');
  await third.restoreManagedBots();
  assert.equal(children.length, 2);
  assert.equal(third.listManagedBotProcesses().length, 0);
});
