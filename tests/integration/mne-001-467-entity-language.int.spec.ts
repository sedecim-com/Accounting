import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createEntity, setEntityLanguage } from '../../src/services/entity/entity-service.js';
import { registerEntityCommand } from '../../src/cli/entity-command.js';

/**
 * MNE-001-467 (#651), against the real database: `legal_entities.language`,
 * set by `entity create` and `entity edit`, shown by `entity show` and
 * `entity list`, and the jurisdiction's when nobody set one. All data is
 * synthetic.
 */

let f: Fixture;
let other: Fixture;
let home: string;

beforeAll(async () => {
  f = await crearInquilino('MNE-467 entity language');
  other = await crearInquilino('MNE-467 other tenant');
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne467-'));
}, 120_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

const stored = async (entityId: string): Promise<string | null> =>
  (await query<{ language: string | null }>('SELECT language FROM legal_entities WHERE id = $1', [entityId])).rows[0].language;
const idOf = async (taxId: string): Promise<string> =>
  (await query<{ id: string }>('SELECT id FROM legal_entities WHERE tax_id = $1', [taxId])).rows[0].id;
const audits = async (entityId: string): Promise<unknown[]> =>
  (await query(
    `SELECT old_values, new_values, reason FROM audit_log
      WHERE entity_type = 'legal_entities' AND entity_id = $1 AND new_values ? 'language' ORDER BY "timestamp"`,
    [entityId]
  )).rows;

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

async function shown(taxId: string): Promise<Record<string, unknown>> {
  const r = await cli(['entity', 'show', taxId, '--json']);
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];
}

describe('the column', () => {
  it('is nullable, with a comment and no CHECK, and an entity nobody configured holds NULL', async () => {
    const col = await query<{ is_nullable: string; comment: string | null }>(
      `SELECT c.is_nullable, col_description('legal_entities'::regclass, c.ordinal_position) AS comment
         FROM information_schema.columns c WHERE c.table_name = 'legal_entities' AND c.column_name = 'language'`
    );
    expect(col.rows).toHaveLength(1);
    expect(col.rows[0].is_nullable).toBe('YES');
    expect(col.rows[0].comment).toMatch(/NULL/);
    const checks = await query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'legal_entities'::regclass AND contype = 'c'`
    );
    expect(checks.rows.filter((c) => /language/.test(c.def))).toEqual([]);
    expect(await stored(f.entityId)).toBeNull();
  });
});

describe('the service', () => {
  it('never crosses tenants: another tenant’s entity is not found and nothing is written', async () => {
    await expect(
      setEntityLanguage(f.entityId, other.tenantId, 'en-US', { userId: other.userId, tenantId: other.tenantId })
    ).rejects.toThrow(/not found/i);
    expect(await stored(f.entityId)).toBeNull();
  });

  it('refuses an unsupported tag on create, before any write', async () => {
    await expect(createEntity({
      name: 'Refused SA', taxId: 'RCH010101AB1', country: 'MX', tenantId: f.tenantId, createdBy: f.userId, language: 'es-ES',
    })).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.entity.language_unsupported' } });
    expect((await query('SELECT 1 FROM legal_entities WHERE tax_id = $1', ['RCH010101AB1'])).rows).toHaveLength(0);
  });
});

describe('from the terminal', () => {
  it('entity create --language is shown as configured, in the table and in --json', async () => {
    const r = await cli(['entity', 'create', 'Configured SA', '--tax-id', 'CFG010101AB1', '--language', 'en-US']);
    expect(r.exitCode, r.err).toBe(0);
    expect(await shown('CFG010101AB1')).toMatchObject({ language: 'en-US', language_source: 'configured' });
    const table = await cli(['entity', 'show', 'CFG010101AB1', '--format', 'table']);
    expect(table.out).toMatch(/en-US/);
    expect(table.out).toMatch(/configured/);
  }, 120_000);

  it('with no --language, the jurisdiction decides: es-MX for a Mexican entity, en-US for a US one', async () => {
    for (const argv of [
      ['entity', 'create', 'Mexican SA', '--tax-id', 'MEX010101AB1'],
      ['entity', 'create', 'Synthetic US LLC', '--tax-id', '12-3456789', '--country', 'USA'],
    ]) {
      const r = await cli(argv);
      expect(r.exitCode, r.err).toBe(0);
    }
    expect(await shown('MEX010101AB1')).toMatchObject({ language: 'es-MX', language_source: 'jurisdiction' });
    expect(await shown('123456789')).toMatchObject({ language: 'en-US', language_source: 'jurisdiction' });
    expect(await stored(await idOf('123456789'))).toBeNull();
  }, 120_000);

  it('entity edit --language stores the canonical tag, audited with its reason; auto gives it back to the jurisdiction', async () => {
    const id = await idOf('123456789');
    const set = await cli(['entity', 'edit', '123456789', '--language', 'ES-mx', '--reason', 'firm in Mexico']);
    expect(set.exitCode, set.err).toBe(0);
    expect(await stored(id)).toBe('es-MX');
    expect(await shown('123456789')).toMatchObject({ language: 'es-MX', language_source: 'configured' });

    const auto = await cli(['entity', 'edit', '123456789', '--language', 'auto', '--json']);
    expect(auto.exitCode, auto.err).toBe(0);
    expect((JSON.parse(auto.out) as { rows: unknown[] }).rows).toEqual([
      { id, language: 'en-US', language_source: 'jurisdiction' },
    ]);
    expect(await stored(id)).toBeNull();
    expect(await audits(id)).toEqual([
      { old_values: { language: null }, new_values: { language: 'es-MX' }, reason: 'firm in Mexico' },
      { old_values: { language: 'es-MX' }, new_values: { language: null }, reason: null },
    ]);

    // Nothing configured, and auto again: it says so and leaves no trace.
    const again = await cli(['entity', 'edit', '123456789', '--language', 'auto']);
    expect(again.exitCode, again.err).toBe(0);
    expect(again.out).toMatch(/already/);
    expect(await audits(id)).toHaveLength(2);
  }, 120_000);

  it.each(['pt-BR', 'es-ES'])('refuses --language %s with the usage code, naming the accepted tags, and writes nothing', async (tag) => {
    const id = await idOf('MEX010101AB1');
    const edit = await cli(['entity', 'edit', 'MEX010101AB1', '--language', tag, '--tax-regime', '601']);
    expect(edit.exitCode).toBe(2);
    expect(edit.err).toContain(tag);
    expect(edit.err).toMatch(/es-MX.*en-US.*auto/);
    expect(await stored(id)).toBeNull();
    // The refusal comes before the other flags write.
    expect((await query<{ tax_regime: string | null }>('SELECT tax_regime FROM legal_entities WHERE id = $1', [id])).rows[0].tax_regime).toBeNull();

    const create = await cli(['entity', 'create', 'Not Created SA', '--tax-id', 'NCR010101AB1', '--language', tag]);
    expect(create.exitCode).toBe(2);
    expect((await query('SELECT 1 FROM legal_entities WHERE tax_id = $1', ['NCR010101AB1'])).rows).toHaveLength(0);
  }, 120_000);

  it('entity list shows the language each entity is read in', async () => {
    const r = await cli(['entity', 'list', '--json']);
    expect(r.exitCode, r.err).toBe(0);
    const rows = (JSON.parse(r.out) as { rows: Array<{ tax_id: string; language: string }> }).rows;
    const language = Object.fromEntries(rows.map((x) => [x.tax_id, x.language]));
    expect(language).toMatchObject({ CFG010101AB1: 'en-US', MEX010101AB1: 'es-MX', 123456789: 'en-US' });
  });

  it('a value written outside the service that is no locale reads as the jurisdiction’s, and edit repairs it', async () => {
    const id = await idOf('MEX010101AB1');
    await query(`UPDATE legal_entities SET language = 'klingon' WHERE id = $1`, [id]);
    expect(await shown('MEX010101AB1')).toMatchObject({ language: 'es-MX', language_source: 'jurisdiction' });
    expect((await cli(['entity', 'edit', 'MEX010101AB1', '--language', 'auto'])).exitCode).toBe(0);
    expect(await stored(id)).toBeNull();
  });

  it('an archived entity is refused, as entity edit refuses it for every other field', async () => {
    const id = await idOf('CFG010101AB1');
    await query('UPDATE legal_entities SET is_active = false WHERE id = $1', [id]);
    const r = await cli(['entity', 'edit', 'CFG010101AB1', '--language', 'es']);
    expect(r.exitCode).not.toBe(0);
    await expect(setEntityLanguage(id, f.tenantId, 'es', { userId: f.userId, tenantId: f.tenantId })).rejects.toThrow(/not found/i);
    expect(await stored(id)).toBe('en-US');
  });
});
