"""Read-only archive wiring checks. Not a native gesture or live mailbox test."""
from pathlib import Path
import json
ROOT = Path(__file__).resolve().parent
gate = (ROOT / 'inbox-actions.ts').read_text()
resolver = (ROOT / 'seek-archive-folder.ts').read_text()
ui = (ROOT / 'unified-ui.tsx').read_text()
api = (ROOT / 'api.ts').read_text()
activity = (ROOT / 'inbox-action-activity.ts').read_text()
branch = gate.split('const target = await this.archiveFolder.resolve', 1)[1].split("await ports.moveExternal", 1)[0]
handler = ui.split('  async function runInboxAction(', 1)[1].split('  async function unlockInboxAction(', 1)[0]
checks = []
def check(value, name):
    if not value:
        raise AssertionError(name)
    checks.append(name)
check("SEEK_ARCHIVE_FOLDER_NAME = '归档'" in resolver, 'archive folder uses the user-approved exact Chinese name')
check('matches.length > 1' in resolver and 'ids.has(folder.id)' in resolver, 'ambiguous directory names and identities fail closed')
check('private resolving = false' in resolver and 'if (this.resolving) throw' in resolver and 'finally { this.resolving = false }' in resolver, 'resolver refuses overlap and always releases its session lock')
check('private uncertainCreation = false' in resolver and 'if (this.uncertainCreation) throw' in resolver, 'ambiguous creation cannot automatically replay')
check(resolver.count('await ports.createSeekFolder(') == 1 and 'await beforeCreate?.()' in resolver, 'one creation write is preceded by source revalidation')
check(resolver.index('if (!confirmCreate || !await confirmCreate()) return null') < resolver.index('await beforeCreate?.()') < resolver.index('await ports.createSeekFolder('), 'cancellation occurs before source revalidation and any create write')
check('verified.id !== created.id' in resolver and 'created.name?.trim() !== SEEK_ARCHIVE_FOLDER_NAME' in resolver, 'create acknowledgement and fresh unique listing must identify the same folder')
check('private archiveFolder = new SeekArchiveFolderResolver()' in gate and 'sharedSeekScope' in ui and "sharedSeekScope || 'unavailable:seek'" in ui, 'all Seek mailboxes share a credential-scoped gate and resolver')
check('uncertainArchiveKeys.delete(key)' in gate and 'if (error instanceof SeekArchiveFolderError) this.uncertainArchiveKeys.add(item.key)' in gate, 'unlocking unrelated unknown deletion cannot clear a creation lock')
check('if (this.resolving) return false' in resolver and gate.index('!this.archiveFolder.acknowledge()') < gate.index('this.uncertainKeys.delete(key)'), 'busy resolver refuses acknowledgement before any owner lock is deleted')
check('scope === actionActivity.current.scope(item.key) && gate.acknowledge(item.key)' in ui and 'confirming() || actionActivity.current.anyPreparing()) return' in ui, 'UI clears uncertainty only after successful gate acknowledgement and never during preparation')
for name in ['getSeek', 'listSeekFolders', 'createSeekFolder', 'moveSeek']:
    bound = gate.split('export function bindSeekActionPorts(', 1)[1].split('function livePorts', 1)[0]
    line = next(line for line in bound.splitlines() if name + ': async' in line)
    check(line.count('assertCurrent()') >= 2, name + ' is guarded before and after awaiting the submitted credential')
check('beforeCreate.mailboxId !== item.mailboxId' in branch and 'fresh.mailboxId !== item.mailboxId' in branch, 'source identity is verified before create and again before move')
check(branch.index('selectSeekArchiveFolder(await ports.listSeekFolders())') < branch.index('options.onPrepared?.()') < branch.index('await ports.moveSeek('), 'fresh unique target precedes UI submission and the exact move')
check('updated.mailboxId !== item.mailboxId || updated.folderId !== target.id' in branch, 'readback verifies both mailbox and destination before success')
check('ports.readSeek(' not in branch and 'status:' not in branch and 'status =' not in branch, 'archive never substitutes a read flag or guesses the archived status API')
check("if (String(target.id) === item.folderId) throw" in gate, 'mail already in target is not moved or hidden again')
check("if (!target) return { kind: 'cancelled' }" in gate and "if (result.kind === 'cancelled') return" in handler, 'cancelled preparation returns without success or canonical removal')
check('beginConfirmation(item.key)' in handler and 'endConfirmation(item.key, scope)' in handler and "claim(item.key, kind === 'delete')" in handler, 'only an actual creation dialog blocks unrelated mail actions')
check('onPrepared: submitPreparedAction' in handler and 'if (!seekArchive) submitPreparedAction()' in handler, 'Seek archive does not stage a pending hide before its gate is prepared')
check('preparingKeys.delete(stateKey)' in activity and 'this.pending(item.key) || this.preparing(item.key)' in activity, 'submit/cancel clears preparing state while hydration preserves its original header')
check('anyPreparing()' in ui and 'seek-inbox-archive-preparing' in ui, 'preparation is visible and pauses idle work')
check("createSeekFolder: name => createFolder({ name })" in gate and 'moveSeek: moveMailToFolder' in gate, 'live archive uses only the existing official folder APIs')
check("'/folders', 'POST', payload" in api and "'PUT', { folderId }" in api, 'official creation and folder move retain their documented payload shapes')
check('if (isWrite && !keyOverride) invalidateLocalScope(seekCacheScope(key))' in api and 'finally {\n    if (isWrite)' in api, 'existing broad write invalidation is not weakened for unknown moves')
print(json.dumps({'suite': 'seek-archive-source-contracts', 'passed': len(checks), 'checks': checks, 'classification': 'static only; no mailbox IO or native UI'}, ensure_ascii=False))
