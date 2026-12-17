#!/usr/bin/env python3
"""Seek Mail read-only new-mail notifier (Python 3.9, standard library only).

This service is deliberately conservative:

* It never reads message bodies.  Seek and Graph use header/list endpoints only;
  IMAP uses ``EXAMINE`` plus ``FETCH ... (UID INTERNALDATE FLAGS)``.
* It never writes to a mailbox: no SELECT/STORE/MOVE/EXPUNGE, no Seek writes.
* It keeps only SHA-256 hashes and timestamps in ``state.json``.  Addresses,
  subjects, bodies and provider message ids are never persisted.
* It saves state atomically (0600) *before* attempting one push.  A failed push
  is not retried; the next round sees the same hashes and stays quiet.
* Corrupt state fails closed and is never overwritten.  A process lock prevents
  two pollers from running in parallel.

Exact network contract implemented here (documented, not live-verified in this
offline change):

  Seek   GET https://seek.li/openapi/v1/mailboxes
         GET https://seek.li/openapi/v1/mails?mailbox_id=<id>&folder=inbox&limit=50&offset=0
  IMAP   CAPABILITY, LOGIN, EXAMINE "INBOX", FETCH <recent-window> (UID INTERNALDATE FLAGS), LOGOUT
  Graph  GET https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages
             ?$top=150&$select=id,isRead,receivedDateTime&$orderby=receivedDateTime desc
         POST https://login.microsoftonline.com/common/oauth2/v2.0/token
             scope=offline_access User.Read Mail.Read
  Push   POST https://push.scripting.fun/push  (Bearer subscription key;
         JSON body contains only documented push fields)

The Remote Push contract is documented in Scripting: the send-only subscription
key is sent as ``Authorization: Bearer``; it is never copied into the JSON body.
``deviceIds`` is omitted for the explicit all-devices choice, and included only
when the user supplied an allowlist.
"""

from __future__ import annotations

import argparse
import dataclasses
import datetime
import hashlib
import http.client
import json
import logging
import os
import re
import signal
import socket
import ssl
import stat
import sys
import tempfile
import time
import urllib.parse
import uuid
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

try:
    import fcntl  # Linux / iOS Python
except ImportError:  # pragma: no cover - Windows only
    fcntl = None  # type: ignore[assignment]


LOG = logging.getLogger("seek_mail_notifier")

VERSION = 1
TOKEN_VERSION = 2
SEEK_BASE = "https://seek.li/openapi/v1"
SEEK_HOST = "seek.li"
GRAPH_BASE = "https://graph.microsoft.com/v1.0"
GRAPH_HOST = "graph.microsoft.com"
TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
TOKEN_HOST = "login.microsoftonline.com"
PUSH_URL = "https://push.scripting.fun/push"
PUSH_HOST = "push.scripting.fun"

HTTP_TIMEOUT_SECONDS = 25.0
HTTP_MAX_BYTES = 2 * 1024 * 1024
CONFIG_MAX_BYTES = 1024 * 1024
STATE_MAX_BYTES = 8 * 1024 * 1024
TOKEN_MAX_BYTES = 1024 * 1024

SEEK_INBOX_LIMIT = 50
SEEK_EXCLUDED_STATUSES = frozenset(("archived", "spam", "pending_delete", "snoozed"))
IMAP_RECENT_LIMIT = 150
GRAPH_RECENT_LIMIT = 150

IMAP_SOCKET_TIMEOUT = 25.0
IMAP_COMMAND_TIMEOUT = 120.0
IMAP_MAX_LINE = 256 * 1024
IMAP_MAX_RESPONSE = 2 * 1024 * 1024

BASELINE_GAP_SECONDS = 7 * 86400
CLOCK_SKEW_SECONDS = 120
FUTURE_SKEW_SECONDS = 300
MAX_SEEN = 250
MAX_SOURCES = 64
MAX_ACCOUNTS = 30
MAX_DEVICE_IDS = 1000
MAX_GENERATION = 128
MAX_MESSAGE_ID = 8192

PUSH_THREAD_ID = "seek-mail.new-mail"
PUSH_ACTION = "scripting://run/Seek%20Mail"
PUSH_ICON = "envelope.badge"
PUSH_LEVEL = "active"
PUSH_TITLE = "Seek Mail · 新邮件"

STATE_FILE = "state.json"
TOKEN_FILE = "tokens.json"
STATUS_FILE = "status.json"
LOCK_FILE = "notifier.lock"

HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?$")
EMAIL_RE = re.compile(r"^[^@\s<>]+@[^@\s<>]+$")
SEEK_KEY_RE = re.compile(r"^sk_live_[\x21-\x7e]+$")
UUID_RE = re.compile(r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$")
HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
HEX32_RE = re.compile(r"^[a-f0-9]{32}$")


# ---------------------------------------------------------------------------
# Errors (codes only; never raw network/provider text)
# ---------------------------------------------------------------------------


class ConfigError(Exception):
    """Schema error.  ``field`` is a path; it never contains a value."""

    def __init__(self, field: str, reason: str) -> None:
        super().__init__("%s:%s" % (field, reason))
        self.field = field
        self.reason = reason


class PollError(Exception):
    """A provider/network failure that is isolated per account."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class StateCorrupt(Exception):
    """State/token file is unreadable or malformed.  Never overwrite it."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class StorageError(Exception):
    """A safe local write failed."""

    def __init__(self, reason: str = "storage") -> None:
        super().__init__(reason)
        self.reason = reason


class LockBusy(Exception):
    pass


class HttpError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


# ---------------------------------------------------------------------------
# Config v1
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class AccountConfig:
    id: str = dataclasses.field(repr=False)
    provider: str
    address: str = dataclasses.field(repr=False)
    generation: str = dataclasses.field(repr=False)
    imap_host: Optional[str] = None
    imap_port: int = 993
    password: Optional[str] = dataclasses.field(default=None, repr=False)
    client_id: Optional[str] = None
    access_token: Optional[str] = dataclasses.field(default=None, repr=False)
    refresh_token: Optional[str] = dataclasses.field(default=None, repr=False)
    expires_at: Optional[float] = None


@dataclasses.dataclass
class Config:
    enabled: bool
    interval_seconds: int
    push_key: str = dataclasses.field(repr=False)
    device_ids: Tuple[str, ...] = ()
    seek_api_key: Optional[str] = dataclasses.field(default=None, repr=False)
    accounts: Tuple[AccountConfig, ...] = ()


def _safe_string(value: Any, field: str, maximum: int, *, secret: bool = False) -> str:
    if not isinstance(value, str) or not value or len(value) > maximum:
        raise ConfigError(field, "invalid")
    if "\x00" in value or "\r" in value or "\n" in value:
        raise ConfigError(field, "invalid")
    if secret and any(ord(ch) < 0x20 for ch in value):
        raise ConfigError(field, "invalid")
    return value


def _int_field(value: Any, field: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(field, "invalid")
    if value < minimum or value > maximum:
        raise ConfigError(field, "invalid")
    return value


def _read_bounded(path: str, maximum: int) -> bytes:
    try:
        with open(path, "rb") as handle:
            data = handle.read(maximum + 1)
    except OSError:
        raise StorageError("read")
    if len(data) > maximum:
        raise StorageError("too_large")
    return data


def _json_file(path: str, maximum: int, label: str) -> Any:
    raw = _read_bounded(path, maximum)
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        if label == "config":
            raise ConfigError("config", "invalid_json")
        raise StateCorrupt(label)


def _ensure_mode(path: str, mode: int) -> None:
    try:
        os.chmod(path, mode)
        current = stat.S_IMODE(os.stat(path).st_mode)
    except OSError:
        raise StorageError("permissions")
    if current & 0o077:
        raise StorageError("permissions")


def _check_config_permissions(path: str) -> None:
    try:
        mode = stat.S_IMODE(os.stat(path).st_mode)
    except OSError:
        raise ConfigError("config", "unreadable")
    if mode & 0o077:
        raise ConfigError("config", "permissions")


def load_config(path: str) -> Config:
    _check_config_permissions(path)
    data = _json_file(path, CONFIG_MAX_BYTES, "config")
    return validate_config(data)


def validate_config(data: Any) -> Config:
    if not isinstance(data, dict):
        raise ConfigError("config", "invalid")
    if data.get("version") != VERSION or isinstance(data.get("version"), bool):
        raise ConfigError("version", "unsupported")
    if not isinstance(data.get("enabled"), bool):
        raise ConfigError("enabled", "invalid")
    interval = _int_field(data.get("intervalSeconds"), "intervalSeconds", 30, 3600)

    push = data.get("push")
    if not isinstance(push, dict):
        raise ConfigError("push", "invalid")
    push_key = _safe_string(push.get("key"), "push.key", 4096, secret=True)
    if not re.fullmatch(r'[\x21-\x7e]+', push_key):
        raise ConfigError("push.key", "invalid")

    raw_devices = push.get("deviceIds", [])
    if not isinstance(raw_devices, list) or len(raw_devices) > MAX_DEVICE_IDS:
        raise ConfigError("push.deviceIds", "invalid")
    devices: List[str] = []
    for index, value in enumerate(raw_devices):
        if not isinstance(value, str) or not UUID_RE.match(value):
            raise ConfigError("push.deviceIds[%d]" % index, "invalid")
        try:
            parsed = uuid.UUID(value)
        except ValueError:
            raise ConfigError("push.deviceIds[%d]" % index, "invalid")
        devices.append(str(parsed).lower())

    seek_key: Optional[str] = None
    if "seek" in data and data.get("seek") is not None:
        seek = data.get("seek")
        if not isinstance(seek, dict):
            raise ConfigError("seek", "invalid")
        candidate = _safe_string(seek.get("apiKey"), "seek.apiKey", 4096, secret=True)
        if not SEEK_KEY_RE.match(candidate):
            raise ConfigError("seek.apiKey", "invalid")
        seek_key = candidate

    raw_accounts = data.get("accounts", [])
    if not isinstance(raw_accounts, list):
        raise ConfigError("accounts", "invalid")
    if len(raw_accounts) > MAX_ACCOUNTS:
        raise ConfigError("accounts", "too_many")

    accounts: List[AccountConfig] = []
    seen_ids = set()
    for index, item in enumerate(raw_accounts):
        prefix = "accounts[%d]" % index
        if not isinstance(item, dict):
            raise ConfigError(prefix, "invalid")
        account_id = _safe_string(item.get("id"), prefix + ".id", 128, secret=True)
        if account_id in seen_ids:
            raise ConfigError(prefix + ".id", "duplicate")
        seen_ids.add(account_id)

        provider = item.get("provider")
        if provider not in ("imap", "qq", "gmail", "microsoft"):
            raise ConfigError(prefix + ".provider", "invalid")
        address = _safe_string(item.get("address"), prefix + ".address", 254, secret=True)
        if not EMAIL_RE.match(address):
            raise ConfigError(prefix + ".address", "invalid")
        generation = _safe_string(item.get("generation"), prefix + ".generation", MAX_GENERATION, secret=True)

        if provider == "microsoft":
            client_id = _safe_string(item.get("clientId"), prefix + ".clientId", 64, secret=True)
            if not UUID_RE.match(client_id):
                raise ConfigError(prefix + ".clientId", "invalid")
            access = item.get("accessToken")
            refresh = item.get("refreshToken")
            if access is not None:
                access = _safe_string(access, prefix + ".accessToken", 32768, secret=True)
            if refresh is not None:
                refresh = _safe_string(refresh, prefix + ".refreshToken", 32768, secret=True)
            if not access and not refresh:
                raise ConfigError(prefix + ".tokens", "missing")
            expires = item.get("expiresAt")
            if expires is not None:
                if isinstance(expires, bool) or not isinstance(expires, (int, float)) or expires < 0:
                    raise ConfigError(prefix + ".expiresAt", "invalid")
                expires = float(expires)
            accounts.append(
                AccountConfig(
                    id=account_id,
                    provider=provider,
                    address=address,
                    generation=generation,
                    client_id=str(uuid.UUID(client_id)).lower(),
                    access_token=access,
                    refresh_token=refresh,
                    expires_at=expires,
                )
            )
            continue

        imap = item.get("imap")
        if not isinstance(imap, dict):
            raise ConfigError(prefix + ".imap", "invalid")
        host = _safe_string(imap.get("host"), prefix + ".imap.host", 253)
        if not HOST_RE.match(host):
            raise ConfigError(prefix + ".imap.host", "invalid")
        port = _int_field(imap.get("port"), prefix + ".imap.port", 1, 65535)
        password = _safe_string(item.get("password"), prefix + ".password", 32768, secret=True)
        accounts.append(
            AccountConfig(
                id=account_id,
                provider=provider,
                address=address,
                generation=generation,
                imap_host=host,
                imap_port=port,
                password=password,
            )
        )

    return Config(
        enabled=bool(data["enabled"]),
        interval_seconds=interval,
        push_key=push_key,
        device_ids=tuple(devices),
        seek_api_key=seek_key,
        accounts=tuple(accounts),
    )


# ---------------------------------------------------------------------------
# Safe HTTPS client (TLS verification, no redirects, bounded response)
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class HttpResponse:
    status: int
    headers: Dict[str, str]
    body: bytes


class SafeHttpClient:
    def __init__(
        self,
        timeout: float = HTTP_TIMEOUT_SECONDS,
        max_bytes: int = HTTP_MAX_BYTES,
        connection_factory: Optional[Callable[[str, int, float, ssl.SSLContext], Any]] = None,
        ssl_context: Optional[ssl.SSLContext] = None,
    ) -> None:
        self.timeout = timeout
        self.max_bytes = max_bytes
        self._factory = connection_factory or self._default_factory
        self._context = ssl_context or ssl.create_default_context()
        if ssl_context is None:
            self._context.minimum_version = ssl.TLSVersion.TLSv1_2

    @staticmethod
    def _default_factory(host: str, port: int, timeout: float, context: ssl.SSLContext) -> Any:
        return http.client.HTTPSConnection(host, port, timeout=timeout, context=context)

    def request(
        self,
        url: str,
        method: str = "GET",
        headers: Optional[Dict[str, str]] = None,
        body: Optional[bytes] = None,
    ) -> HttpResponse:
        parsed = urllib.parse.urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.fragment
            or parsed.port not in (None, 443)
        ):
            raise HttpError("protocol")
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query

        connection = None
        try:
            connection = self._factory(parsed.hostname, parsed.port or 443, self.timeout, self._context)
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            status = int(response.status)
            header_map: Dict[str, str] = {}
            try:
                for key, value in response.headers.items():
                    header_map[str(key).lower()] = str(value)
            except (AttributeError, TypeError):
                pass
            if 300 <= status < 400:
                # Do not follow and do not read/forward the redirect body.
                raise HttpError("redirect_rejected")
            raw = response.read(self.max_bytes + 1)
            if not isinstance(raw, (bytes, bytearray)):
                raise HttpError("protocol")
            if len(raw) > self.max_bytes:
                raise HttpError("response_too_large")
            return HttpResponse(status=status, headers=header_map, body=bytes(raw))
        except HttpError:
            raise
        except ssl.SSLError:
            raise HttpError("tls")
        except socket.timeout:
            raise HttpError("timeout")
        except (http.client.HTTPException, OSError):
            raise HttpError("network")
        finally:
            if connection is not None:
                try:
                    connection.close()
                except Exception:
                    pass


def _require_fixed_host(url: str, expected: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if (
        parsed.scheme != "https"
        or (parsed.hostname or "").lower() != expected
        or parsed.username
        or parsed.password
        or parsed.fragment
        or parsed.port not in (None, 443)
    ):
        raise PollError("protocol")


def _parse_json_body(response: HttpResponse) -> Any:
    if not 200 <= response.status < 300:
        raise PollError("http")
    try:
        return json.loads(response.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise PollError("protocol")


def _status_error(status: int) -> str:
    if status in (401,):
        return "auth"
    if status in (403,):
        return "permission"
    if status == 429:
        return "rate_limit"
    if status >= 500:
        return "server"
    return "http"


# ---------------------------------------------------------------------------
# IMAP (read-only)
# ---------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class ImapMessage:
    uid: int
    is_read: bool
    is_flagged: bool
    received_at: int


@dataclasses.dataclass(frozen=True)
class ImapSnapshot:
    uidvalidity: int
    exists: int
    messages: Tuple[ImapMessage, ...]


_MONTHS = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}

_INTERNALDATE_RE = re.compile(
    r"^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$"
)


def parse_internaldate(value: str) -> int:
    match = _INTERNALDATE_RE.match(value.strip())
    if not match:
        return 0
    day, month_name, year, hour, minute, second, sign, off_hour, off_minute = match.groups()
    month = _MONTHS.get(month_name.lower())
    if month is None:
        return 0
    try:
        offset = datetime.timedelta(hours=int(off_hour), minutes=int(off_minute))
        if sign == "-":
            offset = -offset
        zone = datetime.timezone(offset)
        moment = datetime.datetime(
            int(year), month, int(day), int(hour), int(minute), int(second), tzinfo=zone
        )
        return int(moment.timestamp())
    except (ValueError, OverflowError):
        return 0


def _imap_quote(value: str) -> bytes:
    if "\r" in value or "\n" in value or "\x00" in value:
        raise PollError("protocol")
    return b'"' + value.replace("\\", "\\\\").replace('"', '\\"').encode("utf-8") + b'"'


class _ImapWire:
    def __init__(self, sock: Any, max_line: int, max_total: int) -> None:
        self._sock = sock
        self._buffer = b""
        self._total = 0
        self._max_line = max_line
        self._max_total = max_total

    def send(self, data: bytes) -> None:
        try:
            self._sock.sendall(data)
        except ssl.SSLError:
            raise PollError("tls")
        except socket.timeout:
            raise PollError("timeout")
        except OSError:
            raise PollError("network")

    def readline(self, deadline: float) -> bytes:
        while b"\n" not in self._buffer:
            if time.monotonic() > deadline:
                raise PollError("timeout")
            if len(self._buffer) > self._max_line:
                raise PollError("response_too_large")
            try:
                chunk = self._sock.recv(4096)
            except ssl.SSLError:
                raise PollError("tls")
            except socket.timeout:
                raise PollError("timeout")
            except OSError:
                raise PollError("network")
            if not chunk:
                raise PollError("network")
            self._total += len(chunk)
            if self._total > self._max_total:
                raise PollError("response_too_large")
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        if line.endswith(b"\r"):
            line = line[:-1]
        if len(line) > self._max_line:
            raise PollError("response_too_large")
        return line

    def close(self) -> None:
        try:
            self._sock.close()
        except Exception:
            pass


class SafeImapClient:
    """One read-only IMAP session.  No SELECT/STORE/MOVE/EXPUNGE/BODY."""

    def __init__(
        self,
        host: str,
        port: int = 993,
        timeout: float = IMAP_SOCKET_TIMEOUT,
        command_timeout: float = IMAP_COMMAND_TIMEOUT,
        max_line: int = IMAP_MAX_LINE,
        max_response: int = IMAP_MAX_RESPONSE,
        socket_factory: Optional[Callable[[Tuple[str, int], float], Any]] = None,
        ssl_context: Optional[ssl.SSLContext] = None,
    ) -> None:
        self.host = host
        self.port = port
        self.timeout = timeout
        self.command_timeout = command_timeout
        self.max_line = max_line
        self.max_response = max_response
        self._socket_factory = socket_factory or socket.create_connection
        self._context = ssl_context or ssl.create_default_context()
        if ssl_context is None:
            self._context.minimum_version = ssl.TLSVersion.TLSv1_2

    def _connect(self) -> Any:
        raw = None
        try:
            raw = self._socket_factory((self.host, self.port), self.timeout)
            sock = self._context.wrap_socket(raw, server_hostname=self.host)
            sock.settimeout(self.timeout)
            return sock
        except ssl.SSLError:
            if raw is not None:
                try:
                    raw.close()
                except Exception:
                    pass
            raise PollError("tls")
        except socket.timeout:
            if raw is not None:
                try:
                    raw.close()
                except Exception:
                    pass
            raise PollError("timeout")
        except OSError:
            if raw is not None:
                try:
                    raw.close()
                except Exception:
                    pass
            raise PollError("network")

    def _command(
        self,
        wire: _ImapWire,
        tag: str,
        command: str,
        *,
        login: bool = False,
        ignore_reject: bool = False,
    ) -> List[bytes]:
        deadline = time.monotonic() + self.command_timeout
        wire.send(("%s %s\r\n" % (tag, command)).encode("utf-8"))
        lines: List[bytes] = []
        while True:
            line = wire.readline(deadline)
            if line.lower().startswith(b"* bye"):
                raise PollError("network")
            lines.append(line)
            if line.startswith((tag + " ").encode("ascii")):
                if not re.match(br"^" + re.escape(tag.encode("ascii")) + br" OK\b", line, re.IGNORECASE):
                    if ignore_reject and re.match(
                        br"^" + re.escape(tag.encode("ascii")) + br"\s+(?:NO|BAD)\b",
                        line,
                        re.IGNORECASE,
                    ):
                        return lines
                    raise PollError("auth" if login else "protocol")
                return lines

    def poll_inbox(self, limit: int = IMAP_RECENT_LIMIT) -> ImapSnapshot:
        if limit < 1 or limit > IMAP_RECENT_LIMIT:
            raise PollError("protocol")
        sock = self._connect()
        wire = _ImapWire(sock, self.max_line, self.max_response)
        try:
            deadline = time.monotonic() + self.command_timeout
            greeting = wire.readline(deadline)
            if not re.match(br"^\* OK\b", greeting, re.IGNORECASE):
                raise PollError("protocol")

            capability_lines = self._command(wire, "A1", "CAPABILITY")
            if not self.host or not (1 <= self.port <= 65535):
                raise PollError("protocol")
            capabilities = set()
            for line in capability_lines:
                if re.match(br"^\* CAPABILITY\b", line, re.IGNORECASE):
                    capabilities.update(part.upper() for part in line.split()[2:])
            lower_host = self.host.lower()
            netease = any(
                lower_host == suffix or lower_host.endswith("." + suffix)
                for suffix in ("163.com", "126.com", "yeah.net", "188.com", "netease.com")
            )
            tag_number = 2
            if b"ID" in capabilities or netease:
                # RFC 2971, fixed non-sensitive values only.  A tagged NO/BAD is
                # ignored; a timeout/closed socket is a real failure.
                self._command(
                    wire,
                    "A%d" % tag_number,
                    'ID ("name" "Seek Mail" "version" "1.0.0" "vendor" "Seek Mail")',
                    ignore_reject=True,
                )
                tag_number += 1
            # LOGIN is the only credential-bearing command.  It is never retried.
            self._command(
                wire,
                "A%d" % tag_number,
                "LOGIN %s %s" % (_imap_quote(self._address()).decode("utf-8"), _imap_quote(self._password()).decode("utf-8")),
                login=True,
            )
            tag_number += 1
            examine = self._command(wire, "A%d" % tag_number, 'EXAMINE "INBOX"')
            tag_number += 1
            exists = 0
            uidvalidity = 0
            for line in examine:
                match_exists = re.match(br"^\* (\d+) EXISTS\b", line, re.IGNORECASE)
                if match_exists:
                    exists = int(match_exists.group(1))
                match_validity = re.search(br"\[UIDVALIDITY (\d+)\]", line, re.IGNORECASE)
                if match_validity:
                    uidvalidity = int(match_validity.group(1))
            if uidvalidity <= 0:
                raise PollError("protocol")
            messages: List[ImapMessage] = []
            if exists > 0:
                low = max(1, exists - limit + 1)
                fetch = self._command(
                    wire,
                    "A%d" % tag_number,
                    "FETCH %d:%d (UID INTERNALDATE FLAGS)" % (low, exists),
                )
                messages = _parse_fetch_records(fetch)
                tag_number += 1
            # Best-effort polite close; a failure here cannot invalidate the read.
            try:
                wire.send(("A%d LOGOUT\r\n" % tag_number).encode("ascii"))
                wire.readline(time.monotonic() + 5.0)
            except PollError:
                pass
            return ImapSnapshot(uidvalidity=uidvalidity, exists=exists, messages=tuple(messages))
        finally:
            wire.close()

    def _address(self) -> str:
        value = getattr(self, "_login_address", "")
        if not value:
            raise PollError("auth")
        return value

    def _password(self) -> str:
        value = getattr(self, "_login_password", "")
        if not value:
            raise PollError("auth")
        return value

    def set_credentials(self, address: str, password: str) -> None:
        self._login_address = address
        self._login_password = password


def _parse_fetch_records(lines: Sequence[bytes]) -> List[ImapMessage]:
    messages: List[ImapMessage] = []
    seen_uids = set()
    for line in lines:
        if not re.match(br"^\* \d+ FETCH\b", line, re.IGNORECASE):
            continue
        if line.rstrip().endswith(b"}"):
            # No literal was requested; reject instead of consuming an unbounded body.
            raise PollError("protocol")
        uid_match = re.search(br"\bUID (\d+)\b", line, re.IGNORECASE)
        flags_match = re.search(br"\bFLAGS \(([^)]*)\)", line, re.IGNORECASE)
        date_match = re.search(br'\bINTERNALDATE "([^"]+)"', line, re.IGNORECASE)
        if not uid_match or not flags_match or not date_match:
            raise PollError("protocol")
        uid = int(uid_match.group(1))
        if uid < 1 or uid in seen_uids:
            raise PollError("protocol")
        seen_uids.add(uid)
        flags = flags_match.group(1).decode("ascii", "ignore")
        received = parse_internaldate(date_match.group(1).decode("ascii", "ignore"))
        messages.append(
            ImapMessage(
                uid=uid,
                is_read="\\Seen" in flags,
                is_flagged="\\Flagged" in flags,
                received_at=received,
            )
        )
    return messages


# ---------------------------------------------------------------------------
# State and token files (0600, atomic, no personal data)
# ---------------------------------------------------------------------------


@dataclasses.dataclass
class SourceBatch:
    source_key: str
    generation: str
    partition: str
    messages: Tuple["MailObservation", ...] = ()


@dataclasses.dataclass(frozen=True)
class MailObservation:
    message_id: str
    is_read: bool
    received_at: int


@dataclasses.dataclass
class RunReport:
    count: int = 0
    baselines: int = 0
    sources: int = 0
    errors: Tuple[Tuple[str, str], ...] = ()
    push: str = "skipped"
    state_written: bool = False

    def redacted(self) -> Dict[str, Any]:
        return {
            "newCount": self.count,
            "baselines": self.baselines,
            "sources": self.sources,
            "errors": [list(item) for item in self.errors],
            "push": self.push,
            "stateWritten": self.state_written,
        }


def _sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _short_hash(value: str) -> str:
    return _sha256_hex(value)[:32]


def _message_hash(source_key: str, partition: str, message_id: str, received_at: int) -> str:
    digest = hashlib.sha256()
    digest.update(b"seek-mail-notifier-v1\x00")
    for value in (source_key, partition, message_id, str(received_at)):
        digest.update(value.encode("utf-8", "replace")[:4096])
        digest.update(b"\x00")
    return digest.hexdigest()


def _empty_state() -> Dict[str, Any]:
    return {"version": VERSION, "sources": {}, "updatedAt": 0}


def _private_file(path: str) -> None:
    try:
        mode = stat.S_IMODE(os.stat(path).st_mode)
    except OSError:
        raise StorageError("stat")
    if mode & 0o077:
        try:
            os.chmod(path, 0o600)
        except OSError:
            raise StorageError("permissions")
        try:
            mode = stat.S_IMODE(os.stat(path).st_mode)
        except OSError:
            raise StorageError("permissions")
        if mode & 0o077:
            raise StorageError("permissions")


def load_state(path: str) -> Dict[str, Any]:
    if not os.path.exists(path):
        return _empty_state()
    _private_file(path)
    data = _json_file(path, STATE_MAX_BYTES, "state")
    if not isinstance(data, dict) or data.get("version") != VERSION:
        raise StateCorrupt("state")
    sources = data.get("sources")
    if not isinstance(sources, dict):
        raise StateCorrupt("state")
    updated = data.get("updatedAt", 0)
    if isinstance(updated, bool) or not isinstance(updated, int) or updated < 0:
        raise StateCorrupt("state")
    for key, entry in sources.items():
        if not isinstance(key, str) or not HEX64_RE.match(key):
            raise StateCorrupt("state")
        if not isinstance(entry, dict):
            raise StateCorrupt("state")
        if not isinstance(entry.get("generationHash"), str) or not HEX32_RE.match(entry["generationHash"]):
            raise StateCorrupt("state")
        if not isinstance(entry.get("partitionHash"), str) or not HEX32_RE.match(entry["partitionHash"]):
            raise StateCorrupt("state")
        for field in ("baselineAt", "lastSuccessAt", "watermark"):
            value = entry.get(field)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise StateCorrupt("state")
        seen = entry.get("seen")
        if not isinstance(seen, list) or len(seen) > MAX_SEEN or any(not isinstance(item, str) or not HEX64_RE.match(item) for item in seen):
            raise StateCorrupt("state")
    return {"version": VERSION, "sources": dict(sources), "updatedAt": updated}


def ensure_data_dir(path: str) -> None:
    try:
        os.makedirs(path, mode=0o700, exist_ok=True)
        os.chmod(path, 0o700)
        mode = stat.S_IMODE(os.stat(path).st_mode)
    except OSError:
        raise StorageError("data_dir")
    if mode & 0o077:
        raise StorageError("data_dir_permissions")


def _atomic_write(path: str, payload: bytes) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    fd = -1
    temporary = ""
    try:
        fd, temporary = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=directory)
        try:
            os.fchmod(fd, 0o600)
        except (OSError, AttributeError):
            pass
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        temporary = ""
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        try:
            dir_fd = os.open(directory, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    except (OSError, ValueError):
        raise StorageError("atomic_write")
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if temporary:
            try:
                os.unlink(temporary)
            except OSError:
                pass


def atomic_write_json(path: str, data: Any) -> None:
    try:
        payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError):
        raise StorageError("serialize")
    _atomic_write(path, payload)


def apply_batches(
    state: Dict[str, Any],
    batches: Sequence[SourceBatch],
    now: int,
) -> Tuple[Dict[str, Any], int, int]:
    sources = dict(state.get("sources") or {})
    total = 0
    baselines = 0

    for batch in batches:
        source_id = _sha256_hex(batch.source_key)
        generation_hash = _short_hash(batch.generation)
        partition_hash = _short_hash(batch.partition)
        previous = sources.get(source_id)

        baseline = (
            previous is None
            or previous["generationHash"] != generation_hash
            or previous["partitionHash"] != partition_hash
            or now < previous["lastSuccessAt"]
            or now - previous["lastSuccessAt"] > BASELINE_GAP_SECONDS
        )
        if baseline:
            baseline_at = now
            watermark = now
            seen_list: List[str] = []
            baselines += 1
        else:
            baseline_at = previous["baselineAt"]
            watermark = previous["watermark"]
            seen_list = list(previous["seen"])
        seen = set(seen_list)

        # Ascending time keeps the tail of ``seen`` as the newest hashes, even
        # when a provider returns newest-first (Graph/Seek).
        for message in sorted(batch.messages, key=lambda item: (item.received_at, item.message_id)):
            received = message.received_at
            if received < 0 or received > now + FUTURE_SKEW_SECONDS:
                received = 0
            digest = _message_hash(batch.source_key, batch.partition, message.message_id, received)
            if (
                not baseline
                and not message.is_read
                and digest not in seen
                and received > 0
                and received >= baseline_at - CLOCK_SKEW_SECONDS
                and received >= watermark - CLOCK_SKEW_SECONDS
                and received <= now + FUTURE_SKEW_SECONDS
            ):
                total += 1
            if digest not in seen:
                seen.add(digest)
                seen_list.append(digest)
            if received > 0:
                watermark = max(watermark, received)

        sources[source_id] = {
            "generationHash": generation_hash,
            "partitionHash": partition_hash,
            "baselineAt": baseline_at,
            "lastSuccessAt": now,
            "watermark": watermark,
            "seen": seen_list[-MAX_SEEN:],
        }

    if len(sources) > MAX_SOURCES:
        ordered = sorted(sources.items(), key=lambda item: item[1]["lastSuccessAt"], reverse=True)
        sources = dict(ordered[:MAX_SOURCES])

    return {"version": VERSION, "sources": sources, "updatedAt": now}, total, baselines


def _normalize_expiry(value: Optional[float]) -> int:
    if value is None:
        return 0
    number = float(value)
    if number <= 0:
        return 0
    if number > 10_000_000_000:
        return int(number)
    return int(number * 1000)


class TokenStore:
    """Rotated Graph tokens bound to ``account.id + generation``.

    Legacy id-only records are never reused: they cannot prove which credential
    epoch issued them.  After a load with the current Microsoft identities, any
    record outside that allowlist is removed from the file.
    """

    def __init__(self, data_dir: str) -> None:
        self.path = os.path.join(data_dir, TOKEN_FILE)
        self.records: Dict[str, Dict[str, Any]] = {}

    def load(self, identities: Optional[Sequence[Tuple[str, str]]] = None) -> Dict[str, Dict[str, Any]]:
        records: Dict[str, Dict[str, Any]] = {}
        legacy = False
        if os.path.exists(self.path):
            _private_file(self.path)
            data = _json_file(self.path, TOKEN_MAX_BYTES, "tokens")
            if not isinstance(data, dict):
                raise StateCorrupt("tokens")
            if data.get("version") == 1:
                # No version-1 token store was deployed by this implementation.
                # Ambiguous id-only data cannot be safely assigned to an epoch;
                # fail closed and leave it untouched for explicit cleanup/rebind.
                raise StateCorrupt("tokens_legacy_rebind")
            elif data.get("version") != TOKEN_VERSION or not isinstance(data.get("accounts"), dict):
                raise StateCorrupt("tokens")
            else:
                for key, value in data["accounts"].items():
                    if not isinstance(key, str) or not HEX32_RE.match(key) or not isinstance(value, dict):
                        raise StateCorrupt("tokens")
                    clean: Dict[str, Any] = {}
                    for field in ("accessToken", "refreshToken"):
                        item = value.get(field)
                        if item is not None:
                            if not isinstance(item, str) or not item or len(item) > 32768 or any(ch in item for ch in "\x00\r\n"):
                                raise StateCorrupt("tokens")
                            clean[field] = item
                    expires = value.get("expiresAt")
                    if expires is not None:
                        if isinstance(expires, bool) or not isinstance(expires, int) or expires < 0:
                            raise StateCorrupt("tokens")
                        clean["expiresAt"] = expires
                    records[key] = clean

        if identities is None:
            self.records = records
            return dict(records)

        allowed = {self.identity_key(account_id, generation) for account_id, generation in identities}
        pruned = {key: value for key, value in records.items() if key in allowed}
        if legacy or pruned != records:
            self.records = pruned
            self._save()
        else:
            self.records = pruned
        return dict(self.records)

    def _save(self) -> None:
        atomic_write_json(self.path, {"version": TOKEN_VERSION, "accounts": self.records})

    @staticmethod
    def identity_key(account_id: str, generation: str) -> str:
        return _short_hash(account_id + "\x00" + generation)

    def get(self, account_id: str, generation: str) -> Dict[str, Any]:
        return dict(self.records.get(self.identity_key(account_id, generation), {}))

    def put(self, account_id: str, generation: str, record: Dict[str, Any]) -> None:
        key = self.identity_key(account_id, generation)
        previous = dict(self.records)
        self.records[key] = dict(record)
        try:
            self._save()
        except Exception:
            self.records = previous
            raise


# ---------------------------------------------------------------------------
# Provider polling (read-only)
# ---------------------------------------------------------------------------


def _parse_iso_time(value: Any) -> int:
    if not isinstance(value, str) or not value:
        return 0
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        moment = datetime.datetime.fromisoformat(text)
    except ValueError:
        return 0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    try:
        return int(moment.timestamp())
    except (OverflowError, OSError, ValueError):
        return 0


def _seek_generation(api_key: str) -> str:
    # Never persist the key.  A key rotation naturally changes this token.
    return "seek-key:" + hashlib.sha256(api_key.encode("utf-8")).hexdigest()[:32]


def poll_seek(
    api_key: str,
    http: Any,
    now: int,
    max_mailboxes: int = MAX_SOURCES,
) -> Tuple[List[SourceBatch], List[Tuple[str, str]]]:
    if max_mailboxes <= 0:
        return [], [("seek", "source_budget")]
    headers = {
        "Authorization": "Bearer " + api_key,
        "Accept": "application/json",
        "User-Agent": "SeekMailNotifier/1.0",
    }
    url = SEEK_BASE + "/mailboxes"
    _require_fixed_host(url, SEEK_HOST)
    try:
        response = http.request(url, "GET", headers, None)
    except HttpError as error:
        raise PollError(error.code)
    if response.status in (401, 403):
        raise PollError("auth")
    if response.status != 200:
        raise PollError(_status_error(response.status))
    data = _parse_json_body(response)
    if not isinstance(data, dict):
        raise PollError("protocol")
    boxes = data.get("data")
    if boxes is None:
        boxes = []
    if not isinstance(boxes, list):
        raise PollError("protocol")

    batches: List[SourceBatch] = []
    errors: List[Tuple[str, str]] = []
    if len(boxes) > max_mailboxes:
        # Never silently traverse an unbounded mailbox directory.  The caller
        # reserved budget for external accounts; this is an explicit partial scan.
        errors.append(("seek", "source_budget"))
        boxes = boxes[:max_mailboxes]
    generation = _seek_generation(api_key)
    seen_box_ids = set()
    for index, box in enumerate(boxes):
        try:
            if not isinstance(box, dict):
                raise PollError("protocol")
            mailbox_id = box.get("id")
            if isinstance(mailbox_id, bool) or not isinstance(mailbox_id, int) or mailbox_id <= 0:
                raise PollError("protocol")
            if mailbox_id in seen_box_ids:
                raise PollError("protocol")
            seen_box_ids.add(mailbox_id)
            query = urllib.parse.urlencode(
                {
                    "mailbox_id": mailbox_id,
                    "folder": "inbox",
                    "limit": SEEK_INBOX_LIMIT,
                    "offset": 0,
                }
            )
            page_url = SEEK_BASE + "/mails?" + query
            _require_fixed_host(page_url, SEEK_HOST)
            try:
                page_response = http.request(page_url, "GET", headers, None)
            except HttpError as error:
                raise PollError(error.code)
            if page_response.status in (401, 403):
                raise PollError("auth")
            if page_response.status != 200:
                raise PollError(_status_error(page_response.status))
            page = _parse_json_body(page_response)
            if not isinstance(page, dict):
                raise PollError("protocol")
            mails = page.get("data")
            if mails is None:
                mails = []
            if not isinstance(mails, list) or len(mails) > SEEK_INBOX_LIMIT:
                raise PollError("protocol")
            observations: List[MailObservation] = []
            for item in mails:
                if not isinstance(item, dict):
                    raise PollError("protocol")
                if item.get("mailboxId") != mailbox_id:
                    raise PollError("protocol")
                # The list endpoint can return other folders/statuses despite
                # the folder filter.  Only a real inbox row may affect baseline,
                # watermark or notifications; excluded rows are ignored entirely.
                if item.get("folderId") is not None:
                    continue
                status = item.get("status")
                if status is not None:
                    if not isinstance(status, str):
                        continue
                    if status.strip().lower() in SEEK_EXCLUDED_STATUSES:
                        continue
                message_id = item.get("id")
                if isinstance(message_id, bool) or not isinstance(message_id, (int, str)):
                    raise PollError("protocol")
                message_text = str(message_id)
                if not message_text or len(message_text) > MAX_MESSAGE_ID:
                    raise PollError("protocol")
                # Only an explicit false proves unread; missing/malformed flags
                # are conservatively treated as read and cannot invent an alert.
                is_read = item.get("isRead") is not False
                received = _parse_iso_time(item.get("receivedAt") or item.get("createdAt"))
                observations.append(
                    MailObservation(
                        message_id=message_text,
                        is_read=is_read,
                        received_at=received,
                    )
                )
            batches.append(
                SourceBatch(
                    source_key="seek:%d" % mailbox_id,
                    generation=generation,
                    partition="seek:%d" % mailbox_id,
                    messages=tuple(observations),
                )
            )
        except PollError as error:
            errors.append(("seek-mailbox:%d" % index, error.code))
    return batches, errors


def poll_imap(account: AccountConfig, imap_factory: Callable[[str, int], Any], now: int) -> SourceBatch:
    if not account.imap_host:
        raise PollError("protocol")
    try:
        client = imap_factory(account.imap_host, account.imap_port)
        client.set_credentials(account.address, account.password or "")
        snapshot = client.poll_inbox(limit=IMAP_RECENT_LIMIT)
    except PollError:
        raise
    except Exception:
        raise PollError("network")
    if not isinstance(snapshot, ImapSnapshot):
        raise PollError("protocol")
    if snapshot.uidvalidity <= 0 or snapshot.exists < 0:
        raise PollError("protocol")
    if len(snapshot.messages) > IMAP_RECENT_LIMIT:
        raise PollError("protocol")
    seen_uids = set()
    observations: List[MailObservation] = []
    for message in snapshot.messages:
        if not isinstance(message, ImapMessage) or message.uid < 1 or message.uid in seen_uids:
            raise PollError("protocol")
        seen_uids.add(message.uid)
        observations.append(
            MailObservation(
                message_id="uid:%d" % message.uid,
                is_read=bool(message.is_read),
                received_at=int(message.received_at),
            )
        )
    return SourceBatch(
        source_key="external:%s:inbox" % account.id,
        generation=account.generation,
        partition="imap:%d" % snapshot.uidvalidity,
        messages=tuple(observations),
    )


class MicrosoftTokenManager:
    def __init__(self, http: Any, store: TokenStore, now: int) -> None:
        self.http = http
        self.store = store
        self.now = now

    def access_for(self, account: AccountConfig, *, force_refresh: bool = False) -> str:
        if not account.client_id:
            raise PollError("auth")
        record = self.store.get(account.id, account.generation)
        access = record.get("accessToken") or account.access_token
        refresh = record.get("refreshToken") or account.refresh_token
        expires = record.get("expiresAt")
        if expires is None:
            expires = _normalize_expiry(account.expires_at)
        now_ms = int(self.now * 1000)
        if access and not force_refresh and (expires == 0 or expires > now_ms + 60_000):
            return access
        if not refresh:
            raise PollError("auth")
        return self._refresh(account, refresh)

    def _refresh(self, account: AccountConfig, refresh_token: str) -> str:
        form = urllib.parse.urlencode(
            {
                "client_id": account.client_id,
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "scope": "offline_access User.Read Mail.Read",
            }
        ).encode("utf-8")
        headers = {
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
            "User-Agent": "SeekMailNotifier/1.0",
        }
        _require_fixed_host(TOKEN_URL, TOKEN_HOST)
        try:
            response = self.http.request(TOKEN_URL, "POST", headers, form)
        except HttpError as error:
            raise PollError(error.code)
        if response.status in (400, 401, 403):
            raise PollError("auth")
        if response.status == 429:
            raise PollError("rate_limit")
        if response.status >= 500:
            raise PollError("server")
        if response.status != 200:
            raise PollError("http")
        try:
            data = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise PollError("protocol")
        if not isinstance(data, dict):
            raise PollError("protocol")
        access = data.get("access_token")
        expires_in = data.get("expires_in")
        if not isinstance(access, str) or not access or len(access) > 32768:
            raise PollError("auth")
        if isinstance(expires_in, bool) or not isinstance(expires_in, (int, float)):
            expires_in = 3600
        expires_in = max(60, min(int(expires_in), 86400))
        rotated = data.get("refresh_token")
        if not isinstance(rotated, str) or not rotated or len(rotated) > 32768:
            rotated = refresh_token
        record = {
            "accessToken": access,
            "refreshToken": rotated,
            "expiresAt": int(self.now * 1000) + expires_in * 1000,
        }
        self.store.put(account.id, account.generation, record)
        return access


def poll_graph(
    account: AccountConfig,
    http: Any,
    token_store: TokenStore,
    now: int,
) -> SourceBatch:
    manager = MicrosoftTokenManager(http, token_store, now)
    access = manager.access_for(account)
    query = urllib.parse.urlencode(
        {
            "$top": GRAPH_RECENT_LIMIT,
            "$select": "id,isRead,receivedDateTime",
            "$orderby": "receivedDateTime desc",
        }
    )
    url = GRAPH_BASE + "/me/mailFolders/inbox/messages?" + query
    _require_fixed_host(url, GRAPH_HOST)
    headers = {
        "Authorization": "Bearer " + access,
        "Accept": "application/json",
        "Prefer": "odata.maxpagesize=%d" % GRAPH_RECENT_LIMIT,
        "User-Agent": "SeekMailNotifier/1.0",
    }
    try:
        response = http.request(url, "GET", headers, None)
        if response.status == 401:
            access = manager.access_for(account, force_refresh=True)
            headers["Authorization"] = "Bearer " + access
            response = http.request(url, "GET", headers, None)
    except HttpError as error:
        raise PollError(error.code)
    if response.status == 401:
        raise PollError("auth")
    if response.status == 403:
        raise PollError("permission")
    if response.status == 429:
        raise PollError("rate_limit")
    if response.status >= 500:
        raise PollError("server")
    if response.status != 200:
        raise PollError("http")
    try:
        data = json.loads(response.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise PollError("protocol")
    if not isinstance(data, dict):
        raise PollError("protocol")
    values = data.get("value")
    if not isinstance(values, list) or len(values) > GRAPH_RECENT_LIMIT:
        raise PollError("protocol")
    observations: List[MailObservation] = []
    for item in values:
        if not isinstance(item, dict):
            raise PollError("protocol")
        message_id = item.get("id")
        is_read = item.get("isRead")
        received_text = item.get("receivedDateTime")
        if (
            not isinstance(message_id, str)
            or not message_id
            or len(message_id) > MAX_MESSAGE_ID
            or not isinstance(is_read, bool)
            or not isinstance(received_text, str)
        ):
            raise PollError("protocol")
        observations.append(
            MailObservation(
                message_id=message_id,
                is_read=is_read,
                received_at=_parse_iso_time(received_text),
            )
        )
    return SourceBatch(
        source_key="external:%s:inbox" % account.id,
        generation=account.generation,
        partition="graph",
        messages=tuple(observations),
    )


# ---------------------------------------------------------------------------
# Push and run orchestration
# ---------------------------------------------------------------------------


def build_push_payload(config: Config, count: int) -> Dict[str, Any]:
    """Build only the documented non-secret push body.

    The subscription key belongs in the Authorization header, not this JSON.
    An empty device allowlist means the user explicitly chose all active devices;
    omission is the documented Remote Push representation for that choice.
    """
    payload: Dict[str, Any] = {
        "title": PUSH_TITLE,
        "body": "发现 %d 封新未读邮件，打开收件箱查看。" % count,
        "action": PUSH_ACTION,
        "icon": PUSH_ICON,
        "interruptionLevel": PUSH_LEVEL,
        "threadId": PUSH_THREAD_ID,
    }
    if config.device_ids:
        payload["deviceIds"] = list(config.device_ids)
    return payload


def send_push(http: Any, config: Config, count: int) -> None:
    _require_fixed_host(PUSH_URL, PUSH_HOST)
    payload = build_push_payload(config, count)
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        response = http.request(
            PUSH_URL,
            "POST",
            {
                "Authorization": "Bearer " + config.push_key,
                "Content-Type": "application/json; charset=utf-8",
                "Accept": "application/json",
                "User-Agent": "SeekMailNotifier/1.0",
            },
            body,
        )
    except HttpError as error:
        raise PollError(error.code)
    if 300 <= response.status < 400:
        raise PollError("redirect")
    if not 200 <= response.status < 300:
        raise PollError("push_http")
    # HTTP 200 only means the API accepted the request.  Delivery is confirmed
    # by the documented body: {ok:true,data:{target_devices:N,results:[...]}}.
    # This still does not prove the phone displayed it; "sent" here is service
    # acceptance, never a UI claim.
    try:
        data = json.loads(response.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise PollError("push_not_delivered")
    if not isinstance(data, dict) or data.get("ok") is not True:
        raise PollError("push_not_delivered")
    delivery = data.get("data")
    if not isinstance(delivery, dict):
        raise PollError("push_not_delivered")
    target = delivery.get("target_devices")
    if isinstance(target, bool) or not isinstance(target, int) or target <= 0:
        raise PollError("push_not_delivered")
    results = delivery.get("results")
    if not isinstance(results, list) or len(results) < target:
        raise PollError("push_not_delivered")
    for result in results:
        if not isinstance(result, dict) or not isinstance(result.get("status"), str):
            raise PollError("push_not_delivered")
        if result["status"].strip().lower() != "sent":
            raise PollError("push_not_delivered")


class Backoff:
    def __init__(self, maximum: int = 3600) -> None:
        self.maximum = maximum
        self._state: Dict[str, Tuple[int, int]] = {}

    def should_skip(self, key: str, now: int) -> bool:
        entry = self._state.get(key)
        return bool(entry and now < entry[1])

    def fail(self, key: str, now: int) -> None:
        count = self._state.get(key, (0, 0))[0] + 1
        delay = min(300 * (2 ** min(count - 1, 6)), self.maximum)
        self._state[key] = (count, now + delay)

    def success(self, key: str) -> None:
        self._state.pop(key, None)


def default_imap_factory(host: str, port: int) -> SafeImapClient:
    return SafeImapClient(host, port, timeout=IMAP_SOCKET_TIMEOUT)


class Notifier:
    def __init__(
        self,
        config: Config,
        data_dir: str,
        http: Optional[Any] = None,
        imap_factory: Optional[Callable[[str, int], Any]] = None,
        now: Optional[Callable[[], float]] = None,
    ) -> None:
        self.config = config
        self.data_dir = data_dir
        self.http = http or SafeHttpClient()
        self.imap_factory = imap_factory or default_imap_factory
        self.now = now or time.time
        self.backoff = Backoff()
        self.state_path = os.path.join(data_dir, STATE_FILE)
        self.tokens = TokenStore(data_dir)

    def run_once(self) -> RunReport:
        if not self.config.enabled:
            return RunReport()
        now = int(self.now())
        state = load_state(self.state_path)
        identities = [
            (account.id, account.generation)
            for account in self.config.accounts
            if account.provider == "microsoft"
        ]
        self.tokens.load(identities)

        batches: List[SourceBatch] = []
        errors: List[Tuple[str, str]] = []

        if self.config.seek_api_key:
            seek_budget = max(0, MAX_SOURCES - len(self.config.accounts))
            if seek_budget <= 0:
                errors.append(("seek", "source_budget"))
            else:
                try:
                    seek_batches, seek_errors = poll_seek(
                        self.config.seek_api_key, self.http, now, max_mailboxes=seek_budget
                    )
                    batches.extend(seek_batches)
                    errors.extend(seek_errors)
                except PollError as error:
                    errors.append(("seek", error.code))

        for index, account in enumerate(self.config.accounts):
            key = _short_hash(account.id)
            if self.backoff.should_skip(key, now):
                errors.append(("account:%d" % index, "backoff"))
                continue
            try:
                if account.provider == "microsoft":
                    batch = poll_graph(account, self.http, self.tokens, now)
                else:
                    batch = poll_imap(account, self.imap_factory, now)
            except PollError as error:
                self.backoff.fail(key, now)
                errors.append(("account:%d" % index, error.code))
                continue
            except (StateCorrupt, StorageError):
                raise
            except Exception:
                # Never surface raw provider/native text or credentials.
                self.backoff.fail(key, now)
                errors.append(("account:%d" % index, "internal"))
                continue
            self.backoff.success(key)
            batches.append(batch)

        state, count, baselines = apply_batches(state, batches, now)
        # State is written before any push.  A push failure is never replayed.
        atomic_write_json(self.state_path, state)

        push_status = "skipped"
        if count > 0:
            try:
                send_push(self.http, self.config, count)
                push_status = "sent"
            except PollError as error:
                push_status = "failed"
                errors.append(("push", error.code))
            except Exception:
                # A malformed local header/token or client encoding problem must
                # fail this push only; never terminate the long-lived poller.
                push_status = "failed"
                errors.append(("push", "internal"))

        # Optional integration with the N1 manage.py status reader.  This file
        # contains counts only and is never allowed to fail the polling round.
        try:
            atomic_write_json(
                os.path.join(self.data_dir, STATUS_FILE),
                {
                    "sources": len(state["sources"]),
                    "errors": min(len(errors), 64),
                    "lastCycleAt": int(time.time()),
                },
            )
        except StorageError:
            pass

        return RunReport(
            count=count,
            baselines=baselines,
            sources=len(state["sources"]),
            errors=tuple(errors),
            push=push_status,
            state_written=True,
        )


# ---------------------------------------------------------------------------
# Process lock, status, CLI
# ---------------------------------------------------------------------------


class ProcessLock:
    def __init__(self, data_dir: str) -> None:
        self.path = os.path.join(data_dir, LOCK_FILE)
        self.fd = -1

    def acquire(self) -> None:
        if fcntl is None:
            raise StorageError("lock_unsupported")
        try:
            fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                os.fchmod(fd, 0o600)
            except (OSError, AttributeError):
                pass
        except OSError:
            raise StorageError("lock_open")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            try:
                os.close(fd)
            except OSError:
                pass
            raise LockBusy()
        self.fd = fd

    def release(self) -> None:
        if self.fd >= 0:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1

    def __enter__(self) -> "ProcessLock":
        self.acquire()
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        self.release()


def lock_status(data_dir: str) -> str:
    if fcntl is None:
        return "unknown"
    path = os.path.join(data_dir, LOCK_FILE)
    if not os.path.exists(path):
        return "free"
    try:
        fd = os.open(path, os.O_RDWR)
    except OSError:
        return "unknown"
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return "busy"
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        return "free"
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _status_payload(config_path: str, data_dir: str) -> Dict[str, Any]:
    payload: Dict[str, Any] = {
        "version": VERSION,
        "config": "invalid",
        "state": "missing",
        "sources": 0,
        "accounts": 0,
        "seek": False,
        "tokens": 0,
        "lock": "unknown",
    }
    try:
        config = load_config(config_path)
        payload.update(
            {
                "config": "valid",
                "accounts": len(config.accounts),
                "seek": bool(config.seek_api_key),
                "enabled": bool(config.enabled),
                "intervalSeconds": config.interval_seconds,
            }
        )
    except ConfigError as error:
        payload["configReason"] = error.reason
        payload["configField"] = error.field
        return payload
    except StorageError:
        payload["configReason"] = "storage"
        return payload

    try:
        state = load_state(os.path.join(data_dir, STATE_FILE))
        payload["state"] = "ok"
        payload["sources"] = len(state["sources"])
        payload["lastUpdatedAt"] = state.get("updatedAt", 0)
    except StateCorrupt:
        payload["state"] = "corrupt"
        payload["sources"] = None
    except StorageError:
        payload["state"] = "unreadable"
        payload["sources"] = None

    try:
        tokens = TokenStore(data_dir)
        payload["tokens"] = len(tokens.load())
    except StateCorrupt:
        payload["tokens"] = None
    except StorageError:
        payload["tokens"] = None

    try:
        payload["lock"] = lock_status(data_dir)
    except Exception:
        payload["lock"] = "unknown"
    return payload


def _run_loop(config: Config, data_dir: str) -> int:
    ensure_data_dir(data_dir)
    try:
        lock = ProcessLock(data_dir)
        lock.acquire()
    except LockBusy:
        LOG.warning("another poller holds the lock; refusing to run in parallel")
        return 3
    except StorageError as error:
        LOG.warning("lock failed: %s", error.reason)
        return 1
    stop = {"value": False}

    def _stop(_signum: int, _frame: Any) -> None:
        stop["value"] = True

    try:
        signal.signal(signal.SIGINT, _stop)
        signal.signal(signal.SIGTERM, _stop)
    except (ValueError, AttributeError):
        pass

    notifier = Notifier(config, data_dir)
    try:
        while not stop["value"]:
            started = time.time()
            try:
                report = notifier.run_once()
            except StateCorrupt as error:
                LOG.error("state/token file is corrupt (%s); refusing to overwrite", error.reason)
                return 4
            except StorageError as error:
                LOG.error("local storage failed: %s", error.reason)
                return 1
            except Exception:
                LOG.error("internal failure; no raw provider or credential text is logged")
                return 1
            LOG.info(
                "round: new=%d baselines=%d sources=%d push=%s errors=%s",
                report.count,
                report.baselines,
                report.sources,
                report.push,
                ",".join(code for _label, code in report.errors) or "none",
            )
            if stop["value"]:
                break
            elapsed = time.time() - started
            time.sleep(max(1.0, float(config.interval_seconds) - elapsed))
    finally:
        lock.release()
    return 0


def _run_once(config: Config, data_dir: str) -> int:
    ensure_data_dir(data_dir)
    try:
        lock = ProcessLock(data_dir)
        lock.acquire()
    except LockBusy:
        LOG.warning("another poller holds the lock; refusing to run in parallel")
        return 3
    except StorageError as error:
        LOG.warning("lock failed: %s", error.reason)
        return 1
    try:
        notifier = Notifier(config, data_dir)
        report = notifier.run_once()
        LOG.info(
            "once: new=%d baselines=%d sources=%d push=%s errors=%s",
            report.count,
            report.baselines,
            report.sources,
            report.push,
            ",".join(code for _label, code in report.errors) or "none",
        )
        return 5 if report.push == "failed" else 0
    except StateCorrupt as error:
        LOG.error("state/token file is corrupt (%s); refusing to overwrite", error.reason)
        return 4
    except StorageError as error:
        LOG.error("local storage failed: %s", error.reason)
        return 1
    except Exception:
        LOG.error("internal failure; no raw provider or credential text is logged")
        return 1
    finally:
        lock.release()


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Seek Mail read-only new-mail notifier")
    parser.add_argument("--config", required=True, help="config v1 JSON path")
    parser.add_argument("--data-dir", help="state/token directory (0700)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="run one polling round")
    mode.add_argument("--check-config", action="store_true", help="schema check only; no network")
    mode.add_argument("--status", action="store_true", help="print redacted status JSON")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    if not logging.getLogger().handlers:
        logging.basicConfig(
            level=logging.INFO,
            format="%(asctime)s %(levelname)s %(message)s",
            stream=sys.stderr,
        )
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.check_config:
        try:
            config = load_config(args.config)
        except ConfigError as error:
            print(json.dumps({"ok": False, "field": error.field, "reason": error.reason}, ensure_ascii=False))
            return 2
        except StorageError:
            print(json.dumps({"ok": False, "reason": "storage"}, ensure_ascii=False))
            return 2
        print(
            json.dumps(
                {
                    "ok": True,
                    "accounts": len(config.accounts),
                    "seek": bool(config.seek_api_key),
                    "pushDevices": len(config.device_ids),
                    "enabled": config.enabled,
                },
                ensure_ascii=False,
            )
        )
        return 0

    if not args.data_dir:
        parser.error("--data-dir is required unless --check-config is used")

    if args.status:
        print(json.dumps(_status_payload(args.config, args.data_dir), ensure_ascii=False, sort_keys=True))
        return 0

    try:
        config = load_config(args.config)
    except ConfigError as error:
        LOG.error("config invalid: %s (%s)", error.field, error.reason)
        return 2
    except StorageError:
        LOG.error("config could not be read")
        return 2

    if args.once:
        return _run_once(config, args.data_dir)
    return _run_loop(config, args.data_dir)


if __name__ == "__main__":
    sys.exit(main())
