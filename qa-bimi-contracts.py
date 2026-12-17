"""Read-only UI/runtime contracts; no native app, account or mail IO."""
from pathlib import Path
root = Path(__file__).parent
files = {n: (root/n).read_text() for n in ['mail-bimi-core.ts','mail-bimi-service.ts','mail-bimi-runtime.ts','mail-bimi-ui.tsx','spark-reader.tsx','spark-components.tsx','unified-ui.tsx','spark-settings.tsx']}
checks = 0
def check(condition, name):
    global checks
    assert condition, name
    checks += 1
core,service,runtime,ui = [files[n] for n in ['mail-bimi-core.ts','mail-bimi-service.ts','mail-bimi-runtime.ts','mail-bimi-ui.tsx']]
for absent in ['getKey(', 'Keychain.', 'bodyHtml', 'bodyText', 'externalAccountStore', 'cacheValue(', 'BIMI-Location:']:
    check(absent not in core+service+runtime+ui, 'BIMI isolated: '+absent)
for present in ['default._bimi.${domain}', 'candidates.length === 1', 'domain.length <= 239']:
    check(present in core+service, 'DNS guard '+present)
for present in ['handleRedirect: async () => null', 'timeout: 6', 'signal', 'response.body.getReader()', 'BIMI_SVG_LIMIT', 'sanitizeBimiSvg(response.text)', 'bimiAddressesSafe(addresses,host)', 'this.active < 2', 'this.jobs.size >= 26', 'this.cache.size > 96', '2*1024*1024', 'job.epoch === this.epoch', 'own.controller.abort()', 'queue.splice(queued,1)']:
    check(present in service, 'service guard '+present)
for present in ['!state.isConstrained', '!state.isExpensive', "!state.interfaces.includes('cellular')", 'if (!foreground) bimiResolver.cancelPending()', 'if (!enabled) bimiResolver.clear()', 'AppEvents.scenePhase.removeListener(phaseChanged)']:
    check(present in runtime, 'runtime guard '+present)
for present in ['if (preview) return; return observeBimi', 'preview || !active || !domain || !settings.enabled || !settings.foreground', 'if (!allowed || !alive) return', 'if (alive) setFound(result)', 'release?.()', 'found?.domain === domain', 'setFound(null)', 'if (!preview) saveBimiEnabled(value)', 'if (!preview) clearBimiCache()']:
    check(present in ui, 'hook/settings guard '+present)
for present in ['useBimiLogo(mail?.fromAddress', '!loading && !error', '(!renderContext || contextCurrent)', 'BIMI 域名 Logo · 未验证', '{mail.fromAddress}', '<BimiReaderDetails']:
    check(present in files['spark-reader.tsx'], 'reader integration '+present)
for present in ['preview = true', "preview || !avatars", '<BimiSenderAvatar', 'Logo 未验证', '邮件身份未验证']:
    check(present in files['spark-components.tsx'], 'row integration '+present)
for present in ['preview={preview} bimiActive={!preview && foreground', 'modalDepth === 0']:
    check(present in files['unified-ui.tsx'], 'parent activity guard '+present)
check('<BimiSettingsSection preview={preview}' in files['spark-settings.tsx'], 'setting reachable in reader settings')
for absent in ['checkmark.seal', 'verified: true', 'authenticated: true', '<SVG url=', 'Storage.set(domain', 'console.log(', 'console.error(']:
    check(absent not in core+service+runtime+ui, 'no false claims / remote SVG / mail-domain logs '+absent)
print({'suite':'bimi-ui-runtime-contracts','passed':True,'static_checks':checks})
