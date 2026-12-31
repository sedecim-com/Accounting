import fs from 'fs';
import path from 'path';
import pg from 'pg';
import { config } from '../config/index.js';
import { loadSatGroupingCodes } from '../services/accounting/load-sat-grouping-codes.js';
import { logOperatorError } from '../utils/safe-error-log.js';
import { holdingTheList, migratorArguments, NothingWritten, putBackInForce, type BackInForce } from './back-in-force.js';
import { newerDatabaseText, newerMigrations, ownMigrations } from './newer-database.js';

// __dirname is available natively under CommonJS output (tsx/node)

// Dedicated pool: migrations run DDL and connect as mnemosine_owner,
// separate from the application role. The pool from connection.ts is
// deliberately NOT imported — that one carries the tenant context and the DDL-less role.
const pool = new pg.Pool({ connectionString: config.database.migrationUrl, max: 1 });

/**
 * Nueve archivos quedaron compartiendo cuatro números antes de que existiera
 * esta guarda y ya están aplicados en bases desplegadas: renumerarlos rompería
 * instalaciones, así que se documentan y se toleran.
 *
 * SON NOMBRES, NO PREFIJOS, Y ESA ES TODA LA GUARDA (#88). Hasta T1 esto era
 * `new Set(['012','014','015','018'])` —los NÚMEROS—, así que el perdón cubría
 * también a los archivos que aún no existían: un `014_migracion_nueva_de_hoy.sql`
 * pasaba la guarda, y como el orden de ejecución es `files.sort()`, corría ANTES
 * de las 015 a 069. El comentario ya decía «cualquier duplicado NUEVO es un
 * error» y el código no podía distinguir nuevo de histórico, porque no miraba
 * el archivo sino su número.
 *
 * Esta lista NO CRECE. Un duplicado nuevo se renumera al siguiente libre; el
 * criterio E0.2 del tablero vigila que siga teniendo exactamente estos nueve.
 * Reparto de rangos para el plan de cierre en docs/migraciones.md.
 */
const DUPLICADOS_HISTORICOS = new Set([
  '012_ai_drafts_unique_source.sql',
  '012_fix_mv_account_balance_summary.sql',
  '014_ai_external_ops.sql',
  '014_fiscal_credentials.sql',
  '014_rls_tenant_isolation.sql',
  '015_account_roles.sql',
  '015_identities.sql',
  '018_ai_sessions.sql',
  '018_fix_account_roles_unique.sql',
]);

export function assertNumeracionUnica(files: string[]): void {
  const porNumero = new Map<string, string[]>();
  for (const f of files) {
    const n = f.slice(0, 3);
    if (!/^\d{3}$/.test(n)) {
      throw new Error(`Migración sin prefijo numérico de tres dígitos: ${f}`);
    }
    porNumero.set(n, [...(porNumero.get(n) ?? []), f]);
  }
  // Un número con varios archivos sólo se perdona si TODOS ellos son
  // históricos. En cuanto uno solo es nuevo, el choque se denuncia entero —y
  // se señala cuál es el intruso, que es lo que hace accionable el mensaje.
  const choques = [...porNumero.entries()]
    .filter(([, fs]) => fs.length > 1 && fs.some((f) => !DUPLICADOS_HISTORICOS.has(f)))
    .map(([n, fs]) => {
      const nuevos = fs.filter((f) => !DUPLICADOS_HISTORICOS.has(f));
      return `  ${n}: ${fs.join(', ')}  → sobra${nuevos.length > 1 ? 'n' : ''}: ${nuevos.join(', ')}`;
    });
  if (choques.length > 0) {
    const libre = String(
      Math.max(...[...porNumero.keys()].map(Number)) + 1
    ).padStart(3, '0');
    throw new Error(
      `Números de migración duplicados (el siguiente libre es ${libre}):\n${choques.join('\n')}`
    );
  }
}

/**
 * The last migration number that broke the max + 1 rule. Three jumps happened
 * before the rule had a guard: 176 → 250, 250 → 310 and 310 → 324. They are
 * applied in deployed databases, so they are history and are never renumbered.
 * The owner decided on 15 Nov 2026 (#158) that max + 1 rules from here on.
 */
export const LAST_OUT_OF_SEQUENCE_MIGRATION = 324;

/**
 * Fails when a migration numbered above LAST_OUT_OF_SEQUENCE_MIGRATION does not
 * take the next number. It runs after assertNumeracionUnica, which reports
 * duplicates, so here every number is counted once.
 */
export function assertNextIsMaxPlusOne(files: string[]): void {
  const numbers = [...new Set(files.map((f) => Number(f.slice(0, 3))))].sort((a, b) => a - b);
  const pad = (n: number) => String(n).padStart(3, '0');
  let previous = LAST_OUT_OF_SEQUENCE_MIGRATION;
  for (const n of numbers.filter((x) => x > LAST_OUT_OF_SEQUENCE_MIGRATION)) {
    if (n !== previous + 1) {
      throw new Error(
        `Migration ${pad(n)} breaks the max + 1 rule: after ${pad(previous)} the next number is ` +
          `${pad(previous + 1)} (docs/migraciones.md, #158)`
      );
    }
    previous = n;
  }
}

/**
 * The advisory lock every run takes before it reads public.migrations.
 * Advisory locks are per database, so two firms' databases on one cluster
 * never wait on each other; hashed the same way as closing-conductor.ts.
 */
export const MIGRATION_LOCK_NAME = 'mnemosine:migrate';

/** Said whenever a run ends without its last step, whatever stopped it. */
const RUN_AGAIN =
  'The isolation policies, the last step, did not run. ' +
  'Run `npm run migrate` again until it ends without an error, before starting the program.';

export interface MigrationRunOptions {
  /** Directory of NNN_name.sql files, applied in sorted order. */
  migrationsDir: string;
  /** Hardening script re-applied after every run, or null to skip it. */
  hardeningPath: string | null;
  /** Load the SAT's grouping codes that are missing, once everything else went in. Off unless asked for. */
  loadGroupingCodes?: boolean;
}

/**
 * The script takes an exclusive lock on every table, one after another and in
 * one transaction, so it can cross with whoever holds one and waits for another:
 * the autovacuum of a table with new rows does. PostgreSQL then aborts one of
 * the two, and an aborted transaction is meant to be run again; the script left
 * nothing, and it is idempotent. Only that error: any other is told at once.
 */
const DEADLOCK = '40P01';
const HARDENING_ATTEMPTS = 3;

/**
 * Re-applies the hardening script; false when it failed. Called from the
 * finally of applyMigrations, never from inside its try. The runs without it are
 * those that did not get to know that the database is not a newer one
 * (MNE-001-1391): it is, or this copy has no migrations, or the question failed.
 * These are the policies of this copy, and on a newer database they would be put
 * over tables it does not know.
 *
 * El endurecimiento corre SIEMPRE — su comentario decía «ALWAYS» y vivía
 * dentro del try, así que un fallo a mitad de la corrida se lo saltaba:
 * las migraciones que SÍ se aplicaron antes del fallo quedaban con sus
 * tablas creadas y sin política, que es la fuga silenciosa que este
 * bloque existe para impedir. En el finally cubre lo aplicado pase lo
 * que pase, y el proceso sale en rojo igualmente.
 */
async function applyHardening(client: pg.ClientBase, rlsPath: string | null): Promise<boolean> {
  if (!rlsPath || !fs.existsSync(rlsPath)) return true;
  console.log('  Applying isolation policies...');
  const policies = fs.readFileSync(rlsPath, 'utf-8');
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(policies);
      return true;
    } catch (rlsError) {
      if ((rlsError as { code?: string }).code === DEADLOCK && attempt < HARDENING_ATTEMPTS) {
        console.log('  Another process of the database held those tables (deadlock): nothing was applied, and the policies are applied again.');
        continue;
      }
      logOperatorError(rlsError, 'Hardening failed:');
      return false;
    }
  }
}

/**
 * MNE-001-1378 (#1428): the SAT's list of grouping codes is a fact of the
 * installation, as the tables are. A new one is born with it, one that has none
 * or a part of it gets the rest here, and doctor names this command. False when
 * it failed, with a message of its own: RUN_AGAIN says that the isolation
 * policies did not run, and here they did.
 */
async function loadGroupingCodes(client: pg.ClientBase): Promise<boolean> {
  try {
    const codes = await holdingTheList(client, () => loadSatGroupingCodes((sql, params) => client.query(sql, params)));
    console.log(`SAT grouping codes (Anexo 24): ${codes.listed} listed, ${codes.added} added now.`);
    return true;
  } catch (error) {
    logOperatorError(error, 'Loading the SAT grouping codes failed:');
    console.error('The migrations and the isolation policies are applied. Run `npm run migrate` again to load the list.');
    return false;
  }
}

/**
 * Applies the pending migrations on `client` and returns true when every
 * step succeeded. It never exits the process: runMigrations below owns that.
 */
export async function applyMigrations(
  client: pg.ClientBase,
  options: MigrationRunOptions
): Promise<boolean> {
  let fallo = false;
  let compatible = false;
  // ============================================================
  // ONE RUNNER AT A TIME PER DATABASE (#373).
  //
  // The deploy runs migrate as a pre-step or a Job, so two replicas or two
  // overlapping deploys can start it together. Without this, both read the
  // same pending file from public.migrations and both execute it: the loser
  // dies on a duplicate (even CREATE TABLE IF NOT EXISTS races in the
  // catalog) and anything non-transactional in the file happens twice.
  //
  // A SESSION lock, not a transaction one: it must span every per-file
  // transaction and the hardening. It is taken BEFORE the try, so a run that
  // never got it never unlocks, and it is released in the finally, so a
  // failed run frees it at once instead of when its connection closes.
  // No timeout of its own: the waiter is bounded by the deploy step.
  // ============================================================
  const free = await client.query<{ ok: boolean }>(
    'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok',
    [MIGRATION_LOCK_NAME]
  );
  if (!free.rows[0].ok) {
    console.log('  Another migrate run holds the lock; waiting for it to finish...');
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [MIGRATION_LOCK_NAME]);
  }
  try {
    // ============================================================
    // EL PISO: FILTRAR EN SILENCIO SE VUELVE ERROR.
    //
    // El corredor conecta como mnemosine_owner, que bajo FORCE ROW LEVEL
    // SECURITY está SUJETO a las políticas y sin GUC de inquilino las evalúa
    // a falso: un INSERT...SELECT sobre una tabla de inquilino "termina bien"
    // habiendo leído CERO filas. Así se perdieron las siembras de la 025 (la
    // confesó la 026) y de la 043 (colisión de folio el 2026-08-31), y los
    // rellenos de la 037 y la purga de secretos de la 040 (reparados por la
    // 046). Con row_security=off Postgres no desactiva RLS: LANZA 42501 en
    // cuanto una política fuera a aplicarse — el mismo default de pg_dump,
    // por la misma razón. Una migración de datos legítima lo declara con
    // `SET LOCAL row_security = on` y el bucle por inquilino (docs/
    // migraciones.md); el opt-in muere con el COMMIT de su transacción.
    // ============================================================
    await client.query('SET row_security = off');
    // Create migrations tracking table
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) UNIQUE NOT NULL,
        executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Inside the lock, because a newer version may be migrating at this moment.
    const { migrationsDir } = options;
    const files = ownMigrations(migrationsDir);
    const newer = await newerMigrations((sql, params) => client.query(sql, params), files);
    if (newer) {
      console.error(newerDatabaseText(newer));
      return false;
    }
    compatible = true;

    assertNumeracionUnica(files);
    assertNextIsMaxPlusOne(files);

    for (const file of files) {
      const existing = await client.query(
        'SELECT id FROM public.migrations WHERE filename = $1',
        [file]
      );

      if (existing.rows.length > 0) {
        console.log(`  Skipping ${file} (already executed)`);
        continue;
      }

      console.log(`  Executing ${file}...`);
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');


      // Ejecutar el .sql y anotarlo en public.migrations son UN acto, no
      // dos. Antes eran dos transacciones implícitas: un fallo entre ambas
      // dejaba la migración aplicada y sin registrar, y la siguiente corrida
      // la re-ejecutaba — lo que revienta en cualquier migración no
      // idempotente y, peor, re-corre los rellenos de datos. El BEGIN
      // envuelve las dos; el ROLLBACK deshace ambas o ninguna.
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO public.migrations (filename) VALUES ($1)',
          [file]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
      console.log(`  Completed ${file}`);
    }

    console.log('All migrations complete.');
  } catch (error) {
    logOperatorError(error, 'Migration failed:');
    fallo = true;
  } finally {
    if (compatible && !(await applyHardening(client, options.hardeningPath))) {
      console.error(RUN_AGAIN);
      fallo = true;
    }
    // It failed before it knew whether the database is newer: the policies did not run either.
    if (fallo && !compatible) console.error(RUN_AGAIN);
    // Still inside the lock: a newer version that got in here would migrate, and
    // this copy would write its list over a database it had not compared itself with.
    if (compatible && !fallo && options.loadGroupingCodes && !(await loadGroupingCodes(client))) fallo = true;
    // After the hardening and the list, which must not interleave with another run either.
    // If the connection is gone the server already dropped the lock with it.
    // A false here means this session never held it: the lock was taken on
    // another backend, which is what a transaction-mode pooler does, and it
    // stays held there, so every later run would wait on it. That is a red run.
    try {
      const unlocked = await client.query<{ released: boolean }>(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS released',
        [MIGRATION_LOCK_NAME]
      );
      if (!unlocked.rows[0].released) {
        console.error(
          'Migration lock was not held by this session (is MIGRATION_DATABASE_URL a transaction-mode pooler?)'
        );
        fallo = true;
      }
    } catch (unlockError) {
      logOperatorError(unlockError, 'Releasing the migration lock failed:');
      fallo = true;
    }
  }
  return !fallo;
}

/** `npm run migrate`, or the one other act this entry knows, which applies no migration (back-in-force.ts). */
async function runMigrations(backInForce: BackInForce | null) {
  const client = await pool.connect();
  // What a data migration reports with RAISE NOTICE (how many rows it moved,
  // how many it left to a person: 104, 328, 346) reaches whoever runs this,
  // not only a server log that by default keeps warnings and up. Only the ones
  // that name their migration («346: …», «migration 346: …»): the «does not
  // exist, skipping» notices of IF [NOT] EXISTS carry the same SQLSTATE and
  // would bury them on a fresh install.
  client.on('notice', (n) => {
    if (/^(migration )?\d{3}: /.test(n.message ?? '')) console.log(`  ${n.message}`);
  });
  // A connection that is lost (MNE-001-1218) also emits `error`, and with no
  // listener Node ends the process there, before any message below. The query
  // that was waiting rejects too, and that is where the failure is told.
  client.on('error', () => undefined);
  let ok = false;
  try {
    if (backInForce) {
      console.log(await putBackInForce(client, backInForce, { lockName: MIGRATION_LOCK_NAME }));
      ok = true;
    } else {
      ok = await applyMigrations(client, {
        migrationsDir: path.join(__dirname, 'migrations'),
        hardeningPath: path.join(__dirname, 'rls-policies.sql'),
        loadGroupingCodes: true,
      });
    }
  } finally {
    client.release();
    await pool.end();
  }
  if (!ok) {
    process.exit(1);
  }
}

// ============================================================
// MIGRAR SÓLO CUANDO SE INVOCA, NO CUANDO SE IMPORTA
//
// `runMigrations()` estaba aquí suelta, y este archivo exporta además
// assertNumeracionUnica, que una prueba unitaria importa. El import ejecutaba
// las migraciones: en CI —donde el job unitario NO tiene Postgres a propósito—
// eso reventaba con ECONNREFUSED y ponía el job en rojo con las 2007 pruebas
// en verde, porque vitest falla ante un error no manejado aunque no falle
// ninguna aserción. En la máquina de quien desarrolla no se veía: había un
// Postgres escuchando, así que `npm test` migraba su base sin decírselo.
//
// Es el mismo cerrojo que ya lleva mnemosine.ts: bajo CJS (tsx / node dist)
// require.main identifica al archivo que se invocó.
// ============================================================
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  // El .catch no es decorativo: runMigrations marca `fallo` y sale por su
  // cuenta ante un error de migracion, pero un rechazo del `finally`
  // (pool.end) escapa a su try/catch interno. Sin este backstop seria un
  // unhandled rejection y el proceso saldria en VERDE tras fallar.
  let backInForce: BackInForce | null = null;
  Promise.resolve()
    .then(() => {
      backInForce = migratorArguments(process.argv.slice(2));
      return runMigrations(backInForce);
    })
    .catch((err) => {
      if (err instanceof NothingWritten) {
        console.error(err.message);
      } else if (backInForce) {
        logOperatorError(err, 'Putting the grouping codes back in force failed; `doctor` says how they are now:');
      } else {
        // The run never got to applyMigrations' own report: no connection, or it
        // was lost while waiting for the lock.
        logOperatorError(err, 'Migration failed:');
        console.error(RUN_AGAIN);
      }
      process.exit(1);
    });
}
