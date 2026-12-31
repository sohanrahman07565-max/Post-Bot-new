import contextlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'server'))
import worker
import workerBackup as backup


class WorkerTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.tmp = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(worker,'CONFIG',self.tmp/'worker.json'))
        stack.enter_context(patch.object(backup,'KEY',self.tmp/'recovery.key'))
        original_path = os.environ['PATH']
        stack.enter_context(patch.dict(os.environ,dict(HOME=str(self.tmp),DB_PATH=str(self.tmp/'live.db'),
                    AI_KEY_SECRET='test-only'),clear=True))
        os.environ['PATH']=original_path
        old = Path.cwd()
        os.chdir(self.tmp)
        stack.callback(os.chdir,old)

    def test_resume_only_once(self):
        for state in ('paused','stopped','suspended'):
            with patch.object(worker,'api',side_effect=[{'state':state},{},{'state':'running'}]) as api, patch('time.sleep'):
                worker.wake({})
                self.assertEqual(sum(call.args==({},'/start') for call in api.call_args_list),1)
        with patch.object(worker,'api',return_value={'state':'running'}) as api:
            worker.wake({})
            api.assert_called_once_with({})

    def test_backup_round_trip_with_wal_and_failed_authentication(self):
        db = sqlite3.connect('live.db')
        self.addCleanup(db.close)
        db.execute('pragma journal_mode=wal')
        db.execute('create table bot_users(id integer)')
        db.execute('insert into bot_users values (42)')
        db.commit()
        backup.KEY.write_text('0123456789abcdef'*4)
        backup.KEY.chmod(0o600)
        Path('.ai_master.key').write_text('sample master key')
        Path('.env').write_text('BOT_TOKEN=local-test')
        backup.snapshot(self.tmp)
        self.assertNotIn(b'local-test', Path('sealed').read_bytes())
        backup.unpack(self.tmp, self.tmp/'recovered')
        self.assertEqual(Path('recovered/.ai_master.key').read_text(),'sample master key')
        copy = sqlite3.connect('recovered/postmaker.db')
        self.addCleanup(copy.close)
        self.assertEqual(copy.execute('select id from bot_users').fetchone(),(42,))
        with self.assertRaises(SystemExit):
            backup.unpack(self.tmp, self.tmp/'recovered')
        Path('decrypted').unlink()
        backup.KEY.write_text('b'*64)
        with self.assertRaises(subprocess.CalledProcessError):
            backup.unpack(self.tmp,self.tmp/'wrong')
        self.assertFalse(Path('wrong').exists())

    def test_verified_ssh_upload_and_new_vps_download(self):
        backup.KEY.write_text('c'*64)
        backup.KEY.chmod(0o600)
        db = sqlite3.connect('live.db')
        db.execute('create table bot_users(id integer)')
        db.close()
        vault = self.tmp/'vault'
        vault.mkdir()
        def transport(cfg, *args, **kwargs):
            return subprocess.run(args, **kwargs)
        with patch.object(backup,'VAULT',str(vault)+'/'), patch.object(worker,'credentials',return_value={}), patch.object(worker,'wake'), patch.object(worker,'cli',side_effect=transport):
            with patch.object(sys,'argv',['backup','save']):
                backup.main()
            name, = backup.inventory({})
            with patch.object(sys,'argv',['backup','restore',name,'recovery']):
                backup.main()
            self.assertTrue(Path('recovery/postmaker.db').is_file())

    def test_scheduled_backup_never_wakes_paused_worker(self):
        with patch.object(worker,'credentials',return_value={}), patch.object(worker,'api',return_value={'state':'paused'}), patch.object(worker,'wake') as wake, patch.object(sys,'argv',['backup','scheduled']):
            backup.main()
            wake.assert_not_called()

    def test_managed_reconnect_uses_remote_storage_and_no_vps_key(self):
        plan = dict(cwd='/test',relative='users/123/demo',managed=True,name='dark-bot-'+'a'*24,
                    args=['run','--rm','-i','--log-driver=none','--mount','local','dark-team-runner:1','/bin/bash','-c','watch','runner','node index.js'])
        with patch.object(worker,'wake'), patch.object(worker,'sync') as sync, patch.object(worker,'cli',return_value=subprocess.CompletedProcess([],0,b'running\n',b'')) as cli:
            worker.run({'key':'secret-workspace-key'},plan)
            sync.assert_not_called()
            source=cli.call_args.kwargs['input']
            compile(source,'remote','exec')
            self.assertNotIn(b'secret-workspace-key',source)
            self.assertNotIn(b'/test',source)
            self.assertIn(b'/data/dark-runner/projects/',source)
            self.assertIn(b'node index.js',source)


    def test_native_repair_runs_before_start_in_separate_limited_container(self):
        name='dark-bot-'+'b'*24
        plan=dict(cwd='/test',relative='users/123/demo',managed=True,name=name,prepare='probe',
                  args=['run','--rm','-i','--name',name,'--memory=384m','--memory-swap=384m',
                        '--log-driver=none','--mount','local','dark-team-runner:1','/bin/bash','-c','watch','runner','npm start'])
        with patch.object(worker,'wake'), patch.object(worker,'sync'), patch.object(worker,'cli',return_value=subprocess.CompletedProcess([],0,b'exited\n',b'')) as cli:
            worker.run({'key':'private'},plan)
            source=cli.call_args.kwargs['input']
        states=iter(['exited','exited','running'])
        def docker(args,**kw):
            return subprocess.CompletedProcess(args,0,next(states) if args[1]=='inspect' else '')
        with patch.object(subprocess,'run',side_effect=docker) as run, patch.object(subprocess,'call'), self.assertRaises(SystemExit):
            exec(compile(source,'remote','exec'),{})
        build,bot=[call.args[0] for call in run.call_args_list if call.args[0][1]=='run']
        self.assertIn('--memory=1024m',build)
        self.assertIn('--rm',build)
        self.assertIn('probe',build)
        self.assertNotIn('-d',build)
        self.assertIn('--memory=384m',bot)
        self.assertIn('-d',bot)
        self.assertNotIn('probe',bot)


if __name__=='__main__':
    unittest.main()
