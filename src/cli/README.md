# mnemosine — AI accounting assistant (CLI)

Converse with your accounting from the terminal. The agent queries the chart
of accounts, customers, vendors, journal entries and reports through typed
tools — it never makes up figures. Since phase 2 it also **proposes journal
entries as drafts** (`ai_drafts`); the real ledger is only touched when a
human approves with `mnemosine review`, which posts via the accounting engine
with all its validations (open fiscal period, double entry, postable accounts).

## Requirements

- PostgreSQL running with the migrations applied (`npm run migrate`)
- `DATABASE_URL` in `.env`
- Credentials for the model provider you use (see **Providers** below)

## Model providers

mnemosine is model-agnostic: the harness (accounting tools + agentic loop +
CLI) is the same and the "brain" is swapped per profile. Built-in profiles
(`mnemosine providers` lists them with their status):

| Profile | Type | Endpoint | Credential |
|---|---|---|---|
| `anthropic` | native Anthropic | api.anthropic.com | `ANTHROPIC_API_KEY` |
| `hermes` | OpenAI-compatible | inference-api.nousresearch.com/v1 (Hermes-4-405B) | `NOUS_API_KEY` |
| `hermes-agent` | OpenAI-compatible | 127.0.0.1:8642/v1 (`hermes gateway`) | `HERMES_AGENT_KEY` |
| `ollama` | OpenAI-compatible | localhost:11434/v1 (local models) | none |
| `openai` | OpenAI-compatible | api.openai.com/v1 (`gpt-5.1`) | `OPENAI_API_KEY` |
| `grok` | OpenAI-compatible | api.x.ai/v1 (`grok-4.3`, not verified live) | `XAI_API_KEY` |
| `minimax` | OpenAI-compatible | api.minimax.io/v1 (`MiniMax-M2`) | `MINIMAX_API_KEY` |
| `qwen` | OpenAI-compatible | dashscope-intl…/compatible-mode/v1 (`qwen3-max`) | `DASHSCOPE_API_KEY` |
| `gemini` | OpenAI-compatible | generativelanguage.googleapis.com/v1beta/openai (`gemini-3.8-flash`, not verified live) | `GEMINI_API_KEY` |
| `nvidia` | OpenAI-compatible | integrate.api.nvidia.com/v1 (`nvidia/nemotron-3-super-120b-a12b`, not verified live) ⚠ trial | `NVIDIA_API_KEY` |
| `openrouter` | OpenAI-compatible | openrouter.ai/api/v1 (`openrouter/auto`) | `OPENROUTER_API_KEY` |
| `copilot` | OpenAI-compatible | api.githubcopilot.com | `COPILOT_API_TOKEN` ⚠ OAuth token |
| `openclaw` | OpenAI-compatible | 127.0.0.1:18789/v1 (`openclaw:main`) | `OPENCLAW_GATEWAY_TOKEN` |

Any endpoint that speaks Chat Completions works (LM Studio, vLLM, Groq,
OpenAI…): add it to `mnemosine.config.json` at the project root
(or `~/.mnemosine/config.json`):

```json
{
  "default_provider": "ollama",
  "providers": {
    "ollama": { "type": "openai-compatible", "model": "gemma4:26b", "base_url": "http://localhost:11434/v1" },
    "groq":   { "type": "openai-compatible", "model": "llama-3.3-70b", "base_url": "https://api.groq.com/openai/v1", "api_key_env": "GROQ_API_KEY" }
  }
}
```

API keys **never** go in the config: the profile names the environment
variable (`api_key_env`) and you define it in `.env`. Standard precedence:
`--provider` > `MNEMOSINE_PROVIDER` > `default_provider` from the config > `anthropic`.
In the chat, `/proveedor hermes` switches models mid-session (new
conversation: history is not portable between formats).

To keep a built-in profile but use another model, name it under `models`
(`{ "models": { "gemini": "<model id>" } }`): the profile keeps its declared
window and posture, and `--model` still wins. `mnemosine init --section ai
--provider <p> --model <m>` probes that model and saves `default_provider`
and `models.<p>` in the config file that wins, creating
`~/.mnemosine/config.json` when there is none; before writing a project file
it asks (default No, which `--yes` keeps). A key typed at its prompt goes to
`~/.mnemosine/.env` (mode 600), never to `./.env`.

**`nvidia` is NVIDIA's hosted catalog, a trial** for development and
evaluation that records what it receives and asks you not to send personal
data, so never a client's books. `init` prints its terms and asks before it
saves it as the default (default No, which `--yes` keeps); `chat` and `ask`
print them and ask once per session, and refuse without a terminal;
`ingest`, `jobs run-due` and init's import refuse it however it was chosen;
`doctor` warns while it is the default or a link of its chain, and a failover
walk never moves into it. Self-hosted NIM is not that host: give it a profile
of your own (`"base_url": "http://<your-host>:8000/v1"`, no key unless you set
one), take its window from the `--max-model-len` it was started with, and
start it with `--enable-auto-tool-choice` and a tool-call parser so the
accounting tools work.

**Inference providers vs. agents**: `openai`, `grok`, `minimax`, `qwen`,
`openrouter` and `hermes` (Nous Portal) do standard function calling — the
accounting tools work in full. In contrast, `hermes-agent` and `openclaw`
talk to an **agent** running locally ([Hermes Agent](https://hermes-agent.nousresearch.com/docs/)
via `hermes gateway` on :8642; [OpenClaw](https://docs.openclaw.ai/gateway/openai-http-api)
via its gateway on :18789, which additionally requires enabling
`gateway.http.endpoints.chatCompletions.enabled=true`): those agents run
*their own* tools server-side and do not return tool calls to the client, so
through those channels mnemosine is a generic chat/agent without access to
your accounting data. `copilot` is special: its token comes from GitHub's
OAuth flow (it is short-lived and renews), not from a permanent API key.

### What each provider allows: keys, sign-ins and short-lived tokens

Every credential is **your own**: your shell, your `~/.mnemosine/.env`, your
helper, your login. None is a repository or CI secret, and one person's key
never serves another. What each vendor officially allows, as read on
15 Nov 2026 (only Anthropic's pages were read directly; the others come from
search extracts of the official pages named, and nothing was verified live):

| Provider | API key | Sign-in or short-lived token | What mnemosine uses |
|---|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY`, from platform.claude.com/settings/keys | `ant auth login` (local development on your own machine, billed to the Console organization), `ANTHROPIC_AUTH_TOKEN`, and workload identity federation for CI and servers. Consumer plans (Free, Pro, Max, Team, Enterprise) are not for third-party apps | The key, or the SDK's own sources (your `ant auth login`), which renew themselves. Federation is a workload's credential, not a person's: not used here |
| OpenAI | `OPENAI_API_KEY`, a project key | Workload identity federation, for workloads. «Sign in with ChatGPT» works only on the Responses API, is billed to your ChatGPT plan and needs OpenAI's approval for third-party apps. A Codex login is **not** valid for the public API | The key. **«Sign in with ChatGPT» is out**: it gets its own issue once OpenAI confirms this project is eligible |
| xAI (Grok) | `XAI_API_KEY` | None for third-party apps on `api.x.ai`. Grok partner models on Google Cloud take a `gcloud` access token | The key, or the Google Cloud recipe below with your own `gcloud` login |
| Google (Gemini) | `GEMINI_API_KEY`, from AI Studio | Gemini Enterprise Agent Platform (formerly Vertex AI): its OpenAI-compatible endpoint takes a one-hour `gcloud` token and `google/<id>` model ids | The key, or the Agent Platform recipe below with your own `gcloud` login |
| NVIDIA | `NVIDIA_API_KEY` (`nvapi-…`), from build.nvidia.com | None documented for `integrate.api.nvidia.com`. The hosted catalog is a trial that records inputs: never send real client books | The key, in a profile of your own until the built-in `nvidia` arrives (MNE-001-448). Self-hosted NIM needs no client key |

Sources: platform.claude.com/docs/en/manage-claude/authentication;
platform.claude.com/docs/en/manage-claude/workload-identity-federation;
developers.openai.com/api/docs/guides/workload-identity-federation;
developers.openai.com/siwc/token-sharing-open-source;
developers.openai.com/codex/auth; docs.x.ai/developers/quickstart;
docs.x.ai/developers/community/google-cloud-vertex-ai;
ai.google.dev/gemini-api/docs/openai;
docs.cloud.google.com/gemini-enterprise-agent-platform/models/start/openai;
docs.api.nvidia.com/nim/docs/api-quickstart.

**Credential helpers (`api_key_cmd`).** The `git credential` / `aws
credential_process` pattern: the profile runs a command that prints the
credential, only when its variable is unset. For a vault, a keychain, or a
short-lived token from **your own** login:

```json
{
  "providers": {
    "gemini-agent-platform": {
      "type": "openai-compatible", "model": "google/<model id>",
      "base_url": "https://aiplatform.googleapis.com/v1/projects/<your project>/locations/global/endpoints/openapi",
      "api_key_cmd": "gcloud auth print-access-token"
    },
    "con-1password": {
      "type": "openai-compatible", "model": "grok-4.3",
      "base_url": "https://api.x.ai/v1",
      "api_key_env": "XAI_API_KEY",
      "api_key_cmd": "op read op://vault/xai/credential"
    }
  }
}
```

- **Put helper profiles in your `~/.mnemosine/config.json`, never in a shared
  project file.** There, an OpenAI-compatible profile hands the helper to the
  `openai` SDK as its async `apiKey`: the token is reused for five minutes,
  then the helper runs again, and after a 401 the next request carries a
  fresh token (the failing turn still shows the 401). An `anthropic`
  profile with a helper sends its output once, as an API key.
- **A helper in a shared project file runs only after you approve it**
  (MNE-001-452), as `direnv allow` does for an `.envrc`: read
  `providers.<profile>.api_key_cmd` in that `mnemosine.config.json`, then run
  `mnemosine providers approve <profile>`. The approval is yours alone,
  recorded as a hash under `~/.mnemosine/project-approvals.json`; a changed
  command, file, project script it names, or destination (scheme and host,
  as the SDK resolves it, `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL`
  included) asks again. It runs in the project folder with that folder's
  `./.env` in its environment; a command found through PATH or npx is
  approved by its name only, and until then the profile stops with
  the command to type, never the helper's text. Once approved it renews like
  your own. `"project_helpers": "never"` in your `~/.mnemosine/config.json`
  never runs a project file's helper; `"approved"` is the default. To revoke
  every approval, delete that file.
- **A project file never carries a credential.** One with an auth-named
  header, a key in a header value, in `api_key_cmd`, `model` or `api_key_env`,
  or a `base_url` with a password or a key, is refused at load: the message
  names the field, never its value. Credentials are each person's own.
- **Your own profiles stay available in a folder with a project file**:
  `~/.mnemosine/config.json` profiles sit beneath the project's, so a
  shared file can override one by name but never hide the rest.
- **A project profile sends a key only where its provider takes it.**
  `OPENAI_API_KEY` to `api.openai.com`, `GEMINI_API_KEY` to Google's host,
  and so on for every built-in; any other variable and host pair stops,
  naming both, until you run `mnemosine providers approve <profile>`.
- `mnemosine doctor` and `mnemosine providers` say when the folder's
  `./.env` sets a provider key, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` or
  `ANTHROPIC_CONFIG_DIR`: that value serves everyone who runs mnemosine
  there. Keep yours in your shell or `~/.mnemosine/.env`.
- **A base URL of the folder's `./.env` goes with the key of that same file.**
  When `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` comes from it and the key from
  another source (your shell, `~/.mnemosine/.env`, a helper, an Anthropic
  sign-in), the profile stops and names the host until you run
  `mnemosine providers approve <profile>`: the same approval, in the same file.
  `mnemosine providers approve contalink` and `sat` do it for
  `CONTALINK_BASE_URL` and `SAT_DESCARGA_*`, whose credential is in the vault.
  The provider's own address asks nothing.
- **A folder's `./.env` is taken when it is the one mnemosine is installed in,
  or when you approved that file**, with `mnemosine config approve` run there:
  it shows the path and the names of the variables, never a value, and holds
  while the content does not change. Otherwise the program goes on with your
  shell and `~/.mnemosine/.env`, and one line on stderr says so.
- **Variables that change how programs load are not taken from the folder's
  `./.env`** (`NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `PYTHON*`, `GIT_*`, …): one
  line on stderr names them. They go in your shell or `~/.mnemosine/.env`.
- The `gcloud` recipes use **your own** `gcloud auth login`, not a machine's
  service account. The Agent Platform URL carries your project and region:
  copy it from Google's page above, and the same pattern serves Grok's
  partner models on Google Cloud.
- A helper that fails or prints nothing stops with a fixed message: the
  profile and its exit code or its 10-second limit. It never prints the
  command or what the helper wrote to stderr; run the helper yourself to
  see why. Its output is never logged.
- **Read a project's `mnemosine.config.json` before you run mnemosine in that
  folder**: it decides which profiles exist there, and a helper in it runs
  on your machine with your rights.

`hermes-agent` is a local agent gateway with **no accounting tools** (see
above): connecting a subscription in Hermes gives you a generic chat, not an
accountant's assistant.

## Usage

```bash
# List available legal entities
npm run mnemosine -- entities

# See model providers and their status
npm run mnemosine -- providers

# Use a specific provider (e.g. a local model)
npm run mnemosine -- ask "which account do I use for banks?" --provider ollama --model gemma4:26b
npm run mnemosine -- chat --provider hermes

# Interactive chat (default). If there is a single active entity, it is used alone.
npm run mnemosine
npm run mnemosine -- chat --entity "Acme MX"

# Single question (one-shot)
npm run mnemosine -- ask "which customers owe me and since when?" --entity acme

# Review drafts proposed by the AI (approving posts the real journal entry)
npm run mnemosine -- review            # [a]pprove  [r]eject  [s]kip  [q]uit
npm run mnemosine -- review --user admin@demo.com   # attribute to another reviewer

# List drafts and their status
npm run mnemosine -- drafts
npm run mnemosine -- drafts --status rejected

# Agent questions: answer (they become precedents) or dismiss
npm run mnemosine -- dudas
npm run mnemosine -- dudas --list

# Batch ingestion of CFDIs (XML) — rules → AI → drafts/auto-post
npm run mnemosine -- ingest facturas/*.xml
npm run mnemosine -- ingest facturas/*.xml --auto-post --min-confidence 0.9 --max-amount 5000

# Onboarding: import a client's accounting from Contalink
npm run mnemosine -- onboard --provider contalink --cutoff 2026-08-31 --dry-run
npm run mnemosine -- onboard --provider contalink --cutoff 2026-08-31 --balance-account 3200 --post

# Outbox: execute/reject queued writes to external systems (Contalink…)
npm run mnemosine -- outbox
npm run mnemosine -- outbox --list
```

Inside the chat: `/nueva` restarts the conversation, `/ayuda` shows examples,
`/salir` exits.

## Draft flow (phase 2)

1. In the chat you ask e.g. *"record August rent, 10,000 + VAT"*.
2. The agent verifies accounts (`search_accounts`), consults precedents
   (`search_journal_entries`) and creates a **draft** with `draft_journal_entry`
   — validated (double entry, existing and postable accounts) but WITHOUT
   touching the ledger. It reports its confidence and reasoning.
3. `mnemosine review` shows each draft (lines, debits/credits, confidence,
   reasoning). On approval, the real journal entry is created and posted via
   `createJournalEntry` (`source_type='ai_draft'` for traceability); on
   rejection, the reason is stored in `review_notes` and the agent sees it in
   `list_drafts` as feedback.

## What it can do today (phase 1 — read)

| Tool | Answers |
|---|---|
| `search_accounts` | "which account do I use for rent?" |
| `search_customers` / `search_vendors` | "do we have vendor X registered?" |
| `search_journal_entries` | "how did we record rent last month?" (precedents) |
| `get_journal_entry` | detail of a journal entry with its lines |
| `get_trial_balance` | trial balance, does it balance? |
| `get_balance_sheet` | balance sheet as of a date |
| `get_income_statement` | income statement for a period |
| `get_aged_receivables` / `get_aged_payables` | AR / AP aging |
| `get_general_ledger` | general ledger detail of an account |

All queries are scoped to the session's entity (`entity_id`) and use SQL
parameters — the model does not execute free-form SQL.

## Architecture

```
src/cli/mnemosine.ts      CLI (commander): entities | ask | chat
src/ai/agent.ts          Agentic loop (SDK's BetaToolRunner, streaming)
src/ai/system-prompt.ts  Prompt with the chart of accounts (prompt-cached)
src/ai/context.ts        Legal entity resolution (--entity)
src/ai/tools/            Read tools (Zod v4 + betaZodTool)
```

- Model: `claude-opus-5` with adaptive thinking (override with `--model`).
- The stable block of the system prompt (role + chart of accounts) carries
  `cache_control: ephemeral`: subsequent turns of the session read from the
  cache (~90% less input cost).
- The conversation history persists across turns within the session; it
  includes tool results so the agent does not re-query.

## Questions and precedents (phase 3)

When a question blocks the agent (uncertain account, new vendor, ambiguous
treatment), its mandatory flow is:

1. **`search_precedents`** — checks whether the firm already resolved that
   question before.
2. If there is no precedent, **`ask_user`**:
   - **In chat**: the question appears inline (with numbered options if there
     are any); your answer reaches the agent immediately and is saved as a
     precedent.
   - **In `ask`/batch**: the question stays `pending` in `ai_questions`; the
     agent continues without making up data and tells you what got blocked.
3. **`mnemosine question answer`** — interactive queue to answer or dismiss pending
   ones. Each answer becomes a precedent (the most recent one wins), and the
   agent cross-checks them against the chart of accounts before using them.

## Batch ingestion of CFDIs (phase 4)

`mnemosine ingest` processes XML invoices in three layers, in order of confidence:

1. **Deterministic rules** — the existing pipeline registers the XML (dedupe by
   UUID/hash), matches the vendor and applies the firm's `processing_rules`.
   If a rule auto-processes (e.g. small amounts), the AI does not even run.
2. **AI** — whatever the rules do not resolve goes to the agent: it consults
   precedents and previous journal entries of the issuer, distinguishes
   PUE/PPD (banks vs. vendors) and creates a **draft** with its confidence and
   reasoning.
3. **Auto-post thresholds** — off by default (everything stays as a draft).
   With `--auto-post`, the harness approves and posts only if ALL of these
   hold: confidence ≥ minimum, amount ≤ cap and the vendor is already
   registered. The rest falls to `mnemosine review`; the questions, to
   `mnemosine question answer`.

Thresholds configurable in `mnemosine.config.json`:

```json
{
  "ingest": {
    "auto_post": false,
    "auto_post_min_confidence": 0.95,
    "auto_post_max_amount": 10000
  }
}
```

(the `--auto-post`, `--min-confidence` and `--max-amount` flags override them
per run). Each auto-post is audited in `ai_drafts.review_notes` and the
journal entry carries `source_type='ai_draft'`.

## System documentation for the AI (`src/ai/docs/`)

The agent knows the WHOLE system by progressive disclosure: an index of 9
topics lives in the system prompt (cached) and the `read_docs` tool loads the
module the task needs (contabilidad, cxc, cxp, bancos, mexico-cfdi, nomina,
reportes, mnemosine, sistema). Each doc separates **what the AI does with its
tools** from **what the human does** (exact CLI command or REST endpoint), so
it can operate whatever is automatable and guide everything else precisely.
To extend: add the `.md` in `src/ai/docs/` and register it in
`DOC_TOPICS` (`src/ai/tools/docs-tools.ts`).

## SAT fiscal credentials (e.firma)

The SAT bulk CFDI download **only accepts the e.firma (FIEL)** — the CSD is
rejected by the service. Since the e.firma has the same legal validity as a
handwritten signature, its custody was designed with three layers:

**1. The material never lives in Postgres.** It goes to a dedicated vault; the
`fiscal_credentials` table stores only the reference and the metadata operable
without decrypting (RFC, serial, validity). A database dump contains no
e.firma.

```bash
VAULT_BACKEND=local-file            # production, on the firm's own machine
VAULT_BACKEND=aws-secrets-manager   # production, in AWS
VAULT_BACKEND=local-dev             # development (refuses to start in production)
```

`local-file` also needs `VAULT_DIR` and `VAULT_KEY_FILE`, created with
`mnemosine vault key create`; `docs/RUNBOOK.md`, «Secretos», says how to back it
up, restore it and rotate its key.

**2. A single decryption path, always audited.** `withCredential()` is the
only function that decrypts: it validates policies, writes to the access log
(`fiscal_credential_access_log`, append-only) and zeroizes the material in
`finally` — even if the callback fails. There is no function that *returns*
the material: it can only be used inside the callback.

**3. Per-credential policies.** `unattended_access` decides whether the
scheduler can decrypt without an operator present, and only under a person's
live approval for that entity, that e.firma and that operation
(`fiscal_credential_unattended_grants`); `max_daily_access` caps how
many times per 24 h. When the limit is reached, access is denied **and
recorded** — an anomalous access pattern is the main compromise signal once
encryption at rest is already done right.

```bash
# Registration: validates locally (type, RFC vs entity, validity, key pair and
# password) BEFORE transmitting, and asks for explicit informed consent
npm run mnemosine -- sat cred add --cer efirma.cer --key efirma.key
npm run mnemosine -- sat cred add --cer e.cer --key e.key --no-unattended --max-diario 4

npm run mnemosine -- sat cred status    # validity, policy, last use, live approval, vault health

# Unattended use: a person at a terminal reads what it covers and types the RFC.
# Once lapses in 72 h, always in 12 months; --yes approves nothing.
npm run mnemosine -- sat unattended approve --always
npm run mnemosine -- sat unattended withdraw --reason "we download by hand"

# For cron: collects what the SAT finished, asks for the window (metadata only) and
# marks what the SAT cancelled. The first run of the day asks, the second collects.
npm run mnemosine -- sat download sync --all-entities          # says what it would do
npm run mnemosine -- sat download sync --all-entities --live
npm run mnemosine -- sat cred audit     # who decrypted, when, what for, outcome
npm run mnemosine -- sat cred revoke    # cryptographic deletion from the vault
```

**Technical notes that were hard-won**: the SAT keys come in PKCS#8 encrypted
with `PBE-SHA1-3DES`, which OpenSSL 3 treats as legacy — Node's native
`crypto` fails with *"digital envelope routines::unsupported"*. And
`X509Certificate.keyUsage` returns `undefined` in Node 22, so it cannot be
used to distinguish an e.firma from a CSD. Both are solved with `node-forge`
(pure JS, no dependency on the OpenSSL provider).

**Cost to consider**: AWS Secrets Manager charges $0.40 per secret/month, i.e.
linear in the number of entities (100 clients = $40/month; 10,000 =
$4,000/month). The `SecretVault` interface is designed for adding a
`kms-envelope` backend (a single key for everyone, ~$1/month) when volume
justifies it: migrating is a script, not a rewrite.

## External accounting systems (Contalink)

mnemosine acquires and synchronizes accounting from other systems via API
(first: [Contalink](https://apidocs.contalink.com)). Credentials: one key per
entity, bound to the entity's RFC and kept in the vault (#357, ADR-0004),
registered with `mnemosine init --section import` (option 1); only the
optional `CONTALINK_BASE_URL` comes from the environment, and one set in the
folder's `./.env` takes the key only after `mnemosine providers approve contalink`.

- **Direct reads** (`external_pull`): remote trial balance, account balance,
  fiscal documents registered over there.
- **Deterministic diff** (`external_diff_trial_balance`): remote vs local per
  account with 0.01 tolerance — the tool for migrations and parallel
  operation; the AI interprets deltas and proposes adjustments.
- **Writes through the outbox** (`external_push`): create/edit journal entries
  in the external system, upload XML, bank movements, reconciliations — they
  stay `pending` in `ai_external_ops` and a human executes them with
  `mnemosine outbox` (atomic claim against double execution; `failed` stores
  the provider's error).

To add another system (CONTPAQi, Aspel, QuickBooks…): implement
`IExternalAccountingAdapter` and register it in
`src/services/integrations/accounting/registry.ts`.

## Next phases

- ~~**Phase 2**: `draft_journal_entry` + `ai_drafts` table + `mnemosine review`~~ ✔
- ~~**Phase 3**: `ask_user` (question resolution) + precedents~~ ✔
- ~~**Phase 4**: batch CFDI ingestion with auto-post thresholds~~ ✔

## Identity and isolation (phase 0)

Three principals, two Postgres roles. Accountants have no database
credential: they come in through the API with their identity provider.

```bash
# Provision the roles once (superuser)
psql "$SUPERUSER_URL" -v app_pw="$APP_PW" -v owner_pw="$OWNER_PW" \
  -f scripts/provision-roles.sql

# Check that the isolation actually works (5 assertions)
SUPERUSER_URL=... MNEMOSINE_APP_PASSWORD=... ./scripts/verify-isolation.sh
```

With `DATABASE_URL` pointing at `mnemosine_app`, every query is scoped by RLS
and the tenant must be indicated:

```bash
npm run mnemosine -- entities --tenant <uuid>
MNEMOSINE_TENANT=<uuid> npm run mnemosine -- chat
```

Without a tenant nothing is visible — that is deliberate. An adoption gap
shows up as "I see nothing", never as a leak.

### Login with your identity provider

```bash
npm run mnemosine -- login            # browser (PKCE + loopback)
npm run mnemosine -- login --device   # SSH or a server without a browser
npm run mnemosine -- whoami
npm run mnemosine -- logout
```

Declaring `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` and `AUTH_OIDC_AUDIENCE`
is enough: the rest is read from the provider's
`/.well-known/openid-configuration`, so the same block works for Google
Workspace, Entra ID, Okta, Auth0, Keycloak, Zitadel or Cognito. Cognito also
needs `AUTH_OIDC_PROVIDER=cognito`, which takes the place of
`AUTH_OIDC_AUDIENCE`: its access tokens name the app client, not the API. SAML
goes behind an IdP that translates it; it is not implemented here.

The first login creates the user **with no access to any entity**, and with no
role or permissions. So do `user create` and `init` as to the entities. A person
of the firm with `users:manage` grants them, to anyone or to themselves:

```bash
npm run mnemosine -- user access add ana@example.com "Acme" --reason "keeps its books" --user you@example.com
npm run mnemosine -- user access add ana@example.com --all-entities --dry-run --user you@example.com
npm run mnemosine -- user access remove ana@example.com "Acme" --reason "moved to another client" --user you@example.com
npm run mnemosine -- user show ana@example.com     # role, permissions, entities
```

`--user` says who gives the access: a session with the identity provider answers
it, and so does being the only active user. The audit trail keeps who, to whom,
which entities and why; repeating a grant changes nothing, unless the id was stored
in another spelling: then it is stored as `user show` prints it. `--all-entities`
gives the active entities of today, so one created later is granted on its own,
and an archived one is granted by its exact id. Taking one away holds from the
next API request, and from the next command that asks for this access: the VAT
destination of an account or a bill line, a worker's own benefits, and approving
the unattended use of the e.firma. Whoever must stop acting in
the firm altogether is archived with `user archive`. When another tool kept the
entities, the role or the permissions as a text, the API reads them and some
checks do not: `user show` says so, with the command that stores them as lists
(for the role and permissions, `user access add <email> --stored-rights`).
With the provider, the first entity of the list is the one the API uses when a
request names none, and the command says when it moves. The IdP says who you
are; the application says what you can touch.

## Language

One dial, and three surfaces that consume it to very different degrees today.
A single resolver (`src/i18n/locale.ts`) decides the locale; the agent's
answer language already follows it, the money format deliberately does not
(it hangs off the entity's jurisdiction), and the CLI's own visible text does
not follow it **yet** — the message catalog exists and derives its language
from the same resolver, but no emission point in `src/` reads from it, so the
prose you see is still the English written where it is printed. That wiring is
a later tranche, not something this section is describing as done.

- **The locale** — `mnemosine lang es|en` (alias: `idioma`), default `es-MX`.
  Accepted tags are `es-MX`/`es` and `en-US`/`en`, case-insensitive and
  trimmed; `es-ES` and `pt-BR` are rejected rather than folded into a
  language, because whoever writes them also expects European formatting and
  formatting is not what this dial sets. Resolution order, highest first:

  1. `--locale <tag>` — declared on the root command, so a leaf can never
     print in a language its parent did not ask for.
  2. `MNEMOSINE_LOCALE`, then `MNEMOSINE_LANG`. The second is a **permanent
     alias**, not a deprecation: it is written in shell profiles and Docker
     images, and keeping it costs one row. The canonical name wins when both
     are set; an empty value counts as unset.
  3. `locale` in `~/.mnemosine/config.json`, then `locale` in
     `./mnemosine.config.json`. **The user file beats the project file here**,
     the opposite of `--entity` and `--tenant`: the tenant and the provider
     are properties of the repository, but the language belongs to the human
     reading the screen, and a committed `mnemosine.config.json` must not
     force an accountant who installed their own config into Spanish.
  4. `language` in the first config file that exists. The legacy key keeps
     its legacy order — project before user — so migrating to the new key
     changes nobody's language behind their back.
  5. The entity's language: its own setting, else its jurisdiction's. Help
     uses the pinned or the only entity's, kept in `~/.mnemosine/state.json`;
     a command's own lines use the entity it resolves; the agent uses its
     session's.
  6. `es-MX`.

  An unsupported value is **not** replaced by the default: it warns on stderr
  and falls through to the next rung. `lang <x>` re-resolves after writing and
  warns when something still outranks the file it just wrote — but never about
  the `--locale` of that same invocation, which dies with the process. Takes
  effect on the next session. `lang` needs no database.

  What the locale does **not** decide: nothing that is filed with an
  authority (the Anexo 24 XML and the DIOT are byte-identical under
  `--locale en-US`), and not the money format either — thousands separators,
  currency symbol and date order come from the entity's jurisdiction
  (`src/i18n/format.ts`), so a Mexican entity keeps printing `es-MX` amounts
  for a firm working in English.
- **CLI chrome** — the canonical NAME of every command and flag is English,
  because that is the machine's identity and what scripts pin. The direction
  for what the reader SEES — help, prose, runtime output — is that it follow
  the user's language, Spanish first (D9 of epic #141), resolved **by key** —
  never by rewriting the prose where it is emitted — so that the instruments
  keep measuring the English source and not the render.
  Measured state today: the catalog (`src/i18n/index.ts`) and its two
  languages exist and derive from the resolver above, and **nothing in `src/`
  reads them yet** — every visible string is still the English literal at its
  emission point. So the Spanish a user actually gets today is the alias
  surface below, not translated output. The complete Spanish surface is provided by aliases, which
  always work regardless of `lang`: every command has one where the word
  differs (`entidades`, `proveedores`, `pregunta`, `sesiones`, `borradores`,
  `revisar`, `ingesta`, `idioma`, `alta`, `envios`, `dudas`, `pendientes`,
  `entrar`, `salir`, `quien`, `memoria`, `configurar`, `cierre`,
  `tamano-prompt`), including subcommands (`memory teach|enseña`,
  `correct|corrige`, `retire|retira`, `restore|restaura`; `pending
  define|definir`, `dismiss|descartar`, `reopen|reabrir`; `sat cred
  add|agregar`, `status|estado`, `audit|auditoria`, `revoke|revocar`;
  `init --section identity|identidad`…) and the chat REPL (`/help|/ayuda`,
  `/new|/nueva`, `/exit|/salir`, `/provider|/proveedor`,
  `/pending|/pendientes`). Yes/no prompts display `[y/N]` and also accept
  `s`/`si`/`sí`: every confirmation predicate lives in
  `src/cli/kernel/confirmacion.ts` (anchored, accent-insensitive), an
  unrecognized answer is re-asked once naming what was not understood, and
  `close --hard` additionally requires typing the period name. Pinned by
  `tests/cli/confirmacion-gramatica.spec.ts`, whose census also fails any new
  confirmation predicate written outside the kernel.
