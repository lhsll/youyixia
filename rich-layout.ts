// Only fixed host-generated layout metadata crosses from WebKit; never email text or URLs.
export const RICH_INITIAL_HEIGHT = 240
export const RICH_MAX_HEIGHT = 12000
const LAYOUT_BODY = `
const root = document.getElementById('mail-content');
if (!root) return {ready:false,height:0,pendingImages:0};
// Reflow first; shrink only an overflowing presentation table, never body text.
for (const table of Array.from(root.querySelectorAll('table.mail-layout-table'))) {
  table.style.zoom = '';
  const available = Math.min(root.clientWidth, table.parentElement ? table.parentElement.clientWidth : root.clientWidth);
  const width = Math.max(table.scrollWidth, table.getBoundingClientRect().width);
  if (available > 1 && width > available + 1) table.style.zoom = String(Math.max(0.1, Math.min(1, available / width)));
}
// A closed quote/signature intentionally defers lazy images. It is not a failed load.
const isDeferredImage = image => {
  for (let node = image.parentElement; node && node !== root; node = node.parentElement) {
    if (node.tagName === 'DETAILS' && !node.open) return true;
  }
  return false;
};
for (const image of Array.from(root.querySelectorAll('img'))) {
  if (!image.hasAttribute('src') || isDeferredImage(image)) continue;
  if (image.complete && image.naturalWidth > 0 && (image.naturalWidth <= 3 || image.naturalHeight <= 3)) { (image.closest('details.mail-animation') || image).remove(); continue; }
  if (image.complete && image.naturalWidth >= 240 && image.naturalWidth / image.naturalHeight >= 2.4 && !image.classList.contains('mail-image-inline')) image.classList.add('mail-image-banner');
  if ((image.complete && image.naturalWidth === 0) || (timedOut && !image.complete)) {
    const placeholder = document.createElement('span');
    placeholder.className = 'mail-image-placeholder';
    placeholder.setAttribute('role','img');
    const label = image.getAttribute('alt') || '邮件图片';
    const reason = timedOut && !image.complete ? '图片加载超时，仍可继续阅读邮件。' : '图片加载失败，仍可继续阅读邮件。';
    placeholder.setAttribute('aria-label',label + '。' + reason);
    const title = document.createElement('span'); title.textContent = label;
    const note = document.createElement('small'); note.textContent = reason;
    placeholder.appendChild(title); placeholder.appendChild(note);
    if (image.parentNode) image.parentNode.replaceChild(placeholder,image);
  }
}
const pendingImages = Array.from(root.querySelectorAll('img')).filter(image => image.hasAttribute('src') && !isDeferredImage(image) && !image.complete).length;
return {
  ready: Boolean(document.readyState !== 'loading' && window.innerWidth > 1 && window.innerHeight > 1 && (root.innerText.trim().length > 0 || root.querySelector('img'))),
  height: root.getBoundingClientRect().height,
  pendingImages
}`
/** Fixed isolated-world observer. Payload contains no message text or URLs. */
export const RICH_LAYOUT_OBSERVER = `
const root = document.getElementById('mail-content');
if (!root || window.__seekReaderObserved) return false;
window.__seekReaderObserved = true;
let pending = false;
const notify = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; const h = window.webkit && window.webkit.messageHandlers.readerLayoutChanged; if (h) h.postMessage(true).catch(() => {}); }, 100); };
new ResizeObserver(notify).observe(root);
root.addEventListener('toggle', event => {
  const details = event.target;
  if (details instanceof HTMLElement && details.matches('details.mail-animation')) {
    const image = details.querySelector('img[data-mail-animated-src]');
    if (image) { if (details.open) image.setAttribute('src', image.getAttribute('data-mail-animated-src')); else image.removeAttribute('src'); }
  }
  notify();
}, true);
root.addEventListener('load', notify, true);
root.addEventListener('error', notify, true);
window.addEventListener('resize', notify);
if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', notify);
return true;`
export const RICH_LAYOUT_PROBE = 'const timedOut = false;' + LAYOUT_BODY
export const RICH_LAYOUT_FINAL_PROBE = 'const timedOut = true;' + LAYOUT_BODY
export function richLayout(value: unknown): { height: number; capped: boolean; pendingImages: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const data = value as { ready?: unknown; height?: unknown; pendingImages?: unknown }
  if (data.ready !== true || typeof data.height !== 'number' || !Number.isFinite(data.height) || data.height <= 0) return null
  const pendingImages = data.pendingImages === undefined ? 0 : data.pendingImages
  if (typeof pendingImages !== 'number' || !Number.isInteger(pendingImages) || pendingImages < 0 || pendingImages > 10000) return null
  const height = Math.ceil(data.height) + 2
  return { height: Math.max(44, Math.min(RICH_MAX_HEIGHT, height)), capped: height > RICH_MAX_HEIGHT, pendingImages }
}
