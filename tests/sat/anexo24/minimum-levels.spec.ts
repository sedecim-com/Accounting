import { describe, it, expect } from 'vitest';
import {
  isStatementHeading,
  minimumFiledCodes,
  minimumFilingAccounts,
  type ChartNode,
} from '../../../src/services/sat/anexo24/minimum-levels.js';
import { BASE_CHART_MX } from '../../../src/services/accounting/chart-seed.js';
import { getPolicySpec } from '../../../src/services/policy/pending-catalog.js';
import { currentOption } from '../../../src/services/policy/policy-service.js';

// ============================================================
// #1514 · The legal minimum of the Anexo 24 files: each cuenta de mayor with
// its first-level subaccounts (RMF 2026 rule 2.8.1.5 fr. I and II), found
// branch by branch, never by depth.
// ============================================================

/** The seeded Mexican chart, mapped, plus a third level under 1111 and 1121. */
function seededChart(): ChartNode[] {
  const chart: ChartNode[] = BASE_CHART_MX.map((c) => ({
    code: c.code,
    parent_code: c.parent ?? null,
    is_header: c.header ?? false,
    codigo_agrupador_sat: '102.01',
  }));
  chart.push(
    { code: '111101', parent_code: '1111', is_header: false, codigo_agrupador_sat: '102.01' },
    { code: '1121', parent_code: '1120', is_header: false, codigo_agrupador_sat: '105.01' },
    { code: '112101', parent_code: '1121', is_header: false, codigo_agrupador_sat: '105.01' }
  );
  return chart;
}

describe('minimumFilingAccounts on the seeded chart', () => {
  const filedUnder = minimumFilingAccounts(seededChart());

  it('the cuentas de mayor 1110 and 1120 and their first subaccounts are filed as themselves', () => {
    for (const code of ['1110', '1111', '1112', '1120', '1121']) expect(filedUnder.get(code)).toBe(code);
  });

  it('the third level rolls up into the first-level subaccount above it', () => {
    expect(filedUnder.get('111101')).toBe('1111');
    expect(filedUnder.get('112101')).toBe('1121');
  });

  it('the rubro headers stay, so SubCtaDe resolves; a cuenta de mayor at depth 2 is one too', () => {
    for (const code of ['1000', '1100', '4000', '4100', '6000', '6100', '6110']) expect(filedUnder.get(code)).toBe(code);
  });

  it('the whole seeded chart is at or above the floor: only the two added third levels are left out', () => {
    const filed = minimumFiledCodes(seededChart());
    expect(seededChart().filter((n) => !filed.has(n.code)).map((n) => n.code)).toEqual(['111101', '112101']);
  });
});

describe('a chart with no header, as an import leaves it', () => {
  const chart: ChartNode[] = [
    { code: '100', parent_code: null, is_header: false, codigo_agrupador_sat: '100' },
    { code: '100-01', parent_code: '100', is_header: false, codigo_agrupador_sat: '100.01' },
    { code: '101', parent_code: '100-01', is_header: false, codigo_agrupador_sat: '102' },
    { code: '101-01', parent_code: '101', is_header: false, codigo_agrupador_sat: '102.01' },
    { code: '101-01-01', parent_code: '101-01', is_header: false, codigo_agrupador_sat: '102.01' },
  ];

  it('the SAT rubro concepts (100, 100.01) mark the rubros, so 101 is the cuenta de mayor', () => {
    const filedUnder = minimumFilingAccounts(chart);
    expect(filedUnder.get('101-01')).toBe('101-01');
    expect(filedUnder.get('101-01-01')).toBe('101-01');
  });

  it('an account with no grouping code is read as a rubro: the floor moves down, never up', () => {
    const unmapped = chart.map((n) => (n.code === '101' ? { ...n, codigo_agrupador_sat: null } : n));
    expect(isStatementHeading(unmapped[2])).toBe(true);
    expect(minimumFilingAccounts(unmapped).get('101-01-01')).toBe('101-01-01');
  });

  it('a hand-edited parent cycle ends instead of looping', () => {
    const cycle: ChartNode[] = [
      { code: 'A', parent_code: 'B', is_header: false, codigo_agrupador_sat: '102' },
      { code: 'B', parent_code: 'A', is_header: false, codigo_agrupador_sat: '102' },
    ];
    expect(minimumFilingAccounts(cycle).size).toBe(2);
  });
});

describe('the panel key', () => {
  const spec = getPolicySpec('anexo24_niveles_a_presentar');

  it('offers the legal minimum in place of hasta_nivel_2, and keeps the full hierarchy as the default', () => {
    expect(spec?.options.map((o) => o.value)).toEqual([
      'jerarquia_completa',
      'hasta_subcuenta_primer_nivel',
      'las_que_se_mueven',
    ]);
    expect(spec?.defaultValue).toBe('jerarquia_completa');
    expect(spec?.defaultRationale).toMatch(/2\.8\.1\.5 fr\. I/);
    expect(spec?.defaultRationale).toMatch(/q\. 10/);
  });

  it('a stored hasta_nivel_2 reads as hasta_subcuenta_primer_nivel; the current options as themselves', () => {
    expect(currentOption(spec, 'hasta_nivel_2')).toBe('hasta_subcuenta_primer_nivel');
    expect(currentOption(spec, 'las_que_se_mueven')).toBe('las_que_se_mueven');
    expect(currentOption(undefined, 'hasta_nivel_2')).toBe('hasta_nivel_2');
  });
});
