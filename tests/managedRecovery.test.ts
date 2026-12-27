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
  process.env.ADMIN_IDS = '123';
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
  // A repeated run must return the same verified process, even with a guessed key.
  for (const projectKey of ['demo','other']) {
    const again = await first.manageUserBotProcess({action:'start',actor,projectFolder:'demo',projectKey});
    assert.equal(again.alreadyRunning,true);
    assert.equal(again.pid,start.pid);
    assert.equal(again.projectKey,'demo');
  }
  const {Telegraf,Telegram}=await import('telegraf');
  const {configureBotHandlers}=await import('../server/bot.ts');
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,username:'testbot',is_bot:true} as any;
  const replies:string[]=[];
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    if(method==='sendMessage') replies.push(p.text.normalize('NFKC'));
    return {message_id:5};
  });
  configureBotHandlers(bot);
  let n=0;
  for (const text of ['/ai আমার বটটা রান করে দাও','/ai amar bot ta run kore daw','/ai run demo']) {
    await bot.handleUpdate({update_id:++n,message:{message_id:n,date:123,
      chat:{id:123,type:'private',first_name:'Admin'},from:{id:123,is_bot:false,first_name:'Admin'},
      text,entities:[{type:'bot_command',offset:0,length:3}]}});
    await new Promise(resolve=>setTimeout(resolve,30));
    assert.ok(replies.at(-1)?.includes('আগে থেকেই চলছে') && replies.at(-1)?.includes(String(start.pid)),replies.join(' '));
  }
  for(const command of ['node index.js','npm install && npm start','python3 bot.py','curl https://api.telegram.org/botdummy/getUpdates']){
    const check=await first.runTerminalCommandSafe(command,{...actor,source:'ai_agent'});
    assert.equal(check.ok,false);
    assert.match(check.stderr,/manage_user_bot/);
  }
  const copy=path.join(first.getUserWorkspaceDir('456'),'copy');
  fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy,'.env'),'BOT_TOKEN=test-secret');
  const conflict=await first.manageUserBotProcess({action:'start',projectFolder:'copy',
    command:'node index.js',actor:{id:'456',name:'other'}});
  assert.equal(conflict.ok,false);
  assert.match(conflict.error || '',/already active/);
  assert.ok(!JSON.stringify(conflict).includes('test-secret'));
  assert.equal(children.length,1);
  assert.equal(first.listManagedBotProcesses('123')[0].pid,start.pid);
  const send = async (text:string,expected:RegExp) => {
    const offset = replies.length;
    await bot.handleUpdate({update_id:++n,message:{message_id:n,date:123,
      chat:{id:123,type:'private',first_name:'Admin'},from:{id:123,is_bot:false,first_name:'Admin'},text}});
    for(let i=0;i<200 && !replies.slice(offset).some(r=>expected.test(r));i++)
      await new Promise(resolve=>setTimeout(resolve,20));
    assert.ok(replies.slice(offset).some(r=>expected.test(r)),replies.slice(offset).join(' '));
    await new Promise(resolve=>setImmediate(resolve));
  };
  await send('আমার বটটা অফ করো',/demo বন্ধ/);
  assert.equal(first.listManagedBotProcesses('123')[0].status,'stopped');
  await send('Amar bot ta run koro',/demo চলছে। PID/);
  await send('Amar bot ta run koro',/আগে থেকেই চলছে/);
  assert.equal(children.length,2);
  first.prepareManagedBotShutdown();
  children[1].stdin?.end();
  await new Promise(resolve => children[1].once('close', resolve));
  // Fresh module has no process map. Only SQLite survives.
  const fresh = (suffix:string):Promise<typeof first> => import('../server/terminal.ts?' + suffix);
  const second = await fresh('second');
  await second.restoreManagedBots();
  await second.restoreManagedBots();
  assert.equal(children.length, 3);
  assert.equal(second.listManagedBotProcesses('123')[0].status, 'running');
  assert.equal(second.listManagedBotProcesses('456').length, 0);
  assert.ok((await second.manageUserBotProcess({action:'stop', actor, projectKey:'demo'})).ok);
  const third = await fresh('third');
  await third.restoreManagedBots();
  assert.equal(children.length, 3);
  assert.equal(third.listManagedBotProcesses().length, 0);
});
