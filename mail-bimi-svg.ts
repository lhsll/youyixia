import { BIMI_SVG_LIMIT } from './mail-bimi-core'
// Reconstruct an inert geometry-only subset BEFORE passing code to native SVG.
// This is not a complete SVG Tiny PS conformance validator. Unsupported logos fail closed.
const TAGS = new Set(['svg','g','path','rect','circle','ellipse','line','polyline','polygon','defs','linearGradient','radialGradient','stop','clipPath','title','desc'])
const NUM = /^[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?%?$/
const GEOMETRY = new Set(['x','y','x1','y1','x2','y2','cx','cy','r','rx','ry','width','height','stroke-width','stroke-miterlimit','stroke-dashoffset'])
const PRESENTATION = new Set(['fill','stroke','opacity','fill-opacity','stroke-opacity','fill-rule','clip-rule','stroke-linecap','stroke-linejoin','stroke-width','stroke-miterlimit','stroke-dasharray','stroke-dashoffset','clip-path','transform'])
function escapeXml(value: string): string { return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;') }
function numbers(value: string, limit = 100000): number[] | null {
  if (!value.trim() || !/^[\s,\d.eE+%-]+$/.test(value)) return null
  const parts = value.trim().split(/[\s,]+/)
  if (parts.length > 8192 || parts.some(x => !NUM.test(x) || !Number.isFinite(parseFloat(x)) || Math.abs(parseFloat(x)) > limit)) return null
  return parts.map(parseFloat)
}
function paint(value: string, refs: Set<string>): boolean {
  const ref = /^url\(#([A-Za-z_][\w.-]{0,63})\)$/.exec(value)
  if (ref) { refs.add(ref[1]); return true }
  return /^(?:none|transparent|currentColor|#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,24})$/.test(value) || /^(?:rgb|rgba)\([\d.% ,]+\)$/.test(value) && value.length <= 80
}
function attribute(name: string, value: string, refs: Set<string>, clips: Set<string>): boolean {
  if (value.length > BIMI_SVG_LIMIT || /[<&\u0000-\u001f\u007f]/.test(value)) return false
  if (GEOMETRY.has(name) || name === 'offset') return NUM.test(value) && numbers(value) !== null
  if (['opacity','fill-opacity','stroke-opacity','stop-opacity'].includes(name)) return NUM.test(value) && Number(value) >= 0 && Number(value) <= 1
  if (['fill','stroke','stop-color'].includes(name)) return paint(value, refs)
  if (name === 'fill-rule' || name === 'clip-rule') return /^(?:nonzero|evenodd)$/.test(value)
  if (name === 'stroke-linecap') return /^(?:butt|round|square)$/.test(value)
  if (name === 'stroke-linejoin') return /^(?:miter|round|bevel)$/.test(value)
  if (name === 'stroke-dasharray') return value === 'none' || numbers(value) !== null
  if (name === 'clip-path') return /^url\(#[A-Za-z_][\w.-]{0,63}\)$/.test(value) && paint(value, clips)
  if (name === 'points') return numbers(value) !== null
  if (name === 'd') {
    if (value.length > 48 * 1024 || !/^[MmZzLlHhVvCcSsQqTtAa\d.eE+,\s-]+$/.test(value)) return false
    // SVG permits adjacent signed numbers and compact decimals, e.g. M.5.5L1-2.
    // Tokenize the restricted grammar rather than letting native SVG see unchecked text.
    const tokens = /[MmZzLlHhVvCcSsQqTtAa]|[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][+-]?\d+)?/g
    let cursor = 0, count = 0, first = true
    for (let token: RegExpExecArray | null; (token = tokens.exec(value)); ) {
      if (!/^[\s,]*$/.test(value.slice(cursor,token.index))) return false
      if (first && !/^[Mm]$/.test(token[0])) return false
      first = false; cursor = tokens.lastIndex
      if (!/^[a-zA-Z]$/.test(token[0]) && (++count > 8192 || !Number.isFinite(Number(token[0])) || Math.abs(Number(token[0])) > 100000)) return false
    }
    return count > 0 && /^[\s,]*$/.test(value.slice(cursor))
  }
  if (name === 'transform' || name === 'gradientTransform') {
    const parts = value.match(/(?:matrix|translate|scale|rotate|skewX|skewY)\([^()]*\)/g)
    return !!parts && parts.length <= 16 && parts.join('').replace(/\s/g,'') === value.replace(/\s/g,'') && parts.every(x => numbers(x.slice(x.indexOf('(')+1,-1),10000) !== null)
  }
  if (name === 'gradientUnits') return value === 'userSpaceOnUse' || value === 'objectBoundingBox'
  if (name === 'spreadMethod') return /^(?:pad|reflect|repeat)$/.test(value)
  if (name === 'clipPathUnits') return value === 'userSpaceOnUse' || value === 'objectBoundingBox'
  return false
}
export function sanitizeBimiSvg(input: string): string | null {
  if (typeof input !== 'string' || input.length > BIMI_SVG_LIMIT || input.includes('\ufffd') || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input)) return null
  let text = input.replace(/^\ufeff/,'').trim()
  if (text.startsWith('<?xml')) {
    const declaration = /^<\?xml\s+version\s*=\s*["']1\.[01]["'](?:\s+encoding\s*=\s*["']UTF-8["'])?(?:\s+standalone\s*=\s*["'](?:yes|no)["'])?\s*\?>/i.exec(text)
    if (!declaration) return null
    text = text.slice(declaration[0].length).trim()
  }
  // No DTD/entity/processing instructions, even if hidden in comments.
  if (/<!DOCTYPE|<!ENTITY|<\?/i.test(text)) return null
  text = text.replace(/<!--[\s\S]*?-->/g,'')
  const stack: string[] = [], ids = new Map<string,string>(), refs = new Set<string>(), clips = new Set<string>(), out: string[] = []
  let cursor = 0, count = 0, roots = 0, hasShape = false
  const token = /<[^<>]*>/g
  for (let match: RegExpExecArray | null; (match = token.exec(text)); ) {
    const between = text.slice(cursor,match.index)
    if (between.trim()) {
      if (!['title','desc'].includes(stack[stack.length-1])) return null
      out.push(escapeXml(between))
    }
    cursor = token.lastIndex
    const close = /^<\/([a-zA-Z]+)\s*>$/.exec(match[0])
    if (close) {
      if (stack.pop() !== close[1]) return null
      out.push(`</${close[1]}>`); continue
    }
    const open = /^<([a-zA-Z]+)(\s[\s\S]*?)?\s*(\/?)>$/.exec(match[0])
    if (!open || !TAGS.has(open[1]) || ++count > 768 || stack.length >= 24 || (roots > 0 && stack.length === 0) || ['title','desc'].includes(stack[stack.length-1])) return null
    const tag = open[1], parent = stack[stack.length-1]
    if (['g','path','rect','circle','ellipse','line','polyline','polygon'].includes(tag) && !['svg','g','defs','clipPath'].includes(parent)) return null
    if (tag === 'stop' && !['linearGradient','radialGradient'].includes(parent)) return null
    if (['linearGradient','radialGradient','clipPath'].includes(tag) && !['svg','g','defs'].includes(parent)) return null
    if (tag === 'defs' && !['svg','g'].includes(parent)) return null
    if (count === 1 && tag !== 'svg' || tag === 'svg' && stack.length > 0) return null
    if (tag === 'svg') roots++
    const attrs = new Map<string,string>()
    let raw = (open[2] || '').trim(), pairs = 0
    while (raw) {
      const pair = /^([a-zA-Z_:][\w:.-]*)\s*=\s*(["'])([\s\S]*?)\2(?:\s+|$)/.exec(raw)
      if (!pair || attrs.has(pair[1]) || ++pairs > 32) return null
      attrs.set(pair[1],pair[3]); raw = raw.slice(pair[0].length)
    }
    if (attrs.has('style')) {
      const style = attrs.get('style')!; attrs.delete('style')
      for (const entry of style.split(';')) {
        if (!entry.trim()) continue
        const pair = /^\s*([a-z-]+)\s*:\s*([^:;]+?)\s*$/.exec(entry)
        if (!pair || !PRESENTATION.has(pair[1]) || attrs.has(pair[1])) return null
        attrs.set(pair[1],pair[2])
      }
    }
    const safe: string[] = []
    if (tag === 'svg') {
      if (attrs.get('xmlns') !== 'http://www.w3.org/2000/svg' || attrs.get('baseProfile') !== 'tiny-ps' || attrs.get('version') !== '1.2') return null
      const box = numbers(attrs.get('viewBox') || '',10000)
      if (attrs.get('viewBox')?.includes('%') || !box || box.length !== 4 || box[2] <= 0 || box[2] !== box[3]) return null
      safe.push('xmlns="http://www.w3.org/2000/svg"', 'width="128"', 'height="128"', `viewBox="${box.join(' ')}"`)
    }
    for (const [name,value] of attrs) {
      if (tag === 'svg' && ['xmlns','version','baseProfile','viewBox','width','height','x','y'].includes(name)) continue
      if (name === 'xmlns:xlink' && tag === 'svg' && value === 'http://www.w3.org/1999/xlink') continue
      if (name === 'id') {
        if (!/^[A-Za-z_][\w.-]{0,63}$/.test(value) || ids.has(value)) return null
        ids.set(value,tag)
      } else if (!attribute(name,value,refs,clips)) return null
      // Clip-path recursion and paint-reference cycles are not part of our subset.
      if ((tag === 'clipPath' || stack.includes('clipPath')) && name === 'clip-path') return null
      if ((tag === 'linearGradient' || tag === 'radialGradient' || tag === 'stop') && /url\(/.test(value)) return null
      safe.push(`${name}="${escapeXml(value)}"`)
    }
    if (['path','rect','circle','ellipse','line','polyline','polygon'].includes(tag) && !stack.some(parent => ['defs','clipPath','linearGradient','radialGradient'].includes(parent))) hasShape = true
    out.push(`<${tag}${safe.length ? ' '+safe.join(' ') : ''}${open[3] ? '/>' : '>'}`)
    if (!open[3]) stack.push(tag)
  }
  if (roots !== 1 || stack.length || text.slice(cursor).trim() || !hasShape) return null
  for (const ref of refs) if (!['linearGradient','radialGradient'].includes(ids.get(ref) || '')) return null
  for (const ref of clips) if (ids.get(ref) !== 'clipPath') return null
  return out.join('')
}
