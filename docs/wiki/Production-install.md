# Install a version in production

> Spanish twin: [[Production-install.es]].

This page installs one tagged version of mnemosine on a firm's own machine, with `NODE_ENV=production`. Follow it from top to bottom in **one terminal**: later steps use the variables earlier ones set. For a development checkout, use [[Puesta-en-marcha]] instead.

It was followed command by command on Ubuntu 24.04 with Node 22 and PostgreSQL 16. The project's tests run on PostgreSQL 15. It has not been followed on another system, where at least the first two commands of step 3 change.

**It does not cover** upgrading an installation, which is [[Production-upgrade]], the REST API as a service, Docker, or the platform deployment ([#372](https://github.com/sedecim-com/Accounting/issues/372)).

## Before you start: what only you can decide

- **The machine and the account.** An ordinary system account that will own the installation, not `root`, and that can use `sudo` for the steps that need it.
- **An encrypted disk.** `.env` holds the keys and the database holds your clients' books. Turn on the system's disk encryption first; mnemosine does not do it for you.
- **Where the copies go.** Backups on another machine or disk, and the keys of `.env` in a third place, never beside the backups.
- **The model provider**, which sees the documents you give the agent. This page writes `ollama`, which runs on your machine and needs no key. Step 7 says how to choose another.
- **The e.firma.** In production this version keeps it in one place only, AWS Secrets Manager. See [The vault](#the-vault).

The program speaks Spanish. For English, add `MNEMOSINE_LOCALE=en-US` to `.env` after step 5.

## 1. The programs

You need Node 22.12 or later, npm, git, `openssl`, `cron`, and PostgreSQL 15 or later on this same machine, with `psql` and `pg_dump` of the same major version as the server.

```bash
node --version
pg_dump --version
sudo -u postgres psql -c 'SHOW server_version'
```

## 2. The version

Write your own values here. `TAG` is the version to install: the list is in [the repository's tags](https://github.com/sedecim-com/Accounting/tags), in the form `v1.0.0`. **While that list is empty there is no released version to install.**

```bash
TAG=v1.0.0
FIRM='Despacho Alameda'
ENTITY='Comercial Alameda SA de CV'
RFC=GAL150623QK8
EMAIL=ana@example.com
```

`FIRM` is your firm, `ENTITY` and `RFC` are the first company whose books you will keep, and `EMAIL` is the first person who will use the system.

```bash
git clone https://github.com/sedecim-com/Accounting.git ~/mnemosine
cd ~/mnemosine
git switch --detach "$TAG"
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
```

`--include=dev` is needed: the compiler and the migration runner are development dependencies, and npm leaves them out when `NODE_ENV=production` is set in your shell. The last line prints the version you installed, without the `v`.

**From here on, stay in `~/mnemosine`.** That is where the program reads `.env` and where `init` looks for the migrations; from another folder it reports the infrastructure as incomplete.

## 3. The database

It sorts text as `en_US.UTF-8`, the order the project's tests use. The order is fixed when the database is created, so check it now. PostgreSQL only sees a new locale after a restart, and **the restart cuts off anything else using that server**.

```bash
sudo locale-gen en_US.UTF-8
sudo service postgresql restart
sudo -u postgres psql -c "CREATE DATABASE mnemosine TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_US.UTF-8'"
sudo -u postgres psql -d mnemosine -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION "uuid-ossp"' -c 'CREATE EXTENSION "pgcrypto"' -c 'CREATE EXTENSION "pg_trgm"'
```

The three extensions go in now, as the administrator: the role that runs the migrations is not allowed to create them.

## 4. The roles

Before migrating. `mnemosine_app` is the program, subject to the isolation between firms; `mnemosine_owner` owns the tables and only migrates. The passwords are generated here and reach `psql` through a pipe, so they never show in the list of processes.

If this server already has a mnemosine installation, stop: the script sets both passwords again and the other installation loses its connection.

```bash
APP_PW=$(openssl rand -hex 24)
OWNER_PW=$(openssl rand -hex 24)
BACKUP_PW=$(openssl rand -hex 24)
{ printf '\\set app_pw %s\n\\set owner_pw %s\n' "$APP_PW" "$OWNER_PW"; cat scripts/provision-roles.sql; } | sudo -u postgres psql -X -d mnemosine
printf "CREATE ROLE mnemosine_backup LOGIN CREATEDB BYPASSRLS PASSWORD '%s';\nGRANT pg_read_all_data TO mnemosine_backup;\n" "$BACKUP_PW" | sudo -u postgres psql -X -d mnemosine -v ON_ERROR_STOP=1
```

The table printed by the first script must say `f` under `es_superusuario` and `ignora_rls` for `mnemosine_app` and `mnemosine_owner`.

`mnemosine_backup` is a third role, for the backups of step 8 only. A backup has to read every firm's rows, which the other two roles cannot do, and it may create databases so that it can rehearse a restore in one it then drops.

## 5. The configuration

The program refuses to start in production with the keys published in the repository, so yours exist before the first write.

```bash
( umask 077; cat > .env <<EOF
NODE_ENV=production
DATABASE_URL=postgresql://mnemosine_app:$APP_PW@localhost:5432/mnemosine
MIGRATION_DATABASE_URL=postgresql://mnemosine_owner:$OWNER_PW@localhost:5432/mnemosine
BACKUP_DATABASE_URL=postgresql://mnemosine_backup:$BACKUP_PW@localhost:5432/mnemosine
JWT_SECRET=$(openssl rand -base64 48)
ENCRYPTION_KEY=$(openssl rand -hex 32)
MNEMOSINE_PROVIDER=ollama
EOF
)
```

**Copy `.env` now to the safe place you chose, never beside the backups.** Without `ENCRYPTION_KEY`, the bank accounts stored with it cannot be read again, not even from a backup, and changing it later has the same effect.

Do not start from `.env.example`: it is written for development, and its `VAULT_BACKEND=local-dev` is refused in production. It is the reference for what each variable means.

### The vault

In production this version accepts one vault, `VAULT_BACKEND=aws-secrets-manager`, which needs an AWS account and `AWS_REGION`. **There is no vault on your own machine yet.** Without one, leave `VAULT_BACKEND` out, as above: the books work, and any command that stores or uses an e.firma, a CSD or a Contalink key stops with an error that names `VAULT_BACKEND`.

## 6. The tables, the firm and the first company

```bash
npm run migrate
node dist/cli/mnemosine.js tenant create "$FIRM" --yes
TENANT=$(node dist/cli/mnemosine.js tenant list --quiet)
node dist/cli/mnemosine.js init --yes --tenant "$TENANT" --entity "$ENTITY" --rfc "$RFC" --country MX --currency MXN
```

`npm run migrate` ends with `All migrations complete.` and `Applying isolation policies...`. Create the firm **before** `init`: without it, `init` tries to create both and the isolation between firms stops it.

`init` creates the company with its chart of accounts and its fiscal year, and writes `MNEMOSINE_TENANT` to `.env`. It ends with the same checks as step 7.

Then the first user. The command asks for the password without showing it. `owner` can do everything, so give it to one person only.

```bash
node dist/cli/mnemosine.js user create --email "$EMAIL" --role owner --yes
```

## 7. Check it

```bash
node dist/cli/mnemosine.js doctor
```

It must end with `Operational with warnings.` (in Spanish, `Opera con avisos.`) and no ✘. Four warnings are expected in a new installation: orphaned capability, CLI consistency, auditor role, and segregation of duties, because one person still holds every permission. Any ✘ prints its remedy below it.

`doctor` does not call the model. `node dist/cli/mnemosine.js status` does, and says whether it answers.

To use a provider other than `ollama`, delete the `MNEMOSINE_PROVIDER` line from `.env` and run `node dist/cli/mnemosine.js init --section ai`, which asks for the key without showing it. The choices are in [[Proveedores-de-modelo]].

## 8. The first backup

```bash
install -d -m 700 ~/respaldos
node dist/cli/mnemosine.js backup create --target ~/respaldos
node dist/cli/mnemosine.js backup verify --restore ~/respaldos/*.dump
```

The last command restores the backup in a throwaway database and checks the ledger there. The file holds every client's data, unencrypted, and it does **not** hold the keys of `.env`: to recover you need both.

## 9. What runs by itself

Nothing is scheduled until you do it. Run this once: it adds two lines to your account's `cron`: a backup every night at 02:30, and every 15 minutes the jobs you create later with `node dist/cli/mnemosine.js jobs create`.

```bash
{ crontab -l 2>/dev/null; cat <<EOF
30 2 * * * cd $HOME/mnemosine && $(command -v node) dist/cli/mnemosine.js backup create --target $HOME/respaldos >> $HOME/mnemosine-cron.log 2>&1
*/15 * * * * cd $HOME/mnemosine && $(command -v node) dist/cli/mnemosine.js jobs run-due --yes >> $HOME/mnemosine-cron.log 2>&1
EOF
} | crontab -
crontab -l
```

Three things stay with you:

- **Copy `~/respaldos` off this machine**, encrypted, and decide how long to keep it. Nothing deletes old backups.
- **Rehearse a restore every so often**, with `node dist/cli/mnemosine.js backup verify --restore` on the latest file.
- **Decide whether the jobs read external systems.** They do not unless you add `--live` to the second line. The jobs run on your provider credential: see «Trabajos programados» in [`docs/RUNBOOK.md`](https://github.com/sedecim-com/Accounting/blob/main/docs/RUNBOOK.md).

## Next

[[Manual-Primer-cliente]] continues from here: the company's tax regime, its chart of accounts and its opening balances. The manuals write `npm run mnemosine --`; in this installation type `node dist/cli/mnemosine.js` instead, which is the program you built.
