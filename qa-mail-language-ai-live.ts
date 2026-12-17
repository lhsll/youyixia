/** Explicit, one-request online validation. No mail, keys, provider errors or result persistence. */
import { Script } from 'scripting'
import { loadLanguageAIConfig, suggestScriptingLanguageModel, verifyLanguageAI, ScriptingLanguageError, isScriptingLanguageConfig } from './mail-language-assistant'
import { LanguageServiceError } from './mail-language-service'
async function main() {
  const providers = await Assistant.getProviders()
  const saved = loadLanguageAIConfig()
  const config = saved ?? suggestScriptingLanguageModel(providers)
  const metadata = { suite: 'mail-language-ai-live', configuredAccounts: providers.length, configuredModels: providers.reduce((sum, item) => sum + Object.keys(item.models).length, 0), configWrites: 0, mailReads: 0, sent: 'fixed synthetic connection test only' }
  if (!config) { console.log(JSON.stringify({ ...metadata, verified: false, requests: 0, reason: 'no-configured-text-model' })); return }
  try {
    await verifyLanguageAI(config)
    console.log(JSON.stringify({ ...metadata, verified: true, requests: 1, connection: isScriptingLanguageConfig(config) ? 'scripting' : 'custom', selection: saved ? 'saved-configuration' : 'first-configured-scripting-default', exactAccount: true, model: isScriptingLanguageConfig(config) ? config.modelId : config.model }))
  } catch (error) {
    console.log(JSON.stringify({ ...metadata, verified: false, attempts: 1, fallbackAttempts: 0, code: error instanceof ScriptingLanguageError || error instanceof LanguageServiceError ? error.code : 'safe-unknown-error' }))
  }
}
main().catch(() => { console.log(JSON.stringify({ suite: 'mail-language-ai-live', verified: false, reason: 'configuration-unavailable', fallbackAttempts: 0 })) }).finally(() => Script.exit())
