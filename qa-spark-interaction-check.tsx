// Import smoke only: does not mount App, read Keychain/Storage, or contact servers.
// Production action/reducer behavior is covered by qa-inbox-actions-tests.ts.
// Native swipes require the separate interactive offline preview.
import { Script } from 'scripting'
import App from './ui'
import { SparkMailRow, SparkHeader, SparkActionNotice, SparkSidebar } from './spark-components'
import { MailDetail, ClassicApp, UnreadView } from './classic-ui'
import { ExternalMessageView } from './external-ui'
import { SparkReader, ReaderSection } from './spark-reader'
const loaded = [App, ClassicApp, UnreadView, SparkMailRow, SparkHeader, SparkActionNotice, SparkSidebar, MailDetail, ExternalMessageView, SparkReader, ReaderSection].every(value => typeof value === 'function')
if (!loaded) throw new Error('reader component import failed')
Script.exit({ suite: 'spark-interaction-import', loaded, renderedApp: false, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
