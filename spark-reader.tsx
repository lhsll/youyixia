import { Navigation, VStack, HStack, Spacer, ScrollView, Text, Image, Button, Menu, ProgressView, Divider, GlassEffectContainer, useState, useMemo, useRef, useEffect } from 'scripting'
import type { VirtualNode } from 'scripting'
import { RichMailBody, prepareRichHtml, richBodyNeedsWebView } from './mail-content'
import type { RichDocument } from './mail-content'
import { prepareCachedRichDocument } from './mail-render-cache'
import type { ReaderRenderContext } from './mail-render-cache'
import { cacheGeneration } from './mail-cache-bridge'
import { senderImageTrust, imageSender, remoteImagePermission, IMAGE_PRIVACY_WARNING } from './mail-image-policy'
import { PlainMailBody } from './mail-plain-body'
import { ReaderSummary } from './mail-reader-summary'
import { MailLanguageEntry } from './mail-language-entry'
import { ReaderSmartActions } from './mail-reader-smart-actions'
import type { RichLayoutHandle } from './mail-content'
import { sparkChrome, sparkControlGlass } from './spark-chrome'
import { spark } from './spark-theme'
import { ReaderMessage, readerDate } from './reader-model'
import { normalizeReaderPlainText } from './mail/richtext'
import { useBimiLogo, BimiLogoImage, BimiReaderDetails } from './mail-bimi-ui'

export function ReaderSection({ title, children }: { title?: string; children?: VirtualNode | (VirtualNode | null | boolean)[] }) {
  return <VStack alignment="leading" spacing={10} padding={{ horizontal: 16, vertical: 16 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{title ? <Text font="headline">{title}</Text> : null}{children}</VStack>
}
function ReaderIcon({ symbol, label, action, disabled = false, selected = false }: { symbol: string; label: string; action: () => void; disabled?: boolean; selected?: boolean }) {
  return <Button action={action} buttonStyle="plain" disabled={disabled} accessibilityLabel={label}><Image systemName={symbol} font="title2" foregroundStyle={selected ? spark.blue : 'label'} frame={{ width: 44, height: sparkChrome.size }} contentShape="rect" /></Button>
}
const EMPTY_INLINE_IMAGES: Record<string, string> = Object.freeze({})
const EMPTY_RICH = prepareRichHtml('')
export type SparkReaderProps = {
  mail: ReaderMessage | null; plainText: string; accountLabel?: string; loading?: boolean; busy?: boolean; error?: string; operationError?: string; preview?: boolean; readOnly?: boolean; uncertain?: boolean
  renderContext?: ReaderRenderContext
  languageCurrent?: () => boolean
  backLabel?: string; readOnlyHint?: string
  showRich: boolean; remoteImages: boolean; inlineImages?: Record<string, string>; setShowRich: (value: boolean) => void
  onBack?: () => void; retry: () => void; onRead: () => void; onFlag: () => void; onComplete?: () => void; completeLabel?: string; completeHint?: string; onDelete?: () => void
  onReply?: () => void; onForward?: () => void; organize?: VirtualNode; attachments?: VirtualNode; recovery?: VirtualNode
}

// One reader surface for both Seek and external providers. The caller owns mailbox
// IO; the BIMI child independently guards optional, public-domain-only discovery.
export function SparkReader({ mail, plainText = '', accountLabel, loading = false, busy = false, error = '', operationError = '', preview = false, readOnly = false, uncertain = false, renderContext, languageCurrent, backLabel = '返回邮件列表', readOnlyHint = '只读账户 · 可阅读和导出支持的附件，不能完成、删除或修改标记。', showRich, remoteImages, inlineImages = EMPTY_INLINE_IMAGES, setShowRich, onBack, retry, onRead, onFlag, onComplete, completeLabel = '完成', completeHint, onDelete, onReply, onForward, organize, attachments, recovery }: SparkReaderProps) {
  const dismiss = Navigation.useDismiss()
  plainText = normalizeReaderPlainText(plainText)
  const [expanded, setExpanded] = useState(false)
  const [bimiVisible, setBimiVisible] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [preparationAttempt, setPreparationAttempt] = useState(0)
  const bodyLayout = useRef<(() => void) | null>(null) as RichLayoutHandle
  const identity = useMemo(() => JSON.stringify([renderContext?.scope, renderContext?.id, mail?.fromAddress, mail?.subject, mail?.bodyHtml, plainText]), [renderContext?.scope, renderContext?.id, mail?.fromAddress, mail?.subject, mail?.bodyHtml, plainText])
  const activeIdentity = useRef(identity); activeIdentity.current = identity
  useEffect(() => { setExpanded(false); setDetailsOpen(false); setImageError('') }, [identity])
  useEffect(() => { if (error) console.error('[Seek Mail] Reader body load failed', error) }, [error])
  useEffect(() => { if (operationError) console.error('[Seek Mail] Reader operation failed', operationError) }, [operationError])
  const [override, setOverride] = useState({ identity: '', allow: false })
  const [trustRevision, setTrustRevision] = useState(0)
  const [imageError, setImageError] = useState('')
  const [network, setNetwork] = useState<'checking' | 'normal' | 'limited' | 'unknown'>(preview ? 'normal' : 'checking')
  useEffect(() => {
    if (preview) return
    let alive = true; setNetwork('checking')
    void Device.getNetworkState().then(state => { if (alive) setNetwork(state.status !== 'satisfied' ? 'unknown' : state.isConstrained || state.isExpensive || state.interfaces.includes('cellular') ? 'limited' : 'normal') }).catch(() => { if (alive) setNetwork('unknown') })
    return () => { alive = false }
  }, [identity, preview])
  const contextCurrent = !!renderContext?.scope && renderContext.generation === cacheGeneration(renderContext.scope)
  const bimi = useBimiLogo(mail?.fromAddress || '', preview, bimiVisible && !!mail && !loading && !error && (!renderContext || contextCurrent))
  const trusted = useMemo(() => !preview && contextCurrent && senderImageTrust.allows(renderContext!.scope, mail?.fromAddress || ''), [preview, contextCurrent, renderContext?.scope, mail?.fromAddress, trustRevision])
  const imagesAllowed = remoteImagePermission({ preview, network, global: remoteImages, trusted, override: override.identity === identity ? override.allow : undefined })
  const request = useMemo(() => ({ html: mail?.bodyHtml || '', remote: imagesAllowed, inline: inlineImages, context: preview ? undefined : renderContext, attempt: preparationAttempt }), [mail?.bodyHtml, imagesAllowed, inlineImages, renderContext?.scope, renderContext?.id, renderContext?.generation, preview, preparationAttempt])
  const [prepared, setPrepared] = useState<{ request: typeof request; rich: RichDocument; failed?: boolean } | null>(null)
  useEffect(() => {
    let alive = true
    void prepareCachedRichDocument(request.context, request.html, request.remote, request.inline).then(rich => { if (alive) setPrepared({ request, rich }) }).catch(error => {
      console.error('[Seek Mail] Body preparation failed', error)
      try { const rich = prepareRichHtml(request.html, request.remote, request.inline); if (alive) setPrepared({ request, rich }) }
      catch (fallbackError) { console.error('[Seek Mail] Body fallback failed', fallbackError); if (alive) setPrepared({ request, rich: EMPTY_RICH, failed: true }) }
    })
    return () => { alive = false }
  }, [request])
  const bodyFailed = prepared?.request === request && prepared.failed === true
  function retryBody() { setPreparationAttempt(value => value + 1); if (!preview) retry() }
  const safeHtml = prepared?.request === request ? prepared.rich : EMPTY_RICH
  const preparing = prepared?.request !== request && Boolean(mail?.bodyHtml?.trim())
  const richAvailable = useMemo(() => safeHtml.hasContent && richBodyNeedsWebView(safeHtml, plainText), [safeHtml, plainText])
  const plainEquivalent = safeHtml.hasContent && !richAvailable
  async function loadImages(always = false) {
    const key = identity
    if (preview) { await Dialog.alert({ title: '离线图片示例', message: '正式阅读时会先确认隐私风险，再按次或按发件人许可加载。此处不发起任何远程图片请求。' }); return }
    if (!await Dialog.confirm({ title: always ? '允许此发件人自动加载图片？' : '加载这封邮件的图片？', message: IMAGE_PRIVACY_WARNING + (network !== 'normal' ? '\n\n当前为蜂窝、计费、低数据或未知网络，将按你的本次选择加载。' : ''), confirmLabel: always ? '保存许可并加载' : '本次加载', cancelLabel: '取消' })) return
    if (activeIdentity.current !== key) return
    try {
      if (always && !preview) { if (!contextCurrent || !renderContext) throw new Error('账户状态已变化，请重新打开邮件。'); senderImageTrust.set(renderContext.scope, mail?.fromAddress || '', true); setTrustRevision(value => value + 1) }
      setImageError(''); setOverride({ identity: key, allow: true })
    } catch (error) { console.error('[Seek Mail] Image permission save failed', error); setImageError('图片设置未保存，请重试。'); setDetailsOpen(true) }
  }
  function revokeTrust() {
    try { if (!preview && renderContext) senderImageTrust.set(renderContext.scope, mail?.fromAddress || '', false); setTrustRevision(value => value + 1); setOverride({ identity, allow: false }); setImageError('') }
    catch (error) { console.error('[Seek Mail] Image permission removal failed', error); setImageError('图片设置未保存，请重试。'); setDetailsOpen(true) }
  }
  const rawHtmlPresent = typeof mail?.bodyHtml === 'string' && Boolean(mail.bodyHtml.trim())
  const glass = sparkControlGlass()
  const unavailable = !mail || loading || busy || uncertain || readOnly
  const back = onBack || (() => dismiss())
  function menu() {
    return <Menu menuIndicator="hidden" accessibilityLabel="更多邮件操作" label={<Image systemName="ellipsis" font="title2" foregroundStyle="label" frame={{ width: 44, height: sparkChrome.size }} />}>
      <Button title={mail?.isRead ? '标记为未读' : '标记为已读'} systemImage={mail?.isRead ? 'envelope.badge' : 'envelope.open'} action={onRead} disabled={unavailable} />
      <Button title={mail?.isFlagged ? '取消星标' : '添加星标'} systemImage={mail?.isFlagged ? 'star.slash' : 'star'} action={onFlag} disabled={unavailable} />
      {onComplete ? <Button title={completeLabel} systemImage="checkmark" action={onComplete} disabled={unavailable} /> : null}
      {onReply ? <Button title="回复（新邮件）" systemImage="arrowshape.turn.up.left" action={onReply} disabled={!mail || loading || busy} /> : null}
      {onForward ? <Button title="转发（不含附件）" systemImage="arrowshape.turn.up.right" action={onForward} disabled={!mail || loading || busy} /> : null}
      {organize}
      {richAvailable || preparing ? <Button title={showRich ? '显示纯文本' : '显示富文本'} systemImage={showRich ? 'text.alignleft' : 'doc.richtext'} action={() => setShowRich(!showRich)} disabled={busy} /> : null}
      <Button title={expanded ? '收起邮件信息' : '查看完整邮件信息'} systemImage="info.circle" action={() => setExpanded(!expanded)} />
      <Button title="重新读取邮件" systemImage="arrow.clockwise" action={retry} disabled={preview || loading || busy} />
      {onDelete ? <Button title="删除邮件" systemImage="trash" role="destructive" action={onDelete} disabled={unavailable} /> : null}
    </Menu>
  }
  return <VStack onAppear={() => setBimiVisible(true)} onDisappear={() => setBimiVisible(false)} spacing={0} navigationTitle="" navigationBarVisibility="hidden" background={spark.background} tint={spark.blue} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }}>
    <HStack spacing={12} padding={{ horizontal: 16, top: 6, bottom: 12 }}>
      <VStack spacing={0} background={{ style: spark.field, shape: 'circle' }}><ReaderIcon symbol="chevron.left" label={backLabel} action={back} /></VStack>
      <Spacer />
      <HStack spacing={10} padding={{ horizontal: 8 }} background={{ style: spark.field, shape: 'capsule' }}>
        <ReaderIcon symbol={mail?.isFlagged ? 'star.fill' : 'star'} label={mail?.isFlagged ? '取消星标' : '添加星标'} action={onFlag} selected={mail?.isFlagged === true} disabled={unavailable} />
        <ReaderIcon symbol={mail?.isRead ? 'envelope.badge' : 'envelope.open'} label={mail?.isRead ? '标记为未读' : '标记为已读'} action={onRead} disabled={unavailable} />
        {menu()}
      </HStack>
    </HStack>
    <ScrollView scrollIndicator="automatic" onScrollGeometryChange={{ of: 'containerSize', onChanged: (previous, next) => { if (previous.width !== next.width) bodyLayout.current?.() } }} overlay={{ alignment: 'bottom', content: <GlassEffectContainer spacing={8}><HStack spacing={sparkChrome.gap} padding={{ horizontal: sparkChrome.horizontal, top: 7, bottom: 10 }}>
      <HStack spacing={0} padding={{ horizontal: 8 }} frame={{ maxWidth: 'infinity', height: sparkChrome.size }} contentShape="capsule" glassEffect={{ glass, shape: 'capsule' }}>
        <ReaderIcon symbol={mail?.isRead ? 'circle' : 'circle.inset.filled'} label={mail?.isRead ? '标记为未读' : '标记为已读'} action={onRead} selected={mail?.isRead === false} disabled={unavailable} />
        {onReply ? <ReaderIcon symbol="arrowshape.turn.up.left" label="回复，打开待确认的新邮件" action={onReply} disabled={!mail || loading || busy} /> : null}
        {onComplete ? <ReaderIcon symbol="checkmark" label={completeLabel} action={onComplete} disabled={unavailable} /> : null}
        {onForward ? <ReaderIcon symbol="arrowshape.turn.up.right" label="转发正文，不含附件" action={onForward} disabled={!mail || loading || busy} /> : null}
        <Spacer />{busy ? <ProgressView frame={{ width: 44, height: sparkChrome.size }} /> : menu()}
      </HStack>
      {onDelete ? <Button action={onDelete} buttonStyle="plain" accessibilityLabel="删除邮件，操作前需要确认" disabled={unavailable}><Image systemName="trash" font="title2" foregroundStyle="systemRed" frame={{ width: sparkChrome.size, height: sparkChrome.size }} contentShape="circle" glassEffect={{ glass, shape: 'circle' }} /></Button> : null}
    </HStack></GlassEffectContainer> }}><VStack alignment="leading" spacing={0} padding={{ bottom: sparkChrome.reservedBottom + 16 }}>
      <Text font="title2" fontWeight="bold" textSelection fixedSize={{ horizontal: false, vertical: true }} frame={{ maxWidth: 'infinity', alignment: 'leading' }} padding={{ horizontal: 16, top: 12, bottom: 24 }}>{mail?.subject || (loading ? '正在读取邮件…' : '（无主题）')}</Text>
      {error ? <Button title="正文加载失败，点击重试" systemImage="arrow.clockwise" action={retryBody} disabled={loading || busy} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} padding={{ horizontal: 16, bottom: 8 }} /> : null}
      {operationError ? <Text font="subheadline" foregroundStyle={spark.secondary} frame={{ maxWidth: 'infinity', alignment: 'leading' }} padding={{ horizontal: 16, bottom: 8 }}>{'操作未完成：写操作不会自动重试。请稍后重试；若结果不确定，请先到服务商核对后再解锁。'}</Text> : null}
      {recovery}
      {mail ? <VStack alignment="leading" spacing={0} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
        <VStack alignment="leading" spacing={2} padding={{ horizontal: 16, top: 14, bottom: 8 }}>
          <HStack alignment="center" spacing={10}>
            {bimi.result?.status === 'logo' ? <BimiLogoImage result={bimi.result} /> : null}
            <VStack alignment="leading" spacing={3} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
              <HStack alignment="firstTextBaseline" spacing={10}><Text font="body" fontWeight="medium" foregroundStyle="label" lineLimit={2} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>{mail.fromName || mail.fromAddress || '未知发件人'}</Text><Text font="caption" foregroundStyle={spark.secondary} monospacedDigit fixedSize>{readerDate(mail.receivedAt, true)}</Text></HStack>
              {bimi.result?.status === 'logo' ? <VStack alignment="leading" spacing={2}><Text font="caption" foregroundStyle={spark.secondary} textSelection>{mail.fromAddress}</Text><Text font="caption" foregroundStyle={spark.secondary}>BIMI 域名 Logo · 未验证</Text></VStack> : null}
            </VStack>
          </HStack>
          <Button action={() => setExpanded(!expanded)} buttonStyle="plain" accessibilityLabel={expanded ? '收起邮件信息' : '展开收发件人、账户与日期'}><HStack spacing={5} frame={{ maxWidth: 'infinity', minHeight: 44, alignment: 'leading' }}><Text font="subheadline" foregroundStyle={spark.blue} lineLimit={expanded ? undefined : 1}>{`至：${mail.toAddress || accountLabel || '未提供收件人'}`}</Text><Image systemName={expanded ? 'chevron.up' : 'chevron.down'} font="caption2" foregroundStyle={spark.blue} /></HStack></Button>
          {expanded ? <VStack alignment="leading" spacing={8} padding={{ top: 4, bottom: 12 }}><Text font="subheadline" textSelection>{`发件人：${mail.fromAddress || '未提供'}`}</Text><Text font="subheadline" textSelection>{`收件人：${mail.toAddress || '未提供'}`}</Text>{accountLabel ? <Text font="caption" foregroundStyle={spark.secondary} textSelection>{`当前账户：${accountLabel}`}</Text> : null}<Text font="caption" foregroundStyle={spark.secondary}>{readerDate(mail.receivedAt) || '未提供日期'}</Text></VStack> : null}
        </VStack>
        <Divider />
        {!loading && !error && (!renderContext || contextCurrent) ? <ReaderSmartActions key={identity} mail={mail} identity={identity} accountLabel={accountLabel} preview={preview} current={() => activeIdentity.current === identity && (!renderContext || renderContext.generation === cacheGeneration(renderContext.scope))} /> : null}
        {!loading && !error ? <VStack key={identity + ':language'} alignment="leading" padding={{ horizontal: 16 }}><MailLanguageEntry text={plainText} mode="reading" preview={preview} disabled={busy} current={() => activeIdentity.current === identity && (preview || languageCurrent?.() === true)} /></VStack> : null}
        <VStack key="reader-body" alignment="leading" spacing={0} padding={{ top: 4, bottom: 16 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
          {(richAvailable || preparing) && !loading ? <HStack spacing={12} padding={{ horizontal: 16, bottom: 4 }}>
            {showRich && safeHtml.remoteImageCount > 0 ? <Button action={() => { if (imagesAllowed) setOverride({ identity, allow: false }); else void loadImages() }} buttonStyle="plain" foregroundStyle={spark.secondary} accessibilityLabel={imagesAllowed ? '远程图片已开启，停止显示远程图片' : '远程图片未加载，点击确认加载'}><HStack spacing={4} frame={{ minHeight: 44 }}><Text font="caption" lineLimit={1}>{imagesAllowed ? '远程图片已开启 · 停止显示' : network === 'limited' ? '图片已暂缓 · 加载' : '远程图片已关闭 · 加载'}</Text><Image systemName="chevron.right" font="caption2" /></HStack></Button> : null}
            <Spacer /><Button title={showRich ? '纯文本' : '富文本'} systemImage={showRich ? 'text.alignleft' : 'doc.richtext'} action={() => setShowRich(!showRich)} buttonStyle="plain" foregroundStyle={spark.blue} font="subheadline" frame={{ minHeight: 44 }} accessibilityLabel={showRich ? '显示完整纯文本正文' : '显示富文本正文'} />
          </HStack> : null}
          {loading ? <HStack key="body-loading" spacing={10} padding={{ horizontal: 16, vertical: 12 }}><ProgressView /><Text foregroundStyle={spark.secondary}>正在读取正文…</Text></HStack> : showRich && richAvailable ? <RichMailBody key="body-rich" html={mail.bodyHtml || ''} remoteImages={imagesAllowed} preview={preview} fallbackText={plainText} prepared={safeHtml} layoutHandle={bodyLayout} /> : <VStack key="body-text" alignment="leading" spacing={8} padding={{ horizontal: 16 }}>
            {bodyFailed ? <Button title="正文加载失败，点击重试" systemImage="arrow.clockwise" action={retryBody} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} /> : null}
            <PlainMailBody identity={identity} preview={preview} text={plainText || (preparing ? '正在准备正文…' : richAvailable ? '这封邮件没有可提取的文字正文；图片内容请切换到富文本查看。' : '服务器未提供可显示的正文。')} />
          </VStack>}
        </VStack>
        {attachments ? <VStack alignment="leading" spacing={0}><Divider />{attachments}</VStack> : null}
      </VStack> : loading ? <VStack spacing={12} frame={{ maxWidth: 'infinity', minHeight: 240 }}><ProgressView /><Text foregroundStyle={spark.secondary}>正在读取正文…</Text></VStack> : null}
      {mail ? <VStack alignment="leading" spacing={6} padding={{ horizontal: 16, top: 4, bottom: 8 }} frame={{ maxWidth: 'infinity', alignment: 'leading' }}>
        <Button action={() => setDetailsOpen(!detailsOpen)} buttonStyle="plain" foregroundStyle={spark.secondary} accessibilityLabel={detailsOpen ? '收起阅读详情' : '展开阅读详情、图片隐私与端侧摘要'} accessibilityValue={detailsOpen ? '已展开' : '已折叠'}><HStack spacing={6} frame={{ minHeight: 44 }}><Text font="subheadline">详情</Text><Image systemName={detailsOpen ? 'chevron.up' : 'chevron.down'} font="caption2" /></HStack></Button>
        {detailsOpen ? <VStack alignment="leading" spacing={12}>
          {safeHtml.remoteImageCount > 0 ? <VStack alignment="leading" spacing={4}>
            <Text font="caption" foregroundStyle={spark.secondary}>加载图片可能暴露网络地址与阅读时间；停止显示不能撤回已发出的请求。发件人地址可能被伪造，许可不代表身份验证。</Text>
            {trusted ? <Button title="撤销发件人许可" action={revokeTrust} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} /> : contextCurrent && imageSender(mail.fromAddress) ? <Button title="允许此发件人" action={() => { void loadImages(true) }} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} /> : null}
            {imageError ? <Text font="caption" foregroundStyle={spark.secondary}>{imageError}</Text> : null}
          </VStack> : null}
          {!preview ? <BimiReaderDetails result={bimi.result} enabled={bimi.enabled} checking={bimi.checking} /> : null}
          {!loading ? <ReaderSummary key="reader-summary" text={plainText} identity={identity} preview={preview} /> : null}
          {readOnly ? <Text font="caption" foregroundStyle={spark.secondary}>{readOnlyHint}</Text> : null}
          {completeHint ? <Text font="caption" foregroundStyle={spark.secondary}>{completeHint}</Text> : null}
          {showRich && rawHtmlPresent && !richAvailable && !preparing ? <Text font="caption" foregroundStyle={spark.secondary}>{plainEquivalent ? '这封邮件的正文为纯文字，已使用原生文字显示。' : '富文本没有可显示的内容，已改用文字正文。'}</Text> : null}
          <Text font="caption2" foregroundStyle={spark.secondary}>{preview ? '离线示例 · 所有操作仅作用于合成数据，不连接真实账户。' : showRich && richAvailable ? '富文本 · 邮件脚本禁用，受支持的链接需确认后交给系统。超长正文可在正文区域内继续滚动。' : '纯文本 · 不加载远程图片。打开邮件不会自动改变已读状态。'}</Text>
        </VStack> : null}
      </VStack> : null}
    </VStack></ScrollView>

  </VStack>
}
