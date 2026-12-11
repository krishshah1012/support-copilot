import { Pool, type PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { DIM, type Chunk, type Evidence, type ModelSelection, type Provider } from './domain.js';

export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const vec = (value:number[]) => {
  if (value.length !== DIM || value.some(n => !Number.isFinite(n)) || !value.some(Boolean)) throw new Error('Invalid embedding');
  return '[' + value.join(',') + ']';
};

export class Database {
  readonly pool: Pool;
  constructor(url: string, readonly account: number) { this.pool = new Pool({connectionString:url, max:12}); }
  async ready() {
    await this.pool.query(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE IF NOT EXISTS copilot_settings(
        account integer PRIMARY KEY, chat_model text NOT NULL, embedding_model text NOT NULL);
      CREATE TABLE IF NOT EXISTS copilot_vectors(
        account integer NOT NULL, profile text NOT NULL, digest char(64) NOT NULL, embedding vector(1536) NOT NULL,
        PRIMARY KEY(account,profile,digest));
      CREATE TABLE IF NOT EXISTS copilot_chunks(
        account integer NOT NULL, kind text NOT NULL CHECK(kind IN ('doc','ticket')), source text NOT NULL,
        ordinal integer NOT NULL, title text NOT NULL, url text NOT NULL, body text NOT NULL, digest char(64) NOT NULL,
        updated_ms bigint NOT NULL, inbox integer, ticket integer,
        PRIMARY KEY(account,kind,source,ordinal));
      CREATE INDEX IF NOT EXISTS copilot_recent ON copilot_chunks(account,kind,updated_ms DESC,ticket);
      CREATE TABLE IF NOT EXISTS copilot_jobs(
        account integer NOT NULL, job_key text NOT NULL, ticket integer NOT NULL, event text NOT NULL, event_message integer,
        state text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
        error text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(account,job_key));
      CREATE INDEX IF NOT EXISTS copilot_pending ON copilot_jobs(account,available_at) WHERE state IN ('pending','running');
      CREATE TABLE IF NOT EXISTS copilot_followup_runs(
        account integer NOT NULL, ticket integer NOT NULL, agent_message integer NOT NULL,
        checked_ms bigint NOT NULL, outcome text NOT NULL, PRIMARY KEY(account,ticket,agent_message));
    `);
  }
  async locked<T>(key:string, fn:(conn:PoolClient)=>Promise<T>, nonblocking=false):Promise<T|undefined> {
    const conn = await this.pool.connect();
    let locked=false;
    try {
      const tag=this.account+':'+key;
      if (nonblocking) {
        locked=(await conn.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',[tag])).rows[0]?.ok===true;
        if (!locked) return;
      } else {
        await conn.query('SELECT pg_advisory_lock(hashtextextended($1,0))',[tag]); locked=true;
      }
      try {return await fn(conn);}
      finally {await conn.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[tag]);}
    } finally {conn.release();}
  }
  async models(defaults: ModelSelection): Promise<ModelSelection> {
    const {rows} = await this.pool.query('SELECT chat_model AS "chatModel", embedding_model AS "embeddingModel" FROM copilot_settings WHERE account=$1',[this.account]);
    return rows[0] ?? defaults;
  }
  async setModels(models: ModelSelection) {
    await this.pool.query(`INSERT INTO copilot_settings VALUES($1,$2,$3)
        ON CONFLICT(account) DO UPDATE SET chat_model=EXCLUDED.chat_model,embedding_model=EXCLUDED.embedding_model`,
      [this.account,models.chatModel,models.embeddingModel]);
  }
  profile(provider:Provider,model:string) {return provider.namespace+':'+model;}
  async remember(text: string, provider:Provider, model:string, conn:Pool|PoolClient=this.pool) {
    const profile=this.profile(provider,model), digest=hash(text);
    const exists=await conn.query('SELECT 1 FROM copilot_vectors WHERE account=$1 AND profile=$2 AND digest=$3',[this.account,profile,digest]);
    if (!exists.rowCount) {
      await conn.query('INSERT INTO copilot_vectors VALUES($1,$2,$3,$4::vector) ON CONFLICT DO NOTHING',
        [this.account,profile,digest,vec(await provider.embed(text,model))]);
    }
    return digest;
  }
  async source(kind:Chunk['kind'], source:string, chunks:Chunk[], provider:Provider, model:string) {
    for(const chunk of chunks) if(chunk.kind!==kind || chunk.source!==source) throw new Error('Inconsistent source');
    await this.locked('source:'+kind+':'+source, async conn => {
      const hashes: string[]=[];
      for(const chunk of chunks) hashes.push(await this.remember(chunk.text,provider,model,conn));
      await conn.query('BEGIN');
      try {
        await conn.query('DELETE FROM copilot_chunks WHERE account=$1 AND kind=$2 AND source=$3',[this.account,kind,source]);
        for (const [i,c] of chunks.entries()) await conn.query(
          'INSERT INTO copilot_chunks VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
          [this.account,kind,source,c.ordinal,c.title,c.url,c.text,hashes[i],c.updatedAt,c.inboxId??null,c.ticketId??null]);
        await conn.query('COMMIT');
      } catch(e) {await conn.query('ROLLBACK');throw e;}
    });
  }
  async prepareProfile(provider:Provider, model:string) {
    await this.locked('profile-switch',async conn => this.fillProfile(provider,model,conn));
  }
  async changeModels(provider:Provider, models:ModelSelection) {
    await this.locked('profile-switch',async conn => {
      await this.fillProfile(provider,models.embeddingModel,conn);
      await conn.query(`INSERT INTO copilot_settings VALUES($1,$2,$3)
        ON CONFLICT(account) DO UPDATE SET chat_model=EXCLUDED.chat_model,embedding_model=EXCLUDED.embedding_model`,
        [this.account,models.chatModel,models.embeddingModel]);
    });
  }
  private async fillProfile(provider:Provider,model:string,conn:PoolClient) {
    const {rows}=await conn.query(`SELECT DISTINCT c.body FROM copilot_chunks c LEFT JOIN copilot_vectors v
      ON (v.account,v.digest,v.profile)=(c.account,c.digest,$2) WHERE c.account=$1 AND v.digest IS NULL`,[this.account,this.profile(provider,model)]);
    for(const row of rows) await this.remember(row.body,provider,model,conn);
  }
  async search(query:number[],profile:string,opts:{inbox?:number; exclude?:number; since:number; cap:number; min:number}):Promise<Evidence[]>{
    const {rows}=await this.pool.query(`
      WITH recent AS (
       SELECT ticket,max(updated_ms) AS newest FROM copilot_chunks
       WHERE account=$1 AND kind='ticket' AND inbox=$5 AND ticket<>COALESCE($6,-1) AND updated_ms >= $7
       GROUP BY ticket ORDER BY newest DESC,ticket DESC LIMIT $8
      ), scored AS (
       SELECT c.*, 1-(v.embedding <=> $2::vector) AS score FROM copilot_chunks c JOIN copilot_vectors v
        ON (v.account,v.digest,v.profile)=(c.account,c.digest,$3)
       WHERE c.account=$1 AND (c.kind='doc' OR c.ticket IN (SELECT ticket FROM recent))
      ), dedup AS (
       SELECT *,row_number() OVER(PARTITION BY kind,source ORDER BY score DESC,ordinal ASC) AS source_rank
        FROM scored WHERE score >= $4
      ), top AS (
        SELECT *,row_number() OVER(PARTITION BY kind ORDER BY score DESC,source ASC,ordinal ASC) AS kind_rank
        FROM dedup WHERE kind='doc' OR source_rank=1
      )
      SELECT kind,source,ordinal,title,url,body AS text,updated_ms AS "updatedAt",inbox AS "inboxId",ticket AS "ticketId",score
      FROM top WHERE (kind='doc' AND kind_rank<=5) OR (kind='ticket' AND kind_rank<=3) ORDER BY score DESC,source ASC,ordinal ASC`,
      [this.account,vec(query),profile,opts.min,opts.inbox??null,opts.exclude??null,opts.since,opts.cap]);
    return rows.map(row=>({...row,updatedAt:Number(row.updatedAt)}));
  }
  async enqueue(key:string, ticket:number,event:string,message?:number) {
    const r=await this.pool.query('INSERT INTO copilot_jobs(account,job_key,ticket,event,event_message) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [this.account,key,ticket,event,message??null]);
    return r.rowCount===1;
  }
  async job() {
    const {rows}=await this.pool.query(`
      WITH next AS (SELECT job_key FROM copilot_jobs WHERE account=$1 AND state IN ('pending','running')
        AND available_at<=now() ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE copilot_jobs j SET state='running',attempts=j.attempts+1,available_at=now()+interval '10 minutes' FROM next
        WHERE j.account=$1 AND j.job_key=next.job_key
      RETURNING j.job_key AS key,j.ticket,j.event,j.event_message AS message,j.attempts`,[this.account]);
    return rows[0] as {key:string;ticket:number;event:string;message:number|null;attempts:number}|undefined;
  }
  async finish(key:string,error?:unknown) {
    await this.pool.query(`UPDATE copilot_jobs SET state=CASE WHEN $3::text IS NULL THEN 'done' WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
      available_at=now()+make_interval(secs=>power(3,attempts)::int),error=$3 WHERE account=$1 AND job_key=$2`,
      [this.account,key,error? (error instanceof Error?error.name:'JobError'):null]);
  }
  async followupLast(ticket:number, msg:number) {
    const {rows}=await this.pool.query('SELECT checked_ms FROM copilot_followup_runs WHERE account=$1 AND ticket=$2 AND agent_message=$3',[this.account,ticket,msg]);
    return rows[0] ? Number(rows[0].checked_ms) : undefined;
  }
  async followupSave(ticket:number,msg:number,now:number,outcome:string) {
    await this.pool.query(`INSERT INTO copilot_followup_runs VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(account,ticket,agent_message) DO UPDATE SET checked_ms=EXCLUDED.checked_ms,outcome=EXCLUDED.outcome`,
      [this.account,ticket,msg,now,outcome]);
  }
}
