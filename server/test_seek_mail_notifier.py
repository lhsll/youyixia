#!/usr/bin/env python3
"""Offline tests for seek_mail_notifier.py.

Only fake HTTP, fake IMAP sockets, and temporary directories are used.  No real
Keychain, config, mailbox, push service, or N1 connection is touched.
"""

import contextlib
import datetime
import io
import json
import logging
import os
import socket
import stat
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import seek_mail_notifier as n  # noqa: E402

NOW = 1_700_000_000


def iso(epoch):
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def config_dict(accounts=None, seek=None, devices=None, enabled=True):
    data = {
        "version": 1,
        "enabled": enabled,
        "intervalSeconds": 120,
        "push": {"key": "push-secret", "deviceIds": [] if devices is None else devices},
        "accounts": [] if accounts is None else accounts,
    }
    if seek is not None:
        data["seek"] = {"apiKey": seek}
    return data


def imap_account(generation="g1", account_id="acct-1", address="person@example.com"):
    return {
        "id": account_id,
        "provider": "imap",
        "address": address,
        "generation": generation,
        "imap": {"host": "imap.example.com", "port": 993},
        "password": "SECRET_PASSWORD",
    }


def microsoft_account(access="old-access", refresh="old-refresh", expires_at=None, generation="g1"):
    return {
        "id": "ms-1",
        "provider": "microsoft",
        "address": "person@example.com",
        "generation": generation,
        "clientId": "12345678-1234-1234-1234-123456789012",
        "accessToken": access,
        "refreshToken": refresh,
        "expiresAt": NOW * 1000 + 3600 * 1000 if expires_at is None else expires_at,
    }


def snapshot(uidvalidity=77, messages=()):
    return n.ImapSnapshot(uidvalidity=uidvalidity, exists=len(messages), messages=tuple(messages))


class HttpResponseFactory:
    pass


def json_response(status, value):
    return n.HttpResponse(status=status, headers={"content-type": "application/json"}, body=json.dumps(value).encode("utf-8"))


def push_ok(target=1, statuses=("sent",), ok=True):
    return json_response(
        200,
        {
            "ok": ok,
            "data": {
                "target_devices": target,
                "results": [{"status": status} for status in statuses],
            },
        },
    )


def ok_handler(url, method, headers, body):
    """Provider-neutral success; push uses the documented delivery fixture."""
    if url == n.PUSH_URL:
        return push_ok()
    return json_response(200, {})


class FakeHttp:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def request(self, url, method="GET", headers=None, body=None):
        self.calls.append({"url": url, "method": method, "headers": dict(headers or {}), "body": body})
        return self.handler(url, method, headers or {}, body)


class FakeImap:
    def __init__(self, snapshots, error=None, owner=None):
        self.snapshots = list(snapshots)
        self.error = error
        self.owner = owner
        self.credentials = []
        self.polls = 0

    def set_credentials(self, address, password):
        self.credentials.append((address, password))

    def poll_inbox(self, limit=150):
        self.polls += 1
        if self.error is not None:
            raise self.error
        if self.owner is not None:
            index = min(self.owner.index, len(self.owner.snapshots) - 1)
            self.owner.index += 1
            return self.owner.snapshots[index]
        index = min(self.polls - 1, len(self.snapshots) - 1)
        return self.snapshots[index]


class SequenceImapFactory:
    def __init__(self, snapshots, error=None):
        self.snapshots = list(snapshots)
        self.error = error
        self.index = 0
        self.clients = []

    def __call__(self, host, port):
        client = FakeImap(self.snapshots, self.error, owner=self)
        self.clients.append((host, port, client))
        return client


class FakeResponse:
    def __init__(self, status, headers=None, body=b""):
        self.status = status
        self.headers = headers or {}
        self.body = body
        self.read_calls = 0

    def read(self, amount=-1):
        self.read_calls += 1
        if amount is None or amount < 0:
            return self.body
        return self.body[:amount]


class FakeConnection:
    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error
        self.calls = []
        self.closed = False

    def request(self, method, path, body=None, headers=None):
        if self.error is not None:
            raise self.error
        self.calls.append((method, path, body, dict(headers or {})))

    def getresponse(self):
        return self.response

    def close(self):
        self.closed = True


class FakeContext:
    def wrap_socket(self, raw, server_hostname=None):
        self.server_hostname = server_hostname
        return raw


class FakeSocket:
    def __init__(self, chunks):
        self.chunks = list(chunks)
        self.sent = []
        self.timeout = None
        self.closed = False

    def recv(self, amount):
        if not self.chunks:
            return b""
        return self.chunks.pop(0)

    def sendall(self, data):
        self.sent.append(data)

    def settimeout(self, value):
        self.timeout = value

    def close(self):
        self.closed = True


class NotifierTestCase(unittest.TestCase):
    def setUp(self):
        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.data_dir = os.path.join(self.temporary.name, "data")
        n.ensure_data_dir(self.data_dir)

    def state(self):
        path = os.path.join(self.data_dir, n.STATE_FILE)
        if not os.path.exists(path):
            return None
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)

    def state_bytes(self):
        path = os.path.join(self.data_dir, n.STATE_FILE)
        if not os.path.exists(path):
            return None
        with open(path, "rb") as handle:
            return handle.read()

    def notifier(self, config, http, factory=None, now=NOW):
        current = [now]

        def clock():
            return current[0]

        instance = n.Notifier(config, self.data_dir, http=http, imap_factory=factory, now=clock)
        return instance, current

    def push_calls(self, http):
        return [call for call in http.calls if call["url"] == n.PUSH_URL]


class ConfigTests(unittest.TestCase):
    def test_valid_config_and_empty_devices(self):
        config = n.validate_config(config_dict(devices=[]))
        self.assertEqual(config.interval_seconds, 120)
        self.assertEqual(config.device_ids, ())
        self.assertNotIn("push-secret", repr(config))

    def test_bad_version_does_not_echo_secret(self):
        data = config_dict(seek="sk_live_SUPER_SECRET")
        data["version"] = 2
        with self.assertRaises(n.ConfigError) as raised:
            n.validate_config(data)
        self.assertEqual(raised.exception.field, "version")
        self.assertNotIn("SUPER_SECRET", str(raised.exception))

    def test_missing_password_field_only(self):
        account = imap_account()
        del account["password"]
        with self.assertRaises(n.ConfigError) as raised:
            n.validate_config(config_dict(accounts=[account]))
        self.assertEqual(raised.exception.field, "accounts[0].password")
        self.assertNotIn("SECRET_PASSWORD", str(raised.exception))

    def test_push_key_limit_matches_client(self):
        data = config_dict()
        data['push']['key'] = 'a' * 4096
        self.assertEqual(len(n.validate_config(data).push_key), 4096)
        data['push']['key'] += 'a'
        with self.assertRaises(n.ConfigError) as raised:
            n.validate_config(data)
        self.assertEqual(raised.exception.field, 'push.key')

    def test_push_key_requires_printable_ascii(self):
        for value in ('push-密钥', 'push key'):
            data = config_dict()
            data['push']['key'] = value
            with self.assertRaises(n.ConfigError) as raised:
                n.validate_config(data)
            self.assertEqual(raised.exception.field, 'push.key')

    def test_bad_device_uuid(self):
        with self.assertRaises(n.ConfigError) as raised:
            n.validate_config(config_dict(devices=["not-a-uuid"]))
        self.assertEqual(raised.exception.field, "push.deviceIds[0]")

    def test_imap_accepts_any_valid_direct_tls_port(self):
        for port in (993, 143, 1993, 6655):
            account = imap_account()
            account["imap"]["port"] = port
            config = n.validate_config(config_dict(accounts=[account]))
            self.assertEqual(config.accounts[0].imap_port, port)

    def test_imap_rejects_out_of_range_port(self):
        for port in (0, 65536):
            account = imap_account()
            account["imap"]["port"] = port
            with self.assertRaises(n.ConfigError) as raised:
                n.validate_config(config_dict(accounts=[account]))
            self.assertEqual(raised.exception.field, "accounts[0].imap.port")

    def test_config_permissions_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(config_dict(), handle)
            os.chmod(path, 0o644)
            with self.assertRaises(n.ConfigError) as raised:
                n.load_config(path)
            self.assertEqual(raised.exception.reason, "permissions")


class SeekTests(NotifierTestCase):
    def test_non_inbox_rows_do_not_affect_baseline_and_missing_flag_is_not_unread(self):
        rows = [
            {"id": 1, "mailboxId": 1, "isRead": False, "receivedAt": iso(NOW + 10), "folderId": 8},
            {"id": 2, "mailboxId": 1, "isRead": False, "receivedAt": iso(NOW + 10), "status": "archived"},
            {"id": 3, "mailboxId": 1, "isRead": False, "receivedAt": iso(NOW + 10), "status": "spam"},
            {"id": 4, "mailboxId": 1, "receivedAt": iso(NOW + 10)},
            {"id": 5, "mailboxId": 1, "isRead": "false", "receivedAt": iso(NOW + 10)},
            {"id": 6, "mailboxId": 1, "isRead": False, "receivedAt": iso(NOW + 10)},
        ]
        http = FakeHttp(lambda url, *args: json_response(200, {"data": [{"id": 1}] if url.endswith('/mailboxes') else rows}))
        batches, errors = n.poll_seek('sk_live_SECRET', http, NOW + 120)
        self.assertEqual(errors, [])
        self.assertEqual([row.message_id for row in batches[0].messages], ['4', '5', '6'])
        self.assertEqual([row.is_read for row in batches[0].messages], [True, True, False])
        state, count, _ = n.apply_batches(n._empty_state(), [n.SourceBatch(source_key=batches[0].source_key, generation=batches[0].generation, partition=batches[0].partition, messages=())], NOW)
        _, count, _ = n.apply_batches(state, batches, NOW + 120)
        self.assertEqual(count, 1)

    def test_baseline_accepts_small_clock_skew_without_repeating_seen_mail(self):
        source = n.SourceBatch(
            source_key='imap:clock',
            generation='g1',
            partition='imap:1',
            messages=(n.MailObservation(message_id='uid:1', is_read=False, received_at=NOW - 60),),
        )
        state, count, baselines = n.apply_batches(n._empty_state(), [source], NOW)
        self.assertEqual((count, baselines), (0, 1))
        newer = n.SourceBatch(
            source_key='imap:clock',
            generation='g1',
            partition='imap:1',
            messages=(
                n.MailObservation(message_id='uid:1', is_read=False, received_at=NOW - 60),
                n.MailObservation(message_id='uid:2', is_read=False, received_at=NOW - 30),
            ),
        )
        _, count, baselines = n.apply_batches(state, [newer], NOW + 120)
        self.assertEqual((count, baselines), (1, 0))

    def test_source_budget_bounds_seek_requests(self):
        http = FakeHttp(lambda url, *args: json_response(200, {"data": [{"id": n} for n in range(1, 6)] if url.endswith('/mailboxes') else []}))
        batches, errors = n.poll_seek('sk_live_SECRET', http, NOW, max_mailboxes=2)
        self.assertEqual(len(batches), 2)
        self.assertIn(('seek', 'source_budget'), errors)
        self.assertEqual(len(http.calls), 3)

    def test_external_sources_keep_budget_when_seek_directory_is_large(self):
        accounts = [imap_account(account_id='a'), imap_account(account_id='b')]
        config = n.validate_config(config_dict(accounts=accounts, seek='sk_live_SECRET'))
        factory = SequenceImapFactory([snapshot(77, ())])
        http = FakeHttp(lambda *args: self.fail('fake poll_seek should intercept all Seek calls'))
        notifier, _ = self.notifier(config, http, factory)
        with mock.patch.object(n, 'poll_seek', return_value=([], [])) as poll:
            report = notifier.run_once()
        self.assertEqual(poll.call_args.kwargs['max_mailboxes'], n.MAX_SOURCES - 2)
        self.assertEqual(report.sources, 2)

    def test_mailbox_and_inbox_contract_and_privacy(self):
        config = n.validate_config(config_dict(seek="sk_live_SECRET"))

        def handler(url, method, headers, body):
            parsed = urllib.parse.urlsplit(url)
            if parsed.path == "/openapi/v1/mailboxes":
                return json_response(200, {"data": [{"id": 1}, {"id": 2}]})
            query = urllib.parse.parse_qs(parsed.query)
            if query.get("mailbox_id") == ["1"]:
                return json_response(
                    200,
                    {
                        "data": [
                            {
                                "id": 10,
                                "mailboxId": 1,
                                "isRead": True,
                                "receivedAt": iso(NOW),
                                "subject": "SUBJECT_MARKER",
                                "bodyText": "BODY_MARKER",
                                "fromAddress": "sender@example.com",
                            }
                        ],
                        "pagination": {"total": 1, "limit": 50, "offset": 0},
                    },
                )
            return json_response(200, {"data": None, "pagination": {"total": 0, "limit": 50, "offset": 0}})

        http = FakeHttp(handler)
        notifier, _clock = self.notifier(config, http)
        report = notifier.run_once()

        self.assertEqual(report.count, 0)
        self.assertEqual(report.push, "skipped")
        self.assertEqual(report.sources, 2)
        mails = [call for call in http.calls if call["url"].startswith(n.SEEK_BASE + "/mails")]
        self.assertEqual(len(mails), 2)
        for call in mails:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(call["url"]).query)
            self.assertEqual(query["folder"], ["inbox"])
            self.assertEqual(query["limit"], ["50"])
            self.assertEqual(query["offset"], ["0"])
        self.assertFalse(any("offset=50" in call["url"] for call in http.calls))

        raw = self.state_bytes().decode("utf-8")
        self.assertNotIn("SUBJECT_MARKER", raw)
        self.assertNotIn("BODY_MARKER", raw)
        self.assertNotIn("sender@example.com", raw)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.data_dir, n.STATE_FILE)).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.data_dir).st_mode), 0o700)

    def test_seek_mailbox_error_is_isolated(self):
        config = n.validate_config(config_dict(seek="sk_live_SECRET"))

        def handler(url, method, headers, body):
            if url == n.PUSH_URL:
                return push_ok()
            parsed = urllib.parse.urlsplit(url)
            if parsed.path == "/openapi/v1/mailboxes":
                return json_response(200, {"data": [{"id": 1}, {"id": 2}]})
            query = urllib.parse.parse_qs(parsed.query)
            if query.get("mailbox_id") == ["1"]:
                return json_response(500, {"error": "SECRET_BODY"})
            return json_response(
                200,
                {
                    "data": [
                        {
                            "id": 20,
                            "mailboxId": 2,
                            "isRead": True,
                            "receivedAt": iso(NOW),
                        }
                    ],
                    "pagination": {"total": 1, "limit": 50, "offset": 0},
                },
            )

        http = FakeHttp(handler)
        notifier, clock = self.notifier(config, http)
        first = notifier.run_once()
        self.assertEqual(first.count, 0)
        self.assertIn(("seek-mailbox:0", "server"), first.errors)
        clock[0] = NOW + 120
        # The second mailbox gets a new unread message.
        def second_handler(url, method, headers, body):
            if url == n.PUSH_URL:
                return push_ok()
            parsed = urllib.parse.urlsplit(url)
            if parsed.path == "/openapi/v1/mailboxes":
                return json_response(200, {"data": [{"id": 1}, {"id": 2}]})
            query = urllib.parse.parse_qs(parsed.query)
            if query.get("mailbox_id") == ["1"]:
                return json_response(500, {})
            return json_response(
                200,
                {
                    "data": [
                        {"id": 20, "mailboxId": 2, "isRead": True, "receivedAt": iso(NOW)},
                        {"id": 21, "mailboxId": 2, "isRead": False, "receivedAt": iso(NOW + 60)},
                    ],
                    "pagination": {"total": 2, "limit": 50, "offset": 0},
                },
            )

        http.handler = second_handler
        second = notifier.run_once()
        self.assertEqual(second.count, 1)
        self.assertIn(("seek-mailbox:0", "server"), second.errors)
        self.assertEqual(len(self.push_calls(http)), 1)


class BaselineTests(NotifierTestCase):
    def test_empty_inbox_establishes_baseline_then_new_mail(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([snapshot(77, ())])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        first = notifier.run_once()
        self.assertEqual(first.count, 0)
        self.assertEqual(first.baselines, 1)
        self.assertEqual(first.sources, 1)

        factory.snapshots = [snapshot(77, (n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW + 10),))]
        clock[0] = NOW + 120
        second = notifier.run_once()
        self.assertEqual(second.count, 1)
        self.assertEqual(second.push, "sent")
        self.assertEqual(len(self.push_calls(http)), 1)

    def test_dedupe_and_read_messages(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),)),
            snapshot(77, (
                n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),
                n.ImapMessage(uid=2, is_read=False, is_flagged=False, received_at=NOW + 30),
            )),
            snapshot(77, (
                n.ImapMessage(uid=1, is_read=True, is_flagged=False, received_at=NOW),
                n.ImapMessage(uid=2, is_read=False, is_flagged=False, received_at=NOW + 30),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        self.assertEqual(notifier.run_once().count, 0)
        clock[0] = NOW + 120
        second = notifier.run_once()
        self.assertEqual(second.count, 1)
        clock[0] = NOW + 240
        third = notifier.run_once()
        self.assertEqual(third.count, 0)
        self.assertEqual(len(self.push_calls(http)), 1)

    def test_generation_change_rebaselines(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),)),
            snapshot(77, (
                n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),
                n.ImapMessage(uid=2, is_read=False, is_flagged=False, received_at=NOW + 60),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        self.assertEqual(notifier.run_once().count, 0)

        changed_account = imap_account(generation="g2")
        changed = n.validate_config(config_dict(accounts=[changed_account]))
        clock[0] = NOW + 120
        second_notifier, _ = self.notifier(changed, http, factory, now=NOW + 120)
        report = second_notifier.run_once()
        self.assertEqual(report.count, 0)
        self.assertEqual(report.baselines, 1)

    def test_imap_uidvalidity_change_rebaselines(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),)),
            snapshot(78, (
                n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),
                n.ImapMessage(uid=2, is_read=False, is_flagged=False, received_at=NOW + 60),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        self.assertEqual(notifier.run_once().count, 0)
        clock[0] = NOW + 120
        report = notifier.run_once()
        self.assertEqual(report.count, 0)
        self.assertEqual(report.baselines, 1)

    def test_seven_day_gap_rebaselines(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),)),
            snapshot(77, (
                n.ImapMessage(uid=1, is_read=False, is_flagged=False, received_at=NOW),
                n.ImapMessage(uid=2, is_read=False, is_flagged=False, received_at=NOW + 7 * 86400 + 60),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        self.assertEqual(notifier.run_once().count, 0)
        clock[0] = NOW + 7 * 86400 + 1
        report = notifier.run_once()
        self.assertEqual(report.count, 0)
        self.assertEqual(report.baselines, 1)

    def test_account_error_isolation_and_backoff(self):
        first = imap_account(account_id="acct-1")
        second = imap_account(account_id="acct-2")
        config = n.validate_config(config_dict(accounts=[first, second]))

        class Flaky:
            def __init__(self):
                self.calls = 0

            def __call__(self, host, port):
                self.calls += 1
                if self.calls in (2, 4):
                    return FakeImap([], error=n.PollError("auth"))
                if self.calls == 1:
                    return FakeImap([snapshot(77, (n.ImapMessage(1, True, False, NOW),))])
                return FakeImap([snapshot(77, (
                    n.ImapMessage(1, True, False, NOW),
                    n.ImapMessage(2, False, False, NOW + 30),
                ))])


        factory = Flaky()
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        first_report = notifier.run_once()
        self.assertEqual(first_report.count, 0)
        self.assertIn(("account:1", "auth"), first_report.errors)
        self.assertNotIn("SECRET_PASSWORD", json.dumps(first_report.redacted()))

        # The failed account is backed off; the healthy account can still notify.
        clock[0] = NOW + 120
        second_report = notifier.run_once()
        self.assertEqual(second_report.count, 1)
        self.assertIn(("account:1", "backoff"), second_report.errors)


class StateTests(NotifierTestCase):
    def test_state_save_failure_never_pushes(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, True, False, NOW),)),
            snapshot(77, (
                n.ImapMessage(1, True, False, NOW),
                n.ImapMessage(2, False, False, NOW + 30),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        self.assertEqual(notifier.run_once().count, 0)
        before = self.state_bytes()
        clock[0] = NOW + 120
        with mock.patch.object(n, "atomic_write_json", side_effect=n.StorageError("disk")):
            with self.assertRaises(n.StorageError):
                notifier.run_once()
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual(self.push_calls(http), [])

    def test_corrupt_state_fails_closed_and_is_not_overwritten(self):
        path = os.path.join(self.data_dir, n.STATE_FILE)
        with open(path, "wb") as handle:
            handle.write(b"{not-json")
        os.chmod(path, 0o600)
        before = self.state_bytes()
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([snapshot(77, ())])
        http = FakeHttp(lambda *args: self.fail("network must not be used"))
        notifier, _clock = self.notifier(config, http, factory)
        with self.assertRaises(n.StateCorrupt):
            notifier.run_once()
        self.assertEqual(self.state_bytes(), before)
        self.assertEqual(http.calls, [])

    def test_seen_truncation_keeps_newest_hashes(self):
        messages = tuple(
            n.MailObservation(message_id="m%d" % index, is_read=True, received_at=NOW + index)
            for index in range(n.MAX_SEEN + 50)
        )
        state, _count, _baselines = n.apply_batches(
            n._empty_state(),
            [n.SourceBatch(source_key="test", generation="g", partition="p", messages=messages)],
            NOW + n.MAX_SEEN + 50,
        )
        entry = next(iter(state["sources"].values()))
        self.assertEqual(len(entry["seen"]), n.MAX_SEEN)
        newest = n._message_hash("test", "p", "m%d" % (n.MAX_SEEN + 49), NOW + n.MAX_SEEN + 49)
        self.assertIn(newest, entry["seen"])

    def test_status_json_contains_counts_only(self):
        config = n.validate_config(config_dict(accounts=[imap_account(address="private@example.com")]))
        factory = SequenceImapFactory([snapshot(77, ())])
        http = FakeHttp(ok_handler)
        notifier, _clock = self.notifier(config, http, factory)
        notifier.run_once()
        path = os.path.join(self.data_dir, n.STATUS_FILE)
        with open(path, "r", encoding="utf-8") as handle:
            raw = handle.read()
        payload = json.loads(raw)
        self.assertEqual(payload["sources"], 1)
        self.assertEqual(payload["errors"], 0)
        self.assertGreater(payload["lastCycleAt"], 0)
        self.assertNotIn("private@example.com", raw)
        self.assertNotIn("SECRET_PASSWORD", raw)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)

    def test_state_contains_only_hashes_and_times(self):
        config = n.validate_config(config_dict(accounts=[imap_account(address="private@example.com")]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, False, False, NOW),)),
        ])
        http = FakeHttp(ok_handler)
        notifier, _clock = self.notifier(config, http, factory)
        notifier.run_once()
        raw = self.state_bytes().decode("utf-8")
        self.assertNotIn("private@example.com", raw)
        self.assertNotIn("SECRET_PASSWORD", raw)
        state = self.state()
        for key, entry in state["sources"].items():
            self.assertRegex(key, r"^[a-f0-9]{64}$")
            self.assertRegex(entry["generationHash"], r"^[a-f0-9]{32}$")
            self.assertRegex(entry["partitionHash"], r"^[a-f0-9]{32}$")
            for seen in entry["seen"]:
                self.assertRegex(seen, r"^[a-f0-9]{64}$")


class GraphTests(NotifierTestCase):
    def test_unknown_legacy_token_file_is_not_reused_or_overwritten(self):
        path = os.path.join(self.data_dir, n.TOKEN_FILE)
        raw = json.dumps({"version": 1, "accounts": {"a" * 32: {"accessToken": "OLD_SYNTHETIC"}}}).encode('utf-8')
        with open(path, 'wb') as handle:
            handle.write(raw)
        os.chmod(path, 0o600)
        store = n.TokenStore(self.data_dir)
        with self.assertRaises(n.StateCorrupt):
            store.load([('ms-1', 'g2')])
        with open(path, 'rb') as handle:
            self.assertEqual(handle.read(), raw)

    def test_token_rotation_is_persisted_without_touching_config(self):
        config_path = os.path.join(self.temporary.name, "config.json")
        data = config_dict(accounts=[microsoft_account(expires_at=NOW * 1000 - 1000)])
        with open(config_path, "w", encoding="utf-8") as handle:
            json.dump(data, handle)
        os.chmod(config_path, 0o600)
        with open(config_path, "rb") as handle:
            before = handle.read()

        token_bodies = []
        graph_headers = []

        def handler(url, method, headers, body):
            if url == n.TOKEN_URL:
                token_bodies.append(body)
                return json_response(
                    200,
                    {"access_token": "new-access", "refresh_token": "new-refresh", "expires_in": 3600},
                )
            if "/me/mailFolders/inbox/messages" in url:
                graph_headers.append(headers)
                return json_response(200, {"value": []})
            if url == n.PUSH_URL:
                return push_ok()
            self.fail("unexpected URL")

        http = FakeHttp(handler)
        config = n.validate_config(data)
        notifier, clock = self.notifier(config, http)
        report = notifier.run_once()
        self.assertEqual(report.count, 0)
        token_path = os.path.join(self.data_dir, n.TOKEN_FILE)
        self.assertEqual(stat.S_IMODE(os.stat(token_path).st_mode), 0o600)
        with open(token_path, "r", encoding="utf-8") as handle:
            tokens = json.loads(handle.read())
        record = tokens["accounts"][n.TokenStore.identity_key("ms-1", "g1")]
        self.assertEqual(record["accessToken"], "new-access")
        self.assertEqual(record["refreshToken"], "new-refresh")
        with open(config_path, "rb") as handle:
            self.assertEqual(handle.read(), before)
        self.assertEqual(len(token_bodies), 1)
        form = urllib.parse.parse_qs(token_bodies[0].decode("utf-8"))
        self.assertEqual(form["scope"], ["offline_access User.Read Mail.Read"])
        self.assertEqual(form["grant_type"], ["refresh_token"])
        self.assertNotIn("client_secret", form)
        self.assertNotIn("Mail.ReadWrite", token_bodies[0].decode("utf-8"))

        # A restart uses the persisted access token and performs no refresh.
        clock[0] = NOW + 30
        restarted, _ = self.notifier(config, http, now=NOW + 30)
        restarted.run_once()
        self.assertEqual(len(token_bodies), 1)
        self.assertEqual(graph_headers[-1]["Authorization"], "Bearer new-access")

    def test_reconnect_generation_prunes_and_does_not_reuse_old_token(self):
        first_data = config_dict(accounts=[microsoft_account(expires_at=NOW * 1000 - 1000)])
        first_config = n.validate_config(first_data)
        token_bodies = []

        def first_handler(url, method, headers, body):
            if url == n.TOKEN_URL:
                token_bodies.append(body)
                return json_response(200, {"access_token": "old-access-2", "refresh_token": "old-refresh-2", "expires_in": 3600})
            if "/me/mailFolders/inbox/messages" in url:
                return json_response(200, {"value": []})
            self.fail("unexpected URL")

        first, _clock = self.notifier(first_config, FakeHttp(first_handler))
        first.run_once()
        token_path = os.path.join(self.data_dir, n.TOKEN_FILE)
        with open(token_path, "r", encoding="utf-8") as handle:
            seeded = json.loads(handle.read())
        old_key = n.TokenStore.identity_key("ms-1", "g1")
        self.assertIn(old_key, seeded["accounts"])

        reconnect = n.validate_config(
            config_dict(
                accounts=[
                    microsoft_account(
                        access="stale-access",
                        refresh="second-refresh",
                        expires_at=NOW * 1000 - 1000,
                        generation="g2",
                    )
                ]
            )
        )
        reconnect_bodies = []

        def second_handler(url, method, headers, body):
            if url == n.TOKEN_URL:
                reconnect_bodies.append(body)
                return json_response(200, {"access_token": "second-access-2", "refresh_token": "second-refresh-2", "expires_in": 3600})
            if "/me/mailFolders/inbox/messages" in url:
                return json_response(200, {"value": []})
            self.fail("unexpected URL")

        second, _ = self.notifier(reconnect, FakeHttp(second_handler), now=NOW + 60)
        second.run_once()
        form = urllib.parse.parse_qs(reconnect_bodies[0].decode("utf-8"))
        self.assertEqual(form["refresh_token"], ["second-refresh"])
        self.assertNotIn("old-refresh-2", reconnect_bodies[0].decode("utf-8"))
        with open(token_path, "r", encoding="utf-8") as handle:
            after = json.loads(handle.read())
        self.assertEqual(set(after["accounts"]), {n.TokenStore.identity_key("ms-1", "g2")})
        self.assertNotIn(old_key, after["accounts"])

    def test_removed_microsoft_account_prunes_tokens(self):
        seed_data = config_dict(accounts=[microsoft_account(expires_at=NOW * 1000 - 1000)])
        seed_config = n.validate_config(seed_data)

        def seed_handler(url, method, headers, body):
            if url == n.TOKEN_URL:
                return json_response(200, {"access_token": "seed-access", "refresh_token": "seed-refresh", "expires_in": 3600})
            if "/me/mailFolders/inbox/messages" in url:
                return json_response(200, {"value": []})
            self.fail("unexpected URL")

        seed, _ = self.notifier(seed_config, FakeHttp(seed_handler))
        seed.run_once()
        token_path = os.path.join(self.data_dir, n.TOKEN_FILE)
        with open(token_path, "r", encoding="utf-8") as handle:
            self.assertTrue(json.loads(handle.read())["accounts"])

        empty_config = n.validate_config(config_dict(accounts=[]))
        empty, _ = self.notifier(empty_config, FakeHttp(lambda *args: self.fail("no network expected")), now=NOW + 60)
        empty.run_once()
        with open(token_path, "r", encoding="utf-8") as handle:
            after = json.loads(handle.read())
        self.assertEqual(after["accounts"], {})

    def test_graph_401_refreshes_once(self):
        config = n.validate_config(config_dict(accounts=[microsoft_account()]))
        graph_calls = []
        token_calls = []

        def handler(url, method, headers, body):
            if url == n.TOKEN_URL:
                token_calls.append(body)
                return json_response(200, {"access_token": "fresh", "expires_in": 3600})
            if "/me/mailFolders/inbox/messages" in url:
                graph_calls.append(headers)
                if len(graph_calls) == 1:
                    return json_response(401, {})
                return json_response(200, {"value": []})
            self.fail("unexpected URL")

        http = FakeHttp(handler)
        notifier, _clock = self.notifier(config, http)
        notifier.run_once()
        self.assertEqual(len(token_calls), 1)
        self.assertEqual(len(graph_calls), 2)

    def test_select_is_header_only_and_body_is_ignored(self):
        config = n.validate_config(config_dict(accounts=[microsoft_account(access="access", refresh="refresh")]))
        first_value = [
            {"id": "m1", "isRead": False, "receivedDateTime": iso(NOW), "subject": "SUBJECT_MARKER", "body": {"content": "BODY_MARKER"}}
        ]
        second_value = first_value + [
            {"id": "m2", "isRead": False, "receivedDateTime": iso(NOW + 30), "subject": "SUBJECT_MARKER", "body": {"content": "BODY_MARKER"}}
        ]
        values = [first_value, second_value]
        urls = []

        def handler(url, method, headers, body):
            if "/me/mailFolders/inbox/messages" in url:
                urls.append(url)
                return json_response(200, {"value": values[min(len(urls) - 1, len(values) - 1)]})
            if url == n.PUSH_URL:
                return push_ok()
            self.fail("unexpected URL")

        http = FakeHttp(handler)
        notifier, clock = self.notifier(config, http)
        notifier.run_once()
        clock[0] = NOW + 120
        report = notifier.run_once()
        self.assertEqual(report.count, 1)
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(urls[0]).query)
        self.assertEqual(query["$top"], ["150"])
        self.assertEqual(query["$select"], ["id,isRead,receivedDateTime"])
        self.assertNotIn("body", query["$select"][0])
        raw_state = self.state_bytes().decode("utf-8")
        push = json.loads(self.push_calls(http)[0]["body"].decode("utf-8"))
        for text in (raw_state, json.dumps(push)):
            self.assertNotIn("SUBJECT_MARKER", text)
            self.assertNotIn("BODY_MARKER", text)


class PushTests(NotifierTestCase):
    def test_http_200_with_zero_targets_or_failed_results_is_not_sent(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        for response in [
            json_response(200, {}),
            json_response(200, {"ok": True, "data": {"target_devices": 0, "results": []}}),
            json_response(200, {"ok": True, "data": {"target_devices": 1, "results": [{"status": "failed"}]}}),
        ]:
            http = FakeHttp(lambda *args: response)
            with self.assertRaises(n.PollError):
                n.send_push(http, config, 1)
            self.assertEqual(len(self.push_calls(http)), 1)

    def test_explicit_device_allowlist_stays_in_body_and_secret_stays_header(self):
        config = n.validate_config(config_dict(accounts=[imap_account()], devices=["11111111-2222-4333-8444-555555555555"]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, True, False, NOW),)),
            snapshot(77, (n.ImapMessage(1, True, False, NOW), n.ImapMessage(2, False, False, NOW + 30))),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        notifier.run_once()
        clock[0] = NOW + 120
        notifier.run_once()
        call = self.push_calls(http)[0]
        payload = json.loads(call["body"].decode("utf-8"))
        self.assertEqual(payload["deviceIds"], ["11111111-2222-4333-8444-555555555555"])
        self.assertEqual(call["headers"]["Authorization"], "Bearer push-secret")
        self.assertNotIn("push-secret", call["body"].decode("utf-8"))

    def test_push_payload_and_once_only(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, True, False, NOW),)),
            snapshot(77, (
                n.ImapMessage(1, True, False, NOW),
                n.ImapMessage(2, False, False, NOW + 30),
                n.ImapMessage(3, False, False, NOW + 60),
            )),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        notifier.run_once()
        clock[0] = NOW + 120
        report = notifier.run_once()
        self.assertEqual(report.count, 2)
        self.assertEqual(report.push, "sent")
        pushes = self.push_calls(http)
        self.assertEqual(len(pushes), 1)
        call = pushes[0]
        self.assertEqual(call["method"], "POST")
        payload = json.loads(call["body"].decode("utf-8"))
        self.assertEqual(call["headers"]["Authorization"], "Bearer push-secret")
        self.assertNotIn("key", payload)
        self.assertNotIn("deviceIds", payload)  # explicit all-active-devices choice
        self.assertIn("2", payload["body"])
        self.assertEqual(payload["action"], "scripting://run/Seek%20Mail")
        self.assertEqual(payload["icon"], "envelope.badge")
        self.assertEqual(payload["interruptionLevel"], "active")
        self.assertEqual(payload["threadId"], "seek-mail.new-mail")
        self.assertNotIn("badge", payload)
        self.assertNotIn("timeSensitive", call["body"].decode("utf-8"))
        self.assertNotIn("SECRET_PASSWORD", call["body"].decode("utf-8"))

        # Same data again: state already has the hashes; no second push.
        clock[0] = NOW + 240
        third = notifier.run_once()
        self.assertEqual(third.count, 0)
        self.assertEqual(len(self.push_calls(http)), 1)

    def test_push_native_exception_does_not_stop_polling_or_replay(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, True, False, NOW),)),
            snapshot(77, (n.ImapMessage(1, True, False, NOW), n.ImapMessage(2, False, False, NOW + 30))),
        ])
        http = FakeHttp(ok_handler)
        notifier, clock = self.notifier(config, http, factory)
        notifier.run_once()
        clock[0] = NOW + 120
        with mock.patch.object(n, 'send_push', side_effect=ValueError('SYNTHETIC_PRIVATE_HEADER')) as pushed:
            second = notifier.run_once()
            self.assertEqual(second.push, 'failed')
            self.assertIn(('push', 'internal'), second.errors)
            self.assertNotIn('SYNTHETIC_PRIVATE', json.dumps(second.redacted()))
            clock[0] = NOW + 240
            third = notifier.run_once()
            self.assertEqual(third.count, 0)
            self.assertEqual(pushed.call_count, 1)

    def test_push_failure_is_not_retried(self):
        config = n.validate_config(config_dict(accounts=[imap_account()]))
        factory = SequenceImapFactory([
            snapshot(77, (n.ImapMessage(1, True, False, NOW),)),
            snapshot(77, (
                n.ImapMessage(1, True, False, NOW),
                n.ImapMessage(2, False, False, NOW + 30),
            )),
        ])
        http = FakeHttp(lambda url, method, headers, body: json_response(500, {}) if url == n.PUSH_URL else json_response(200, {}))
        notifier, clock = self.notifier(config, http, factory)
        notifier.run_once()
        clock[0] = NOW + 120
        second = notifier.run_once()
        self.assertEqual(second.push, "failed")
        self.assertEqual(len(self.push_calls(http)), 1)
        clock[0] = NOW + 240
        third = notifier.run_once()
        self.assertEqual(third.count, 0)
        self.assertEqual(len(self.push_calls(http)), 1)


class HttpTests(unittest.TestCase):
    def test_redirect_is_rejected_without_following(self):
        connection = FakeConnection(FakeResponse(302, {"location": "https://evil.example"}))
        client = n.SafeHttpClient(connection_factory=lambda *args: connection)
        with self.assertRaises(n.HttpError) as raised:
            client.request("https://example.com/start")
        self.assertEqual(raised.exception.code, "redirect_rejected")
        self.assertEqual(len(connection.calls), 1)
        self.assertTrue(connection.closed)
        self.assertEqual(connection.response.read_calls, 0)

    def test_oversize_response(self):
        connection = FakeConnection(FakeResponse(200, {}, b"x" * 11))
        client = n.SafeHttpClient(max_bytes=10, connection_factory=lambda *args: connection)
        with self.assertRaises(n.HttpError) as raised:
            client.request("https://example.com/")
        self.assertEqual(raised.exception.code, "response_too_large")

    def test_timeout_is_mapped_without_raw_text(self):
        connection = FakeConnection(error=socket.timeout("PRIVATE_SOCKET_DETAIL"))
        client = n.SafeHttpClient(connection_factory=lambda *args: connection)
        with self.assertRaises(n.HttpError) as raised:
            client.request("https://example.com/")
        self.assertEqual(raised.exception.code, "timeout")
        self.assertNotIn("PRIVATE_SOCKET_DETAIL", str(raised.exception))

    def test_plain_http_rejected(self):
        client = n.SafeHttpClient(connection_factory=lambda *args: FakeConnection(FakeResponse(200)))
        with self.assertRaises(n.HttpError) as raised:
            client.request("http://example.com/")
        self.assertEqual(raised.exception.code, "protocol")


class ImapClientTests(unittest.TestCase):
    def _client(self, script, max_line=256 * 1024, max_response=2 * 1024 * 1024, host="imap.example.com"):
        sock = FakeSocket([script])
        client = n.SafeImapClient(
            host,
            993,
            max_line=max_line,
            max_response=max_response,
            socket_factory=lambda address, timeout: sock,
            ssl_context=FakeContext(),
        )
        client.set_credentials("person@example.com", "pass")
        return client, sock

    def test_examine_fetch_internaldate_flags_and_no_writes(self):
        script = (
            b"* OK ready\r\n"
            b"* CAPABILITY IMAP4rev1\r\nA1 OK done\r\n"
            b"A2 OK logged in\r\n"
            b"* 3 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\nA3 OK [READ-ONLY] done\r\n"
            b'* 1 FETCH (UID 10 FLAGS (\\Seen) INTERNALDATE "07-Dec-2026 10:00:00 +0800")\r\n'
            b'* 2 FETCH (UID 11 FLAGS () INTERNALDATE "07-Dec-2026 10:01:00 +0800")\r\n'
            b'* 3 FETCH (UID 12 FLAGS (\\Flagged) INTERNALDATE "07-Dec-2026 10:02:00 +0800")\r\n'
            b"A4 OK done\r\n"
            b"* BYE\r\nA5 OK bye\r\n"
        )
        client, sock = self._client(script)
        result = client.poll_inbox(limit=150)
        self.assertEqual(result.uidvalidity, 77)
        self.assertEqual(len(result.messages), 3)
        self.assertTrue(result.messages[0].is_read)
        self.assertFalse(result.messages[1].is_read)
        self.assertTrue(result.messages[2].is_flagged)
        self.assertGreater(result.messages[0].received_at, 0)
        sent = b"".join(sock.sent).decode("utf-8")
        self.assertIn('EXAMINE "INBOX"', sent)
        self.assertIn("FETCH 1:3 (UID INTERNALDATE FLAGS)", sent)
        for forbidden in ("BODY", "STORE", "MOVE", "SELECT", "EXPUNGE"):
            self.assertNotIn(forbidden, sent)

    def test_netease_id_is_sent_before_login(self):
        script = (
            b"* OK ready\r\n* CAPABILITY IMAP4rev1\r\nA1 OK\r\n"
            b"A2 OK id accepted\r\nA3 OK logged in\r\n"
            b"* 0 EXISTS\r\n* OK [UIDVALIDITY 9] ok\r\nA4 OK\r\n"
            b"* BYE\r\nA5 OK\r\n"
        )
        client, sock = self._client(script, host="imap.163.com")
        result = client.poll_inbox()
        self.assertEqual(result.uidvalidity, 9)
        sent = b"".join(sock.sent).decode("utf-8")
        self.assertIn('A2 ID ("name" "Seek Mail" "version" "1.0.0" "vendor" "Seek Mail")', sent)
        self.assertLess(sent.index("A2 ID"), sent.index("A3 LOGIN"))
        self.assertNotIn("BODY", sent)

    def test_recent_window_is_150(self):
        script = (
            b"* OK ready\r\n* CAPABILITY IMAP4rev1\r\nA1 OK\r\nA2 OK\r\n"
            b"* 200 EXISTS\r\n* OK [UIDVALIDITY 5] ok\r\nA3 OK\r\nA4 OK\r\n* BYE\r\nA5 OK\r\n"
        )
        client, sock = self._client(script)
        client.poll_inbox(limit=150)
        sent = b"".join(sock.sent).decode("utf-8")
        self.assertIn("FETCH 51:200 (UID INTERNALDATE FLAGS)", sent)

    def test_literal_is_rejected(self):
        script = (
            b"* OK ready\r\n* CAPABILITY IMAP4rev1\r\nA1 OK\r\nA2 OK\r\n"
            b"* 1 EXISTS\r\n* OK [UIDVALIDITY 5] ok\r\nA3 OK\r\n"
            b'* 1 FETCH (UID 10 FLAGS () INTERNALDATE "07-Dec-2026 10:00:00 +0800" {5}\r\n'
            b"A4 OK\r\n"
        )
        client, _sock = self._client(script)
        with self.assertRaises(n.PollError) as raised:
            client.poll_inbox()
        self.assertEqual(raised.exception.code, "protocol")

    def test_response_line_limit(self):
        script = b"* OK " + b"x" * 200 + b"\r\n"
        client, _sock = self._client(script, max_line=50, max_response=1000)
        with self.assertRaises(n.PollError) as raised:
            client.poll_inbox()
        self.assertEqual(raised.exception.code, "response_too_large")


class LockAndCliTests(NotifierTestCase):
    def test_process_lock(self):
        first = n.ProcessLock(self.data_dir)
        first.acquire()
        try:
            self.assertEqual(n.lock_status(self.data_dir), "busy")
            with self.assertRaises(n.LockBusy):
                n.ProcessLock(self.data_dir).acquire()
        finally:
            first.release()
        self.assertEqual(n.lock_status(self.data_dir), "free")

    def test_check_config_no_network_and_no_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(config_dict(seek="sk_live_SECRET"), handle)
            os.chmod(path, 0o600)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = n.main(["--config", path, "--check-config"])
            self.assertEqual(code, 0)
            payload = json.loads(output.getvalue())
            self.assertTrue(payload["ok"])
            self.assertNotIn("sk_live_SECRET", output.getvalue())

    def test_status_is_redacted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(config_dict(accounts=[imap_account(address="private@example.com")]), handle)
            os.chmod(path, 0o600)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = n.main(["--config", path, "--data-dir", self.data_dir, "--status"])
            self.assertEqual(code, 0)
            text = output.getvalue()
            self.assertNotIn("private@example.com", text)
            self.assertNotIn("SECRET_PASSWORD", text)
            payload = json.loads(text)
            self.assertEqual(payload["config"], "valid")
            self.assertEqual(payload["accounts"], 1)
            self.assertEqual(payload["state"], "ok")
            self.assertEqual(payload["sources"], 0)

    def test_once_disabled_does_not_write_state(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(config_dict(enabled=False), handle)
            os.chmod(path, 0o600)
            code = n.main(["--config", path, "--data-dir", self.data_dir, "--once"])
            self.assertEqual(code, 0)
            self.assertFalse(os.path.exists(os.path.join(self.data_dir, n.STATE_FILE)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
