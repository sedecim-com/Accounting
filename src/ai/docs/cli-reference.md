# CLI reference (auto-generated — do not edit by hand)

Regenerate with: `npx tsx scripts/generate-cli-reference.ts`.

This is the EXACT surface of the `mnemosyne` binary: quote commands and
flags verbatim when guiding a human — never invent a flag that is not
listed here. When a flow needs several commands, give them in order.

Notes for the agent:
- The global option `-T, --tenant <uuid>` scopes EVERY command under
  row-level security. Precedence, highest first: this flag, then the
  `MNEMOSYNE_TENANT` environment variable, then the `tenant` key in a
  config file (./mnemosyne.config.json before ~/.mnemosyne/config.json).
- It is listed only on the root help below, but the long spelling
  `--tenant <uuid>` is taken before AND after any subcommand. The short
  spelling is `-T` at the root and `-t` only on the subcommands whose own
  section below lists `-t, --tenant`; the rest answer `-t` with "unknown
  option", so prefer the long spelling and you never have to check.
- A tenant that is not a UUID exits 2, whichever of the three sources
  carried it — on every command, including the ones that never query.
- A well-formed tenant that does NOT exist exits 3 when it came from the
  FLAG and the command reads tenant-scoped data (`whoami`, `providers` and
  `lang`, among the few that read none, skip the check). When it came from
  `MNEMOSYNE_TENANT` or from a config file instead, the run only warns on
  stderr and CONTINUES: it ends with an empty report and exit 0. So never
  report "no rows" as an empty ledger without reading stderr first.
- With `--json` (or `--format json` / `--format ndjson`), a command that
  fails leaves stdout empty and writes ONE line of JSON as the last line of
  stderr: `{"schema": "mnemosyne.error/1", "exit_code", "key", "params",
  "message", "remedy"}`. `exit_code` is the code the process exits with;
  `key` and `params` are stable in every language (`key` is null when the
  error has none); `message` and `remedy` are for the person, in their
  language. Decide on `exit_code` and `key`, never on the wording. An
  internal failure (database, network, system) says `cli.error.internal`
  without its details: run the command without `--json` to read them.
- Spanish aliases (shown as `name|alias`) are equivalent to the English
  names; use whichever matches the user's language.

## `mnemosyne` (root)

```
Usage: mnemosyne [options] [command]

AI accounting assistant — converse with your accounting from the terminal

Options:
  -V, --version                          output the version number
  -T, --tenant <uuid>                    Tenant to operate on. Precedence: this flag > MNEMOSYNE_TENANT > mnemosyne.config.json. Scopes EVERY query via RLS
  --locale <tag>                         Language and formatting of what is PRINTED (es-MX|en-US). Precedence: this flag > MNEMOSYNE_LOCALE (MNEMOSYNE_LANG is a permanent alias) > ~/.mnemosyne/config.json > ./mnemosyne.config.json > the language of the entity in context > es-MX. Never changes what is filed with an authority
  -h, --help                             display help for command

Commands:
  entities|entidades                     Lists the active legal entities (deprecated: use `mnemosyne entity list`)
  providers|proveedores                  Lists the configured model providers (built-in + mnemosyne.config.json)
  ask|pregunta [options] <question...>   Asks a single question and exits
  chat [options]                         Opens an interactive chat session (default)
  sessions|sesiones [options]            Lists recent chat sessions (resume one with: mnemosyne chat --resume <id>)
  drafts|borradores [options]            Lists the journal entry drafts created by the AI
  review|revisar [options]               Reviews pending drafts: approve (creates and posts the journal entry), correct then approve, or reject — a rejection can seed the criterion for next time
  ingest|ingesta [options] <files...>    Batch ingestion of CFDIs (XML): rules → AI classification → drafts (or auto-post by thresholds)
  lang|idioma [options] [language]       Shows or sets your language: the CLI and the agent's answers (Spanish command aliases always work)
  onboard|alta [options]                 Imports a client's accounting from an external system (chart of accounts + opening balances)
  outbox|envio [options]                 Operations queued for external accounting systems: list, review and execute
  question|duda [options]                The agent's pending questions: list, answer (saved as a precedent) or dismiss
  sat                                    SAT services (e.firma credentials and the CFDI bulk download)
  pending|pendientes [options]           What you need to do: work to resolve and policy decisions to define
  login|entrar [options]                 Signs in with your identity provider (OIDC)
  logout|salir [options]                 Deletes the stored credential
  whoami|quien                           Shows the active credential and its validity
  doctor [options]                       Diagnoses system health: DB, migrations, provider, credentials, isolation
  memory|memoria [options]               Firm precedents: what the AI learned and you control
  prompt-size|tamano-prompt [options]    Offline breakdown of the system prompt and tool schemas (no API calls)
  compact|compactar [options]            Dry-run compaction report for a session transcript (no API calls)
  approvals|aprobaciones                 Graduated approval policies for staged writes (once / session / always)
  entity|entidad                         Select and inspect the legal entity commands operate on
  tenant|despacho                        Create and list the firms (tenants) of this installation
  user|usuario                           Create, list and archive the logins of a firm, without a terminal
  payment|pago                           Vendor payments: record cash that already left the bank and settle the bill it pays
  vendor-credit|nota-credito-proveedor   Received credit notes (a vendor's CFDI type E) and their application to bills
  account|cuenta                         Chart of accounts: inspect, create and retire accounts
  chart|catalogo                         Chart of accounts: bring a firm catalog in
  opening-balance|saldo-inicial          Opening balances migrated from the Anexo 24 trial balance of the previous system
  entry|poliza                           Journal entries: draft, inspect, validate, post, reverse and void
  draft|borrador                         The journal entry drafts waiting for a person, by id: read them, and see the hash of what an approval would post
  period|periodo                         Fiscal periods: what exists, what state it is in, opening a future one and locking a filed one
  year|ejercicio                         Fiscal years: the calendar an entity keeps its books in
  vendor|proveedor                       Vendor master: who we owe money to, on what terms, under which tax id
  bill|factura-proveedor                 Vendor bills: capture, code, inspect and approve what we owe
  customer|cliente                       Customers: the AR master file, with the balance each one owes
  invoice|factura                        Customer invoices: draft, inspect, issue to the ledger and void (never stamped here)
  receipt|cobro                          Customer collections: record cash, apply on-account balance, unapply, and reverse bounced checks
  credit-note|nota-credito               Credit notes: returns, discounts and corrections against the receivable (never stamped here)
  ar|cxc                                 Receivables controls: reconcile the subledger against the control account, run named diagnostics
  ap|cxp                                 Payables controls: reconcile the vendor subledger against the control account, and run the named checks
  bank|banco                             Bank accounts and bank statements: master data and imported statements
  asset|activo                           Fixed asset register: the ledger of what the company owns and depreciates
  inventory|inventario                   The inventory cost engine: items of merchandise, their cost and the cost of sales
  depreciation|depreciacion              The monthly depreciation run: compute it, look at it, then post it
  batch|lote                             Staged entry batches: list, inspect, check, post transactionally and reverse as a unit
  closing|cierre-proceso                 The close as a process: conduct it, read it, and hand over the dossier that proves it
  fx|cambio                              Exchange rates: the origin every foreign-currency amount converts from
  prepaid|pago-anticipado                Prepaid expenses: the schedule that takes them out of 1160, month by month
  deferred-revenue|ingreso-diferido      Revenue collected in advance: the schedule that turns the contract liability (2158) into revenue, month by month
  payroll|nomina                         Payroll accounting: the benefit liability that is born on the day worked
  pay-run|corrida                        Payroll runs of a pay period: create, calculate gross to net, approve, post the entry
  pay-schedule|calendario-nomina         Pay schedules of the entity: the frequency and dates its pay periods follow
  pay-period|periodo-nomina              Pay periods of the entity: create the next ones of a schedule, list them
  e-accounting|contabilidad-electronica  Mexican e-accounting (Anexo 24): build the XML the SAT expects, and check it
  diot                                   Mexican DIOT: build the month from paid transactions, check it, and export the working paper
  filing|declaracion                     Tax returns of the entity: the working papers behind them, and the record of those filed
  obligation|obligacion                  The entity's obligations with the tax authority: what is due, and what was filed
  portfolio|cartera [options]            List the clients you were granted: the current period of each, its ended periods still open, and the drafts and questions that wait for a person
  w2                                     The W-2 of each US worker: the annual wage and tax statement, prepared here and filed by a person
  annual|anual                           The year of the entity: the figures read off its filed annual return, and its income tax and its counted inventory proposed at close
  ptu                                    The workers' share in profits (PTU, LFT art. 117-131)
  isr                                    Income tax of wages (ISR): the annual tax of each worker
  legal-parameter|parametro-legal        The figures of the law, each with the date it starts to rule and its official source
  inpc                                   The INPC series (consumer price index) that updates losses, investments and balances by inflation, with its base and source
  isn                                    Mexican state payroll tax: capture the state rates with their grounds, and see what a pay run owes
  tax-deposit|entero                     Employer tax liabilities: what is owed, to whom, and by when
  garnishment|embargo                    Court-ordered wage withholding: file an order, see the cascade, stop it
  employee|empleado                      The payroll roll: register an employee, see one record, list the roll, correct a postal code
  payslip|recibo                         Paychecks of a pay run: list them, show one with its lines
  imss                                   IMSS obligations of the employer: the monthly quota reconciliation sheet
  cashflow|flujo                         Statement of cash flows (NIF B-2 / ASC 230): build it, and tie it to real cash
  statement|estado-financiero            The financial statements that are not a report of their own yet: the statement of changes in equity
  tie-out|amarre                         Ties between figures that have to be the same: the financial statements against each other
  audit|auditoria                        Read the audit trail: who changed what, when, and from which value
  subscription|suscripcion               Outbound event subscriptions: who we notify, and what we could not deliver
  backup|respaldo                        Logical backups of the whole installation (create, list, verify by rehearsing the restore, restore) and per-tenant logical exports (export)
  vault|boveda                           The vault of secrets on this machine: the e.firma and the API keys, encrypted
  config|configuracion                   The settings of the folder you work in
  report|reporte                         Financial statements, trial balance, general ledger and ageing
  ledger|mayor                           The general ledger itself: integrity checks, stale drafts, auxiliaries and balances
  cfdi                                   The CFDI mirror: list, inspect, SAT status, the classifier trail, and posting an issued CFDI
  rep                                    Payment receipts (REP): what is missing one, and the parked ones to retry
  ai|ia                                  Metrics and calibration of the accounting agent
  usage|uso [options]                    Token usage and estimated cost from the local ledger (no API calls)
  status|estado [options]                Health snapshot: config, live provider probes, database and RLS (redacted, shareable)
  jobs|tareas                            Persisted scheduled agent tasks (all output is reviewable drafts, never direct writes)
  skills|habilidades                     Firm skills: list, review staged changes, view content
  webhooks|ganchos                       Inbound webhook tokens: a delivery that carries one is recorded and nothing else happens (no agent is woken)
  init|configurar [options]              Guided setup: infrastructure, entity, users, AI provider, and your books
  close|cierre [options]                 Month-end close: checks what is missing and closes the period
  web                                    The browser board: a read-only gateway in front of the API
  completion|completado [shell]          Print a shell completion script (bash, zsh) on stdout
  help [command]                         display help for command
```

## `mnemosyne entities` (alias: entidades)

```
Usage: mnemosyne entities|entidades [options]

Lists the active legal entities (deprecated: use `mnemosyne entity list`)

Options:
  -h, --help  display help for command

Examples:
  # The active legal entities of this tenant (`entity list` supersedes this).
  mnemosyne entities
```

## `mnemosyne providers` (alias: proveedores)

```
Usage: mnemosyne providers|proveedores [options] [command]

Lists the configured model providers (built-in + mnemosyne.config.json)

Options:
  -h, --help                           display help for command

Commands:
  approve|aprobar [options] <profile>  Approves, for you alone, what a profile
                                       of this folder's mnemosyne.config.json
                                       runs or sends, or the host where its .env
                                       leads your key (as direnv allow)

Examples:
  # Which model providers are configured, and whether their API key is present.
  mnemosyne providers
```

### `mnemosyne providers approve` (alias: aprobar)

```
Usage: mnemosyne providers approve|aprobar [options] <profile>

Approves, for you alone, what a profile of this folder's mnemosyne.config.json
runs or sends, or the host where its .env leads your key (as direnv allow)

Arguments:
  profile     the profile, or contalink or sat for the URLs of those services in
              .env

Options:
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

Examples:
  Read providers.vault.api_key_cmd in ./mnemosyne.config.json first; then approve it for you:
    mnemosyne providers approve vault
  ANTHROPIC_BASE_URL in ./.env leads to a host you trust with your own key:
    mnemosyne providers approve anthropic
```

## `mnemosyne ask` (alias: pregunta)

```
Usage: mnemosyne ask|pregunta [options] <question...>

Asks a single question and exits

Arguments:
  question                 The question for the assistant

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -p, --provider <name>    Model provider (see: mnemosyne providers)
  -m, --model <model>      Override the profile model
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # One question, one answer, no interactive session.
  mnemosyne ask "How much creditable VAT did I accrue in July"
  # Ask about one client, on a named provider.
  mnemosyne ask "Balance of account 1111 at the July close" --entity "Molinos del Bajio" --provider anthropic
```

## `mnemosyne chat`

```
Usage: mnemosyne chat [options]

Opens an interactive chat session (default)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -p, --provider <name>    Model provider (see: mnemosyne providers)
  -m, --model <model>      Override the profile model
  --continue               Resume the latest session of this terminal/entity
                           (transcript continuity; the model context starts
                           fresh)
  --resume <id>            Resume a specific session by id (see: mnemosyne
                           sessions)
  --no-banner              Suppress the startup banner (also:
                           MNEMOSYNE_NO_BANNER=1)
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Open a session against the entity you last worked on.
  mnemosyne chat
  # Pick up the transcript of this terminal's last session.
  mnemosyne chat --continue
  # Resume one session by id (list them with `mnemosyne sessions`).
  mnemosyne chat --resume 6f1b0c2e-6d3a-4a8e-9a4c-2a3b4c5d6e7f
```

## `mnemosyne sessions` (alias: sesiones)

```
Usage: mnemosyne sessions|sesiones [options]

Lists recent chat sessions (resume one with: mnemosyne chat --resume <id>)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -n, --limit <n>          Maximum number of sessions to show (default: 20)
  -h, --help               display help for command

Examples:
  # The most recent chat sessions of the active entity.
  mnemosyne sessions
  # The last five, for one client.
  mnemosyne sessions --entity "Molinos del Bajio" --limit 5
```

## `mnemosyne drafts` (alias: borradores)

```
Usage: mnemosyne drafts|borradores [options]

Lists the journal entry drafts created by the AI

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -s, --status <status>    pending_review | approved | rejected
  -h, --help               display help for command

Examples:
  # Every draft the AI created that nobody has looked at yet.
  mnemosyne drafts --status pending_review
  # The rejected ones, for a named entity.
  mnemosyne drafts --status rejected --entity "Molinos del Bajio SA de CV"
```

## `mnemosyne review` (alias: revisar)

```
Usage: mnemosyne review|revisar [options]

Reviews pending drafts: approve (creates and posts the journal entry), correct
then approve, or reject — a rejection can seed the criterion for next time

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -u, --user <email>       Reviewer email (default: first active user of the
                           tenant)
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  # Walk the pending drafts one by one; approving POSTS to the ledger.
  mnemosyne review
  # See what would be posted without moving a balance.
  mnemosyne review --dry-run
  # Attribute the review to a named reviewer and skip the prompt.
  mnemosyne review --user contador@despacho.mx --yes
```

## `mnemosyne ingest` (alias: ingesta)

```
Usage: mnemosyne ingest|ingesta [options] <files...>

Batch ingestion of CFDIs (XML): rules → AI classification → drafts (or auto-post
by thresholds)

Arguments:
  files                    Paths to CFDI XML files; with --kind zip or metadata,
                           the ZIP or metadata files downloaded from the SAT

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -p, --provider <name>    Model provider (see: mnemosyne providers)
  -m, --model <model>      Override the profile model
  -u, --user <email>       User the ingestion is attributed to (default: sole
                           active user)
  --auto-post              Enables threshold-based auto-posting (default:
                           everything stays as draft)
  --no-auto-post           Disables auto-posting even if the config has it
                           turned on
  --min-confidence <n>     Minimum confidence for auto-post (0-1). It can raise
                           the one in force, never lower it
  --max-amount <n>         Maximum auto-postable amount. It can lower the cap in
                           force, never raise it
  --retry                  Reprocess CFDI already registered whose processing
                           failed, instead of reporting them as duplicates
  --kind <kind>            What the files are: xml (CFDI one by one), zip (a SAT
                           package of CFDI XML: loads the census and ingests
                           each XML) or metadata (the SAT `~` metadata file,
                           bare or zipped: loads the census only) (default:
                           "xml")
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  # Read a month of received CFDIs; everything lands as a draft to review.
  mnemosyne ingest ./cfdi/julio/*.xml
  # See what it would classify, writing nothing and posting nothing.
  mnemosyne ingest ./cfdi/julio/PCE180412TF4_A4471.xml --dry-run
  # Turn auto-posting OFF for this run, even if the firm's panel allows it.
  mnemosyne ingest ./cfdi/julio/*.xml --no-auto-post --user contador@despacho.mx
  # Confirm the auto-posting the panel already authorized, with your own ceiling.
  mnemosyne ingest ./cfdi/julio/*.xml --auto-post --min-confidence 0.97 --max-amount 8000
  # Reprocess the CFDI whose processing failed (model down, no key) instead of «duplicate».
  mnemosyne ingest ./cfdi/julio/*.xml --retry
  # Load the SAT census of the month from the portal's metadata file.
  mnemosyne ingest ./sat/julio-recibidos.txt --kind metadata
  # Load the census from a SAT package of XML, and ingest each CFDI in it.
  mnemosyne ingest ./sat/julio-emitidos.zip --kind zip
```

## `mnemosyne lang` (alias: idioma)

```
Usage: mnemosyne lang|idioma [options] [language]

Shows or sets your language: the CLI and the agent's answers (Spanish command
aliases always work)

Arguments:
  language    the language to set: es, en, es-MX, en-US; omit it to see the
              language in effect and what decided it

Options:
  --unset     remove the language saved in ~/.mnemosyne/config.json, so the next
              source decides again
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

Examples:
  Which language the CLI and the agent use right now, and what decided it:
    mnemosyne lang
  Use Spanish for both; it is saved in ~/.mnemosyne/config.json:
    mnemosyne lang es
  Remove that choice, so the next source decides again:
    mnemosyne lang --unset
```

## `mnemosyne onboard` (alias: alta)

```
Usage: mnemosyne onboard|alta [options]

Imports a client's accounting from an external system (chart of accounts +
opening balances)

Options:
  -p, --provider <name>     External system, e.g. contalink
  --cutoff <YYYY-MM-DD>     Cutoff date: opening balances are taken as of this
                            date
  --from <YYYY-MM-DD>       Start of the remote trial balance period (default:
                            January 1st of the cutoff year)
  -e, --entity <idOrName>   Target legal entity (id, RFC or name fragment)
  -u, --user <email>        Who runs it (default: sole active user of the
                            tenant)
  --balance-account <code>  Balancing account if the remote trial balance does
                            not sum to zero (e.g. 3200)
  --post                    Post the opening balance immediately (default: stays
                            as a draft for mnemosyne review)
  --dry-run                 Only show the plan, without executing anything
  -y, --yes                 skip the confirmation prompt
  --idempotency-key <key>   client dedupe key, stored on success: a retry with
                            the same key and payload returns the recorded result
  -h, --help                display help for command

Examples:
  # Plan the import from the client's current system, writing nothing.
  mnemosyne onboard --provider contalink --cutoff 2026-06-30 --dry-run
  # Bring in the chart and the opening balances; they wait as a draft.
  mnemosyne onboard --provider contalink --cutoff 2026-06-30 --entity "Molinos del Bajio"
  # Post the opening entry now, balancing the remainder to prior-year results.
  mnemosyne onboard --provider contalink --cutoff 2026-06-30 --balance-account 3200 --post --yes
```

## `mnemosyne outbox` (alias: envio, envios)

```
Usage: mnemosyne outbox|envio [options] [command]

Operations queued for external accounting systems: list, review and execute

Options:
  -e, --entity <idOrName>         Legal entity (id, RFC or name fragment)
  -u, --user <email>              Who executes (default: sole active user of the
                                  tenant)
  -l, --list                      Only list, without executing (deprecated: use
                                  `outbox list`)
  -h, --help                      display help for command

Commands:
  list|listar [options]           List queued external operations (default:
                                  pending)
  run|ejecutar [options] [id...]  Execute queued operations against the client's
                                  external system (the real effect requires
                                  --live)
```

### `mnemosyne outbox list` (alias: listar)

```
Usage: mnemosyne outbox list|listar [options]

List queued external operations (default: pending)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The operations queued for the client's external system.
  mnemosyne outbox list
  # Everything that failed, as JSON to attach to a ticket.
  mnemosyne outbox list --status failed --json
```

### `mnemosyne outbox run` (alias: ejecutar)

```
Usage: mnemosyne outbox run|ejecutar [options] [id...]

Execute queued operations against the client's external system (the real effect
requires --live)

Arguments:
  id                       operation ids to execute; omit to review the whole
                           queue interactively

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -u, --user <email>       Who executes (default: sole active user of the
                           tenant)
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # Work the queue interactively; nothing reaches the client's system yet.
  mnemosyne outbox run --dry-run
  # Execute two operations FOR REAL against the client's system.
  mnemosyne outbox run 3f2a9c14-8b0e-4d55-9c31-77a0d2f4b8e6 8a1c5d90-2b47-4e6f-b0d3-91e2a7c4f5b6 --live --yes
```

## `mnemosyne question` (alias: duda, questions, dudas)

```
Usage: mnemosyne question|duda [options] [command]

The agent's pending questions: list, answer (saved as a precedent) or dismiss

Options:
  -e, --entity <idOrName>                      Legal entity (id, RFC or name fragment)
  -u, --user <email>                           Who answers (default: sole active user of the tenant)
  -l, --list                                   Only list, without answering (deprecated: use `question list`)
  -h, --help                                   display help for command

Commands:
  list|listar [options]                        List the agent's questions (default: pending)
  answer|responder [options] [id] [answer...]  Answer a question (the answer is saved as a precedent), or work the pending queue
```

### `mnemosyne question list` (alias: listar)

```
Usage: mnemosyne question list|listar [options]

List the agent's questions (default: pending)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The questions the agent is waiting on.
  mnemosyne question list
  # The ones already answered, as CSV for the file.
  mnemosyne question list --status answered --format csv
```

### `mnemosyne question answer` (alias: responder)

```
Usage: mnemosyne question answer|responder [options] [id] [answer...]

Answer a question (the answer is saved as a precedent), or work the pending
queue

Arguments:
  id                       question id; omit to answer the pending queue
                           interactively
  answer                   the answer text, or the number of an option (requires
                           <id>)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -u, --user <email>       Who answers (default: sole active user of the tenant)
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Work the pending queue one question at a time.
  mnemosyne question answer
  # Answer one by id; the answer is stored as a precedent.
  mnemosyne question answer 5d2e7a10-93cf-4b62-8a71-0c4e6f8b2d19 "Va a gastos: mantenimiento menor, no capitaliza"
  # Pick option 2 of the ones the question offers.
  mnemosyne question answer 5d2e7a10-93cf-4b62-8a71-0c4e6f8b2d19 2
```

## `mnemosyne sat`

```
Usage: mnemosyne sat [options] [command]

SAT services (e.firma credentials and the CFDI bulk download)

Options:
  -h, --help              display help for command

Commands:
  cred                    Fiscal credentials (e.firma)
  download|descarga       Bulk download of CFDI from the SAT, and the census
                          against the books
  unattended|desatendido  Approval for a scheduled run to use the e.firma with
                          nobody present
  package|paquete         Packages of a finished download request
  quota|cuota             The SAT's lifetime limit on identical XML requests
  help [command]          display help for command
```

### `mnemosyne sat cred`

```
Usage: mnemosyne sat cred [options] [command]

Fiscal credentials (e.firma)

Options:
  -h, --help                 display help for command

Commands:
  add|agregar [options]      Registers the e.firma of an entity (validates
                             locally; storing in the vault requires --live)
  status|estado [options]    Shows the entity credentials and their validity
  audit|auditoria [options]  Credential access history (who used it, when and
                             what for)
  revoke|revocar [options]   Revokes the credential and deletes the material
                             from the vault (irreversible)
  help [command]             display help for command
```

#### `mnemosyne sat cred add` (alias: agregar)

```
Usage: mnemosyne sat cred add|agregar [options]

Registers the e.firma of an entity (validates locally; storing in the vault
requires --live)

Options:
  --cer <file>             SAT .cer certificate (DER)
  --key <file>             SAT .key private key (DER)
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who grants the consent
  --unattended             Allow use without an operator present (the default
                           for a new certificate)
  --no-unattended          Forbid use without an operator present
  --max-diario <n>         Access limit per 24 h (24 for a new certificate). A
                           limit you do not state stays as it was
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # Validate the e.firma locally, without asking for the passphrase or storing anything.
  mnemosyne sat cred add --cer firma.cer --key firma.key --dry-run
  # Store it in the vault for the entity (asks for the passphrase and the typed consent).
  mnemosyne sat cred add --cer firma.cer --key firma.key --entity "Demo Corp" --live
```

#### `mnemosyne sat cred status` (alias: estado)

```
Usage: mnemosyne sat cred status|estado [options]

Shows the entity credentials and their validity

Options:
  -e, --entity <idOrName>  Legal entity
  -h, --help               display help for command
```

#### `mnemosyne sat cred audit` (alias: auditoria)

```
Usage: mnemosyne sat cred audit|auditoria [options]

Credential access history (who used it, when and what for)

Options:
  -e, --entity <idOrName>  Legal entity
  -n, --limit <n>          How many events to show (default: 30)
  -h, --help               display help for command
```

#### `mnemosyne sat cred revoke` (alias: revocar)

```
Usage: mnemosyne sat cred revoke|revocar [options]

Revokes the credential and deletes the material from the vault (irreversible)

Options:
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who revokes
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # See what a revocation would do, without touching the vault.
  mnemosyne sat cred revoke --entity "Demo Corp" --reason "e.firma renewed" --dry-run
  # Revoke it and destroy the material (irreversible).
  mnemosyne sat cred revoke --entity "Demo Corp" --reason "e.firma renewed" --yes
```

### `mnemosyne sat download` (alias: descarga)

```
Usage: mnemosyne sat download|descarga [options] [command]

Bulk download of CFDI from the SAT, and the census against the books

Options:
  -h, --help                      display help for command

Commands:
  reconcile|conciliar [options]   Read the SAT census of a month against what is
                                  posted: what is still to fetch, what is
                                  fetched and not posted, what the SAT cancelled
                                  and the books still carry, and what the books
                                  carry that the SAT does not list. Reads the
                                  census that `ingest --kind zip|metadata`
                                  loaded; it does not go to the SAT. Exits 4
                                  when the month cannot be called complete
  create|crear [options]          Asks the SAT for a period's CFDI (refuses
                                  before calling when the lifetime XML limit is
                                  spent)
  check|verificar [options] <id>  Asks the SAT for the state of a request and
                                  records it and its package ids (5004 is
                                  success with zero rows)
  status|estado [options] <id>    Last known state of a request, read from the
                                  local mirror (does not call the SAT)
  list|listar [options]           The entity's download requests with their
                                  state, CFDI count and packages
  sync|sincronizar [options]      Brings the SAT metadata of the last days,
                                  marks what the SAT cancelled and counts what
                                  is missing. Metadata only: it never asks for
                                  XML. For cron
  help [command]                  display help for command
```

#### `mnemosyne sat download reconcile` (alias: conciliar)

```
Usage: mnemosyne sat download reconcile|conciliar [options]

Read the SAT census of a month against what is posted: what is still to fetch,
what is fetched and not posted, what the SAT cancelled and the books still
carry, and what the books carry that the SAT does not list. Reads the census
that `ingest --kind zip|metadata` loaded; it does not go to the SAT. Exits 4
when the month cannot be called complete

Options:
  --period <YYYY-MM>                       month to reconcile, as YYYY-MM
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # What August's SAT census has that the books do not (exit 4 if the month is not complete).
  mnemosyne sat download reconcile --period 2026-08
  # The same, as data, for a script.
  mnemosyne sat download reconcile --period 2026-08 --json
```

#### `mnemosyne sat download create` (alias: crear)

```
Usage: mnemosyne sat download create|crear [options]

Asks the SAT for a period's CFDI (refuses before calling when the lifetime XML
limit is spent)

Options:
  --since <date>           First day, YYYY-MM-DD
  --until <date>           Last day, YYYY-MM-DD
  --direction <direction>  issued or received
  --kind <kind>            metadata or xml (xml spends one of the 2 lifetime
                           requests of the period) (default: "metadata")
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who acts (default: the sole active user)
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # What a metadata request for last August's received CFDI would do (metadata is not limited).
  mnemosyne sat download create --since 2026-08-01 --until 2026-08-31 --direction received --dry-run
  # Ask for the XML of the same period: spends one of its 2 lifetime requests.
  mnemosyne sat download create --since 2026-08-01 --until 2026-08-31 --direction received --kind xml --live --idempotency-key aug-received-xml
```

#### `mnemosyne sat download check` (alias: verificar)

```
Usage: mnemosyne sat download check|verificar [options] <id>

Asks the SAT for the state of a request and records it and its package ids (5004
is success with zero rows)

Arguments:
  id                       Download request: its local id or the id the SAT gave
                           it

Options:
  --wait                   Keep asking until the request is no longer open
  --timeout <seconds>      Give up waiting after this many seconds (default:
                           900)
  --strict                 Exit non-zero unless the request finished with
                           packages
  --json                   Machine-readable output
  --format <format>        Output format: table or json
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who acts (default: the sole active user)
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # Ask the SAT once, or wait up to 10 minutes for the packages to be ready.
  mnemosyne sat download check 3f6c1c52-0a9d-4c58-a6de-7b0f2f1f8a11 --live
  mnemosyne sat download check 3f6c1c52-0a9d-4c58-a6de-7b0f2f1f8a11 --wait --timeout 600 --live
```

#### `mnemosyne sat download status` (alias: estado)

```
Usage: mnemosyne sat download status|estado [options] <id>

Last known state of a request, read from the local mirror (does not call the
SAT)

Arguments:
  id                       Download request: its local id or the id the SAT gave
                           it

Options:
  --json                   Machine-readable output
  --format <format>        Output format: table or json
  -e, --entity <idOrName>  Legal entity
  -h, --help               display help for command

Examples:
  # The last state we recorded; never calls the SAT.
  mnemosyne sat download status 3f6c1c52-0a9d-4c58-a6de-7b0f2f1f8a11
```

#### `mnemosyne sat download list` (alias: listar)

```
Usage: mnemosyne sat download list|listar [options]

The entity's download requests with their state, CFDI count and packages

Options:
  -s, --status <status>    Only this state
  --since <date>           Only requests whose period ends on or after this day,
                           YYYY-MM-DD
  -n, --limit <n>          How many to show (default: 30)
  --json                   Machine-readable output
  --format <format>        Output format: table or json
  -e, --entity <idOrName>  Legal entity
  -h, --help               display help for command

Examples:
  # Finished requests, as JSON.
  mnemosyne sat download list --status finished --format json
```

#### `mnemosyne sat download sync` (alias: sincronizar)

```
Usage: mnemosyne sat download sync|sincronizar [options]

Brings the SAT metadata of the last days, marks what the SAT cancelled and
counts what is missing. Metadata only: it never asks for XML. For cron

Options:
  --window <days>          How many whole days of issue date, ending yesterday
                           (default: 62)
  --all-entities           Every active entity of the firm with an active
                           e.firma, each on its own
  --concurrency <n>        How many entities at a time (default: 1)
  -e, --entity <idOrName>  Legal entity
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  See what each entity would collect and ask, with no call to the SAT:
    mnemosyne sat download sync --all-entities
  In cron, every day. The run of 6:23 asks and the run of 10:23 collects:
    23 6,10 * * * MNEMOSYNE_TENANT=<tenant> mnemosyne sat download sync --all-entities --live
  In cron, every Sunday, a window of 186 days: a CFDI issued before the daily window can be cancelled later:
    23 3,7 * * 0 MNEMOSYNE_TENANT=<tenant> mnemosyne sat download sync --all-entities --window 186 --live

With nobody present, each entity needs an approval first: mnemosyne sat unattended approve
--idempotency-key changes nothing: each window is asked for once and each package is loaded once,
so a repeat only collects what the SAT finished since.
Exit codes: 0 done, 4 a posted document carries a cancelled CFDI, 5 busy, 7 skipped or denied, 8 the SAT did not answer, 9 the SAT refused.
With --all-entities a skipped or busy entity is not a failure.
```

### `mnemosyne sat unattended` (alias: desatendido)

```
Usage: mnemosyne sat unattended|desatendido [options] [command]

Approval for a scheduled run to use the e.firma with nobody present

Options:
  -h, --help                       display help for command

Commands:
  approve|aprobar [options]        Approves that a scheduled run asks the SAT
                                   for the list (metadata) of the CFDI with
                                   nobody present; a person at a terminal types
                                   the RFC
  withdraw|desautorizar [options]  Withdraws the approval; the next call of a
                                   run to the SAT is denied
  help [command]                   display help for command
```

#### `mnemosyne sat unattended approve` (alias: aprobar)

```
Usage: mnemosyne sat unattended approve|aprobar [options]

Approves that a scheduled run asks the SAT for the list (metadata) of the CFDI
with nobody present; a person at a terminal types the RFC

Options:
  --once                   One run asks and later ones collect; it lapses in 72
                           hours
  --always                 Every run asks until you withdraw it; it lapses in 12
                           months
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who approves: an owner or an administrator of the
                           entity
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  Let the next scheduled run ask the SAT once; it lapses in 72 hours:
    mnemosyne sat unattended approve --entity "Demo Corp" --once
  Let every scheduled run ask, until it is withdrawn or 12 months pass:
    mnemosyne sat unattended approve --entity "Demo Corp" --always
```

#### `mnemosyne sat unattended withdraw` (alias: desautorizar)

```
Usage: mnemosyne sat unattended withdraw|desautorizar [options]

Withdraws the approval; the next call of a run to the SAT is denied

Options:
  --reason <text>          Why it is withdrawn; it stays in the record
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who withdraws it
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  From now on no scheduled run may use the e.firma of this entity:
    mnemosyne sat unattended withdraw --entity "Demo Corp" --reason "we download by hand"
```

### `mnemosyne sat package` (alias: paquete)

```
Usage: mnemosyne sat package|paquete [options] [command]

Packages of a finished download request

Options:
  -h, --help                         display help for command

Commands:
  download|descargar [options] <id>  Downloads the packages of a finished
                                     request, archives each ZIP by bytes, and
                                     with --import loads them
  help [command]                     display help for command
```

#### `mnemosyne sat package download` (alias: descargar)

```
Usage: mnemosyne sat package download|descargar [options] <id>

Downloads the packages of a finished request, archives each ZIP by bytes, and
with --import loads them

Arguments:
  id                       Download request: its local id or the id the SAT gave
                           it

Options:
  -o, --output <dir>       Also write each ZIP into this directory
  --package <packageId>    Only this package of the request
  --import                 Load the census and run the XML through the regular
                           ingestion (import_source sat_download)
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who acts (default: the sole active user)
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # See what would be downloaded, then archive the ZIPs and load them through the ingestion.
  mnemosyne sat package download 3f6c1c52-0a9d-4c58-a6de-7b0f2f1f8a11 --import --dry-run
  mnemosyne sat package download 3f6c1c52-0a9d-4c58-a6de-7b0f2f1f8a11 --import --live
```

### `mnemosyne sat quota` (alias: cuota)

```
Usage: mnemosyne sat quota|cuota [options] [command]

The SAT's lifetime limit on identical XML requests

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Which periods have their 2 lifetime XML requests spent and
                      which have some left (reads the local counter)
  help [command]      display help for command
```

#### `mnemosyne sat quota show` (alias: ver)

```
Usage: mnemosyne sat quota show|ver [options]

Which periods have their 2 lifetime XML requests spent and which have some left
(reads the local counter)

Options:
  --since <date>           Periods ending on or after this day, YYYY-MM-DD
  --until <date>           Periods starting on or before this day, YYYY-MM-DD
  --json                   Machine-readable output
  --format <format>        Output format: table or json
  -e, --entity <idOrName>  Legal entity
  -h, --help               display help for command

Examples:
  # Which periods of 2026 have no lifetime XML request left.
  mnemosyne sat quota show --since 2026-01-01 --until 2026-12-31
```

## `mnemosyne pending` (alias: pendientes)

```
Usage: mnemosyne pending|pendientes [options] [command]

What you need to do: work to resolve and policy decisions to define

Options:
  -e, --entity <idOrName>                 Legal entity
  -v, --verbose                           Explain each decision: why I ask, what I do, what skipping costs, and what your own data says
  -a, --all                               Include definitions already resolved and dismissed
  --jurisdiction <code>                   List the tenant answers of this fiscal jurisdiction (MX or US), only the keys that apply there; --entity must be one of its entities
  -h, --help                              display help for command

Commands:
  define|definir [options] <key> [value]  Defines a pending decision (the value takes effect immediately)
  dismiss|descartar [options] <key>       Marks a definition as not applicable (leaves the agenda)
  reopen|reabrir [options] <key>          Reopens an already resolved definition (the policy changed)
  show|ver [options] <key>                Shows a decision: the value in use, who answered it, when and why, or every answer it has had
  explain|explicar [options] <key>        Explains where the value of a decision comes from: the five links, what each holds, and which one answers
```

### `mnemosyne pending define` (alias: definir)

```
Usage: mnemosyne pending define|definir [options] <key> [value]

Defines a pending decision (the value takes effect immediately)

Arguments:
  key                      Decision key (see: mnemosyne pending)
  value                    Chosen value; if omitted, asked interactively

Options:
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who defines it
  -n, --note <text>        Note or rationale
  --jurisdiction <code>    Answer for every entity of this fiscal jurisdiction
                           (MX or US) that has no answer of its own; --entity
                           must be one of them
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  Answer a key for one entity:
    mnemosyne pending define zona_horaria America/Mexico_City --entity "Acme SA"
  Answer it for every United States entity of the tenant without an answer of its own:
    mnemosyne pending define destino_del_resultado_del_ejercicio directo_a_acumulados --jurisdiction US --entity "Delaware Inc"
```

### `mnemosyne pending dismiss` (alias: descartar)

```
Usage: mnemosyne pending dismiss|descartar [options] <key>

Marks a definition as not applicable (leaves the agenda)

Options:
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who dismisses it
  -n, --note <text>        Why it does not apply
  --jurisdiction <code>    Dismiss the tenant answer of this fiscal jurisdiction
                           (MX or US); --entity must be one of its entities
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  A question that does not apply to one entity:
    mnemosyne pending dismiss lleva_inventarios --entity "Acme SA" --note "Services only"
```

### `mnemosyne pending reopen` (alias: reabrir)

```
Usage: mnemosyne pending reopen|reabrir [options] <key>

Reopens an already resolved definition (the policy changed)

Options:
  -e, --entity <idOrName>  Legal entity
  -u, --user <email>       Who reopens it
  --jurisdiction <code>    Reopen the tenant answer of this fiscal jurisdiction
                           (MX or US); --entity must be one of its entities
  -y, --yes                skip the confirmation prompt
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  The policy changed: ask the key again for one entity:
    mnemosyne pending reopen zona_horaria --entity "Acme SA"
```

### `mnemosyne pending show` (alias: ver)

```
Usage: mnemosyne pending show|ver [options] <key>

Shows a decision: the value in use, who answered it, when and why, or every
answer it has had

Arguments:
  key                                      Decision key (see: mnemosyne pending --all)

Options:
  -e, --entity <idOrName>                  Legal entity
  --jurisdiction <code>                    Show the tenant answer of this fiscal jurisdiction (MX or US); --entity must be one of its entities
  --history                                Every answer, dismissal and return to the default, oldest first, with the day each one governs from
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  What governs today, and who decided it:
    mnemosyne pending show rep_faltante_recibido --entity "Industrias Beta"
  Every answer it has had:
    mnemosyne pending show rep_faltante_recibido --history --entity "Industrias Beta"
  The same, for a script:
    mnemosyne pending show rep_faltante_recibido --history --json
```

### `mnemosyne pending explain` (alias: explicar)

```
Usage: mnemosyne pending explain|explicar [options] <key>

Explains where the value of a decision comes from: the five links, what each
holds, and which one answers

Arguments:
  key                                      Decision key (see: mnemosyne pending --all)

Options:
  -e, --entity <idOrName>                  Legal entity
  --jurisdiction <code>                    Explain the tenant answer of this fiscal jurisdiction (MX or US); --entity must be one of its entities
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  Where the value of a key comes from, for one entity:
    mnemosyne pending explain destino_del_resultado_del_ejercicio --entity "Delaware Inc"
  The same key, for the tenant answer of the United States:
    mnemosyne pending explain destino_del_resultado_del_ejercicio --jurisdiction US --entity "Delaware Inc"
  The five links as JSON, for a script:
    mnemosyne pending explain zona_horaria --json
```

## `mnemosyne login` (alias: entrar)

```
Usage: mnemosyne login|entrar [options]

Signs in with your identity provider (OIDC)

Options:
  --device    Use the device-code flow (SSH, server without a browser)
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

Examples:
  # Sign in with a browser.
  mnemosyne login
  # On a server reached over SSH, with no browser to open.
  mnemosyne login --device
```

## `mnemosyne logout` (alias: salir)

```
Usage: mnemosyne logout|salir [options]

Deletes the stored credential

Options:
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

Examples:
  # Delete the credential stored on this machine.
  mnemosyne logout
```

## `mnemosyne whoami` (alias: quien)

```
Usage: mnemosyne whoami|quien [options]

Shows the active credential and its validity

Options:
  -h, --help  display help for command

Examples:
  # Which credential is active, and how long it is good for.
  mnemosyne whoami
```

## `mnemosyne doctor`

```
Usage: mnemosyne doctor [options]

Diagnoses system health: DB, migrations, provider, credentials, isolation

Options:
  --json      JSON output for scripts
  -h, --help  display help for command
```

## `mnemosyne memory` (alias: memoria)

```
Usage: mnemosyne memory|memoria [options] [command]

Firm precedents: what the AI learned and you control

Options:
  -e, --entity <idOrName>                    Legal entity
  -t, --tenant <id>                          Tenant
  -b, --search <text>                        Filter by text
  --all                                      Include retired ones
  --conflicts                                Only the precedents that contradict each other, and how to resolve them
  --json                                     JSON output
  -h, --help                                 display help for command

Commands:
  teach|enseña [options] <rule> <criterion>  Seeds a firm criterion without waiting for the AI to ask
  correct|corrige [options] <id> <answer>    Changes the answer of a precedent (the previous one stays in the history)
  retire|retira [options] <id>               The AI stops using this precedent (not deleted: the history remains)
  restore|restaura [options] <id>            Reactivates a retired precedent
```

### `mnemosyne memory teach` (alias: enseña, ensena)

```
Usage: mnemosyne memory teach|enseña [options] <rule> <criterion>

Seeds a firm criterion without waiting for the AI to ask

Arguments:
  rule                The situation, e.g. "Telmex invoices"
  criterion           What to do, e.g. "they go to 6130 Utilities"

Options:
  -u, --user <email>  Who teaches it
  --topic <slug>      Topic for grouping precedents
  -y, --yes           skip the confirmation prompt
  -h, --help          display help for command
```

### `mnemosyne memory correct` (alias: corrige)

```
Usage: mnemosyne memory correct|corrige [options] <id> <answer>

Changes the answer of a precedent (the previous one stays in the history)

Arguments:
  id                  Precedent id
  answer              The correct answer

Options:
  -u, --user <email>  Who corrects
  -y, --yes           skip the confirmation prompt
  -h, --help          display help for command
```

### `mnemosyne memory retire` (alias: retira, retirar)

```
Usage: mnemosyne memory retire|retira [options] <id>

The AI stops using this precedent (not deleted: the history remains)

Arguments:
  id                  Precedent id

Options:
  -u, --user <email>  Who retires it
  --reason <text>     Why it no longer applies (kept in the precedent history)
  -y, --yes           skip the confirmation prompt
  -h, --help          display help for command
```

### `mnemosyne memory restore` (alias: restaura)

```
Usage: mnemosyne memory restore|restaura [options] <id>

Reactivates a retired precedent

Arguments:
  id          Precedent id

Options:
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command
```

## `mnemosyne prompt-size` (alias: tamano-prompt)

```
Usage: mnemosyne prompt-size|tamano-prompt [options]

Offline breakdown of the system prompt and tool schemas (no API calls)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --json                   JSON output
  -h, --help               display help for command
```

## `mnemosyne compact` (alias: compactar)

```
Usage: mnemosyne compact|compactar [options]

Dry-run compaction report for a session transcript (no API calls)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --session <id>           Session id (default: the most recent session)
  --keep <tokens>          Recent tail to keep intact, in tokens (default:
                           "20000")
  --json                   JSON output
  -h, --help               display help for command
```

## `mnemosyne approvals` (alias: aprobaciones)

```
Usage: mnemosyne approvals|aprobaciones [options] [command]

Graduated approval policies for staged writes (once / session / always)

Options:
  -h, --help             display help for command

Commands:
  list [options]         List approval policies of the entity
  grant [options]        Grant a pattern-based approval policy (conservative
                         matching; the floor always wins)
  revoke [options] <id>  Revoke an active approval policy
  help [command]         display help for command
```

### `mnemosyne approvals list`

```
Usage: mnemosyne approvals list [options]

List approval policies of the entity

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --scope <scope>          Filter by scope (draft | external_op)
  --all                    Include revoked policies
  --json                   JSON output
  -h, --help               display help for command
```

### `mnemosyne approvals grant`

```
Usage: mnemosyne approvals grant [options]

Grant a pattern-based approval policy (conservative matching; the floor always
wins)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --scope <scope>          Scope of the policy (draft | external_op)
  --mode <mode>            Policy mode (once | session | always)
  --kind <kind>            Match field: candidate kind. For drafts this is the
                           draft payload's "kind" (or "entry_type") field,
                           falling back to "journal_entry" when absent — kinds
                           in use today: journal_entry (default), payroll
  --max-amount <amount>    Match field: maximum amount authorized (numeric
                           string)
  --provider <provider>    Match field: external provider (e.g. contalink)
  --operation <operation>  Match field: external operation (e.g. create_policy)
  --session <id>           Granting session id (required for --mode session)
  -u, --user <email>       Granting user (required when the tenant has several
                           active users)
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command
```

### `mnemosyne approvals revoke`

```
Usage: mnemosyne approvals revoke [options] <id>

Revoke an active approval policy

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -y, --yes                skip the confirmation prompt
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command
```

## `mnemosyne entity` (alias: entidad)

```
Usage: mnemosyne entity|entidad [options] [command]

Select and inspect the legal entity commands operate on

Options:
  -h, --help                              display help for command

Commands:
  list|listar [options]                   List the active legal entities
  show|ver [options] [idOrName]           Show one entity — with no argument, the one commands would use, and why
  use|usar [options] <idOrName>           Pin the entity that later commands operate on
  create|crear [options] <name>           Create a legal entity with its chart of accounts, roles and payroll mapping
  edit|editar [options] <idOrName>        Set the tax regime, fiscal postal code, IMSS employer registration, CURP or minimum-wage zone of an entity
  risk-premium|prima-riesgo               The work-risk premium of the entity's IMSS employer registration, with its window
  archive|archivar [options] <idOrName>   Archive an entity (never deletes: its ledger has to survive)
  restore|restaurar [options] <idOrName>  Put an archived entity back in service
  unset|limpiar [options]                 Clear the pinned entity; commands go back to requiring --entity
  help [command]                          display help for command
```

### `mnemosyne entity list` (alias: listar)

```
Usage: mnemosyne entity list|listar [options]

List the active legal entities

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Every active company of the firm; the pinned one carries a *.
  mnemosyne entity list
```

### `mnemosyne entity show` (alias: ver)

```
Usage: mnemosyne entity show|ver [options] [idOrName]

Show one entity — with no argument, the one commands would use, and why

Arguments:
  idOrName                                 entity to describe; omit for the active one

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The entity commands would use right now, and why that one.
  mnemosyne entity show
  # One company by RFC, with its tax regime and fiscal postal code.
  mnemosyne entity show GAL150623QK8 --json
```

### `mnemosyne entity use` (alias: usar)

```
Usage: mnemosyne entity use|usar [options] <idOrName>

Pin the entity that later commands operate on

Arguments:
  idOrName                 entity id, tax id, or a fragment of the name

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Pin a company so later commands stop needing --entity.
  mnemosyne entity use GAL150623QK8
```

### `mnemosyne entity create` (alias: crear)

```
Usage: mnemosyne entity create|crear [options] <name>

Create a legal entity with its chart of accounts, roles and payroll mapping

Arguments:
  name                         legal name of the company

Options:
  -e, --entity <idOrName>      legal entity to operate on (defaults to the
                               active one)
  -t, --tenant <id>            tenant (firm) whose data to scope to
  -u, --user <email>           acting user, for attribution and permissions
  --tax-id <id>                RFC (Mexico) or EIN (USA)
  --country <code>             MX or USA (default: "MX")
  --currency <code>            functional currency (defaults to the country's)
  --chart <strategy>           auto | siempre | nunca — whether to seed the base
                               chart (default: "auto")
  --tax-regime <code>          c_RegimenFiscal code: 601, 612, 626…
  --tax-postal-code <cp>       fiscal address postal code (5 digits)
  --file <path>                JSON object with "curp", the CURP of an entity
                               that is a natural person: it never goes on the
                               command line; the payroll CFDI states it
  --minimum-wage-zone <zone>   general | northern_border: minimum-wage area of
                               the workplace, which caps the seniority premium
                               (LFT art. 486)
  --fiscal-year-start <month>  first month of the fiscal year, 1 to 12 (default
                               1); a Mexican entity starts in January (CFF art.
                               11)
  --language <tag>             language the entity gives its users: es-MX or
                               en-US; omit it (or auto) for its jurisdiction's
  --json                       JSON output
  -y, --yes                    skip the confirmation prompt
  -h, --help                   display help for command

Examples:
  # A Mexican company with its c_RegimenFiscal and fiscal postal code.
  mnemosyne entity create "Grupo Alameda SA de CV" --tax-id GAL150623QK8 --tax-regime 601 --tax-postal-code 01000
  # A US company: the EIN, and the functional currency follows the country.
  mnemosyne entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA
  # A US company whose fiscal year runs July to June (year create 2027: July 2026 to June 2027).
  mnemosyne entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA --fiscal-year-start 7
  # A US company whose firm reads Spanish; without --language it is its jurisdiction's, English.
  mnemosyne entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA --language es-MX
  # A natural person: the CURP from a file, {"curp": "…"}, so it never reaches shell history.
  mnemosyne entity create "Xochilt Casas Chávez" --tax-id CACX7605101P8 --tax-regime 612 --tax-postal-code 36257 --file curp.json
```

### `mnemosyne entity edit` (alias: editar)

```
Usage: mnemosyne entity edit|editar [options] <idOrName>

Set the tax regime, fiscal postal code, IMSS employer registration, CURP or
minimum-wage zone of an entity

Arguments:
  idOrName                         entity id, tax id, or a fragment of the name

Options:
  -e, --entity <idOrName>          legal entity to operate on (defaults to the
                                   active one)
  -t, --tenant <id>                tenant (firm) whose data to scope to
  -u, --user <email>               acting user, for attribution and permissions
  --tax-regime <code>              c_RegimenFiscal code: 601, 612, 626…
  --tax-postal-code <cp>           fiscal address postal code (5 digits)
  --imss-registration <number>     IMSS employer registration (registro
                                   patronal), 11 characters, the last its check
                                   digit; the payroll CFDI states it
  --file <path>                    JSON object with "curp", the CURP of an
                                   entity that is a natural person: it never
                                   goes on the command line; the payroll CFDI
                                   states it
  --minimum-wage-zone <zone>       general | northern_border: minimum-wage area
                                   of the workplace, which caps the seniority
                                   premium (LFT art. 486)
  --border-region <region>         northern, southern or none: the border region
                                   of the 8 % VAT credit (incentive decrees, DOF
                                   31-12-2018 and 30-12-2020), with
                                   --border-region-from
  --border-region-from <date>      first day the declared border region applies
                                   (YYYY-MM-DD)
  --border-region-evidence <text>  evidence of a northern or southern region:
                                   the folio or date of the decree's aviso
  --language <tag>                 language the entity gives its users: es-MX or
                                   en-US; auto goes back to its jurisdiction's
  --reason <text>                  justification recorded in the audit trail
  --json                           JSON output
  -y, --yes                        skip the confirmation prompt
  -h, --help                       display help for command

Examples:
  # Declare the regime of an entity created without it.
  mnemosyne entity edit GAL150623QK8 --tax-regime 626 --reason "Tax status certificate 2026"
  # Correct the fiscal postal code only.
  mnemosyne entity edit GAL150623QK8 --tax-postal-code 64000
  # The IMSS employer registration the payroll CFDI states.
  mnemosyne entity edit GAL150623QK8 --imss-registration Y5412345109
  # The language the company gives its users; auto goes back to its jurisdiction's.
  mnemosyne entity edit GAL150623QK8 --language en-US --reason "Foreign parent company"
  # The CURP of an employer that is a natural person, from a file: {"curp": "…"}.
  mnemosyne entity edit CACX7605101P8 --file curp.json
```

### `mnemosyne entity risk-premium` (alias: prima-riesgo)

```
Usage: mnemosyne entity risk-premium|prima-riesgo [options] [command]

The work-risk premium of the entity's IMSS employer registration, with its
window

Options:
  -h, --help                        display help for command

Commands:
  add|agregar [options] <idOrName>  Load one work-risk premium of the
                                    registration: each contribution day of its
                                    window pays it
  list|listar [options] <idOrName>  List the work-risk premiums loaded for the
                                    entity's registration, newest window first
  help [command]                    display help for command
```

#### `mnemosyne entity risk-premium add` (alias: agregar)

```
Usage: mnemosyne entity risk-premium add|agregar [options] <idOrName>

Load one work-risk premium of the registration: each contribution day of its
window pays it

Arguments:
  idOrName                 entity id, tax id, or a fragment of the name

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --kind <kind>            what the premium is: class_mean |
                           annual_determination | imss_rectification
  --since <date>           first day in force (YYYY-MM-DD); a 1 March for a
                           determination or a rectification
  --premium <percent>      the premium in per cent, up to five decimals
                           (1.50000); not for a class mean
  --class <class>          the class of a class mean, I to V; its premium is the
                           table of LSS art. 73
  --until <date>           last day in force, a last day of February; required
                           for a class mean
  --source <text>          the document it comes from: the determination filed,
                           or the IMSS resolution and its folio
  --reason <text>          justification recorded in the audit trail
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  The premium of the annual determination filed in February 2026, in force March 2026 to February 2027:
    mnemosyne entity risk-premium add EKU9003173C9 --kind annual_determination --premium 1.50000 --since 2026-03-01 --source "Annual determination, February 2026"
  The class mean of a new registration, until the February after its first full calendar year:
    mnemosyne entity risk-premium add EKU9003173C9 --kind class_mean --class II --since 2026-11-10 --until 2028-02-29 --source "Employer registration notice"
```

#### `mnemosyne entity risk-premium list` (alias: listar)

```
Usage: mnemosyne entity risk-premium list|listar [options] <idOrName>

List the work-risk premiums loaded for the entity's registration, newest window
first

Arguments:
  idOrName                                 entity id, tax id, or a fragment of the name

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  The premiums of the company and the window of each, as JSON:
    mnemosyne entity risk-premium list EKU9003173C9 --json
```

### `mnemosyne entity archive` (alias: archivar)

```
Usage: mnemosyne entity archive|archivar [options] <idOrName>

Archive an entity (never deletes: its ledger has to survive)

Arguments:
  idOrName                 entity to archive

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Archive a company the firm no longer keeps; its ledger stays.
  mnemosyne entity archive GAL150623QK8 --reason "Engagement ended"
```

### `mnemosyne entity restore` (alias: restaurar)

```
Usage: mnemosyne entity restore|restaurar [options] <idOrName>

Put an archived entity back in service

Arguments:
  idOrName                 archived entity to restore: entity id, tax id, or a
                           fragment of the name

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          justification recorded in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  Bring back a company that was archived; its ledger is as it was left:
    mnemosyne entity restore GAL150623QK8 --reason "Engagement resumed"
```

### `mnemosyne entity unset` (alias: limpiar)

```
Usage: mnemosyne entity unset|limpiar [options]

Clear the pinned entity; commands go back to requiring --entity

Options:
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

Examples:
  # Go back to naming the company on every command.
  mnemosyne entity unset
```

## `mnemosyne tenant` (alias: despacho)

```
Usage: mnemosyne tenant|despacho [options] [command]

Create and list the firms (tenants) of this installation

Options:
  -h, --help                     display help for command

Commands:
  list|listar [options]          List the tenants of this installation, archived
                                 ones included
  create|crear [options] <name>  Create a tenant for a new firm, with its system
                                 account
  help [command]                 display help for command
```

### `mnemosyne tenant list` (alias: listar)

```
Usage: mnemosyne tenant list|listar [options]

List the tenants of this installation, archived ones included

Options:
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Every firm of this installation; the one in session carries a *.
  mnemosyne tenant list
```

### `mnemosyne tenant create` (alias: crear)

```
Usage: mnemosyne tenant create|crear [options] <name>

Create a tenant for a new firm, with its system account

Arguments:
  name                  name of the firm

Options:
  --subdomain <handle>  unique handle of the firm (derived from the name when
                        omitted)
  --json                JSON output
  -y, --yes             skip the confirmation prompt
  -h, --help            display help for command

Examples:
  # A second firm on the same installation; its id goes to --tenant afterwards.
  mnemosyne tenant create "Despacho Alameda"
  # Name the handle yourself when the derived one is taken.
  mnemosyne tenant create "Despacho Alameda" --subdomain alameda-norte --json
```

## `mnemosyne user` (alias: usuario)

```
Usage: mnemosyne user|usuario [options] [command]

Create, list and archive the logins of a firm, without a terminal

Options:
  -h, --help                          display help for command

Commands:
  list|listar [options]               List the users of the firm, archived ones
                                      included
  create|crear [options]              Create a user with one role of the
                                      catalog; the password comes from stdin,
                                      the environment or a hidden prompt
  archive|archivar [options] <email>  Archive a user: it can no longer sign in,
                                      and nothing it did is erased
  help [command]                      display help for command
```

### `mnemosyne user list` (alias: listar)

```
Usage: mnemosyne user list|listar [options]

List the users of the firm, archived ones included

Options:
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  mnemosyne user list
  mnemosyne user list --status archived --json
```

### `mnemosyne user create` (alias: crear)

```
Usage: mnemosyne user create|crear [options]

Create a user with one role of the catalog; the password comes from stdin, the
environment or a hidden prompt

Options:
  -t, --tenant <id>   tenant (firm) whose data to scope to
  --email <address>   email address the user signs in with
  --role <name>       role of src/auth/roles.ts (owner, admin, controller,
                      contador, revisor, auditor, viewer) or its alias
  --password-stdin    read the password from stdin (never pass it as an
                      argument)
  -u, --user <email>  who makes the change and signs it (email); needed when the
                      firm has several users and no session is open
  --json              JSON output
  -y, --yes           skip the confirmation prompt
  -h, --help          display help for command

Examples:
  # From a script, the password piped on stdin: printf '%s' "$PASSWORD" | …
  mnemosyne user create --email ana@example.com --role contador --password-stdin
  # Or with MNEMOSYNE_USER_PASSWORD set in the environment.
  mnemosyne user create --email ana@example.com --role viewer
```

### `mnemosyne user archive` (alias: archivar, disable, desactivar)

```
Usage: mnemosyne user archive|archivar [options] <email>

Archive a user: it can no longer sign in, and nothing it did is erased

Arguments:
  email               email of the user to archive

Options:
  -t, --tenant <id>   tenant (firm) whose data to scope to
  -u, --user <email>  who makes the change and signs it (email); needed when the
                      firm has several users and no session is open
  -y, --yes           skip the confirmation prompt
  --reason <text>     justification recorded in the audit trail (required)
  -h, --help          display help for command

Examples:
  mnemosyne user archive ana@example.com --reason "left the firm"
```

## `mnemosyne payment` (alias: pago)

```
Usage: mnemosyne payment|pago [options] [command]

Vendor payments: record cash that already left the bank and settle the bill it
pays

Options:
  -h, --help                              display help for command

Commands:
  create|crear [options] <bill>           Record a payment made against a bill and recognize the IVA it was holding
  apply|aplicar [options] <payment>       Apply an existing payment to specific bills: partial, with discount, or short-paid
  unapply|desaplicar [options] <payment>  Unapply a payment from a bill as a NEW dated event: the bill is owed again, the cash goes back on account
  reverse|reversar [options] <payment>    Reverse a payment that came back: mirrors every entry it posted, dated; its bills are owed again
  show|ver [options] <payment>            Show a vendor payment: its applications with the day of each, withholdings, bank reference and ledger entry
  trace|rastro                            The payment trace of a registered payment: its cheque, and the account and bank the money went to
  help [command]                          display help for command
```

### `mnemosyne payment create` (alias: crear)

```
Usage: mnemosyne payment create|crear [options] <bill>

Record a payment made against a bill and recognize the IVA it was holding

Arguments:
  bill                      bill number, vendor invoice number or id

Options:
  --amount <amount>         amount, in the document currency
  --date <date>             value date (YYYY-MM-DD); defaults to today
  --method <method>         cash, check, ach, wire, spei, credit_card,
                            debit_card or other; required, never assumed: a
                            terminal asks for it
  --bank <account>          bank account name or id; without it, the entity's
                            only one (in cash, its only cash box); with several,
                            it is refused
  --json                    JSON output
  --check-number <number>   cheque number; only valid with --method check
  --to-account <number>     account that received the money (CtaDest of the SAT
                            voucher)
  --to-bank <code>          destination bank key from the SAT c_Banco catalogue
                            (3 digits)
  --to-foreign-bank <name>  destination bank name when it is a foreign one
  --discount <amount>       early-payment discount taken
  --memo <text>             note stored with the payment
  --bank-amount <amount>    what the bank took, in the currency of the bank
                            account, when that is not the payment's: the gap
                            against the bill's rate is realized FX
                            (fx_payment_through_other_currency_account =
                            bank_amount)
  -e, --entity <idOrName>   legal entity to operate on (defaults to the active
                            one)
  -t, --tenant <id>         tenant (firm) whose data to scope to
  -u, --user <email>        acting user, for attribution and permissions
  -y, --yes                 skip the confirmation prompt
  --dry-run                 compute and show the full effect; write nothing and
                            call nothing external
  --idempotency-key <key>   client dedupe key, stored on success: a retry with
                            the same key and payload returns the recorded result
  -h, --help                display help for command

Examples:
  # Record a transfer that already left the bank, against one approved bill.
  mnemosyne payment create BILL-2026-00007 --amount 16820.00 --date 2026-07-31 --method spei
  # Pay early and take the discount the terms allow: 820.00 of liability that no cash extinguishes.
  mnemosyne payment create BILL-2026-00007 --amount 16000.00 --method spei --discount 820.00 --memo "Pronto pago 2/10 Net 30"
  # A cheque: the IVA of the bill waits until the bank cashes it.
  mnemosyne payment create BILL-2026-00007 --amount 16820.00 --method check --check-number 0001234
  # See the effect on the bill and on the ledger, writing nothing.
  mnemosyne payment create BILL-2026-00007 --amount 16820.00 --method spei --dry-run
```

### `mnemosyne payment apply` (alias: aplicar)

```
Usage: mnemosyne payment apply|aplicar [options] <payment>

Apply an existing payment to specific bills: partial, with discount, or
short-paid

Arguments:
  payment                    payment number or id whose on-account balance is to
                             be applied

Options:
  --bill <ref...>            bill to apply to; repeat it, paired in order with
                             --amount
  --amount <amount...>       amount applied to the bill in the same position
  --discount <amount...>     early-payment discount for the bill in the same
                             position
  --mode <mode>              partial (leave the rest open) or residual (close it
                             short) (default: "partial")
  --short-pay-reason <text>  why the unpaid balance is being written off;
                             required by --mode residual
  --date <date>              day of the application (YYYY-MM-DD), which dates
                             its entry, the application and the bill's last
                             payment; defaults to today in the entity's time
                             zone
  --json                     JSON output
  -e, --entity <idOrName>    legal entity to operate on (defaults to the active
                             one)
  -t, --tenant <id>          tenant (firm) whose data to scope to
  -u, --user <email>         acting user, for attribution and permissions
  -y, --yes                  skip the confirmation prompt
  --dry-run                  compute and show the full effect; write nothing and
                             call nothing external
  --idempotency-key <key>    NOT honored by this command yet: a retry writes
                             again instead of returning the recorded result
  -h, --help                 display help for command

Examples:
  # Split one transfer across two open bills. --bill and --amount pair up IN ORDER.
  mnemosyne payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 12000.00 --bill BILL-2026-00011 --amount 8500.00
  # Apply less than the balance and leave the bill open for the rest.
  mnemosyne payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 9000.00 --mode partial
  # Close a bill short: what is unpaid stops being owed, so it needs a written reason.
  mnemosyne payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 15900.00 --mode residual --short-pay-reason "Nota de credito que el proveedor nunca emitio"
  # Dated: the entry, the application and the bill's last payment carry May 10, and so does the IVA it credits.
  mnemosyne payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 12000.00 --date 2026-05-10
```

### `mnemosyne payment unapply` (alias: desaplicar)

```
Usage: mnemosyne payment unapply|desaplicar [options] <payment>

Unapply a payment from a bill as a NEW dated event: the bill is owed again, the
cash goes back on account

Arguments:
  payment                  payment number or id

Options:
  --bill <ref>             the bill to unapply from
  --reason <text>          why: it lands in the audit trail
  --date <date>            date of the unapply, for the closed row and its entry
                           (YYYY-MM-DD); defaults to today in the entity's time
                           zone
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # A duplicated transfer landed on the wrong bill: undo it today, the bill is owed again.
  mnemosyne payment unapply VPMT-2026-00020 --bill BILL-2026-00007 --reason "Duplicate SPEI transfer"
  # Date it inside the month still being closed, and look first.
  mnemosyne payment unapply VPMT-2026-00020 --bill BILL-2026-00007 --reason "Duplicate SPEI transfer" --date 2026-07-31 --dry-run
```

### `mnemosyne payment reverse` (alias: reversar)

```
Usage: mnemosyne payment reverse|reversar [options] <payment>

Reverse a payment that came back: mirrors every entry it posted, dated; its
bills are owed again

Arguments:
  payment                  payment number or id

Options:
  --reason <text>          why: it lands in the audit trail
  --date <date>            date of the reversal, for its mirrors and the closed
                           rows (YYYY-MM-DD); defaults to today
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # The duplicated transfer came back: look first, then undo the payment on the day it returned.
  mnemosyne payment reverse VPMT-2026-00020 --reason "Duplicate SPEI transfer returned" --date 2026-07-31 --dry-run
  mnemosyne payment reverse VPMT-2026-00020 --reason "Duplicate SPEI transfer returned" --date 2026-07-31
```

### `mnemosyne payment show` (alias: ver)

```
Usage: mnemosyne payment show|ver [options] <payment>

Show a vendor payment: its applications with the day of each, withholdings, bank
reference and ledger entry

Arguments:
  payment                                  payment number (VPMT-2026-00019) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  One payment, with the day of each application and what its bills withheld:
    mnemosyne payment show VPMT-2026-00019
  As JSON, for a script that reads those days:
    mnemosyne payment show VPMT-2026-00019 --json
```

### `mnemosyne payment trace` (alias: rastro)

```
Usage: mnemosyne payment trace|rastro [options] [command]

The payment trace of a registered payment: its cheque, and the account and bank
the money went to

Options:
  -h, --help                            display help for command

Commands:
  record|registrar [options] <payment>  Complete the empty trace fields of a
                                        registered payment from its evidence:
                                        only empty fields, audited, posts
                                        nothing
  help [command]                        display help for command
```

#### `mnemosyne payment trace record` (alias: registrar)

```
Usage: mnemosyne payment trace record|registrar [options] <payment>

Complete the empty trace fields of a registered payment from its evidence: only
empty fields, audited, posts nothing

Arguments:
  payment                   payment number or id

Options:
  -e, --entity <idOrName>   legal entity to operate on (defaults to the active
                            one)
  -t, --tenant <id>         tenant (firm) whose data to scope to
  -u, --user <email>        acting user, for attribution and permissions
  --check-number <number>   cheque number; only for a payment made by cheque
  --to-account <number>     account that received the money (CtaDest of the SAT
                            voucher)
  --to-bank <code>          destination bank key from the SAT c_Banco catalogue
                            (3 digits)
  --to-foreign-bank <name>  destination bank name when it is a foreign one
  --bank <account>          bank account (name or id) the payment went out of;
                            only one that posts to the ledger account its entry
                            moved
  --reason <text>           justification recorded in the audit trail (required)
  --json                    JSON output
  -y, --yes                 skip the confirmation prompt
  --dry-run                 compute and show the full effect; write nothing and
                            call nothing external
  --idempotency-key <key>   not needed: this command already deduplicates on the
                            state it writes; accepted and ignored
  -h, --help                display help for command

Examples:
  # A SPEI recorded without its destination: complete it from the transfer receipt.
  mnemosyne payment trace record VPMT-2026-00001 --to-account 002180001122334455 --to-bank 002 --reason "SPEI receipt OP-0511"
  # A cheque recorded without its number: look first, then complete it from the stub.
  mnemosyne payment trace record VPMT-2026-00002 --check-number 000123 --dry-run
  mnemosyne payment trace record VPMT-2026-00002 --check-number 000123 --reason "Cheque stub on file"
  # Paid without --bank: link the account it went out of; it must post to the ledger account the entry moved.
  mnemosyne payment trace record VPMT-2026-00003 --bank "Operativa BBVA" --reason "November bank statement"
```

## `mnemosyne vendor-credit` (alias: nota-credito-proveedor)

```
Usage: mnemosyne vendor-credit|nota-credito-proveedor [options] [command]

Received credit notes (a vendor's CFDI type E) and their application to bills

Options:
  -h, --help                           display help for command

Commands:
  unapply|desaplicar [options] <note>  Undo a received credit note's application
                                       on a bill: the mirror of its entry, and
                                       the bill owes what the note took, with
                                       its VAT
  help [command]                       display help for command
```

### `mnemosyne vendor-credit unapply` (alias: desaplicar)

```
Usage: mnemosyne vendor-credit unapply|desaplicar [options] <note>

Undo a received credit note's application on a bill: the mirror of its entry,
and the bill owes what the note took, with its VAT

Arguments:
  note                     UUID of the received credit note (its CFDI)

Options:
  --bill <ref>             the bill the note lowered: bill number, vendor
                           invoice number or id
  --reason <text>          why it is undone; it goes to the mirror and to the
                           audit trail
  --date <date>            date of the undo and of its mirror (YYYY-MM-DD,
                           default today); never before the note
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

The mirror takes back every line of the note's entry: the cost, the VAT it took out of 1135 and the VAT it took out of 1130. The bill owes the note's total again, never above its own total, and can then be voided with `bill void`. It cancels nothing before the SAT.
The inbox does not post the note again on its own. If it was undone by mistake, ask for it: `bill inbox run <id> --reason "<why>"`, with the id this command prints.

Examples:
  See the mirror it would post, writing nothing:
    mnemosyne vendor-credit unapply 9F2C61B8-4E0A-4C5B-9D1E-2B7A3C4D5E6F --bill BILL-2026-00007 --reason "Note cancelled by the vendor" --dry-run
  Undo it on the last day of September:
    mnemosyne vendor-credit unapply 9F2C61B8-4E0A-4C5B-9D1E-2B7A3C4D5E6F --bill BILL-2026-00007 --reason "Note cancelled by the vendor" --date 2026-09-30
```

## `mnemosyne account` (alias: cuenta)

```
Usage: mnemosyne account|cuenta [options] [command]

Chart of accounts: inspect, create and retire accounts

Options:
  -h, --help                             display help for command

Commands:
  list|listar [options] [search]         List accounts, filtered by type, state, parent or free text
  show|ver [options] <code>              Show one account with its parent, flags and lifetime activity
  create|crear [options] <code> <name>   Create an account
  edit|editar [options] <code>           Change an account name, description, subtype or statement caption
  archive|archivar [options] <code>      Retire an account from active use (never deletes; requires zero balance unless --force)
  set|fijar [options] <code> <pairs...>  Set the governance flags of an account (who may post to it, and how)
  balance|saldo                          Balances of one account, decomposed by fiscal period
  role|rol                               Semantic account roles (cxc, banco, iva_acreditable…) that automatic posting reads
  map|mapeo                              Statutory mappings per account: SAT agrupador (Anexo 24), US tax line, IFRS
  restore|restaurar [options] <code>     Put a retired account back in service
  help [command]                         display help for command
```

### `mnemosyne account list` (alias: listar)

```
Usage: mnemosyne account list|listar [options] [search]

List accounts, filtered by type, state, parent or free text

Arguments:
  search                                   match against code or name

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --type <type>                            account type: asset, liability, equity, revenue, expense, contra_asset, contra_liability, contra_equity
  --parent <code>                          only children of this account code
  --inactive                               show inactive accounts instead of active ones
  -h, --help                               display help for command

Examples:
  # Every active expense account.
  mnemosyne account list --type expense
  # The children of Caja y Bancos (1110), which is where bank accounts hang.
  mnemosyne account list --parent 1110
  # Retired accounts only, as CSV.
  mnemosyne account list --inactive --format csv
```

### `mnemosyne account show` (alias: ver)

```
Usage: mnemosyne account show|ver [options] <code>

Show one account with its parent, flags and lifetime activity

Arguments:
  code                                     account code or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --no-balance                             skip the lifetime activity lookup
  -h, --help                               display help for command

Examples:
  # One account with its parent, its governance flags and its lifetime activity.
  mnemosyne account show 1130
  # Skip the balance lookup, which is the slow part.
  mnemosyne account show 1130 --no-balance
```

### `mnemosyne account create` (alias: crear)

```
Usage: mnemosyne account create|crear [options] <code> <name>

Create an account

Arguments:
  code                     account code, unique within the entity
  name                     account name

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --type <type>            account type: asset, liability, equity, revenue,
                           expense, contra_asset, contra_liability,
                           contra_equity
  --normal-balance <side>  debit or credit (defaults from the type)
  --parent <code>          parent account code
  --currency <code>        restrict the account to one currency (3 letters)
  --subtype <name>         account subtype
  --fs-category <name>     financial-statement caption
  --description <text>     description
  --header                 a grouping node: it accepts no manual entries
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # A new expense account hanging off Gastos de Administracion (6100).
  mnemosyne account create 6150 "Mantenimiento de oficina" --type expense --parent 6100
  # A grouping node: --header means it accepts no manual entries.
  mnemosyne account create 1250 "Activo Intangible" --type asset --parent 1200 --header
```

### `mnemosyne account edit` (alias: editar)

```
Usage: mnemosyne account edit|editar [options] <code>

Change an account name, description, subtype or statement caption

Arguments:
  code                     account code or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --name <text>            new name
  --description <text>     new description
  --subtype <name>         new subtype
  --fs-category <name>     new financial-statement caption
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Rename an account. Its code, its type and its normal balance do not change here.
  mnemosyne account edit 6150 --name "Mantenimiento y conservacion"
  # Move it to another financial-statement caption.
  mnemosyne account edit 6150 --fs-category operating_expenses --subtype operating_expense
```

### `mnemosyne account archive` (alias: archivar, deactivate, desactivar)

```
Usage: mnemosyne account archive|archivar [options] <code>

Retire an account from active use (never deletes; requires zero balance unless
--force)

Arguments:
  code                     account code or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --force                  override a blocking validation (closed period, lock
                           date, duplicate); requires --reason
  --dry-run                run the checks and report, without writing
  -y, --yes                skip the confirmation prompt
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Retire an account. It is an undo verb, so --reason is required and audited.
  mnemosyne account archive 6150 --reason "Sustituida por 6151 en el catalogo del despacho"
  # Run the checks and report first; --dry-run needs no reason because it writes nothing.
  mnemosyne account archive 6150 --dry-run
```

### `mnemosyne account set` (alias: fijar)

```
Usage: mnemosyne account set|fijar [options] <code> <pairs...>

Set the governance flags of an account (who may post to it, and how)

Arguments:
  code                     account code or id
  pairs                    key=value: allow-manual, header, control-account,
                           require-subsidiary, currency, monetary,
                           cash-flow-activity, income-statement-category,
                           iva-credit, cash-flow-interest

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --dry-run                validate and report, without writing
  --reason <text>          why these flags change; recorded in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Make receivables a control account whose detail lives in the subledger.
  mnemosyne account set 1120 control-account=true require-subsidiary=true
  # Restrict the dollar bank account to USD, validating before writing.
  mnemosyne account set 1112 currency=USD --dry-run
  # A dollar advance is not a monetary item: it keeps its historical rate at the close.
  mnemosyne account set 1150 monetary=false
  # The VAT paid on this expense serves only exempt acts: never credited (LIVA art. 5o. fr. V inc. b).
  mnemosyne account set 6300 iva-credit=exempt_only --reason "Gasto exclusivo de la renta de casa habitacion"
  # Interest earned on bank deposits: on NIF books the cash-flow statement presents it in investing (NIF B-2).
  mnemosyne account set 4310 cash-flow-interest=received
```

### `mnemosyne account balance` (alias: saldo)

```
Usage: mnemosyne account balance|saldo [options] [command]

Balances of one account, decomposed by fiscal period

Options:
  -h, --help                 display help for command

Commands:
  show|ver [options] <code>  Beginning, debits, credits and ending by period,
                             with the period status
  help [command]             display help for command
```

#### `mnemosyne account balance show` (alias: ver)

```
Usage: mnemosyne account balance show|ver [options] <code>

Beginning, debits, credits and ending by period, with the period status

Arguments:
  code                                     account code or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          only this period: 2026-07, its id, or part of its name
  --as-of <date>                           only the period containing this date (YYYY-MM-DD)
  -h, --help                               display help for command

Examples:
  # The bank account period by period: beginning, debits, credits, ending.
  mnemosyne account balance show 1111
  # Only the period that contains a date.
  mnemosyne account balance show 1111 --as-of 2026-07-31
```

### `mnemosyne account role` (alias: rol)

```
Usage: mnemosyne account role|rol [options] [command]

Semantic account roles (cxc, banco, iva_acreditable…) that automatic posting
reads

Options:
  -h, --help                         display help for command

Commands:
  list|listar [options]              Each role and the account it points to,
                                     default and qualified variants
  set|fijar [options] <role> <code>  Repoint a role to another account, or
                                     create a qualified variant
  seed|sembrar [options]             Create the missing base accounts and map
                                     every unmapped role (never overwrites a
                                     manual choice)
  sync|sincronizar [options]         Point the withholding roles at the accounts
                                     withholding_accounts_layout chooses,
                                     creating the missing ones
  help [command]                     display help for command
```

#### `mnemosyne account role list` (alias: listar)

```
Usage: mnemosyne account role list|listar [options]

Each role and the account it points to, default and qualified variants

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --role <name>                            only this role
  --qualifier <q>                          only this qualified variant
  -h, --help                               display help for command

Examples:
  # Every semantic role and the account automatic posting will use for it.
  mnemosyne account role list
  # Just the creditable-VAT role.
  mnemosyne account role list --role iva_acreditable
```

#### `mnemosyne account role set` (alias: fijar)

```
Usage: mnemosyne account role set|fijar [options] <role> <code>

Repoint a role to another account, or create a qualified variant

Arguments:
  role                     one of: activo_fijo, ajuste_inventario,
                           anticipo_clientes, anticipo_proveedores, banco,
                           comision_bancaria… (see role list)
  code                     account code the role should point to

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --qualifier <q>          per-context variant (NULL = the default mapping)
  --note <text>            why this role points here
  --dry-run                validate and report, without writing
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Repoint the creditable-VAT role at another account.
  mnemosyne account role set iva_acreditable 1130 --note "Catalogo del despacho"
  # Validate the change without writing it.
  mnemosyne account role set banco 1111 --dry-run
```

#### `mnemosyne account role seed` (alias: sembrar)

```
Usage: mnemosyne account role seed|sembrar [options]

Create the missing base accounts and map every unmapped role (never overwrites a
manual choice)

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Create the base accounts that are missing and map every UNMAPPED role.
  # It never overwrites a role someone pointed by hand.
  mnemosyne account role seed
  # Do it on a named entity instead of the active one.
  mnemosyne account role seed --entity "Molinos del Bajio SA de CV"
```

#### `mnemosyne account role sync` (alias: sincronizar)

```
Usage: mnemosyne account role sync|sincronizar [options]

Point the withholding roles at the accounts withholding_accounts_layout chooses,
creating the missing ones

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --dry-run                show the plan, without writing
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # What would move for the withholding layout the panel chose, without writing.
  mnemosyne account role sync --dry-run
  # Create the missing accounts and repoint the roles, audited.
  mnemosyne account role sync --entity "Molinos del Bajio SA de CV"
```

### `mnemosyne account map` (alias: mapeo)

```
Usage: mnemosyne account map|mapeo [options] [command]

Statutory mappings per account: SAT agrupador (Anexo 24), US tax line, IFRS

Options:
  -h, --help                        display help for command

Commands:
  set|fijar [options] <code>        Map the account to a statutory scheme value
  list|listar [options]             Every active account with its statutory
                                    mappings
  import|importar [options] <file>  Bulk-load a statutory scheme from CSV — the
                                    heaviest setup task of a Mexican firm
  check|verificar [options]         Coverage gate before the Anexo 24 catalog
                                    XML: which accounts still lack a mapping
  help [command]                    display help for command
```

#### `mnemosyne account map set` (alias: fijar)

```
Usage: mnemosyne account map set|fijar [options] <code>

Map the account to a statutory scheme value

Arguments:
  code                     account code or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --scheme <name>          scheme: sat-agrupador, us-tax-line, ifrs
  --value <v>              the code in that scheme; empty clears the mapping
  --year <y>               fiscal year whose SAT catalog validates the code
                           (default: today's)
  --dry-run                validate and report, without writing
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Give the creditable-VAT account its SAT agrupador code (Anexo 24).
  mnemosyne account map set 1130 --scheme sat-agrupador --value 118.01
  # Clear a mapping: an empty --value.
  mnemosyne account map set 1130 --scheme sat-agrupador --value ""
```

#### `mnemosyne account map list` (alias: listar)

```
Usage: mnemosyne account map list|listar [options]

Every active account with its statutory mappings

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --scheme <name>                          project only this scheme
  -h, --help                               display help for command

Examples:
  # Every active account with its statutory mappings.
  mnemosyne account map list
  # Only the SAT agrupador column, as CSV.
  mnemosyne account map list --scheme sat-agrupador --format csv
```

#### `mnemosyne account map import` (alias: importar)

```
Usage: mnemosyne account map import|importar [options] <file>

Bulk-load a statutory scheme from CSV — the heaviest setup task of a Mexican
firm

Arguments:
  file                     CSV: code,value (one account per line; comma or
                           semicolon separator)

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --scheme <name>          scheme: sat-agrupador, us-tax-line, ifrs
  --dry-run                parse and resolve everything, write nothing
  --idempotency-key <key>  replay-safe key: the same key with the same file
                           returns the first result
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Parse the CSV (one "code,value" per line) and resolve every account; write nothing.
  mnemosyne account map import ./agrupador.csv --scheme sat-agrupador --dry-run
  # Load it for real, replay-safe: the same key and file return the first result.
  mnemosyne account map import ./agrupador.csv --scheme sat-agrupador --idempotency-key agrupador-2026
```

#### `mnemosyne account map check` (alias: verificar)

```
Usage: mnemosyne account map check|verificar [options]

Coverage gate before the Anexo 24 catalog XML: which accounts still lack a
mapping

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --strict                                 treat warnings as blocking (exit 4)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --check <names>                          named checks to run (available: coverage; empty lists them) (default: "coverage")
  --scheme <name>                          scheme to verify (default: "sat-agrupador")
  --level <n>                              retired: the gate no longer measures by account level
  -h, --help                               display help for command

Examples:
  # The coverage gate before any Anexo 24 catalog XML: what still lacks a code.
  mnemosyne account map check --scheme sat-agrupador
  # Same, but exit 4 on any gap so CI can block on it.
  mnemosyne account map check --scheme sat-agrupador --strict
```

### `mnemosyne account restore` (alias: restaurar)

```
Usage: mnemosyne account restore|restaurar [options] <code>

Put a retired account back in service

Arguments:
  code                     account code or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          why the account comes back into service; recorded in
                           the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Put a retired account back in service.
  mnemosyne account restore 6150
  # Do it on a named entity instead of the active one.
  mnemosyne account restore 6150 --entity "Molinos del Bajio SA de CV"
```

## `mnemosyne chart` (alias: catalogo)

```
Usage: mnemosyne chart|catalogo [options] [command]

Chart of accounts: bring a firm catalog in

Options:
  -h, --help                        display help for command

Commands:
  import|importar [options] <file>  Import an Anexo 24 CatalogoCuentas XML,
                                    keeping the firm codes and hierarchy
  help [command]                    display help for command
```

### `mnemosyne chart import` (alias: importar)

```
Usage: mnemosyne chart import|importar [options] <file>

Import an Anexo 24 CatalogoCuentas XML, keeping the firm codes and hierarchy

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --partial                                write even if some rows are left out (default: all or nothing)
  --reason <text>                          why the chart is imported; goes to the audit log
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # See what would be created, writing nothing.
  mnemosyne chart import ./migration/catalogo.xml --entity "Sintetica SA" --dry-run
  mnemosyne chart import ./migration/catalogo.xml --entity "Sintetica SA" --yes
```

## `mnemosyne opening-balance` (alias: saldo-inicial)

```
Usage: mnemosyne opening-balance|saldo-inicial [options] [command]

Opening balances migrated from the Anexo 24 trial balance of the previous system

Options:
  -h, --help                        display help for command

Commands:
  import|importar [options] <file>  Post the opening entry from an Anexo 24
                                    BalanzaComprobacion XML, on its cutoff day,
                                    as the closing balance of the previous
                                    fiscal year, which is born sealed --
                                    irreversible
  check|verificar [options] <file>  Compare the source trial balance against the
                                    ledger on the opening day, to the peso;
                                    exits 4 if they differ
  help [command]                    display help for command
```

### `mnemosyne opening-balance import` (alias: importar)

```
Usage: mnemosyne opening-balance import|importar [options] <file>

Post the opening entry from an Anexo 24 BalanzaComprobacion XML, on its cutoff
day, as the closing balance of the previous fiscal year, which is born sealed --
irreversible

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --subledger <file>                       JSON array with the open documents of the receivable and payable control accounts
  --chart <file>                           the CatalogoCuentas XML of the same migration: its memorandum accounts (8xx) are left out of the entry and named with the source figure
  --foreign-balances <file>                JSON file of the balances in another currency, one per account: account, currency and foreignAmount; the rate follows the policy opening_fx_rate
  --reason <text>                          why the opening is loaded; goes to the audit log
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: the opening is posted and the ledger cannot be undone.
  mnemosyne opening-balance import ./migration/balanza-2025-12.xml --subledger ./migration/open-docs.json --dry-run
  mnemosyne opening-balance import ./migration/balanza-2025-12.xml --subledger ./migration/open-docs.json --yes
  # With the migration's catalog, its memorandum accounts (8xx) get no line in the entry, each one named.
  mnemosyne opening-balance import ./migration/balanza-2025-12.xml --chart ./migration/catalogo.xml --dry-run
  # A dollar bank enters with its dollars too, so the closing revaluation sees the whole balance.
  mnemosyne opening-balance import ./migration/balanza-2025-12.xml --foreign-balances ./migration/dollars.json --dry-run
```

### `mnemosyne opening-balance check` (alias: verificar)

```
Usage: mnemosyne opening-balance check|verificar [options] <file>

Compare the source trial balance against the ledger on the opening day, to the
peso; exits 4 if they differ

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --chart <file>                           the CatalogoCuentas XML of the same migration: its memorandum accounts (8xx) are left out of the footing and named with the source figure
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Exits 0 when the ledger equals the source to the peso, 4 when it does not.
  mnemosyne opening-balance check ./migration/balanza-2025-12.xml
  # With the migration's catalog, its memorandum accounts (8xx) stay out of the footing, each one named.
  mnemosyne opening-balance check ./migration/balanza-2025-12.xml --chart ./migration/catalogo.xml
```

## `mnemosyne entry` (alias: poliza, asiento)

```
Usage: mnemosyne entry|poliza [options] [command]

Journal entries: draft, inspect, validate, post, reverse and void

Options:
  -h, --help                                display help for command

Commands:
  list|listar [options] [search]            Search journal entries by text, account, date, amount, state, type or source
  show|ver [options] <number>               Show one entry with its lines, totals, period and linked reversal
  explain|explicar [options] <number>       Explain why an entry is in the books: the draft or source it came from, who created and posted it, and who approved it
  create|crear [options]                    Create a journal entry — ALWAYS a draft; posting is a separate human step
  check|verificar [options]                 Run the seven NIF validation rules over an entry or a document; writes nothing
  line|renglon                              Ledger lines: from an account balance down to the entries behind it
  preview|previsualizar [options] <number>  The exact account_balances delta this entry would produce, without touching anything
  edit|editar [options] <number>            Edit a DRAFT entry: description, reference, note, date or full line replacement
  export|exportar [options]                 Entries WITH their lines, flat, for audit or migration — no page cap
  import|importar [options] <file>          Stage a file of entries into a batch (returns a batch_id); NEVER touches the ledger
  post|contabilizar [options] <number>      Post ONE entry to the ledger: validates the seven rules, then moves balances
  reverse|reversar [options] <number>       Create the linked posted mirror of an entry (NIF B-1: correct by reversal)
  void|anular [options] <number>            Annul an entry: a draft is marked void, a posted one gets its linked mirror
  trace|rastro                              The payment trace of an entry with no payment behind it: how its money moved
  support|soporte                           The vouchers of an entry: link a CFDI this entity holds, list the links and the hand entries with none
  help [command]                            display help for command
```

### `mnemosyne entry list` (alias: listar)

```
Usage: mnemosyne entry list|listar [options] [search]

Search journal entries by text, account, date, amount, state, type or source

Arguments:
  search                                   text to match in the description or reference

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --type <type...>                         entry type (repeatable)
  --source <name>                          origin subledger: invoice, bill, payroll, manual…
  --account <code>                         only entries with a line on this account
  --min-amount <amount>                    minimum total debits
  --max-amount <amount>                    maximum total debits
  -h, --help                               display help for command

Examples:
  # Every posted entry that touched payables (2110) in July 2026.
  mnemosyne entry list --period 2026-07 --account 2110 --status posted
  # July's bill postings over 50,000 MXN, as CSV for the auditor.
  mnemosyne entry list --source bill --period 2026-07 --min-amount 50000 --format csv
```

### `mnemosyne entry show` (alias: ver)

```
Usage: mnemosyne entry show|ver [options] <number>

Show one entry with its lines, totals, period and linked reversal

Arguments:
  number                                   entry number (JE-2026-00042) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --no-lines                               header only, without the lines
  -h, --help                               display help for command

Examples:
  # The entry with its lines, totals and period.
  mnemosyne entry show JE-2026-00042
  # Header only, as JSON, for a script.
  mnemosyne entry show JE-2026-00042 --no-lines --json
```

### `mnemosyne entry explain` (alias: explicar)

```
Usage: mnemosyne entry explain|explicar [options] <number>

Explain why an entry is in the books: the draft or source it came from, who
created and posted it, and who approved it

Arguments:
  number                                   entry number (JE-2026-00042) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  Why this entry exists, and who answers for it:
    mnemosyne entry explain JE-2026-00042
  The same, for a script:
    mnemosyne entry explain JE-2026-00042 --json
```

### `mnemosyne entry create` (alias: crear)

```
Usage: mnemosyne entry create|crear [options]

Create a journal entry — ALWAYS a draft; posting is a separate human step

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --line <spec...>         a line: "account=6120;debit=45000.00;description=…";
                           repeat for each line. See the key list below
  --file <path>            JSON document with date, type, description and lines
  --date <date>            entry date (YYYY-MM-DD); defaults to today
  --type <type>            entry type: standard, adjusting, correction (default:
                           standard)
  --description <text>     what the entry records
  --reference <text>       external reference (document, folio, memo)
  --dry-run                validate and show the entry that would be drafted;
                           write nothing
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Keys accepted in --line (key=value pairs separated by ";"; "_" and "-" are the same):
  account          chart account CODE the line is posted to (required)
  debit            amount charged to the account; cargo= is the same key
  credit           amount credited to the account; abono= is the same key
  description      the line's own text
  currency         ISO 4217 code of the currency the operation was in (USD); only for a line in another currency
  foreign-amount   amount in that currency; debit= or credit= stays the amount in the books
  exchange-rate    rate of the date of the operation; foreign amount times rate must give the amount in the books to the minor unit
Shortcut, still accepted: <account>:<side>:<amount>[:description], where <side> takes the names of the two amount keys above.


Examples:
  # Accrue July office rent: 45,000.00 charged to 6120, owed on 2110.
  # Each --line is key=value pairs separated by ";" — account= is the CODE
  # from the chart of accounts, and the amount carries no thousands separator.
  mnemosyne entry create --date 2026-07-31 --type adjusting --description "Renta de oficina julio 2026" --line "account=6120;debit=45000.00" --line "account=2110;credit=45000.00"
  # Reclassify a misposted expense; cargo=/abono= are the same keys as debit=/credit=.
  mnemosyne entry create --type correction --description "Reclasificacion de energia electrica" --line "account=6130;cargo=8700.50;description=CFE julio" --line "account=6100;abono=8700.50;description=Sale de gastos de administracion"
  # See exactly what would be drafted, writing nothing.
  mnemosyne entry create --description "Honorarios cobrados en efectivo" --line "account=1110;debit=12000.00" --line "account=4200;credit=12000.00" --dry-run
  # Shortcut, still accepted: <account>:<debit|credit>:<amount>[:description].
  mnemosyne entry create --description "Honorarios cobrados en efectivo" --line "1110:debit:12000.00" --line "4200:credit:12000.00" --dry-run
```

### `mnemosyne entry check` (alias: verificar)

```
Usage: mnemosyne entry check|verificar [options]

Run the seven NIF validation rules over an entry or a document; writes nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --entry <number>                         an existing entry, by number or id
  --file <path>                            a JSON entry document that does not exist yet
  -h, --help                               display help for command

Examples:
  # Run the seven NIF rules over a draft that already exists.
  mnemosyne entry check --entry JE-2026-00042
  # Validate a document that has not been created yet; warnings block (exit 4).
  mnemosyne entry check --file ./polizas/ajuste-julio.json --strict
```

### `mnemosyne entry line` (alias: renglon)

```
Usage: mnemosyne entry line|renglon [options] [command]

Ledger lines: from an account balance down to the entries behind it

Options:
  -h, --help                    display help for command

Commands:
  list|listar [options] <code>  Posted lines of one account, each with the entry
                                it belongs to
  help [command]                display help for command
```

#### `mnemosyne entry line list` (alias: listar)

```
Usage: mnemosyne entry line list|listar [options] <code>

Posted lines of one account, each with the entry it belongs to

Arguments:
  code                                     account code

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Every posted line on the peso bank account during July 2026.
  # This leaf filters by DATE RANGE; --period is not the flag it reads.
  mnemosyne entry line list 1111 --since 2026-07-01 --until 2026-07-31
  # The receivables control account over a quarter, newest 50 rows.
  mnemosyne entry line list 1120 --since 2026-07-01 --until 2026-09-30 --limit 50
```

### `mnemosyne entry preview` (alias: previsualizar)

```
Usage: mnemosyne entry preview|previsualizar [options] <number>

The exact account_balances delta this entry would produce, without touching
anything

Arguments:
  number                                   entry number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The exact account_balances delta this draft would produce, before posting.
  mnemosyne entry preview JE-2026-00042
  # The same, as JSON, to diff two candidate drafts in a script.
  mnemosyne entry preview JE-2026-00042 --json
```

### `mnemosyne entry edit` (alias: editar)

```
Usage: mnemosyne entry edit|editar [options] <number>

Edit a DRAFT entry: description, reference, note, date or full line replacement

Arguments:
  number                   entry number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --description <text>     new description
  --reference <text>       new external reference
  --note <text>            new note
  --date <date>            new entry date (YYYY-MM-DD)
  --line <spec...>         replace ALL lines:
                           "account=6120;debit=45000.00;description=…" (key list
                           in entry create --help)
  --file <path>            JSON document whose date/description/reference/lines
                           replace the draft
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Correct the description and the external reference of a draft.
  mnemosyne entry edit JE-2026-00042 --description "Renta de oficina julio 2026" --reference "Contrato ARR-2024-11"
  # Replace ALL the lines: what you pass IS the entry, not an addition to it.
  mnemosyne entry edit JE-2026-00042 --line "account=6120;debit=46500.00" --line "account=2110;credit=46500.00"
```

### `mnemosyne entry export` (alias: exportar)

```
Usage: mnemosyne entry export|exportar [options]

Entries WITH their lines, flat, for audit or migration — no page cap

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Every entry of July 2026 with its lines, flat, for the auditor.
  mnemosyne entry export --period 2026-07 --format csv --output polizas-2026-07.csv
  # A date range as NDJSON, one line per row, to pipe into another tool.
  mnemosyne entry export --since 2026-07-01 --until 2026-07-31 --format ndjson
```

### `mnemosyne entry import` (alias: importar)

```
Usage: mnemosyne entry import|importar [options] <file>

Stage a file of entries into a batch (returns a batch_id); NEVER touches the
ledger

Arguments:
  file                     file of journal entries to stage

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --layout <name>          file layout: csv, ndjson
                           (contpaqi/aspel/iif/sat-polizas: no parser yet)
                           (default: "csv")
  --dry-run                parse and report, stage nothing
  --idempotency-key <key>  replay-safe key: the same key with the same file
                           returns the first batch
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Read the file and report what it holds; stage nothing.
  mnemosyne entry import ./polizas-julio.csv --dry-run
  # Stage it into a batch. Replaying the same key and file returns that batch.
  mnemosyne entry import ./polizas-julio.csv --layout csv --idempotency-key cierre-julio-2026
```

### `mnemosyne entry post` (alias: contabilizar)

```
Usage: mnemosyne entry post|contabilizar [options] <number>

Post ONE entry to the ledger: validates the seven rules, then moves balances

Arguments:
  number                   entry number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # Post one draft to the ledger, after the confirmation prompt.
  mnemosyne entry post JE-2026-00042
  # Validate and show the effect without moving a balance.
  mnemosyne entry post JE-2026-00042 --dry-run
  # Unattended, replay-safe: the same key returns the first run's result.
  mnemosyne entry post JE-2026-00042 --yes --idempotency-key cierre-julio-2026-je42
```

### `mnemosyne entry reverse` (alias: reversar)

```
Usage: mnemosyne entry reverse|reversar [options] <number>

Create the linked posted mirror of an entry (NIF B-1: correct by reversal)

Arguments:
  number                   the POSTED entry to reverse

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --date <date>            date of the mirror entry (YYYY-MM-DD); defaults to
                           today
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # NIF B-1: correct a posted entry by its mirror, dated today. --reason is required.
  mnemosyne entry reverse JE-2026-00042 --reason "Cuenta de gasto equivocada"
  # Date the mirror into the period being closed instead of today.
  mnemosyne entry reverse JE-2026-00042 --date 2026-07-31 --reason "Reclasificacion del cierre de julio"
```

### `mnemosyne entry void` (alias: anular)

```
Usage: mnemosyne entry void|anular [options] <number>

Annul an entry: a draft is marked void, a posted one gets its linked mirror

Arguments:
  number                   entry number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --date <date>            date of the mirror of a POSTED entry (YYYY-MM-DD);
                           defaults to today in the entity's time zone
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # A DRAFT is simply marked void.
  mnemosyne entry void JE-2026-00043 --reason "Capturada por duplicado"
  # A POSTED one gets its linked mirror instead; --dry-run says which of the two happens.
  mnemosyne entry void JE-2026-00042 --dry-run
  # The mirror takes the entity's today; --date gives it another day, as in entry reverse.
  mnemosyne entry void JE-2026-00042 --date 2026-01-31 --reason "Capturada por duplicado"
```

### `mnemosyne entry trace` (alias: rastro)

```
Usage: mnemosyne entry trace|rastro [options] [command]

The payment trace of an entry with no payment behind it: how its money moved

Options:
  -h, --help                          display help for command

Commands:
  record|registrar [options] <entry>  Record the trace of a posted entry that
                                      moved the bank with no payment registered,
                                      from its evidence: once, audited, posting
                                      nothing
  help [command]                      display help for command
```

#### `mnemosyne entry trace record` (alias: registrar)

```
Usage: mnemosyne entry trace record|registrar [options] <entry>

Record the trace of a posted entry that moved the bank with no payment
registered, from its evidence: once, audited, posting nothing

Arguments:
  entry                        entry number or id

Options:
  -e, --entity <idOrName>      legal entity to operate on (defaults to the
                               active one)
  -t, --tenant <id>            tenant (firm) whose data to scope to
  -u, --user <email>           acting user, for attribution and permissions
  --bank <account>             our bank account (name or id): the one the money
                               left or, if it came in, entered; it must post to
                               the ledger account the entry moved
  --method <method>            how the money moved: transfer, check or other
  --to-account <number>        account that received the transfer (CtaDest of
                               the SAT voucher)
  --to-bank <code>             destination bank key from the SAT c_Banco
                               catalogue (3 digits)
  --to-foreign-bank <name>     destination bank name when it is a foreign one
  --to-own-account <ref>       our other bank account (name or id), in a
                               transfer between two of ours
  --payer-bank <code>          bank the money came from, a key of the SAT
                               c_Banco catalogue (3 digits); only when money
                               came in
  --payer-foreign-bank <name>  name of the bank the money came from when it is a
                               foreign one
  --payer-account <number>     account the money came from; a cheque received
                               requires it
  --check-number <number>      cheque number; only with --method check
  --sat-method <code>          SAT c_MetPagos code of another means of payment;
                               only with --method other
  --currency <code>            currency that moved, when the entry's bank line
                               keeps only pesos
  --exchange-rate <rate>       pesos per unit of --currency
  --foreign-amount <amount>    amount that moved, in --currency
  --beneficiary <name>         the other party: who received the money or who
                               paid it (Benef of the SAT voucher); between own
                               accounts, this entity unless you name another
  --beneficiary-rfc <rfc>      RFC of the other party (RFC of the SAT voucher);
                               between own accounts, this entity's unless you
                               name another
  --reason <text>              justification recorded in the audit trail
                               (required)
  --json                       JSON output
  -y, --yes                    skip the confirmation prompt
  --dry-run                    compute and show the full effect; write nothing
                               and call nothing external
  --idempotency-key <key>      not needed: this command already deduplicates on
                               the state it writes; accepted and ignored
  -h, --help                   display help for command

Examples:
  A purchase paid by SPEI and typed as an entry: give it the transfer from its CEP.
    mnemosyne entry trace record JE-2025-00012 --bank "Operativa BBVA" --method transfer --to-account 014180000000002228 --to-bank 014 --beneficiary "Equipos Sinteticos SA de CV" --beneficiary-rfc ESI010101AB1 --reason "CEP of the SPEI"
  A check: its number; our bank account gives the issuing bank and the origin account.
    mnemosyne entry trace record JE-2025-00013 --bank "Operativa BBVA" --method check --check-number 000123 --beneficiary "Equipos Sinteticos SA de CV" --beneficiary-rfc ESI010101AB1 --dry-run
  Money that came in: who paid it, from which bank and account.
    mnemosyne entry trace record JE-2025-00014 --bank "Operativa BBVA" --method transfer --payer-bank 014 --payer-account 014180000000003331 --beneficiary "Cliente Sintetico SA de CV" --beneficiary-rfc CSI010101AB2 --reason "CEP received"
  A transfer between two of our accounts, and a charge of the bank.
    mnemosyne entry trace record JE-2025-00015 --bank "Operativa BBVA" --method transfer --to-own-account "Nomina Santander" --reason "statement of the day"
    mnemosyne entry trace record JE-2025-00016 --bank "Operativa BBVA" --method other --sat-method 99 --beneficiary "Banco Sintetico SA" --beneficiary-rfc BSI010101AB3 --reason "fee of the statement"
```

### `mnemosyne entry support` (alias: soporte)

```
Usage: mnemosyne entry support|soporte [options] [command]

The vouchers of an entry: link a CFDI this entity holds, list the links and the
hand entries with none

Options:
  -h, --help                     display help for command

Commands:
  add|agregar [options] <entry>  Link a CFDI this entity holds to an entry,
                                 posted or not; the Anexo 24 journal file
                                 declares it as a CompNal
  list|listar [options]          The CFDI linked to the entries; with --missing,
                                 the posted hand entries with none linked
  help [command]                 display help for command
```

#### `mnemosyne entry support add` (alias: agregar)

```
Usage: mnemosyne entry support add|agregar [options] <entry>

Link a CFDI this entity holds to an entry, posted or not; the Anexo 24 journal
file declares it as a CompNal

Arguments:
  entry                    entry number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --cfdi <uuid>            UUID of a CFDI this entity holds (ingest its XML
                           first with `mnemosyne ingest`)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  A hand entry for a vendor's invoice: look first, then link the CFDI the firm ingested:
    mnemosyne entry support add JE-2026-00042 --cfdi 5FB2822E-396D-4725-8521-CDC4BDD20CCF --dry-run
    mnemosyne entry support add JE-2026-00042 --cfdi 5FB2822E-396D-4725-8521-CDC4BDD20CCF
```

#### `mnemosyne entry support list` (alias: listar)

```
Usage: mnemosyne entry support list|listar [options]

The CFDI linked to the entries; with --missing, the posted hand entries with
none linked

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -n, --limit <n>                          maximum rows to return
  --missing                                list the posted hand entries with no CFDI linked
  --period <expr>                          only the entries of this period (2026-03, or a period id)
  --entry <number>                         only the CFDI linked to this entry (number or id)
  -h, --help                               display help for command

Examples:
  The posted hand entries of March with no CFDI linked:
    mnemosyne entry support list --missing --period 2026-03
  The CFDI linked to one entry:
    mnemosyne entry support list --entry JE-2026-00042
```

## `mnemosyne draft` (alias: borrador)

```
Usage: mnemosyne draft|borrador [options] [command]

The journal entry drafts waiting for a person, by id: read them, and see the
hash of what an approval would post

Options:
  -h, --help                         display help for command

Commands:
  list|listar [options]              List the review queue: each draft with its
                                     status, confidence, number of lines and
                                     total
  show|ver [options] <id>            Show one draft: its lines, the reasoning
                                     and model behind it, the CFDI it comes
                                     from, and the hash of what an approval
                                     would post
  explain|explicar [options] <id>    Explain a draft: the CFDI it comes from,
                                     the model and its reasoning, what it had
                                     read, who decided it and when, whether it
                                     was corrected, and the approved hash
  approve|aprobar [options] [id...]  Approve drafts by id and POST them to the
                                     ledger, each bound to the hash of what you
                                     saw; with --query, only list what it would
                                     approve
  reject|rechazar [options] <id...>  Reject drafts by id with a reason, which is
                                     kept; nothing reaches the ledger
  help [command]                     display help for command
```

### `mnemosyne draft list` (alias: listar)

```
Usage: mnemosyne draft list|listar [options]

List the review queue: each draft with its status, confidence, number of lines
and total

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  What is waiting for review:
    mnemosyne draft list
  Every draft, approved and rejected too, for a script:
    mnemosyne draft list --all --json
```

### `mnemosyne draft show` (alias: ver)

```
Usage: mnemosyne draft show|ver [options] <id>

Show one draft: its lines, the reasoning and model behind it, the CFDI it comes
from, and the hash of what an approval would post

Arguments:
  id                                       id of the draft, as `draft list` gives it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Example:
  One draft whole, for a script:
    mnemosyne draft show 11111111-1111-4111-8111-111111111111 --json
```

### `mnemosyne draft explain` (alias: explicar)

```
Usage: mnemosyne draft explain|explicar [options] <id>

Explain a draft: the CFDI it comes from, the model and its reasoning, what it
had read, who decided it and when, whether it was corrected, and the approved
hash

Arguments:
  id                                       id of the draft, as `draft list` gives it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Example:
  Who proposed a draft, and who decided it:
    mnemosyne draft explain 11111111-1111-4111-8111-111111111111
```

### `mnemosyne draft approve` (alias: aprobar)

```
Usage: mnemosyne draft approve|aprobar [options] [id...]

Approve drafts by id and POST them to the ledger, each bound to the hash of what
you saw; with --query, only list what it would approve

Arguments:
  id                                       id of a draft, as `draft list` gives it; several can follow

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --hash <hash>                            hash of the draft, as `draft show` gave it: one per id, in the same order (repeatable)
  --query <expression>                     only list the pending drafts that match, with their hashes: vendor=<name or RFC>, confidence>=<n>, amount<=<n>
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

Examples:
  Approve what `draft show` printed, with its hash; it posts nothing if the draft changed since:
    mnemosyne draft approve 11111111-1111-4111-8111-111111111111 --hash e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 --yes
  List what could be approved, and approve nothing:
    mnemosyne draft approve --query "vendor=RENTAS SA confidence>=0.9" --dry-run
```

### `mnemosyne draft reject` (alias: rechazar)

```
Usage: mnemosyne draft reject|rechazar [options] <id...>

Reject drafts by id with a reason, which is kept; nothing reaches the ledger

Arguments:
  id                                       id of a draft, as `draft list` gives it; several can follow

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --reason <text>                          justification recorded in the audit trail (required)
  -h, --help                               display help for command

Example:
  Reject one draft:
    mnemosyne draft reject 11111111-1111-4111-8111-111111111111 --reason "It belongs to July"
```

## `mnemosyne period` (alias: periodo)

```
Usage: mnemosyne period|periodo [options] [command]

Fiscal periods: what exists, what state it is in, opening a future one and
locking a filed one

Options:
  -h, --help                       display help for command

Commands:
  list|listar [options]            List every period with its state, dates and
                                   overdue mark
  show|ver [options] <name>        Show a period: state, who closed it, the
                                   checklist it closed with, its entries
  open|abrir [options] <name>      Open a future period so work can be captured
                                   in it
  reopen|reabrir [options] <name>  Reopen a closed period so a correction can
                                   land in the month it belongs to
  lock|bloquear [options] <name>   Lock a hard-closed period whose returns were
                                   filed: it never opens again
  help [command]                   display help for command
```

### `mnemosyne period list` (alias: listar)

```
Usage: mnemosyne period list|listar [options]

List every period with its state, dates and overdue mark

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <year>                            only periods of this fiscal year
  -h, --help                               display help for command

Examples:
  # Every period of the entity with its state.
  mnemosyne period list
  # One fiscal year only, as CSV.
  mnemosyne period list --year 2026 --format csv
```

### `mnemosyne period show` (alias: ver)

```
Usage: mnemosyne period show|ver [options] <name>

Show a period: state, who closed it, the checklist it closed with, its entries

Arguments:
  name                                     period name, YYYY-MM, or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # By the name the calendar minted.
  mnemosyne period show "July 2026"
  # By year and month, which resolves to the same period.
  mnemosyne period show 2026-07
```

### `mnemosyne period open` (alias: abrir)

```
Usage: mnemosyne period open|abrir [options] <name>

Open a future period so work can be captured in it

Arguments:
  name                     period name, YYYY-MM, or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          why it is being opened; recorded in the audit trail
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Open a future period so work can be captured in it.
  mnemosyne period open "January 2027" --reason "Se anticipa la facturacion de enero"
  # See the transition without performing it.
  mnemosyne period open 2027-01 --dry-run
```

### `mnemosyne period reopen` (alias: reabrir)

```
Usage: mnemosyne period reopen|reabrir [options] <name>

Reopen a closed period so a correction can land in the month it belongs to

Arguments:
  name                     period name, YYYY-MM, or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --force                  override a blocking validation (closed period, lock
                           date, duplicate); requires --reason
  --json                   shorthand for --format json
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Reopen a soft-closed month so a correction lands in the month it belongs to.
  # --reason is required, and the audit trail keeps who, why and the previous state.
  mnemosyne period reopen "July 2026" --reason "Llego un CFDI de CFE con fecha de julio"
  # See the transition first: nothing is written and nothing is recorded.
  mnemosyne period reopen 2026-07 --dry-run
  # A hard-closed month keeps its closing entries and its carry-forward when it
  # reopens, so it also takes --force. A 'locked' month never reopens, not even
  # with it: the information already left the system.
  mnemosyne period reopen "December 2026" --force --reason "Ajuste pedido por el auditor externo"
  # Before it writes, it names each return recorded as filed, each Anexo 24 file
  # and the closing pack of the month; as JSON, for a script.
  mnemosyne period reopen 2026-10 --force --reason "CFDI de CFE de octubre" --dry-run --json
```

### `mnemosyne period lock` (alias: bloquear)

```
Usage: mnemosyne period lock|bloquear [options] <name>

Lock a hard-closed period whose returns were filed: it never opens again

Arguments:
  name                     period name, YYYY-MM, or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          why it is being locked; recorded in the audit trail
  --json                   shorthand for --format json
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  Lock a hard-closed month once its returns are filed: it never opens again.
    mnemosyne period lock 2026-10 --reason "IVA e ISR de octubre presentados el 17 de noviembre"
  See the transition first: nothing is written and nothing is recorded.
    mnemosyne period lock 2026-10 --dry-run
```

## `mnemosyne year` (alias: ejercicio)

```
Usage: mnemosyne year|ejercicio [options] [command]

Fiscal years: the calendar an entity keeps its books in

Options:
  -h, --help                     display help for command

Commands:
  list|listar [options]          List the fiscal years of the entity with their
                                 state and close progress
  show|ver [options] <year>      Show a fiscal year with each of its periods and
                                 their states
  create|crear [options] <year>  Create a fiscal year: its twelve monthly
                                 periods and the year-end adjustment period (13)
  carry-forward|arrastre         The carry-forward of balances into a fiscal
                                 year
  help [command]                 display help for command
```

### `mnemosyne year list` (alias: listar)

```
Usage: mnemosyne year list|listar [options]

List the fiscal years of the entity with their state and close progress

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Every fiscal year with its state and close progress.
  mnemosyne year list
  # As JSON, for a script.
  mnemosyne year list --json
```

### `mnemosyne year show` (alias: ver)

```
Usage: mnemosyne year show|ver [options] <year>

Show a fiscal year with each of its periods and their states

Arguments:
  year                                     four-digit year, e.g. 2026

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # One fiscal year with each of its twelve periods and their states.
  mnemosyne year show 2026
  # The same as CSV.
  mnemosyne year show 2026 --format csv
```

### `mnemosyne year create` (alias: crear)

```
Usage: mnemosyne year create|crear [options] <year>

Create a fiscal year: its twelve monthly periods and the year-end adjustment
period (13)

Arguments:
  year                     four-digit year, e.g. 2027; a year that does not
                           start in January is named by the year it ends in

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --dry-run                show the calendar that would be created and the
                           opening balances it would carry; write nothing
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Create a fiscal year: twelve monthly periods and the year-end adjustment period (13).
  mnemosyne year create 2027
  # See the calendar it would create, writing nothing.
  mnemosyne year create 2027 --dry-run
```

### `mnemosyne year carry-forward` (alias: arrastre)

```
Usage: mnemosyne year carry-forward|arrastre [options] [command]

The carry-forward of balances into a fiscal year

Options:
  -h, --help                     display help for command

Commands:
  run|ejecutar [options] <year>  Carry the closing balances of the sealed year
                                 before it into the first period of a fiscal
                                 year that was created without them; a second
                                 run changes nothing
  help [command]                 display help for command
```

#### `mnemosyne year carry-forward run` (alias: ejecutar)

```
Usage: mnemosyne year carry-forward run|ejecutar [options] <year>

Carry the closing balances of the sealed year before it into the first period of
a fiscal year that was created without them; a second run changes nothing

Arguments:
  year                     the fiscal year that receives the opening balances,
                           e.g. 2028

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --dry-run                run the carry and roll it back: show each opening
                           balance it would correct; write nothing
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  2027 was sealed before 2028 existed, and January 2028 opens at zero; see what would be corrected:
    mnemosyne year carry-forward run 2028 --dry-run
  Correct it. No entry is created or edited, and running it again changes nothing:
    mnemosyne year carry-forward run 2028
```

## `mnemosyne vendor` (alias: proveedor)

```
Usage: mnemosyne vendor|proveedor [options] [command]

Vendor master: who we owe money to, on what terms, under which tax id

Options:
  -h, --help                      display help for command

Commands:
  list|listar [options] [search]  List vendors, filtered by state, 1099 flag or
                                  a missing tax id
  show|ver [options] <vendor>     Show one vendor: identity, terms, currency and
                                  flags
  create|crear [options] <name>   Register a vendor with its tax id, terms,
                                  currency and default expense account
  import|importar [options]       Create the vendors of a CSV file, all of them
                                  or none; the ones already there do not change
  edit|editar [options] <vendor>  Change the non-banking details of a vendor and
                                  its DIOT identity (the tax id is `vendor tax
                                  set`), leaving an audit row
  terms|terminos                  Payment terms
  tax|fiscal                      The tax id a vendor is identified by
  w9                              The Form W-9 a US payee gives its payer
  1099                            The Form 1099-NEC of a US payer: generate the
                                  year, list it, mark it filed
  help [command]                  display help for command
```

### `mnemosyne vendor list` (alias: listar)

```
Usage: mnemosyne vendor list|listar [options] [search]

List vendors, filtered by state, 1099 flag or a missing tax id

Arguments:
  search                                   match against company name or vendor number

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --inactive                               show archived vendors instead of active ones
  --1099                                   only vendors flagged for a US information return
  --no-tax-id                              only vendors with no tax id on file (the DIOT/1099 blockers)
  -h, --help                               display help for command

Examples:
  # Vendors with no tax id on file — the DIOT and 1099 blockers.
  mnemosyne vendor list --no-tax-id
  # Archived vendors, as CSV.
  mnemosyne vendor list --inactive --format csv
```

### `mnemosyne vendor show` (alias: ver)

```
Usage: mnemosyne vendor show|ver [options] <vendor>

Show one vendor: identity, terms, currency and flags

Arguments:
  vendor                                   vendor number, name or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --include <parts>                        extra sections, comma-separated: activity
  -h, --help                               display help for command

Examples:
  # Show the identity, the terms, the currency and the flags of a vendor.
  mnemosyne vendor show "Papeleria del Centro"
  # Add the activity section to what it shows.
  mnemosyne vendor show "Papeleria del Centro" --include activity
```

### `mnemosyne vendor create` (alias: crear)

```
Usage: mnemosyne vendor create|crear [options] <name>

Register a vendor with its tax id, terms, currency and default expense account

Arguments:
  name                                            company name

Options:
  -e, --entity <idOrName>                         legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                               tenant (firm) whose data to scope to
  -u, --user <email>                              acting user, for attribution and permissions
  --tax-id <id>                                   RFC (Mexico), EIN (USA) or VAT number; an SSN or ITIN is read without it, from a pipe or a hidden prompt
  --tax-id-type <type>                            rfc | ein | vat | ssn | itin (defaults from the entity's country; nine digits in a row need it stated)
  --contact <name>                                contact person
  --email <address>                               contact email
  --phone <number>                                contact phone
  --terms <text>                                  payment terms: "Net 30", "2/10 Net 30", "Due on receipt" (default: "Net 30")
  --currency <code>                               3-letter ISO code (defaults to the entity's functional currency)
  --default-account <code>                        default expense account, by code
  --1099                                          flag the vendor for a US information return
  --supplies-merchandise                          the vendor supplies merchandise for resale: its CFDI is asked for inventory under lleva_inventarios = perpetuos, and posts to cost of sales (5100) under periodico or directo
  --diot-party-type <04|05|15|none>               DIOT third-party type: 04 national, 05 foreign, 15 global; none = not declared (04 is inferred from a valid RFC)
  --diot-operation-type <02|03|06|07|08|85|none>  DIOT operation type (§3.1): 04 takes 02, 03, 06, 08 or 85; 05 takes 02, 03 or 07; 15 takes none (87 is implied); none = not declared
  --foreign-tax-id <id>                           a foreign supplier's tax identification number, up to 40 characters
  --country <key>                                 country of tax residence, a key of the DIOT §5 catalogue (USA, CAN, DEU…; ZZZ for other)
  --other-jurisdiction <text>                     with --country ZZZ only: the place of the tax jurisdiction, up to 300 characters
  --nationality <text>                            nationality, optional: the 2025 DIOT layout does not ask for it
  --json                                          JSON output
  -y, --yes                                       skip the confirmation prompt
  -h, --help                                      display help for command

Examples:
  # A Mexican vendor, with its RFC, terms and default expense account.
  mnemosyne vendor create "Papeleria del Centro SA de CV" --tax-id PCE180412TF4 --terms "Net 30" --currency MXN --default-account 6100
  # A US vendor flagged for an information return.
  mnemosyne vendor create "Northwind Supplies LLC" --tax-id 47-1234567 --tax-id-type ein --currency USD --1099
  # A foreign supplier of a Mexican entity, declared in the DIOT as type 05.
  mnemosyne vendor create "Northwind Supplies LLC" --diot-party-type 05 --diot-operation-type 07 --foreign-tax-id 12-3456789 --country USA
```

### `mnemosyne vendor import` (alias: importar)

```
Usage: mnemosyne vendor import|importar [options]

Create the vendors of a CSV file, all of them or none; the ones already there do
not change

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --file <path>                            CSV file in UTF-8, comma or semicolon; its first row names the columns
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

The first row names the columns: name, contact, tax_id, tax_id_type, email, phone, terms, currency, default_account (a code of the chart), 1099 and supplies_merchandise (yes or no), and those of the DIOT: diot_party_type, diot_operation_type, foreign_tax_id, country, other_jurisdiction, nationality. Their Spanish names work too (nombre, rfc, cuenta_de_gasto, tipo_de_tercero, tipo_de_operacion, id_fiscal_extranjero, pais). A file with a bank, account or CLABE column is refused whole. A tax id tells one vendor from another; without one, or with a generic RFC, the name does. Nine digits in a row need their tax_id_type: ein, ssn or itin. An SSN or ITIN is stored encrypted, and a file that carries one is not kept. Any other file is kept as it is, once, with the load that creates something from it; --dry-run keeps nothing.

Examples:
  Always first: the row and the column of every datum that cannot be loaded, and nothing written:
    mnemosyne vendor import --file ./vendors.csv --dry-run
  All of them, or none:
    mnemosyne vendor import --file ./vendors.csv --yes
```

### `mnemosyne vendor edit` (alias: editar)

```
Usage: mnemosyne vendor edit|editar [options] <vendor>

Change the non-banking details of a vendor and its DIOT identity (the tax id is
`vendor tax set`), leaving an audit row

Arguments:
  vendor                                          vendor number, name or id

Options:
  -e, --entity <idOrName>                         legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                               tenant (firm) whose data to scope to
  -u, --user <email>                              acting user, for attribution and permissions
  --name <text>                                   new company name
  --contact <name>                                new contact person
  --email <address>                               new email
  --phone <number>                                new phone
  --notes <text>                                  replace the notes
  --supplies-merchandise <yes|no>                 yes or no: whether the vendor supplies merchandise for resale (inventory under perpetuos, cost of sales under periodico or directo)
  --diot-party-type <04|05|15|none>               DIOT third-party type: 04 national, 05 foreign, 15 global; none = not declared (04 is inferred from a valid RFC)
  --diot-operation-type <02|03|06|07|08|85|none>  DIOT operation type (§3.1): 04 takes 02, 03, 06, 08 or 85; 05 takes 02, 03 or 07; 15 takes none (87 is implied); none = not declared
  --foreign-tax-id <id>                           a foreign supplier's tax identification number, up to 40 characters
  --country <key>                                 country of tax residence, a key of the DIOT §5 catalogue (USA, CAN, DEU…; ZZZ for other)
  --other-jurisdiction <text>                     with --country ZZZ only: the place of the tax jurisdiction, up to 300 characters
  --nationality <text>                            nationality, optional: the 2025 DIOT layout does not ask for it
  --reason <text>                                 why the change was made; recorded in the audit trail
  -y, --yes                                       skip the confirmation prompt
  -h, --help                                      display help for command

Examples:
  # Contact data, with the reason that lands in the audit row.
  mnemosyne vendor edit "Papeleria del Centro" --email cobranza@papeleriadelcentro.mx --reason "Aviso de cambio del proveedor"
  # Change who to talk to and how to reach them.
  mnemosyne vendor edit "Papeleria del Centro" --contact "Laura Zepeda" --phone "5555123344"
  # The DIOT identity of a foreign supplier resident in a jurisdiction the catalogue lists as ZZZ.
  mnemosyne vendor edit "Offshore Supplies Ltd" --diot-party-type 05 --diot-operation-type 03 --foreign-tax-id 998877 --country ZZZ --other-jurisdiction "Isla Sintetica"
```

### `mnemosyne vendor terms` (alias: terminos)

```
Usage: mnemosyne vendor terms|terminos [options] [command]

Payment terms

Options:
  -h, --help                    display help for command

Commands:
  set|fijar [options] <vendor>  Set payment terms and settlement currency,
                                validated so a due date can be computed
  help [command]                display help for command
```

#### `mnemosyne vendor terms set` (alias: fijar)

```
Usage: mnemosyne vendor terms set|fijar [options] <vendor>

Set payment terms and settlement currency, validated so a due date can be
computed

Arguments:
  vendor                   vendor number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --terms <text>           "Net 30", "2/10 Net 30", "Due on receipt"
  --currency <code>        3-letter ISO code
  --reason <text>          why the change was made; recorded in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Early-payment terms a due date can actually be computed from.
  mnemosyne vendor terms set "Papeleria del Centro" --terms "2/10 Net 30" --reason "Renegociacion de julio"
  # Settle in dollars from now on.
  mnemosyne vendor terms set "Northwind Supplies LLC" --terms "Net 45" --currency USD --reason "Contrato 2026"
```

### `mnemosyne vendor tax` (alias: fiscal)

```
Usage: mnemosyne vendor tax|fiscal [options] [command]

The tax id a vendor is identified by

Options:
  -h, --help                    display help for command

Commands:
  set|fijar [options] <vendor>  Correct the tax id of a vendor, with the reason
                                and an audit row that keeps the old and the new
                                value; no posted document is rewritten
  help [command]                display help for command
```

#### `mnemosyne vendor tax set` (alias: fijar)

```
Usage: mnemosyne vendor tax set|fijar [options] <vendor>

Correct the tax id of a vendor, with the reason and an audit row that keeps the
old and the new value; no posted document is rewritten

Arguments:
  vendor                   vendor number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --tax-id <id>            the correct RFC (Mexico), EIN (USA) or VAT number;
                           its shape is validated before anything is written
                           (required)
  --tax-id-type <type>     rfc | ein | vat (defaults to the type the vendor has,
                           then to the entity's country; nine digits in a row
                           need it stated)
  --reason <text>          justification recorded in the audit trail (required)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

This changes one row of the vendor master and writes its audit row: the old tax id, the new one, who and why.
No bill, payment or entry is rewritten. The DIOT and the Anexo 24 vouchers file read the tax id when they are generated, so generate them again after the correction.
It is refused when the tax id is malformed or when another vendor of the entity already carries it.

Examples:
  A vendor captured without RFC, which the DIOT reports as DIOT-SIN-RFC:
    mnemosyne vendor tax set "Papeleria del Centro" --tax-id PCE180412TF4 --reason "Tax status certificate of July"
  A US vendor of a Mexican entity, saying which rule applies, as JSON:
    mnemosyne vendor tax set "Northwind Supplies LLC" --tax-id 47-1234567 --tax-id-type ein --reason "W-9 received" --json
```

### `mnemosyne vendor w9`

```
Usage: mnemosyne vendor w9 [options] [command]

The Form W-9 a US payee gives its payer

Options:
  -h, --help                           display help for command

Commands:
  record|registrar [options] <vendor>  Record the W-9 of a vendor of a US
                                       entity: the TIN by its type, the date
                                       received, the line 3a classification and
                                       the line 4 exempt payee code; an SSN or
                                       ITIN is kept encrypted
  help [command]                       display help for command
```

#### `mnemosyne vendor w9 record` (alias: registrar)

```
Usage: mnemosyne vendor w9 record|registrar [options] <vendor>

Record the W-9 of a vendor of a US entity: the TIN by its type, the date
received, the line 3a classification and the line 4 exempt payee code; an SSN or
ITIN is kept encrypted

Arguments:
  vendor                    vendor number, name or id

Options:
  -e, --entity <idOrName>   legal entity to operate on (defaults to the active
                            one)
  -t, --tenant <id>         tenant (firm) whose data to scope to
  -u, --user <email>        acting user, for attribution and permissions
  --tin-type <type>         ssn | itin | ein, as the payee wrote it on Part I
                            (required)
  --received-on <date>      the day the W-9 was received, YYYY-MM-DD, not after
                            today (required)
  --classification <class>  line 3a federal tax classification:
                            individual_sole_proprietor, c_corporation,
                            s_corporation, partnership, trust_estate, llc_c,
                            llc_s, llc_p, other (required)
  --exempt-payee-code <n>   line 4 exempt payee code, 1 to 13; leave it out when
                            the payee entered none
  --reason <text>           why it is recorded; written to the audit trail
                            (optional)
  --json                    JSON output
  -y, --yes                 skip the confirmation prompt
  -h, --help                display help for command

There is no flag for the TIN: it is read from a pipe or, on a terminal, from a prompt that does not echo. It is never printed; only its last four digits are shown.
A new W-9 replaces the previous one; the audit row keeps both by their last four digits. A vendor of an entity that is not governed by US law is refused.

Examples:
  An independent contractor who gave her SSN, typed at the hidden prompt:
    mnemosyne vendor w9 record "Contractor D" --tin-type ssn --received-on 2026-11-02 --classification individual_sole_proprietor
  From a script, the TIN piped from a variable, never from argv:
    printf '%s' "$TIN" | mnemosyne vendor w9 record VND-0004 --tin-type ein --received-on 2026-01-10 --classification llc_p --json
```

### `mnemosyne vendor 1099`

```
Usage: mnemosyne vendor 1099 [options] [command]

The Form 1099-NEC of a US payer: generate the year, list it, mark it filed

Options:
  -h, --help                                       display help for command

Commands:
  generate|generar [options]                       Compute box 1a of every 1099 vendor paid at or above the threshold in force and keep one form per vendor; a form already filed is never rewritten
  list|listar [options]                            List the 1099-NEC forms of a year: box 1a, the masked TIN, the status, and when each was filed
  mark-filed|marcar-presentado [options] [vendor]  Record that a person filed the ready 1099-NEC of a vendor, or of every ready vendor, with the IRS: the date and the receipt id; nothing is transmitted
  help [command]                                   display help for command
```

#### `mnemosyne vendor 1099 generate` (alias: generar)

```
Usage: mnemosyne vendor 1099 generate|generar [options]

Compute box 1a of every 1099 vendor paid at or above the threshold in force and
keep one form per vendor; a form already filed is never rewritten

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            the calendar year paid, YYYY, not after the current one (required)
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Box 1a sums the completed USD payments of the year by payment date; card payments are left out (Form 1099-K). A form is ready when the vendor has a valid TIN, a draft when it has none (with the backup withholding exposure) or one that is not a US TIN.
Generating again updates drafts and ready forms, removes those of vendors that no longer qualify, and shows a filed form whose total changed. Nothing is sent to the IRS.

Examples:
  The forms of 2026:
    mnemosyne vendor 1099 generate --year 2026 --entity "Synthetic Works Inc"
  The same, with what was locked, withdrawn and left out, as JSON:
    mnemosyne vendor 1099 generate --year 2026 --json
```

#### `mnemosyne vendor 1099 list` (alias: listar)

```
Usage: mnemosyne vendor 1099 list|listar [options]

List the 1099-NEC forms of a year: box 1a, the masked TIN, the status, and when
each was filed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            the calendar year, YYYY (required)
  -h, --help                               display help for command

Each TIN shows only its last four digits. A draft lacks a valid TIN; record the W-9 and generate again.

Examples:
  The forms of 2026:
    mnemosyne vendor 1099 list --year 2026
  The first ten, as JSON:
    mnemosyne vendor 1099 list --year 2026 --limit 10 --json
```

#### `mnemosyne vendor 1099 mark-filed` (alias: marcar-presentado)

```
Usage: mnemosyne vendor 1099 mark-filed|marcar-presentado [options] [vendor]

Record that a person filed the ready 1099-NEC of a vendor, or of every ready
vendor, with the IRS: the date and the receipt id; nothing is transmitted

Arguments:
  vendor                   vendor number, name or id; leave it out with
                           --all-ready

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --all-ready              every ready form of the year; drafts are left as they
                           are
  --year <yyyy>            the calendar year of the forms, YYYY (required)
  --filed-on <date>        the day it was filed, YYYY-MM-DD: after the year ends
                           and not after today (required)
  --receipt-id <id>        the receipt id IRIS or FIRE gave; leave it out for a
                           paper return
  --reason <text>          a note for the audit trail (optional)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Only a ready form is marked: a draft has no valid TIN. A filed form is not generated again; if a payment changes its total afterwards, generate shows the difference so a corrected return can be prepared.

Examples:
  One vendor, filed through IRIS:
    mnemosyne vendor 1099 mark-filed "Contractor D" --year 2026 --filed-on 2027-01-20 --receipt-id 1099-SYN-0001
  Every ready form of the year, filed on paper:
    mnemosyne vendor 1099 mark-filed --all-ready --year 2026 --filed-on 2027-01-28 --reason "Mailed to the IRS"
```

## `mnemosyne bill` (alias: factura-proveedor)

```
Usage: mnemosyne bill|factura-proveedor [options] [command]

Vendor bills: capture, code, inspect and approve what we owe

Options:
  -h, --help                        display help for command

Commands:
  list|listar [options] [search]    List vendor bills by vendor, state, document
                                    date, posting date or due date
  show|ver [options] <bill>         Show one bill with its lines, its journal
                                    entry and its source CFDI
  create|crear [options] [vendor]   Capture a vendor bill with its lines and
                                    their account coding
  edit|editar [options] <bill>      Change the exchange rate of a bill in
                                    another currency that has not been approved
                                    yet
  line|linea                        Line coding
  approve|aprobar [options] <bill>  Approve a bill and recognize the liability
                                    in the ledger (DR expense + IVA / CR
                                    payables)
  void|anular [options] <bill>      Void a bill: a draft just goes to void; an
                                    approved one that is owed whole also gets
                                    the mirror of its entry. Refused with a
                                    payment or a credit note applied
  support|soporte                   The CFDI, customs document or foreign
                                    receipt that supports the VAT of a bill
  inbox|bandeja                     CFDI inbox: pre-registrations waiting to
                                    become vendor bills
  rule|regla                        Firm processing rules: what codes an
                                    incoming CFDI with no model involved
  help [command]                    display help for command
```

### `mnemosyne bill list` (alias: listar)

```
Usage: mnemosyne bill list|listar [options] [search]

List vendor bills by vendor, state, document date, posting date or due date

Arguments:
  search                                   match against bill number, the vendor invoice number or the vendor name

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "document")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --vendor <ref>                           only this vendor (number, name or id)
  --due-before <date>                      only bills falling due on or before this date (YYYY-MM-DD)
  --open                                   only bills that still owe money (excludes paid, void and cancelled)
  -h, --help                               display help for command

Examples:
  # Everything still owed to one vendor.
  mnemosyne bill list --vendor "Papeleria del Centro" --open
  # What falls due on or before the 15th and is already approved.
  mnemosyne bill list --due-before 2026-07-15 --status approved --limit 20
```

### `mnemosyne bill show` (alias: ver)

```
Usage: mnemosyne bill show|ver [options] <bill>

Show one bill with its lines, its journal entry and its source CFDI

Arguments:
  bill                                     bill number, vendor invoice number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --no-lines                               header only
  --journal                                include the journal entry approval produced
  --cfdi                                   include the CFDI this bill came from, when it came from one
  -h, --help                               display help for command

Examples:
  # The bill with its lines and their account coding.
  mnemosyne bill show BILL-2026-00007
  # Add the journal entry the approval produced and the CFDI it came from.
  mnemosyne bill show BILL-2026-00007 --journal --cfdi
```

### `mnemosyne bill create` (alias: crear)

```
Usage: mnemosyne bill create|crear [options] [vendor]

Capture a vendor bill with its lines and their account coding

Arguments:
  vendor                          vendor number, name or id

Options:
  -e, --entity <idOrName>         legal entity to operate on (defaults to the
                                  active one)
  -t, --tenant <id>               tenant (firm) whose data to scope to
  -u, --user <email>              acting user, for attribution and permissions
  --vendor <ref>                  vendor number, name or id (same as the
                                  positional argument)
  --vendor-invoice-number <text>  the vendor's own invoice number or folio
  --bill-date <date>              document date (YYYY-MM-DD); defaults to today
  --due-date <date>               due date (YYYY-MM-DD); defaults to the
                                  vendor's terms
  --line <spec...>                one line, repeatable:
                                  "account=5100;qty=1;price=1000;tax-amount=160".
                                  See the key list below
  --currency <code>               3-letter ISO code; defaults to the vendor's
                                  currency
  --exchange-rate <rate>          the books' currency per unit of the bill's;
                                  only for a bill in another currency. Defaults
                                  to the rate published for the bill date by the
                                  source of fuente_tipo_cambio
  --terms <text>                  payment terms recorded on the bill; defaults
                                  to the vendor terms
  --description <text>            what this bill is for
  --from-file <path>              read the bill as JSON instead: { lines: [...],
                                  ... }
  --json                          JSON output
  -y, --yes                       skip the confirmation prompt
  -h, --help                      display help for command

Keys accepted in --line (key=value pairs separated by ";"; "_" and "-" are the same):
  account       chart account code the line is coded to (required)
  qty           quantity; defaults to 1
  quantity      same as qty
  price         unit price before tax (required)
  unit-price    same as price
  tax-amount    IVA of the line as an AMOUNT in the bill currency — NOT a rate
  tax           deprecated (warns; retired in 2.0.0): same as tax-amount, an AMOUNT
  description   free text for the line
  cost-center   cost center id
  project       project id
  vat           VAT regime of the line: 16, 8, 0, exento or no_objeto (LIVA art. 32 fr. VIII; the DIOT declares each apart)
  iva-credit    taxed_only, exempt_only or mixed: the acts this line serves, over its account (LIVA art. 5o. fr. V; settings:manage)
  item          inventory item code: the line is a purchase of that item, coded to its inventory account; approval receives it
  landed        <bill>:<line>: freight, duties or another cost of the goods that line received, coded to their inventory account; approval adds it to their cost


Examples:
  # One line, coded to administrative expense, with 2,000.00 of IVA.
  # Inside --line the pairs are separated by ";", as in invoice and entry.
  mnemosyne bill create "Papeleria del Centro" --vendor-invoice-number A-4471 --bill-date 2026-07-08 --line "account=6100;qty=1;price=12500.00;tax-amount=2000.00;description=Papeleria de oficina"
  # Two lines, one of them capital equipment; the due date comes from the vendor terms.
  mnemosyne bill create --vendor "Papeleria del Centro" --description "Compras de julio" --line "account=6100;price=8600.00;tax-amount=1376.00" --line "account=1220;qty=2;price=15900.00;tax-amount=5088.00"
  # In dollars, at the rate they were bought at; without --exchange-rate, the one published for 8 July.
  mnemosyne bill create "Nube Sintetica" --bill-date 2026-07-08 --currency USD --exchange-rate 18.60 --line "account=6100;price=1000.00;vat=no_objeto"
```

### `mnemosyne bill edit` (alias: editar)

```
Usage: mnemosyne bill edit|editar [options] <bill>

Change the exchange rate of a bill in another currency that has not been
approved yet

Arguments:
  bill                     bill number, vendor invoice number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --exchange-rate [rate]   the books' currency per unit of the bill's; with no
                           figure, the rate published for the bill date
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  The rate the dollars of this draft were bought at:
    mnemosyne bill edit BILL-2026-00007 --exchange-rate 18.60
  Back to the rate published for the date of the bill:
    mnemosyne bill edit BILL-2026-00007 --exchange-rate
```

### `mnemosyne bill line` (alias: linea)

```
Usage: mnemosyne bill line|linea [options] [command]

Line coding

Options:
  -h, --help                  display help for command

Commands:
  set|fijar [options] <bill>  Re-code one line of a bill that has not been
                              approved yet, or state its VAT destination on any
                              live bill
  help [command]              display help for command
```

#### `mnemosyne bill line set` (alias: fijar)

```
Usage: mnemosyne bill line set|fijar [options] <bill>

Re-code one line of a bill that has not been approved yet, or state its VAT
destination on any live bill

Arguments:
  bill                        bill number, vendor invoice number or id

Options:
  -e, --entity <idOrName>     legal entity to operate on (defaults to the active
                              one)
  -t, --tenant <id>           tenant (firm) whose data to scope to
  -u, --user <email>          acting user, for attribution and permissions
  --line <n>                  line number to change
  --account <code>            expense account, by code
  --cost-center <id>          cost center id
  --project <id>              project id
  --description <text>        line description
  --landed <bill:line>        the bill and line whose goods this cost belongs to
                              (freight, duties), as BILL-2026-00007:2; approving
                              adds it to their receipt. Empty is none
  --iva-credit <destination>  taxed_only, exempt_only or mixed: the acts this
                              line serves, over its account (LIVA art. 5o. fr.
                              V); empty follows the account. Any live bill;
                              needs settings:manage
  --reason <text>             why the VAT destination changes; recorded in the
                              audit trail
  -y, --yes                   skip the confirmation prompt
  -h, --help                  display help for command

Examples:
  # Re-code line 2 to utilities; only a bill that is not approved yet accepts this.
  mnemosyne bill line set BILL-2026-00007 --line 2 --account 6130
  # Re-code it and fix its text in the same call.
  mnemosyne bill line set BILL-2026-00007 --line 2 --account 6130 --description "Energia electrica de la bodega"
  # The freight of line 1 belongs to the goods line 2 of another bill received.
  mnemosyne bill line set BILL-2026-00009 --line 1 --account 1140 --landed BILL-2026-00007:2
  # This line serves only exempt acts, whatever its account says: its VAT is not credited (any live bill).
  mnemosyne bill line set BILL-2026-00007 --line 1 --iva-credit exempt_only --reason "Renta de la casa habitacion"
```

### `mnemosyne bill approve` (alias: aprobar)

```
Usage: mnemosyne bill approve|aprobar [options] <bill>

Approve a bill and recognize the liability in the ledger (DR expense + IVA / CR
payables)

Arguments:
  bill                     bill number, vendor invoice number or id

Options:
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  # Recognize the liability in the ledger: DR expense + IVA / CR payables.
  mnemosyne bill approve BILL-2026-00007
  # Show the entry it would post, writing nothing.
  mnemosyne bill approve BILL-2026-00007 --dry-run
```

### `mnemosyne bill void` (alias: anular)

```
Usage: mnemosyne bill void|anular [options] <bill>

Void a bill: a draft just goes to void; an approved one that is owed whole also
gets the mirror of its entry. Refused with a payment or a credit note applied

Arguments:
  bill                     bill number, vendor invoice number or id

Options:
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

A draft never reached the ledger: it only goes to void. An approved bill that is owed whole also gets the mirror of its entry, dated by the panel key bill_void_mirror_date.
It is refused with a payment applied (undo it first with `payment unapply`), with a received credit note applied (undo it first with `vendor-credit unapply`), while a later cost billed elsewhere stands on its goods (void that bill first), and for a bill that came in with the opening balance. It cancels nothing before the SAT.

Examples:
  The vendor cancelled the CFDI: show the mirror it would post, writing nothing:
    mnemosyne bill void BILL-2026-00007 --reason "CFDI cancelled by the vendor" --dry-run
  Void it: the mirror, the bill at void with nothing due, and the audit row:
    mnemosyne bill void BILL-2026-00007 --reason "CFDI cancelled by the vendor"
```

### `mnemosyne bill support` (alias: soporte)

```
Usage: mnemosyne bill support|soporte [options] [command]

The CFDI, customs document or foreign receipt that supports the VAT of a bill

Options:
  -h, --help                    display help for command

Commands:
  add|agregar [options] <bill>  Give a bill captured by hand the CFDI, customs
                                document or foreign receipt its VAT waits for,
                                and credit that VAT in the month it was paid
  help [command]                display help for command
```

#### `mnemosyne bill support add` (alias: agregar)

```
Usage: mnemosyne bill support add|agregar [options] <bill>

Give a bill captured by hand the CFDI, customs document or foreign receipt its
VAT waits for, and credit that VAT in the month it was paid

Arguments:
  bill                        bill number, vendor invoice number or id

Options:
  --cfdi <uuid>               UUID of a CFDI this entity already holds
  --customs-number <number>   number of the customs document (pedimento), 15
                              digits
  --customs-date <date>       date of the customs document (YYYY-MM-DD)
  --customs-vat <amount>      VAT paid at customs for this bill
  --foreign-receipt <number>  number of the receipt of a vendor resident abroad
                              (DIOT third-party type 05)
  --receipt-date <date>       date of the foreign receipt (YYYY-MM-DD)
  --receipt-vat <amount>      VAT the foreign receipt states, in the currency of
                              the books
  --reopen                    post in a closed month and put it back to its
                              state
  --json                      JSON output
  -e, --entity <idOrName>     legal entity to operate on (defaults to the active
                              one)
  -t, --tenant <id>           tenant (firm) whose data to scope to
  -u, --user <email>          acting user, for attribution and permissions
  -y, --yes                   skip the confirmation prompt
  --dry-run                   compute and show the full effect; write nothing
                              and call nothing external
  --idempotency-key <key>     not needed: this command already deduplicates on
                              the state it writes; accepted and ignored
  -h, --help                  display help for command

With no CFDI, customs document or foreign receipt the payment of a bill leaves its VAT in 1135 (LIVA art. 5o. fr. II).
The CFDI must be from the bill's vendor, for its total and its VAT. A document issued after the month of the payment follows the panel key late_invoice_vat_credit.
A foreign receipt is for a vendor resident abroad with no permanent establishment in Mexico. You confirm that it has the requisites of RMF 2026 rule 2.7.1.14, or 12.1.4 for a digital service; --yes confirms them too.
The VAT of a customs document or a foreign receipt is compared in the currency of the books, at the rate of the bill, because that is what 1135 holds.
With no document it reads the bill again, for after that key changes.

Examples:
  mnemosyne bill support add BILL-2026-00012 --cfdi 6F9619FF-8B86-4D01-B42D-00CF4FC964FF --entity "ACME"
  mnemosyne bill support add BILL-2026-00013 --customs-number "26 47 3987 6001234" --customs-date 2026-07-08 --customs-vat 160.00 --entity "ACME"
  mnemosyne bill support add BILL-2026-00014 --foreign-receipt INV-0042 --receipt-date 2026-07-10 --receipt-vat 160.00 --entity "ACME"
```

### `mnemosyne bill inbox` (alias: bandeja)

```
Usage: mnemosyne bill inbox|bandeja [options] [command]

CFDI inbox: pre-registrations waiting to become vendor bills

Options:
  -h, --help                                          display help for command

Commands:
  list|listar [options]                               The CFDI queue: what arrived, whose it is, and what is holding it up
  edit|editar [options] <id>                          Code a pre-registration by hand: the account (and cost center) of a line, or its default account
  answer|responder [options] <id> <decision> <value>  Answer, for one held CFDI, a decision its run waits on; `bill inbox run` then posts it
  restore|restaurar [options] <id>                    Return a CFDI rejected by mistake to the inbox, undecided, with a reason
  run|ejecutar [options] [id]                         Turn pre-registrations into vendor bills, or approve, reject and schedule them in bulk
  help [command]                                      display help for command
```

#### `mnemosyne bill inbox list` (alias: listar)

```
Usage: mnemosyne bill inbox list|listar [options]

The CFDI queue: what arrived, whose it is, and what is holding it up

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --processing-mode <mode>                 how it is meant to be processed: auto, batch, manual, hold
  --requires-approval                      only the ones held for a prior approval
  --vendor <ref>                           only this vendor (number, name or id)
  -h, --help                               display help for command

Examples:
  # What arrived as CFDI and is ready to become a bill.
  mnemosyne bill inbox list --status ready
  # Only what is held waiting for a prior approval, for one vendor.
  mnemosyne bill inbox list --requires-approval --vendor "Papeleria del Centro"
```

#### `mnemosyne bill inbox edit` (alias: editar)

```
Usage: mnemosyne bill inbox edit|editar [options] <id>

Code a pre-registration by hand: the account (and cost center) of a line, or its
default account

Arguments:
  id                       one pre-registration, by id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --line <n>               line number to code; without it, --account is the
                           default for every line with none
  --account <code>         expense account, by code or id; for a CFDI this
                           entity issued, the revenue account
  --cost-center <id>       cost center id of the --line
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Code line 1 of a CFDI the model never classified, then post it with `bill inbox run`.
  mnemosyne bill inbox edit 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --line 1 --account 6130
  # One account for every line that has none of its own.
  mnemosyne bill inbox edit 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --account 6130
```

#### `mnemosyne bill inbox answer` (alias: responder)

```
Usage: mnemosyne bill inbox answer|responder [options] <id> <decision> <value>

Answer, for one held CFDI, a decision its run waits on; `bill inbox run` then
posts it

Arguments:
  id                       one pre-registration, by id
  decision                 the decision the CFDI is held on, as its refusal
                           names it
  value                    one of the options the decision offers; the refusal
                           and `cfdi explain` list them

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  Held for «Requires a decision: efectivo_no_deducible»: the cash payment form of this CFDI is wrong. `bill inbox run` posts it next:
    mnemosyne bill inbox answer 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 efectivo_no_deducible gasto
  A purchase over the capitalization threshold that is a period expense. `cfdi explain` shows the options and the answer:
    mnemosyne bill inbox answer 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 gasto_vs_activo gasto
  Scrap bought to be sold or as an input of the industry: its whole VAT is withheld (LIVA art. 1o.-A fr. II b). `other_use` withholds none:
    mnemosyne bill inbox answer 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 scrap_use industry_or_trade

The inbox checks the VAT withheld of fees, leases, commissions, land freight and scrap. Goods bought from a resident abroad
(LIVA art. 1o.-A fr. III) come with no CFDI, so nothing here checks that withholding.
```

#### `mnemosyne bill inbox restore` (alias: restaurar)

```
Usage: mnemosyne bill inbox restore|restaurar [options] <id>

Return a CFDI rejected by mistake to the inbox, undecided, with a reason

Arguments:
  id                       one rejected pre-registration, by id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          why it goes back; required, and kept in the audit log
                           with who returned it
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

The rejected ones, with their ids: `bill inbox list --status rejected`.

Examples:
  Return one that was rejected by mistake. It waits undecided, and its approval is asked for again:
    mnemosyne bill inbox restore 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --reason "Rejected the wrong CFDI"
```

#### `mnemosyne bill inbox run` (alias: ejecutar)

```
Usage: mnemosyne bill inbox run|ejecutar [options] [id]

Turn pre-registrations into vendor bills, or approve, reject and schedule them
in bulk

Arguments:
  id                                           one pre-registration, by id

Options:
  -e, --entity <idOrName>                      legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                            tenant (firm) whose data to scope to
  -u, --user <email>                           acting user, for attribution and permissions
  --action <process|approve|reject|set-batch>  what to do with the selection (default: "process")
  --bulk                                       act on everything --query selects, instead of a single id
  --query <expr>                               selection for --bulk, comma-separated key=value: status, mode, requires-approval, vendor, since, until, search
  --batch <ref>                                processing batch to schedule into; required by --action set-batch
  --allow-new-vendor                           authorize creating the CFDI issuer as a vendor when the catalog does not have it; without it, those are refused
  --reason <text>                              why it is rejected, or why the CFDI of a voided bill or an undone credit note is posted again; required by all three
  --note <text>                                annotation stored with the approval
  --dry-run                                    compute and show the full effect; write nothing
  -y, --yes                                    skip the confirmation prompt
  --idempotency-key <key>                      client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  --json                                       JSON output
  -h, --help                                   display help for command

Examples:
  # Turn one pre-registration into a vendor bill.
  mnemosyne bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90
  # Approve in bulk what --query selects, after seeing the whole effect first.
  mnemosyne bill inbox run --bulk --query "status=ready,mode=batch" --action approve --dry-run
  # Reject one, with the reason that lands in the audit trail.
  mnemosyne bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --action reject --reason "CFDI de otro contribuyente"
  # Post again a received credit note that `vendor-credit unapply` undid.
  mnemosyne bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --reason "It was undone by mistake"
```

### `mnemosyne bill rule` (alias: regla)

```
Usage: mnemosyne bill rule|regla [options] [command]

Firm processing rules: what codes an incoming CFDI with no model involved

Options:
  -h, --help              display help for command

Commands:
  create|crear [options]  Create a processing rule (conditions → actions) that
                          the next ingest applies
  list|listar [options]   List the processing rules in evaluation order, with
                          how often each one fired
  help [command]          display help for command
```

#### `mnemosyne bill rule create` (alias: crear)

```
Usage: mnemosyne bill rule create|crear [options]

Create a processing rule (conditions → actions) that the next ingest applies

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --name <text>            rule name, shown in the trace of every CFDI it
                           decides
  --when <condition...>    repeatable, all must hold: "<field> <operator>
                           <value>"
  --then <action...>       repeatable: "<action>=<value>", e.g. set_account=6100
  --type <type>            rule type: account_mapping, cost_center_mapping,
                           vendor_matching, approval_routing, processing_mode,
                           validation, transformation, rejection (default:
                           "account_mapping")
  --priority <n>           lower runs first; a later match overrides an earlier
                           one (default: "100")
  --description <text>     why the firm keeps this rule
  --dry-run                validate and show the rule; write nothing
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Every CFDI from this vendor goes to 6100 and posts on ingest, with no model.
  mnemosyne bill rule create --name "Consultoria SIN" --when "emisor_rfc equals SIN060101AB1" --then set_account=6100 --then set_processing_mode=auto
  # Code it, but hold it for an approval above 50 000.
  mnemosyne bill rule create --name "Consultoria alta" --when "emisor_rfc equals SIN060101AB1" --when "total_amount greater_than 50000" --then set_account=6100 --then require_approval=true
```

#### `mnemosyne bill rule list` (alias: listar)

```
Usage: mnemosyne bill rule list|listar [options]

List the processing rules in evaluation order, with how often each one fired

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --type <type>                            only this rule type: account_mapping, cost_center_mapping, vendor_matching, approval_routing, processing_mode, validation, transformation, rejection
  -h, --help                               display help for command

Examples:
  # The rules in the order the engine evaluates them, and how often each fired.
  mnemosyne bill rule list
  mnemosyne bill rule list --type account_mapping --json
```

## `mnemosyne customer` (alias: cliente)

```
Usage: mnemosyne customer|cliente [options] [command]

Customers: the AR master file, with the balance each one owes

Options:
  -h, --help                         display help for command

Commands:
  list|listar [options] [query]      List customers with terms, credit state and
                                     the balance they owe
  show|ver [options] <ref>           Show one customer: profile, tax id, credit,
                                     balance and open documents
  create|crear [options]             Register a customer with its tax id,
                                     payment terms and currency
  import|importar [options]          Create the customers of a CSV file, all of
                                     them or none; the ones already there do not
                                     change
  edit|editar [options] <ref>        Change commercial and contact data; never
                                     the tax profile or credit
  archive|archivar [options] <ref>   Deactivate a customer; refused while they
                                     still owe something
  restore|restaurar [options] <ref>  Put an archived customer back in service
  tax|fiscal                         The fiscal profile CFDI 4.0 stamps against:
                                     RFC, regime, postal code, UsoCFDI
  help [command]                     display help for command
```

### `mnemosyne customer list` (alias: listar)

```
Usage: mnemosyne customer list|listar [options] [query]

List customers with terms, credit state and the balance they owe

Arguments:
  query                                    text to match in the customer name or number

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --overdue                                only customers with something past due
  --balance-gt <amount>                    only customers whose balance at book value, in the functional currency, is more than this (a foreign document weighs at the rate it was posted at)
  --inactive                               show archived customers instead of active ones
  -h, --help                               display help for command

Examples:
  # Customers with something past due.
  mnemosyne customer list --overdue
  # Those owing more than 100,000, as CSV.
  mnemosyne customer list --balance-gt 100000 --format csv
```

### `mnemosyne customer show` (alias: ver)

```
Usage: mnemosyne customer show|ver [options] <ref>

Show one customer: profile, tax id, credit, balance and open documents

Arguments:
  ref                                      customer number, name or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Profile, tax id, credit, balance and open documents.
  mnemosyne customer show "Grupo Alameda"
  # The balance as it stood at the close date. A date RANGE belongs to invoice list.
  mnemosyne customer show "Grupo Alameda" --as-of 2026-07-31
```

### `mnemosyne customer create` (alias: crear)

```
Usage: mnemosyne customer create|crear [options]

Register a customer with its tax id, payment terms and currency

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --name <text>            company name
  --first-name <text>      given name, for an individual
  --last-name <text>       family name, for an individual
  --tax-id <id>            RFC (MX), EIN (US) or VAT number
  --tax-id-type <type>     one of: rfc, ein, vat; inferred from the entity's
                           country, except for nine digits in a row, which need
                           it stated
  --email <address>        billing contact email
  --phone <number>         contact phone
  --terms <text>           payment terms, e.g. "Net 30"
  --currency <code>        billing currency (3 letters)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # A company: RFC of a persona moral (3 letters), terms and billing currency.
  mnemosyne customer create --name "Grupo Alameda SA de CV" --tax-id GAL150623QK8 --terms "Net 30" --currency MXN --email cobranza@grupoalameda.mx
  # An individual: given and family name, and a persona fisica RFC (4 letters).
  mnemosyne customer create --first-name "Maria" --last-name "Robledo Cruz" --tax-id ROCM850214J78 --tax-id-type rfc
```

### `mnemosyne customer import` (alias: importar)

```
Usage: mnemosyne customer import|importar [options]

Create the customers of a CSV file, all of them or none; the ones already there
do not change

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --file <path>                            CSV file in UTF-8, comma or semicolon; its first row names the columns
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

The first row names the columns: name (or first_name and last_name), tax_id, tax_id_type, email, phone, terms, currency. Their Spanish names work too (nombre, rfc, correo, telefono, condiciones, moneda). A tax id tells one customer from another; without one, or with a generic RFC, the name does. Nine digits in a row need their tax_id_type, ein; a customer is not loaded with an SSN or ITIN. The file is kept as it is, once, with the load that creates something from it; --dry-run keeps nothing.

Examples:
  Always first: the row and the column of every datum that cannot be loaded, and nothing written:
    mnemosyne customer import --file ./customers.csv --dry-run
  All of them, or none:
    mnemosyne customer import --file ./customers.csv --yes
```

### `mnemosyne customer edit` (alias: editar)

```
Usage: mnemosyne customer edit|editar [options] <ref>

Change commercial and contact data; never the tax profile or credit

Arguments:
  ref                      customer number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --name <text>            new company name
  --first-name <text>      new given name
  --last-name <text>       new family name
  --email <address>        new billing email
  --phone <number>         new phone
  --terms <text>           new payment terms
  --notes <text>           free notes stored on the customer
  --reason <text>          justification recorded in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Commercial and contact data. The tax profile is NOT edited here.
  mnemosyne customer edit "Grupo Alameda" --email pagos@grupoalameda.mx --terms "Net 45" --reason "2026 commercial agreement"
  # Leave a note on the customer file.
  mnemosyne customer edit "Grupo Alameda" --notes "Requires a purchase order on every invoice"
```

### `mnemosyne customer archive` (alias: archivar)

```
Usage: mnemosyne customer archive|archivar [options] <ref>

Deactivate a customer; refused while they still owe something

Arguments:
  ref                      customer number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --force                  override a blocking validation (closed period, lock
                           date, duplicate); requires --reason
  -y, --yes                skip the confirmation prompt
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Deactivate a customer. It is an undo verb, so --reason is required.
  mnemosyne customer archive "Grupo Alameda" --reason "Customer inactive since 2025"
  # Archive one that still shows a balance: --force overrides the check, never the reason.
  mnemosyne customer archive "Grupo Alameda" --force --reason "Uncollectible balance already written off"
```

### `mnemosyne customer restore` (alias: restaurar)

```
Usage: mnemosyne customer restore|restaurar [options] <ref>

Put an archived customer back in service

Arguments:
  ref                      customer number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          justification recorded in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Put an archived customer back in service.
  mnemosyne customer restore "Grupo Alameda"
  # With the justification that lands in the audit trail.
  mnemosyne customer restore "Grupo Alameda" --reason "Reactivated with the 2026 contract"
```

### `mnemosyne customer tax` (alias: fiscal)

```
Usage: mnemosyne customer tax|fiscal [options] [command]

The fiscal profile CFDI 4.0 stamps against: RFC, regime, postal code, UsoCFDI

Options:
  -h, --help                 display help for command

Commands:
  show|ver [options] <ref>   Show the fiscal profile and what is missing before
                             this customer can be stamped
  set|fijar [options] <ref>  Set RFC, regime, postal code or UsoCFDI, validated
                             against the SAT catalogs before writing
  list|listar [options]      The pre-billing control: customers whose fiscal
                             profile is incomplete or malformed
  help [command]             display help for command
```

#### `mnemosyne customer tax show` (alias: ver)

```
Usage: mnemosyne customer tax show|ver [options] <ref>

Show the fiscal profile and what is missing before this customer can be stamped

Arguments:
  ref                                      customer number, name or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The fiscal profile, and what is missing before this customer can be stamped.
  mnemosyne customer tax show "Grupo Alameda"
  # As JSON, for a pre-billing gate.
  mnemosyne customer tax show "Grupo Alameda" --json
```

#### `mnemosyne customer tax set` (alias: fijar)

```
Usage: mnemosyne customer tax set|fijar [options] <ref>

Set RFC, regime, postal code or UsoCFDI, validated against the SAT catalogs
before writing

Arguments:
  ref                      customer number, name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --rfc <rfc>              the RFC (form-validated: AAAA######XXX)
  --tax-regime <code>      c_RegimenFiscal code: 601, 612, 626…
  --postal-code <cp>       fiscal address postal code (5 digits)
  --uso-cfdi <code>        default c_UsoCFDI: G01, G03, P01…
  --reason <text>          justification recorded in the audit trail; required
                           with --rfc
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # The four fields CFDI 4.0 stamps against, validated against the SAT catalogs.
  mnemosyne customer tax set "Grupo Alameda" --rfc GAL150623QK8 --tax-regime 601 --postal-code 06600 --uso-cfdi G03 --reason "Tax status certificate of July"
  # Only the default UsoCFDI.
  mnemosyne customer tax set "Grupo Alameda" --uso-cfdi G01 --reason "Customer request"
```

#### `mnemosyne customer tax list` (alias: listar)

```
Usage: mnemosyne customer tax list|listar [options]

The pre-billing control: customers whose fiscal profile is incomplete or
malformed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --missing                                only customers that could NOT be stamped today
  -h, --help                               display help for command

Examples:
  # The whole pre-billing control, as CSV.
  mnemosyne customer tax list --format csv
  # Only the customers that could NOT be stamped today.
  mnemosyne customer tax list --missing
```

## `mnemosyne invoice` (alias: factura)

```
Usage: mnemosyne invoice|factura [options] [command]

Customer invoices: draft, inspect, issue to the ledger and void (never stamped
here)

Options:
  -h, --help                       display help for command

Commands:
  list|listar [options] [search]   List invoices by customer, state, period or
                                   days past due
  show|ver [options] <ref>         Show one invoice with its lines, the cash
                                   applied and its ledger entry
  create|crear [options]           Create a DRAFT invoice from scratch: a local
                                   document, neither posted nor stamped
  issue|emitir [options] <ref>     Issue an invoice: post DR receivable / CR
                                   revenue / CR VAT. Does not stamp or send
  void|anular [options] <ref>      Void a local invoice and reverse its ledger
                                   entry and that of its cost of sales; refuses
                                   one whose CFDI is not recorded cancelled or
                                   with cash applied
  edit|editar [options] <ref>      Edit a DRAFT invoice: dates, payment method,
                                   memo or its lines (issued ones are voided or
                                   credited, never edited)
  line|linea                       The lines of an issued invoice
  delete|eliminar [options] <ref>  Delete a DRAFT that never touched the ledger;
                                   its folio stays as a documented gap
  series|serie                     Folio series: the counters this entity draws
                                   document numbers from
  help [command]                   display help for command
```

### `mnemosyne invoice list` (alias: listar)

```
Usage: mnemosyne invoice list|listar [options] [search]

List invoices by customer, state, period or days past due

Arguments:
  search                                   text to match in the invoice number or the customer name

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --customer <ref>                         only this customer (number, name or id)
  --overdue-days <n>                       only open invoices at least this many days past due
  -h, --help                               display help for command

Examples:
  # Open invoices of one customer that are at least 30 days past due.
  mnemosyne invoice list --customer "Grupo Alameda" --overdue-days 30
  # Everything sent in July 2026, as CSV.
  mnemosyne invoice list --period 2026-07 --status sent --format csv
```

### `mnemosyne invoice show` (alias: ver)

```
Usage: mnemosyne invoice show|ver [options] <ref>

Show one invoice with its lines, the cash applied and its ledger entry

Arguments:
  ref                                      invoice number (INV-2026-00042) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The invoice with its lines, the cash applied and its ledger entry.
  mnemosyne invoice show INV-2026-00042
  # As JSON, for a script that reads amount_due.
  mnemosyne invoice show INV-2026-00042 --json
```

### `mnemosyne invoice create` (alias: crear)

```
Usage: mnemosyne invoice create|crear [options]

Create a DRAFT invoice from scratch: a local document, neither posted nor
stamped

Options:
  -e, --entity <idOrName>    legal entity to operate on (defaults to the active
                             one)
  -t, --tenant <id>          tenant (firm) whose data to scope to
  -u, --user <email>         acting user, for attribution and permissions
  --customer <ref>           customer number, name or id
  --line <spec...>           a line:
                             "account=4100;qty=2;price=1500;tax-rate=16;description=…".
                             tax-rate= is a RATE in % (16 means 16%), not an
                             amount. On Mexican books a line with no rate says
                             vat=0, vat=exento or vat=no_objeto. See the key
                             list below
  --from-file <path>         JSON array of lines instead of repeated --line
  --date <date>              invoice date (YYYY-MM-DD); defaults to today
  --due-date <date>          due date; defaults to the customer's payment terms
  --payment-method <method>  PUE (the customer pays it whole by the end of its
                             month) or PPD (later or in parts). It decides the
                             month the VAT is owed; required on Mexican books
  --currency <code>          billing currency; defaults to the customer's, or
                             the entity's if the customer keeps none
  --terms <text>             payment terms printed on the document
  --memo <text>              memo
  --po-number <text>         the customer purchase order this bills against
  --json                     JSON output
  -y, --yes                  skip the confirmation prompt
  -h, --help                 display help for command

Keys accepted in --line (key=value pairs separated by ";"; "_" and "-" are the same):
  account       revenue account code (required)
  qty           quantity; defaults to 1
  quantity      same as qty
  price         unit price before tax (required)
  unit-price    same as price
  vat           VAT of the line: 16, 8 (border region), 0, exento or no_objeto; required on Mexican books unless tax-rate says the rate
  tax-rate      IVA RATE in percent: 16 means 16% — NOT an amount; one in force on the invoice date
  tax           deprecated (warns; retired in 2.0.0): same as tax-rate
  tax-code      tax code of the line
  description   the line's text; defaults to the account name
  cost-center   cost center id
  project       project id
  item          inventory item code: the line is a sale of that item, and issuing the invoice posts its cost of sales
  lot           the lot sold, by its number in inventory item show; required when the item was created with --specific


Examples:
  # One service line at 16% IVA. Inside --line the pairs are separated by
  # SEMICOLONS, and tax-rate= is a RATE in percent — 16 means 16%, not 16 pesos.
  # Collected later or in parts: PPD, and its VAT is owed as it is collected.
  mnemosyne invoice create --customer "Grupo Alameda" --date 2026-07-15 --payment-method PPD --line "account=4200;qty=1;price=85000.00;tax-rate=16;description=Servicios contables julio"
  # Goods and services on one document, against the customer's purchase order.
  mnemosyne invoice create --customer "Grupo Alameda" --payment-method PPD --po-number OC-2026-118 --line "account=4100;qty=10;price=1250.00;tax-rate=16" --line "account=4200;qty=1;price=32000.00;tax-rate=16"
  # On Mexican books every line says its VAT. With no rate to give, vat= says why:
  # vat=0 (taxed at 0%), vat=exento (exempt) or vat=no_objeto (not subject to VAT).
  mnemosyne invoice create --customer "Grupo Alameda" --payment-method PUE --due-date 2026-07-31 --date 2026-07-01 --line "account=4200;price=18000.00;vat=exento;description=Renta de casa habitacion"
```

### `mnemosyne invoice issue` (alias: emitir)

```
Usage: mnemosyne invoice issue|emitir [options] <ref>

Issue an invoice: post DR receivable / CR revenue / CR VAT. Does not stamp or
send

Arguments:
  ref                      invoice number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  -h, --help               display help for command

Examples:
  # Post DR receivable / CR revenue / CR IVA. It does not stamp and does not send.
  mnemosyne invoice issue INV-2026-00042
  # See the entry it would post, writing nothing.
  mnemosyne invoice issue INV-2026-00042 --dry-run
```

### `mnemosyne invoice void` (alias: anular)

```
Usage: mnemosyne invoice void|anular [options] <ref>

Void a local invoice and reverse its ledger entry and that of its cost of sales;
refuses one whose CFDI is not recorded cancelled or with cash applied

Arguments:
  ref                      invoice number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Void a local invoice and reverse its ledger entry. --reason is required.
  mnemosyne invoice void INV-2026-00042 --reason "Emitida al cliente equivocado"
  # See what would be reversed before deciding.
  mnemosyne invoice void INV-2026-00042 --dry-run
```

### `mnemosyne invoice edit` (alias: editar)

```
Usage: mnemosyne invoice edit|editar [options] <ref>

Edit a DRAFT invoice: dates, payment method, memo or its lines (issued ones are
voided or credited, never edited)

Arguments:
  ref                        invoice number or id

Options:
  -e, --entity <idOrName>    legal entity to operate on (defaults to the active
                             one)
  -t, --tenant <id>          tenant (firm) whose data to scope to
  -u, --user <email>         acting user, for attribution and permissions
  --line <spec...>           REPLACE all lines:
                             "account=4100;qty=2;price=1500;tax-rate=16;…"
                             (repeatable). Key list in invoice create --help
  --from-file <path>         JSON array of lines instead of repeated --line
  --date <date>              new invoice date (YYYY-MM-DD)
  --due-date <date>          new due date
  --payment-method <method>  new payment method, PUE or PPD
  --memo <text>              new memo
  --po-number <text>         new purchase order reference
  --json                     JSON output
  -y, --yes                  skip the confirmation prompt
  -h, --help                 display help for command

Examples:
  # Move the due date of a DRAFT and correct its memo.
  mnemosyne invoice edit INV-2026-00043 --due-date 2026-08-30 --memo "Vence a 45 dias por convenio"
  # The customer will pay in September after all: its VAT is then owed when it does.
  mnemosyne invoice edit INV-2026-00043 --payment-method PPD
  # Replace ALL the lines of the draft: what you pass IS the invoice.
  mnemosyne invoice edit INV-2026-00043 --line "account=4200;qty=1;price=92000.00;tax-rate=16"
```

### `mnemosyne invoice line` (alias: linea)

```
Usage: mnemosyne invoice line|linea [options] [command]

The lines of an issued invoice

Options:
  -h, --help                 display help for command

Commands:
  set|fijar [options] <ref>  Say the VAT regime of a line with no VAT, on an
                             invoice already issued: neither its amounts nor its
                             entry change
  help [command]             display help for command
```

#### `mnemosyne invoice line set` (alias: fijar)

```
Usage: mnemosyne invoice line set|fijar [options] <ref>

Say the VAT regime of a line with no VAT, on an invoice already issued: neither
its amounts nor its entry change

Arguments:
  ref                      invoice number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --line <n>               line number
  --vat <regime>           0 (taxed at 0 %), exento (exempt) or no_objeto (not
                           subject to VAT)
  --reason <text>          why it takes that regime; kept in the audit trail
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  A sale with no VAT, typed before the lines said their regime, was the rent of a house:
    mnemosyne invoice line set INV-2026-00043 --line 1 --vat exento --reason "House rent"
```

### `mnemosyne invoice delete` (alias: eliminar)

```
Usage: mnemosyne invoice delete|eliminar [options] <ref>

Delete a DRAFT that never touched the ledger; its folio stays as a documented
gap

Arguments:
  ref                      invoice number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Delete a DRAFT that never reached the ledger; the folio stays as an explained gap.
  mnemosyne invoice delete INV-2026-00043 --reason "Capturada por duplicado"
  # See the gap it would leave, writing nothing.
  mnemosyne invoice delete INV-2026-00043 --dry-run
```

### `mnemosyne invoice series` (alias: serie)

```
Usage: mnemosyne invoice series|serie [options] [command]

Folio series: the counters this entity draws document numbers from

Options:
  -h, --help                 display help for command

Commands:
  list|listar [options]      List the folio counters, the last number issued and
                             the next one
  check|verificar [options]  Report gaps in the invoice folio series; a gap with
                             an audit trail is explained, one without is a
                             finding
  help [command]             display help for command
```

#### `mnemosyne invoice series list` (alias: listar)

```
Usage: mnemosyne invoice series list|listar [options]

List the folio counters, the last number issued and the next one

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Each folio counter, the last number issued and the next one.
  mnemosyne invoice series list
  # The same, as JSON, for the numbering audit.
  mnemosyne invoice series list --json
```

#### `mnemosyne invoice series check` (alias: verificar)

```
Usage: mnemosyne invoice series check|verificar [options]

Report gaps in the invoice folio series; a gap with an audit trail is explained,
one without is a finding

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <year>                            only this fiscal year of the series
  --strict                                 exit 4 even when every gap is explained
  -h, --help                               display help for command

Examples:
  # Report the gaps in the folio series; an explained gap is not a finding.
  mnemosyne invoice series check
  # Only fiscal 2026, and fail (exit 4) even when every gap is explained.
  mnemosyne invoice series check --year 2026 --strict
```

## `mnemosyne receipt` (alias: cobro)

```
Usage: mnemosyne receipt|cobro [options] [command]

Customer collections: record cash, apply on-account balance, unapply, and
reverse bounced checks

Options:
  -h, --help                            display help for command

Commands:
  record|registrar [options] [invoice]  Record cash received: against an
                                        invoice, releasing the IVA it was
                                        holding, or with no invoice as a
                                        customer advance
  show|ver [options] <ref>              Show one collection: its applications
                                        (live and history), REP status and
                                        ledger entry
  list|listar [options]                 List collections by customer, date,
                                        application state or missing REP
  apply|aplicar [options] <ref>         Apply the on-account balance of a
                                        collection to invoices: releases PPD
                                        IVA, and an advance cancels the IVA it
                                        caused instead of causing it again. It
                                        covers procedure A of Anexo 20, Appendix
                                        6 (the sale invoiced whole); under
                                        procedure B the advance moves to revenue
                                        by a journal entry
  unapply|desaplicar [options] <ref>    Unapply a collection from an invoice as
                                        a NEW event: reopens it and puts the
                                        cash back on account
  reverse|reversar [options] <ref>      Reverse a collection whose money did not
                                        stay, saying why: mirrors every entry,
                                        reopens invoices, re-parks IVA
  cause|causa                           The cause of a reversed collection: what
                                        happened to its money
  allocation|aplicacion                 A receipt's allocations to its invoices
  trace|rastro                          The payment trace of a registered
                                        receipt: the customer's bank and
                                        account, its cheque, and our bank
                                        account
  transfer|traspaso                     A transfer of a customer's cash on
                                        account to another customer
  help [command]                        display help for command
```

### `mnemosyne receipt record` (alias: registrar)

```
Usage: mnemosyne receipt record|registrar [options] [invoice]

Record cash received: against an invoice, releasing the IVA it was holding, or
with no invoice as a customer advance

Arguments:
  invoice                      invoice number or id; without it the cash is an
                               advance, and --customer names who paid it

Options:
  --customer <ref>             the customer who paid (number, name or id);
                               required with no invoice, and with one it must be
                               the invoice's own
  --tax-rate <rate>            IVA treatment of an advance: 16, 8, 0, exempt
                               (exento) or not-subject (no-objeto); with no
                               invoice it is required, and with one it states
                               the treatment of the excess --on-account leaves;
                               the IVA is caused on collection
  --on-account                 let the amount exceed the invoice due: the excess
                               stays on account as an advance and causes its IVA
                               on collection (LIVA art. 1-B), at --tax-rate or
                               the invoice's own rate
  --check-number <number>      number of the customer's cheque (with --method
                               check); the vouchers file declares it in the
                               Cheque node
  --payer-bank <code>          c_Banco code (3 digits) of the bank the customer
                               paid from; checked against the SAT list
  --payer-account <number>     account the customer paid from (for a cheque, the
                               account it is drawn on); needs --payer-bank or
                               --payer-foreign-bank
  --payer-foreign-bank <name>  full name of the customer's bank when it is
                               foreign, instead of --payer-bank
  --amount <amount>            amount, in the document currency
  --date <date>                value date (YYYY-MM-DD); defaults to today
  --method <method>            cash, check, ach, wire, spei, credit_card,
                               debit_card, stripe, paypal or other; required,
                               never assumed: a terminal asks for it
  --bank <account>             bank account name or id; without it, the entity's
                               only one (in cash, its only cash box); with
                               several, it is refused
  --bank-amount <amount>       what the bank credited, in the currency of the
                               bank account, when that is not the receipt's: the
                               gap against the invoice's rate is realized FX
                               (fx_payment_through_other_currency_account =
                               bank_amount)
  --reference <text>           bank reference or transfer number
  --json                       JSON output
  -e, --entity <idOrName>      legal entity to operate on (defaults to the
                               active one)
  -t, --tenant <id>            tenant (firm) whose data to scope to
  -u, --user <email>           acting user, for attribution and permissions
  -y, --yes                    skip the confirmation prompt
  --dry-run                    compute and show the full effect; write nothing
                               and call nothing external
  --idempotency-key <key>      client dedupe key, stored on success: a retry
                               with the same key and payload returns the
                               recorded result
  -h, --help                   display help for command

Examples:
  # Cash received against one invoice; this releases the PPD IVA it was holding.
  mnemosyne receipt record INV-2026-00042 --amount 98600.00 --date 2026-07-31 --method spei --reference "SPEI 0123456789"
  # Take more than the invoice owes; the excess stays on account as an advance and causes its IVA today, at the invoice's rate.
  mnemosyne receipt record INV-2026-00042 --amount 120000.00 --method spei --on-account
  # See the entry it would post, writing nothing.
  mnemosyne receipt record INV-2026-00042 --amount 98600.00 --method spei --dry-run
  # An advance with no invoice yet: 1,000.00 stays in customer advances and its 160.00 of IVA is caused today.
  mnemosyne receipt record --customer "Grupo Alameda" --amount 1160.00 --method spei --tax-rate 16
```

### `mnemosyne receipt show` (alias: ver)

```
Usage: mnemosyne receipt show|ver [options] <ref>

Show one collection: its applications (live and history), REP status and ledger
entry

Arguments:
  ref                                      payment number (PMT-2026-00042) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # One collection: its applications, live and historic, its REP and its entry.
  mnemosyne receipt show PMT-2026-00042
  # As JSON, for a script that reads the unapplied remainder.
  mnemosyne receipt show PMT-2026-00042 --json
```

### `mnemosyne receipt list` (alias: listar)

```
Usage: mnemosyne receipt list|listar [options]

List collections by customer, date, application state or missing REP

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --customer <ref>                         only this customer (number, name or id)
  --unapplied                              only collections with an on-account remainder
  --needs-rep                              only completed collections with no REP linked
  -h, --help                               display help for command

Examples:
  # Collections from one customer during July 2026.
  mnemosyne receipt list --customer "Grupo Alameda" --since 2026-07-01 --until 2026-07-31
  # Cash still sitting on account, and completed collections with no REP linked.
  mnemosyne receipt list --unapplied --needs-rep
```

### `mnemosyne receipt apply` (alias: aplicar)

```
Usage: mnemosyne receipt apply|aplicar [options] <ref>

Apply the on-account balance of a collection to invoices: releases PPD IVA, and
an advance cancels the IVA it caused instead of causing it again. It covers
procedure A of Anexo 20, Appendix 6 (the sale invoiced whole); under procedure B
the advance moves to revenue by a journal entry

Arguments:
  ref                      payment number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --invoice <spec...>      invoice with amount: "INV-2026-00042:2500"
                           (repeatable), or a bare ref with --amount
  --amount <amount>        amount for a single --invoice without an inline
                           amount
  --json                   JSON output
  --withholding <spec...>  what the customer withheld, which settles the invoice
                           with the cash: "isr:1000" or "iva:1066.67"
                           (repeatable); with several invoices,
                           "INV-2026-00042:isr:1000"
  --date <date>            day of the application (YYYY-MM-DD), which dates its
                           entry, the allocation and the invoice's last payment;
                           defaults to today in the entity's time zone
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  -h, --help               display help for command

Examples:
  # Apply an on-account balance to two invoices, each amount after the colon.
  mnemosyne receipt apply PMT-2026-00042 --invoice "INV-2026-00042:2500.00" --invoice "INV-2026-00051:1800.00"
  # A single invoice, with the amount as its own flag.
  mnemosyne receipt apply PMT-2026-00042 --invoice INV-2026-00042 --amount 2500.00
  # The customer paid 9533.33 on fees of 10000 + VAT: it withheld 10 % ISR and 2/3 of the VAT.
  mnemosyne receipt apply PMT-2026-00042 --invoice INV-2026-00042:9533.33 --withholding isr:1000 --withholding iva:1066.67
  # Dated: the entry, the allocation and the invoice's last payment carry May 20, and so does the IVA it causes.
  mnemosyne receipt apply PMT-2026-00042 --invoice INV-2026-00042:2500.00 --date 2026-05-20
```

### `mnemosyne receipt unapply` (alias: desaplicar)

```
Usage: mnemosyne receipt unapply|desaplicar [options] <ref>

Unapply a collection from an invoice as a NEW event: reopens it and puts the
cash back on account

Arguments:
  ref                      payment number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --invoice <ref>          the invoice to unapply from
  --reason <text>          why: it lands in the audit trail and the ledger
                           description
  --json                   JSON output
  --date <date>            day of the unapply (YYYY-MM-DD), which dates its
                           entry and the closed allocation; defaults to today in
                           the entity's time zone
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  -h, --help               display help for command

Examples:
  # A NEW event, not an erasure: it reopens the invoice, and the cash goes back on account with the PPD IVA it caused.
  mnemosyne receipt unapply PMT-2026-00042 --invoice INV-2026-00042 --reason "Aplicada a la factura equivocada"
  # See what would be reopened before doing it.
  mnemosyne receipt unapply PMT-2026-00042 --invoice INV-2026-00042 --reason "Revision del cobro de julio" --dry-run
  # Dated: the mirror and the closed allocation carry May 25.
  mnemosyne receipt unapply PMT-2026-00042 --invoice INV-2026-00042 --reason "Aplicada a la factura equivocada" --date 2026-05-25
```

### `mnemosyne receipt reverse` (alias: reversar)

```
Usage: mnemosyne receipt reverse|reversar [options] <ref>

Reverse a collection whose money did not stay, saying why: mirrors every entry,
reopens invoices, re-parks IVA

Arguments:
  ref                      payment number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --cause <cause>          what happened to the money: not_collected (it never
                           became yours) or taken_back (it arrived and was taken
                           back, as in a chargeback); with none, a cheque takes
                           not_collected and any other method keeps no cause
  --fee <amount>           bank fee charged for the return (not yet supported:
                           needs a fee role account)
  --date <date>            day the cheque bounced or the money was given back
                           (YYYY-MM-DD): it dates the mirrors, the IVA
                           corrections and the closed allocations; defaults to
                           today in the entity's time zone
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # A chargeback: the money arrived and the bank took it back.
  mnemosyne receipt reverse PMT-2026-00042 --cause taken_back --reason "Contracargo 4853"
  # A cheque returned unpaid: with no --cause a cheque takes not_collected.
  mnemosyne receipt reverse PMT-2026-00042 --reason "Devuelto por fondos insuficientes"
  # See the mirror it would post, writing nothing.
  mnemosyne receipt reverse PMT-2026-00042 --dry-run
```

### `mnemosyne receipt cause` (alias: causa)

```
Usage: mnemosyne receipt cause|causa [options] [command]

The cause of a reversed collection: what happened to its money

Options:
  -h, --help                        display help for command

Commands:
  record|registrar [options] <ref>  State the cause of a collection that was
                                    reversed with none: written once, audited,
                                    posts nothing
  help [command]                    display help for command
```

#### `mnemosyne receipt cause record` (alias: registrar)

```
Usage: mnemosyne receipt cause record|registrar [options] <ref>

State the cause of a collection that was reversed with none: written once,
audited, posts nothing

Arguments:
  ref                      payment number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --cause <cause>          what happened to the money: not_collected (it never
                           became yours) or taken_back (it arrived and was taken
                           back, as in a chargeback)
  --reason <text>          justification recorded in the audit trail (required)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  # A direct debit reversed with no cause turned out to be a dispute after it was paid.
  mnemosyne receipt cause record PMT-2026-00042 --cause taken_back --reason "Disputed by the payer on June 9"
  # See what would be written, writing nothing.
  mnemosyne receipt cause record PMT-2026-00042 --cause not_collected --dry-run
```

### `mnemosyne receipt allocation` (alias: aplicacion)

```
Usage: mnemosyne receipt allocation|aplicacion [options] [command]

A receipt's allocations to its invoices

Options:
  -h, --help                    display help for command

Commands:
  close|cerrar [options] <ref>  Close the live allocation a reversed collection
                                still has on an invoice (ar check:
                                orphan-application): dated at the reversal,
                                audited, posts nothing
  help [command]                display help for command
```

#### `mnemosyne receipt allocation close` (alias: cerrar)

```
Usage: mnemosyne receipt allocation close|cerrar [options] <ref>

Close the live allocation a reversed collection still has on an invoice (ar
check: orphan-application): dated at the reversal, audited, posts nothing

Arguments:
  ref                      payment number or id of the reversed collection

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --invoice <ref>          invoice number or id the live allocation settles
  --reason <text>          why it is closed: written to the audit trail
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  ar check named PMT-2026-00042 (reversed) → INV-2026-00051 116.00 under orphan-application; see what would be closed:
    mnemosyne receipt allocation close PMT-2026-00042 --invoice INV-2026-00051 --reason "Left live by its reversal" --dry-run
  Close it; the reversal already reopened the invoice, so nothing posts:
    mnemosyne receipt allocation close PMT-2026-00042 --invoice INV-2026-00051 --reason "Left live by its reversal"
```

### `mnemosyne receipt trace` (alias: rastro)

```
Usage: mnemosyne receipt trace|rastro [options] [command]

The payment trace of a registered receipt: the customer's bank and account, its
cheque, and our bank account

Options:
  -h, --help                            display help for command

Commands:
  record|registrar [options] <receipt>  Complete the empty trace fields of a
                                        registered receipt from its evidence:
                                        only empty fields, audited, posts
                                        nothing
  help [command]                        display help for command
```

#### `mnemosyne receipt trace record` (alias: registrar)

```
Usage: mnemosyne receipt trace record|registrar [options] <receipt>

Complete the empty trace fields of a registered receipt from its evidence: only
empty fields, audited, posts nothing

Arguments:
  receipt                      receipt number or id

Options:
  -e, --entity <idOrName>      legal entity to operate on (defaults to the
                               active one)
  -t, --tenant <id>            tenant (firm) whose data to scope to
  -u, --user <email>           acting user, for attribution and permissions
  --check-number <number>      cheque number; only for a receipt by the
                               customer's cheque
  --payer-bank <code>          c_Banco code (3 digits) of the bank the customer
                               paid from, or that issued its cheque
  --payer-account <number>     account the customer paid from, or the one its
                               cheque is drawn on
  --payer-foreign-bank <name>  name of the customer's bank when it is a foreign
                               one
  --bank <account>             bank account (name or id) the money went into;
                               only one that posts to the ledger account its
                               entry moved
  --reason <text>              justification recorded in the audit trail
                               (required)
  --json                       JSON output
  -y, --yes                    skip the confirmation prompt
  --dry-run                    compute and show the full effect; write nothing
                               and call nothing external
  --idempotency-key <key>      not needed: this command already deduplicates on
                               the state it writes; accepted and ignored
  -h, --help                   display help for command

Examples:
  # A SPEI recorded without --bank or the customer's bank: complete it from the CEP.
  mnemosyne receipt trace record PMT-2026-00001 --bank "Operativa BBVA" --payer-bank 002 --payer-account 002180009876543210 --reason "CEP of the transfer"
  # A customer cheque recorded without its number: look first, then complete it from the deposit slip.
  mnemosyne receipt trace record PMT-2026-00002 --check-number 4501 --payer-bank 072 --payer-account 1234567890 --dry-run
```

### `mnemosyne receipt transfer` (alias: traspaso)

```
Usage: mnemosyne receipt transfer|traspaso [options] [command]

A transfer of a customer's cash on account to another customer

Options:
  -h, --help                        display help for command

Commands:
  record|registrar [options] <ref>  Transfer a customer's cash on account to
                                    another customer, as agreed: audited, posts
                                    DR/CR customer advances, no bank, revenue or
                                    IVA
  help [command]                    display help for command
```

#### `mnemosyne receipt transfer record` (alias: registrar)

```
Usage: mnemosyne receipt transfer record|registrar [options] <ref>

Transfer a customer's cash on account to another customer, as agreed: audited,
posts DR/CR customer advances, no bank, revenue or IVA

Arguments:
  ref                      payment number or id of the receipt whose cash on
                           account is transferred

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --customer <customer>    the customer who receives the credit (number, name or
                           id)
  --amount <amount>        amount to transfer, at most the cash on account of
                           the receipt
  --date <date>            the agreed day of the transfer (YYYY-MM-DD), which
                           dates its entry; defaults to today in the entity's
                           time zone
  --reason <text>          justification recorded in the audit trail (required)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # The two customers and the entity agreed that PMT-2026-00042's cash on account is now Grupo Alameda's: look first.
  mnemosyne receipt transfer record PMT-2026-00042 --customer "Grupo Alameda" --amount 1160.00 --date 2026-06-15 --reason "Convenio del 15 de junio" --dry-run
  # Then record it: DR/CR customer advances on June 15, no bank, revenue or IVA.
  mnemosyne receipt transfer record PMT-2026-00042 --customer "Grupo Alameda" --amount 1160.00 --date 2026-06-15 --reason "Convenio del 15 de junio" --yes
```

## `mnemosyne credit-note` (alias: nota-credito)

```
Usage: mnemosyne credit-note|nota-credito [options] [command]

Credit notes: returns, discounts and corrections against the receivable (never
stamped here)

Options:
  -h, --help                          display help for command

Commands:
  create|crear [options]              Create a DRAFT credit note, linked to its
                                      invoice (fiscal tie) or standalone with an
                                      explicit customer
  show|ver [options] <ref>            Show one credit note with its
                                      applications, available balance and ledger
                                      entry
  list|listar [options]               List credit notes by customer, type, state
                                      or unapplied balance
  issue|emitir [options] <ref>        Issue the note: post DR returns + DR VAT /
                                      CR receivable, and bring back the units it
                                      returns at their cost. Does not stamp
  apply|aplicar [options] <ref>       Apply an issued note to invoices; what is
                                      not applied stays as customer credit
  unapply|desaplicar [options] <ref>  Undo the application of a note to an
                                      invoice: the invoice owes it again and the
                                      note has it available. Posts no entry,
                                      because applying it posted none
  refund|reembolso                    The refunds of a note: the money given
                                      back to the customer
  void|anular [options] <ref>         Void a note with nothing applied: reverse
                                      its entry and its VAT, take back out the
                                      units it returned, and leave it void.
                                      Refuses one whose CFDI is not recorded
                                      cancelled
  help [command]                      display help for command
```

### `mnemosyne credit-note create` (alias: crear)

```
Usage: mnemosyne credit-note create|crear [options]

Create a DRAFT credit note, linked to its invoice (fiscal tie) or standalone
with an explicit customer

Options:
  -e, --entity <idOrName>      legal entity to operate on (defaults to the
                               active one)
  -t, --tenant <id>            tenant (firm) whose data to scope to
  -u, --user <email>           acting user, for attribution and permissions
  --type <type>                one of: devolucion, descuento, correccion,
                               anticipo
  --amount <amount>            subtotal of the credit, before tax
  --tax <amount>               tax (IVA) of the credit; with --invoice it
                               defaults to the invoice's proportion and may
                               differ from it by 0.01 at most; without, it is
                               required (on Mexican books, 0 unless --relates-to
                               names the CFDI)
  --invoice <ref>              the invoice this note credits (recommended: it
                               drives the IVA side)
  --customer <ref>             customer, when there is no linked invoice
  --return <line=quantity...>  units that come back to inventory when the note
                               is issued, as <invoice line>=<quantity>;
                               repeatable
  --relates-to <uuid>          UUID of the original CFDI, when the invoice is
                               not in the system
  --date <date>                credit date (YYYY-MM-DD); defaults to today in
                               the zona_horaria policy zone
  --memo <text>                memo
  --json                       JSON output
  -y, --yes                    skip the confirmation prompt
  -h, --help                   display help for command

Examples:
  # A return tied to its invoice: with no --tax it takes the invoice's IVA proportion (5000.00 at 16 % -> 800.00).
  mnemosyne credit-note create --type devolucion --invoice INV-2026-00042 --amount 5000.00 --memo "Devolucion de 4 piezas"
  # The same return of merchandise: 4 units of line 1 go back to inventory when the note is issued.
  mnemosyne credit-note create --type devolucion --invoice INV-2026-00042 --amount 5000.00 --return 1=4
  # A discount when the original invoice is not in the system, only its CFDI.
  mnemosyne credit-note create --type descuento --customer "Grupo Alameda" --amount 2500.00 --tax 400.00 --relates-to 3F2504E0-4F89-11D3-9A0C-0305E82C3301
```

### `mnemosyne credit-note show` (alias: ver)

```
Usage: mnemosyne credit-note show|ver [options] <ref>

Show one credit note with its applications, available balance and ledger entry

Arguments:
  ref                                      credit note number (CN-2026-00042) or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # One note with its applications, its available balance and its ledger entry.
  mnemosyne credit-note show CN-2026-00007
  # As JSON, for a script that reads the balance left to apply.
  mnemosyne credit-note show CN-2026-00007 --json
```

### `mnemosyne credit-note list` (alias: listar)

```
Usage: mnemosyne credit-note list|listar [options]

List credit notes by customer, type, state or unapplied balance

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --customer <ref>                         only this customer (number, name or id)
  --type <type>                            only this type: devolucion, descuento, correccion, anticipo
  --open                                   only issued notes with balance left to apply (the live customer credit)
  -h, --help                               display help for command

Examples:
  # Issued notes with credit left to apply — the live customer credit.
  mnemosyne credit-note list --open
  # Returns only, for one customer.
  mnemosyne credit-note list --type devolucion --customer "Grupo Alameda"
```

### `mnemosyne credit-note issue` (alias: emitir)

```
Usage: mnemosyne credit-note issue|emitir [options] <ref>

Issue the note: post DR returns + DR VAT / CR receivable, and bring back the
units it returns at their cost. Does not stamp

Arguments:
  ref                      credit note number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  -h, --help               display help for command

Examples:
  # Post DR returns + DR IVA / CR receivable. It does not stamp.
  mnemosyne credit-note issue CN-2026-00007
  # See the entry it would post, writing nothing.
  mnemosyne credit-note issue CN-2026-00007 --dry-run
```

### `mnemosyne credit-note apply` (alias: aplicar)

```
Usage: mnemosyne credit-note apply|aplicar [options] <ref>

Apply an issued note to invoices; what is not applied stays as customer credit

Arguments:
  ref                      credit note number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --invoice <spec...>      invoice with amount: "INV-2026-00042:2500"
                           (repeatable), or a bare ref with --amount
  --amount <amount>        amount for a single --invoice without an inline
                           amount
  --date <date>            day of the application (YYYY-MM-DD, default today in
                           the entity's time zone), from which the invoice owes
                           less; never before the note or the invoice, and only
                           in an open period
  --dry-run                run the real path and roll back
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Apply an issued note to one invoice; what is left stays as customer credit.
  mnemosyne credit-note apply CN-2026-00007 --invoice "INV-2026-00042:5800.00"
  # Two invoices at once, run for real and rolled back, to check the arithmetic.
  mnemosyne credit-note apply CN-2026-00007 --invoice "INV-2026-00042:3000.00" --invoice "INV-2026-00051:2800.00" --dry-run
  # Settled with the customer on 5 August and captured later: the invoice owes less from that day.
  mnemosyne credit-note apply CN-2026-00007 --invoice "INV-2026-00042:5800.00" --date 2026-08-05
```

### `mnemosyne credit-note unapply` (alias: desaplicar)

```
Usage: mnemosyne credit-note unapply|desaplicar [options] <ref>

Undo the application of a note to an invoice: the invoice owes it again and the
note has it available. Posts no entry, because applying it posted none

Arguments:
  ref                      credit note number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --invoice <ref>          the invoice the note was applied to: number or id
  --reason <text>          why it is undone; it stays on the application and in
                           the audit trail
  --date <date>            day of the undo (YYYY-MM-DD, default today); never
                           before the application, and only in an open period
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

The whole of what the note has on that invoice is undone; apply it again for another amount. The application is kept, closed, with who undid it and why. With nothing left applied, the note can be voided with `credit-note void`.

Examples:
  See both balances it would leave, writing nothing:
    mnemosyne credit-note unapply CN-2026-00007 --invoice INV-2026-00042 --reason "Applied to the wrong invoice" --dry-run
  Undo it on the last day of July, still open:
    mnemosyne credit-note unapply CN-2026-00007 --invoice INV-2026-00042 --reason "Applied to the wrong invoice" --date 2026-07-31
```

### `mnemosyne credit-note refund` (alias: reembolso)

```
Usage: mnemosyne credit-note refund|reembolso [options] [command]

The refunds of a note: the money given back to the customer

Options:
  -h, --help                        display help for command

Commands:
  record|registrar [options] <ref>  Record the money of a note given back to the
                                    customer: posts receivable against bank, and
                                    the IVA paper deducts the note in that month
  help [command]                    display help for command
```

#### `mnemosyne credit-note refund record` (alias: registrar)

```
Usage: mnemosyne credit-note refund record|registrar [options] <ref>

Record the money of a note given back to the customer: posts receivable against
bank, and the IVA paper deducts the note in that month

Arguments:
  ref                      credit note number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --amount <amount>        amount given back; without it, all the note has left
  --date <date>            day the money left (YYYY-MM-DD, default today); never
                           before the note
  --bank <account>         bank account it left from, by name or id; without it,
                           the entity's only one; with several, it is refused
  --dry-run                run the real path and roll back
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

It moves no money: it records a transfer already made. A note on a sale already collected lowers the VAT of the month it is refunded, or applied to another invoice, and not of the month it is issued (RLIVA art. 24). `entry reverse` undoes it, with the entry `credit-note show` names.

Examples:
  mnemosyne credit-note refund record CN-2026-00007 --dry-run
  mnemosyne credit-note refund record CN-2026-00007 --date 2026-09-15 --bank "Operativa BBVA"
```

### `mnemosyne credit-note void` (alias: anular)

```
Usage: mnemosyne credit-note void|anular [options] <ref>

Void a note with nothing applied: reverse its entry and its VAT, take back out
the units it returned, and leave it void. Refuses one whose CFDI is not recorded
cancelled

Arguments:
  ref                      credit note number or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --date <date>            date of the mirror (YYYY-MM-DD, default today); never
                           before the note or its last undone application. An
                           entry already reversed keeps the mirror it has
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

A note applied to an invoice is refused until `credit-note unapply` undoes it, and so is one whose CFDI is not recorded as cancelled: this cancels nothing before the SAT.

Examples:
  See the mirror it would post, writing nothing:
    mnemosyne credit-note void CN-2026-00007 --reason "Issued to the wrong customer" --dry-run
  Void it with the mirror dated on the last day of July, still open:
    mnemosyne credit-note void CN-2026-00007 --reason "Issued to the wrong customer" --date 2026-07-31
```

## `mnemosyne ar` (alias: cxc)

```
Usage: mnemosyne ar|cxc [options] [command]

Receivables controls: reconcile the subledger against the control account, run
named diagnostics

Options:
  -h, --help                     display help for command

Commands:
  reconcile|conciliar [options]  Subledger (open invoices − unapplied credit
                                 notes) vs the cxc control account, naming
                                 manual entries
  check|verificar [options]      Named receivables diagnostics; `--check` with
                                 no value lists them, `--check a,b` selects
  help [command]                 display help for command
```

### `mnemosyne ar reconcile` (alias: conciliar)

```
Usage: mnemosyne ar reconcile|conciliar [options]

Subledger (open invoices − unapplied credit notes) vs the cxc control account,
naming manual entries

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 exit 4 on any delta, however small the list of suspects
  --as-of <date>                           read both sides at the end of this day (YYYY-MM-DD): the ledger cut there, and what each invoice owed then; defaults to today
  -h, --help                               display help for command

Examples:
  # The subledger against the cxc control account, naming the manual entries.
  mnemosyne ar reconcile
  # Exit 4 on any delta, however small, so CI can block on it.
  mnemosyne ar reconcile --strict
  # Both sides at the end of March: the ledger cut there, and what each invoice owed then.
  mnemosyne ar reconcile --as-of 2026-03-31
```

### `mnemosyne ar check` (alias: verificar)

```
Usage: mnemosyne ar check|verificar [options]

Named receivables diagnostics; `--check` with no value lists them, `--check a,b`
selects

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --check [names]                          comma-separated diagnostics to run; bare --check lists the battery
  --strict                                 exit 4 on warnings too, not only blocking findings
  -h, --help                               display help for command

Examples:
  # List the diagnostics this battery can run, and run none of them.
  mnemosyne ar check --check
  # Run two of them, failing on warnings too.
  mnemosyne ar check --check duplicate-invoice,stale-unapplied-cash --strict
```

## `mnemosyne ap` (alias: cxp)

```
Usage: mnemosyne ap|cxp [options] [command]

Payables controls: reconcile the vendor subledger against the control account,
and run the named checks

Options:
  -h, --help                     display help for command

Commands:
  reconcile|conciliar [options]  Vendor subledger (open bills) vs the cxp
                                 control account, naming the reconciling items
  check|verificar [options]      Named payables checks; `--check` with no value
                                 lists them, `--check a,b` selects
  help [command]                 display help for command
```

### `mnemosyne ap reconcile` (alias: conciliar)

```
Usage: mnemosyne ap reconcile|conciliar [options]

Vendor subledger (open bills) vs the cxp control account, naming the reconciling
items

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --as-of <date>                           read both sides at the end of this day (YYYY-MM-DD): the ledger cut there, and what each bill owed then; defaults to today
  --explain                                spell out every reconciling item in prose, not just the table
  -h, --help                               display help for command

Examples:
  # The vendor subledger against the cxp control account, as of today.
  mnemosyne ap reconcile
  # At the close date, spelling out every reconciling item in prose.
  mnemosyne ap reconcile --as-of 2026-07-31 --explain
  # Exit 4 on any delta, for CI.
  mnemosyne ap reconcile --as-of 2026-07-31 --strict
```

### `mnemosyne ap check` (alias: verificar)

```
Usage: mnemosyne ap check|verificar [options]

Named payables checks; `--check` with no value lists them, `--check a,b` selects

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --check [names]                          comma-separated checks to run; bare --check lists the battery
  -h, --help                               display help for command

Examples:
  # Every named payables check, for the active entity.
  mnemosyne ap check
  # The names of the checks, without touching the database.
  mnemosyne ap check --check
  # One check, exit 4 on its warning too, for CI.
  mnemosyne ap check --check cancelled-cfdi-open --strict
```

## `mnemosyne bank` (alias: banco)

```
Usage: mnemosyne bank|banco [options] [command]

Bank accounts and bank statements: master data and imported statements

Options:
  -h, --help                              display help for command

Commands:
  account|cuenta                          Bank accounts as master data: identifiers, currency and the 1:1 GL mapping
  statement|estado-cuenta                 Bank statements as documents: import, inspect and check their integrity
  transaction|movimiento                  Bank transactions: what the bank says happened, before anyone explains it
  book-item|partida-libros                The other side: posted journal lines against the bank GL account, still unsealed
  match|cotejo                            Matching a bank transaction to what the books already say about it
  reconciliation|conciliacion             The reconciliation session: the two-sided arithmetic that makes `balanced` mean something
  reconciling-item|partida-conciliatoria  Reconciling items as rows: what explains the difference, with age, owner, due date and escalation
  adjustment|ajuste                       The fees, VAT, interest and withholdings a reconciliation uncovers, created as DRAFTS
  fee|comision                            Bank fees as an accounting act: the charge as an expense and its VAT moved to creditable in the month of the charge
  interest|interes                        Interest earned on bank balances: income at its GROSS amount and the tax the bank withheld as a prepayment in the entity’s favour
  check|cheque                            Paper checks as a fiscal fact: when the bank actually paid one, which under the VAT law is when the payment counts
  help [command]                          display help for command
```

### `mnemosyne bank account` (alias: cuenta)

```
Usage: mnemosyne bank account|cuenta [options] [command]

Bank accounts as master data: identifiers, currency and the 1:1 GL mapping

Options:
  -h, --help                       display help for command

Commands:
  create|crear [options] <name>    Register a bank account, validating the CLABE
                                   check digit, the ABA routing checksum, the
                                   currency against the GL account and the 1:1
                                   mapping
  list|listar [options] [query]    List the accounts with currency, type, GL
                                   account, book balance and the last approved
                                   reconciliation
  show|ver [options] <account>     Show one account: masked identifiers, SAT
                                   bank key, book vs bank balance and the
                                   reconciliation anchor
  edit|editar [options] <account>  Change master data, recording the before and
                                   after field by field
  set|fijar [options] <account>    Write the 1:1 GL mapping, refusing the change
                                   when the old account has posted entries
  help [command]                   display help for command
```

#### `mnemosyne bank account create` (alias: crear)

```
Usage: mnemosyne bank account create|crear [options] <name>

Register a bank account, validating the CLABE check digit, the ABA routing
checksum, the currency against the GL account and the 1:1 mapping

Arguments:
  name                                                     name this account is known by inside the books

Options:
  -e, --entity <idOrName>                                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                        tenant (firm) whose data to scope to
  -u, --user <email>                                       acting user, for attribution and permissions
  --bank <name>                                            name of the institution
  --gl-account <code>                                      GL account this bank account maps to, 1:1 (code or id)
  --currency <code>                                        3-letter ISO code; must equal the GL account currency
  --type <checking|savings|petty-cash|credit-card|escrow>  account nature; credit-card is a LIABILITY and maps to a liability GL account (default: "checking")
  --clabe <18 digits>                                      CLABE; stored encrypted, only the last 4 are ever shown
  --account-number <number>                                account number; stored encrypted
  --routing-ach <9 digits>                                 ABA routing number for ACH
  --routing-wire <9 digits>                                ABA routing number for wires
  --sat-bank-code <ccc>                                    SAT c_Banco key; derived from the CLABE when omitted
  --branch <text>                                          branch
  --swift <code>                                           SWIFT/BIC
  --iban <code>                                            IBAN
  --foreign-bank                                           the bank is not resident in Mexico: vouchers declare c_Banco 999 and the bank name; requires --reason, and no --sat-bank-code or --clabe
  --reason <text>                                          justification recorded in the audit trail; required with --foreign-bank
  --dry-run                                                run every validation and the insert, then roll it back
  --json                                                   JSON output
  -y, --yes                                                skip the confirmation prompt
  -h, --help                                               display help for command

Examples:
  # The peso operating account, mapped 1:1 to the cash account of the chart.
  # The CLABE is 18 digits and its check digit is verified before anything is written.
  mnemosyne bank account create "BBVA Operativa MXN" --bank "BBVA Mexico" --gl-account 1111 --currency MXN --clabe 012180001234567899
  # A second peso account on its own GL account. --currency is re-checked
  # against the GL account, so a mismatch is refused and never converted.
  # HEADS UP, measured: the chart seeds 1112 "Banco Nacional - USD" with NO
  # currency_code (src/services/accounting/chart-seed.ts:94), and the service
  # resolves it through COALESCE(a.currency_code, le.functional_currency),
  # which lands on MXN. So an example using --currency USD against 1112 parses
  # and is then REFUSED. Until the seed gives that account its own currency, no
  # dollar account is written here: a copyable example that does not run is
  # worse than no example at all.
  mnemosyne bank account create "Santander Operativa MXN" --bank "Santander Mexico" --gl-account 1115 --currency MXN --clabe 014180011223344558
  # A company card is a LIABILITY and maps to a liability account. --dry-run
  # runs the real insert, unique 1:1 index included, and rolls it back.
  mnemosyne bank account create "Banorte Empresarial" --bank "Banorte" --gl-account 2110 --currency MXN --type credit-card --dry-run
  # An account at a bank not resident in Mexico: its account number, no CLABE
  # and no SAT code, and the mark with the reason the audit trail keeps.
  mnemosyne bank account create "First Example Operativa" --bank "First Example Bank, N.A." --gl-account 1115 --currency MXN --account-number 000123456789 --foreign-bank --reason "Account opened in New York" --dry-run
```

#### `mnemosyne bank account list` (alias: listar)

```
Usage: mnemosyne bank account list|listar [options] [query]

List the accounts with currency, type, GL account, book balance and the last
approved reconciliation

Arguments:
  query                                                    match against the account name or the bank name

Options:
  -e, --entity <idOrName>                                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                        tenant (firm) whose data to scope to
  -u, --user <email>                                       acting user, for attribution and permissions
  -n, --limit <n>                                          maximum rows to return
  --offset <n>                                             skip this many rows
  -s, --status <state...>                                  filter by lifecycle state (repeatable)
  -a, --all                                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>                  output format (default: "table")
  --json                                                   shorthand for --format json
  -o, --output <path>                                      write to a file instead of stdout
  --fields [names]                                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                                              identifiers only, one per line, for piping
  --type <checking|savings|petty-cash|credit-card|escrow>  only accounts of this nature
  --currency <code>                                        only accounts in this currency
  --all-entities                                           every entity of the tenant, for a firm's overview; still bounded inside the SQL
  -h, --help                                               display help for command

Examples:
  # Every account of the active entity, with its GL mapping and both balances.
  mnemosyne bank account list
  # Only the dollar ones, as JSON.
  mnemosyne bank account list --currency USD --json
  # Every entity of the firm at once; the tenant bound stays inside the SQL.
  mnemosyne bank account list --all-entities --format csv
```

#### `mnemosyne bank account show` (alias: ver)

```
Usage: mnemosyne bank account show|ver [options] <account>

Show one account: masked identifiers, SAT bank key, book vs bank balance and the
reconciliation anchor

Arguments:
  account                                  account name or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --redacted                               drop even the last 4 digits of the identifiers, for a shared screen
  -h, --help                               display help for command

Examples:
  # One account: masked identifiers, SAT bank key and the reconciliation anchor.
  mnemosyne bank account show "BBVA Operativa MXN"
  # For a screen somebody else can see: not even the last four digits.
  mnemosyne bank account show "BBVA Operativa MXN" --redacted
```

#### `mnemosyne bank account edit` (alias: editar)

```
Usage: mnemosyne bank account edit|editar [options] <account>

Change master data, recording the before and after field by field

Arguments:
  account                                                  account name or id

Options:
  -e, --entity <idOrName>                                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                        tenant (firm) whose data to scope to
  -u, --user <email>                                       acting user, for attribution and permissions
  --name <text>                                            new account name
  --bank <name>                                            new institution name
  --branch <text>                                          branch; empty clears it
  --type <checking|savings|petty-cash|credit-card|escrow>  account nature
  --currency <code>                                        currency; re-checked against the GL account
  --clabe <18 digits>                                      CLABE; requires --reason. Empty clears it
  --account-number <number>                                account number; requires --reason. Empty clears it
  --routing-ach <9 digits>                                 ABA routing for ACH; requires --reason. Empty clears it
  --routing-wire <9 digits>                                ABA routing for wires; requires --reason. Empty clears it
  --sat-bank-code <ccc>                                    SAT c_Banco key; empty clears it
  --swift <code>                                           SWIFT/BIC; empty clears it
  --iban <code>                                            IBAN; empty clears it
  --foreign-bank                                           the bank is not resident in Mexico: vouchers declare c_Banco 999 and the bank name; requires --reason
  --no-foreign-bank                                        remove the foreign-bank mark; requires --reason
  --reason <text>                                          justification recorded in the audit trail; required for identifiers and the foreign-bank mark
  --dry-run                                                apply the change and roll it back, showing what would differ
  -y, --yes                                                skip the confirmation prompt
  --json                                                   JSON output
  -h, --help                                               display help for command

Examples:
  # Rename it and record the branch: nothing sensitive changes here.
  mnemosyne bank account edit "BBVA Operativa MXN" --name "BBVA Operativa Principal" --branch "Polanco"
  # The CLABE is the identifier the money leaves by, so --reason is required,
  # the before and after land MASKED in the append-only audit trail, and it
  # asks before writing. -y skips the question, never the reason.
  mnemosyne bank account edit "BBVA Operativa MXN" --clabe 012180001234567899 --reason "Cambio de CLABE notificado por el banco el 2026-07-01"
  # An empty value CLEARS the field; omitting the flag leaves it alone.
  mnemosyne bank account edit "Santander Operativa MXN" --swift ""
  # The bank is not resident in Mexico: its vouchers declare c_Banco 999 and the
  # bank name. Only a person sets the mark, always with --reason, and an
  # account at a foreign bank keeps no SAT code and no CLABE.
  mnemosyne bank account edit "First Example USD" --sat-bank-code "" --foreign-bank --reason "Account opened in New York"
```

#### `mnemosyne bank account set` (alias: fijar)

```
Usage: mnemosyne bank account set|fijar [options] <account>

Write the 1:1 GL mapping, refusing the change when the old account has posted
entries

Arguments:
  account                  account name or id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --force                  override a blocking validation (closed period, lock
                           date, duplicate); requires --reason
  --gl-account <code>      GL account to map to (code or id)
  --reason <text>          justification recorded in the audit trail; required
                           by --force
  --dry-run                apply the remap and roll it back
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Point the account at the GL account it really is; refused when the old one
  # already carries posted entries.
  mnemosyne bank account set "BBVA Operativa MXN" --gl-account 1111
  # Remap over an account that DOES have posted entries: --force, and --force
  # is what makes --reason mandatory.
  mnemosyne bank account set "Santander Operativa MXN" --gl-account 1115 --force --reason "El mayor quedo mal asignado en la migracion de abril"
```

### `mnemosyne bank statement` (alias: estado-cuenta)

```
Usage: mnemosyne bank statement|estado-cuenta [options] [command]

Bank statements as documents: import, inspect and check their integrity

Options:
  -h, --help                           display help for command

Commands:
  import|importar [options] <file...>  Parse, normalize and stage a bank
                                       statement, deduplicating by native id or
                                       content hash; posts NOTHING to the ledger
  list|listar [options]                List imported statements by account and
                                       period, with opening and closing balance,
                                       line count and the balance chain
  show|ver [options] <id>              Show one statement: electronic sequence
                                       number, date range, hash of the original
                                       file and the profile applied
  check|verificar [options] [id]       Run the seven integrity checks and EXIT 4
                                       naming which one broke
  help [command]                       display help for command
```

#### `mnemosyne bank statement import` (alias: importar)

```
Usage: mnemosyne bank statement import|importar [options] <file...>

Parse, normalize and stage a bank statement, deduplicating by native id or
content hash; posts NOTHING to the ledger

Arguments:
  file                                                          statement files; combine with --dir to take a whole folder

Options:
  -e, --entity <idOrName>                                       legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                             tenant (firm) whose data to scope to
  -u, --user <email>                                            acting user, for attribution and permissions
  --account <ref>                                               bank account these statements belong to (name or id)
  --format <csv|camt053|mt940|ofx|qfx|mt942|camt054|bai2|xlsx>  format of the FILE (not of the output; use --json for that); sniffed from the content when omitted
  --profile <name>                                              CSV column profile to read the file with
  --dir <path>                                                  import every file in this folder as well
  --closing-balance <amount>                                    closing balance you assert, for a format that carries none (a CSV); refused if the file says otherwise
  --dry-run                                                     parse, run the seven checks and roll the write back
  --json                                                        JSON output
  -y, --yes                                                     skip the confirmation prompt
  -h, --help                                                    display help for command

Examples:
  # A CAMT.053 the bank publishes: the format is sniffed and both balances come
  # inside it. Re-importing the same file adds nothing, because the dedupe is by
  # the content hash a trigger computes and not by an id the bank may not publish.
  mnemosyne bank statement import ./extractos/bbva-2026-07.xml --account "BBVA Operativa MXN"
  # A CSV carries no closing balance: assert it. If the file does carry one and
  # they differ the import is refused, which is what catches a truncated download.
  mnemosyne bank statement import ./extractos/santander-2026-07.csv --account "Santander Operativa MXN" --format csv --profile santander-mx --closing-balance 184320.55
  # A whole folder, parsed and run through the seven checks, writing nothing.
  mnemosyne bank statement import ./extractos/julio/bbva-01.csv --dir ./extractos/julio --account "BBVA Operativa MXN" --dry-run
```

#### `mnemosyne bank statement list` (alias: listar)

```
Usage: mnemosyne bank statement list|listar [options]

List imported statements by account and period, with opening and closing
balance, line count and the balance chain

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <ref>                          only this bank account (name or id)
  --since <date>                           statements whose period ENDS on or after this date (YYYY-MM-DD)
  --until <date>                           statements whose period STARTS on or before this date (YYYY-MM-DD)
  -h, --help                               display help for command

Examples:
  # Every statement imported for one account, with opening and closing balance.
  mnemosyne bank statement list --account "BBVA Operativa MXN"
  # The third quarter across every account, as CSV for the audit file.
  mnemosyne bank statement list --since 2026-07-01 --until 2026-09-30 --format csv
```

#### `mnemosyne bank statement show` (alias: ver)

```
Usage: mnemosyne bank statement show|ver [options] <id>

Show one statement: electronic sequence number, date range, hash of the original
file and the profile applied

Arguments:
  id                                       statement id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --lines                                  include the statement lines
  -n, --limit <n>                          maximum lines to list with --lines (default 500)
  -h, --help                               display help for command

Examples:
  # The document: sequence number, date range, hash of the file and the profile used.
  mnemosyne bank statement show 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510
  # With its lines, capped so a four-thousand-line statement does not fill the screen.
  mnemosyne bank statement show 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510 --lines --limit 200
```

#### `mnemosyne bank statement check` (alias: verificar)

```
Usage: mnemosyne bank statement check|verificar [options] [id]

Run the seven integrity checks and EXIT 4 naming which one broke

Arguments:
  id                                       one statement; without it, the latest of each account

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --check [names]                          comma-separated checks to run; bare --check lists them (cadena-de-saldos, continuidad, huecos-y-traslapes, identidad, moneda, secuencia, reversos)
  -a, --all                                every statement of the entity, not just the latest per account
  --account <ref>                          every statement of this bank account (name or id)
  --since <date>                           only statements whose period ends on or after this date (YYYY-MM-DD)
  -h, --help                               display help for command

Examples:
  # Bare --check lists the seven checks and touches no database.
  mnemosyne bank statement check --check
  # The latest statement of every account; exit 4 NAMES the check that broke.
  mnemosyne bank statement check
  # One statement, balance chain only, with warnings blocking as well.
  mnemosyne bank statement check 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510 --check cadena-de-saldos --strict
```

### `mnemosyne bank transaction` (alias: movimiento)

```
Usage: mnemosyne bank transaction|movimiento [options] [command]

Bank transactions: what the bank says happened, before anyone explains it

Options:
  -h, --help                              display help for command

Commands:
  list|listar [options] [query]           List bank transactions filtered by account, date range, direction, amount, text, type and match state
  show|ver [options] <id>                 Show one transaction: the normalized line, the statement it came from and the live matches that explain it
  reclassify|reclasificar [options] <id>  Correct what kind of line a bank transaction is (fee, interest, debit, credit, adjustment); refused when the sign disagrees, the line is matched, or a treasury entry already posted it
  help [command]                          display help for command
```

#### `mnemosyne bank transaction list` (alias: listar)

```
Usage: mnemosyne bank transaction list|listar [options] [query]

List bank transactions filtered by account, date range, direction, amount, text,
type and match state

Arguments:
  query                                          hledger-style terms: desc:<text>, amt:[>|<|>=|<=]<amount>; a bare word means desc:

Options:
  -e, --entity <idOrName>                        legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                              tenant (firm) whose data to scope to
  -u, --user <email>                             acting user, for attribution and permissions
  -n, --limit <n>                                maximum rows to return
  --offset <n>                                   skip this many rows
  -s, --status <state...>                        filter by lifecycle state (repeatable)
  -a, --all                                      no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>        output format (default: "table")
  --json                                         shorthand for --format json
  -o, --output <path>                            write to a file instead of stdout
  --fields [names]                               comma-separated columns; with no value, lists the available ones
  -q, --quiet                                    identifiers only, one per line, for piping
  --account <ref>                                only this bank account (name or id)
  --since <date>                                 transactions on or after this date (YYYY-MM-DD)
  --until <date>                                 transactions on or before this date (YYYY-MM-DD)
  --unmatched                                    only transactions with no live match; shorthand for -s unmatched
  --direction <in|out>                           money in (positive amount) or out (negative amount)
  --type <debit|credit|fee|interest|adjustment>  transaction nature as the bank classified it (not its direction)
  -h, --help                                     display help for command

Examples:
  # What the bank says happened in July and nobody has explained yet.
  mnemosyne bank transaction list --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --unmatched
  # hledger-style terms in one quoted argument: a bare word searches the
  # description, amt: compares the amount. Money out, over 10,000.
  mnemosyne bank transaction list "desc:CFE amt:>10000" --direction out --account "BBVA Operativa MXN"
  # Only what the BANK classified as a fee, which is its nature and not its direction.
  mnemosyne bank transaction list --type fee --account "BBVA Operativa MXN" --json
```

#### `mnemosyne bank transaction show` (alias: ver)

```
Usage: mnemosyne bank transaction show|ver [options] <id>

Show one transaction: the normalized line, the statement it came from and the
live matches that explain it

Arguments:
  id                                       transaction id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --raw                                    include raw_data exactly as the bank published it; it can carry the counterparty in the clear
  -h, --help                               display help for command

Examples:
  # One movement, the statement it came from and the live matches that explain it.
  mnemosyne bank transaction show 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # With raw_data exactly as the bank published it: it can carry the
  # counterparty in the clear, so it is opt-in.
  mnemosyne bank transaction show 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --raw
```

#### `mnemosyne bank transaction reclassify` (alias: reclasificar)

```
Usage: mnemosyne bank transaction reclassify|reclasificar [options] <id>

Correct what kind of line a bank transaction is (fee, interest, debit, credit,
adjustment); refused when the sign disagrees, the line is matched, or a treasury
entry already posted it

Arguments:
  id                                             transaction id

Options:
  -e, --entity <idOrName>                        legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                              tenant (firm) whose data to scope to
  -u, --user <email>                             acting user, for attribution and permissions
  --type <debit|credit|fee|interest|adjustment>  what the line really is
  --reason <text>                                justification recorded in the audit trail
  --dry-run                                      run every check and write nothing
  --json                                         JSON output
  -y, --yes                                      skip the confirmation prompt
  -h, --help                                     display help for command

Examples:
  # A commission the importer did not recognize, so `bank fee post` sees it.
  mnemosyne bank transaction reclassify 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --type fee --reason "Monthly account fee"
  # Check what would happen without writing.
  mnemosyne bank transaction reclassify 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --type debit --dry-run
```

### `mnemosyne bank book-item` (alias: partida-libros)

```
Usage: mnemosyne bank book-item|partida-libros [options] [command]

The other side: posted journal lines against the bank GL account, still unsealed

Options:
  -h, --help                       display help for command

Commands:
  list|listar [options] <account>  List posted journal lines against the bank GL
                                   account that are still unsealed, oldest
                                   first, with their age
  help [command]                   display help for command
```

#### `mnemosyne bank book-item list` (alias: listar)

```
Usage: mnemosyne bank book-item list|listar [options] <account>

List posted journal lines against the bank GL account that are still unsealed,
oldest first, with their age

Arguments:
  account                                  bank account whose GL account the entries were posted to (name or id)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --since <date>                           entries on or after this entry date (YYYY-MM-DD)
  --until <date>                           entries on or before this entry date (YYYY-MM-DD)
  --over-days <n>                          only what has gone MORE than this many days without showing up at the bank
  -h, --help                               display help for command

Examples:
  # What the books say went through the bank and the bank has not shown yet,
  # oldest first. The argument is the BANK account, not its GL code.
  mnemosyne bank book-item list "BBVA Operativa MXN"
  # Only what has been waiting more than 30 days: the outstanding-check candidates.
  mnemosyne bank book-item list "BBVA Operativa MXN" --over-days 30 --format csv
```

### `mnemosyne bank match` (alias: cotejo)

```
Usage: mnemosyne bank match|cotejo [options] [command]

Matching a bank transaction to what the books already say about it

Options:
  -h, --help                               display help for command

Commands:
  preview|previsualizar [options] [tx-id]  Show what the engine would propose, with the score broken into its signals and every gate’s verdict, WITHOUT applying anything
  run|ejecutar [options]                   Run the engine over one account and period, applying ONLY what clears the confidence threshold, the amount floor, an open period and an exact-amount hard signal
  apply|aplicar [options] [id...]          Apply the engine’s proposal for the named transactions in ONE transaction, idempotently, linked to the session
  create|crear [options]                   Build an explicit match group of N bank transactions against M book items plus adjustments, requiring Σbank = Σbooks + Σadjustments
  unapply|desaplicar [options] <match-id>  Undo a match with a typed reason, releasing the book-item seal; refuses if the session is already approved or posted, and touches no posted journal entry
  help [command]                           display help for command
```

#### `mnemosyne bank match preview` (alias: previsualizar)

```
Usage: mnemosyne bank match preview|previsualizar [options] [tx-id]

Show what the engine would propose, with the score broken into its signals and
every gate’s verdict, WITHOUT applying anything

Arguments:
  tx-id                                    one transaction; without it, every unmatched one of --account

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <ref>                          bank account to sweep when no transaction id is given
  --since <date>                           transactions on or after this date (YYYY-MM-DD)
  --until <date>                           transactions on or before this date (YYYY-MM-DD)
  --top <n>                                maximum TRANSACTIONS to preview (not candidates per transaction)
  --min-confidence <n>                     raise the engine confidence a proposal needs before `run` would apply it (0..1); never below the panel (cotejo_umbral_confianza)
  --max-amount <amount>                    lower the ceiling for an automatic match; the panel (cotejo_monto_maximo_auto) and the hard floor still win
  --rules-only                             a proposal outside the date window counts as not applicable
  -h, --help                               display help for command

Examples:
  # What the engine would propose for one movement, signal by signal and gate
  # by gate, applying nothing.
  mnemosyne bank match preview 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # Sweep July with the SAME gates run would use. Write them identically or the
  # preview stops predicting what the write will do.
  mnemosyne bank match preview --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --min-confidence 0.9 --max-amount 50000
```

#### `mnemosyne bank match run` (alias: ejecutar)

```
Usage: mnemosyne bank match run|ejecutar [options]

Run the engine over one account and period, applying ONLY what clears the
confidence threshold, the amount floor, an open period and an exact-amount hard
signal

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --account <ref>          bank account to sweep (name or id)
  --since <date>           transactions on or after this date (YYYY-MM-DD)
  --until <date>           transactions on or before this date (YYYY-MM-DD)
  --min-confidence <n>     raise the engine confidence a proposal needs to be
                           applied (0..1); never below the panel
                           (cotejo_umbral_confianza)
  --max-amount <amount>    lower the ceiling for an automatic match; the panel
                           (cotejo_monto_maximo_auto) and the hard floor still
                           win
  --rules-only             refuse a proposal outside the date window
  --top <n>                maximum transactions to evaluate in this run
  --session <id>           reconciliation session these matches belong to
  --dry-run                do the whole thing and roll it back
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Apply only what clears every gate. A proposal decided by description
  # similarity alone is never applied, however high it scores.
  mnemosyne bank match run --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --min-confidence 0.9
  # The same run, rolled back, to read what it would seal before sealing it.
  mnemosyne bank match run --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --dry-run
  # Tie the matches to the open session so the arithmetic of the month counts them.
  mnemosyne bank match run --account "BBVA Operativa MXN" --session 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --max-amount 25000
```

#### `mnemosyne bank match apply` (alias: aplicar)

```
Usage: mnemosyne bank match apply|aplicar [options] [id...]

Apply the engine’s proposal for the named transactions in ONE transaction,
idempotently, linked to the session

Arguments:
  id                       bank transaction ids; or feed them through --stdin

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --stdin                  read the ids from standard input, whitespace
                           separated
  --session <id>           reconciliation session these matches belong to
  --dry-run                do the whole thing and roll it back
  -y, --yes                skip the grouped confirmation
  --json                   JSON output
  -h, --help               display help for command

Examples:
  # Apply the engine proposal for two movements, in ONE database transaction.
  mnemosyne bank match apply 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 7a1d09f4-6b28-4c31-8e05-9f42d7c1a63b
  # The whole effect, rolled back.
  mnemosyne bank match apply 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --dry-run
  # Ids from a file: --stdin eats standard input, so no TTY is left to ask on
  # and the confirmation has to be given by name with -y.
  mnemosyne bank match apply --stdin -y < movimientos-julio.txt
```

#### `mnemosyne bank match create` (alias: crear)

```
Usage: mnemosyne bank match create|crear [options]

Build an explicit match group of N bank transactions against M book items plus
adjustments, requiring Σbank = Σbooks + Σadjustments

Options:
  -e, --entity <idOrName>        legal entity to operate on (defaults to the
                                 active one)
  -t, --tenant <id>              tenant (firm) whose data to scope to
  -u, --user <email>             acting user, for attribution and permissions
  --account <ref>                bank account the whole group belongs to (name
                                 or id)
  --transaction <ids>            comma-separated bank transaction ids: the bank
                                 side
  --book-item <ids>              comma-separated book side: <id> for a journal
                                 line, or <type>:<id> (journal_entry_line,
                                 invoice, bill, customer_payment,
                                 vendor_payment)
  --adjust <concept=amount>      declared adjustment (bank fee, FX difference);
                                 repeatable (default: [])
  --residual <keep|write-off>    what happens to what is left over: keep it
                                 live, or write it off against an account
  --write-off-account <account>  GL account the residual is written off against
  --session <id>                 reconciliation session this group belongs to
  --dry-run                      do the whole thing and roll it back
  --json                         JSON output
  -y, --yes                      skip the confirmation prompt
  -h, --help                     display help for command

Examples:
  # One deposit that settles two invoices. The group is refused unless
  # the bank side, the book side and the adjustments add up to each other.
  mnemosyne bank match create --account "BBVA Operativa MXN" --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --book-item invoice:2e6c94b1-7d05-4f83-a219-64bd8c30f7a5,invoice:3d91e7a5-24bf-4c68-9013-8ad5f6207e4c
  # A short payment: the wire fee the bank kept is DECLARED as an adjustment and
  # written off. Declaring it is not posting it: no journal entry is created here.
  mnemosyne bank match create --account "BBVA Operativa MXN" --transaction 7a1d09f4-6b28-4c31-8e05-9f42d7c1a63b --book-item 2e6c94b1-7d05-4f83-a219-64bd8c30f7a5 --adjust "comision por transferencia=-35.00" --residual write-off --write-off-account 6310
```

#### `mnemosyne bank match unapply` (alias: desaplicar)

```
Usage: mnemosyne bank match unapply|desaplicar [options] <match-id>

Undo a match with a typed reason, releasing the book-item seal; refuses if the
session is already approved or posted, and touches no posted journal entry

Arguments:
  match-id                 the match to undo; its whole group goes with it

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <code>          typed reason, required: cotejo-erroneo |
                           monto-incorrecto | duplicado | movimiento-reversado |
                           documento-cancelado | reclasificacion |
                           error-de-captura
  --dry-run                do the whole thing and roll it back
  -y, --yes                skip the confirmation
  --json                   JSON output
  -h, --help               display help for command

Examples:
  # Undo a match with its typed reason: the whole group goes with it and the
  # book-item seal is released. It refuses once the session is approved or posted.
  mnemosyne bank match unapply 1f8b47c9-90d2-4e35-b6a1-c73f025d8e91 --reason cotejo-erroneo
  # A movement the bank published twice, without the confirmation prompt.
  mnemosyne bank match unapply 1f8b47c9-90d2-4e35-b6a1-c73f025d8e91 --reason duplicado -y
```

### `mnemosyne bank reconciliation` (alias: conciliacion)

```
Usage: mnemosyne bank reconciliation|conciliacion [options] [command]

The reconciliation session: the two-sided arithmetic that makes `balanced` mean
something

Options:
  -h, --help                             display help for command

Commands:
  run|ejecutar [options] <account>       Guided monthly pass over one account: statement, matching engine, session and reconciling items; it ALWAYS stops before approve and post, and prints what is missing
  open|abrir [options] <account>         Open the period session, asserting the opening balance equals the previous session closing and refusing date gaps and overlaps
  list|listar [options]                  List sessions by account, state and period, with the FROZEN variance and how many items are still open
  status|estado [options] [session]      Recompute the variance LIVE and print the two-sided breakdown: bank balance, its items one by one, adjusted; books balance, its items, adjusted; and the difference
  close|cerrar [options] <session>       Recompute the whole arithmetic and move the session to `balanced` ONLY if the variance is exactly zero (or within the policy tolerance) and every item is classified and dated
  approve|aprobar [options] <session>    Sign the session, requiring that the approver is not the preparer, and freeze an immutable snapshot with a hash of its members and its balances
  reopen|reabrir [options] <session>     Reopen an approved or posted session to in_progress, withdrawing its signature (kept in the audit trail) and reversing the entries a post booked; refused under a closed fiscal period
  post|contabilizar [options] <session>  Post the approved adjustment entries and seal the session’s book lines as reconciled, blocking their edit, their void and their date change
  generate|generar [options] <session>   Produce the two-sided bank reconciliation statement for the audit file: json for the whole document, md/csv/tsv for the line-by-line statement, plain text to print
  help [command]                         display help for command
```

#### `mnemosyne bank reconciliation run` (alias: ejecutar)

```
Usage: mnemosyne bank reconciliation run|ejecutar [options] <account>

Guided monthly pass over one account: statement, matching engine, session and
reconciling items; it ALWAYS stops before approve and post, and prints what is
missing

Arguments:
  account                                                       bank account to reconcile (name or id)

Options:
  -e, --entity <idOrName>                                       legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                             tenant (firm) whose data to scope to
  -u, --user <email>                                            acting user, for attribution and permissions
  --note <text>                                                 free annotation stored with the record
  --period <yyyy-mm>                                            period to reconcile; or give --since and --until together
  --since <date>                                                first day of the period (YYYY-MM-DD)
  --until <date>                                                last day of the period (YYYY-MM-DD)
  --file <path>                                                 statement to import first; without it, the one already imported for the period is used
  --format <csv|camt053|mt940|ofx|qfx|mt942|camt054|bai2|xlsx>  format of the FILE given in --file (not of the output; use --json for that), as in `bank statement import`
  --profile <name>                                              CSV column profile to read --file with
  --min-confidence <n>                                          raise the engine confidence a proposal needs to be applied (0..1); never below the panel (cotejo_umbral_confianza)
  --max-amount <amount>                                         lower the ceiling for an automatic match; the panel (cotejo_monto_maximo_auto) and the hard floor still win
  --stop-at <extracto|cotejo|sesion|partidas|estado>            stop after this step; it never goes past `estado`, and never reaches approve or post
  --resume                                                      continue the session already open for this period instead of refusing
  --dry-run                                                     walk the real path and roll it back
  --json                                                        JSON output
  -y, --yes                                                     skip the confirmation prompt
  -h, --help                                                    display help for command

Examples:
  # The guided monthly pass over one account: statement, matching engine,
  # session and reconciling items. It ALWAYS stops before approve and post,
  # and prints what is still missing.
  mnemosyne bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --file ./extractos/bbva-2026-07.xml
  # Stop after the matching step to look before anything is opened, and roll back.
  mnemosyne bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --stop-at cotejo --dry-run
  # Continue the session already open for the period instead of refusing.
  mnemosyne bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --resume --min-confidence 0.9
```

#### `mnemosyne bank reconciliation open` (alias: abrir)

```
Usage: mnemosyne bank reconciliation open|abrir [options] <account>

Open the period session, asserting the opening balance equals the previous
session closing and refusing date gaps and overlaps

Arguments:
  account                     bank account to open the session on (name or id)

Options:
  -e, --entity <idOrName>     legal entity to operate on (defaults to the active
                              one)
  -t, --tenant <id>           tenant (firm) whose data to scope to
  -u, --user <email>          acting user, for attribution and permissions
  --note <text>               free annotation stored with the record
  --period <yyyy-mm>          period of the session; or give --since and --until
                              together
  --since <date>              first day of the period (YYYY-MM-DD)
  --until <date>              last day of the period (YYYY-MM-DD)
  --closing-balance <amount>  closing balance you assert; it is COMPARED against
                              the statement, never substituted for it
  --statement <id>            the statement to tie the session to, when the
                              period has more than one
  --baseline <amount>         first session only: the reconciled balance the
                              account starts from; refused unless it equals the
                              books at --baseline-date
  --baseline-date <date>      date of --baseline (YYYY-MM-DD); by default the
                              day before the period
  --dry-run                   do the whole thing and roll it back
  --json                      JSON output
  -y, --yes                   skip the confirmation prompt
  -h, --help                  display help for command

Examples:
  # Open July: the opening balance must equal the previous session closing, and
  # a gap or an overlap of dates is refused.
  mnemosyne bank reconciliation open "BBVA Operativa MXN" --period 2026-07
  # Assert the closing balance you were given: it is COMPARED against the
  # statement, never substituted for it.
  mnemosyne bank reconciliation open "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --closing-balance 1284730.18
  # The account's FIRST session, from the migrated opening: only July is left to
  # explain. Refused, with the difference, if the books at June 30 disagree.
  mnemosyne bank reconciliation open "BBVA Operativa MXN" --period 2026-07 --baseline 260000.00 --dry-run
```

#### `mnemosyne bank reconciliation list` (alias: listar)

```
Usage: mnemosyne bank reconciliation list|listar [options]

List sessions by account, state and period, with the FROZEN variance and how
many items are still open

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <ref>                          only sessions of this bank account (name or id)
  --period <yyyy-mm>                       sessions that overlap this period
  --since <date>                           sessions ending on or after this date (YYYY-MM-DD)
  --until <date>                           sessions starting on or before this date (YYYY-MM-DD)
  --all-entities                           every entity of the tenant, for a firm's overview; still bounded inside the SQL
  -h, --help                               display help for command

Examples:
  # The sessions of one account with their FROZEN variance and open items.
  mnemosyne bank reconciliation list --account "BBVA Operativa MXN"
  # The quarter, still open ones only. An EMPTY variance column means nobody
  # computed the arithmetic; it is never printed as a zero.
  mnemosyne bank reconciliation list --since 2026-07-01 --until 2026-09-30 --status in_progress --format csv
```

#### `mnemosyne bank reconciliation status` (alias: estado)

```
Usage: mnemosyne bank reconciliation status|estado [options] [session]

Recompute the variance LIVE and print the two-sided breakdown: bank balance, its
items one by one, adjusted; books balance, its items, adjusted; and the
difference

Arguments:
  session                                  session id; without it, the one in progress for --account

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <ref>                          bank account whose in-progress session to read (name or id)
  --tolerance <amount>                     residual the close may absorb; only valid where the tolerance policy admits one
  -h, --help                               display help for command

Examples:
  # Recompute the variance LIVE and print both sides item by item. The frozen
  # column is shown apart and labelled: it is never the answer.
  mnemosyne bank reconciliation status --account "BBVA Operativa MXN"
  # One session by id, as JSON, with the residual a close could absorb.
  mnemosyne bank reconciliation status 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --tolerance 0.50 --json
```

#### `mnemosyne bank reconciliation close` (alias: cerrar)

```
Usage: mnemosyne bank reconciliation close|cerrar [options] <session>

Recompute the whole arithmetic and move the session to `balanced` ONLY if the
variance is exactly zero (or within the policy tolerance) and every item is
classified and dated

Arguments:
  session                  session to close

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --note <text>            free annotation stored with the record
  --tolerance <amount>     residual this close may absorb; refused unless the
                           tolerance policy admits one
  --dry-run                do the whole thing and roll it back
  -y, --yes                skip the confirmation
  --json                   JSON output
  -h, --help               display help for command

Examples:
  # Recompute the whole arithmetic and move the session to balanced ONLY if it
  # really balances. balanced is what the period-close checklist reads as the
  # evidence that this account was verified against the bank: it is not a word
  # that gets written, it is one that gets earned.
  mnemosyne bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Read the arithmetic and roll it back, before answering the question it asks.
  mnemosyne bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # Absorb a residual of half a peso, only where the tolerance policy admits
  # one. The tolerance is stored with the session, so the signature later reads
  # the tolerance it was closed with and not today's.
  mnemosyne bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --tolerance 0.50 --note "Diferencia de redondeo del extracto"
```

#### `mnemosyne bank reconciliation approve` (alias: aprobar)

```
Usage: mnemosyne bank reconciliation approve|aprobar [options] <session>

Sign the session, requiring that the approver is not the preparer, and freeze an
immutable snapshot with a hash of its members and its balances

Arguments:
  session                  balanced session to sign

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --reason <text>          why it is being signed; stored on the session and in
                           the audit trail
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # Sign the balanced session: the approver may not be the preparer, and the
  # snapshot freezes with a hash of its members and its balances.
  mnemosyne bank reconciliation approve 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "Revisada contra el estado de cuenta de julio"
  # A signature is not withdrawn: read what would be frozen before freezing it.
  mnemosyne bank reconciliation approve 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
```

#### `mnemosyne bank reconciliation reopen` (alias: reabrir)

```
Usage: mnemosyne bank reconciliation reopen|reabrir [options] <session>

Reopen an approved or posted session to in_progress, withdrawing its signature
(kept in the audit trail) and reversing the entries a post booked; refused under
a closed fiscal period

Arguments:
  session                  approved or posted session to reopen

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Take a signed session back to in_progress to correct a wrong item or match.
  # The signature leaves the session but not the audit trail, which keeps its hash.
  mnemosyne bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "El cargo del 20 era un error de libros"
  # See which signature would be withdrawn, writing nothing. On a posted session
  # it also names each adjustment entry it would reverse (never delete).
  mnemosyne bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # A closed fiscal period wins: the refusal names the `period reopen` to run
  # first, and --force as well when the month is hard-closed.
  mnemosyne bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "Cotejo equivocado en julio" --yes
```

#### `mnemosyne bank reconciliation post` (alias: contabilizar)

```
Usage: mnemosyne bank reconciliation post|contabilizar [options] <session>

Post the approved adjustment entries and seal the session’s book lines as
reconciled, blocking their edit, their void and their date change

Arguments:
  session                  approved session to post

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --note <text>            free annotation stored with the record
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # Post the adjustment entries the signature froze and seal the book lines
  # they produced. `bank reconciliation reopen` reverses what this posts;
  # `bank fee post` and `bank interest post` book entries of their own.
  mnemosyne bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Rehearsed: the real act runs and is rolled back, so what it prints is the
  # entry that would exist and not a description of it.
  mnemosyne bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # A retry with the same key and the same payload returns the RECORDED result
  # instead of posting a second time.
  mnemosyne bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --idempotency-key conciliacion-bbva-2026-07
```

#### `mnemosyne bank reconciliation generate` (alias: generar)

```
Usage: mnemosyne bank reconciliation generate|generar [options] <session>

Produce the two-sided bank reconciliation statement for the audit file: json for
the whole document, md/csv/tsv for the line-by-line statement, plain text to
print

Arguments:
  session                                  session to write the statement for

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The two-sided reconciliation statement for the audit file, as text to print.
  mnemosyne bank reconciliation generate 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # The whole document as json. There is no pdf and no xlsx: this leaf refuses
  # them by name instead of writing a file that would sit in an audit file
  # pretending to be one.
  mnemosyne bank reconciliation generate 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --json --output conciliacion-bbva-2026-07.json
```

### `mnemosyne bank reconciling-item` (alias: partida-conciliatoria)

```
Usage: mnemosyne bank reconciling-item|partida-conciliatoria [options] [command]

Reconciling items as rows: what explains the difference, with age, owner, due
date and escalation

Options:
  -h, --help                                   display help for command

Commands:
  list|listar [options] <session>              List the typed reconciling items of a session — outstanding checks, deposits in transit, bank charges, errors — with age, owner, expected settlement date and escalation
  assign|asignar [options] <session> <item>    Give a reconciling item an owner, an expected settlement date and notes
  correct|corregir [options] <session> <item>  Say what a reconciling item really was, when the automatic proposal got it wrong
  help [command]                               display help for command
```

#### `mnemosyne bank reconciling-item list` (alias: listar)

```
Usage: mnemosyne bank reconciling-item list|listar [options] <session>

List the typed reconciling items of a session — outstanding checks, deposits in
transit, bank charges, errors — with age, owner, expected settlement date and
escalation

Arguments:
  session                                  reconciliation session id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --type <name>                            only items of this type: cheque-en-circulacion, deposito-en-transito, cargo-del-banco, abono-del-banco, error-del-banco, error-de-libros
  --over-days <n>                          only what has gone MORE than this many days since its date
  -h, --help                               display help for command

Examples:
  # Everything that explains the difference, with age, owner and escalation.
  mnemosyne bank reconciling-item list 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Outstanding checks that have been waiting more than 30 days.
  mnemosyne bank reconciling-item list 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type cheque-en-circulacion --over-days 30
```

#### `mnemosyne bank reconciling-item assign` (alias: asignar)

```
Usage: mnemosyne bank reconciling-item assign|asignar [options] <session> <item>

Give a reconciling item an owner, an expected settlement date and notes

Arguments:
  session                  reconciliation session id
  item                     reconciling item id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --owner <name>           who is chasing this item
  --expected <date>        expected settlement date (YYYY-MM-DD)
  --clear-expected         remove the expected date instead of setting one
  --escalation <level>     escalation state: ninguno, avisado, vencido
  --note <text>            note stored with the item
  --reason <text>          justification recorded in the audit trail
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Give it an owner and the date it is expected to settle. close refuses to
  # sign while a single item has no expected date, and nothing invents one:
  # neither the statement nor the ledger knows when a check will be cashed.
  mnemosyne bank reconciling-item assign 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --owner "Tesoreria" --expected 2026-08-15
  # Mark one that already went past its date, with the note that goes with it.
  mnemosyne bank reconciling-item assign 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --escalation vencido --note "Segundo aviso al proveedor"
```

#### `mnemosyne bank reconciling-item correct` (alias: corregir)

```
Usage: mnemosyne bank reconciling-item correct|corregir [options] <session> <item>

Say what a reconciling item really was, when the automatic proposal got it wrong

Arguments:
  session                  reconciliation session id
  item                     reconciling item id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --type <name>            what it really is: cheque-en-circulacion,
                           deposito-en-transito, cargo-del-banco,
                           abono-del-banco, error-del-banco, error-de-libros
  --amount <amount>        its new contribution to the reconciliation; required
                           when the type changes side
  --reason <text>          justification recorded in the audit trail
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # The automatic classification proposes by SIGN, and a sign cannot tell a
  # bank charge from a bank ERROR. That is what decides who gets billed.
  mnemosyne bank reconciling-item correct 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --type error-del-banco --reason "El banco cobro una comision que habia condonado"
  # Moving it to the other side needs its new contribution, signed.
  mnemosyne bank reconciling-item correct 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --type error-de-libros --amount "-1250.00"
```

### `mnemosyne bank adjustment` (alias: ajuste)

```
Usage: mnemosyne bank adjustment|ajuste [options] [command]

The fees, VAT, interest and withholdings a reconciliation uncovers, created as
DRAFTS

Options:
  -h, --help                        display help for command

Commands:
  create|crear [options] <session>  Create the fee, VAT, interest, ISR
                                    withholding or error correction found in the
                                    session AS A DRAFT waiting for `mnemosyne
                                    review`; it never posts anything itself
  help [command]                    display help for command
```

#### `mnemosyne bank adjustment create` (alias: crear)

```
Usage: mnemosyne bank adjustment create|crear [options] <session>

Create the fee, VAT, interest, ISR withholding or error correction found in the
session AS A DRAFT waiting for `mnemosyne review`; it never posts anything
itself

Arguments:
  session                                                    reconciliation session the adjustment belongs to

Options:
  -e, --entity <idOrName>                                    legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                          tenant (firm) whose data to scope to
  -u, --user <email>                                         acting user, for attribution and permissions
  --note <text>                                              free annotation stored with the record
  --type <comision|iva-comision|interes|isr-retenido|error>  what the adjustment is
  --amount <amount>                                          SIGNED by its effect on the bank account: negative leaves the account, positive enters it
  --gl-account <code>                                        counterparty GL account; required for the types whose accounting role is not seeded yet (comision, interes)
  --item <id>                                                the reconciling item this adjustment explains
  --json                                                     JSON output
  -y, --yes                                                  skip the confirmation prompt
  -h, --help                                                 display help for command

Examples:
  # The fee the reconciliation uncovered, created AS A DRAFT for review: this
  # leaf posts nothing and exits 11 because it is waiting for a person.
  # --amount is SIGNED by its effect on the bank account, so a charge is negative.
  mnemosyne bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type comision --amount "-348.00" --gl-account 6310
  # The interest the statement credited: 4310 and not 4300, so the only income
  # line a treasurer reads does not get mixed with the occasional.
  mnemosyne bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type interes --amount 1275.40 --gl-account 4310
  # The ISR the bank withheld on that interest is a SEPARATE adjustment, it
  # LEAVES the account, and it needs no account: its role is already seeded.
  mnemosyne bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type isr-retenido --amount "-15.94" --item 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c
```

### `mnemosyne bank fee` (alias: comision)

```
Usage: mnemosyne bank fee|comision [options] [command]

Bank fees as an accounting act: the charge as an expense and its VAT moved to
creditable in the month of the charge

Options:
  -h, --help                             display help for command

Commands:
  post|contabilizar [options] <account>  Post the period’s bank fees from the statement, one entry per charge, and move their VAT from pending-creditable to creditable
  help [command]                         display help for command
```

#### `mnemosyne bank fee post` (alias: contabilizar)

```
Usage: mnemosyne bank fee post|contabilizar [options] <account>

Post the period’s bank fees from the statement, one entry per charge, and move
their VAT from pending-creditable to creditable

Arguments:
  account                  bank account whose fees to post (name or id)

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --period <YYYY-MM>       month whose fees to post
  --iva-rate <rate>        VAT rate the charge already carries INSIDE it, as a
                           fraction (0.16 for 16%); 0 for an exempt fee. No
                           default: a default here is a tax decision nobody
                           takes and nobody sees
  --max-amount <amount>    above this magnitude the charge is skipped and left
                           for human eyes; it is a confidence gate, not a
                           validation
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # July's bank fees, one entry per charge, and a second entry per charge that
  # moves its VAT to creditable. --iva-rate is the VAT the charge already
  # carries INSIDE it, as a fraction, and it has no default: a rate written
  # into the code is a tax decision nobody takes and nobody sees.
  mnemosyne bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0.16
  # An exempt fee: 0 is a legitimate answer, and it has to be typed.
  mnemosyne bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0
  # Leave the unusually large charges for human eyes, and rehearse first.
  mnemosyne bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0.16 --max-amount 5000 --dry-run
```

### `mnemosyne bank interest` (alias: interes)

```
Usage: mnemosyne bank interest|interes [options] [command]

Interest earned on bank balances: income at its GROSS amount and the tax the
bank withheld as a prepayment in the entity’s favour

Options:
  -h, --help                             display help for command

Commands:
  post|contabilizar [options] <account>  Post the period’s interest as income and the ISR the bank withheld as a provisional payment in the entity’s favour, never as an expense
  help [command]                         display help for command
```

#### `mnemosyne bank interest post` (alias: contabilizar)

```
Usage: mnemosyne bank interest post|contabilizar [options] <account>

Post the period’s interest as income and the ISR the bank withheld as a
provisional payment in the entity’s favour, never as an expense

Arguments:
  account                  bank account whose interest to post (name or id)

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --period <YYYY-MM>       month whose interest to post
  --withheld <amount>      ISR withheld that the bank’s CFDI states, as an
                           amount (750.00); 0 when it withheld nothing. With
                           several credits in the month, one
                           <transaction-id>=<amount> per credit. The bank
                           withholds on the capital (LISR art. 54): read it,
                           never compute it from the interest
  --rate <rate>            retired: the bank withholds on the capital, not on
                           the interest; use --withheld
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # July's interest as income at its GROSS amount, and the ISR the bank
  # withheld as a payment in the entity's favour, never as an expense.
  # --withheld is the ISR withheld that the bank's CFDI states: the bank
  # withholds on the capital (LISR art. 54), so it is read, never computed
  # from the interest. 7,583.33 credited + 750.00 withheld = 8,333.33 income.
  mnemosyne bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld 750.00
  # A month in which the bank withheld nothing, rehearsed first.
  mnemosyne bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld 0 --dry-run
  # Several credits in the month: the CFDI's withholding of each one, by id.
  mnemosyne bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld <id-1>=500.00 --withheld <id-2>=250.00
```

### `mnemosyne bank check` (alias: cheque)

```
Usage: mnemosyne bank check|cheque [options] [command]

Paper checks as a fiscal fact: when the bank actually paid one, which under the
VAT law is when the payment counts

Options:
  -h, --help                          display help for command

Commands:
  reconcile|conciliar [options] [id]  Prove the check against the bank movement
                                      that cleared it and post its VAT IN THE
                                      MONTH IT CLEARED: from pending to
                                      creditable for a vendor payment, from
                                      pending collection to charged for a
                                      customer receipt
  help [command]                      display help for command
```

#### `mnemosyne bank check reconcile` (alias: conciliar)

```
Usage: mnemosyne bank check reconcile|conciliar [options] [id]

Prove the check against the bank movement that cleared it and post its VAT IN
THE MONTH IT CLEARED: from pending to creditable for a vendor payment, from
pending collection to charged for a customer receipt

Arguments:
  id                       vendor payment made by check; omit it with --receipt

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --receipt <ref>          customer receipt paid by cheque, by number
                           (PMT-2026-00042) or id, instead of <id>; without
                           --transaction the credit of its amount is searched in
                           its bank account from its date. Repeat it for a
                           deposit of several cheques: one credit of their exact
                           sum, named with --transaction
  --transaction <id>       the bank movement that paid it, named by hand;
                           required when several charges match
  --as-of <date>           the clearing date you assert (YYYY-MM-DD); it is
                           CONTRASTED against the movement, never imposed — the
                           bank dates the clearing
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # Prove the check against the movement that cleared it. Under the VAT law the
  # payment counts when the bank actually paid, so the reclassification posts IN
  # THE MONTH IT CLEARED: a check signed in January and cashed in March belongs
  # to March, and to March's return.
  mnemosyne bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38
  # Name the movement by hand when several charges of the account could be it.
  mnemosyne bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38 --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # Assert the clearing date: it is CONTRASTED against the movement and never
  # imposed on it. The bank dates the clearing.
  mnemosyne bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38 --as-of 2026-03-10 --dry-run
  # A customer's cheque: its receipt held the VAT in 2125, and the bank credit
  # that cashed it moves it to 2120 on the credit's date.
  mnemosyne bank check reconcile --receipt PMT-2026-00042 --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
```

## `mnemosyne asset` (alias: activo)

```
Usage: mnemosyne asset|activo [options] [command]

Fixed asset register: the ledger of what the company owns and depreciates

Options:
  -h, --help                             display help for command

Commands:
  create|crear [options] <name>          Register a fixed asset with its class, dates, cost and accounts — writes no journal entry
  import|importar [options]              Register the fixed assets of a CSV file, all of them or none, if they agree with the opening balance; posts nothing
  edit|editar [options] <asset>          Correct an asset that has no depreciation posted yet: cost, salvage, life, methods, dates and accounts, with an audit row — writes no journal entry
  retire|retirar [options] <asset>       Retire an asset that must not depreciate any more: the monthly run stops taking it; --undo brings it back — writes no journal entry
  dispose|dar-de-baja [options] <asset>  Take an asset off the books, scrapped, donated, lost or sold: leaves a draft in mnemosyne review that cancels its cost and accumulated depreciation and books the result, a loss with no proceeds, a gain or a loss on a sale
  restore|restaurar [options] <asset>    Undo an approved disposal: reverses its entry and gives the asset back the state it had, cost and accumulated depreciation included, in one step
  sale|venta                             The sale of a disposed asset and the CFDI issued for it
  list|listar [options]                  The asset register: cost, accumulated depreciation (opening and posted) and book value, per asset
  show|ver [options] <asset>             One asset: its cost, its accumulated depreciation (the opening one and what this system posted) and its book value
  reconcile|conciliar [options]          The asset register against its control accounts at a date: per asset account and accumulated depreciation account, the register, the ledger and the difference
  book|libro                             The two depreciation books: the one the panel posts and the one kept beside it unposted
  tax-schedule|cedula-fiscal             The tax schedule of the investments: what the year deducts, updated by the INPC (LISR art. 31)
  category|categoria                     Asset classes: useful life, LISR rate and the three default accounts
  help [command]                         display help for command
```

### `mnemosyne asset create` (alias: crear)

```
Usage: mnemosyne asset create|crear [options] <name>

Register a fixed asset with its class, dates, cost and accounts — writes no
journal entry

Arguments:
  name                                     what the asset is called in the register

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --note <text>                            free annotation stored with the record
  --category <idOrName>                    asset class: its id, or enough of its name to be unambiguous
  --cost <amount>                          original cost of the investment (MOI), as a decimal at the minor unit of the books' currency (cents in pesos)
  --acquired <date>                        acquisition date (YYYY-MM-DD)
  --in-service <date>                      date depreciation starts (YYYY-MM-DD); defaults from the first-month convention on the panel
  --book <book|tax>                        the depreciation book you believe you are working on; checked against the panel
  --capitalized <yes|no>                   whether the cost is ALREADY charged to the asset account in the ledger — no default
  --source-entry <id>                      the journal entry the cost already sits in, when it is known
  --salvage <amount>                       residual value at the end of its life (default 0)
  --opening-accumulated <amount>           accumulated depreciation the asset already carries in the opening balance, when it was depreciated in another system: recorded, not posted; the run depreciates what is left
  --life-years <n>                         useful life in years
  --life-months <n>                        useful life in months; years are the ceiling of months over twelve
  --method <method>                        BOOK depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs
  --tax-method <method>                    TAX depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs
  --macrs-class <class>                    MACRS recovery class, required when either method is macrs: 3-year, 5-year, 7-year, 10-year, 15-year, 20-year (IRS Pub. 946, Table A-1)
  --automobile <kind>                      the asset is an automobile, by propulsion (combustion, electric, hybrid): its tax depreciation applies the rate to its cost up to the cap of LISR art. 36 fr. II in force on the acquisition date (175,000.00; 250,000.00 electric or hybrid since 2017). Leave it out for a truck, and for a car of a car-rental business used only for renting
  --asset-account <id>                     GL account the cost sits in (defaults from the class)
  --accum-account <id>                     accumulated depreciation account (defaults from the class)
  --expense-account <id>                   depreciation expense account (defaults from the class)
  --number <folio>                         asset number; generated from the entity series when omitted
  --description <text>                     what the asset is
  --vendor <id>                            vendor it was bought from
  --serial <text>                          serial number, so the register can find the physical thing
  --location <text>                        where it is
  --dry-run                                run the real path and undo it: shows the asset that would be created
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Rehearse the REAL path and undo it: the three accounts get resolved against
  # this entity's chart, the folio series is checked and the panel policies are
  # read, then the transaction is rolled back. Nothing is left behind.
  mnemosyne asset create "Camioneta Nissan NP300 2026" --category "Equipo de Transporte" --cost 489000.00 --acquired 2026-07-08 --capitalized yes --dry-run
  # The cost is ALREADY charged to the asset account, because the CFDI was
  # capitalised: --capitalized yes, and the entry it sits in when it is known.
  # No journal entry is written here — a second one would double the asset.
  mnemosyne asset create "Camioneta Nissan NP300 2026" --category "Equipo de Transporte" --cost 489000.00 --acquired 2026-07-08 --capitalized yes --source-entry 3c9a71e8-52d4-4f0b-9c17-8ab6d2540f31 --serial 3N6AD33A9SK812004
  # Not in the ledger yet: the register takes the asset and says in yellow the
  # exact amount still to be posted, because the credit side (bank, payables or
  # capital) is not something the register can guess.
  mnemosyne asset create "Servidor Dell PowerEdge T360" --category "Equipo de Cómputo" --cost 62500.00 --acquired 2026-07-15 --capitalized no --life-years 4 --salvage 6250.00
  # Bought before this system: its opening balance already carries 72,000.00 of
  # accumulated depreciation. Recorded, not posted; the run depreciates the rest.
  mnemosyne asset create "Torno CNC" --category "Maquinaria y Equipo" --cost 240000.00 --acquired 2024-01-15 --capitalized yes --opening-accumulated 72000.00
```

### `mnemosyne asset import` (alias: importar)

```
Usage: mnemosyne asset import|importar [options]

Register the fixed assets of a CSV file, all of them or none, if they agree with
the opening balance; posts nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --file <path>                            CSV file in UTF-8, comma or semicolon; its first row names the columns
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

The first row names the columns. Every asset needs name, category (the name of its class), acquired (YYYY-MM-DD) and cost. The rest are optional: accumulated (the depreciation the opening balance already carries), salvage, life_months or life_years (the class gives it otherwise), in_service, number, serial, description, location, method, tax_method, macrs_class, automobile, and asset_account, accum_account and expense_account (codes of the chart; the class gives them otherwise). Their Spanish names work too (nombre, clase, fecha_de_adquisicion, costo, depreciacion_acumulada, valor_de_desecho, vida_util_meses, inicio_de_uso, numero, serie).

The purchases are already in the opening balance, so no entry is written, and the months it carries are not depreciated again. The cost and the accumulated depreciation of the whole register are compared with each account of that balance: with a difference, nothing is loaded. The number tells one asset from another; without it, the name, the date, the cost and the serial do. The file is kept as it is, once, with the load that creates something from it; --dry-run keeps nothing.

Examples:
  Always first: each datum that cannot be loaded, each account that does not agree, and nothing written:
    mnemosyne asset import --file ./assets.csv --dry-run
  All of them, or none:
    mnemosyne asset import --file ./assets.csv --yes
```

### `mnemosyne asset edit` (alias: editar)

```
Usage: mnemosyne asset edit|editar [options] <asset>

Correct an asset that has no depreciation posted yet: cost, salvage, life,
methods, dates and accounts, with an audit row — writes no journal entry

Arguments:
  asset                                    the asset: its number in the register, or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --cost <amount>                          original cost of the investment (MOI), as a decimal at the minor unit of the books' currency (cents in pesos)
  --salvage <amount>                       residual value at the end of its life
  --life-years <n>                         useful life in years
  --life-months <n>                        useful life in months; years are the ceiling of months over twelve
  --method <method>                        BOOK depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs
  --tax-method <method>                    TAX depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs
  --macrs-class <class>                    MACRS recovery class, required when either method is macrs: 3-year, 5-year, 7-year, 10-year, 15-year, 20-year (IRS Pub. 946, Table A-1)
  --acquired <date>                        acquisition date (YYYY-MM-DD); the start of depreciation follows it, by the panel convention, unless --in-service is given
  --in-service <date>                      date depreciation starts (YYYY-MM-DD); never before the acquisition
  --asset-account <id>                     GL account the cost sits in: its id
  --accum-account <id>                     accumulated depreciation account: its id
  --expense-account <id>                   depreciation expense account: its id
  --reason <text>                          justification recorded in the audit trail (required)
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

It is refused once a month of depreciation is posted for the asset: reverse those entries, edit, and post those months again. It never changes a posted month.

Examples:
  A cost typed with one zero too many; see the change first, writing nothing:
    mnemosyne asset edit AF-2026-00007 --cost 489000.00 --reason "Cost mistyped; the invoice says 489,000.00" --dry-run
  An asset registered by units of production, which the monthly run skips:
    mnemosyne asset edit AF-2025-00003 --method straight_line --reason "No production capture; straight line over its life"
```

### `mnemosyne asset retire` (alias: retirar)

```
Usage: mnemosyne asset retire|retirar [options] <asset>

Retire an asset that must not depreciate any more: the monthly run stops taking
it; --undo brings it back — writes no journal entry

Arguments:
  asset                                    the asset: its number in the register, or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --effective <date>                       the day it stops being depreciated (YYYY-MM-DD): not after today, not before it was in service; kept in the audit row
  --undo                                   bring back an asset this command retired; the months it skipped are not posted
  --reason <text>                          justification recorded in the audit trail (required)
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Months already posted stand: a retirement never changes or reverses them. To take it off the books, scrapped, lost or sold, use `asset dispose`.

Examples:
  A truck out of service since the 20th; see the effect first, writing nothing:
    mnemosyne asset retire AF-2026-00007 --effective 2026-08-20 --reason "Engine seized; kept for parts" --dry-run
  Back in service: the run takes it again, and the months skipped are named, not posted:
    mnemosyne asset retire AF-2026-00007 --undo --reason "Engine rebuilt"
```

### `mnemosyne asset dispose` (alias: dar-de-baja)

```
Usage: mnemosyne asset dispose|dar-de-baja [options] <asset>

Take an asset off the books, scrapped, donated, lost or sold: leaves a draft in
mnemosyne review that cancels its cost and accumulated depreciation and books
the result, a loss with no proceeds, a gain or a loss on a sale

Arguments:
  asset                                    the asset: its number in the register, or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --date <date>                            the day the asset left (YYYY-MM-DD): not after today, not before it was acquired; the draft is dated that day
  --reason <text>                          justification recorded in the audit trail (required)
  --proceeds <amount>                      a sale: what was received for it, without VAT, at the cent; goes with --proceeds-account
  --proceeds-account <code>                the account code the proceeds are charged to: the bank they were paid into, or a receivable other than the receivables control
  --cfdi-uuid <uuid>                       a sale with its CFDI: the UUID of the sale invoice this entity issued, whose price and VAT the draft takes; goes with --proceeds-account, instead of --proceeds
  --vat-treatment <treatment>              with --proceeds on Mexican books, how the sale stands before the VAT: exempt_land (LIVA art. 9o. fr. I), exempt_housing (fr. II) or cfdi_to_follow (taxed, fr. IV; its CFDI still to come)
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Nothing is posted: the draft waits in mnemosyne review, and when a person approves it the asset is disposed of and the monthly run stops taking it. Which months are depreciated first is the panel key asset_disposal_month_depreciation. `asset retire` only takes an asset out of use and keeps it on the books; a retired asset can still be disposed of here; an approved disposal is undone with `asset restore`, a sale included. A sale charges its proceeds, without VAT, to the account given, and books what they exceed or fall short of the book value as a gain (utilidad_venta_activo) or a loss (perdida_baja_activo). With --cfdi-uuid the price and the VAT come from the CFDI the entity issued for the sale: the draft charges the total received, credits the VAT to iva_trasladado and takes the CFDI, so cfdi post will not book it as a second sale. With --proceeds the VAT is not in the entry, and on Mexican books the sale declares its treatment with --vat-treatment: a company's sale of a used asset is taxed (LIVA art. 9o. fr. IV), so only exempt_land (the land, fr. I) and exempt_housing (a building used as a dwelling, fr. II) go without VAT, and cfdi_to_follow leaves the sale named in the IVA workpaper of its month, its VAT pending, until its CFDI is linked: once the sale is approved, with asset sale apply. The fiscal gain is in neither.

Examples:
  A van written off after an accident; see the draft first, writing nothing:
    mnemosyne asset dispose AF-2026-00007 --date 2026-07-20 --reason "Total loss in an accident; no insurance" --dry-run
  Then leave it for review:
    mnemosyne asset dispose AF-2026-00007 --date 2026-07-20 --reason "Total loss in an accident; no insurance"
  A van sold for 400,000.00 before VAT, paid into the bank account 1111:
    mnemosyne asset dispose AF-2026-00007 --date 2026-07-20 --proceeds 400000.00 --proceeds-account 1111 --vat-treatment cfdi_to_follow --reason "Sold to a dealer"
  The same sale with the CFDI the entity issued for it, which brings its VAT:
    mnemosyne asset dispose AF-2026-00007 --date 2026-07-20 --cfdi-uuid <uuid> --proceeds-account 1111 --reason "Sold to a dealer"
```

### `mnemosyne asset restore` (alias: restaurar)

```
Usage: mnemosyne asset restore|restaurar [options] <asset>

Undo an approved disposal: reverses its entry and gives the asset back the state
it had, cost and accumulated depreciation included, in one step

Arguments:
  asset                                    the asset: its number in the register, or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --date <date>                            the day the reversal is dated (YYYY-MM-DD): not before the disposal, not after today; today when omitted
  --reason <text>                          justification recorded in the audit trail (required)
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

The entry of an approved disposal is not reversed alone (entry reverse refuses it): here the asset goes back to the state it had before the disposal, and the entry is reversed, together. The months of its life since the disposal that have no depreciation are named; the monthly run takes them again. A closed month among them, or the reversal's own, is refused, named.

Examples:
  See the reversal first, writing nothing:
    mnemosyne asset restore AF-2026-00007 --date 2026-07-10 --reason "The insurer paid the repair" --dry-run
  Then undo it:
    mnemosyne asset restore AF-2026-00007 --date 2026-07-10 --reason "The insurer paid the repair"
```

### `mnemosyne asset sale` (alias: venta)

```
Usage: mnemosyne asset sale|venta [options] [command]

The sale of a disposed asset and the CFDI issued for it

Options:
  -h, --help                       display help for command

Commands:
  apply|aplicar [options] <asset>  Link the CFDI of a sale approved before it
                                   came: posts its VAT on the day of the sale
                                   and closes the CFDI as that sale, so cfdi
                                   post does not book it twice
  help [command]                   display help for command
```

#### `mnemosyne asset sale apply` (alias: aplicar)

```
Usage: mnemosyne asset sale apply|aplicar [options] <asset>

Link the CFDI of a sale approved before it came: posts its VAT on the day of the
sale and closes the CFDI as that sale, so cfdi post does not book it twice

Arguments:
  asset                                    the asset: its number in the register, or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --cfdi-uuid <uuid>                       the UUID of the sale invoice this entity issued: an open PUE Ingreso in the currency of the books, whose price is the proceeds approved
  --reason <text>                          justification recorded in the audit trail (required)
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

For a sale approved with --proceeds before its CFDI was issued (on Mexican books, --vat-treatment cfdi_to_follow). The CFDI's price (SubTotal less Descuento) must be the proceeds approved; its VAT is posted DR the account the proceeds were charged to · CR iva_trasladado, dated the day of the sale, where the IVA workpaper waited for it (LIVA arts. 1o.-B and 11). The draft of the sale takes the CFDI, which closes as that sale: cfdi post refuses it, naming the asset. A different price, or a CFDI that contradicts the declared treatment, is refused: undo the sale with asset restore and dispose of it again with --cfdi-uuid. asset restore reverses this VAT with the sale and opens the CFDI again.

Examples:
  See it first, writing nothing:
    mnemosyne asset sale apply AF-2026-00007 --cfdi-uuid 6B3A0C1D-2E4F-4A5B-8C6D-7E8F9A0B1C2D --reason "The invoice of the sale was issued" --dry-run
  Then link it:
    mnemosyne asset sale apply AF-2026-00007 --cfdi-uuid 6B3A0C1D-2E4F-4A5B-8C6D-7E8F9A0B1C2D --reason "The invoice of the sale was issued"
```

### `mnemosyne asset list` (alias: listar)

```
Usage: mnemosyne asset list|listar [options]

The asset register: cost, accumulated depreciation (opening and posted) and book
value, per asset

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -s, --status <status>                    only the assets in this status: active, inactive, disposed, fully_depreciated
  -h, --help                               display help for command

The accumulated depreciation is the opening one the asset entered with plus its live rows, what the ledger holds; the book value is the cost less both. Nothing is written.

Examples:
  The assets in use:
    mnemosyne asset list --status active
  As a file:
    mnemosyne asset list --format csv -o activos.csv
```

### `mnemosyne asset show` (alias: ver)

```
Usage: mnemosyne asset show|ver [options] <asset>

One asset: its cost, its accumulated depreciation (the opening one and what this
system posted) and its book value

Arguments:
  asset                                    the asset: its number in the register or its id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

The accumulated depreciation is the opening one the asset entered with plus its live rows, what the ledger holds; the book value is the cost less both. Nothing is written.

Examples:
  mnemosyne asset show AF-2026-00007
  mnemosyne asset show AF-2026-00007 --json
```

### `mnemosyne asset reconcile` (alias: conciliar)

```
Usage: mnemosyne asset reconcile|conciliar [options]

The asset register against its control accounts at a date: per asset account and
accumulated depreciation account, the register, the ledger and the difference

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as-of <date>                           the date to tie at (YYYY-MM-DD); today when omitted
  -h, --help                               display help for command

The register at the date holds the assets acquired by then and not disposed of by then: their cost on each asset account, and on each accumulated depreciation account the opening accumulated depreciation they entered with plus the months whose entry the ledger held at the date. The ledger is every posted entry dated by then. Each account reads in its natural balance; difference = ledger − register. It exits 4 when any account differs. The close checks the same at each period end and only warns. Nothing is written.

Examples:
  At the end of the year:
    mnemosyne asset reconcile --as-of 2026-12-31
  As a file for the working papers:
    mnemosyne asset reconcile --as-of 2026-12-31 --format csv -o activos-conciliacion.csv
```

### `mnemosyne asset book` (alias: libro)

```
Usage: mnemosyne asset book|libro [options] [command]

The two depreciation books: the one the panel posts and the one kept beside it
unposted

Options:
  -h, --help               display help for command

Commands:
  diff|comparar [options]  Per asset, the book and the tax depreciation through
                           a date, and the temporary difference between them
                           (tax − book)
  help [command]           display help for command
```

#### `mnemosyne asset book diff` (alias: comparar)

```
Usage: mnemosyne asset book diff|comparar [options]

Per asset, the book and the tax depreciation through a date, and the temporary
difference between them (tax − book)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as-of <date>                           the last day counted (YYYY-MM-DD): a month counts when it ends on or before it; today in the entity's time zone when omitted
  -h, --help                               display help for command

The book the panel posts (base_depreciacion) is read from its live rows, what the ledger holds; the other one from the rows each run writes without posting, over the same months. A month whose entry was reversed and not run again is in neither column; past the end of the posted schedule the other book keeps counting. An asset disposed of by the date is left out. Nothing is written.

Examples:
  The year, per asset:
    mnemosyne asset book diff --as-of 2026-12-31
  As a file for the deferred-tax working paper:
    mnemosyne asset book diff --as-of 2026-12-31 --format csv -o diferencias-2026.csv
```

### `mnemosyne asset tax-schedule` (alias: cedula-fiscal)

```
Usage: mnemosyne asset tax-schedule|cedula-fiscal [options] [command]

The tax schedule of the investments: what the year deducts, updated by the INPC
(LISR art. 31)

Options:
  -h, --help                 display help for command

Commands:
  export|exportar [options]  Per asset, the tax calendar's deduction of the
                             year, the INPC factor and the updated deduction
                             (LISR art. 31)
  help [command]             display help for command
```

#### `mnemosyne asset tax-schedule export` (alias: exportar)

```
Usage: mnemosyne asset tax-schedule export|exportar [options]

Per asset, the tax calendar's deduction of the year, the INPC factor and the
updated deduction (LISR art. 31)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            the calendar year of the deduction (YYYY)
  --base <base>                            the INPC base to read (as mnemosyne inpc list prints it), when a month is loaded on more than one
  -h, --help                               display help for command

The deduction is what the tax calendar holds for the months of the year, posted or not; a month used in part is not deducted. An asset registered before that rule keeps its months and is named with both figures. The factor divides the INPC of the last month of the first half of the period of use in the year by the INPC of the month of acquisition, at four decimals; one below 1 is shown and 1 is applied (CFF art. 17-A). One acquired in the only month it was used has nothing to update: factor 1. An asset with a month not run, or an INPC that is missing or on another base is named, left out of the total, and makes the command exit with 4. What a sold or retired asset still had to deduct is not here. Nothing is posted or written.

Examples:
  The year, per asset:
    mnemosyne asset tax-schedule export --year 2026
  As a file for the annual return:
    mnemosyne asset tax-schedule export --year 2026 --format csv -o deduccion-2026.csv
```

### `mnemosyne asset category` (alias: categoria)

```
Usage: mnemosyne asset category|categoria [options] [command]

Asset classes: useful life, LISR rate and the three default accounts

Options:
  -h, --help                     display help for command

Commands:
  seed|sembrar [options]         Create the missing asset classes of the
                                 entity's law: LISR art. 34/35 maximum rates for
                                 Mexican books, MACRS classes of IRS Pub. 946
                                 Table B-1 for a United States entity
  create|crear [options] <name>  Create an asset class the seed does not have
                                 (an intangible, an improvement, the machinery
                                 of your activity): its useful life and its
                                 three accounts; the monthly run depreciates or
                                 amortises its assets
  help [command]                 display help for command
```

#### `mnemosyne asset category seed` (alias: sembrar)

```
Usage: mnemosyne asset category seed|sembrar [options]

Create the missing asset classes of the entity's law: LISR art. 34/35 maximum
rates for Mexican books, MACRS classes of IRS Pub. 946 Table B-1 for a United
States entity

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # An entity created before the seeding existed: give it the six classes.
  # Running it again creates nothing and overwrites no class you adjusted.
  mnemosyne asset category seed --entity "Comercializadora del Bajío"
```

#### `mnemosyne asset category create` (alias: crear)

```
Usage: mnemosyne asset category create|crear [options] <name>

Create an asset class the seed does not have (an intangible, an improvement, the
machinery of your activity): its useful life and its three accounts; the monthly
run depreciates or amortises its assets

Arguments:
  name                                     the class name, unique in the entity; asset create --category finds it by it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --life-years <n>                         useful life in years
  --life-months <n>                        useful life in months; years are the ceiling of months over twelve
  --method <method>                        BOOK depreciation method: straight_line, declining_balance_150, declining_balance_200, sum_of_years_digits, macrs
  --asset-account <codeOrId>               account the cost of its assets sits in: a code or an id of this entity
  --accum-account <codeOrId>               accumulated depreciation or amortisation account: a code or an id
  --expense-account <codeOrId>             depreciation or amortisation expense account: a code or an id
  --lisr-rate <fraction>                   Mexican books: the LISR fraction (art. 33, 34 or 35) whose maximum rate the class carries, by one of the names listed below. Without it the class runs on its useful life under either base
  --macrs-class <class>                    United States: the MACRS class (3-year, 5-year, 7-year, 10-year, 15-year, 20-year) an asset on MACRS takes from the class when it types none
  --non-depreciable                        land, which is not depreciated: the class and its assets carry no life, no tax rate and no MACRS class, and the monthly run leaves them out; it still names its three accounts
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The class writes no journal entry. Its assets are registered with asset create --category and depreciated or amortised by the monthly run; a class without --lisr-rate runs on its useful life under either base. A class created with --non-depreciable (land) has no life: its assets are registered and the run leaves them out.

Examples:
  A software licence amortised over 36 months:
    mnemosyne asset category create "Licencias de software" --life-months 36 --asset-account 1320 --accum-account 1329 --expense-account 6150
  The same class at the LISR art. 33 fr. III maximum (15 %), rehearsed:
    mnemosyne asset category create "Licencias de software" --life-months 36 --asset-account 1320 --accum-account 1329 --expense-account 6150 --lisr-rate deferred_expenses --dry-run
  The machinery of a mine, at the maximum rate of its activity (LISR art. 35 fr. VIII):
    mnemosyne asset category create "Maquinaria de mina" --life-months 120 --asset-account 1260 --accum-account 1290 --expense-account 6140 --lisr-rate machinery_mining_and_road_transport
  Land, which is not depreciated:
    mnemosyne asset category create Terrenos --non-depreciable --asset-account 1250 --accum-account 1290 --expense-account 6140

Fractions --lisr-rate takes. Each maximum rate is read from the law in force:
  Art. 33, deferred expenses and charges:
    deferred_charges                          fr. I: deferred charges
    preoperative_expenses                     fr. II: outlays of preoperative periods
    deferred_expenses                         fr. III: royalties, technical assistance and other deferred expenses
  Art. 34, by kind of good:
    historic_buildings                        fr. I, a): buildings declared monuments, with the restoration certificate of the INAH or the INBA
    buildings                                 fr. I, b): other constructions, with their installations and improvements, those on a mining lot too
    train_fuel_pumps                          fr. II, a): pumps that supply fuel to trains
    railway_tracks                            fr. II, b): railway tracks
    rolling_stock                             fr. II, c): railway cars, locomotives and motor cars
    track_machinery                           fr. II, d): machinery that levels, lifts or repairs railway tracks
    railway_signalling                        fr. II, e): railway communication, signalling and remote control
    office_furniture                          fr. III: office furniture and equipment
    vessels                                   fr. IV: vessels
    crop_dusting_aircraft                     fr. V, a): aircraft for crop dusting
    aircraft                                  fr. V, b): other aircraft
    vehicles                                  fr. VI: cars, buses, trucks, tractor units, forklifts and trailers
    computers                                 fr. VII: computers, servers, printers and network hubs
    dies_and_tools                            fr. VIII: dies, punches, moulds and tooling
    livestock_and_plants                      fr. IX: livestock and plants
    telephone_towers_and_cables               fr. X, a): telephone towers and cables, except fibre optic
    telephone_radio_systems                   fr. X, b): telephone radio systems, microwave towers and waveguides
    telephone_transmission                    fr. X, c): transmission equipment: multiplexers, concentrators and routers
    telephone_switching                       fr. X, d): switching equipment of the telephone exchange, not electromechanical
    telephone_other                           fr. X, e): other telephone equipment
    satellite_space_segment                   fr. XI, a): the satellite and its equipment in space
    satellite_ground_equipment                fr. XI, b): satellite equipment on the ground
    accessibility_adaptations                 fr. XII: adaptations that give people with a disability access to the premises
    renewable_energy                          fr. XIII: generation from renewable sources or efficient cogeneration, kept in operation at least 5 years after the year it is deducted
    bicycles_and_electric_motorcycles         fr. XIV: bicycles, and motorcycles run on rechargeable batteries
    real_estate_usufruct                      fr. XV: the right of usufruct over real estate
  Art. 35, other machinery and equipment, by the activity it is used in; with two or more activities, the one with more income in the year before:
    machinery_electricity_and_milling         fr. I: electricity; grain milling; sugar; edible oils; sea, river and lake transport
    machinery_primary_metal_and_tobacco       fr. II: metal from a first process; tobacco products; products of natural coal
    machinery_paper                           fr. III: pulp, paper and similar products
    machinery_metal_products_and_food         fr. IV: motor vehicles and their parts; railways and ships; metal products, machinery and instruments; food and drink other than fr. I
    machinery_leather_and_chemicals           fr. V: leather; chemicals, petrochemicals and pharmaceuticals; rubber and plastic; printing
    machinery_electric_transport_and_oil      fr. VI: electric transport; fixed infrastructure, platforms and vessels for hydrocarbons
    machinery_textiles                        fr. VII: textiles and clothing
    machinery_mining_and_road_transport       fr. VIII: mining, except what fr. II covers; aircraft building; road transport of freight and passengers
    machinery_air_transport_and_broadcasting  fr. IX: air transport; telegraph, radio and television transmission
    machinery_restaurants                     fr. X: restaurants
    machinery_construction_and_farming        fr. XI: construction; farming, livestock, forestry and fishing
    machinery_research                        fr. XII: used directly in the research of new products or the development of technology in Mexico
    machinery_computer_components             fr. XIII: magnetic components for hard disks and electronic cards for computers
    machinery_other                           fr. XIV: any other activity; the class the seed gives machinery
```

## `mnemosyne inventory` (alias: inventario)

```
Usage: mnemosyne inventory|inventario [options] [command]

The inventory cost engine: items of merchandise, their cost and the cost of
sales

Options:
  -h, --help                     display help for command

Commands:
  item|articulo                  The item master: the merchandise an entity buys
                                 and sells
  opening|apertura               The opening of an item: the units it holds when
                                 the entity adopts the engine, at their cost
  receipt|recepcion              Receipts into inventory: the purchases of an
                                 item, from the bills that recognised them
  sale|venta                     Sales of items whose CFDI was issued outside
                                 the system
  count|conteo                   The physical count of an item against its books
  nrv|vnr                        The net realizable value of an item against its
                                 cost
  reconcile|conciliar [options]  Compare the inventory accounts with the value
                                 of the movements of the items at a date, and
                                 name what explains the difference
  card|tarjeta                   The card of an item: every movement with its
                                 document, its cost and what was held after it
  valuation|valuacion            What the items held are worth at a date
  cost-of-sales|costo-de-ventas  The cost of what was sold, by item and period
  help [command]                 display help for command
```

### `mnemosyne inventory item` (alias: articulo)

```
Usage: mnemosyne inventory item|articulo [options] [command]

The item master: the merchandise an entity buys and sells

Options:
  -h, --help                     display help for command

Commands:
  create|crear [options] <code>  Create an item of merchandise, with the formula
                                 of inventory_cost_formula and its accounts from
                                 the roles
  list|listar [options]          List the items of the entity with their
                                 formula, units, value and accounts
  show|ver [options] <code>      Show one item: its formula, units, value,
                                 average unit cost and accounts, and its lots
                                 when it is sold by them
  help [command]                 display help for command
```

#### `mnemosyne inventory item create` (alias: crear)

```
Usage: mnemosyne inventory item create|crear [options] <code>

Create an item of merchandise, with the formula of inventory_cost_formula and
its accounts from the roles

Arguments:
  code                     the item code, unique in the entity

Options:
  --name <text>            the item name
  --description <text>     a longer description
  --type <type>            the item type: merchandise, raw-material,
                           work-in-process, finished-good; only merchandise is
                           costed (default: "merchandise")
  --specific               the item is not interchangeable (a vehicle, a machine
                           with its serial number): it is costed by specific
                           identification, whatever inventory_cost_formula
                           answers, and each sale names the lot it sells
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

The entity must answer lleva_inventarios = perpetuos. The item takes the formula inventory_cost_formula gives when it is created (weighted_average or fifo; LIFO is refused) and keeps it; with --specific, for goods that are not interchangeable, it takes specific identification instead, each receipt opens a lot and each sale names the lot it sells; its inventory, cost-of-sales and revenue accounts are those of the roles inventario, costo_ventas and ingreso. Nothing is posted: the item is born with no units and no value.

Examples:
  mnemosyne inventory item create SODA-600 --name "Cola soda 600 ml" --entity "Acme SA"
  mnemosyne inventory item create SODA-600 --name "Cola soda 600 ml" --json
  mnemosyne inventory item create SEDAN-26 --name "Sedan 2026" --specific --entity "Acme SA"
```

#### `mnemosyne inventory item list` (alias: listar)

```
Usage: mnemosyne inventory item list|listar [options]

List the items of the entity with their formula, units, value and accounts

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  mnemosyne inventory item list --entity "Acme SA"
  mnemosyne inventory item list --status inactive --json
```

#### `mnemosyne inventory item show` (alias: ver)

```
Usage: mnemosyne inventory item show|ver [options] <code>

Show one item: its formula, units, value, average unit cost and accounts, and
its lots when it is sold by them

Arguments:
  code                                     the item code

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

An item created with --specific also lists its lots: the number a sale names each by, the bill and the text of the line it came from, and what is left of it.

Examples:
  mnemosyne inventory item show SODA-600 --entity "Acme SA"
  mnemosyne inventory item show SODA-600 --json
```

### `mnemosyne inventory opening` (alias: apertura)

```
Usage: mnemosyne inventory opening|apertura [options] [command]

The opening of an item: the units it holds when the entity adopts the engine, at
their cost

Options:
  -h, --help                         display help for command

Commands:
  record|registrar [options] <code>  Load the units an item holds when the
                                     entity adopts the engine, at their cost;
                                     nothing is posted
  help [command]                     display help for command
```

#### `mnemosyne inventory opening record` (alias: registrar)

```
Usage: mnemosyne inventory opening record|registrar [options] <code>

Load the units an item holds when the entity adopts the engine, at their cost;
nothing is posted

Arguments:
  code                     the item code

Options:
  --quantity <n>           the units on hand, above zero, up to four decimals
  --value <amount>         their cost, at the cent
  --as-of <date>           the date of the figure (YYYY-MM-DD)
  --source <text>          where the figure comes from: the count, the opening
                           balance
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Once per item, before its first movement. The value is already in the inventory account from the opening balance, so no entry is posted; the opening is the first movement every later cost replays from.

Examples:
  mnemosyne inventory opening record SODA-600 --quantity 100 --value 1000.00 --as-of 2026-03-01 --source "count of 28 Feb" --entity "Acme SA"
  mnemosyne inventory opening record SODA-600 --quantity 100 --value 1000.00 --as-of 2026-03-01 --source "opening balance" --json
```

### `mnemosyne inventory receipt` (alias: recepcion)

```
Usage: mnemosyne inventory receipt|recepcion [options] [command]

Receipts into inventory: the purchases of an item, from the bills that
recognised them

Options:
  -h, --help                  display help for command

Commands:
  record|registrar [options]  Receive into inventory a line of a posted bill
                              that went to the item's inventory account; nothing
                              is posted for it
  help [command]              display help for command
```

#### `mnemosyne inventory receipt record` (alias: registrar)

```
Usage: mnemosyne inventory receipt record|registrar [options]

Receive into inventory a line of a posted bill that went to the item's inventory
account; nothing is posted for it

Options:
  --bill <ref>             the bill: its number or its vendor folio
  --line <n>               the line number
  --item <code>            the item code
  --quantity <n>           the units received; by default the line's quantity
  --value <amount>         only when more than one line of the bill posts to the
                           inventory account: what this line posted
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

For a bill already posted whose line went to the item's inventory account without naming the item, as a CFDI of the inbox answered as inventory. A bill created with item= on its line is received when it is approved. The receipt is dated on the bill's entry and valued at what the line posted. If it covers units sold on negative stock, the cost of those sales is corrected: an entry in an open period, a draft in mnemosyne review for a closed one. bill void takes the receipt back.

Examples:
  mnemosyne inventory receipt record --bill BILL-2026-00012 --line 1 --item SODA-600 --entity "Acme SA"
  mnemosyne inventory receipt record --bill BILL-2026-00012 --line 2 --item SODA-600 --quantity 24 --json
```

### `mnemosyne inventory sale` (alias: venta)

```
Usage: mnemosyne inventory sale|venta [options] [command]

Sales of items whose CFDI was issued outside the system

Options:
  -h, --help                display help for command

Commands:
  assign|asignar [options]  Say which item a line of an issued CFDI sold, and
                            post its cost of sales on the date of the sale
  help [command]            display help for command
```

#### `mnemosyne inventory sale assign` (alias: asignar)

```
Usage: mnemosyne inventory sale assign|asignar [options]

Say which item a line of an issued CFDI sold, and post its cost of sales on the
date of the sale

Options:
  --invoice <ref>          the invoice `cfdi post` made from the CFDI: its
                           number or id
  --line <n>               the line number, in the order of the concepts of the
                           CFDI
  --item <code>            the item code
  --unit <key>             the unit the item is counted in, as a SAT unit key
                           (ClaveUnidad), such as H87; it must be the one on the
                           CFDI
  --quantity <n>           the units sold; by default the quantity on the CFDI,
                           and never more than it
  --lot <n>                the lot sold, by its number in inventory item show;
                           required when the item was created with --specific
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

For a sale issued outside this system and registered with cfdi post; one invoiced here is costed by invoice issue. The sale is dated on the invoice, whose period must be open, and costed by the formula of the item; a second entry debits cost of sales and credits inventory. If the item has later sales, their cost is corrected: an entry in an open period, a draft in mnemosyne review for a closed one. A line is assigned once. invoice void, once the CFDI is cancelled, takes the cost back, and credit-note create --return brings units back.

Examples:
  mnemosyne inventory sale assign --invoice INV-2026-00031 --line 1 --item SODA-600 --unit H87 --dry-run --entity "Acme SA"
  mnemosyne inventory sale assign --invoice INV-2026-00031 --line 2 --item SODA-600 --unit H87 --quantity 24 --yes --json
  mnemosyne inventory sale assign --invoice INV-2026-00032 --line 1 --item SEDAN-26 --unit H87 --lot 2 --dry-run
```

### `mnemosyne inventory count` (alias: conteo)

```
Usage: mnemosyne inventory count|conteo [options] [command]

The physical count of an item against its books

Options:
  -h, --help                         display help for command

Commands:
  record|registrar [options] <code>  Record the units counted of an item at a
                                     date; a difference with the books waits as
                                     a draft for a person to approve
  help [command]                     display help for command
```

#### `mnemosyne inventory count record` (alias: registrar)

```
Usage: mnemosyne inventory count record|registrar [options] <code>

Record the units counted of an item at a date; a difference with the books waits
as a draft for a person to approve

Arguments:
  code                     the item code

Options:
  --counted <n>            the units found, zero or more, up to four decimals
  --as-of <date>           the date of the count (YYYY-MM-DD), compared with the
                           books at the end of that day
  --lot <n>                the lot counted, by its number in inventory item
                           show; required when the item was created with
                           --specific
  --source <text>          where the figure comes from: the count sheet
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

The count is compared with the units the movements of the item hold at that date. If they match, nothing is written. A shortage is proposed as shrinkage, at what the sale of those units would cost by the formula of the item; a surplus at its current unit cost. Both go against the account of the ajuste_inventario role. An item created with --specific is counted lot by lot: --lot names the lot, a shortage leaves that lot at its own cost, and a surplus of a lot is refused, because no other unit gives it a cost. The VAT (IVA) of a shortage is not computed in release 1.0, and the draft says so. Approving the draft in mnemosyne review posts the entry and moves the units together; it is refused if the item moved after the count was recorded.

Examples:
  mnemosyne inventory count record SODA-600 --counted 145 --as-of 2026-03-31 --source "count sheet 7" --entity "Acme SA"
  mnemosyne inventory count record SODA-600 --counted 145 --as-of 2026-03-31 --source "count sheet 7" --json
  mnemosyne inventory count record SEDAN-26 --lot 2 --counted 0 --as-of 2026-03-31 --source "yard sheet 3"
```

### `mnemosyne inventory nrv` (alias: vnr)

```
Usage: mnemosyne inventory nrv|vnr [options] [command]

The net realizable value of an item against its cost

Options:
  -h, --help                         display help for command

Commands:
  record|registrar [options] <code>  Record the net realizable value of the
                                     units held of an item at a date; a
                                     write-down or its recovery waits as a draft
                                     for a person to approve
  help [command]                     display help for command
```

#### `mnemosyne inventory nrv record` (alias: registrar)

```
Usage: mnemosyne inventory nrv record|registrar [options] <code>

Record the net realizable value of the units held of an item at a date; a
write-down or its recovery waits as a draft for a person to approve

Arguments:
  code                     the item code

Options:
  --nrv <amount>           the net realizable value of all the units held, not
                           of one: zero or more, at the cent
  --as-of <date>           the date of the figure (YYYY-MM-DD), usually the last
                           day of the period; compared with the cost at the end
                           of that day
  --source <text>          where the figure comes from: the price list, the
                           offer, the later sale
  --json                   JSON output
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

The net realizable value is the estimated selling price less the costs to finish and sell; a person captures it, it is never estimated here. If it is below the cost of the units held at that date, the difference is proposed as a write-down on the account of the ajuste_inventario role, credited as inventory_nrv_writedown_credit answers: the allowance (allowance, by default) or the inventory of the item (direct). A later figure that needs less proposes the recovery, never more than what was written down. An item created with --specific takes one figure for all the lots it holds: add up, lot by lot, the lower of its cost and its net realizable value, so that a lot worth more than its cost does not hide the loss of another. Nothing is posted until a person approves the draft in mnemosyne review, and a period with that draft pending does not close.

Examples:
  mnemosyne inventory nrv record SODA-600 --nrv 1450.00 --as-of 2026-03-31 --source "March price list" --entity "Acme SA"
  mnemosyne inventory nrv record SODA-600 --nrv 1560.00 --as-of 2026-04-30 --source "April price list" --json
```

### `mnemosyne inventory reconcile` (alias: conciliar)

```
Usage: mnemosyne inventory reconcile|conciliar [options]

Compare the inventory accounts with the value of the movements of the items at a
date, and name what explains the difference

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --as-of <date>                           the day both sides are read at the end of (YYYY-MM-DD); today when absent
  -h, --help                               display help for command

Control: what the ledger holds on the inventory accounts of the items (1140). Subledger: the value of every movement of those items dated by then. A difference exits 4 and is split to the cent: an entry that moved the account by more or less than the movements that name it, the opening, or a movement with no entry. It also names the drafts of the engine nobody reviewed, each sale that still has no cost and each item whose kept totals are not those of its movements; they exit 4 only with --strict. The allowance of a write-down (1149) has its own account and is not compared. The close checklist reads the same comparison at the last day of the period (inventory-subledger-delta), and the panel key inventory_subledger_difference_at_close says whether a difference blocks the close or warns.

Who it is for: an entity with lleva_inventarios = perpetuos and at least one item, whose cost leaves with each sale and whose units are counted item by item (inventory count record). The yearly adjustment of 1140 to one counted total is `annual inventory close` and is for the others: under perpetuos with no item, the purchases stay on 1140 with no cost until that adjustment; under periodico or directo, they are cost from the start and the adjustment takes what is left back to 1140.

Examples:
  mnemosyne inventory reconcile --as-of 2026-03-31 --entity "Acme SA"
  mnemosyne inventory reconcile --as-of 2026-03-31 --strict --json
```

### `mnemosyne inventory card` (alias: tarjeta)

```
Usage: mnemosyne inventory card|tarjeta [options] [command]

The card of an item: every movement with its document, its cost and what was
held after it

Options:
  -h, --help                 display help for command

Commands:
  show|ver [options] <code>  Show the movements of an item, each re-costing
                             under the movement it corrects
  help [command]             display help for command
```

#### `mnemosyne inventory card show` (alias: ver)

```
Usage: mnemosyne inventory card show|ver [options] <code>

Show the movements of an item, each re-costing under the movement it corrects

Arguments:
  code                                     the code of the item

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  -h, --help                               display help for command

Each row is a movement with its number, date, document, entry, units, cost and what the item held after it, as it was posted. A cost that a later document changed is never rewritten: the difference is a row of its own (recost), printed under the movement it corrects, whose number is in `corrects`. It counts from its own date, which is the first open period when the one of the movement was closed, so what was held after each row is what the books held that day. With --since or --until, a movement outside those dates is printed with no balance when a re-costing inside them corrects it. A re-costing that waits as a draft is not here until a person approves it: inventory reconcile names it.

Examples:
  mnemosyne inventory card show SODA --entity "Acme SA"
  mnemosyne inventory card show SODA --since 2026-03-01 --until 2026-03-31 --format csv -o soda-2026-03.csv
```

### `mnemosyne inventory valuation` (alias: valuacion)

```
Usage: mnemosyne inventory valuation|valuacion [options] [command]

What the items held are worth at a date

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Value the inventory at the end of a day, item by item:
                      cost, allowance and net, against the ledger
  help [command]      display help for command
```

#### `mnemosyne inventory valuation show` (alias: ver)

```
Usage: mnemosyne inventory valuation show|ver [options]

Value the inventory at the end of a day, item by item: cost, allowance and net,
against the ledger

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as-of <date>                           the day the units are valued at the end of (YYYY-MM-DD); today when absent
  -h, --help                               display help for command

Cost: the sum of the movements dated by that day, which is what the inventory account (1140) carries for the item. Allowance: the write-downs to net realizable value a person approved by then, on their own account (1149); one credited to the inventory itself (inventory_nrv_writedown_credit = direct) is already in the cost. Net: what is left. Units sold before their purchase show below zero until it arrives. An item with nothing held and nothing written down is left out. The totals and both accounts are compared below the table; inventory reconcile explains a difference.

Examples:
  mnemosyne inventory valuation show --as-of 2026-03-31 --entity "Acme SA"
  mnemosyne inventory valuation show --as-of 2026-03-31 --format csv -o inventory-2026-03.csv
```

### `mnemosyne inventory cost-of-sales` (alias: costo-de-ventas)

```
Usage: mnemosyne inventory cost-of-sales|costo-de-ventas [options] [command]

The cost of what was sold, by item and period

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Show the cost of sales of a period by item: sold,
                      returned, voided and re-costed
  help [command]      display help for command
```

#### `mnemosyne inventory cost-of-sales show` (alias: ver)

```
Usage: mnemosyne inventory cost-of-sales show|ver [options]

Show the cost of sales of a period by item: sold, returned, voided and re-costed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  -h, --help                               display help for command

One row per item and fiscal period, over the movements dated in it: what was sold, less what credit notes returned and voided invoices took back, plus what later documents corrected. A correction counts in the period of its entry: that of the sale while it was open, or the first open one after it. The total is what the engine posted to the cost-of-sales account of the items (5100). That account may hold more: a shortage found by a count and a write-down are not a cost of sales here, though they go to 5100 unless the role ajuste_inventario says otherwise, and neither is an entry posted by hand.

Examples:
  mnemosyne inventory cost-of-sales show --period 2026-03 --entity "Acme SA"
  mnemosyne inventory cost-of-sales show --period 2026-01..2026-03 --format csv -o cost-of-sales-q1.csv
```

## `mnemosyne depreciation` (alias: depreciacion)

```
Usage: mnemosyne depreciation|depreciacion [options] [command]

The monthly depreciation run: compute it, look at it, then post it

Options:
  -h, --help                   display help for command

Commands:
  run|ejecutar [options]       Compute the period run and show it asset by asset
                               — writes nothing, posts nothing
  post|contabilizar [options]  Post the period run to the ledger — one journal
                               entry per asset, irreversible
  help [command]               display help for command
```

### `mnemosyne depreciation run` (alias: ejecutar)

```
Usage: mnemosyne depreciation run|ejecutar [options]

Compute the period run and show it asset by asset — writes nothing, posts
nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --period <expr>                          period to compute: 2026-08, or any unambiguous part of its name
  --book <book|tax>                        the depreciation book you believe you are running; checked against the panel
  --by <dimension>                         detail or summary: asset, class, account, method (asset is the per-asset detail) (default: "asset")
  -h, --help                               display help for command

Examples:
  # August, asset by asset: what each one charges this month, and which ones are
  # left out and why. This leaf writes nothing and posts nothing — the whole leaf
  # is the rehearsal, which is why it carries no --dry-run.
  mnemosyne depreciation run --period 2026-08
  # The same month as JSON. THIS is the approved plan that depreciation post
  # --file compares against, so it is left per asset (the default --by).
  mnemosyne depreciation run --period 2026-08 --format json -o plan-depreciacion-2026-08.json
  # Summarised by asset class, and with the missing-asset warning turned into a
  # blocker: --strict can only tighten, never loosen.
  mnemosyne depreciation run --period 2026-08 --by class --strict
```

### `mnemosyne depreciation post` (alias: contabilizar)

```
Usage: mnemosyne depreciation post|contabilizar [options]

Post the period run to the ledger — one journal entry per asset, irreversible

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to post: 2026-08, or any unambiguous part of its name
  --book <book|tax>                        the depreciation book you believe you are posting; checked against the panel
  --file <path>                            the approved plan (JSON from `depreciation run --format json`); refuses if the numbers moved
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

Examples:
  # What would land in the ledger: ONE journal entry per asset (DR 6140 expense /
  # CR 1290 accumulated), with the total in front. Run this first — a month
  # posted twice cannot be edited away, only reversed, entry by entry.
  mnemosyne depreciation post --period 2026-08 --dry-run
  # Post it, declaring the book you believe you are on. --book has to agree with
  # `base_depreciacion` on the panel; it does not override it.
  mnemosyne depreciation post --period 2026-08 --book book
  # Unattended and against the plan that was approved: if an asset moved since
  # then, it refuses and names the asset and both amounts. The same key replayed
  # returns the recorded result instead of posting again.
  mnemosyne depreciation post --period 2026-08 --file plan-depreciacion-2026-08.json --yes --idempotency-key depreciacion-2026-08
```

## `mnemosyne batch` (alias: lote)

```
Usage: mnemosyne batch|lote [options] [command]

Staged entry batches: list, inspect, check, post transactionally and reverse as
a unit

Options:
  -h, --help                        display help for command

Commands:
  list|listar [options]             List batches with their state, row counts,
                                    posted entries and content hash
  show|ver [options] <id>           One batch in full: rows with their generated
                                    entries, stored parse errors by category,
                                    and the file hash
  check|verificar [options] <id>    Run the posting validations over every row
                                    and report each finding; exits 4 when any
                                    blocks
  post|contabilizar [options] <id>  Post the whole batch in one transaction;
                                    --partial applies the valid rows and leaves
                                    the rest staged
  reverse|reversar [options] <id>   Mirror every entry the batch posted, as one
                                    unit in one transaction — import errors are
                                    batch-shaped, not entry-shaped
  help [command]                    display help for command
```

### `mnemosyne batch list` (alias: listar)

```
Usage: mnemosyne batch list|listar [options]

List batches with their state, row counts, posted entries and content hash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --kind <kind>                            batch class (available: import)
  -h, --help                               display help for command

Examples:
  # Everything entry import left staged and nobody has applied yet.
  mnemosyne batch list --status staged
  # What was prepared since the first of July. This family filters by WHEN THE
  # BATCH WAS PREPARED: --since only; there is no upper bound and no date basis.
  mnemosyne batch list --since 2026-07-01 --kind import --limit 20
```

### `mnemosyne batch show` (alias: ver)

```
Usage: mnemosyne batch show|ver [options] <id>

One batch in full: rows with their generated entries, stored parse errors by
category, and the file hash

Arguments:
  id                                       batch id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --errors-only                            only the rows whose parser rejected them
  -h, --help                               display help for command

Examples:
  # One batch in full: every row, the entry each one produced, and the file hash.
  mnemosyne batch show 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Only the rows the parser rejected, as CSV, to send back to whoever built the file.
  mnemosyne batch show 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --errors-only --format csv
```

### `mnemosyne batch check` (alias: verificar)

```
Usage: mnemosyne batch check|verificar [options] <id>

Run the posting validations over every row and report each finding; exits 4 when
any blocks

Arguments:
  id                                       batch id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --strict                                 treat warnings as blocking (exit 4)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --check <names>                          finding categories to display, comma-separated (available: parse, forma, cuenta, periodo, validacion); the full battery always runs
  -h, --help                               display help for command

Examples:
  # Run the whole battery over every row. Exit 4 means it found something.
  mnemosyne batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Narrow the REPORT to two of the five finding categories. The battery still
  # runs whole, and a blocking finding left outside the filter still counts
  # towards the exit code (it says so on stderr).
  mnemosyne batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --check cuenta,periodo
  # Warnings block too, for a scripted gate before the close.
  mnemosyne batch check 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --strict
```

### `mnemosyne batch post` (alias: contabilizar)

```
Usage: mnemosyne batch post|contabilizar [options] <id>

Post the whole batch in one transaction; --partial applies the valid rows and
leaves the rest staged

Arguments:
  id                       batch id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --partial                apply the valid rows and leave the invalid ones in
                           staging (accepts an unchecked batch)
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # See the whole effect first: every entry the batch would post, with its total.
  # Do this before the real one — the ledger has no UPDATE and no DELETE.
  mnemosyne batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --dry-run
  # Apply the batch in ONE transaction: all the rows or none of them. A batch
  # that has not passed check is refused.
  mnemosyne batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13
  # Apply what is valid and leave the invalid rows staged, unattended. Replaying
  # the same key returns the recorded result instead of posting a second time.
  mnemosyne batch post 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --partial --yes --idempotency-key lote-julio-2026
```

### `mnemosyne batch reverse` (alias: reversar)

```
Usage: mnemosyne batch reverse|reversar [options] <id>

Mirror every entry the batch posted, as one unit in one transaction — import
errors are batch-shaped, not entry-shaped

Arguments:
  id                       batch id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --as-of <date>           date for every mirror entry (YYYY-MM-DD); defaults to
                           today
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  --reason <text>          justification recorded in the audit trail (required)
  -h, --help               display help for command

Examples:
  # Mirror every entry the batch posted, as the unit it always was. --reason is
  # required: an import error is batch-shaped, not entry-shaped.
  mnemosyne batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --reason "El archivo traia el mes equivocado"
  # Which entries would be mirrored, without keeping anything. One entry already
  # reversed by hand stops the whole thing, naming its folio.
  mnemosyne batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --dry-run
  # Date every mirror into the month being closed instead of today.
  mnemosyne batch reverse 8f14c2a6-3b57-4d90-9e21-5c7ab0d64e13 --as-of 2026-07-31 --reason "Reversa del lote de julio"
```

## `mnemosyne closing` (alias: cierre-proceso)

```
Usage: mnemosyne closing|cierre-proceso [options] [command]

The close as a process: conduct it, read it, and hand over the dossier that
proves it

Options:
  -h, --help                                display help for command

Commands:
  preview|previsualizar [options] [period]  Read-only twin of closing start: says whether the period can enter close and what is missing
  check|verificar [options]                 Run the close verification catalog, or only the named checks; bare --check lists the names
  explain|explicar [options] <code>         Print the offending rows of one check (ids, amounts, dates) and the exact command that fixes it
  run|ejecutar [options] [period]           Conduct the close: accrue, amortize, depreciate, revalue foreign balances, verify the checklist, soft-close and hard-close, in that order
  fx|cambio                                 Foreign currency at the close
  attestation|atestacion                    The attestations a person signs before the fiscal year is sealed
  pack|paquete                              The dossier of a close: generate it, and verify that its figures still reproduce
  help [command]                            display help for command
```

### `mnemosyne closing preview` (alias: previsualizar)

```
Usage: mnemosyne closing preview|previsualizar [options] [period]

Read-only twin of closing start: says whether the period can enter close and
what is missing

Arguments:
  period                                   open period: 2026-07, its id, or part of its name (default: the oldest open one)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  -h, --help                               display help for command

Examples:
  # Can the oldest open period enter close, and what is missing?
  mnemosyne closing preview
  # A named month. Blocking items come from the engine AND from the AI queues:
  # a draft dated inside the period stops the close like a red checkbox does.
  mnemosyne closing preview 2026-07
  # Warnings block too, for a scripted gate: exit 4 where it would have been 0.
  mnemosyne closing preview 2026-07 --strict
```

### `mnemosyne closing check` (alias: verificar)

```
Usage: mnemosyne closing check|verificar [options]

Run the close verification catalog, or only the named checks; bare --check lists
the names

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --check [codes]                          comma-separated check codes; with no value, prints the available ones
  --period <expr>                          period to check: 2026-07, its id, or part of its name (default: the oldest open one)
  -h, --help                               display help for command

Examples:
  # The whole catalog over the oldest open period.
  mnemosyne closing check
  # What can be verified at all, without touching the database.
  mnemosyne closing check --check
  # Two checks only, on a named month. Filtered, the verdict is about WHAT WAS
  # ASKED and nothing else; unfiltered it also weighs the AI blockers.
  mnemosyne closing check --period 2026-07 --check trial-balance,ledger-integrity
```

### `mnemosyne closing explain` (alias: explicar)

```
Usage: mnemosyne closing explain|explicar [options] <code>

Print the offending rows of one check (ids, amounts, dates) and the exact
command that fixes it

Arguments:
  code                                     check code, one of: previous-period-closed, entries-posted, bank-reconciled, bank-variance-frozen, bank-items-overdue, bank-lines-unexplained, invoices-reviewed, fees-without-withholding, depreciation-posted, prepaid-amortized, deferred-revenue-recognized, benefits-accrued, fx-revalued, trial-balance, ledger-integrity, rep-parked, rep-missing, sat-agrupador-missing, ar-subledger-delta, ap-subledger-delta, inventory-subledger-delta, asset-register-delta, withholding-accounts-layout, risk-premium-missing, sat-census-missing, year-months-sealed, year-months-revalued-accrued, year-attestations-signed, inventory-outflow-recorded

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -n, --limit <n>                          maximum offending rows to print
  --period <expr>                          period to explain: 2026-07, its id, or part of its name (default: the oldest open one)
  -h, --help                               display help for command

Examples:
  # The rows keeping one check red, and the exact command that clears them.
  mnemosyne closing explain entries-posted
  # Bank lines nobody explained, on a named month, ten rows at most.
  mnemosyne closing explain bank-lines-unexplained --period 2026-07 -n 10
  # The offenders as CSV, which is the annex an auditor asks for. The real total
  # travels with the rows, so the --limit cut never passes in silence.
  mnemosyne closing explain depreciation-posted --format csv -o cierre-julio-depreciacion.csv
```

### `mnemosyne closing run` (alias: ejecutar)

```
Usage: mnemosyne closing run|ejecutar [options] [period]

Conduct the close: accrue, amortize, depreciate, revalue foreign balances,
verify the checklist, soft-close and hard-close, in that order

Arguments:
  period                                   open period: 2026-07, its id, or part of its name (default: the oldest open one)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --stop-at <step>                         stop BEFORE this step: accrue-benefits, amortize-prepaids, recognize-deferred-revenue, depreciate-assets, revalue-fx, verify-checklist, soft-close, hard-close
  --resume                                 continue the open run of this period; every step runs again, posting only what is missing
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: it says what is pending WITHOUT writing, and it
  # really evaluates the checklist -- the one step that can be asked for free.
  mnemosyne closing run --dry-run
  # Conduct the whole month. Four of its steps post to the ledger.
  mnemosyne closing run 2026-07 --entity "Acme SA de CV" --yes
  # Do the month but leave the period open: --stop-at stops BEFORE the step.
  mnemosyne closing run --stop-at soft-close --yes
  # Soft-close it and leave the irreversible seal to a person.
  mnemosyne closing run --stop-at hard-close --yes
  # Continue a run somebody left halted. Without --resume it refuses, on
  # purpose: continuing another person's run in silence is how "I ran it"
  # stops being a claim anybody can stand behind. Every step runs again; the
  # engines post only what is still missing.
  mnemosyne closing run --resume --yes
```

### `mnemosyne closing fx` (alias: cambio)

```
Usage: mnemosyne closing fx|cambio [options] [command]

Foreign currency at the close

Options:
  -h, --help                           display help for command

Commands:
  revalue|revaluar [options] <period>  Revalue the foreign-currency receivables,
                                       payables, banks and accounts marked
                                       monetary at the closing rate, and reverse
                                       it on day 1 of the next period. It
                                       belongs after the soft close; a later run
                                       posts only what moved since
  help [command]                       display help for command
```

#### `mnemosyne closing fx revalue` (alias: revaluar)

```
Usage: mnemosyne closing fx revalue|revaluar [options] <period>

Revalue the foreign-currency receivables, payables, banks and accounts marked
monetary at the closing rate, and reverse it on day 1 of the next period. It
belongs after the soft close; a later run posts only what moved since

Arguments:
  period                                   period to revalue: 2026-08, its id, or part of its name

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

Examples:
  # What August's revaluation would post, at the rate of August 31st, writing nothing.
  mnemosyne closing fx revalue 2026-08 --dry-run
  # Post it: one adjusting entry on August 31st and its mirror on September 1st.
  mnemosyne closing fx revalue 2026-08 --yes
```

### `mnemosyne closing attestation` (alias: atestacion)

```
Usage: mnemosyne closing attestation|atestacion [options] [command]

The attestations a person signs before the fiscal year is sealed

Options:
  -h, --help                                display help for command

Commands:
  record|registrar [options] <kind> <year>  Sign an attestation the seal of the fiscal year waits for: going_concern (NIF A-2, going concern uncertainties), subsequent_events (NIF B-13) or inflationary_environment (NIF B-10). Each signature is kept; a newer one stands beside it
  help [command]                            display help for command
```

#### `mnemosyne closing attestation record` (alias: registrar)

```
Usage: mnemosyne closing attestation record|registrar [options] <kind> <year>

Sign an attestation the seal of the fiscal year waits for: going_concern (NIF
A-2, going concern uncertainties), subsequent_events (NIF B-13) or
inflationary_environment (NIF B-10). Each signature is kept; a newer one stands
beside it

Arguments:
  kind                                     going_concern, subsequent_events or inflationary_environment
  year                                     the fiscal year attested: 2026

Options:
  --text <statement>                       the statement signed, in your words: the system evaluates none of the three
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  mnemosyne closing attestation record going_concern 2026 --text "No material uncertainty about going concern for the next 12 months."
  mnemosyne closing attestation record inflationary_environment 2026 --text "Cumulative INPC inflation of 2024-2026 verified: non-inflationary environment."
```

### `mnemosyne closing pack` (alias: paquete)

```
Usage: mnemosyne closing pack|paquete [options] [command]

The dossier of a close: generate it, and verify that its figures still reproduce

Options:
  -h, --help                           display help for command

Commands:
  generate|generar [options] [period]  Seal the period figures into a dossier a
                                       third party can re-run
  verify|comprobar [options] <file>    Re-run a dossier against the books: was
                                       it issued here, do its figures still
                                       reproduce, and exactly what moved
  help [command]                       display help for command
```

#### `mnemosyne closing pack generate` (alias: generar)

```
Usage: mnemosyne closing pack generate|generar [options] [period]

Seal the period figures into a dossier a third party can re-run

Arguments:
  period                                   period name, YYYY-MM or id, in any status (default: the most recently closed one)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the dossier to this path (closing_packs keeps its own copy)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Seal the month just closed, and write the file the third party gets.
  mnemosyne closing pack generate "July 2026" -o cierre-julio.json
  # Without -o the receipt carries the whole document, for a machine that
  # would rather pipe it than write it. Quote the jq filter: zsh globs [0].
  mnemosyne closing pack generate 2026-07 --json | jq '.rows[0].document' > cierre-julio.json
```

#### `mnemosyne closing pack verify` (alias: comprobar)

```
Usage: mnemosyne closing pack verify|comprobar [options] <file>

Re-run a dossier against the books: was it issued here, do its figures still
reproduce, and exactly what moved

Arguments:
  file                                     the dossier to verify

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  -h, --help                               display help for command

Examples:
  # The acceptance test of A6: the third party re-runs the dossier.
  mnemosyne closing pack verify cierre-julio.json --entity "Acme SA de CV"
  # One row per field that differs, as CSV -- the annex an auditor asks for.
  mnemosyne closing pack verify cierre-julio.json --format csv -o deriva.csv
  # A renamed entity or account is a warning, not a moved figure; make it fail too.
  mnemosyne closing pack verify cierre-julio.json --strict
```

## `mnemosyne fx` (alias: cambio)

```
Usage: mnemosyne fx|cambio [options] [command]

Exchange rates: the origin every foreign-currency amount converts from

Options:
  -h, --help      display help for command

Commands:
  rate|tipo       Published exchange rates by pair, date, type and source
  help [command]  display help for command
```

### `mnemosyne fx rate` (alias: tipo)

```
Usage: mnemosyne fx rate|tipo [options] [command]

Published exchange rates by pair, date, type and source

Options:
  -h, --help                                display help for command

Commands:
  list|listar [options]                     List the exchange rates your firm reads, by pair, date, type and source
  show|ver [options] <pair> <date>          Resolve the applicable rate: direct, then inverse, then crossed through USD
  set|fijar [options] <pair> <date> <rate>  Record an exchange rate for your firm, naming its source
  download|descargar [options]              Download the DOF or Banxico FIX rate, stored per source (they differ on the same day)
  help [command]                            display help for command
```

#### `mnemosyne fx rate list` (alias: listar)

```
Usage: mnemosyne fx rate list|listar [options]

List the exchange rates your firm reads, by pair, date, type and source

Options:
  -e, --entity <idOrName>                                          legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                                tenant (firm) whose data to scope to
  -u, --user <email>                                               acting user, for attribution and permissions
  -n, --limit <n>                                                  maximum rows to return
  --offset <n>                                                     skip this many rows
  -s, --status <state...>                                          filter by lifecycle state (repeatable)
  -a, --all                                                        no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>                          output format (default: "table")
  --json                                                           shorthand for --format json
  -o, --output <path>                                              write to a file instead of stdout
  --fields [names]                                                 comma-separated columns; with no value, lists the available ones
  -q, --quiet                                                      identifiers only, one per line, for piping
  --pair <pair>                                                    currency pair, e.g. USD/MXN
  --since <date>                                                   inclusive lower bound (YYYY-MM-DD)
  --until <date>                                                   inclusive upper bound (YYYY-MM-DD)
  --rate-type <spot|average|budget|historical>                     only rates of this type
  --source <manual|dof|banco_mexico|ecb|fed|xe|openexchangerates>  only rates from this source
  -h, --help                                                       display help for command

Examples:
  # Every USD/MXN rate stored for July 2026, whoever published it. The policy
  # column marks the source this firm actually converts with.
  mnemosyne fx rate list --pair USD/MXN --since 2026-07-01 --until 2026-07-31
  # Only what the DOF published, which is the rate art. 20 CFF gives legal effect to.
  mnemosyne fx rate list --pair USD/MXN --source dof --rate-type spot
```

#### `mnemosyne fx rate show` (alias: ver)

```
Usage: mnemosyne fx rate show|ver [options] <pair> <date>

Resolve the applicable rate: direct, then inverse, then crossed through USD

Arguments:
  pair                                                             currency pair, e.g. USD/MXN
  date                                                             date the rate applies to (YYYY-MM-DD)

Options:
  -e, --entity <idOrName>                                          legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                                tenant (firm) whose data to scope to
  -u, --user <email>                                               acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>                          output format (default: "table")
  --json                                                           shorthand for --format json
  -o, --output <path>                                              write to a file instead of stdout
  --fields [names]                                                 comma-separated columns; with no value, lists the available ones
  -q, --quiet                                                      identifiers only, one per line, for piping
  --rate-type <spot|average|budget|historical>                     rate type to resolve (default: "spot")
  --source <manual|dof|banco_mexico|ecb|fed|xe|openexchangerates>  resolve using only this publisher
  -h, --help                                                       display help for command

Examples:
  # The rate a document dated 2026-07-08 converts at. Resolution is direct, then
  # inverse, then crossed through USD, and it says out loud when it had to carry
  # a rate forward from an earlier day.
  mnemosyne fx rate show USD/MXN 2026-07-08
  # Another rate type, as JSON for a script.
  mnemosyne fx rate show EUR/MXN 2026-07-08 --rate-type average --json
```

#### `mnemosyne fx rate set` (alias: fijar)

```
Usage: mnemosyne fx rate set|fijar [options] <pair> <date> <rate>

Record an exchange rate for your firm, naming its source

Arguments:
  pair                                                             currency pair, e.g. USD/MXN
  date                                                             effective date (YYYY-MM-DD)
  rate                                                             the rate, up to 10 decimals

Options:
  -e, --entity <idOrName>                                          legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                                tenant (firm) whose data to scope to
  -u, --user <email>                                               acting user, for attribution and permissions
  --source <manual|dof|banco_mexico|ecb|fed|xe|openexchangerates>  who published the rate (required)
  --rate-type <spot|average|budget|historical>                     rate type (default: "spot")
  --until <date>                                                   last date the rate remains effective (YYYY-MM-DD)
  --dry-run                                                        show what would be recorded without writing
  -y, --yes                                                        skip the confirmation prompt
  -h, --help                                                       display help for command

Examples:
  # The DOF rate for the day. A vendor bill in USD dated 2026-07-08 converts at
  # this number, so it has to exist BEFORE the expense is captured: without the
  # rate of the source the policy names, the conversion stops instead of guessing.
  mnemosyne fx rate set USD/MXN 2026-07-08 18.4231 --source dof
  # The Banxico FIX of the SAME day, which is a different number and lives beside
  # it. --dry-run says what would be recorded and writes nothing.
  mnemosyne fx rate set USD/MXN 2026-07-08 18.3975 --source banco_mexico --dry-run
```

#### `mnemosyne fx rate download` (alias: descargar)

```
Usage: mnemosyne fx rate download|descargar [options]

Download the DOF or Banxico FIX rate, stored per source (they differ on the same
day)

Options:
  -e, --entity <idOrName>             legal entity to operate on (defaults to
                                      the active one)
  -t, --tenant <id>                   tenant (firm) whose data to scope to
  -u, --user <email>                  acting user, for attribution and
                                      permissions
  --source <dof|banxico-fix|fed|ecb>  which publisher to download from
                                      (required)
  --as-of <date>                      single date to download (YYYY-MM-DD)
  --since <date>                      inclusive lower bound (YYYY-MM-DD)
  --until <date>                      inclusive upper bound (YYYY-MM-DD)
  -y, --yes                           skip the confirmation prompt
  --dry-run                           compute and show the full effect; write
                                      nothing and call nothing external
  --idempotency-key <key>             NOT honored by this command yet: a retry
                                      writes again instead of returning the
                                      recorded result
  --live                              perform the real external effect (default
                                      is the sandbox endpoint)
  -h, --help                          display help for command

Examples:
  # What the download would fetch and where it would land. There is no connector
  # yet, so running it FAILS CLOSED instead of inventing a rate: today the honest
  # path is fx rate set with the number the publisher actually printed.
  mnemosyne fx rate download --source dof --as-of 2026-07-08 --dry-run
  # A whole month of the Banxico FIX, which additionally needs a SIE token that
  # no credential store here governs yet.
  mnemosyne fx rate download --source banxico-fix --since 2026-07-01 --until 2026-07-31 --dry-run
```

## `mnemosyne prepaid` (alias: pago-anticipado)

```
Usage: mnemosyne prepaid|pago-anticipado [options] [command]

Prepaid expenses: the schedule that takes them out of 1160, month by month

Options:
  -h, --help                            display help for command

Commands:
  create|crear [options] <description>  Register the amortisation schedule of a
                                        charge already sitting in prepaid
                                        expenses — posts nothing
  list|listar [options]                 Live schedules with their remaining
                                        balance and how many periods are left
  show|ver [options] <idOrDescription>  One schedule with its period-by-period
                                        table
  run|ejecutar [options]                Post the month accrual — one adjusting
                                        entry per schedule, irreversible
  cancel|cancelar [options] <id>        End a prepaid schedule early: leaves a
                                        draft in mnemosyne review that takes
                                        what the ledger still holds of it out of
                                        prepaid expenses
  help [command]                        display help for command
```

### `mnemosyne prepaid create` (alias: crear)

```
Usage: mnemosyne prepaid create|crear [options] <description>

Register the amortisation schedule of a charge already sitting in prepaid
expenses — posts nothing

Arguments:
  description                                what the prepayment covers, as it will read in the entries

Options:
  -e, --entity <idOrName>                    legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                          tenant (firm) whose data to scope to
  -u, --user <email>                         acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>    output format (default: "table")
  --json                                     shorthand for --format json
  -o, --output <path>                        write to a file instead of stdout
  --fields [names]                           comma-separated columns; with no value, lists the available ones
  -q, --quiet                                identifiers only, one per line, for piping
  --note <text>                              free annotation stored with the record
  --force                                    override a blocking validation (closed period, lock date, duplicate); requires --reason
  --amount <amount>                          amount to accrue, as a decimal
  --start <date>                             first day the coverage runs (YYYY-MM-DD)
  --end <date>                               last day the coverage runs, inclusive (YYYY-MM-DD)
  --origin <cfdi|manual|saldo_preexistente>  where the charge already in the account came from — no default
  --source-entry <id>                        the journal entry that charged the account; required with --origin cfdi
  --cfdi-uuid <uuid>                         the CFDI this prepayment came in on, for the trail
  --vendor <name>                            vendor name kept on the schedule
  --reference <text>                         the document this points at: policy number, contract, order
  --convention <convention>                  the convention you believe you are registering (proporcional_dias|meses_completos); checked against the panel
  --prepaid-account <idOrCode>               prepaid-expenses account the charge sits in (defaults to the `gasto_anticipado` role)
  --expense-account <idOrCode>               account the accrual will charge each month (defaults to the `gasto` role)
  --reason <text>                            why the threshold is being overridden; required with --force
  --dry-run                                  show the schedule that would be registered; write nothing
  -y, --yes                                  skip the confirmation prompt
  -h, --help                                 display help for command

Examples:
  # An annual insurance premium already charged to prepaid expenses: the schedule
  # says how it becomes expense, month by month. Nothing posts here.
  mnemosyne prepaid create "Seguro de flotilla 2026-2027" --amount 84000.00 --start 2026-08-01 --end 2027-07-31 --origin cfdi
  # A balance the client arrives with, mid-coverage. --origin has NO default on
  # purpose: where the charge came from changes what a reviewer has to check.
  mnemosyne prepaid create "Renta anticipada de bodega" --amount 36000.00 --start 2026-01-01 --end 2026-12-31 --origin saldo_preexistente --note "Saldo migrado de CONTPAQi, cedula de abril"
```

### `mnemosyne prepaid list` (alias: listar)

```
Usage: mnemosyne prepaid list|listar [options]

Live schedules with their remaining balance and how many periods are left

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -a, --all                                every live schedule, including those not started yet and already ended
  --as-of <date>                           only schedules whose coverage is open on this date (YYYY-MM-DD; default today)
  -h, --help                               display help for command

Examples:
  # What is still amortising, with what is left and how many periods remain.
  mnemosyne prepaid list
  # Only what was open on a given date — the view a working paper needs.
  mnemosyne prepaid list --as-of 2026-07-31 --limit 50
```

### `mnemosyne prepaid show` (alias: ver)

```
Usage: mnemosyne prepaid show|ver [options] <idOrDescription>

One schedule with its period-by-period table

Arguments:
  idOrDescription                          the schedule: its id, or enough of its description to be unambiguous

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # The full period-by-period table of one schedule.
  mnemosyne prepaid show "Seguro de flotilla"
  # By id when the description is ambiguous; the table is the same.
  mnemosyne prepaid show 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --json
```

### `mnemosyne prepaid run` (alias: ejecutar)

```
Usage: mnemosyne prepaid run|ejecutar [options]

Post the month accrual — one adjusting entry per schedule, irreversible

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to accrue: 2026-08, or any unambiguous part of its name
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: the month accrual is irreversible, and --dry-run
  # computes and shows every entry it would post, writing nothing.
  mnemosyne prepaid run --period 2026-08 --dry-run
  # The real run, with a key: a retry after a dropped connection returns the
  # recorded result instead of accruing the month twice.
  mnemosyne prepaid run --period 2026-08 --yes --idempotency-key devengo-2026-08
```

### `mnemosyne prepaid cancel` (alias: cancelar)

```
Usage: mnemosyne prepaid cancel|cancelar [options] <id>

End a prepaid schedule early: leaves a draft in mnemosyne review that takes what
the ledger still holds of it out of prepaid expenses

Arguments:
  id                                       the schedule id, as prepaid list and prepaid show print it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --date <date>                            the day the contract ended (YYYY-MM-DD); the draft is dated that day
  --refund-account <code>                  the account the remainder goes to when the supplier refunds it (a bank, or a receivable other than the customers control); without it the remainder goes to the schedule's expense account
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --reason <text>                          justification recorded in the audit trail (required)
  -h, --help                               display help for command

Nothing is posted: the draft waits in mnemosyne review, and the schedule keeps running until a person approves it; then it is cancelled and the monthly run skips it. The remainder is what the ledger still holds of the schedule: its total less the months already run, at the cent. A month run after the month of the cancellation is refused, naming its entry: reverse it first. The norm as the corpus carries it: a prepaid is an asset taken to results as it accrues (NIF C-5); the corpus has no paragraph on a contract ended early.

Examples:
  An insurance cancelled on 30 April with no refund; see the draft first, writing nothing:
    mnemosyne prepaid cancel 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --date 2026-04-30 --reason "Policy cancelled, no refund" --dry-run
  The insurer refunds the rest to the bank:
    mnemosyne prepaid cancel 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --date 2026-04-30 --reason "Policy cancelled, premium refunded" --refund-account 1111
```

## `mnemosyne deferred-revenue` (alias: ingreso-diferido)

```
Usage: mnemosyne deferred-revenue|ingreso-diferido [options] [command]

Revenue collected in advance: the schedule that turns the contract liability
(2158) into revenue, month by month

Options:
  -h, --help                            display help for command

Commands:
  create|crear [options] <description>  Adopt a credit already on the contract
                                        liability and register its recognition
                                        schedule; posts nothing
  run|ejecutar [options]                Recognize the month — one adjusting
                                        entry per schedule, irreversible
  cancel|cancelar [options] <id>        End a deferred-revenue schedule early:
                                        leaves a draft in mnemosyne review that
                                        takes what the contract liability still
                                        holds of it to revenue or back to the
                                        customer
  help [command]                        display help for command
```

### `mnemosyne deferred-revenue create` (alias: crear)

```
Usage: mnemosyne deferred-revenue create|crear [options] <description>

Adopt a credit already on the contract liability and register its recognition
schedule; posts nothing

Arguments:
  description                                what the contract covers, as it will read in the entries

Options:
  -e, --entity <idOrName>                    legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                          tenant (firm) whose data to scope to
  -u, --user <email>                         acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>    output format (default: "table")
  --json                                     shorthand for --format json
  -o, --output <path>                        write to a file instead of stdout
  --fields [names]                           comma-separated columns; with no value, lists the available ones
  -q, --quiet                                identifiers only, one per line, for piping
  --amount <amount>                          amount to recognize, without IVA, as a decimal
  --start <date>                             first day the service is rendered (YYYY-MM-DD)
  --end <date>                               last day the service is rendered, inclusive (YYYY-MM-DD)
  --origin <cfdi|manual|saldo_preexistente>  where the credit already on the liability came from — no default
  --source-entry <id>                        the entry that credited the liability; required with --origin cfdi
  --reference <text>                         the document this points at: contract, order, invoice number
  --dry-run                                  show the schedule that would be registered; write nothing
  -y, --yes                                  skip the confirmation prompt
  -h, --help                                 display help for command

Examples:
  An annual support contract already credited to 2158; nothing posts here. First what it would register:
    mnemosyne deferred-revenue create "Soporte anual 2026-2027" --amount 120000.00 --start 2026-03-20 --end 2027-03-19 --origin manual --dry-run
  Then the schedule itself:
    mnemosyne deferred-revenue create "Soporte anual 2026-2027" --amount 120000.00 --start 2026-03-20 --end 2027-03-19 --origin manual
```

### `mnemosyne deferred-revenue run` (alias: ejecutar)

```
Usage: mnemosyne deferred-revenue run|ejecutar [options]

Recognize the month — one adjusting entry per schedule, irreversible

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to recognize: 2026-08, or any unambiguous part of its name
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

Examples:
  First the dry run: the schedules that owe the month, posting nothing:
    mnemosyne deferred-revenue run --period 2026-04 --dry-run
  Then the month itself:
    mnemosyne deferred-revenue run --period 2026-04 --yes
```

### `mnemosyne deferred-revenue cancel` (alias: cancelar)

```
Usage: mnemosyne deferred-revenue cancel|cancelar [options] <id>

End a deferred-revenue schedule early: leaves a draft in mnemosyne review that
takes what the contract liability still holds of it to revenue or back to the
customer

Arguments:
  id                                       the schedule id, as deferred-revenue create printed it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --date <date>                            the day the contract ended (YYYY-MM-DD); the draft is dated that day
  --remainder <return|recognize>           what the contract says becomes of the rest: return (it goes back to the customer) or recognize (it is revenue now) — a fact of the contract, so there is no default
  --refund-account <code>                  with --remainder return, the account the returned amount goes to (a bank, or a payable other than the suppliers control); refused with recognize
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  --reason <text>                          justification recorded in the audit trail (required)
  -h, --help                               display help for command

Nothing is posted: the draft waits in mnemosyne review, and the schedule keeps running until a person approves it; then it is cancelled and the monthly run skips it. The remainder is what the contract liability still holds of the schedule: its total less the months already recognized, at the cent. Whether it is returned or recognized is asked every time: it is a fact of the contract, not a policy of the entity. No credit note is issued here. The norm as the corpus carries it: revenue collected before the service is rendered is a contract liability (NIF D-1); the corpus has no paragraph on a contract ended early.

Examples:
  A support contract ended on 30 June whose rest is kept as revenue; see the draft first:
    mnemosyne deferred-revenue cancel 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --date 2026-06-30 --remainder recognize --reason "Customer ended the contract; no refund due" --dry-run
  The rest is paid back to the customer from the bank:
    mnemosyne deferred-revenue cancel 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --date 2026-06-30 --remainder return --refund-account 1111 --reason "Contract rescinded, refund agreed"
```

## `mnemosyne payroll` (alias: nomina)

```
Usage: mnemosyne payroll|nomina [options] [command]

Payroll accounting: the benefit liability that is born on the day worked

Options:
  -h, --help                 display help for command

Commands:
  accrue|devengar [options]  Post the month benefit accrual -- aguinaldo,
                             vacation and vacation premium, one adjusting entry,
                             irreversible
  help [command]             display help for command
```

### `mnemosyne payroll accrue` (alias: devengar)

```
Usage: mnemosyne payroll accrue|devengar [options]

Post the month benefit accrual -- aguinaldo, vacation and vacation premium, one
adjusting entry, irreversible

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to accrue: 2026-03, or any unambiguous part of its name
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: the accrual is irreversible, and --dry-run shows the
  # whole schedule -- who accrues, how many days, how much per benefit -- and
  # the entry it would post, writing nothing.
  mnemosyne payroll accrue --period 2026-03 --dry-run
  # The real run, with a key: a retry after a dropped connection returns the
  # recorded result instead of accruing the month twice.
  mnemosyne payroll accrue --period 2026-03 --yes --idempotency-key devengo-2026-03
```

## `mnemosyne pay-run` (alias: corrida)

```
Usage: mnemosyne pay-run|corrida [options] [command]

Payroll runs of a pay period: create, calculate gross to net, approve, post the
entry

Options:
  -h, --help                         display help for command

Commands:
  create|crear [options]             Create a draft run over a pay period; the
                                     tax year is fixed from the period, and a
                                     period holds one regular run
  calculate|calcular [options] <id>  Calculate gross to net for each employee in
                                     the inputs file and total the run; a run
                                     that is not approved can be calculated
                                     again, which rebuilds its paychecks
  approve|aprobar [options] <id>     Approve a calculated run, sealing its
                                     totals and writing the employer liability;
                                     irreversible
  post|contabilizar [options] <id>   Build the payroll entry of an approved run
                                     and leave it as a draft for `mnemosyne
                                     review`; --post posts it directly
  deposit|deposito                   The US direct-deposit file of a run, the
                                     one a person delivers to the bank
  help [command]                     display help for command
```

### `mnemosyne pay-run create` (alias: crear)

```
Usage: mnemosyne pay-run create|crear [options]

Create a draft run over a pay period; the tax year is fixed from the period, and
a period holds one regular run

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <id>                            pay period of the active entity (its id)
  --type <type>                            run type: regular | bonus | correction | final | off_cycle (default: "regular")
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # A regular run over a pay period of the active entity.
  mnemosyne pay-run create --period 3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17
  # A year-end bonus run over the same period.
  mnemosyne pay-run create --period 3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17 --type bonus --json
```

### `mnemosyne pay-run calculate` (alias: calcular)

```
Usage: mnemosyne pay-run calculate|calcular [options] <id>

Calculate gross to net for each employee in the inputs file and total the run; a
run that is not approved can be calculated again, which rebuilds its paychecks

Arguments:
  id                                       pay run to calculate

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --file <path>                            JSON with the employee inputs: an array, or {"employee_inputs": [...]}; an overtime line says its week in overtime_week, since the labour limit is of each week
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Gross to net for every employee in the file: [{"employee_id": "…",
  # "earnings": [{"earning_type": "salary", "amount": 7500}]}, …]
  mnemosyne pay-run calculate 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --file quincena-2026-07-1.json
  # In that file, overtime paid double is one line of "earnings" for each week,
  # with its hours and the first day of that week. The labour limit is of each
  # week (9 hours in 2026 and 2027); without "overtime_week" the hours pass only
  # while they all fit in one week. The hours beyond it are paid triple, in a
  # line of type "overtime_triple", which is taxed whole. The exempt part keeps
  # its own cap, 5 UMA for each week of the period (key overtime_exempt_weeks).
  # {"earning_type": "overtime", "amount": 1350, "hours": 9, "days": 3,
  #  "overtime_week": "2026-07-06"}
  # A disability leave the employer pays is one more line of
  # "earnings". A leave it discounts is a line of "deductions" with
  # "cfdi_clave_sat": "006", "is_pre_tax": false and the same leave data:
  # {"earning_type": "social_welfare", "cfdi_clave_sat": "014", "amount": 1650,
  #  "days": 5, "disability_type": "02", "disability_from": "2026-07-06",
  #  "disability_imss_certified": true}
  # That line is a subsidy, exempt from ISR up to the yearly limit of social
  # welfare. If it is an indemnity for a work risk ("01") or an illness ("02"),
  # add what makes it due and it is exempt whole: "law", "collective_contract"
  # or "law_contract".
  #  "disability_indemnity_due_by": "collective_contract"
  # In a run of type bonus, final or off_cycle, a line may state the days it
  # pays, up to three decimals: the CFDI declares them, or 1 when no line does.
  # {"earning_type": "aguinaldo", "amount": 7500, "days": 15}
  # A deduction carries the SAT key of its concept in "cfdi_clave_sat" (004 is
  # for what the catalogue does not name). Without it the CFDI is not stamped.
  # {"deduction_type": "salary_advance", "is_pre_tax": false, "amount": 500,
  #  "cfdi_clave_sat": "012"}
```

### `mnemosyne pay-run approve` (alias: aprobar)

```
Usage: mnemosyne pay-run approve|aprobar [options] <id>

Approve a calculated run, sealing its totals and writing the employer liability;
irreversible

Arguments:
  id                                       calculated pay run to approve

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: the real approval, rolled back. It shows the employer
  # liability the approval would write and any blocking finding.
  mnemosyne pay-run approve 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --dry-run
  # The approval, with a key: a retry returns the recorded result.
  mnemosyne pay-run approve 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --yes --idempotency-key corrida-2026-07-1
```

### `mnemosyne pay-run post` (alias: contabilizar)

```
Usage: mnemosyne pay-run post|contabilizar [options] <id>

Build the payroll entry of an approved run and leave it as a draft for
`mnemosyne review`; --post posts it directly

Arguments:
  id                                       approved pay run whose entry is built

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --method <method>                        how the net pay moves: direct_deposit, check or cash; required, never assumed: a terminal asks for it
  --post                                   post the entry to the ledger now instead of leaving a draft for review
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

Examples:
  # ALWAYS this one first: the entry the run would book, and whether it balances.
  mnemosyne pay-run post 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --method direct_deposit --dry-run
  # The entry as a draft; a person approves it in `mnemosyne review`.
  mnemosyne pay-run post 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --method direct_deposit
  # The escape: post it directly, with a key so a retry does not post twice.
  mnemosyne pay-run post 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --method check --post --yes --idempotency-key poliza-2026-07-1
```

### `mnemosyne pay-run deposit` (alias: deposito)

```
Usage: mnemosyne pay-run deposit|deposito [options] [command]

The US direct-deposit file of a run, the one a person delivers to the bank

Options:
  -h, --help                       display help for command

Commands:
  generate|generar [options] <id>  Build the ACH (NACHA) file of an approved US
                                   run and name each paycheck it does not carry,
                                   with the reason; nothing is sent to the bank
  help [command]                   display help for command
```

#### `mnemosyne pay-run deposit generate` (alias: generar)

```
Usage: mnemosyne pay-run deposit generate|generar [options] <id>

Build the ACH (NACHA) file of an approved US run and name each paycheck it does
not carry, with the reason; nothing is sent to the bank

Arguments:
  id                                       approved pay run whose net pay is deposited

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      where the file is written, readable by its owner only; required except with --dry-run, and a file already there is not written over
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --file <path>                            JSON with the data the bank gave the company, the company_info of the API
  --replace <batch-id>                     deposit file of the run that was never delivered or that the bank refused: it becomes rejected and this one takes its place; needs --reason
  --reason <text>                          why the file is replaced, kept in the audit log; goes with --replace
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  client dedupe key, stored on success: a retry with the same key and payload returns the recorded result
  -h, --help                               display help for command

--file is a JSON with what the bank gave the company:
  {"immediate_destination":"021000021","immediate_origin":"1234567890","company_name":"SAMPLE CO","company_identification":"1234567890","odfi_routing":"02100002"}

Examples:
  Always first: who goes in the file and who does not, and nothing written:
    mnemosyne pay-run deposit generate 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --file company.json --dry-run
  The file, readable by you only:
    mnemosyne pay-run deposit generate 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --file company.json --output payroll-2026-07.ach
  A paycheck goes in one file only; one never delivered, or refused by the bank, is replaced by its id:
    mnemosyne pay-run deposit generate 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --file company.json --output payroll-2026-07-b.ach --replace 1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e --reason "The bank refused it"
```

## `mnemosyne pay-schedule` (alias: calendario-nomina)

```
Usage: mnemosyne pay-schedule|calendario-nomina [options] [command]

Pay schedules of the entity: the frequency and dates its pay periods follow

Options:
  -h, --help              display help for command

Commands:
  create|crear [options]  Create a pay schedule with its frequency, first period
                          start and pay day rule
  list|listar [options]   List the pay schedules of the entity with their
                          frequency and employees
  help [command]          display help for command
```

### `mnemosyne pay-schedule create` (alias: crear)

```
Usage: mnemosyne pay-schedule create|crear [options]

Create a pay schedule with its frequency, first period start and pay day rule

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --name <name>                            name of the schedule, as the accountant knows it
  --frequency <frequency>                  how often it pays: weekly | biweekly | semimonthly | monthly | quincenal
  --country <MX|US>                        payroll country of the schedule
  --first-start <date>                     first day of the first period (YYYY-MM-DD)
  --pay-day-offset <days>                  days after the end of each period that it is paid (default 0)
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  mnemosyne pay-schedule create --name Quincenal --frequency quincenal --country MX --first-start 2026-07-01 --dry-run
```

### `mnemosyne pay-schedule list` (alias: listar)

```
Usage: mnemosyne pay-schedule list|listar [options]

List the pay schedules of the entity with their frequency and employees

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -a, --all                                include inactive schedules
  -n, --limit <n>                          maximum rows to return
  -h, --help                               display help for command

Examples:
  mnemosyne pay-schedule list --all --json
```

## `mnemosyne pay-period` (alias: periodo-nomina)

```
Usage: mnemosyne pay-period|periodo-nomina [options] [command]

Pay periods of the entity: create the next ones of a schedule, list them

Options:
  -h, --help              display help for command

Commands:
  create|crear [options]  Create the next periods of a schedule, after its last
                          one; a period already there is not written again
  list|listar [options]   List the pay periods of the entity with status, pay
                          date and tax year
  help [command]          display help for command
```

### `mnemosyne pay-period create` (alias: crear)

```
Usage: mnemosyne pay-period create|crear [options]

Create the next periods of a schedule, after its last one; a period already
there is not written again

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --schedule <id>                          pay schedule of the entity (its id)
  --count <n>                              how many periods to create, 1 to 208
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  mnemosyne pay-period create --schedule 3f0c2a1e-5b7d-4c89-a1e2-6d4f8b9c0a17 --count 2 --dry-run
```

### `mnemosyne pay-period list` (alias: listar)

```
Usage: mnemosyne pay-period list|listar [options]

List the pay periods of the entity with status, pay date and tax year

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -s, --status <state>                     only periods in this state: draft | calculated | approved | paid | closed
  --year <yyyy>                            only periods of this tax year (the year of the pay date)
  -n, --limit <n>                          maximum rows to return
  -h, --help                               display help for command

Examples:
  mnemosyne pay-period list --year 2026 --status draft --json
```

## `mnemosyne e-accounting` (alias: contabilidad-electronica)

```
Usage: mnemosyne e-accounting|contabilidad-electronica [options] [command]

Mexican e-accounting (Anexo 24): build the XML the SAT expects, and check it

Options:
  -h, --help          display help for command

Commands:
  catalog|catalogo    The chart of accounts as the SAT wants it: CtaCatalogo 1.3
  balance|balanza     The trial balance the SAT expects: BCE 1.3, normal,
                      amended or year-end
  voucher|poliza      The period vouchers the SAT asks for on request:
                      PolizasPeriodo 1.3
  subledger|auxiliar  The auxiliaries the SAT asks for on request: voucher
                      folios or accounts
  help [command]      display help for command
```

### `mnemosyne e-accounting catalog` (alias: catalogo)

```
Usage: mnemosyne e-accounting catalog|catalogo [options] [command]

The chart of accounts as the SAT wants it: CtaCatalogo 1.3

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Build and archive the CtaCatalogo 1.3 XML (NumCta,
                              Desc, SubCtaDe, Nivel, Natur, CodAgrup) with its
                              hash
  seal|sellar [options]       Seal the archived CtaCatalogo of a month with the
                              entity e.firma (only under sellar_con_custodia);
                              files nothing
  help [command]              display help for command
```

#### `mnemosyne e-accounting catalog generate` (alias: generar)

```
Usage: mnemosyne e-accounting catalog generate|generar [options]

Build and archive the CtaCatalogo 1.3 XML (NumCta, Desc, SubCtaDe, Nivel, Natur,
CodAgrup) with its hash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the CtaCatalogo XML to this path, or the ZIP the SAT asks for if it ends in .zip (the artifact store keeps its own copy)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month the catalog declares (Mes and Anio of its header)
  --dry-run                                build it and show the verdict; archive nothing and write no file
  -y, --yes                                skip the overwrite prompt when -o names an existing file
  -h, --help                               display help for command

This builds the file. It does NOT seal it and does NOT file it.
The XML comes out with no Sello, noCertificado or Certificado.
generate never loads a private key. Sealing is yours, or `seal` under
sellar_con_custodia; uploading
through the Buzón Tributario in the SAT portal is always yours.


Examples:
  # See the verdict before anything is archived: it builds the CtaCatalogo and
  # names the accounts that would block it, writing nothing.
  mnemosyne e-accounting catalog generate --period 2026-07 --dry-run
  # The real run, with a copy of the XML next to the archived one.
  mnemosyne e-accounting catalog generate --period 2026-07 -o catalogo-2026-07.xml --yes
```

#### `mnemosyne e-accounting catalog seal` (alias: sellar)

```
Usage: mnemosyne e-accounting catalog seal|sellar [options]

Seal the archived CtaCatalogo of a month with the entity e.firma (only under
sellar_con_custodia); files nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          month of the archived catalog: YYYY-MM
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      also write the sealed XML to this path, or the ZIP the SAT asks for if it ends in .zip
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Seal the catalog you generated and reviewed for July, and keep a copy of it.
  # Only under efirma_sellado_contabilidad_electronica = sellar_con_custodia.
  mnemosyne e-accounting catalog seal --period 2026-07 -o catalogo-2026-07-sellado.xml
```

### `mnemosyne e-accounting balance` (alias: balanza)

```
Usage: mnemosyne e-accounting balance|balanza [options] [command]

The trial balance the SAT expects: BCE 1.3, normal, amended or year-end

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Build and archive the period's trial balance XML
                              (SaldoIni, Debe, Haber, SaldoFin) with its hash
  check|verificar [options]   Run the invariants the SAT re-runs: SaldoIni +
                              Debe − Haber = SaldoFin honouring Natur, every
                              account in the catalog, and the SAT XSD over the
                              file balance generate would build
  seal|sellar [options]       Seal the archived trial balance of a period with
                              the entity e.firma (only under
                              sellar_con_custodia); files nothing
  help [command]              display help for command
```

#### `mnemosyne e-accounting balance generate` (alias: generar)

```
Usage: mnemosyne e-accounting balance generate|generar [options]

Build and archive the period's trial balance XML (SaldoIni, Debe, Haber,
SaldoFin) with its hash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the Balanza XML to this path, or the ZIP the SAT asks for if it ends in .zip (the artifact store keeps its own copy)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to declare: 2026-02, its name, or the fiscal period id
  --type <N|C>                             envelope type: N normal, C amended (needs --modified). Without it, N; or C when the month already has a sealed normal balance
  --closing                                the year-end balance, filed as month 13 — not December again
  --modified <date>                        date the balance being amended was modified (FechaModBal); required with --type C
  --dry-run                                build it and show the verdict; archive nothing and write no file
  -y, --yes                                skip the overwrite prompt when -o names an existing file
  -h, --help                               display help for command

This builds the file. It does NOT seal it and does NOT file it.
The XML comes out with no Sello, noCertificado or Certificado.
generate never loads a private key. Sealing is yours, or `seal` under
sellar_con_custodia; uploading
through the Buzón Tributario in the SAT portal is always yours.


Examples:
  # The monthly balance, shown and checked before it is archived.
  mnemosyne e-accounting balance generate --period 2026-07 --dry-run
  # An amended filing: type C needs the date the balance was modified. Without
  # --type it is N, or C when the month already has a sealed normal balance.
  mnemosyne e-accounting balance generate --period 2026-07 --type C --modified 2026-09-15 --yes
  # The year-end balance, filed as month 13. With --closing the period names the
  # FISCAL YEAR: it declares the closing adjustments, not December again.
  mnemosyne e-accounting balance generate --period 2026 --closing --yes
```

#### `mnemosyne e-accounting balance check` (alias: verificar)

```
Usage: mnemosyne e-accounting balance check|verificar [options]

Run the invariants the SAT re-runs: SaldoIni + Debe − Haber = SaldoFin honouring
Natur, every account in the catalog, and the SAT XSD over the file balance
generate would build

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --period <expr>                          period to check: 2026-02, its name, or the fiscal period id
  --closing                                check the year-end balance (month 13) instead of a month
  --check [names]                          comma-separated check names; with no value, prints the available ones
  --type <N|C>                             envelope type to check: N normal, C amended (needs --modified) (default: "N")
  --modified <date>                        FechaModBal of the amended balance; required with --type C
  -h, --help                               display help for command

Examples:
  # Re-run what the authority re-runs over the month, before you seal anything.
  mnemosyne e-accounting balance check --period 2026-07
  # The year-end balance, with warnings made blocking so cron stops on them (exit 4).
  mnemosyne e-accounting balance check --period 2026 --closing --strict
```

#### `mnemosyne e-accounting balance seal` (alias: sellar)

```
Usage: mnemosyne e-accounting balance seal|sellar [options]

Seal the archived trial balance of a period with the entity e.firma (only under
sellar_con_custodia); files nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          month of the archived file: YYYY-MM (the fiscal year with --closing)
  --type <N|C>                             envelope type of the archived balance: N normal, C amended
  --closing                                the year-end balance, archived as month 13
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      also write the sealed XML to this path, or the ZIP the SAT asks for if it ends in .zip
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Seal the archived July balance. Nothing is filed: upload it in the SAT portal.
  mnemosyne e-accounting balance seal --period 2026-07
  # The year-end balance (month 13) of fiscal year 2026.
  mnemosyne e-accounting balance seal --period 2026 --closing
```

### `mnemosyne e-accounting voucher` (alias: poliza)

```
Usage: mnemosyne e-accounting voucher|poliza [options] [command]

The period vouchers the SAT asks for on request: PolizasPeriodo 1.3

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Build and archive the period vouchers XML with the
                              evidence node of each line (CompNal, Cheque,
                              Transferencia, OtrMetodoPago) and its hash
  help [command]              display help for command
```

#### `mnemosyne e-accounting voucher generate` (alias: generar)

```
Usage: mnemosyne e-accounting voucher generate|generar [options]

Build and archive the period vouchers XML with the evidence node of each line
(CompNal, Cheque, Transferencia, OtrMetodoPago) and its hash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the XML to this path, or the ZIP the SAT asks for if it ends in .zip (the artifact store keeps its own copy)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to declare: 2026-02, its name, or the fiscal period id; December carries the year-end vouchers too
  --closing                                not for these files: their schemas have no month 13, and the year-end vouchers go in December (--period 2026-12)
  --request-type <AF|FC|DE|CO>             the request the file answers (TipoSolicitud): AF audit, FC compulsory check, DE refund, CO offset; no default
  --order-number <number>                  audit order number (NumOrden), required with AF and FC: ABC1234567/26
  --procedure-number <number>              filing number (NumTramite), required with DE and CO: DE202600000009
  --validate-uuids                         also check the shape of every CFDI UUID the vouchers declare
  --dry-run                                build it and show the verdict; archive nothing and write no file
  -y, --yes                                skip the overwrite prompt when -o names an existing file
  -h, --help                               display help for command

This builds the file. It does NOT seal it and does NOT file it.
The XML comes out with no Sello, noCertificado or Certificado.
generate never loads a private key. Sealing is yours, or `seal` under
sellar_con_custodia; uploading
through the Buzón Tributario in the SAT portal is always yours.


Examples:
  # See the verdict first: which vouchers lack a payment trace, nothing archived.
  mnemosyne e-accounting voucher generate --period 2026-07 --request-type AF --order-number ABC1234567/26 --dry-run
  # A refund request: DE and CO carry the procedure number, not an order number.
  mnemosyne e-accounting voucher generate --period 2026-07 --request-type DE --procedure-number DE202600000009 -o polizas-2026-07.xml --yes
  # December also carries the vouchers of the year-end period: these files have no month 13.
  mnemosyne e-accounting voucher generate --period 2026-12 --request-type AF --order-number ABC1234567/26 --dry-run
```

### `mnemosyne e-accounting subledger` (alias: auxiliar)

```
Usage: mnemosyne e-accounting subledger|auxiliar [options] [command]

The auxiliaries the SAT asks for on request: voucher folios or accounts

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Build and archive the voucher-folio auxiliary
                              (AuxiliarFolios 1.3) or the account and
                              sub-account auxiliary (AuxiliarCtas 1.3) with its
                              hash
  help [command]              display help for command
```

#### `mnemosyne e-accounting subledger generate` (alias: generar)

```
Usage: mnemosyne e-accounting subledger generate|generar [options]

Build and archive the voucher-folio auxiliary (AuxiliarFolios 1.3) or the
account and sub-account auxiliary (AuxiliarCtas 1.3) with its hash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the XML to this path, or the ZIP the SAT asks for if it ends in .zip (the artifact store keeps its own copy)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <expr>                          period to declare: 2026-02, its name, or the fiscal period id; December carries the year-end vouchers too
  --closing                                not for these files: their schemas have no month 13, and the year-end vouchers go in December (--period 2026-12)
  --request-type <AF|FC|DE|CO>             the request the file answers (TipoSolicitud): AF audit, FC compulsory check, DE refund, CO offset; no default
  --order-number <number>                  audit order number (NumOrden), required with AF and FC: ABC1234567/26
  --procedure-number <number>              filing number (NumTramite), required with DE and CO: DE202600000009
  --kind <folios|accounts>                 which auxiliary: folios (voucher folios) or accounts (account and sub-account); no default
  --dry-run                                build it and show the verdict; archive nothing and write no file
  -y, --yes                                skip the overwrite prompt when -o names an existing file
  -h, --help                               display help for command

This builds the file. It does NOT seal it and does NOT file it.
The XML comes out with no Sello, noCertificado or Certificado.
generate never loads a private key. Sealing is yours, or `seal` under
sellar_con_custodia; uploading
through the Buzón Tributario in the SAT portal is always yours.


Examples:
  # The voucher-folio auxiliary for an audit order, shown before it is archived.
  mnemosyne e-accounting subledger generate --period 2026-07 --kind folios --request-type AF --order-number ABC1234567/26 --dry-run
  # The account and sub-account auxiliary for an offset request, written to disk.
  mnemosyne e-accounting subledger generate --period 2026-07 --kind accounts --request-type CO --procedure-number CO202600000011 -o auxiliar-2026-07.xml --yes
  # December also carries the vouchers of the year-end period: these files have no month 13.
  mnemosyne e-accounting subledger generate --period 2026-12 --kind accounts --request-type AF --order-number ABC1234567/26 --dry-run
```

## `mnemosyne diot`

```
Usage: mnemosyne diot [options] [command]

Mexican DIOT: build the month from paid transactions, check it, and export the
working paper

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Build the month's DIOT from paid transactions,
                              broken down by third party and by rate
  check|verificar [options]   Run the DIOT invariants by name: the paid fact,
                              the rate breakdown, the exempt base, the third
                              party and its operation type
  export|exportar [options]   Emit the DIOT file, byte-stable for diffing: the
                              working paper, or the SAT batch file to upload
  help [command]              display help for command
```

### `mnemosyne diot generate` (alias: generar)

```
Usage: mnemosyne diot generate|generar [options]

Build the month's DIOT from paid transactions, broken down by third party and by
rate

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month to declare (the DIOT is monthly; no month 13)
  -h, --help                               display help for command

This builds and checks the DIOT. It does NOT file it.
The DIOT is captured or uploaded by a person in the SAT portal; this binary never
reaches the portal and never loads an e.firma. `diot export --layout sat` writes
the batch file (SAT layout for fiscal years 2025 onward) for a person to upload.


Examples:
  # The month, with its breakdown by third party and by rate. Writes nothing.
  mnemosyne diot generate --period 2026-07
  # Only the findings that would stop the filing, as JSON for a script.
  mnemosyne diot generate --period 2026-07 --json
```

### `mnemosyne diot check` (alias: verificar)

```
Usage: mnemosyne diot check|verificar [options]

Run the DIOT invariants by name: the paid fact, the rate breakdown, the exempt
base, the third party and its operation type

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --period <YYYY-MM>                       month to check (the DIOT is monthly; no month 13)
  --check [names]                          comma-separated check names; with no value, prints the available ones
  -h, --help                               display help for command

What this does NOT check, and where it is done:
the cross-check the SAT itself runs, the DIOT total against the VAT return of the
same month. The month's IVA is computed by
`mnemosyne filing workpaper generate --form iva --period <YYYY-MM>`: its creditable side
reads the same paid facts this DIOT is built from, and it ties each side to the
month's movement of its account. What IS proven here: the DIOT is built from the two
ledger events that move creditable VAT, so its total is the movement of that account
by construction.


Examples:
  # The invariant the SAT cross-checks by itself: the creditable VAT declared
  # here against what the ledger says was actually paid that month.
  mnemosyne diot check --period 2026-07
  # Exit 4 if anything blocks, so a pipeline can stop on it.
  mnemosyne diot check --period 2026-07 --strict
```

### `mnemosyne diot export` (alias: exportar)

```
Usage: mnemosyne diot export|exportar [options]

Emit the DIOT file, byte-stable for diffing: the working paper, or the SAT batch
file to upload

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the exported file to this path (without it, the file goes to stdout so it can be diffed)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month to export (the DIOT is monthly; no month 13)
  --layout <working-paper|sat>             file layout: working-paper is the per-third-party reconciliation; sat is the authority batch file (default: "working-paper")
  -y, --yes                                skip the overwrite prompt when -o names an existing file
  -h, --help                               display help for command

This builds and checks the DIOT. It does NOT file it.
The DIOT is captured or uploaded by a person in the SAT portal; this binary never
reaches the portal and never loads an e.firma. `diot export --layout sat` writes
the batch file (SAT layout for fiscal years 2025 onward) for a person to upload.


Examples:
  # The working paper, to review before anything is filed.
  mnemosyne diot export --period 2026-07 -o diot-2026-07.txt
  # The batch file to upload in the SAT portal (it is not filed by this command).
  mnemosyne diot export --period 2026-07 --layout sat -o diot-sat-2026-07.txt
```

## `mnemosyne filing` (alias: declaracion)

```
Usage: mnemosyne filing|declaracion [options] [command]

Tax returns of the entity: the working papers behind them, and the record of
those filed

Options:
  -h, --help                   display help for command

Commands:
  workpaper|papel-trabajo      The auditable working paper of the month, line by
                               line
  record|registrar [options]   Record a return already filed: the monthly ones
                               to the SAT (IVA, provisional ISR, withholdings,
                               IEPS, DIOT, electronic accounting), the annual
                               ISR, the IMSS, the INFONAVIT or the payroll tax
                               of a state. It keeps its acuse, what it left
                               payable or in favour, its payment and, for the
                               IVA, the balances it credited
  correct|corregir [options]   Record an amended return («complementaria»)
                               already filed in the SAT portal, linked to the
                               return it replaces; both are kept
  post|contabilizar [options]  Propose the month's IVA determination entry as a
                               draft for review: the IVA charged settled against
                               the IVA creditable, into IVA payable or in favour
  balance|saldo                The balances in favour that the recorded returns
                               left
  list|listar [options]        List the returns recorded for a year, with their
                               acknowledgement and their amendments
  prepare|preparar [options]   Prepare a US employer return line by line from
                               the approved pay runs, kept as the one filing of
                               its quarter or year until it is filed
  help [command]               display help for command
```

### `mnemosyne filing workpaper` (alias: papel-trabajo)

```
Usage: mnemosyne filing workpaper|papel-trabajo [options] [command]

The auditable working paper of the month, line by line

Options:
  -h, --help                  display help for command

Commands:
  generate|generar [options]  Generate the month workpaper: IVA and provisional
                              ISR, cents and pesos, with the entries behind each
                              line
  help [command]              display help for command
```

#### `mnemosyne filing workpaper generate` (alias: generar)

```
Usage: mnemosyne filing workpaper generate|generar [options]

Generate the month workpaper: IVA and provisional ISR, cents and pesos, with the
entries behind each line

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month to settle (the filing is monthly)
  --form <iva|isr|all>                     which settlement to include (default: "all")
  --ptu-paid <amount>                      PTU paid in the year (ISR), captured by a person; required from the May payment, 0 if none was paid
  --prior-provisional <amount>             provisional ISR payments already made this year (ISR) instead of the ones the returns recorded with `filing record --form isr` give; needs --prior-provisional-reason
  --prior-provisional-reason <text>        why the provisional payments already made are overridden, shown on their line
  --prior-balance <amount>                 prior balance in favour (IVA) instead of the one the returns recorded with `filing record` give; needs --prior-balance-reason
  --prior-balance-reason <text>            why the prior balance is overridden, shown on its line
  --withheld-vat-remitted <YYYY-MM:acuse>  IVA withheld to vendors in the month before, which this return credits (IVA), when filing record holds no withholdings return for it: that month and the acuse of the return that remitted it
  -h, --help                               display help for command

This computes the paper. It does NOT file anything: a person reviews it and declares in the SAT portal.

Examples:
  The month IVA and ISR with their two columns and the entries behind each line, in a year that paid no PTU:
    mnemosyne filing workpaper generate --period 2026-05 --ptu-paid 0
  Only the IVA, the whole paper (with the entries) as JSON to a file:
    mnemosyne filing workpaper generate --period 2026-05 --form iva --json -o papel-2026-05.json
  The ISR with the PTU paid in the year; the payments already made come from the returns recorded with `filing record --form isr`:
    mnemosyne filing workpaper generate --period 2026-05 --form isr --ptu-paid 24000
  The ISR with the payments already made a person gives instead:
    mnemosyne filing workpaper generate --period 2026-05 --form isr --ptu-paid 24000 --prior-provisional 15000.40 --prior-provisional-reason "payments filed before the system"
  The IVA with a prior balance a person gives instead of the one the filed returns give:
    mnemosyne filing workpaper generate --period 2026-05 --form iva --prior-balance 3000 --prior-balance-reason "return filed before the system"
  The IVA of May crediting what was withheld to vendors in April, remitted with the return of that acuse:
    mnemosyne filing workpaper generate --period 2026-05 --form iva --withheld-vat-remitted 2026-04:100200300
```

### `mnemosyne filing record` (alias: registrar)

```
Usage: mnemosyne filing record|registrar [options]

Record a return already filed: the monthly ones to the SAT (IVA, provisional
ISR, withholdings, IEPS, DIOT, electronic accounting), the annual ISR, the IMSS,
the INFONAVIT or the payroll tax of a state. It keeps its acuse, what it left
payable or in favour, its payment and, for the IVA, the balances it credited

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --form <form>                            which return it is: iva | isr | withholdings | ieps | diot | e-accounting | isr-annual | imss | rcv | infonavit | isn (iva the monthly IVA, isr the provisional ISR, withholdings the ISR and IVA withheld and remitted, ieps the monthly IEPS, diot the information on suppliers, e-accounting the trial balance sent, isr-annual the annual ISR, imss the monthly fees of the IMSS, rcv its retirement, severance and old-age fees, infonavit the housing contribution, isn the payroll tax of a state)
  --period <period>                        what the return covers: a month 2026-08; two months 2026-B4 (rcv, infonavit, or isn where its state says so); a quarter 2026-Q3 (isn only); the year FY2026 (isr-annual)
  --state <key>                            isn only, and required there: the state the payroll tax was paid to, by its key in the SAT catalogue (JAL, CMX, NLE)
  --filed-on <date>                        day the return was filed (YYYY-MM-DD), after its period ends
  --acuse <number>                         operation number of the acknowledgement («acuse»), or the folio of the payment to the IMSS or to the state: how the record names this return
  --same-submission                        this return was declared in the same submission as another one already recorded, under the same operation number; without it, a number another return holds is refused
  --capture-line <line>                    payment reference the SAT gave with the filing (the capture line), when the return has something to pay
  --payable <amount>                       amount payable the return left, up to two decimals (use 0 for a return at zero)
  --in-favor <amount>                      balance in favour the return left, up to two decimals; never together with --payable
  --withheld-vat <amount>                  withholdings only, and required there: how much of --payable is IVA withheld to vendors (LIVA art. 1o.-A), 0 when none; the rest is ISR
  --paid <amount>                          what was paid with the capture line; goes with --paid-on
  --paid-on <date>                         day it was paid (YYYY-MM-DD), the day of the filing or later; goes with --paid
  --credit <acuse:amount>                  an earlier balance in favour this IVA return credited (LIVA art. 6), as the acuse of the return that left it and the amount; repeat it for each
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

This records a return a person already filed. It sends nothing to the SAT, and a recorded return is never edited: each filed return is a new row.
An amended return («complementaria») is recorded with `mnemosyne filing correct`.

Examples:
  See the row the July return would leave, with its balance in favour, writing nothing:
    mnemosyne filing record --form iva --period 2026-07 --filed-on 2026-08-14 --acuse OP-0701 --in-favor 5000.00 --dry-run
  August: 8,000.00 of IVA less 3,000.00 credited from July, 5,000.00 payable and paid the next day:
    mnemosyne filing record --form iva --period 2026-08 --filed-on 2026-09-15 --acuse OP-0801 --capture-line LC-0801 --payable 5000.00 --paid 5000.00 --paid-on 2026-09-16 --credit OP-0701:3000.00 --json
  January's provisional ISR, 12,000.00 payable and paid that day; the workpaper of February takes it as a payment already made (LISR art. 14 fr. III):
    mnemosyne filing record --form isr --period 2026-01 --filed-on 2026-02-17 --acuse OP-ISR-0101 --capture-line LC-ISR-0101 --payable 12000.00 --paid 12000.00 --paid-on 2026-02-17
  March's withholdings, 2,067.00 remitted that day: 1,067.00 of IVA withheld to vendors and 1,000.00 of ISR:
    mnemosyne filing record --form withholdings --period 2026-03 --filed-on 2026-04-17 --acuse OP-RET-0301 --capture-line LC-RET-0301 --payable 2067.00 --withheld-vat 1067.00 --paid 2067.00 --paid-on 2026-04-17
  The INFONAVIT of July and August, and Jalisco's payroll tax of August, each with its own period:
    mnemosyne filing record --form infonavit --period 2026-B4 --filed-on 2026-09-17 --acuse SUA-0901 --payable 9800.00 --paid 9800.00 --paid-on 2026-09-17
    mnemosyne filing record --form isn --state JAL --period 2026-08 --filed-on 2026-09-11 --acuse JAL-0801 --payable 3000.00 --paid 3000.00 --paid-on 2026-09-11
```

### `mnemosyne filing correct` (alias: corregir)

```
Usage: mnemosyne filing correct|corregir [options]

Record an amended return («complementaria») already filed in the SAT portal,
linked to the return it replaces; both are kept

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --form <form>                            which return it is: iva | isr | withholdings | ieps | diot | e-accounting | isr-annual | imss | rcv | infonavit | isn (iva the monthly IVA, isr the provisional ISR, withholdings the ISR and IVA withheld and remitted, ieps the monthly IEPS, diot the information on suppliers, e-accounting the trial balance sent, isr-annual the annual ISR, imss the monthly fees of the IMSS, rcv its retirement, severance and old-age fees, infonavit the housing contribution, isn the payroll tax of a state)
  --period <period>                        what the return covers: a month 2026-08; two months 2026-B4 (rcv, infonavit, or isn where its state says so); a quarter 2026-Q3 (isn only); the year FY2026 (isr-annual)
  --state <key>                            isn only, and required there: the state the payroll tax was paid to, by its key in the SAT catalogue (JAL, CMX, NLE)
  --replaces <acuse>                       acuse of the return in force this one replaces: the last one filed for that period
  --without-effect                         this complementary return leaves the obligation without effect, because its period or its tax was wrong (RMF 2.8.3.3 fr. II): it states no figure; isr-annual, iva, isr, withholdings and ieps only
  --filed-on <date>                        day the return was filed (YYYY-MM-DD), after its period ends
  --acuse <number>                         operation number of the acknowledgement («acuse»), or the folio of the payment to the IMSS or to the state: how the record names this return
  --same-submission                        this return was declared in the same submission as another one already recorded, under the same operation number; without it, a number another return holds is refused
  --capture-line <line>                    payment reference the SAT gave with the filing (the capture line), when the return has something to pay
  --payable <amount>                       amount payable the return left, up to two decimals (use 0 for a return at zero)
  --in-favor <amount>                      balance in favour the return left, up to two decimals; never together with --payable
  --withheld-vat <amount>                  withholdings only, and required there: how much of --payable is IVA withheld to vendors (LIVA art. 1o.-A), 0 when none; the rest is ISR
  --paid <amount>                          what was paid with the capture line; goes with --paid-on
  --paid-on <date>                         day it was paid (YYYY-MM-DD), the day of the filing or later; goes with --paid
  --credit <acuse:amount>                  an earlier balance in favour this IVA return credited (LIVA art. 6), as the acuse of the return that left it and the amount; repeat it for each
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

This records an amended return a person already filed (CFF art. 32). It sends nothing to the SAT.
The return it replaces stays in the record. From now on the month is read from the amended one, and later working papers take its balance in favour from it.
An amended return states every figure again: repeat each --credit of the return it replaces, or this one credits nothing. A credit left out or lowered is recorded as given, with a warning naming it. --paid is what was paid with this return's own capture line.
It is refused when it leaves less in favour than later months already credited: amend those returns first.
With --without-effect the period is left with no return in force: its balance in favour is gone, the balances it credited are free again, and what was paid with it is a payment of something not owed, to ask back or offset (CFF arts. 22 and 23). To file that obligation again, run this command naming the return that left it without effect.

Examples:
  See the row an amended July return would leave, with 4,200.00 in favour where 5,000.00 were declared, writing nothing:
    mnemosyne filing correct --form iva --period 2026-07 --replaces OP-0701 --filed-on 2026-09-10 --acuse OP-0702 --in-favor 4200.00 --dry-run
  Amend August: 8,500.00 of IVA less the same 3,000.00 credited from July, 5,500.00 payable, and the 500.00 of difference paid that day:
    mnemosyne filing correct --form iva --period 2026-08 --replaces OP-0801 --filed-on 2026-10-02 --acuse OP-0802 --capture-line LC-0802 --payable 5500.00 --paid 500.00 --paid-on 2026-10-02 --credit OP-0701:3000.00 --json
  The IVA filed for July was August's: leave July without effect, after a rehearsal:
    mnemosyne filing correct --form iva --period 2026-07 --replaces OP-0701 --without-effect --filed-on 2026-09-10 --acuse OP-0703 --dry-run
```

### `mnemosyne filing post` (alias: contabilizar)

```
Usage: mnemosyne filing post|contabilizar [options]

Propose the month's IVA determination entry as a draft for review: the IVA
charged settled against the IVA creditable, into IVA payable or in favour

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --form <form>                            which determination: iva (iva the monthly IVA)
  --period <YYYY-MM>                       month the determination covers
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

This reads the month's IVA workpaper and writes one draft for `mnemosyne review`; it posts nothing, and a person approves it.
Each line of the paper's settlement goes to its role at the cent: the IVA charged out of iva_trasladado, the IVA credited out of iva_acreditable, the IVA customers withheld out of iva_retenido_a_favor, the earlier balance credited out of iva_a_favor, and the result into iva_por_pagar or iva_a_favor.
The panel key tax_settlement_entry_date dates it: the last day of the month (month_end, the default) or the day its return was filed (filing_date). The IVA workpaper leaves the posted entry out of its tie-outs.
It is refused while the paper has a blocking finding, while a draft of the month awaits review, and when one is posted and not reversed.

Examples:
  See the entry March's determination would propose, writing nothing:
    mnemosyne filing post --form iva --period 2026-03 --dry-run
  Propose it for review:
    mnemosyne filing post --form iva --period 2026-03 --json
```

### `mnemosyne filing balance` (alias: saldo)

```
Usage: mnemosyne filing balance|saldo [options] [command]

The balances in favour that the recorded returns left

Options:
  -h, --help                  display help for command

Commands:
  record|registrar [options]  Record that a balance in favour was asked back or
                              offset, so that nothing proposes it again
  help [command]              display help for command
```

#### `mnemosyne filing balance record` (alias: registrar)

```
Usage: mnemosyne filing balance record|registrar [options]

Record that a balance in favour was asked back or offset, so that nothing
proposes it again

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --form <form>                            tax of the balance: iva | isr | ieps
  --kind <kind>                            what was done with it: refund | compensation
  --acuse <number>                         operation number of the return in force that left the balance
  --used-on <date>                         day the refund was requested or the offset was filed (YYYY-MM-DD)
  --reference <number>                     folio of the refund request, or operation number of the return that states the offset
  --amount <amount>                        amount offset, without its update by inflation; a refund takes none, because it is of everything left
  --offset-period <YYYY-MM>                month whose tax the offset paid; only with --kind compensation
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  mnemosyne filing balance record --form iva --kind refund --acuse OP-0701 --used-on 2026-09-20 --reference DEV-001
  mnemosyne filing balance record --form ieps --kind compensation --acuse OP-0502 --used-on 2026-07-17 --reference OP-0602 --amount 350.00 --offset-period 2026-06

What each tax allows:
  iva   only a refund, of the whole balance and only if no part of it was credited (LIVA art. 6). To credit it in a later month, use --credit in `filing record`.
  isr   only an offset against the same tax (CFF art. 23); the refund is asked after the annual return (CFF art. 22).
  ieps  an offset in a later month (LIEPS art. 5); a refund only for the exporters that article names.

The record cannot be edited or deleted. Nothing is sent to the SAT and nothing is posted to the ledger.
```

### `mnemosyne filing list` (alias: listar)

```
Usage: mnemosyne filing list|listar [options]

List the returns recorded for a year, with their acknowledgement and their
amendments

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <YYYY>                            year of the periods the returns cover, for example 2027
  --form <form>                            only this return: iva | isr | withholdings | ieps | diot | e-accounting | isr-annual | imss | rcv | infonavit | isn
  -s, --status <status>                    only the returns in this state: filed | amended | no_effect (filed is the one in force, amended the one a later return replaced, no_effect the last one of a period it left without effect)
  --all-entities                           every client you were granted, instead of one entity
  -h, --help                               display help for command

Examples:
  mnemosyne filing list --year 2027
  mnemosyne filing list --year 2027 --form iva --all-entities --status filed

It lists what a person recorded with `filing record` and `filing correct`: nothing is asked of the SAT. Each row says its period: a month, two (2027-B1), a quarter (2027-Q1) or the year (FY2027). A period with no record is not a row; `obligation list` says what is missing or late among the monthly returns to the SAT.
```

### `mnemosyne filing prepare` (alias: preparar)

```
Usage: mnemosyne filing prepare|preparar [options]

Prepare a US employer return line by line from the approved pay runs, kept as
the one filing of its quarter or year until it is filed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --form <form>                            which return: 941 | 940 (941 the employer's quarterly federal return, 940 the annual FUTA return)
  --quarter <YYYY-QN>                      quarter the Form 941 covers, as YYYY-QN (for example 2026-Q3)
  --year <YYYY>                            calendar year the Form 940 covers, as YYYY (for example 2026)
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Lines 1 to 15 of Form 941 come from what the approved and paid pay runs of the quarter withheld, with the rates of the law in force on the quarter's last day. Line 13 adds the deposits recorded for the quarter.
Line 16 checks box 1 when line 12, or line 12 of the prior quarter's 941 recorded here as filed, is under $2,500 and no next-day deposit was due in the quarter; otherwise box 2, a monthly depositor, with rows 16 for each month (YYYY-MM) and the quarter, or box 3, a semiweekly depositor, with Schedule B: rows B for each day wages were paid and the quarter. The depositor is the panel's us_federal_deposit_schedule, semiweekly after a next-day deposit. The total is line 12.
Asking again refreshes the same filing. A 941 already filed is never rewritten: correcting it is a Form 941-X, which is not prepared here.
Lines 3 to 8 of Form 940 count the payments of the approved and paid pay runs of the calendar year, what of them is exempt from FUTA, and only the first $7,000 of each worker's wages; lines 12 to 17 follow, and line 13 adds the FUTA deposits recorded for the year. Part 1, line 11 and Schedule A follow the state each paycheck bore state unemployment tax in and the year's official credit reduction rates; lines 9 and 10 are not prepared yet. A 940 already filed is never rewritten.
Nothing is sent to the IRS.

Examples:
  Prepare the 941 of the third quarter of 2026:
    mnemosyne filing prepare --form 941 --quarter 2026-Q3
  The same, with every line and finding as JSON:
    mnemosyne filing prepare --form 941 --quarter 2026-Q3 --json
  Prepare the 940 of 2026:
    mnemosyne filing prepare --form 940 --year 2026
```

## `mnemosyne obligation` (alias: obligacion)

```
Usage: mnemosyne obligation|obligacion [options] [command]

The entity's obligations with the tax authority: what is due, and what was filed

Options:
  -h, --help             display help for command

Commands:
  list|listar [options]  List the monthly returns to the SAT for one month:
                         which apply, when each is due, the acknowledgement that
                         satisfies it, and whether it was filed in time, paid,
                         and for what the books say
  help [command]         display help for command
```

### `mnemosyne obligation list` (alias: listar)

```
Usage: mnemosyne obligation list|listar [options]

List the monthly returns to the SAT for one month: which apply, when each is
due, the acknowledgement that satisfies it, and whether it was filed in time,
paid, and for what the books say

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month of the returns, for example 2026-03
  -s, --status <status>                    show only the returns in this state: pending | due | filed | waived
  --ptu-paid <amount>                      PTU paid in the year (ISR), captured by a person; required from the May payment, 0 if none was paid
  --check                                  exit with 4 when a return is missing past its due day or does not match
  -h, --help                               display help for command

Examples:
  What March asks for, and how it was filed:
    mnemosyne obligation list --period 2026-03
  In a script, fail when something is missing or does not match:
    mnemosyne obligation list --period 2026-03 --check --json
  From May the ISR paper asks for the PTU paid in the year (0 if none):
    mnemosyne obligation list --period 2026-06 --ptu-paid 0

It reads the returns a person recorded with `filing record`. It files nothing and asks the SAT nothing.
```

## `mnemosyne portfolio` (alias: cartera)

```
Usage: mnemosyne portfolio|cartera [options]

List the clients you were granted: the current period of each, its ended periods
still open, and the drafts and questions that wait for a person

Options:
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --attention                              show only the clients that need work
  --check                                  exit with 4 when a client needs work
  -h, --help                               display help for command

A client needs work when it has an ended period still open (mnemosyne close), a draft (mnemosyne review) or a question (mnemosyne questions). An archived client is listed and does not need work until it is restored.
It does not look at whether an e.firma is about to expire, a reconciliation waits for approval or a return is due: for the returns of one client, mnemosyne obligation list.
```

## `mnemosyne w2`

```
Usage: mnemosyne w2 [options] [command]

The W-2 of each US worker: the annual wage and tax statement, prepared here and
filed by a person

Options:
  -h, --help                     display help for command

Commands:
  prepare|preparar [options]     Prepare one worker's W-2 of a year box by box
                                 from the approved pay runs, kept as the one W-2
                                 of that worker and year until it is filed
  reconcile|conciliar [options]  Reconcile the W-3 of a year, the total of its
                                 W-2s, against the four Forms 941 prepared for
                                 that year, line by line; read only
  help [command]                 display help for command
```

### `mnemosyne w2 prepare` (alias: preparar)

```
Usage: mnemosyne w2 prepare|preparar [options]

Prepare one worker's W-2 of a year box by box from the approved pay runs, kept
as the one W-2 of that worker and year until it is filed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --employee <employee>                    the worker: their id or the employee number on the payslip
  --year <YYYY>                            calendar year the W-2 covers, as YYYY (for example 2026)
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Boxes 1 to 6 come from the approved and paid US pay runs of the year, box 3 capped at the year's Social Security wage base. Box 12 takes code D for 401(k) deferrals, W for the HSA contributions of the employer and of the employee before tax, AA for Roth 401(k) contributions and DD for the whole cost of health coverage, the employer's share and the employee's. Box 13 checks statutory employee from the worker's record and retirement plan when a 401(k) contribution was made in the year. Boxes 15 to 17 appear only for a work state that taxes wages, and 18 to 20 only when local tax was withheld.
Box a prints the SSN masked, as XXX-XX and its last four digits, in --json too. Asking again refreshes the same W-2. A W-2 already filed is never rewritten: correcting it is a Form W-2c, which is not prepared here. Nothing is sent to the SSA.

Examples:
  Prepare the 2026 W-2 of the worker numbered E-0042:
    mnemosyne w2 prepare --employee E-0042 --year 2026
  The same, with every box as JSON:
    mnemosyne w2 prepare --employee E-0042 --year 2026 --json
```

### `mnemosyne w2 reconcile` (alias: conciliar)

```
Usage: mnemosyne w2 reconcile|conciliar [options]

Reconcile the W-3 of a year, the total of its W-2s, against the four Forms 941
prepared for that year, line by line; read only

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <YYYY>                            calendar year to reconcile, as YYYY (for example 2026)
  -h, --help                               display help for command

Each line puts a W-3 box beside the four Forms 941 of the year and prints the difference: box 1 against line 2, box 2 against line 3, box 3 against 5a, box 5 against 5c, box 7 against 5b, and boxes 4 and 6 together against the employee share of 5a to 5d plus line 7. The Forms 941 are the ones prepared with `filing prepare --form 941`; a quarter with none is named. The W-3 is refused, naming the worker, while a worker paid by an approved run of the year has no W-2. It exits 4 when any line does not agree or a quarter is missing. Nothing is written.

Examples:
  Reconcile the 2026 W-3 with the four Forms 941 of 2026:
    mnemosyne w2 reconcile --year 2026
  The same, as JSON:
    mnemosyne w2 reconcile --year 2026 --json
```

## `mnemosyne annual` (alias: anual)

```
Usage: mnemosyne annual|anual [options] [command]

The year of the entity: the figures read off its filed annual return, and its
income tax and its counted inventory proposed at close

Options:
  -h, --help            display help for command

Commands:
  figure|cifra          Figures of a filed annual return that the provisional
                        payments need
  income-tax|isr        The income tax of the year (LISR art. 9, NIF D-4)
  inventory|inventario  The inventory of the year, for an entity that does not
                        keep it by item (NIF C-4)
  help [command]        display help for command
```

### `mnemosyne annual figure` (alias: cifra)

```
Usage: mnemosyne annual figure|cifra [options] [command]

Figures of a filed annual return that the provisional payments need

Options:
  -h, --help                  display help for command

Commands:
  record|registrar [options]  Record a figure of a filed annual return, with
                              that return as its source and who captured it
  help [command]              display help for command
```

#### `mnemosyne annual figure record` (alias: registrar)

```
Usage: mnemosyne annual figure record|registrar [options]

Record a figure of a filed annual return, with that return as its source and who
captured it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --kind <kind>                            which figure it is: profit_coefficient | pending_tax_losses | accumulable_income | authorized_deductions | no_profit_coefficient
  --value <figure>                         the figure as the return states it: zero or more, up to four decimals; a profit coefficient is more than zero (none with no_profit_coefficient)
  --year <yyyy>                            fiscal year of the annual return
  --filed-on <date>                        day the return, or its amendment, was filed (YYYY-MM-DD)
  --source <text>                          how you identify that return: its operation number
  --updated-through <yyyy-mm>              pending tax losses only: the INPC month they are already updated through (YYYY-MM, LISR art. 57)
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

This records what a filed return states. It files nothing, and the latest capture of a return is the one in force.
A return that gave no coefficient (a tax loss) is captured with --kind no_profit_coefficient and no --value, never as a coefficient of zero: only then does the paper use an older coefficient, within five years (LISR art. 14 fr. I).

Examples:
  See the row the profit coefficient of the 2025 return would leave, writing nothing:
    mnemosyne annual figure record --kind profit_coefficient --value 0.0875 --year 2025 --filed-on 2026-03-20 --source "operation 000111" --dry-run
  Its amendment, filed later: a new capture that takes over, and the earlier one stays:
    mnemosyne annual figure record --kind profit_coefficient --value 0.0900 --year 2025 --filed-on 2026-05-02 --source "operation 000222" --json
  The pending tax losses of that return, updated through December 2025; zero is captured too:
    mnemosyne annual figure record --kind pending_tax_losses --value 30000.00 --updated-through 2025-12 --year 2025 --filed-on 2026-03-20 --source "operation 000111"
  The accumulable income and the authorized deductions of the 2026 return, which the 2027 payments of a company above 50 million pesos need (LISR art. 78-D, decree of DOF 13-11-2026):
    mnemosyne annual figure record --kind accumulable_income --value 60000000.00 --year 2026 --filed-on 2027-02-10 --source "operation 000333"
    mnemosyne annual figure record --kind authorized_deductions --value 57000000.00 --year 2026 --filed-on 2027-02-10 --source "operation 000333"
  The 2026 return gave no coefficient, so the 2027 payments use the 2025 one:
    mnemosyne annual figure record --kind no_profit_coefficient --year 2026 --filed-on 2027-02-10 --source "operation 000333"
```

### `mnemosyne annual income-tax` (alias: isr)

```
Usage: mnemosyne annual income-tax|isr [options] [command]

The income tax of the year (LISR art. 9, NIF D-4)

Options:
  -h, --help                  display help for command

Commands:
  close|cerrar [options]      Propose the current income tax of the year as a
                              draft for review, from the fiscal result with its
                              source
  record|registrar [options]  Record one item that reconciles the accounting
                              result with the taxable income of the year, with
                              its source
  show|ver [options]          Show the annual ISR workpaper: from the accounting
                              result to the resultado fiscal, the tax and the
                              PTU base
  help [command]              display help for command
```

#### `mnemosyne annual income-tax close` (alias: cerrar)

```
Usage: mnemosyne annual income-tax close|cerrar [options]

Propose the current income tax of the year as a draft for review, from the
fiscal result with its source

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose income tax is proposed (YYYY)
  --taxable-result <amount>                resultado fiscal of the year (LISR art. 9); zero when the year ends in a tax loss
  --provisional-payments <amount>          provisional payments of the year already made, zero if none
  --source <text>                          where the figures were read: the annual computation or return they come from
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The current tax is the fiscal result at the rate in force on 31 December (LISR art. 9). The draft books it less what the year already charged to the income tax expense, against the tax payable.
Nothing is posted: a person approves the draft in `mnemosyne review`, and its entry lands in the year-end adjustment period (13).
The deferred tax of the temporary differences (NIF D-4) is not proposed yet.

Examples:
  See the income tax of 2026 without writing anything:
    mnemosyne annual income-tax close --year 2026 --taxable-result 710000 --provisional-payments 150000 --source "annual computation 2026" --dry-run
```

#### `mnemosyne annual income-tax record` (alias: registrar)

```
Usage: mnemosyne annual income-tax record|registrar [options]

Record one item that reconciles the accounting result with the taxable income of
the year, with its source

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose workpaper the item belongs to (YYYY)
  --kind <kind>                            the item: inflation_adjustment_accumulable | advances_collected | advances_accumulated_before | non_accumulable_income | non_deductible_expenses | non_deductible_exempt_pay | book_depreciation | tax_depreciation | inflation_adjustment_deductible | book_cost_of_sales | tax_cost_of_sales | credit_loss_allowance | bad_debt_deduction | ptu_paid
  --amount <amount>                        the amount, zero or more: the kind already says whether it adds or takes off
  --source <text>                          where the item was read: the schedule, listing or report it comes from
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Each kind moves one figure in one direction: income ones add to or take off the accumulable income, deduction ones add to or take off the authorized deductions, and ptu_paid is the PTU paid in the year (LISR art. 9 fr. I).
Nothing is overwritten: the last capture of a kind is the one in force, and the earlier ones stay. Capture 0 to say an item is zero.
The pending tax losses are not an item: they are the ones `mnemosyne annual figure record --kind pending_tax_losses` keeps for the previous year's return.

Examples:
  The non-deductible expenses of 2026, without writing anything:
    mnemosyne annual income-tax record --year 2026 --kind non_deductible_expenses --amount 60000 --source "non-deductibles listing 2026" --dry-run
  The tax deduction of investments that replaces the book depreciation:
    mnemosyne annual income-tax record --year 2026 --kind book_depreciation --amount 120000 --source "asset book diff 2026-12-31"
    mnemosyne annual income-tax record --year 2026 --kind tax_depreciation --amount 150000 --source "investment deduction schedule 2026"
```

#### `mnemosyne annual income-tax show` (alias: ver)

```
Usage: mnemosyne annual income-tax show|ver [options]

Show the annual ISR workpaper: from the accounting result to the resultado
fiscal, the tax and the PTU base

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year of the workpaper (YYYY)
  -h, --help                               display help for command

The accounting result is the year's revenue less its expenses as the ledger holds them, closing entries left out. The captured items take it to the accumulable income and the authorized deductions; less the PTU paid it is the utilidad fiscal, and less the pending losses updated to June the resultado fiscal, at the rate in force on 31 December (LISR art. 9).
The PTU base takes off neither the PTU paid nor the losses, and takes off the non-deductible exempt pay (LISR art. 9, last two paragraphs). An item not captured counts as zero, and the paper says so.
It writes nothing.

Examples:
  The workpaper of 2026:
    mnemosyne annual income-tax show --year 2026
```

### `mnemosyne annual inventory` (alias: inventario)

```
Usage: mnemosyne annual inventory|inventario [options] [command]

The inventory of the year, for an entity that does not keep it by item (NIF C-4)

Options:
  -h, --help              display help for command

Commands:
  close|cerrar [options]  Propose the year-end adjustment to the counted
                          inventory as a draft for review, from the count with
                          its source
  help [command]          display help for command
```

#### `mnemosyne annual inventory close` (alias: cerrar)

```
Usage: mnemosyne annual inventory close|cerrar [options]

Propose the year-end adjustment to the counted inventory as a draft for review,
from the count with its source

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose closing inventory was counted (YYYY)
  --counted <amount>                       the inventory counted at year end, at cost, in the books' currency; zero if nothing was left
  --source <text>                          where the figure was read: the count sheet and its valuation
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The draft takes the inventory account (role inventario, 1140) to the count against cost of sales (role costo_ventas, 5100): below the books it is cost, above them it is inventory, and equal to them there is no draft.
Nothing is posted: a person approves the draft in `mnemosyne review`, and its entry lands in the year-end adjustment period (13). The approval is refused if the inventory account changed after the draft.
The panel key inventory_period_end_method turns it off (no_adjustment). An entity whose items have movements is refused: it counts each item with `inventory count record`.

Examples:
  See the adjustment of 2026 without writing anything:
    mnemosyne annual inventory close --year 2026 --counted 120000 --source "count sheet of 31 December 2026" --dry-run
```

## `mnemosyne ptu`

```
Usage: mnemosyne ptu [options] [command]

The workers' share in profits (PTU, LFT art. 117-131)

Options:
  -h, --help                        display help for command

Commands:
  close|cerrar [options]            Propose the PTU of the year as a draft entry
                                    in period 13, from the three figures of LISR
                                    art. 9 with their source
  allocate|prorratear [options]     Split the PTU of the year among the workers
                                    by days and wages, with the caps of LFT art.
                                    127; writes nothing
  run|ejecutar [options] <pay-run>  Calculate a bonus pay run that pays each
                                    worker their PTU of the year, as `ptu
                                    allocate` splits it
  void|anular [options] <pay-run>   Void an unpaid PTU run: its entries are
                                    reversed and the PTU provision comes back
  accrue|devengar [options]         Draft one month of the PTU: 1/12 of the
                                    firm's estimate of the year's PTU, when the
                                    panel key provision_ptu_mensual is si
  help [command]                    display help for command
```

### `mnemosyne ptu close` (alias: cerrar)

```
Usage: mnemosyne ptu close|cerrar [options]

Propose the PTU of the year as a draft entry in period 13, from the three
figures of LISR art. 9 with their source

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose PTU is proposed (YYYY)
  --accumulable-income <amount>            ingresos acumulables of the year, inflation adjustment included (LISR art. 9)
  --authorized-deductions <amount>         deducciones autorizadas of the year, already net of the non-deductible exempt pay
  --non-deductible-exempt-pay <amount>     the non-deductible part of exempt pay (LISR art. 28 fr. XXX), which the PTU base takes off
  --source <text>                          where the three figures were read: the annual computation or return they come from
  --capped-amount <amount>                 the PTU of the year after the per-worker caps of LFT art. 127 fr. VIII, to the cent; the draft books it instead of the gross PTU
  --cap-source <text>                      where the capped figure was read: the PTU distribution sheet it comes from
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The base is accumulable income less authorized deductions less the non-deductible exempt pay; neither the PTU paid nor the pending losses are subtracted (LISR art. 9).
The draft books the PTU less what the year already credited to the PTU provision, and posts nothing: review it and run `mnemosyne entry post`.
A monthly accrual of `mnemosyne ptu accrue` counts once posted, a reversed one does not, and the close refuses while one of the year is still unposted.
The PTU is gross of the per-worker caps of LFT art. 127 fr. VIII unless --capped-amount gives the figure after them, with its source in --cap-source; the panel key ptu_provision_cap can require it.

Examples:
  See the PTU of 2026 without writing anything:
    mnemosyne ptu close --year 2026 --accumulable-income 5000000 --authorized-deductions 3800000 --non-deductible-exempt-pay 94000 --source "annual computation 2026" --dry-run
  Draft it with the figure capped by the distribution:
    mnemosyne ptu close --year 2026 --accumulable-income 5000000 --authorized-deductions 3800000 --non-deductible-exempt-pay 94000 --source "annual computation 2026" --capped-amount 80000.00 --cap-source "PTU distribution sheet 2026"
```

### `mnemosyne ptu allocate` (alias: prorratear)

```
Usage: mnemosyne ptu allocate|prorratear [options]

Split the PTU of the year among the workers by days and wages, with the caps of
LFT art. 127; writes nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose PTU is split (YYYY); its `ptu close` entry gives the PTU
  --excluded <numbers>                     employee numbers, comma-separated, who take no share: directors, administrators and general managers (LFT art. 127 fr. I) and domestic workers (fr. VI)
  --eventual <numbers>                     employee numbers, comma-separated, of eventual workers: they take part only with sixty days in the year (LFT art. 127 fr. VII)
  --confidence <numbers>                   employee numbers, comma-separated, of confidence workers: their wages count up to the best-paid ordinary worker's plus 20 % (LFT art. 127 fr. II)
  --position-average <number=amount,...>   employee=amount pairs, comma-separated, for workers with less than three years of service: the average PTU of the last three years of the position each one holds, which their cap also counts (LFT art. 127 fr. VIII); 0 when nobody in that position was paid PTU
  -h, --help                               display help for command

Half of the PTU goes by the days each worker was paid salary in the year, half by the salary earned (LFT arts. 123 and 124: overtime, bonuses and premiums are not salary here).
Each share is capped at 90 days of the worker's daily wage or the average PTU received in the last three years, whichever favours the worker (art. 127 fr. VIII); with less than three years of service, the average of their position counts too: the sheet names who lacks it, and --position-average gives it. What the caps take off is shown as undistributed, not shared out again.
The last row is the sheet: the PTU, what is distributed and what is left. Give the distributed total to `ptu close --capped-amount`.

Examples:
  The split of 2026, with the general manager out and two eventual workers:
    mnemosyne ptu allocate --year 2026 --excluded E001 --eventual E014,E015
```

### `mnemosyne ptu run` (alias: ejecutar)

```
Usage: mnemosyne ptu run|ejecutar [options] <pay-run>

Calculate a bonus pay run that pays each worker their PTU of the year, as `ptu
allocate` splits it

Arguments:
  pay-run                                  id of the unapproved run of type bonus that pays the PTU (`mnemosyne pay-run create --type bonus`)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            fiscal year whose PTU is paid (YYYY); the run is paid after it ends
  --excluded <numbers>                     employee numbers, comma-separated, who take no share: directors, administrators and general managers (LFT art. 127 fr. I) and domestic workers (fr. VI)
  --eventual <numbers>                     employee numbers, comma-separated, of eventual workers: they take part only with sixty days in the year (LFT art. 127 fr. VII)
  --confidence <numbers>                   employee numbers, comma-separated, of confidence workers: their wages count up to the best-paid ordinary worker's plus 20 % (LFT art. 127 fr. II)
  --position-average <number=amount,...>   employee=amount pairs, comma-separated, for workers with less than three years of service: the average PTU of the last three years of the position each one holds, which their cap also counts (LFT art. 127 fr. VIII); 0 when nobody in that position was paid PTU
  --unclaimed <numbers>                    employee numbers, comma-separated, who have not collected: their share stays in the PTU provision and a later run pays it
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

No amount is typed: each paycheck is the worker's share on the distribution sheet, former workers included. Name the same workers in --excluded, --eventual and --confidence as in `ptu allocate`.
The first 15 UMA of the PTU are exempt from ISR (LISR art. 93 fr. XIV), and the rest is withheld as the panel key separate_payment_isr says, like the year-end bonus. The PTU is no part of the IMSS wage base (LSS art. 27 fr. IV).
A worker is paid the PTU of a year once. Run it again and it recalculates; approve, post, stamp and pay the run with `pay-run`. Its entry debits the PTU provision, never expense.

Examples:
  The PTU of 2025, with the general manager out and one former worker who has not collected:
    mnemosyne ptu run 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --year 2025 --excluded E001 --unclaimed E014
```

### `mnemosyne ptu void` (alias: anular)

```
Usage: mnemosyne ptu void|anular [options] <pay-run>

Void an unpaid PTU run: its entries are reversed and the PTU provision comes
back

Arguments:
  pay-run                                  id of the run that `ptu run` calculated

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  --reason <text>                          justification recorded in the audit trail (required)
  -h, --help                               display help for command

Reverses the run's entry and its payment entry, removes its pending state payroll tax and leaves the run voided with its reason. The workers can then be paid by another `ptu run`.
Refused when the run is paid, when a paycheck has a live CFDI or is in a deposit file, when its draft waits in `mnemosyne review`, or when its state tax was deposited.

Examples:
  See what it would undo, then do it:
    mnemosyne ptu void 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --dry-run
    mnemosyne ptu void 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --reason "The sheet left a worker out"
```

### `mnemosyne ptu accrue` (alias: devengar)

```
Usage: mnemosyne ptu accrue|devengar [options]

Draft one month of the PTU: 1/12 of the firm's estimate of the year's PTU, when
the panel key provision_ptu_mensual is si

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <yyyy-mm>                       month to accrue (YYYY-MM)
  --estimated-ptu <amount>                 the firm's estimate of the PTU of the whole year, to the cent; the draft books 1/12 of it
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The estimate is the firm's, as the panel key provision_ptu_mensual says: nothing here computes it. With the key at no (its default) the command refuses.
The draft charges the PTU expense (role ptu_gasto) and credits the PTU provision (role provision_ptu), dated the last day of the month, and posts nothing: review it and run `mnemosyne entry post`.
One draft per month: the same estimate again finds it, another is refused until it is voided or reversed. At close, `mnemosyne ptu close` books the PTU of the year less what the posted months provisioned.

Examples:
  See the twelfth of an estimate of 96,000.00 without writing anything:
    mnemosyne ptu accrue --period 2026-03 --estimated-ptu 96000 --dry-run
  Draft it:
    mnemosyne ptu accrue --period 2026-03 --estimated-ptu 96000
```

## `mnemosyne isr`

```
Usage: mnemosyne isr [options] [command]

Income tax of wages (ISR): the annual tax of each worker

Options:
  -h, --help                      display help for command

Commands:
  annual-adjustment|ajuste-anual  The annual ISR the employer computes for each
                                  worker (LISR art. 97)
  help [command]                  display help for command
```

### `mnemosyne isr annual-adjustment` (alias: ajuste-anual)

```
Usage: mnemosyne isr annual-adjustment|ajuste-anual [options] [command]

The annual ISR the employer computes for each worker (LISR art. 97)

Options:
  -h, --help                    display help for command

Commands:
  calculate|calcular [options]  Compute each worker's annual ISR against what
                                was withheld in the year, and who is left out
                                and why; writes nothing
  help [command]                display help for command
```

#### `mnemosyne isr annual-adjustment calculate` (alias: calcular)

```
Usage: mnemosyne isr annual-adjustment calculate|calcular [options]

Compute each worker's annual ISR against what was withheld in the year, and who
is left out and why; writes nothing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            calendar year of the income (YYYY): what was paid from 1 January to 31 December
  --employee <number>                      show only this employee number
  --own-return <numbers>                   employee numbers, comma-separated, who told the employer in writing that they file their own annual return (LISR art. 97 c)
  -h, --help                               display help for command

The figures are those of the approved and paid pay runs paid in the year, plus the opening figures of the worker (`employee opening-ytd add`). The tax is the annual tariff of LISR art. 152 on the taxable income, less the employment subsidy caused and never below zero; `difference` is that tax less the ISR withheld: positive, the worker owes it; negative, it is in their favor.

Excluded, with every reason in `reasons`: who started after 1 January or left before 1 December, who earned over 400,000 (the policy `annual_isr_income_limit_basis` says of which income), who files their own return, who is not a wage earner, who was paid for a separation (its tax has its own rule, LISR art. 95), and who has no whole year here.

It withholds, refunds and files nothing. The difference a worker owes is due in February of the next year; one in their favor is credited against the withholding of December and the next ones.

Examples:
  The sheet of 2026, with two workers who file their own return:
    mnemosyne isr annual-adjustment calculate --year 2026 --own-return E004,E019
  One worker, as JSON:
    mnemosyne isr annual-adjustment calculate --year 2026 --employee E001 --json
```

## `mnemosyne legal-parameter` (alias: parametro-legal)

```
Usage: mnemosyne legal-parameter|parametro-legal [options] [command]

The figures of the law, each with the date it starts to rule and its official
source

Options:
  -h, --help                        display help for command

Commands:
  list|listar [options]             List the figures of the law with their
                                    validity and their source
  import|importar [options] <file>  Load figures of the law from a JSON file,
                                    with the official source they come from
  help [command]                    display help for command
```

### `mnemosyne legal-parameter list` (alias: listar)

```
Usage: mnemosyne legal-parameter list|listar [options]

List the figures of the law with their validity and their source

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --jurisdiction <MX|US>                   only this jurisdiction: MX or US
  --key <key>                              only this key, or a family of keys (income_tax lists every income_tax.*)
  --as-of <date>                           only the figure of each key in force on this day (YYYY-MM-DD)
  -h, --help                               display help for command

A figure rules from its effective_from until the day before the next row of its key; effective_until is empty while no later row replaces it.

Examples:
  The Mexican figures in force today:
    mnemosyne legal-parameter list --jurisdiction MX --as-of 2026-12-01
  The whole history of the Social Security wage base, as JSON:
    mnemosyne legal-parameter list --jurisdiction US --key ss.wage_base --json
```

### `mnemosyne legal-parameter import` (alias: importar)

```
Usage: mnemosyne legal-parameter import|importar [options] <file>

Load figures of the law from a JSON file, with the official source they come
from

Arguments:
  file                                     JSON file: an array of rows with jurisdiction, key, effective_from, value, unit and an optional source_note

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --source <url>                           URL of the official text every row of the file comes from (DOF, SAT, IRS, SSA…); required
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Each row is a new validity: it rules from effective_from until a later row of its key replaces it. value is a string ("0.1600") or null for a repeal.
A row that is already loaded is skipped. A row with another figure on a loaded date, or between two loaded rows of its key, is an overlap: the whole file is refused and nothing is written.
Each row: jurisdiction (MX or US), key, effective_from (YYYY-MM-DD), value, unit (rate, MXN, USD, UMA, days…) and, optionally, source_note with the article and the decree.

Examples:
  Check a file without writing anything:
    mnemosyne legal-parameter import law-2027.json --source https://www.dof.gob.mx/nota_detalle.php?codigo=0000000 --dry-run
  Load it:
    mnemosyne legal-parameter import law-2027.json --source https://www.dof.gob.mx/nota_detalle.php?codigo=0000000
```

## `mnemosyne inpc`

```
Usage: mnemosyne inpc [options] [command]

The INPC series (consumer price index) that updates losses, investments and
balances by inflation, with its base and source

Options:
  -h, --help                 display help for command

Commands:
  import|importar [options]  Load INPC months from a CSV file you supply, with
                             their base and source; a month already loaded is
                             skipped
  list|listar [options]      List the INPC months loaded, with their base,
                             source and publication date
  check|verificar [options]  Find the INPC months missing up to a month; a
                             missing month is a blocking finding
  help [command]             display help for command
```

### `mnemosyne inpc import` (alias: importar)

```
Usage: mnemosyne inpc import|importar [options]

Load INPC months from a CSV file you supply, with their base and source; a month
already loaded is skipped

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --file <path>                            CSV file (comma, semicolon or tab): anio,mes,valor or periodo,valor, with optional columns for the base and the publication date (YYYY-MM-DD); required
  --source <dof|inegi|manual>              where the figures come from: dof (the one that rules for tax purposes), inegi or manual; required
  --base <base>                            the base of the index for the rows with no base column (for example "2018-Jul2=100")
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The file is never fetched: you supply it. Every row needs its base, in a column or by --base: two indexes of different bases are never divided.
A month and base already loaded with the same value is skipped. One loaded with another value is a contradiction: the whole file is refused and nothing is written.

Examples:
  Check a file without writing anything:
    mnemosyne inpc import --file inpc.csv --source dof --base "2018-Jul2=100" --dry-run
  Load it:
    mnemosyne inpc import --file inpc.csv --source dof --base "2018-Jul2=100"
```

### `mnemosyne inpc list` (alias: listar)

```
Usage: mnemosyne inpc list|listar [options]

List the INPC months loaded, with their base, source and publication date

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --since <yyyy-mm>                        from this month (YYYY-MM)
  --until <yyyy-mm>                        up to this month (YYYY-MM)
  --base <base>                            only the months of this base
  -h, --help                               display help for command

Examples:
  The months of 2026:
    mnemosyne inpc list --since 2026-01 --until 2026-12
  The whole series as JSON:
    mnemosyne inpc list --json
```

### `mnemosyne inpc check` (alias: verificar)

```
Usage: mnemosyne inpc check|verificar [options]

Find the INPC months missing up to a month; a missing month is a blocking
finding

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --until <yyyy-mm>                        the month the series must reach (YYYY-MM); required
  --since <yyyy-mm>                        from which month the series must be continuous (YYYY-MM); by default its first loaded month
  --base <base>                            check only the months of this base
  --check [names]                          only these findings (inpc-series-loaded, inpc-months-missing, inpc-base-ambiguity); with no value, list them
  --strict                                 treat warnings as blocking (exit 4)
  -h, --help                               display help for command

Exit 4 when a month is missing, or with --strict when a month is loaded in more than one base.

Examples:
  Is the series complete for the provisional payment of August 2026 (losses updated to June)?
    mnemosyne inpc check --since 2025-12 --until 2026-06
  Only the missing months, as JSON:
    mnemosyne inpc check --until 2026-12 --check inpc-months-missing --json
```

## `mnemosyne isn`

```
Usage: mnemosyne isn [options] [command]

Mexican state payroll tax: capture the state rates with their grounds, and see
what a pay run owes

Options:
  -h, --help                    display help for command

Commands:
  rate|tasa                     State ISN rates, by state and by vigencia
  calculate|calcular [options]  One pay run's ISN, one row per state, naming
                                every rate that is missing instead of computing
                                zero
  help [command]                display help for command
```

### `mnemosyne isn rate` (alias: tasa)

```
Usage: mnemosyne isn rate|tasa [options] [command]

State ISN rates, by state and by vigencia

Options:
  -h, --help                          display help for command

Commands:
  set|fijar [options] <state> <rate>  Capture one state rate with its vigencia
                                      and the law behind it
  list|listar [options]               The captured state rates, with the one in
                                      force on a given date marked
  help [command]                      display help for command
```

#### `mnemosyne isn rate set` (alias: fijar)

```
Usage: mnemosyne isn rate set|fijar [options] <state> <rate>

Capture one state rate with its vigencia and the law behind it

Arguments:
  state                                          SAT c_Estado key, as it is written on your workers (JAL, NLE)
  rate                                           the rate, as a fraction (0.03) or a percentage (3%)

Options:
  -e, --entity <idOrName>                        legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                              tenant (firm) whose data to scope to
  -u, --user <email>                             acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>        output format (default: "table")
  --json                                         shorthand for --format json
  -o, --output <path>                            write to a file instead of stdout
  --fields [names]                               comma-separated columns; with no value, lists the available ones
  -q, --quiet                                    identifiers only, one per line, for piping
  --effective-from <date>                        first day this rate applies (YYYY-MM-DD)
  --superseded-on <date>                         day the next rate takes over and this one stops applying (YYYY-MM-DD); omit while it is the current one
  --legal-basis <text>                           the law and article the rate comes from (required)
  --regime <tasa_plana|escalonado|con_exencion>  how the state charges it; the engine only computes tasa_plana (default: "tasa_plana")
  --exemption <amount>                           monthly amount exempted; only with --regime con_exencion
  --dry-run                                      show exactly what would be written, and who it reaches; write nothing
  -y, --yes                                      skip the confirmation prompt
  -h, --help                                     display help for command

Examples:
  # Capture Jalisco at 3%, effective from the day the reform took effect.
  mnemosyne isn rate set JAL 3% --effective-from 2026-01-01 --legal-basis "Ley de Hacienda de Jalisco art. 41, POE 2025-12-15"
  # Close a rate the state replaced, then capture the new one.
  mnemosyne isn rate set JAL 0.03 --effective-from 2025-01-01 --superseded-on 2026-01-01 --legal-basis "Jalisco art. 41 (2025)"
  # See exactly what would be written, and who it reaches, without writing.
  mnemosyne isn rate set NLE 3% --effective-from 2026-01-01 --legal-basis "..." --dry-run
```

#### `mnemosyne isn rate list` (alias: listar)

```
Usage: mnemosyne isn rate list|listar [options]

The captured state rates, with the one in force on a given date marked

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -a, --all                                every vigencia ever captured, not only the one in force
  --state <key>                            only this state (SAT c_Estado key)
  --as-of <date>                           which rate was in force on this date (YYYY-MM-DD; default today)
  -h, --help                               display help for command

Examples:
  # What is in force today, state by state.
  mnemosyne isn rate list
  # Every vigencia ever captured for one state, history included.
  mnemosyne isn rate list --state JAL --all
  # What was in force on the day a pay period closed.
  mnemosyne isn rate list --as-of 2026-03-31 --json
```

### `mnemosyne isn calculate` (alias: calcular)

```
Usage: mnemosyne isn calculate|calcular [options]

One pay run's ISN, one row per state, naming every rate that is missing instead
of computing zero

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --strict                                 treat warnings as blocking (exit 4)
  --run <payRunId>                         the pay run to compute (required)
  --state <key>                            narrow the rows to one state; findings are never hidden
  -h, --help                               display help for command

Examples:
  # The ISN of one pay run, state by state, with whatever is missing named.
  mnemosyne isn calculate --run 5f1c8e3a-0000-4000-8000-000000000001
  # Only one state, for the paper that goes to that state.
  mnemosyne isn calculate --run 5f1c8e3a-0000-4000-8000-000000000001 --state JAL
```

## `mnemosyne tax-deposit` (alias: entero)

```
Usage: mnemosyne tax-deposit|entero [options] [command]

Employer tax liabilities: what is owed, to whom, and by when

Options:
  -h, --help                       display help for command

Commands:
  list|listar [options]            Accrued employer liabilities with their due
                                   date and status, soonest due first
  record|registrar [options] <id>  Record that a US employer tax row was
                                   deposited: mark it deposited with its trace
                                   and day, and post Dr its payroll payable, Cr
                                   the payroll bank
  help [command]                   display help for command
```

### `mnemosyne tax-deposit list` (alias: listar)

```
Usage: mnemosyne tax-deposit list|listar [options]

Accrued employer liabilities with their due date and status, soonest due first

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by liability status (pending|deposited|late|waived); repeatable
  -a, --all                                include what is already settled: deposited and waived rows too
  --period <YYYY-MM>                       only liabilities whose period touches this month
  --until <date>                           only what falls due on or before this date (YYYY-MM-DD), and every row with no due date
  --all-entities                           every entity of the tenant, not just the active one
  -h, --help                               display help for command

Examples:
  # What the employer still owes, soonest due first.
  mnemosyne tax-deposit list
  # One month, everything in it, including what is already deposited.
  mnemosyne tax-deposit list --period 2026-07 --all
  # Anything falling due before the 17th, as JSON for a reminder job.
  mnemosyne tax-deposit list --until 2026-08-17 --json
```

### `mnemosyne tax-deposit record` (alias: registrar)

```
Usage: mnemosyne tax-deposit record|registrar [options] <id>

Record that a US employer tax row was deposited: mark it deposited with its
trace and day, and post Dr its payroll payable, Cr the payroll bank

Arguments:
  id                                       the liability row id, as `tax-deposit list` shows it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --reference <text>                       the EFT trace number or the state confirmation, at most 100 characters (required)
  --date <date>                            the day the deposit was made, YYYY-MM-DD: not before the pay date and not after today (required)
  -y, --yes                                skip the confirmation prompt
  --dry-run                                compute and show the full effect; write nothing and call nothing external
  --idempotency-key <key>                  not needed: this command already deduplicates on the state it writes; accepted and ignored
  -h, --help                               display help for command

The entry debits the payable the pay run credited (FIT and FICA for the 941 row, FUTA, SUTA, or state and local tax) and credits the cash_payroll bank, on the deposit day. Lines 13 of Form 941 and Form 940 count the row once it is deposited. A row already deposited is refused, and so is a Mexican one.

Examples:
  The 941 deposit of a payday, made through EFTPS on 5 August:
    mnemosyne tax-deposit record 5f1c8e3a-0000-4000-8000-000000000979 --reference 270805-SYN-0001 --date 2026-08-05
  See the entry first, without writing anything:
    mnemosyne tax-deposit record 5f1c8e3a-0000-4000-8000-000000000979 --reference 270805-SYN-0001 --date 2026-08-05 --dry-run
```

## `mnemosyne garnishment` (alias: embargo)

```
Usage: mnemosyne garnishment|embargo [options] [command]

Court-ordered wage withholding: file an order, see the cascade, stop it

Options:
  -h, --help                             display help for command

Commands:
  record|registrar [options] <employee>  File a court order already dictated, with its basis, its authority and its caps
  list|listar [options] [employee]       List orders in the sequence money is taken: statutory rank, then priority, then date
  archive|archivar [options] <id>        Stop the withholding by clearing is_active, keeping the order and its history
  help [command]                         display help for command
```

### `mnemosyne garnishment record` (alias: registrar)

```
Usage: mnemosyne garnishment record|registrar [options] <employee>

File a court order already dictated, with its basis, its authority and its caps

Arguments:
  employee                                                                                                     employee number or id the order is against

Options:
  -e, --entity <idOrName>                                                                                      legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                                                                            tenant (firm) whose data to scope to
  -u, --user <email>                                                                                           acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>                                                                      output format (default: "table")
  --json                                                                                                       shorthand for --format json
  -o, --output <path>                                                                                          write to a file instead of stdout
  --fields [names]                                                                                             comma-separated columns; with no value, lists the available ones
  -q, --quiet                                                                                                  identifiers only, one per line, for piping
  --note <text>                                                                                                free annotation stored with the record
  --type <tax_levy_federal|tax_levy_state|child_support|pension_alimenticia|bankruptcy|creditor|student_loan>  the order type, in the vocabulary the column stores
  --amount <n>                                                                                                 a fixed amount per pay period (a Mexican order: withheld in the regular run only)
  --percent-disposable <n>                                                                                     a percentage of DISPOSABLE earnings: gross minus the taxes withheld (in Mexico the ISR and the IMSS quota)
  --percent-gross <n>                                                                                          a percentage of GROSS wages — different money from --percent-disposable
  --priority <n>                                                                                               tie-breaker WITHIN a statutory rank; it does not decide the rank
  --case <number>                                                                                              the court file number, unique per worker while the order is live
  --court <text>                                                                                               the authority that issued the order (required)
  --payee <name>                                                                                               who the withholding is remitted to
  --start <date>                                                                                               the date the order bears (YYYY-MM-DD); withholding starts when it is ACTIVE
  --exempt-amount <n>                                                                                          IRS Pub 1494 exempt amount; required on a tax levy, read by nothing else
  --supports-second-family <yes|no>                                                                            does this worker support another family? decides a 50 % or 60 % CCPA cap — no default
  --arrears-12wk <yes|no>                                                                                      are arrears more than twelve weeks old? adds five points to the cap — no default
  --dry-run                                                                                                    run the real path and undo it: shows the order and the cascade it would join
  -y, --yes                                                                                                    skip the confirmation prompt
  -h, --help                                                                                                   display help for command

Examples:
  # A support order at 25 % of DISPOSABLE earnings. Both cap answers are
  # required and neither has a default: unanswered, the CCPA ceiling silently
  # becomes 60 % of disposable earnings instead of 50 %.
  mnemosyne garnishment record E-1042 --type child_support --percent-disposable 25 --supports-second-family yes --arrears-12wk no --court "Travis County District Court" --case 2026-DF-004417 --payee "Texas SDU" --start 2026-08-01
  # A federal levy. It takes no amount flag — what it withholds is disposable
  # earnings minus the Pub 1494 exemption — and it refuses to be filed without
  # that exemption, because the absent figure is read as zero.
  mnemosyne garnishment record E-1042 --type tax_levy_federal --exempt-amount 462.50 --court "IRS ACS" --case "LEVY-668-W" --start 2026-08-01
  # Rehearse the real path and undo it: same refusals, same boundary, and it
  # prints the cascade the order would be joining. Nothing is written.
  mnemosyne garnishment record E-1042 --type creditor --percent-disposable 15 --court "JP Precinct 3" --start 2026-08-01 --dry-run
  # A Mexican maintenance order at 20 % of the perceptions less the ISR and the
  # IMSS («previas deducciones de ley»); --percent-gross is the total of the
  # perceptions, --amount a fixed amount per pay period. It takes no CCPA flag.
  mnemosyne garnishment record MX-0007 --type pension_alimenticia --percent-disposable 20 --court "Juzgado Primero de lo Familiar" --case 1234/2026 --start 2026-10-01
```

### `mnemosyne garnishment list` (alias: listar)

```
Usage: mnemosyne garnishment list|listar [options] [employee]

List orders in the sequence money is taken: statutory rank, then priority, then
date

Arguments:
  employee                                                                                                     narrow to one worker, by employee number or id

Options:
  -e, --entity <idOrName>                                                                                      legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                                                                                            tenant (firm) whose data to scope to
  -u, --user <email>                                                                                           acting user, for attribution and permissions
  -n, --limit <n>                                                                                              maximum rows to return
  --offset <n>                                                                                                 skip this many rows
  -s, --status <state...>                                                                                      filter by lifecycle state (repeatable)
  -a, --all                                                                                                    no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>                                                                      output format (default: "table")
  --json                                                                                                       shorthand for --format json
  -o, --output <path>                                                                                          write to a file instead of stdout
  --fields [names]                                                                                             comma-separated columns; with no value, lists the available ones
  -q, --quiet                                                                                                  identifiers only, one per line, for piping
  --type <tax_levy_federal|tax_levy_state|child_support|pension_alimenticia|bankruptcy|creditor|student_loan>  only orders of this type
  -h, --help                                                                                                   display help for command

Examples:
  # Every live order of the entity, in the sequence money is actually taken:
  # statutory rank first, then priority, then start date.
  mnemosyne garnishment list
  # One worker, history included, so an archived order is visible too.
  mnemosyne garnishment list E-1042 --all
  # Just the levies, as JSON for a reconciliation script.
  mnemosyne garnishment list --type tax_levy_federal --json
```

### `mnemosyne garnishment archive` (alias: archivar)

```
Usage: mnemosyne garnishment archive|archivar [options] <id>

Stop the withholding by clearing is_active, keeping the order and its history

Arguments:
  id                                       the order id, as `garnishment list` prints it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as-of <date>                           the date the order ceased (YYYY-MM-DD), recorded in end_date alongside the halt
  -y, --yes                                skip the confirmation prompt
  --reason <text>                          justification recorded in the audit trail (required)
  -h, --help                               display help for command

Examples:
  # Stop the withholding. This clears is_active, which is the only thing the
  # engine filters on; --reason is required because archiving is an undo.
  mnemosyne garnishment archive 7c1f0c6e-8b44-4a51-9a0a-2f1d9d0a51b3 --reason "order revoked, court notice 2026-09-12"
  # Same halt, recording the date the court set it aside. --as-of writes
  # end_date for the record: on its own it would stop nothing, because no
  # query in the system decides anything off that column.
  mnemosyne garnishment archive 7c1f0c6e-8b44-4a51-9a0a-2f1d9d0a51b3 --as-of 2026-09-12 --reason "balance satisfied"
```

## `mnemosyne employee` (alias: empleado)

```
Usage: mnemosyne employee|empleado [options] [command]

The payroll roll: register an employee, see one record, list the roll, correct a
postal code

Options:
  -h, --help                        display help for command

Commands:
  create|crear [options]            Register one employee from a JSON file with
                                    their tax identifiers
  show|ver [options] <employee>     Show one employee record with tax
                                    identifiers masked
  list|listar [options]             List the employees of the entity, active by
                                    default, with no tax identifiers
  edit|editar [options] <employee>  Correct what the payroll CFDI states of one
                                    employee: fiscal postal code, risk class,
                                    work state, integrated daily wage, SAT
                                    contract and regime, employee number, RFC,
                                    CURP, NSS; declare a Mexican employee's
                                    minimum-wage zone; or record a US employee's
                                    new Form W-4
  opening-ytd|acumulado-inicial     What a worker was paid in a year before
                                    payroll ran here: it counts toward the US
                                    yearly caps and the Mexican annual ISR
  benefit-terms|prestaciones        A worker's own aguinaldo days, vacation
                                    premium and extra vacation days, dated, over
                                    the entity's answers
  help [command]                    display help for command
```

### `mnemosyne employee create` (alias: crear)

```
Usage: mnemosyne employee create|crear [options]

Register one employee from a JSON file with their tax identifiers

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --file <path>                            JSON object with the employee record (required)
  --country <MX|US>                        the country whose payroll applies; overrides the file
  --hire-date <date>                       hire date (YYYY-MM-DD); overrides the file
  --pay-schedule <id>                      a pay schedule of this entity; overrides the file
  --dry-run                                run the real writer and roll it back: nothing is saved
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # The record lives in a file so RFC, CURP and NSS never reach shell history:
  #   {"employee_number":"E-0042","first_name":"Ana","last_name":"Ruiz",
  #    "rfc":"RUAA900101AB1","curp":"RUAA900101MDFZNN09","nss":"12345678901",
  #    "sbc":450.25,"salary_type":"salary","annual_salary":180000}
  mnemosyne employee create --file ana.json --country MX --hire-date 2026-10-01
  # Rehearse it: the real writer runs and is rolled back. Nothing is saved.
  mnemosyne employee create --file ana.json --country MX --hire-date 2026-10-01 --dry-run
  # Join a pay schedule of this same entity (another entity's is refused).
  mnemosyne employee create --file ana.json --pay-schedule 0b7e2c9a-5d41-4f3e-8a6b-1c2d3e4f5a6b
```

### `mnemosyne employee show` (alias: ver)

```
Usage: mnemosyne employee show|ver [options] <employee>

Show one employee record with tax identifiers masked

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --redacted                               hide identifiers, e-mail and phone entirely, for a shared screen
  -h, --help                               display help for command

Examples:
  # One record by the number on the payslip; RFC, CURP and NSS show only
  # their last three characters.
  mnemosyne employee show E-0042
  # For a shared screen: identifiers, e-mail and phone are hidden entirely.
  mnemosyne employee show E-0042 --redacted
  # The same record as JSON, by id, for a script.
  mnemosyne employee show 3b2f6f0e-1c1d-4f5e-9a0b-7d6c5e4f3a21 --json
```

### `mnemosyne employee list` (alias: listar)

```
Usage: mnemosyne employee list|listar [options]

List the employees of the entity, active by default, with no tax identifiers

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --country <MX|US>                        only employees of this country
  -h, --help                               display help for command

Examples:
  # Active employees of the entity in use.
  mnemosyne employee list
  # Everyone, terminated included, as JSON.
  mnemosyne employee list --all --json
  # Only the Mexican roll, numbers only, to pipe into employee show.
  mnemosyne employee list --country MX -q
```

### `mnemosyne employee edit` (alias: editar)

```
Usage: mnemosyne employee edit|editar [options] <employee>

Correct what the payroll CFDI states of one employee: fiscal postal code, risk
class, work state, integrated daily wage, SAT contract and regime, employee
number, RFC, CURP, NSS; declare a Mexican employee's minimum-wage zone; or
record a US employee's new Form W-4

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --postal-code <cp>                       postal code of the fiscal address, as on the tax status certificate (5 digits)
  --risk-class <class>                     work risk class, 1 to 5 (99 if it does not apply)
  --work-state <key>                       the state where the employee works: the SAT's key for a Mexican employee (JAL, CMX, NLE…), the two-letter code for a US one (TX, CA, NY…)
  --sbc <amount>                           integrated daily wage (SBC), such as 524.66: the base of the IMSS quotas and the SalarioDiarioIntegrado of the payroll CFDI
  --minimum-wage-zone <zone>               general | northern_border: the minimum-wage area where a Mexican employee works, when it is not the entity's; it measures their IMSS old-age band (LSS art. 28, LFT art. 92)
  --sat-contract <key>                     SAT contract type (c_TipoContrato), 01 to 10 or 99; from the next run it also decides the IMSS quotas and the employment subsidy (01 to 08 have them)
  --sat-regime <key>                       SAT regime (c_TipoRegimen), 02 to 13 or 99: 02, 03 or 04 with a contract 01 to 08, 05 to 99 with the others; from the next run, only 02 has the employment subsidy
  --number <number>                        a new employee number, unique in the firm; the payroll CFDI takes 15 characters with no vertical bar
  --file <path>                            JSON object with "rfc", "curp" and/or "nss": identifiers never go on the command line
  --w4 <path>                              JSON file with the Form W-4 the employee furnished; it replaces the one on file from its effective_from (default: today), and the audit trail keeps the old one
  --reason <text>                          justification recorded in the audit trail
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  The postal code on the employee's tax status certificate:
    mnemosyne employee edit E-0042 --postal-code 76028 --reason "Tax status certificate of November"
  The risk class and the state where the employee works:
    mnemosyne employee edit E-0042 --risk-class 2 --work-state QUE
  A worker of a border entity who works in the general zone:
    mnemosyne employee edit E-0042 --minimum-wage-zone general --reason "Works at the Querétaro plant"
  An asimilado recorded with the regime of a wage earner:
    mnemosyne employee edit E-0042 --sat-contract 09 --sat-regime 09
  RFC, CURP and NSS from a file, a JSON object with "rfc", "curp" and "nss", so they never reach shell history:
    mnemosyne employee edit E-0042 --file ana-ids.json
  A US employee's new Form W-4, a JSON object with its fields, such as "form_year" and "filing_status":
    mnemosyne employee edit US-0007 --w4 w4-2026.json --reason "New W-4 furnished on 1 August"
```

### `mnemosyne employee opening-ytd` (alias: acumulado-inicial)

```
Usage: mnemosyne employee opening-ytd|acumulado-inicial [options] [command]

What a worker was paid in a year before payroll ran here: it counts toward the
US yearly caps and the Mexican annual ISR

Options:
  -h, --help                        display help for command

Commands:
  add|agregar [options] <employee>  Record what was paid in a year before the
                                    system for one base, with its source; a
                                    correction is another add
  list|listar [options] <employee>  List the figures paid before the system
                                    recorded for a worker, every correction
                                    included; read only
  help [command]                    display help for command
```

#### `mnemosyne employee opening-ytd add` (alias: agregar)

```
Usage: mnemosyne employee opening-ytd add|agregar [options] <employee>

Record what was paid in a year before the system for one base, with its source;
a correction is another add

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --year <yyyy>                            calendar year the wages were paid in, as YYYY
  --base <base>                            what the figure is: social_security | medicare | futa | suta | isr_total_income | isr_taxable_income | isr_withheld | employment_subsidy; the first four are of US workers, the last four of Mexican ones
  --state <code>                           two-letter state whose unemployment base they count toward; only with --base suta
  --wages <amount>                         amount of the year before the system for the base, uncapped, such as 7000.00
  --source <text>                          the document the figure comes from: the previous provider's year-to-date register, the Forms 941 filed
  --reason <text>                          why it is recorded, kept in the audit trail
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

For a US worker, every pay run of that year adds the figure to what the system paid before it: Social Security stops at the wage base, Additional Medicare starts over 200,000.00, and FUTA and the state's SUTA stop at their bases. A correction is another add for the same year, base and state: the one recorded last is in force, and paychecks already calculated keep their figures until their run is recalculated. The W-2 and Form 940 of a year with a figure are refused until they carry these wages. For a Mexican worker, `isr annual-adjustment calculate` adds four figures to the paychecks of the year: isr_total_income (all the wages, the exempt part included), isr_taxable_income, isr_withheld and employment_subsidy (the subsidy caused). Record the four, zeros included. Nothing is posted.

Examples:
  FUTA wages of 2026 paid through the previous provider:
    mnemosyne employee opening-ytd add US-0007 --year 2026 --base futa --wages 7000.00 --source "Previous provider YTD register, 30 Jun 2026" --reason "Payroll moved here on 1 July"
  Texas SUTA wages of the same months:
    mnemosyne employee opening-ytd add US-0007 --year 2026 --base suta --state TX --wages 9000.00 --source "Previous provider YTD register, 30 Jun 2026" --reason "Payroll moved here on 1 July"
```

#### `mnemosyne employee opening-ytd list` (alias: listar)

```
Usage: mnemosyne employee opening-ytd list|listar [options] <employee>

List the figures paid before the system recorded for a worker, every correction
included; read only

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Each row is one figure as recorded, with its source and reason; for the same year, base and state the last one recorded is in force.

Examples:
  The figures of the worker numbered US-0007:
    mnemosyne employee opening-ytd list US-0007
  The same, as JSON:
    mnemosyne employee opening-ytd list US-0007 --json
```

### `mnemosyne employee benefit-terms` (alias: prestaciones)

```
Usage: mnemosyne employee benefit-terms|prestaciones [options] [command]

A worker's own aguinaldo days, vacation premium and extra vacation days, dated,
over the entity's answers

Options:
  -h, --help                        display help for command

Commands:
  set|fijar [options] <employee>    Declare from a date whether the worker
                                    inherits the entity's benefits or has their
                                    own; only the entity's administrator
  list|listar [options] <employee>  List a worker's declared benefit terms, the
                                    latest date first; read only
  help [command]                    display help for command
```

#### `mnemosyne employee benefit-terms set` (alias: fijar)

```
Usage: mnemosyne employee benefit-terms set|fijar [options] <employee>

Declare from a date whether the worker inherits the entity's benefits or has
their own; only the entity's administrator

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --terms <terms>                          one of inherit_entity | employee_override
  --effective-from <date>                  the day the terms rule from, as YYYY-MM-DD
  --year-end-bonus-days <days>             days of aguinaldo a year, a whole number not below the legal floor (15, LFT art. 87); only with employee_override
  --vacation-premium <fraction>            vacation premium as a fraction, 0.30 for 30 %, not below the legal floor (0.25, LFT art. 80); only with employee_override
  --extra-vacation-days <days>             vacation days a year over the entity's schedule, a whole number; only with employee_override
  --source <text>                          the document the terms come from: the individual contract, its addendum, the collective agreement clause
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

The settlement and the monthly benefit accrual read the terms in force on the date of their fact: the termination date, or the last day of the month accrued. A figure not given is the entity's (dias_aguinaldo, prima_vacacional_pct, vacation_days_schedule). A figure below the legal floor in force on the date is refused, here and when it is read. A change is another set from its date; inherit_entity ends an override. Months already accrued keep their figures. Nothing is posted.

Examples:
  A contract that grants 30 days of aguinaldo from 1 January 2026:
    mnemosyne employee benefit-terms set E-0042 --terms employee_override --effective-from 2026-01-01 --year-end-bonus-days 30 --source "Individual contract, clause 7"
  Back to the entity's answers from 1 January 2027:
    mnemosyne employee benefit-terms set E-0042 --terms inherit_entity --effective-from 2027-01-01 --source "Addendum of 15 Dec 2026"
```

#### `mnemosyne employee benefit-terms list` (alias: listar)

```
Usage: mnemosyne employee benefit-terms list|listar [options] <employee>

List a worker's declared benefit terms, the latest date first; read only

Arguments:
  employee                                 employee number or id

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Each row is one declaration as recorded, with its source. The one in force on a date is the latest on or before it; a worker with none inherits the entity's answers.

Examples:
  The terms of the worker numbered E-0042:
    mnemosyne employee benefit-terms list E-0042
  The same, as JSON:
    mnemosyne employee benefit-terms list E-0042 --json
```

## `mnemosyne payslip` (alias: recibo)

```
Usage: mnemosyne payslip|recibo [options] [command]

Paychecks of a pay run: list them, show one with its lines

Options:
  -h, --help               display help for command

Commands:
  list|listar [options]    List the paychecks of a run with gross, net and stamp
                           status; no tax identifiers
  show|ver [options] <id>  Show one paycheck: totals from gross to net and every
                           earning, deduction and tax line
  help [command]           display help for command
```

### `mnemosyne payslip list` (alias: listar)

```
Usage: mnemosyne payslip list|listar [options]

List the paychecks of a run with gross, net and stamp status; no tax identifiers

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --run <id>                               pay run whose paychecks are listed (required)
  -h, --help                               display help for command

Examples:
  # The paychecks of a run, by employee number; no tax identifier is printed.
  mnemosyne payslip list --run 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d
  # Only the paychecks whose CFDI is still to stamp, twenty at a time.
  mnemosyne payslip list --run 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --status pending -n 20
  # As JSON, to pick the id of one paycheck.
  mnemosyne payslip list --run 9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d --json
```

### `mnemosyne payslip show` (alias: ver)

```
Usage: mnemosyne payslip show|ver [options] <id>

Show one paycheck: totals from gross to net and every earning, deduction and tax
line

Arguments:
  id                                       paycheck id (from `payslip list --run`)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --redacted                               hide RFC, CURP and NSS entirely, for a shared screen
  -h, --help                               display help for command

Examples:
  # One paycheck: the totals, then every earning, deduction and tax line.
  mnemosyne payslip show 5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b
  # For a shared screen: RFC, CURP and NSS hidden entirely.
  mnemosyne payslip show 5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b --redacted
```

## `mnemosyne imss`

```
Usage: mnemosyne imss [options] [command]

IMSS obligations of the employer: the monthly quota reconciliation sheet

Options:
  -h, --help      display help for command

Commands:
  sua             The reconciliation sheet of a month's IMSS and INFONAVIT
                  quotas against the employer liability. The SUA does not import
                  this file
  help [command]  display help for command
```

### `mnemosyne imss sua`

```
Usage: mnemosyne imss sua [options] [command]

The reconciliation sheet of a month's IMSS and INFONAVIT quotas against the
employer liability. The SUA does not import this file

Options:
  -h, --help                 display help for command

Commands:
  export|exportar [options]  Build the reconciliation sheet of a month's IMSS
                             and INFONAVIT quotas from the approved paychecks,
                             checked against the employer liability. The SUA
                             does not import this file: its official import
                             layout is not in this system yet
  help [command]             display help for command
```

#### `mnemosyne imss sua export` (alias: exportar)

```
Usage: mnemosyne imss sua export|exportar [options]

Build the reconciliation sheet of a month's IMSS and INFONAVIT quotas from the
approved paychecks, checked against the employer liability. The SUA does not
import this file: its official import layout is not in this system yet

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write the reconciliation sheet to this path (without it, the file goes to stdout)
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --period <YYYY-MM>                       month of the sheet (YYYY-MM); the sheet is monthly
  -y, --yes                                overwrite the file named by -o if it already exists
  --dry-run                                build and check the file without writing it or recording the filing
  -h, --help                               display help for command

Examples:
  # The July reconciliation sheet, written to a file. The SUA does not import it.
  mnemosyne imss sua export --period 2026-07 -o cotejo_cuotas_2026-07.txt
  # Without -o the file goes to stdout, byte for byte, so it can be diffed.
  mnemosyne imss sua export --period 2026-07 > cotejo_cuotas_2026-07.txt
  # What was exported, as JSON, for a script.
  mnemosyne imss sua export --period 2026-07 -o cotejo_cuotas_2026-07.txt --json
  # Build and check the month without writing the file or recording it.
  mnemosyne imss sua export --period 2026-07 --dry-run
```

## `mnemosyne cashflow` (alias: flujo)

```
Usage: mnemosyne cashflow|flujo [options] [command]

Statement of cash flows (NIF B-2 / ASC 230): build it, and tie it to real cash

Options:
  -h, --help                     display help for command

Commands:
  generate|generar [options]     Build the statement of cash flows for a period,
                                 with the tie-out to real cash
  reconcile|conciliar [options]  Reconcile the derived statement of cash flows
                                 against the real movement of cash and
                                 equivalents, and print the residue instead of
                                 absorbing it
  help [command]                 display help for command
```

### `mnemosyne cashflow generate` (alias: generar)

```
Usage: mnemosyne cashflow generate|generar [options]

Build the statement of cash flows for a period, with the tie-out to real cash

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --method <indirect|direct>               method to build the statement with (default: the `flujo_efectivo_metodo` policy)
  --gross                                  present gross receipts and payments instead of net (NIF B-2 §40 / ASC 230-10-45-7); refused with a reason — these books cannot support it
  --compare [basis]                        add the comparative column and the change: prior-year (the default, the same period a year earlier) or prior-period (the period of the same length just before)
  -h, --help                               display help for command

Examples:
  # The statement for a closed month, with its tie-out to real cash. The method
  # comes from the `flujo_efectivo_metodo` policy unless you override it.
  mnemosyne cashflow generate --period 2026-07
  # The direct method when the firm answered the panel the other way, or when a
  # working paper needs both presentations side by side.
  mnemosyne cashflow generate --period 2026-07 --method direct --format csv -o flujo-julio.csv
```

### `mnemosyne cashflow reconcile` (alias: conciliar)

```
Usage: mnemosyne cashflow reconcile|conciliar [options]

Reconcile the derived statement of cash flows against the real movement of cash
and equivalents, and print the residue instead of absorbing it

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --strict                                 treat warnings as blocking (exit 4)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --show-candidates                        list the journal lines that most likely explain the residue (suspects, not a verdict)
  -h, --help                               display help for command

Examples:
  # Tie the derived statement against the real movement of cash: the residue is
  # PRINTED, never absorbed, because a statement that always ties proves nothing.
  mnemosyne cashflow reconcile --period 2026-07
  # When there IS a residue: the journal lines that most likely explain it —
  # suspects, not a verdict — and --strict to make CI stop on it (exit 4).
  mnemosyne cashflow reconcile --period 2026-07 --show-candidates --strict
```

## `mnemosyne statement` (alias: estado-financiero)

```
Usage: mnemosyne statement|estado-financiero [options] [command]

The financial statements that are not a report of their own yet: the statement
of changes in equity

Options:
  -h, --help      display help for command

Commands:
  equity|capital  Statement of changes in equity, by component, tied to the
                  balance sheet
  help [command]  display help for command
```

### `mnemosyne statement equity` (alias: capital)

```
Usage: mnemosyne statement equity|capital [options] [command]

Statement of changes in equity, by component, tied to the balance sheet

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Print the changes in equity of a period: contributed
                      capital, reserves, accumulated results, result of the year
                      and ORI, from the opening to the closing balance, and exit
                      4 when the closing balance is not the balance sheet's
                      equity
  help [command]      display help for command
```

#### `mnemosyne statement equity show` (alias: ver)

```
Usage: mnemosyne statement equity show|ver [options]

Print the changes in equity of a period: contributed capital, reserves,
accumulated results, result of the year and ORI, from the opening to the closing
balance, and exit 4 when the closing balance is not the balance sheet's equity

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  The changes in equity of the fiscal year, tied to the balance sheet:
    mnemosyne statement equity show --period FY2026
  One half of the year, as CSV for the working paper:
    mnemosyne statement equity show --since 2026-07-01 --until 2026-12-31 --format csv
```

## `mnemosyne tie-out` (alias: amarre)

```
Usage: mnemosyne tie-out|amarre [options] [command]

Ties between figures that have to be the same: the financial statements against
each other

Options:
  -h, --help                 display help for command

Commands:
  check|verificar [options]  Compare the figures the financial statements share,
                             each with its two amounts and their difference: the
                             profit in the income statement, the balance sheet
                             and the cash flow, the change in cash, the closing
                             equity, and the debits and credits of the trial
                             balance; exit 4 and name the tie when one differs
  help [command]             display help for command
```

### `mnemosyne tie-out check` (alias: verificar)

```
Usage: mnemosyne tie-out check|verificar [options]

Compare the figures the financial statements share, each with its two amounts
and their difference: the profit in the income statement, the balance sheet and
the cash flow, the change in cash, the closing equity, and the debits and
credits of the trial balance; exit 4 and name the tie when one differs

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  --strict                                 treat warnings as blocking (exit 4)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --scope <scope>                          what to tie; statements is the only scope built
  -h, --help                               display help for command

Examples:
  Every tie between the statements of the fiscal year:
    mnemosyne tie-out check --scope statements --period FY2026
  One month, and exit 4 as well when a tie does not apply:
    mnemosyne tie-out check --scope statements --period 2026-07 --strict
```

## `mnemosyne audit` (alias: auditoria)

```
Usage: mnemosyne audit|auditoria [options] [command]

Read the audit trail: who changed what, when, and from which value

Options:
  -h, --help               display help for command

Commands:
  list|listar [options]    Audit trail of one legal entity: who, when, which
                           object, and which fields changed
  show|ver [options] <id>  One audit entry in full: the value before, the value
                           after, and the reason
  help [command]           display help for command
```

### `mnemosyne audit list` (alias: listar)

```
Usage: mnemosyne audit list|listar [options]

Audit trail of one legal entity: who, when, which object, and which fields
changed

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       only entries written by this user (email); this command attributes nothing
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as <email>                             who reads (email), when the firm has several entities and no session is open; the trail shows the entities granted to that person
  --firm-wide                              every row of the firm, the ones that name no entity included; needs every entity granted
  --since <date>                           inclusive lower bound on the entry timestamp (YYYY-MM-DD)
  --until <date>                           inclusive upper bound on the entry timestamp (YYYY-MM-DD)
  --actor <who>                            human (a person did it) | agent (a policy or the auto-post threshold did, with nobody there) | system
  --action <name>                          one of: create, update, delete, post, void, approve, close, reopen
  --object [family]                        object family: ledger, period, bank, ar, ap, asset, fiscal; with no value, lists them
  --entity-type <name>                     exact audit_log.entity_type value, when the family is not enough
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -h, --help                               display help for command

Examples:
  # Who touched the ledger last week, newest first.
  mnemosyne audit list --object ledger --since 2026-07-01 --until 2026-07-31
  # Only what the agent posted, which is the question a reviewer asks first.
  mnemosyne audit list --actor agent --action post --limit 20
  # Every entity of the firm, and the rows that name none.
  mnemosyne audit list --firm-wide --since 2026-07-01
```

### `mnemosyne audit show` (alias: ver)

```
Usage: mnemosyne audit show|ver [options] <id>

One audit entry in full: the value before, the value after, and the reason

Arguments:
  id                                       audit_log row id (the id column of `audit list`)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       only entries written by this user (email); this command attributes nothing
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --as <email>                             who reads (email), when the firm has several entities and no session is open; the trail shows the entities granted to that person
  -h, --help                               display help for command

Examples:
  # One entry in full: the value before, the value after and the reason.
  mnemosyne audit show 3f2504e0-4f89-11d3-9a0c-0305e82c3301
  # The same row as JSON, to diff it against another environment.
  mnemosyne audit show 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --json
```

## `mnemosyne subscription` (alias: suscripcion)

```
Usage: mnemosyne subscription|suscripcion [options] [command]

Outbound event subscriptions: who we notify, and what we could not deliver

Options:
  -h, --help        display help for command

Commands:
  delivery|entrega  Outbound delivery log and retries
  help [command]    display help for command
```

### `mnemosyne subscription delivery` (alias: entrega)

```
Usage: mnemosyne subscription delivery|entrega [options] [command]

Outbound delivery log and retries

Options:
  -h, --help              display help for command

Commands:
  sweep|barrer [options]  Retry every outbound delivery whose retry time has
                          passed, with exponential backoff; deliveries that
                          exhaust their attempts are declared dead and reported
                          (call this from cron)
  help [command]          display help for command
```

#### `mnemosyne subscription delivery sweep` (alias: barrer)

```
Usage: mnemosyne subscription delivery sweep|barrer [options]

Retry every outbound delivery whose retry time has passed, with exponential
backoff; deliveries that exhaust their attempts are declared dead and reported
(call this from cron)

Options:
  -t, --tenant <id>        Tenant to sweep (defaults to MNEMOSYNE_TENANT)
  --all-tenants            Sweep every active tenant, each under its own tenant
                           context
  -n, --limit <n>          Max deliveries per tenant in this pass (default:
                           "100")
  --json                   JSON output
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # The rehearsal: it reports what it WOULD retry and posts to nobody.
  mnemosyne subscription delivery sweep --all-tenants --dry-run
  # The line that goes in the crontab, every five minutes.
  mnemosyne subscription delivery sweep --all-tenants --live --yes --json
  # One firm only, with a smaller batch per pass.
  mnemosyne subscription delivery sweep --tenant 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --limit 50 --live -y
```

## `mnemosyne backup` (alias: respaldo)

```
Usage: mnemosyne backup|respaldo [options] [command]

Logical backups of the whole installation (create, list, verify by rehearsing
the restore, restore) and per-tenant logical exports (export)

Options:
  -h, --help                          display help for command

Commands:
  create|crear [options]              Take a logical dump of the WHOLE
                                      installation, sealed with the key in
                                      BACKUP_KEY_FILE, with its schema-version
                                      manifest
  export|exportar [options]           Logical EXPORT of ONE tenant (or one
                                      entity): consistent, scoped by the
                                      database's own RLS, with a manifest. NOT a
                                      restorable backup. Sealed with the key in
                                      BACKUP_KEY_FILE
  decrypt|descifrar [options] <file>  Open an export with the key in
                                      BACKUP_KEY_FILE and write its content to a
                                      new file; it does not open backups, which
                                      are restored
  list|listar [options]               List known backups and exports with their
                                      date, scope, size, schema version and
                                      whether their hash still matches
  verify|comprobar [options] <file>   Verify a backup against its manifest; with
                                      --restore, rehearse the restore and run
                                      the ledger checks
  restore|restaurar [options] <file>  Restore a backup into a NEW database;
                                      never over an existing one
  help [command]                      display help for command
```

### `mnemosyne backup create` (alias: crear)

```
Usage: mnemosyne backup create|crear [options]

Take a logical dump of the WHOLE installation, sealed with the key in
BACKUP_KEY_FILE, with its schema-version manifest

Options:
  -t, --tenant <id>        NOT here: this dump is not scoped. A per-tenant
                           archive is `mnemosyne backup export --tenant <id>`
  -e, --entity <idOrName>  NOT here: a per-entity archive is `mnemosyne backup
                           export --entity <idOrName>`
  --target <dir>           directory to write into (default: ./respaldos)
  --json                   JSON output
  -h, --help               display help for command
```

### `mnemosyne backup export` (alias: exportar)

```
Usage: mnemosyne backup export|exportar [options]

Logical EXPORT of ONE tenant (or one entity): consistent, scoped by the
database's own RLS, with a manifest. NOT a restorable backup. Sealed with the
key in BACKUP_KEY_FILE

Options:
  -t, --tenant <id>        tenant (firm) to export (defaults to --tenant /
                           MNEMOSYNE_TENANT)
  -e, --entity <idOrName>  narrow it further to one legal entity of that tenant
  --target <dir>           directory to write into (default: ./respaldos)
  --json                   JSON output
  -h, --help               display help for command
```

### `mnemosyne backup decrypt` (alias: descifrar)

```
Usage: mnemosyne backup decrypt|descifrar [options] <file>

Open an export with the key in BACKUP_KEY_FILE and write its content to a new
file; it does not open backups, which are restored

Arguments:
  file                 export to open

Options:
  -o, --output <path>  file to create, readable by its owner only; an existing
                       one is never overwritten
  --json               JSON output
  -y, --yes            skip the confirmation prompt
  -h, --help           display help for command

Example:
  $ mnemosyne backup decrypt ./exports/firm.sealed --output ./firm.ndjson
```

### `mnemosyne backup list` (alias: listar)

```
Usage: mnemosyne backup list|listar [options]

List known backups and exports with their date, scope, size, schema version and
whether their hash still matches

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --target <dir>                           directory to read (default: ./respaldos)
  -h, --help                               display help for command
```

### `mnemosyne backup verify` (alias: comprobar)

```
Usage: mnemosyne backup verify|comprobar [options] <file>

Verify a backup against its manifest; with --restore, rehearse the restore and
run the ledger checks

Arguments:
  file                                     backup file to verify

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --restore                                RESTORE it into a throwaway database and run the ledger checks (the only real proof)
  --strict                                 exit 4 on warnings too
  --allow-unsealed                         with --restore: restore a file that has no seal, made before backups were encrypted; only one you know the origin of
  -h, --help                               display help for command
```

### `mnemosyne backup restore` (alias: restaurar)

```
Usage: mnemosyne backup restore|restaurar [options] <file>

Restore a backup into a NEW database; never over an existing one

Arguments:
  file                     backup file to restore

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --target <database>      name of the NEW database to create and restore into
  --json                   JSON output
  --allow-unsealed         restore a file that has no seal, made before backups
                           were encrypted; only one you know the origin of
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  -h, --help               display help for command
```

## `mnemosyne vault` (alias: boveda)

```
Usage: mnemosyne vault|boveda [options] [command]

The vault of secrets on this machine: the e.firma and the API keys, encrypted

Options:
  -h, --help      display help for command

Commands:
  key|llave       The key file that opens the local-file vault
  help [command]  display help for command
```

### `mnemosyne vault key` (alias: llave)

```
Usage: mnemosyne vault key|llave [options] [command]

The key file that opens the local-file vault

Options:
  -h, --help              display help for command

Commands:
  create|crear [options]  Create a new random key file for the local-file vault;
                          it never overwrites a file and prints only the key id
  rotate|rotar [options]  Encrypt every secret of the local-file vault again
                          under a new key; run it with the API and the jobs
                          stopped
  help [command]          display help for command
```

#### `mnemosyne vault key create` (alias: crear)

```
Usage: mnemosyne vault key create|crear [options]

Create a new random key file for the local-file vault; it never overwrites a
file and prints only the key id

Options:
  -o, --output <file>  the key file to create, an absolute path outside
                       VAULT_DIR; its folder must exist
  -y, --yes            skip the confirmation prompt
  -h, --help           display help for command

Examples:
  mnemosyne vault key create --output /etc/mnemosyne/vault.key

Keep two offline copies of the key file, never beside the backups. A lost key cannot be recovered.
```

#### `mnemosyne vault key rotate` (alias: rotar)

```
Usage: mnemosyne vault key rotate|rotar [options]

Encrypt every secret of the local-file vault again under a new key; run it with
the API and the jobs stopped

Options:
  --new-key-file <file>    the new key file, an absolute path; create it first
                           with `mnemosyne vault key create`
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  mnemosyne vault key rotate --new-key-file /etc/mnemosyne/vault-2.key --dry-run
  mnemosyne vault key rotate --new-key-file /etc/mnemosyne/vault-2.key

VAULT_KEY_FILE names the current key until the rotation ends; then point it to the new one.
If it is interrupted, run the same command again: it goes on where it stopped.
```

## `mnemosyne config` (alias: configuracion)

```
Usage: mnemosyne config|configuracion [options] [command]

The settings of the folder you work in

Options:
  -h, --help                 display help for command

Commands:
  approve|aprobar [options]  Approve, for you alone, the .env of this folder, so
                             that its settings are taken (as direnv allow)
  help [command]             display help for command
```

### `mnemosyne config approve` (alias: aprobar)

```
Usage: mnemosyne config approve|aprobar [options]

Approve, for you alone, the .env of this folder, so that its settings are taken
(as direnv allow)

Options:
  -y, --yes   skip the confirmation prompt
  -h, --help  display help for command

It shows the path of the file and the names of the variables it sets, never a value, and asks.
The approval is for that file with that content: when it changes, it asks again. The .env of the
folder where mnemosyne is installed, and your own ~/.mnemosyne/.env, need no approval.
Without a terminal it needs --yes. To withdraw every approval, delete ~/.mnemosyne/project-approvals.json.
Examples:
  See what the .env of this folder sets, and approve it:
    mnemosyne config approve
  The same for a scheduled job, with the account that runs it and once you have read the file:
    mnemosyne config approve --yes
```

## `mnemosyne report` (alias: reporte)

```
Usage: mnemosyne report|reporte [options] [command]

Financial statements, trial balance, general ledger and ageing

Options:
  -h, --help                         display help for command

Commands:
  trial-balance|balanza              Trial balance
  balance-sheet|balance              Balance sheet
  income-statement|resultados        Income statement
  general-ledger|mayor               General ledger detail
  aged-receivable|antiguedad-cobrar  Aged receivables
  aged-payable|antiguedad-pagar      Aged payables
  view|vista                         The reporting materialized views
                                     (mv_trial_balance,
                                     mv_account_balance_summary)
  help [command]                     display help for command
```

### `mnemosyne report trial-balance` (alias: balanza)

```
Usage: mnemosyne report trial-balance|balanza [options] [command]

Trial balance

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Debits, credits and ending balance by account, with the
                      footing
  help [command]      display help for command
```

#### `mnemosyne report trial-balance show` (alias: ver)

```
Usage: mnemosyne report trial-balance show|ver [options]

Debits, credits and ending balance by account, with the footing

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --level <n>                              roll up to at most this account level (default: every level)
  --exclude-zero                           omit accounts whose ending balance is exactly zero
  -h, --help                               display help for command

Examples:
  # The activity of July 2026, by account, with the footing.
  mnemosyne report trial-balance show --period 2026-07
  # Cumulative to a cutoff date, rolled up to two levels, zero balances omitted.
  mnemosyne report trial-balance show --as-of 2026-07-31 --level 2 --exclude-zero
  # The same figures as CSV, to hand over with the close.
  mnemosyne report trial-balance show --period 2026-07 --format csv --output balanza-2026-07.csv
```

### `mnemosyne report balance-sheet` (alias: balance)

```
Usage: mnemosyne report balance-sheet|balance [options] [command]

Balance sheet

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Assets, liabilities and equity at a cutoff date, in
                      natural sign
  help [command]      display help for command
```

#### `mnemosyne report balance-sheet show` (alias: ver)

```
Usage: mnemosyne report balance-sheet show|ver [options]

Assets, liabilities and equity at a cutoff date, in natural sign

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --compare [basis]                        add the comparative column and the change: prior-year (the default, the close of the prior fiscal year) or prior-period (the close of the period before)
  -h, --help                               display help for command

Examples:
  # Assets, liabilities and equity at the cutoff date, in natural sign.
  mnemosyne report balance-sheet show --as-of 2026-07-31
  # At the end of a fiscal period, as JSON.
  mnemosyne report balance-sheet show --period 2026-07 --json
```

### `mnemosyne report income-statement` (alias: resultados)

```
Usage: mnemosyne report income-statement|resultados [options] [command]

Income statement

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Revenue, expenses and net income for a period; with NIF
                      books, also the comprehensive income
  help [command]      display help for command
```

#### `mnemosyne report income-statement show` (alias: ver)

```
Usage: mnemosyne report income-statement show|ver [options]

Revenue, expenses and net income for a period; with NIF books, also the
comprehensive income

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --compare [basis]                        add the comparative column and the change: prior-year (the default, the same period a year earlier) or prior-period (the period of the same length just before)
  -h, --help                               display help for command

Examples:
  # Revenue, expenses and net income for one month (with NIF books, the comprehensive income too).
  mnemosyne report income-statement show --period 2026-07
  # The first half of the year, as markdown for the board pack.
  mnemosyne report income-statement show --since 2026-01-01 --until 2026-06-30 --format md
```

### `mnemosyne report general-ledger` (alias: mayor)

```
Usage: mnemosyne report general-ledger|mayor [options] [command]

General ledger detail

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Posted movements line by line, filterable by account and
                      date
  help [command]      display help for command
```

#### `mnemosyne report general-ledger show` (alias: ver)

```
Usage: mnemosyne report general-ledger show|ver [options]

Posted movements line by line, filterable by account and date

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <code>                         restrict to one account (code or id)
  -h, --help                               display help for command

Examples:
  # Every posted movement of the peso bank account during July 2026.
  mnemosyne report general-ledger show --account 1111 --period 2026-07
  # The receivables control account over a date range, as CSV.
  mnemosyne report general-ledger show --account 1120 --since 2026-07-01 --until 2026-07-31 --format csv
```

### `mnemosyne report aged-receivable` (alias: antiguedad-cobrar)

```
Usage: mnemosyne report aged-receivable|antiguedad-cobrar [options] [command]

Aged receivables

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Open customer invoices by age bucket, with the amount
                      still due
  help [command]      display help for command
```

#### `mnemosyne report aged-receivable show` (alias: ver)

```
Usage: mnemosyne report aged-receivable show|ver [options]

Open customer invoices by age bucket, with the amount still due

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # What customers owe, bucketed by age, as of today.
  mnemosyne report aged-receivable show
  # As of the close date, as CSV for the AR working paper.
  mnemosyne report aged-receivable show --as-of 2026-07-31 --format csv
```

### `mnemosyne report aged-payable` (alias: antiguedad-pagar)

```
Usage: mnemosyne report aged-payable|antiguedad-pagar [options] [command]

Aged payables

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Open vendor bills by age bucket, with the amount still due
  help [command]      display help for command
```

#### `mnemosyne report aged-payable show` (alias: ver)

```
Usage: mnemosyne report aged-payable show|ver [options]

Open vendor bills by age bucket, with the amount still due

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # What we owe vendors, bucketed by age, as of today.
  mnemosyne report aged-payable show
  # As of the close date, as CSV for the AP working paper.
  mnemosyne report aged-payable show --as-of 2026-07-31 --format csv
```

### `mnemosyne report view` (alias: vista)

```
Usage: mnemosyne report view|vista [options] [command]

The reporting materialized views (mv_trial_balance, mv_account_balance_summary)

Options:
  -h, --help                  display help for command

Commands:
  show|ver [options]          Whether each reporting view still agrees with the
                              ledger, and by how much
  sync|sincronizar [options]  Rebuild the reporting materialized views from the
                              ledger (firm-wide)
  help [command]              display help for command
```

#### `mnemosyne report view show` (alias: ver)

```
Usage: mnemosyne report view show|ver [options]

Whether each reporting view still agrees with the ledger, and by how much

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Whether each reporting view still agrees with the ledger, and by how much.
  mnemosyne report view show
  # As JSON, to gate a pipeline on the drift.
  mnemosyne report view show --json
```

#### `mnemosyne report view sync` (alias: sincronizar)

```
Usage: mnemosyne report view sync|sincronizar [options]

Rebuild the reporting materialized views from the ledger (firm-wide)

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --view <name...>                         which views to rebuild (default: all of mv_trial_balance, mv_account_balance_summary)
  --no-concurrently                        rebuild with an exclusive lock; needed only for a never-populated view
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  # Rebuild every reporting view from the ledger. It is firm-wide, not per entity.
  mnemosyne report view sync
  # Only the trial balance view, with an exclusive lock — needed the first time.
  mnemosyne report view sync --view mv_trial_balance --no-concurrently
```

## `mnemosyne ledger` (alias: mayor)

```
Usage: mnemosyne ledger|mayor [options] [command]

The general ledger itself: integrity checks, stale drafts, auxiliaries and
balances

Options:
  -h, --help                  display help for command

Commands:
  check|verificar [options]   Named ledger checks; with no flag runs the
                              blocking ones and exits 4 on findings
  stale-draft|borrador-viejo  Draft journal entries that have sat unposted too
                              long
  subcent|subcentavo          Balances posted with a fraction of a cent: the
                              census, and the adjusting draft
  auxiliary|auxiliar          Account auxiliary: beginning balance, movements,
                              ending — the SAT XC shape
  balance|saldo               One account balance decomposed by period, with the
                              period status
  help [command]              display help for command
```

### `mnemosyne ledger check` (alias: verificar)

```
Usage: mnemosyne ledger check|verificar [options]

Named ledger checks; with no flag runs the blocking ones and exits 4 on findings

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --strict                                 treat warnings as blocking (exit 4)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --check <names>                          checks to run, comma-separated (available: balance, audit-trail, continuity, year-sweep; empty lists them)
  --account <code>                         scope the balance check to one account
  --period <expr>                          scope the balance check to one fiscal period: 2026-07, its id, or part of its name
  -h, --help                               display help for command

Examples:
  # The blocking checks; exit 4 if anything is found.
  mnemosyne ledger check
  # One named check, scoped to a single account and period.
  mnemosyne ledger check --check balance --account 1120 --period 2026-07
  # Every check, with warnings blocking too.
  mnemosyne ledger check --check balance,audit-trail,continuity,year-sweep --strict
```

### `mnemosyne ledger stale-draft` (alias: borrador-viejo)

```
Usage: mnemosyne ledger stale-draft|borrador-viejo [options] [command]

Draft journal entries that have sat unposted too long

Options:
  -h, --help             display help for command

Commands:
  list|listar [options]  Drafts older than N days — the number-one blocker of
                         every close checklist
  help [command]         display help for command
```

#### `mnemosyne ledger stale-draft list` (alias: listar)

```
Usage: mnemosyne ledger stale-draft list|listar [options]

Drafts older than N days — the number-one blocker of every close checklist

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --days <n>                               minimum age in days (default: "30")
  --period <expr>                          only drafts dated into this fiscal period: 2026-07, its id, or part of its name
  -h, --help                               display help for command

Examples:
  # Drafts sitting unposted for more than 30 days.
  mnemosyne ledger stale-draft list
  # Older than a week and dated into one period, as CSV.
  mnemosyne ledger stale-draft list --days 7 --period 2026-07 --format csv
```

### `mnemosyne ledger subcent` (alias: subcentavo)

```
Usage: mnemosyne ledger subcent|subcentavo [options] [command]

Balances posted with a fraction of a cent: the census, and the adjusting draft

Options:
  -h, --help                  display help for command

Commands:
  list|listar [options]       Each account whose balance holds a fraction of a
                              cent, with the fraction and the months whose
                              rounded trial balance does not square, and each
                              parent account whose months fail only with its
                              subaccounts summed; reads only
  correct|corregir [options]  Leaves ONE adjusting draft, a line per account, in
                              the first period that still admits entries; a
                              person posts it with entry post
  help [command]              display help for command
```

#### `mnemosyne ledger subcent list` (alias: listar)

```
Usage: mnemosyne ledger subcent list|listar [options]

Each account whose balance holds a fraction of a cent, with the fraction and the
months whose rounded trial balance does not square, and each parent account
whose months fail only with its subaccounts summed; reads only

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  Every account whose balance holds a fraction of a cent, and the months that no longer square:
    mnemosyne ledger subcent list
  The same census for a script:
    mnemosyne ledger subcent list --json
```

#### `mnemosyne ledger subcent correct` (alias: corregir)

```
Usage: mnemosyne ledger subcent correct|corregir [options]

Leaves ONE adjusting draft, a line per account, in the first period that still
admits entries; a person posts it with entry post

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -y, --yes                                skip the confirmation prompt
  -h, --help                               display help for command

Examples:
  One adjusting draft for what the census names; a person then reviews it and posts it with entry post:
    mnemosyne ledger subcent correct
```

### `mnemosyne ledger auxiliary` (alias: auxiliar)

```
Usage: mnemosyne ledger auxiliary|auxiliar [options] [command]

Account auxiliary: beginning balance, movements, ending — the SAT XC shape

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  One account, one period: beginning → every movement →
                      ending
  help [command]      display help for command
```

#### `mnemosyne ledger auxiliary show` (alias: ver)

```
Usage: mnemosyne ledger auxiliary show|ver [options]

One account, one period: beginning → every movement → ending

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <code>                         account code
  --period <expr>                          fiscal period: 2026-07, its id, or an unambiguous part of its name
  -h, --help                               display help for command

Examples:
  # One account, one period: beginning balance, every movement, ending balance.
  mnemosyne ledger auxiliary show --account 1120 --period 2026-07
  # The payables account in the same shape, as CSV for the auditor.
  mnemosyne ledger auxiliary show --account 2110 --period 2026-07 --format csv
```

### `mnemosyne ledger balance` (alias: saldo)

```
Usage: mnemosyne ledger balance|saldo [options] [command]

One account balance decomposed by period, with the period status

Options:
  -h, --help          display help for command

Commands:
  show|ver [options]  Beginning, debits, credits and ending per period for one
                      account
  help [command]      display help for command
```

#### `mnemosyne ledger balance show` (alias: ver)

```
Usage: mnemosyne ledger balance show|ver [options]

Beginning, debits, credits and ending per period for one account

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --account <code>                         account code or id
  --as-of <date>                           only the period containing this date (YYYY-MM-DD)
  --period <expr>                          only this period: 2026-07, its id, or part of its name
  --dim <name>                             per-dimension breakdown (not available: the dimension family does not exist yet)
  -h, --help                               display help for command

Examples:
  # One account decomposed by period, with each period's status.
  mnemosyne ledger balance show --account 1111
  # Only the period that contains a date.
  mnemosyne ledger balance show --account 1111 --as-of 2026-07-31
```

## `mnemosyne cfdi`

```
Usage: mnemosyne cfdi [options] [command]

The CFDI mirror: list, inspect, SAT status, the classifier trail, and posting an
issued CFDI

Options:
  -h, --help                          display help for command

Commands:
  list|listar [options]               The mirror, filtered by direction, type,
                                      status and date
  show|ver [options] <uuid>           One CFDI: header, lines, taxes and SAT
                                      status; --format xml prints the exact
                                      bytes
  status|estatus                      SAT status of the mirror (public
                                      ConsultaCFDIService; no e.firma involved)
  explain|explicar [options] <uuid>   WHY it was recorded the way it was: case,
                                      facts and decisions the classifier left
  post|contabilizar [options] <uuid>  Post a CFDI this entity issued to
                                      receivables: the customer invoice with its
                                      UUID, and its entry
  help [command]                      display help for command
```

### `mnemosyne cfdi list` (alias: listar)

```
Usage: mnemosyne cfdi list|listar [options]

The mirror, filtered by direction, type, status and date

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --period <expr>                          period selector: 2026-07, 2026-Q3, FY2026, 2026-01..2026-06
  --since <date>                           inclusive lower bound (YYYY-MM-DD)
  --until <date>                           inclusive upper bound (YYYY-MM-DD)
  --as-of <date>                           valuation/balance date (YYYY-MM-DD)
  --date-basis <document|posting|value>    which date the filters apply to (default: "posting")
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --direction <d>                          emitido, recibido or ajeno (derived against the RFC of the entity)
  --type <t>                               filter by document_type, for example cfdi_ingreso, cfdi_egreso or cfdi_pago
  -h, --help                               display help for command

Examples:
  # Everything this entity issued during July 2026.
  mnemosyne cfdi list --direction emitido --since 2026-07-01 --until 2026-07-31
  # Received payment receipts (REP) only, as CSV.
  mnemosyne cfdi list --direction recibido --type cfdi_pago --format csv
```

### `mnemosyne cfdi show` (alias: ver)

```
Usage: mnemosyne cfdi show|ver [options] <uuid>

One CFDI: header, lines, taxes and SAT status; --format xml prints the exact
bytes

Arguments:
  uuid                                         CFDI UUID (timbre fiscal)

Options:
  -e, --entity <idOrName>                      legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                            tenant (firm) whose data to scope to
  -u, --user <email>                           acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md|xml>  output format (default: "table")
  --json                                       shorthand for --format json
  -o, --output <path>                          write to a file instead of stdout
  --fields [names]                             comma-separated columns; with no value, lists the available ones
  -q, --quiet                                  identifiers only, one per line, for piping
  -h, --help                                   display help for command

Examples:
  # Header, lines, taxes and the SAT status held in the mirror.
  mnemosyne cfdi show 3F2504E0-4F89-11D3-9A0C-0305E82C3301
  # The exact bytes as they arrived, to verify the seal outside this system.
  mnemosyne cfdi show 3F2504E0-4F89-11D3-9A0C-0305E82C3301 --format xml
```

### `mnemosyne cfdi status` (alias: estatus)

```
Usage: mnemosyne cfdi status|estatus [options] [command]

SAT status of the mirror (public ConsultaCFDIService; no e.firma involved)

Options:
  -h, --help                  display help for command

Commands:
  show|ver [options] <uuid>   Estado, EsCancelable and EstatusCancelacion as the
                              SAT last answered
  sync|sincronizar [options]  Re-check the whole mirror against the SAT: stale
                              or never-consulted first
  help [command]              display help for command
```

#### `mnemosyne cfdi status show` (alias: ver)

```
Usage: mnemosyne cfdi status show|ver [options] <uuid>

Estado, EsCancelable and EstatusCancelacion as the SAT last answered

Arguments:
  uuid                                     CFDI UUID

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --refresh                                ask the SAT now and update the sat_* cache of the document
  -h, --help                               display help for command

Examples:
  # What the SAT last answered about this CFDI, from the cache.
  mnemosyne cfdi status show 3F2504E0-4F89-11D3-9A0C-0305E82C3301
  # Ask the SAT now and update the cache with the answer.
  mnemosyne cfdi status show 3F2504E0-4F89-11D3-9A0C-0305E82C3301 --refresh
```

#### `mnemosyne cfdi status sync` (alias: sincronizar)

```
Usage: mnemosyne cfdi status sync|sincronizar [options]

Re-check the whole mirror against the SAT: stale or never-consulted first

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -n, --limit <n>          maximum CFDIs to consult in this run (default: "100")
  --stale-hours <h>        a consultation older than this is stale (default:
                           "24")
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # Which CFDIs would be consulted, calling nothing at all.
  mnemosyne cfdi status sync --dry-run
  # Really consult the SAT for the 50 stalest; --live is what leaves the sandbox.
  mnemosyne cfdi status sync --limit 50 --stale-hours 24 --live --yes
```

### `mnemosyne cfdi explain` (alias: explicar)

```
Usage: mnemosyne cfdi explain|explicar [options] <uuid>

WHY it was recorded the way it was: case, facts and decisions the classifier
left

Arguments:
  uuid                                     CFDI UUID

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Why the classifier recorded it the way it did: case, facts and decisions.
  mnemosyne cfdi explain 3F2504E0-4F89-11D3-9A0C-0305E82C3301
  # The same, as JSON, to attach to the working paper.
  mnemosyne cfdi explain 3F2504E0-4F89-11D3-9A0C-0305E82C3301 --json
```

### `mnemosyne cfdi post` (alias: contabilizar)

```
Usage: mnemosyne cfdi post|contabilizar [options] <uuid>

Post a CFDI this entity issued to receivables: the customer invoice with its
UUID, and its entry

Arguments:
  uuid                     UUID of a CFDI this entity issued, as cfdi list
                           prints it

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --account <code>         revenue account, by code or id, of every concept with
                           no account of its own
  --json                   one row: invoice number, status, amount due, entry
                           number and dry_run; for an issued credit note, also
                           its number
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  not needed: this command already deduplicates on the
                           state it writes; accepted and ignored
  -h, --help               display help for command

Examples:
  # The invoice and the entry it would write, writing nothing.
  mnemosyne cfdi post 3F2504E0-4F89-11D3-9A0C-0305E82C3301 --dry-run
  # Post it, with 4200 as the revenue account of every concept not coded on its own.
  mnemosyne cfdi post 3F2504E0-4F89-11D3-9A0C-0305E82C3301 --account 4200 --yes
```

## `mnemosyne rep`

```
Usage: mnemosyne rep [options] [command]

Payment receipts (REP): what is missing one, and the parked ones to retry

Options:
  -h, --help                     display help for command

Commands:
  missing|faltante               Payments and collections whose REP has not
                                 arrived or been issued
  reconcile|conciliar [options]  Retry the parked REPs (needs_review): safe to
                                 repeat, resolved nodes are skipped
  help [command]                 display help for command
```

### `mnemosyne rep missing` (alias: faltante)

```
Usage: mnemosyne rep missing|faltante [options] [command]

Payments and collections whose REP has not arrived or been issued

Options:
  -h, --help             display help for command

Commands:
  list|listar [options]  received: paid PPD bills without the supplier REP (the
                         REP supports the VAT credit); issued: our collections
                         without a REP
  help [command]         display help for command
```

#### `mnemosyne rep missing list` (alias: listar)

```
Usage: mnemosyne rep missing list|listar [options]

received: paid PPD bills without the supplier REP (the REP supports the VAT
credit); issued: our collections without a REP

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  -n, --limit <n>                          maximum rows to return
  --offset <n>                             skip this many rows
  -s, --status <state...>                  filter by lifecycle state (repeatable)
  -a, --all                                no default limit; include archived and closed
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  --direction <d>                          received (default) or issued (default: "received")
  --min-amount <n>                         only payments at or above this amount
  -h, --help                               display help for command
```

### `mnemosyne rep reconcile` (alias: conciliar)

```
Usage: mnemosyne rep reconcile|conciliar [options]

Retry the parked REPs (needs_review): safe to repeat, resolved nodes are skipped

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  -n, --limit <n>          maximum parked REPs to retry (default: "50")
  --dry-run                list what would be retried, retry nothing
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command
```

## `mnemosyne ai` (alias: ia)

```
Usage: mnemosyne ai|ia [options] [command]

Metrics and calibration of the accounting agent

Options:
  -h, --help                    display help for command

Commands:
  stats|estadisticas [options]  Approval by confidence bucket,
                                confidence-vs-reality delta, cost and events
  help [command]                display help for command
```

### `mnemosyne ai stats` (alias: estadisticas)

```
Usage: mnemosyne ai stats|estadisticas [options]

Approval by confidence bucket, confidence-vs-reality delta, cost and events

Options:
  -e, --entity <idOrName>                  legal entity to operate on (defaults to the active one)
  -t, --tenant <id>                        tenant (firm) whose data to scope to
  -u, --user <email>                       acting user, for attribution and permissions
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command
```

## `mnemosyne usage` (alias: uso)

```
Usage: mnemosyne usage|uso [options]

Token usage and estimated cost from the local ledger (no API calls)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --since <window>         Window: Nd (e.g. 7d, 30d) or YYYY-MM-DD
  --by <dimension>         Group by: model, provider, day, session (default:
                           "model")
  --json                   JSON output
  -h, --help               display help for command
```

## `mnemosyne status` (alias: estado)

```
Usage: mnemosyne status|estado [options]

Health snapshot: config, live provider probes, database and RLS (redacted,
shareable)

Options:
  --all              Probe every configured profile, not only the active
                     failover chain
  -t, --tenant <id>  Tenant (for the RLS-active check)
  --json             JSON output (same redacted structure, for support tickets)
  --strict           Also exit 1 when any provider probe fails or is skipped (by
                     default only database unreachability fails the command)
  -h, --help         display help for command
```

## `mnemosyne jobs` (alias: tareas)

```
Usage: mnemosyne jobs|tareas [options] [command]

Persisted scheduled agent tasks (all output is reviewable drafts, never direct
writes)

Options:
  -h, --help                            display help for command

Commands:
  list [options]                        List the scheduled jobs of this entity
  create [options]                      Create a scheduled job
  adopt|adoptar [options] [jobId]       Adopt a job: with jobs.run_due set to
                                        "adopted" in ~/.mnemosyne/config.json,
                                        jobs run-due runs only the jobs you
                                        adopted
  unadopt|desadoptar [options] <jobId>  Stop adopting a job: with jobs.run_due
                                        set to "adopted", jobs run-due no longer
                                        runs it
  enable [options] <jobId>              Enable a job (resets its failure counter
                                        and recomputes the next run)
  disable [options] <jobId>             Disable a job (it stays configured; runs
                                        stop)
  run-due [options]                     Tick entry point: claim and run every
                                        due job (call this from cron/launchd;
                                        --live enables the external reads)
  history [options]                     Execution log (most recent first)
  help [command]                        display help for command
```

### `mnemosyne jobs list`

```
Usage: mnemosyne jobs list [options]

List the scheduled jobs of this entity

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -h, --help               display help for command
```

### `mnemosyne jobs create`

```
Usage: mnemosyne jobs create [options]

Create a scheduled job

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --name <name>            Job name (unique per entity)
  --kind <kind>            Job kind: close_verification | cfdi_reconciliation |
                           ar_reminders
  --schedule <cron>        5-field cron expression, e.g. "0 2 * * *" (nightly at
                           02:00)
  --max-failures <n>       Auto-disable after N consecutive failures (default 3)
  --user <email>           Who creates the job (audit)
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # A nightly close check at 02:00; it is adopted for you as it is created.
  mnemosyne jobs create --name nightly-close --kind close_verification --schedule "0 2 * * *"
```

### `mnemosyne jobs adopt` (alias: adoptar)

```
Usage: mnemosyne jobs adopt|adoptar [options] [jobId]

Adopt a job: with jobs.run_due set to "adopted" in ~/.mnemosyne/config.json,
jobs run-due runs only the jobs you adopted

Arguments:
  jobId                    Job id (omit it with --list)

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  --list                   List the jobs you adopted in this entity, and the
                           value of jobs.run_due
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Adopt a job of this entity: with "jobs": { "run_due": "adopted" } in
  # ~/.mnemosyne/config.json, your jobs run-due runs only the jobs you adopted.
  mnemosyne jobs adopt 00000000-0000-4000-8000-000000000001
  # The jobs you adopted here, and the value of jobs.run_due.
  mnemosyne jobs adopt --list
```

### `mnemosyne jobs unadopt` (alias: desadoptar)

```
Usage: mnemosyne jobs unadopt|desadoptar [options] <jobId>

Stop adopting a job: with jobs.run_due set to "adopted", jobs run-due no longer
runs it

Arguments:
  jobId                    Job id

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Stop adopting a job: with jobs.run_due set to "adopted", your tick no longer runs it.
  mnemosyne jobs unadopt 00000000-0000-4000-8000-000000000001
```

### `mnemosyne jobs enable`

```
Usage: mnemosyne jobs enable [options] <jobId>

Enable a job (resets its failure counter and recomputes the next run)

Arguments:
  jobId                    Job id

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Re-enable a job its failure limit disabled.
  mnemosyne jobs enable 00000000-0000-4000-8000-000000000001
```

### `mnemosyne jobs disable`

```
Usage: mnemosyne jobs disable [options] <jobId>

Disable a job (it stays configured; runs stop)

Arguments:
  jobId                    Job id

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command

Examples:
  # Stop a job's runs and keep its configuration.
  mnemosyne jobs disable 00000000-0000-4000-8000-000000000001
```

### `mnemosyne jobs run-due`

```
Usage: mnemosyne jobs run-due [options]

Tick entry point: claim and run every due job (call this from cron/launchd;
--live enables the external reads)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  NOT honored by this command yet: a retry writes again
                           instead of returning the recorded result
  --live                   perform the real external effect (default is the
                           sandbox endpoint)
  -h, --help               display help for command

Examples:
  # What this tick would run, and skip, claiming nothing.
  mnemosyne jobs run-due --dry-run
  # The tick for cron/launchd, with the reads against the client's external system.
  mnemosyne jobs run-due --live
Which due jobs it runs on your credential is jobs.run_due in ~/.mnemosyne/config.json:
"adopted" (only the jobs you adopted) or "all" (every due job of the entity).
```

### `mnemosyne jobs history`

```
Usage: mnemosyne jobs history [options]

Execution log (most recent first)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --job <jobId>            Only this job
  --limit <n>              Rows to show (default 20)
  -h, --help               display help for command
```

## `mnemosyne skills` (alias: habilidades)

```
Usage: mnemosyne skills|habilidades [options] [command]

Firm skills: list, review staged changes, view content

Options:
  -h, --help        display help for command

Commands:
  list [options]    Visible skills and how many staged changes await review
  drafts [options]  Review staged skill changes: diff + trust-scan report,
                    approve or reject
  view <name>       Print one skill's SKILL.md
  help [command]    display help for command
```

### `mnemosyne skills list`

```
Usage: mnemosyne skills list [options]

Visible skills and how many staged changes await review

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --json                   JSON output
  -h, --help               display help for command
```

### `mnemosyne skills drafts`

```
Usage: mnemosyne skills drafts [options]

Review staged skill changes: diff + trust-scan report, approve or reject

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -u, --user <email>       Reviewer
  --accept-risk            Allow approving drafts the trust scanner flagged
                           (recorded in the audit trail)
  --override-drift         Approve even if the skill file drifted from the draft
                           diff base (recorded in the audit trail)
  --json                   List pending drafts as JSON (no interactive review)
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command
```

### `mnemosyne skills view`

```
Usage: mnemosyne skills view [options] <name>

Print one skill's SKILL.md

Arguments:
  name        Skill name

Options:
  -h, --help  display help for command
```

## `mnemosyne webhooks` (alias: ganchos)

```
Usage: mnemosyne webhooks|ganchos [options] [command]

Inbound webhook tokens: a delivery that carries one is recorded and nothing else
happens (no agent is woken)

Options:
  -h, --help                           display help for command

Commands:
  create|crear [options] <name>        Create a webhook token (the raw token is
                                       shown ONCE and never stored)
  list|listar [options]                List webhook tokens (names and usage —
                                       never token values)
  disable|desactivar [options] <name>  Disable a webhook token (deliveries with
                                       it start failing with 401)
  deliveries|entregas [options]        Recent inbound deliveries: status, drafts
                                       created and suspicion flags
  help [command]                       display help for command
```

### `mnemosyne webhooks create` (alias: crear)

```
Usage: mnemosyne webhooks create|crear [options] <name>

Create a webhook token (the raw token is shown ONCE and never stored)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --source <kind>          Source kind: bank_notification, sat_mailbox, generic
                           (default: "generic")
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command
```

### `mnemosyne webhooks list` (alias: listar)

```
Usage: mnemosyne webhooks list|listar [options]

List webhook tokens (names and usage — never token values)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  --json                   JSON output
  -h, --help               display help for command
```

### `mnemosyne webhooks disable` (alias: desactivar)

```
Usage: mnemosyne webhooks disable|desactivar [options] <name>

Disable a webhook token (deliveries with it start failing with 401)

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -y, --yes                skip the confirmation prompt
  -h, --help               display help for command
```

### `mnemosyne webhooks deliveries` (alias: entregas)

```
Usage: mnemosyne webhooks deliveries|entregas [options]

Recent inbound deliveries: status, drafts created and suspicion flags

Options:
  -e, --entity <idOrName>  Legal entity (id, RFC or name fragment)
  -t, --tenant <id>        Tenant
  -n, --limit <n>          Rows to show (1-200) (default: "20")
  --json                   JSON output
  -h, --help               display help for command
```

## `mnemosyne init` (alias: configurar)

```
Usage: mnemosyne init|configurar [options]

Guided setup: infrastructure, entity, users, AI provider, and your books

Options:
  --status               Only show the status, configure nothing
  --section <id>         Configure a single section
                         (language|infra|identity|users|ai|policies|import)
  -y, --yes              Non-interactive: use defaults and flags, ask nothing
  -t, --tenant <id>      Tenant
  --entity <name>        Name of the legal entity to create
  --rfc <rfc>            RFC/EIN of the entity
  --country <country>    MX | USA
  --currency <currency>  Functional currency
  --provider <name>      Default AI provider
  --model <model>        Provider model
  -u, --user <email>     Email of the user to create
  -h, --help             display help for command

.env: ./.env wins over ~/.mnemosyne/.env. With neither, init asks (default ./.env in a checkout,
~/.mnemosyne/.env elsewhere); without a terminal it applies the same rule.
```

## `mnemosyne close` (alias: cierre)

```
Usage: mnemosyne close|cierre [options]

Month-end close: checks what is missing and closes the period

Options:
  -e, --entity <idOrName>  legal entity to operate on (defaults to the active
                           one)
  -t, --tenant <id>        tenant (firm) whose data to scope to
  -u, --user <email>       acting user, for attribution and permissions
  --period <expr>          Period to close: 2026-08, its id, or an unambiguous
                           part of its name (default: the oldest open one)
  -l, --list               List closable periods and exit
  --check                  Only check readiness, never close
  --hard                   Hard close (irreversible) instead of soft close
  --reason <text>          why this close happens now; recorded in the audit
                           trail
  --json                   JSON output for scripts
  -y, --yes                skip the confirmation prompt
  --dry-run                compute and show the full effect; write nothing and
                           call nothing external
  --idempotency-key <key>  client dedupe key, stored on success: a retry with
                           the same key and payload returns the recorded result
  -h, --help               display help for command

Examples:
  # What is still missing before the oldest open period can be closed.
  mnemosyne close --check
  # The periods that can be closed right now, and nothing else.
  mnemosyne close --list
  # Soft-close one month.
  mnemosyne close --period 2026-07 --reason "Cierre mensual de julio"
  # Hard-close a month. It is irreversible: see it first.
  mnemosyne close --period 2026-11 --hard --reason "Cierre definitivo de noviembre" --dry-run
  # The annual close is the hard close of the year-end adjustments period (13):
  # it posts the closing entries. 2026-12 is refused because December shares
  # it, so name period 13 by its full name or its id.
  mnemosyne close --period "Year-end adjustments 2026" --hard --reason "Cierre anual 2026" --dry-run
```

## `mnemosyne web`

```
Usage: mnemosyne web [options] [command]

The browser board: a read-only gateway in front of the API

Options:
  -h, --help               display help for command

Commands:
  start|iniciar [options]  Starts the web gateway, which holds the browser
                           session and relays reads to /v1; runs until Ctrl+C
                           (production runs node dist/gateway/main.js instead)
  help [command]           display help for command
```

### `mnemosyne web start` (alias: iniciar)

```
Usage: mnemosyne web start|iniciar [options]

Starts the web gateway, which holds the browser session and relays reads to /v1;
runs until Ctrl+C (production runs node dist/gateway/main.js instead)

Options:
  --port <n>                               Port to listen on (default: GATEWAY_PORT, else 8080)
  --host <addr>                            Address to listen on (default: GATEWAY_HOST, else 127.0.0.1)
  --api-url <url>                          Origin of the API it relays to (default: GATEWAY_API_URL)
  --public-origin <url>                    Origin the browser opens, which the gateway answers under (default: GATEWAY_PUBLIC_ORIGIN)
  --format <table|json|ndjson|csv|tsv|md>  output format (default: "table")
  --json                                   shorthand for --format json
  -o, --output <path>                      write to a file instead of stdout
  --fields [names]                         comma-separated columns; with no value, lists the available ones
  -q, --quiet                              identifiers only, one per line, for piping
  -h, --help                               display help for command

Examples:
  # Serve the board with the GATEWAY_* and AUTH_OIDC_* settings of this environment.
  mnemosyne web start
  # Another port, relaying to an API that runs on this machine. The browser
  # has to reach the gateway at its public origin, so that moves too.
  mnemosyne web start --port 8081 --public-origin http://localhost:8081 --api-url http://127.0.0.1:3000
```

## `mnemosyne completion` (alias: completado)

```
Usage: mnemosyne completion|completado [options] [shell]

Print a shell completion script (bash, zsh) on stdout

Arguments:
  shell       Shell to generate for: bash or zsh

Options:
  -h, --help  display help for command

Examples:
  mnemosyne completion bash > /usr/local/etc/bash_completion.d/mnemosyne
  mnemosyne completion zsh > "${fpath[1]}/_mnemosyne"

The script is generated from the installed command tree, so it covers
the Spanish aliases too. Regenerate it after every upgrade.
```

