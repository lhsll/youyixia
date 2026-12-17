#!/usr/bin/env python3
"""seek-mail-managed-v1. N1-only admin helper; no credential values in output.

Called over pinned SSH. Secrets arrive as an SFTP file inside a mode-0700
staging directory, never as argv/env/stdout. This file does nothing on import.
"""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time

BASE = Path('/opt/seek-mail-notifier')
INIT = Path('/etc/init.d/seek-mail-notifier')
MARKER = '.seek-mail-managed-v1'
SIGNATURE = 'seek-mail-managed-v1'
STAGE_RE = re.compile(r'^\.stage-([a-f0-9]{32})$')
STALE_STAGE_SECONDS = 3600


class ManagedError(Exception):
    pass


def regular(path, limit=2 * 1024 * 1024):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_size > limit:
        raise ManagedError()
    return path


def managed_base():
    info = BASE.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise ManagedError()
    marker = regular(BASE / MARKER, 64)
    if marker.read_text() != SIGNATURE:
        raise ManagedError()
    os.chmod(BASE, 0o700)


def managed_init():
    if INIT.exists() or INIT.is_symlink():
        regular(INIT, 16384)
        if SIGNATURE not in INIT.read_text():
            raise ManagedError()


def init_action(action, required=True):
    result = subprocess.run([str(INIT), action], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=35, check=False)
    if required and result.returncode != 0:
        raise ManagedError()
    return result.returncode == 0


def cleanup_stale_stages(exclude_token):
    now = time.time()
    try:
        entries = list(BASE.iterdir())
    except OSError:
        raise ManagedError()
    for path in entries:
        match = STAGE_RE.fullmatch(path.name)
        if not match or match.group(1) == exclude_token:
            continue
        try:
            info = path.lstat()
        except OSError:
            continue
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            continue
        if now - info.st_mtime < STALE_STAGE_SECONDS:
            continue
        try:
            shutil.rmtree(str(path))
        except OSError:
            raise ManagedError()


def install(token):
    if not re.fullmatch(r'[a-f0-9]{32}', token):
        raise ManagedError()
    managed_base()
    managed_init()
    cleanup_stale_stages(token)
    stage = BASE / ('.stage-' + token)
    info = stage.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise ManagedError()
    os.chmod(stage, 0o700)
    names = ('seek_mail_notifier.py', 'manage.py', 'seek-mail-notifier.init', 'config.json')
    if {p.name for p in stage.iterdir()} != set(names):
        raise ManagedError()
    for name in names:
        regular(stage / name)
        os.chmod(stage / name, 0o600)
    for name in names[:2]:
        compile((stage / name).read_text(), name, 'exec')
    if SIGNATURE not in (stage / 'seek-mail-notifier.init').read_text():
        raise ManagedError()
    # Schema check only; the notifier's --check-config must perform zero network IO.
    checked = subprocess.run([sys.executable, str(stage / names[0]), '--config',
                              str(stage / 'config.json'), '--data-dir', str(BASE / 'data'),
                              '--check-config'], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             timeout=20, check=False)
    if checked.returncode != 0:
        raise ManagedError()
    # Never alter or restart other services. If any managed replacement step fails
    # after stopping our own service, make a best-effort start before returning.
    stopped = False
    try:
        if INIT.exists():
            # A timed-out/nonzero stop can still have stopped our own service.
            stopped = True
            init_action('stop')
        for name in ('seek_mail_notifier.py', 'manage.py', 'config.json'):
            os.replace(str(stage / name), str(BASE / name))
            os.chmod(BASE / name, 0o600)
        init_temp = INIT.parent / ('.seek-mail-notifier-' + token)
        try:
            descriptor = os.open(str(init_temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o700)
            with os.fdopen(descriptor, 'wb') as stream:
                stream.write((stage / 'seek-mail-notifier.init').read_bytes())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(str(init_temp), str(INIT))
            os.chmod(INIT, 0o755)
        finally:
            if init_temp.exists():
                init_temp.unlink()
        (stage / 'seek-mail-notifier.init').unlink()
        stage.rmdir()
        init_action('enable')
        init_action('start')
        if not init_action('running', required=False):
            raise ManagedError()
        return {'installed': True, 'running': True}
    except Exception:
        if stopped:
            try:
                init_action('start', required=False)
            except Exception:
                pass
        raise


def status():
    if not BASE.exists() and not BASE.is_symlink():
        return {'installed': False, 'running': False}
    # Status is strictly read-only (unlike managed_base, it does not chmod anything).
    info = BASE.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise ManagedError()
    marker = regular(BASE / MARKER, 64)
    if marker.read_text() != SIGNATURE:
        raise ManagedError()
    managed_init()
    installed = all((BASE / n).is_file() and not (BASE / n).is_symlink()
                    for n in ('seek_mail_notifier.py', 'manage.py', 'config.json')) and INIT.is_file()
    result = {'installed': installed, 'running': installed and init_action('running', required=False)}
    state_path = BASE / 'data' / 'status.json'
    if state_path.exists():
        regular(state_path, 131072)
        raw = json.loads(state_path.read_text())
        for key in ('sources', 'errors'):
            value = raw.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 64:
                result[key] = value
        value = raw.get('lastCycleAt')
        if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value <= time.time() + 60:
            result['lastCycleAt'] = value
    return result


def remove():
    if not BASE.exists() and not BASE.is_symlink() and not INIT.exists():
        return {'removed': True}
    managed_base()
    managed_init()
    if INIT.exists():
        init_action('stop')
        init_action('disable')
        INIT.unlink()
    # Only this explicitly marked, fixed private directory is removed. Includes
    # credentials, renewed tokens, dedup state and abandoned private staging files.
    shutil.rmtree(str(BASE))
    return {'removed': True}


def main(argv):
    try:
        if len(argv) == 2 and argv[0] == 'install':
            result = install(argv[1])
        elif argv == ['status']:
            result = status()
        elif argv == ['remove']:
            result = remove()
        else:
            raise ManagedError()
        print(json.dumps(result, separators=(',', ':')))
        return 0
    except Exception:
        # Neither traceback nor exception text can reflect a configuration/secret.
        print('{"ok":false,"error":"N1_MANAGED_OPERATION_NOT_CONFIRMED"}')
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
