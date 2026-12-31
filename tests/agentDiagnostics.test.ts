import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnose,recoveryHint} from '../server/agentDiagnostics.ts';

test('exit code alone never diagnoses a dependency or exposes output',()=>{
  assert.equal(diagnose({exitCode:1,stderr:'private value'}),undefined);
  assert.equal(diagnose({logs:['[Started] node bot.js','npm warn deprecated better-sqlite3']}),undefined);
  assert.match(recoveryHint({uncertain:true}),/Never replay/);
});

test('specific runtime errors take priority over build wrappers',()=>{
  for(const [log,expected] of [
    ['gyp ERR! stack Error: not found: make','build tools'],
    ['gyp ERR! find Python Could not find any Python installation','Python'],
    ['Error: compiled against a different Node.js version using NODE_MODULE_VERSION 108','Node.js version'],
    ['Error: listen EADDRINUSE: address already in use','Port'],
    ['npm error code ENOSPC','Disk full'],
    ['409 Conflict: terminated by other getUpdates request','409'],
    ['Error: Cannot find module xyz','module missing']
  ]) assert.ok(diagnose({logs:[log]})?.en.includes(expected),log);
});

test('compiler kill takes precedence over generic node-gyp wrapper',()=>{
  const diagnostic=diagnose({stderr:'cc: fatal error: Killed signal terminated program cc1\ngyp ERR! build error'});
  assert.match(diagnostic!.en,/possible memory pressure/);
  assert.match(recoveryHint({diagnostic}),/manage_user_bot/);
});
