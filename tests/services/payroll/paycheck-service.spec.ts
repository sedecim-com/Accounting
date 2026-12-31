import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type { ITaxCalculator, TaxOutput } from '../../../src/services/payroll/tax-engine/tax-engine.interface.js';

// ============================================================
// EL DESGLOSE QUE SE CALCULABA Y SE TIRABA, Y EL SUBSIDIO QUE NO LLEGABA
//
// Estas pruebas miran lo que el servicio ESCRIBE, no lo que devuelve: el
// defecto que corrigen consistía precisamente en calcular bien y no persistir
// nada. Por eso el cliente de la transacción es un espía y las aserciones
// caen sobre los INSERT.
//
// Las calculadoras se sustituyen por dobles con importes fijos a propósito:
// lo que se prueba aquí es el reparto y el apunte, no las tarifas —ésas
// tienen sus propias pruebas y su propia tabla—.
// ============================================================

const clienteEspia = { query: vi.fn() };

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(clienteEspia)),
}));

vi.mock('../../../src/services/payroll/tax-engine/ytd-service.js', () => ({
  getEmployeeYtd: vi.fn(async () => ({
    gross_wages: 0, ss_taxable_wages: 0, medicare_taxable_wages: 0, futa_taxable_wages: 0,
  })),
  getEmployeeSutaYtd: vi.fn(async () => 0),
}));

const calculadoras = new Map<string, ITaxCalculator>();
vi.mock('../../../src/services/payroll/tax-engine/tax-registry.js', () => ({
  taxRegistry: {
    get: (j: string, t: string) => calculadoras.get(`${j}:${t}`) ?? null,
    getRequired: (j: string, t: string) => {
      const c = calculadoras.get(`${j}:${t}`);
      if (!c) throw new Error(`sin calculadora de prueba para ${j}:${t}`);
      return c;
    },
  },
}));

// The service registers the real calculators on import (#586); here the
// doubles above stand in for them, so that registration is switched off.
vi.mock('../../../src/services/payroll/tax-engine/register-all.js', () => ({}));

vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));

// The law of the excess over the ISR (#600) is a dated row the paycheck reads
// on its payment date. Here the reader answers with the share each test sets:
// 0 is the rule in force on this spec's payment date, 1 the one before May 2024.
let paidShare: 0 | 1 = 0;
vi.mock('../../../src/services/payroll/mx/employment-subsidy.js', async (original) => ({
  ...(await original<typeof import('../../../src/services/payroll/mx/employment-subsidy.js')>()),
  readEmploymentSubsidyExcessRule: vi.fn(async (payDate: string) => ({
    paidShare,
    effectiveFrom: paidShare === 1 ? '2014-01-01' : '2024-05-01',
    sourceUrl: `https://example.invalid/rule-read-on-${payDate}`,
    sourceNote: 'Synthetic decree: its text',
  })),
}));

import { calculatePaycheck, ficaAndFutaWages } from '../../../src/services/payroll/common/paycheck-service.js';
import { query, withTransaction } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;

/** Doble de calculadora: devuelve siempre el mismo importe. */
function doble(jurisdiction: string, taxType: string, salida: Partial<TaxOutput>): void {
  calculadoras.set(`${jurisdiction}:${taxType}`, {
    jurisdiction,
    taxType,
    calculate: async (input): Promise<TaxOutput> => ({
      jurisdiction,
      tax_type: taxType,
      tax_amount: 0,
      taxable_wages_used: input.taxable_wages,
      ...salida,
    }),
  });
}

/** Los renglones que el servicio mandó a `paycheck_taxes`, por tax_type. */
interface RenglonEscrito {
  tax_type: string;
  jurisdiction: string;
  lado: string;
  taxable_wages: string;
  rate: string | null;
  tax_amount: string;
  is_credit: boolean;
  notas: string | null;
}

function renglonesEscritos(): RenglonEscrito[] {
  return clienteEspia.query.mock.calls
    .filter((c) => /INSERT INTO paycheck_taxes/.test(String(c[0])))
    .map((c) => {
      const p = c[1] as [
        string, string, string, string, string, string | null, string, boolean, string | null,
      ];
      return {
        tax_type: p[1], jurisdiction: p[2], lado: p[3],
        taxable_wages: p[4], rate: p[5], tax_amount: p[6], is_credit: p[7], notas: p[8],
      };
    });
}

function insercionDelRecibo(): { sql: string; params: unknown[] } {
  const c = clienteEspia.query.mock.calls.find((x) => /INSERT INTO paychecks/.test(String(x[0])));
  if (!c) throw new Error('el recibo no se insertó');
  return { sql: String(c[0]), params: c[1] as unknown[] };
}

const EMPLEADO_MX = {
  id: 'emp-1', hire_date: '2024-01-01', country_code: 'MX', sbc: '500', tipo_regimen_sat: '02', riesgo_puesto: '01',
  infonavit_credit_type: 'factor', infonavit_credit_value: '0.2',
  w4_data: {}, work_state: null, residence_state: null, work_city: null, maintenance_orders: [],
};

const PERIODO = {
  period_start: '2026-01-01', period_end: '2026-01-15', pay_date: '2026-01-15',
  tax_year: 2026, frequency: 'quincenal', entity_id: 'ent-1',
};

const REGISTRATION_PREMIUM = {
  tax_id: 'EKU9003173C9', registration: 'A1234567895', seq: '1', kind: 'annual_determination', risk_class: null,
  premium_percent: '1.50000', effective_from: '2025-03-01', effective_to: '2026-02-28', source: 'synthetic',
};

function prepararLecturas(empleado: Record<string, unknown> = EMPLEADO_MX): void {
  mockQuery.mockImplementation(async (sql: string) => {
    // MNE-001-578: the entity's minimum-wage zone, for the old-age band.
    if (/minimum_wage_zone/.test(sql)) return { rows: [{ entity_zone: 'northern_border', entity_declared: true, employee_zone: null }] };
    // MNE-001-927: the work-risk premium of the registration, one window over the period.
    if (/imss_risk_premiums/.test(sql)) return { rows: [REGISTRATION_PREMIUM] };
    if (/FROM employees/.test(sql)) return { rows: [empleado] };
    if (/FROM pay_periods/.test(sql)) return { rows: [PERIODO] };
    // La tercera llave de la frontera: la corrida también se acota por
    // inquilino antes de escribir nada. Ver la prueba de más abajo.
    // Desde TEN-12 la corrida trae su periodo y la entidad a la que llega
    // por camino: de ella cuelgan las otras dos llaves.
    if (/FROM pay_runs/.test(sql)) return { rows: [{ id: 'run-1', pay_period_id: 'per-1', entity_id: 'ent-1', run_type: 'regular' }] };
    // No other run of the period has paid this employee (#430).
    if (/FROM paychecks/.test(sql)) return { rows: [{ paychecks: 0, taxable: '0', subsidy: '0' }] };
    // MNE-001-1008: with no annual_salary the paycheck reads the minimum wages of the pay
    // date to say whether art. 96 went unmeasured. No row in force: it says nothing.
    if (/FROM tax_parameters/.test(sql)) return { rows: [] };
    throw new Error(`consulta inesperada en la prueba: ${sql.slice(0, 60)}`);
  });
}

const ENTRADA = {
  tenant_id: 'tenant-1',
  pay_run_id: 'run-1',
  employee_id: 'emp-1',
  earnings: [{ earning_type: 'salary', amount: 3000 }],
};

/**
 * The two payroll policies the Mexican paycheck reads: where the cash
 * subsidy is booked, and how the subsidy is rounded (#298) — the latter is
 * read on every paycheck, since the engine refuses to compute without it.
 */
function policies(treatment: string, decided: boolean): void {
  mockGetPolicy.mockImplementation(async (_ctx: unknown, key: string) =>
    key === 'subsidio_al_empleo_redondeo'
      ? { key, value: 'producto_al_centavo', defined: false, question: 'q', rationale: null }
      : key === 'employment_subsidy_separate_run'
        ? { key, value: 'recompute_on_combined_income', defined: false, question: 'q', rationale: null }
        : key === 'imss_old_age_band_edge'
          ? { key, value: 'truncated_to_hundredths', defined: true, question: 'q', rationale: null }
        : key === 'imss_old_age_minimum_wage_area'
          ? { key, value: 'employer_registration_area', defined: false, question: 'q', rationale: null }
        : key === 'imss_quota_rounding'
          ? { key, value: 'per_branch_to_the_cent', defined: true, question: 'q', rationale: null }
        : key === 'separate_payment_isr'
          ? { key, value: 'period_accumulated_base', defined: false, question: 'q', rationale: null }
        : { key, value: treatment, defined: decided, question: 'q', rationale: null }
  );
}

beforeEach(() => {
  clienteEspia.query.mockReset();
  clienteEspia.query.mockResolvedValue({ rows: [], rowCount: 1 });
  mockQuery.mockReset();
  mockGetPolicy.mockReset();
  calculadoras.clear();
  paidShare = 0;
  // Importes fijos: ISR menor que el subsidio, que es el caso que el
  // Math.max se tragaba.
  doble('MX', 'isr', { tax_amount: 158.57, rate_applied: 0.064, notes: 'Art. 96 LISR quincenal' });
  doble('MX', 'subsidio_empleo', { tax_amount: 406.62, is_credit: true, notes: 'Subsidio al empleo' });
  doble('MX', 'imss_employee', { tax_amount: 75.5, taxable_wages_used: 7500, notes: 'SBC 500 × 15' });
  doble('MX', 'imss_employer', { tax_amount: 300, taxable_wages_used: 7500 });
  doble('MX', 'infonavit_employer', { tax_amount: 150, rate_applied: 0.05, taxable_wages_used: 7500 });
  doble('MX', 'infonavit_credit', { tax_amount: 60, notes: 'Crédito INFONAVIT tipo factor' });
  policies('cuenta_por_cobrar_fisco', false);
  prepararLecturas();
});

describe('el recibo escribe el desglose que antes tiraba', () => {
  it('deja un renglón de paycheck_taxes por cada componente calculado', async () => {
    await calculatePaycheck(ENTRADA);
    const porTipo = Object.fromEntries(renglonesEscritos().map((r) => [r.tax_type, r]));
    expect(Object.keys(porTipo).sort()).toEqual(['imss', 'infonavit', 'infonavit_credit', 'isr', 'subsidio_empleo']);
    // Under the rule before May 2024 the cash handed over has its own row.
    clienteEspia.query.mockClear();
    paidShare = 1;
    await calculatePaycheck(ENTRADA);
    expect(renglonesEscritos().map((r) => r.tax_type)).toContain('subsidio_entregado_efectivo');
  });

  it('apunta la base gravable y la tasa de cada componente, no sólo el importe', async () => {
    await calculatePaycheck(ENTRADA);
    const isr = renglonesEscritos().find((r) => r.tax_type === 'isr')!;
    expect(isr.taxable_wages).toBe('3000.0000');
    expect(isr.rate).toBe('0.064000');
    expect(isr.tax_amount).toBe('158.5700');
    expect(isr.jurisdiction).toBe('MX');
    expect(isr.lado).toBe('EE');

    // El IMSS se calcula sobre el SBC del periodo, no sobre el sueldo: la
    // base que se apunta es la que la calculadora USÓ.
    const imssPatronal = renglonesEscritos().find((r) => r.tax_type === 'imss' && r.lado === 'ER')!;
    expect(imssPatronal.taxable_wages).toBe('7500.0000');
    expect(imssPatronal.tax_amount).toBe('300.0000');
  });

  it('separa lo del trabajador de lo del patrón en la misma clave de impuesto', async () => {
    await calculatePaycheck(ENTRADA);
    const imss = renglonesEscritos().filter((r) => r.tax_type === 'imss');
    expect(imss.map((r) => r.lado).sort()).toEqual(['EE', 'ER']);
  });

  it('no repite la llave que el UNIQUE de la 067 protege', async () => {
    await calculatePaycheck(ENTRADA);
    const llaves = renglonesEscritos().map((r) => `${r.tax_type}|${r.jurisdiction}|${r.lado}`);
    expect(new Set(llaves).size).toBe(llaves.length);
  });

  it('inserta sin ON CONFLICT: un duplicado tiene que ser un error ruidoso', async () => {
    await calculatePaycheck(ENTRADA);
    const sql = clienteEspia.query.mock.calls
      .map((c) => String(c[0]))
      .filter((s) => /INSERT INTO paycheck_taxes/.test(s));
    expect(sql.length).toBeGreaterThan(0);
    for (const s of sql) expect(s).not.toMatch(/ON CONFLICT/i);
  });

  it('escribe el desglose en la MISMA transacción que el recibo', async () => {
    await calculatePaycheck(ENTRADA);
    // Todo pasa por el cliente de la transacción; ninguna de las escrituras
    // sale por `query`, que es la conexión suelta del pool.
    for (const c of mockQuery.mock.calls) {
      expect(String(c[0])).not.toMatch(/INSERT INTO/i);
    }
    expect(renglonesEscritos().length).toBeGreaterThan(0);
  });
});

describe('la base del IMSS es el SBC, no la del ISR (#296)', () => {
  it('persiste en taxable_wages_imss la base que usó la calculadora patronal', async () => {
    // An ISR-exempt earning separates the two bases: ISR 3000, SBC 500 × 15.
    await calculatePaycheck({
      ...ENTRADA,
      earnings: [...ENTRADA.earnings, { earning_type: 'other', amount: 800, is_taxable_isr: false }],
    });
    const { sql, params } = insercionDelRecibo();
    const columns = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((x) => x.trim());
    expect(params[columns.indexOf('taxable_wages_isr')]).toBe(3000);
    expect(params[columns.indexOf('taxable_wages_imss')]).toBe(7500);
  });
});

describe('the aguinaldo is taxed only above 30 UMA (#297)', () => {
  /** The period paid in February 2026 and the law it reads: 30 UMA of 117.31. */
  function februaryBonusReads(): void {
    const answer = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      if (/FROM pay_periods pp JOIN pay_schedules/.test(sql)) {
        return { rows: [{ ...PERIODO, period_start: '2026-02-01', period_end: '2026-02-15', pay_date: '2026-02-15' }] };
      }
      if (/FROM legal_parameters/.test(sql)) {
        return { rows: [{ jurisdiction: 'MX', key: params[1], value: '30.0000', unit: 'UMA',
          effectiveFrom: '2016-01-28', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf', sourceNote: null }] };
      }
      if (/FROM tax_parameters/.test(sql)) return { rows: [{ params: { uma_daily: 117.31 } }] };
      if (/FROM paycheck_earnings/.test(sql)) return { rows: [{ used: '0' }] };
      return answer(sql, params);
    });
  }

  it('ACCEPTANCE: 10 000.00 paid in February 2026 reaches the ISR engine as 6 480.70', async () => {
    februaryBonusReads();
    const seen: number[] = [];
    const isr = calculadoras.get('MX:isr')!;
    calculadoras.set('MX:isr', { ...isr, calculate: async (i) => { seen.push(i.taxable_wages); return isr.calculate(i); } });

    await calculatePaycheck({ ...ENTRADA, earnings: [{ earning_type: 'aguinaldo', amount: 10000 }] });

    expect(seen).toEqual([6480.7]);
    const { sql, params } = insercionDelRecibo();
    const columns = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((x) => x.trim());
    expect(params[columns.indexOf('taxable_wages_isr')]).toBe(6480.7);
  });

  it('writes the exempt and the taxable part on the earning row', async () => {
    februaryBonusReads();
    await calculatePaycheck({ ...ENTRADA, earnings: [{ earning_type: 'aguinaldo', amount: 10000 }] });
    const c = clienteEspia.query.mock.calls.find((x) => /INSERT INTO paycheck_earnings/.test(String(x[0])))!;
    const columns = String(c[0]).slice(String(c[0]).indexOf('(') + 1, String(c[0]).indexOf(')')).split(',').map((x) => x.trim());
    const params = c[1] as unknown[];
    expect(params[columns.indexOf('isr_exempt_amount')]).toBe('3519.3');
    expect(params[columns.indexOf('isr_taxable_amount')]).toBe('6480.7');
  });
});

describe('the subsidy in excess of the ISR, when the law of the payment date hands over nothing', () => {
  it('withholds no ISR, pays no cash and does not raise net pay', async () => {
    const r = await calculatePaycheck(ENTRADA);
    expect(r.subsidio_entregado_efectivo).toBe('0.0000');
    // Net = 3000 − ISR withheld (0) − IMSS 75.50 − INFONAVIT credit 60.
    expect(r.net_pay).toBeCloseTo(2864.5, 4);
    expect(r.employee_taxes).toBeCloseTo(75.5, 4);
    expect(insercionDelRecibo().params[35]).toBe('0.0000');
  });

  it('writes no cash row, does not read the panel key, and credits only what the ISR absorbed', async () => {
    await calculatePaycheck(ENTRADA);
    const rs = renglonesEscritos();
    expect(rs.some((r) => r.tax_type === 'subsidio_entregado_efectivo')).toBe(false);
    expect(mockGetPolicy).not.toHaveBeenCalledWith(
      expect.anything(), 'subsidio_al_empleo_entregado_registro', undefined
    );
    const sub = rs.find((r) => r.tax_type === 'subsidio_empleo')!;
    expect(sub.tax_amount).toBe('158.5700');
    // The note names the excess and the row of the law it followed.
    expect(sub.notas).toMatch(/248\.05 neither paid to the worker nor credited/);
    expect(sub.notas).toMatch(/excess_over_isr_paid_share in force from 2024-05-01 \(Synthetic decree\)/);
  });

  it('records the law it applied in the audit trail', async () => {
    await calculatePaycheck(ENTRADA);
    const detail = JSON.parse(insercionDelRecibo().params[31] as string) as Record<string, unknown>;
    expect(detail.subsidio_entregado_efectivo).toBe('0.0000');
    expect(detail.subsidio_entregado_registro).toBeNull();
    expect(detail.employment_subsidy_excess_not_paid).toBe('248.0500');
    expect(detail.employment_subsidy_excess_rule).toEqual({
      paid_share: 0,
      effective_from: '2024-05-01',
      source_url: 'https://example.invalid/rule-read-on-2026-01-15',
    });
  });

  it('gives the same paycheck under both rules when the ISR absorbs the subsidy', async () => {
    doble('MX', 'isr', { tax_amount: 800, rate_applied: 0.1088 });
    doble('MX', 'subsidio_empleo', { tax_amount: 300, is_credit: true });
    const now = await calculatePaycheck(ENTRADA);
    paidShare = 1;
    const before = await calculatePaycheck(ENTRADA);
    expect(now.net_pay).toBeCloseTo(2364.5, 4);
    expect(before.net_pay).toBe(now.net_pay);
  });
});

describe('el subsidio que excede al ISR llega al trabajador (the rule before 1 May 2024)', () => {
  beforeEach(() => {
    paidShare = 1;
  });

  it('entrega la diferencia en efectivo y la suma al neto', async () => {
    const r = await calculatePaycheck(ENTRADA);
    // 406.62 − 158.57 = 248.05 de subsidio entregado.
    expect(r.subsidio_entregado_efectivo).toBe('248.0500');
    // Neto = 3000 − ISR retenido (0) − IMSS 75.50 − crédito INFONAVIT 60 + 248.05
    expect(r.net_pay).toBeCloseTo(3112.55, 4);
    expect(r.employee_taxes).toBeCloseTo(75.5, 4);
  });

  it('lo guarda en paychecks.subsidio_entregado_efectivo', async () => {
    await calculatePaycheck(ENTRADA);
    const { sql, params } = insercionDelRecibo();
    expect(sql).toMatch(/subsidio_entregado_efectivo/);
    expect(params[35]).toBe('248.0500');
  });

  it('deja su renglón marcado como crédito, con la política que lo gobierna', async () => {
    await calculatePaycheck(ENTRADA);
    const entregado = renglonesEscritos().find((r) => r.tax_type === 'subsidio_entregado_efectivo')!;
    expect(entregado.is_credit).toBe(true);
    expect(entregado.lado).toBe('EE');
    expect(entregado.tax_amount).toBe('248.0500');
    expect(mockGetPolicy).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', entityId: 'ent-1' },
      'subsidio_al_empleo_entregado_registro',
      undefined
    );
    // Nadie contestó la política: la nota lo dice en vez de presentarlo como
    // criterio del despacho.
    expect(entregado.notas).toMatch(/cuenta por cobrar al fisco/);
    expect(entregado.notas).toMatch(/sigue sin contestar/);
  });

  it('registra en el rastro de auditoría si el criterio lo decidió el despacho', async () => {
    policies('gasto_del_patron', true);
    await calculatePaycheck(ENTRADA);
    const detalle = JSON.parse(insercionDelRecibo().params[31] as string) as {
      subsidio_entregado_efectivo: string;
      subsidio_entregado_registro: { valor: string; decidido_por_el_despacho: boolean } | null;
    };
    expect(detalle.subsidio_entregado_efectivo).toBe('248.0500');
    expect(detalle.subsidio_entregado_registro).toEqual({
      valor: 'gasto_del_patron',
      decidido_por_el_despacho: true,
    });
  });

  it('no consulta la política cuando el ISR absorbe el subsidio', async () => {
    doble('MX', 'isr', { tax_amount: 800, rate_applied: 0.1088 });
    doble('MX', 'subsidio_empleo', { tax_amount: 300, is_credit: true });
    const r = await calculatePaycheck(ENTRADA);
    expect(r.subsidio_entregado_efectivo).toBe('0.0000');
    expect(mockGetPolicy).not.toHaveBeenCalledWith(
      expect.anything(), 'subsidio_al_empleo_entregado_registro', undefined
    );
    // ISR retenido 500 + IMSS 75.50; el crédito INFONAVIT no es impuesto.
    expect(r.employee_taxes).toBeCloseTo(575.5, 4);
    expect(r.net_pay).toBeCloseTo(2364.5, 4);
    expect(renglonesEscritos().some((x) => x.tax_type === 'subsidio_entregado_efectivo')).toBe(false);
  });

  it('apunta el ISR completo y el subsidio ACREDITADO por separado, no el neteado', async () => {
    // El renglón del subsidio llevaba el CAUSADO (406.62) y el del efectivo
    // entregado su parte, los dos marcados como crédito: sumados contaban dos
    // veces lo entregado y el ISR neto del periodo salía −248.04 donde el
    // fisco ve −124.02. Un verificador adversarial lo midió sumando la tabla.
    //
    // Ahora el causado se PARTE en sus dos mitades reales —lo acreditado
    // contra el ISR de este trabajador y lo entregado en efectivo porque ya no
    // quedaba ISR contra el que acreditarlo— y la SUMA de los dos renglones
    // sigue siendo el causado, así que nada se pierde y nada se cuenta dos
    // veces. Con ISR 158.57 y subsidio 406.62, lo acreditado es el ISR entero.
    await calculatePaycheck(ENTRADA);
    const rs = renglonesEscritos();
    expect(rs.find((r) => r.tax_type === 'isr')!.tax_amount).toBe('158.5700');
    const sub = rs.find((r) => r.tax_type === 'subsidio_empleo')!;
    expect(sub.tax_amount).toBe('158.5700');
    expect(sub.is_credit).toBe(true);
    const entregado = rs.find((r) => r.tax_type === 'subsidio_entregado_efectivo')!;
    expect(entregado.tax_amount).toBe('248.0500');
    // La suma de las dos mitades ES el subsidio causado.
    expect(Number(sub.tax_amount) + Number(entregado.tax_amount)).toBeCloseTo(406.62, 4);
  });
});

describe('el crédito INFONAVIT es una deducción, no un impuesto retenido', () => {
  it('no entra en employee_taxes, que es la base de las disposable earnings', async () => {
    const r = await calculatePaycheck(ENTRADA);
    // Antes valía 135.50: 75.50 de IMSS + 60 de amortización de vivienda.
    expect(r.employee_taxes).toBeCloseTo(75.5, 4);
  });

  it('sigue descontándose del neto que el trabajador recibe', async () => {
    const r = await calculatePaycheck(ENTRADA);
    // No cash is added: the rule of this payment date hands over nothing (#600).
    const sinCredito = 3000 - 75.5;
    expect(r.net_pay).toBeCloseTo(sinCredito - 60, 4);
  });

  it('deja constancia de que no es impuesto en el renglón que apunta', async () => {
    await calculatePaycheck(ENTRADA);
    const cr = renglonesEscritos().find((r) => r.tax_type === 'infonavit_credit')!;
    expect(cr.is_credit).toBe(false);
    expect(cr.notas).toMatch(/DEDUCCIÓN/);
    expect(cr.notas).toMatch(/disposable earnings/);
  });
});

describe('la frontera de inquilino', () => {
  it('va dentro del SQL que busca al trabajador, a su periodo y a su corrida', async () => {
    await calculatePaycheck(ENTRADA);
    const empleados = mockQuery.mock.calls.find((c) => /FROM employees/.test(String(c[0])))!;
    expect(String(empleados[0])).toMatch(/tenant_id = \$2/);
    // Y LA ENTIDAD DE LA CORRIDA (TEN-12): un trabajador de la sociedad
    // hermana, mismo inquilino, colgaba su recibo de la corrida propia.
    expect(String(empleados[0])).toMatch(/entity_id = \$3/);
    expect(empleados[1]).toEqual(['emp-1', 'tenant-1', 'ent-1']);
    const periodos = mockQuery.mock.calls.find((c) => /FROM pay_periods/.test(String(c[0])))!;
    expect(String(periodos[0])).toMatch(/pp\.tenant_id = \$2/);
    // El periodo es el DE LA CORRIDA, no uno que nombre la entrada: con el
    // periodo del cuerpo, el IMSS de un mismo trabajador salía 133.00 con 28
    // días frente a 71.25 con los 15 de su corrida (medido en TEN-12).
    expect(periodos[1]).toEqual(['per-1', 'tenant-1']);
    // LA TERCERA, que faltaba. `pay_run_id` se insertaba tal cual: un recibo
    // podía quedar colgado de la corrida de OTRO inquilino, entrar en el
    // agregado del que sale su asiento al mayor —`FROM paychecks WHERE
    // pay_run_id = $1`, sin inquilino— y desaparecer del pasivo patronal del
    // suyo. Está medido contra Postgres en
    // tests/integration/f08a-ataque-2.int.spec.ts.
    const corridas = mockQuery.mock.calls.find((c) => /FROM pay_runs/.test(String(c[0])))!;
    expect(String(corridas[0])).toMatch(/tenant_id = \$2/);
    expect(corridas[1]).toEqual(['run-1', 'tenant-1']);
  });

  it('no calcula nada si la corrida no es de ese inquilino', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/FROM employees/.test(sql)) return { rows: [EMPLEADO_MX] };
      if (/FROM pay_periods/.test(sql)) return { rows: [PERIODO] };
      return { rows: [] };
    });
    await expect(calculatePaycheck(ENTRADA)).rejects.toThrow(/Pay run with id run-1 not found/);
    expect(clienteEspia.query).not.toHaveBeenCalled();
  });

  it('no calcula nada si el trabajador no es de ese inquilino', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/FROM employees/.test(sql)) return { rows: [] };
      if (/FROM pay_runs/.test(sql)) return { rows: [{ id: 'run-1', pay_period_id: 'per-1', entity_id: 'ent-1', run_type: 'regular' }] };
      return { rows: [PERIODO] };
    });
    await expect(calculatePaycheck(ENTRADA)).rejects.toThrow(/Employee with id emp-1 not found/);
    expect(clienteEspia.query).not.toHaveBeenCalled();
  });
});

describe('the subsidy rounding is the entity policy (#298)', () => {
  it('reads subsidio_al_empleo_redondeo for the entity and hands it to the subsidy engine', async () => {
    mockGetPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: key === 'subsidio_al_empleo_redondeo' ? 'diario_al_centavo'
        : key === 'imss_old_age_band_edge' ? 'above_upper_edge'
        : key === 'imss_old_age_minimum_wage_area' ? 'employer_registration_area'
        : key === 'imss_quota_rounding' ? 'total_to_the_cent'
        : key === 'separate_payment_isr' ? 'period_accumulated_base' : 'cuenta_por_cobrar_fisco',
      defined: true, question: 'q', rationale: null,
    }));
    const seen: Array<string | undefined> = [];
    calculadoras.set('MX:subsidio_empleo', {
      jurisdiction: 'MX',
      taxType: 'subsidio_empleo',
      calculate: async (input): Promise<TaxOutput> => {
        seen.push(input.employment_subsidy_rounding);
        return { jurisdiction: 'MX', tax_type: 'subsidio_empleo', tax_amount: 0, taxable_wages_used: 0 };
      },
    });
    await calculatePaycheck(ENTRADA);
    expect(mockGetPolicy).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', entityId: 'ent-1' }, 'subsidio_al_empleo_redondeo', undefined
    );
    expect(seen).toEqual(['diario_al_centavo']);
  });
});

describe('the edge of an old-age band is the entity policy (#661)', () => {
  it('reads imss_old_age_band_edge for the entity and hands it to the employer IMSS engine', async () => {
    const seen: Array<string | undefined> = [];
    calculadoras.set('MX:imss_employer', {
      jurisdiction: 'MX',
      taxType: 'imss_employer',
      calculate: async (input): Promise<TaxOutput> => {
        seen.push(input.imss_old_age_band_edge);
        return { jurisdiction: 'MX', tax_type: 'imss_employer', tax_amount: 300, taxable_wages_used: 7500 };
      },
    });
    await calculatePaycheck(ENTRADA);
    expect(mockGetPolicy).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', entityId: 'ent-1' }, 'imss_old_age_band_edge', undefined
    );
    expect(seen).toEqual(['truncated_to_hundredths']);
  });
});

describe('the minimum wage of the old-age band is the area of the employer registration (MNE-001-578)', () => {
  it('reads imss_old_age_minimum_wage_area and the entity\'s zone, and hands both to the employer IMSS engine', async () => {
    const seen: unknown[] = [];
    calculadoras.set('MX:imss_employer', {
      jurisdiction: 'MX',
      taxType: 'imss_employer',
      calculate: async (input): Promise<TaxOutput> => {
        seen.push(input.imss_minimum_wage_area);
        return { jurisdiction: 'MX', tax_type: 'imss_employer', tax_amount: 300, taxable_wages_used: 7500 };
      },
    });
    await calculatePaycheck(ENTRADA);
    expect(mockGetPolicy).toHaveBeenCalledWith(
      { tenantId: 'tenant-1', entityId: 'ent-1' }, 'imss_old_age_minimum_wage_area', undefined
    );
    expect(seen).toEqual([{ zone: 'northern_border', rule: 'employer_registration_area', declared: true }]);
  });

  it('under worker_area, the zone is asked for the paycheck\'s employee (#1509)', async () => {
    const others = mockGetPolicy.getMockImplementation()!;
    mockGetPolicy.mockImplementation(async (ctx: unknown, key: string, ...rest: unknown[]): Promise<unknown> =>
      key === 'imss_old_age_minimum_wage_area'
        ? { key, value: 'worker_area', defined: false, question: 'q', rationale: null }
        : others(ctx, key, ...rest)
    );
    const seen: unknown[] = [];
    calculadoras.set('MX:imss_employer', {
      jurisdiction: 'MX',
      taxType: 'imss_employer',
      calculate: async (input): Promise<TaxOutput> => {
        seen.push(input.imss_minimum_wage_area);
        return { jurisdiction: 'MX', tax_type: 'imss_employer', tax_amount: 300, taxable_wages_used: 7500 };
      },
    });
    await calculatePaycheck(ENTRADA);
    const zoneReads = mockQuery.mock.calls.filter(([sql]) => /employee_zone/.test(String(sql)));
    expect(zoneReads.map(([, args]) => (args as unknown[])[2])).toContain('emp-1');
    expect(seen).toEqual([{ zone: 'northern_border', rule: 'worker_area', declared: true, declaredBy: 'entity' }]);
  });
});

describe('how the IMSS quotas reach the cent is the entity policy (MNE-001-945)', () => {
  it('reads imss_quota_rounding once for the entity and hands it to both IMSS engines', async () => {
    const seen: Array<[string, string | undefined]> = [];
    for (const side of ['imss_employee', 'imss_employer'] as const) {
      calculadoras.set(`MX:${side}`, {
        jurisdiction: 'MX',
        taxType: side,
        calculate: async (input): Promise<TaxOutput> => {
          seen.push([side, input.imss_quota_rounding]);
          return { jurisdiction: 'MX', tax_type: side, tax_amount: 100, taxable_wages_used: 7500 };
        },
      });
    }
    await calculatePaycheck(ENTRADA);
    const reads = mockGetPolicy.mock.calls.filter(([, key]) => key === 'imss_quota_rounding');
    expect(reads).toEqual([[{ tenantId: 'tenant-1', entityId: 'ent-1' }, 'imss_quota_rounding', undefined]]);
    expect(seen).toEqual([['imss_employee', 'per_branch_to_the_cent'], ['imss_employer', 'per_branch_to_the_cent']]);
  });
});

describe('another paycheck of the period already caused the subsidy (#430, MNE-001-398)', () => {
  it('recomputes on the combined income and credits only the difference', async () => {
    mockGetPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: key === 'subsidio_al_empleo_redondeo' ? 'producto_al_centavo'
        : key === 'employment_subsidy_separate_run' ? 'recompute_on_combined_income'
        : key === 'imss_old_age_band_edge' ? 'above_upper_edge'
        : key === 'imss_old_age_minimum_wage_area' ? 'employer_registration_area'
        : key === 'imss_quota_rounding' ? 'total_to_the_cent'
        : key === 'separate_payment_isr' ? 'period_accumulated_base' : 'cuenta_por_cobrar_fisco',
      defined: false, question: 'q', rationale: null,
    }));
    const base = mockQuery.getMockImplementation() as (sql: string, args: unknown[]) => Promise<unknown>;
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) =>
      /FROM paychecks/.test(sql) ? { rows: [{ paychecks: 1, taxable: '1500.00', subsidy: '406.62' }] } : base(sql, args)
    );
    const wages: number[] = [];
    calculadoras.set('MX:subsidio_empleo', {
      jurisdiction: 'MX',
      taxType: 'subsidio_empleo',
      calculate: async (input): Promise<TaxOutput> => {
        wages.push(input.taxable_wages);
        return { jurisdiction: 'MX', tax_type: 'subsidio_empleo', tax_amount: 406.62, taxable_wages_used: input.taxable_wages };
      },
    });
    const r = await calculatePaycheck(ENTRADA);
    expect(wages).toEqual([3000, 4500]);
    expect(r.subsidio_entregado_efectivo).toBe('0.0000');
    const subsidy = renglonesEscritos().filter((x) => x.tax_type.startsWith('subsidio'));
    expect(subsidy.map((x) => [x.tax_type, x.tax_amount])).toEqual([['subsidio_empleo', '0.0000']]);
    expect(subsidy[0].notas).toMatch(/406\.62 \[recompute_on_combined_income\]/);
  });

  it('under "none_on_separate_paycheck" a bonus run gets none even when it is the first one calculated', async () => {
    mockGetPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: key === 'subsidio_al_empleo_redondeo' ? 'producto_al_centavo'
        : key === 'employment_subsidy_separate_run' ? 'none_on_separate_paycheck'
        : key === 'imss_old_age_band_edge' ? 'above_upper_edge'
        : key === 'imss_old_age_minimum_wage_area' ? 'employer_registration_area'
        : key === 'imss_quota_rounding' ? 'total_to_the_cent'
        : key === 'separate_payment_isr' ? 'period_accumulated_base' : 'cuenta_por_cobrar_fisco',
      defined: false, question: 'q', rationale: null,
    }));
    const base = mockQuery.getMockImplementation() as (sql: string, args: unknown[]) => Promise<unknown>;
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) =>
      /FROM pay_runs/.test(sql)
        ? { rows: [{ id: 'run-1', pay_period_id: 'per-1', entity_id: 'ent-1', run_type: 'bonus' }] }
        : base(sql, args)
    );
    const r = await calculatePaycheck(ENTRADA);
    expect(r.subsidio_entregado_efectivo).toBe('0.0000');
    const subsidy = renglonesEscritos().filter((x) => x.tax_type.startsWith('subsidio'));
    expect(subsidy.map((x) => [x.tax_type, x.tax_amount])).toEqual([['subsidio_empleo', '0.0000']]);
    expect(subsidy[0].notas).toMatch(/recibo aparte \[none_on_separate_paycheck\]/);
  });
});

describe('the days of a period contribute to IMSS and INFONAVIT once (MNE-001-658)', () => {
  // The doubles give the quotas OF THE PERIOD: worker 75.50, employer 300.00,
  // INFONAVIT 150.00 and a credit discount of 60.00, on a base of 7 500.00.
  const othersCharged = (row: Record<string, string>): void => {
    const base = mockQuery.getMockImplementation() as (sql: string, args: unknown[]) => Promise<unknown>;
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) =>
      /FROM paychecks/.test(sql) ? { rows: [{ paychecks: 1, taxable: '0', subsidy: '0', ...row }] } : base(sql, args)
    );
  };
  const stored = (column: string): unknown => {
    const { sql, params } = insercionDelRecibo();
    const columns = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((x) => x.trim());
    return params[columns.indexOf(column)];
  };
  const details = () => JSON.parse(String(stored('calculation_details'))) as Record<string, unknown>;
  const contributionRows = () =>
    Object.fromEntries(
      renglonesEscritos()
        .filter((r) => /^(imss|infonavit)/.test(r.tax_type))
        .map((r) => [`${r.tax_type} ${r.lado}`, r])
    );

  it('charges none when another paycheck of the period already charged them, and says so', async () => {
    othersCharged({
      imss_employee: '75.50', imss_employer: '300.00', infonavit_employer: '150.00', infonavit_credit: '60.00',
      contribution_base: '7500.00',
    });
    const r = await calculatePaycheck(ENTRADA);
    const rows = contributionRows();
    expect(Object.keys(rows).sort()).toEqual(['imss EE', 'imss ER', 'infonavit ER', 'infonavit_credit EE']);
    for (const row of Object.values(rows)) {
      expect([row.tax_amount, row.taxable_wages]).toEqual(['0.0000', '0.0000']);
    }
    expect(rows['imss EE'].notas).toMatch(/quota of the period 75\.50; its other paychecks already charged 75\.50/);
    expect(rows['imss ER'].notas).toMatch(/already charged 300\.00/);
    expect(rows['infonavit ER'].notas).toMatch(/already charged 150\.00/);
    expect(rows['infonavit_credit EE'].notas).toMatch(/already charged 60\.00/);
    expect([stored('imss_employee'), stored('imss_employer'), stored('infonavit_employer'), stored('infonavit_withheld')])
      .toEqual([0, 0, 0, 0]);
    expect(stored('taxable_wages_imss')).toBe(0);
    // By hand: 3 000.00 gross; the ISR of 158.57 is absorbed by the subsidy;
    // no quota and no credit discount are taken a second time.
    expect([r.net_pay, r.employee_taxes, r.employer_taxes]).toEqual([3000, 0, 0]);
    expect(details()).toHaveProperty('contributions_charged_by_other_paychecks_of_period', {
      paychecks: 1, imss_employee: '75.50', imss_employer: '300.00', infonavit_employer: '150.00', infonavit_credit: '60.00',
      owed: { employee: '75.50', employer: '300.00', infonavit: '150.00', credit: '60.00' },
    });
  });

  it('charges only what the others have not, each contribution on its own and never below zero', async () => {
    // The worker's quota was charged in part (50.00 of 75.50 → 25.50), the
    // employer's in excess (400.00 of 300.00 → 0.00), INFONAVIT not at all.
    othersCharged({
      imss_employee: '50.00', imss_employer: '400.00', infonavit_employer: '0', infonavit_credit: '0',
      contribution_base: '5000.00',
    });
    await calculatePaycheck(ENTRADA);
    const rows = contributionRows();
    expect([rows['imss EE'].tax_amount, rows['imss EE'].taxable_wages]).toEqual(['25.5000', '2500.0000']);
    expect(rows['imss ER'].tax_amount).toBe('0.0000');
    expect([rows['infonavit ER'].tax_amount, rows['infonavit ER'].taxable_wages]).toEqual(['150.0000', '7500.0000']);
    expect(rows['infonavit ER'].notas ?? '').not.toMatch(/already charged/);
    expect(rows['infonavit_credit EE'].tax_amount).toBe('60.0000');
    expect(stored('taxable_wages_imss')).toBe(2500);
  });

  it('charges the whole quota of the period when no other paycheck charged any, and records nothing', async () => {
    await calculatePaycheck(ENTRADA);
    const rows = contributionRows();
    expect([rows['imss EE'].tax_amount, rows['imss ER'].tax_amount, rows['infonavit ER'].tax_amount, rows['infonavit_credit EE'].tax_amount])
      .toEqual(['75.5000', '300.0000', '150.0000', '60.0000']);
    expect(details()).not.toHaveProperty('contributions_charged_by_other_paychecks_of_period');
  });
});

describe("a run's paycheck is written on the run's transaction (MNE-001-657)", () => {
  const ownTransaction = withTransaction as unknown as Mock;

  it('writes on the client handed in and opens no transaction of its own', async () => {
    ownTransaction.mockClear();
    const runTransaction = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
    await calculatePaycheck(ENTRADA, runTransaction as unknown as Parameters<typeof calculatePaycheck>[1]);
    expect(ownTransaction).not.toHaveBeenCalled();
    expect(clienteEspia.query).not.toHaveBeenCalled();
    const written = runTransaction.query.mock.calls.map((c) => /INSERT INTO (\w+)/.exec(String(c[0]))?.[1]);
    // The paycheck, its earning and its tax rows: all on the run's client.
    expect(written.filter((t) => t === 'paychecks')).toHaveLength(1);
    expect(written.filter((t) => t === 'paycheck_earnings')).toHaveLength(1);
    expect(written.filter((t) => t === 'paycheck_taxes').length).toBeGreaterThan(0);
  });

  it('without one it commits on its own, as a single paycheck always did', async () => {
    ownTransaction.mockClear();
    await calculatePaycheck(ENTRADA);
    expect(ownTransaction).toHaveBeenCalledTimes(1);
    expect(insercionDelRecibo().sql).toMatch(/INSERT INTO paychecks/);
  });
});

describe('the ISR of a paycheck that shares its period follows separate_payment_isr (MNE-001-739)', () => {
  // A tariff double of 10 % of the base, so each figure is worked by hand:
  // this paycheck 3 000.00 → 300.00; another paycheck of the period with a
  // base of 1 500.00 that caused 100.00 (less than its 150.00, as an earlier
  // rule could leave it); together 4 500.00 → 450.00.
  const answer = (treatment: string, runType = 'regular', others = 1): void => {
    mockGetPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: key === 'subsidio_al_empleo_redondeo' ? 'producto_al_centavo'
        : key === 'employment_subsidy_separate_run' ? 'recompute_on_combined_income'
        : key === 'imss_old_age_band_edge' ? 'above_upper_edge'
        : key === 'imss_old_age_minimum_wage_area' ? 'employer_registration_area'
        : key === 'imss_quota_rounding' ? 'total_to_the_cent'
        : key === 'separate_payment_isr' ? treatment : 'cuenta_por_cobrar_fisco',
      defined: key === 'separate_payment_isr', question: 'q', rationale: null,
    }));
    const base = mockQuery.getMockImplementation() as (sql: string, args: unknown[]) => Promise<unknown>;
    mockQuery.mockImplementation(async (sql: string, args: unknown[]) =>
      /FROM paychecks/.test(sql)
        ? { rows: [{ paychecks: others, taxable: others ? '1500.00' : '0', isr: others ? '100.00' : '0', subsidy: '0' }] }
        : /FROM pay_runs/.test(sql)
          ? { rows: [{ id: 'run-1', pay_period_id: 'per-1', entity_id: 'ent-1', run_type: runType }] }
          : base(sql, args)
    );
    calculadoras.set('MX:isr', {
      jurisdiction: 'MX',
      taxType: 'isr',
      calculate: async (input): Promise<TaxOutput> => ({
        jurisdiction: 'MX', tax_type: 'isr', tax_amount: input.taxable_wages / 10,
        taxable_wages_used: input.taxable_wages, notes: 'Art. 96 LISR quincenal',
      }),
    });
    doble('MX', 'subsidio_empleo', { tax_amount: 0, is_credit: true });
  };
  const isrStored = (): unknown => insercionDelRecibo().params[23];
  const detail = (): unknown =>
    (JSON.parse(insercionDelRecibo().params[31] as string) as Record<string, unknown>).separate_payment_isr;

  it('period_accumulated_base: the tariff on the period together, less what the others caused (450 − 100 = 350)', async () => {
    answer('period_accumulated_base');
    await calculatePaycheck(ENTRADA);
    expect(isrStored()).toBe(350);
    expect(detail()).toEqual({
      treatment: 'period_accumulated_base', answered_by_firm: true, separate: false, other_paychecks: 1,
      other_taxable_isr: '1500.00', other_isr: '100.00', isr_of_period: '450.00', isr_on_own_base: '300.00',
    });
    expect(renglonesEscritos().find((r) => r.tax_type === 'isr')!.notas).toMatch(/\[period_accumulated_base\]/);
  });

  it('own_paycheck_base: this paycheck alone, as before (300)', async () => {
    answer('own_paycheck_base');
    await calculatePaycheck(ENTRADA);
    expect(isrStored()).toBe(300);
  });

  it('regulation_optional_procedure: a regular paycheck keeps its own base, a bonus run is refused by key and writes nothing', async () => {
    answer('regulation_optional_procedure');
    await calculatePaycheck(ENTRADA);
    expect(isrStored()).toBe(300);
    clienteEspia.query.mockClear();
    answer('regulation_optional_procedure', 'bonus');
    await expect(calculatePaycheck(ENTRADA)).rejects.toMatchObject({
      messageKey: { key: 'payroll.separate_payment_isr.regulation_procedure_not_in_corpus' },
    });
    expect(clienteEspia.query).not.toHaveBeenCalled();
  });

  it('a regular paycheck alone in its period does not read the key and records nothing', async () => {
    answer('regulation_optional_procedure', 'regular', 0);
    await calculatePaycheck(ENTRADA);
    expect(isrStored()).toBe(300);
    expect(mockGetPolicy).not.toHaveBeenCalledWith(expect.anything(), 'separate_payment_isr', undefined);
    expect(detail()).toBeUndefined();
  });
});

// MNE-001-923 (#1076) · LISR art. 96, first paragraph. The figures against
// Postgres are in tests/integration/mne-001-923-minimum-wage-no-isr.int.spec.ts;
// here, what the paycheck writes when the tariff's ISR (158.57) is not
// withheld, and what the subsidy (406.62) does under each rule of the excess,
// the one before May 2024 included, which no migrated parameter reaches.
describe('a worker who only earns the minimum wage has no ISR withheld (MNE-001-923)', () => {
  /** The worker with this annual salary, and the minimum wages of the year. */
  const workerPaid = (annualSalary: string): void => {
    prepararLecturas({ ...EMPLEADO_MX, annual_salary: annualSalary });
    const reads = mockQuery.getMockImplementation() as (sql: string) => Promise<unknown>;
    mockQuery.mockImplementation(async (sql: string) =>
      /FROM tax_parameters/.test(sql)
        ? { rows: [{ params: { salario_minimo_general_diario: 315.04, salario_minimo_frontera_diario: 440.87 } }] }
        : reads(sql)
    );
  };
  // 440.87 a day by contract, in an entity of the border zone: 3 000.00 is within 15 × 440.87.
  beforeEach(() => workerPaid('160917.55'));
  const written = (): { isr: unknown; net: unknown; cash: unknown; details: Record<string, unknown> } => {
    const { params } = insercionDelRecibo();
    return {
      isr: params[23], net: params[29], cash: params[35],
      details: JSON.parse(params[31] as string) as Record<string, unknown>,
    };
  };
  const amountOf = (taxType: string): string | undefined =>
    renglonesEscritos().find((r) => r.tax_type === taxType)?.tax_amount;

  it('from May 2024: nothing withheld, nothing credited, nothing handed over, and the note names the article', async () => {
    await calculatePaycheck(ENTRADA);
    const w = written();
    // 3 000.00 − 60.00 of the INFONAVIT credit; the 158.57 are not withheld, nor the 75.50 of
    // the worker's IMSS quota, which the employer pays (LSS art. 36, MNE-001-924).
    expect({ isr: w.isr, net: w.net, cash: w.cash }).toEqual({ isr: 0, net: 2940, cash: '0.0000' });
    expect(w.details.minimum_wage_isr_exemption).toMatchObject({
      treatment: 'not_withheld', zone: 'northern_border', zone_declared_by: 'entity', minimum_of_period: '6613.05',
      taxable_of_period: '3000.00', tariff_isr_not_withheld: '158.57',
    });
    expect(w.details.employment_subsidy_excess_not_paid).toBe('406.6200');
    expect({ isr: amountOf('isr'), subsidy: amountOf('subsidio_empleo') }).toEqual({ isr: '0.0000', subsidy: '0.0000' });
    const note = renglonesEscritos().find((r) => r.tax_type === 'isr')?.notas;
    expect(note).toMatch(/^Art\. 96 LISR quincenal · not withheld, LISR art\. 96, first paragraph: .* the tariff gives 158\.57 · /);
    expect(mockGetPolicy).not.toHaveBeenCalledWith(expect.anything(), 'minimum_wage_isr_exemption', undefined);
  });

  it('before May 2024 the cash handed over is still the excess over the tariff, 406.62 − 158.57 = 248.05', async () => {
    paidShare = 1;
    await calculatePaycheck(ENTRADA);
    const w = written();
    expect({ isr: w.isr, net: w.net, cash: w.cash }).toEqual({ isr: 0, net: 3188.05, cash: '248.0500' });
    // What the tariff would have absorbed is neither paid nor credited.
    expect(w.details.employment_subsidy_excess_not_paid).toBe('158.5700');
    expect({ credited: amountOf('subsidio_empleo'), cash: amountOf('subsidio_entregado_efectivo') }).toEqual({
      credited: '0.0000', cash: '248.0500',
    });
  });

  // MNE-001-924 (#1076) · LSS art. 36. The worker's quota (75.50) moves to the employer's side
  // (300.00 of its own): nothing is withheld and the IMSS is owed the same 375.50.
  it('the employer pays the worker\'s IMSS quota: the worker row at 0, and the quota on the employer side with its note', async () => {
    const result = await calculatePaycheck(ENTRADA);
    const { params } = insercionDelRecibo();
    // imss_employee, imss_employer.
    expect([params[25], params[27]]).toEqual([0, 375.5]);
    expect(written().details.imss_worker_quota_absorbed).toBe(75.5);
    expect(result.employer_taxes).toBe(525.5);
    const imss = renglonesEscritos().filter((r) => r.tax_type.startsWith('imss'));
    expect(imss.map((r) => `${r.lado} ${r.tax_type} ${r.tax_amount}`)).toEqual([
      'EE imss 0.0000', 'ER imss 300.0000', 'ER imss_worker_quota_absorbed 75.5000',
    ]);
    const note = "worker's quota 75.50 paid in full by the employer, LSS art. 36: the worker earns the minimum wage as daily quota (zone northern_border, 440.87 a day)";
    expect(imss[0].notas).toBe(`SBC 500 × 15 · ${note}`);
    expect(imss[2].notas).toBe(note);
  });

  it('a worker above the minimum absorbs nothing: the quota is withheld as before', async () => {
    // 500.00 a day by contract: above both minimums.
    workerPaid('182500.00');
    await calculatePaycheck(ENTRADA);
    expect([insercionDelRecibo().params[25], insercionDelRecibo().params[27]]).toEqual([75.5, 300]);
    expect(renglonesEscritos().map((r) => r.tax_type)).not.toContain('imss_worker_quota_absorbed');
  });
});

describe('the work-risk premium of the registration is read once per run (MNE-001-927)', () => {
  it('two paychecks of one run share one read, and the employer engine receives it', async () => {
    const seen: unknown[] = [];
    calculadoras.set('MX:imss_employer', {
      jurisdiction: 'MX',
      taxType: 'imss_employer',
      calculate: async (input): Promise<TaxOutput> => {
        seen.push(input.imss_risk_premiums);
        return { jurisdiction: 'MX', tax_type: 'imss_employer', tax_amount: 300, taxable_wages_used: 7500 };
      },
    });
    const run = {};
    await calculatePaycheck(ENTRADA, undefined, run);
    await calculatePaycheck({ ...ENTRADA, employee_id: 'emp-1' }, undefined, run);
    const reads = mockQuery.mock.calls.filter((c) => /imss_risk_premiums/.test(String(c[0])));
    expect(reads).toHaveLength(1);
    expect(reads[0][1]).toEqual(['ent-1', 'tenant-1', '2026-01-01', '2026-01-15']);
    expect(seen).toEqual([
      { registration: 'A1234567895', windows: [expect.objectContaining({ premiumPercent: '1.50000', from: '2025-03-01' })] },
      { registration: 'A1234567895', windows: [expect.objectContaining({ premiumPercent: '1.50000', from: '2025-03-01' })] },
    ]);
  });
});

// MNE-001-1118: IRS Pub 15 (2026) §15, https://www.irs.gov/publications/p15, read 2026-12-02 —
// accident and health insurance premiums Exempt under social security and Medicare and under FUTA;
// elective 401(k) deferrals Taxable under both. Each earning counts where its own mark says.
describe('a US paycheck counts its FICA and its FUTA wages apart (MNE-001-1118)', () => {
  it('ACCEPTANCE: 2,000.00 with 500.00 exempt from FUTA only → FICA 2,000.00, FUTA 1,500.00', () => {
    expect(ficaAndFutaWages([
      { earning_type: 'salary', amount: 1500 },
      { earning_type: 'other', amount: 500, is_taxable_futa: false },
    ], [])).toEqual({ fica: 2000, futa: 1500 });
  });

  it('an earning exempt from FICA only stays on the FUTA base', () => {
    expect(ficaAndFutaWages([
      { earning_type: 'salary', amount: 1500 },
      { earning_type: 'other', amount: 500, is_taxable_fica: false },
    ], [])).toEqual({ fica: 1500, futa: 2000 });
  });

  it('health insurance before tax leaves both bases; the 401(k) deferral and employer money leave neither', () => {
    expect(ficaAndFutaWages(
      [{ earning_type: 'salary', amount: 3000 }, { earning_type: 'other', amount: 500, is_taxable_futa: false }],
      [
        { deduction_type: 'health_insurance', is_pre_tax: true, amount: 200 },
        { deduction_type: '401k', is_pre_tax: true, amount: 300 },
        { deduction_type: 'roth_401k', is_pre_tax: true, amount: 50 },
        { deduction_type: '401k', is_pre_tax: true, is_employer_contribution: true, amount: 150 },
        { deduction_type: 'union_dues', is_pre_tax: false, amount: 40 },
      ]
    )).toEqual({ fica: 3300, futa: 2800 });
  });
});
