# Support Copilot for Chatwoot

**A customer asks a question. The support agent opens the ticket and finds a draft with links to the evidence.** They can check the sources, edit the reply, or ignore it. Support Copilot only writes private Chatwoot notes; it never replies to customers on its own.

[Run the demo](#1-start-the-local-stack) | [Connect an inbox](#2-see-a-draft-in-chatwoot) | [Use the panel](#3-use-the-support-copilot-tab-inside-chatwoot) | [How it works](#how-it-works) | [Tests](#tests-and-evaluation)

## What it does

- **Drafts replies in the inbox.** A new customer message triggers a draft automatically. In the **Support Copilot** tab, agents can load, regenerate, edit, or copy a draft without leaving the conversation. If the system can't find supporting evidence, it asks for clarification instead of offering an unsupported fix.
- **Finds answers in docs and past tickets.** It searches approved public help pages and recent resolved conversations. It only uses resolved tickets from the same inbox. Drafts link to the sources they cite; an authenticated API can also return similar-ticket links on their own.
- **Suggests follow-ups.** By default, every six hours it checks open and pending conversations. It suggests a private follow-up only when the last public message came from an agent, the conversation has been idle for at least 72 hours, the cooldown has passed, and the agent's message appears to need a customer response.
- **Lets you sync knowledge or change models.** The settings page lets you sync on demand and select separate models for writing and search. An embedding-model change builds the new vectors before switching to them.

## 1. Start the local stack

**You need Docker with Compose 2.24+** (Docker Desktop in Linux containers mode on Windows). You don't need Node.js on the host or an OpenAI key to try the demo.

From this repository's root:

~~~bash
docker compose up -d --build
docker compose ps -a
docker compose exec app npm run smoke
~~~

First boot can take a few minutes. `chatwoot-prepare` is a one-time database setup job; `Exited (0)` is expected. The smoke test runs with a simulated Chatwoot API and mock AI. It doesn't require a Chatwoot account and doesn't write to a real inbox.

| Open | What you'll find |
| --- | --- |
| [localhost:3001](http://localhost:3001) | The bundled Chatwoot dashboard |
| [localhost:3000/settings](http://localhost:3000/settings) | Copilot's model settings and **Sync knowledge**. Use your configured `ADMIN_TOKEN`. |
| [localhost:3000/health](http://localhost:3000/health) | App and Copilot database readiness. This doesn't test Chatwoot or OpenAI. |

## 2. See a draft in Chatwoot

Use a **disposable local workspace and test inbox**, not an inbox with real support traffic.

1. At [localhost:3001](http://localhost:3001), create or sign in to your local Chatwoot workspace. In **Settings > Inboxes**, create a [Website inbox](https://app.chatwoot.com/hc/user-guide/articles/1677580558-website-live-chat-settings-explained), use `http://localhost:8080` as the website URL for this demo, and add yourself as an agent. Keep the inbox's **Configuration** tab handy for the widget script.
2. Copy [`.env.example`](.env.example) to `.env`: use `Copy-Item .env.example .env` in PowerShell or `cp .env.example .env` in a POSIX shell. If `.env` already exists, edit it instead. Set these values:

   | Setting | What to put in it |
   | --- | --- |
   | `CHATWOOT_API_TOKEN` | Your local Chatwoot [profile API access token](https://app.chatwoot.com/hc/user-guide/articles/1757445004-how-to-find-your-personal-access-token-in-chatwoot). Use a user token, not an agent-bot token. |
   | `CHATWOOT_ACCOUNT_ID` | The number after `/app/accounts/` in the dashboard URL. |
   | `CHATWOOT_INBOX_IDS` | The test inbox's numeric ID (look in its settings page URL). A blank value allows every inbox in the configured account. |
   | `ADMIN_TOKEN` and `WEBHOOK_SECRET` | Two different random values, each at least 16 characters. Use URL-safe characters for the webhook path. |
   | `OPENAI_MODE` and `CHATWOOT_MOCK_NOTES` | `mock` and `true` for this disposable demo. Mock output is otherwise blocked from posting. |
   | `CHATWOOT_ALLOW_PRIVATE_WEBHOOKS` | `true` only for this local demo. It relaxes Chatwoot's outbound private-network restrictions. Keep it off outside the demo. |
   | `WEBHOOK_REQUIRE_SIGNATURE` | `false` for this isolated local walkthrough. Use signatures for a real deployment. |

3. Apply configuration with `docker compose up -d`. In Chatwoot, go to **Settings > Integrations > Webhooks** and [add a webhook](https://app.chatwoot.com/hc/user-guide/articles/1677693021-how-to-use-webhooks). Select `message_created`, `conversation_created`, and `conversation_status_changed`. Set the destination to:

   ~~~text
   http://app:3000/webhooks/chatwoot/<WEBHOOK_SECRET>
   ~~~

   Replace the placeholder with your actual secret. Chatwoot sends from inside Docker, where `app` is Copilot's hostname. `localhost` would point at the Chatwoot container itself. Keep the URL private.

4. Put the Website inbox's widget script in a simple `demo.html` page, inside the body. Serve it locally rather than opening a `file://` URL. For example, with Docker, run this from the directory containing `demo.html`:

   ~~~bash
   docker run --rm -p 127.0.0.1:8080:80 --mount "type=bind,source=$PWD/demo.html,target=/usr/share/nginx/html/index.html,readonly" nginx:alpine
   ~~~

   Open [localhost:8080](http://localhost:8080) and send a message as a visitor, such as “My password reset link expired. What should I do?” Back in Chatwoot, open that conversation. Look for **AI draft (internal, review before sending)**. Without a synced source, a clarification draft is expected. The demo inbox doesn't see the synthetic evaluation data. Don't commit account-specific widget snippets or test conversations.

### If Chatwoot says "Please enter a valid URL"

First replace the entire placeholder, including the angle brackets. If the local Chatwoot form still rejects the Docker hostname `app`, register it using the [Chatwoot webhook API](https://developers.chatwoot.com/api-reference/webhooks/add-a-webhook). For the bundled Chatwoot only, replace the three placeholders with your local `.env` values and run this in PowerShell. Do not share the filled-in command.

~~~powershell
$account = 'PASTE_CHATWOOT_ACCOUNT_ID'
$token = 'PASTE_CHATWOOT_API_TOKEN'
$secret = 'PASTE_WEBHOOK_SECRET'
$body = @{ webhook = @{
    name = 'Support Copilot'
    url = "http://app:3000/webhooks/chatwoot/$secret"
    subscriptions = @('message_created', 'conversation_created', 'conversation_status_changed')
} } | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "http://localhost:3001/api/v1/accounts/$account/webhooks" -Headers @{ Authorization = "Bearer $token" } -ContentType 'application/json' -Body $body | Select-Object id, name
~~~

An ID means the webhook was saved. Send a new visitor message to test delivery.

## 3. Use the Support Copilot tab inside Chatwoot

1. In **Settings > Integrations > Dashboard apps**, add **Support Copilot** with URL `http://localhost:3000/panel`. Refresh Chatwoot, open the test conversation, and click the **Support Copilot** tab. It picks up the conversation automatically; there is no ticket ID to enter.
2. On first use per browser tab, open your Chatwoot profile menu (bottom left), choose **Profile Settings**, then copy **Access Token** from the bottom of that page. [Find your Chatwoot profile token](https://app.chatwoot.com/hc/user-guide/articles/1757445004-how-to-find-your-personal-access-token-in-chatwoot). Paste it in the panel and click **Connect**. Use your own Chatwoot profile token, not Copilot's admin token, the webhook secret, or the OpenAI key. Copilot checks your access to the conversation. **Forget token** clears the token saved in the browser tab.
3. Click **Load latest draft**, or enter an optional instruction like "Keep it short and ask for the exact error" and click **Generate / regenerate**. Edit the reply in the panel, click **Copy reply**, then paste it into Chatwoot's **Reply** box. If clipboard access is blocked, the panel selects the text for manual copying. Nothing is sent automatically.

**Replace the previous Copilot draft** is on by default. Copilot posts the new private note before removing the previous draft text for the same customer message. Chatwoot may leave a deleted-message placeholder. If posting fails, the old draft stays; if removal fails, Copilot reports it. Human notes and public replies are not replaced.

Use [Copilot settings](http://localhost:3000/settings) for model and knowledge settings. It also has a fallback **Generate or regenerate a draft** form that takes the admin token and a conversation ID. For hosted Chatwoot, serve the panel over HTTPS and match `CHATWOOT_WEB_URL` to the exact dashboard origin. See [Chatwoot Dashboard Apps](https://www.chatwoot.com/hc/user-guide/articles/1677691702-how-to-use-dashboard-apps).

## 4. Try real, source-backed answers

Stay on a test inbox and use synthetic support messages while you evaluate this. In `.env`, set `OPENAI_MODE=openai`, fill in `OPENAI_API_KEY`, and set `CHATWOOT_MOCK_NOTES=false`. Live mode also requires the Chatwoot API token and non-demo admin and webhook secrets. Set `DOC_START_URLS` to a comma-separated list of authorized **public HTTPS** documentation entry points. Apply the configuration with `docker compose up -d`.

Open [settings](http://localhost:3000/settings), enter your admin token, and click **Sync knowledge**. Then send a **new** visitor message about a specific instruction in one of those pages. Check that the draft appears as a private note and that the linked excerpt actually supports the advice. Try an unrelated question next; it should fall back to asking for details if it finds no usable evidence.

**Already using hosted Chatwoot?** Set `CHATWOOT_BASE_URL` to the Chatwoot API origin reachable from Copilot and `CHATWOOT_WEB_URL` to the dashboard origin agents use. Hosted Chatwoot cannot reach `localhost` or the internal Docker name `app`. Use a publicly resolvable HTTPS webhook endpoint while keeping the settings and admin API private. Where Chatwoot provides a signing secret, set `WEBHOOK_REQUIRE_SIGNATURE=true` and use that signing secret as `WEBHOOK_SECRET`; this build uses the same value for the URL path and signature verification. If Chatwoot generates the secret after creation, update the destination URL accordingly. Keep the private-network override off.

## Start, stop, or troubleshoot

| If you want to… | Do this |
| --- | --- |
| Start again or reload `.env` | `docker compose up -d` |
| Rebuild after a code change | `docker compose up -d --build` |
| Stop and keep your data | `docker compose down` (don't add `-v` unless you intend to delete local data) |
| The widget port is already in use | Change the host port only: e.g. use `-p 127.0.0.1:8081:80` and open `http://localhost:8081`. Leave Chatwoot on `3001` and Copilot on `3000`. |
| Can't find the test conversation | Check **Conversations > All** and clear filters. Unassigned tickets don't appear under **Mine**. |
| The Copilot tab is blank or missing | Refresh Chatwoot after adding the Dashboard App. Verify its URL ends in `/panel`, and that Chatwoot is open at the exact origin set in `CHATWOOT_WEB_URL`. |
| Investigate a missing note | `docker compose logs --tail=100 app chatwoot-worker`. Check the webhook URL and events, API token, account/inbox IDs, mock posting flag, and whether the message was sent as a visitor. |
| Investigate a startup failure | `docker compose ps -a` and `docker compose logs --tail=100 chatwoot-prepare app`. Check for occupied ports or database errors. |

Changing a database password in `.env` does not reset the password stored in an already-initialized PostgreSQL volume. Rotate it in the database as well.

## How it works

~~~mermaid
flowchart LR
  A["Customer message in Chatwoot"] --> B["Webhook: Fastify validates the event"]
  B --> C[("Postgres job queue")]
  C --> D["Worker fetches the latest conversation"]
  E["Public docs and resolved tickets"] --> F[("Postgres + pgvector")]
  F --> G["Retrieve relevant evidence"]
  D --> G
  G --> H["OpenAI or deterministic mock"]
  H --> I["Private note in Chatwoot"]
  J["Scheduled follow-up scan"] --> I
  K["Support Copilot tab in Chatwoot"] --> L["Verify agent access"]
  L --> D
~~~

1. **The webhook is the doorbell.** Chatwoot sends an HTTP POST when a customer writes in. Fastify, the Node.js HTTP framework, checks the secret and event, ignores private notes and outgoing messages, and queues work in Postgres. It can acknowledge an accepted event without waiting for AI.
2. **The worker does the slower work.** It reads the current conversation from Chatwoot, so it can skip an outdated event. Jobs are deduplicated and transient failures can retry with backoff. Before adding a draft, the worker checks the conversation again and looks for an existing note marker.
3. **Search comes before writing.** Copilot splits help pages into overlapping chunks and reuses embeddings when the text hasn't changed. An embedding represents text as a vector, a list of numbers. pgvector compares the customer's recent messages with the stored vectors using cosine distance. Copilot looks for up to five doc chunks and three recent resolved tickets, filtered by inbox for ticket evidence.
4. **The model gets evidence, not the entire knowledge base.** The reply and source IDs are validated before posting. An ID check prevents invented source IDs, but it doesn't prove that a cited excerpt supports every claim. The agent still reviews the answer.

### Tech stack and code map

| Layer | What it uses | Where to look |
| --- | --- | --- |
| API and background jobs | Node.js 20, TypeScript, Fastify, Zod, node-cron | [`src/server.ts`](src/server.ts) |
| Chatwoot integration | Application API for conversations and outgoing private notes | [`src/chatwoot.ts`](src/chatwoot.ts) |
| Agent panel | Chatwoot Dashboard App with current conversation context and per-agent access check | [`src/panel.ts`](src/panel.ts) |
| Knowledge ingestion | Cheerio for HTML, js-tiktoken for chunking, content hashes for reuse | [`src/knowledge.ts`](src/knowledge.ts) |
| AI and retrieval | OpenAI embeddings and Responses API, or a deterministic mock; evidence-ranked drafting | [`src/language.ts`](src/language.ts), [`src/drafting.ts`](src/drafting.ts) |
| Storage and orchestration | PostgreSQL 16 with pgvector, Docker Compose; Chatwoot runs with its own Postgres and Redis | [`src/database.ts`](src/database.ts), [`docker-compose.yml`](docker-compose.yml) |
| Follow-ups | Idle/cooldown checks, model classification, private suggestion | [`src/followup.ts`](src/followup.ts) |

### What goes in the database?

**Chatwoot's database** owns the full inbox: users, contacts, conversations, messages, and notes. **Copilot's separate Postgres** holds the knowledge index and the state needed to run the assistant. PostgreSQL handles durable jobs and regular records; pgvector adds similarity search without another database.

| Copilot table | Stores |
| --- | --- |
| `copilot_chunks` | Extracted text from docs or resolved tickets, source IDs, links, timestamps, and content hashes |
| `copilot_vectors` | 1,536-dimensional embeddings keyed by account, model profile, and content hash |
| `copilot_jobs` | Event/message references, queue status, attempts, and retry time |
| `copilot_settings` | The selected chat and embedding models per account |
| `copilot_followup_runs` | Which agent message was checked, when, and the outcome used for cooldown |

Copilot data persists in the `copilot-db` Docker volume. The database is `copilot`, exposed locally on port `5433` in this Compose setup. To inspect it without installing Postgres locally:

~~~bash
docker compose exec postgres psql -U copilot -d copilot
~~~

In `psql`, run `\dt` to list tables, `\d copilot_jobs` to see the queue schema, or `\q` to exit.

## Tests and evaluation

~~~bash
docker compose exec app npm run smoke
docker compose exec app npm run seed
docker compose exec app npm run eval
~~~

The smoke test exercises the job flow, per-agent panel authorization, one-off instructions, and safe replacement of private drafts using a simulated Chatwoot API. The seeded evaluation is isolated from the configured live account and checks whether a known source ranks in the top results for 20 synthetic questions. The mock baseline found the expected source first in **20/20** cases. This is a regression check, not a measure of real answer accuracy. For local code checks with Node.js 20.19+ installed: `npm ci && npm run build && npm test`.

## Before using it with real customers

- Local defaults are for development. Use unique secrets, signed HTTPS webhooks, restricted network and inbox access, backups, and failed-job monitoring. Keep `.env`, tokens, and customer records out of Git.
- Live mode sends support text and retrieved excerpts to OpenAI. Basic redaction can miss sensitive details. Review data retention, access, and provider permissions before connecting any real inbox.
- Public HTML docs and recent resolved tickets are a starting point. Authenticated docs, PDFs, and pages that need JavaScript rendering aren't covered. Old sources can be wrong, and vector-only search can miss exact error codes. Evaluate with approved, anonymized tickets before relying on drafts.
