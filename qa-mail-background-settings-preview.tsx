// Synthetic view only: never reads Keychain/Storage/SSH or schedules a notification.
import { NavigationStack } from 'scripting'
import { MailBackgroundSettings } from './mail-background-settings'
export default function MailBackgroundSettingsPreview({ appearance = 'light', large = false }: { appearance?: 'light' | 'dark'; large?: boolean }) {
  return <NavigationStack preferredColorScheme={appearance} dynamicTypeSize={large ? 'xxxLarge' : 'large'}><MailBackgroundSettings preview /></NavigationStack>
}
