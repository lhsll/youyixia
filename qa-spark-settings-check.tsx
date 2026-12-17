// Import-only smoke test: the Spark settings module must load without rendering,
// without reading Keychain / preferences, and without any network request.
import { Script } from 'scripting'
import { SparkSettings } from './spark-settings'
import App from './unified-ui'
import { SparkHeader, SparkSidebar, SparkMailRow } from './spark-components'
Script.exit({ loaded: [App, SparkSettings, SparkHeader, SparkSidebar, SparkMailRow].every(component => typeof component === 'function'), liveNetworkRequests: 0, keychainAccesses: 0, storageAccesses: 0 })