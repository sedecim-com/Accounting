# Identity, access and tenant isolation

## The access model (three principals)
- **Accountants** → REST API with OIDC: they sign in with the firm's identity
  provider (Google, Microsoft Entra, Okta, Auth0, Keycloak, Zitadel, Cognito…),
  zero database credentials. This is ~95% of usage.
- **Ingestion cron / automations** → API with a service-account user, narrow
  permissions.
- **Operator (CLI)** → direct Postgres connection as `mnemosine_app`, a
  least-privilege role (DML only, subject to row-level security, can never
  bypass it). Remote databases go through TLS or an SSH tunnel (see the
  `connectivity` topic).

## Tenant isolation (row-level security)
Every tenant-scoped table has a Postgres RLS policy enforced with FORCE (even
the table owner is filtered) and it FAILS CLOSED: with no tenant context the
database returns ZERO rows — it never errors, it just sees nothing. Four tables
are excluded on purpose: `users` and `sessions` (the authentication path has to
read them BEFORE it knows which tenant the caller belongs to), `tenants` (the
root of the hierarchy) and `migrations`. Context is set per command with the
global flag `-T, --tenant <uuid>` or the `MNEMOSINE_TENANT` env var; once an
entity is resolved, its tenant becomes the context automatically.

## Symptoms → what to tell the human
- **"No entities visible" / empty lists that should have data** → tenant
  context is missing. Fix: pass `--tenant <uuid>` or set `MNEMOSINE_TENANT`.
  With a single-tenant install, suggest exporting it in `.env`.
- **`permission denied for table …`** → the app role lost grants on a newly
  created table (happens if a migration ran under the wrong role). Fix: run
  `npm run migrate` — it re-applies RLS policies AND self-healing grants after
  every migration.
- **`doctor` warns the connected role has BYPASSRLS** → the CLI is connected
  as a superuser or a managed provider's default role (Neon does this).
  Isolation is OFF for that connection. Fix: connect `DATABASE_URL` as
  `mnemosine_app`.
- **review asks for `--user`** → nobody is signed in and the tenant has more
  than one active user, so reviewer attribution cannot be guessed. Every
  approval is an audit event (read it back with `mnemosine audit list`); ask
  WHO is approving and pass `--user <email>`.
- **`--user` rejected: "your session is X and --user says Y"** → the flag can
  RESTRICT but never SUBSTITUTE the authenticated subject. Naming yourself is
  accepted; naming anyone else is refused, because the fact would be attributed
  to someone who did not do it and the audit trail is append-only. To act as
  someone else, sign in as them.
- **a write fails asking for `mnemosine login`** → this deployment configured a
  provider (`AUTH_OIDC_ISSUER` + `AUTH_OIDC_AUDIENCE`, or `AUTH_OIDC_ISSUER` +
  `AUTH_OIDC_CLIENT_ID` with `AUTH_OIDC_PROVIDER=cognito`), so attribution requires
  a live session: `--user` on its own is a claim, not an identity. An expired
  or foreign-issuer session fails the same way instead of quietly falling back
  to the flag. With NO provider configured the flag still works, and stderr
  says once per process that the attribution is DECLARED, not authenticated.

## Database roles
- `mnemosine_app` — what `DATABASE_URL` should use: SELECT/INSERT/UPDATE/DELETE
  only, no DDL, no ownership, NOBYPASSRLS. All CLI/API traffic. With one
  exception, on the APPEND-ONLY tables — `audit_log`,
  `fiscal_credential_access_log`, `closing_packs` (the sealed close
  dossier), `income_tax_annual_inputs`, `income_tax_annual_return_totals` and
  `income_tax_returns_without_coefficient` (the annual-return figures of the
  provisional ISR, and the returns that gave no profit coefficient), `sat_download_packages` (the SAT packages exactly as
  delivered, the only copy once they expire) and the record of filed returns
  — `filed_tax_returns`, `filed_tax_return_credits` and `tax_balance_uses`,
  where an amended return is a new row linked to the one it replaces —,
  `journal_entry_payment_traces` (the trace `entry trace record` gives a typed
  bank entry, kept as recorded; MNE-001-595),
  `migration_source_files` (the CatalogoCuentas and BalanzaComprobacion files
  of `chart import` and `opening-balance import`, exactly as read), and
  `inventory_movements` (the item subledger, where each movement keeps the
  cost it posted and a later difference is a `recost` row; #1464, no command
  writes it yet), and `payroll_opening_ytd` (the US wages a worker was paid
  in the year before the system, which the yearly caps count; a correction
  is a new row and the latest is in force; #1515),
  `employee_benefit_terms` (a worker's own aguinaldo days, vacation premium
  and extra vacation days, dated; a change is a new row; #1502), and
  `year_close_attestations` (the going concern, subsequent events and
  inflationary environment attestations a person signs before the year is
  sealed; signing again adds a row; MNE-001-869) —, where UPDATE, DELETE and TRUNCATE are revoked and a trigger
  refuses them anyway, reaching the schema owner too. A correction there is a
  new row, never a rewrite. The two layers live in different places: the
  trigger is created by the table's migration and nothing re-creates it if
  someone drops it; the privileges are re-applied by
  `src/database/rls-policies.sql` after every `npm run migrate` and by
  `scripts/provision-roles.sql` when roles are re-provisioned, and a criterion
  fails if those two lists and the triggers stop agreeing. A second list, the LAW
  tables: the application adds dated rows to `legal_parameters`, `inpc_serie`
  and `mx_isn_tasas_estatales` and does not rewrite them, and it only reads
  `tax_tables` and `tax_parameters`. A wrong figure there is corrected by
  whoever administers the installation, or by a migration, with the procedure
  of docs/RUNBOOK.md («Corregir una cifra de ley»), never by a command.
- `mnemosine_owner` — schema owner, used ONLY by migrations via
  `MIGRATION_DATABASE_URL` (falls back to `DATABASE_URL` if unset).
- `mnemosine_auditor` — the read-only third principal, for an external auditor:
  SELECT across the schema, no INSERT/UPDATE/DELETE, NOBYPASSRLS. It is then cut
  back to what isolation actually reaches — tables with no tenant/entity column
  (`users`, `sessions`, `tenants`, `identities`…) are revoked except a named
  global-reference allow-list (`tax_parameters`, `tax_tables`,
  `migrations`…), and so are materialized views, which a BYPASSRLS role
  refreshes and therefore hold every tenant at once. Who signed an entry is
  still readable: `audit_log` is tenant-scoped. NOLOGIN on purpose — it is a
  bundle of privileges, not an account: the operator issues one NOMINAL login
  per person (`CREATE ROLE auditoria_lopez LOGIN PASSWORD '…' IN ROLE
  mnemosine_auditor`) and revokes it when the review ends. A migration cannot
  create it (the migrator has no CREATEROLE, deliberately): run
  `psql "$SUPERUSER_URL" -f scripts/rol-auditor.sql` after provision-roles.sql,
  and again after migrations that add tables. `doctor` reports whether it exists
  and how it is bounded. Two things to say out loud: the auditor's session must
  `SET app.current_tenant = '<uuid>'` or it sees ZERO rows (that is the policy
  working, not a fault), and nothing ties the role to ONE tenant — that the
  auditor only looks at their own client is a term of the engagement today, not
  a guarantee of the schema.
- Provisioning is idempotent: `scripts/provision-roles.sql`; isolation can be
  proven any time with `scripts/verify-isolation.sh` (8 assertions, includes
  real cross-tenant read/write attempts).

## OIDC sign-in (CLI)
`mnemosine login` opens the browser (PKCE, loopback redirect);
`mnemosine login --device` prints a code to enter on another device (for SSH
or headless servers). `mnemosine whoami` says which provider the stored
credential comes from and how long it is still valid — it does NOT print your
email or subject; `mnemosine logout` clears it. Tokens live in the macOS
keychain (file with mode 0600 as fallback), never in config files. No refresh
exchange is implemented: when the token expires, sign in again (the CLI's
"renews itself" line is ahead of the code).

Configuration (in `.env`): `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`,
`AUTH_OIDC_AUDIENCE`. Everything else is discovered from the issuer's
`/.well-known/openid-configuration`. Two more, which are NOT provider trivia:
`AUTH_OIDC_PROVIDER` (default `oidc`) is the label identities are keyed under
in the `identities` table — changing it after people have signed in orphans
their links; `AUTH_OIDC_TENANT_ID` is the MNEMOSINE tenant uuid that everyone
arriving through this issuer belongs to (deployment configuration, never
decided by the token) — it is NOT an Entra/Azure tenant id. Authentication
counts as configured when ISSUER and AUDIENCE are both set: that is the switch
that makes a session mandatory for attribution.

Cognito is the exception (`AUTH_OIDC_PROVIDER=cognito`): its access tokens
carry no `aud`, so ISSUER and CLIENT_ID are the switch and AUDIENCE is not read.
A token is accepted when `token_use` is `access` (an ID token is refused) and
its `client_id` is one of the app clients listed, comma-separated, in
`AUTH_OIDC_CLIENT_ID`. Its access token carries no email by default, which a
first login and CLI attribution both need. The web gateway refuses to start in
this mode.

## First login of a new person (JIT provisioning)
This happens on the REST API path, when a token from the provider arrives. The
user is auto-created and linked to their IdP identity — the link is keyed by
provider+subject, never by the email (which can change at the IdP), although an
existing user with that email in the tenant is ADOPTED instead of duplicated.
Adoption needs the provider to send the email as verified (`email_verified`) and
the user to be active: otherwise the API answers 403 (email not verified) or 401
(deactivated) and links nothing. Some providers never send the claim, Microsoft
Entra ID by default among them; for those the operator of the installation can
set `AUTH_OIDC_TRUSTED_EMAIL_ISSUER` to the issuer, only if nobody but the
provider's administrators can set an account's email. There is no command to link
an identity by hand. A user nobody had created is created with ZERO accessible
entities, zero roles and zero permissions. The API answers 403 "is signed in but
has no access to any entity" until an administrator grants entities. That is
by design, not an error: tell the human to ask their admin for access (next
section). The entity alone is not enough for that person: they still have no
role, and `user access add` says so.

The CLI does NOT provision. `mnemosine login` only stores the credential; if a
verified session has no user row in the tenant, the write fails with "your
session is verified but does not correspond to any active user of this tenant"
— an administrator has to create it there too.

## Which entities a person can reach
A permission says WHAT a person may do; the person's list of entities says ON
WHICH. Every door that creates a person (`user create`, `init`, a first sign-in)
leaves the list empty, for the owner of the firm too, and creating an entity
gives it to nobody. What asks for it: signing in to the API, stating which acts
the VAT of an account or of a bill line serves (`account set <code>
iva-credit=…`), a worker's own benefit terms, and approving the unattended use of
the e.firma. Each of those refusals names the command:

- `mnemosine user access add <email> <entity...> --reason "<text>" --user <who
  gives it>`, or `--all-entities` for the active ones of today. An entity is
  named by id, tax id or part of its name; an archived one only by its id. One
  that fits two, or none of the firm, is refused and nothing is written. An id
  already in the list in capitals, in braces or without hyphens is that same
  entity, for the API, for `user show` and for `remove`, which takes every spelling
  away. One check compares the text of the id: approving the unattended use of the
  e.firma. When it refuses an owner or an administrator whose entity `user show`
  already lists, give the entity again: `add` stores the canonical id in place of
  the other spellings, says so and leaves its audit row. With the canonical id
  already there, in a list, it writes nothing.
- `mnemosine user access remove <email> <entity...> --reason "<text>" --user
  <who takes it>`. It holds from the next API request, and from the next command
  that asks for this access: the VAT destination of an account or a bill line, a
  worker's own benefits, and approving the unattended use of the e.firma. Whoever
  must stop acting in the firm altogether is archived with `user archive`. An approval of unattended use already
  given goes on until it expires or `mnemosine sat unattended withdraw -e <entity>
  --reason "<text>" --user <who withdraws it>` ends it.
- `mnemosine user show <email>` prints role, permissions and entities; `user list`
  counts those same ones, an id in two spellings once. It prints what the API
  reads, and says when a check does not read the form something is kept in (next).

**When `user show` lists it and a check still refuses.** Another tool may have
written a list as a text with the list inside. The API reads it; the VAT
destination, a worker's own benefit terms (entities, permissions) and the approval
of unattended use (entities, role) do not, and refuse. The last lines of
`user show` say which, with the command (in `--json`, `kept_as`):

- Entities as a text: `user access add` stores a list only when it names every
  entity the text holds. Otherwise it writes nothing and names the missing ones,
  because storing them would open those checks for them. `remove` takes away what
  is named and leaves the rest as it was, so it opens nothing.
- Role or permissions as a text: giving the entity again does not change them.
  `mnemosine user access add <email> --stored-rights --reason "<text>" --user <who
  does it>` stores them as lists, adds nothing, and leaves its audit row.
- What is no list at all (an object, a number, any other text): nothing is shown,
  and the approval of unattended use may still find a text in it. One entity can
  be neither given nor taken away; `user access remove <email> --all-entities`
  empties it, then give the ones needed. For the role and permissions,
  `mnemosine init --section users`, with the same address and its role, writes
  both. It finds the user ignoring case, writes the one that exists and asks for no
  password; it refuses, writing nothing, an archived user or an address two active
  users share.
- A role kept as a text that holds `system`, the name of the firm's internal account:
  `--stored-rights` refuses it and writes nothing, because as a list the person would
  vanish from `user list`, `show`, `access` and `archive` and still enter. The same
  wizard writes a role of the catalog, or `user archive` ends the access.

A 403 on an entity that `user show` already lists comes from the token: one signed
with JWT_SECRET reaches only the entities it names, so giving the access again does
not help, and a token that names the entity has to be signed.

Whoever runs it is an active person of the firm with `users:manage` (`owner` and
`admin` have it), named with `--user` when nobody is signed in, and may do it for
themselves. The audit trail keeps who, to whom, which, why, before and after.
`--dry-run` shows the change; repeating one changes nothing and leaves no row, but
for an id stored in another spelling (above). An archived person is refused. With the identity provider, the FIRST entity of the
list is the one the API uses when a request names none, and the command says
when a change moves it; a token signed with JWT_SECRET uses the first one it
names, and is refused when its user cannot reach that one. The agent may not run
any of these: give the human the command.

## SAT credentials (Mexico)
e.firma handling has its own commands: `mnemosine sat cred add | status |
audit | revoke` (consent is recorded per user, with its version; `audit` shows
every use). Only the e.firma is supported: a CSD (digital seal) is rejected
upfront, and there is no CIEC path at all.

What the consent text (version `2026-09-1`) tells the taxpayer: the e.firma
authenticates with the SAT to download issued and received CFDI and their
metadata, and seals the Anexo 24 files only when the firm sets
`efirma_sellado_contabilidad_electronica = sellar_con_custodia`; submitting the
files and filing any return stays manual in the SAT portal. A consent given
under an earlier version keeps that version on its row. Storing the same
e.firma again changes on that row only the limits stated that time
(`--unattended`, `--no-unattended`, `--max-diario`); the others stay, and the
new consent goes to the audit log. Do not describe the
e.firma as doing more than this. The seal is `e-accounting catalog seal |
balance seal`, over the file already generated and archived; under any other
policy value it refuses before touching the key. Each seal is a logged use
with purpose `seal_anexo24`, the agent may not invoke either leaf, and nothing
is filed: the SAT has no web service for these files.

Never ask the human to paste keys or passwords into chat — point them to
`sat cred add`, which takes certificate and key as FILES (`--cer`, `--key`, in
DER) and asks for the key password with a hidden prompt.

Three things to say before proposing it: the real deposit into the vault is
opt-in with `--live` (without it the command validates and stores nothing); the
typed consent ("accept") is mandatory and `--yes` does NOT skip it; and the
agent may never invoke `sat cred add` or `sat cred revoke` — they are declared
`externo` and `irreversible`, and the risk kernel refuses agent access to both.
Use is capped twice: by the credential's own `max_daily_access` and by the
policy panel's `efirma_max_accesos_diarios`, whichever is stricter, and at the
cap `efirma_accion_anomalia` decides — only the literal `alertar` lets an
access through; any other value denies. With nobody present the access is
always denied at the cap. An unattended run uses the e.firma only if an owner
or an administrator approved it for that entity, once or always, and only to
ask the SAT for the list (metadata) of its CFDI. A person at a terminal gives
it with `sat unattended approve --once|--always` (72 hours or 12 months;
`--yes` gives nothing) and takes it back with `sat unattended withdraw
--reason`; the agent cannot give, extend or withdraw it. `sat cred status`
shows the live one and `sat cred audit` all of them. Every use that reached the key counts
toward the cap, including one the SAT refused; a denied attempt does not.
