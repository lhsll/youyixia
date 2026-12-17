#!/usr/bin/env python3
"""Offline-only fresh-source QA. Never reaches N1, Keychain, mail or push APIs.

Load from source text explicitly so an embedded Python's module/bytecode caches
cannot turn a current-source regression run into a stale success.
"""
import sys
import types
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent


def load_source(name, path):
    module = types.ModuleType(name)
    module.__file__ = str(path)
    sys.modules[name] = module
    exec(compile(path.read_text(encoding='utf-8'), str(path), 'exec'), module.__dict__)
    return module


worker = load_source('seek_mail_notifier', HERE / 'seek_mail_notifier.py')
worker_tests = load_source('qa_current_worker_tests', HERE / 'test_seek_mail_notifier.py')
admin_tests = load_source('qa_current_admin_tests', HERE / 'test_manage.py')
# test_manage's importlib loader may use bytecode; replace only its local helper.
admin_tests.m = load_source('qa_current_admin_helper', HERE / 'manage.py')
suite = unittest.TestSuite([
    unittest.defaultTestLoader.loadTestsFromModule(worker_tests),
    unittest.defaultTestLoader.loadTestsFromModule(admin_tests),
])
result = unittest.TextTestRunner(verbosity=2).run(suite)
raise SystemExit(0 if result.wasSuccessful() else 1)
