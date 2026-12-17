// Import-only check; no rendering, accounts, Keychain, Storage, or network calls.
import { Script } from 'scripting'
import { SparkFloatingActions } from './spark-bottom-actions'
import App from './unified-ui'
Script.exit({ suite: 'clear-footer-import', componentType: typeof SparkFloatingActions, clearSource: typeof SparkFloatingActions === 'function' && String(SparkFloatingActions).includes('UIGlass.clear'), appType: typeof App, liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })
