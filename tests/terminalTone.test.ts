import test from 'node:test';
import assert from 'node:assert/strict';
import { terminalTone } from '../src/terminalTone.ts';

test('npm warnings stay distinct from failures and command exit codes', () => {
  const tone = (text: string, type = 'stderr') => terminalTone({type, text});
  assert.equal(tone('npm warn deprecated uuid@3.4.0: no longer supported'), 'warning');
  assert.equal(tone('npm WARN deprecated request@2.88.2'), 'warning');
  assert.equal(tone('npm notice update'), 'log');
  assert.equal(tone('npm error code ETARGET'), 'stderr');
  assert.equal(tone('npm ERR! notarget No matching version', 'stdout'), 'stderr');
  assert.equal(tone('Unexpected failure'), 'stderr');
  assert.equal(tone('[exit 1]', 'sys'), 'stderr');
  assert.equal(tone('[exit 0]', 'sys'), 'success');
  assert.equal(tone('[exit 0]', 'stdout'), 'stdout');
  assert.equal(tone('added 160 packages in 19s', 'stdout'), 'stdout');
});
