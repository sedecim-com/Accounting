import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { closeDatabase, enterTenant, getClient, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { SesionNoVerificableError } from '../../src/auth/sujeto-activo.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { storeCredential } from '../../src/services/fiscal-credentials/service.js';
import { grant, type UnattendedMode } from '../../src/services/fiscal-credentials/unattended-grants.js';
import { clearSatTokenCache } from '../../src/services/sat-download/authentication.js';
import { syncLockName } from '../../src/services/sat-download/sync.js';
import { setVaultForTesting, type SecretVault } from '../../src/services/vault/index.js';
import { runSync, type SyncIo } from '../../src/cli/sat-sync-command.js';
import { makeZip } from '../sat-census/make-zip.js';
import { defaultScript, SIMULATED_TOKEN, startSatSimulator, type SatSimulator } from '../sat-download/sat-simulator.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-430 (#441): the leaf `sat download sync`, its body in-process
// against the local SAT simulator, and the real binary with every SAT URL at a
// dead port (invariant 7). Synthetic e.firma, RFCs and UUIDs.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const CERT_DIR = path.join(ROOT, 'tests', 'fixtures', 'certs');
const KEY = fs.readFileSync(path.join(CERT_DIR, 'fiel.key'));
const RFC = 'AAA010101AAA';
const PASSPHRASE = 'test1234';
/** What must never be printed: the passphrase, the key as text, and the token of the SAT. */
const SECRETS = [PASSPHRASE, KEY.toString('base64').slice(96, 160), KEY.toString('hex').slice(128, 256), SIMULATED_TOKEN];
const HEADER =
  'Uuid~RfcEmisor~NombreEmisor~RfcReceptor~NombreReceptor~RfcPac~FechaEmision~FechaCertificacionSat~Monto~EfectoComprobante~Estatus~FechaCancelacion';
const UUID = 'aaaaaaaa-4300-4000-8000-000000000001';
/** Noon of 1 October 2026 in Mexico City: 62 days end on 30 September and start on 31 July. */
const NOW = Date.parse('2026-10-01T18:00:00Z');

let sim: SatSimulator;
let vaultReads = 0;
let vaultFails = false;
const blobs = new Map<string, Buffer>();
const sat = () => ({ url: sim.url, requestUrl: `${sim.base}/Solicita`, verifyUrl: `${sim.base}/Verifica`, downloadUrl: `${sim.base}/Descarga` });

async function storeFor(x: Fixture): Promise<void> {
  await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [RFC, x.entityId, x.tenantId]);
  await storeCredential({
    tenantId: x.tenantId, entityId: x.entityId, consentBy: 'owner@efirma-3.test', maxDailyAccess: 1000,
    material: { cer: fs.readFileSync(path.join(CERT_DIR, 'fiel.cer')), key: Buffer.from(KEY), password: PASSPHRASE },
  });
}
async function firm(name: string): Promise<Fixture> {
  const x = await crearInquilino(`EFIRMA-3 leaf ${name}`);
  await seedPolicies({ tenantId: x.tenantId });
  await resolvePolicy({ tenantId: x.tenantId }, 'efirma_max_accesos_diarios', '96', x.userId);
  await storeFor(x);
  return x;
}
async function sister(of: Fixture, name: string, efirma = true): Promise<Fixture> {
  const x = await crearEntidadHermana(of, name);
  await query(`UPDATE users SET accessible_entities = accessible_entities || to_jsonb($2::text) WHERE id = $1`, [of.userId, x.entityId]);
  if (efirma) await storeFor(x);
  return { ...x, tenantId: of.tenantId, userId: of.userId };
}
const approve = (x: Fixture, mode: UnattendedMode = 'always') => grant(entityScope(x.tenantId, x.entityId), {
  operation: 'sat_metadata_sync', mode, typedRfc: RFC,
  approver: { userId: x.userId, email: 'owner@efirma-3.test', verified: false },
});

/** `runSync` as the leaf calls it, with what it printed and what it reported. */
async function sync(
  opts: Partial<Parameters<typeof runSync>[0]>, gate = { dryRun: false, live: true }, over: Partial<SyncIo> = {}
): Promise<{ code: number; out: string; errors: unknown[] }> {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const code = await runSync({ window: 62, concurrency: 1, ...opts }, gate, {
    log: (l) => lines.push(l), reportError: (e) => errors.push(e), dim: (s) => s, confirm: () => Promise.resolve(false),
    sat: sat(), now: () => NOW, session: () => Promise.resolve(null), terminal: false, ...over,
  });
  return { code, out: lines.join('\n'), errors };
}
/** Names the entity, in its firm: the process that runs the leaf works for one firm. */
const one = (x: Fixture) => {
  enterTenant(x.tenantId);
  return { entity: x.entityId };
};
const access = async (x: Fixture) => (await query<{ actor: string; unattended: boolean }>(
  'SELECT DISTINCT actor, unattended FROM fiscal_credential_access_log WHERE tenant_id = $1 AND entity_id = $2', [x.tenantId, x.entityId]
)).rows;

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
  sim.actions.length = 0;
  sim.requests.length = 0;
  sim.asked.length = 0;
  sim.verifyById.clear();
  sim.zipById.clear();
  sim.failing = false;
  sim.script = defaultScript();
  sim.script.verify = { code: '5000', state: '2', requestCode: '5000', count: 0, packages: [] };
  vaultReads = 0;
});

afterAll(async () => {
  await sim.close();
  setVaultForTesting(null);
  await drainAttestations(3000);
  await closeDatabase();
});

describe('one entity', () => {
  it('without --live, or with --dry-run, says what it would do and calls nothing', async () => {
    const x = await firm('plan');
    await approve(x);
    for (const gate of [{ dryRun: false, live: false }, { dryRun: true, live: true }]) {
      const r = await sync(one(x), gate);
      expect(r.code).toBe(0);
      expect(r.out).toContain('2026-07-31 to 2026-09-30: would verify 0 requests, load 0 packages and ask the SAT for issued and received');
      expect(r.out).toMatch(gate.dryRun ? /Dry run/ : /Pass --live/);
    }
    expect([sim.actions.length, vaultReads]).toEqual([0, 0]);
  });

  it('asks, then collects; a cancelled CFDI a posted document carries is a line of its own and exits 4', async () => {
    const x = await firm('cycle');
    await approve(x);
    await query(
      `INSERT INTO journal_entries (id, entry_number, entry_type, entity_id, fiscal_period_id, entry_date, posted_date,
         status, total_debits, total_credits, description, created_by, posted_by)
       VALUES (gen_random_uuid(), 'E430-1', 'standard', $1, $2, '2026-08-10', '2026-08-10', 'posted', 1160, 1160, 'EFIRMA-3 test', $3, $3)`,
      [x.entityId, x.periodos[8], x.userId]
    );
    await query(
      `INSERT INTO audit_log (user_id, tenant_id, action, entity_type, entity_id, reason)
       SELECT $1, $2, 'post', 'journal_entries', id, 'entry injected by the EFIRMA-3 test' FROM journal_entries
        WHERE entity_id = $3 AND entry_number = 'E430-1'`, [x.userId, x.tenantId, x.entityId]
    );
    await query(
      `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
       VALUES (gen_random_uuid(), $1, 'C-430', 'Cliente sintético', 'MXN', $2)`, [x.entityId, x.userId]
    );
    await query(
      `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount,
         amount_due, currency_code, invoice_date, due_date, status, cfdi_uuid, cfdi_status, journal_entry_id, created_by)
       SELECT gen_random_uuid(), $1, 'INV-430', c.id, 1000, 160, 1160, 1160, 'MXN', '2026-08-10', '2026-08-10', 'sent', $2,
              'stamped', e.id, $3
         FROM customers c JOIN journal_entries e ON e.entity_id = c.entity_id AND e.entry_number = 'E430-1'
        WHERE c.entity_id = $1`, [x.entityId, UUID, x.userId]
    );

    const first = await sync(one(x));
    expect(first).toMatchObject({ code: 0, errors: [] });
    expect(first.out).toContain('asked for issued and received');
    expect(await access(x)).toEqual([{ actor: 'scheduler', unattended: true }]);

    const row = (uuid: string, status: string): string =>
      `${uuid}~${RFC}~Emisor SA~SIN060101AB1~Receptor SA~SAT970701NN3~2026-08-10 10:00:00~2026-08-10 10:05:00~1160.00~I~${status}~`;
    sim.verifyById.set(sim.asked[0].id, { state: '3', packages: ['LEAF_1'], count: 2 });
    sim.zipById.set('LEAF_1', makeZip([{ name: 'm.txt', data: [HEADER, row(UUID, '0'), row(UUID.replace(/1$/, '2'), '1')].join('\r\n') }]));
    const second = await sync(one(x));
    expect(second.code).toBe(4);
    expect(second.out).toContain('verified 2 requests, loaded 1 package, asked for nothing');
    expect(second.out).toMatch(/⚠ Invoice INV-430 .*aaaaaaaa-4300-4000-8000-000000000001/);
    expect(second.out).toContain(`mnemosine sat download create --since 2026-07-31 --until 2026-09-30 --direction issued --kind xml --entity ${x.entityId}`);
    expect(sim.requests.join('')).not.toContain('TipoSolicitud="CFDI"');
    expect(first.out + second.out).not.toContain(SIMULATED_TOKEN);
  });

  it('skipped exits 7 and says how to approve; busy exits 5; neither calls the SAT', async () => {
    const x = await firm('not run');
    const skipped = await sync(one(x));
    expect(skipped.code).toBe(7);
    expect(skipped.out).toContain('mnemosine sat unattended approve');
    expect((await sync(one(x), { dryRun: true, live: false })).code).toBe(7);

    await approve(x);
    const holder = await getClient();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [syncLockName(entityScope(x.tenantId, x.entityId))]);
      expect((await sync(one(x))).code).toBe(5);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(sim.actions).toEqual([]);
  });

  it('exits 9 on a refused request, 8 when the SAT fails or does not answer, 7 on a denial, and prints no secret', async () => {
    const x = await firm('exit codes');
    await approve(x);
    sim.script.request = { code: '301' };
    const refused = await sync(one(x));
    expect(refused.code).toBe(9);
    expect(refused.out).toContain('refused the request of issued CFDI (code 301)');
    clearSatTokenCache();
    sim.failing = true;
    const down = await sync(one(x));
    expect(down).toMatchObject({ code: 8, errors: [{ name: 'SatAuthenticationError' }] });
    const silent = await sync(one(x), undefined, { sat: { ...sat(), url: 'http://127.0.0.1:9/' } });
    expect(silent.code).toBe(8);
    vaultFails = true;
    const vault = await sync(one(x));
    expect(vault).toMatchObject({ code: 1, errors: [{ message: 'the vault did not answer' }] });
    vaultFails = false;
    sim.failing = false;
    await query('UPDATE fiscal_credentials SET max_daily_access = 1 WHERE entity_id = $1 AND tenant_id = $2', [x.entityId, x.tenantId]);
    const denied = await sync(one(x));
    expect(denied).toMatchObject({ code: 7, errors: [{ reason: 'rate_limit' }] });

    const seen = [refused, down, silent, vault, denied]
      .map((r) => r.out + r.errors.map((e) => inspect(e, { depth: 5 })).join('\n')).join('\n');
    expect(seen).toContain('refused the request');
    for (const secret of SECRETS) expect(seen).not.toContain(secret);
  });

  it('is a person\'s only with a verified session and a terminal', async () => {
    const x = await firm('who');
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [x.userId])).rows[0].email;
    const session = () => Promise.resolve({ email });
    // No approval: a session without a terminal, or a terminal without a session, is the scheduler, and is skipped.
    expect((await sync(one(x), undefined, { session, terminal: false })).code).toBe(7);
    expect((await sync(one(x), undefined, { terminal: true })).code).toBe(7);
    const lapsed = () => Promise.reject(new SesionNoVerificableError('lapsed'));
    expect((await sync(one(x), undefined, { session: lapsed, terminal: true })).code).toBe(7);
    expect(await access(x)).toEqual([]);
    const mine = await sync(one(x), undefined, { session, terminal: true });
    expect(mine.code).toBe(0);
    expect(mine.out).toContain(email);
    expect(await access(x)).toEqual([{ actor: email, unattended: false }]);
  });
});

describe('every entity of the firm', () => {
  it('each on its own: a skipped or busy one is no failure, one without an e.firma is not listed, and another firm is not reached', async () => {
    const other = await firm('another firm');
    await approve(other);
    const x = await firm('many');
    await approve(x);
    const quiet = await sister(x, 'Hermana sin aprobación');
    const none = await sister(x, 'Hermana sin firma', false);
    const third = await sister(x, 'Hermana aprobada');
    await approve(third);
    enterTenant(x.tenantId);
    const r = await sync({ allEntities: true, concurrency: 2 });
    expect(r).toMatchObject({ code: 0, errors: [] });
    expect(r.out).toContain('2 synced, 1 skipped, 0 busy, 0 failed.');
    expect(r.out).toContain('Hermana sin aprobación');
    expect(r.out).not.toContain('Hermana sin firma');
    expect(r.out).not.toContain('another firm');
    expect([(await access(quiet)).length, (await access(none)).length, (await access(other)).length]).toEqual([0, 0, 0]);
    expect(sim.asked).toHaveLength(4);

    // One entity at its cap fails; the other still syncs, and a mixed batch exits 1.
    clearSatTokenCache();
    await query('UPDATE fiscal_credentials SET max_daily_access = 1 WHERE entity_id = $1 AND tenant_id = $2', [x.entityId, x.tenantId]);
    const mixed = await sync({ allEntities: true });
    expect(mixed.code).toBe(1);
    expect(mixed.out).toContain('1 synced, 1 skipped, 0 busy, 1 failed.');
    // The SAT is down for all: a cron can try again.
    sim.failing = true;
    clearSatTokenCache();
    expect((await sync({ allEntities: true })).code).toBe(8);
  });

  it('a firm with no e.firma has nothing to sync, and says so; --entity with it is a usage error', async () => {
    const x = await crearInquilino('EFIRMA-3 leaf empty');
    enterTenant(x.tenantId);
    const r = await sync({ allEntities: true });
    expect(r.code).toBe(0);
    expect(r.out).toContain('No active entity of this firm has an active e.firma');
    await expect(sync({ allEntities: true, entity: x.entityId })).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('the binary', () => {
  const dead = 'http://127.0.0.1:9/';
  const cli = (tenantId: string, ...args: string[]) => {
    const r = spawnSync('npx', ['tsx', path.join(ROOT, 'src/cli/mnemosine.ts'), 'sat', 'download', 'sync', ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
      env: {
        ...process.env, MNEMOSINE_TENANT: tenantId, AUTH_OIDC_ISSUER: '',
        SAT_DESCARGA_AUTH_URL: dead, SAT_DESCARGA_SOLICITA_URL: dead, SAT_DESCARGA_VERIFICA_URL: dead, SAT_DESCARGA_DESCARGA_URL: dead,
      },
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it('from a pipe it is the scheduler: an entity nobody approved exits 7, and --all-entities goes on with 0', async () => {
    const x = await firm('binary');
    const alone = cli(x.tenantId, '--entity', x.entityId, '--live');
    expect(alone.out).toContain('scheduler');
    expect(alone.code).toBe(7);
    const all = cli(x.tenantId, '--all-entities', '--live', '--yes');
    expect(all.out).toContain('0 synced, 1 skipped, 0 busy, 0 failed.');
    expect(all.code).toBe(0);
    expect(await access(x)).toEqual([]);
    for (const secret of SECRETS) expect(alone.out + all.out).not.toContain(secret);
  }, 240_000);
});
