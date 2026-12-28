"""Upgrade an already paired InstaBox, keeping the VPS model name and private port."""
import fcntl
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

STORE = '/data/dark-box-ollama'
SERVER = 'dark-box-ollama'
GATEWAY = 'dark-box-chat'
LIVE = 'qwen3:4b'
NEW = 'qwen3.5:4b'
BACKUP = 'dark-box-rollback:pre35'


def docker(*args, capture=False):
    return subprocess.run(['docker', *args], check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def ollama(*args, capture=False):
    return docker('exec', SERVER, 'ollama', *args, capture=capture)


def models():
    return {row[0]: row[1] for line in ollama('list', capture=True).splitlines()[1:]
            if len(row := line.split()) >= 2}


def probe(model, tool=False):
    prompt = ('বটের বর্তমান অবস্থা দেখতে get_status টুলটি এখনই কল করো।' if tool else
              'বাংলাদেশের রাজধানীর নাম শুধু বাংলায় লিখুন।')
    body = dict(model=model, messages=[dict(role='user', content=prompt)],
                stream=False, temperature=0, reasoning_effort='none', max_tokens=96)
    if tool:
        body['tools'] = [dict(type='function', function=dict(name='get_status',
                         description='Read bot status', parameters=dict(type='object', properties={})))]
    req = urllib.request.Request('http://127.0.0.1:11435/v1/chat/completions',
                                 json.dumps(body).encode(), {'Content-Type': 'application/json'})
    start = time.monotonic()
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=130) as response:
        msg = json.load(response)['choices'][0]['message']
    if tool:
        if not any(c['function']['name'] == 'get_status' for c in msg.get('tool_calls') or []):
            raise RuntimeError('Tool selection failed')
    elif 'ঢাকা' not in (msg.get('content') or ''):
        raise RuntimeError('Bengali answer check failed')
    print('  OK', 'Tool selection' if tool else 'Bengali reply', round(time.monotonic()-start, 1), 's')


def upgrade():
    marker = STORE + '/.pre35-id'
    ids = models()
    if BACKUP in ids:
        with open(marker) as saved:
            if saved.read() != ids[BACKUP]:
                raise RuntimeError('Unrecognized rollback model')
    if BACKUP in ids and LIVE not in ids:
        ollama('cp', BACKUP, LIVE)
        ids = models()
    if NEW not in ids:
        if shutil.disk_usage(STORE).free < 4 * 1024**3:
            raise RuntimeError('Need 4 GiB free on /data')
        print('Downloading Qwen3.5 4B to /data')
        ollama('pull', NEW)
        ids = models()
    target = ids[NEW]
    if BACKUP in ids and ids.get(LIVE) not in (target, ids[BACKUP]):
        raise RuntimeError('Unexpected rollback model. Leaving models intact.')
    print('Checking Bengali and tool selection through the chat gateway')
    probe(NEW)
    probe(NEW, True)
    if ids.get(LIVE) != target:
        print('Switching the existing VPS model alias')
        if LIVE in ids:
            if BACKUP not in ids:
                with open(marker, 'w') as saved:
                    saved.write(ids[LIVE])
                ollama('cp', LIVE, BACKUP)
            if models().get(BACKUP) != ids[LIVE]:
                raise RuntimeError('Backup check failed')
        try:
            if LIVE in ids:
                ollama('rm', LIVE)
            ollama('cp', NEW, LIVE)
            if models().get(LIVE) != target:
                raise RuntimeError('Alias check failed')
            probe(LIVE)
        except BaseException:
            if LIVE in ids:
                print('Restoring previous model')
                current = models()
                if current.get(LIVE) == target:
                    ollama('rm', LIVE)
                if LIVE not in models():
                    ollama('cp', BACKUP, LIVE)
            raise
    if BACKUP in models():
        print('Removing previous model backup')
        ollama('rm', BACKUP)
        os.unlink(marker)
    print('READY - Qwen3.5 4B via', LIVE, '- use /ai')


def main():
    print('Checking storage and paired containers')
    if not os.path.ismount('/data') or os.path.realpath(STORE) != STORE:
        raise RuntimeError('Expected a dedicated /data mount')
    with open(STORE + '/.setup.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        server, gateway = json.loads(docker('inspect', SERVER, GATEWAY, capture=True))
        for container in (server, gateway):
            if (container['Config'].get('Labels') or {}).get('dark.box') != '1':
                raise RuntimeError('Unrecognized container')
        if not any(m['Destination'] == '/root/.ollama' and m['Source'] == STORE
                   and m['Type'] == 'bind' and m['RW'] for m in server['Mounts']):
            raise RuntimeError('Ollama storage must point to ' + STORE)
        for container in (server, gateway):
            if not container['State']['Running']:
                docker('start', container['Id'])
        for _ in range(40):
            try:
                models()
                break
            except subprocess.CalledProcessError:
                time.sleep(1)
        else:
            raise RuntimeError('Ollama unavailable')
        upgrade()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.exit(f'Upgrade stopped: {error}')
