import { DIM, type Provider } from './domain.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export class OpenAI implements Provider {
  readonly namespace='openai-v1';
  constructor(private readonly key:string){}
  private async request(path:string,body:object) {
    const r=await fetch('https://api.openai.com/v1/'+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(45000),
      headers:{Authorization:'Bearer '+this.key,'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!r.ok) throw new Error('OpenAI '+path+' returned '+r.status);
    return r.json() as Promise<unknown>;
  }
  async embed(text:string, model:string) {
    const result=z.object({data:z.array(z.object({embedding:z.array(z.number()).length(DIM)})).min(1)})
      .parse(await this.request('embeddings',{input:text,model,dimensions:DIM}));
    return result.data[0]!.embedding;
  }
  async generate(instruction:string,input:string,model:string) {
    const result=z.object({output:z.array(z.object({content:z.array(z.object({type:z.string(),text:z.string().optional()})).optional()}))})
      .parse(await this.request('responses',{model,instructions:instruction,input,store:false,max_output_tokens:1200}));
    const text=result.output.flatMap(x=>x.content??[]).filter(c=>c.type==='output_text').map(c=>c.text??'').join('').trim();
    if(!text) throw new Error('Model returned no text');
    return text;
  }
}

export class MockProvider implements Provider {
  readonly namespace='fixture-v1';
  async embed(text:string) {
    const v=Array<number>(DIM).fill(0);
    const words=text.toLowerCase().match(/[a-z0-9]{3,}/g)??['blank'];
    for(const word of words){
      if(/^(the|and|you|for|with|this|that|are|was|how|can|what|where|please|help)$/.test(word))continue;
      const base=word.replace(/(?:ing|ed|s)$/,'');
      const i=createHash('sha256').update(base).digest().readUInt32BE(0)%DIM;
      v[i]=(v[i]??0)+1;
    }
    if(!v.some(Boolean))v[0]=1;
    return v;
  }
  async generate(instruction:string,input:string) {
    if(instruction.startsWith('Classify')) {
      return JSON.stringify({waiting:/please (send|share|confirm|provide|reply)|could you (send|share|confirm)/i.test(input)});
    }
    if(instruction.startsWith('Write an internal follow-up'))return 'Checking in. Could you share the requested details when you have a chance so we can continue?';
    const o=JSON.parse(input) as {sources:{id:string;text:string}[]};
    const first=o.sources[0];
    const suggestion=first?.text.split('\n').at(-1)?.split(/(?<=\.)\s/).slice(0,2).join(' ');
    return JSON.stringify({reply:suggestion?'Thanks for reaching out. '+suggestion:'I need a little more information to verify the right next step. Could you share what you tried and any visible error?',citations:first?[first.id]:[]});
  }
}
