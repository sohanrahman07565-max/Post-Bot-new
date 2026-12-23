import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('setup installs missing packages, reuses them and keeps the Telegram token private', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'premium-start-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  mkdirSync(join(cwd, 'server'));
  for (const file of ['server/setup.mjs', 'server.ts']) copyFileSync(file, join(cwd, file));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({type: 'module', dependencies: { telegraf: '4' }}));
  const executable = (name: string, body: string) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body, { mode: 0o700 });
  executable('npm', '/bin/mkdir -p node_modules/telegraf && echo "{}" > node_modules/telegraf/package.json');
  executable('pkg', `if [ "$1" = install ]; then
    printf '#!/bin/sh\\nexit 0\\n' > "$HOME/bin/ffmpeg"
    /bin/cp "$HOME/bin/ffmpeg" "$HOME/bin/ffprobe"
    /bin/chmod +x "$HOME/bin/ffmpeg" "$HOME/bin/ffprobe"
  fi`);
  executable('python', `case "$*" in
    *"pip install"*)
      target="$HOME/.node_video_bot_deps/ytdlp/bin"
      /bin/mkdir -p "$target"
      /bin/cp "$HOME/bin/ffmpeg" "$target/yt-dlp" ;;
  esac`);
  const env = { HOME: cwd, PATH: bin, TERMUX_VERSION: 'test' };
  const start = () => spawnSync(process.execPath, ['server.ts', '--setup-only'], { cwd, env, encoding: 'utf8' });
  const token = '123456:example_test_token';
  const file = join(cwd, '.env');
  writeFileSync(file, 'ADMIN_IDS=123\nBOT_TOKEN=' + token + '\n');
  const first = start();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /DARK TEAM PREMIUM BOT/);
  assert.match(first.stdout, /Installing telegraf/);
  assert.match(first.stdout, /Installing ffmpeg/);
  assert.match(first.stdout, /Installing yt-dlp/);
  assert.ok(!first.stdout.includes(token));
  const next = start();
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stdout, /Installing/);
  assert.match(next.stdout, /Setup complete/);
  const script = `
    import { PassThrough } from 'node:stream';
    import { loadToken } from './server/setup.mjs';
    const stream = new PassThrough();
    stream.isTTY = true;
    stream.setRawMode = () => {};
    setImmediate(() => stream.write('999999:replacement_test_token\\n'));
    await loadToken('.env', true, stream);
  `;
  const replaced = spawnSync(process.execPath, ['--input-type=module', '-e', script], {cwd, env, encoding: 'utf8', timeout: 5000});
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.doesNotMatch(replaced.stdout, /replacement_test_token/);
  assert.equal(readFileSync(file, 'utf8'), 'BOT_TOKEN=999999:replacement_test_token\nADMIN_IDS=123\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  rmSync(file);
  const missing = start();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Set BOT_TOKEN/);
});
