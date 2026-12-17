// Fully synthetic DNS/HTTP streams and virtual clock; no network or native stores.
import { Script, Response, fetch, AbortController } from 'scripting'
import { bimiSenderDomain, publicBimiDomain, bimiLogoUrl, decodeDnsTxt, parseBimiRecord, parseDnsAnswer, bimiRecordFromDns, publicBimiAddress, BIMI_SVG_LIMIT } from './mail-bimi-core'
import { sanitizeBimiSvg } from './mail-bimi-svg'
import { BimiResolver, readBimiText } from './mail-bimi-service'
import type { BimiIO } from './mail-bimi-service'
let assertions = 0
function check(value: unknown, label: string) { if (!value) throw new Error(label); assertions++ }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><title>Offline logo</title><rect width="100" height="100" fill="#006DDA"/><path d="M20 20L80 50L20 80Z" fill="white"/></svg>'
function dnsResponse(name: string, type: number, data?: string, ttl = 120) { return {Status:0, Answer: data === undefined ? [] : [{name:name+'.',type,TTL:ttl,data}]} }
function fixture(options: { negative?: boolean; noLogo?: boolean; badSvg?: boolean; unsafe?: boolean; cacheControl?: string; ttl?: number } = {}) {
  const calls: Array<{url:string; init:any}> = []; let now = 1000
  const io: BimiIO = { now:()=>now, fetch: (async (url: string, init: any) => {
    calls.push({url,init})
    const parsed = new URL(url)
    if (parsed.hostname === 'cloudflare-dns.com') {
      const name = parsed.searchParams.get('name')!, type = Number(parsed.searchParams.get('type'))
      const data = type === 16 ? options.negative ? undefined : options.noLogo ? '"v=BIMI1; a=https://cdn.example.com/vmc.pem"' : '"v=BIMI1; l=https://cdn.example.com/logo.svg; a=https://cdn.example.com/vmc.pem"' : type === 1 ? options.unsafe ? '127.0.0.1' : '1.1.1.1' : undefined
      return new Response(JSON.stringify(dnsResponse(name,type,data,options.ttl ?? 120)),{status:200,headers:{'Content-Type':'application/dns-json'}})
    }
    return new Response(options.badSvg ? SVG.replace('<rect','<script') : SVG,{status:200,headers:{'Content-Type':'image/svg+xml',...(options.cacheControl ? {'Cache-Control':options.cacheControl} : {})}})
  }) as typeof fetch }
  return {io,calls,tick:(ms:number)=>{now+=ms}}
}
async function get(resolver: BimiResolver, domain = 'brand.example.com') { const lease = resolver.acquire(domain); try { return await lease.promise } finally { lease.cancel() } }
async function rejects(run:()=>Promise<unknown>,label:string) { let rejected=false;try{await run()}catch{rejected=true}check(rejected,label) }
async function main() {
  check(bimiSenderDomain('Team@BRAND.Example.COM') === 'brand.example.com','only domain is normalized')
  for (const value of ['x@localhost','Name <x@example.com>','x@example.com\nX: injected','x@127.0.0.1','x@[::1]','x@foo.local','x@xn--.com','x@a..com','x@example.test','x@foo.com?x=1','x@foo.com/path','a,b@example.com','x@foo.com:443']) check(!bimiSenderDomain(value),'reject unsafe sender '+value)
  check(publicBimiDomain('xn--bcher-kva.de') === 'xn--bcher-kva.de','ASCII IDN representation supported')
  check(bimiSenderDomain('x@sub.brand.example.com') === 'sub.brand.example.com','never guess parent')
  for(const value of ['http://cdn.example.com/x','https://user:secret@cdn.example.com/x','https://127.1/x','https://2130706433/x','https://[::1]/x','file:///tmp/x','data:image/svg+xml,x','https://cdn.local/x','https://cdn.example.com:444/x','https://cdn.example.com/x#fragment','https://cdn.example.com\\@localhost/x'])check(!bimiLogoUrl(value),'unsafe logo URL')
  check(bimiLogoUrl('https://cdn.example.com:443/a.svg') === 'https://cdn.example.com/a.svg','default HTTPS port normalized')
  check(decodeDnsTxt('"v=BIMI1; " "l=https://cdn.example.com/logo.svg"') === 'v=BIMI1; l=https://cdn.example.com/logo.svg','quoted chunks joined')
  check(decodeDnsTxt('"v=BIMI1; l=https://cdn.example.com/\\108ogo.svg"')?.endsWith('/logo.svg'),'decimal TXT escape')
  for (const value of ['"unterminated','"v=BIMI1"tail','"v=BIMI1;\\010"','"\\999"'])check(decodeDnsTxt(value)===null,'malformed TXT rejected')
  check(!!parseBimiRecord('v=BIMI1; l=https://cdn.example.com/logo.svg; a=;'),'valid self asserted record')
  check(parseBimiRecord('v=BIMI1; l=')?.logoUrl === '', 'empty location is valid no-logo opt-out')
  for(const value of ['l=https://cdn.example.com/a; v=BIMI1','v=BIMI1; l=https://cdn.example.com/a; l=https://other.example.com/a','v=BIMI1; l=https://cdn.example.com/a; a=http://cdn.example.com/c','v=BIMI2; l=https://cdn.example.com/a'])check(!parseBimiRecord(value),'invalid BIMI record')
  const question='default._bimi.brand.example.com'
  const alias=parseDnsAnswer({Status:0,Answer:[{name:question+'.',type:5,TTL:30,data:'delegate.example.com.'},{name:'delegate.example.com.',type:16,TTL:120,data:'"v=BIMI1; l=https://cdn.example.com/a.svg"'},{name:'unrelated.example.com.',type:16,TTL:100,data:'"v=BIMI1; l=https://other.example.com/x.svg"'}]})
  check(bimiRecordFromDns(alias,question).record?.logoUrl==='https://cdn.example.com/a.svg'&&bimiRecordFromDns(alias,question).ttl===30,'bound CNAME chain and TTL')
  const duplicate=parseDnsAnswer({Status:0,Answer:[...alias.records.map(x=>({...x,name:x.name+'.'})),{name:'delegate.example.com.',type:16,TTL:1,data:'"v=BIMI1; l=https://cdn.example.com/b.svg"'}]})
  check(bimiRecordFromDns(duplicate,question).status==='invalid-record','multiple BIMI records fail closed')
  check(bimiRecordFromDns(parseDnsAnswer({Status:3}),question).status==='not-found','NXDOMAIN')
  for(const ip of ['127.0.0.1','10.1.1.1','100.64.0.1','169.254.169.254','172.16.0.1','192.168.1.1','198.18.0.1','0.0.0.0','224.0.0.1','::1','fc00::1','fe80::1','::ffff:127.0.0.1','2002:7f00::1','2001:db8::1','2001::1','3fff::1'])check(!publicBimiAddress(ip),'private/special address rejected')
  for(const ip of ['1.1.1.1','8.8.8.8','2606:4700:4700::1111','2001:4860:4860::8888'])check(publicBimiAddress(ip),'public address accepted')
  const clean=sanitizeBimiSvg(SVG)
  check(!!clean&&clean.includes('width="128"')&&!clean.includes('baseProfile'),'safe bounded native SVG')
  for(const bad of [SVG.replace('<rect','<image'),SVG.replace('<rect','<script'),SVG.replace('fill="#006DDA"','onload="alert(1)"'),SVG.replace('fill="#006DDA"','fill="url(https://cdn.example.com/x)"'),SVG.replace('<title>','<!DOCTYPE x><title>'),SVG.replace('tiny-ps','tiny'),SVG.replace('0 0 100 100','0 0 100 200'),SVG+SVG,SVG.replace('width="100"','href="file:///tmp/x"'),SVG.replace('M20 20L80 50L20 80Z','M1e999 0Z')])check(sanitizeBimiSvg(bad)===null,'unsafe/unsupported SVG rejected')
  check(sanitizeBimiSvg(SVG.replace('fill="#006DDA"','style="fill:#006DDA;opacity:1"'))!==null,'presentation-only inline style reconstructed')
  const f=fixture(),resolver=new BimiResolver(f.io)
  const first=resolver.acquire('brand.example.com'),second=resolver.acquire('brand.example.com')
  first.cancel()
  const logo=await second.promise;second.cancel()
  check(logo.status==='logo'&&!!logo.svg&&logo.certificatePublished===true,'discover sanitized logo, certificate only declared')
  check(!('verified' in logo)&&!('authenticated' in logo),'no fake authentication fields')
  check(f.calls.length===4,'one TXT, two address queries, one SVG; in-flight shared')
  check((await get(resolver)).svg===logo.svg&&f.calls.length===4,'positive cache hit')
  for(const call of f.calls) {
    check(call.init.method==='GET'&&await call.init.handleRedirect({})===null&&call.init.timeout===6,'bounded GET, no redirects')
    check(Object.keys(call.init.headers).join(',')==='Accept'&&!call.url.includes('@'),'no mail address, cookies or credentials')
  }
  f.tick(121000);await get(resolver);check(f.calls.length===8,'DNS TTL expires positive cache')
  resolver.clear();await get(resolver);check(f.calls.length===12,'clear invalidates cache')
  const n=fixture({negative:true}),negative=new BimiResolver(n.io)
  check((await get(negative)).status==='not-found'&&n.calls.length===1,'no record never requests image')
  await get(negative);check(n.calls.length===1,'negative cache')
  n.tick(301000);await get(negative);check(n.calls.length===2,'negative cache expires')
  const opt=fixture({noLogo:true});check((await get(new BimiResolver(opt.io))).status==='no-logo'&&opt.calls.length===1,'certificate-only record does not download certificate or logo')
  const u=fixture({unsafe:true});check((await get(new BimiResolver(u.io))).status==='unsafe-host'&&u.calls.length===3,'private address never reaches logo endpoint')
  const b=fixture({badSvg:true});check((await get(new BimiResolver(b.io))).status==='unsupported-logo','unsafe logo not rendered')
  const no=fixture({cacheControl:'no-store'}),noCache=new BimiResolver(no.io);await get(noCache);await get(noCache);check(no.calls.length===8,'no-store respected')
  const zero=fixture({ttl:0}),zeroCache=new BimiResolver(zero.io);await get(zeroCache);await get(zeroCache);check(zero.calls.length===8,'zero DNS TTL not cached')
  let release!:(response:Response)=>void,cancelCalls=0
  const pending:BimiIO={now:()=>0,fetch:(async()=>{cancelCalls++;return new Promise<Response>(done=>{release=done})}) as typeof fetch}
  const cancelled=new BimiResolver(pending),lease=cancelled.acquire('brand.example.com')
  lease.cancel();release(new Response(JSON.stringify(dnsResponse(question,16,'"v=BIMI1; l=https://cdn.example.com/a.svg"')),{headers:{'Content-Type':'application/dns-json'}}))
  check((await lease.promise).status==='unavailable'&&cancelCalls===1,'cancel prevents address and logo stages')
  const clearRace=new BimiResolver(pending),old=clearRace.acquire('brand.example.com');clearRace.clear();release(new Response('{}',{headers:{'Content-Type':'application/dns-json'}}));check((await old.promise).status==='unavailable','clear rejects late result')
  const invalid=fixture();await get(new BimiResolver(invalid.io),'127.0.0.1');check(invalid.calls.length===0,'invalid domain no network')
  const held: Array<(value:Response)=>void> = [], queueIO:BimiIO={now:()=>0,fetch:(async()=>new Promise<Response>(done=>held.push(done))) as typeof fetch}
  const queue=new BimiResolver(queueIO),leases=Array.from({length:26},(_,i)=>queue.acquire(`q${i}.example.com`))
  check(held.length===2,'two active domains maximum')
  check((await queue.acquire('overflow.example.com').promise).status==='unavailable'&&held.length===2,'queue capacity enforced without HTTP')
  for (const lease of leases.slice(2)) lease.cancel()
  for(let i=0;i<100;i++){const scratch=queue.acquire(`scratch${i}.example.com`);scratch.cancel()}
  check(held.length===2,'rapid canceled rows do not start queued requests')
  queue.clear()
  for(const done of held)done(new Response('{}',{headers:{'Content-Type':'application/dns-json'}}))
  await Promise.all(leases.map(x=>x.promise));check(held.length===2,'clear settles queued leases without requests')
  const l=fixture({negative:true}),lru=new BimiResolver(l.io)
  for(let i=0;i<97;i++)await get(lru,`lru${i}.example.com`)
  await get(lru,'lru96.example.com');check(l.calls.length===97,'recent LRU entry retained')
  await get(lru,'lru0.example.com');check(l.calls.length===98,'oldest evicted at 96 domains')
  const controller=new AbortController()
  const responseIO=(body:string,headers:Record<string,string>,status=200):BimiIO=>({now:()=>0,fetch:(async()=>new Response(body,{status,headers})) as typeof fetch})
  await rejects(()=>readBimiText(responseIO('x',{'Content-Type':'text/html'}),'https://cdn.example.com/a',10,'svg',controller.signal),'reject HTML disguised logo')
  await rejects(()=>readBimiText(responseIO('x',{'Content-Type':'image/svg+xml','Content-Length':String(BIMI_SVG_LIMIT+1)}),'https://cdn.example.com/a',BIMI_SVG_LIMIT,'svg',controller.signal),'declared byte cap')
  await rejects(()=>readBimiText(responseIO('x'.repeat(101),{'Content-Type':'image/svg+xml'}),'https://cdn.example.com/a',100,'svg',controller.signal),'stream byte cap')
  await rejects(()=>readBimiText(responseIO('',{'Content-Type':'image/svg+xml'},302),'https://cdn.example.com/a',100,'svg',controller.signal),'reject redirect response')
  controller.abort();await rejects(()=>readBimiText(f.io,'https://cdn.example.com/a',100,'svg',controller.signal),'aborted before HTTP')
  Script.exit({suite:'bimi-discovery',passed:true,assertions,liveNetworkRequests:0,nativeStoreAccesses:0,mailMutations:0})
}
main().catch(error=>Script.exit({suite:'bimi-discovery',passed:false,assertions,failure:String(error)}))
