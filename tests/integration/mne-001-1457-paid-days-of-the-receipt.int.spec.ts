import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { getClient, query } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { calculatePayRun, createPayRun, type PayRunInput } from '../../src/services/payroll/common/pay-run-service.js';
import { setEmployeeFiscalData, terminateEmployee } from '../../src/services/payroll/common/employee-service.js';
import { generateAndStampCfdiNomina } from '../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../src/services/integrations/mexico/pac/pac-router.js';
import { validateAgainstPayrollComplementXsd } from '../../src/services/sat/cfdi40/official-xsd.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { DECISION_TABLE, DISCOUNTED, type Row } from '../payroll/mx/paid-days-decision-table.js';
import type { ConflictError, ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1457 (#329), against Postgres: from the run to NumDiasPagados.
//
// A worker hired on the 10th and paid six days of the fortnight of 1 to 15
// December 2026 got a receipt of 15 days. 550.00 a day. Every receipt but
// those of the decision table is held against the vendored nomina12.xsd.
// Synthetic data; the PAC is a spy and is never reached.
// ============================================================

type Line = Record<string, unknown>;
interface Employment { hired?: string; left?: string }

const wages = (days: number | undefined, amount: number): Line => ({ earning_type: 'salary', cfdi_clave_sat: '001', amount, ...(days === undefined ? {} : { days }) });
const discount = (from: string, days: number): Line => ({
  deduction_type: 'disability_leave', cfdi_clave_sat: '006', is_pre_tax: false, amount: days * 550,
  days, disability_type: '02', disability_from: from, disability_imss_certified: true,
});

describe('MNE-001-1457 · the payroll CFDI states the days it pays', () => {
  let f: Fixture;
  let hires = 0;
  const pac = vi.spyOn(pacRouter, 'stamp');
  const scope = () => entityScope(f.tenantId, f.entityId);

  async function newPeriod(start: string, end: string): Promise<string> {
    const [id, scheduleId] = [uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId, `fortnight ${scheduleId}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4, $5, $5, 2026, 'draft')`,
      [id, f.tenantId, scheduleId, start, end]
    );
    return id;
  }

  async function hire({ hired = '2025-01-06', left }: Employment = {}): Promise<string> {
    const id = uuidv4();
    hires += 1;
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, second_last_name,
         hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto, tipo_contrato_sat, tipo_regimen_sat,
         work_state, salary_type, currency_code, postal_code)
       VALUES ($1, $2, $3, $4, 'INGRID', 'XODAR', 'JIMENEZ', $5, 'active', 'MX', 'XOJI740919U48', 'XOJI740919MQTDMN01',
         $6, '330.0000', '01', '01', '02', 'QUE', 'salary', 'MXN', '76028')`,
      [id, f.tenantId, f.entityId, `D-${hires}`, hired, String(hires).padStart(11, '5')]
    );
    if (left) await terminateEmployee(id, left, 'resignation', scope());
    return id;
  }

  interface Paid extends Employment {
    employee?: string;
    earnings: Line[];
    deductions?: Line[];
    run?: 'regular' | 'bonus';
    period?: [string, string];
  }
  /** The paycheck of each worker of one approved run. */
  async function calculatedRun(
    inputs: PayRunInput['employee_inputs'], run: 'regular' | 'bonus', period: [string, string]
  ): Promise<Map<string, string>> {
    const input: PayRunInput = {
      tenant_id: f.tenantId, pay_period_id: await newPeriod(...period), created_by: f.userId, run_type: run, employee_inputs: inputs,
    };
    const runId = await createPayRun(input, scope());
    await calculatePayRun(runId, input, scope());
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const { rows } = await query<{ id: string; employee_id: string }>(
      'SELECT id, employee_id FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2', [runId, f.tenantId]
    );
    return new Map(rows.map((r) => [r.employee_id, r.id]));
  }
  async function calculated({ employee, earnings, deductions = [], run = 'regular', period = ['2026-12-01', '2026-12-15'], ...employment }: Paid) {
    const id = employee ?? await hire(employment);
    return (await calculatedRun([{ employee_id: id, earnings: earnings as never, deductions: deductions as never }], run, period)).get(id)!;
  }

  const attribute = (xml: string, name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(xml)?.[1];
  const xmlOf = async (paycheckId: string): Promise<string> =>
    (await generateAndStampCfdiNomina(paycheckId, { tenantId: f.tenantId, userId: f.userId }, scope())).xml;
  /** The receipt of a paycheck, valid against the schema of the complement. */
  async function stamped(paycheckId: string): Promise<string> {
    const xml = await xmlOf(paycheckId);
    const complement = /<nomina12:Nomina [\s\S]*<\/nomina12:Nomina>/.exec(xml)![0]
      .replace('<nomina12:Nomina ', '<nomina12:Nomina xmlns:nomina12="http://www.sat.gob.mx/nomina12" ');
    expect(validateAgainstPayrollComplementXsd(complement).errors).toEqual([]);
    return xml;
  }
  const daysOf = async (paid: Paid): Promise<string | undefined> => attribute(await stamped(await calculated(paid)), 'NumDiasPagados');

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1457 · paid days');
    await query(
      `UPDATE legal_entities SET tax_id = 'EKU9003173C9', tax_regime = '601', tax_postal_code = '42501',
              imss_registro_patronal = 'B5510768100' WHERE id = $1 AND tenant_id = $2`,
      [f.entityId, f.tenantId]
    );
    // After the registration: the premium is recorded for the registration in force.
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await loadClassOneRiskPremium(f.tenantId, f.entityId);
    pac.mockResolvedValue({
      uuid: uuidv4(), xml_timbrado: '', cadena_original: '', fecha_timbrado: new Date(), no_certificado_sat: '0000', sello_sat: '',
      provider_used: 'test', simulado: false,
    } as never);
  }, 180_000);
  afterAll(() => pac.mockRestore());

  it.each<[string, string, Paid]>([
    ['a whole fortnight', '15', { earnings: [wages(15, 8250)] }],
    ['a whole fortnight whose line states no days', '15', { earnings: [wages(undefined, 8250)] }],
    ['hired on the 10th', '6', { hired: '2026-12-10', earnings: [wages(6, 3300)] }],
    ['hired on the 10th, and the line states no days', '6', { hired: '2026-12-10', earnings: [wages(undefined, 3300)] }],
    ['hired on the 10th, and the line was typed for the whole period', '6', { hired: '2026-12-10', earnings: [wages(15, 3300)] }],
    ['left on the 4th', '4', { left: '2026-12-04', earnings: [wages(undefined, 2200)] }],
    ['hired on the 3rd and left on the 9th', '7', { hired: '2026-12-03', left: '2026-12-09', earnings: [wages(undefined, 3850)] }],
    ['three unpaid absences, stated on the line', '12', { earnings: [wages(12, 6600)] }],
    ['a fortnight of 16 days agreed at 15', '15', { period: ['2026-12-16', '2026-12-31'], earnings: [wages(15, 8250)] }],
    ['five days discounted', '10', { earnings: [wages(undefined, 8250)], deductions: [discount('2026-12-04', 5)] }],
    ['five days discounted, already out of the line', '10', { earnings: [wages(10, 8250)], deductions: [discount('2026-12-04', 5)] }],
    ['hired on the 10th, with two days discounted', '4', { hired: '2026-12-10', earnings: [wages(6, 3300)], deductions: [discount('2026-12-11', 2)] }],
    ['a leave that starts before the hire date', '4', { hired: '2026-12-10', earnings: [wages(6, 3300)], deductions: [discount('2026-12-08', 4)] }],
    ['a vacation premium and overtime over the same days', '6', {
      hired: '2026-12-10',
      earnings: [
        wages(6, 3300), { earning_type: 'prima_vacacional', amount: 200, days: 6 },
        { earning_type: 'overtime', amount: 300, hours: 2, days: 1, overtime_week: '2026-12-07' },
      ],
    }],
  ])('%s: %s', async (_case, days, paid) => {
    expect(await daysOf(paid)).toBe(days);
  });

  // Every receipt of the table is a worker of ONE run, and what is compared is the number its XML states.
  // Not held against the schema: 288 runs of xmllint take minutes, and the cases above hold the document.
  it.each<[string, keyof Row['days'], Employment, boolean]>([
    ['the employment covers the whole period', 'whole', {}, false],
    ['the same, with the lines in the reverse order', 'whole', {}, true],
    ['hired on the 10th', 'part', { hired: '2026-12-10' }, false],
    ['hired on the 10th, in the reverse order', 'part', { hired: '2026-12-10' }, true],
    ['paid after leaving on 30 November', 'none', { left: '2026-11-30' }, false],
    ['paid after leaving on 30 November, in the reverse order', 'none', { left: '2026-11-30' }, true],
  ])('the decision table, in the XML: %s', async (_case, cover, employment, reversed) => {
    const inputs = new Map<string, { employee_id: string; earnings: never; deductions: never }>();
    for (const r of DECISION_TABLE) {
      inputs.set(r.receipt, {
        employee_id: await hire(employment),
        earnings: (reversed ? [...r.earnings].reverse() : r.earnings) as never,
        deductions: (r.discounted ? [discount(DISCOUNTED.from, DISCOUNTED.days)] : []) as never,
      });
    }
    const PERIOD: [string, string] = ['2026-12-01', '2026-12-15'];
    const taken = DECISION_TABLE.filter((r) => r.days[cover] !== null).map((r) => inputs.get(r.receipt)!);
    const paychecks = await calculatedRun(taken, 'regular', PERIOD);
    const stated: Record<string, string | undefined> = {};
    for (const r of DECISION_TABLE) {
      const input = inputs.get(r.receipt)!;
      stated[r.receipt] = r.days[cover] === null
        ? await calculatedRun([input], 'regular', PERIOD).then(() => 'taken', (e: unknown) => (e as ValidationError).messageKey?.key)
        : attribute(await xmlOf(paychecks.get(input.employee_id)!), 'NumDiasPagados');
    }
    expect(stated).toEqual(Object.fromEntries(DECISION_TABLE.map((r) => [
      r.receipt, r.days[cover] === null ? 'error.VALIDATION_ERROR.payroll.paid_days_contradicted' : String(r.days[cover]),
    ])));
  });

  it('left on the 5th and hired again on the 10th: a record and a receipt of each employment, 5 and 6 days', async () => {
    expect(await daysOf({ left: '2026-12-05', earnings: [wages(undefined, 2750)] })).toBe('5');
    expect(await daysOf({ hired: '2026-12-10', earnings: [wages(undefined, 3300)] })).toBe('6');
    // One record whose end is older than its hire date: the employment in force counts.
    expect(await daysOf({ hired: '2026-12-10', left: '2026-12-05', earnings: [wages(undefined, 3300)] })).toBe('6');
  });

  // The payment approved is the one the receipt states, whatever is recorded of the person before the PAC.
  it.each<[string, string, Line]>([
    ['a paid leave of the 1st to the 5th', '5', {
      earning_type: 'social_welfare', cfdi_clave_sat: '014', amount: 2750,
      days: 5, disability_type: '02', disability_from: '2026-12-01', disability_imss_certified: true,
    }],
    ['the wages of the fortnight', '15', wages(15, 8250)],
  ])('%s: %s days, though an end is recorded after the approval', async (_case, days, line) => {
    const left = async (day: string): Promise<string> => {
      const employee = await hire();
      const id = await calculated({ employee, earnings: [line] });
      await terminateEmployee(employee, day, 'resignation', scope());
      return stamped(id);
    };
    for (const day of ['2026-12-05', '2026-12-02', '2026-11-30']) {
      const xml = await left(day);
      expect([day, attribute(xml, 'NumDiasPagados')]).toEqual([day, days]);
      if (line.cfdi_clave_sat === '014') expect(attribute(xml, 'DiasIncapacidad')).toBe(days);
    }
  });

  // A paycheck of an earlier version: its calculation recorded no dates of the employment.
  const ofAnEarlierVersion = async (id: string): Promise<string> => {
    await query(
      `UPDATE paychecks SET calculation_details = calculation_details - 'employment_dates' WHERE id = $1 AND tenant_id = $2`, [id, f.tenantId]
    );
    return id;
  };
  const paidLeave = (from: string, days: number): Line => ({
    earning_type: 'social_welfare', cfdi_clave_sat: '014', amount: days * 550,
    days, disability_type: '02', disability_from: from, disability_imss_certified: true,
  });
  /** NumDiasPagados, or the key of a refusal that sent nothing to the PAC and wrote nothing. */
  async function statedOrRefused(id: string): Promise<string | undefined> {
    const sent = pac.mock.calls.length;
    try {
      return attribute(await stamped(id), 'NumDiasPagados');
    } catch (error) {
      expect(pac.mock.calls).toHaveLength(sent);
      const { rows } = await query('SELECT cfdi_uuid, cfdi_status FROM paychecks WHERE id = $1 AND tenant_id = $2', [id, f.tenantId]);
      expect(rows).toEqual([{ cfdi_uuid: null, cfdi_status: null }]);
      return (error as ConflictError).messageKey?.key;
    }
  }
  const REFUSED = 'payrun.cfdi.employment_end_unproven';
  const ENDS = ['2026-12-20', '2026-12-15', '2026-12-10', '2026-12-05', '2026-11-30'] as const;

  // Wages of the 1st to the 10th and a paid leave of the 11th to the 15th: 15 days, stated so or not at all.
  it.each<[string, 'after' | 'before', boolean, string[]]>([
    ['recorded after the calculation, which kept its dates', 'after', true, ['15', '15', '15', '15', '15']],
    // Whatever the end is today, one before the 10th may have been there: then it pays fewer than 15.
    ['recorded after the calculation of an earlier version', 'after', false, [REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]],
    // The calculation knew the end: wages of 10 days cannot be paid of an employment of 5.
    ['recorded before the calculation, which kept its dates', 'before', true, ['15', '15', '15', '10', '15']],
    // Nothing stored says it was: the time of a write is not that of its commit.
    ['recorded before the calculation of an earlier version', 'before', false, [REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]],
  ])('wages of 10 days and a paid leave of 5, the end %s', async (_case, when, kept, days) => {
    for (const reversed of [false, true]) {
      const lines = [wages(10, 5500), paidLeave('2026-12-11', 5)];
      const stated: (string | undefined)[] = [];
      for (const day of ENDS) {
        const employee = await hire(when === 'before' ? { left: day } : {});
        const id = await calculated({ employee, earnings: reversed ? [...lines].reverse() : lines });
        if (!kept) await ofAnEarlierVersion(id);
        if (when === 'after') await terminateEmployee(employee, day, 'resignation', scope());
        stated.push(await statedOrRefused(id));
      }
      expect(stated).toEqual(days);
    }
  });

  it.each<[string, string, Line[], string]>([
    ['a paid leave alone', '2026-12-02', [paidLeave('2026-12-01', 5)], '5'],
    ['wages of the one day that any employment covers', '2026-12-05', [wages(1, 550)], '1'],
    ['wages of three days, which an end on the 2nd would cut', '2026-12-05', [wages(3, 1650)], REFUSED],
    ['wages of the fortnight', '2026-12-05', [wages(15, 8250)], REFUSED],
    ['wages with no days', '2026-12-05', [wages(undefined, 8250)], REFUSED],
    ['wages with no days', '2026-11-30', [wages(undefined, 8250)], REFUSED],
  ])('an earlier version, and an end recorded after it: %s, left on %s', async (_case, day, lines, answer) => {
    const employee = await hire();
    const id = await ofAnEarlierVersion(await calculated({ employee, earnings: lines }));
    await terminateEmployee(employee, day, 'resignation', scope());
    expect(await statedOrRefused(id)).toBe(answer);
  });

  it('an earlier version: the refusal names the figures, another date proves nothing, and any other change of the employee counts only if there is an end', async () => {
    const employee = await hire();
    const id = await ofAnEarlierVersion(await calculated({ employee, earnings: [wages(undefined, 8250)] }));
    await terminateEmployee(employee, '2026-12-04', 'resignation', scope());
    const refusal = await stamped(id).then(() => null, (e: unknown) => e as ConflictError);
    expect(refusal).toMatchObject({
      statusCode: 409, messageKey: { key: REFUSED, params: { id, left: '2026-12-04', days: 4, fewest: 1, most: 15 } },
    });
    await terminateEmployee(employee, '2026-12-28', 'resignation', scope());
    expect(await statedOrRefused(id)).toBe(REFUSED);

    // Hired inside the period and never left: the hire date is not rewritten, so its 6 days are proven.
    const hired = await hire({ hired: '2026-12-10' });
    const other = await ofAnEarlierVersion(await calculated({ employee: hired, earnings: [wages(undefined, 3300)] }));
    await setEmployeeFiscalData(hired, { postal_code: '76030' }, scope(), { userId: f.userId });
    expect(attribute(await stamped(other), 'NumDiasPagados')).toBe('6');

    // The end known to the calculation, and the employee edited later: nothing says which came first.
    const left = await hire({ left: '2026-12-04' });
    const third = await ofAnEarlierVersion(await calculated({ employee: left, earnings: [wages(undefined, 2200)] }));
    await setEmployeeFiscalData(left, { postal_code: '76030' }, scope(), { userId: f.userId });
    expect(await statedOrRefused(third)).toBe(REFUSED);
  });

  // The end known to the calculation, and another one written over it before the stamp.
  it.each<[string, Line[], string, string]>([
    ['wages with no days', [wages(undefined, 2200)], '2026-12-04', '4'],
    ['two wage lines of 3 and 5 days', [wages(3, 1650), { ...wages(5, 2750), earning_type: 'hourly' }], '2026-12-06', '6'],
    ['wages with no days, of a person who had left before the period', [wages(undefined, 550)], '2026-11-30', '1'],
  ])('an end corrected after the calculation: %s', async (_case, lines, first, days) => {
    for (const second of ['2026-12-28', '2026-12-15', '2026-12-08', '2026-11-28', first]) {
      const answers: (string | undefined)[] = [];
      for (const kept of [true, false]) {
        const employee = await hire({ left: first });
        const id = await calculated({ employee, earnings: lines });
        if (!kept) await ofAnEarlierVersion(id);
        await terminateEmployee(employee, second, 'resignation', scope());
        answers.push(await statedOrRefused(id));
      }
      expect([second, ...answers]).toEqual([second, days, REFUSED]);
    }
  });

  // One session writes an end and has not committed; the other calculates with the one before it. NOW() is when a transaction
  // began, so the writer's `updated_at` is older than the paycheck, though its end was in force only after it.
  it.each<[string, boolean, string]>([
    ['its dates were kept', true, '4'],
    ['a paycheck of an earlier version', false, REFUSED],
  ])('the end is moved from the 4th to the 28th in a transaction still open while the run is calculated: %s', async (_case, kept, answer) => {
    const employee = await hire({ left: '2026-12-04' });
    const writer = await getClient();
    let id: string;
    try {
      await writer.query('BEGIN');
      const moved = await writer.query(
        `UPDATE employees SET termination_date = '2026-12-28', updated_at = NOW() WHERE id = $1 AND tenant_id = $2 AND entity_id = $3`,
        [employee, f.tenantId, f.entityId]
      );
      expect(moved.rowCount).toBe(1);
      id = await calculated({ employee, earnings: [wages(undefined, 2200)] });
      await writer.query('COMMIT');
    } catch (error) {
      await writer.query('ROLLBACK');
      throw error;
    } finally {
      writer.release();
    }
    if (!kept) await ofAnEarlierVersion(id);
    const { rows } = await query(
      `SELECT to_char(e.termination_date, 'YYYY-MM-DD') AS left, e.updated_at < p.created_at AS older
         FROM paychecks p JOIN employees e ON e.id = p.employee_id WHERE p.id = $1 AND p.tenant_id = $2`, [id, f.tenantId]
    );
    expect(rows).toEqual([{ left: '2026-12-28', older: true }]);
    expect(await statedOrRefused(id)).toBe(answer);
  });

  const UNDER_A_CENT = 'error.VALIDATION_ERROR.payroll.cfdi_perceptions_refused';
  /** The amount of the leave lines of a paycheck already stored, as a version that took any amount left them. */
  const storeLeaveOf = async (id: string, table: 'paycheck_earnings' | 'paycheck_deductions', from: string, amount: string): Promise<string> => {
    const parts = table === 'paycheck_earnings' ? ', isr_taxable_amount = 0, isr_exempt_amount = $2' : '';
    const { rowCount } = await query(
      `UPDATE ${table} SET amount = $2${parts} WHERE paycheck_id = $1 AND disability_from = $3::date
          AND EXISTS (SELECT 1 FROM paychecks p WHERE p.id = $1 AND p.tenant_id = $4)`, [id, amount, from, f.tenantId]
    );
    expect(rowCount).toBe(1);
    return id;
  };

  it('a leave under a cent already stored is refused before the PAC, and from half a cent its days are in the count and in its node', async () => {
    const one = async (amount: string) => storeLeaveOf(
      await calculated({ earnings: [wages(3, 1650), paidLeave('2026-12-04', 5)] }), 'paycheck_earnings', '2026-12-04', amount
    );
    expect(await statedOrRefused(await one('0.0049'))).toBe(UNDER_A_CENT);
    const xml = await xmlOf(await one('0.0050'));
    expect([attribute(xml, 'NumDiasPagados'), attribute(xml, 'DiasIncapacidad'), attribute(xml, 'ImporteMonetario')]).toEqual(['8', '5', '0.01']);

    // Beside another leave that does pay, on the side of the discounts too.
    const two = await calculated({ earnings: [wages(3, 1650), paidLeave('2026-12-04', 5), paidLeave('2026-12-10', 1)] });
    expect(await statedOrRefused(await storeLeaveOf(two, 'paycheck_earnings', '2026-12-04', '0.0049'))).toBe(UNDER_A_CENT);
    const less = await calculated({ earnings: [wages(undefined, 8250)], deductions: [discount('2026-12-04', 5)] });
    expect(await statedOrRefused(await storeLeaveOf(less, 'paycheck_deductions', '2026-12-04', '0.0049'))).toBe(UNDER_A_CENT);
  });

  // No run in these two states is calculated again, and a leave the person took is not left out of the receipt.
  it.each(['approved', 'paid'] as const)('the refusal of a leave under a cent says a way out that a run already %s has, in both languages', async (status) => {
    const id = await storeLeaveOf(
      await calculated({ earnings: [wages(3, 1650), paidLeave('2026-12-04', 5)] }), 'paycheck_earnings', '2026-12-04', '0.0049'
    );
    await query(
      `UPDATE pay_runs SET status = $3 WHERE tenant_id = $2 AND id = (SELECT pay_run_id FROM paychecks WHERE id = $1 AND tenant_id = $2)`,
      [id, f.tenantId, status]
    );
    const refusal = await stamped(id).then(() => null, (e: unknown) => e as ValidationError);
    const said = (language: 'en' | 'es') => refusal!.localized(language);
    expect(said('en')).toContain('This system cannot issue this receipt: issue it outside, with that leave and its amount');
    expect(said('en')).not.toMatch(/calculate the run again|without the line/);
    expect(said('es')).toContain('Este sistema no puede emitir este recibo: emítelo por fuera, con esa incapacidad y su importe');
    expect(said('es')).not.toMatch(/la corrida se calcula de nuevo|sin la línea/);
    expect(await statedOrRefused(id)).toBe(UNDER_A_CENT);
    await storeLeaveOf(id, 'paycheck_earnings', '2026-12-04', '0.0050');
    expect(await statedOrRefused(id)).toBe('8');
  });

  it('the calculation takes no leave under a cent, and writes nothing', async () => {
    const employee = await hire();
    await expect(calculated({ employee, earnings: [wages(3, 1650), { ...paidLeave('2026-12-04', 5), amount: 0.0049 }] })).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.payroll.disability_leave_refused' }, details: { refused: ['payroll.leave.amount'] },
    });
    expect((await query('SELECT 1 FROM paychecks WHERE employee_id = $1 AND tenant_id = $2', [employee, f.tenantId])).rows).toEqual([]);
    const id = await calculated({ employee, earnings: [wages(3, 1650), { ...paidLeave('2026-12-04', 5), amount: 0.005 }] });
    const xml = await xmlOf(id);
    expect([attribute(xml, 'NumDiasPagados'), attribute(xml, 'DiasIncapacidad')]).toEqual(['8', '5']);
  });

  // Wages of 2 or 3 days beside overtime that was worked on more: 6 hours on 3 days of each week.
  const CONTRADICTED = 'error.VALIDATION_ERROR.payroll.paid_days_contradicted';
  const REFUSED_AT_THE_STAMP = 'payrun.cfdi.paid_days_contradicted';
  const week = (first: string): Line => ({ earning_type: 'overtime', amount: 825, hours: 6, days: 3, overtime_week: first });
  const [WEEK_1, WEEK_2, WEEK_BEFORE] = [week('2026-12-01'), week('2026-12-08'), week('2026-11-24')];
  const sundays = (...days: number[]): Line[] => days.map((n) => ({ earning_type: 'sunday_premium', amount: n * 137.5, days: n }));
  const hourly = (days: number): Line => ({ earning_type: 'hourly', amount: days * 550, days });
  const FROM_THE_11TH = paidLeave('2026-12-11', 5);
  /** The days of the salary line and the other lines; the days stated, and those proven when they are more. */
  const PROVEN: [string, number, Line[], number, number | null][] = [
    ['wages of 2, one week', 2, [WEEK_1], 2, 3],
    ['wages of 3, two weeks', 3, [WEEK_1, WEEK_2], 3, 6],
    ['wages of 1, two Sundays', 1, sundays(2), 1, 2],
    ['wages of 1, a line for each of two Sundays', 1, sundays(1, 1), 1, 2],
    ['wages of 3, one week, two Sundays', 3, [WEEK_1, ...sundays(2)], 3, 4],
    ['wages of 3, one week, a line for each of two Sundays', 3, [WEEK_1, ...sundays(1, 1)], 3, 4],
    ['wages of 1, hours of 2, one week, a paid leave of 5', 1, [hourly(2), WEEK_1, FROM_THE_11TH], 5, 8],
    ['wages of 3, hours of 5, one week', 3, [hourly(5), WEEK_1], 1, 5],
    ['wages of 3, one week, a paid leave of 5', 3, [WEEK_1, FROM_THE_11TH], 8, null],
    ['wages of 3, one week, one Sunday', 3, [WEEK_1, ...sundays(1)], 3, null],
    ['wages of 4, one week, two Sundays', 4, [WEEK_1, ...sundays(2)], 4, null],
    ['wages of 4, one week, a line for each of two Sundays', 4, [WEEK_1, ...sundays(1, 1)], 4, null],
    ['wages of 6, two weeks', 6, [WEEK_1, WEEK_2], 6, null],
    ['wages of 12, one week', 12, [WEEK_1], 12, null],
    ['wages of 3, a week of the period and one before it', 3, [WEEK_1, WEEK_BEFORE], 3, null],
  ];

  it.each(PROVEN)('%s: calculated and stamped, or refused before anything is written', async (_case, days, others, says, proven) => {
    for (const reversed of [false, true]) {
      const lines = [wages(days, days * 550), ...others];
      const employee = await hire();
      const answer = await calculated({ employee, earnings: reversed ? [...lines].reverse() : lines })
        .then(async (id) => attribute(await stamped(id), 'NumDiasPagados'), (e: unknown) => e as ValidationError);
      if (proven === null) {
        expect(answer).toBe(String(says));
        continue;
      }
      expect(answer).toMatchObject({ messageKey: { key: CONTRADICTED, params: { stated: says, proven } } });
      expect((await query('SELECT 1 FROM paychecks WHERE employee_id = $1 AND tenant_id = $2', [employee, f.tenantId])).rows).toEqual([]);
    }
  });

  // Approved by a version that took the lines: stored with the days of the whole period, and then those.
  it.each(PROVEN)('%s: approved by an earlier version, stamped or refused before the PAC, with its dates kept or not', async (_case, days, others, says, proven) => {
    for (const [reversed, kept] of [[false, true], [true, true], [false, false]]) {
      const lines = [wages(15, days * 550), ...others];
      const id = await calculated({ earnings: reversed ? [...lines].reverse() : lines });
      const { rowCount } = await query(
        `UPDATE paycheck_earnings SET days = $2 WHERE paycheck_id = $1 AND earning_type = 'salary'
            AND EXISTS (SELECT 1 FROM paychecks p WHERE p.id = $1 AND p.tenant_id = $3)`, [id, days, f.tenantId]
      );
      expect(rowCount).toBe(1);
      if (!kept) await ofAnEarlierVersion(id);
      expect(await statedOrRefused(id)).toBe(proven === null ? String(says) : REFUSED_AT_THE_STAMP);
      if (proven === null) continue;
      const refusal = await stamped(id).then(() => null, (e: unknown) => e as ConflictError);
      expect(refusal).toMatchObject({ statusCode: 409, messageKey: { params: { id, stated: says, proven } } });
      expect(refusal!.localized('es')).toContain('emítelo por fuera, con los días que se pagaron');
    }
  });

  // Wages of one day are 1 whatever the end is. The overtime of the 8th fits with no end, and with one of the 5th it does not:
  // which of them the calculation read is not known, so nothing says that the figure is false.
  it('an earlier version, and an end recorded after it: refused only when no end the calculation could have read agrees with the lines', async () => {
    const stated: (string | undefined)[] = [];
    for (const days of [1, 3]) {
      const employee = await hire();
      const id = await ofAnEarlierVersion(await calculated({ employee, earnings: [wages(3, 550), { ...WEEK_2, days }] }));
      await query(
        `UPDATE paycheck_earnings SET days = 1 WHERE paycheck_id = $1 AND earning_type = 'salary'
            AND EXISTS (SELECT 1 FROM paychecks p WHERE p.id = $1 AND p.tenant_id = $2)`, [id, f.tenantId]
      );
      await terminateEmployee(employee, '2026-12-05', 'resignation', scope());
      stated.push(await statedOrRefused(id));
    }
    expect(stated).toEqual(['1', REFUSED_AT_THE_STAMP]);
  });

  // The hours paid triple of a week before the period: the refusal says to state the week, and with it the receipt goes through.
  it('triple hours paid late: refused with no week, and with it calculated over REST, stored and stamped, with nothing reclassified', async () => {
    const employee = await hire();
    // Nine double hours of that week, the most of LFT art. 66: the triple ones are the ones over it, and are not counted again.
    const double: Line = { earning_type: 'overtime', amount: 1237.5, hours: 9, days: 3, overtime_week: '2026-11-24' };
    const triple: Line = { earning_type: 'overtime_triple', amount: 1237.5, hours: 6, days: 3 };
    const input = { tenant_id: f.tenantId, pay_period_id: await newPeriod('2026-12-01', '2026-12-15'), created_by: f.userId, run_type: 'regular' as const, employee_inputs: [] };
    const runId = await createPayRun(input, scope());
    const server = await levantar([['/payroll', payrollRouter]], sesionDe(f));
    try {
      const calculate = (line: Line) => pedir(server, 'POST', `/payroll/pay-runs/${runId}/calculate`, {
        employee_inputs: [{ employee_id: employee, earnings: [wages(2, 1100), double, line] }],
      });
      const refused = await calculate(triple);
      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.body)).toContain('el recibo diría 2 días pagados, y sus líneas prueban 3 o más');
      expect((await query('SELECT 1 FROM paychecks WHERE employee_id = $1 AND tenant_id = $2', [employee, f.tenantId])).rows).toEqual([]);
      expect((await calculate({ ...triple, overtime_week: '2026-11-24' })).status).toBe(200);
    } finally {
      await server.cerrar();
    }
    await query(`UPDATE pay_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2`, [runId, f.tenantId]);
    const { rows } = await query<{ id: string; type: string; week: string; exempt: string; taxed: string }>(
      `SELECT p.id, e.earning_type AS type, e.overtime_week::text AS week,
              e.isr_exempt_amount::numeric(14,2)::text AS exempt, e.isr_taxable_amount::numeric(14,2)::text AS taxed
         FROM paychecks p JOIN paycheck_earnings e ON e.paycheck_id = p.id
        WHERE p.pay_run_id = $1 AND p.tenant_id = $2 AND e.earning_type <> 'salary' ORDER BY e.earning_type COLLATE "C"`, [runId, f.tenantId]
    );
    expect(rows.map(({ id: _id, ...row }) => row)).toEqual([
      { type: 'overtime', week: '2026-11-24', exempt: '618.75', taxed: '618.75' },
      { type: 'overtime_triple', week: '2026-11-24', exempt: '0.00', taxed: '1237.50' },
    ]);
    const xml = await stamped(rows[0].id);
    expect(attribute(xml, 'NumDiasPagados')).toBe('2');
    const nodes = [...xml.matchAll(/<nomina12:HorasExtra [^>]*>/g)].map(([node]) => ['Dias', 'TipoHoras', 'HorasExtra', 'ImportePagado'].map((a) => attribute(node, a)));
    expect(nodes.sort()).toEqual([['3', '01', '9', '1237.50'], ['3', '02', '6', '1237.50']]);
  });

  it('triple hours of a week, paid in another run, do not count against the double ones of that week', async () => {
    const employee = await hire();
    const period = await newPeriod('2026-12-01', '2026-12-15');
    const run = async (run_type: 'regular' | 'off_cycle', earnings: Line[]) => {
      const input = {
        tenant_id: f.tenantId, pay_period_id: period, created_by: f.userId, run_type,
        employee_inputs: [{ employee_id: employee, earnings }] as unknown as PayRunInput['employee_inputs'],
      };
      const id = await createPayRun(input, scope());
      return calculatePayRun(id, input, scope());
    };
    const line = (earning_type: string, hours: number): Line => ({ earning_type, amount: hours * 137.5, hours, days: 3, overtime_week: '2026-12-01' });
    await run('regular', [wages(6, 3300), line('overtime_triple', 6)]);
    // LFT art. 66: nine double hours in 2026, whatever was paid triple over them; a tenth is refused as before.
    await expect(run('off_cycle', [line('overtime', 10)])).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.payroll.overtime_week_over_limit' } });
    await run('off_cycle', [line('overtime', 9)]);
  });

  it('the refusal says the way out for triple hours of an earlier week, in both languages', async () => {
    const refusal = await calculated({ earnings: [wages(2, 1100), { earning_type: 'overtime_triple', amount: 1237.5, hours: 6, days: 3 }] })
      .then(() => null, (e: unknown) => e as ValidationError);
    expect(refusal!.localized('en')).toContain('If the overtime, double or triple, was worked before the pay period, say its week in `overtime_week`');
    expect(refusal!.localized('es')).toContain('Si las horas extra, dobles o triples, se trabajaron antes del periodo, di su semana en `overtime_week`');
  });

  it('the dates kept are of ordinary receipts only, and no answer carries them', async () => {
    const lines = {
      ordinary: [wages(6, 3300)], extraordinary: [{ earning_type: 'aguinaldo', cfdi_clave_sat: '002', amount: 3025 }],
    };
    const ordinary = await calculated({ hired: '2026-12-10', earnings: lines.ordinary });
    const old = await ofAnEarlierVersion(await calculated({ earnings: lines.ordinary }));
    const extraordinary = await calculated({ run: 'bonus', earnings: lines.extraordinary });
    // A bonus calculated while the dates were kept in every receipt, and a row with no details at all.
    const kept = await calculated({ run: 'bonus', earnings: lines.extraordinary });
    await query(
      `UPDATE paychecks SET calculation_details = calculation_details || '{"employment_dates": {"hired": "2025-01-06", "terminated": null}}'
        WHERE id = $1 AND tenant_id = $2`, [kept, f.tenantId]
    );
    const bare = await calculated({ earnings: lines.ordinary });
    await query('UPDATE paychecks SET calculation_details = NULL WHERE id = $1 AND tenant_id = $2', [bare, f.tenantId]);

    const row = async (id: string) =>
      (await query<{ pay_run_id: string; calculation_details: Record<string, unknown> | null }>(
        'SELECT * FROM paychecks WHERE id = $1 AND tenant_id = $2', [id, f.tenantId]
      )).rows[0];
    expect((await row(ordinary)).calculation_details!.employment_dates).toEqual({ hired: '2026-12-10', terminated: null });
    for (const id of [old, extraordinary]) expect((await row(id)).calculation_details).not.toHaveProperty('employment_dates');

    const server = await levantar([['/payroll', payrollRouter]], sesionDe(f));
    try {
      for (const id of [ordinary, old, extraordinary, kept, bare]) {
        const stored = await row(id);
        const details = stored.calculation_details && { ...stored.calculation_details };
        delete details?.employment_dates;
        const whole = JSON.parse(JSON.stringify({ ...stored, calculation_details: details })) as Record<string, unknown>;
        const one = await pedir(server, 'GET', `/payroll/paychecks/${id}`);
        expect(one.body.data).toMatchObject(whole);
        const run = await pedir(server, 'GET', `/payroll/pay-runs/${stored.pay_run_id}`);
        expect((run.body.data as { paychecks: unknown[] }).paychecks).toEqual([whole]);
        for (const answer of [one, run]) {
          expect(answer.status).toBe(200);
          expect(JSON.stringify(answer.body)).not.toContain('employment_dates');
        }
      }
    } finally {
      await server.cerrar();
    }
  });

  it('only the days change: the dates of the payment are the period\'s, and every amount is the paycheck\'s', async () => {
    const id = await calculated({ hired: '2026-12-10', earnings: [wages(6, 3300)] });
    const { rows: [stored] } = await query<Record<'gross' | 'isr' | 'worker' | 'net', string>>(
      `SELECT gross_earnings::numeric(14,2)::text AS gross, GREATEST(0, isr_withheld - subsidio_empleo)::numeric(14,2)::text AS isr,
              imss_employee::numeric(14,2)::text AS worker, net_pay::numeric(14,2)::text AS net
         FROM paychecks WHERE id = $1 AND tenant_id = $2`,
      [id, f.tenantId]
    );
    const xml = await stamped(id);
    expect(Object.fromEntries(['FechaInicialPago', 'FechaFinalPago', 'FechaInicioRelLaboral', 'Antigüedad'].map((a) => [a, attribute(xml, a)]))).toEqual({
      FechaInicialPago: '2026-12-01', FechaFinalPago: '2026-12-15', FechaInicioRelLaboral: '2026-12-10', 'Antigüedad': 'P5D',
    });
    expect(stored.gross).toBe('3300.00');
    expect(attribute(xml, 'TotalPercepciones')).toBe(stored.gross);
    expect(attribute(xml, 'Total')).toBe(stored.net);
    expect(attribute(xml, 'TotalImpuestosRetenidos') ?? '0.00').toBe(stored.isr);
    expect(/TipoDeduccion="001"[^>]* Importe="([^"]*)"/.exec(xml)?.[1]).toBe(stored.worker);
  });

  // 844.26 of ISR and 117.56 of quotas: worked by hand in mne-001-1273-leave-readings.int.spec.ts.
  it('a whole fortnight keeps its perceptions, ISR and quotas to the cent', async () => {
    const xml = await stamped(await calculated({ earnings: [wages(15, 8250)] }));
    expect(attribute(xml, 'TotalPercepciones')).toBe('8250.00');
    expect(attribute(xml, 'TotalImpuestosRetenidos')).toBe('844.26');
    expect(/TipoDeduccion="001"[^>]* Importe="([^"]*)"/.exec(xml)?.[1]).toBe('117.56');
    expect(attribute(xml, 'Total')).toBe('7288.18');
  });

  it('an extraordinary receipt is as it was: the days of its period, and a fraction of a day is refused at the calculation', async () => {
    const bonus = (days: number): Line => ({ earning_type: 'aguinaldo', cfdi_clave_sat: '002', amount: 3025, days });
    expect(await daysOf({ run: 'bonus', hired: '2026-12-10', earnings: [bonus(5)] })).toBe('15');
    const refusal = await calculated({ run: 'bonus', earnings: [bonus(5.5)] }).then(() => null, (e: unknown) => e as ValidationError);
    expect(refusal?.messageKey?.key).toBe('error.VALIDATION_ERROR.payroll.earning_days_invalid');
  });

  it('a receipt already stamped is not touched, and nothing is sent again', async () => {
    const id = await calculated({ hired: '2026-12-10', earnings: [wages(6, 3300)] });
    await stamped(id);
    const row = async () => (await query('SELECT * FROM paychecks WHERE id = $1 AND tenant_id = $2', [id, f.tenantId])).rows[0];
    const [before, sent] = [await row(), pac.mock.calls.length];
    const refusal = await stamped(id).then(() => null, (e: unknown) => e as ConflictError);
    expect(refusal?.messageKey?.key).toBe('payrun.cfdi.already_stamped');
    expect(await row()).toEqual(before);
    expect(pac.mock.calls).toHaveLength(sent);
  });
});
