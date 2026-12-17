// Offline regression checks. No network requests and no Keychain reads/writes.
import { Script } from 'scripting'
import { plainBody, addresses, validAddress, dateLabel } from './ui'
import { getMail, listMails, sendMail, saveKey, request, downloadAttachment, createMailbox, moveMailToFolder, addMailTag, removeMailTag, createFolder, createTag, createContact, createFilter, createSignature, uploadAttachment, ATTACHMENT_MEMORY_LIMIT, SeekMailError } from './api'
import { sanitizeRichHtml } from './mail-content'
import { safeFilename, byteLabel } from './preferences'

async function main() {
  const passed: string[] = []
  function check(value: boolean, name: string) { if (!value) throw new Error(name); passed.push(name) }
  check(addresses('one@example.com，two@example.com; three@example.com\n').length === 3, 'recipient separators')
  check(validAddress('one@example.com') && !validAddress('Name <one@example.com>') && !validAddress('one@example.com\r\nX: bad'), 'address validation')
  check(plainBody({id:1,mailboxId:1,fromAddress:'',bodyText:'Plain',bodyHtml:'<b>HTML</b>'}) === 'Plain', 'prefer plain text')
  const html = plainBody({id:1,mailboxId:1,fromAddress:'',bodyHtml:'<style>hidden</style><script>hidden</script><p>Hello &amp; welcome</p><img src="https://example.com/tracker" />'})
  check(html === 'Hello & welcome' && !html.includes('tracker'), 'HTML converted to inert text')
  check(dateLabel('invalid') === '', 'invalid dates')
  async function fails(action: () => unknown, name: string) {
    let rejected = false
    try { await action() } catch (e) { rejected = e instanceof SeekMailError && e.code === 'validation' }
    check(rejected, name)
  }
  await fails(() => request('//not-a-host'), 'reject protocol-relative paths before credentials')
  await fails(() => request('https://example.com'), 'reject absolute URLs before credentials')
  await fails(() => request('/mails\r\nInjected'), 'reject header injection before credentials')
  await fails(() => getMail(Number.MAX_SAFE_INTEGER + 1), 'reject unsafe mail IDs before credentials')
  await fails(() => listMails({mailboxId:-1}), 'reject invalid mailbox IDs before credentials')
  await fails(() => listMails({offset:-1}), 'reject negative pagination before credentials')
  await fails(() => saveKey('not-a-real-key'), 'reject invalid keys before storage')
  await fails(() => sendMail({mailboxId:1,to:[],subject:'Offline test',bodyText:'Never sent'}), 'reject empty recipients before requests')
  await fails(() => request('/mails#fragment'), 'reject URL fragments')
  await fails(() => request('/mails/%2e%2e/mailboxes'), 'reject encoded traversal')
  await fails(() => request('/mails/%5cprivate'), 'reject encoded backslashes')
  await fails(() => request('/mails/../mailboxes'), 'reject dot segments')
  await fails(() => downloadAttachment(1, -1), 'reject negative attachment index')
  await fails(() => downloadAttachment(1, 0, ATTACHMENT_MEMORY_LIMIT + 1), 'reject oversized attachment before credentials')
  await fails(() => moveMailToFolder(1, -1), 'reject invalid target folder')
  await fails(() => addMailTag(1, 0), 'reject invalid added tag')
  await fails(() => removeMailTag(1, Number.MAX_SAFE_INTEGER + 1), 'reject unsafe removed tag ID')
  await fails(() => listMails({folderId:0}), 'reject invalid custom-folder filter')
  await fails(() => listMails({tagId:-1}), 'reject invalid tag filter')
  await fails(() => createMailbox('invalid'), 'reject invalid created mailbox')
  await fails(() => createFolder({name:'  '}), 'reject empty folder name')
  await fails(() => createTag({name:''}), 'reject empty tag name')
  await fails(() => createContact({email:'invalid'}), 'reject invalid contact email')
  await fails(() => createFilter({name:'test',conditions:[] as any,actions:{}}), 'reject array rule conditions')
  await fails(() => createSignature({name:'test',contentText:'test',mailboxId:null as any}), 'do not invent nullable signature request')
  await fails(() => uploadAttachment(new Uint8Array(0), 'empty.txt'), 'reject empty upload before credentials')
  await fails(() => uploadAttachment(new Uint8Array([1]), 'bad"name.txt'), 'reject multipart filename quotes')
  await fails(() => uploadAttachment(new Uint8Array([1]), 'ok.txt', 'text/plain; x="bad"'), 'reject MIME header parameters')
  check(safeFilename('../folder\\file\u0000:".txt').indexOf('/') === -1 && !safeFilename('"x').includes('"'), 'sanitize attachment filenames')
  check(safeFilename('...') === 'attachment', 'fallback empty filename')
  check(byteLabel(-1) === '—' && byteLabel(1024) === '1.0 KB', 'safe byte formatting')
  const body = (html: string) => html.split('<body>')[1].split('</body>')[0]
  const rich = body(sanitizeRichHtml('<h2>标题</h2><p><strong>你好</strong></p><script>unsafe()</script><img src="https://example.com/image.png" onerror="bad()"><a href="https://example.com">链接</a>', true))
  check(rich.includes('<h2>标题</h2>') && rich.includes('<strong>你好</strong>'), 'preserve rich text structure')
  check(!/script|onerror|href=|unsafe\(\)/i.test(rich), 'strip active markup and navigation')
  check(rich.includes('src="https://example.com/image.png"') && rich.includes('referrerpolicy="no-referrer"'), 'allow opted-in HTTPS images without referrer')
  check(!body(sanitizeRichHtml('<img src="https://example.com/tracker">', false)).includes('src='), 'remove remote images when disabled')
  check(!body(sanitizeRichHtml('<img src="data:image/svg+xml;base64,PHN2Zz4="><img src="file:///private/x"><img src="http://example.com/x"><img src="javascript:bad()">')).includes('src='), 'reject SVG data file HTTP and script sources')
  check(!body(sanitizeRichHtml('<style>@import "https://example.com/a"</style><div style="background:url(https://example.com/x)">text</div><iframe src="https://example.com"></iframe>')).includes('https://'), 'remove CSS and embedded network resources')
  check(!body(sanitizeRichHtml('<img src="https://example.com/x&quot; onerror=&quot;bad()"><svg><foreignObject><script>bad()</script></foreignObject></svg>')).includes('onerror='), 'serialize hostile attributes safely')
  check(sanitizeRichHtml('x'.repeat(1024 * 1024 + 1)).includes('正文过长'), 'bound rich HTML size')
  Script.exit({passed:passed.length,checks:passed,networkRequests:0,keychainAccesses:0,storageAccesses:0})
}
main().catch(e => Script.exit({error:String(e)}))
