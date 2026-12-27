import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'box-test-'));
process.env.HOME = home;
process.env.DB_PATH = path.join(home, 'test.db');
process.env.OPENAI_API_KEY = 'never-use';
const {linkFile, parsePrivateLink} = await import('../server/instabox.ts');
const host = 'https://11435-example.instabox.tech';
fs.mkdirSync(path.dirname(linkFile), {recursive:true});
fs.writeFileSync(linkFile,host+'/?_token=ibp_mock');
const {db,getOrderedActiveAiCredentials} = await import('../server/db.ts');
const {runMultiProviderAgentTurn} = await import('../server/ai.ts');
test.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true});});

test('reject public links, plaintext and unrelated hosts',()=>{
  for (const link of [host,host.replace('https','http')+'/?_token=ibp_mock',
    host+'.example.org/?_token=ibp_mock']) assert.throws(()=>parsePrivateLink(link));
  assert.doesNotMatch(JSON.stringify(getOrderedActiveAiCredentials()),/ibp_mock/);
});

test('use the private chat route, then fail without external retries while paused',async t=>{
  const calls:any[]=[];
  t.mock.method(globalThis,'fetch',async (url:string, init:any)=>{
    calls.push({url,init});
    if(calls.length>1) return new Response('Paused',{status:503});
    return Response.json({choices:[{message:{content:'Ready.'}}]});
  });
  const run=()=>runMultiProviderAgentTurn({history:[],systemInstruction:'test',userPrompt:'Hi',
    toolDeclarations:[{name:'get_bot_status'}],audioInput:null,executeTool:async()=>({ok:true})});
  assert.equal((await run()).text,'Ready.');
  assert.equal((await run()).allFailed,true);
  assert.equal(calls.length,2);
  for(const {url,init} of calls){
    assert.equal(url,host+'/v1/chat/completions');
    assert.equal(init.headers.Authorization,'Bearer ibp_mock');
    assert.equal(init.redirect,'error');
    assert.equal(JSON.parse(init.body).model,'qwen3:4b');
    assert.doesNotMatch(init.body,/ibp_mock/);
  }
});

test('accept wrapped mobile links and diagnose missing private tokens without exposing input',()=>{
  const input = host.replace('example','exa\nmple')+'/?_\n token=ibp_aB-\u200b\nCd_2';
  assert.deepEqual(parsePrivateLink(input),{endpoint:host+'/v1/chat/completions',token:'ibp_aB-Cd_2'});
  assert.throws(()=>parsePrivateLink(host+'/?_'),/Missing/);
  assert.throws(()=>parsePrivateLink(''),/Nothing pasted/);
  assert.throws(()=>parsePrivateLink(host+'/?_token=ibp_sensitive!'),err=>!String(err).includes('sensitive'));
});

test('connector accepts address and token separately without printing the token',async()=>{
  const {spawnSync} = await import('node:child_process');
  const mock = path.join(home,'connector.mjs');
  fs.writeFileSync(mock,`
    globalThis.fetch = async (url,init) => {
      if (url !== 'https://11435-example.instabox.tech/v1/chat/completions') throw Error();
      if (!init.headers) return new Response('',{status:401});
      if (init.headers.Authorization !== 'Bearer ibp_fake-test') throw Error();
      return Response.json({choices:[{message:{content:'OK'}}]});
    };`);
  for (const input of [host+'\nibp_fake-test',host+'/?_\ntoken=ibp_fake-test',host+'/?_token=ibp_fake-test']) {
    const res=spawnSync('bash',['connect-instabox.sh'],{
      input:input+'\n',encoding:'utf8',timeout:8000,
      env:{...process.env,BOT_AUTOMATION:'auto',NODE_OPTIONS:'--import='+mock}
    });
    assert.equal(res.status,0);
    assert.match(res.stdout,/InstaBox connected/);
    assert.doesNotMatch(res.stdout+res.stderr,/ibp_fake-test/);
    assert.equal(fs.readFileSync(linkFile,'utf8'),host+'/?_token=ibp_fake-test');
  }
});
