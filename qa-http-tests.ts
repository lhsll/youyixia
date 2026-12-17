// All responses are constructed in memory. No live fetch, Keychain or Storage access.
import { Script, Response, fetch } from 'scripting'
import { request, requestBinary, SeekMailError, ATTACHMENT_MEMORY_LIMIT } from './api'

async function main() {
  const checks: string[] = []
  let mockRequests = 0
  const key = 'sk_live_OFFLINE_PLACEHOLDER_NOT_A_REAL_KEY'
  function check(value: boolean, label: string) { if (!value) throw new Error(label); checks.push(label) }
  function mock(response: () => Response): typeof fetch {
    return (async (url: string, options?: any) => {
      mockRequests++
      check(String(url).startsWith('https://seek.li/openapi/v1/'), `fixed API origin ${mockRequests}`)
      check(await options!.handleRedirect!({} as any) === null, `redirect cancellation ${mockRequests}`)
      return response()
    }) as typeof fetch
  }
  async function rejects(action: () => Promise<unknown>, code: string, label: string) {
    try { await action() } catch (e) {
      check(e instanceof SeekMailError && e.code === code, label)
      check(!String(e).includes(key) && !String(e).includes('RESPONSE_SECRET'), `redacted ${label}`)
      return
    }
    throw new Error('Expected rejection: ' + label)
  }
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
  const result = await request<{ data: number[] }>('/mails', 'GET', undefined, key, mock(() => json({data:[1]})))
  check(result?.data[0] === 1, 'read JSON envelope')
  check(await request('/mails/1/read', 'PUT', {read:true}, key, mock(() => new Response('', {status:200}))) === undefined, 'empty documented write success')
  await rejects(() => request('/mailboxes', 'GET', undefined, key, mock(() => json({error:'RESPONSE_SECRET'},401))), 'auth', '401 fixed safe message')
  await rejects(() => request('/mails', 'GET', undefined, key, mock(() => json({error:'RESPONSE_SECRET'},403))), 'forbidden', '403 permission message')
  await rejects(() => request('/mails/1', 'DELETE', undefined, key, mock(() => json({error:'RESPONSE_SECRET'},409))), 'conflict', '409 deterministic conflict')
  await rejects(() => request('/upload/attachment', 'POST', {}, key, mock(() => json({error:'RESPONSE_SECRET'},413))), 'validation', '413 deterministic size error')
  await rejects(() => request('/mails/1/read', 'PUT', {}, key, mock(() => json({error:'RESPONSE_SECRET'},500))), 'server', '5xx write uncertainty')
  await rejects(() => request('/send', 'POST', {}, key, mock(() => new Response('RESPONSE_SECRET',{status:200}))), 'unknown', 'malformed successful write is uncertain')
  await rejects(() => request('/send', 'POST', {}, key, mock(() => json({error:'RESPONSE_SECRET'}))), 'unknown', '2xx error envelope is not reported as sent')
  await rejects(() => request('/mails', 'GET', undefined, key, mock(() => new Response('',{status:302}))), 'redirect', 'reject redirected API response')
  const timeout: typeof fetch = async () => { mockRequests++; throw {name:'TimeoutError'} }
  await rejects(() => request('/send', 'POST', {}, key, timeout), 'timeout', 'write timeout uncertainty')
  const network: typeof fetch = async () => { mockRequests++; throw new TypeError('RESPONSE_SECRET') }
  await rejects(() => request('/send', 'POST', {}, key, network), 'network', 'network error redaction')
  check(await request('/upload/attachment','POST',{},key,mock(() => new Response('UNDOCUMENTED RESPONSE',{status:200}))) === undefined, 'upload does not invent response identifiers')
  const binary = (bytes: number[], headers: Record<string,string> = {}) => new Response(new Uint8Array(bytes), {status:200,headers:{'Content-Type':'application/octet-stream',...headers}})
  const data = await requestBinary('/mails/1/attachments/0',3,key,mock(() => binary([0,127,255])))
  check(data.size === 3 && data.toIntArray().join(',') === '0,127,255', 'native binary stream preserves bytes')
  const empty = await requestBinary('/mails/1/attachments/0',0,key,mock(() => binary([])))
  check(empty.size === 0, 'zero-byte attachment supported')
  await rejects(() => requestBinary('/mails/1/attachments/0',undefined,key,mock(() => json({error:'RESPONSE_SECRET'}))), 'unknown', 'do not export JSON gateway responses as files')
  await rejects(() => requestBinary('/mails/1/attachments/0',3,key,mock(() => binary([1,2]))), 'unknown', 'reject truncated attachments')
  await rejects(() => requestBinary('/mails/1/attachments/0',undefined,key,mock(() => binary([],{ 'Content-Length':String(ATTACHMENT_MEMORY_LIMIT+1)}))), 'validation', 'reject oversized binary headers')
  Script.exit({passed:checks.length,checks,mockRequests,networkRequests:0,keychainAccesses:0,storageAccesses:0})
}
main().catch(e => Script.exit({error:String(e)}))
