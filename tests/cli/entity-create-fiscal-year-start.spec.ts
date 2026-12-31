import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import os from 'node:os';
import path from 'node:path';

// MNE-001-330 (J0.6, #123). `entity create --fiscal-year-start <month>`: the
// flag the acceptance names. The service judges the month against the law of
// the entity's country; the command only refuses what is not a month at all,
// as a usage error, by the same key, en then es.

vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn(), listEntities: vi.fn(async () => []) }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'u1' })) }));
vi.mock('../../src/services/entity/entity-service.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  createEntity: vi.fn(),
}));

import { registerEntityCommand } from '../../src/cli/entity-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';
import * as ent from '../../src/services/entity/entity-service.js';

const createEntity = vi.mocked(ent.createEntity);
const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

async function run(language: 'en' | 'es', ...argv: string[]): Promise<{ code?: number; out: string }> {
  setLanguage(language);
  resetDeclarations();
  let code: number | undefined;
  let out = '';
  const program = new Command('mnemosine').exitOverride();
  registerEntityCommand(program, {
    palette: palette as never,
    home: path.join(os.tmpdir(), 'mne-330-spec-home'),
    shutdown: (c: number) => { code = c; },
    reportError: (e: unknown) => { out += (e as { localized: () => string }).localized(); },
  });
  const w = (c: unknown) => { out += String(c); return true; };
  const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(w), vi.spyOn(process.stderr, 'write').mockImplementation(w)];
  try {
    await program.parseAsync(['node', 'mnemosine', 'entity', 'create', ...argv]);
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return { code, out };
}

beforeEach(() => {
  createEntity.mockReset();
  createEntity.mockResolvedValue({
    entityId: 'e9', tenantId: 't9', name: 'Acme Inc', taxId: '123456789', country: 'USA', currency: 'USD',
    fiscalYearStartMonth: 7, attributedToSystem: false, warnings: [],
    accounting: { cuentasBaseCreadas: [], accountsCreated: [], nomina: { bucketsMapped: [], bucketsUnmappable: [] } },
  } as never);
});
afterEach(() => resetLanguage());

describe('entity create --incorporated-on (MNE-001-348)', () => {
  it('passes the day as typed: the service reads it, and refuses what is not one', async () => {
    await run('en', 'Acme SA', '--tax-id', 'AAA260515AAA', '--incorporated-on', '2026-05-15');
    expect(createEntity.mock.calls[0][0].incorporatedOn).toBe('2026-05-15');
    await run('en', 'Acme SA', '--tax-id', 'AAA260515AAA');
    expect(createEntity.mock.calls[1][0].incorporatedOn).toBeUndefined();
  });
});

describe('entity create --fiscal-year-start', () => {
  it('passes the month to the service as a number', async () => {
    const r = await run('en', 'Acme Inc', '--tax-id', '12-3456789', '--country', 'USA', '--fiscal-year-start', '07');
    expect(r.code, r.out).toBe(0);
    expect(createEntity.mock.calls[0][0]).toMatchObject({ country: 'USA', fiscalYearStartMonth: 7 });
  });

  it('without it, the service decides (January)', async () => {
    await run('en', 'Acme Inc', '--tax-id', '12-3456789', '--country', 'USA');
    expect(createEntity.mock.calls[0][0].fiscalYearStartMonth).toBeUndefined();
  });

  it('what is not a month is a usage error by key, en then es, and nothing is created', async () => {
    const en = await run('en', 'Acme Inc', '--tax-id', '12-3456789', '--country', 'USA', '--fiscal-year-start', 'july');
    expect(en.code).toBe(2);
    expect(en.out).toContain('The first month of a fiscal year is a whole number from 1 to 12; "july" is not.');
    const es = await run('es', 'Acme Inc', '--tax-id', '12-3456789', '--country', 'USA', '--fiscal-year-start', 'julio');
    expect(es.code).toBe(2);
    expect(es.out).toContain('El primer mes de un ejercicio es un número entero del 1 al 12; «julio» no lo es.');
    expect(createEntity).not.toHaveBeenCalled();
  });

  it('its help is by key, en then es', async () => {
    setLanguage('en');
    resetDeclarations();
    const program = new Command('mnemosine');
    registerEntityCommand(program, { palette: palette as never, shutdown: () => undefined, reportError: () => undefined });
    const create = program.commands.find((c) => c.name() === 'entity')!.commands.find((c) => c.name() === 'create')!;
    const option = () => create.options.find((o) => o.long === '--fiscal-year-start')!;
    expect(option().description).toBe(
      'first month of the fiscal year, 1 to 12 (default 1); a Mexican entity starts in January (CFF art. 11)'
    );
    expect(t('help.entity.create.option.fiscal_year_start', {}, 'es')).toBe(
      'primer mes del ejercicio, del 1 al 12 (por omisión 1); una entidad mexicana empieza en enero (CFF art. 11)'
    );
  });
});
