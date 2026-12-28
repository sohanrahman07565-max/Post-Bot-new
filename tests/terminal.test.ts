import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'terminal-test-'));
process.env.HOME=home;
process.env.DB_PATH=path.join(home,'test.db');
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));

test('AI uses the nested project and waits for actual shell output and exit', async t=>{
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
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();});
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
  const deleted = await run('rm -- package.json');
  assert.equal(deleted.exitCode,0);
  assert.equal(fs.existsSync(path.join(root,'package.json')),false);
});

test('resolve a GitHub ZIP alias, inspect large files and patch only the intended text', async () => {
  const {getUserWorkspaceDir, manageIsolatedProjectFile: file} = await import('../server/terminal.ts');
  const {sanitizeAndCoerceToolArgs} = await import('../server/ai.ts');
  const actor={id:'222',name:'test'};
  const base = getUserWorkspaceDir(actor.id);
  assert.equal(base,path.join(home,'bot-terminal-home','users','222'));
  const folder='Video-Downloader-bot-main/Video-Downloader-bot-main';
  const root=path.join(base,folder);
  try {
    fs.mkdirSync(root,{recursive:true});
    fs.mkdirSync(path.join(base,'Video-Downloader-bot'));
    const oldText='  console.log("old");\n';
    const content='  console.log("$&");\n';
    const text='// repeated\n'.repeat(6000)+oldText+'// end\n';
    fs.writeFileSync(path.join(root,'bot.js'),text);
    const find = file({actor,action:'list',projectFolder:'Video-Downloader-bot'});
    assert.equal(find.projectFolder,folder);
    assert.deepEqual(find.files,['bot.js']);
    const missing=file({actor,action:'list',projectFolder:'unknown'});
    assert.equal(missing.ok,false);
    assert.equal(missing.selected,folder);
    const source={actor,filePath:'bot.js',projectFolder:folder};
    const page=file({...source,action:'read'});
    assert.equal(page.nextOffset,1100);
    assert.equal(file({...source,action:'read',offset:1100}).content,text.slice(1100,2200));
    assert.ok(file({...source,action:'read',search:'console.log'}).content?.includes(oldText));
    const args=sanitizeAndCoerceToolArgs({oldText,content},{type:'object',properties:{oldText:{type:'string'},content:{type:'string'}}});
    assert.deepEqual(args,{oldText,content});
    assert.equal(file({...source,action:'patch',oldText:'repeated',content}).ok,false);
    assert.equal(file({...source,action:'write',content:'oops'}).ok,false);
    assert.equal(file({...source,action:'patch',oldText,content}).ok,true);
    assert.equal(fs.readFileSync(path.join(root,'bot.js'),'utf8'),text.replace(oldText,()=>content));
    assert.equal(file({...source,action:'patch',oldText,content}).ok,false);
    assert.equal(file({...source,action:'write',filePath:'lib/helper.js',content:'export default 1;'}).ok,true);
    fs.symlinkSync('/tmp',path.join(root,'escape'));
    for (const filePath of ['../../../outside.js','.env','escape/other.js']) {
      assert.equal(file({...source,filePath,action:'write',content:'test'}).ok,false);
    }
  } finally {fs.rmSync(base,{recursive:true,force:true});}
});
