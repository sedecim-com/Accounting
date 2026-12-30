import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
  getPolicyNumber: vi.fn(),
  // T6 (#93): el piso de la ley envuelve las dos lecturas del panel. Aquí se
  // dobla con la identidad porque lo que esta cáscara mide es OTRA cosa —qué
  // lee y de dónde—; que el piso muerda se mide contra Postgres, en
  // tests/integration/t6-el-panel-que-acepta-cualquier-numero.int.spec.ts,
  // donde la fila de `legal_parameters` existe de verdad.
  exigirPisoLegal: vi.fn((_k: string, valor: string) => Promise.resolve(valor)),
}));
// MNE-001-375: the separation ISR has its own shell and its own specs
// (separation-isr.spec.ts against a mock, separation-isr.int.spec.ts against
// Postgres). Here only the wiring is measured: what the settlement hands it.
vi.mock('../../../src/services/payroll/mx/separation-isr.js', () => ({
  calculateSeparationIsr: vi.fn((input: { payments: string | null }) =>
    Promise.resolve({ answeredBy: 'calculateSeparationIsr', payments: input.payments })
  ),
}));

import { calculateFiniquito } from '../../../src/services/payroll/mx/finiquito-calculator.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy, getPolicyNumber } from '../../../src/services/policy/policy-service.js';
import { calculateSeparationIsr } from '../../../src/services/payroll/mx/separation-isr.js';
import { ValidationError } from '../../../src/utils/errors.js';

const mockQuery = query as unknown as Mock;
const mockGetPolicy = getPolicy as unknown as Mock;
const mockGetPolicyNumber = getPolicyNumber as unknown as Mock;
const mockSeparationIsr = calculateSeparationIsr as unknown as Mock;
/** What the settlement handed to the separation ISR on its first call. */
const handed = (): { payments: string | null } => mockSeparationIsr.mock.calls[0][0] as { payments: string | null };

const CTX = { tenantId: 't1', entityId: 'e-de-la-peticion' };

/**
 * Desde T4b la cáscara lee además el salario mínimo vigente a la fecha de la
 * baja, del que cuelga el tope de la prima de antigüedad (LFT art. 486). El
 * doble tiene que contestarlo: si no, la lectura cae fuera del mock y revienta
 * con «Cannot read properties of undefined».
 */
function conParametros(...respuestas: Array<{ rows: unknown[] }>): void {
  let i = 0;
  mockQuery.mockImplementation((sql?: unknown) => {
    const q = typeof sql === 'string' ? sql : '';
    if (q.includes('tax_parameters')) {
      // uma_daily: the SBC fallback is refused at the LSS art. 28 ceiling (#1502).
      return Promise.resolve({ rows: [{ params: { salario_minimo_general_diario: 315.04, uma_daily: 117.31 } }] });
    }
    return Promise.resolve(respuestas[i++] ?? { rows: [] });
  });
}

/**
 * What the panel answers, BY KEY. Since MNE-001-374 the settlement reads four
 * keys through `getPolicy`, and the two USMO readers refuse a value they do
 * not know, so one answer for every key no longer fits.
 */
const PANEL_DEFAULTS: Record<string, string> = {
  prima_vacacional_pct: '0.25',
  usmo_isr_subsidy: 'gross_of_tariff',
  usmo_days_per_month: '30',
  vacation_days_schedule: 'lft_art_76', // decision review #1509
  daily_salary_divisor: '365', // decision review #1509: these figures were built on ÷ 365
};

function panelAnswers(answers: Record<string, string> = {}): void {
  const values = { ...PANEL_DEFAULTS, ...answers };
  mockGetPolicy.mockImplementation((_ctx: unknown, key: string) =>
    Promise.resolve({ key, value: values[key], defined: key in answers, question: '', rationale: null })
  );
}

/** Lo que el panel contesta cuando nadie ha tocado las políticas. */
function panelPorDefecto(): void {
  mockGetPolicyNumber.mockResolvedValue(15);
  panelAnswers();
}

// ============================================================
// La CÁSCARA del finiquito: Postgres y el panel de políticas.
// La aritmética se comprueba en finiquito-math.spec.ts, que no necesita
// mockear nada — que es justamente por lo que se separó.
// ============================================================
describe('Finiquito MX — la cáscara (LFT Art. 76, 79, 80, 87)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicy.mockReset();
    mockGetPolicyNumber.mockReset();
    panelPorDefecto();
  });

  const EMPLEADO = {
    sbc: '528.7671',
    hire_date: '2014-07-16',
    annual_salary: '182500', // 500.00 al día
    entity_id: 'e-del-empleado',
  };

  it('el inquilino va dentro del SQL, no en un filtro posterior', async () => {
    conParametros({ rows: [EMPLEADO] });
    await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/tenant_id = \$2/);
    // Y LA ENTIDAD, que el inquilino no acota ese eje (T9c): `employees`
    // tiene `entity_id` propio, así que la sociedad hermana se liquidaba
    // entera con sólo cambiar `x-entity-id`.
    expect(sql).toMatch(/entity_id = \$3/);
    expect(params).toEqual(['emp1', 't1', 'e-de-la-peticion']);
  });

  it('lee los dos parámetros del panel, que antes estaban muertos', async () => {
    conParametros({ rows: [EMPLEADO] });
    await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(mockGetPolicyNumber).toHaveBeenCalledWith(expect.anything(), 'dias_aguinaldo');
    expect(mockGetPolicy).toHaveBeenCalledWith(expect.anything(), 'prima_vacacional_pct');
  });

  it('la política se resuelve en la entidad DEL EMPLEADO, no en la de la petición', async () => {
    conParametros({ rows: [EMPLEADO] });
    await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(mockGetPolicyNumber).toHaveBeenCalledWith(
      { tenantId: 't1', entityId: 'e-del-empleado' },
      'dias_aguinaldo'
    );
  });

  it('contestar el panel cambia el importe', async () => {
    // 30 días de aguinaldo y 100 % de prima: el doble y el cuádruple.
    mockQuery.mockResolvedValue({ rows: [EMPLEADO] });
    const conMinimos = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    mockGetPolicyNumber.mockResolvedValue(30);
    panelAnswers({ prima_vacacional_pct: '1.00' });
    const conElContrato = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(conMinimos.aguinaldo_amount).toBe('5609.5890');
    expect(conElContrato.aguinaldo_amount).toBe('11219.1781');
    expect(conElContrato.basis.aguinaldo_days_per_year).toBe(30);
    expect(conElContrato.basis.prima_vacacional_pct).toBe('1.00');
  });

  // AQUÍ VIVÍA «el llamador puede sobrescribir el panel con el dato del
  // contrato», que afirmaba `expect(mockGetPolicyNumber).not.toHaveBeenCalled()`.
  // No cae de rebote: alguien la escribió a propósito para fijar la conducta
  // que T6 (#93) retira. El cuerpo de la petición era la segunda puerta al
  // mismo dinero —`prima_vacacional_pct: 25` pagaba 275.000,00 donde tocaban
  // 2.750,00— y una decisión contable no se toma en un JSON sin autor ni fila.
  // Lo contrario está fijado ahora en la prueba de abajo.
  it('el panel es la ÚNICA fuente: no hay campo de cuerpo que lo sobrescriba', async () => {
    conParametros({ rows: [EMPLEADO] });
    await calculateFiniquito(
      {
        employee_id: 'emp1',
        termination_date: '2026-09-30',
        termination_reason: 'renuncia' as const,
        last_paid_through: '2026-09-15',
      },
      CTX
    );
    expect(mockGetPolicyNumber).toHaveBeenCalledWith(expect.anything(), 'dias_aguinaldo');
    expect(mockGetPolicy).toHaveBeenCalledWith(expect.anything(), 'prima_vacacional_pct');
  });

  it('el salario diario sale del contrato, NO del SBC', async () => {
    // El empleado trae los dos. El cálculo anterior prefería el SBC —el
    // salario INTEGRADO— y cobraba aguinaldo sobre el aguinaldo.
    conParametros({ rows: [EMPLEADO] });
    const r = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(r.basis.daily_wage).toBe('500.0000');
    expect(r.basis.daily_wage_source).toBe('annual_salary');
    // 15 días pendientes × 500. Con el SBC eran 7 931.5065.
    expect(r.salary_pending_amount).toBe('7500.0000');
  });

  it('sin salario contratado, des-integra el SBC en vez de usarlo tal cual', async () => {
    conParametros({ rows: [{ ...EMPLEADO, annual_salary: null }] });
    const r = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    // 528.7671 / ((365 + 15 + 24 × 0.25) / 365) = 500.0000
    expect(r.basis.daily_wage).toBe('500.0000');
    expect(r.basis.daily_wage_source).toBe('sbc_desintegrado');
  });

  it('sin salario ni SBC el finiquito se niega, no devuelve cero (decision review #1502)', async () => {
    conParametros({ rows: [{ ...EMPLEADO, annual_salary: null, sbc: null, employee_number: 'E-1', employee_name: 'Ada Lovelace' }] });
    await expect(
      calculateFiniquito(
        { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
        CTX
      )
    ).rejects.toMatchObject({
      field: 'annual_salary',
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.settlement_salary_missing' },
    });
  });

  it('devuelve la base del cálculo: antigüedad, tabla y salario', async () => {
    conParametros({ rows: [EMPLEADO] });
    const r = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(r.basis.years_of_service).toBe(12);
    expect(r.basis.service_year).toBe(13);
    expect(r.basis.vacation_days_art_76).toBe(24); // la tabla vieja decía 22
    // 13 742.4657 + the proportional vacation pay 24 × 77/365 × 500 = 2 531.5068 (#1509).
    expect(r.total).toBe('16273.9725');
  });

  it('los importes son cadenas de cuatro decimales, no números', async () => {
    conParametros({ rows: [EMPLEADO] });
    const r = await calculateFiniquito(
      {
        employee_id: 'emp1',
        termination_date: '2026-09-30',
        termination_reason: 'renuncia' as const,
        last_paid_through: '2026-09-15',
        pending_vacation_days: 5,
      },
      CTX
    );
    for (const v of [
      r.salary_pending_amount,
      r.aguinaldo_amount,
      r.prima_vacacional_amount,
      r.vacation_pending_amount,
      r.total,
    ]) {
      expect(typeof v).toBe('string');
      expect(v).toMatch(/^-?\d+\.\d{4}$/);
    }
  });

  it('un empleado de otro inquilino no existe: 404, no 500', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(
      calculateFiniquito(
        {
          employee_id: 'missing',
          termination_date: '2026-01-15',
          last_paid_through: '2026-01-01',
          termination_reason: 'renuncia' as const,
        },
        CTX
      )
    ).rejects.toThrow('Employee not found');
  });

  it('acepta el hire_date como Date, que es lo que devuelve el driver', async () => {
    conParametros({ rows: [{ ...EMPLEADO, hire_date: new Date(2014, 6, 16) }] });
    const r = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15', termination_reason: 'renuncia' },
      CTX
    );
    expect(r.basis.years_of_service).toBe(12);
    expect(r.total).toBe('16273.9725');
  });
});

describe('el motivo de la baja se valida en tiempo de EJECUCIÓN', () => {
  // WIT-02. `termination_reason` es obligatorio en TypeScript, pero
  // `POST /finiquito` pasa `req.body` tal cual: una petición vieja llega sin el
  // campo, y `devengaPrimaDeAntiguedad(undefined, años)` lo lee como «no es
  // renuncia» y concede la prima como si fuera un despido. Sobre el caso
  // medido son 113 414.40 pagados de más a quien renunció sin quince años.
  const TRABAJADOR = {
    sbc: '528.7671', hire_date: '2014-07-16', annual_salary: '182500', entity_id: 'e-del-empleado',
  };
  beforeEach(() => { panelPorDefecto(); });

  it('ausente: se rechaza en vez de conceder la prima', async () => {
    conParametros({ rows: [TRABAJADOR] });
    await expect(
      calculateFiniquito(
        { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15' } as never,
        CTX
      )
    ).rejects.toThrow(/termination_reason is invalid or missing/);
  });

  it('inventado: tampoco', async () => {
    conParametros({ rows: [TRABAJADOR] });
    await expect(
      calculateFiniquito(
        { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15',
          termination_reason: 'porque si' } as never,
        CTX
      )
    ).rejects.toThrow(/expected renuncia, despido/);
  });

  it('y el error dice POR QUÉ no tiene valor por omisión', async () => {
    conParametros({ rows: [TRABAJADOR] });
    await expect(
      calculateFiniquito(
        { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15' } as never,
        CTX
      )
    ).rejects.toThrow(/largest item of the severance\s+settlement/);
  });

  it('es una clave del catálogo (MNE-001-730): en español dice lo de antes', async () => {
    conParametros({ rows: [TRABAJADOR] });
    const err = await calculateFiniquito(
      { employee_id: 'emp1', termination_date: '2026-09-30', last_paid_through: '2026-09-15' } as never,
      CTX
    ).catch((e: unknown) => e as ValidationError);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR', messageKey: { key: 'error.VALIDATION_ERROR.payroll.termination_reason' } });
    expect((err as ValidationError).localized('es')).toMatch(/^termination_reason inválido o ausente: se esperaba renuncia, despido/);
  });
});

// ============================================================
// MNE-001-374 (#194): the two USMO keys, read and reported.
//
// The separation ISR of LISR art. 96, last paragraph, is a rate built on the
// last ordinary monthly salary (USMO). MNE-001-373 put its two readings in the
// panel: the ISR of the USMO gross of the tariff or net of the employment
// subsidy, and the USMO at 30 or 30.4 days. This step reads both and reports
// the USMO; nothing is withheld yet (MNE-001-375). Figures by hand: an annual
// salary of 109 500 is a daily wage of 109 500 / 365 = 300.0000.
// ============================================================
describe('Finiquito MX — the USMO keys (MNE-001-374)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicy.mockReset();
    mockGetPolicyNumber.mockReset();
    panelPorDefecto();
  });

  const WORKER = { sbc: null, hire_date: '2020-01-15', annual_salary: '109500', entity_id: 'e-del-empleado' };
  const INPUT = {
    employee_id: 'emp1', termination_date: '2026-06-30', last_paid_through: '2026-06-15', termination_reason: 'despido' as const,
  };

  it('by default the USMO is the daily wage × 30, and its ISR is read gross of the tariff', async () => {
    conParametros({ rows: [WORKER] });
    const r = await calculateFiniquito(INPUT, CTX);
    expect(r.basis.daily_wage).toBe('300.0000');
    expect(r.basis.last_ordinary_monthly_salary).toBe('9000.0000');
    expect(r.basis.usmo_days_per_month).toBe('30');
    expect(r.basis.usmo_isr_subsidy).toBe('gross_of_tariff');
  });

  it('answering the panel changes what is reported: 30.4 days and net of subsidy', async () => {
    conParametros({ rows: [WORKER] });
    panelAnswers({ usmo_days_per_month: '30.4', usmo_isr_subsidy: 'net_of_subsidy' });
    const r = await calculateFiniquito(INPUT, CTX);
    expect(r.basis.last_ordinary_monthly_salary).toBe('9120.0000');
    expect(r.basis.usmo_days_per_month).toBe('30.4');
    expect(r.basis.usmo_isr_subsidy).toBe('net_of_subsidy');
  });

  it('reads both keys in the entity of the employee', async () => {
    conParametros({ rows: [WORKER] });
    await calculateFiniquito(INPUT, CTX);
    const panel = { tenantId: 't1', entityId: 'e-del-empleado' };
    expect(mockGetPolicy).toHaveBeenCalledWith(panel, 'usmo_isr_subsidy');
    expect(mockGetPolicy).toHaveBeenCalledWith(panel, 'usmo_days_per_month');
  });

  it('no amount and no total moves: the gross settlement does not depend on the two readings', async () => {
    conParametros({ rows: [WORKER] });
    const byDefault = await calculateFiniquito(INPUT, CTX);
    conParametros({ rows: [WORKER] });
    panelAnswers({ usmo_days_per_month: '30.4', usmo_isr_subsidy: 'net_of_subsidy' });
    const answered = await calculateFiniquito(INPUT, CTX);
    const amounts = (r: typeof byDefault) => ({ ...r, basis: undefined });
    expect(amounts(answered)).toEqual(amounts(byDefault));
  });

  it('a stored day count the reader does not know is refused, and named', async () => {
    conParametros({ rows: [WORKER] });
    panelAnswers({ usmo_days_per_month: '31' });
    const refusal = calculateFiniquito(INPUT, CTX);
    await expect(refusal).rejects.toMatchObject({ code: 'POLICY_VALUE_UNKNOWN' });
    conParametros({ rows: [WORKER] });
    await expect(calculateFiniquito(INPUT, CTX)).rejects.toThrow(/usmo_days_per_month = "31".*30, 30\.4/);
  });

  it('so is the Spanish spelling of the subsidy reading: bruto_de_tarifa is not a value', async () => {
    conParametros({ rows: [WORKER] });
    panelAnswers({ usmo_isr_subsidy: 'bruto_de_tarifa' });
    await expect(calculateFiniquito(INPUT, CTX)).rejects.toThrow(
      /usmo_isr_subsidy = "bruto_de_tarifa".*gross_of_tariff, net_of_subsidy/
    );
  });
});

describe('Finiquito MX — the separation ISR (MNE-001-375, LISR art. 93 fr. XIII)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicy.mockReset();
    mockGetPolicyNumber.mockReset();
    mockSeparationIsr.mockClear();
    panelPorDefecto();
  });

  // Fifteen years, daily wage 1 000, dismissed on 30-jun-2026 (#194, T4b), by hand:
  //   salary 15 × 1 000 = 15 000.0000 · aguinaldo 15 × 181/365 × 1 000 = 7 438.3562
  //   vacation premium 26 × 122/365 × 1 000 × 0.25 = 2 172.6027
  //   vacation pay 26 × 122/365 × 1 000 = 8 690.4110 (decision review #1509)
  //   seniority premium 180 × 630.08 = 113 414.4000 · total 146 715.7699
  const VETERAN = { sbc: null, hire_date: '2011-03-01', annual_salary: '365000', entity_id: 'e-del-empleado' };
  const DISMISSAL = {
    employee_id: 'emp1', termination_date: '2026-06-30', last_paid_through: '2026-06-15', termination_reason: 'despido' as const,
  };

  it('hands it the seniority premium ALONE: the ordinary items keep the ordinary route', async () => {
    conParametros({ rows: [VETERAN] });
    const r = await calculateFiniquito(DISMISSAL, CTX);
    expect(r.seniority_premium_amount).toBe('113414.4000');
    expect(r.total).toBe('146715.7699');
    expect(mockSeparationIsr).toHaveBeenCalledTimes(1);
    expect(mockSeparationIsr).toHaveBeenCalledWith({
      payments: '113414.4000',
      hireDate: '2011-03-01',
      terminationDate: '2026-06-30',
      // MNE-001-579: the USMO of `basis` (1 000 × 30), its ISR reading, and
      // the panel of the employee's entity, where the comparison key is read.
      usmo: '30000.0000',
      usmoIsrSubsidy: 'gross_of_tariff',
      panel: { tenantId: 't1', entityId: 'e-del-empleado' },
    });
    // Not the total, and not the aguinaldo, the vacation pay or its premium.
    expect(handed().payments).not.toBe(r.total);
  });

  it('returns its answer as `separation_isr`, and moves no amount and no total', async () => {
    conParametros({ rows: [VETERAN] });
    const r = await calculateFiniquito(DISMISSAL, CTX);
    expect(r.separation_isr).toEqual({ answeredBy: 'calculateSeparationIsr', payments: '113414.4000' });
    expect(r.total).toBe('146715.7699');
  });

  it('the USMO it hands over is the one `basis` reports, under the panel\'s 30.4 and net of subsidy', async () => {
    conParametros({ rows: [VETERAN] });
    panelAnswers({ usmo_days_per_month: '30.4', usmo_isr_subsidy: 'net_of_subsidy' });
    const r = await calculateFiniquito(DISMISSAL, CTX);
    expect(r.basis.last_ordinary_monthly_salary).toBe('30400.0000');
    expect(mockSeparationIsr).toHaveBeenCalledWith(
      expect.objectContaining({ usmo: '30400.0000', usmoIsrSubsidy: 'net_of_subsidy' })
    );
  });

  it('a resignation under fifteen years pays no premium, so the separation payments are zero', async () => {
    conParametros({ rows: [{ ...VETERAN, hire_date: '2014-07-16' }] });
    await calculateFiniquito({ ...DISMISSAL, termination_reason: 'renuncia' }, CTX);
    expect(handed().payments).toBe('0.0000');
  });

  it('a premium that could not be calculated is passed as null, never as zero', async () => {
    // No minimum wage at the termination date: the premium says «SIN CALCULAR».
    let i = 0;
    mockQuery.mockImplementation((sql?: unknown) =>
      Promise.resolve(
        typeof sql === 'string' && sql.includes('tax_parameters')
          ? { rows: [{ params: {} }] }
          : [{ rows: [VETERAN] }][i++] ?? { rows: [] }
      )
    );
    // Another date than the cases above: getTaxParameters caches by date.
    const r = await calculateFiniquito(
      { ...DISMISSAL, termination_date: '2026-05-29', last_paid_through: '2026-05-15' },
      CTX
    );
    expect(r.seniority_premium_note.key).toBe('payroll.finiquito.seniority_premium.not_calculated');
    expect(handed().payments).toBeNull();
    // MNE-001-1437: the total of a dismissal says the indemnity is not in it.
    expect(r.indemnity_note).toEqual({ key: 'payroll.finiquito.indemnity.not_included', params: { reason: 'despido' } });
  });
});

// ============================================================
// MNE-001-377 (#196): the cap of the seniority premium (LFT art. 486) is
// twice the minimum of the zone of the place of work. Fifteen years and a
// daily wage of 1 000: 180 days × 630.08 = 113 414.40 in the general zone,
// 180 × 881.74 = 158 713.20 at the northern border (2026: 315.04 and 440.87).
// ============================================================
describe('Finiquito MX — the minimum-wage zone', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockGetPolicy.mockReset();
    mockGetPolicyNumber.mockReset();
    panelPorDefecto();
  });

  const FIFTEEN_YEARS = { sbc: null, hire_date: '2011-03-01', annual_salary: '365000', entity_id: 'e-del-empleado' };
  // A date no other test uses: the tax parameters are cached by date, and this
  // block needs its own (with the border minimum).
  const TERMINATION = {
    employee_id: 'emp1', termination_date: '2026-04-30', last_paid_through: '2026-04-15',
    termination_reason: 'renuncia' as const,
  };

  function withZone(zone: Record<string, unknown> | null, params: Record<string, unknown> = {
    salario_minimo_general_diario: 315.04, salario_minimo_frontera_diario: 440.87,
  }): void {
    mockQuery.mockImplementation((sql?: unknown) => {
      const q = typeof sql === 'string' ? sql : '';
      if (q.includes('tax_parameters')) return Promise.resolve({ rows: [{ params }] });
      if (q.includes('minimum_wage_zone')) return Promise.resolve({ rows: zone ? [zone] : [] });
      if (q.includes('FROM employees')) return Promise.resolve({ rows: [FIFTEEN_YEARS] });
      return Promise.resolve({ rows: [] });
    });
  }

  it('an entity declared at the border caps with 2 × 440.87', async () => {
    withZone({ entity_zone: 'northern_border', entity_declared: true, employee_zone: null });
    const r = await calculateFiniquito(TERMINATION, CTX);
    expect(r.seniority_premium_amount).toBe('158713.2000');
    expect(r.seniority_premium_minimum_wage).toMatchObject({
      zone: 'northern_border', daily_amount: '440.87', declared_by: 'entity',
    });
    // The separation ISR (MNE-001-375) exempts the CAPPED premium, read after the zone.
    expect(mockSeparationIsr).toHaveBeenLastCalledWith(expect.objectContaining({ payments: '158713.2000' }));
  });

  it('an entity declared general caps with 2 × 315.04', async () => {
    withZone({ entity_zone: 'general', entity_declared: true, employee_zone: null });
    const r = await calculateFiniquito(TERMINATION, CTX);
    expect(r.seniority_premium_amount).toBe('113414.4000');
    expect(r.seniority_premium_minimum_wage.declared_by).toBe('entity');
  });

  it('the employee\'s zone wins in both directions', async () => {
    withZone({ entity_zone: 'general', entity_declared: true, employee_zone: 'northern_border' });
    expect((await calculateFiniquito(TERMINATION, CTX)).seniority_premium_amount).toBe('158713.2000');
    withZone({ entity_zone: 'northern_border', entity_declared: true, employee_zone: 'general' });
    const r = await calculateFiniquito(TERMINATION, CTX);
    expect(r.seniority_premium_amount).toBe('113414.4000');
    expect(r.seniority_premium_minimum_wage.declared_by).toBe('employee');
  });

  it('with no zone declared it uses the general minimum and says so, naming the command', async () => {
    withZone({ entity_zone: 'general', entity_declared: false, employee_zone: null });
    const r = await calculateFiniquito(TERMINATION, CTX);
    expect(r.seniority_premium_amount).toBe('113414.4000');
    expect(r.seniority_premium_minimum_wage.declared_by).toBeNull();
    expect(r.seniority_premium_minimum_wage.note).toMatch(/not declared/);
    expect(r.seniority_premium_minimum_wage.note).toMatch(/--minimum-wage-zone general\|northern_border/);
  });

  it('a border year without its minimum is NOT computed with the general one', async () => {
    withZone({ entity_zone: 'northern_border', entity_declared: true, employee_zone: null }, {
      salario_minimo_general_diario: 315.04,
    });
    // Another date, so the parameters are read again and not taken from the cache.
    const r = await calculateFiniquito({ ...TERMINATION, termination_date: '2026-07-31', last_paid_through: '2026-07-15' }, CTX);
    expect(r.seniority_premium_amount).toBe('0.0000');
    expect(r.seniority_premium_note.key).toBe('payroll.finiquito.seniority_premium.not_calculated');
    expect(r.seniority_premium_minimum_wage.daily_amount).toBeNull();
  });
});
