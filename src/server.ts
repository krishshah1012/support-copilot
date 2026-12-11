import Fastify from 'fastify';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import cron from 'node-cron';
import type { Config } from './config.js';
import { Database } from './database.js';
import { Chatwoot,scrub } from './chatwoot.js';
import { MockProvider, OpenAI } from './language.js';
import type { HelpdeskClient, ModelSelection, Provider } from './domain.js';
import { Knowledge } from './knowledge.js';
import { draftFor,findEvidence,newestDraftReply } from './drafting.js';
import { scanFollowups } from './followup.js';
import { panelPage } from './panel.js';

const id=z.coerce.number().int().positive().max(2147483647);
const manualDraft=z.object({instruction:z.string().trim().max(1000).default(''),replacePrevious:z.boolean().default(true)}).strict();
const envelope=z.object({
  event:z.string(), id:id.optional(), account:z.object({id}).optional(), account_id:id.optional(),
  inbox:z.object({id}).optional(), inbox_id:id.optional(), conversation:z.object({id,inbox_id:id.optional()}).optional(),
  private:z.boolean().optional(), message_type:z.union([z.string(),z.number()]).optional()
});
const modelSchema=z.object({chatModel:z.enum(['gpt-4.1-mini','gpt-4.1','gpt-4o-mini','gpt-4o','gpt-5-mini','gpt-5.1','gpt-5.2']),
  embeddingModel:z.enum(['text-embedding-3-small','text-embedding-3-large'])}).strict();
const equals=(a:string|undefined,b:string)=>!!a&&timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
export function validSignature(timestamp:string|undefined,signature:string|undefined,body:Buffer|undefined,secret:string,now=Date.now()){
  if(!timestamp||!signature||!body||!/^\d{10}$/.test(timestamp)||Math.abs(now/1000-Number(timestamp))>300)return false;
  const value='sha256='+createHmac('sha256',secret).update(timestamp+'.').update(body).digest('hex');
  return equals(signature,value);
}
export function withDefaults(stored:ModelSelection|undefined,defaults:ModelSelection){return stored??defaults;}
export async function makeApp(config:Config, overrides:{db?:Database;desk?:HelpdeskClient;ai?:Provider;workers?:boolean;logging?:boolean}={}) {
  const ai=overrides.ai??(config.OPENAI_MODE==='openai'?new OpenAI(config.OPENAI_API_KEY):new MockProvider());
  const db=overrides.db??new Database(config.DATABASE_URL,config.CHATWOOT_ACCOUNT_ID);
  const desk=overrides.desk??new Chatwoot({base:config.CHATWOOT_BASE_URL,web:config.CHATWOOT_WEB_URL,account:config.CHATWOOT_ACCOUNT_ID,
    token:config.CHATWOOT_API_TOKEN,inboxes:config.CHATWOOT_INBOX_IDS,allowNotes:config.OPENAI_MODE==='openai'||config.CHATWOOT_MOCK_NOTES==='true'});
  const active=Boolean(config.CHATWOOT_API_TOKEN||overrides.desk);
  const canPost=Boolean(overrides.desk)||config.OPENAI_MODE==='openai'||config.CHATWOOT_MOCK_NOTES==='true';
  const defaults={chatModel:config.DEFAULT_CHAT_MODEL,embeddingModel:config.DEFAULT_EMBED_MODEL};
  const models=()=>db.models(defaults);
  const knowledge=new Knowledge(db,desk,ai);
  await db.ready();
  const initial=await models();
  await db.prepareProfile(ai,initial.embeddingModel);

  const app=Fastify({logger:overrides.logging??true,disableRequestLogging:true,bodyLimit:512*1024});
  const rawByRequest=new WeakMap<object,Buffer>();
  app.removeContentTypeParser('application/json');
  const parseSafe=app.getDefaultJsonParser('error','error');
  app.addContentTypeParser('application/json',{parseAs:'buffer'}, (req,body,done)=>{
    const raw=Buffer.isBuffer(body)?body:Buffer.from(body);
    rawByRequest.set(req,raw);
    parseSafe(req,raw.toString('utf8'),done);
  });
  app.setErrorHandler((error,_req,reply)=>{
    const err=error as {statusCode?:number;name?:string};
    const status=err.statusCode&&err.statusCode<500?err.statusCode:500;
    if(status===500)app.log.warn({name:err.name},'Request failed');
    return reply.code(status).send({error:status===500?'Internal error':'Invalid request'});
  });
  const authorized=(v:unknown)=>typeof v==='string'&&equals(v,'Bearer '+config.ADMIN_TOKEN);
  const sync=async()=>db.locked('profile-switch',async()=>{
    return knowledge.sync(config.DOC_START_URLS,config.DOC_MAX_PAGES,config.SYNC_TICKET_CAP,await models(),active);
  },true);
  const follow=async()=>active&&canPost?scanFollowups(db,desk,ai,await models(),{idle:config.FOLLOWUP_IDLE_HOURS,cooldown:config.FOLLOWUP_COOLDOWN_HOURS},config.SYNC_TICKET_CAP):undefined;

  async function workOnce(){
    if(!active)return false;
    const job=await db.job();
    if(!job)return false;
    try{
      await db.locked('ticket:'+job.ticket,async()=>{
        const ticket=await desk.ticket(job.ticket);
        if(config.CHATWOOT_INBOX_IDS.length&&!config.CHATWOOT_INBOX_IDS.includes(ticket.inboxId))return;
        if(job.event==='status'||ticket.status==='resolved'){
          await db.locked('profile-switch',async()=>knowledge.indexTicket(ticket,await models()));
          if(job.event==='status'||ticket.status==='resolved')return;
        }
        if(canPost) await draftFor(db,desk,ai,ticket,await models(),config,job.message);
      });
      await db.finish(job.key);
    }catch(e){await db.finish(job.key,e);app.log.warn({job:job.key,attempt:job.attempts,errorType:e instanceof Error?e.name:'Unknown'},'Job will retry up to the configured limit');}
    return true;
  }
  app.get('/health',async()=>{await db.pool.query('SELECT 1');return {ok:true};});
  app.post<{Params:{secret:string}}>('/webhooks/chatwoot/:secret',async(req,reply)=>{
    if(!equals(req.params.secret,config.WEBHOOK_SECRET))return reply.code(401).send({error:'Unauthorized'});
    if(config.WEBHOOK_REQUIRE_SIGNATURE&&!validSignature(
      typeof req.headers['x-chatwoot-timestamp']==='string'?req.headers['x-chatwoot-timestamp']:undefined,
      typeof req.headers['x-chatwoot-signature']==='string'?req.headers['x-chatwoot-signature']:undefined,
      rawByRequest.get(req),config.WEBHOOK_SECRET))return reply.code(401).send({error:'Invalid signature'});
    const parsed=envelope.safeParse(req.body);
    if(!parsed.success)return reply.code(400).send({error:'Invalid event'});
    const p=parsed.data, isMsg=p.event==='message_created';
    if(!['message_created','conversation_created','conversation_status_changed','conversation_updated'].includes(p.event))return reply.code(202).send({ignored:true});
    if(isMsg&&(p.private!==false||(p.message_type!=='incoming'&&p.message_type!==0)))return reply.code(202).send({ignored:true});
    const account=p.account?.id??p.account_id;
    if(account!==undefined&&account!==config.CHATWOOT_ACCOUNT_ID)return reply.code(202).send({ignored:true});
    const inbox=p.inbox?.id??p.inbox_id??p.conversation?.inbox_id;
    if(inbox!==undefined&&config.CHATWOOT_INBOX_IDS.length&&!config.CHATWOOT_INBOX_IDS.includes(inbox))return reply.code(202).send({ignored:true});
    const ticket=isMsg?p.conversation?.id:p.id??p.conversation?.id;
    if(!ticket||(isMsg&&!p.id))return reply.code(400).send({error:'Missing event IDs'});
    if(!active)return reply.code(503).send({error:'Chatwoot token must be configured'});
    const status=p.event==='conversation_status_changed'||p.event==='conversation_updated';
    if(p.event==='conversation_updated'){
      const attrs=(req.body as {changed_attributes?:unknown}).changed_attributes;
      if(!Array.isArray(attrs)||!attrs.some(a=>a&&typeof a==='object'&&'status' in a))return reply.code(202).send({ignored:true});
    }
    const key=isMsg?'message:'+p.id:status?'status:'+ticket+':'+createHash('sha256').update(rawByRequest.get(req)??JSON.stringify(req.body)).digest('hex'):'conversation:'+ticket;
    const inserted=await db.enqueue(key,ticket,status?'status':'draft',isMsg?p.id:undefined);
    return reply.code(202).send({queued:inserted});
  });
  const dashboardOrigin=new URL(config.CHATWOOT_WEB_URL);
  const frameOrigin=['https:','http:'].includes(dashboardOrigin.protocol)?dashboardOrigin.origin:'';
  const serviceOptions={base:config.CHATWOOT_BASE_URL,web:config.CHATWOOT_WEB_URL,account:config.CHATWOOT_ACCOUNT_ID,inboxes:config.CHATWOOT_INBOX_IDS};
  const checkAgent=async(value:string|undefined,ticketId:number)=>{
    const token=value?.match(/^Bearer ([^\s]{8,256})$/)?.[1];
    if(!token)return false;
    try{await new Chatwoot({...serviceOptions,token,allowNotes:false}).checkTicketAccess(ticketId);return true;}
    catch{return false;}
  };
  const regenerate=(ticketId:number,input:z.infer<typeof manualDraft>)=>db.locked('ticket:'+ticketId,async()=>{
    const ticket=await desk.ticket(ticketId);
    if(config.CHATWOOT_INBOX_IDS.length&&!config.CHATWOOT_INBOX_IDS.includes(ticket.inboxId))return 'outdated';
    return draftFor(db,desk,ai,ticket,await models(),config,null,{...input,instruction:scrub(input.instruction)});
  },true);
  app.get('/panel',async(_req,reply)=>{
    const nonce=randomBytes(18).toString('base64');
    return reply.type('text/html').header('Cache-Control','no-store').header('Referrer-Policy','no-referrer')
      .header('Content-Security-Policy',"default-src 'none'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors "+(frameOrigin||"'none'"))
      .send(panelPage(frameOrigin,config.CHATWOOT_ACCOUNT_ID,nonce));
  });
  app.get<{Params:{id:string}}>('/api/panel/tickets/:id/draft',async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const target=id.safeParse(req.params.id);
    if(!target.success)return reply.code(400).send({error:'Invalid conversation ID'});
    if(!active)return reply.code(503).send({error:'Connect Support Copilot to Chatwoot first'});
    if(!await checkAgent(req.headers.authorization,target.data))return reply.code(403).send({error:'Chatwoot did not grant this token access to the conversation'});
    const ticket=await desk.ticket(target.data);
    if(config.CHATWOOT_INBOX_IDS.length&&!config.CHATWOOT_INBOX_IDS.includes(ticket.inboxId))return reply.code(403).send({error:'This inbox is not enabled in Copilot'});
    return {reply:newestDraftReply(ticket)};
  });
  app.post<{Params:{id:string}}>('/api/panel/tickets/:id/draft',async(req,reply)=>{
    reply.header('Cache-Control','no-store');
    const target=id.safeParse(req.params.id), input=manualDraft.safeParse(req.body??{});
    if(!target.success||!input.success)return reply.code(400).send({error:'Use a conversation ID and an instruction of 1,000 characters or fewer'});
    if(!active||!canPost)return reply.code(503).send({error:'Configure Chatwoot and enable note posting first'});
    if(!await checkAgent(req.headers.authorization,target.data))return reply.code(403).send({error:'Chatwoot did not grant this token access to the conversation'});
    const result=await regenerate(target.data,input.data);
    if(!result)return reply.code(409).send({error:'This conversation is being processed. Try again shortly.'});
    if(typeof result==='string')return reply.code(409).send({error:'The conversation changed, is resolved, or the latest public message is not from a customer'});
    return result;
  });
  app.post<{Params:{id:string}}>('/api/tickets/:id/draft',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    if(!active||!canPost)return reply.code(503).send({error:'Configure Chatwoot and enable note posting first'});
    const target=id.safeParse(req.params.id), input=manualDraft.safeParse(req.body??{});
    if(!target.success||!input.success)return reply.code(400).send({error:'Use a numeric conversation ID and an instruction of 1,000 characters or fewer'});
    const result=await regenerate(target.data,input.data);
    if(!result)return reply.code(409).send({error:'This conversation is being processed. Try again in a moment.'});
    if(typeof result==='string')return reply.code(409).send({error:'The conversation changed, is resolved, or the latest public message is not from a customer'});
    return {status:result.status,removed:result.removed,notRemoved:result.notRemoved,cited:result.cited};
  });
  app.get<{Params:{id:string}}>('/api/tickets/:id/similar',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    if(!active)return reply.code(503).send({error:'Chatwoot token must be configured'});
    const target=id.safeParse(req.params.id);
    if(!target.success)return reply.code(400).send({error:'Invalid ticket ID'});
    const ticket=await desk.ticket(target.data);
    const evidence=await findEvidence(db,ai,ticket,await models(),config);
    return {matches:evidence.filter(e=>e.kind==='ticket').map(e=>({id:e.ticketId,title:e.title,url:e.url,score:e.score}))};
  });
  app.get('/api/settings',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    return {values:await models(),options:{chatModels:modelSchema.shape.chatModel.options,embeddingModels:modelSchema.shape.embeddingModel.options}};
  });
  app.put('/api/settings',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    const parsed=modelSchema.safeParse(req.body);
    if(!parsed.success)return reply.code(400).send({error:'Choose supported chat and embedding models'});
    await db.changeModels(ai,parsed.data);
    return {values:parsed.data};
  });
  app.post('/api/sync',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    const result=await sync();
    return result??reply.code(409).send({error:'Sync or model change in progress'});
  });
  app.post('/api/followups',async(req,reply)=>{
    if(!authorized(req.headers.authorization))return reply.code(401).send({error:'Unauthorized'});
    if(!active||!canPost)return reply.code(503).send({error:'Chatwoot token and note posting must be configured'});
    return await follow()??reply.code(409).send({error:'Follow-up scan in progress'});
  });
  app.get('/settings',async(_req,reply)=>reply.type('text/html').header('Cache-Control','no-store').header('Content-Security-Policy',"default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'").send(SETTINGS));
  let interval:NodeJS.Timeout|undefined;
  let running:Promise<unknown>|undefined;
  const tasks:ReturnType<typeof cron.schedule>[]=[];
  const scheduled=new Set<Promise<unknown>>();
  if(overrides.workers!==false){
    if(!cron.validate(config.FOLLOWUP_CRON)||!cron.validate(config.SYNC_CRON))throw new Error('Invalid cron configuration');
    interval=setInterval(()=>{if(!running)running=workOnce().catch(()=>app.log.warn('Queue poll failed')).finally(()=>{running=undefined;});},1400);
    const schedule=(expr:string,fn:()=>Promise<unknown>)=>tasks.push(cron.schedule(expr,()=>{
      const run=fn().catch(()=>app.log.warn('Scheduled job failed')).finally(()=>scheduled.delete(run));
      scheduled.add(run);
      return run.then(()=>{});
    },{timezone:'UTC',noOverlap:true}));
    schedule(config.FOLLOWUP_CRON,follow);schedule(config.SYNC_CRON,sync);
  }
  app.addHook('onClose',async()=>{if(interval)clearInterval(interval);for(const t of tasks)t.destroy();await Promise.allSettled([running,...scheduled]);await db.pool.end();});
  return {app,workOnce,db};
}

const SETTINGS=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Support Copilot settings</title>
<style>body{font:16px system-ui;max-width:40rem;margin:4rem auto;padding:1rem;color:#17304c}label{display:block;margin:1rem 0}input,select,button,textarea{font:inherit;padding:.4rem}textarea{display:block;width:100%;max-width:36rem}section{margin-top:2rem;border-top:1px solid #ccd7df}#status{white-space:pre-wrap}</style>
<h1>Support Copilot settings</h1><p>Model changes apply to this account. Changing the embedding model prepares its index before switching.</p>
<label>Admin token <input id="token" type="password" autocomplete="off"></label><button id="load">Load settings</button>
<label>Chat model <select id="chat" disabled></select></label><label>Embedding model <select id="embedding" disabled></select></label>
<button id="save" disabled>Save models</button> <button id="sync" disabled>Sync knowledge</button><p id="status" role="status"></p>
<section><h2>Generate or regenerate a draft</h2><p>Open a Chatwoot conversation and use the number after <code>/conversations/</code> in its URL. The result is a private note.</p>
<form id="draft-form"><label>Conversation ID <input id="ticket" inputmode="numeric" pattern="[0-9]+" required></label>
<label>One-off instruction (optional) <textarea id="instruction" maxlength="1000" rows="3" placeholder="Keep it short and ask for the exact error."></textarea></label>
<label><input type="checkbox" id="replace" checked> Replace previous Copilot drafts for this customer message</label>
<button id="draft">Generate draft</button><p id="draft-status" role="status"></p></form></section>
<script>
const el=id=>document.getElementById(id);
const status=el('status');
async function request(path,method='GET',values){const r=await fetch(path,{method,headers:{Authorization:'Bearer '+el('token').value,'Content-Type':'application/json'},body:values?JSON.stringify(values):undefined});const j=await r.json();if(!r.ok)throw Error(j.error||r.status);return j}
function choices(id,options,value){const s=el(id);s.replaceChildren();for(const x of new Set([...options,value]))s.add(new Option(x,x));s.value=value;s.disabled=false}
function run(task){return async()=>{status.textContent='Working…';try{status.textContent=await task()}catch(e){status.textContent=e.message}}}
el('load').onclick=run(async()=>{const j=await request('/api/settings');choices('chat',j.options.chatModels,j.values.chatModel);choices('embedding',j.options.embeddingModels,j.values.embeddingModel);el('save').disabled=false;el('sync').disabled=false;return 'Loaded'});
el('save').onclick=run(async()=>{await request('/api/settings','PUT',{chatModel:el('chat').value,embeddingModel:el('embedding').value});return 'Saved'});
el('sync').onclick=run(async()=>JSON.stringify(await request('/api/sync','POST'),null,2));
el('draft-form').onsubmit=async event=>{
  event.preventDefault();const button=el('draft'), out=el('draft-status');button.disabled=true;out.textContent='Generating…';
  try{
    const j=await request('/api/tickets/'+encodeURIComponent(el('ticket').value)+'/draft','POST',{instruction:el('instruction').value,replacePrevious:el('replace').checked});
    out.textContent='Private draft posted in Chatwoot.'+(j.removed?' Previous draft text removed.':'')+(j.notRemoved?' Some previous drafts could not be removed.':'')+(j.cited?'':' No supporting source was cited; review the clarification.');
    el('instruction').value='';
  }catch(e){out.textContent=e.message}finally{button.disabled=false}
};
</script></html>`;
