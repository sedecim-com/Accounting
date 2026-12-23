import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { CONSENT_VERSION, storeCredential, withCredential, type StoreCredentialInput } from '../../src/services/fiscal-credentials/service.js';
import { setVaultForTesting, type SecretVault } from '../../src/services/vault/index.js';

// ============================================================
// THE SAME E.FIRMA, UPLOADED AGAIN AFTER THE VAULT CHANGED (#1292).
//
// A firm that moves from one vault to another uploads its e.firma again. The
// certificate is the same, so storeCredential updates the row it already had:
// the vault named on the row has to be the one that holds the new secret,
// because the read checks it before opening anything.
// ============================================================

const CERT_DIR = path.join(__dirname, '..', 'fixtures', 'certs');
const ACTOR = 'owner@vault-move.test';

let f: Fixture;

/** A vault in memory that, as the real ones do, refuses a reference of another vault. */
function vault(backend: string): SecretVault {
  const blobs = new Map<string, Buffer>();
  return {
    backend,
    put: async (_ctx: unknown, blob: Buffer) => {
      blobs.set(`${backend}://efirma`, Buffer.from(blob));
      return { backend, ref: `${backend}://efirma` };
    },
    get: async (_ctx: unknown, ref: { ref: string; backend: string }) => {
      if (ref.backend !== backend) throw new Error(`reference of ${ref.backend} handed to ${backend}`);
      return Buffer.from(blobs.get(ref.ref)!);
    },
    destroy: async () => undefined,
    healthCheck: async () => ({ ok: true }),
  } as unknown as SecretVault;
}

const upload = (limits: Partial<Pick<StoreCredentialInput, 'unattendedAccess' | 'maxDailyAccess' | 'consentByUserId'>> = {}) =>
  storeCredential({
    tenantId: f.tenantId,
    entityId: f.entityId,
    material: {
      cer: fs.readFileSync(path.join(CERT_DIR, 'fiel.cer')),
      key: fs.readFileSync(path.join(CERT_DIR, 'fiel.key')),
      password: 'test1234',
    },
    consentBy: ACTOR,
    ...limits,
  });

beforeAll(async () => {
  f = await crearInquilino('e.firma uploaded again');
  await seedPolicies({ tenantId: f.tenantId });
  await query(`UPDATE legal_entities SET tax_id = 'AAA010101AAA' WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
});

afterAll(async () => {
  setVaultForTesting(null);
  await drainAttestations(2000);
  await closeDatabase();
});

describe('storeCredential · the same certificate, another vault', () => {
  it('names on the row the vault that holds the secret, and the e.firma opens', async () => {
    setVaultForTesting(vault('first'));
    const before = await upload();
    expect(before.vault_backend).toBe('first');

    setVaultForTesting(vault('second'));
    const after = await upload();
    expect(after).toMatchObject({ id: before.id, status: 'active', vault_backend: 'second', vault_ref: 'second://efirma' });

    const opened = await withCredential(
      f.entityId,
      f.tenantId,
      { purpose: 'validation', actor: ACTOR, unattended: false },
      async (material) => material.password
    );
    expect(opened).toBe('test1234');
  });
});

describe('storeCredential · the same certificate, other limits', () => {
  it('a limit stated is recorded, stricter or wider; one left out stays; the first consent is kept and the new one is in the audit log', async () => {
    setVaultForTesting(vault('first'));
    const consent = () =>
      query('SELECT consent_at, consent_by, consent_version FROM fiscal_credentials WHERE entity_id = $1', [f.entityId]);
    const before = await upload();
    const given = (await consent()).rows;
    expect(before).toMatchObject({ unattended_access: true, max_daily_access: 24 });
    const strict = { unattended_access: false, max_daily_access: 2 };
    expect(await upload({ unattendedAccess: false, maxDailyAccess: 2, consentByUserId: f.userId })).toMatchObject({ id: before.id, ...strict });
    expect(await upload()).toMatchObject(strict);
    expect(await upload({ maxDailyAccess: 5 })).toMatchObject({ unattended_access: false, max_daily_access: 5 });
    expect(await upload({ unattendedAccess: true })).toMatchObject({ unattended_access: true, max_daily_access: 5 });
    // The plan holds that an earlier consent is not rewritten (efirma-consent-states-actual-uses).
    expect((await consent()).rows).toEqual(given);

    const log = await query(
      `SELECT user_id, old_values, new_values FROM audit_log
        WHERE entity_type = 'fiscal_credentials' AND entity_id = $1 AND tenant_id = $2`, [before.id, f.tenantId]);
    expect(log.rows).toEqual([{
      user_id: f.userId,
      old_values: { unattended_access: true, max_daily_access: 24 },
      new_values: { ...strict, consent_by: ACTOR, consent_version: CONSENT_VERSION },
    }]);
  });
});
