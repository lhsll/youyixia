// Explicit public-domain integration probe, NOT the app entry. No account,
// Keychain, Storage, cached mail or full sender addresses. Never auto-import this.
import { Script, fetch } from 'scripting'
import { BimiResolver } from './mail-bimi-service'
async function main() {
  let publicRequests = 0
  const stages:string[] = []
  const resolver = new BimiResolver({now:()=>Date.now(),fetch:async(url,init)=>{
    publicRequests++; stages.push(new URL(url).hostname === 'cloudflare-dns.com' ? 'dns' : 'svg')
    return fetch(url,init)
  }})
  const lease=resolver.acquire('paypal.com')
  try {
    const result=await lease.promise
    Script.exit({suite:'bimi-public-domain-probe',domain:'paypal.com',status:result.status,svgCharacters:result.svg?.length||0,certificatePublished:result.certificatePublished===true,publicRequests,stages,mailboxRequests:0,nativeStoreAccesses:0,mailMutations:0,note:'Public DNS/Logo only; no DMARC, VMC/CMC, message identity or production UI authentication verification.'})
  } finally {lease.cancel();resolver.clear()}
}
main().catch(()=>Script.exit({suite:'bimi-public-domain-probe',status:'unavailable',mailboxRequests:0,mailMutations:0}))
