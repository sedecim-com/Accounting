import { tenantFromEnvironment } from '../../ai/context.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { checkDatabase, checkMigrations, checkEncryptionKey } from '../../ai/doctor-service.js';
import type { CheckIdentity, CheckResult } from '../../ai/doctor-service.js';
import { query, enterTenant, currentTenant } from '../../database/connection.js';
import { envFileStanding, findEnvFile, isInstallation, userEnvPath, writeEnvFile, type EnvFileOptions } from '../../config/env-file.js';
import { t } from '../../i18n/index.js';
import type { SectionContext, SectionStatus, SetupSection } from './section.js';

// ============================================================
// S0 · INFRASTRUCTURE
// .env, database connection, migrations and encryption key.
// Without this nothing else makes sense, so it goes first and
// cannot be skipped.
// ============================================================

/**
 * The one check this section owns; the other three it borrows whole from
 * doctor, identity included. `id` names what it measures — that the tenant the
 * session asked for is the tenant the connection actually applies — and not
 * the mechanism its label mentions. See `CheckIdentity` in doctor-service.
 */
export const RLS_CONTEXT: CheckIdentity = {
  id: 'tenant-context-applied',
  get name(): string {
    return t('doctor.check.tenant_context_applied');
  },
};

/**
 * Writes/updates a variable in .env without touching the rest of the file.
 * The file ends up 0600 even when it already existed with looser permissions
 * (`mode` on writeFileSync only applies at creation); `warn` reports that.
 * A folder's file stays approved when it was (writeEnvFile); one that nobody
 * approved is refused, not written.
 */
export function upsertEnvVar(
  envPath: string,
  key: string,
  value: string,
  warn?: (msg: string) => void,
  options: EnvFileOptions = {}
): void {
  // 600: the .env carries secrets and must not be readable by other users.
  const written = writeEnvFile(
    envPath,
    (content) => {
      const line = `${key}=${value}`;
      const re = new RegExp(`^${key}=.*$`, 'm');
      if (re.test(content)) return content.replace(re, line);
      return `${content}${content && !content.endsWith('\n') ? '\n' : ''}${line}\n`;
    },
    options
  );
  if (!written) throw new Error(t('config.env_file.not_written', { file: envPath, command: 'mnemosyne config approve' }));
  const mode = fs.statSync(envPath).mode & 0o777;
  if (mode !== 0o600) {
    fs.chmodSync(envPath, 0o600);
    warn?.(`  ! ${t('init.infra.env_tightened', { path: envPath, mode: mode.toString(8) })}`);
  }
}

export function readEnvVar(envPath: string, key: string): string | null {
  if (!fs.existsSync(envPath)) return null;
  const m = fs.readFileSync(envPath, 'utf-8').match(new RegExp(`^${key}=(.*)$`, 'm'));
  return m ? m[1].trim() : null;
}

/** The `.env` in use: ./.env when it is taken, else the person's own, whether it exists yet or not. */
export function activeEnvPath(cwd: string, options: EnvFileOptions = {}): string {
  return findEnvFile(cwd, options) ?? userEnvPath(options.home);
}

/**
 * The one place that decides which .env a writer (S0, S1 tenant pin, S3 API
 * key) touches. An existing .env is never second-guessed. When none exists the
 * choice is made out loud, because the file holds secrets and creating it in
 * whatever directory the command ran from, unannounced, scatters them. With a
 * terminal it asks, defaulting to ./.env only inside the checkout this program
 * runs from (it ships .env.example); without one it applies the same rule.
 * Anywhere else the per-user ~/.mnemosyne/.env is used, and also, with nothing
 * to ask, when the folder has a ./.env that nobody approved: that one is not
 * written to. The per-user directory is 0700.
 */
export async function resolveEnvTarget(ctx: SectionContext, cwd: string, options: EnvFileOptions = {}): Promise<string> {
  const { home } = options;
  const existing = findEnvFile(cwd, options);
  const userFile = userEnvPath(home);
  if (existing) {
    if (existing === userFile) fs.chmodSync(path.dirname(userFile), 0o700);
    return existing;
  }
  const local = path.join(cwd, '.env');
  const inCheckout = checkoutExample(cwd, options) !== null;
  const interactive = ctx.rl !== null;
  // Nothing is taken from ./.env here, so if something is there it was not approved.
  const localExists = envFileStanding(local, options).standing !== 'absent';
  let useLocal = inCheckout && !localExists;
  if (interactive && !localExists) {
    const here = `  ${t('init.infra.no_env')} ${t('init.infra.here')}`;
    const user = t('init.infra.user_dir');
    ctx.print(`${here} ${local}`);
    ctx.print(`${user.padStart(here.length)} ${userFile}`);
    useLocal = await ctx.confirm(`  ${t('init.infra.create_here')}`, inCheckout);
  }
  const target = useLocal ? local : userFile;
  const how = interactive ? '' : ` ${t('init.infra.chosen_without_asking')}`;
  ctx.print(`  ${t('init.infra.env_location', { path: target })}${how}`);
  if (!useLocal) {
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return target;
}

/** The .env.example a new .env starts from: the one of the checkout this program runs from, never another folder's. */
function checkoutExample(cwd: string, options: EnvFileOptions): string | null {
  const example = path.join(cwd, '.env.example');
  return isInstallation(cwd, options.installation) && fs.existsSync(example) ? example : null;
}

export interface InfraDeps {
  cwd?: string;
  /** The checkout the program runs from; default its own. Injectable in tests. */
  installation?: string;
  /** Home directory for ~/.mnemosyne/.env; default os.homedir(). Injectable in tests. */
  home?: string;
  /** Injectable in tests so real migrations do not run. */
  runMigrations?: () => void;
  randomKey?: () => string;
}

export class InfraSection implements SetupSection {
  readonly id = 'infra' as const;
  get title(): string {
    return t('init.infra.title');
  }
  readonly required = true;

  constructor(private readonly deps: InfraDeps = {}) {}

  private get cwd(): string {
    return this.deps.cwd ?? process.cwd();
  }
  private get envOptions(): EnvFileOptions {
    return { home: this.deps.home, installation: this.deps.installation };
  }
  private chosenEnvPath?: string;
  private get envPath(): string {
    return this.chosenEnvPath ?? activeEnvPath(this.cwd, this.envOptions);
  }

  async status(): Promise<SectionStatus> {
    const checks = await this.verify();
    if (checks.some((c) => c.level === 'fail')) return 'missing';
    if (checks.some((c) => c.level === 'warn')) return 'partial';
    return 'ok';
  }

  async verify(): Promise<CheckResult[]> {
    const db = await checkDatabase();
    // Without a database the migrations table cannot be queried.
    if (db.level === 'fail') return [db, checkEncryptionKey()];
    return [
      db,
      await checkMigrations({}),
      await this.checkRlsContext(),
      checkEncryptionKey(),
    ];
  }

  /**
   * RLS smoke test: enters the pinned tenant and runs a scoped SELECT so the
   * whole chain (env var → set_config inside the transaction → policy) is
   * exercised for real, not assumed. Without a pinned tenant there is nothing
   * to verify yet — the identity section pins it — so the check passes with a
   * note instead of alarming on a half-finished install.
   */
  private async checkRlsContext(): Promise<CheckResult> {
    // EL INQUILINO EFECTIVO, no el del entorno (#90). El gancho de la raíz ya
    // resolvió la precedencia —bandera > entorno > config— y dejó el contexto
    // puesto; leer `process.env` aquí volvía a poner el del .env encima del que
    // se pidió con `--tenant`, y entonces la comprobación de RLS —que existe
    // justamente para demostrar QUÉ inquilino está acotado— informaba del
    // inquilino equivocado.
    const tenant =
      currentTenant() ??
      tenantFromEnvironment() ??
      (readEnvVar(this.envPath, 'MNEMOSYNE_TENANT') || readEnvVar(this.envPath, 'MNEMOSINE_TENANT'));
    if (!tenant) {
      return {
        ...RLS_CONTEXT,
        level: 'ok',
        detail: t('init.infra.rls.no_tenant'),
      };
    }
    try {
      enterTenant(tenant);
      const r = await query<{ tenant: string | null; entities: string }>(
        `SELECT current_setting('app.current_tenant', true) AS tenant,
                (SELECT count(*)::text FROM legal_entities) AS entities`
      );
      const applied = r.rows[0]?.tenant ?? null;
      if (applied !== tenant) {
        return {
          ...RLS_CONTEXT,
          level: 'fail',
          detail: t('init.infra.rls.unscoped', { applied: applied ?? '', tenant }),
          fix: t('init.infra.rls.unscoped_fix'),
        };
      }
      return {
        ...RLS_CONTEXT,
        level: 'ok',
        detail: t('init.infra.rls.scoped', { tenant, count: r.rows[0].entities }),
      };
    } catch (err) {
      return {
        ...RLS_CONTEXT,
        level: 'fail',
        detail: t('init.infra.rls.select_failed', { message: (err as Error).message }),
        fix: t('init.infra.rls.select_failed_fix', { command: 'npm run migrate' }),
      };
    }
  }

  async configure(ctx: SectionContext): Promise<void> {
    // 1. .env from the example if it does not exist
    const existed = findEnvFile(this.cwd, this.envOptions) !== null;
    this.chosenEnvPath = await resolveEnvTarget(ctx, this.cwd, this.envOptions);
    if (!existed) {
      const example = checkoutExample(this.cwd, this.envOptions);
      writeEnvFile(this.envPath, () => (example ? fs.readFileSync(example, 'utf-8') : ''), this.envOptions);
      ctx.print(`  ${t(example ? 'init.infra.created_from_example' : 'init.infra.created_empty', { path: this.envPath })}`);
    }

    // 2. Encryption key: the example default is nominal encryption.
    const current = process.env.ENCRYPTION_KEY ?? readEnvVar(this.envPath, 'ENCRYPTION_KEY');
    if (!current || /^0+$/.test(current) || current.length !== 64) {
      const key = (this.deps.randomKey ?? defaultRandomKey)();
      upsertEnvVar(this.envPath, 'ENCRYPTION_KEY', key, ctx.print, this.envOptions);
      process.env.ENCRYPTION_KEY = key;
      ctx.print(`  ${t('init.infra.key_generated')}`);
    }

    // 3. Connection
    const db = await checkDatabase();
    if (db.level === 'fail') {
      ctx.print(`  ✘ ${db.detail}`);
      const url = await ctx.askText(
        `  ${t('init.infra.database_url')} `,
        readEnvVar(this.envPath, 'DATABASE_URL') ?? undefined
      );
      if (url) {
        upsertEnvVar(this.envPath, 'DATABASE_URL', url, ctx.print, this.envOptions);
        process.env.DATABASE_URL = url;
        ctx.print(`  ${t('init.infra.database_url_saved')}`);
      } else {
        ctx.print(`  ${t('init.infra.start_postgres')}`);
      }
      return; // without a database we cannot continue
    }
    ctx.print(`  ✔ ${db.detail}`);

    // 4. Migrations: the ones that ship with this program, wherever it runs from.
    // It used to look for src/ under the working directory, which an installed
    // build lacks, and an unreadable folder passed with a tick (MNE-001-1223).
    const mig = await checkMigrations({});
    if (mig.level === 'fail') {
      ctx.print(`  ${mig.detail}`);
      if (await ctx.confirm(`  ${t('init.infra.apply_migrations')}`, true)) {
        try {
          (this.deps.runMigrations ?? defaultRunMigrations)();
          ctx.print(`  ✔ ${t('init.infra.migrations_applied')}`);
        } catch (err) {
          ctx.print(`  ✘ ${t('init.infra.failed', { message: (err as Error).message })}`);
          ctx.print(`  ${t('init.infra.run_manually', { command: 'npm run migrate' })}`);
        }
      }
    } else {
      ctx.print(`  ✔ ${mig.detail}`);
    }

    // 5. RLS context: VERIFY only, never reconfigure — the tenant belongs to
    // the identity section, and re-running infra must not reset its state.
    const rls = await this.checkRlsContext();
    ctx.print(`  ${rls.level === 'ok' ? '✔' : '✘'} RLS: ${rls.detail}`);
    if (rls.level === 'fail' && rls.fix) ctx.print(`     ${t('init.infra.fix', { fix: rls.fix })}`);
  }
}

function defaultRandomKey(): string {
  // randomBytes, NOT Math.random: this key protects fiscal credentials and
  // a non-cryptographic PRNG would make it predictable. 32 bytes = 64 hex (AES-256).
  return crypto.randomBytes(32).toString('hex');
}

/**
 * The migrator that sits next to this module: src/database/migrate.ts under tsx
 * (its loader travels in execArgv), dist/database/migrate.js in a build. It is
 * what `npm run migrate` runs, without needing package.json in the working
 * directory nor tsx in the installation.
 */
export function migratorCommand(): string[] {
  return [...process.execArgv, path.join(__dirname, '../../database', `migrate${path.extname(__filename)}`)];
}

function defaultRunMigrations(): void {
  execFileSync(process.execPath, migratorCommand(), { stdio: 'pipe' });
}
