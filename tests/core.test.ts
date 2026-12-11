import { describe,it,expect,vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { chunkText,ticketChunks } from '../src/knowledge.js';
import { hash,Database } from '../src/database.js';
import { fiveGates } from '../src/followup.js';
import { validSignature,withDefaults } from '../src/server.js';
import { MockProvider } from '../src/language.js';
import type { Message,Ticket } from '../src/domain.js';

const now=10_000_000_000, h=3_600_000;
const msg=(changes:Partial<Message>={}):Message=>({id:1,direction:'agent',private:false,text:'Could you send the error?',at:now-73*h,...changes});
const t=(messages:Message[]):Ticket=>({id:42,inboxId:1,status:'open',updatedAt:now,messages});
const hours={idle:72,cooldown:72};

describe('token chunks and history',()=>{
  it('creates 400-token windows with 200-token overlap',()=>{
    const chunks=chunkText(Array(801).fill('cat').join(' '));
    expect(chunks.map(c=>c.split(' ').length)).toEqual([400,400,400,201]);
    const distinct=chunkText('a b c d e f g h i j',5,2);
    expect(distinct[0]?.split(' ').slice(-2)).toEqual(distinct[1]?.split(' ').slice(0,2));
  });
  it('rejects an invalid overlap; ignores empty text',()=>{
    expect(()=>chunkText('abc',5,5)).toThrow();expect(chunkText('  ')).toEqual([]);
  });
  it('indexes resolved tickets only, excluding internal comments',()=>{
    const ticket=t([msg({direction:'customer'}),msg({id:2}),msg({private:true,text:'internal data'})]);
    expect(ticketChunks(ticket,'https://example.test')).toEqual([]);
    const chunks=ticketChunks({...ticket,status:'resolved'},'https://example.test');
    expect(chunks[0]?.text).toContain('agent:');expect(chunks[0]?.text).not.toContain('internal data');
  });
});
it('only embeds absent content hashes for each provider/model',async()=>{
  const db=new Database('postgresql://localhost/copilot',1), ai=new MockProvider(), embed=vi.spyOn(ai,'embed');
  const rows=new Set<string>();
  const query=vi.fn(async(sql:string,args:unknown[])=>{
    const k=args.slice(0,3).join(':');
    if(sql.startsWith('SELECT'))return {rowCount:rows.has(k)?1:0};
    rows.add(k);return {rowCount:1};
  });
  const conn={query} as unknown as typeof db.pool;
  expect(await db.remember('same',ai,'model-a',conn)).toEqual(hash('same'));
  await db.remember('same',ai,'model-a',conn);
  await db.remember('changed',ai,'model-a',conn);
  await db.remember('same',ai,'model-b',conn);
  expect(embed).toHaveBeenCalledTimes(3);
  await db.pool.end();
});
it('mock cosine favors related queries',async()=>{
  const ai=new MockProvider(), a=await ai.embed('reset expired password');
  const cosine=(x:number[],y:number[])=>x.reduce((s,v,i)=>s+v*(y[i]??0),0)/Math.sqrt(x.reduce((s,v)=>s+v*v,0)*y.reduce((s,v)=>s+v*v,0));
  expect(cosine(a,await ai.embed('password expired reset link'))).toBeGreaterThan(cosine(a,await ai.embed('download invoice PDF')));
});
it('uses persisted settings when present and env defaults otherwise',async()=>{
  const defaults={chatModel:'first',embeddingModel:'small'}, values={chatModel:'second',embeddingModel:'large'};
  const db=new Database('postgresql://localhost/copilot',1);
  const query=vi.spyOn(db.pool,'query');
  query.mockResolvedValueOnce({rows:[]} as never).mockResolvedValueOnce({rows:[values]} as never);
  expect(await db.models(defaults)).toEqual(defaults);
  expect(await db.models(defaults)).toEqual(values);
  await db.pool.end();
});
it('validates exact raw signed webhook bytes and current timestamp',()=>{
  const ts=String(Math.floor(Date.now()/1000)), body=Buffer.from('{"event":"message_created"}'), secret='synthetic-secret';
  const sig='sha256='+createHmac('sha256',secret).update(ts+'.').update(body).digest('hex');
  expect(validSignature(ts,sig,body,secret)).toBe(true);
  expect(validSignature(ts,sig,Buffer.from(' {} '),secret)).toBe(false);
  expect(validSignature(ts,sig,body,secret,Date.now()+900000)).toBe(false);
});
describe('five follow-up gates',()=>{
  const check=(ms:Message[], previous?:number, waiting=true)=>fiveGates(t(ms),now,hours,async()=>previous,async()=>waiting);
  it('1 ignores private/internal and empty messages',async()=>expect((await check([msg({private:true}),msg({text:'  '})])).gate).toBe('no-public-message'));
  it('2 declines when the customer replied most recently',async()=>expect((await check([msg(),msg({id:2,at:now-10*h,direction:'customer'})])).gate).toBe('customer-last'));
  it('3 waits for inactivity; exact cutoff is eligible',async()=>{
    expect((await check([msg({at:now-71*h})])).gate).toBe('not-stale');
    expect((await check([msg({at:now-72*h})])).gate).toBe('eligible');
  });
  it('4 skips cooldown only for the same agent message',async()=>{
    const last=vi.fn(async(id:number)=>id===1?now-10*h:undefined);
    expect((await fiveGates(t([msg()]),now,hours,last,async()=>true)).gate).toBe('cooldown');
    expect((await fiveGates(t([msg({id:2})]),now,hours,last,async()=>true)).gate).toBe('eligible');
  });
  it('5 requires a customer response and permits deliberate retry on provider failure',async()=>{
    expect((await check([msg()],undefined,false)).gate).toBe('not-waiting');
    expect((await check([msg(),msg({id:2,at:now,private:true})])).gate).toBe('eligible');
    await expect(fiveGates(t([msg()]),now,hours,async()=>undefined,async()=>{throw Error('temporary');})).rejects.toThrow('temporary');
  });
});
