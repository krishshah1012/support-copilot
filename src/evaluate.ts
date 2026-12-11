import { readConfig } from './config.js';
import { Database } from './database.js';
import { MockProvider } from './language.js';
import { FIXTURE_ACCOUNT,questions,seed } from './fixtures.js';

const cfg=readConfig(), db=new Database(cfg.DATABASE_URL,FIXTURE_ACCOUNT);
const ai=new MockProvider(), model=cfg.DEFAULT_EMBED_MODEL;
try{
  await db.ready();await seed(db,ai,model);
  let top1=0,top3=0;
  for(const [question,expected] of questions){
    const match=(await db.search(await ai.embed(question),db.profile(ai,model),{since:0,cap:20,min:0})).filter(e=>e.kind==='doc').slice(0,3).map(x=>x.source);
    if(match[0]===expected)top1++;
    if(match.includes(expected))top3++;
    console.log((match.includes(expected)?'PASS':'MISS')+' '+question+' -> '+match.join(', ')+' [expected '+expected+']');
  }
  console.log('Synthetic mock retrieval: hit@1 '+top1+'/'+questions.length+'; hit@3 '+top3+'/'+questions.length);
  if(top3<18)process.exitCode=1;
}finally{await db.pool.end();}
