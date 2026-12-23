import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import { resolveEntity } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { SesionNoVerificableError, sujetoAutenticado } from '../auth/sujeto-activo.js';
import { config } from '../config/index.js';
import { currentTenant, query } from '../database/connection.js';
import { entityScope } from '../database/scope.js';
import { t } from '../i18n/index.js';
import type { Direction } from '../services/sat-download/descarga-masiva.js';
import { planSync, syncEntity, syncWindow, type SyncPerson, type SyncResult } from '../services/sat-download/sync.js';
import {
  batchExitCode, declareRisk, describeCommand, ExitCode, gateMutation, optionByKey, usageError, type ExitCodeValue,
} from './kernel/index.js';
import { exitForSat, positiveInt, type Gate, type RunIo } from './sat-download-commands.js';
import type { SatCommandDeps } from './sat-commands.js';

// ============================================================
// `mnemosine sat download sync` (MNE-001-430, #441)
//
// The leaf a firm's cron calls: src/services/sat-download/sync.ts for one
// entity, or for each entity of the firm with an active credential. It handles
// and reports each entity on its own, so one that is skipped, busy or failing
// never stops the next. Metadata only is a property of the command: there is
// no --kind, and nothing here can ask for XML.
//
// WHO RUNS IT. A person only with a verified session AND a terminal; anything
// else is the scheduler, and needs the approval of each entity. There is no
// --user: with no identity provider that flag is a claim, and a claim must not
// stand for a person who is present.
// ============================================================

/** Always the whole previous month and the current one up to yesterday. */
const DEFAULT_WINDOW_DAYS = 62;

export interface SyncIo extends RunIo {
  /** Who the identity provider says is here, or null. */
  session: () => Promise<{ email: string } | null>;
  terminal: boolean;
}

interface Target { tenantId: string; entityId: string; name: string; rfc: string }

/** The active entities of the firm that have an active credential to sync with. */
async function targetsOfFirm(): Promise<Target[]> {
  const tenantId = currentTenant();
  if (!tenantId) throw usageError({ key: 'fiscal_mx.sat.sync.no_firm' });
  const r = await query<Target>(
    `SELECT le.tenant_id AS "tenantId", le.id AS "entityId", le.name, le.tax_id AS rfc
       FROM legal_entities le
       JOIN fiscal_credentials c ON c.entity_id = le.id AND c.tenant_id = le.tenant_id
        AND c.credential_type = 'efirma' AND c.status = 'active'
      WHERE le.tenant_id = $1 AND le.is_active = true
      ORDER BY le.name, le.id`,
    [tenantId]
  );
  return r.rows;
}

async function targetNamed(entity: string | undefined): Promise<Target> {
  const ctx = await resolveEntity(entity);
  return { tenantId: ctx.tenantId, entityId: ctx.entityId, name: ctx.entityName, rfc: ctx.taxId };
}

/** The person this run belongs to, or null: the scheduler. */
async function personHere(tenantId: string | undefined, io: SyncIo): Promise<SyncPerson | null> {
  if (!io.terminal || !tenantId) return null;
  let subject: { email: string } | null;
  try {
    subject = await io.session();
  } catch (err) {
    // A session nobody can verify is not a person: the run is the scheduler's.
    if (err instanceof SesionNoVerificableError) return null;
    throw err;
  }
  if (!subject) return null;
  const { userId, email } = await resolveReviewer(tenantId, subject.email);
  return { userId, email };
}

/** The code of one entity's run; a skipped or busy one has none of its own. */
export function exitForSync(run: SyncResult): ExitCodeValue {
  if (run.errors.length > 0) return exitForSat(run.errors[0]);
  return run.refused.length > 0 ? ExitCode.EXTERNAL_REJECTED : ExitCode.OK;
}

const asksOf = (directions: readonly Direction[]): string =>
  t('fiscal_mx.sat.sync.asks', { directions: directions.length === 2 ? 'both' : directions[0] ?? 'none' });

const DOCUMENT = {
  invoice: 'ingest.census.document.invoice',
  credit_note: 'ingest.census.document.credit_note',
  bill: 'ingest.census.document.bill',
} as const;

/** What one entity's run did: its line, what a person has to look at, then one line per finding. */
function report(target: Target, run: SyncResult, io: SyncIo): void {
  const who = { entity: target.name, rfc: target.rfc };
  if (run.status === 'skipped') return io.log(t('fiscal_mx.sat.sync.skipped', { ...who, reason: String(run.skip) }));
  if (run.status === 'busy') return io.log(t('fiscal_mx.sat.sync.busy', who));
  io.log(t('fiscal_mx.sat.sync.done', {
    ...who, ...run.window, mark: exitForSync(run) === ExitCode.OK ? '✔' : '✘',
    verified: run.verified, loaded: run.loaded, ask: asksOf(run.asked),
    ...run.marks, fetch: run.toFetch.issued + run.toFetch.received,
  }));
  for (const direction of ['issued', 'received'] as const) {
    if (run.toFetch[direction] === 0) continue;
    io.log(io.dim(`  ${t('fiscal_mx.sat.sync.fetch', {
      direction, count: run.toFetch[direction],
      command: `mnemosine sat download create --since ${run.window.from} --until ${run.window.to} ` +
        `--direction ${direction} --kind xml --entity ${target.entityId}`,
    })}`));
  }
  if (run.askSpent) io.log(`  ${t('fiscal_mx.sat.sync.ask_spent')}`);
  if (run.lost > 0) io.log(`  ${t('fiscal_mx.sat.sync.lost', { count: run.lost })}`);
  for (const r of run.refused) io.log(`  ${t('fiscal_mx.sat.sync.refused', { direction: r.direction, code: r.satCode ?? '' })}`);
  if (run.errors.length > 0) io.log(`  ${t('fiscal_mx.sat.sync.failed', { count: run.errors.length })}`);
  for (const err of run.errors) io.reportError(err, exitForSat(err));
  for (const f of run.findings) {
    io.log(`  ⚠ ${t('ingest.census.cancelled_booked', {
      document: t(DOCUMENT[f.source], { number: f.number }), date: f.date, uuid: f.uuid,
    })}`);
  }
}

/** `sat download sync`: what each entity would collect and ask, or (with --live) its run. Returns the exit code. */
export async function runSync(
  opts: { window: number; allEntities?: boolean; entity?: string; concurrency: number }, gate: Gate, io: SyncIo
): Promise<number> {
  if (opts.allEntities && opts.entity) throw usageError({ key: 'fiscal_mx.sat.sync.one_scope' });
  const targets = opts.allEntities ? await targetsOfFirm() : [await targetNamed(opts.entity)];
  if (targets.length === 0) {
    io.log(t('fiscal_mx.sat.sync.none'));
    return ExitCode.OK;
  }
  const window = syncWindow(opts.window, new Date(io.now?.() ?? Date.now()));
  const person = await personHere(targets[0].tenantId, io);
  io.log(io.dim(t('fiscal_mx.sat.sync.actor', { who: person ? 'person' : 'scheduler', by: person?.email ?? '' })));

  if (gate.dryRun || !gate.live) {
    let denied = false;
    for (const x of targets) {
      const plan = await planSync(entityScope(x.tenantId, x.entityId), window, person);
      denied ||= plan.skip !== null;
      const who = { entity: x.name, rfc: x.rfc };
      io.log(plan.skip
        ? t('fiscal_mx.sat.sync.skipped', { ...who, reason: plan.skip })
        : t('fiscal_mx.sat.sync.plan', { ...who, ...window, verify: plan.verify, collect: plan.collect, ask: asksOf(plan.ask) }));
      if (plan.askSpent) io.log(`  ${t('fiscal_mx.sat.sync.ask_spent')}`);
    }
    io.log(io.dim(t('fiscal_mx.sat.sync.nothing_called', { mode: gate.dryRun ? 'dry_run' : 'no_live' })));
    return denied && !opts.allEntities ? ExitCode.PERMISSION : ExitCode.OK;
  }

  const count = { done: 0, skipped: 0, busy: 0, failed: 0 };
  const failures: ExitCodeValue[] = [];
  let findings = 0;
  const fail = (code: ExitCodeValue): void => {
    failures.push(code);
    count.failed += 1;
  };
  const queue = [...targets];
  const worker = async (): Promise<void> => {
    for (let x = queue.shift(); x; x = queue.shift()) {
      try {
        const run = await syncEntity(entityScope(x.tenantId, x.entityId), { window, person, sat: io.sat });
        report(x, run, io);
        findings += run.findings.length;
        const code = exitForSync(run);
        if (code === ExitCode.OK) count[run.status] += 1;
        else fail(code);
      } catch (err) {
        // This database failed, not the SAT: named by its entity, and the next one still runs.
        io.log(t('fiscal_mx.sat.sync.broken', { entity: x.name, rfc: x.rfc }));
        io.reportError(err, exitForSat(err));
        fail(exitForSat(err));
      }
    }
  };
  // Each run holds a connection for its lock: two stay free for the work.
  const room = config.database.poolMax - 2;
  const workers = room < 1 ? 1 : Math.min(opts.concurrency, room);
  await Promise.all(Array.from({ length: workers }, worker));

  if (opts.allEntities) {
    io.log(io.dim(t('fiscal_mx.sat.sync.summary', count)));
  } else {
    if (count.busy > 0) return ExitCode.BLOCKED;
    if (count.skipped > 0) return ExitCode.PERMISSION;
  }
  if (failures.length > 0) return opts.allEntities ? batchExitCode(failures) : failures[0];
  return findings > 0 ? ExitCode.VALIDATION : ExitCode.OK;
}

export function registerSatSync(sat: Command, deps: SatCommandDeps): void {
  const { color: c, shutdown, reportError, session = sujetoAutenticado } = deps;
  const fail = async (err: unknown): Promise<never> => {
    reportError(err, exitForSat(err));
    return shutdown(exitForSat(err));
  };
  // The group is shared, as in sat-download-commands.ts: whichever registers first creates it.
  const download =
    sat.commands.find((existing) => existing.name() === 'download') ??
    describeCommand(sat.command('download').alias('descarga'), 'help.sat.download.description');
  const sync = describeCommand(download.command('sync').alias('sincronizar'), 'help.sat.download.sync.description');
  optionByKey(sync, '--window <days>', 'help.sat.download.sync.option.window', {
    parser: positiveInt('--window'), defaultValue: DEFAULT_WINDOW_DAYS,
  });
  optionByKey(sync, '--all-entities', 'help.sat.download.sync.option.all_entities');
  optionByKey(sync, '--concurrency <n>', 'help.sat.download.sync.option.concurrency', {
    parser: positiveInt('--concurrency'), defaultValue: 1,
  });
  optionByKey(sync, '-e, --entity <idOrName>', 'help.sat.download.option.entity');
  sync.addHelpText('after', () => `\n${t('help.sat.download.sync.footer')}\n`);
  declareRisk(sync, {
    risk: 'externo',
    llave: { innecesaria: t('fiscal_mx.sat.download.sync.key_unneeded') },
    agent: false, remote: 'local-only', longRunning: true,
    writes: 'sat_download_requests, sat_download_packages, sat_census_loads, sat_cfdi_census, and the cancellation ' +
      'marks of xml_documents, invoices and bills; signed metadata requests to the SAT',
  });
  sync.action(async (opts: {
    window: number; allEntities?: boolean; concurrency: number; entity?: string;
    dryRun?: boolean; live?: boolean; yes?: boolean; idempotencyKey?: string;
  }) => {
    try {
      await shutdown(await runSync(opts, gateMutation(sync, opts), {
        log: (line) => stdout.write(`${line}\n`),
        reportError,
        dim: (s) => c.dim(s),
        confirm: () => Promise.resolve(false),
        session,
        terminal: stdin.isTTY === true,
      }));
    } catch (err) {
      await fail(err);
    }
  });
}
