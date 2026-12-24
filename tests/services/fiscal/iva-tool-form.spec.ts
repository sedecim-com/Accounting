import { describe, it, expect } from 'vitest';
import { desgloseCero } from '../../../src/services/sat/diot/index.js';
import { settleIva, type IvaWorkpaperFigures } from '../../../src/services/fiscal/iva-workpaper.js';
import {
  capturesValues,
  rateOfBox,
  toolCaptureOf,
  toolCheckFindings,
  toolChecks,
  toolFormFindings,
} from '../../../src/services/fiscal/iva-tool-form.js';
import { POLICY_CATALOG } from '../../../src/services/policy/pending-catalog.js';
import { EN } from '../../../src/i18n/en.js';
import { ES } from '../../../src/i18n/es.js';
import type { KeyedText } from '../../../src/utils/errors.js';

/**
 * MNE-001-631 (#1405; #308, comment 6942738922, section 1). From January 2024
 * the SAT's «IVA personas morales» tool captures the value of the acts (FAQ of
 * March 2024, Q2, Q7, Q9): the bases are what is captured, the IVA by rate
 * stays the ledger's, and each taxed rate gains a check line.
 */

function month(): IvaWorkpaperFigures {
  const charged = desgloseCero();
  // 1 003.20 → 1 003 whole; 1 003 × 16 % = 160.48 → 160, and the ledger's 160.51 → 161.
  charged.tasa16 = { base: '1003.2000', iva: '160.5100' };
  charged.tasa8 = { base: '500.0000', iva: '40.0000' };
  charged.otras = [{ etiqueta: '11.00', base: '100.0000', iva: '11.0000' }, { etiqueta: 'cuota', base: '50.0000', iva: '3.0000' }];
  const creditable = desgloseCero();
  // 600.60 → 601 whole; 601 × 16 % = 96.16 → 96, and the ledger's 95.40 → 95.
  creditable.tasa16 = { base: '600.6000', iva: '95.4000' };
  return {
    charged, chargedNotSubject: '0.0000', creditable,
    withheldByCustomers: '0.0000', withheldPaidInMonth: '0.0000', withheldToRemit: '0.0000', priorBalanceInFavor: '0.0000', proration: null,
  };
}

describe('the period decides the form', () => {
  it('from January 2024 the tool captures the value of the acts (FAQ Q2); 2023 still goes through Otras obligaciones', () => {
    expect(capturesValues(2024)).toBe(true);
    expect(capturesValues(2026)).toBe(true);
    expect(capturesValues(2023)).toBe(false);
  });
});

describe('the capture lines', () => {
  it.each([
    ['charged.tasa16.base', 'value'],
    ['creditable.tasa8.base', 'value'],
    ['charged.no_objeto.base', 'value'],
    ['charged.otras:11.00.base', 'value'],
    ['withheld_by_customers', 'value'],
    ['prior_balance_in_favor', 'value'],
    ['creditable.prorated', 'proportion'],
    ['charged.tasa16.iva', null],
    ['creditable.tasa16.iva', null],
    ['withheld_to_remit', null],
    ['charged.tasa16.check', null],
  ])('%s → %s', (key, capture) => {
    expect(toolCaptureOf(key)).toBe(capture);
  });
});

describe('the check line per taxed rate', () => {
  it('rates come from the box; exempt, not subject and a quota have none', () => {
    expect(rateOfBox('tasa16')?.toFixed(2)).toBe('0.16');
    expect(rateOfBox('tasa8')?.toFixed(2)).toBe('0.08');
    expect(rateOfBox('tasa0')?.toFixed(2)).toBe('0.00');
    expect(rateOfBox('otras:11.00')?.toFixed(2)).toBe('0.11');
    expect(rateOfBox('exento')).toBeNull();
    expect(rateOfBox('notSubject')).toBeNull();
    expect(rateOfBox('otras:cuota')).toBeNull();
  });

  it('the base in whole pesos times the rate, adjusted 1–50 down and 51–99 up, against the ledger in whole pesos', () => {
    const checks = toolChecks(settleIva(month(), 'cada_renglon').lines);
    expect(checks.map((c) => c.key)).toEqual([
      'charged.tasa16.check', 'charged.tasa8.check', 'charged.tasa0.check', 'charged.otras:11.00.check',
      'creditable.tasa16.check', 'creditable.tasa8.check', 'creditable.tasa0.check',
    ]);
    const c16 = checks[0];
    expect(c16).toEqual({
      key: 'charged.tasa16.check', side: 'charged', against: 'charged.tasa16.iva', rate: '16.00',
      baseWhole: '1003', cents: '160.48', whole: '160', ledgerWhole: '161', difference: '-1',
    });
    expect(checks.find((c) => c.key === 'charged.tasa8.check')).toMatchObject({ whole: '40', difference: '0' });
    expect(checks.find((c) => c.key === 'charged.otras:11.00.check')).toMatchObject({ whole: '11', difference: '0' });
    expect(checks.find((c) => c.key === 'creditable.tasa16.check')).toMatchObject({
      baseWhole: '601', cents: '96.16', whole: '96', ledgerWhole: '95', difference: '1',
    });
  });

  it('the rounding of the check is the 1–50 / 51–99 rule: 0.50 goes down', () => {
    const f = month();
    f.charged.tasa16 = { base: '3.1250', iva: '0.5000' }; // 3 × 16 % = 0.48 → 0; 0.50 → 0
    f.charged.tasa8 = { base: '6.3750', iva: '0.5100' }; // 6 × 8 % = 0.48 → 0; 0.51 → 1
    const checks = toolChecks(settleIva(f, 'cada_renglon').lines);
    expect(checks.find((c) => c.key === 'charged.tasa16.check')).toMatchObject({ whole: '0', ledgerWhole: '0', difference: '0' });
    expect(checks.find((c) => c.key === 'charged.tasa8.check')).toMatchObject({ whole: '0', ledgerWhole: '1', difference: '-1' });
  });

  it('a difference is a warning with its direction; less tax asks for review, more tax does not', () => {
    const findings = toolCheckFindings(toolChecks(settleIva(month(), 'cada_renglon').lines));
    expect(findings.map((h) => [h.codigo, h.severidad])).toEqual([
      ['IVA-WP-TOOL-CHECK-LESS-TAX', 'aviso'], // charged check below the ledger
      ['IVA-WP-TOOL-CHECK-LESS-TAX', 'aviso'], // creditable check above it
    ]);
    expect(findings[0].mensaje).toEqual({
      key: 'filing.workpaper.iva.finding_tool_check_less_tax',
      params: {
        line: 'charged.tasa16.check', against: 'charged.tasa16.iva', base: '1003', rate: '16.00',
        check: '160', ledger: '161', difference: '1', direction: 'below',
      },
    });
    expect(findings[1].mensaje).toMatchObject({ params: { line: 'creditable.tasa16.check', direction: 'above' } });

    const f = month();
    f.charged.tasa16 = { base: '1003.8000', iva: '160.4900' }; // 1 004 × 16 % = 160.64 → 161; 160.49 → 160
    f.creditable.tasa16 = { base: '600.0000', iva: '97.0000' }; // 600 × 16 % = 96; 97
    const more = toolCheckFindings(toolChecks(settleIva(f, 'cada_renglon').lines));
    expect(more.map((h) => h.codigo)).toEqual(['IVA-WP-TOOL-CHECK-MORE-TAX', 'IVA-WP-TOOL-CHECK-MORE-TAX']);
    expect(more.map((h) => (h.mensaje as KeyedText).params?.direction)).toEqual(['above', 'below']);
  });

  it('the texts name the review and the norm only when the tool would determine less tax', () => {
    const en = EN as Record<string, string>;
    const es = ES as Record<string, string>;
    expect(en['filing.workpaper.iva.finding_tool_check_less_tax']).toMatch(/review it before declaring.*LIVA art\. 1.*art\. 4/);
    expect(es['filing.workpaper.iva.finding_tool_check_less_tax']).toMatch(/revísalo antes de declarar.*LIVA art\. 1o\..*art\. 4o\./);
    expect(en['filing.workpaper.iva.finding_tool_check_more_tax']).not.toMatch(/review/);
    expect(es['filing.workpaper.iva.finding_tool_check_more_tax']).not.toMatch(/revísalo/);
  });

  it('the check lines never enter the settlement: its result is the same with or without them', () => {
    const s = settleIva(month(), 'cada_renglon');
    toolChecks(s.lines);
    expect(s.lines.some((l) => l.key.endsWith('.check'))).toBe(false);
    // 161 + 40 + 11 + 3 − 95 = 120 in pesos; 160.51 + 40 + 11 + 3 − 95.40 = 119.11 in cents.
    expect([s.resultCents, s.resultWhole]).toEqual(['119.11', '120']);
  });
});

describe('the form of the period', () => {
  it('a withholding above the IVA charged blocks from 2024 (FAQ Q13); equal to it does not', () => {
    expect(toolFormFindings(2026, '160.0100', '160.0000')).toEqual([{
      codigo: 'IVA-WP-TOOL-WITHHELD-ABOVE-CHARGED',
      severidad: 'bloqueante',
      mensaje: { key: 'filing.workpaper.iva.finding_tool_withheld_above_charged', params: { withheld: '160.01', charged: '160.00' } },
    }]);
    expect(toolFormFindings(2026, '160.0000', '160.0000')).toEqual([]);
    expect(toolFormFindings(2024, '0.0000', '0.0000')).toEqual([]);
  });

  it('a period before 2024 says its form was not verified, and nothing else', () => {
    expect(toolFormFindings(2023, '500.0000', '0.0000')).toEqual([{
      codigo: 'IVA-WP-TOOL-FORM-UNVERIFIED',
      severidad: 'aviso',
      mensaje: { key: 'filing.workpaper.iva.finding_tool_form_unverified', params: { year: '2023' } },
    }]);
  });
});

describe('the texts of declaracion_redondeo_a_pesos, as the answer of 17 Nov on #308 rewrote them', () => {
  const spec = POLICY_CATALOG.find((p) => p.key === 'declaracion_redondeo_a_pesos')!;
  const en = EN as Record<string, string>;
  const es = ES as Record<string, string>;

  it('the key keeps its two options and its default', () => {
    expect(spec.options.map((o) => o.value)).toEqual(['cada_renglon', 'solo_el_pago']);
    expect(spec.defaultValue).toBe('cada_renglon');
  });

  it('no longer says the law asks it of each amount, nor that the lines are what is captured', () => {
    for (const text of [spec.question, spec.defaultRationale, spec.whyAsking, spec.options[0].label]) {
      expect(text).not.toMatch(/as the law asks|every line you capture|each captured figure|keeps every captured/i);
    }
    expect(spec.question).toMatch(/each line/);
    expect(spec.options[0].label).toMatch(/^Each line/);
  });

  it('says what the FAQ shows, what the check line does, and what stays unverified, in both languages', () => {
    expect(spec.defaultRationale).toMatch(/fractions of a peso.*adjusts only the amount paid/);
    expect(spec.defaultRationale).toMatch(/questions 7 and 9.*question 11.*neither option reproduces its figure.*check line/);
    expect(spec.defaultRationale).toMatch(/Unverified: whether its fields take whole pesos, and how it rounds the tax/);
    expect(spec.whyAsking).toMatch(/adjusts only the amount paid/);
    expect(en['policy.filing_rounding_to_pesos.rationale']).toBe(spec.defaultRationale);
    expect(es['policy.filing_rounding_to_pesos.rationale']).toMatch(/fracciones del peso.*renglón de comprobación.*Sin verificar/);
    expect(es['policy.filing_rounding_to_pesos.question']).toMatch(/cada renglón o sólo el importe/);
  });
});
