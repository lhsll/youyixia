// Local-only configuration for the optional N1 background notifier.
//
// Fill in the values for YOUR host before using
// 「设置 → 邮件通知 → N1 后台提醒与安全绑定」. They stay on this device:
// nothing here is sent anywhere except the SSH/SFTP connection you start.
//
// host    – LAN address or DNS name of the OpenWrt-style host that will run
//           the read-only notifier (for example "192.0.2.10").
// port    – SSH port, normally 22.
// username– SSH user, normally "root" on OpenWrt.
// hostKey – pinned public host key, exactly as it appears in known_hosts,
//           e.g. "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...".
// keyPath – absolute path to a private key file readable by the Scripting app.
export type N1BackgroundConfig = {
  host: string
  port: number
  username: string
  hostKey: string
  keyPath: string
}

export const N1_BACKGROUND_CONFIG: N1BackgroundConfig = {
  host: '',
  port: 22,
  username: 'root',
  hostKey: '',
  keyPath: '',
}

export function requireN1BackgroundConfig(): N1BackgroundConfig {
  const config = N1_BACKGROUND_CONFIG
  if (!config.host || !config.hostKey || !config.keyPath) {
    throw new Error('N1 后台配置未填写：请先在 mail-background-config.ts 中设置 host、hostKey 与 keyPath。')
  }
  return config
}
