import test from 'node:test';
import assert from 'node:assert/strict';
import { verifySameOriginMutation } from '../server/requestSecurity.ts';

const request = (method: string, headers: Record<string, string> = {}) => ({
  method,
  headers
});

test('allows safe methods and same-origin XHR mutations', () => {
  assert.equal(verifySameOriginMutation(request('GET')), true);
  assert.equal(verifySameOriginMutation(request('POST', {'x-requested-with':'XMLHttpRequest'})), true);
});

test('accepts an exact same-origin Origin through a forwarded HTTPS host', () => {
  assert.equal(verifySameOriginMutation(request('POST', {
    origin:'https://dart-team.bond',
    'x-forwarded-host':'dart-team.bond:443, internal-proxy'
  })), true);
});

test('uses a same-origin Referer only when Origin is absent', () => {
  assert.equal(verifySameOriginMutation(request('POST', {
    host:'dart-team.bond',
    referer:'https://dart-team.bond/admin'
  })), true);
  assert.equal(verifySameOriginMutation(request('POST', {
    host:'dart-team.bond',
    origin:'https://evil.example',
    referer:'https://dart-team.bond/admin'
  })), false);
});

test('rejects missing or cross-origin browser context', () => {
  assert.equal(verifySameOriginMutation(request('POST', {host:'dart-team.bond'})), false);
  assert.equal(verifySameOriginMutation(request('POST', {
    host:'dart-team.bond',
    origin:'https://evil.example'
  })), false);
});
