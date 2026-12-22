import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { censusEntityFiscalIdentity } from '../../src/services/entity/fiscal-identity-census.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';

/**
 * MNE-001-1041 (#1340), against the real database.
 *
 * `entity edit` refuses, by key and without writing, a regime that
 * c_RegimenFiscal does not give to the RFC's type of person and an IMSS
 * registration whose 11th character is not its check digit (the IMSS SUA
 * rule); the census names, per tenant, the active entities whose STORED data
 * would be refused, and writes nothing. SAT test RFCs only.
 */

const MORAL = 'EKU9003173C9';
const FISICA = 'CACX7605101P8';

let f: Fixture;
let sibling: Fixture;
let other: Fixture;
let home: string;

/** Data stored before the checks existed: written as a migration or an old edit would have. */
async function store(entityId: string, taxId: string, regime: string | null, registration: string | null): Promise<void> {
  await query(
    'UPDATE legal_entities SET tax_id = $2, tax_regime = $3, imss_registro_patronal = $4 WHERE id = $1',
    [entityId, taxId, regime, registration]
  );
}

async function row(entityId: string): Promise<Record<string, string | null>> {
  const r = await query<Record<string, string | null>>(
    'SELECT tax_regime, imss_registro_patronal FROM legal_entities WHERE id = $1', [entityId]
  );
  return r.rows[0];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1041 fiscal identity');
  other = await crearInquilino('MNE-001-1041 other tenant');
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne1041-'));
}, 120_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

async function cli(argv: string[]): Promise<{ exitCode?: number; out: string; err: string }> {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerEntityCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
      home,
    });
    await p.parseAsync(['node', 'mnemosine', ...argv, '-t', f.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

describe('entity edit', () => {
  it('refuses a regime of a persona física on a persona moral, by key, and writes nothing', async () => {
    await store(f.entityId, MORAL, '601', null);
    const bad = await cli(['entity', 'edit', f.entityId, '--tax-regime', '612', '--reason', 'constancia']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('The tax regime 612 does not apply to the RFC EKU9003173C9');
    expect(await row(f.entityId)).toEqual({ tax_regime: '601', imss_registro_patronal: null });
    const audit = await query(
      `SELECT 1 FROM audit_log WHERE entity_type = 'legal_entities' AND entity_id = $1`, [f.entityId]
    );
    expect(audit.rows).toHaveLength(0);
  }, 120_000);

  it('refuses a registration whose 11th character is not its check digit, by key, and writes nothing', async () => {
    // Y5412345109 checks (the IMSS SUA rule, src/ai/docs/payroll.md); its last character changed does not.
    for (const value of ['Y54-12345-10-X', 'Y54-12345-10-8']) {
      const bad = await cli(['entity', 'edit', f.entityId, '--imss-registration', value]);
      expect(bad.exitCode).not.toBe(0);
      expect(bad.err).toContain(`"${value}" does not end in its check digit`);
      expect(bad.err).not.toContain('Y5412345109');
      expect(await row(f.entityId)).toEqual({ tax_regime: '601', imss_registro_patronal: null });
    }
  }, 120_000);

  it('refuses a regime the c_RegimenFiscal sheet in force does not list, by key, and writes nothing', async () => {
    const bad = await cli(['entity', 'edit', f.entityId, '--tax-regime', '609']);
    expect(bad.exitCode).not.toBe(0);
    expect(bad.err).toContain('The tax regime 609 (Consolidación) is not in the c_RegimenFiscal sheet in force');
    expect(await row(f.entityId)).toEqual({ tax_regime: '601', imss_registro_patronal: null });
  }, 120_000);

  it('takes a fitting regime and a registration ending in its check digit', async () => {
    const ok = await cli(['entity', 'edit', f.entityId, '--tax-regime', '626', '--imss-registration', 'Y5412345109']);
    expect(ok.exitCode, ok.err).toBe(0);
    expect(await row(f.entityId)).toEqual({ tax_regime: '626', imss_registro_patronal: 'Y5412345109' });
  }, 120_000);
});

describe('the census', () => {
  it('names, in the tenant only, the entities whose stored data entity edit would refuse, and writes nothing', async () => {
    // A second entity of the same tenant (and a second user: entity edit above ran before it existed).
    sibling = await crearEntidadHermana(f, 'MNE-001-1041 persona fisica');
    await store(f.entityId, MORAL, '612', 'Y541234510A');
    await store(sibling.entityId, FISICA, '628', 'B5510768100');
    await store(other.entityId, FISICA, '601', null);
    const before = await query('SELECT id, tax_regime, imss_registro_patronal, updated_at FROM legal_entities ORDER BY id');

    const census = await censusEntityFiscalIdentity({ tenantId: f.tenantId });
    expect(census.map(({ name: _name, ...rest }) => rest)).toEqual([
      {
        entityId: f.entityId,
        taxId: MORAL,
        findings: [
          { code: 'regime_person_mismatch', regime: '612', person: 'moral' },
          { code: 'imss_registration_check_digit', registration: 'Y541234510A' },
        ],
      },
      { entityId: sibling.entityId, taxId: FISICA, findings: [{ code: 'regime_not_in_force', regime: '628' }] },
    ]);
    expect(await censusEntityFiscalIdentity({ tenantId: other.tenantId })).toEqual([
      expect.objectContaining({ entityId: other.entityId, findings: [{ code: 'regime_person_mismatch', regime: '601', person: 'fisica' }] }),
    ]);

    const after = await query('SELECT id, tax_regime, imss_registro_patronal, updated_at FROM legal_entities ORDER BY id');
    expect(after.rows).toEqual(before.rows);
  }, 120_000);

  it('leaves out an archived entity, which entity edit cannot reach', async () => {
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [other.entityId]);
    expect(await censusEntityFiscalIdentity({ tenantId: other.tenantId })).toEqual([]);
  });
});
