import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch } from 'undici';
import { load } from 'cheerio';
import { getEncoding } from 'js-tiktoken';
import { substantive, type Chunk, type HelpdeskClient, type ModelSelection, type Provider, type Ticket } from './domain.js';
import type { Database } from './database.js';

const encoding=getEncoding('cl100k_base');
export function chunkText(text:string, size=400, overlap=200):string[] {
  if(!Number.isInteger(size)||!Number.isInteger(overlap)||size<=0||overlap<0||overlap>=size)throw new Error('Invalid chunk window');
  const toks=encoding.encode(text.trim(),[],[]), chunks:string[]=[];
  for(let i=0;i<toks.length;i+=size-overlap){
    const s=encoding.decode(toks.slice(i,i+size)).trim();
    if(s)chunks.push(s);
    if(i+size>=toks.length)break;
  }
  return chunks;
}
export function ticketChunks(t:Ticket, url:string):Chunk[]{
  if(t.status!=='resolved')return [];
  const messages=t.messages.filter(substantive);
  if(!messages.some(m=>m.direction==='customer')||!messages.some(m=>m.direction==='agent'))return [];
  return chunkText(messages.map(m=>m.direction+': '+m.text).join('\n').slice(-36000)).map((text,ordinal)=>({
    kind:'ticket',source:String(t.id),ordinal,title:'Resolved ticket #'+t.id,url,text,
    updatedAt:Math.max(...messages.map(m=>m.at)),inboxId:t.inboxId,ticketId:t.id}));
}

const blocked=new BlockList();
for(const [prefix,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',4],['240.0.0.0',4]] as const)blocked.addSubnet(prefix,bits,'ipv4');
const globalV6=new BlockList();globalV6.addSubnet('2000::',3,'ipv6');
function isPublic(address:string,family:number) {
  return family===4?!blocked.check(address,'ipv4'):family===6&&globalV6.check(address,'ipv6');
}
function cleanUrl(input:string,base?:string){
  const u=new URL(input,base);
  if(u.protocol!=='https:'||u.username||u.password||u.port||isIP(u.hostname.replace(/^\[|\]$/g,'')))throw new Error('Docs must use public HTTPS hostnames');
  u.hash='';u.search='';return u;
}
async function html(u:URL){
  const addresses=await lookup(u.hostname,{all:true});
  if(!addresses.length||addresses.some(a=>!isPublic(a.address,a.family)))throw new Error('Docs host has a non-public DNS record');
  const ip=addresses.find(a=>a.family===4)??addresses[0]!;
  const dispatcher=new Agent({connect:{lookup:(_host,_options,cb)=>cb(null,ip.address,ip.family),autoSelectFamily:false}});
  try{
    const r=await fetch(u,{dispatcher,redirect:'manual',signal:AbortSignal.timeout(12000),headers:{'user-agent':'SupportCopilotDocs/1.0','accept':'text/html'}});
    if(!r.ok||!r.headers.get('content-type')?.includes('text/html'))throw new Error('Docs page unavailable');
    if(!r.body)throw new Error('Empty docs page');
    const reader=r.body.getReader(), bits:Uint8Array[]=[];
    let bytes=0;
    while(true){const n=await reader.read();if(n.done)break;bytes+=n.value.length;if(bytes>1_500_000){await reader.cancel();throw new Error('Docs page too large');}bits.push(n.value);}
    return Buffer.concat(bits).toString('utf8');
  }finally{await dispatcher.destroy();}
}
export async function crawl(seeds:string[],cap:number,onPage:(page:{url:string;title:string;text:string})=>Promise<void>) {
  const roots=seeds.map(s=>cleanUrl(s)), queue=[...roots], seen=new Set<string>();
  let pages=0, failed=0;
  for(let i=0;i<queue.length&&seen.size<cap;i++){
    const u=queue[i]!;if(seen.has(u.href))continue;seen.add(u.href);
    let raw:string;
    try{raw=await html(u);}catch{failed++;continue;}
    const $=load(raw);
    const title=$('h1').first().text().trim()||$('title').first().text().trim()||u.pathname;
    $('script,style,nav,header,footer,aside,form').remove();
    const main=$('main,article').first();
    const parent=main.length?main:$('body');
    for(const link of parent.find('a[href]').toArray()){
      const href=$(link).attr('href');if(!href)continue;
      try{
        const dest=cleanUrl(href,u.href);
        if(queue.length<cap*25&&roots.some(r=>r.origin===dest.origin&&(r.pathname==='/'||dest.pathname===r.pathname||dest.pathname.startsWith(r.pathname.replace(/\/$/,'')+'/')))&&!seen.has(dest.href))queue.push(dest);
      }catch{/* Unsupported link */}
    }
    parent.find('br,p,li,pre,h1,h2,h3,tr').append(' ');
    const body=parent.text().replace(/\s+/g,' ').trim();
    if(body){await onPage({url:u.href,title,text:body});pages++;}
  }
  return {pages,failed};
}
export class Knowledge {
  constructor(private readonly db:Database,private readonly helpdesk:HelpdeskClient,private readonly ai:Provider){}
  async indexTicket(ticket:Ticket, models:ModelSelection){
    await this.db.source('ticket',String(ticket.id),ticketChunks(ticket,this.helpdesk.ticketUrl(ticket.id)),this.ai,models.embeddingModel);
  }
  async sync(seeds:string[],pageCap:number,ticketCap:number,models:ModelSelection,hasChatwoot:boolean){
    const docs=await crawl(seeds,pageCap,async p=>{
      const chunks:Chunk[]=chunkText(p.text).map((text,ordinal)=>({kind:'doc',source:p.url,url:p.url,ordinal,title:p.title,text,updatedAt:Date.now()}));
      await this.db.source('doc',p.url,chunks,this.ai,models.embeddingModel);
    });
    let tickets=0,ticketErrors=0;
    if(hasChatwoot)for await(const t of this.helpdesk.list('resolved',ticketCap)){
      try{await this.indexTicket(await this.helpdesk.ticket(t.id),models);tickets++;}
      catch{ticketErrors++;}
    }
    return {...docs,tickets,ticketErrors};
  }
}
