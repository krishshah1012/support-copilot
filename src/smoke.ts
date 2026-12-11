import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readConfig } from './config.js';
import { makeApp } from './server.js';
import { MockProvider } from './language.js';
import { Chatwoot } from './chatwoot.js';
import { seed } from './fixtures.js';

const source=readConfig(), now=Math.floor(Date.now()/1000), account=randomInt(1000000000,2000000000);
type StubMessage={id:number;message_type:number;private:boolean;content:string;created_at:number;sender?:{id:number};content_attributes?:{deleted:boolean}};
const messages:StubMessage[]=[{id:70,message_type:0,private:false,content:'My password reset link expired. Where is the reset token?',created_at:now}];
const notes:string[]=[];
let refusePost=false,refuseDelete=false,draftInstruction='';
class RecordingMock extends MockProvider {
  override async generate(instruction:string,input:string){
    if(instruction.startsWith('Draft'))draftInstruction=(JSON.parse(input) as {agentInstruction?:string}).agentInstruction??'';
    return super.generate(instruction,input);
  }
}
const server=createServer(async(req,res)=>{
  const url=new URL(req.url??'/','http://stub');
  const respond=(data:unknown,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));};
  if(req.headers.api_access_token!=='synthetic')return respond({error:'token'},401);
  if(url.pathname.endsWith('/conversations')){
    return respond({data:{payload:url.searchParams.get('status')==='open'&&url.searchParams.get('page')==='1'?[{id:42,inbox_id:1,status:'open',last_activity_at:now}]:[]}});
  }
  if(req.method==='DELETE'){
    const m=messages.find(x=>x.id===Number(url.pathname.split('/').at(-1)));
    if(!m?.private||m.sender?.id!==7||!m.content.startsWith('[SC draft ')||refuseDelete)return respond({error:'Deletion refused'},403);
    m.content='This message was deleted';m.content_attributes={deleted:true};return respond(m);
  }
  if(url.pathname.endsWith('/messages')){
    if(req.method==='POST'){
      let data='';for await(const part of req)data+=String(part);
      const p=JSON.parse(data) as {private?:boolean;message_type?:string;content:string};
      if(p.private!==true||p.message_type!=='outgoing')return respond({error:'Only outgoing private notes allowed'},400);
      if(refusePost)return respond({error:'Write failed'},500);
      notes.push(p.content);const m={id:70+notes.length,message_type:1,private:true,content:p.content,created_at:now,sender:{id:7}};messages.push(m);
      return respond(m);
    }
    return respond({payload:url.searchParams.has('before')?[]:messages});
  }
  return respond({id:42,inbox_id:1,status:'open',last_activity_at:now});
});
await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
const config={...source,CHATWOOT_BASE_URL:base,CHATWOOT_ACCOUNT_ID:account,CHATWOOT_INBOX_IDS:[1],WEBHOOK_REQUIRE_SIGNATURE:false,OPENAI_MODE:'mock' as const};
const ai=new RecordingMock(), desk=new Chatwoot({base,web:base,account,token:'synthetic',inboxes:[1],allowNotes:true});
const {app,db,workOnce}=await makeApp(config,{ai,desk,workers:false,logging:false});
try{
  await seed(db,ai,config.DEFAULT_EMBED_MODEL);
  const query=await ai.embed('password reset link');
  const evidence=await db.search(query,db.profile(ai,config.DEFAULT_EMBED_MODEL),{inbox:1,exclude:42,cap:1,min:.1,since:0});
  assert(evidence.some(e=>e.source==='reset'));assert.deepEqual(evidence.filter(e=>e.kind==='ticket').map(e=>e.ticketId),[12001]);
  const noCrossInbox=await db.search(query,db.profile(ai,config.DEFAULT_EMBED_MODEL),{inbox:2,cap:5,min:.1,since:0});
  assert(noCrossInbox.every(e=>e.kind!=='ticket'));
  const url='/webhooks/chatwoot/'+config.WEBHOOK_SECRET;
  const payload={id:70,event:'message_created',private:false,message_type:'incoming',conversation:{id:42,inbox_id:1},account:{id:account}};
  assert.equal((await app.inject({method:'GET',url:'/health'})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/webhooks/chatwoot/wrong',payload})).statusCode,401);
  assert.deepEqual((await app.inject({method:'POST',url,payload:{...payload,private:true}})).json(),{ignored:true});
  assert.deepEqual((await app.inject({method:'POST',url,payload})).json(),{queued:true});
  assert.deepEqual((await app.inject({method:'POST',url,payload})).json(),{queued:false});
  assert.equal(await workOnce(),true);
  assert.equal(await workOnce(),false);
  assert.equal(notes.length,1);
  assert.match(notes[0]??'',/AI draft \(internal/);assert.match(notes[0]??'',/Sources[\s\S]*https:\/\/docs\.example\.test\/reset/);
  const auth={authorization:'Bearer '+config.ADMIN_TOKEN};
  assert.equal((await app.inject({method:'GET',url:'/api/settings'})).statusCode,401);
  const similar=await app.inject({method:'GET',url:'/api/tickets/42/similar',headers:auth});
  assert.equal(similar.statusCode,200);
  assert(similar.json().matches.some((m:{id:number})=>m.id===12001));
  const panel=await app.inject({method:'GET',url:'/panel'});
  assert.equal(panel.statusCode,200);
  assert.match(panel.body,/chatwoot-dashboard-app:fetch-info/);
  assert(panel.headers['content-security-policy']?.includes('frame-ancestors '+new URL(config.CHATWOOT_WEB_URL).origin));
  const panelUrl='/api/panel/tickets/42/draft', asAgent={authorization:'Bearer synthetic'};
  assert.equal((await app.inject({method:'GET',url:panelUrl,headers:auth})).statusCode,403);
  assert.match((await app.inject({method:'GET',url:panelUrl,headers:asAgent})).json().reply,/reset/i);
  assert.equal((await app.inject({method:'POST',url:panelUrl,headers:auth,payload:{}})).statusCode,403);
  const regenerate=(payload:object,headers:Record<string,string>=auth)=>app.inject({method:'POST',url:'/api/tickets/42/draft',headers,payload});
  assert.equal((await regenerate({},{})).statusCode,401);
  assert.equal((await regenerate({instruction:'x'.repeat(1001)})).statusCode,400);
  messages.push({id:850,private:true,message_type:1,content:'Agent note to keep',created_at:now,sender:{id:7}});
  refusePost=true;
  assert.equal((await regenerate({})).statusCode,500);
  assert.equal(messages.find(m=>m.id===71)?.content_attributes,undefined);
  refusePost=false;
  const replaced=await regenerate({instruction:'Keep it to one sentence.'});
  assert.equal(replaced.statusCode,200);
  assert.deepEqual(replaced.json(),{status:'posted',removed:1,notRemoved:0,cited:true});
  assert.equal(draftInstruction,'Keep it to one sentence.');
  assert.equal(messages.find(m=>m.id===71)?.content_attributes?.deleted,true);
  assert.equal(messages.find(m=>m.id===850)?.content,'Agent note to keep');
  refuseDelete=true;
  assert.deepEqual((await regenerate({})).json(),{status:'posted',removed:0,notRemoved:1,cited:true});
  assert.equal(draftInstruction,'');
  assert.equal(messages.find(m=>m.id===72)?.content_attributes,undefined);
  refuseDelete=false;
  const inPanel=await app.inject({method:'POST',url:panelUrl,headers:asAgent,payload:{instruction:'Use simple words.'}});
  assert.equal(inPanel.statusCode,200);
  const panelResult=inPanel.json();assert.equal(panelResult.removed,2);assert.match(panelResult.reply,/reset/i);
  assert.equal(draftInstruction,'Use simple words.');
  assert.equal(await workOnce(),false);
  messages[0]!.created_at=now-110*3600;
  messages.push({id:89,private:false,message_type:1,content:'Please send the error code so I can check.',created_at:now-100*3600});
  const scanned=await app.inject({method:'POST',url:'/api/followups',headers:auth});
  assert.equal(scanned.statusCode,200);assert.equal(scanned.json().posted,1);
  assert.match(notes.at(-1)??'',/AI follow-up suggestion/);
  assert.equal((await regenerate({})).statusCode,409);
  const repeat=await app.inject({method:'POST',url:'/api/followups',headers:auth});
  assert.equal(repeat.json().posted,0);assert.equal(notes.length,5);
  const update={chatModel:'gpt-4o-mini',embeddingModel:'text-embedding-3-large'};
  assert.equal((await app.inject({method:'PUT',url:'/api/settings',headers:auth,payload:update})).statusCode,200);
  assert.deepEqual((await app.inject({method:'GET',url:'/api/settings',headers:auth})).json().values,update);
  assert((await db.search(query,db.profile(ai,update.embeddingModel),{cap:1,min:.1,since:0})).some(e=>e.source==='reset'));
  console.log('Smoke passed: Postgres health, seed, scoped cosine search, webhook auth + dedup, cited drafts, one-off instructions, safe replacement and failure handling, panel authorization and regeneration, follow-up cooldown with private-only notes, similar-ticket link, persisted settings and reindex.');
}finally{
  for(const table of ['copilot_settings','copilot_vectors','copilot_chunks','copilot_jobs','copilot_followup_runs'])await db.pool.query('DELETE FROM '+table+' WHERE account=$1',[account]);
  await app.close();await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
}
