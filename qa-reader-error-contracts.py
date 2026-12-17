#!/usr/bin/env python3
"""Offline static contracts for the reader error split.

Read-only: edits no files, runs no Scripting entry, touches no network,
credentials, Keychain, mail store or cache. It only parses the three source
files that were changed for this fix.

Contract:
  error           -> body read failure only; renders the body retry banner
  operationError  -> write operation failure; fixed safe notice, no body retry
  load()          -> only touches error; never clears operationError/uncertain
  mutate/remove/flags/unlock -> operation errors; lock + uncertain preserved
"""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
READER = (ROOT / "spark-reader.tsx").read_text(encoding="utf-8")
CLASSIC = (ROOT / "classic-ui.tsx").read_text(encoding="utf-8")
EXTERNAL = (ROOT / "external-ui.tsx").read_text(encoding="utf-8")

failures: list[str] = []
checks = 0


def check(condition: bool, label: str) -> None:
    global checks
    checks += 1
    if not condition:
        failures.append(label)


def body(text: str, header: str) -> str:
    """Return the brace-matched body of a single-line-signature function."""
    start = text.index(header)
    eol = text.index("\n", start)
    brace = text.rindex("{", start, eol)
    depth = 0
    for index in range(brace, len(text)):
        char = text[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[brace + 1:index]
    raise AssertionError(f"unbalanced body for {header!r}")


# ---------------------------------------------------------------- reader ----
check("operationError?: string" in READER, "reader declares operationError prop")
check("operationError = ''" in READER, "reader defaults operationError to empty")
check(
    "if (error) console.error('[Seek Mail] Reader body load failed', error)" in READER,
    "body error keeps its own log tag",
)
check(
    "if (operationError) console.error('[Seek Mail] Reader operation failed', operationError)" in READER,
    "operation error has a distinct log tag",
)

retry_body = body(READER, "function retryBody()")
check("operationError" not in retry_body, "body retry never depends on operationError")

banner = "{error ? <Button title=\"正文加载失败，点击重试\""
check(banner in READER, "body failure banner is gated by error only")
check("action={retryBody}" in READER.split(banner, 1)[1].split(": null}", 1)[0], "body banner action is retryBody")

notice_start = READER.index("{operationError ?")
notice = READER[notice_start:READER.index(": null}", notice_start)]
check("正文加载失败" not in notice, "operation notice never says the body failed")
check("Button" not in notice, "operation notice has no retry action")
check("retryBody" not in notice, "operation notice is not bound to body retry")
check("${operationError" not in notice, "operation notice never prints raw provider text")
check("写操作不会自动重试" in notice, "operation notice states writes are not auto-retried")

# --------------------------------------------------------------- classic ----
check(
    "const [operationError, setOperationError] = useState('')" in CLASSIC,
    "classic adds a separate operation error state",
)
classic_load = body(CLASSIC, "async function load(force = false)")
check("setError('')" in classic_load and "setError(message(e))" in classic_load, "classic load owns body error")
check("setOperationError" not in classic_load, "classic load never clears operation error")

mutate = body(CLASSIC, "async function mutate(")
check("setOperationError('')" in mutate and "setOperationError(message(e))" in mutate, "mutate records operation error")
check("setError(" not in mutate, "mutate never writes the body error")
check("setUncertain(true)" in mutate, "mutate keeps the uncertain write lock")

remove = body(CLASSIC, "async function removeMail()")
check("setOperationError('')" in remove and "setOperationError(message(e))" in remove, "delete records operation error")
check("setError(" not in remove, "delete never writes the body error")
check("setUncertain(true)" in remove, "delete keeps the uncertain write lock")

classic_unlock = body(CLASSIC, "async function unlock()")
check("setOperationError('')" in classic_unlock, "classic unlock clears only the operation notice")
check("setUncertain(false)" in classic_unlock, "classic unlock requires the explicit acknowledgement")
check("setError(" not in classic_unlock, "classic unlock never clears the body error")

check(
    "error={error} operationError={operationError} preview={preview}" in CLASSIC,
    "classic passes both errors to the reader",
)

# -------------------------------------------------------------- external ----
check(
    "const [operationError, setOperationError] = useState('')" in EXTERNAL,
    "external adds a separate operation error state",
)
external_load = body(EXTERNAL, "async function load(force=false)")
check("setError('')" in external_load and "setError(errorText(e))" in external_load, "external load owns body error")
check("setOperationError" not in external_load, "external load never clears operation error")

flags = body(EXTERNAL, "async function flags(")
check("setOperationError('')" in flags and "setOperationError(errorText(e))" in flags, "flags record operation error")
check("setError(" not in flags, "flags never write the body error")
check("setUncertain(true)" in flags, "flags keep the uncertain write lock")

external_unlock = body(EXTERNAL, "async function unlock()")
check("setOperationError('')" in external_unlock, "external unlock clears only the operation notice")
check("setUncertain(false)" in external_unlock, "external unlock requires the explicit acknowledgement")
check("setError(" not in external_unlock, "external unlock never clears the body error")

check(
    "error={error} operationError={operationError} preview={preview} readOnly={account.readOnly}" in EXTERNAL,
    "external passes both errors to the reader",
)

if failures:
    print(f"FAILED {len(failures)}/{checks}")
    for item in failures:
        print(f" - {item}")
    sys.exit(1)
print(f"OK {checks} static contracts passed")