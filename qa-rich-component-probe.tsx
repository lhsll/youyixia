import { Navigation, NavigationStack, Script, VStack, useEffect } from 'scripting'
import { RichMailBody } from './mail-content'
function Probe() {
  const dismiss = Navigation.useDismiss()
  useEffect(() => { const timer = setTimeout(dismiss, 5000); return () => clearTimeout(timer) }, [])
  return <NavigationStack><VStack frame={{maxWidth:'infinity'}}><RichMailBody html="<p>Offline body</p>" remoteImages={false} fallbackText="Fallback" /></VStack></NavigationStack>
}
Navigation.present(<Probe />).then(() => Script.exit())
