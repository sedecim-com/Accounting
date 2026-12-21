import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import {
  incomeTaxInputForPayment,
  recordIncomeTaxInput,
} from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { buildProvisionalIncomeTaxWorkpaper } from '../../src/services/fiscal/provisional-income-tax.js';
import { textIn, type KeyedText } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-913 · A PROFIT COEFFICIENT OF ZERO IS NEVER USED
//
// LISR art. 14 fr. I (Cámara de Diputados, «Última Reforma DOF 13-11-2026»,
// read on 2026-12-18): the coefficient is the utilidad fiscal divided by the
// nominal income, and «Cuando en el último ejercicio de doce meses no resulte
// coeficiente de utilidad conforme a lo dispuesto en esta fracción, se
// aplicará el correspondiente al último ejercicio de doce meses por el que se
// tenga dicho coeficiente, sin que ese ejercicio sea anterior en más de cinco
// años a aquél por el que se deban efectuar los pagos provisionales.»
//
// A zero already stored (the capture admitted it before this task; no row is
// edited) is inserted here straight into the table, as it was stored.
//
// THE ACCEPTANCE, BY HAND. The 2025 return closed with a loss, was filed on
// 10 Feb 2026 and captured as 0; the 2024 return gave 0.1250. January 2026
// (due 17 Feb, after the 2025 return was filed) has 1,000,000.00 of nominal
// income, rate 30 %, no losses, no PTU, nothing paid before:
//
//   before   1,000,000.00 × 0.0000 = 0.00 of profit, 0.00 of tax, no word
//   now      1,000,000.00 × 0.1250 = 125,000.00 × 30 % = 37,500.00, and the
//            paper names the zero of 2025 and the 2024 coefficient it uses
// ============================================================

let f: Fixture;

const utc = (date: string): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

/** A regime 601 company (the fixture opens 2026) with 1,000,000.00 of January sales. */
async function company(fx: Fixture): Promise<Fixture> {
  await query(`UPDATE legal_entities SET tax_regime = '601' WHERE id = $1 AND tenant_id = $2`, [fx.entityId, fx.tenantId]);
  await createJournalEntry(
    fx.entityId, utc('2026-01-15'), JournalEntryType.STANDARD, 'MNE-001-913',
    [{ account_id: fx.roles['cxc'], debit_amount: '1000000.00', credit_amount: null, description: 'x' },
     { account_id: fx.cuentas['4100'], debit_amount: null, credit_amount: '1000000.00', description: 'x' }],
    fx.userId, { autoPost: true }
  );
  return fx;
}

/** A coefficient as the table holds it, written past the capture's rules: a zero stored before this task. */
async function stored(fx: Fixture, year: number, value: string, filedOn: string): Promise<void> {
  await query(
    `INSERT INTO income_tax_annual_inputs (entity_id, kind, value, source_fiscal_year, source_filed_on, source_document)
     VALUES ($1, 'profit_coefficient', $2, $3, $4, $5)`,
    [fx.entityId, value, year, filedOn, `Synthetic annual return ${year}`]
  );
}

const paper = (fx: Fixture, month = 1) =>
  buildProvisionalIncomeTaxWorkpaper({ tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month });

const line = (wp: Awaited<ReturnType<typeof paper>>, key: string) =>
  wp.settlement?.lines.find((l) => l.key === key)?.cents;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-913 zero profit coefficient');
  await seedPolicies({ tenantId: f.tenantId });
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a stored zero is passed over for the last coefficient within five years (LISR art. 14 fr. I)', () => {
  it('2025 stored as 0 and 2024 as 0.1250: January 2026 settles 125,000.00 of profit and 37,500.00 of tax, and says why', async () => {
    const a = await company(await crearEntidadHermana(f, 'MNE-001-913 acceptance'));
    await recordIncomeTaxInput(entityScope(a.tenantId, a.entityId), {
      kind: 'profit_coefficient', value: '0.1250', sourceFiscalYear: 2024, sourceFiledOn: '2025-03-20',
      sourceDocument: 'Synthetic annual return 2024',
    });
    await stored(a, 2025, '0', '2026-02-10');

    const january = await paper(a);
    expect(january.blockedBy).toEqual([]);
    expect(january.coefficient).toMatchObject({ sourceFiscalYear: 2024, value: '0.1250' });
    expect(january.figures.profitCoefficient).toBe('0.1250');
    expect(line(january, 'nominal_income')).toBe('1000000.00');
    expect(line(january, 'estimated_profit')).toBe('125000.00');
    expect(line(january, 'tax_caused')).toBe('37500.00');
    expect(line(january, 'payable')).toBe('37500.00');

    const finding = january.findings.find((h) => h.codigo === 'ISR-WP-COEFFICIENT-ZERO-SKIPPED');
    expect(finding?.severidad).toBe('aviso');
    expect((finding?.mensaje as KeyedText).key).toBe('filing.workpaper.isr.finding_coefficient_zero_skipped');
    expect((finding?.mensaje as KeyedText).params).toMatchObject({ years: '2025', source: 2024, value: '0.1250', period: '2026-01' });
    expect(textIn(finding!.mensaje, 'en')).toContain('LISR art. 14 fr. I');
    expect(textIn(finding!.mensaje, 'es')).toContain('la declaración de 2024');
    expect(january.findings.map((h) => h.codigo)).not.toContain('ISR-WP-COEFFICIENT-STALE');
  });

  it('a zero captured after the return\'s coefficient sets it aside; a coefficient captured after the zero takes over', async () => {
    const b = await company(await crearEntidadHermana(f, 'MNE-001-913 amendments'));
    const scope = entityScope(b.tenantId, b.entityId);
    const of = async () => (await incomeTaxInputForPayment(scope, 'profit_coefficient', { fiscalYear: 2026, month: 6 }))?.value;
    await recordIncomeTaxInput(scope, {
      kind: 'profit_coefficient', value: '0.1250', sourceFiscalYear: 2024, sourceFiledOn: '2025-03-20',
      sourceDocument: 'Synthetic annual return 2024',
    });
    await recordIncomeTaxInput(scope, {
      kind: 'profit_coefficient', value: '0.2000', sourceFiscalYear: 2025, sourceFiledOn: '2026-03-20',
      sourceDocument: 'Synthetic annual return 2025',
    });
    expect(await of()).toBe('0.2000');
    await stored(b, 2025, '0.0000', '2026-04-10');
    expect(await of()).toBe('0.1250');
    await recordIncomeTaxInput(scope, {
      kind: 'profit_coefficient', value: '0.0900', sourceFiscalYear: 2025, sourceFiledOn: '2026-05-02',
      sourceDocument: 'Synthetic amended return 2025',
    });
    expect(await of()).toBe('0.0900');
    expect((await paper(b, 6)).findings.map((h) => h.codigo)).not.toContain('ISR-WP-COEFFICIENT-ZERO-SKIPPED');
  });

  it('a coefficient more than five years older is not reached: the paper blocks for lack of one', async () => {
    const c = await company(await crearEntidadHermana(f, 'MNE-001-913 five years'));
    await stored(c, 2020, '0.1250', '2021-03-20');
    await stored(c, 2025, '0', '2026-02-10');
    expect(await incomeTaxInputForPayment(entityScope(c.tenantId, c.entityId), 'profit_coefficient', { fiscalYear: 2026, month: 1 }))
      .toBeNull();
    const january = await paper(c);
    expect(january.blockedBy).toContain('ISR-WP-NO-COEFFICIENT');
    expect(january.settlement).toBeNull();
  });
});
