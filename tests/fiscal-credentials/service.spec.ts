import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// F02 · E1.3: el techo y la reacción salen del panel. El arnés fija el
// panel en «no estorbes»: techo enorme (manda el de la credencial) y
// reacción 'bloquear' (la semántica que estas pruebas siempre midieron).
vi.mock('../../src/services/policy/policy-service.js', () => ({
  getPolicyNumber: vi.fn(async () => 999999),
  getPolicy: vi.fn(async (_c: unknown, key: string) => ({
    key, value: 'bloquear', defined: true, question: '', rationale: '',
  })),
}));

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

import {
  withCredential,
  CredentialAccessDenied,
  CredentialError,
} from '../../src/services/fiscal-credentials/service.js';
import { serializeMaterial } from '../../src/services/fiscal-credentials/certificate.js';
import { query } from '../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../src/services/policy/policy-service.js';
import { setVaultForTesting, type SecretVault } from '../../src/services/vault/index.js';

const mockQuery = query as unknown as Mock;

const ROW = {
  id: 'cred-1',
  tenant_id: 'tenant-a',
  entity_id: 'entity-1',
  credential_type: 'efirma' as const,
  rfc: 'AAA010101AAA',
  cert_serial: '30001',
  valid_from: new Date('2026-01-01'),
  valid_to: new Date('2030-01-01'),
  vault_backend: 'local-dev',
  vault_ref: '/vault/cred.enc',
  vault_version: null,
  status: 'active' as const,
  unattended_access: true,
  max_daily_access: 24,
  last_used_at: null,
};

const MATERIAL = {
  cer: Buffer.from('CERT'),
  key: Buffer.from('PRIVATE-KEY'),
  password: 'clave123',
};

function fakeVault(overrides: Partial<SecretVault> = {}): SecretVault & { get: Mock } {
  const get = vi.fn().mockResolvedValue(serializeMaterial(MATERIAL));
  return {
    backend: 'local-dev',
    get,
    put: vi.fn(),
    destroy: vi.fn(),
    healthCheck: vi.fn(),
    ...overrides,
  } as never;
}

const GRANT = { id: 'grant-1', credentialId: 'cred-1', operation: 'sat_metadata_sync', mode: 'always' };

/** Queues: active credential, the live approval, rate limit count, and the log inserts. */
function queueHappyPath(row = ROW, usedToday = '0') {
  mockQuery.mockResolvedValueOnce({ rows: [row] });        // SELECT credential
  mockQuery.mockResolvedValueOnce({ rows: [GRANT] });      // SELECT approval (unattended)
  mockQuery.mockResolvedValueOnce({ rows: [{ n: usedToday }] }); // rate limit
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });  // logs + last_used_at
}

const OPTS = {
  purpose: 'sat_auth' as const, actor: 'scheduler', unattended: true, operation: 'sat_metadata_sync' as const,
};

beforeEach(() => {
  mockQuery.mockReset();
  setVaultForTesting(null);
});

describe('withCredential — happy path', () => {
  it('delivers the decrypted material and logs the successful access', async () => {
    const vault = fakeVault();
    setVaultForTesting(vault);
    queueHappyPath();

    const seen: string[] = [];
    const result = await withCredential('entity-1', 'tenant-a', OPTS, async (m) => {
      seen.push(m.key.toString(), m.password);
      return 'done';
    });

    expect(result).toBe('done');
    expect(seen).toEqual(['PRIVATE-KEY', 'clave123']);

    const logInsert = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(logInsert).toBeDefined();
    expect(logInsert![1]).toEqual(expect.arrayContaining(['sat_auth', 'scheduler', true, 'success']));
  });

  it('zeroizes the material on exit (nothing stays in memory)', async () => {
    setVaultForTesting(fakeVault());
    queueHappyPath();

    let captured: { cer: Buffer; key: Buffer; password: string } | undefined;
    await withCredential('entity-1', 'tenant-a', OPTS, async (m) => {
      captured = m;
      return null;
    });

    expect(captured!.key.every((b) => b === 0)).toBe(true);
    expect(captured!.cer.every((b) => b === 0)).toBe(true);
    expect(captured!.password).toBe('');
  });

  it('passes the correct context to the vault (tenant + entity + kind)', async () => {
    const vault = fakeVault();
    setVaultForTesting(vault);
    queueHappyPath();
    await withCredential('entity-1', 'tenant-a', OPTS, async () => null);
    expect(vault.get).toHaveBeenCalledWith(
      { tenantId: 'tenant-a', entityId: 'entity-1', kind: 'efirma' },
      { ref: '/vault/cred.enc', backend: 'local-dev', version: undefined }
    );
  });
});

describe('withCredential — denial policies', () => {
  it('denies and LOGS when the credential has expired', async () => {
    setVaultForTesting(fakeVault());
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, valid_to: new Date('2020-01-01') }] });
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    await expect(
      withCredential('entity-1', 'tenant-a', OPTS, async () => null)
    ).rejects.toBeInstanceOf(CredentialAccessDenied);

    const log = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(log![1]).toEqual(expect.arrayContaining(['denied', 'expired']));
  });

  it('denies unattended use when the policy forbids it', async () => {
    setVaultForTesting(fakeVault());
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, unattended_access: false }] });
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    await expect(
      withCredential('entity-1', 'tenant-a', { ...OPTS, unattended: true }, async () => null)
    ).rejects.toThrow(/operator must be present/);
  });

  // MNE-001-429 (#441): unattended_access is not enough by itself.
  it.each([
    ['nobody approved it', OPTS, []],
    ['the approval is for another credential', OPTS, [{ ...GRANT, credentialId: 'cred-0' }]],
    ['the run does not say what it is for', { ...OPTS, operation: undefined }, [GRANT]],
    ['the purpose is another one, sealing included', { ...OPTS, purpose: 'seal_anexo24' as const }, [GRANT]],
  ])('denies unattended use, before the vault, when %s', async (_why, opts, grants) => {
    const vault = fakeVault();
    setVaultForTesting(vault);
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM fiscal_credential_unattended_grants')) return { rows: grants };
      if (sql.includes('FROM fiscal_credentials')) return { rows: [ROW] };
      if (sql.includes('count(*)')) return { rows: [{ n: '0' }] };
      return { rows: [], rowCount: 1 };
    });

    await expect(withCredential('entity-1', 'tenant-a', opts, async () => null)).rejects.toMatchObject({
      reason: 'unattended_not_approved',
    });
    expect(vault.get).not.toHaveBeenCalled();
    const log = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(log![1]).toEqual(expect.arrayContaining(['denied', 'unattended_not_approved', true]));
  });

  it('writes the approval an unattended use ran under', async () => {
    setVaultForTesting(fakeVault());
    queueHappyPath();
    await withCredential('entity-1', 'tenant-a', OPTS, async () => null);
    const log = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(log![1]).toEqual(expect.arrayContaining(['success', 'grant-1']));
  });

  it('denies an unattended use at the cap even when the panel says alertar', async () => {
    const vault = fakeVault();
    setVaultForTesting(vault);
    vi.mocked(getPolicy).mockResolvedValueOnce({ key: 'efirma_accion_anomalia', value: 'alertar' } as never);
    queueHappyPath(ROW, '24');
    await expect(withCredential('entity-1', 'tenant-a', OPTS, async () => null)).rejects.toMatchObject({ reason: 'rate_limit' });
    expect(vault.get).not.toHaveBeenCalled();
  });

  it('allows ATTENDED use even when unattended use is forbidden', async () => {
    setVaultForTesting(fakeVault());
    mockQuery.mockResolvedValueOnce({ rows: [{ ...ROW, unattended_access: false }] });
    mockQuery.mockResolvedValueOnce({ rows: [{ n: '0' }] });
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    await expect(
      withCredential('entity-1', 'tenant-a', { ...OPTS, unattended: false }, async () => 'ok')
    ).resolves.toBe('ok');
  });

  it('denies when the daily access limit is reached', async () => {
    setVaultForTesting(fakeVault());
    queueHappyPath(ROW, '24'); // max_daily_access = 24
    await expect(
      withCredential('entity-1', 'tenant-a', OPTS, async () => null)
    ).rejects.toThrow(/limit of 24 accesses/);
  });

  it("the firm's stricter limit is said by key, in the English of the rest of the message", async () => {
    setVaultForTesting(fakeVault());
    vi.mocked(getPolicyNumber).mockResolvedValueOnce(3);
    queueHappyPath(ROW, '3');
    await expect(withCredential('entity-1', 'tenant-a', OPTS, async () => null)).rejects.toThrow(
      "The limit of 3 accesses in 24 h was reached for this credential (the firm's limit, stricter than the one of the credential)."
    );
  });

  it('with alertar and a person present, the notice in the log is written by key, in English', async () => {
    setVaultForTesting(fakeVault());
    vi.mocked(getPolicy).mockResolvedValueOnce({ key: 'efirma_accion_anomalia', value: 'alertar' } as never);
    mockQuery.mockResolvedValueOnce({ rows: [ROW] });
    mockQuery.mockResolvedValueOnce({ rows: [{ n: '24' }] });
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    await withCredential('entity-1', 'tenant-a', { ...OPTS, unattended: false }, async () => 'ok');
    const reasons = mockQuery.mock.calls.flatMap((call) => (call[1] as unknown[]) ?? []);
    expect(reasons).toContain(
      'anomaly_alert: the daily limit was reached (24); the policy efirma_accion_anomalia=alertar lets it go on, and this entry is the notice'
    );
  });

  it('does NOT query the vault when policy denies', async () => {
    const vault = fakeVault();
    setVaultForTesting(vault);
    queueHappyPath(ROW, '99');
    await expect(withCredential('entity-1', 'tenant-a', OPTS, async () => null)).rejects.toThrow();
    expect(vault.get).not.toHaveBeenCalled();
  });

  it('requires an active credential to exist', async () => {
    setVaultForTesting(fakeVault());
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(
      withCredential('entity-1', 'tenant-a', OPTS, async () => null)
    ).rejects.toBeInstanceOf(CredentialError);
  });
});

describe('withCredential — errors', () => {
  it('logs the error and propagates it when the callback fails', async () => {
    setVaultForTesting(fakeVault());
    queueHappyPath();

    await expect(
      withCredential('entity-1', 'tenant-a', OPTS, async () => {
        throw new Error('the SAT rejected the token');
      })
    ).rejects.toThrow('the SAT rejected the token');

    const log = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(log![1]).toEqual(expect.arrayContaining(['error']));
  });

  it('zeroizes even if the callback blows up', async () => {
    setVaultForTesting(fakeVault());
    queueHappyPath();
    let captured: { key: Buffer } | undefined;
    await withCredential('entity-1', 'tenant-a', OPTS, async (m) => {
      captured = m;
      throw new Error('boom');
    }).catch(() => undefined);
    expect(captured!.key.every((b) => b === 0)).toBe(true);
  });

  it('logs the error if the vault fails to decrypt', async () => {
    setVaultForTesting(fakeVault({ get: vi.fn().mockRejectedValue(new Error('KMS down')) }));
    queueHappyPath();
    await expect(
      withCredential('entity-1', 'tenant-a', OPTS, async () => null)
    ).rejects.toThrow(/KMS down/);
    const log = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO fiscal_credential_access_log'));
    expect(log![1]).toEqual(expect.arrayContaining(['error']));
  });
});
