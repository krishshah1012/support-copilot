import 'dotenv/config';
import { z } from 'zod';

const num = (value: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(value);
const urls = z.string().default('').transform(v => v.split(',').map(s => s.trim()).filter(Boolean)).pipe(z.array(z.url()));
export const configSchema = z.object({
  PORT: num(3000, 1, 65535), DATABASE_URL: z.string().min(1).default('postgresql://copilot:copilot-local-only@localhost:5433/copilot'),
  OPENAI_MODE: z.enum(['mock', 'openai']).default('mock'), OPENAI_API_KEY: z.string().default(''),
  DEFAULT_CHAT_MODEL: z.string().min(1).default('gpt-4.1-mini'), DEFAULT_EMBED_MODEL: z.enum(['text-embedding-3-small','text-embedding-3-large']).default('text-embedding-3-small'),
  CHATWOOT_BASE_URL: z.url().default('http://localhost:3001'), CHATWOOT_WEB_URL: z.url().default('http://localhost:3001'),
  CHATWOOT_MOCK_NOTES: z.enum(['true','false']).default('false'), CHATWOOT_API_TOKEN: z.string().default(''), CHATWOOT_ACCOUNT_ID: num(1, 1, 2147483647),
  CHATWOOT_INBOX_IDS: z.string().default('').transform(v => v.split(',').map(s => s.trim()).filter(Boolean).map(Number)).pipe(z.array(z.number().int().positive())),
  WEBHOOK_SECRET: z.string().min(16).default('local-demo-webhook-change-me'),
  WEBHOOK_REQUIRE_SIGNATURE: z.enum(['true','false']).default('false').transform(v => v === 'true'),
  ADMIN_TOKEN: z.string().min(16).default('local-demo-admin-change-me'),
  FOLLOWUP_CRON: z.string().default('0 */6 * * *'), SYNC_CRON: z.string().default('17 2 * * *'),
  FOLLOWUP_IDLE_HOURS: num(72, 1, 8760), FOLLOWUP_COOLDOWN_HOURS: num(72, 1, 8760),
  SYNC_TICKET_CAP: num(200, 1, 5000), TICKET_RECENCY_DAYS: num(180, 1, 3650), TICKET_RETRIEVAL_CAP: num(200, 1, 10000),
  MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(.15),
  DOC_START_URLS: urls, DOC_MAX_PAGES: num(40, 1, 500)
}).superRefine((v, ctx) => {
  if (v.OPENAI_MODE === 'openai' && (!v.OPENAI_API_KEY || !v.CHATWOOT_API_TOKEN || /local-demo/.test(v.ADMIN_TOKEN + v.WEBHOOK_SECRET))) {
    ctx.addIssue({code:'custom',message:'Live mode requires API tokens and non-demo admin/webhook secrets'});
  }
});
export type Config = z.output<typeof configSchema>;
export const readConfig = () => configSchema.parse(process.env);
