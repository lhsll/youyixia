import { randomBytes, createHash } from 'node:crypto'
import { plainBody } from './mail/richtext'
import { ExternalAccount, ExternalDraft, ExternalMailError, ExternalProvider, MailEndpoint } from './external-types'

export const PROVIDER_NAMES: Record<ExternalProvider, string> = { qq: 'QQ / Foxmail', gmail: 'Gmail / Google Workspace', microsoft: 'Outlook / Microsoft 365', imap: '其他 IMAP 邮箱' }
export const PRESET_ENDPOINTS = {
  qq: { imap: { host: 'imap.qq.com', port: 993 }, smtp: { host: 'smtp.qq.com', port: 465 } },
  gmail: { imap: { host: 'imap.gmail.com', port: 993 }, smtp: { host: 'smtp.gmail.com', port: 465 } },
} as const

// Presets are UI-side profiles only. The persisted account stays one of the
// four providers (normally `imap`) and keeps concrete imap/smtp endpoints, so
// old readers, removed presets and custom endpoints remain compatible.
export type ExternalPresetId =
  | 'netease-163'
  | 'netease-126'
  | 'netease-yeah'
  | 'icloud'
  | 'yahoo'
  | 'fastmail'
  | 'zoho'
  | 'tencent-exmail'
  | 'aliyun-exmail'
  | 'feishu'

export interface ExternalPresetRegion { id: string; label: string; imap: MailEndpoint; smtp: MailEndpoint }
export interface ExternalPreset {
  id: ExternalPresetId
  label: string
  /** Fixed endpoints. Omitted for presets whose host must be copied from the provider settings. */
  imap?: MailEndpoint
  smtp?: MailEndpoint
  /** Region-specific candidates; always prefills editable fields, never a guarantee. */
  regions?: ExternalPresetRegion[]
  passwordLabel: string
  /** Only a recognized 4x4 grouped app password has its separators removed. */
  groupedPassword?: boolean
  /** The preset can only read mail; SMTP is deliberately omitted. */
  readOnlyOnly?: boolean
  /** Host fields stay editable because the provider publishes per-account or per-region hosts. */
  editableHosts?: boolean
  guidance: string[]
}

export const EXTERNAL_PRESETS: Record<ExternalPresetId, ExternalPreset> = {
  'netease-163': {
    id: 'netease-163',
    label: '网易 163 邮箱',
    imap: { host: 'imap.163.com', port: 993 },
    smtp: { host: 'smtp.163.com', port: 465 },
    passwordLabel: '163 客户端授权码',
    guidance: [
      '网页版邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP，然后新增客户端授权密码。',
      '网易官方生成的是 16 位字母数字授权码，通常只显示一次；登录用完整邮箱地址 + 授权码，不要输入网页登录密码。',
      '客户端已发送兼容所需的 IMAP ID；若仍出现 Unsafe Login，请确认 IMAP/SMTP 服务已开启、授权码正确，并检查服务商安全策略。',
      '仅支持 IMAP 993 / SMTP 465 直连 TLS，不要勾选 STARTTLS。',
    ],
  },
  'netease-126': {
    id: 'netease-126',
    label: '网易 126 邮箱',
    imap: { host: 'imap.126.com', port: 993 },
    smtp: { host: 'smtp.126.com', port: 465 },
    passwordLabel: '126 客户端授权码',
    guidance: [
      '网页版邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP，然后新增客户端授权密码。',
      '官方为 16 位字母数字授权码，通常只显示一次；登录用完整邮箱地址 + 授权码。',
      '客户端已发送兼容所需的 IMAP ID；若仍出现 Unsafe Login，请确认 IMAP/SMTP 服务已开启、授权码正确，并检查服务商安全策略。',
      '仅支持 IMAP 993 / SMTP 465 直连 TLS。',
    ],
  },
  'netease-yeah': {
    id: 'netease-yeah',
    label: '网易 yeah.net 邮箱',
    imap: { host: 'imap.yeah.net', port: 993 },
    smtp: { host: 'smtp.yeah.net', port: 465 },
    passwordLabel: 'yeah.net 客户端授权码',
    guidance: [
      '网页版邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP，然后新增客户端授权密码。',
      '官方为 16 位字母数字授权码；登录用完整邮箱地址 + 授权码。',
      '客户端已发送兼容所需的 IMAP ID；若仍出现 Unsafe Login，请确认 IMAP/SMTP 服务已开启、授权码正确，并检查服务商安全策略。',
      '仅支持 IMAP 993 / SMTP 465 直连 TLS。',
    ],
  },
  icloud: {
    id: 'icloud',
    label: 'iCloud Mail（仅收信）',
    imap: { host: 'imap.mail.me.com', port: 993 },
    passwordLabel: 'Apple 应用专用密码',
    groupedPassword: true,
    readOnlyOnly: true,
    guidance: [
      '需要 Apple ID 双重认证，并在 appleid.apple.com 生成 App 专用密码。',
      'Apple 官方：IMAP 为 imap.mail.me.com:993；SMTP 为 smtp.mail.me.com:587（STARTTLS）。',
      '本应用只支持 465 直连 TLS，因此此预设不配置 SMTP，并强制只读收信，不能在应用内发送。',
      'Apple 说明用户名通常是 @ 前的账户名，也支持完整地址；本应用固定使用完整邮箱地址。若验证失败，请按 Apple 官方设置与账户状态核对。',
    ],
  },
  yahoo: {
    id: 'yahoo',
    label: 'Yahoo Mail',
    imap: { host: 'imap.mail.yahoo.com', port: 993 },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465 },
    passwordLabel: 'Yahoo 应用密码',
    groupedPassword: true,
    guidance: [
      'Yahoo 账户安全 → 生成应用密码（App Password）；不要使用网页登录密码。',
      '官方 IMAP 为 imap.mail.yahoo.com:993；SMTP 支持 465（也支持 587），本应用使用 465 直连 TLS。',
      '登录用完整 Yahoo 地址 + 应用密码；若账户/地区策略限制第三方客户端，可能仍需官方网页确认。',
    ],
  },
  fastmail: {
    id: 'fastmail',
    label: 'Fastmail',
    imap: { host: 'imap.fastmail.com', port: 993 },
    smtp: { host: 'smtp.fastmail.com', port: 465 },
    passwordLabel: 'Fastmail 应用密码',
    guidance: [
      'Fastmail 设置 → Privacy & Security → App Passwords，创建用于 IMAP/SMTP 的应用密码；不能使用主密码。',
      '官方 IMAP 为 imap.fastmail.com:993；SMTP 为 smtp.fastmail.com:465，仅直连 TLS，不使用 STARTTLS。',
      'Basic 计划不包含 IMAP/SMTP 访问，需要支持第三方客户端的计划。',
    ],
  },
  zoho: {
    id: 'zoho',
    label: 'Zoho Mail',
    imap: { host: 'imap.zoho.com', port: 993 },
    smtp: { host: 'smtp.zoho.com', port: 465 },
    editableHosts: true,
    regions: [
      { id: 'global', label: '全球（zoho.com）', imap: { host: 'imap.zoho.com', port: 993 }, smtp: { host: 'smtp.zoho.com', port: 465 } },
      { id: 'eu', label: '欧洲（zoho.eu，需核对）', imap: { host: 'imap.zoho.eu', port: 993 }, smtp: { host: 'smtp.zoho.eu', port: 465 } },
      { id: 'in', label: '印度（zoho.in，需核对）', imap: { host: 'imap.zoho.in', port: 993 }, smtp: { host: 'smtp.zoho.in', port: 465 } },
      { id: 'cn', label: '中国区（官方帮助仍列 zoho.com）', imap: { host: 'imap.zoho.com', port: 993 }, smtp: { host: 'smtp.zoho.com', port: 465 } },
    ],
    passwordLabel: 'Zoho 应用特定密码',
    guidance: [
      '在 Zoho Mail → 设置 → 邮件账户 → IMAP 访问 中启用 IMAP；启用两步验证时需生成 Application-specific Password。',
      'Zoho 公开帮助页会按数据中心显示不同域名，区域主机不保证通用；请以账户“服务器配置详情”为准。',
      '下方区域只用于预填，服务器地址保持可编辑，请核对后再保存。仅支持 IMAP 993 / SMTP 465 直连 TLS。',
      '免费计划可能不提供 IMAP，管理员策略也可能禁止第三方客户端。',
    ],
  },
  'tencent-exmail': {
    id: 'tencent-exmail',
    label: '腾讯企业邮箱',
    imap: { host: 'imap.exmail.qq.com', port: 993 },
    smtp: { host: 'smtp.exmail.qq.com', port: 465 },
    passwordLabel: '企业邮箱客户端专用密码',
    guidance: [
      '管理员需在企业微信管理端 → 协作 → 邮件 → 安全管理 → 客户端访问权限 开启 IMAP/SMTP。',
      '成员在网页版邮箱 → 设置 → 收发信设置 开启服务；若已开启安全登录，在“邮箱绑定”获取客户端授权码。',
      '官方 IMAP 为 imap.exmail.qq.com:993；SMTP 为 smtp.exmail.qq.com:465，均使用 SSL 直连。',
    ],
  },
  'aliyun-exmail': {
    id: 'aliyun-exmail',
    label: '阿里企业邮箱',
    imap: { host: 'imap.qiye.aliyun.com', port: 993 },
    smtp: { host: 'smtp.qiye.aliyun.com', port: 465 },
    passwordLabel: '第三方客户端安全密码',
    guidance: [
      '管理员需允许第三方客户端登录并开启当前账号的 IMAP 服务权限，否则会拒绝连接。',
      '建议在邮箱设置中开启并设置第三方客户端安全密码，用它代替网页登录密码。',
      '官方 IMAP 为 imap.qiye.aliyun.com:993；SMTP 为 smtp.qiye.aliyun.com:465；SMTP 587 暂未开通。',
      '自定义域名服务器地址需要自行配置受信任证书；本应用只使用官方地址。',
    ],
  },
  feishu: {
    id: 'feishu',
    label: '飞书邮箱',
    editableHosts: true,
    passwordLabel: '飞书专用密码',
    guidance: [
      '管理员需在飞书管理后台 → 产品设置 → 邮箱 → 邮箱管理工具 → 用户功能权限 → 第三方邮箱客户端 开启。',
      '成员在飞书 → 设置 → 邮箱 → 第三方邮箱客户端登录 → 生成专用密码，并复制页面显示的收发信服务器与端口。',
      '飞书未公布固定主机名，本预设不预填服务器地址，请在下方手动填写。仅支持 993/465 直连 TLS。',
      '不支持在第三方客户端登录邮件组。',
    ],
  },
}

export const EXTERNAL_PRESET_IDS = Object.keys(EXTERNAL_PRESETS) as ExternalPresetId[]

export type ExternalProfileId = ExternalProvider | ExternalPresetId
export interface ExternalProfile {
  id: ExternalProfileId
  provider: ExternalProvider
  presetId?: ExternalPresetId
  label: string
}

const BASE_PROFILES: ExternalProfile[] = [
  { id: 'qq', provider: 'qq', label: 'QQ / Foxmail' },
  { id: 'gmail', provider: 'gmail', label: 'Gmail / Google Workspace' },
  { id: 'microsoft', provider: 'microsoft', label: 'Outlook / Hotmail / Microsoft 365' },
]
const PRESET_PROFILES: ExternalProfile[] = EXTERNAL_PRESET_IDS.map(id => ({ id, provider: 'imap', presetId: id, label: EXTERNAL_PRESETS[id].label }))
const CUSTOM_PROFILE: ExternalProfile = { id: 'imap', provider: 'imap', label: '其他 IMAP 邮箱' }
export const EXTERNAL_PROFILES: ExternalProfile[] = [...BASE_PROFILES, ...PRESET_PROFILES, CUSTOM_PROFILE]

export function profileById(value: string): ExternalProfile | undefined {
  return EXTERNAL_PROFILES.find(item => item.id === value)
}

/** Resolve a display/behavior hint from stored endpoints; nothing extra is persisted. */
export function presetForAccount(account: ExternalAccount): ExternalPreset | undefined {
  if (account.provider !== 'imap' || !account.imap?.host) return undefined
  const host = account.imap.host.toLowerCase()
  for (const id of EXTERNAL_PRESET_IDS) {
    const preset = EXTERNAL_PRESETS[id]
    if (preset.editableHosts) {
      const hosts = [preset.imap?.host, ...(preset.regions || []).map(region => region.imap.host)].filter(Boolean) as string[]
      if (hosts.includes(host)) return preset
      continue
    }
    if (preset.imap?.host === host && (preset.smtp ? account.smtp?.host === preset.smtp.host : !account.smtp)) return preset
  }
  return undefined
}

export function externalAccountTypeLabel(account: ExternalAccount): string {
  return presetForAccount(account)?.label || PROVIDER_NAMES[account.provider]
}

export function newAccountId(): string { return randomBytes(16).toString('hex') }
// Shared by the production add form and the opt-in Gmail checker. Only Gmail
// app-password display spaces are removed unconditionally; iCloud/Yahoo strip
// separators only when the input matches a recognized 4x4 grouped app password.
export function normalizeExternalImapPassword(provider: ExternalProvider, input: string, preset?: ExternalPresetId): string {
  if (typeof input !== 'string' || provider === 'microsoft') throw new ExternalMailError('validation', '请输入邮箱授权码或应用专用密码。')
  let password = input
  if (provider === 'gmail') {
    password = input.replace(/ /g, '')
    if (!/^[A-Za-z0-9]{16}$/.test(password)) throw new ExternalMailError('validation', '请输入16位 Google 应用专用密码；分组空格会自动去除，不要使用主密码或验证码。')
  } else if (preset === 'icloud' || preset === 'yahoo') {
    if (/^(?:[A-Za-z0-9]{4}[- ]){3}[A-Za-z0-9]{4}$/.test(password)) password = password.replace(/[- ]/g, '')
  }
  if (!password.trim() || password.length > 512 || /[\r\n\x00]/.test(password)) throw new ExternalMailError('validation', '邮箱授权码或应用专用密码格式无效，请重新输入。')
  return password
}
export function normalizeAddress(value: string): string {
  const address = value.trim().toLowerCase()
  if (address.length > 254 || !/^[a-z0-9.!#$%&'*+\-\/=?^_`{|}~]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/i.test(address) || /[\r\n\x00<>\s]/.test(address) || address.includes('..')) {
    throw new ExternalMailError('validation', '请输入完整的邮箱地址，不要包含显示名、空格或换行。')
  }
  return address
}
export function validateEndpoint(endpoint: MailEndpoint): MailEndpoint {
  const host = endpoint.host.trim().toLowerCase()
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) || /(?:^|\.)(?:localhost|local|internal)$/.test(host)) throw new ExternalMailError('validation', '服务器请填写完整域名，不含协议、路径、用户名或 IP 地址。')
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535 || [25, 143, 587].includes(endpoint.port)) throw new ExternalMailError('validation', '仅支持直接 TLS 连接，不能使用 25、143、587 的 STARTTLS 端口。')
  return { host, port: endpoint.port }
}
export function validateAccount(account: ExternalAccount): ExternalAccount {
  if (!account || !/^[a-f0-9]{32}$/.test(account.id) || !['qq', 'gmail', 'microsoft', 'imap'].includes(account.provider) || typeof account.readOnly !== 'boolean' || !Number.isFinite(account.createdAt) || typeof account.name !== 'string') throw new ExternalMailError('validation', '账户配置不完整，请重新添加。')
  const address = normalizeAddress(account.address)
  const name = account.name.trim().slice(0, 100)
  if (/[\r\n\x00]/.test(name)) throw new ExternalMailError('validation', '账户名称不能包含换行。')
  if (account.provider === 'microsoft') {
    if (typeof account.clientId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(account.clientId)) throw new ExternalMailError('validation', '请输入微软应用注册的 Application (client) ID。')
    // Only the public, multi-tenant endpoint is used; never accept caller token URLs.
    return { id: account.id, provider: 'microsoft', address, name, clientId: account.clientId, tenant: 'common', readOnly: account.readOnly, createdAt: account.createdAt }
  }
  if (account.provider === 'qq' && !/@(?:qq\.com|foxmail\.com|vip\.qq\.com)$/.test(address)) throw new ExternalMailError('validation', 'QQ / Foxmail 预设需填写对应的 QQ 或 Foxmail 邮箱地址。')
  const preset = account.provider === 'qq' || account.provider === 'gmail' ? PRESET_ENDPOINTS[account.provider] : null
  const imap = preset?.imap || account.imap
  const smtp = preset?.smtp || account.smtp
  if (!imap) throw new ExternalMailError('validation', '请填写 IMAP 服务器。')
  // Generic read-only IMAP accounts may omit SMTP (for example iCloud, whose
  // official SMTP only offers 587/STARTTLS). Writable accounts still require it.
  if (!account.readOnly && !smtp) throw new ExternalMailError('validation', '非只读账户需要填写 SMTP 服务器。')
  return { id: account.id, provider: account.provider, address, name, imap: validateEndpoint(imap), smtp: smtp ? validateEndpoint(smtp) : undefined, readOnly: account.readOnly, createdAt: account.createdAt }
}
export function accountFingerprint(account: ExternalAccount): string {
  const valid = validateAccount(account)
  return createHash('sha256').update([valid.provider, valid.address, valid.imap?.host || '', valid.imap?.port || ''].join('|')).digest('hex')
}
// A pending-send lock follows the mailbox identity across endpoint changes and
// credential replacement. It intentionally stores only a one-way hash.
export function pendingSendFingerprint(account: ExternalAccount): string {
  const valid = validateAccount(account)
  return createHash('sha256').update([valid.provider, valid.address].join('|')).digest('hex')
}
export function parseRecipients(text: string): string[] { return [...new Set(text.split(/[,;，；\n]+/).map(s => s.trim()).filter(Boolean).map(normalizeAddress))] }
export function validateDraft(draft: ExternalDraft): ExternalDraft {
  if (!draft || !Array.isArray(draft.to) || !Array.isArray(draft.cc) || !Array.isArray(draft.bcc) || typeof draft.subject !== 'string' || typeof draft.body !== 'string') throw new ExternalMailError('validation', '邮件内容不完整。')
  const normalized = { to: draft.to.map(normalizeAddress), cc: draft.cc.map(normalizeAddress), bcc: draft.bcc.map(normalizeAddress), subject: draft.subject.trim(), body: draft.body }
  if (!normalized.to.length || normalized.to.length + normalized.cc.length + normalized.bcc.length > 50) throw new ExternalMailError('validation', '请填写收件人；单次最多 50 个收件地址。')
  if (!normalized.subject || normalized.subject.length > 200 || /[\r\n\x00]/.test(normalized.subject)) throw new ExternalMailError('validation', '主题需为 1–200 个字符，且不能包含换行。')
  if (!normalized.body.trim() || normalized.body.length > 500_000 || /\x00/.test(normalized.body)) throw new ExternalMailError('validation', '请填写正文；纯文本正文最多 50 万字符。')
  return normalized
}
export function opaqueId(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\r\n\x00]/.test(value)) throw new ExternalMailError('validation', '邮件或文件夹标识无效，请刷新列表。')
  return value
}
export function plainExternalBody(mail: { bodyText?: string; bodyHtml?: string }): string {
  return plainBody(mail)
}
