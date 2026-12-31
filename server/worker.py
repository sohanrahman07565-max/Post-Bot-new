"""Dedicated InstaBox transport. Credentials stay in the VPS account."""
import fcntl
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess as sp
import sys
import time
import urllib.error
import urllib.request
import uuid

CONFIG = Path.home()/'.config/dark-post-bot/worker.json'
ROOT = '/data/dark-runner'
REMOTE = 'worker:'
CLI = 'instabox'
os.environ['PATH'] += ':' + str(Path.home()/'.local/bin')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def api(cfg, action=''):
    headers = {'Accept': 'application/json', 'X-API-Key': cfg['key'], 'Content-Type': 'application/json'}
    if action:
        headers['Idempotency-Key'] = str(uuid.uuid4())
    request = urllib.request.Request('https://api.instabox.sh/v1/machines/' + cfg['id'] + action,
                                     b'{}' if action else None, headers)
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=15) as r:
            if r.headers.get('cf-mitigated') == 'challenge' or 'text/html' in r.headers.get('Content-Type', '').lower():
                sys.exit('InstaBox API: verification or HTML response. Check provider access.')
            return {} if action else json.load(r)
    except urllib.error.HTTPError as e:
        if e.headers.get('cf-mitigated') == 'challenge' or 'text/html' in e.headers.get('Content-Type', '').lower():
            sys.exit(f'InstaBox API: verification or HTML response (HTTP {e.code}).')
        if e.code in (409, 429):
            try:
                body = json.loads(e.read() or '{}')
            except ValueError:
                body = {}
            delay = e.headers.get('Retry-After') or body.get('retryAfterSeconds')
            if delay and str(delay).isdigit():
                sys.exit(f'InstaBox cooldown. Try again in {delay} seconds.')
        sys.exit(f'Worker API HTTP {e.code}')


def credentials():
    cfg = json.loads(CONFIG.read_text())
    validate(cfg)
    return cfg


def validate(cfg):
    if not re.fullmatch(r'm_[a-zA-Z0-9_-]+', cfg['id']) or not re.fullmatch(r'ibk_[\w-]+', cfg['key']):
        sys.exit('Invalid worker ID or API key')


def wake(cfg):
    with open(CONFIG.parent/'worker.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        requested = False
        for _ in range(45):
            state = api(cfg)['state']
            if state == 'running':
                return
            if state in ('paused', 'suspended', 'stopped') and not requested:
                print('Starting worker…' if state == 'stopped' else 'Resuming worker…', file=sys.stderr)
                api(cfg, '/start')
                requested = True
            elif state not in ('paused','suspended','stopped','starting','resuming','suspending','stopping','creating'):
                sys.exit('Worker unavailable')
            time.sleep(2)
        sys.exit('Worker did not become ready')


def cli(cfg, *args, **opts):
    env = dict(PATH=os.environ['PATH'], HOME=str(Path.home()), INSTABOX_API_KEY=cfg['key'])
    return sp.run([CLI, 'ssh', cfg['id'], '--', *args], env=env, **opts)


def prepare_terminal(cfg, remote):
    # The CLI wakes idle machines. Only repeat the idempotent mkdir for
    # explicitly stopped machines, never replay a user's command.
    for attempt in range(2):
        try:
            result = cli(cfg, 'mkdir', '-p', remote, capture_output=True, timeout=100)
        except sp.TimeoutExpired:
            sys.exit('InstaBox SSH: connection timed out before command execution.')
        except FileNotFoundError:
            sys.exit('InstaBox SSH: instabox CLI is missing on the bot host.')
        output = (result.stderr + result.stdout).lower()
        if any(marker in output for marker in (b'<!doctype html', b'<html', b'just a moment...', b'challenges.cloudflare.com')):
            sys.exit('InstaBox SSH: verification or HTML response. Command not sent.')
        if result.returncode == 0:
            return
        if not attempt and re.search(rb'\b(?:machine[_ ](?:is )?stopped|machine_not_running)\b', output):
            wake(cfg)
            continue
        if b'429' in output or b'rate limit' in output:
            sys.exit('InstaBox SSH: rate limited. Wait before retrying.')
        if b'permission denied' in output or b'401' in output or b'403' in output:
            sys.exit('InstaBox SSH: access denied. Check machine access and project permissions.')
        sys.exit(f'InstaBox SSH: project setup failed (exit {result.returncode}). Command not sent.')


def sync(local, remote, upload):
    # Only regular project files. Never follow links or import devices from a user container.
    pair = [str(local)+'/', REMOTE+remote+'/']
    sp.run(['rsync', '-rtu', '--no-links', '--no-devices', '--no-specials',
            '--exclude=node_modules/', '--exclude=.python/', '--exclude=.venv/', '--exclude=.git/',
            '--exclude=__pycache__/', '--timeout=90', '-e', 'python3 '+shlex.quote(str(Path(__file__).resolve()))+' transport',
            '--', *(pair if upload else reversed(pair))], check=True, timeout=300)


def run(cfg, plan):
    cwd = Path(plan['cwd'])
    remote = ROOT+'/projects/'+hashlib.sha256(plan['relative'].encode()).hexdigest()
    args = plan['args']
    args[args.index('--mount')+1] = f'type=bind,src={remote},dst=/project,bind-recursive=disabled'
    # A managed job belongs to Docker, not the lifetime of the SSH session.
    if plan['managed']:
        # Dependencies belong to the remote project. Bootstrap common fresh migrations once.
        prepare = ('set -e; if [ -f package.json ] && [ ! -d node_modules ]; then '
                   'echo "Installing Node dependencies"; '
                   'if [ -f package-lock.json ]; then npm ci; else npm install; fi; fi; '
                   'if [ -f requirements.txt ] && [ ! -d .python ]; then '
                   'echo "Installing Python dependencies"; python3 -m pip install --user -r requirements.txt; fi; '
                   'exec /bin/bash -c "$1"')
        args = args[:args.index('/bin/bash')] + ['/bin/bash','-c',prepare,'runner',args[-1]]
        args.remove('--rm')
        args.remove('-i')
        args[args.index('--log-driver=none')] = '--log-driver=local'
        args[1:1] = ['-d', '--log-opt=max-size=1m', '--log-opt=max-file=2']
    if plan['managed']:
        wake(cfg)
        cli(cfg, 'mkdir', '-p', remote, check=True, timeout=30)
        # Reattach to a surviving container without uploading stale local runtime files.
        status = cli(cfg, 'docker','inspect','-f','{{.State.Status}}',plan['name'],
                     capture_output=True,timeout=30)
        if status.returncode and b'No such' not in status.stderr:
            sys.exit('Could not check existing user bot')
        if status.stdout.strip() not in (b'running',b'restarting'):
            sync(cwd, remote, True)
    else:
        prepare_terminal(cfg, remote)
        try:
            sync(cwd, remote, True)
        except (sp.SubprocessError, OSError):
            sys.exit('InstaBox upload failed. Command not sent.')
    env = {k: os.environ[k] for k in ('TOKEN','BOT_TOKEN','TELEGRAM_BOT_TOKEN') if k in os.environ}
    payload = json.dumps([args, env, plan['name'], plan['managed'], plan.get('prepare')])
    # Send the command and tokens through SSH stdin, never the CLI argv.
    source = 'import json\nargs, env, name, managed, prepare = json.loads(' + repr(payload) + ')\n' + r'''
import os, subprocess as sp, sys
os.environ.update(env)
# Use the machine account's UID for the bind mount, never host root.
args[1:1] = ['--user', str(os.getuid())+':'+str(os.getgid())]
if not managed:
    sys.exit(sp.call(['docker', *args], stdin=sp.DEVNULL))
def state():
    r = sp.run(['docker','inspect','-f','{{.State.Status}}',name], capture_output=True,text=True)
    return r.stdout.strip()
if state() not in ('running','restarting'):
    if state() in ('exited','created','dead'):
        sp.run(['docker','rm',name],check=True)
    if prepare:
        # Temporary foreground build only. Keep the project mount, uid, CPU,
        # PID and privilege limits. Do not grant extra RAM to the running bot.
        build = args[:args.index('/bin/bash')]
        build.remove('-d')
        build[build.index('--name')+1] = name+'-build'
        build[build.index('--memory=384m')] = '--memory=1024m'
        build[build.index('--memory-swap=384m')] = '--memory-swap=1024m'
        build.insert(1,'--rm')
        sp.run(['docker',*build,'timeout','-k','5','300','/bin/bash','-c',prepare],
               check=True,stdin=sp.DEVNULL)
    sp.run(['docker', *args],check=True,stdout=sp.DEVNULL)
if state() != 'running':
    sys.exit('Container not running')
print('runner-ready',file=sys.stderr,flush=True)
sp.call(['docker','logs','--tail','60','-f',name])
sys.exit(1)
'''
    result = cli(cfg, 'python3', '-', input=source.encode())
    if not plan['managed']:
        try:
            sync(cwd, remote, False)
        except (sp.SubprocessError, OSError):
            sys.exit('InstaBox download failed. Command may have run. Check files before retrying.')
    return result.returncode


def main():
    os.umask(0o077)
    op = sys.argv[1]
    if op == 'configure':
        cfg = dict(id=input('Dedicated worker machine ID: ').strip(),
                   key=getpass.getpass('Worker API key (hidden): ').strip())
        validate(cfg)
        CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if CONFIG.exists() and credentials()['id'] != cfg['id']:
            sys.exit('Worker already paired. Stop existing jobs before moving the configuration.')
        for file in CONFIG.parent.glob('*.link'):
            if cfg['id'] in file.read_text():
                sys.exit('Choose a separate machine for user bots')
        wake(cfg)
        build = Path('setup-sandbox.sh').read_text().split("<<'IMAGE'\n")[1].split('\nIMAGE')[0]
        script = """set -eu
command -v rsync >/dev/null || (sudo apt-get update && sudo apt-get install -y rsync)
docker info >/dev/null
umask 077
mkdir -p /data/dark-runner/{projects,backups}
docker build -t dark-team-runner:1 - <<'IMAGE'
""" + build + "\nIMAGE\ndocker run --rm --memory=384m dark-team-runner:1 node -v\n"
        cli(cfg, 'bash', '-s', input=script.encode(), check=True)
        # Require a working Docker image before committing the connection.
        check = cli(cfg,'docker','run','--rm','dark-team-runner:1','node','-v',capture_output=True,timeout=40,check=True)
        if not check.stdout.strip().startswith(b'v24.'):
            sys.exit('Remote runner verification failed')
        temp = CONFIG.with_suffix('.'+uuid.uuid4().hex)
        temp.write_text(json.dumps(cfg))
        temp.replace(CONFIG)
        print('Worker paired')
        return
    cfg = credentials()
    if op == 'terminal-check':
        if not shutil.which('rsync'):
            sys.exit('Terminal check: rsync missing on bot host.')
        if not shutil.which(CLI):
            sys.exit('Terminal check: instabox CLI missing on bot host.')
        # Same SSH entry point as interactive commands. No file sync or bot restart.
        probe = b"""set -eu
command -v rsync >/dev/null
echo rsync-ok
docker image inspect dark-team-runner:1 >/dev/null
echo image-ok
test -w /data/dark-runner/projects
ls /data/dark-runner/projects >/dev/null
echo ls-ok
"""
        result = cli(cfg, 'bash', '-s', input=probe, capture_output=True, timeout=100)
        lines = result.stdout.splitlines()
        if result.returncode or b'ls-ok' not in lines:
            if re.search(rb'<!doctype html|<html|just a moment|challenges.cloudflare.com', result.stderr + result.stdout, re.I):
                sys.exit('Terminal check: InstaBox SSH returned HTML or a verification page.')
            stage = 'project access' if b'image-ok' in lines else ('Docker image' if b'rsync-ok' in lines else 'SSH or remote rsync')
            sys.exit('Terminal check failed: ' + stage)
        print('InstaBox SSH, rsync, Docker image and remote ls OK')
        return
    if op == 'transport':
        if sys.argv[2:4] != ['worker','rsync']:
            sys.exit('Invalid transport')
        return cli(cfg, *sys.argv[3:]).returncode
    if op == 'recover':
        rel = sys.argv[2]
        local = Path(sys.argv[3])
        if not rel.startswith('users/') or '..' in Path(rel).parts or not local.is_dir() or any(local.iterdir()):
            sys.exit('Invalid recovery destination')
        remote = ROOT+'/projects/'+hashlib.sha256(rel.encode()).hexdigest()
        sync(local,remote,False)
        return
    if op == 'check':
        name = sys.argv[2]
        if not re.fullmatch(r'dark-bot-[a-f0-9]{24}',name):
            sys.exit('Invalid container name')
        check = cli(cfg,'docker','inspect','-f','{{.State.Status}}',name,capture_output=True,timeout=30)
        if check.returncode and b'No such' not in check.stderr:
            sys.exit('Worker state unknown')
        print(check.stdout.decode().strip() or 'missing')
        return
    if op == 'online':
        return 0 if api(cfg)['state'] == 'running' else 1
    if op == 'wake':
        wake(cfg)
        cli(cfg, 'docker','image','inspect','-f','{{.Id}}','dark-team-runner:1',
            stdout=sp.DEVNULL,check=True,timeout=30)
        print('Worker ready')
    elif op == 'run':
        return run(cfg, json.load(sys.stdin))
    elif op == 'remove':
        name = sys.argv[2]
        if not re.fullmatch(r'dark-(bot|shell)-[a-f0-9-]{24,36}',name):
            sys.exit('Invalid container name')
        wake(cfg)
        result = cli(cfg, 'docker','rm','-f',name, capture_output=True,timeout=45)
        if result.returncode and b'No such container' not in result.stderr:
            sys.exit('Remote stop not confirmed')
    else:
        sys.exit('Unknown operation')


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        sys.exit('Worker failed: '+type(exc).__name__)
