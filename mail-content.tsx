import { WebView, VStack, ZStack, Text, Button, ProgressView, useState, useEffect, useRef, useMemo, EnvironmentValuesReader } from 'scripting'
import type { DynamicTypeSize, ColorScheme } from 'scripting'
import { richLayout, RICH_INITIAL_HEIGHT, RICH_LAYOUT_PROBE, RICH_LAYOUT_FINAL_PROBE, RICH_LAYOUT_OBSERVER } from './rich-layout'
import { normalizeInlineContentId, dataUriPixelSize, HIDDEN_INLINE_IMAGE_SOURCE } from './mail-inline-images'
import { stripMailNonBody } from './mail/html-body'
import { htmlToText, normalizeReaderPlainText } from './mail/richtext'
import { foldSafeMailHtml } from './mail-reader-folds'
import { openReaderLink } from './mail-reader-links'
import { READER_BODY_SIZE } from './mail-reader-type'

const HTML_LIMIT = 1024 * 1024
const CID_EXPANSION_LIMIT = 2 * 1024 * 1024
const tags = new Set('p div span br hr b strong i em u s del ins small sub sup h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre code table caption thead tbody tfoot tr th td a img'.split(' '))
const voidTags = new Set(['br', 'hr', 'img'])
const htmlVoidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
function hiddenMarkup(token: string, attrs: Record<string, string>): boolean {
  const style = decodeAttribute(attrs.style || '').replace(/\/\*[\s\S]*?\*\//g, '')
  return /\s+hidden(?:\s|=|\/?>)/i.test(token.replace(/"[^"]*"|'[^']*'/g, '')) || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!important\s*)?(?:;|$)/i.test(style)
}
function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function decodeAttribute(value: string): string {
  return value.replace(/&#(x[0-9a-f]+|[0-9]+);?/gi, (_, digits: string) => {
    const number = digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : parseInt(digits, 10)
    return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff) ? String.fromCodePoint(number) : ''
  }).replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
}
function htmlAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null)
  const attribute = /([a-z][a-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let item: RegExpExecArray | null
  while ((item = attribute.exec(source))) {
    const key = item[1].toLowerCase()
    if (!(key in attrs)) attrs[key] = item[2] ?? item[3] ?? item[4] ?? ''
  }
  return attrs
}
// Read a numeric size, not sender CSS. Percentages, functions and oversized values are discarded.
function imageDimension(attrs: Record<string, string>, name: 'width' | 'height'): number | undefined {
  let value = decodeAttribute(attrs[name] || '').trim()
  if (!/^\d{1,5}(?:\.\d{1,3})?(?:px)?$/i.test(value)) {
    value = ''
    for (const declaration of decodeAttribute(attrs.style || '').split(';')) {
      const match = /^\s*(width|height)\s*:\s*(\d{1,5}(?:\.\d{1,3})?)px\s*(?:!important\s*)?$/i.exec(declaration)
      if (match && match[1].toLowerCase() === name) value = match[2]
    }
  }
  if (!value) return undefined
  const number = Number(value.replace(/px$/i, ''))
  return Number.isFinite(number) && number >= 0 && number <= 8192 ? number : undefined
}
type TableKind = 'layout' | 'data'
function tableKinds(tokens: string[]): Map<number, TableKind> {
  type Table = { index: number; header: boolean; presentation: boolean; layoutHint: boolean; bordered: boolean }
  const stack: Table[] = []
  const tables: Table[] = []
  for (let index = 0; index < tokens.length; index++) {
    const match = /^<\s*(\/?)\s*([a-z][a-z0-9]*)\b([^>]*)>$/i.exec(tokens[index])
    if (!match) continue
    const closing = Boolean(match[1]); const name = match[2].toLowerCase()
    if (name === 'table') {
      if (closing) { stack.pop(); continue }
      const attrs = htmlAttributes(match[3])
      const table: Table = {
        index, header: false, presentation: /^(?:presentation|none)$/i.test(attrs.role || ''),
        layoutHint: attrs.border === '0' || (attrs.cellpadding === '0' && attrs.cellspacing === '0'),
        bordered: /^\d{1,2}$/.test(attrs.border || '') && Number(attrs.border) > 0,
      }
      tables.push(table); stack.push(table)
    } else if ((name === 'th' || name === 'caption') && !closing && stack.length) stack[stack.length - 1].header = true
  }
  return new Map(tables.map(table => [table.index, table.presentation || (table.layoutHint && !table.header && !table.bordered) ? 'layout' : 'data']))
}
type ImageSource = { source: string; reason?: string; embedded?: boolean; hidden?: boolean }
function imageSource(value: string, remote: boolean, inlineImages: Record<string, string>): ImageSource {
  const source = decodeAttribute(value).trim()
  const bitmap = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i
  if (bitmap.test(source)) return { source: source.replace(/\s/g, '') }
  if (/^cid:/i.test(source)) {
    const id = normalizeInlineContentId(source)
    const embedded = id && Object.prototype.hasOwnProperty.call(inlineImages, id) ? inlineImages[id] : ''
    if (embedded === HIDDEN_INLINE_IMAGE_SOURCE) return { source: '', hidden: true }
    if (typeof embedded === 'string' && embedded.length <= 1_400_000 && bitmap.test(embedded)) return { source: embedded.replace(/\s/g, ''), embedded: true }
    return { source: '', reason: '邮件内嵌图片不可用或超出显示上限。' }
  }
  if (/^https:\/\//i.test(source)) {
    if (!remote) return { source: '', reason: '远程图片已关闭；可点击正文上方「加载图片」。' }
    if (/^https:\/\/[^\u0000-\u0020\u007f"'<>\\]+$/i.test(source) && !/^https:\/\/[^/?#]*@/i.test(source)) return { source }
  }
  if (/^http:/i.test(source)) return { source: '', reason: '为保护连接安全，未加载非 HTTPS 图片。' }
  return { source: '', reason: '图片格式或来源不受支持，已安全跳过。' }
}
function imagePlaceholder(label: string, reason: string): string {
  return `<span class="mail-image-placeholder" role="img" aria-label="${escapeAttribute(label + '。' + reason)}"><span>${escapeAttribute(label)}</span><small>${escapeAttribute(reason)}</small></span>`
}

/** Display-only serialization: no sender CSS, scripts, events, href, embeds or original markup. */
export type RichDocument = { document: string; hasContent: boolean; textLength: number; imageCount: number; imagePlaceholderCount: number; remoteImageCount: number; foldCount: number }
export function prepareRichHtml(source: string, remoteImages = false, inlineImages: Record<string, string> = {}): RichDocument {
  const raw = typeof source === 'string' ? source : ''
  inlineImages = inlineImages && typeof inlineImages === 'object' && !Array.isArray(inlineImages) ? inlineImages : {}
  const clipped = stripMailNonBody(raw.slice(0, HTML_LIMIT))
  const tokens = clipped.match(/<[^>]*>|[^<]+|</g) || []
  const kinds = tableKinds(tokens)
  const openTables: TableKind[] = []
  const content: string[] = []
  const hiddenElements: string[] = []
  let expandedCidBytes = 0
  let remoteImageCount = 0
  let seenImages = 0
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
    const token = tokens[tokenIndex]
    if (!token.startsWith('<')) { if (!hiddenElements.length) content.push(token.replace(/>/g, '&gt;')); continue }
    if (/^<\s*[!?]/.test(token)) continue
    const match = /^<\s*(\/?)\s*([a-z][a-z0-9]*)\b([^>]*)>$/i.exec(token)
    if (!match) { if (!hiddenElements.length) content.push(token.replace(/</g, '&lt;').replace(/>/g, '&gt;')); continue }
    const closing = Boolean(match[1]); const name = match[2].toLowerCase()
    if (hiddenElements.length) {
      if (closing) { const at = hiddenElements.lastIndexOf(name); if (at >= 0) hiddenElements.splice(at) }
      else if (!htmlVoidTags.has(name) && !/\/\s*>$/.test(token)) hiddenElements.push(name)
      continue
    }
    const attrs = closing ? Object.create(null) : htmlAttributes(match[3])
    if (!closing && hiddenMarkup(token, attrs)) { if (!htmlVoidTags.has(name) && !/\/\s*>$/.test(token)) hiddenElements.push(name); continue }
    if (!tags.has(name)) continue
    if (closing) {
      if (name === 'table') {
        const kind = openTables.pop()
        if (kind) content.push(`</table>${kind === 'data' ? '</div>' : ''}`)
      } else if (!voidTags.has(name)) content.push(`</${name}>`)
      continue
    }
    const output: string[] = []
    const add = (key: string, value: string) => output.push(` ${key}="${escapeAttribute(value)}"`)
    if (attrs.dir && /^(ltr|rtl|auto)$/i.test(attrs.dir)) add('dir', attrs.dir.toLowerCase())
    if (attrs.title) add('title', decodeAttribute(attrs.title).slice(0, 512))
    if ((name === 'div' || name === 'section') && /(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote)(?:\s|$)/i.test(attrs.class || '')) add('data-mail-fold', 'quote')
    if (name === 'div' && /(?:^|\s)(?:gmail_signature|moz-signature)(?:\s|$)/i.test(attrs.class || '')) add('data-mail-fold', 'signature')
    if ((name === 'td' || name === 'th') && /^[1-9]\d?$/.test(attrs.colspan || '')) add('colspan', attrs.colspan)
    if ((name === 'td' || name === 'th') && /^[1-9]\d?$/.test(attrs.rowspan || '')) add('rowspan', attrs.rowspan)
    if (['td', 'th', 'tr', 'tbody', 'thead', 'tfoot'].includes(name) && openTables.length) {
      const kind = openTables[openTables.length - 1]
      add('class', `mail-${kind}-${name === 'td' || name === 'th' ? 'cell' : name === 'tr' ? 'row' : 'section'}`)
    }
    if ((name === 'td' || name === 'th') && /^(left|center|right|justify)$/i.test(attrs.align || '')) add('align', attrs.align.toLowerCase())
    if (name === 'img') {
      let width = imageDimension(attrs, 'width'); let imageHeight = imageDimension(attrs, 'height')
      // Either tiny edge is a spacer/beacon; discard before labels, budgets or requests.
      if ((width !== undefined && width <= 3) || (imageHeight !== undefined && imageHeight <= 3)) continue
      let result = imageSource(attrs.src || '', remoteImages, inlineImages)
      if (result.hidden) continue
      const intrinsic = result.source.startsWith('data:') ? dataUriPixelSize(result.source) : undefined
      if (intrinsic && (intrinsic.width <= 3 || intrinsic.height <= 3)) continue
      if (++seenImages > 128) { if (seenImages === 129) content.push(imagePlaceholder('其余图片已暂缓', '本次正文最多准备 128 张图片，以保护内存与流量。')); continue }
      if (/^https:\/\//i.test(decodeAttribute(attrs.src || '').trim())) remoteImageCount++
      if (intrinsic && (intrinsic.width > 16384 || intrinsic.height > 16384 || intrinsic.width * intrinsic.height > 24_000_000)) result = { source: '', reason: '图片像素尺寸过大，已暂缓显示以保护内存。' }
      if (intrinsic && intrinsic.width <= 96 && intrinsic.height <= 96) { width ??= intrinsic.width; imageHeight ??= intrinsic.height }
      const alt = decodeAttribute(attrs.alt ?? '邮件图片').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 320)
      if (result.embedded) {
        if (expandedCidBytes + result.source.length > CID_EXPANSION_LIMIT) result = { source: '', reason: '内嵌图片较多，已达到本次显示上限。' }
        else expandedCidBytes += result.source.length
      }
      if (!result.source) { content.push(imagePlaceholder(alt || '邮件图片', result.reason || '图片暂不可用。')); continue }
      const small = width !== undefined ? width <= 96 && (imageHeight === undefined || imageHeight <= 96) : imageHeight !== undefined && imageHeight <= 96
      const size = { width: width ?? intrinsic?.width, height: imageHeight ?? intrinsic?.height }
      const banner = !small && size.width !== undefined && size.height !== undefined && size.width >= 240 && size.width / size.height >= 2.4
      add('class', small ? 'mail-image mail-image-inline' : banner ? 'mail-image mail-image-banner' : 'mail-image')
      if (width !== undefined) add('width', String(width))
      if (imageHeight !== undefined) add('height', String(imageHeight))
      if (width === undefined && imageHeight !== undefined) add('style', `height:${imageHeight}px;width:auto`)
      const animated = /^data:image\/gif[;,]/i.test(result.source) || /^https:\/\/[^?#]+\.gif(?:[?#]|$)/i.test(result.source)
      if (animated) {
        add('data-mail-animated-src', result.source); add('alt', alt || '动态图')
        add('referrerpolicy', 'no-referrer'); add('loading', 'lazy'); add('decoding', 'async')
        content.push(`<details class="mail-animation"><summary>播放动态图 · ${escapeAttribute(alt || '邮件图片')}</summary><img${output.join('')}></details>`)
        continue
      }
      add('src', result.source); add('alt', alt); add('referrerpolicy', 'no-referrer'); add('loading', 'lazy'); add('decoding', 'async')
    }
    if (name === 'table') {
      const kind = kinds.get(tokenIndex) || 'data'
      openTables.push(kind)
      if (kind === 'data') content.push('<div class="mail-table" role="region" aria-label="邮件数据表，可左右滚动" tabindex="0">')
      add('class', `mail-${kind}-table`)
      if (kind === 'layout') add('role', 'presentation')
    }
    content.push(`<${name}${output.join('')}>`)
  }
  while (openTables.length) { const kind = openTables.pop()!; content.push(`</table>${kind === 'data' ? '</div>' : ''}`) }
  if (raw.length > HTML_LIMIT) content.push('<p>[正文过长，已截断；可切换纯文本阅读]</p>')
  const imagePolicy = remoteImages ? 'https: data:' : 'data:'
  const folded = foldSafeMailHtml(content.join(''))
  const safeBody = folded.html
  const visibleText = decodeAttribute(safeBody.replace(/<[^>]*>/g, '')).replace(/&(?:nbsp|ensp|emsp|thinsp|zwnj|zwj);/gi, ' ').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
  const imageCount = (safeBody.match(/<img\b/g) || []).length
  const imagePlaceholderCount = (safeBody.match(/class="mail-image-placeholder"/g) || []).length
  const document = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${imagePolicy}; style-src 'unsafe-inline'; font-src 'none'; media-src 'none'; connect-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; frame-src 'none'"><style>
    :root { color-scheme: light dark; --ink: #202124; --muted: #555860; --rule: #D2D3D7; --soft: #F2F2F6; --tint: #006DDA; }
    @media (prefers-color-scheme: dark) { :root { --ink: #EDEDF0; --muted: #B8BAC2; --rule: #515159; --soft: #2B2B30; --tint: #69B4FF; } }
    html, body { margin: 0; padding: 0; background: transparent; max-width: 100%; overflow-x: hidden; }
    html { -webkit-text-size-adjust: 100%; }
    body { color: var(--ink); font: 17px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; overflow-wrap: anywhere; word-break: normal; }
    #mail-content { display: flow-root; box-sizing: border-box; max-width: 68ch; margin-inline: auto; padding: 2px 16px 8px; }
    #mail-content > :first-child { margin-block-start: 0; }
    #mail-content > :last-child { margin-block-end: 0; }
    p, ul, ol, dl, blockquote, pre, .mail-table { margin-block: 0 12px; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.35; margin-block: 1.3em .5em; font-weight: 650; }
    h1 { font-size: 1.55em; } h2 { font-size: 1.3em; } h3 { font-size: 1.12em; } h4, h5, h6 { font-size: 1em; }
    ul, ol { padding-inline-start: 1.45em; } li { margin-block: .25em; } li > ul, li > ol { margin-block: .3em 0; }
    dt { font-weight: 600; } dd { margin-inline-start: 1.4em; margin-block-end: .5em; }
    blockquote { margin-inline: 0; padding: .75em 1em; background: var(--soft); border-radius: 8px; color: var(--muted); }
    blockquote > :last-child { margin-bottom: 0; }
    hr { border: 0; border-top: 1px solid var(--rule); margin-block: 1.4em; }
    a { color: var(--tint); text-decoration: underline; text-underline-offset: .14em; }
    img.mail-image { display: block; max-width: 100%; height: auto; margin-block: .8em; border-radius: 6px; }
    img.mail-image-inline { display: inline-block; vertical-align: middle; margin: .1em .2em; border-radius: 0; object-fit: contain; }
    img.mail-image-banner { max-height: 240px; object-fit: contain; }
    img { max-width: 100%; height: auto; filter: none !important; }
    img[width="0"], img[height="0"], img[width="1"], img[height="1"], img[width="2"], img[height="2"], img[width="3"], img[height="3"] { display: none !important; }
    details.mail-fold { margin-block: .6em; }
    .mail-fold > summary, .mail-animation > summary { cursor: pointer; min-height: 44px; box-sizing: border-box; padding: .6em .3em; color: var(--tint); font-size: .94em; }
    .mail-fold-content { padding-block: .4em; color: var(--muted); }
    .mail-fold-content > :last-child { margin-bottom: 0; }
    .mail-image-placeholder { display: block; box-sizing: border-box; max-width: 100%; margin-block: .75em; padding: .65em .8em; border: 1px solid var(--rule); border-radius: 8px; background: var(--soft); color: var(--muted); overflow-wrap: anywhere; }
    .mail-image-placeholder small { display: block; margin-block-start: .25em; font-size: .85em; }
    .mail-table { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { max-width: 100% !important; line-height: 1.5; }
    table.mail-layout-table { width: 100%; max-width: 100%; border: 0; border-collapse: collapse; font-size: inherit; }
    .mail-layout-cell { padding: 0; border: 0; min-width: 0; vertical-align: top; }
    .mail-layout-cell > img.mail-image { margin-block: 0; border-radius: 0; }
    .mail-layout-cell[align="center"] > img.mail-image { margin-inline: auto; }
    table.mail-data-table { width: 100%; border-collapse: collapse; font-size: .94em; }
    .mail-data-cell { padding: .65em .75em; border: 1px solid var(--rule); min-width: 5em; vertical-align: top; text-align: start; }
    th.mail-data-cell { background: var(--soft); font-weight: 600; }
    caption { text-align: start; color: var(--muted); padding-block: 0 .5em; }
    @media (max-width: 560px) {
      table.mail-layout-table, .mail-layout-section, .mail-layout-row { display: block; width: 100%; max-width: 100%; }
      .mail-layout-cell { display: block; box-sizing: border-box; width: 100%; max-width: 100%; }
    }
    pre, code { font-family: ui-monospace, Menlo, monospace; font-size: .9em; white-space: pre-wrap; overflow-wrap: anywhere; }
    code { background: var(--soft); padding: .12em .3em; border-radius: 4px; }
    pre { overflow-x: auto; padding: 12px; background: var(--soft); border-radius: 8px; } pre code { font-size: 1em; padding: 0; background: none; }
    small { font-size: .85em; } sub, sup { line-height: 0; }
    ::selection { background: rgba(64,150,255,.28); }
    :focus-visible { outline: 2px solid var(--tint); outline-offset: 2px; }
  </style></head><body><main id="mail-content" dir="auto">${safeBody}</main></body></html>`
  return { document, hasContent: visibleText.length > 0 || imageCount > 0, textLength: visibleText.length, imageCount, imagePlaceholderCount, remoteImageCount, foldCount: folded.foldCount }
}
export function sanitizeRichHtml(source: string, remoteImages = false): string { return prepareRichHtml(source, remoteImages).document }
/** True only when the sanitized body still needs WebView-only structure or its native text differs. */
export function richBodyNeedsWebView(rich: RichDocument, plainText: string): boolean {
  if (!rich.hasContent) return false
  if (rich.imageCount > 0 || rich.imagePlaceholderCount > 0 || rich.remoteImageCount > 0 || rich.foldCount > 0) return true
  const excerpt = /<main id="mail-content"[^>]*>([\s\S]*?)<\/main>/i.exec(rich.document)?.[1]
  if (!excerpt) return true
  // Keep the host renderer for any tag, direction or tooltip that native text would drop.
  if (/<\/?(?!(?:p|div|span|br)\b)[a-z][a-z0-9]*\b/i.test(excerpt) || /\s(?:dir|title)=/i.test(excerpt)) return true
  const native = normalizeReaderPlainText(plainText).replace(/\s+/g, ' ').trim()
  if (!native) return true
  return htmlToText(excerpt).replace(/\s+/g, ' ').trim() !== native
}

// A native host must never be reused for a different (or disposed) controller.
let richReaderSequence = 0
const richReaderRunKey = Date.now().toString(36)
export type RichLayoutHandle = { current: (() => void) | null }
type RichMailBodyProps = { html: string; remoteImages?: boolean; fallbackText?: string; prepared?: RichDocument; layoutHandle?: RichLayoutHandle; preview?: boolean }
export function RichMailBody(props: RichMailBodyProps) {
  const controller = useRef<WebViewController | null>(null)
  const viewKey = useRef('')
  const preview = useRef(props.preview === true); preview.current = props.preview === true
  let current = controller.current
  // One controller per mounted rich body. It is reused across environment/type re-renders and disposed only on unmount.
  if (!current || current.isDisposed) {
    current = new WebViewController({
      ephemeral: true, allowsContentJavaScript: false, javaScriptCanOpenWindowsAutomatically: false,
      preferredContentMode: 'mobile', dataDetectorTypes: ['link', 'phoneNumber', 'address', 'calendarEvent', 'trackingNumber'], selectionGranularity: 'dynamic',
      mediaCapture: { camera: 'deny', microphone: 'deny' },
      settings: { allowsLinkPreview: false, isInspectable: false, isOpaque: false, backgroundColor: 'rgba(0,0,0,0)', bounces: false, showsVerticalScrollIndicator: true, showsHorizontalScrollIndicator: false },
    })
    current.onNavigationAction = action => {
      const url = action.url || ''
      if (action.navigationType === 'linkActivated') { void openReaderLink(url, preview.current).catch(() => {}); return 'cancel' }
      return (url === '' || url === 'about:blank') ? 'allow' : 'cancel'
    }
    controller.current = current
    viewKey.current = `mail-webview-${richReaderRunKey}-${++richReaderSequence}`
  }
  useEffect(() => () => {
    if (!current.isDisposed) current.dispose()
    if (controller.current === current) controller.current = null
  }, [current])
  return <EnvironmentValuesReader keys={['dynamicTypeSize','colorScheme']}>{values => <RichMailBodyContent {...props} current={current} viewKey={viewKey.current} typeSize={values.dynamicTypeSize} appearance={values.colorScheme} />}</EnvironmentValuesReader>
}
const RICH_ENVIRONMENT = `
if (!document.getElementById('mail-content') || !document.body) return false;
const root = document.documentElement;
if (root.getAttribute('data-seek-font-size') === String(fontSize) && root.getAttribute('data-seek-appearance') === appearance) return true;
root.setAttribute('data-seek-font-size', String(fontSize)); root.setAttribute('data-seek-appearance', appearance);
root.style.colorScheme = appearance;
document.body.style.fontSize = String(fontSize) + 'px';
const colors = appearance === 'dark' ? ['#EDEDF0','#B8BAC2','#515159','#2B2B30','#69B4FF'] : ['#202124','#555860','#D2D3D7','#F2F2F6','#006DDA'];
['--ink','--muted','--rule','--soft','--tint'].forEach((key,index) => root.style.setProperty(key,colors[index]));
return true;`
function RichMailBodyContent({ html, remoteImages = false, fallbackText = '', prepared, layoutHandle, preview = false, typeSize, appearance, current, viewKey }: RichMailBodyProps & { typeSize: DynamicTypeSize; appearance: ColorScheme; current: WebViewController; viewKey: string }) {
  const safe = useMemo(() => prepared || prepareRichHtml(html, remoteImages), [prepared, html, remoteImages])
  const fallback = useMemo(() => normalizeReaderPlainText(fallbackText), [fallbackText])
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [loading, setLoading] = useState(true)
  const [ready, setReady] = useState(false)
  const [height, setHeight] = useState(RICH_INITIAL_HEIGHT)
  const [capped, setCapped] = useState(false)
  const environment = useRef({ fontSize: READER_BODY_SIZE[typeSize] || 17, appearance }); environment.current = { fontSize: READER_BODY_SIZE[typeSize] || 17, appearance }
  const recheck = useRef<(() => void) | null>(null)
  useEffect(() => { recheck.current?.() }, [typeSize, appearance])
  useEffect(() => {
    let alive = true
    setReady(false); setLoading(true); setFailed(false); setHeight(RICH_INITIAL_HEIGHT); setCapped(false)
    let contentReady = false
    let checking = false
    let pendingCheck = false
    let finalRequested = false
    let gaveUp = false
    const world = { contentWorld: { name: 'seek-reader-layout' } }
    let retryDelay = 200
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    const stopTimers = () => { clearTimeout(retryTimer); clearTimeout(timer) }
    const fail = (error?: unknown) => {
      if (alive && !contentReady) {
        console.error('[Seek Mail] Rich body load failed', error instanceof Error ? error : 'WebView did not become ready')
        gaveUp = true; stopTimers(); setLoading(false); setFailed(true); setHeight(fallback.trim() ? 180 : 44)
      }
    }
    // One bounded retry, then the observer owns height changes. This is not a polling loop.
    function scheduleCheck(delay = retryDelay) {
      if (!alive || gaveUp || current.isDisposed) return
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        if (!alive) return
        retryDelay = Math.min(2000, retryDelay * 2)
        void check()
      }, delay)
    }
    // Fixed host code returns only booleans and bounded numbers; sender scripts stay disabled.
    async function check(final = false) {
      if (final) finalRequested = true
      if (!alive || current.isDisposed || (gaveUp && !final)) return
      if (checking) { pendingCheck = true; return }
      checking = true
      const useFinal = finalRequested
      // Consume this deadline once. Images revealed later by a fold/GIF have not timed out.
      if (useFinal) finalRequested = false
      try {
        await current.callAsyncJavaScript(RICH_ENVIRONMENT, environment.current, world)
        const layout = richLayout(await current.callAsyncJavaScript<unknown>(useFinal ? RICH_LAYOUT_FINAL_PROBE : RICH_LAYOUT_PROBE, {}, world))
        if (alive && layout) {
          setHeight(layout.height); setCapped(layout.capped)
          if (!contentReady) { contentReady = true; setReady(true); setLoading(false); clearTimeout(retryTimer) }
          if (useFinal) stopTimers()
        } else if (useFinal) fail()
        else scheduleCheck()
      } catch (error) { if (useFinal) fail(error); else scheduleCheck() } finally {
        checking = false
        if (alive && pendingCheck) { pendingCheck = false; void check() }
        else if (alive && finalRequested && !useFinal) void check(true)
      }
    }
    const remeasure = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { void check() }, 200) }
    if (layoutHandle) layoutHandle.current = remeasure
    recheck.current = remeasure
    // Hard deadline only; the isolated-world observer drives ordinary re-measurement.
    timer = setTimeout(() => {
      finalRequested = true; stopTimers()
      if (!current.isDisposed) void current.stopLoading().catch(() => {}).then(() => { if (alive) void check(true) })
    }, 12000)
    void (async () => {
      await current.addScriptMessageHandler('readerLayoutChanged', (value: unknown, info) => {
        if (alive && value === true && info?.frame.isMainFrame === true) remeasure()
        return null
      }, { contentWorld: { name: 'seek-reader-layout' }, includeFrameInfo: true })
      if (!alive) return
      const ok = await current.loadHTML(safe.document, 'about:blank')
      if (!alive) return
      // Install the existing fixed observer once the document exists, then measure once.
      await current.callAsyncJavaScript(RICH_LAYOUT_OBSERVER, {}, world).catch(() => false)
      if (!alive) return
      await check()
      if (!ok && !contentReady) fail()
    })().catch(fail)
    return () => { alive = false; stopTimers(); clearTimeout(resizeTimer); if (layoutHandle?.current === remeasure) layoutHandle.current = null; if (recheck.current === remeasure) recheck.current = null }
  }, [current, safe, layoutHandle, attempt])
  return <VStack key={`reader-${viewKey}`} alignment="leading" spacing={8} frame={{maxWidth:'infinity'}}>
    <ZStack key="rich-viewport" alignment="topLeading" frame={{ maxWidth: 'infinity', minHeight: height, maxHeight: height }}>
      <WebView key={viewKey} controller={current} frame={{ maxWidth: 'infinity', minHeight: height, maxHeight: height }} opacity={ready ? 1 : 0} accessibilityHidden={!ready} accessibilityLabel={capped ? '邮件富文本，超长正文可在此区域内滚动' : '邮件富文本正文'} />
      {!ready ? <VStack key="rich-fallback" alignment="leading" spacing={12} frame={{ maxWidth: 'infinity', alignment: 'leading' }} padding={{ horizontal: 16, vertical: 8 }}>{fallback.trim() ? <Text font="body" textSelection lineSpacing={5} lineLimit={5}>{fallback}</Text> : loading ? <Text font="body" foregroundStyle="secondaryLabel">正在准备正文…</Text> : null}{loading ? <ProgressView /> : null}</VStack> : null}
    </ZStack>
    {failed ? <Button title="正文加载失败，点击重试" systemImage="arrow.clockwise" action={() => setAttempt(value => value + 1)} buttonStyle="plain" font="subheadline" frame={{ minHeight: 44 }} padding={{ horizontal: 16 }} /> : null}
  </VStack>
}
