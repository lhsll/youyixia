# Seek Mail — independent client

Not an official NodeSeek app; no copied logo or unverified brand claims.

## Direction
Chosen implementation: Spark-inspired iPhone email workflow—compact inbox chrome, account drawer, message-first rows, and a prominent compose action—implemented with native Scripting components. This is an independent client and does not use Spark/NodeSeek logos or imply affiliation. Preserve native navigation, current product behavior, and existing safety confirmations.

## Tokens
- Accent: Spark-inspired mailbox blue, accessible small-label tint light #006DDA / dark #69B4FF; compose fill light #087CF0 / dark #1686F8. Priority/star: restrained warm amber; account indicators use a deterministic recurring palette.
- Canvas: inbox #FFFFFF / #000000; drawer #F2F2F7 / #1E1E1E; settings canvas #F2F2F7 / #000000 and native inset-group cards #FFFFFF / #202022. Message stream stays flat.
- Primary/secondary text: semantic native primary/secondary.
- Display: system rounded/serif where appropriate; body: system SF.
- Typography: largeTitle, title2, headline, body, subheadline, caption.
- Spacing: 4, 8, 16, 24, 32 pt.
- Main controls: native controls, at least 44 pt tap height. Compact header, leading account drawer, plain date-grouped mail stream, floating compose action.
- Reading: left/leading-aligned, selectable plain text, no remote resources.
- States: explicit setup, loading, empty, error/retry, paginated results.
- Privacy: local Keychain only; no message disk cache, no external trackers.
- Distinctive detail: a small source-colored sender rail paired with a blue unread dot. Default list is avatar-free and chronological, with a discrete star glyph for real flags. Avatar/initials and star-priority grouping are opt-in display preferences. Avatar mode may use a discovered BIMI domain logo, always with a visible “Logo 未验证” label; no checkmark/seal or implied message authentication. Reader shows the exact sender address with any logo.
- Sidebar refinement (2026-12-07; supersedes the 2026-11-28 duplicate-account drawer): width 85.5% (max 420pt); one collapsible account-name list with source-color rails, current-source checkmark, and honest loaded-window unread badges. Unread/starred are immediate filters, not navigation chevrons; switching account returns to its inbox and clears hidden search. Low-frequency Seek search, unread/code and management tools collapse under “更多工具”. Settings/add/more remain in a separate fixed footer with no green pill. The folder entry opens the exact current source, or a source chooser that dismisses before presenting one mailbox; external accounts are not promised Seek tags. Unsupported sent/draft/meeting/attachment aggregation is never faked. Centered settings title and round close control remain unchanged. No subscription identity or PRO/PLUS state. The user-approved functional AI assistant remains available.
- Controls: inbox and reader floating action bars share `spark-chrome.ts`: native `UIGlass.regular().interactive()`, 54pt outer height, 12pt group gap, 22pt horizontal inset, 88pt reserved scroll-content space. Plain Button/Menu labels receive one glass layer inside `GlassEffectContainer`; no simulated fill/shadow or nested glass. Reader actions use outline symbols; destructive trash is red, not compose-blue. These are content actions, not navigation tabs. Source-count badges mean loaded-window unread counts; never fabricate totals.
- Settings: native insetGroup List; outline blue SF Symbols; ≥44pt controls; system type styles and Dynamic Type. Appearance/list/star preferences are three isolated local fields; no credentials or message data. Account/connection/reading/management routes preserve existing safety boundaries.
- Visual evidence: synthetic native Scripting captures at 440×860, light/dark and xxxLarge samples; not pixel-identical Spark, and not a cross-device or VoiceOver certification.
- AI assistant (2026-12-07): the middle floating capsule is a real read-only AI entry; ordinary search remains in the top header. Inherits the same blue/semantic canvas/system typography and native modal navigation. Chat has close, new/history controls, suggested questions, multiline input/stop, bounded mail references, and explicit model/upload/cache disclosures. Chat history is memory-only; no new conversation persistence. Current verification is offline logic + native mounting, not screenshot fidelity or keyboard/touch certification. Details: `MAIL-CHAT-REPORT.md`.
