import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import pg from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, enterTenant, getClient, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearRespaldo } from '../../src/services/backup/backup-service.js';
import { exportarInquilino } from '../../src/services/backup/exportacion-inquilino.js';
import { storeCredential } from '../../src/services/fiscal-credentials/service.js';
import { claimAsk, grant, withdraw, type UnattendedMode } from '../../src/services/fiscal-credentials/unattended-grants.js';
import { clearSatTokenCache } from '../../src/services/sat-download/authentication.js';
import { downloadPackage, requestDownload, verifyDownload } from '../../src/services/sat-download/descarga-masiva.js';
import { planSync, syncEntity, syncLockName, type SyncResult } from '../../src/services/sat-download/sync.js';
import { setVaultForTesting, type SecretVault } from '../../src/services/vault/index.js';
import { contentOfSealed, useThrowawayBackupKey, type BackupKeyForTests } from '../helpers/backup-key.js';
import { makeZip } from '../sat-census/make-zip.js';
import { defaultScript, SIMULATED_TOKEN, startSatSimulator, type SatSimulator } from '../sat-download/sat-simulator.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-429 part C (#441): one entity's metadata sync, against a real
// database and the local SAT simulator (invariant 7). The e.firma is the
// synthetic one of tests/fixtures/certs, in a vault that counts its reads.
// Every RFC, name and UUID here is synthetic.
// ============================================================

const CERT_DIR = path.join(__dirname, '..', 'fixtures', 'certs');
const KEY = fs.readFileSync(path.join(CERT_DIR, 'fiel.key'));
const RFC = 'AAA010101AAA';
const THEM = 'SIN060101AB1';
const PASSPHRASE = 'test1234';
const WINDOW = { from: '2026-08-01', to: '2026-08-31' };
const HEADER =
  'Uuid~RfcEmisor~NombreEmisor~RfcReceptor~NombreReceptor~RfcPac~FechaEmision~FechaCertificacionSat~Monto~EfectoComprobante~Estatus~FechaCancelacion';
const U = (n: number): string => `aaaaaaaa-4290-4000-8000-${String(n).padStart(12, '0')}`;

let sim: SatSimulator;
let vaultReads = 0;
let vaultFails = false;
const blobs = new Map<string, Buffer>();

const scopeOf = (x: Fixture) => entityScope(x.tenantId, x.entityId);
const sat = () => ({ url: sim.url, requestUrl: `${sim.base}/Solicita`, verifyUrl: `${sim.base}/Verifica`, downloadUrl: `${sim.base}/Descarga` });
const cron = (x: Fixture) => ({
  tenantId: x.tenantId, entityId: x.entityId, actor: 'scheduler', unattended: true, operation: 'sat_metadata_sync' as const,
});
const run = (x: Fixture, window = WINDOW): Promise<SyncResult> => syncEntity(scopeOf(x), { window, person: null, sat: sat() });
const approve = (x: Fixture, mode: UnattendedMode) => grant(scopeOf(x), {
  operation: 'sat_metadata_sync', mode, typedRfc: RFC,
  approver: { userId: x.userId, email: 'owner@efirma-3.test', verified: false },
});

/** A firm with an active e.firma, no approval, and its policies answered. */
async function firm(name: string): Promise<Fixture> {
  const x = await crearInquilino(`EFIRMA-3 sync ${name}`);
  await seedPolicies({ tenantId: x.tenantId });
  await resolvePolicy({ tenantId: x.tenantId }, 'efirma_max_accesos_diarios', '96', x.userId);
  await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [RFC, x.entityId, x.tenantId]);
  await storeCredential({
    tenantId: x.tenantId, entityId: x.entityId, consentBy: 'owner@efirma-3.test', maxDailyAccess: 1000,
    material: { cer: fs.readFileSync(path.join(CERT_DIR, 'fiel.cer')), key: Buffer.from(KEY), password: PASSPHRASE },
  });
  return x;
}

const line = (n: number, day: string, status: '0' | '1', received = false): string => {
  const [issuer, receiver] = received ? [THEM, RFC] : [RFC, THEM];
  return `${U(n)}~${issuer}~Emisor SA~${receiver}~Receptor SA~SAT970701NN3~2026-08-${day} 10:00:00~` +
    `2026-08-${day} 10:05:00~1160.00~I~${status}~${status === '0' ? `2026-08-${day} 18:00:00` : ''}`;
};
const metadataZip = (...lines: string[]): Buffer =>
  makeZip([{ name: 'metadata.txt', data: [HEADER, ...lines].join('\r\n') + '\r\n' }]);

/** The simulated SAT finishes the n-th request it accepted, with one package. */
function finish(n: number, packageId: string, zip: Buffer): void {
  sim.verifyById.set(sim.asked[n].id, { state: '3', packages: [packageId], count: 1 });
  sim.zipById.set(packageId, zip);
}
const ops = (): string[] => sim.actions.map((a) => a.slice(a.lastIndexOf('/') + 1));
const rowsOf = async (x: Fixture) => (await query<{ direction: string; type: string; status: string; actor: string; error: string | null }>(
  `SELECT direction, request_type AS type, status, actor, error_key AS error FROM sat_download_requests
    WHERE tenant_id = $1 AND entity_id = $2 ORDER BY requested_at, direction`, [x.tenantId, x.entityId]
)).rows;
const accessOf = async (x: Fixture) => (await query<{ purpose: string; actor: string; unattended: boolean; outcome: string; reason: string | null }>(
  `SELECT purpose, actor, unattended, outcome, denied_reason AS reason FROM fiscal_credential_access_log
    WHERE tenant_id = $1 AND entity_id = $2 ORDER BY id`, [x.tenantId, x.entityId]
)).rows;
const loadsOf = async (x: Fixture) => (await query<{ sha: string }>(
  'SELECT file_sha256 AS sha FROM sat_census_loads WHERE entity_id = $1', [x.entityId]
)).rows.length;

/** A stamped, posted, unpaid invoice of August carrying `uuid`, with its mirror row. Returns its number. */
async function invoice(x: Fixture, uuid: string): Promise<string> {
  const [entry, customer, id] = [uuidv4(), uuidv4(), uuidv4()];
  const number = `INV-429-${id.slice(0, 6)}`;
  await query(
    `INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id,
       entry_date, posted_date, status, total_debits, total_credits, description, created_by, posted_by)
     VALUES ($1, $2, 'standard', $3, $4, '2026-08-10', '2026-08-10', 'posted', 1160, 1160, 'EFIRMA-3 test', $5, $5)`,
    [entry, `E429-${entry.slice(0, 8)}`, x.entityId, x.periodos[8], x.userId]
  );
  await query(
    `INSERT INTO audit_log (user_id, tenant_id, action, entity_type, entity_id, reason)
     VALUES ($1, $2, 'post', 'journal_entries', $3, 'entry injected by the EFIRMA-3 test')`, [x.userId, x.tenantId, entry]
  );
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, $3, 'Cliente sintético', 'MXN', $4)`, [customer, x.entityId, `C-429-${customer.slice(0, 8)}`, x.userId]
  );
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount,
       amount_due, currency_code, invoice_date, due_date, status, cfdi_uuid, cfdi_status, journal_entry_id, created_by)
     VALUES ($1,$2,$3,$4,1000,160,1160,1160,'MXN','2026-08-10','2026-08-10','sent',$5,'stamped',$6,$7)`,
    [id, x.entityId, number, customer, uuid, entry, x.userId]
  );
  await query(
    `INSERT INTO xml_documents (entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc,
       receptor_rfc, subtotal, total, moneda, xml_content, xml_hash, import_source, processing_status)
     VALUES ($1,'cfdi_ingreso',$2,'4.0','2026-08-10',$3,$4,1000,1160,'MXN','<x/>',$2,'manual_upload','completed')`,
    [x.entityId, uuid.toUpperCase(), RFC, THEM]
  );
  return number;
}

beforeAll(async () => {
  setVaultForTesting({
    backend: 'test',
    put: async (ctx: { entityId: string }, blob: Buffer) => {
      blobs.set(ctx.entityId, Buffer.from(blob));
      return { backend: 'test', ref: `test://${ctx.entityId}` };
    },
    get: async (ctx: { entityId: string }) => {
      vaultReads += 1;
      if (vaultFails) throw new Error('the vault did not answer');
      return Buffer.from(blobs.get(ctx.entityId)!);
    },
    destroy: async () => undefined,
    healthCheck: async () => ({ healthy: true }),
  } as unknown as SecretVault);
  sim = await startSatSimulator();
});

beforeEach(() => {
  clearSatTokenCache();
  sim.requests.length = 0;
  sim.actions.length = 0;
  sim.asked.length = 0;
  sim.verifyById.clear();
  sim.zipById.clear();
  sim.failing = false;
  sim.script = defaultScript();
  // The SAT has not finished anything until a test says so.
  sim.script.verify = { code: '5000', state: '2', requestCode: '5000', count: 0, packages: [] };
  vaultReads = 0;
  vaultFails = false;
});

afterAll(async () => {
  await sim.close();
  setVaultForTesting(null);
  await drainAttestations(3000);
  await closeDatabase();
});

describe('what the engine refuses with nobody present', () => {
  const august = { start: '2026-08-01T00:00:00', end: '2026-08-31T23:59:59' };

  it('refuses the XML: asking for it, verifying it and downloading it, with no quota, row or call', async () => {
    const x = await firm('no XML');
    await approve(x, 'always');
    const refused = { key: 'sat_download.unattended_metadata_only' };
    await expect(requestDownload(cron(x), { direction: 'issued', requestType: 'CFDI', ...august }, sat())).rejects.toMatchObject(refused);
    expect(await rowsOf(x)).toEqual([]);
    expect((await query('SELECT 1 FROM sat_download_quota WHERE entity_id = $1', [x.entityId])).rows).toEqual([]);

    const mine = { tenantId: x.tenantId, entityId: x.entityId, actor: 'owner@efirma-3.test', unattended: false };
    const xml = await requestDownload(mine, { direction: 'issued', requestType: 'CFDI', ...august }, sat());
    const calls = sim.actions.length;
    await expect(verifyDownload(cron(x), xml.id, sat())).rejects.toMatchObject(refused);
    finish(0, 'XML_01', metadataZip());
    await verifyDownload(mine, xml.id, sat());
    await expect(downloadPackage(cron(x), xml.id, 'XML_01', sat())).rejects.toMatchObject(refused);
    expect(sim.actions.length).toBe(calls + 1);
  });

  it('refuses an ask that does not carry the one of a once, before its row; the claim lets it through', async () => {
    const x = await firm('one ask');
    const g = await approve(x, 'once');
    const input = { direction: 'issued' as const, requestType: 'Metadata' as const, ...august };
    const refused = { key: 'sat_download.unattended_ask_spent' };
    await expect(requestDownload(cron(x), input, sat())).rejects.toMatchObject(refused);
    const claim = await claimAsk(scopeOf(x), g.id);
    await expect(requestDownload(cron(x), { ...input, askClaim: new Date(claim!.getTime() - 1) }, sat())).rejects.toMatchObject(refused);
    expect(await rowsOf(x)).toEqual([]);
    expect(sim.actions).toEqual([]);
    await expect(requestDownload(cron(x), { ...input, askClaim: claim! }, sat())).resolves.toMatchObject({ status: 'accepted' });
  });

  it('denies a request with no approval before writing its row', async () => {
    const x = await firm('no approval, engine');
    await expect(requestDownload(cron(x), { direction: 'issued', requestType: 'Metadata', ...august }, sat()))
      .rejects.toMatchObject({ reason: 'unattended_not_approved' });
    expect(await rowsOf(x)).toEqual([]);
    expect(vaultReads).toBe(0);
  });
});

describe('an entity that is skipped', () => {
  it('has no live approval, or an e.firma that forbids it, or none: no vault, no SAT, no row of any kind', async () => {
    const x = await firm('skipped');
    const nothing = async (): Promise<void> => {
      expect([vaultReads, sim.actions.length, (await rowsOf(x)).length, (await accessOf(x)).length]).toEqual([0, 0, 0, 0]);
    };
    expect(await run(x)).toMatchObject({ status: 'skipped', skip: 'unattended_not_approved' });
    await nothing();

    await approve(x, 'always');
    await query('UPDATE fiscal_credentials SET unattended_access = false WHERE entity_id = $1 AND tenant_id = $2', [x.entityId, x.tenantId]);
    expect(await run(x)).toMatchObject({ status: 'skipped', skip: 'unattended_disabled' });
    await query("UPDATE fiscal_credentials SET status = 'expired' WHERE entity_id = $1 AND tenant_id = $2", [x.entityId, x.tenantId]);
    expect(await run(x)).toMatchObject({ status: 'skipped', skip: 'no_efirma' });
    await nothing();
  });

  it('the approval of one entity lets no other through', async () => {
    const [x, y] = [await firm('approved'), await firm('neighbour')];
    await approve(x, 'always');
    enterTenant(y.tenantId);
    expect(await run(y)).toMatchObject({ status: 'skipped', skip: 'unattended_not_approved' });
    expect(sim.actions).toEqual([]);
  });
});

describe('the cycle under an always', () => {
  let x: Fixture;
  let number: string;

  beforeAll(async () => {
    x = await firm('always');
    await approve(x, 'always');
    number = await invoice(x, U(1));
  });

  it('asks each direction once, verifies once per run, loads each package once, marks and counts', async () => {
    const plan = await planSync(scopeOf(x), WINDOW, null);
    expect(plan).toMatchObject({ skip: null, verify: 0, collect: 0, ask: ['issued', 'received'], askSpent: false });
    expect(sim.actions).toEqual([]);

    const first = await run(x);
    expect(first).toMatchObject({ status: 'done', verified: 0, loaded: 0, asked: ['issued', 'received'], errors: [], refused: [] });
    expect(ops()).toEqual(['Autentica', 'SolicitaDescargaEmitidos', 'SolicitaDescargaRecibidos']);
    expect(await planSync(scopeOf(x), WINDOW, null)).toMatchObject({ verify: 2, collect: 0, ask: [] });

    // The SAT has not finished: each open request is verified once, never polled, and nothing is asked again.
    sim.actions.length = 0;
    expect(await run(x)).toMatchObject({ status: 'done', verified: 2, loaded: 0, asked: [] });
    expect(ops().filter((o) => o !== 'Autentica')).toEqual(['VerificaSolicitudDescarga', 'VerificaSolicitudDescarga']);

    // It finishes both. U(1) is cancelled and invoiced; U(2) and U(3) are nowhere in the system.
    finish(0, 'PKG_ISSUED', metadataZip(line(1, '10', '0'), line(2, '11', '1')));
    finish(1, 'PKG_RECEIVED', metadataZip(line(3, '12', '1', true)));
    const third = await run(x);
    expect(third).toMatchObject({
      status: 'done', verified: 2, loaded: 2, asked: [], errors: [], lost: 0,
      marks: { mirror: 1, invoices: 1, bills: 0 }, toFetch: { issued: 1, received: 1 },
      findings: [{ source: 'invoice', number, uuid: U(1), date: '2026-08-10' }],
    });
    expect(await loadsOf(x)).toBe(2);
    const inv = await query<{ cfdi_status: string; status: string; amount_due: string; entry: string }>(
      `SELECT i.cfdi_status, i.status, i.amount_due::text, je.status AS entry FROM invoices i
         JOIN journal_entries je ON je.id = i.journal_entry_id WHERE i.entity_id = $1 AND i.cfdi_uuid = $2`, [x.entityId, U(1)]
    );
    expect(inv.rows[0]).toEqual({ cfdi_status: 'cancelled', status: 'sent', amount_due: '1160.0000', entry: 'posted' });

    // The same window again: no call at all, no load, no mark; the finding stands until the books change.
    sim.actions.length = 0;
    vaultReads = 0;
    expect(await run(x)).toMatchObject({
      status: 'done', verified: 0, loaded: 0, asked: [], marks: { mirror: 0, invoices: 0, bills: 0 }, findings: [{ number }],
    });
    expect([sim.actions.length, vaultReads, await loadsOf(x)]).toEqual([0, 0, 2]);

    // Never an XML request, and every use of the e.firma is the scheduler's.
    expect(sim.requests.join('')).not.toContain('TipoSolicitud="CFDI"');
    expect((await rowsOf(x)).map((r) => [r.direction, r.type, r.status, r.actor]))
      .toEqual([['issued', 'Metadata', 'finished', 'scheduler'], ['received', 'Metadata', 'finished', 'scheduler']]);
    for (const use of await accessOf(x)) {
      expect(use).toEqual({ purpose: 'sat_auth', actor: 'scheduler', unattended: true, outcome: 'success', reason: null });
    }
  });

  it('marks a cancellation the census already held, whatever loaded it', async () => {
    await query("UPDATE xml_documents SET sat_validation_status = NULL, sat_estado = NULL WHERE entity_id = $1", [x.entityId]);
    expect(await run(x)).toMatchObject({ marks: { mirror: 1 } });
  });

  it('reloads from the archive at any age with no call, and says which package is past the 72 hours of the SAT', async () => {
    await query("UPDATE sat_download_requests SET verified_at = NOW() - INTERVAL '80 hours' WHERE entity_id = $1", [x.entityId]);
    await query("UPDATE sat_census_loads SET file_sha256 = repeat('0', 64) WHERE entity_id = $1", [x.entityId]);
    expect(await run(x)).toMatchObject({ loaded: 2, lost: 0 });
    expect(sim.actions).toEqual([]);

    const later = { from: '2026-07-01', to: '2026-07-31' };
    await run(x, later);
    finish(0, 'PKG_OLD', metadataZip(line(4, '12', '1')));
    const [issued] = sim.asked;
    await query(
      `UPDATE sat_download_requests SET status = 'finished', package_ids = '{PKG_OLD}', verified_at = NOW() - INTERVAL '73 hours'
        WHERE entity_id = $1 AND sat_request_id = $2`, [x.entityId, issued.id]
    );
    sim.actions.length = 0;
    expect(await run(x, later)).toMatchObject({ loaded: 0, lost: 1, asked: [] });
    expect(ops()).not.toContain('Descargar');
  });

  it('a withdrawal stops the next run before any call, and the next call of a run in course', async () => {
    const august2025 = { from: '2025-08-01', to: '2025-08-31' };
    const person = { userId: x.userId, email: 'owner@efirma-3.test', reason: 'enough' };
    const inCourse = sat();
    const stopped = await syncEntity(scopeOf(x), {
      window: august2025, person: null,
      sat: { ...inCourse, fetchImpl: async (url, init) => {
        const res = await fetch(url, init);
        if (url.includes('Solicita')) await withdraw(scopeOf(x), person);
        return res;
      } },
    });
    expect(stopped.asked).toEqual(['issued']);
    expect(stopped.errors).toMatchObject([{ reason: 'unattended_not_approved' }]);
    expect(ops().filter((o) => o.startsWith('Solicita'))).toEqual(['SolicitaDescargaEmitidos']);
    sim.actions.length = 0;
    expect(await run(x)).toMatchObject({ status: 'skipped', skip: 'unattended_not_approved' });
    expect(sim.actions).toEqual([]);
  });
});

describe('the cycle under a once', () => {
  it('one run asks its window; later runs only collect; nothing past 72 hours', async () => {
    const x = await firm('once');
    const g = await approve(x, 'once');
    expect(await run(x)).toMatchObject({ asked: ['issued', 'received'], askSpent: false });

    // The next day's window has moved: it is not asked, and what the first run asked is collected.
    const moved = { from: '2026-08-02', to: '2026-09-01' };
    finish(0, 'ONCE_1', metadataZip(line(5, '10', '1')));
    expect(await planSync(scopeOf(x), moved, null)).toMatchObject({ skip: null, verify: 2, ask: [], askSpent: true });
    expect(await run(x, moved)).toMatchObject({ status: 'done', verified: 2, loaded: 1, asked: [], askSpent: true, errors: [] });
    expect(sim.asked).toHaveLength(2);

    await query('ALTER TABLE fiscal_credential_unattended_grants DISABLE TRIGGER unattended_grants_keep_the_approval');
    await query(
      `UPDATE fiscal_credential_unattended_grants SET approved_at = approved_at - INTERVAL '73 hours',
              expires_at = expires_at - INTERVAL '73 hours' WHERE id = $1`, [g.id]
    );
    await query('ALTER TABLE fiscal_credential_unattended_grants ENABLE ALWAYS TRIGGER unattended_grants_keep_the_approval');
    sim.actions.length = 0;
    vaultReads = 0;
    expect(await run(x)).toMatchObject({ status: 'skipped', skip: 'unattended_not_approved' });
    expect([sim.actions.length, vaultReads]).toEqual([0, 0]);
  });
});

describe('what stops a run', () => {
  it('another run of the same entity: busy, with no call', async () => {
    const x = await firm('busy');
    await approve(x, 'always');
    const holder = await getClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [syncLockName(scopeOf(x))]);
      expect(await run(x)).toMatchObject({ status: 'busy' });
      expect(sim.actions).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await run(x)).toMatchObject({ status: 'done' });
  });

  it('the daily cap: denied and logged, and no request row is written', async () => {
    const x = await firm('at its cap');
    await approve(x, 'always');
    await query('UPDATE fiscal_credentials SET max_daily_access = 1 WHERE entity_id = $1 AND tenant_id = $2', [x.entityId, x.tenantId]);
    // One use is left: the token takes it, and the ask itself is denied.
    const spent = await run(x);
    expect(spent).toMatchObject({ asked: [], errors: [{ reason: 'rate_limit' }] });
    clearSatTokenCache();
    sim.actions.length = 0;
    // None is left: the token is denied.
    expect(await run(x)).toMatchObject({ asked: [], errors: [{ reason: 'rate_limit' }] });
    expect(sim.actions).toEqual([]);
    expect(await rowsOf(x)).toEqual([]);
    expect((await accessOf(x)).map((u) => u.reason)).toEqual([null, 'rate_limit', 'rate_limit']);
  });

  it('a request the SAT refuses is named; the other direction is still asked', async () => {
    const x = await firm('refused');
    await approve(x, 'always');
    sim.script.request = { code: '301' };
    expect(await run(x)).toMatchObject({
      status: 'done', asked: [], errors: [],
      refused: [{ direction: 'issued', satCode: '301' }, { direction: 'received', satCode: '301' }],
    });
  });

  it('a package that is not readable is an error of that package, and the run goes on', async () => {
    const x = await firm('bad package');
    await approve(x, 'always');
    await run(x);
    finish(0, 'BAD_1', Buffer.from('504b0304140000000800', 'hex'));
    finish(1, 'GOOD_1', metadataZip(line(6, '10', '1', true)));
    const r = await run(x);
    expect(r).toMatchObject({ loaded: 1, errors: [{ key: 'sat_download.package_not_readable' }] });
  });

  it('a person at a terminal needs no approval, and the run is theirs', async () => {
    const x = await firm('a person');
    const r = await syncEntity(scopeOf(x), { window: WINDOW, person: { userId: x.userId, email: 'owner@efirma-3.test' }, sat: sat() });
    expect(r).toMatchObject({ status: 'done', asked: ['issued', 'received'] });
    expect((await accessOf(x)).every((u) => u.actor === 'owner@efirma-3.test' && !u.unattended)).toBe(true);
    expect((await rowsOf(x)).every((u) => u.actor === 'owner@efirma-3.test')).toBe(true);
  });
});

describe('no secret leaves the vault', () => {
  const ROLE = 'mnemosine_sync_export_probe';
  let admin: pg.Client;
  let dir: string;
  let backupKey: BackupKeyForTests;

  beforeAll(async () => {
    backupKey = useThrowawayBackupKey();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-429-'));
    admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE ROLE ${ROLE} NOLOGIN NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    await admin.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${ROLE}`);
  });

  afterAll(async () => {
    backupKey.restore();
    fs.rmSync(dir, { recursive: true, force: true });
    await admin.query(`DROP OWNED BY ${ROLE}`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => undefined);
    await admin.end();
  });

  it('through success, a SAT fault, a vault failure and a denial: not in an error, a row, a backup or an export', async () => {
    const x = await firm('secrets');
    await approve(x, 'always');
    const results: SyncResult[] = [await run(x)];
    finish(0, 'SECRET_1', metadataZip(line(7, '10', '1')));
    results.push(await run(x));
    sim.failing = true;
    results.push(await run(x));
    clearSatTokenCache();
    results.push(await run(x));
    sim.failing = false;
    vaultFails = true;
    results.push(await run(x));
    vaultFails = false;
    await query('UPDATE fiscal_credentials SET max_daily_access = 1 WHERE entity_id = $1 AND tenant_id = $2', [x.entityId, x.tenantId]);
    results.push(await run(x));
    expect(results.map((r) => r.errors.length > 0)).toEqual([false, false, true, true, true, true]);

    const errors = results.flatMap((r) => r.errors).map((e) =>
      [String(e), (e as Error).stack, inspect(e, { depth: 5 }), JSON.stringify(e)].join('\n')).join('\n');
    let rows = JSON.stringify(results);
    for (const table of ['fiscal_credential_access_log', 'fiscal_credential_unattended_grants', 'sat_download_requests', 'audit_log', 'fiscal_credentials']) {
      const r = await query<{ j: string }>(`SELECT to_jsonb(t)::text AS j FROM ${table} t WHERE tenant_id = $1`, [x.tenantId]);
      expect(r.rows.length, table).toBeGreaterThan(0);
      rows += r.rows.map((y) => y.j).join('\n');
    }
    // Both files are sealed: the search is made on what they hold once opened.
    const dump = await contentOfSealed((await crearRespaldo({ destino: dir, nombre: 'sync' })).archivo, backupKey.file);
    const restored = execFileSync('pg_restore', ['-f', '-'], { input: dump, maxBuffer: 1 << 30 });
    const exported = await exportarInquilino({ tenantId: x.tenantId, destino: dir, nombre: 'sync', rolLector: ROLE });

    const places: Record<string, Buffer> = {
      errors: Buffer.from(errors), rows: Buffer.from(rows),
      dump, restored, exported: await contentOfSealed(exported.archivo, backupKey.file),
    };
    // The search sees what is there: the request the SAT accepted is in the rows, the backup and the export.
    for (const place of ['rows', 'restored', 'exported']) expect(places[place].includes(sim.asked[0].id), place).toBe(true);
    // The passphrase is searched as a value on its own: short words are inside longer ones.
    const secrets: Record<string, Buffer> = {
      passphrase: Buffer.from(PASSPHRASE), token: Buffer.from(SIMULATED_TOKEN),
      der: KEY.subarray(64, 128), base64: Buffer.from(KEY.toString('base64').slice(96, 160)),
      hex: Buffer.from(KEY.toString('hex').slice(128, 256)),
    };
    for (const [place, bytes] of Object.entries(places)) {
      for (const [name, secret] of Object.entries(secrets)) expect(bytes.includes(secret), `${name} in ${place}`).toBe(false);
    }
  }, 180_000);
});
