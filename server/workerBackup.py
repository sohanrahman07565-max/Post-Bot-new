"""Main VPS only. Encrypted SQLite snapshot, verified transfer and staged restore."""
from pathlib import Path
import datetime
import fcntl
import hashlib
import os
import re
import secrets
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
import zipfile
import worker

KEY = worker.CONFIG.parent/'recovery.key'
VAULT = worker.ROOT+'/backups/'
FILES = ('postmaker.db','ap_config.json','ai_inbox_config.json','.ai_master.key','.env','AI_KEY_SECRET')
PATTERN = r'backup-\d{8}T\d{6}Z-[0-9a-f]{8}\.box'


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1024*1024), b''):
            h.update(block)
    return h.hexdigest()


def crypt(source, destination, decrypt=False):
    if not KEY.is_file() or KEY.stat().st_mode & 0o077 or KEY.stat().st_size < 32:
        sys.exit('Missing or unsafe recovery.key. Restore your offline key with mode 600.')
    sp.run(['node',str(Path(__file__).with_name('seal.mjs')),
            'open' if decrypt else 'seal',str(KEY),str(source),str(destination)],check=True)


def validate(path):
    con = sqlite3.connect(path.as_uri()+'?mode=ro', uri=True)
    try:
        if con.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or not con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table'").fetchone():
            sys.exit('Invalid database')
    finally:
        con.close()


def snapshot(tmp):
    source = Path(os.getenv('DB_PATH') or 'data/postmaker.db').resolve()
    db = sqlite3.connect(source.as_uri()+'?mode=ro', uri=True)
    copy = sqlite3.connect(tmp/'postmaker.db')
    try:
        db.backup(copy, pages=256)
    finally:
        db.close()
        copy.close()
    validate(tmp/'postmaker.db')
    with zipfile.ZipFile(tmp/'bundle.zip','x',zipfile.ZIP_DEFLATED) as archive:
        archive.write(tmp/'postmaker.db','postmaker.db')
        for name, var in zip(FILES[1:4], ['AP_CONFIG_PATH','AI_INBOX_CONFIG_PATH','']):
            path = Path(os.getenv(var) or source.parent/name)
            if path.is_file():
                archive.write(path,name)
        if Path('.env').is_file():
            archive.write('.env','.env')
        if os.getenv('AI_KEY_SECRET'):
            archive.writestr('AI_KEY_SECRET',os.environ['AI_KEY_SECRET'])
    crypt(tmp/'bundle.zip',tmp/'sealed')


def unpack(tmp, target):
    if target.exists():
        sys.exit('Restore directory exists. Choose a new directory.')
    crypt(tmp/'sealed',tmp/'decrypted',True)
    staged = tmp/'verified'
    staged.mkdir()
    with zipfile.ZipFile(tmp/'decrypted') as archive:
        if set(archive.namelist())-set(FILES) or 'postmaker.db' not in archive.namelist():
            sys.exit('Invalid backup contents')
        archive.extractall(staged)
    validate(staged/'postmaker.db')
    staged.rename(target)


def inventory(cfg):
    result = worker.cli(cfg,'ls','-1',VAULT, capture_output=True,check=True,timeout=30)
    return sorted(n for n in result.stdout.decode().splitlines() if re.fullmatch(PATTERN,n))


def main():
    os.umask(0o077)
    op = sys.argv[1]
    if op == 'init':
        KEY.parent.mkdir(parents=True,exist_ok=True)
        with KEY.open('x') as f:
            f.write(secrets.token_hex(32)+'\n')
        print('Keep a separate offline copy of', KEY)
        return
    cfg = worker.credentials()
    with open(KEY.parent/'backup.lock','a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
        last = KEY.parent/'last-worker-backup'
        if op == 'scheduled':
            if last.exists() and time.time()-last.stat().st_mtime < 6*3600:
                return
            if worker.api(cfg)['state'] != 'running':
                print('Worker offline. Backup deferred.')
                return
        else:
            worker.wake(cfg)
        if op == 'list':
            print('\n'.join(inventory(cfg)))
            return
        target = Path(sys.argv[3]).resolve() if op == 'restore' else None
        with tempfile.TemporaryDirectory(dir=target.parent if target else KEY.parent) as d:
            tmp = Path(d)
            sealed = tmp/'sealed'
            if target:
                name = sys.argv[2]
                if name not in inventory(cfg):
                    sys.exit('Unknown backup')
                with sealed.open('xb') as out:
                    worker.cli(cfg,'cat',VAULT+name,stdout=out,check=True,timeout=600)
                unpack(tmp,target)
                print('Verified restore in',target)
                return
            if op not in ('save','scheduled'):
                sys.exit('Unknown operation')
            snapshot(tmp)
            stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            name = 'backup-'+stamp+'-'+secrets.token_hex(4)+'.box'
            part = VAULT+name+'.part'
            with sealed.open('rb') as data:
                worker.cli(cfg,'dd','of='+part,'status=none',stdin=data,check=True,timeout=600)
            check = worker.cli(cfg,'sha256sum',part,capture_output=True,check=True,timeout=60)
            if check.stdout.split()[0].decode() != digest(sealed):
                sys.exit('Upload verification failed')
            worker.cli(cfg,'mv',part,VAULT+name,check=True,timeout=30)
            last.touch()
            print('Verified backup',name)
            # Only retire our own verified snapshot filenames.
            backups = inventory(cfg)
            if name in backups:
                for old in [x for x in backups if x < name][:-13]:
                    worker.cli(cfg,'rm',VAULT+old,check=True,timeout=30)


if __name__ == '__main__':
    main()
