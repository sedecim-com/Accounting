#!/usr/bin/env bash
# The built program starts before a release (MNE-001-970, #1080).
#
#   scripts/smoke-dist.sh               build clean, then start what a firm installs
#   scripts/smoke-dist.sh --files-only  judge the dist that is there: no build, no database
#
# CI runs the source through tsx and never builds. So dist/cli/mnemosyne.js, the
# `bin` of package.json, and dist/index.js, the CMD of docker/Dockerfile, were
# first executed on a firm's machine, and a data file that build:api forgot to
# copy would have been found there. This script:
#
#   1. leaves in dist a migration of another version, runs `npm run build` and
#      checks that the build started from an empty dist (MNE-001-1218);
#   2. checks that dist carries every file of src that is not TypeScript: the
#      XSDs, the corpus, the migrations, the policies, the web program;
#   3. packs the program as `npm pack` does, unpacks it in the scratch folder and
#      refuses a file, in it or in dist, that spells the name of the product
#      another way (scripts/one-name.ts). The steps below run what was unpacked;
#   4. runs the binary as an installation does, from another folder with an
#      empty HOME and an empty environment: --version must equal package.json,
#      and --help must list the commands;
#   5. creates a database of its own, migrates it with dist/database/migrate.js
#      and, connected as mnemosyne_app, runs `init --yes`, which creates the firm
#      and its first company; then `doctor` must report no failure and `account
#      list` must return the chart `init` created;
#   6. drops that database and its scratch folder, also when a step fails.
#
# A gate for development and CI: it creates and drops a database in the cluster
# TEST_ADMIN_DATABASE_URL (environment or .env) points at, and needs psql. It
# never touches a database it did not create, and it needs no network: the model
# provider is a local one, so no key is asked for. About a minute, nearly all of
# it the build.
#
# IT NEVER ALTERS A ROLE THAT EXISTS. Roles belong to the cluster, not to the
# scratch database, and scripts/provision-roles.sql sets both passwords every
# time it runs. So that script runs only where the cluster has neither
# mnemosyne_app nor mnemosyne_owner, which is CI's case, and needs a superuser
# there. Where both exist they are used as they are: MNEMOSYNE_APP_PASSWORD
# (default: the one scripts/setup.sh provisions) is what this script logs in
# with, and a wrong one stops it before the build. One role without the other
# stops it too.

set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
. scripts/lib/env.sh

FILES_ONLY=0
case "${1:-}" in
  "") ;;
  --files-only) FILES_ONLY=1 ;;
  -h|--help) sed -n '2,41p' "$0"; exit 0 ;;
  *) echo "unknown option: $1" >&2; exit 2 ;;
esac

# What the task names. A tree that moves in src has to move here too, or the
# check below would pass for having nothing to look for.
DATA_TREES='services/sat/anexo24/xsd services/sat/cfdi40/xsd ai/docs database/migrations'
# Read from a checkout only, never by an installation.
NOT_SHIPPED=' cli/README.md plan/mutation-census.txt '

files_are_carried() {
  local tree file entries missing=()
  for tree in $DATA_TREES; do
    [ -n "$(find "src/$tree" -type f 2>/dev/null | head -n 1)" ] || missing+=("src/$tree (empty or gone)")
  done
  entries=$(node -p "const p = require('./package.json'); [p.main, ...Object.values(p.bin)].join(' ')") || return 1
  for file in $entries; do
    [ -f "$file" ] || missing+=("$file (package.json names it)")
  done
  # tsc carries what it compiles and nothing else: the rest is copied by hand.
  while IFS= read -r file; do
    case "$NOT_SHIPPED" in *" $file "*) continue ;; esac
    [ -f "dist/$file" ] || missing+=("dist/$file")
  done < <(cd src && find . -type f ! -name '*.ts' | sed 's#^\./##' | sort)
  [ ${#missing[@]} -eq 0 ] && return 0
  echo "the build left out ${#missing[@]} file(s); see build:api in package.json:"
  printf '  %s\n' "${missing[@]}"
  return 1
}

SCRATCH=$(mktemp -d)
ADMIN=""
DB=""
cleanup() {
  local status=$?
  if [ -n "$DB" ] && ! psql "$ADMIN" -q -c "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" >/dev/null 2>&1; then
    echo "smoke-dist: could not drop $DB; drop it by hand" >&2
    [ "$status" != 0 ] || status=1
  fi
  rm -rf "$SCRATCH"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# $1 = name, the rest = command. Quiet on success; on failure, the end of its output.
step() {
  local name=$1 start=$SECONDS status
  shift
  if "$@" >"$SCRATCH/$name.log" 2>&1; then
    printf 'ok    %-12s %3ss\n' "$name" "$((SECONDS - start))"
  else
    status=$?
    printf 'FAIL  %-12s (exit %s)\n' "$name" "$status"
    tail -n 40 "$SCRATCH/$name.log"
    exit 1
  fi
}

if [ "$FILES_ONLY" = 1 ]; then
  step files files_are_carried
  exit 0
fi

# ── Before the build: everything that can refuse does it now ──
ADMIN=$(dotenv_value TEST_ADMIN_DATABASE_URL)
if [ -z "$ADMIN" ]; then
  echo "smoke-dist: TEST_ADMIN_DATABASE_URL is in neither the environment nor .env (scripts/setup.sh leaves it ready)" >&2
  exit 2
fi
command -v psql >/dev/null || { echo "smoke-dist: psql is needed (the postgresql-client package)" >&2; exit 2; }

base=${ADMIN%%\?*}
address=${base#*://}; address=${address##*@}; address=${address%%/*}
DB_NAME=mnemosyne_smoke_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
OWN_URL="${base%/*}/$DB_NAME"
APP_PW=${MNEMOSYNE_APP_PASSWORD:-dev_app_pw}

# How many of the two login roles the cluster has: 0, 1 or 2.
roles_present() {
  psql "$ADMIN" -qtA -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('mnemosyne_app', 'mnemosyne_owner')"
}
if ! ROLES=$(roles_present); then
  echo "smoke-dist: the cluster of TEST_ADMIN_DATABASE_URL does not answer" >&2
  exit 2
fi
case "$ROLES" in
  0) ;; # nobody provisioned this cluster: create_database does, below
  2)
    if ! PGPASSWORD="$APP_PW" psql "postgresql://mnemosyne_app@$address/${base##*/}" -qtAc 'SELECT 1' >/dev/null 2>&1; then
      echo "smoke-dist: mnemosyne_app exists in this cluster and MNEMOSYNE_APP_PASSWORD (default: the one scripts/setup.sh provisions) is not its password. Export the right one: this script never alters a role that exists" >&2
      exit 2
    fi
    ;;
  *)
    echo "smoke-dist: this cluster has one of mnemosyne_app and mnemosyne_owner without the other. Provision it yourself (scripts/provision-roles.sql) or drop the odd one: this script never alters a role that exists" >&2
    exit 2
    ;;
esac

# ── The program as an installation runs it ──
mkdir -p "$SCRATCH/cwd" "$SCRATCH/home"
PACKAGE="$SCRATCH/package"
MNEMOSYNE="$PACKAGE/dist/cli/mnemosyne.js"
# $@ = VAR=value... command. No .env of the checkout, no variable of the caller.
installed() { (cd "$SCRATCH/cwd" && env -i PATH="$PATH" HOME="$SCRATCH/home" MNEMOSYNE_PROVIDER=ollama "$@" </dev/null); }
as_admin() { installed DATABASE_URL="$OWN_URL" "$@"; }
as_app() { installed DATABASE_URL="postgresql://mnemosyne_app@$address/$DB_NAME" PGPASSWORD="$APP_PW" "$@"; }

# A file src no longer has must not outlive the build: doctor compares the
# migrations of dist with the database, so one left by a newer version fails it.
build_clean() {
  local stale=dist/database/migrations/999_left_by_another_version.sql
  mkdir -p "${stale%/*}" && touch "$stale" && npm run --silent build || return 1
  [ ! -e "$stale" ] || { echo "npm run build did not start from an empty dist: $stale is still there"; return 1; }
}

# `files` of package.json decides what an installation receives. Its libraries
# are the ones of this checkout: this script needs no network.
package_is_whole() {
  local tarball file
  tarball=$(npm pack --silent --ignore-scripts --pack-destination "$SCRATCH") || return 1
  tar -xzf "$SCRATCH/$tarball" -C "$SCRATCH" || return 1
  (cd dist && find . -type f | sort) >"$SCRATCH/built" && (cd "$PACKAGE/dist" && find . -type f | sort) >"$SCRATCH/packed" || return 1
  diff "$SCRATCH/built" "$SCRATCH/packed" || { echo "npm pack did not take the whole dist"; return 1; }
  for file in src tests docs .github .env; do
    [ ! -e "$PACKAGE/$file" ] || { echo "npm pack took $file, which an installation does not use"; return 1; }
  done
  npx tsx scripts/one-name.ts dist "$PACKAGE" || return 1
  ln -s "$ROOT/node_modules" "$PACKAGE/node_modules"
}

version_matches() {
  local want got
  want=$(node -p "require('./package.json').version") && got=$(installed node "$MNEMOSYNE" --version) || return 1
  echo "package.json says $want, the binary says $got"
  [ "$got" = "$want" ]
}

help_lists_commands() {
  local help
  help=$(installed node "$MNEMOSYNE" --help) || return 1
  grep -Eq '^  doctor( |$)' <<<"$help" && grep -Eq '^  account[| ]' <<<"$help"
}

# The roles are asked for again here, a build later: one that appeared in the
# meantime is not altered either.
create_database() {
  psql "$ADMIN" -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$DB\"" || return 1
  if [ "$ROLES" = 2 ]; then
    echo "mnemosyne_app and mnemosyne_owner exist: used as they are, provision-roles.sql not run"
    return 0
  fi
  if [ "$(roles_present)" != 0 ]; then
    echo "a role appeared in this cluster since the script started; run it again"
    return 1
  fi
  psql "$OWN_URL" -q -v ON_ERROR_STOP=1 \
    -v app_pw="$APP_PW" -v owner_pw="${MNEMOSYNE_OWNER_PASSWORD:-dev_owner_pw}" \
    -f scripts/provision-roles.sql
}

# As mnemosyne_app, the role a firm runs it with, on a database with no tenant:
# init creates the first one inside the row-level policies. And from a folder
# without src/, so the migrations it judges are the ones in dist (MNE-001-1223).
first_run() {
  local said
  said=$(as_app node "$MNEMOSYNE" init --yes --entity 'Despacho de Humo' --rfc XAXX010101000 --country MX --currency MXN) \
    || { echo "$said"; return 1; }
  echo "$said"
  ! grep -qF "$SCRATCH/cwd/src" <<<"$said" || { echo "init looked for the migrations in the working directory"; return 1; }
}

# Exit 0 is not enough: a superuser connection passes with a warning, and the
# point of the roles is that this one is subject to the policies.
doctor_reports_no_failure() {
  as_app node "$MNEMOSYNE" doctor --json >"$SCRATCH/doctor.json"
  node -e '
    const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const level = Object.fromEntries(report.checks.map((check) => [check.id, check.level]));
    for (const check of report.checks) {
      if (check.level !== "ok") console.log(check.level + "  " + check.id + "  " + check.detail);
    }
    const required = ["database-connection", "migrations-applied", "active-legal-entities", "rls-enforced-on-connection"];
    const notOk = required.filter((id) => level[id] !== "ok");
    if (report.worst === "fail" || notOk.length > 0) {
      console.log("doctor: " + report.worst + (notOk.length > 0 ? "; not ok: " + notOk.join(", ") : ""));
      process.exit(1);
    }
  ' "$SCRATCH/doctor.json"
}

accounts_are_listed() {
  local count
  count=$(as_app node "$MNEMOSYNE" account list --quiet | wc -l) || return 1
  echo "account list returned $count account(s)"
  [ "$count" -gt 0 ]
}

step build build_clean
step files files_are_carried
step package package_is_whole
step version version_matches
step help help_lists_commands
DB=$DB_NAME
step database create_database
step migrate as_admin node "$PACKAGE/dist/database/migrate.js"
step init first_run
step doctor doctor_reports_no_failure
step account-list accounts_are_listed

echo "smoke-dist: the built program starts"
