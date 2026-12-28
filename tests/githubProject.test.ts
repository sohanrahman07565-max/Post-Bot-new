import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'repo-agent-'));
process.env.HOME=tmp;
process.env.DB_PATH=path.join(tmp,'test.db');
const {handleRepository,repositoryRequest}=await import('../server/githubProject.ts');
const {db}=await import('../server/db.ts');
test.after(()=>{db.close();fs.rmSync(tmp,{recursive:true,force:true})});
const url='https://github.com/Some-One/Project.git';

test('direct, reply, hidden and follow-up repo links do not leak across sessions',()=>{
  const reverse={};
  assert.match(repositoryRequest(reverse,'ক্লোন করে রান করো',{})!.error!,/লিংক/);
  assert.equal(repositoryRequest(reverse,url,{})?.run,true);
  const session={};
  assert.match(repositoryRequest(session,url,{})!.error!,/পেয়েছি/);
  assert.match(repositoryRequest({},'এটা ক্লোন করে রান করো',{})!.error!,/লিংক/);
  assert.deepEqual(repositoryRequest(session,'এটা ক্লোন করে রান করো',{}),{slug:'Some-One/Project',run:true});
  assert.equal(repositoryRequest(session,'run it',{}),undefined);
  assert.equal(repositoryRequest({},'clone kore run koro',{reply_to_message:{text:url}})?.run,true);
  assert.equal(repositoryRequest({},'clone this',{entities:[{type:'text_link',url}]})?.run,false);
  assert.equal(repositoryRequest({},url+' কীভাবে রান করব?',{})?.run,undefined);
  assert.equal(repositoryRequest({},url+' রান করো না',{})?.run,undefined);
  assert.equal(repositoryRequest({},'https://github.com/x/y;id clone and run',{})?.run,undefined);
  assert.equal(repositoryRequest({},url+' '+url+'2 run',{})?.run,undefined);
  assert.match(repositoryRequest({},'https://raw.githubusercontent.com',{})!.error!,/রিপো/);
});

test('real local Git fixture, install and verified launch handoff, reuse existing checkout',async()=>{
  const src=path.join(tmp,'source');
  fs.mkdirSync(src);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:src});
  git('init','-q');
  fs.writeFileSync(path.join(src,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0',scripts:{start:'node index.js'}}));
  fs.writeFileSync(path.join(src,'index.js'),'console.log("ok")');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','fixture');
  let clones=0,starts=0;
  const runtime={
    shell:async(dir:string,cmd:string)=>{
      if(cmd.startsWith('GIT_')) {
        clones++;
        assert.equal(cmd,'GIT_TERMINAL_PROMPT=0 git clone --depth=1 -- https://github.com/some-one/project.git .');
        execFileSync('bash',['-c',cmd.replace('https://github.com/some-one/project.git','file://'+src)],{cwd:dir});
      } else {
        assert.match(cmd,/^npm (install|ci)$/);
        execFileSync('npm',[cmd.split(' ')[1],'--offline','--no-audit'],{cwd:dir});
      }
      return '';
    },
    start:async(opts:any)=>{
      starts++;
      assert.equal(opts.actor.id,'123');
      assert.equal(opts.command,'npm start');
      return {ok:true,status:'running'};
    }
  };
  const stages:string[]=[];
  const session={};
  const send=(p:string)=>handleRepository(123,session,p,{},false,s=>stages.push(s),()=>true,runtime);
  assert.match((await send(url+' ক্লোন করো'))!,/প্রস্তুত/);
  assert.equal(starts,0);
  assert.match((await send('এটা রান করো'))!,/প্রসেস চলছে/);
  assert.equal(clones,1);
  assert.equal(starts,1);
  assert.match(stages.join(' '),/Cloning.*Inspecting.*Installing.*Starting/);
});

test('no launch on failed clone or install and no token shared between projects',async()=>{
  let calls=0;
  const session={};
  const send=(p:string)=>handleRepository(456,session,p,{},false,()=>{},()=>true,{
    shell:async(dir,cmd)=>{
      calls++;
      if(calls===1) return 'private';
      if(cmd.startsWith('GIT_')){
        fs.writeFileSync(path.join(dir,'bot.py'),'import os\nprint(os.getenv("BOT_TOKEN"))');
        fs.writeFileSync(path.join(dir,'requirements.txt'),'');
        return '';
      }
      return 'exit 1';
    },
    start:async()=>assert.fail('must not launch')
  });
  assert.match((await send(url+' clone and run'))!,/private/);
  assert.match((await send(url+' clone and run'))!,/টোকেন/);
  const token='123456:'+'x'.repeat(32);
  assert.equal(repositoryRequest({},token,{}),undefined);
  assert.match((await send(token))!,/ইনস্টল হয়নি/);
  assert.equal(calls,3);
});
