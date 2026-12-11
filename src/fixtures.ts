import { pathToFileURL } from 'node:url';
import { Database } from './database.js';
import { readConfig } from './config.js';
import { MockProvider } from './language.js';
import { chunkText } from './knowledge.js';
import type { Chunk,Provider } from './domain.js';

export const FIXTURE_ACCOUNT=990000001;
export const corpus=[
 ['reset','Reset a password','Use the password reset link on the login screen. Verify the account email address and check spam for the reset link. Each reset token expires after one hour.'],
 ['export','Download an account data export','Open Settings, then Privacy, then Download data export. Data export builds a ZIP archive which contains a CSV and attachments. It can take several minutes.'],
 ['two-factor','Regain two-factor access','Use a saved two-factor recovery code if you lost your authenticator device. If no recovery codes remain, an agent must verify ownership before changing two-factor settings.'],
 ['invoice','Find a subscription invoice','Open Billing and go to invoice history. Select the paid subscription invoice, then download its PDF receipt. Update the billing address before future invoices are issued.'],
 ['webhooks','Troubleshoot webhook retries','A webhook receiving HTTP 429 or 500 is retried with backoff. Configure an endpoint that responds promptly and use a stable event ID for deduplication.'],
 ['integration','Reconnect the calendar integration','If calendar sync shows authorization revoked, disconnect the calendar integration and reconnect it from Account Integrations. Reauthorize calendar read permissions.'],
 ['seats','Manage team seats','Remove an unused team seat or users from the Members page before inviting a teammate. Owners can transfer ownership in the same Members area.'],
 ['refund','Check refund progress','A refund may take up to ten business days to appear on a card. Check the refund status under Billing or ask support for the payment reference.'],
 ['csv','Fix a CSV import','CSV columns must include a header row. Save the CSV as UTF-8; a duplicate record uses email as its unique key. Review the row-errors report.'],
 ['domains','Validate a custom email domain','Add the provided DKIM DNS record to your custom domain. Domain validation can take time while DNS records propagate.']
] as const;
export const questions=[
 ['password reset link expired','reset'],['where is the password reset token','reset'],
 ['download data export zip','export'],['privacy data export archive','export'],
 ['lost two-factor authenticator recovery codes','two-factor'],['two-factor ownership verify device','two-factor'],
 ['download invoice PDF receipt','invoice'],['billing address on subscription invoices','invoice'],
 ['webhook returns HTTP 429 retries','webhooks'],['webhook deduplication event id backoff','webhooks'],
 ['reconnect revoked calendar integration','integration'],['calendar sync permissions reauthorize','integration'],
 ['remove unused team seats','seats'],['transfer ownership members invite teammate','seats'],
 ['refund status card ten business days','refund'],['payment reference for refund progress','refund'],
 ['CSV import UTF-8 header row','csv'],['duplicate CSV key and row errors','csv'],
 ['validate custom domain DKIM','domains'],['custom email domain DNS propagation','domains']
] as const;
export async function seed(db:Database,ai:Provider,model:string) {
  const now=Date.now();
  let documents=0;
  for(const [source,title,body] of corpus){
    const chunks=chunkText(title+'\n'+body).map((text,ordinal):Chunk=>({kind:'doc',source,title,url:'https://docs.example.test/'+source,text,ordinal,updatedAt:now}));
    await db.source('doc',source,chunks,ai,model);documents++;
  }
  const [source,title,body]=corpus[0];
  await db.source('ticket','12001',[{kind:'ticket',source:'12001',title:'Resolved demo ticket — '+title,url:'https://support.example.test/t/12001',ordinal:0,
    text:'Customer could not find the '+source+' email. Agent: '+body,updatedAt:now,inboxId:1,ticketId:12001}],ai,model);
  await db.source('ticket','12002',[{kind:'ticket',source:'12002',title:'Resolved demo CSV ticket',url:'https://support.example.test/t/12002',ordinal:0,
    text:'A CSV import failed because the first row had no header. The agent added the appropriate header and used UTF-8.',updatedAt:now-10000,inboxId:1,ticketId:12002}],ai,model);
  return {documents,tickets:2};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const cfg=readConfig();
  if(cfg.OPENAI_MODE!=='mock')throw new Error('Seed only runs in mock mode; do not mix sample data with a live account');
  const db=new Database(cfg.DATABASE_URL,FIXTURE_ACCOUNT);
  try{await db.ready();const models=await db.models({chatModel:cfg.DEFAULT_CHAT_MODEL,embeddingModel:cfg.DEFAULT_EMBED_MODEL});console.log(await seed(db,new MockProvider(),models.embeddingModel));}
  finally{await db.pool.end();}
}
