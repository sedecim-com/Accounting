import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { generateSuaFile } from '../../src/services/payroll/mx/sua-generator.js';
import {
  acumularPasivoPatronal,
  QuotasUndetermined,
  resplitStraddlingLiabilities,
} from '../../src/services/payroll/common/employer-liability-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { findingText } from '../../src/i18n/payroll-finding-text.js';
import { entityScope } from '../../src/database/scope.js';
import { voidPayRun } from '../../src/services/payroll/common/pay-run-void.js';
import { TYPED, whileBlocked } from './helpers/typed-ids.js';

/**
 * T5·SUA (#92) · EL ARCHIVO QUE SE LE ENTREGA AL IMSS MULTIPLICA LAS CUOTAS.
 *
 * Esto no necesita un atacante ni un dato mal tecleado: está roto por omisión,
 * para todo el mundo, desde la línea base. `sua-generator.ts` acota el mes y el
 * estado de la corrida en los `ON` de dos `LEFT JOIN` POSTERIORES al de los
 * recibos, así que esas condiciones no descartan el recibo: lo dejan con
 * `pr`/`pp` en NULL y `p` intacto. Los `SUM(p.imss_*)` suman la historia entera
 * del empleado; los días salen de `pp`, que sí se anula, y por eso SÍ quedan
 * acotados al mes.
 *
 * La asimetría es el síntoma legible: 31 días cotizados junto a la cuota de
 * N quincenas. Y ese archivo es el que el patrón carga en el SUA para pagarle
 * al IMSS y al INFONAVIT.
 */

let f: Fixture;
const EMPLEADO = randomUUID();
const HORARIO = randomUUID();
/** Sólo tiene un recálculo en borrador: no le corresponde cuota ninguna. */
const SOLO_BORRADOR = randomUUID();
/** Calendario SEMANAL, para la semana que cruza el cambio de mes. */
const SEMANAL = randomUUID();
const A_CABALLO = randomUUID();
const STRADDLER_NSS = '11223344556';
/** The approved run of the week from February 25th to March 3rd. */
let straddlerRun: string;

const CUOTA = { imssEe: '100.00', imssEr: '500.00', infEe: '50.00', infEr: '250.00' };

async function altaEmpleado(
  id: string,
  nombre: string,
  rfc: string,
  curp: string,
  nss: string
): Promise<void> {
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, country_code, rfc, curp, nss, sbc, annual_salary, status)
     VALUES ($1,$2,$3,$4,$5,'Hopper','2024-01-01','MX',$6,$7,$8, 500, 182500, 'active')`,
    [id, f.tenantId, f.entityId, `E-${id.slice(0, 8)}`, nombre, rfc, curp, nss]
  );
}

/** Una corrida con su recibo sobre un periodo YA creado. */
async function corridaSobre(
  periodo: string,
  estado: 'approved' | 'paid' | 'draft',
  empleado: string = EMPLEADO
): Promise<string> {
  const corrida = randomUUID();
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used,
       total_gross, total_pre_tax_deductions, total_net_pay, total_employee_taxes,
       total_employer_taxes, total_post_tax_deductions)
     VALUES ($1,$2,$3,$4,2026, 10000, 0, 8500, 1500, 0, 0)`,
    [corrida, f.tenantId, periodo, estado]
  );
  await query(
    `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay,
       imss_employee, imss_employer, infonavit_withheld, infonavit_employer)
     VALUES ($1,$2,$3,$4, 10000, 8500, $5, $6, $7, $8)`,
    [randomUUID(), f.tenantId, corrida, empleado, CUOTA.imssEe, CUOTA.imssEr, CUOTA.infEe, CUOTA.infEr]
  );
  return corrida;
}

/**
 * Una quincena cerrada: su periodo, su corrida y su recibo.
 *
 * El periodo se crea aquí y se devuelve porque `pay_periods` lleva único sobre
 * `(pay_schedule_id, period_start)`: un calendario no puede tener dos quincenas
 * que empiecen el mismo día. Una segunda corrida del MISMO periodo —un
 * recálculo en borrador— cuelga del periodo que esto devuelve.
 */
async function quincena(
  inicio: string,
  fin: string,
  estado: 'approved' | 'paid' | 'draft'
): Promise<string> {
  const periodo = randomUUID();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1,$2,$3,$4,$5,$5,2026)`,
    [periodo, f.tenantId, HORARIO, inicio, fin]
  );
  await corridaSobre(periodo, estado);
  return periodo;
}

beforeAll(async () => {
  f = await crearInquilino('T5 SUA');
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, country_code, rfc, curp, nss, sbc, annual_salary, status)
     VALUES ($1,$2,$3,$4,'Ada','Lovelace','2024-01-01','MX','AAAA010101AAA',
             'AAAA010101HDFAAA01','12345678901', 500, 182500, 'active')`,
    [EMPLEADO, f.tenantId, f.entityId, `E-${EMPLEADO.slice(0, 8)}`]
  );
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1,$2,$3,'Quincenal','quincenal','MX','2026-01-01')`,
    [HORARIO, f.tenantId, f.entityId]
  );

  // Las DOS quincenas de marzo: lo único que el archivo de marzo debe declarar.
  const primeraDeMarzo = await quincena('2026-03-01', '2026-03-15', 'approved');
  await quincena('2026-03-16', '2026-03-31', 'approved');
  // Enero y febrero: meses ya declarados y pagados. No son de este archivo.
  await quincena('2026-01-01', '2026-01-15', 'paid');
  await quincena('2026-01-16', '2026-01-31', 'paid');
  await quincena('2026-02-01', '2026-02-15', 'paid');
  await quincena('2026-02-16', '2026-02-28', 'paid');
  // Y un RECÁLCULO en borrador sobre la primera quincena de marzo: es la forma
  // normal de tener dos corridas sobre un mismo periodo, y un borrador no se le
  // paga al IMSS.
  await corridaSobre(primeraDeMarzo, 'draft');

  // Un segundo empleado cuyo ÚNICO movimiento de marzo es ese borrador. Sin
  // él, «el borrador no entra» se cumpliría por accidente en cuanto el total
  // del primero fuese correcto por otras razones.
  await altaEmpleado(SOLO_BORRADOR, 'Grace', 'BBBB010101BBB', 'BBBB010101HDFBBB02', '10987654321');
  await corridaSobre(primeraDeMarzo, 'draft', SOLO_BORRADOR);

  // Y un tercero en calendario SEMANAL con una semana a caballo entre febrero
  // y marzo. Esto NO es el defecto que este tramo arregla: se mide para saber
  // si existe.
  await altaEmpleado(A_CABALLO, 'Edith', 'CCCC010101CCC', 'CCCC010101HDFCCC03', '11223344556');
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1,$2,$3,'Semanal','weekly','MX','2026-01-01')`,
    [SEMANAL, f.tenantId, f.entityId]
  );
  const semana = randomUUID();
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1,$2,$3,'2026-02-25','2026-03-03','2026-03-03',2026)`,
    [semana, f.tenantId, SEMANAL]
  );
  straddlerRun = await corridaSobre(semana, 'approved', A_CABALLO);
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

/** Los enteros de centavos que el archivo escribe, por posición fija. */
function cuotasDelArchivo(contenido: string, nss = '12345678901'): {
  dias: number;
  imssEr: number;
  imssEe: number;
  infEr: number;
  infEe: number;
} {
  const l = contenido.split('\r\n').find((x) => x.startsWith(nss));
  if (!l) throw new Error(`el archivo no trae renglón para el NSS ${nss}`);
  // 11 NSS + 13 RFC + 18 CURP + 27×3 nombres = 123; SBC 8; días 2; luego 4×10.
  const base = 123 + 8;
  return {
    dias: parseInt(l.slice(base, base + 2), 10),
    imssEr: parseInt(l.slice(base + 2, base + 12), 10),
    imssEe: parseInt(l.slice(base + 12, base + 22), 10),
    infEr: parseInt(l.slice(base + 22, base + 32), 10),
    infEe: parseInt(l.slice(base + 32, base + 42), 10),
  };
}

describe('el archivo del SUA declara lo del mes, y sólo lo del mes', () => {
  it('las cuotas son las de marzo, no las de toda la historia del empleado', async () => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, 3);
    const v = cuotasDelArchivo(content);

    // Dos quincenas aprobadas de marzo × 500.00 patronales = 1 000.00 → 100000 centavos.
    expect(v.imssEr, 'IMSS patronal').toBe(100000);
    expect(v.imssEe, 'IMSS obrero').toBe(20000);
    expect(v.infEr, 'INFONAVIT patronal').toBe(50000);
    expect(v.infEe, 'INFONAVIT obrero').toBe(10000);
  }, 120_000);

  it('los días y las cuotas hablan del MISMO mes', async () => {
    // La asimetría es el síntoma legible: los días salen de `pay_periods`, que
    // sí se acota, y las cuotas de `paychecks`, que no. 31 días junto a la
    // cuota de seis quincenas es un archivo que se contradice a sí mismo.
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, 3);
    const v = cuotasDelArchivo(content);
    expect(v.dias, 'días cotizados de marzo').toBe(31);
    // 31 días son dos quincenas: la cuota no puede ser de más de dos.
    expect(v.imssEr / 50000, 'quincenas implicadas por la cuota patronal').toBe(2);
  }, 120_000);

  it('una corrida en borrador no se le paga al IMSS, ni siquiera cuando es lo único que hay', async () => {
    const { content } = await generateSuaFile(f.tenantId, f.entityId, 2026, 3);
    // El empleado cuyo único movimiento de marzo es un recálculo en borrador
    // sale en el archivo —la plantilla no se encoge— y sale EN CEROS.
    const v = cuotasDelArchivo(content, '10987654321');
    expect(v.imssEr, 'el borrador se declaró como cuota').toBe(0);
    expect(v.imssEe).toBe(0);
    expect(v.dias, 'días de un borrador').toBe(0);
  }, 120_000);
});

/**
 * THE WEEK THAT STRADDLES TWO MONTHS IS SPLIT BY THE CONTRIBUTION DAYS OF EACH
 * MONTH (#231, MNE-001-071; owner decision MNE-001-131, which confirms #242).
 *
 * Before, the week of February 25th to March 3rd met neither `period_start >=`
 * for February nor `period_end <=` for March, so its contributions were
 * declared in NO month, while the liability carried it whole in March. The law
 * fixes the split —four days of February, three of March—, so it is not a
 * panel key, and the file and the liability now read it from the same place.
 */
describe('the straddling week is split by the contribution days of each month', () => {
  it('each month declares its share: four days of February and three of March', async () => {
    const february = cuotasDelArchivo(
      (await generateSuaFile(f.tenantId, f.entityId, 2026, 2)).content,
      STRADDLER_NSS
    );
    const march = cuotasDelArchivo(
      (await generateSuaFile(f.tenantId, f.entityId, 2026, 3)).content,
      STRADDLER_NSS
    );
    // 500.00 × 4/7 = 285.71 and the rest, 214.29; the same for every amount.
    expect(february).toEqual({ dias: 4, imssEr: 28571, imssEe: 5714, infEr: 14286, infEe: 2857 });
    expect(march).toEqual({ dias: 3, imssEr: 21429, imssEe: 4286, infEr: 10714, infEe: 2143 });
  }, 120_000);

  it('y en cuanto el pasivo del mes está apuntado, el archivo se NIEGA a salir', async () => {
    // A booked liability row that does not match the month's payslips: the
    // cross-check sees it and delivers nothing. A file that contradicts the
    // employer's own books is exactly what the cross-check exists to stop.
    const declaraciones = async (): Promise<number> => {
      const { rows } = await query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM tax_form_filings
          WHERE tenant_id = $1 AND form_type = 'sua' AND period = '03'`,
        [f.tenantId]
      );
      return Number(rows[0].n);
    };
    // Las pruebas de arriba ya escribieron las suyas: lo que se afirma es que
    // ESTA llamada no añade ninguna, no que no haya ninguna.
    const antes = await declaraciones();
    await query(
      `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type,
         jurisdiction, period_start, period_end, amount, due_date, deposit_frequency, status)
       VALUES ($1,$2,NULL,'imss_employer','MX','2026-03-01','2026-03-31',$3,'2026-04-17','monthly','pending')`,
      [f.tenantId, f.entityId, '1500.00']
    );
    try {
      await expect(generateSuaFile(f.tenantId, f.entityId, 2026, 3)).rejects.toThrow(
        /does not match the employer liability already recorded/
      );
      // Y no queda declaración escrita: un 'draft' descuadrado es el archivo
      // que alguien acaba subiendo al SUA sin volver a mirarlo.
      expect(await declaraciones(), 'se persistió una declaración descuadrada').toBe(antes);
    } finally {
      // En `finally` a propósito: si la aserción de arriba cae, el renglón
      // tiene que desaparecer igual o contamina la prueba siguiente — que es
      // exactamente lo que pasó la primera vez que escribí esto.
      await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1`, [f.tenantId]);
    }
  }, 120_000);

  it('sin pasivo apuntado se avisa, pero no se bloquea: ausencia no es discrepancia', async () => {
    const r = await generateSuaFile(f.tenantId, f.entityId, 2026, 3);
    const aviso = r.hallazgos.find((h) => h.codigo === 'sin_pasivo_que_cotejar');
    expect(aviso, 'nadie avisó de que la cifra no la confirma nadie').toBeTruthy();
    expect(aviso!.bloquea).toBe(false);
  }, 120_000);

  /** The liability rows of the straddling run, oldest month first. */
  async function straddlerRows(): Promise<string[][]> {
    const { rows } = await query<{ r: string[] }>(
      `SELECT ARRAY[tax_type, period_start::text, period_end::text, amount::text, due_date::text] AS r
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND pay_run_id = $2
          AND tax_type IN ('imss_employer', 'infonavit_employer')
        ORDER BY period_start, tax_type`,
      [f.tenantId, straddlerRun]
    );
    return rows.map((x) => x.r);
  }

  /** Both months are delivered, and neither carries a blocking finding. */
  async function bothMonthsTieOut(): Promise<void> {
    for (const month of [2, 3]) {
      const r = await generateSuaFile(f.tenantId, f.entityId, 2026, month);
      expect(r.hallazgos.filter((h) => h.bloquea), `month ${month}`).toEqual([]);
      expect(
        r.hallazgos.filter((h) => h.codigo === 'sin_pasivo_que_cotejar'),
        `month ${month} has nothing booked to cross-check`
      ).toEqual([]);
    }
  }

  it('the per-run liability books the same split, so both months tie out', async () => {
    const runs = await query<{ id: string }>(
      `SELECT id FROM pay_runs WHERE tenant_id = $1 AND status IN ('approved', 'paid')`,
      [f.tenantId]
    );
    for (const run of runs.rows) {
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: run.id });
    }
    expect(await straddlerRows()).toEqual([
      ['imss_employer', '2026-02-25', '2026-02-28', '285.71', '2026-03-17'],
      ['infonavit_employer', '2026-02-25', '2026-02-28', '142.86', '2026-03-17'],
      ['imss_employer', '2026-03-01', '2026-03-03', '214.29', '2026-04-17'],
      ['infonavit_employer', '2026-03-01', '2026-03-03', '107.14', '2026-05-17'],
    ]);
    // Closing the run again moves nothing: each month keeps its own row.
    await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
    expect((await straddlerRows()).length).toBe(4);
    await bothMonthsTieOut();
  }, 180_000);

  /** Replaces the straddler's IMSS/INFONAVIT rows with whole-period ones, as booked before the split. */
  async function seedLegacyWholeRows(status: 'pending' | 'deposited'): Promise<void> {
    await query(
      `DELETE FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type IN ('imss_employer', 'infonavit_employer')`,
      [f.tenantId, straddlerRun]
    );
    await query(
      `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction,
         period_start, period_end, amount, due_date, deposit_frequency, status)
       VALUES ($1,$2,$3,'imss_employer','MX','2026-02-25','2026-03-03','500.00','2026-04-17','monthly',$4),
              ($1,$2,$3,'infonavit_employer','MX','2026-02-25','2026-03-03','250.00','2026-05-17','bimestral',$4)`,
      [f.tenantId, f.entityId, straddlerRun, status]
    );
  }

  it('a whole-period row booked before the split is re-split by the backfill, and both months tie out', async () => {
    await seedLegacyWholeRows('pending');
    // The state a deploy leaves behind: March's file declares 214.29 against
    // the 500.00 booked whole, and the cross-check refuses it.
    await expect(generateSuaFile(f.tenantId, f.entityId, 2026, 3)).rejects.toThrow(
      /does not match the employer liability already recorded/
    );

    // The census writes nothing and names the run.
    const census = await resplitStraddlingLiabilities(f.tenantId, { apply: false });
    expect(census.map((r) => [r.payRunId, r.outcome])).toEqual([[straddlerRun, 'resplit']]);
    expect(census[0].removed.some((x) => x.includes('500.00'))).toBe(true);
    expect((await straddlerRows()).map((r) => r[3])).toEqual(['500.00', '250.00']);

    await resplitStraddlingLiabilities(f.tenantId, { apply: true });
    expect(await straddlerRows()).toEqual([
      ['imss_employer', '2026-02-25', '2026-02-28', '285.71', '2026-03-17'],
      ['infonavit_employer', '2026-02-25', '2026-02-28', '142.86', '2026-03-17'],
      ['imss_employer', '2026-03-01', '2026-03-03', '214.29', '2026-04-17'],
      ['infonavit_employer', '2026-03-01', '2026-03-03', '107.14', '2026-05-17'],
    ]);
    await bothMonthsTieOut();
    // Running it again finds nothing: the rows already carry the split.
    expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([]);
  }, 180_000);

  it('a whole-period row already deposited is never rewritten: the run is reported and left alone', async () => {
    await seedLegacyWholeRows('deposited');
    try {
      const r = await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      expect(r.map((x) => [x.payRunId, x.outcome])).toEqual([[straddlerRun, 'skipped_settled']]);
      expect((await straddlerRows()).map((x) => x[3])).toEqual(['500.00', '250.00']);
    } finally {
      await seedLegacyWholeRows('pending');
      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
    }
  }, 180_000);

  it("a share that lands in a month whose quota sheet was already generated is said out loud", async () => {
    const settledFinding = async () =>
      (await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun })).hallazgos.find(
        (h) => h.codigo === 'share_in_already_settled_month'
      );
    await query(`DELETE FROM tax_form_filings WHERE tenant_id = $1 AND form_type = 'sua' AND period = '02'`, [
      f.tenantId,
    ]);
    expect(await settledFinding(), 'February is still open').toBeUndefined();

    await generateSuaFile(f.tenantId, f.entityId, 2026, 2);
    const finding = await settledFinding();
    expect(finding?.severidad).toBe('aviso');
    expect(finding?.periodo).toBe('2026-02-25 a 2026-02-28');
    expect(findingText(finding!, 'es')).toMatch(/2026-02-01.*cédula de cotejo de cuotas ya generada/);
  }, 180_000);

  it('the month-end liability books the same split, so both months tie out', async () => {
    await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1`, [f.tenantId]);
    const scope = { tenantId: f.tenantId, entityId: f.entityId };
    await seedPolicies(scope);
    await resolvePolicy(scope, 'provision_cuotas_patronales', 'mensual_al_cierre', 'integration test');
    await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
    const { rows } = await query<{ r: string[] }>(
      `SELECT ARRAY[period_start::text, amount::text] AS r
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND pay_run_id IS NULL AND tax_type = 'imss_employer'
        ORDER BY period_start`,
      [f.tenantId]
    );
    // February: its two paid fortnights (1 000.00) plus 285.71 of the week;
    // March: its two fortnights plus 214.29 — every payslip overlapping the
    // month, not only those whose period ends in it.
    expect(rows.map((x) => x.r)).toEqual([
      ['2026-02-01', '1285.71'],
      ['2026-03-01', '1214.29'],
    ]);
    await bothMonthsTieOut();

    // Switching back to per-run while those month rows are pending: this run is
    // in them, so it is not booked again; and one approved now books its own
    // rows with the blocking finding, which names each month row beside them.
    // `resolvePolicy` only takes pending decisions; the panel redefines in place.
    await query(
      `UPDATE policy_decisions SET resolved_value = 'por_corrida'
        WHERE tenant_id = $1 AND key = 'provision_cuotas_patronales'`,
      [f.tenantId]
    );
    await expect(acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun })).rejects.toThrow(/was not booked again/);
    expect(await straddlerRows()).toEqual([]);
    const week = randomUUID();
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
       VALUES ($1,$2,$3,'2026-02-26','2026-03-04','2026-03-04',2026)`, [week, f.tenantId, HORARIO]);
    const approvedNow = await corridaSobre(week, 'approved');
    const back = await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: approvedNow, first: true });
    await query('DELETE FROM employer_tax_liabilities WHERE pay_run_id = $1', [approvedNow]);
    await query('DELETE FROM paychecks WHERE pay_run_id = $1', [approvedNow]);
    await query('DELETE FROM pay_runs WHERE id = $1', [approvedNow]);
    await query('DELETE FROM pay_periods WHERE id = $1', [week]);
    const both = back.hallazgos.find((h) => h.codigo === 'pasivo_mensual_y_por_corrida_a_la_vez');
    expect(both?.severidad).toBe('bloqueante');
    expect(findingText(both!, 'es')).toContain('imss_employer 1285.71 del mes que inicia el 2026-02-01');
    expect(findingText(both!, 'es')).toContain('imss_employer 1214.29 del mes que inicia el 2026-03-01');
  }, 180_000);

  // MNE-001-1099: the run keeps the rows it holds by itself month by month, not whole.
  describe('the panel passes to mensual_al_cierre with one month of the run settled', () => {
    const answer = (value: string) => query(
      `UPDATE policy_decisions SET resolved_value = $2 WHERE tenant_id = $1 AND key = 'provision_cuotas_patronales'`, [f.tenantId, value]);
    const all = async () => (await query<{ row: string }>(
      `SELECT concat_ws(' ', CASE WHEN pay_run_id IS NULL THEN 'month' ELSE 'run' END, tax_type, period_start::text, amount::text, status) AS row
         FROM employer_tax_liabilities WHERE tenant_id = $1 ORDER BY 1`, [f.tenantId]
    )).rows.map((r) => r.row);
    beforeEach(async () => {
      await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1`, [f.tenantId]);
      await answer('por_corrida');
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      await answer('mensual_al_cierre');
    });

    it('the first month deposited: it stays as paid, and the second passes to its month once', async () => {
      await query(`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE tenant_id = $1 AND period_start = '2026-02-25'`, [f.tenantId]);
      const expected = [
        // February's two fortnights, without the days the run already paid; March's two, with the 214.29 and 107.14 of the run.
        'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1214.29 pending',
        'month infonavit_employer 2026-02-01 500.00 pending', 'month infonavit_employer 2026-03-01 607.14 pending',
        'run imss_employer 2026-02-25 285.71 deposited', 'run infonavit_employer 2026-02-25 142.86 deposited',
      ];
      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      expect(await all()).toEqual(expected);
      expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([]);
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      expect(await all()).toEqual(expected);
    }, 180_000);

    it('a row an earlier version booked whole in one month and deposited covers the run: no month adds it again', async () => {
      await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND period_start = '2026-02-25'`, [f.tenantId]);
      await query(
        `UPDATE employer_tax_liabilities SET status = 'deposited', period_start = '2026-02-25', period_end = '2026-03-03',
                amount = CASE tax_type WHEN 'imss_employer' THEN 500 ELSE 250 END WHERE tenant_id = $1`, [f.tenantId]);
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      expect((await all()).filter((r) => r.startsWith('month imss'))).toEqual([
        'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1000.00 pending',
      ]);
    }, 180_000);

    /** The accrual of the run with something done right after the statement `at` picks. */
    const accrueWith = (tenantId: string, at: (text: string) => boolean, then: () => Promise<void>) =>
      withTransaction((client) => acumularPasivoPatronal({ tenantId, payRunId: straddlerRun }, new Proxy(client, {
        get: (target, name): unknown => name !== 'query' ? Reflect.get(target, name) : async (text: string, values?: unknown[]) => {
          const result = await target.query(text, values);
          if (at(text)) await then();
          return result;
        },
      }) as pg.PoolClient));
    const march = async () => (await all()).filter((r) => r.includes('imss_employer 2026-03'));

    // The key of the lock was the text of the tenant as somebody typed it, so the void of another run did not wait.
    it.each(Object.entries(TYPED))('booked again with the tenant %s while another run of March is voided: March is left with the run alone', async (_how, typed) => {
      const payPeriod = randomUUID();
      await query(
        `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
         VALUES ($1,$2,$3,'2026-03-05','2026-03-11','2026-03-11',2026)`, [payPeriod, f.tenantId, HORARIO]);
      const other = await corridaSobre(payPeriod, 'approved');
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: other });
      expect(await march()).toEqual(['month imss_employer 2026-03-01 1500.00 pending', 'run imss_employer 2026-03-01 214.29 pending']);
      let voiding: Promise<unknown> | undefined;
      let readings = 0;
      await accrueWith(typed(f.tenantId), (text) => text.includes('AS asked,') && ++readings === 2, async () => {
        voiding = voidPayRun(entityScope(f.tenantId, f.entityId), other, { userId: f.userId, reason: 'Wrong wages' });
        await whileBlocked(voiding);
      });
      await voiding;
      expect(await march()).toEqual(['month imss_employer 2026-03-01 1214.29 pending']);
      await query('DELETE FROM paychecks WHERE pay_run_id = $1', [other]);
      await query('DELETE FROM pay_runs WHERE id = $1', [other]);
      await query('DELETE FROM pay_periods WHERE id = $1', [payPeriod]);
    }, 180_000);

    it.each(Object.entries(TYPED))('the backfill takes the same lock of the month with the tenant %s', async (_how, typed) => {
      let booking: Promise<unknown> | undefined;
      await withTransaction(async (holder) => {
        const key = [f.tenantId, f.entityId, 'imss_employer', 'MX', '2026-02-01'].join('|');
        await holder.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [key]);
        booking = resplitStraddlingLiabilities(typed(f.tenantId), { apply: true });
        expect(await whileBlocked(booking)).toBe('waits');
      });
      expect((await booking as Array<{ outcome: string }>).map((r) => r.outcome)).toEqual(['resplit']);
      expect(await march()).toEqual(['month imss_employer 2026-03-01 1214.29 pending']);
    }, 180_000);

    // What was paid is of March's two fortnights, 1000.00; the week of the run owes 214.29 more, in one row or the other.
    describe('the row of March is deposited by another session', () => {
      const deposit = (by: { query: (text: string, values: unknown[]) => Promise<unknown> } = { query }) => by.query(
        `UPDATE employer_tax_liabilities SET status = 'deposited'
          WHERE tenant_id = $1 AND pay_run_id IS NULL AND period_start = '2026-03-01' AND status = 'pending'`, [f.tenantId]);
      const apart = ['month imss_employer 2026-03-01 1000.00 deposited', 'run imss_employer 2026-03-01 214.29 pending'];
      const together = ['month imss_employer 2026-03-01 1214.29 deposited'];
      let locks = 0;
      const again = () => acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      beforeEach(async () => {
        const { rows: [first] } = await query<{ id: string }>(
          `SELECT r.id FROM pay_runs r JOIN pay_periods p ON p.id = r.pay_period_id
            WHERE r.tenant_id = $1 AND r.status = 'approved' AND p.period_start = '2026-03-01'`, [f.tenantId]);
        await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: first.id });
        expect(await march()).toEqual(['month imss_employer 2026-03-01 1000.00 pending', 'run imss_employer 2026-03-01 214.29 pending']);
      });

      it('before the run is booked again: the run keeps its row', async () => {
        await deposit();
        await again();
        expect(await march()).toEqual(apart);
      }, 180_000);

      it.each([
        ['the month is held', (text: string) => text.includes('pg_advisory_xact_lock') && ++locks === 4],
        ['the rows of the run are chosen', (text: string) => text.includes('NOT EXISTS') && text.includes('l.pay_run_id')],
        ['the payslips are read', (text: string) => text.includes('AS asked,')],
        ['the rows of the run are deleted', (text: string) => text.startsWith('DELETE FROM employer_tax_liabilities') && text.includes('$3::uuid[]')],
      ])('after %s: no quota is lost, and none is paid twice', async (_when, at) => {
        let depositing: Promise<unknown> | undefined;
        await accrueWith(f.tenantId, (text) => depositing === undefined && at(text), async () => {
          depositing = deposit();
          await whileBlocked(depositing);
        });
        await depositing;
        expect([apart, together]).toContainEqual(await march());
        const settled = await march();
        await again();
        expect(await march()).toEqual(settled);
      }, 180_000);

      it('recorded but not committed when the run is booked again: it is waited for, and the run keeps its row', async () => {
        let booking: Promise<unknown> | undefined;
        await withTransaction(async (paying) => {
          await deposit(paying);
          booking = again();
          expect(await whileBlocked(booking)).toBe('waits');
        });
        await booking;
        expect(await march()).toEqual(apart);
      }, 180_000);

      it('after the run is booked again: what is paid has the run in it', async () => {
        await again();
        await deposit();
        expect(await march()).toEqual(together);
        await again();
        expect(await march()).toEqual(together);
      }, 180_000);
    });

    // The list of runs is read before any of them is held.
    it('a whole row deposited, or the run voided, after the backfill read its list: the first is reported and the second left out', async () => {
      await answer('por_corrida');
      for (const [change, undo, expected] of [
        [`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE pay_run_id = $1`, `UPDATE employer_tax_liabilities SET status = 'pending' WHERE pay_run_id = $1`, ['skipped_settled']],
        [`UPDATE pay_runs SET status = 'voided' WHERE id = $1`, `UPDATE pay_runs SET status = 'approved' WHERE id = $1`, []],
      ] as Array<[string, string, string[]]>) {
        await seedLegacyWholeRows('pending');
        const before = await all();
        let booking: Promise<unknown> | undefined;
        await withTransaction(async (other) => {
          await other.query(change, [straddlerRun]);
          booking = resplitStraddlingLiabilities(f.tenantId, { apply: true });
          booking.catch(() => undefined);
          await whileBlocked(booking);
        });
        expect((await booking as Array<{ outcome: string }>).map((r) => r.outcome)).toEqual(expected);
        await query(undo, [straddlerRun]);
        expect(await all()).toEqual(before);
      }
    }, 180_000);

    // One month deposited with the run, the other in the row of the month, and the panel back to `por_corrida`.
    it.each([
      ['February', '2026-02-25', '2026-03-01'], ['March', '2026-03-01', '2026-02-01'],
    ])('%s deposited by the run and the other month by its own row: no quota is owed again', async (_first, ofRun, ofMonth) => {
      const deposit = (start: string) => query(
        `UPDATE employer_tax_liabilities SET status = 'deposited' WHERE tenant_id = $1 AND period_start = $2`, [f.tenantId, start]);
      await deposit(ofRun);
      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      await deposit(ofMonth);
      const paid = await all();
      expect(paid.filter((r) => r.startsWith('run'))).toHaveLength(2);
      expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([]);
      await answer('por_corrida');
      for (const apply of [false, true, true]) {
        expect(await resplitStraddlingLiabilities(f.tenantId, { apply })).toEqual([expect.objectContaining({
          payRunId: straddlerRun, outcome: 'undetermined', removed: [], added: [],
          findings: [expect.objectContaining({ codigo: 'run_quotas_undetermined', severidad: 'bloqueante' })],
        })]);
        expect(await all()).toEqual(paid);
      }
      await expect(acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun })).rejects.toBeInstanceOf(QuotasUndetermined);
      expect(await all()).toEqual(paid);
    }, 180_000);

    // An earlier version put the whole week in the row of March, the month it ends in.
    it('the whole week paid in the row of March, and nothing of it in February: February does not take it', async () => {
      await query('DELETE FROM employer_tax_liabilities WHERE tenant_id = $1', [f.tenantId]);
      await query(
        `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, status)
         VALUES ($1, $2, NULL, 'imss_employer', 'MX', '2026-03-01', '2026-03-31', 1500, 'deposited'),
                ($1, $2, NULL, 'imss_employer', 'MX', '2026-02-01', '2026-02-28', 1000, 'pending')`, [f.tenantId, f.entityId]);
      const before = await all();
      for (const mode of ['mensual_al_cierre', 'por_corrida']) {
        await answer(mode);
        expect((await resplitStraddlingLiabilities(f.tenantId, { apply: true })).map((r) => r.outcome)).toEqual(['undetermined']);
        expect(await all()).toEqual(before);
      }
    }, 180_000);

    describe('two workers in the run, and one of them is of another entity since', () => {
      let sister: string;
      const move = (to: string) => query('UPDATE employees SET entity_id = $2 WHERE id = $1', [SOLO_BORRADOR, to]);
      const again = () => acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      const kept = async () => (await again()).hallazgos.find((h) => h.codigo === 'run_quotas_kept_beside_the_month');
      beforeAll(async () => {
        sister = (await crearEntidadHermana(f, 'T5 · where Grace went')).entityId;
        await query(
          `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay, imss_employee, imss_employer, infonavit_withheld, infonavit_employer)
           VALUES ($1,$2,$3,$4, 10000, 8500, $5, $6, $7, $8)`,
          [randomUUID(), f.tenantId, straddlerRun, SOLO_BORRADOR, CUOTA.imssEe, CUOTA.imssEr, CUOTA.infEe, CUOTA.infEr]);
      });
      afterEach(() => move(f.entityId));
      afterAll(() => query('DELETE FROM paychecks WHERE tenant_id = $1 AND pay_run_id = $2 AND employee_id = $3', [f.tenantId, straddlerRun, SOLO_BORRADOR]));

      // 571.42 and 285.72 of February for the two; the whole week of the one who stays is 500.00 and 250.00, less than that.
      it('February deposited: March is not lost, and once the worker is back it passes to its month', async () => {
        await query(`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE tenant_id = $1 AND period_start = '2026-02-25'`, [f.tenantId]);
        await move(sister);
        const deposited = ['run imss_employer 2026-02-25 571.42 deposited', 'run infonavit_employer 2026-02-25 285.72 deposited'];
        const expected = [
          'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1000.00 pending',
          'month infonavit_employer 2026-02-01 500.00 pending', 'month infonavit_employer 2026-03-01 500.00 pending',
          deposited[0], 'run imss_employer 2026-03-01 428.58 pending', deposited[1], 'run infonavit_employer 2026-03-01 214.28 pending',
        ];
        expect((await kept())?.mensaje).toEqual({ key: 'payroll.finding.run_quotas_kept_beside_the_month', params: { count: 2 } });
        expect(await all()).toEqual(expected);
        await again();
        expect(await all()).toEqual(expected);
        await move(f.entityId);
        const back = [
          'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1428.58 pending',
          'month infonavit_employer 2026-02-01 500.00 pending', 'month infonavit_employer 2026-03-01 714.28 pending', ...deposited,
        ];
        for (let i = 0; i < 2; i++) {
          expect(await kept()).toBeUndefined();
          expect(await all()).toEqual(back);
        }
      }, 180_000);

      it('nothing deposited: the rows of both months stay with the run, and no month adds it', async () => {
        await move(sister);
        for (let i = 0; i < 2; i++) {
          await again();
          expect((await all()).filter((r) => r.includes('imss_employer'))).toEqual([
            'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1000.00 pending',
            'run imss_employer 2026-02-25 571.42 pending', 'run imss_employer 2026-03-01 428.58 pending',
          ]);
        }
        // The command names the run every time and says that nothing changes.
        for (let i = 0; i < 2; i++) {
          expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([expect.objectContaining({
            payRunId: straddlerRun, outcome: 'kept', removed: [], added: [],
            findings: [expect.objectContaining({ codigo: 'run_quotas_kept_beside_the_month' })],
          })]);
        }
        await move(f.entityId);
        expect((await resplitStraddlingLiabilities(f.tenantId, { apply: true })).map((r) => r.outcome)).toEqual(['resplit']);
        expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([]);
      }, 180_000);

      // Another session moves the worker after the nth reading of the payslips: no quota is lost or counted twice.
      it.each([
        ['deposited', 1], ['deposited', 2], ['pending', 1], ['pending', 2],
      ])('February %s, and the worker moved after reading %i of the payslips', async (february, nth) => {
        await query(`UPDATE employer_tax_liabilities SET status = $2 WHERE tenant_id = $1 AND period_start = '2026-02-25'`, [f.tenantId, february]);
        let readings = 0;
        await withTransaction((client) => acumularPasivoPatronal({
          tenantId: f.tenantId, payRunId: straddlerRun,
        }, new Proxy(client, {
          get: (target, name): unknown => name !== 'query' ? Reflect.get(target, name) : async (text: string, values?: unknown[]) => {
            const result = await target.query(text, values);
            if (text.includes('AS asked,') && ++readings === nth) await move(sister);
            return result;
          },
        }) as pg.PoolClient));
        const { rows } = await query<{ row: string }>(
          `SELECT concat_ws(' ', tax_type, to_char(period_start, 'YYYY-MM'), SUM(amount)::text) AS row
             FROM employer_tax_liabilities WHERE tenant_id = $1 GROUP BY tax_type, to_char(period_start, 'YYYY-MM') ORDER BY 1`, [f.tenantId]);
        // Each month: its two fortnights, and the share of the two workers of the week.
        expect(rows.map((r) => r.row)).toEqual([
          'imss_employer 2026-02 1571.42', 'imss_employer 2026-03 1428.58',
          'infonavit_employer 2026-02 785.72', 'infonavit_employer 2026-03 714.28',
        ]);
        expect(readings).toBe(2);
        // Booked again with the worker elsewhere, by the service and by the backfill: what the month took of them stays.
        const once = await all();
        for (let i = 0; i < 2; i++) {
          await again();
          expect(await all()).toEqual(once);
          await resplitStraddlingLiabilities(f.tenantId, { apply: true });
          expect(await all()).toEqual(once);
        }
      }, 180_000);

      it('the panel stays at por_corrida: the rows of the run keep the one who left', async () => {
        await answer('por_corrida');
        const booked = await all();
        await move(sister);
        await again();
        expect(await all()).toEqual(booked);
        expect(await resplitStraddlingLiabilities(f.tenantId, { apply: true })).toEqual([]);
        // A row an earlier version booked whole is split with everybody who adds up to it.
        await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND period_start = '2026-03-01'`, [f.tenantId]);
        await query(
          `UPDATE employer_tax_liabilities SET period_end = '2026-03-03', amount = CASE tax_type WHEN 'imss_employer' THEN 1000 ELSE 500 END
            WHERE tenant_id = $1`, [f.tenantId]);
        expect((await resplitStraddlingLiabilities(f.tenantId, { apply: true })).map((r) => r.outcome)).toEqual(['resplit']);
        expect(await all()).toEqual(booked);
        // And one that adds up to nobody's quotas is not.
        await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1 AND period_start = '2026-03-01'`, [f.tenantId]);
        await query(`UPDATE employer_tax_liabilities SET period_end = '2026-03-03', amount = 777 WHERE tenant_id = $1`, [f.tenantId]);
        const odd = await all();
        expect((await resplitStraddlingLiabilities(f.tenantId, { apply: true })).map((r) => r.outcome)).toEqual(['undetermined']);
        expect(await all()).toEqual(odd);
      }, 180_000);

      it('another run of March approved after the worker left: the month keeps their quota', async () => {
        await again();
        expect(await march()).toEqual(['month imss_employer 2026-03-01 1428.58 pending']);
        await move(sister);
        const week = randomUUID();
        await query(
          `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
           VALUES ($1,$2,$3,'2026-03-05','2026-03-11','2026-03-11',2026)`, [week, f.tenantId, HORARIO]);
        const next = await corridaSobre(week, 'approved');
        await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: next, first: true });
        expect(await march()).toEqual(['month imss_employer 2026-03-01 1928.58 pending']);
        await query('DELETE FROM paychecks WHERE pay_run_id = $1', [next]);
        await query('DELETE FROM pay_runs WHERE id = $1', [next]);
        await query('DELETE FROM pay_periods WHERE id = $1', [week]);
      }, 180_000);

      it('February deposited and the worker already elsewhere when the rows were booked: March passes to its month', async () => {
        await move(sister);
        await query(`DELETE FROM employer_tax_liabilities WHERE tenant_id = $1`, [f.tenantId]);
        await answer('por_corrida');
        await again();
        await answer('mensual_al_cierre');
        await query(`UPDATE employer_tax_liabilities SET status = 'deposited' WHERE tenant_id = $1 AND period_start = '2026-02-25'`, [f.tenantId]);
        expect(await kept()).toBeUndefined();
        expect((await all()).filter((r) => r.includes('imss_employer'))).toEqual([
          'month imss_employer 2026-02-01 1000.00 pending', 'month imss_employer 2026-03-01 1214.29 pending',
          'run imss_employer 2026-02-25 285.71 deposited',
        ]);
      }, 180_000);
    });

    it('the month itself deposited without the run: the row of the run is not deleted, for nothing would replace it', async () => {
      await query(
        `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction, period_start, period_end, amount, status)
         VALUES ($1, $2, NULL, 'imss_employer', 'MX', '2026-03-01', '2026-03-31', 1000, 'deposited')`, [f.tenantId, f.entityId]);
      await acumularPasivoPatronal({ tenantId: f.tenantId, payRunId: straddlerRun });
      expect((await all()).filter((r) => r.includes('imss_employer'))).toEqual([
        'month imss_employer 2026-02-01 1285.71 pending', 'month imss_employer 2026-03-01 1000.00 deposited',
        'run imss_employer 2026-03-01 214.29 pending',
      ]);
    }, 180_000);
  });
});
