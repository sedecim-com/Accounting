import { describe, it, expect, beforeAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { loadClassOneRiskPremium } from './helpers/risk-premium.js';
import { seedPolicies, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { calculatePaycheck } from '../../src/services/payroll/common/paycheck-service.js';

// ============================================================
// F08a · EL SUBSIDIO QUE EL TRABAJADOR NO RECIBÍA, Y EL DESGLOSE QUE SE TIRABA
//
// Dos defectos que sólo se ven contra Postgres de verdad:
//
//  1. `paycheck_taxes` existe desde la 008 y ningún camino la escribía. Los
//     formularios que la leen reportaban ceros con aspecto de números. Aquí
//     se cuenta lo que quedó ESCRITO, no lo que la función devolvió.
//
//  2. `Math.max(0, isr − subsidio)`. Cuando el subsidio al empleo supera al
//     ISR del periodo, el patrón entrega la diferencia EN EFECTIVO al
//     trabajador. El Math.max la recortaba a cero: gente real cobrando de
//     menos, todos los periodos, sin una sola fila que lo delatara.
//
// Los importes salen de las tarifas 2026 sembradas por la migración 009:
// quincena de 1 500, ISR 77.28, subsidio 264.58 → 187.30 que hasta hoy se
// evaporaban.
//
// SINCE #600 THAT CASH FOLLOWS THE LAW OF THE PAYMENT DATE. This spec pays on
// 15 January 2026, under the decree of 1 May 2024: the ISR withheld is zero,
// the 187.30 of excess are NOT handed over, and net pay is gross less the
// worker's contributions. The cash of the rule before May 2024 is pinned by
// `f08a-ataque` block A and `mne-001-440-employment-subsidy-excess`.
// ============================================================

const CLAVE_SUBSIDIO = 'subsidio_al_empleo_entregado_registro';

interface RenglonImpuesto {
  tax_type: string;
  jurisdiction: string;
  employee_employer: string;
  taxable_wages: string;
  rate: string | null;
  tax_amount: string;
  is_credit: boolean;
  calculation_notes: string | null;
}

async function impuestosDe(paycheckId: string): Promise<RenglonImpuesto[]> {
  const { rows } = await query<RenglonImpuesto>(
    `SELECT tax_type, jurisdiction, employee_employer,
            taxable_wages::text, rate::text, tax_amount::text, is_credit, calculation_notes
       FROM paycheck_taxes WHERE paycheck_id = $1
      ORDER BY tax_type, employee_employer`,
    [paycheckId]
  );
  return rows;
}

describe('la nómina mexicana escribe su desglose y entrega el subsidio', () => {
  let f: Fixture;
  let payRunId: string;
  let payPeriodId: string;
  /** Recibo de la quincena de 1 500: el subsidio supera al ISR. */
  let reciboConEfectivo: string;
  /** Recibo de la quincena de 8 000: el ISR absorbe todo el subsidio. */
  let reciboSinEfectivo: string;

  beforeAll(async () => {
    f = await crearInquilino('F08a · subsidio entregado y desglose');
    await loadClassOneRiskPremium(f.tenantId, f.entityId); // MNE-001-927
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });

    const scheduleId = uuidv4();
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code,
         first_period_start, is_active)
       VALUES ($1, $2, $3, 'Quincenal', 'quincenal', 'MX', '2026-01-01', true)`,
      [scheduleId, f.tenantId, f.entityId]
    );

    payPeriodId = uuidv4();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end,
         pay_date, tax_year, status)
       VALUES ($1, $2, $3, '2026-01-01', '2026-01-15', '2026-01-15', 2026, 'draft')`,
      [payPeriodId, f.tenantId, scheduleId]
    );

    payRunId = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'regular', 'calculating', 2026, $4)`,
      [payRunId, f.tenantId, payPeriodId, f.userId]
    );

    const altaEmpleado = async (
      numero: string, sbcDiario: string, conCredito: boolean
    ): Promise<string> => {
      const id = uuidv4();
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, status, country_code, rfc, curp, nss, sbc, riesgo_puesto,
           tipo_regimen_sat, pay_schedule_id, salary_type, currency_code,
           infonavit_credit_type, infonavit_credit_value)
         VALUES ($1, $2, $3, $4, 'Trabajador', 'De Prueba',
           '2024-01-01', 'active', 'MX', 'XAXX010101000', 'XAXX010101HDFXXX01', '12345678901',
           $5, '01', '02', $6, 'salary', 'MXN', $7, $8)`,
        [id, f.tenantId, f.entityId, numero, sbcDiario, scheduleId,
         conCredito ? 'factor' : null, conCredito ? '0.2000' : null]
      );
      return id;
    };

    // 1 500 quincenales: el caso para el que el subsidio existe.
    const empBajo = await altaEmpleado('MX-0001', '100.0000', true);
    // 8 000 quincenales: sin subsidio en la tarifa.
    const empAlto = await altaEmpleado('MX-0002', '533.3333', false);

    reciboConEfectivo = (
      await calculatePaycheck({
        tenant_id: f.tenantId, pay_run_id: payRunId, employee_id: empBajo,
        earnings: [{ earning_type: 'salary', amount: 1500 }],
      })
    ).paycheck_id;

    reciboSinEfectivo = (
      await calculatePaycheck({
        tenant_id: f.tenantId, pay_run_id: payRunId, employee_id: empAlto,
        earnings: [{ earning_type: 'salary', amount: 8000 }],
      })
    ).paycheck_id;
  });

  it('escribe un renglón de paycheck_taxes por cada componente calculado', async () => {
    // La tabla llevaba desde la 008 sin un solo escritor.
    const rs = await impuestosDe(reciboConEfectivo);
    const claves = rs.map((r) => `${r.tax_type}:${r.employee_employer}`).sort();
    expect(claves).toEqual([
      'imss:EE', 'imss:ER', 'infonavit:ER', 'infonavit_credit:EE',
      'isr:EE', 'subsidio_empleo:EE',
    ]);
    for (const r of rs) expect(r.jurisdiction).toBe('MX');
  });

  it('guarda la base gravable y la tasa, no sólo el importe', async () => {
    const isr = (await impuestosDe(reciboConEfectivo)).find((r) => r.tax_type === 'isr')!;
    expect(Number(isr.taxable_wages)).toBeCloseTo(1500, 2);
    expect(Number(isr.rate)).toBeCloseTo(0.064, 6);
    // Las cifras se movieron con la TARIFA, no con este camino: T4a sustituyó
    // la «quincenal» que la 009 fabricaba dividiendo la mensual entre dos por
    // la publicada en el Anexo 8. Lo que F08a fija sigue siendo el subsidio
    // entregado en efectivo.
    expect(Number(isr.tax_amount)).toBeCloseTo(77.28, 2);
  });

  it('paid in 2026, the excess over the ISR is not handed over and net pay does not grow', async () => {
    const { rows } = await query<{
      subsidio_entregado_efectivo: string; net_pay: string; gross_earnings: string;
      isr_withheld: string; subsidio_empleo: string; imss_employee: string;
      infonavit_withheld: string;
    }>(
      `SELECT subsidio_entregado_efectivo::text, net_pay::text, gross_earnings::text,
              isr_withheld::text, subsidio_empleo::text, imss_employee::text,
              infonavit_withheld::text
         FROM paychecks WHERE id = $1`,
      [reciboConEfectivo]
    );
    const p = rows[0];

    // Subsidy 264.58 − ISR 77.28 = 187.30 of excess. Paid on January 15th,
    // 2026: 15.59 % of the 2025 monthly UMA (#298), and nothing in cash (#600).
    expect(Number(p.isr_withheld)).toBeCloseTo(77.28, 2);
    expect(Number(p.subsidio_empleo)).toBeCloseTo(264.58, 2);
    expect(Number(p.subsidio_entregado_efectivo)).toBe(0);

    // Net pay: gross − IMSS − INFONAVIT credit. The ISR withheld is ZERO
    // because the subsidy absorbed it, and that is all the subsidy does.
    const expected = Number(p.gross_earnings) - Number(p.imss_employee) - Number(p.infonavit_withheld);
    expect(Number(p.net_pay)).toBeCloseTo(expected, 2);
  });

  it('the subsidy row credits what the ISR absorbed and its note names the excess and the law', async () => {
    const r = (await impuestosDe(reciboConEfectivo)).find((x) => x.tax_type === 'subsidio_empleo')!;
    expect(r.employee_employer).toBe('EE');
    expect(r.is_credit).toBe(true);
    expect(Number(r.tax_amount)).toBeCloseTo(77.28, 2);
    expect(r.calculation_notes).toMatch(/187\.30 neither paid to the worker nor credited/);
    expect(r.calculation_notes).toMatch(/in force from 2024-05-01 \(Decreto que otorga el subsidio para el empleo, DOF 01-05-2024/);
  });

  it('the audit trail records the law applied, and no treatment of cash that was not handed over', async () => {
    const { rows } = await query<{ detalle: Record<string, unknown> }>(
      `SELECT calculation_details AS detalle FROM paychecks WHERE id = $1`,
      [reciboConEfectivo]
    );
    expect(rows[0].detalle.subsidio_entregado_registro).toBeNull();
    expect(Number(rows[0].detalle.employment_subsidy_excess_not_paid)).toBeCloseTo(187.30, 2);
    expect(rows[0].detalle.employment_subsidy_excess_rule).toMatchObject({ paid_share: 0, effective_from: '2024-05-01' });
  });

  it('no entrega nada cuando el ISR absorbe el subsidio', async () => {
    const { rows } = await query<{ entregado: string; isr: string }>(
      `SELECT subsidio_entregado_efectivo::text AS entregado, isr_withheld::text AS isr
         FROM paychecks WHERE id = $1`,
      [reciboSinEfectivo]
    );
    expect(Number(rows[0].entregado)).toBe(0);
    expect(Number(rows[0].isr)).toBeGreaterThan(0);
    const rs = await impuestosDe(reciboSinEfectivo);
    expect(rs.some((r) => r.tax_type === 'subsidio_entregado_efectivo')).toBe(false);
    // Sin crédito de vivienda no hay renglón de crédito INFONAVIT.
    expect(rs.some((r) => r.tax_type === 'infonavit_credit')).toBe(false);
  });

  it('el crédito INFONAVIT baja el neto sin contar como impuesto retenido', async () => {
    const cr = (await impuestosDe(reciboConEfectivo)).find(
      (r) => r.tax_type === 'infonavit_credit'
    )!;
    expect(cr.employee_employer).toBe('EE');
    expect(Number(cr.tax_amount)).toBeGreaterThan(0);
    expect(cr.calculation_notes).toMatch(/DEDUCCIÓN/);
    const { rows } = await query<{ infonavit: string }>(
      `SELECT infonavit_withheld::text AS infonavit FROM paychecks WHERE id = $1`,
      [reciboConEfectivo]
    );
    expect(Number(rows[0].infonavit)).toBeCloseTo(Number(cr.tax_amount), 2);
  });

  it('la base impide apuntar dos veces el mismo impuesto (UNIQUE de la 067)', async () => {
    // El candado no es del servicio: es de la tabla, y por eso sobrevive a un
    // reintento, a un recálculo y a un job que corre dos veces.
    await expect(
      query(
        `INSERT INTO paycheck_taxes (paycheck_id, tax_type, jurisdiction, employee_employer,
           taxable_wages, tax_amount)
         VALUES ($1, 'isr', 'MX', 'EE', 1500, 77.28)`,
        [reciboConEfectivo]
      )
    ).rejects.toThrow(/paycheck_taxes_un_renglon_por_impuesto|duplicate key/i);
  });

  it('un recibo de otro inquilino no se calcula: la frontera va en el SQL', async () => {
    const ajeno = await crearInquilino('F08a · inquilino ajeno');
    await loadClassOneRiskPremium(ajeno.tenantId, ajeno.entityId); // MNE-001-927
    await expect(
      calculatePaycheck({
        tenant_id: ajeno.tenantId, pay_run_id: payRunId,
        employee_id: (await query<{ id: string }>(
          `SELECT id FROM employees WHERE tenant_id = $1 LIMIT 1`, [f.tenantId]
        )).rows[0].id,
        earnings: [{ earning_type: 'salary', amount: 1500 }],
      })
      // Desde TEN-12 la corrida se resuelve PRIMERO —es la llave de la que
      // cuelgan el trabajador y el periodo—, así que un inquilino ajeno cae
      // ahí y no en el trabajador. Sigue sin calcularse nada; cambia cuál de
      // las tres llaves lo dice.
    ).rejects.toThrow(/Pay run with id .+ not found/);
  });

  it('answering the panel key does not bring the cash back: the key governs cash that was handed over', async () => {
    await resolvePolicy(
      { tenantId: f.tenantId, entityId: f.entityId },
      CLAVE_SUBSIDIO, 'gasto_del_patron', f.userId, 'Los importes son menores'
    );

    // Corrida aparte: el UNIQUE(pay_run_id, employee_id) de paychecks impide
    // recalcular al mismo trabajador dentro de la misma.
    const otraCorrida = uuidv4();
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
       VALUES ($1, $2, $3, 'correction', 'calculating', 2026, $4)`,
      [otraCorrida, f.tenantId, payPeriodId, f.userId]
    );
    const empId = (await query<{ id: string }>(
      `SELECT id FROM employees WHERE tenant_id = $1 AND employee_number = 'MX-0001'`,
      [f.tenantId]
    )).rows[0].id;

    const r = await calculatePaycheck({
      tenant_id: f.tenantId, pay_run_id: otraCorrida, employee_id: empId,
      earnings: [{ earning_type: 'salary', amount: 1500 }],
    });
    expect(r.subsidio_entregado_efectivo).toBe('0.0000');
    expect((await impuestosDe(r.paycheck_id)).some((x) => x.tax_type === 'subsidio_entregado_efectivo')).toBe(false);

    const { rows } = await query<{ detalle: Record<string, unknown> }>(
      `SELECT calculation_details AS detalle FROM paychecks WHERE id = $1`,
      [r.paycheck_id]
    );
    expect(rows[0].detalle.subsidio_entregado_registro).toBeNull();
  });
});
