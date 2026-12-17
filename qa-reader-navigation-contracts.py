"""Source-contract checks for reader navigation, NOT native gesture/UI tests.

Run: python3 qa-reader-navigation-contracts.py
Only reads project source files. Never loads the app or accesses accounts.
"""
from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parent
checks = []


def check(value, name):
    if not value:
        raise AssertionError(name)
    checks.append(name)


def function_source(source, name):
    match = re.search(r"^(?:export )?function " + re.escape(name) + r"\(", source, re.M)
    if not match:
        raise AssertionError("missing function: " + name)
    remaining = source[match.end():]
    end = re.search(r"^(?:export )?function ", remaining, re.M)
    return source[match.start():match.end() + end.start()] if end else source[match.start():]


def check_seek_reader(source, name, state_type, boxes):
    body = function_source(source, name)
    check(f"useState<{state_type} | null>(null)" in body, name + ": local selection starts empty")
    check(body.count("navigationDestination={{") == 1, name + ": one list-owned destination")
    check("isPresented: activeMail !== null" in body, name + ": push binds to local selection")
    check("onChanged: presented => { if (!presented) setActiveMail(null) }" in body,
          name + ": system pop clears only the selection")
    check("onBack={() => setActiveMail(null)}" in body, name + ": reader back does not dismiss its host")
    check("expectedMailboxId={activeMail.mailboxId}" in body,
          name + ": detail verifies selected mailbox identity")
    check(f"mailboxes={{{boxes}}}" in body, name + ": detail receives existing account context")
    check("key={`${activeMail.mailboxId}:${activeMail.id}`}" in body,
          name + ": reader lifecycle key includes mailbox and message")
    destination = body.index("navigationDestination={{")
    rows = body.index("{items.map(")
    check(destination < rows, name + ": destination survives removal of its source row")
    row_source = body[rows:]
    check("<MailDetail" not in row_source, name + ": individual rows do not own the reader")
    check("setActiveMail(item)" in row_source or "setActiveMail(mail)" in row_source,
          name + ": row opens the controlled selection")
    effects = [line for line in body.splitlines() if "useEffect(" in line]
    check(all("activeMail" not in line for line in effects),
          name + ": selection is not a list-reload dependency")
    check("if (activeMail) return" not in body, name + ": list is not replaced by a reader branch")
    return body


classic = (ROOT / "classic-ui.tsx").read_text()
unified = (ROOT / "unified-ui.tsx").read_text()
reader = (ROOT / "spark-reader.tsx").read_text()
unread = check_seek_reader(classic, "UnreadView", "UnreadMail", "mailboxes")
legacy = check_seek_reader(classic, "ClassicApp", "Mail", "boxes")
check("mail.id !== activeMail.id || mail.mailboxId !== activeMail.mailboxId" in unread,
      "UnreadView: update callback refuses mismatched mail identity")
check("applyUnreadReaderUpdate(old, activeMail, mail, activeMailIndex.current)" in unread,
      "UnreadView: read/unread callback uses the tested composite-identity reducer")
check("item.id !== id || item.mailboxId !== activeMail.mailboxId" in unread,
      "UnreadView: deletion cannot remove a same-id item in a different mailbox")
check("setActiveMail(null); setItems([])" in legacy,
      "ClassicApp: connection changes clear any stale reader")
check("<UnreadView preview={preview} mailboxes={boxes}" in legacy,
      "ClassicApp: unread tool receives current mailbox context")
check("<UnreadView preview={preview} mailboxes={boxes}" in unified,
      "Unified tool: unread tool receives current mailbox context")
check("onDeleted?.(id, activeMail.mailboxId)" in unread,
      "UnreadView: parent deletion callback retains mailbox identity")
check("applyClassicMailUpdate(items, mail" in legacy and "removeClassicMail(items, id, mailboxId)" in legacy,
      "ClassicApp: tested reducers handle exact composite update and delete")
check("item.key, true)" in unified and "previousKey, retainFiltered" in unified,
      "Unified detail: live reader flag updates retain reversible filtered headers")
check("onBack={onBack}" in function_source(classic, "MailDetail"),
      "MailDetail: controlled back reaches SparkReader")
check("if (onBack) onBack(); else dismiss()" in function_source(classic, "MailDetail"),
      "MailDetail: successful delete prefers the explicit caller-owned return")
check("const back = onBack || (() => dismiss())" in reader,
      "SparkReader: explicit return callback has precedence over modal dismiss")

external = (ROOT / "external-ui.tsx").read_text()
external_list = function_source(external, "ExternalInboxView")
check("const [activeMail, setActiveMail]" in external_list,
      "ExternalInboxView: reader uses local captured selection")
check("navigationDestination={{ isPresented: activeMail !== null" in external_list,
      "ExternalInboxView: list owns the controlled destination")
check("onChanged: presented => { if (!presented) setActiveMail(null) }" in external_list,
      "ExternalInboxView: system pop clears selection")
check("onBack={() => setActiveMail(null)}" in external_list,
      "ExternalInboxView: explicit return avoids dismissing the account page")
check("key={`${activeMail.accountId}:${activeMail.folderId}:${activeMail.message.id}`}" in external_list,
      "ExternalInboxView: lifecycle key includes account/folder/message")
check("folderId={activeMail.folderId}" in external_list,
      "ExternalInboxView: reader uses the folder captured when opened")
check("setActiveMail({ accountId: account.id, folderId, message: mail })" in external_list,
      "ExternalInboxView: row captures full origin identity")
check(external_list.index("navigationDestination={{") < external_list.index("{messages.map("),
      "ExternalInboxView: destination is independent from removable list rows")
check("<ExternalMessageView" not in external_list[external_list.index("{messages.map("):],
      "ExternalInboxView: individual row does not own the reader")
check("origin.accountId !== account.id" in external_list and "next.id !== origin.message.id" in external_list,
      "ExternalInboxView: callback rejects account/message mismatches")
check("next.folderId !== origin.folderId" in external_list,
      "ExternalInboxView: callback rejects a different folder rather than relabelling it")
check("item.folderId === originFolderId && item.id === originMessageId" in external_list,
      "ExternalInboxView: only the original folder/message row can change")
check("externalMessageSummary(next)" in external_list,
      "ExternalInboxView: list retains only headers, never full reader content")
check(all("activeMail" not in line for line in external_list.splitlines() if "useEffect(" in line),
      "ExternalInboxView: opening/returning is not a list-reload dependency")
check("if (activeMail) return" not in external_list,
      "ExternalInboxView: underlying list remains mounted")
check("</Form></NavigationStack>" in function_source(external, "AddExternalAccount"),
      "AddExternalAccount: Form has a matching closing tag")
check("</List></NavigationStack>" in function_source(external, "ExternalComposerView"),
      "ExternalComposerView: List has a matching closing tag")

print(json.dumps({
    "suite": "reader-navigation-source-contracts",
    "classification": "static source checks; not native interaction or full typecheck",
    "passed": len(checks),
    "checks": checks,
    "renderedApp": False,
    "liveNetworkRequests": 0,
    "keychainAccesses": 0,
    "storageAccesses": 0,
}, ensure_ascii=False))
