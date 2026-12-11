import { load } from 'cheerio';
import { z } from 'zod';
import type { HelpdeskClient,Message,Ticket } from './domain.js';

const number=z.coerce.number().int().positive();
const webhookMessage=z.object({id:number,message_type:z.union([z.number(),z.string()]),private:z.boolean(),content:z.string().nullish(),created_at:z.union([z.number(),z.string()]),sender:z.object({id:number}).nullish()});
const ticketSchema=z.object({id:number,inbox_id:number,status:z.string(),last_activity_at:z.union([z.number(),z.string()]).optional(),updated_at:z.union([z.number(),z.string()]).optional()});
const apiMessages = z.object({payload:z.array(webhookMessage)});
const apiList = z.object({data:z.object({payload:z.array(ticketSchema)})});
export function epoch(value:unknown) {
  if(typeof value==='number'||(typeof value==='string' && /^\d+(\.\d+)?$/.test(value))) {
    const n=Number(value);return n<1e12?n*1000:n;
  }
  if(typeof value==='string'){const n=Date.parse(value);if(Number.isFinite(n))return n;}
  return 0;
}
export function scrub(text:string) {
  const doc=load(text);
  doc('script,style,noscript').remove();
  const cleaned=doc('body').text().replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g,'[email removed]')
    .replace(/\b(?:sk-[A-Za-z\d_-]{12,}|(?:api[_ -]?key|password|token|secret)\s*[:=]\s*\S+)/gi,'[credential removed]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g,'[number removed]')
    .replace(/\s+/g,' ').trim();
  return cleaned;
}
export class Chatwoot implements HelpdeskClient {
  constructor(private readonly opt:{base:string;web:string;account:number;token:string;inboxes:number[];allowNotes:boolean}){}
  private async call(suffix:string, opts:RequestInit={}) {
    if(!this.opt.token)throw new Error('Chatwoot token is not configured');
    const response=await fetch(this.opt.base.replace(/\/$/,'')+'/api/v1/accounts/'+this.opt.account+suffix,
      {...opts,redirect:'error',signal:AbortSignal.timeout(25000),headers:{api_access_token:this.opt.token,'Content-Type':'application/json'}});
    if(!response.ok)throw new Error('Chatwoot returned '+response.status);
    return response.json() as Promise<unknown>;
  }
  private inboxAllowed(inbox:number){return !this.opt.inboxes.length||this.opt.inboxes.includes(inbox);}
  private normalize(raw:z.infer<typeof ticketSchema>,messages:Message[]):Ticket {
    const status=raw.status==='open'||raw.status==='pending'||raw.status==='resolved'||raw.status==='snoozed'?raw.status:'other';
    return {id:raw.id,inboxId:raw.inbox_id,status,messages,updatedAt:Math.max(epoch(raw.last_activity_at),epoch(raw.updated_at),...messages.map(m=>m.at))};
  }
  async checkTicketAccess(id:number) {
    const raw=ticketSchema.parse(await this.call('/conversations/'+id));
    if(!this.inboxAllowed(raw.inbox_id))throw new Error('Outside configured inboxes');
  }
  async ticket(id:number):Promise<Ticket> {
    const raw=ticketSchema.parse(await this.call('/conversations/'+id));
    if(!this.inboxAllowed(raw.inbox_id))throw new Error('Outside configured inboxes');
    const byId=new Map<number,Message>();
    let before:number|undefined;
    for(let page=0;page<5;page++){
      const result=apiMessages.parse(await this.call('/conversations/'+id+'/messages'+(before?'?before='+before:'')));
      if(!result.payload.length)break;
      const next=Math.min(...result.payload.map(m=>m.id));
      if(before!==undefined&&next>=before)break;
      for(const m of result.payload)byId.set(m.id,{id:m.id,direction:m.message_type===0||m.message_type==='incoming'?'customer':m.message_type===1||m.message_type==='outgoing'?'agent':'other',
        private:m.private,text:m.private?m.content??'':scrub(m.content??''),at:epoch(m.created_at),senderId:m.sender?.id});
      before=next;
    }
    return this.normalize(raw,[...byId.values()].sort((a,b)=>a.at-b.at||a.id-b.id));
  }
  async *list(status:'open'|'pending'|'resolved', limit:number) {
    let emitted=0;const seen=new Set<number>();
    for(let page=1;page<=Math.ceil(limit/10)+5 && emitted<limit;page++){
      const r=apiList.parse(await this.call('/conversations?assignee_type=all&status='+status+'&page='+page));
      if(!r.data.payload.length)break;
      for(const t of r.data.payload){
        if(seen.has(t.id)||!this.inboxAllowed(t.inbox_id))continue;
        seen.add(t.id);yield this.normalize(t,[]);if(++emitted>=limit)return;
      }
    }
  }
  async privateNote(ticketId:number,text:string) {
    if(!this.opt.allowNotes)throw new Error('Mock note posting is disabled outside an explicit demo');
    const r=z.object({private:z.literal(true),id:number.optional(),sender:z.object({id:number}).nullish()}).safeParse(await this.call('/conversations/'+ticketId+'/messages',{method:'POST',
      body:JSON.stringify({content:text,message_type:'outgoing',private:true,content_type:'text'})}));
    if(!r.success)throw new Error('Chatwoot did not confirm private note');
    return {id:r.data.id,senderId:r.data.sender?.id};
  }
  async removePrivateDraft(ticket:Ticket,old:Message,replacement:{id?:number;senderId?:number},prefix:string) {
    if(!this.opt.allowNotes||!this.inboxAllowed(ticket.inboxId)||!replacement.id||!replacement.senderId||old.id===replacement.id||old.senderId!==replacement.senderId||!old.private||old.direction!=='agent'||!old.text.startsWith(prefix))throw new Error('Prior note could not be verified');
    const confirmation=z.object({id:number,private:z.literal(true),content_attributes:z.object({deleted:z.literal(true)})});
    const removed=confirmation.parse(await this.call('/conversations/'+ticket.id+'/messages/'+old.id,{method:'DELETE'}));
    if(removed.id!==old.id)throw new Error('Chatwoot did not confirm removal');
  }
  ticketUrl(id:number) {return this.opt.web.replace(/\/$/,'')+'/app/accounts/'+this.opt.account+'/conversations/'+id;}
}
