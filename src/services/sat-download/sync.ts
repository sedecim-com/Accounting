import { getClient, query } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { addCalendarDays, calendarDateIn } from '../../utils/calendar-date.js';
import { releaseLockConnection, startLockKeepalive, watchLockConnection } from '../accounting/closing-conductor.js';
import { claimAsk, liveGrant } from '../fiscal-credentials/unattended-grants.js';
import {
  cancelledCfdiFindings, markCensusCancellations, type CancellationMarks, type CancelledCfdiFinding,
} from '../sat-census/cancellations.js';
import { emptyReading, loadCensus, readMetadata } from '../sat-census/census.js';
import { reconcileCensus } from '../sat-census/reconcile.js';
import { readZip } from '../sat-census/zip-reader.js';
import { authenticateWithSat, type SatAuthContext } from './authentication.js';
import {
  OPEN_STATES, requestDownload, SatDownloadError, verifyDownload, type BulkDownloadDeps, type Direction,
} from './descarga-masiva.js';
import { ensurePackage } from './packages.js';

// ============================================================
// EFIRMA-3 2/3 (#441, MNE-001-429) · ONE ENTITY'S METADATA SYNC
//
// One run, for one entity and one window of issue dates:
//
//   1. COLLECT  each open metadata request is verified ONCE (no polling: what
//               the SAT has not finished, a later run collects), and each
//               package of a finished one goes into the census once, by the
//               SHA-256 its load recorded. An archived package is read from
//               the archive at any age; another is downloaded while the SAT
//               still keeps it (72 hours).
//   2. ASK      each window once per direction, metadata only. XML is never
//               asked for: what is missing is counted (`toFetch`).
//   3. MARK     the cancellations the census holds for the window reach the
//               mirror, the invoice and the bill (MNE-001-144); the posted
//               documents that still carry one are findings.
//
// Repeating the window repeats nothing: no request, load or mark twice.
//
// SECURITY: with no person present the run is the scheduler's and it acts only
// under a person's live approval (#441). Without one the entity is SKIPPED by
// a plain read: the vault is not opened, the SAT is not called and no row is
// written. Under a `once` the first run takes the one ask and later runs only
// collect. withCredential decides again at each signed call, so a withdrawal,
// or the daily cap, stops a run in course at its next call.
// ============================================================

/** What the approval names; withCredential lets nothing else through unattended. */
export const SYNC_OPERATION = 'sat_metadata_sync' as const;
/** The clock of the SAT, whatever the zone of the firm. */
const SAT_TIME_ZONE = 'America/Mexico_City';
const LOCK_KEEPALIVE_MS = 5_000;
const DIRECTIONS: readonly Direction[] = ['issued', 'received'];

/** Whole days of issue date, inclusive: YYYY-MM-DD. */
export interface SyncWindow { from: string; to: string }
/** A person with a verified session at a terminal. Anything else is the scheduler. */
export interface SyncPerson { userId: string; email: string }
export type SyncSkip = 'no_efirma' | 'efirma_expired' | 'unattended_disabled' | 'unattended_not_approved';

export interface SyncOptions {
  window: SyncWindow;
  person: SyncPerson | null;
  sat?: BulkDownloadDeps;
}

export interface SyncPlan {
  skip: SyncSkip | null;
  /** Open metadata requests a run would verify. */
  verify: number;
  /** Packages of finished requests a run would load. */
  collect: number;
  ask: Direction[];
  /** The window is not asked for, and the one ask of the approval is taken. */
  askSpent: boolean;
}

export interface SyncRefusal { direction: Direction; errorKey: string | null; satCode: string | null }

export interface SyncResult {
  status: 'done' | 'skipped' | 'busy';
  skip: SyncSkip | null;
  window: SyncWindow;
  verified: number;
  loaded: number;
  asked: Direction[];
  askSpent: boolean;
  /** Requests the SAT answered with a refusal, when asked for or when verified. */
  refused: SyncRefusal[];
  /** Packages of the window nobody kept in the 72 hours the SAT holds them. */
  lost: number;
  marks: CancellationMarks;
  findings: CancelledCfdiFinding[];
  /** CFDI the SAT lists and the system does not have: counted, never requested. */
  toFetch: Record<Direction, number>;
  /** What failed. A denial or a SAT that does not answer ends the calls of the run. */
  errors: unknown[];
}

/** `days` whole days that end yesterday, on the clock of the SAT. */
export function syncWindow(days: number, now: Date = new Date()): SyncWindow {
  const to = addCalendarDays(calendarDateIn(SAT_TIME_ZONE, now), -1);
  return { from: addCalendarDays(to, 1 - days), to };
}

export const syncLockName = (scope: EntityScope): string => `sat-metadata-sync:${scope.entityId}`;

function contextOf(scope: EntityScope, person: SyncPerson | null): SatAuthContext {
  const entity = { tenantId: scope.tenantId, entityId: scope.entityId };
  return person
    ? { ...entity, actor: person.email, unattended: false }
    : { ...entity, actor: 'scheduler', unattended: true, operation: SYNC_OPERATION };
}

/** Why the entity cannot run, or null. Plain reads: nothing is decrypted, called or written. */
async function skipReason(scope: EntityScope, unattended: boolean): Promise<SyncSkip | null> {
  const r = await query<{ valid: boolean; allowed: boolean }>(
    `SELECT valid_to > NOW() AS valid, unattended_access AS allowed FROM fiscal_credentials
      WHERE tenant_id = $1 AND entity_id = $2 AND credential_type = 'efirma' AND status = 'active'`,
    [scope.tenantId, scope.entityId]
  );
  if (!r.rows[0]) return 'no_efirma';
  if (!r.rows[0].valid) return 'efirma_expired';
  if (!unattended) return null;
  if (!r.rows[0].allowed) return 'unattended_disabled';
  return (await liveGrant(scope, SYNC_OPERATION)) ? null : 'unattended_not_approved';
}

async function openRequests(scope: EntityScope): Promise<string[]> {
  const r = await query<{ id: string }>(
    `SELECT id FROM sat_download_requests
      WHERE tenant_id = $1 AND entity_id = $2 AND request_type = 'Metadata'
        AND status = ANY($3) AND sat_request_id IS NOT NULL
      ORDER BY requested_at`,
    [scope.tenantId, scope.entityId, OPEN_STATES]
  );
  return r.rows.map((row) => row.id);
}

interface PendingPackage { requestId: string; rfc: string; packageId: string; lost: boolean; ofWindow: boolean }

/** Packages of finished metadata requests that no load of the entity has, by SHA-256. */
async function pendingPackages(scope: EntityScope, window: SyncWindow): Promise<PendingPackage[]> {
  const r = await query<PendingPackage>(
    `SELECT r.id AS "requestId", r.rfc, k.package_id AS "packageId",
            (p.id IS NULL AND r.verified_at <= NOW() - INTERVAL '72 hours') AS lost,
            (r.period_start < ($4::date + 1) AND r.period_end >= $3::date) AS "ofWindow"
       FROM sat_download_requests r
      CROSS JOIN LATERAL unnest(r.package_ids) AS k(package_id)
       LEFT JOIN sat_download_packages p
         ON p.tenant_id = r.tenant_id AND p.entity_id = r.entity_id AND p.package_id = k.package_id
      WHERE r.tenant_id = $1 AND r.entity_id = $2 AND r.request_type = 'Metadata' AND r.status = 'finished'
        AND NOT EXISTS (SELECT 1 FROM sat_census_loads l
                         WHERE l.entity_id = r.entity_id AND l.file_sha256 = p.zip_sha256)
      ORDER BY r.requested_at, k.package_id`,
    [scope.tenantId, scope.entityId, window.from, window.to]
  );
  return r.rows;
}

const periodOf = (window: SyncWindow): { start: string; end: string } =>
  ({ start: `${window.from}T00:00:00`, end: `${window.to}T23:59:59` });

/** The directions nobody asked this exact window for: no request of it is open, finished or empty. */
async function directionsToAsk(scope: EntityScope, window: SyncWindow): Promise<Direction[]> {
  const { start, end } = periodOf(window);
  const r = await query<{ direction: Direction }>(
    `SELECT DISTINCT direction FROM sat_download_requests
      WHERE tenant_id = $1 AND entity_id = $2 AND request_type = 'Metadata'
        AND period_start = $3 AND period_end = $4 AND status = ANY($5)`,
    [scope.tenantId, scope.entityId, start, end, [...OPEN_STATES, 'finished', 'no_data']]
  );
  return DIRECTIONS.filter((d) => !r.rows.some((row) => row.direction === d));
}

/** Whether the live approval is a `once` whose ask is taken. */
async function askIsSpent(scope: EntityScope, unattended: boolean): Promise<boolean> {
  if (!unattended) return false;
  const grant = await liveGrant(scope, SYNC_OPERATION);
  return grant?.mode === 'once' && grant.askClaimedAt !== null;
}

/** What a run would do now. Reads only this database: it never calls the SAT nor opens the vault. */
export async function planSync(scope: EntityScope, window: SyncWindow, person: SyncPerson | null): Promise<SyncPlan> {
  const skip = await skipReason(scope, person === null);
  if (skip) return { skip, verify: 0, collect: 0, ask: [], askSpent: false };
  const missing = await directionsToAsk(scope, window);
  const askSpent = missing.length > 0 && (await askIsSpent(scope, person === null));
  return {
    skip: null,
    verify: (await openRequests(scope)).length,
    collect: (await pendingPackages(scope, window)).filter((p) => !p.lost).length,
    ask: askSpent ? [] : missing,
    askSpent,
  };
}

/** One run at a time per entity. `fn` gets a check that the lock still stands; null = another run has it. */
async function underSyncLock<T>(scope: EntityScope, fn: (assertHeld: () => void) => Promise<T>): Promise<T | null> {
  const client = await getClient();
  const watch = watchLockConnection(client);
  try {
    await client.query('BEGIN');
    const got = await client.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [syncLockName(scope)]
    );
    if (!got.rows[0]?.ok) return null;
    const keepalive = startLockKeepalive(client, LOCK_KEEPALIVE_MS);
    try {
      return await fn(() => {
        if (watch.error() ?? keepalive.lost()) {
          throw new Error('The sync lost the lock of its entity and stopped before its next call to the SAT');
        }
      });
    } finally {
      await keepalive.stop();
    }
  } finally {
    try {
      await releaseLockConnection(client);
    } finally {
      watch.stop();
    }
  }
}

/** A failure of one request or package is recorded and the run goes on; any other ends its calls. */
function recordOrStop(err: unknown, run: SyncResult): void {
  if (!(err instanceof SatDownloadError) || err.key === 'sat_download.transport_failed') throw err;
  run.errors.push(err);
}

async function collect(
  scope: EntityScope, ctx: SatAuthContext, opts: SyncOptions, run: SyncResult, assertHeld: () => void
): Promise<void> {
  for (const id of await openRequests(scope)) {
    assertHeld();
    try {
      const state = await verifyDownload(ctx, id, opts.sat);
      run.verified += 1;
      if (state.status === 'rejected' || state.status === 'error' || state.status === 'expired') {
        const r = await query<{ direction: Direction }>(
          'SELECT direction FROM sat_download_requests WHERE id = $1 AND tenant_id = $2 AND entity_id = $3',
          [id, scope.tenantId, scope.entityId]
        );
        run.refused.push({ direction: r.rows[0].direction, errorKey: state.errorKey, satCode: state.satCode });
      }
    } catch (err) {
      recordOrStop(err, run);
    }
  }
  for (const p of await pendingPackages(scope, opts.window)) {
    if (p.lost) {
      if (p.ofWindow) run.lost += 1;
      continue;
    }
    assertHeld();
    try {
      const pkg = await ensurePackage(ctx, scope, { id: p.requestId }, p.packageId, opts.sat);
      const reading = emptyReading();
      try {
        for (const entry of readZip(pkg.bytes, { accept: (name) => name.toLowerCase().endsWith('.txt') })) {
          readMetadata(entry.data.toString('utf8'), p.rfc, reading, entry.name);
        }
      } catch {
        throw new SatDownloadError(`Package ${p.packageId} could not be read`, 'sat_download.package_not_readable', 'ambiguous');
      }
      await loadCensus(scope, {
        source: 'metadata', fileName: `${p.packageId}.zip`, sha256: pkg.sha256, loadedBy: opts.person?.userId ?? null,
      }, reading);
      run.loaded += 1;
    } catch (err) {
      recordOrStop(err, run);
    }
  }
}

async function ask(
  scope: EntityScope, ctx: SatAuthContext, opts: SyncOptions, run: SyncResult, assertHeld: () => void
): Promise<void> {
  const missing = await directionsToAsk(scope, opts.window);
  if (missing.length === 0) return;
  if (await askIsSpent(scope, ctx.unattended)) {
    run.askSpent = true;
    return;
  }
  // A denial stops here: before the ask of a `once` is taken and before a
  // request row is written.
  assertHeld();
  await authenticateWithSat(ctx, opts.sat);
  let askClaim: Date | undefined;
  const grant = ctx.unattended ? await liveGrant(scope, SYNC_OPERATION) : null;
  if (grant?.mode === 'once') {
    const claimed = await claimAsk(scope, grant.id);
    if (!claimed) {
      run.askSpent = true;
      return;
    }
    askClaim = claimed;
  }
  for (const direction of missing) {
    assertHeld();
    const state = await requestDownload(
      ctx, { direction, requestType: 'Metadata', ...periodOf(opts.window), askClaim }, opts.sat
    );
    if (state.status === 'rejected') run.refused.push({ direction, errorKey: state.errorKey, satCode: state.satCode });
    else run.asked.push(direction);
  }
}

/** One run for one entity. It throws only on what is not the SAT's or the credential's doing. */
export async function syncEntity(scope: EntityScope, opts: SyncOptions): Promise<SyncResult> {
  const { window, person } = opts;
  const run: SyncResult = {
    status: 'done', skip: null, window, verified: 0, loaded: 0, asked: [], askSpent: false, refused: [], lost: 0,
    marks: { mirror: 0, invoices: 0, bills: 0 }, findings: [], toFetch: { issued: 0, received: 0 }, errors: [],
  };
  const skip = await skipReason(scope, person === null);
  if (skip) return { ...run, status: 'skipped', skip };

  const ctx = contextOf(scope, person);
  const done = await underSyncLock(scope, async (assertHeld) => {
    try {
      await collect(scope, ctx, opts, run, assertHeld);
      await ask(scope, ctx, opts, run, assertHeld);
    } catch (err) {
      run.errors.push(err);
    }
    // What the census already holds is this database's: marked and counted
    // even when the SAT did not answer.
    run.marks = await markCensusCancellations(scope, window.from, window.to);
    run.findings = await cancelledCfdiFindings(scope, window.from, window.to);
    for (const item of (await reconcileCensus(scope, window.from, window.to)).toFetch) run.toFetch[item.direction] += 1;
    return run;
  });
  return done ?? { ...run, status: 'busy' };
}
