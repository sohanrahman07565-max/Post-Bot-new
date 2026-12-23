import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

test('AI uses the nested project and waits for actual shell output and exit', async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'terminal-test-'));
  process.env.HOME=home;
  process.env.DB_PATH=path.join(home,'test.db');
  const {runTerminalCommandSafe,getUserWorkspaceDir,rememberUserWorkspaceProject}=await import('../server/terminal.ts');
  const root=path.join(getUserWorkspaceDir('111'),'repo','repo');
  fs.mkdirSync(root,{recursive:true});
  fs.writeFileSync(path.join(root,'package.json'),'{}');
  rememberUserWorkspaceProject('111','repo');
  const actor={id:'111',name:'test',source:'ai_agent' as const};
  const run=(cmd:string)=>runTerminalCommandSafe(cmd,actor);
  const realSpawn=cp.spawn;
  // Replace only the Docker boundary with a local fixture process.
  const mock=t.mock.method(cp,'spawn',((bin:string,args:string[])=>{
    assert.equal(bin,'docker');
    assert.ok(args.includes('type=bind,src='+root+',dst=/project,bind-recursive=disabled'));
    return realSpawn('/bin/bash',['-c',args.at(-1)!],{cwd:root});
  }) as typeof cp.spawn);
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();fs.rmSync(home,{recursive:true,force:true});});
  const first=await run('test -f package.json');
  assert.equal(first.exitCode,0);
  assert.equal(first.cwd,'~/users/111/repo/repo');
  assert.equal((await run('cd ~/users/222')).ok,false);
  const result=await run('cd "~/users/111/repo/repo" && printf hello; printf failure >&2; exit 7');
  assert.equal(result.stdout,'hello');
  assert.equal(result.stderr,'failure');
  assert.equal(result.exitCode,7);
  const delayed=await run('node -e "setTimeout(()=>{console.error(\'late failure\');process.exit(4)},4300)"');
  assert.equal(delayed.exitCode,4);
  assert.match(delayed.stderr,/late failure/);
});
