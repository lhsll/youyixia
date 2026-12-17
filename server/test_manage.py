#!/usr/bin/env python3
"""Offline admin tests. Temporary directories and fake init/subprocess only.
Never reaches /opt, /etc/init.d, N1, SSH, a Keychain or a mailbox.
"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import time
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('seek_mail_managed_admin_test', HERE / 'manage.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class ManagedAdminTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.base = self.root / 'dedicated-service'
        self.init = self.root / 'init' / 'dedicated-service'
        self.init.parent.mkdir()
        self.token = 'a' * 32
        self.patches = [mock.patch.object(m, 'BASE', self.base), mock.patch.object(m, 'INIT', self.init)]
        for patch in self.patches:
            patch.start()
        self.base.mkdir(mode=0o700)
        (self.base / m.MARKER).write_text(m.SIGNATURE)
        self.actions = []
        self.command_calls = []
        self.action_patch = mock.patch.object(m, 'init_action', side_effect=self.action)
        self.action_patch.start()
        self.run_patch = mock.patch.object(m.subprocess, 'run', side_effect=self.run_command)
        self.run_patch.start()

    def tearDown(self):
        self.run_patch.stop()
        self.action_patch.stop()
        for patch in reversed(self.patches):
            patch.stop()
        self.temp.cleanup()

    def action(self, action, required=True):
        self.actions.append(action)
        return True

    def run_command(self, args, **kwargs):
        self.command_calls.append((args, kwargs))
        class Result:
            returncode = 0
        return Result()

    def stage(self):
        stage = self.base / ('.stage-' + self.token)
        stage.mkdir(mode=0o700)
        (stage / 'seek_mail_notifier.py').write_text('# worker fixture, never execute\n')
        (stage / 'manage.py').write_text('# admin fixture, never execute\n')
        (stage / 'config.json').write_text('{"secret":"SYNTHETIC_DO_NOT_LOG"}')
        (stage / 'seek-mail-notifier.init').write_text('# ' + m.SIGNATURE + '\n')
        return stage

    def installed(self):
        for name in ('seek_mail_notifier.py', 'manage.py', 'config.json'):
            (self.base / name).write_text('# fixture\n')
        self.init.write_text('# ' + m.SIGNATURE)

    def test_valid_install_uses_schema_only_then_own_service(self):
        self.stage()
        result = m.install(self.token)
        self.assertTrue(result['installed'] and result['running'])
        self.assertEqual(self.actions, ['enable', 'start', 'running'])
        args, kwargs = self.command_calls[0]
        self.assertIn('--check-config', args)
        self.assertNotIn('SYNTHETIC_DO_NOT_LOG', str(args))
        self.assertEqual(kwargs['stdout'], m.subprocess.DEVNULL)
        self.assertEqual(kwargs['stderr'], m.subprocess.DEVNULL)
        self.assertEqual(stat.S_IMODE((self.base / 'config.json').stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.base.stat().st_mode), 0o700)
        self.assertFalse((self.base / ('.stage-' + self.token)).exists())

    def test_old_private_stages_are_removed_before_install(self):
        stale = self.base / ('.stage-' + 'b' * 32)
        stale.mkdir(mode=0o700)
        (stale / 'config.json').write_text('SYNTHETIC_STALE_SECRET')
        old = time.time() - m.STALE_STAGE_SECONDS - 1
        os.utime(stale, (old, old))
        self.stage()
        m.install(self.token)
        self.assertFalse(stale.exists())

    def test_stale_cleanup_keeps_fresh_unrelated_and_symlink_targets(self):
        fresh = self.base / ('.stage-' + 'c' * 32)
        fresh.mkdir()
        neighbor = self.root / 'unrelated'
        neighbor.mkdir()
        (neighbor / 'keep').write_text('keep')
        link = self.base / ('.stage-' + 'd' * 32)
        link.symlink_to(neighbor, target_is_directory=True)
        unmarked = self.base / '.stage-not-a-token'
        unmarked.mkdir()
        m.cleanup_stale_stages(self.token)
        self.assertTrue(fresh.exists())
        self.assertTrue(link.is_symlink())
        self.assertTrue(unmarked.exists())
        self.assertEqual((neighbor / 'keep').read_text(), 'keep')

    def test_existing_service_only_is_stopped_and_started(self):
        self.installed(); self.stage()
        m.install(self.token)
        self.assertEqual(self.actions, ['stop', 'enable', 'start', 'running'])
        self.assertFalse(any('magpie' in str(call) for call in self.command_calls))

    def test_marker_must_match_exact_signature(self):
        (self.base / m.MARKER).write_text('unrelated-directory')
        with self.assertRaises(m.ManagedError):
            m.remove()
        self.assertTrue(self.base.exists())
        self.assertEqual(self.actions, [])

    def test_symlink_base_is_refused(self):
        old_base = self.base
        link = self.root / 'symlink-service'
        link.symlink_to(old_base, target_is_directory=True)
        with mock.patch.object(m, 'BASE', link):
            with self.assertRaises(m.ManagedError):
                m.remove()
        self.assertTrue(old_base.exists())
        self.assertEqual(self.actions, [])

    def test_foreign_init_is_not_stopped_or_replaced(self):
        self.init.write_text('# unrelated service')
        self.stage()
        with self.assertRaises(m.ManagedError):
            m.install(self.token)
        self.assertEqual(self.init.read_text(), '# unrelated service')
        self.assertEqual(self.actions, [])

    def test_unexpected_stage_file_is_refused_before_commands(self):
        stage = self.stage(); (stage / 'unrelated').write_text('keep')
        with self.assertRaises(m.ManagedError):
            m.install(self.token)
        self.assertEqual(self.command_calls, [])
        self.assertEqual(self.actions, [])

    def test_partial_stop_failure_attempts_only_own_service_restart(self):
        self.installed(); self.stage()
        def action(name, required=True):
            self.actions.append(name)
            if name == 'stop':
                raise m.ManagedError()
            return True
        with mock.patch.object(m, 'init_action', side_effect=action):
            with self.assertRaises(m.ManagedError):
                m.install(self.token)
        self.assertEqual(self.actions, ['stop', 'start'])

    def test_replacement_failure_attempts_only_own_service_restart(self):
        self.installed(); self.stage()
        real_replace = os.replace
        def replace(source, destination):
            if str(source).endswith('/config.json'):
                raise OSError('SYNTHETIC_DO_NOT_LOG')
            return real_replace(source, destination)
        with mock.patch.object(m.os, 'replace', side_effect=replace):
            with self.assertRaises(OSError):
                m.install(self.token)
        self.assertEqual(self.actions, ['stop', 'start'])

    def test_status_only_returns_whitelisted_scalars_and_does_not_chmod(self):
        self.installed()
        data = self.base / 'data'; data.mkdir()
        (data / 'status.json').write_text(json.dumps({'sources': 2, 'errors': 1, 'lastCycleAt': 1700000000, 'secret': 'SYNTHETIC_DO_NOT_LOG'}))
        with mock.patch.object(m.os, 'chmod', side_effect=AssertionError('status mutated file mode')):
            value = m.status()
        self.assertEqual(set(value), {'installed', 'running', 'sources', 'errors', 'lastCycleAt'})
        self.assertNotIn('SYNTHETIC_DO_NOT_LOG', json.dumps(value))
        self.assertEqual(self.actions, ['running'])

    def test_remove_only_dedicated_directory_and_init(self):
        self.installed()
        neighbor = self.root / 'unrelated'; neighbor.mkdir(); (neighbor / 'keep').write_text('keep')
        self.assertTrue(m.remove()['removed'])
        self.assertFalse(self.base.exists()); self.assertFalse(self.init.exists())
        self.assertEqual((neighbor / 'keep').read_text(), 'keep')
        self.assertEqual(self.actions, ['stop', 'disable'])

    def test_top_level_failure_never_prints_exception_or_secret(self):
        out = io.StringIO()
        with mock.patch.object(m, 'status', side_effect=ValueError('SYNTHETIC_DO_NOT_LOG')):
            with contextlib.redirect_stdout(out):
                code = m.main(['status'])
        self.assertEqual(code, 1)
        self.assertNotIn('SYNTHETIC_DO_NOT_LOG', out.getvalue())
        self.assertEqual(json.loads(out.getvalue())['error'], 'N1_MANAGED_OPERATION_NOT_CONFIRMED')


if __name__ == '__main__':
    unittest.main(verbosity=2)
