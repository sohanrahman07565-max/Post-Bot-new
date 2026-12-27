import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { automate } from '../server/automation.ts';

test('exact commands use permission-checked tools and preserve project keys', async () => {
  const calls:string[]=[];
  const ctx={hasLink:false,canBroadcast:true,confirm:async()=>false,run:async(name:string,args:any)=>{
    calls.push(name);
    if(name==='manage_user_bot' && args.action==='list')return {ok:true,processes:[{projectKey:'Demo'}]};
    if(name==='manage_user_bot') assert.equal(args.projectKey,'Demo');
    return {ok:true,totalUsersCount:45,status:'running'};
  }};
  for(const q of ['ইউজার কত?','mot user koto','check status'])assert.match(await automate(q,ctx),/45/);
  assert.match(await automate('bot restart Demo',ctx),/running/);
  for(const q of ['bot stop Demo; rm -rf','inbox off না','broadcast: Test','bot stop Demo now','run command'])await automate(q,ctx);
  assert.deepEqual(calls,['get_bot_status','get_bot_status','get_bot_status','manage_user_bot','manage_user_bot']);
});
test('broadcast requires permission and confirmation, reports completion once',async()=>{
  let count=0;
  const ctx={hasLink:false,canBroadcast:false,confirm:async()=>true,run:async(name:string,args:any)=>{
    assert.equal(name,'broadcast_message');
    assert.equal(args.text,'Hello\nWorld');
    count++;
    return {ok:true,broadcastJob:{completion:Promise.resolve({totalTargeted:3,deliveredCount:2,failedCount:1,unknownCount:0})}};
  }};
  await automate('broadcast: Hello\nWorld',ctx);
  assert.equal(count,0);
  assert.match(await automate('ব্রডকাস্ট: Hello\nWorld',{...ctx,canBroadcast:true}),/পাঠানো 2/);
  assert.equal(count,1);
});
test('Telegram commands and paused/offline inbox use no AI even with credentials', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auto-'));
  process.env.DB_PATH=path.join(dir,'test.db');
  process.env.HOME=dir;
  process.env.ADMIN_IDS='111';
  process.env.BOT_AUTOMATION='1';
  process.env.LOCAL_AI_MODEL='test-model';
  process.env.OPENAI_API_KEY='unused';
  const {Telegraf,Telegram}=await import('telegraf');
  const {db,getOrderedActiveAiCredentials,saveAiInboxConfig,setOwnerPresenceConfig}=await import('../server/db.ts');
  const {configureBotHandlers}=await import('../server/bot.ts');
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  assert.equal(getOrderedActiveAiCredentials().available.length,0);
  const calls=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected network request');});
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,is_bot:true,username:'testbot'} as any;
  configureBotHandlers(bot);
  const replies:string[]=[];
  const actions:string[]=[];
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    actions.push(method);
    if(p.text)replies.push(p.text.normalize('NFKC'));
    return {message_id:5};
  });
  let id=0;
  const send=async(data:any)=>{
    await bot.handleUpdate({update_id:++id,...data});
    await new Promise(resolve=>setTimeout(resolve,30));
  };
  const message=(text:string)=>send({message:{message_id:id+1,date:123,chat:{id:111,type:'private'},
    from:{id:111,first_name:'Admin'},text,entities:[{type:'bot_command',offset:0,length:3}]}});
  await message('/ai');
  assert.equal(replies.at(-1),'AI mode on');
  await message('/ai user koto');
  assert.ok(replies.some(s=>s.includes('মোট ইউজার')),replies.join(' '));
  await message('/ai do anything');
  assert.ok(replies.some(s=>s.includes('লোকাল অটোমেশনে এই কাজটি নেই')));
  assert.ok(!replies.some(s=>s.includes('broadcast:')));
  saveAiInboxConfig({enabled:true,fallbackMessage:'configured reply'});
  await send({business_connection:{user:{id:111},is_enabled:true,id:'abc',rights:{can_reply:true}}});
  const incoming=()=>send({business_message:{chat:{id:222,type:'private'},from:{id:222},message_id:id+1,business_connection_id:'abc',text:'hi'}});
  setOwnerPresenceConfig({manualStatus:'online'});
  await incoming();
  assert.ok(!replies.includes('configured reply'));
  setOwnerPresenceConfig({manualStatus:'offline'});
  await incoming();await incoming();
  assert.equal(replies.filter(x=>x==='configured reply').length,1);
  assert.equal(actions.includes('sendChatAction'),false);
  assert.equal(calls.mock.callCount(),0);
});

test('natural requests, link follow-up and typed or tapped answers', async()=>{
  const {parseFormatAnswer}=await import('../server/automation.ts');
  const calls:string[]=[];
  let questions=0;
  const ctx={hasLink:true,canBroadcast:false,confirm:async()=>false,
    chooseFormat:async()=>{questions++;return parseFormatAnswer('গানটা দাও');},
    run:async(tool:string,args:any)=>{calls.push(args.mode || tool);return {ok:true,sent:true};}};
  for(const msg of ['ভাই এই ভিডিওটা ডাউনলোড করে দাও','vai ei video ta download kore daw','এই ভিডিওটা থেকে অডিওটা দাও','গানটা পাঠাও','https://example.org/v','এটা ডাউনলোড করে দাও','ডাউনলোড করো না','ভিডিও ডাউনলোড হচ্ছে না কেন?','আমাদের বটে মোট কতজন ইউজার আছে বলো তো'])await automate(msg,ctx);
  assert.deepEqual(calls,['video','video','audio','audio','audio','audio','get_bot_status']);
  assert.equal(questions,2);
  assert.equal(parseFormatAnswer('🎬 ভিডিও'),'video');
  assert.equal(parseFormatAnswer('🎵 অডিও (MP3)'),'audio');
  assert.equal(parseFormatAnswer('২'),'audio');
  assert.equal(parseFormatAnswer('থাক লাগবে না'),undefined);
  let saved:any;
  await automate('ভিডিওটা ডাউনলোড করে দাও',{...ctx,hasLink:false,rememberFormat:m=>saved=m});
  assert.equal(saved,'video');
  await automate('https://example.org/next',{...ctx,pendingFormat:saved});
  assert.equal(calls.at(-1),'video');
  assert.equal(questions,2);
  await automate('https://example.org/next',{...ctx,chooseFormat:async()=>undefined});
  assert.equal(calls.length,8);
});

test('plain Bangla, English and Banglish bot requests resolve exact owner keys only', async()=>{
  const {botIntent}=await import('../server/automation.ts');
  for (const input of ['আমার বটটা অফ করো','আমার বটটা বন্ধ করে দাও','amar bot ta off koro','turn off my bot','stop my bot'])
    assert.equal(botIntent(input),'stop');
  for(const input of ['Amar bot ta run koro','আমার বটটা চালু করো','start my bot','bot ta on kore daw'])
    assert.equal(botIntent(input),'start');
  for(const input of ['বন্ধ করো','stop','আমার বটটা বন্ধ করো না','amar bot ta off koro na','bot off?','stop my bot and delete files','main bot off koro'])
    assert.equal(botIntent(input),undefined);
  const actions:any[]=[];
  const ctx={hasLink:false,canBroadcast:false,confirm:async()=>false,run:async(name:string,args:any)=>{
    assert.equal(name,'manage_user_bot');
    if(args.action==='list') return {ok:true,processes:[{projectKey:'First'},{projectKey:'Demo'}]};
    actions.push(args);
    return {ok:true,status:'stopped'};
  }};
  await automate('আমার বটটা বন্ধ করো',{...ctx,chooseBot:async()=> 'not-listed'});
  assert.equal(actions.length,0);
  await automate('আমার বটটা অফ করো',{...ctx,chooseBot:async()=> 'Demo'});
  assert.deepEqual(actions,[{action:'stop',projectKey:'Demo'}]);
});
