import { Navigation, Button, useRef, useEffect } from 'scripting'
import { MailLanguageWorkbench } from './mail-language-ui'
import { spark } from './spark-theme'

type EntryProps = { text: string; mode: 'reading' | 'writing'; disabled?: boolean; preview?: boolean; current?: () => boolean; onApply?: (value: string) => void }
/** The open sheet owns a snapshot, but must still match its live host before IO/apply. */
export function MailLanguageEntry({ text, mode, disabled = false, preview = false, current, onApply }: EntryProps) {
  const mounted = useRef(true), presenting = useRef(false)
  const live = useRef({ text, disabled, current, onApply }); live.current = { text, disabled, current, onApply }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  async function open() {
    if (presenting.current || !mounted.current || live.current.disabled || !live.current.text.trim()) return
    const snapshot = live.current.text
    const valid = () => {
      try { return mounted.current && !live.current.disabled && live.current.text === snapshot && (!live.current.current || live.current.current()) } catch { return false }
    }
    if (!valid()) { await Dialog.alert({ title: '当前文字不可处理', message: '邮件、账户或撰写状态已变化，请关闭当前邮件页面后重新打开。' }); return }
    presenting.current = true
    try {
      await Navigation.present(<MailLanguageWorkbench text={snapshot} mode={mode} preview={preview} current={valid} onApply={mode === 'writing' && onApply ? value => {
        if (!valid() || !live.current.onApply) return false
        live.current.onApply(value); return true
      } : undefined} />)
    } finally { presenting.current = false }
  }
  return <Button title={mode === 'reading' ? '翻译正文 / 选段释义' : '翻译与写作助手'} systemImage={mode === 'reading' ? 'character.bubble' : 'pencil.line'} action={() => { void open() }} disabled={disabled || !text.trim()} buttonStyle="plain" foregroundStyle={spark.blue} font="subheadline" frame={{ minHeight: 44 }} accessibilityHint={mode === 'reading' ? '打开双语翻译工作台，不自动上传邮件' : '先预览翻译或润色结果，确认后才能替换正文；不会发送邮件'} />
}
