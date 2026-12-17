// Offline native presentation for checking WebKit composition after asynchronous load.
import { Navigation, Script } from 'scripting'
import Preview from './preview'
async function main() {
  const screen = typeof Script.queryParameters.screen === 'string' ? Script.queryParameters.screen : 'rich'
  const appearance = Script.queryParameters.appearance === 'dark' ? 'dark' : 'light'
  try { await Navigation.present({ element: <Preview screen={screen} appearance={appearance} />, modalPresentationStyle: 'fullScreen' }) }
  finally { Script.exit() }
}
main()
