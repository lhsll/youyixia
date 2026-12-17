import { AppEvents, Navigation, NavigationStack, Script } from 'scripting'
// Main UI shares native Liquid Glass chrome, a confirmation-gated AI assistant and guarded
// BIMI domain-logo discovery (a logo is not an authenticated-message badge).
import App from './ui'
import { runLiveReadOnlyChecks } from './qa-live-readonly'
import { closeImapSessions } from './external-imap'

async function main() {
  // Explicit settings-only deep link. Do not mount the inbox or run any admin
  // action here; credential export still requires the secure page's confirmation.
  const notificationPage = Script.queryParameters.mailNotifications
  if (notificationPage === 'background' || notificationPage === 'local') {
    const { MailNotificationSettings } = await import('./mail-notification-settings')
    const { MailBackgroundSettings } = await import('./mail-background-settings')
    try {
      await Navigation.present({ element: <NavigationStack>{notificationPage === 'background' ? <MailBackgroundSettings /> : <MailNotificationSettings />}</NavigationStack> })
    } finally { Script.exit({ notificationSettingsClosed: true }) }
    return
  }
  if (Script.queryParameters.qaReadingUpgrade === true) {
    const { default: ReadingUpgradePreview } = await import('./qa-reading-upgrade-preview')
    await Navigation.present({ element: <ReadingUpgradePreview appearance={Script.queryParameters.appearance === 'light' ? 'light' : 'dark'} large={Script.queryParameters.large === true} long={Script.queryParameters.long === true} plain={Script.queryParameters.plain === true} />, modalPresentationStyle: 'fullScreen' })
    Script.exit({ offlineReadingUpgradeClosed: true, liveNetworkRequests: 0, modelCalls: 0, mutations: 0 })
    return
  }
  if (Script.queryParameters.qaImageMail === true) {
    const { default: ImageMailPreview } = await import('./qa-image-mail-preview')
    await Navigation.present({ element: <ImageMailPreview appearance={Script.queryParameters.appearance === 'dark' ? 'dark' : 'light'} large={Script.queryParameters.large === true} />, modalPresentationStyle: 'fullScreen' })
    Script.exit({ offlineImageMailClosed: true, liveNetworkRequests: 0, mutations: 0 })
    return
  }
  if (Script.queryParameters.qaRichLayout === true) {
    const { default: RichLayoutPreview } = await import('./qa-rich-layout-preview')
    await Navigation.present({ element: <RichLayoutPreview autoClose={Script.queryParameters.autoClose === true} appearance={Script.queryParameters.appearance === 'dark' ? 'dark' : 'light'} variant={Script.queryParameters.variant === 'short' ? 'short' : Script.queryParameters.variant === 'long' ? 'long' : 'full'} large={Script.queryParameters.large === true} />, modalPresentationStyle: 'fullScreen' })
    Script.exit({ offlineRichLayoutClosed: true, liveNetworkRequests: 0, mutations: 0 })
    return
  }
  if (Script.queryParameters.qaReaderLifecycle === true) {
    const { default: ReaderLifecycle } = await import('./qa-reader-lifecycle')
    await Navigation.present({ element: <ReaderLifecycle appearance={Script.queryParameters.appearance === 'light' ? 'light' : 'dark'} emptyHtml={Script.queryParameters.emptyHtml === true} large={Script.queryParameters.large === true} />, modalPresentationStyle: 'fullScreen' })
    Script.exit({ offlineReaderLifecycleClosed: true, liveNetworkRequests: 0, mutations: 0 })
    return
  }
  if (Script.queryParameters.qaReaderPreview === true) {
    const { default: ReaderPreview } = await import('./qa-reader-preview')
    await Navigation.present({ element: <ReaderPreview appearance={Script.queryParameters.appearance === 'light' ? 'light' : 'dark'} large={Script.queryParameters.large === true} externalReader={Script.queryParameters.external === true} />, modalPresentationStyle: 'fullScreen' })
    Script.exit({ offlineReaderPreviewClosed: true, liveNetworkRequests: 0, mutations: 0 })
    return
  }
  if (Script.queryParameters.qaReaderLive === true) {
    const { runReaderLive } = await import('./qa-reader-live')
    await runReaderLive()
    return
  }
  // Separate opt-in route: never renders App or starts the Seek API requests.
  if (Script.queryParameters.qaGmailVerifyOnce === true) {
    try {
      const { runGmailVerifyOncePage } = await import('./qa-gmail-verify-once')
      Script.exit(await runGmailVerifyOncePage())
    } catch { Script.exit({ outcome: 'failed', stage: 'validation', errorCode: 'unknown', imapConnectionsAttempted: 0, accountSaved: false, mailContentReads: 0, smtpConnections: 0, mutations: 0 }) }
    return
  }
  if (Script.queryParameters.qaGmailStorageProbe === true) {
    try {
      const { runGmailStorageProbe } = await import('./qa-gmail-storage-probe')
      Script.exit(await runGmailStorageProbe())
    } catch { Script.exit({ outcome: 'storage-error', reason: 'sanitized_storage_probe_error' }) }
    return
  }
  if (Script.queryParameters.qaGmailReadOnly === true) {
    try {
      const { runGmailReadOnlyPage } = await import('./qa-gmail-readonly')
      Script.exit(await runGmailReadOnlyPage())
    } catch { Script.exit({ outcome: 'failed', reason: 'sanitized_gmail_runner_error' }) }
    return
  }
  // Explicit read-only assistant probe: preserve this project's own Keychain scope.
  if (Script.queryParameters.qaTestFlightReadOnly === true) {
    try { const { runTestFlightReadOnly } = await import('./qa-mail-chat-testflight-readonly'); Script.exit(await runTestFlightReadOnly()) }
    catch { Script.exit({ suite: 'mail-chat-testflight-live-readonly', completed: false, reason: 'sanitized_probe_failure', mailMutations: 0, liveModelCalls: 0 }) }
    finally { closeImapSessions() }
    return
  }
  // Explicit opt-in development check; uses this project's own Keychain scope.
  if (Script.queryParameters.qaLiveReadOnly === true) {
    try { Script.exit(await runLiveReadOnlyChecks()) }
    catch { Script.exit({ outcome: 'failed', reason: 'sanitized_live_test_runner_error' }) }
    return
  }
  // Mount navigation first. Inbox effects await the shared cache initialization
  // before reading offline headers; migration/pruning must not gate this page.
  const onPhase = (phase: 'active' | 'inactive' | 'background') => { if (phase === 'background') closeImapSessions(undefined, true) }
  AppEvents.scenePhase.addListener(onPhase)
  try { await Navigation.present({ element: <App />, modalPresentationStyle: 'fullScreen' }) }
  finally { AppEvents.scenePhase.removeListener(onPhase); closeImapSessions(); Script.exit() }
}
main()
