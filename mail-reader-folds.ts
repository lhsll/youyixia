/** Operates ONLY on our serialized allowlisted fragment, never on sender HTML. */
type Node = { open: string; close: string; name: string; children: Node[]; raw?: string }
const VOID = new Set(['img', 'br', 'hr'])
function plain(node: Node): string { return node.raw !== undefined ? node.raw.replace(/&nbsp;|&#32;/gi, ' ') : node.children.map(plain).join(node.name === 'br' ? '\n' : '') }
function render(node: Node): string { return node.raw !== undefined ? node.raw : node.open + node.children.map(render).join('') + node.close }
function fold(label: string, html: string): string { return `<details class="mail-fold"><summary aria-label="展开或收起${label}">… ${label}</summary><div class="mail-fold-content">${html}</div></details>` }
export function foldSafeMailHtml(html: string): { html: string; foldCount: number } {
  const root: Node = { name: '', open: '', close: '', children: [] }
  const stack = [root]; let nodes = 0
  for (const token of html.match(/<[^>]*>|[^<]+|</g) || []) {
    if (++nodes > 25000 || stack.length > 64) return { html, foldCount: 0 }
    const tag = /^<(\/?)\s*([a-z][a-z0-9]*)\b[^>]*>$/i.exec(token)
    if (!tag) { stack[stack.length - 1].children.push({ name: '', open: '', close: '', children: [], raw: token }); continue }
    const name = tag[2].toLowerCase()
    if (tag[1]) {
      let at = stack.length - 1
      while (at > 0 && stack[at].name !== name) at--
      if (at > 0) stack.length = at
      continue
    }
    const node: Node = { name, open: token, close: VOID.has(name) ? '' : `</${name}>`, children: [] }
    stack[stack.length - 1].children.push(node)
    if (!VOID.has(name)) stack.push(node)
  }
  let foldCount = 0
  const process = (parent: Node, inFold = false) => {
    for (const node of parent.children) {
      const text = plain(node).trim()
      const quote = node.name === 'blockquote' || /data-mail-fold="quote"/.test(node.open)
      const signature = /data-mail-fold="signature"/.test(node.open) && (text.length >= 160 || (render(node).match(/<br>|<p\b|<div\b/g) || []).length >= 5)
      if (!inFold && (quote || signature)) {
        node.raw = fold(quote ? '历史回复' : '长签名', render(node)); foldCount++
      } else process(node, inFold)
    }
    if (inFold) return
    // Tail markers must start a distinct block after actual current-message content.
    for (let i = 1; i < parent.children.length; i++) {
      const node = parent.children[i]
      if (node.raw !== undefined || !/^(p|div)$/.test(node.name) || parent.name === 'table' || /^(tr|td|th)$/.test(parent.name)) continue
      const text = plain(node).replace(/\s+/g, ' ').trim()
      const quote = /^(?:On\s+.{1,500}\s+wrote\s*:|在\s*.{1,200}(?:写道|寫道)\s*[:：]|-{3,}\s*(?:Original Message|原始邮件|转发邮件)\s*-{3,})$/i.test(text)
      const signature = /^--\s*$/.test(text) && parent.children.slice(i + 1).map(render).join('').length >= 160
      if (!quote && !signature) continue
      const tail = parent.children.slice(i).map(render).join('')
      parent.children.splice(i, parent.children.length - i, { name: '', open: '', close: '', children: [], raw: fold(quote ? '历史回复' : '长签名', tail) }); foldCount++; break
    }
  }
  process(root)
  return { html: render(root), foldCount }
}
