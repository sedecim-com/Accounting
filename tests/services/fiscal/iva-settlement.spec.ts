import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { settleIva, type IvaWorkpaperFigures } from '../../../src/services/fiscal/iva-workpaper.js';
import { settlementLines } from '../../../src/services/fiscal/iva-settlement.js';
import { isIvaSettlementDraft, IVA_SETTLEMENT_PRODUCER } from '../../../src/services/fiscal/iva-settlement-link.js';
import { desgloseCero } from '../../../src/services/sat/diot/index.js';
import { ROLE_MAP, rolesPara } from '../../../src/services/xml-ingestion/account-roles-seed.js';
import { parseFilingPost } from '../../../src/cli/filing-post-command.js';
import { getPolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-915 · THE MONTH'S IVA DETERMINATION, LINE BY LINE (LIVA art. 5o.-D)
//
// Each line of the paper's settlement that adds or subtracts goes to its role,
// at the cent, and the result to iva_por_pagar or iva_a_favor: the entry is
// balanced because the result is the signed sum of those lines.
// ============================================================

function figures(over: Partial<IvaWorkpaperFigures> = {}): IvaWorkpaperFigures {
  return {
    charged: desgloseCero(),
    chargedNotSubject: '0.0000',
    creditable: desgloseCero(),
    withheldByCustomers: '0.0000',
    withheldPaidInMonth: '0.0000',
    withheldToRemit: '0.0000',
    priorBalanceInFavor: '0.0000',
    proration: null,
    ...over,
  };
}

const at = (ivaAt16: string, ivaAt8 = '0.0000') => {
  const d = desgloseCero();
  d.tasa16 = { base: new Decimal(ivaAt16).times(100).dividedBy(16).toFixed(4), iva: ivaAt16 };
  d.tasa8 = { base: new Decimal(ivaAt8).times(100).dividedBy(8).toFixed(4), iva: ivaAt8 };
  return d;
};

const balanced = (lines: ReturnType<typeof settlementLines>): string =>
  lines.reduce((s, l) => s.plus(l.debit).minus(l.credit), new Decimal(0)).toFixed(2);

describe('settlementLines: the paper\'s result as an entry', () => {
  it('16,000.00 charged and 9,600.00 creditable: DR 2120 16,000.00 · CR 1130 9,600.00 · CR iva_por_pagar 6,400.00', () => {
    const s = settleIva(figures({ charged: at('16000.0000'), creditable: at('9600.0000') }), 'cada_renglon');
    expect(settlementLines(s)).toEqual([
      { role: 'iva_trasladado', debit: '16000.00', credit: '0.00' },
      { role: 'iva_acreditable', debit: '0.00', credit: '9600.00' },
      { role: 'iva_por_pagar', debit: '0.00', credit: '6400.00' },
    ]);
  });

  it('more creditable than charged leaves the difference in iva_a_favor', () => {
    const lines = settlementLines(settleIva(figures({ charged: at('3200.0000'), creditable: at('4800.0000') }), 'cada_renglon'));
    expect(lines).toEqual([
      { role: 'iva_trasladado', debit: '3200.00', credit: '0.00' },
      { role: 'iva_acreditable', debit: '0.00', credit: '4800.00' },
      { role: 'iva_a_favor', debit: '1600.00', credit: '0.00' },
    ]);
  });

  it('every rate, the IVA customers withheld and the earlier balance credited each leave their role, at the cent', () => {
    const s = settleIva(figures({
      charged: at('160.0500', '40.5000'), creditable: at('96.5000'),
      withheldByCustomers: '10.2600', withheldToRemit: '5.3333', priorBalanceInFavor: '20.0000',
    }), 'cada_renglon');
    const lines = settlementLines(s);
    expect(lines).toEqual([
      { role: 'iva_trasladado', debit: '200.55', credit: '0.00' },
      { role: 'iva_acreditable', debit: '0.00', credit: '96.50' },
      { role: 'iva_retenido_a_favor', debit: '0.00', credit: '10.26' },
      { role: 'iva_a_favor', debit: '0.00', credit: '20.00' },
      { role: 'iva_por_pagar', debit: '0.00', credit: '73.79' },
    ]);
    // The IVA the entity withheld to remit is shown only: it is paid apart, never settled here.
    expect(s.lines.find((l) => l.key === 'withheld_to_remit')?.sign).toBe(0);
    expect(balanced(lines)).toBe('0.00');
    expect(s.resultCents).toBe('73.79');
  });

  it('with a proportion only the credited share leaves 1130: the rest is the close draft\'s', () => {
    const s = settleIva(figures({
      charged: at('16000.0000'), creditable: at('10000.0000'),
      proration: {
        method: 'monthly', reference: { desde: '2026-05-01', hasta: '2026-05-31' }, taxedActs: '80000.0000',
        totalActs: '100000.0000', factor: '0.800000', paid: '10000.0000', creditable: '8000.0000',
      } as IvaWorkpaperFigures['proration'],
    }), 'cada_renglon');
    expect(settlementLines(s)).toEqual([
      { role: 'iva_trasladado', debit: '16000.00', credit: '0.00' },
      { role: 'iva_acreditable', debit: '0.00', credit: '8000.00' },
      { role: 'iva_por_pagar', debit: '0.00', credit: '8000.00' },
    ]);
  });

  it('the VAT withheld to vendors that the payment parked leaves 1137, inside the same creditable figure (MNE-001-909)', () => {
    // 1,173.34 remitted, of which 1,066.67 waits in 1137 and 106.67 was left in 1130 by a payment before migration 408.
    const s = settleIva(figures({ charged: at('1600.0000'), creditable: at('1173.3400'), withheldRemitted: '1173.3400' }), 'cada_renglon');
    const lines = settlementLines(s, '1066.6700');
    expect(lines).toEqual([
      { role: 'iva_trasladado', debit: '1600.00', credit: '0.00' },
      { role: 'iva_acreditable', debit: '0.00', credit: '106.67' },
      { role: 'iva_retenido_por_acreditar', debit: '0.00', credit: '1066.67' },
      { role: 'iva_por_pagar', debit: '0.00', credit: '426.66' },
    ]);
    expect(balanced(lines)).toBe('0.00');
  });

  it('with a proportion 1137 empties whole, and 1130 gives back what the close draft takes out of it', () => {
    // 1,000.00 paid in the month and 1,066.67 parked, credited at 0.5: the close draft takes 1,033.33 out of 1130,
    // which held 1,000.00, so the determination debits it 33.33 and all three end at zero.
    const s = settleIva(figures({
      charged: at('1600.0000'), creditable: at('2066.6700'),
      proration: {
        method: 'monthly', reference: { desde: '2026-05-01', hasta: '2026-05-31' }, taxedActs: '1000.0000',
        totalActs: '2000.0000', factor: '0.500000', paid: '2066.6700', creditable: '1033.3400',
      } as IvaWorkpaperFigures['proration'],
    }), 'cada_renglon');
    const lines = settlementLines(s, '1066.6700');
    expect(lines).toEqual([
      { role: 'iva_trasladado', debit: '1600.00', credit: '0.00' },
      { role: 'iva_acreditable', debit: '33.33', credit: '0.00' },
      { role: 'iva_retenido_por_acreditar', debit: '0.00', credit: '1066.67' },
      { role: 'iva_por_pagar', debit: '0.00', credit: '566.66' },
    ]);
    expect(balanced(lines)).toBe('0.00');
  });

  it('a month with nothing to settle gives no line', () => {
    expect(settlementLines(settleIva(figures(), 'cada_renglon'))).toEqual([]);
  });

  it('a settlement line it does not know is refused rather than posted nowhere', () => {
    const s = settleIva(figures({ charged: at('16.0000') }), 'cada_renglon');
    s.lines.push({ key: 'something_new', cents: '1.00', whole: '1', sign: -1 });
    expect(() => settlementLines(s)).toThrow(/something_new/);
  });
});

describe('the roles the determination moves are seeded on Mexican books, on accounts of their own', () => {
  it('iva_por_pagar 2122, iva_a_favor 1131 and isr_pagos_provisionales 1147', () => {
    expect([ROLE_MAP.iva_por_pagar, ROLE_MAP.iva_a_favor, ROLE_MAP.isr_pagos_provisionales]).toEqual(['2122', '1131', '1147']);
  });

  it('an entity that does not keep Mexican books does not get them', () => {
    const roles = rolesPara(false);
    expect([roles.iva_por_pagar, roles.iva_a_favor, roles.isr_pagos_provisionales]).toEqual([undefined, undefined, undefined]);
  });
});

describe('the approval knows the draft by its producer and its reference', () => {
  it('both, or it is an ordinary draft', () => {
    const payload = { reference: 'iva-settlement:2026-03' };
    expect(isIvaSettlementDraft({ ai_model: IVA_SETTLEMENT_PRODUCER, payload })).toBe(true);
    expect(isIvaSettlementDraft({ ai_model: 'claude', payload })).toBe(false);
    expect(isIvaSettlementDraft({ ai_model: IVA_SETTLEMENT_PRODUCER, payload: { reference: 'iva-settlement:2026-13' } })).toBe(false);
  });
});

describe('filing post says its flags in words before any query', () => {
  it('takes --form iva and a month', () => {
    expect(parseFilingPost({ form: 'IVA', period: '2026-03' })).toEqual({ form: 'iva', period: '2026-03' });
  });

  it.each([
    [{ form: 'isr', period: '2026-03' }, 'filing.post.form_invalid'],
    [{ form: 'iva', period: '2026-3' }, 'filing.post.period_invalid'],
  ])('%o is refused with %s', (opts, key) => {
    let caught: unknown;
    try { parseFilingPost(opts); } catch (e) { caught = e; }
    expect(JSON.stringify(caught, Object.getOwnPropertyNames(caught as object))).toContain(key);
  });
});

describe('tax_settlement_entry_date: the text names its reader and the law the corpus carries', () => {
  const s = getPolicySpec('tax_settlement_entry_date')!;
  const root = path.resolve(__dirname, '../../..');

  it('iva-settlement.ts reads it once per draft, and month_end is the default', () => {
    expect(s.impact).toMatch(/iva-settlement\.ts reads it once for each draft/);
    const reader = fs.readFileSync(path.join(root, 'src/services/fiscal/iva-settlement.ts'), 'utf8');
    expect(reader).toMatch(/TAX_SETTLEMENT_ENTRY_DATE_KEY = 'tax_settlement_entry_date'/);
    expect(reader.match(/await readTaxSettlementEntryDate\(scope, c\)/g)).toHaveLength(1);
    expect([s.defaultValue, s.options.map((o) => o.value)]).toEqual(['month_end', ['month_end', 'filing_date']]);
  });

  it('cites NIF A-1 cap. 20 and LIVA art. 5o.-D, which the registry manual quotes with its source', () => {
    expect(s.defaultRationale).toBe(t('policy.tax_settlement_entry_date.rationale', {}, 'en'));
    expect(s.defaultRationale).toMatch(/NIF A-1, cap\. 20 \(accrual\)/);
    expect(s.defaultRationale).toMatch(/LIVA art\. 5o\.-D, as the registry manual of this system carries it from the official text/);
    const manual = fs.readFileSync(path.join(root, 'src/ai/docs/nif-registro.md'), 'utf8');
    expect(manual).toContain('«El impuesto se calculará por cada mes de calendario»');
    expect(manual).toContain('https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf, «Última reforma publicada DOF 12-11-2021», leída el 2026-12-21');
    expect(fs.readFileSync(path.join(root, 'src/ai/docs/nif-marco.md'), 'utf8')).toMatch(/Devengación contable/);
  });
});
