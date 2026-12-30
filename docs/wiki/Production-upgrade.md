# Upgrade an installation to a new version

> Spanish twin: [[Production-upgrade.es]].

This page takes an installation made with [[Production-install]] from its tag to the next one, on the same machine and with real books in it. It also serves an installation made from the repository before there were tags. Follow it from top to bottom in **one terminal**, with the account that owns the installation: later steps use the variables earlier ones set.

**The backup is not optional.** Since migration 041 the ledger cannot be edited, so a data error is not repaired by hand, and [there is no way back down](#there-is-no-way-back-down). A backup made before the upgrade is the only way back.

**What it does not promise:**

- **An upgrade without a pause.** Nobody can use mnemosine from step 3 to the end of step 6, and how long that takes depends on your data.
- **Skipping versions.** Go one tag at a time. If there are others between yours and the one you want, follow the whole page once for each.

Nothing here changes a key you already have, and step 4 adds one to `.env` if you do not have it: the backup key. A new `ENCRYPTION_KEY` would leave the bank accounts stored with the old one unreadable.

There was no released version to try this on. It was followed command by command on Ubuntu 24.04 with Node 22 and PostgreSQL 16, between two recent commits of the development branch under throwaway tags, on a small set of books. The way back was followed too, with a migration written to fail.

## 1. Which version

The versions there are, in order, and then the one you have:

```bash
cd ~/mnemosine
git fetch --tags
git tag --list 'v*' --sort=version:refname
OLD_TAG=$(git describe --tags --exact-match 2>/dev/null || git rev-parse HEAD)
echo "$OLD_TAG"
```

**Write down the last line**: it is the version you go back to if something fails. Then set `TAG` to the one right after it in the list. If there is none, there is nothing to upgrade.

**If it is not a version but 40 letters and digits**, your copy came from the repository without a version, and that is its exact name. Write it down all the same: every `$OLD_TAG` of this page takes it, also to [go back](#go-back). If you installed before there were versions, your `TAG` is the first one of the list, and the notes of that version say what else to do.

```bash
TAG=v1.1.0
```

## 2. Check that a backup restores

People can still work during this step.

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
BACKUP=$(ls -t ~/respaldos/*.dump | head -n 1)
node dist/cli/mnemosine.js backup verify --restore "$BACKUP"
```

The last command restores the file in a throwaway database and checks the ledger there. It must say that it restored, with 0 findings. **If it does not, stop here**: nothing has changed yet, and an upgrade without a backup that restores has no way back.

## 3. Stop everything, and back up again

Ask everyone to finish and close mnemosine. If you run the REST API, stop it the way you started it. This saves your `cron` and turns off its mnemosine lines, the nightly backup included:

```bash
crontab -l > ~/crontab-before-upgrade
sed 's/^\([^#].*mnemosine\.js\)/# \1/' ~/crontab-before-upgrade | crontab -
pgrep -af 'dist/(index|cli/mnemosine)\.js'
sudo -u postgres psql -c "SELECT usename, state, query_start FROM pg_stat_activity WHERE datname = 'mnemosine'"
```

`pgrep` must print nothing and the query must end with `(0 rows)`. If not, something is still running: a job that has not finished, the API, or somebody's session. Wait for it or close it, and repeat the last two lines.

Now the backup you would go back to. Whatever was written after step 2 is only in this one.

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
BACKUP=$(ls -t ~/respaldos/*.dump | head -n 1)
node dist/cli/mnemosine.js backup verify --restore "$BACKUP"
echo "$BACKUP"
```

It must restore with 0 findings, like the first. Write down the name of the file.

## 4. The new version

```bash
git switch --detach "$TAG"
rm -rf dist
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
git diff "$OLD_TAG" "$TAG" -- .env.example
```

`--version` must print the new version, without the `v`. `dist` is the built program, and it is deleted first because `npm run build` leaves there what the other version had. The last line shows the variables this version adds or changes, or nothing if there are none: read them, and add to `.env` only what you need.

**The database is still as it was.** If anything fails here, go back with the first four lines, with `"$OLD_TAG"` in place of `"$TAG"`, and then turn the `cron` on again as in step 6.

### The backup key

**If you lose this key, you lose the backups made with it.** Each backup is a file that only this key opens, and there is no other way in. Without the key no backup is made, **the nightly one included**, so it is created now, before the `cron` runs again. If this prints a line with a path, you already have it: go on to step 5.

```bash
grep '^BACKUP_KEY_FILE=' .env
```

If not, create it once:

```bash
install -d -m 700 ~/mnemosine-keys
node dist/cli/mnemosine.js vault key create --output ~/mnemosine-keys/backup.key
printf '\nBACKUP_KEY_FILE=%s\n' "$HOME/mnemosine-keys/backup.key" >> .env
```

**Make two copies of `~/mnemosine-keys/backup.key` now**, off this machine and apart from the backups. The key needs a folder of its own: one kept in the backup folder, or in a folder that holds it, such as your home, is refused.

## 5. The tables

```bash
npm run migrate
```

It applies only the migrations your database does not have yet, and ends with `All migrations complete.` and `Applying isolation policies...`. It takes a lock first, so two runs at once never mix: the second one says that it is waiting, and goes on when the first ends.

**If it ends in any other way, do not start the program**: it may say `Migration failed:` or `Hardening failed:`, or just stop with an error, as when it loses its connection. Go to [If a migration fails halfway](#if-a-migration-fails-halfway).

## 6. Check it, and start again

```bash
node dist/cli/mnemosine.js doctor
```

It must end with `Operational with warnings.` (in Spanish, `Opera con avisos.`) and no ✘. Any ✘ prints its remedy below it.

**If you run payroll in Mexico, read the line «Work-risk premium» too.** It is a warning, not a ✘, and it matters before the next payroll: since version 1.0 a Mexican pay run is refused until the work-risk premium of the employer registration is recorded. The line names each entity that lacks it and the command that loads it, `entity risk-premium add`; the figure is in the annual determination the firm filed with the IMSS, or in the resolution of the IMSS.

**Give each person their companies.** Nobody has any unless it was written directly in the database, the owner included; `user list` shows who does. Since version 1.0 somebody with `users:manage` gives them with a command. Without it a person cannot sign in to the API, and cannot state which acts the VAT of an account serves, declare a worker's own benefit terms or approve the unattended use of the e.firma. If a script of yours signs its own tokens with `JWT_SECRET`, give the user it names the companies in its `entities` before you start the API: until then the answer is 403, as it is for a token whose `entities` is missing or empty.

```bash
node dist/cli/mnemosine.js user list
node dist/cli/mnemosine.js user access add ana@example.com --all-entities --reason "partner of the firm" --user owner@example.com
```

The second line is for one person who keeps every company of the firm; for anybody else write their companies, by name, tax id or id, in place of `--all-entities`: `--reason` is your reason, in your own words; `--user` names who gives the access, and `--dry-run` shows it without writing.

**If a program of yours repeats API requests with `Idempotency-Key`,** let it finish the ones it has pending before you upgrade. The new version still gives back the answers the old one recorded, with one exception: when the session had its company's id in an unusual spelling (mixed case, or hyphens in some groups only) and neither the token nor the header carries that spelling any more, the repeat answers 409. Nothing is done twice. Do not send it again with another key: look first for the payment, or whatever the request did, and send it only if it is not there.

Then a backup with the new version, which also proves that its key works:

```bash
node dist/cli/mnemosine.js backup create --target ~/respaldos
node dist/cli/mnemosine.js backup verify --restore "$(ls -t ~/respaldos/*.dump | head -n 1)"
```

It must restore with 0 findings. If it says that there is no backup key, go back to [The backup key](#the-backup-key): the nightly backup would stop at the same place.

When there is no ✘ and the backup restores, turn the `cron` on again, start the API if you use it, and tell everyone they can come back:

```bash
crontab ~/crontab-before-upgrade
crontab -l
```

Keep the backup of step 3. It belongs to `$OLD_TAG`: its tables are the ones that version knows. The backups you made before you had a key still restore, with a warning, when you add `--allow-unsealed`, and they do not need the key: keep them somewhere safe, and delete them when you no longer need them.

## If a migration fails halfway

**What state the database is in.** Each migration file is one transaction, together with the row that records it in `public.migrations`. So:

- **The file that failed left nothing.** It is the last one with an `Executing` line and no `Completed` line. It was undone whole and is not recorded.
- **The files before it stay applied and recorded.** They are not undone.
- **The files after it did not run.**
- **The isolation between firms was applied again** to the tables there are, also after a failure, if the output reaches `Applying isolation policies...` and does not say `Hardening failed:` after it. Otherwise, as when the connection is lost, a table created in this run may have no isolation.
- The lock was released.

The database is therefore between two versions, and neither program is made for it: the old one does not know the new tables, and the new one expects tables that are missing. **Do not start either of them on it.**

**What the message leaves out.** It names the code, the constraint, the table and the column, and not the row that broke it, because a row can hold an RFC, a CURP or an NSS and this output often ends in a log. It leaves out the database's hint too. To see all of it, ask for it on a terminal nobody else reads, and do not keep the output:

```bash
npm run migrate -- --show-row
```

It runs the migrations again, from the file that failed.

**If the cause was outside** (a full disk, a lost connection, the machine went off), repair the cause and run `npm run migrate` again. It skips what is recorded and starts at the file that failed. If it finishes, go on with step 6.

**In any other case, go back to the version you had**, as below. Never edit a migration, whether it was applied or it failed, nor the rows of `public.migrations`: your database would stop being one that any version knows. Keep the output of `npm run migrate` and report it in [an issue](https://github.com/sedecim-com/Accounting/issues), without your clients' data.

### Go back

In the same terminal. If you closed it, first run `cd ~/mnemosine` and set `OLD_TAG` and `BACKUP` again with what you wrote down. First, the program you had:

```bash
git switch --detach "$OLD_TAG"
rm -rf dist
npm ci --include=dev
npm run build
node dist/cli/mnemosine.js --version
```

Then the backup, in **another** database. The one that failed is not touched.

```bash
APP_PW=$(sed -n 's#^DATABASE_URL=postgresql://mnemosine_app:\([^@]*\)@.*#\1#p' .env)
OWNER_PW=$(sed -n 's#^MIGRATION_DATABASE_URL=postgresql://mnemosine_owner:\([^@]*\)@.*#\1#p' .env)
node dist/cli/mnemosine.js backup restore "$BACKUP" --target mnemosine_restored --yes
sudo -u postgres psql -X -d mnemosine_restored -v ON_ERROR_STOP=1 -c 'REASSIGN OWNED BY mnemosine_backup TO mnemosine_owner' -c 'ALTER DATABASE mnemosine_restored OWNER TO postgres' -c 'REVOKE ALL ON FUNCTION refresh_reporting_views(TEXT[], BOOLEAN) FROM PUBLIC'
{ printf '\\set app_pw %s\n\\set owner_pw %s\n' "$APP_PW" "$OWNER_PW"; cat scripts/provision-roles.sql; } | sudo -u postgres psql -X -d mnemosine_restored
```

`backup restore` opens the backup with the key it was made with, if it has one, and creates the database with the text order of the one it came from. It leaves the tables without their owner and the roles without their permissions, and ends with the list of what is left. **Follow this page and not that list**: the last two lines do the first part of it, with the passwords you already have in `.env`, and the next block does the rest without changing `.env`.

**If any line printed an error, stop.** Your data is still in the backup and in the database that failed; to try again, first run `sudo -u postgres dropdb mnemosine_restored`. If there was none, swap the two databases by name, so that `.env` stays valid:

```bash
FAILED=mnemosine_failed_$(date +%Y%m%d_%H%M)
sudo -u postgres psql -v ON_ERROR_STOP=1 -c "ALTER DATABASE mnemosine RENAME TO $FAILED" -c 'ALTER DATABASE mnemosine_restored RENAME TO mnemosine'
npm run migrate
node dist/cli/mnemosine.js doctor
```

With the old program, `npm run migrate` has nothing to apply: every file must say `Skipping`. It is there for its last line, which puts the isolation policies back. `doctor` must end as in step 6. Then turn the `cron` on again, also as in step 6.

You are where you were at step 3. The failed database keeps its name in `$FAILED` and holds your clients' data too: when the failure is understood, delete it with `sudo -u postgres dropdb` and that name.

## There is no way back down

No migration has a reverse, and there is no command that lowers the version of a database. A reverse would have to delete what was written in the new tables, or invent what the old ones asked for, over a ledger that cannot be edited and an audit log that only grows. An upgrade that finished and turned out wrong is corrected in the next version, with a new migration that goes forward. Going back to the backup after people have worked on the new version loses everything they entered since.
