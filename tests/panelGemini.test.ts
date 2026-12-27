import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

test('live panel Gemini selection, Bengali inline answers and Telegram delivery before deletion',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'panel-agent-'));
  Object.assign(process.env,{HOME:home,ADMIN_IDS:'111',DB_PATH:path.join(home,'test.db'),
    AI_INBOX_CONFIG_PATH:path.join(home,'ai.json'),AP_CONFIG_PATH:path.join(home,'ap.json')});
  const {linkFile}=await import('../server/instabox.ts');
  fs.mkdirSync(path.dirname(linkFile),{recursive:true});
  fs.writeFileSync(linkFile,'https://11435-example.instabox.tech/?_token=ibp_mock');
  const {db,instaBox,agentCredentials,getOrderedActiveAiCredentials,upsertAiProviderConfig}=await import('../server/db.ts');
  t.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true});});
  instaBox!.control={id:'m_demo',key:'ibk_demo'};
  const {Telegraf,Telegram}=await import('telegraf');
  const {configureBotHandlers}=await import('../server/bot.ts');
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,username:'testbot',first_name:'test',is_bot:true} as any;
  configureBotHandlers(bot);
  assert.equal(agentCredentials().available[0].id,'local:ollama');
  const model='gemini-3.5-flash-lite';
  const {provider}=upsertAiProviderConfig({provider:'gemini',apiKey:'mock-test-only',enabled:true,model});
  assert.equal(agentCredentials().available[0].id,provider.id);
  assert.equal(getOrderedActiveAiCredentials().available[0].id,'local:ollama');
  const requests:any[]=[];
  const events:string[]=[];
  let question:any;
  let fail=false;
  const chat={id:111,type:'private' as const,first_name:'A'};
  const from={id:111,is_bot:false,first_name:'A'};
  const final='আপনার উত্তর সঠিক।';
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    const message={message_id:100+events.length,chat,date:123,...p};
    if(method==='sendMessage'){
      const text=p.text.normalize('NFKC');
      if(text.includes('রাজধানী')) question=message;
      if(text.includes(final)){
        if(fail) throw Error('delivery failed');
        await sleep(20);
        events.push('delivered');
      }
      events.push(text);
    }
    if(method==='deleteMessage') events.push('delete '+p.message_id);
    return message;
  });
  t.mock.method(globalThis,'fetch',async(input:any,init:any)=>{
    const body=JSON.parse(init?.body || await input.text());
    requests.push({url:String(input.url||input),body});
    const parts=body.toolConfig?.functionCallingConfig?.mode==='ANY'
      ? [{functionCall:{name:'ask_inline_question',args:{question:'বাংলাদেশের রাজধানী কোনটি।',options:['ঢাকা','চট্টগ্রাম']}},thoughtSignature:'sig'}]
      : [{text:final}];
    const data={candidates:[{content:{role:'model',parts},finishReason:'STOP'}]};
    return new Response('data: '+JSON.stringify(data)+'\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  const send=(id:number,text:string)=>bot.handleUpdate({update_id:id,message:{chat,from,message_id:id,
    date:Math.floor(Date.now()/1000),text,entities:text.startsWith('/ai')?[{offset:0,length:3,type:'bot_command'}]:[]}});
  async function until(ok:()=>boolean){
    for(let i=0;i<200 && !ok();i++) await sleep(10);
    assert.ok(ok(),JSON.stringify(events));
  }
  await send(1,'/ai');
  await send(2,'আমাকে ইনলাইন বাটন দিয়ে প্রশ্ন করো');
  await until(()=>!!question);
  assert.ok(!events.includes('delete 2'));
  assert.equal(question.text,'বাংলাদেশের রাজধানী কোনটি?');
  const data=question.reply_markup.inline_keyboard[0][0].callback_data;
  await bot.handleUpdate({update_id:3,callback_query:{id:'test',chat_instance:'demo',from,message:question,data}});
  await until(()=>events.includes('delete 2'));
  assert.ok(events.indexOf('delivered')>=0 && events.indexOf('delivered')<events.indexOf('delete 2'));
  assert.equal(requests.length,2);
  assert.equal(requests[0].body.tools[0].functionDeclarations.length,1);
  assert.ok(requests[1].body.tools[0].functionDeclarations.length>10);
  assert.ok(requests.every(r=>r.url.includes(model)));
  assert.match(JSON.stringify(requests[1].body.contents.at(-1)),/ঢাকা/);
  assert.equal(requests[1].body.toolConfig,undefined);
  fail=true;
  await send(4,'আমার উত্তরটা আবার বলো');
  await until(()=>events.some(e=>e.includes('ফল নিশ্চিত')));
  assert.ok(!events.includes('delete 4'));
  upsertAiProviderConfig({id:provider.id,provider:'gemini',enabled:false});
  assert.equal(agentCredentials().available[0].id,'local:ollama');
});

test('Banglish requests can explicitly select Bengali script',async()=>{
  const {detectReplyLanguageMismatch}=await import('../server/ai.ts');
  for (const userText of ['banglay bolo','Bangla te reply dao','reply in Bengali']){
    assert.equal(detectReplyLanguageMismatch({userText,replyText:'Your bot is running.'}).mismatched,true);
    assert.equal(detectReplyLanguageMismatch({userText,replyText:'বট চলছে।'}).mismatched,false);
  }
});
