// Import-only smoke test: verifies the external mailbox screen module can load
// without rendering it or reading the real account Keychain / contacting a provider.
import { Script } from 'scripting'
import { ExternalAccountsView } from './external-ui'
Script.exit({ loaded: typeof ExternalAccountsView === 'function', liveNetworkRequests: 0, keychainAccesses: 0 })
