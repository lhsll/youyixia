# Provider presets: official sources and implementation notes

Date: 2026-12-06. Continuation: 2026-12-07; current merged evidence is in `IMAP-FIVE-REPORT.md` / `IMAP-FIVE-VALIDATION.json`. The old counts/exclusions below are historical. The storage-repair fixture is now corrected (23 checks); current preset QA has no non-async await and is included in the complete 148-source type mirror. IMAP ID is implemented and offline-verified, not live-provider-verified.

Scope: UI-side presets only. No new provider values; every preset maps to `provider: 'imap'` (or the existing `qq`/`gmail` providers) and stores concrete IMAP/SMTP endpoints. No preset field is persisted, so account fingerprints and old stored accounts are unchanged.

## Implementation summary

Files changed:
- `external-validation.ts`: preset/profile registry, endpoint/guidance/password metadata, `profileById`, `presetForAccount`, `externalAccountTypeLabel`; `normalizeExternalImapPassword(provider, input, preset?)`; `validateAccount` now allows **read-only generic IMAP without SMTP**, still requires SMTP for writable accounts.
- `external-ui.tsx`: the add form selects a profile, maps it to the existing provider, prefills fixed/region endpoints, keeps Zoho/Feishu hosts editable, forces iCloud read-only, and shows per-preset enable/auth-code guidance. No other screen was restructured.
- `qa-provider-presets-tests.ts`: new offline suite (55 checks).
- This report.

Behavior decisions:
- `provider` remains exactly `'qq' | 'gmail' | 'microsoft' | 'imap'`.
- Preset is a UI concept. It is never written into `provider`, `ExternalAccount`, or fingerprints.
- Display name after verification is the local input or preset label. The server-provided verified name is never adopted.
- Qq/Gmail keep their existing fixed endpoint behavior and password rules.
- Custom IMAP and every fixed preset always persist real endpoints. A future reader that ignores presets still connects.
- iCloud: IMAP only; `smtp` is omitted; `readOnly` is forced to `true` in the form and in `validateAccount` because writable accounts still require SMTP. Existing read-only accounts with SMTP remain compatible.
- Zoho: global `imap.zoho.com` / `smtp.zoho.com` is only a prefill. EU/IN/CN options are prefills too; hosts stay editable because public help localizes by data center and does not guarantee `.com` everywhere.
- Feishu: no fixed host is invented. The user must copy the server and port shown by Feishu when generating the dedicated password. Host fields stay editable; ports are constrained to 993/465 by the existing validator.
- NetEase ID: the preset guidance now states that the client sends the compatibility IMAP `ID`; a parallel agent has implemented fixed pre/post-login ID support and is running its regression. This report did not verify that code or its live result. The wording deliberately does not promise successful login; if `Unsafe Login` remains, check service enablement, authorization code and provider security policy.

## Official sources checked

All URLs below were opened during this task. Facts are paraphrased, not copied.

### iCloud
- https://support.apple.com/en-us/102525 (published February 03, 2026)
  - IMAP: `imap.mail.me.com`, SSL required, port `993`.
  - SMTP: `smtp.mail.me.com`, SSL required, port `587`; Apple says try TLS/STARTTLS if SSL errors.
  - Password: app-specific password.
  - Username: usually the part before `@icloud.com`; if the client cannot connect, try the full address.
- https://support.apple.com/en-us/102654 (linked from the page): generate an app-specific password under Apple Account security.

Consequence: this client only supports direct TLS 465 for SMTP, so iCloud is deliberately read-only with no SMTP. Apple says the username is usually the short account name and that the full address is also supported if needed; this app always uses the full address. If verification fails, the guidance tells the user to check Apple's official settings/account state. It does not offer an invalid fallback to another preset.

### NetEase 163 / 126 / yeah.net
- https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2a5feb28b66796d3b
  - Enable POP3/SMTP/IMAP in web settings, then create a client authorization code.
  - The code is a 16-character alphanumeric value, usually shown once.
- https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac25c12dcb3d46222b6
  - IMAP with SSL: port `993`; SMTP with SSL: `465` (or `587`).
  - Do not enable STARTTLS.
  - 126.com and yeah.net use the same pattern with their own host names (`imap.126.com`, `smtp.126.com`, `imap.yeah.net`, `smtp.yeah.net`).
- https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2eda07326646e6eb0
  - Official warning: an IMAP client must send IMAP `ID` identity information or it may receive `Unsafe Login. Please contact kefu@188.com for help`.
  - The page provides a JavaMail `store.id(...)` example with name/version/vendor/support-email and links RFC 2971.
- RFC 2971: https://www.rfc-editor.org/rfc/rfc2971 (IMAP ID extension).

### QQ Mail
- https://help.mail.qq.com/detail/0/1087
  - Default third-party protocols are off; enable POP3/SMTP/IMAP in web settings.
  - The client password is a 16-character authorization code; use the full address, never the QQ password.
- https://help.mail.qq.com/detail/108/1090/
  - IMAP `imap.qq.com:993` with SSL; SMTP `smtp.qq.com:465` (or `587`), SSL; full address + 16-character code.

### Gmail / Google Workspace
- https://support.google.com/accounts/answer/185833
  - App password is a 16-digit passcode; requires 2-Step Verification. Some Workspace/Advanced Protection accounts cannot create one.
- https://knowledge.workspace.google.com/admin/sync/set-up-gmail-with-a-third-party-email-client
  - IMAP `imap.gmail.com:993`.
  - SMTP `smtp.gmail.com`: `587`, or `465` when the encrypted connection is set to SSL.
  - Google recommends OAuth; app passwords are for clients that do not support OAuth and require 2SV.

### Yahoo
- https://help.yahoo.com/kb/SLN4075.html
  - IMAP `imap.mail.yahoo.com:993`, SSL.
  - SMTP `smtp.mail.yahoo.com:465 or 587`, SSL + authentication.
  - Password: generate an App Password; full email address as login.
- https://help.yahoo.com/kb/generate-manage-rd-party-passwords-sln15241.html (linked from the above): manage app passwords.

### Fastmail
- https://www.fastmail.help/hc/en-us/articles/1500000278342-Server-names-and-ports
  - IMAP `imap.fastmail.com:993`, SSL/TLS, explicitly **not** STARTTLS.
  - SMTP `smtp.fastmail.com:465`, SSL/TLS, explicitly **not** STARTTLS.
  - App password required; regular password cannot be used.
  - Basic plans do not include IMAP/SMTP/CalDAV/CardDAV access.
- https://www.fastmail.help/hc/en-us/articles/360058752854 (linked): app password creation.

### Zoho Mail
- https://www.zoho.com/mail/help/imap-access.html
  - Enable IMAP access in webmail; with two-factor authentication an application-specific password is required.
  - The public page localizes server names by data center (this session displayed `imap.zoho.sg` / `smtp.zoho.sg`) and links to the account's “Server Configurations Details”.
- https://www.zoho.com.cn/mail/help/imap-access.html
  - Chinese help lists `imap.zoho.com:993` and `smtp.zoho.com:465` (or `587`) for the shown account type.
- https://www.zoho.com/mail/help/zoho-smtp.html
  - `smtp.zoho.<region>` with `465` SSL or `587` TLS; page also localizes by data center.

Consequence: no single `.com` host can be guaranteed for EU/IN/CN. The UI offers global/EU/IN/CN prefills but keeps hosts editable and instructs users to copy the actual values from Zoho's “Server Configurations Details”. EU (`imap.zoho.eu`) and India (`imap.zoho.in`) are candidates only; they were not confirmed by a public Zoho page in this session.

### Tencent Exmail (企业微信邮箱)
- https://open.work.weixin.qq.com/help2/pc/19886
  - Admin enables POP/IMAP/SMTP under 协作 → 邮件 → 安全管理 → 客户端访问权限.
  - Member enables service in webmail → 设置 → 收发信设置 → 开启服务.
  - If secure login is enabled, obtain a client authorization code under 设置 → 邮箱绑定.
  - IMAP `imap.exmail.qq.com:993`; SMTP `smtp.exmail.qq.com:465`; full address + password/authorization code.

### Alibaba Mail (阿里企业邮箱)
- https://help.aliyun.com/zh/document_detail/36576.html
  - Third-party client login is disabled by default; admin must allow it and enable POP3/IMAP permission for the account.
  - Set a third-party client security password.
  - IMAP `imap.qiye.aliyun.com:993`; SMTP `smtp.qiye.aliyun.com:465`; SMTP 587 is not open.
  - Official hosts have trusted certificates; custom-domain server names require the customer's own certificate.
- https://help.aliyun.com/zh/document_detail/444269.html (linked): enable/set the third-party client security password.
- https://help.aliyun.com/zh/document_detail/606337.html (linked): third-party login / POP3 or IMAP permission.

### Feishu Mail (飞书邮箱)
- https://www.feishu.cn/hc/zh-CN/articles/902478147400-在第三方邮箱客户端登录飞书邮箱
  - Admin must first enable third-party client login.
  - Member goes to 飞书 → 设置 → 邮箱 → 第三方邮箱客户端登录 → 生成专用密码.
  - The page instructs users to copy the dedicated password **and the send/receive server addresses and ports shown there**.
  - Third-party login to mail groups is not supported.
- https://www.feishu.cn/hc/zh-CN/articles/360049068017 (linked): admin toggle for third-party client login.

Consequence: Feishu publishes per-account generated server/port values rather than a fixed public host. No `imap.feishu.cn` was asserted. The preset leaves hosts blank and editable.

## IMAP verify and SMTP

Checked without changing `external-imap.ts`:
- `imapAdapter.verify` → `requireSecret` → `validateAccount`, then `withImapSession` selects `INBOX`. `withImapSession` requires `account.imap` and port 993; it does not read or require SMTP.
- `requireSecret`/`withImapSession` previously failed at `validateAccount` for any account without SMTP. The new validator permits that only when `readOnly === true`, which is exactly the iCloud case.
- `sendSmtp` still requires `account.smtp` and port 465. It is unreachable for read-only accounts because:
  - `ExternalComposerView` is disabled when `account.readOnly`;
  - `ExternalMailService.send` throws `permission` before calling the adapter;
  - `imapAdapter.send` delegates to `sendSmtp`, which would reject a missing SMTP endpoint anyway.
- So the IMAP verification path does not assume SMTP. No IMAP-side change is needed for iCloud read-only. NetEase `ID`, open at the preset stage, has since been implemented and covered by offline fixtures; actual provider login remains untested.

## Offline test results

- `qa-provider-presets-tests.ts`: 55 checks passed; 0 live network, 0 Keychain, 0 Storage.
- `qa-external-tests.ts`: 89 checks passed (includes the previous 85 plus current behavior).
- `qa-mail-connection-tests.ts`: 58 checks passed.
- `qa-unified-inbox-folder-tests.ts`: 16 checks passed.
- `qa-keychain-compat-tests.ts`: 38 checks passed.
- `qa-cache-isolation-tests.ts`: 42 checks passed.
- `qa-imap-session-tests.ts`: 50 checks passed.
- `qa-storage-repair-tests.ts` was also attempted but stops after 14 checks. The exact failing label is **`unverified native contains result cannot authorize a write`**, not the missing-key case. Root cause is the test fixture: `function fixture(rawInput: unknown = '', presence: unknown = true)` applies the default when called as `fixture('', undefined)`, so the “unknown presence” probe actually passes `presence === true`; `repairEmptyExternalStore` correctly performs the repair and returns `{ outcome: 'repaired', reason: 'verified', keyExists: true, writesAttempted: 1 }`. Production code behaves correctly for real `undefined` presence (`presence-unverified`) and for a missing key (`undefined` + `contains === false` → `missing-key`, zero writes). Minimal test-only fix would be to set `unknownPresence.io.contains = () => undefined` or pass a sentinel instead of `undefined`; no production file was changed.
- `qa-provider-migration-tests.ts`: 30 checks passed, 0 real I/O. It repeats the exact sequence, records the original fixture collapse, verifies corrected `presence-unverified`, missing-key, runtime-like undefined presence, read-only generic IMAP without SMTP, writable rejection, empty-store readback and read-only account store round-trip. This confirms the storage-repair failure is independent of the `validateAccount` read-only change.
- `qa-external-ui-check.tsx`: module load smoke passed.
- No real mailbox, Keychain, Storage or network was used. No full project typecheck was possible because the shared `postal-mime/4.2.1` path is still denied to the diagnostics reader; `--check` hits the same permission error. Runtime transpile/import tests passed.

## Remaining risks / next IMAP work

1. **NetEase IMAP ID**: a parallel agent has implemented fixed ID handling around login and is running regression; this report does not claim it is verified here. The preset text now says the client sends the compatibility ID and does not promise login success. If `Unsafe Login` persists, check service enablement, authorization code and provider security policy.
2. **iCloud username**: this client always uses the full address; Apple says some accounts prefer only the part before `@`. The guidance keeps Apple's official note and tells the user to check Apple if verification fails; it does not suggest a broken workaround.
3. **SMTP AUTH LOGIN only**: Fastmail/Zoho/Yahoo/iCloud may advertise other mechanisms; current code sends `AUTH LOGIN`. Not changed here.
4. **Zoho region**: EU/IN hosts are prefills, not verified guarantees. Users must copy the account's actual server names.
5. **Feishu**: no fixed host; the user must copy the per-account server/port. Ports outside 993/465 are rejected by this client.
6. **Gmail Workspace**: app passwords may be disabled by admin policy; OAuth is still not implemented.
