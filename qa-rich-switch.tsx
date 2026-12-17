// Offline native regression: 3 complete rich -> plain -> rich round trips.
// Uses only synthetic content; no API, Keychain, Storage, or remote resources.
import { Navigation, NavigationStack, List, Section, Text, Script, useState, useEffect } from 'scripting'
import { RichMailBody } from './mail-content'

const sampleHtml = '<h2>正文切换回归</h2><p>切回富文本后，这段内容应始终可见。</p><ul><li>保留强调：<strong>测试通过</strong></li><li>仅使用离线示例</li></ul><table><tr><th>模式</th><th>内容</th></tr><tr><td>富文本</td><td>不应空白</td></tr></table>'

function RegressionView() {
  const [phase, setPhase] = useState(0)
  const rich = phase % 2 === 0
  const appearance = Script.queryParameters.appearance === 'dark' ? 'dark' : 'light'
  useEffect(() => {
    const timers = [1500, 2100, 2700, 3300, 3900, 4500].map((delay, index) => setTimeout(() => setPhase(index + 1), delay))
    return () => timers.forEach(timer => clearTimeout(timer))
  }, [])
  return <NavigationStack preferredColorScheme={appearance}>
    <List navigationTitle="正文切换回归" listStyle="insetGroup">
      <Section header={<Text>{rich ? '富文本正文' : '纯文本正文'}</Text>}>
        {rich ? <RichMailBody html={sampleHtml} remoteImages={false} /> : <Text>纯文本示例：切换不会修改原始 HTML。</Text>}
        <Text key="regression-progress">{`阶段 ${phase}/6 · ${Math.floor(phase / 2)}/3 轮完成 · ${rich ? '富文本' : '纯文本'}`}</Text>
      </Section>
      <Section><Text>仅检查原生往返渲染。计数完成不代表视觉通过，必须核对上方正文实际可见。</Text></Section>
    </List>
  </NavigationStack>
}

async function main() {
  try { await Navigation.present({ element: <RegressionView />, modalPresentationStyle: 'fullScreen' }) }
  finally { Script.exit() }
}
main()
