import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { LEGAL_PARAMETER_READERS } from '../../../src/services/jurisdiction/legal-parameter-readers.js';

// ============================================================
// MNE-001-328 (#123) · THE KEYS WITH A READER, AND THE GUARD THAT KEEPS THE LIST TRUE
//
// `doctor` fails when a key with a reader has no row in force today. It can only
// know which keys have a reader from a list, and a list written by hand goes
// stale the day someone adds a reader. Three tripwires:
//   1. every key of the list is spelled in the file the list says reads it;
//   2. every file that calls the reader is a known call site, whose keys live in
//      a file the list names: a new call site turns this red until it registers;
//   3. every key a migration loads has a reader in the list.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Each file that calls `legalParameterAt`/`findLegalParameterAt`, and the files that spell the keys it reads. */
const CALL_SITES: Record<string, readonly string[]> = {
  'src/services/accruals/ptu.ts': ['src/services/accruals/ptu.ts'],
  'src/services/ap/cash-deductibility.ts': ['src/services/xml-ingestion/cfdi-decisions.ts'],
  'src/services/ap/form-1099-nec.ts': ['src/services/ap/form-1099-nec.ts'],
  'src/services/assets/asset-class-create.ts': ['src/services/assets/lisr-max-rates.ts'],
  'src/services/assets/asset-service.ts': ['src/services/assets/asset-service.ts'],
  // MNE-001-1305: the rates a sale line may state, by the keys of the two files that spell them.
  'src/services/ar/sale-line-vat.ts': ['src/services/fiscal/asset-sales.ts', 'src/services/jurisdiction/border-region.ts'],
  'src/services/fiscal/asset-sales.ts': ['src/services/fiscal/asset-sales.ts'],
  'src/services/fiscal/deduction-control.ts': ['src/services/fiscal/deduction-control.ts'],
  'src/services/fiscal/provisional-income-tax-inputs.ts': ['src/services/fiscal/provisional-income-tax-inputs.ts'],
  'src/services/jurisdiction/border-region.ts': ['src/services/jurisdiction/border-region.ts'],
  'src/services/payroll/common/paycheck-service.ts': ['src/services/payroll/mx/isr-calculator.ts'],
  'src/services/payroll/mx/annual-parameters.ts': ['src/services/payroll/mx/isr-calculator.ts'],
  'src/services/payroll/mx/employment-subsidy.ts': ['src/services/payroll/mx/employment-subsidy.ts'],
  'src/services/payroll/mx/imss-calculator.ts': ['src/services/payroll/mx/old-age-band.ts'],
  'src/services/payroll/mx/annual-isr.ts': ['src/services/payroll/mx/annual-isr.ts'],
  'src/services/payroll/mx/infonavit-calculator.ts': ['src/services/payroll/mx/infonavit-calculator.ts'],
  'src/services/payroll/mx/isn-state-rules.ts': ['src/services/payroll/mx/isn-state-rules.ts'],
  'src/services/payroll/mx/isr-calculator.ts': ['src/services/payroll/mx/isr-calculator.ts'],
  'src/services/payroll/mx/isr-exemption.ts': ['src/services/payroll/mx/isr-exemption.ts'],
  'src/services/payroll/mx/minimum-wage-benefits.ts': ['src/services/policy/pending-catalog.ts'],
  'src/services/payroll/mx/separation-isr.ts': ['src/services/payroll/mx/separation-isr.ts'],
  'src/services/payroll/mx/social-welfare-exemption.ts': ['src/services/payroll/mx/social-welfare-exemption.ts'],
  'src/services/payroll/usa/federal/fica-calculator.ts': ['src/services/payroll/usa/federal/fica-calculator.ts'],
  'src/services/payroll/usa/federal/fit-calculator.ts': ['src/services/payroll/usa/federal/fit-calculator.ts'],
  'src/services/payroll/usa/federal/futa-calculator.ts': ['src/services/payroll/usa/federal/futa-calculator.ts'],
  'src/services/payroll/usa/federal/futa-credit-reduction.ts': ['src/services/payroll/usa/federal/futa-credit-reduction.ts'],
  'src/services/payroll/usa/federal/supplemental-wages.ts': ['src/services/payroll/usa/federal/supplemental-wages.ts'],
  'src/services/payroll/usa/forms/form-941-generator.ts': ['src/services/payroll/usa/forms/form-941-generator.ts'],
  'src/services/payroll/usa/garnishments/garnishment-engine.ts': ['src/services/payroll/usa/garnishments/garnishment-engine.ts'],
  // MNE-001-1116: the figures that take a new value every year, by the keys each reader spells.
  'src/services/jurisdiction/annual-figures.ts': ['src/services/payroll/usa/state/state-figures.ts'],
  'src/services/payroll/usa/us-deposit-schedule.ts': ['src/services/payroll/usa/us-deposit-schedule.ts'],
  'src/services/policy/policy-preview.ts': ['src/services/xml-ingestion/cfdi-decisions.ts'],
  'src/services/policy/policy-service.ts': ['src/services/policy/pending-catalog.ts'],
  'src/services/xml-ingestion/cfdi-classifier.ts': [
    'src/services/xml-ingestion/cfdi-decisions.ts',
    'src/services/xml-ingestion/withholding-law.ts',
  ],
};

function tsFilesUnder(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = `${dir}/${d.name}`;
    if (d.isDirectory()) return tsFilesUnder(rel);
    return d.name.endsWith('.ts') ? [rel] : [];
  });
}

describe('LEGAL_PARAMETER_READERS', () => {
  it('MNE-001-922: only the border-region rates end by law, so doctor reads their repeal as an answer', () => {
    expect(LEGAL_PARAMETER_READERS.filter((r) => r.endsByLaw).map((r) => `${r.jurisdiction}|${r.key}`)).toEqual([
      'MX|vat.border_rate.northern',
      'MX|vat.border_rate.southern',
    ]);
  });

  it('lists each (jurisdiction, key) once', () => {
    const ids = LEGAL_PARAMETER_READERS.map((r) => `${r.jurisdiction}|${r.key}`);
    expect(new Set(ids).size).toBe(ids.length);
    // Counted by hand from the readers: 2 floors, 6 depreciation rates, 7 art. 93 figures (the PTU and Sunday
    // premium caps of migration 375 among them), the two social-welfare figures of 375, the separation cap,
    // 4 of the subsidy, 8 old-age bands, 5 withholdings, 2 of LISR 27-III/28-XX, the corporate rate, the PTU,
    // 3 of the INFONAVIT credit (the damage insurance, the minimum-wage ceiling, the UMI of a credit in «veces»), the 2 border-region rates of MNE-001-922,
    // the general VAT rate of LIVA art. 1o. (decision review #1505),
    // 33 US (the Social Security wage base, the six FICA rates of MNE-001-514, two of the 1099-NEC, three of FUTA,
    // the federal minimum wage and six of CCPA Title III: the creditor share, the multiple, four support shares;
    // the two deposit thresholds of MNE-001-979; the three Worksheet 1A amounts of the FIT, lines 1g and 1k, of MNE-001-976;
    // the two flat rates of supplemental wages and the threshold of the mandatory one, of MNE-001-977;
    // the two de minimis figures of Form 941 line 16, MNE-001-980;
    // the four of the FUTA credit reduction of MNE-001-981: the year's list and the rates of CA, NY and VI),
    // and the five of the LISR reform of DOF 13-11-2026 in the provisional ISR (#1486): two coefficient factors,
    // the share of the profit losses may reduce, the 0.9667 test and the 50 million threshold;
    // the two automobile caps of LISR art. 36 fr. II (MNE-001-916);
    // the three amortization rates of LISR art. 33 fr. I-III (MNE-001-887);
    // the 34 rates of LISR arts. 34 (21) and 35 (13) the seeded classes do not use (MNE-001-1231);
    // the 18 of the state payroll tax (#1778): five due days, five of profit sharing, one quarterly limit,
    // four indemnities due by law and three due by contract;
    // the income limit of LISR art. 97 b) (MNE-001-934);
    // and the 14 of the US state payroll (MNE-001-514 part 2): five SUTA wage bases, five new employer rates,
    // the SDI rates of CA and NY, and the flat rate and the exemption of IL.
    expect(ids.length).toBe(155);
  });

  it('every key is spelled in the file that reads it (whole, or as a quoted prefix and its last segment)', () => {
    for (const r of LEGAL_PARAMETER_READERS) {
      const text = read(r.readBy);
      const cut = r.key.lastIndexOf('.');
      const whole = text.includes(`'${r.key}'`);
      const split = text.includes(`'${r.key.slice(0, cut + 1)}'`) && text.includes(`'${r.key.slice(cut + 1)}'`);
      expect(whole || split, `${r.key} is not spelled in ${r.readBy}`).toBe(true);
    }
  });

  it('every file that calls the reader is a known call site whose keys the list names', () => {
    const callers = tsFilesUnder('src')
      .filter((f) => !f.startsWith('src/plan/') && f !== 'src/services/jurisdiction/legal-parameters.ts')
      .filter((f) => /\b(legalParameterAt|findLegalParameters?At)\(/.test(read(f)))
      .sort();
    expect(callers, 'a new reader of legal_parameters: add its keys to LEGAL_PARAMETER_READERS and its file here').toEqual(
      Object.keys(CALL_SITES).sort()
    );
    const named = new Set(LEGAL_PARAMETER_READERS.map((r) => r.readBy));
    for (const [site, files] of Object.entries(CALL_SITES)) {
      for (const f of files) expect(named.has(f), `${site} reads keys spelled in ${f}, which the list never names`).toBe(true);
    }
  });

  /** The first `effective_from` each key has in the migrations. */
  function firstRows(): Map<string, string> {
    const dir = 'src/database/migrations';
    const first = new Map<string, string>();
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.sql'))) {
      const sql = read(`${dir}/${f}`);
      if (!/INSERT INTO legal_parameters/i.test(sql)) continue;
      for (const m of sql.matchAll(/\('(MX|US)',\s*'([A-Za-z0-9_.]+)',\s*'(\d{4}-\d{2}-\d{2})'/g)) {
        const id = `${m[1]}|${m[2]}`;
        if (!first.has(id) || m[3] < (first.get(id) as string)) first.set(id, m[3]);
      }
    }
    return first;
  }

  it('#1486 · a readFrom is never before the first row of its key, so doctor finds a figure the day it starts asking', () => {
    const first = firstRows();
    const dated = LEGAL_PARAMETER_READERS.filter((r) => r.readFrom !== undefined);
    expect(dated.map((r) => r.key).sort()).toEqual(
      ['income_tax.deduction_control.income_threshold', 'income_tax.provisional_2027.deduction_test_share']);
    for (const r of dated) {
      const from = first.get(`${r.jurisdiction}|${r.key}`);
      expect(from, `${r.key} has no row in a migration`).toBeDefined();
      expect(r.readFrom! >= from!, `${r.key} is read from ${r.readFrom}, before its first row (${from})`).toBe(true);
    }
  });

  it('#1486 · a key whose first row is still in the future carries a readFrom, or doctor fails today', () => {
    const today = new Date().toISOString().slice(0, 10);
    const first = firstRows();
    const future = LEGAL_PARAMETER_READERS
      .filter((r) => (first.get(`${r.jurisdiction}|${r.key}`) ?? '') > today && r.readFrom === undefined)
      .map((r) => r.key);
    expect(future).toEqual([]);
  });

  it('every key a migration loads has a reader in the list, except the two minimum wages the payroll reads elsewhere', () => {
    const dir = 'src/database/migrations';
    const loaded = new Set<string>();
    for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.sql'))) {
      const sql = read(`${dir}/${f}`);
      if (!/INSERT INTO legal_parameters/i.test(sql)) continue;
      for (const m of sql.matchAll(/\('(MX|US)',\s*'([A-Za-z0-9_.]+)',\s*'\d{4}-\d{2}-\d{2}'/g)) loaded.add(`${m[1]}|${m[2]}`);
    }
    expect(loaded.size).toBeGreaterThan(25);
    const listed = new Set(LEGAL_PARAMETER_READERS.map((r) => `${r.jurisdiction}|${r.key}`));
    // MNE-001-637 · Two keys are loaded without a reader, as #953 asks: the payroll reads the minimum
    // wages from `tax_parameters`, and the legal book keeps them with their source. Listing them would make
    // `doctor` fail for a figure nothing reads. tests/integration/mne-001-637-january-2027-payroll.int.spec.ts
    // holds both tables to the same figures. The day one gains a reader, list it and take it out of here.
    expect([...loaded].filter((k) => !listed.has(k)).sort()).toEqual([
      'MX|minimum_wage.daily_border_zone',
      'MX|minimum_wage.daily_general',
    ]);
  });
});
