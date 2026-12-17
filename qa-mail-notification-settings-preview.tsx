// 离线渲染入口：只合成 state，不读本机通知配置、不发送测试通知、不访问 Keychain / Storage / 网络。
import { NavigationStack } from 'scripting'
import { MailNotificationSettings } from './mail-notification-settings'
import { spark } from './spark-theme'

export default function MailNotificationSettingsPreview({ appearance = 'light', large = false }: { appearance?: 'light' | 'dark'; large?: boolean }) {
  return <NavigationStack preferredColorScheme={appearance} tint={spark.blue} dynamicTypeSize={large ? 'xxxLarge' : 'large'}>
    <MailNotificationSettings preview />
  </NavigationStack>
}
