// Interactive native QA. Hard-coded preview=true: never reads real accounts.
import { Navigation, Script } from 'scripting'
import App from './unified-ui'
async function main() {
  await Navigation.present({ element: <App preview appearance={Script.queryParameters.appearance === 'light' ? 'light' : 'dark'} previewEmphasizeStars={Script.queryParameters.emphasizeStars === true} previewMode={Script.queryParameters.mode === 'unread' ? 'unread' : 'all'} />, modalPresentationStyle: 'fullScreen' })
  Script.exit({ offlinePreviewClosed: true, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0, smtpSends: 0 })
}
main()
