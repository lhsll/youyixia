// Executes the production fixed layout scripts against a tiny synthetic DOM. No native stores or network.
import { Script } from 'scripting'
import { RICH_LAYOUT_PROBE, RICH_LAYOUT_FINAL_PROBE } from './rich-layout'
let assertions=0
function check(value:unknown,label:string){if(!value)throw new Error(label);assertions++}
function fixture({closed=false,nested=false,source=true,complete=false,width=0,height=0}:{closed?:boolean;nested?:boolean;source?:boolean;complete?:boolean;width?:number;height?:number}={}) {
  const images:any[]=[],replacements:any[]=[]
  const root:any={tagName:'MAIN',parentElement:null,innerText:'synthetic body',clientWidth:400,querySelectorAll:(selector:string)=>selector==='img'?images.slice():[],querySelector:()=>images[0]||null,getBoundingClientRect:()=>({height:120})}
  const outer:any={tagName:'DETAILS',open:!closed,parentElement:root}
  const parent:any=nested?{tagName:'DETAILS',open:true,parentElement:outer}:outer
  parent.replaceChild=(node:any,image:any)=>{images.splice(images.indexOf(image),1);replacements.push(node)}
  const attrs:Record<string,string>=source?{src:'data:image/png;base64,SYNTHETIC',alt:'synthetic image'}:{alt:'deferred GIF'}
  const image:any={parentElement:parent,parentNode:parent,complete,naturalWidth:width,naturalHeight:height,hasAttribute:(name:string)=>name in attrs,getAttribute:(name:string)=>attrs[name]||null,classList:{contains:()=>false,add:()=>{}},closest:()=>null,remove:()=>images.splice(images.indexOf(image),1)}
  images.push(image)
  const document={readyState:'complete',getElementById:()=>root,createElement:()=>({className:'',attributes:{} as Record<string,string>,children:[] as any[],setAttribute(name:string,value:string){this.attributes[name]=value},appendChild(node:any){this.children.push(node)}})}
  const window={innerWidth:440,innerHeight:500}
  const run=(final=false)=>new Function('document','window',final?RICH_LAYOUT_FINAL_PROBE:RICH_LAYOUT_PROBE)(document,window) as {ready:boolean;height:number;pendingImages:number}
  return {images,replacements,image,parent,outer,run}
}
function main(){
  const folded=fixture({closed:true})
  check(folded.run().pendingImages===0,'closed lazy image is not an active pending load')
  check(folded.run(true).pendingImages===0 && folded.images.length===1 && folded.replacements.length===0,'deadline cannot replace intentionally folded image')
  folded.outer.open=true
  check(folded.run().pendingImages===1 && folded.images.length===1,'newly opened image gets a normal loading probe')
  folded.image.complete=true;folded.image.naturalWidth=180;folded.image.naturalHeight=90
  check(folded.run().pendingImages===0 && folded.images.length===1 && folded.replacements.length===0,'newly loaded fold image survives')
  const nested=fixture({closed:true,nested:true})
  check(nested.run(true).pendingImages===0 && nested.images.length===1,'open nested details cannot override a closed outer quote')
  const active=fixture()
  check(active.run().pendingImages===1 && active.replacements.length===0,'ordinary pending image remains while loading')
  check(active.run(true).pendingImages===0 && active.replacements.length===1,'actual visible pending image still has bounded deadline fallback')
  check(active.replacements[0].children[1].textContent.includes('超时'),'timeout placeholder retains useful safe reason')
  const broken=fixture({complete:true})
  check(broken.run().pendingImages===0 && broken.replacements.length===1,'completed failed visible image still falls back')
  check(broken.replacements[0].children[1].textContent.includes('失败'),'failure is not mislabeled as timeout')
  const gif=fixture({source:false})
  check(gif.run(true).pendingImages===0 && gif.images.length===1 && gif.replacements.length===0,'click-to-play GIF without src stays deferred')
  const tiny=fixture({complete:true,width:2,height:90})
  check(tiny.run().pendingImages===0 && tiny.images.length===0,'completed tiny tracking image is still removed')
  const healthy=fixture({complete:true,width:180,height:90})
  check(healthy.run(true).ready && healthy.images.length===1 && healthy.replacements.length===0,'healthy image unaffected by final probe')
  const foldedBroken=fixture({closed:true,complete:true})
  check(foldedBroken.run(true).ready && foldedBroken.images.length===1,'closed content is not rewritten before user reveals it')
  foldedBroken.outer.open=true;foldedBroken.run()
  check(foldedBroken.replacements.length===1,'revealed genuinely broken image still falls back')
  Script.exit({suite:'reader-interaction-layout',passed:true,assertions,networkRequests:0,keychainAccesses:0,storageAccesses:0})
}
try{main()}catch(error){Script.exit({suite:'reader-interaction-layout',passed:false,assertions,error:error instanceof Error?error.message:'failed'})}
