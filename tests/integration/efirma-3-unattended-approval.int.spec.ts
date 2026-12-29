import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  revokeCredential, storeCredential, withCredential, type AccessOptions, type CredentialRow,
} from '../../src/services/fiscal-credentials/service.js';
import {
  claimAsk, grant, listGrants, liveGrant, withdraw, type UnattendedMode,
} from '../../src/services/fiscal-credentials/unattended-grants.js';
import { setVaultForTesting, type SecretVault } from '../../src/services/vault/index.js';
import { changeEntityAccess, showUser } from '../../src/services/user/entity-access.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-429 part A (#441): the e.firma opens with nobody present only under
// a person's live approval. Real database and an in-memory vault that counts
// its reads; the e.firma is the synthetic one of tests/fixtures/certs, and
// nothing here calls a network.
// ============================================================

const CERT_DIR = path.join(__dirname, '..', 'fixtures', 'certs');
const RFC = 'AAA010101AAA';
const PASSPHRASE = 'test1234';

let f: Fixture;
let other: Fixture;
let vaultReads = 0;
let failing = false;
const blobs = new Map<string, Buffer>();

const scopeOf = (x: Fixture) => entityScope(x.tenantId, x.entityId);
const store = (x: Fixture): Promise<CredentialRow> => storeCredential({
  tenantId: x.tenantId, entityId: x.entityId, consentBy: 'owner@efirma-3.test',
  material: {
    cer: fs.readFileSync(path.join(CERT_DIR, 'fiel.cer')),
    key: fs.readFileSync(path.join(CERT_DIR, 'fiel.key')),
    password: PASSPHRASE,
  },
});
const approve = (x: Fixture, mode: UnattendedMode, over: { userId?: string; typedRfc?: string } = {}) =>
  grant(scopeOf(x), {
    operation: 'sat_metadata_sync', mode, typedRfc: over.typedRfc ?? RFC,
    approver: { userId: over.userId ?? x.userId, email: 'owner@efirma-3.test', verified: false },
  });
const use = (x: Fixture, over: Partial<AccessOptions> = {}) =>
  withCredential(
    x.entityId, x.tenantId,
    { purpose: 'sat_auth', actor: 'scheduler', unattended: true, operation: 'sat_metadata_sync', ...over },
    async () => 'opened'
  );
const lastAccess = async (x: Fixture) => (await query<{ outcome: string; denied_reason: string | null; grant: string | null }>(
  `SELECT outcome, denied_reason, unattended_grant_id AS grant FROM fiscal_credential_access_log
    WHERE tenant_id = $1 AND entity_id = $2 ORDER BY id DESC LIMIT 1`, [x.tenantId, x.entityId]
)).rows[0];
const denied = { reason: 'unattended_not_approved' };
/** Moves the clock of one approval, as its trigger would refuse to do for the application. */
async function backdate(id: string, hours: number): Promise<void> {
  await query('ALTER TABLE fiscal_credential_unattended_grants DISABLE TRIGGER unattended_grants_keep_the_approval');
  try {
    await query(
      `UPDATE fiscal_credential_unattended_grants
          SET approved_at = approved_at - make_interval(hours => $2), expires_at = expires_at - make_interval(hours => $2)
        WHERE id = $1`, [id, hours]
    );
  } finally {
    await query('ALTER TABLE fiscal_credential_unattended_grants ENABLE ALWAYS TRIGGER unattended_grants_keep_the_approval');
  }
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
      if (failing) throw new Error('the vault did not answer');
      return Buffer.from(blobs.get(ctx.entityId)!);
    },
    destroy: async () => undefined,
    healthCheck: async () => ({ healthy: true }),
  } as unknown as SecretVault);
  other = await crearInquilino('EFIRMA-3 another firm');
  await seedPolicies({ tenantId: other.tenantId });
  f = await crearInquilino('EFIRMA-3 unattended approval');
  await seedPolicies({ tenantId: f.tenantId });
  for (const x of [other, f]) {
    enterTenant(x.tenantId);
    await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [RFC, x.entityId, x.tenantId]);
    await store(x);
  }
});

beforeEach(async () => {
  await withdraw(scopeOf(f), { userId: f.userId, email: 'owner@efirma-3.test', reason: 'clean slate' });
  vaultReads = 0;
  failing = false;
});

afterAll(async () => {
  setVaultForTesting(null);
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the gate', () => {
  it('denies an unattended use nobody approved: the vault is not read and the denial is logged', async () => {
    await expect(use(f)).rejects.toMatchObject(denied);
    expect(vaultReads).toBe(0);
    expect(await lastAccess(f)).toEqual({ outcome: 'denied', denied_reason: 'unattended_not_approved', grant: null });
  });

  it('opens under a live approval and logs which one', async () => {
    const g = await approve(f, 'always');
    await expect(use(f)).resolves.toBe('opened');
    expect(await lastAccess(f)).toEqual({ outcome: 'success', denied_reason: null, grant: g.id });
  });

  it('the approval of one operation covers no other purpose, and not another entity', async () => {
    await approve(f, 'always');
    for (const purpose of ['seal_anexo24', 'validation', 'healthcheck', 'export'] as const) {
      await expect(use(f, { purpose })).rejects.toMatchObject(denied);
    }
    await expect(use(f, { operation: undefined })).rejects.toMatchObject(denied);
    await expect(use(other)).rejects.toMatchObject(denied);
    expect(vaultReads).toBe(0);
  });

  it('at the daily cap an unattended use is denied under alertar, and logged with its approval', async () => {
    const g = await approve(f, 'always');
    await resolvePolicy({ tenantId: f.tenantId }, 'efirma_accion_anomalia', 'alertar', f.userId);
    await use(f);
    await query('UPDATE fiscal_credentials SET max_daily_access = 1 WHERE entity_id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    try {
      await expect(use(f)).rejects.toMatchObject({ reason: 'rate_limit' });
      expect(await lastAccess(f)).toEqual({ outcome: 'denied', denied_reason: 'rate_limit', grant: g.id });
      await expect(use(f, { unattended: false })).resolves.toBe('opened');
    } finally {
      await query('UPDATE fiscal_credentials SET max_daily_access = 24 WHERE entity_id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    }
  });
});

describe('how an approval ends', () => {
  it('withdrawn: the next use is denied, and the row says who and why', async () => {
    const g = await approve(f, 'always');
    await use(f);
    expect(await withdraw(scopeOf(f), { userId: f.userId, email: 'owner@efirma-3.test', reason: 'the firm changed its mind' }))
      .toEqual({ withdrawn: 1 });
    await expect(use(f)).rejects.toMatchObject(denied);
    expect((await listGrants(scopeOf(f)))[0]).toMatchObject({
      id: g.id, live: false, revokedBy: 'owner@efirma-3.test', revokeReason: 'the firm changed its mind',
    });
  });

  it.each([['once', 73], ['always', 8785]] as const)('lapsed: a %s of %i hours ago lets nobody in', async (mode, hours) => {
    const g = await approve(f, mode);
    await backdate(g.id, hours);
    await expect(use(f)).rejects.toMatchObject(denied);
  });

  it('a new version of the text ends an earlier always, and lets a once finish its 72 hours', async () => {
    for (const [mode, live] of [['always', false], ['once', true]] as const) {
      const g = await approve(f, mode);
      await query('ALTER TABLE fiscal_credential_unattended_grants DISABLE TRIGGER unattended_grants_keep_the_approval');
      await query(`UPDATE fiscal_credential_unattended_grants SET consent_version = '2026-10-1' WHERE id = $1`, [g.id]);
      await query('ALTER TABLE fiscal_credential_unattended_grants ENABLE ALWAYS TRIGGER unattended_grants_keep_the_approval');
      expect((await liveGrant(scopeOf(f), 'sat_metadata_sync')) !== null, mode).toBe(live);
    }
  });

  it('storing the same e.firma again keeps its row and ends its approval', async () => {
    const before = await store(f);
    const g = await approve(f, 'always');
    const after = await store(f);
    expect(after.id).toBe(before.id);
    await expect(use(f)).rejects.toMatchObject(denied);
    expect((await listGrants(scopeOf(f)))[0]).toMatchObject({ id: g.id, live: false, revokeReason: 'the e.firma was stored again' });
  });

  it('revoking the e.firma ends its approval, and storing it again does not bring it back', async () => {
    const g = await approve(f, 'always');
    await revokeCredential(f.entityId, f.tenantId, 'owner@efirma-3.test', { userId: f.userId, reason: 'synthetic' });
    expect((await listGrants(scopeOf(f)))[0]).toMatchObject({ id: g.id, live: false, revokeReason: 'the e.firma was revoked' });
    await store(f);
    await expect(use(f)).rejects.toMatchObject(denied);
    expect(vaultReads).toBe(0);
  });

  it('a once lets one run ask, and only one', async () => {
    const g = await approve(f, 'once');
    const [a, b] = await Promise.all([claimAsk(scopeOf(f), g.id), claimAsk(scopeOf(f), g.id)]);
    expect([a, b].filter((x) => x !== null)).toHaveLength(1);
    expect(await claimAsk(scopeOf(other), g.id)).toBeNull();
    // It still opens the e.firma: the runs after the ask collect.
    await expect(use(f)).resolves.toBe('opened');
    const always = await approve(f, 'always');
    expect(await claimAsk(scopeOf(f), always.id)).toBeNull();
  });
});

describe('who may approve, and what is kept', () => {
  async function user(roles: string[], entities: string[], active = true): Promise<string> {
    const r = await query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
       VALUES ($1, 'u-' || uuid_generate_v4() || '@efirma-3.test', 'x', 'Test', 'User', $2::jsonb, '[]'::jsonb, $3::jsonb, $4) RETURNING id`,
      [f.tenantId, JSON.stringify(roles), JSON.stringify(entities), active]
    );
    return r.rows[0].id;
  }

  it('only an active owner or admin with access to the entity', async () => {
    const refused = [
      await user(['controller', 'contador'], [f.entityId]),
      await user(['admin'], []),
      await user(['owner'], [f.entityId], false),
      other.userId,
    ];
    for (const userId of refused) await expect(approve(f, 'once', { userId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await liveGrant(scopeOf(f), 'sat_metadata_sync')).toBeNull();
    await expect(approve(f, 'once', { userId: await user(['admin'], [f.entityId]) })).resolves.toMatchObject({ live: true });
  });

  it('the only administrator, with the entity stored in capitals, gets out of the refusal by giving the access again (#1306)', async () => {
    const firm = await crearInquilino('EFIRMA-3 one administrator');
    await seedPolicies({ tenantId: firm.tenantId });
    enterTenant(firm.tenantId);
    try {
      await query('UPDATE legal_entities SET tax_id = $1 WHERE id = $2 AND tenant_id = $3', [RFC, firm.entityId, firm.tenantId]);
      await store(firm);
      const people = await query<{ id: string; email: string }>(
        `SELECT id, email FROM users WHERE tenant_id = $1 AND is_active AND NOT roles @> '["system"]'::jsonb`, [firm.tenantId]
      );
      expect(people.rows.map((u) => u.id)).toEqual([firm.userId]);
      const { email } = people.rows[0];
      const stored = async () =>
        (await query<{ e: string[] }>('SELECT accessible_entities AS e FROM users WHERE id = $1', [firm.userId])).rows[0].e;
      const access = (action: 'add' | 'remove') =>
        changeEntityAccess({ tenantId: firm.tenantId, actorId: firm.userId, email, action, entities: [firm.entityId], reason: 'as the refusal says' });
      const refused = async () => {
        const e = (await approve(firm, 'once').then(() => undefined, (err: unknown) => err)) as Error & { code?: string };
        expect(e).toMatchObject({ code: 'FORBIDDEN' });
        return e.message;
      };

      await query('UPDATE users SET accessible_entities = $2::jsonb WHERE id = $1', [firm.userId, JSON.stringify([firm.entityId.toUpperCase()])]);
      expect((await showUser(firm.tenantId, email)).entities.map((e) => e.id)).toEqual([firm.entityId]);
      expect(await refused()).toContain('Give it again also when `mnemosine user show <email>` already lists the entity');

      expect(await access('add')).toMatchObject({ changed: true, respelled: [{ id: firm.entityId }] });
      expect(await stored()).toEqual([firm.entityId]);
      expect(await access('add')).toMatchObject({ changed: false });
      await expect(approve(firm, 'once')).resolves.toMatchObject({ live: true });

      // The other checks stand: with the id stored as it is compared, the role still decides.
      const roles = (await query<{ r: string[] }>('SELECT roles AS r FROM users WHERE id = $1', [firm.userId])).rows[0].r;
      await query(`UPDATE users SET roles = '["contador"]'::jsonb WHERE id = $1`, [firm.userId]);
      await refused();
      await query('UPDATE users SET roles = $2::jsonb WHERE id = $1', [firm.userId, JSON.stringify(roles)]);

      // Taken away, it is refused again; giving it takes users:manage and not the entity, so nobody is locked out.
      await access('remove');
      expect(await stored()).toEqual([]);
      await refused();
      expect(await access('add')).toMatchObject({ changed: true, respelled: [] });
      await expect(approve(firm, 'once')).resolves.toMatchObject({ live: true });
    } finally {
      enterTenant(f.tenantId);
    }
  });

  it('nothing is approved by another RFC, or against --no-unattended', async () => {
    await expect(approve(f, 'once', { typedRfc: 'yes' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await query('UPDATE fiscal_credentials SET unattended_access = false WHERE entity_id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    try {
      await expect(approve(f, 'once')).rejects.toMatchObject({ messageKey: { key: 'sat.unattended.error.forbidden_by_efirma' } });
    } finally {
      await query('UPDATE fiscal_credentials SET unattended_access = true WHERE entity_id = $1 AND tenant_id = $2', [f.entityId, f.tenantId]);
    }
    expect(await liveGrant(scopeOf(f), 'sat_metadata_sync')).toBeNull();
  });

  it('an approval and its withdrawal leave an audit_log row each', async () => {
    const g = await approve(f, 'once');
    await withdraw(scopeOf(f), { userId: f.userId, email: 'owner@efirma-3.test', reason: 'done' });
    const r = await query<{ action: string; reason: string | null }>(
      `SELECT action, reason FROM audit_log
        WHERE tenant_id = $1 AND legal_entity_id = $2 AND entity_id = $3 ORDER BY action`, [f.tenantId, f.entityId, g.id]
    );
    expect(r.rows).toEqual([{ action: 'approve', reason: null }, { action: 'update', reason: 'done' }]);
  });

  it('the database keeps the approval as it was given', async () => {
    const g = await approve(f, 'once');
    const change = (set: string) => query(`UPDATE fiscal_credential_unattended_grants SET ${set} WHERE id = $1`, [g.id]);
    for (const set of [`expires_at = expires_at + INTERVAL '1 hour'`, `mode = 'always'`, `approved_by_email = 'x'`]) {
      await expect(change(set), set).rejects.toThrow(/keeps every approval/);
    }
    await claimAsk(scopeOf(f), g.id);
    await expect(change('ask_claimed_at = NULL')).rejects.toThrow(/keeps every approval/);
    await withdraw(scopeOf(f), { userId: f.userId, email: 'owner@efirma-3.test', reason: 'done' });
    await expect(change('revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL')).rejects.toThrow(/keeps every approval/);
    await expect(query('DELETE FROM fiscal_credential_unattended_grants WHERE id = $1', [g.id])).rejects.toThrow(/keeps every approval/);
    await expect(query('TRUNCATE fiscal_credential_unattended_grants CASCADE')).rejects.toThrow(/keeps every approval|sólo escritura/);
  });

  it('no row holds the passphrase or the key, after a success, a denial and a vault failure', async () => {
    await approve(f, 'always');
    await use(f);
    await expect(use(f, { purpose: 'validation' })).rejects.toMatchObject(denied);
    failing = true;
    await expect(use(f)).rejects.toThrow('the vault did not answer');
    const key = fs.readFileSync(path.join(CERT_DIR, 'fiel.key'));
    for (const table of ['fiscal_credential_unattended_grants', 'fiscal_credential_access_log', 'fiscal_credentials', 'audit_log']) {
      const r = await query<{ row: string }>(`SELECT to_jsonb(x)::text AS row FROM ${table} x WHERE tenant_id = $1`, [f.tenantId]);
      expect(r.rows.length, table).toBeGreaterThan(0);
      for (const { row } of r.rows) {
        for (const secret of [PASSPHRASE, key.toString('base64').slice(0, 40), key.toString('hex').slice(0, 40)]) {
          expect(row.includes(secret), table).toBe(false);
        }
      }
    }
  });
});
