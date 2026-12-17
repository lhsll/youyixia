import { VStack, Text, Button, useMemo, useState, EnvironmentValuesReader } from 'scripting'
import type { StyledText } from 'scripting'
import { normalizeReaderPlainText } from './mail/richtext'
import { READER_BODY_SIZE } from './mail-reader-type'
import { mailTextSpans, plainMailParts, openReaderLink } from './mail-reader-links'
function SelectableMailText({ text, preview }: { text: string; preview: boolean }) {
  const styled = useMemo<StyledText>(() => ({ content: mailTextSpans(text).map(span => span.url ? { content: span.text, underlineStyle: 'single', onTapGesture: () => { void openReaderLink(span.url!, preview).catch(() => {}) } } : span.text) }), [text, preview])
  return <EnvironmentValuesReader keys={['dynamicTypeSize']}>{values => <Text styledText={{ ...styled, font: READER_BODY_SIZE[values.dynamicTypeSize] || 17 }} font="body" textSelection lineSpacing={5} fixedSize={{ horizontal: false, vertical: true }} frame={{ maxWidth: 'infinity', alignment: 'leading' }} />}</EnvironmentValuesReader>
}
export function PlainMailBody({ text, identity, preview = false }: { text: string; identity: string; preview?: boolean }) {
  const parts = useMemo(() => plainMailParts(normalizeReaderPlainText(text)), [text])
  const [expanded, setExpanded] = useState({ identity: '', quote: false, signature: false })
  const quote = expanded.identity === identity && expanded.quote
  const signature = expanded.identity === identity && expanded.signature
  function toggle(kind: 'quote' | 'signature') { setExpanded(old => ({ identity, quote: old.identity === identity ? old.quote : false, signature: old.identity === identity ? old.signature : false, [kind]: !(old.identity === identity && old[kind]) })) }
  return <VStack alignment="leading" spacing={8} padding={{ vertical: 8 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
    <SelectableMailText text={parts.main} preview={preview} />
    {parts.signature ? <VStack alignment="leading" spacing={8}><Button title={signature ? '收起长签名' : '… 展开长签名'} action={() => toggle('signature')} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} accessibilityValue={signature ? '已展开' : '已折叠'} />{signature ? <SelectableMailText text={parts.signature} preview={preview} /> : null}</VStack> : null}
    {parts.quote ? <VStack alignment="leading" spacing={8}><Button title={quote ? '收起历史回复' : '… 展开历史回复'} action={() => toggle('quote')} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} accessibilityValue={quote ? '已展开' : '已折叠'} />{quote ? <SelectableMailText text={parts.quote} preview={preview} /> : null}</VStack> : null}
  </VStack>
}
