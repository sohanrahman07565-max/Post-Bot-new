import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Telegraf,Telegram} from 'telegraf';

const home=mkdtempSync(join(tmpdir(),'member-ai-'));
process.env.HOME=home;
process.env.DB_PATH=join(home,'bot.db');
process.env.ADMIN_IDS='111';
delete process.env.USER_BOT_BACKEND;
const {db,upsertAiProviderConfig}=await import('../server/db.ts');
const {memberChat,memberRequest,ownBot,verifyMemberTarget}=await import('../server/memberAi.ts');
const {configureBotHandlers}=await import('../server/bot.ts');
test.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});

test('member routes require own private chat and never use the local sandbox',async()=>{
  const ctx={from:{id:22},chat:{type:'private',id:22}};
  assert.equal(memberChat(ctx,23),false);
  assert.equal(memberChat({...ctx,message:{business_connection_id:'a'}},22),false);
  assert.match(await ownBot(22,'start'),/সংযুক্ত হ/);
  assert.equal(memberRequest('আমার বটটা রান করে দাও').kind,'bot');
  assert.equal(memberRequest('আমার বটটা বন্ধ করো না').kind,'chat');
  assert.equal(memberRequest('একটা পোস্ট তৈরি করে দাও').kind,'post');
  assert.equal(memberRequest('ভিডিওটা ডাউনলোড করে দাও').kind,'download');
  assert.equal(memberRequest('broadcast hello').kind,'restricted');
  assert.equal(memberRequest('গ্রুপ অ্যাড করে দাও').kind,'askLink');
  assert.equal(memberRequest('https://t.me/c/1234/321',true).kind,'connect');
  assert.equal(await verifyMemberTarget({...ctx,telegram:{getChatMember:async()=>({status:'administrator',can_post_messages:false})}},22,{type:'channel',id:-100}),false);
});

test('private member can chat and connect only targets where both have permission',async t=>{
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,username:'testbot',first_name:'test',is_bot:true} as any;
  configureBotHandlers(bot);
  upsertAiProviderConfig({provider:'openai',apiKey:'mock-test-only',enabled:true});
  const messages:string[]=[];
  let requests=0;
  t.mock.method(globalThis,'fetch',async (_url:any,options:any)=>{
    const body=JSON.parse(options.body);
    assert.equal(body.tools?.length||0,0);
    assert.doesNotMatch(JSON.stringify(body),/broadcast_message|run_terminal_command|manage_user_bot/);
    requests++;
    return Response.json({choices:[{message:{role:'assistant',content:'A small answer about trees.'}}]});
  });
  let owner=false;
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    if (method==='getMe') return bot.botInfo;
    if (method==='getChatMember') return {status:p.user_id===42?'administrator':owner?'creator':'member',can_post_messages:true};
    if (method==='getChat') return {id:-1001234,type:'channel',title:'Example'};
    if (p.text) messages.push(p.text.normalize('NFKC'));
    return {message_id:123};
  });
  let id=0;
  const send=async(text:string)=>{
    const at=messages.length;
    await bot.handleUpdate({update_id:++id,message:{message_id:id,date:123,chat:{id:222,type:'private',first_name:'Member'},
      from:{id:222,is_bot:false,first_name:'Member'},text,entities:text.startsWith('/')?[{offset:0,length:text.split(' ')[0].length,type:'bot_command'}]:[]}});
    for(let i=0;i<50 && messages.length===at;i++) await new Promise(r=>setTimeout(r,10));
    await new Promise(r=>setTimeout(r,15));
    return messages.slice(at).join('\n');
  };
  assert.match(await send('/ai'),/AI mode on/);
  assert.match(await send('হাই'),/হ্যালো/);
  assert.match(await send('Tell me about trees'),/answer about trees/);
  assert.equal(requests,1);
  assert.match(await send('broadcast hello'),/অনুমতি নেই/);
  assert.match(await send('চ্যানেল অ্যাড করে দাও'),/লিংক/);
  assert.match(await send('https://t.me/c/1234/88'),/যোগ করা হ/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_targets').get()?.n,0);
  owner=true;
  assert.match(await send('/ai add channel https://t.me/example/10'),/Example/);
  assert.equal(db.prepare('SELECT user_id FROM user_targets').get()?.user_id,222);
  assert.match(await send('/ai আমার বটটা রান করে দাও'),/সংযুক্ত হ/);
  assert.equal(requests,1);
  await send('/exit');
});
