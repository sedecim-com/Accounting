import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { calculatePaycheck, checkContributionBases, checkOvertimeLines, checkUsTaxTables, checkUsWorkStates, type EarningLine, type DeductionLine, type RunReadings } from './paycheck-service.js';
import {
  acumularPasivoPatronal,
  hallazgosQueBloquean,
  lockLiabilitiesOfRun,
  type ResultadoAcumulacion,
} from './employer-liability-service.js';
import { dispatchEvent } from '../../webhooks/webhook-service.js';
import { payRunStateTransitions } from '../../../api/rest/middleware/metrics.js';
import type { Scope } from '../../../database/scope.js';
import { alcanceDeCorrida, periodoEnEntidad } from './alcance-nomina.js';
import { checkPtuAtApproval, ptuRunInputs, refuseTypedPtu, type PtuRunRequest } from '../mx/ptu-run.js';
import { refuseMonthsChargedMeanwhile, refuseMoveOutOfSettledMonth } from '../mx/quota-days.js';
import { staleAnnualParameters, type StaleAnnualParameter } from '../mx/annual-parameters.js';
import type { CalculatedPaycheck } from './paycheck-service.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';

// ============================================================
// PAY RUN ORCHESTRATOR
// Creates a pay run, iterates employees, computes paychecks,
// aggregates totals, transitions status.
// ============================================================

export interface EmployeePayInput {
  employee_id: string;
  earnings: EarningLine[];
  deductions?: DeductionLine[];
  hours_worked?: number;
}

export interface PayRunInput {
  tenant_id: string;
  pay_period_id: string;
  run_type?: 'regular' | 'bonus' | 'correction' | 'final' | 'off_cycle';
  employee_inputs: EmployeePayInput[];
  created_by: string;
}

/**
 * Creates a draft run over a pay period of the scope.
 *
 * The period is read INSIDE the scope (MNE-001-068): the REST route checked it
 * before calling, but a second door (the terminal) that forgot the check would
 * hang a run of this tenant on a sibling company's period. With the predicate
 * here, every caller gets the same 404 for a foreign period and a missing one.
 *
 * CONTRACT: A PERIOD HOLDS ONE REGULAR RUN (MNE-001-659, #601). The regular
 * run is the period's ordinary payroll (`TipoNomina` O); what is paid apart
 * from it goes in a run of its own type (bonus, final, off_cycle), and those
 * are created as before. A second regular run was accepted, and it is two
 * ordinary paychecks for one worker and one period. It is refused (409)
 * whatever the status of the one that stands, except `voided`: an unapproved
 * run is calculated again, not doubled, and an approved one is sealed.
 *
 * The read of the period LOCKS its row, so two creations over one period go
 * one after the other; `pay_runs` has no unique index for this. The insert
 * carries the condition itself and answers with the run that stands. That
 * probe must be a statement AFTER the lock, never a subquery of the locking
 * read: under READ COMMITTED a statement sees what was committed when it
 * began, which is before it waited.
 */
export async function createPayRun(input: PayRunInput, scope: Scope): Promise<string> {
  const entity = scope.kind === 'entity' ? ` AND ${periodoEnEntidad('pay_periods.id', 3)}` : '';
  const id = uuidv4();
  return withTransaction(async (client) => {
    // NO KEY UPDATE: it stops another creation, and not the FOR KEY SHARE a
    // foreign key takes on the period.
    const periodResult = await client.query<{ tax_year: number }>(
      `SELECT tax_year FROM pay_periods WHERE id = $1 AND tenant_id = $2${entity}
          FOR NO KEY UPDATE OF pay_periods`,
      scope.kind === 'entity'
        ? [input.pay_period_id, scope.tenantId, scope.entityId]
        : [input.pay_period_id, scope.tenantId]
    );
    if (periodResult.rows.length === 0) throw new NotFoundError('Pay period', input.pay_period_id);

    // One row back is the regular run that stands, and nothing was inserted;
    // none is the run created. `standing` is not read for another run type.
    const standing = await client.query<{ id: string; status: string }>(
      `WITH standing AS (
         SELECT id, status FROM pay_runs
          WHERE pay_period_id = $3 AND tenant_id = $2
            AND run_type = 'regular' AND status <> 'voided'
            AND $4::varchar = 'regular'
          ORDER BY created_at, id
          LIMIT 1
       ), created AS (
         INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used, created_by)
         SELECT $1::uuid, $2, $3, $4::varchar, 'draft', $5::int, $6::uuid
          WHERE NOT EXISTS (SELECT 1 FROM standing)
       )
       SELECT id, status FROM standing`,
      [
        id, scope.tenantId, input.pay_period_id, input.run_type || 'regular',
        periodResult.rows[0].tax_year, input.created_by,
      ]
    );
    if (standing.rows.length > 0) {
      throw new ConflictError({
        key: 'payrun.create.regular_run_exists',
        params: { period: input.pay_period_id, run: standing.rows[0].id, status: standing.rows[0].status },
      });
    }
    return id;
  });
}

/**
 * Calculates a run WHOLE OR NOT AT ALL, and again while it is not approved
 * (MNE-001-657, #601).
 *
 * Everything the calculation writes goes through ONE transaction: the gate,
 * the removal of the paychecks the run had, each paycheck with its rows, and
 * the totals. It used to commit `calculating` and then paycheck by paycheck:
 * a failure for the third employee left two paychecks and a run that could
 * not be calculated again, since nothing removed them and the paycheck insert
 * refuses a duplicate on purpose. Now a failure anywhere rolls the run back
 * to the status, the totals and the paychecks it had.
 *
 * A second calculation REPLACES: the run holds the employees of the last
 * inputs and nobody else, which is what makes its totals the sum of its
 * paychecks. Whoever sent a run in several calls sends it in one.
 *
 * It answers with its WARNINGS (MNE-001-636, #953): a Mexican run paid after
 * the day a yearly parameter takes its new value, with no row from that day,
 * names the value it used and since when (`annual-parameters.ts`). So does a
 * disability leave whose days the reader has to look at
 * (MNE-001-1258, `disability-leave.ts`). A warning changes no amount and stops
 * nothing.
 *
 * With `ptu` (MNE-001-943) the run pays the PTU of a year: its inputs are read
 * from the distribution sheet and `employee_inputs` is not read. It is an
 * argument of its own, never a field of `input`: the REST body is spread there.
 */
export async function calculatePayRun(
  payRunId: string,
  input: PayRunInput,
  scope: Scope,
  ptu?: PtuRunRequest
): Promise<PayRunCalculation> {
  const totals = await withTransaction((client) => calculateRunOn(client, payRunId, input, scope, ptu));
  // After the commit: a webhook never announces a calculation that rolled back.
  await dispatchEvent(input.tenant_id, 'payroll.run.calculated', {
    pay_run_id: totals.id,
    total_gross: totals.gross,
    total_net: totals.net,
    employee_count: totals.employees,
  });
  payRunStateTransitions.inc({ from: 'draft', to: 'calculated', country: 'unknown' });
  return { warnings: totals.warnings };
}

/** One notice of a paycheck: about a leave, or about the days its quotas count. */
export type PaycheckNotice = CalculatedPaycheck['notices'][number];

/** One warning: a notice of a paycheck carries `reason`, a yearly parameter does not. */
export type PayRunWarning = StaleAnnualParameter | PaycheckNotice;

/** What a calculation answers besides what it wrote. */
export interface PayRunCalculation {
  warnings: PayRunWarning[];
}

/** The writes of one calculation, on the transaction that makes them one. */
async function calculateRunOn(
  client: PoolClient,
  payRunId: string,
  request: PayRunInput,
  scope: Scope,
  ptu?: PtuRunRequest
): Promise<{ id: string; gross: string; net: string; employees: number; warnings: PayRunWarning[] }> {
  // LA PRIMERA ESCRITURA ES LA PUERTA, y no tenía cerradura: `WHERE id = $1`
  // a secas. Medido contra Postgres, `POST /pay-runs/<corrida de B>/calculate`
  // con una sesión de A contestaba 200 y dejaba la corrida de B con
  // `total_gross` en 0.00 y `employee_count` en 0 — o sea que el recálculo no
  // sólo miraba los libros de al lado: los reescribía. El alcance va aquí,
  // en la transición a `calculating`, porque todo lo que sigue cuelga de que
  // esta fila sea del alcance.
  //
  // And the gate carries its STATE (MNE-001-068). Without it an approved or
  // paid run went back to `calculating`: its employer liability was already
  // written, and its paychecks would now be replaced. Draft, calculated and a
  // run an earlier failure left in `calculating` may be calculated; a sealed
  // one may not.
  //
  // The row stays locked until the commit, so an approval or another
  // calculation of this run waits for this one instead of interleaving.
  const alcance = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);
  const puerta = await client.query<{ id: string; pay_period_id: string }>(
    `UPDATE pay_runs SET status = 'calculating' WHERE id = $1 AND ${alcance.sql}
        AND status IN ('draft', 'calculating', 'calculated')
     RETURNING id, pay_period_id`,
    [payRunId, ...alcance.valores]
  );
  if (puerta.rowCount === 0) {
    const current = await client.query<{ status: string }>(
      `SELECT status FROM pay_runs WHERE id = $1 AND ${alcance.sql}`,
      [payRunId, ...alcance.valores]
    );
    if (current.rows.length === 0) throw new NotFoundError('Pay run', payRunId);
    throw new ConflictError(
      `Cannot calculate pay run in status ${current.rows[0].status}: only draft or calculated runs are calculated`
    );
  }

  // ONE CALCULATION OF A PERIOD AT A TIME (MNE-001-1434). A paycheck charges
  // the ISR, IMSS and INFONAVIT the period's other runs did not, and reads them
  // more than once: two runs calculated together would not see each other, or
  // would see each other halfway, and charge a day twice or in no month. The
  // lock is taken after the run's own row and goes with the transaction. It is
  // not the period's row: creating a run there does not wait.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`pay_run_calculation:${puerta.rows[0]?.pay_period_id}`]);

  // A PTU run takes its amounts from the sheet of the year; any other run may
  // not type the PTU of a year that has one (MNE-001-943).
  const sheet = ptu ? await ptuRunInputs(client, payRunId, ptu) : null;
  if (!sheet) await refuseTypedPtu(client, request.tenant_id, payRunId, request.employee_inputs);
  const input: PayRunInput = sheet ? { ...request, employee_inputs: sheet.inputs } : request;

  let totalGross = new Decimal(0);
  let totalPreTax = new Decimal(0);
  let totalPostTax = new Decimal(0);
  let totalEeTax = new Decimal(0);
  let totalErTax = new Decimal(0);
  let totalNet = new Decimal(0);
  let mexicanPayDate: string | undefined;
  const notices: PaycheckNotice[] = [];

  // Overtime is checked for EVERY employee before the first paycheck is
  // calculated (MNE-001-110): a refused line costs no paycheck's work.
  for (const emp of input.employee_inputs) {
    await checkOvertimeLines({
      tenant_id: input.tenant_id,
      pay_run_id: payRunId,
      employee_id: emp.employee_id,
      earnings: emp.earnings,
    });
  }

  // The same for the US bracket tables (MNE-001-353): every employee and every
  // missing table is named in ONE error, before any paycheck exists. What every
  // paycheck of the run reads alike is read once (MNE-001-927), from here on.
  const readings: RunReadings = sheet ? { ptu: sheet.details } : {};
  const missingTables: string[] = [];
  for (const emp of input.employee_inputs) {
    missingTables.push(...await checkUsTaxTables({
      tenant_id: input.tenant_id,
      pay_run_id: payRunId,
      employee_id: emp.employee_id,
      earnings: emp.earnings,
    }, readings));
  }
  if (missingTables.length > 0) {
    throw new ValidationError(
      `The run cannot be calculated, no paycheck was written:\n${missingTables.join('\n')}`,
      'employee_inputs'
    );
  }

  // And a Mexican worker with the employer registration and no SBC (MNE-001-1052): the IMSS
  // calculators would charge 0.00 in silence. One query for the run, before anything is replaced.
  // A PTU run charges no quota, and a former worker may have no SBC on record.
  if (!sheet) await checkContributionBases(client, input.tenant_id, payRunId, input.employee_inputs.map((e) => e.employee_id));

  // And a US worker with no work state (MNE-001-1117): the paycheck would carry no state
  // income tax, SDI or SUTA, with no word. Here, where the CLI and REST meet.
  await checkUsWorkStates(client, input.tenant_id, payRunId, input.employee_inputs.map((e) => e.employee_id));

  // THE PAYCHECKS THE RUN HAD GO, with their earnings, deductions and taxes
  // (ON DELETE CASCADE): those of an earlier calculation, or those a failure
  // halfway left before this was one transaction. The run is named with the
  // gate's own predicate and must still be `calculating`, so the statement
  // carries the scope itself instead of leaning on the one before it.
  //
  // Except one that ALREADY LEFT THE SYSTEM. The payroll CFDI and the deposit
  // file refuse an unapproved run since MNE-001-720 (`runIsReleased`), but a
  // run whose paycheck was stamped or batched before that still holds it; a
  // stamp is cancelled before the SAT, not erased here. The statement counts
  // them as it deletes, and the refusal rolls the deletion back.
  const replaced = await client.query<{ left_the_system: number }>(
    `WITH gone AS (
       DELETE FROM paychecks
        WHERE paychecks.pay_run_id = $1 AND paychecks.tenant_id = $2
          AND EXISTS (SELECT 1 FROM pay_runs
                       WHERE pay_runs.id = paychecks.pay_run_id AND ${alcance.sql}
                         AND pay_runs.status = 'calculating')
       RETURNING cfdi_status, direct_deposit_batch_id
     )
     SELECT COUNT(*) FILTER (
              WHERE (cfdi_status IS NOT NULL AND cfdi_status <> 'failed')
                 OR direct_deposit_batch_id IS NOT NULL
            )::int AS left_the_system
       FROM gone`,
    [payRunId, ...alcance.valores]
  );
  if (replaced.rows[0].left_the_system > 0) {
    throw new ConflictError({
      key: 'payrun.calculate.paycheck_left_the_system',
      params: { id: payRunId, count: replaced.rows[0].left_the_system },
    });
  }

  for (const emp of input.employee_inputs) {
    const result = await calculatePaycheck(
      {
        tenant_id: input.tenant_id,
        pay_run_id: payRunId,
        employee_id: emp.employee_id,
        earnings: emp.earnings,
        deductions: emp.deductions,
        hours_worked: emp.hours_worked,
      },
      client,
      readings
    );
    totalGross = totalGross.plus(result.gross_earnings);
    totalPreTax = totalPreTax.plus(result.pre_tax_deductions);
    totalPostTax = totalPostTax.plus(result.post_tax_deductions);
    totalEeTax = totalEeTax.plus(result.employee_taxes);
    totalErTax = totalErTax.plus(result.employer_taxes);
    totalNet = totalNet.plus(result.net_pay);
    if (result.country_code === 'MX') mexicanPayDate ??= result.pay_date;
    notices.push(...result.notices);
  }

  // Once per run, on the pay date every paycheck of the run shares: never per paycheck.
  const warnings = [...(mexicanPayDate ? await staleAnnualParameters(mexicanPayDate, client) : []), ...notices];

  // El cierre lleva el alcance OTRA VEZ, con su propio índice. No es
  // redundante por gusto: la puerta de arriba y este cierre son dos viajes
  // separados, y entre ellos corre el cálculo entero de todos los recibos.
  // And its state: it closes the run this transaction opened, and a close
  // that touches no row is an error, not a silence.
  const alcanceFinal = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 10);
  const closing = await client.query(
    `UPDATE pay_runs SET
       status = 'calculated',
       total_gross = $1,
       total_pre_tax_deductions = $2,
       total_post_tax_deductions = $3,
       total_employee_taxes = $4,
       total_employer_taxes = $5,
       total_net_pay = $6,
       total_employer_cost = $7,
       employee_count = $8,
       calculated_at = NOW()
     WHERE id = $9 AND ${alcanceFinal.sql} AND status = 'calculating'`,
    [
      totalGross.toFixed(2),
      totalPreTax.toFixed(2),
      totalPostTax.toFixed(2),
      totalEeTax.toFixed(2),
      totalErTax.toFixed(2),
      totalNet.toFixed(2),
      totalGross.plus(totalErTax).toFixed(2),
      input.employee_inputs.length,
      payRunId,
      ...alcanceFinal.valores,
    ]
  );
  if (closing.rowCount !== 1) {
    throw new ConflictError({ key: 'payrun.calculate.changed_meanwhile', params: { id: payRunId } });
  }
  return { id: puerta.rows[0]?.id ?? payRunId, gross: totalGross.toFixed(2), net: totalNet.toFixed(2), employees: input.employee_inputs.length, warnings };
}

export interface PayRunSummary {
  id: string;
  pay_period_id: string;
  run_type: string;
  status: string;
  tax_year_used: number;
  employee_count: number;
  total_gross: string;
  total_employee_taxes: string;
  total_employer_taxes: string;
  total_net_pay: string;
  total_employer_cost: string;
}

/** One run of the scope, or NotFoundError: a foreign run and a missing one answer alike. */
export async function getPayRun(payRunId: string, scope: Scope): Promise<PayRunSummary> {
  const runScope = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);
  const r = await query<PayRunSummary>(
    `SELECT id, pay_period_id, run_type, status, tax_year_used, employee_count,
            total_gross::text AS total_gross, total_employee_taxes::text AS total_employee_taxes,
            total_employer_taxes::text AS total_employer_taxes,
            total_net_pay::text AS total_net_pay, total_employer_cost::text AS total_employer_cost
       FROM pay_runs WHERE id = $1 AND ${runScope.sql}`,
    [payRunId, ...runScope.valores]
  );
  if (r.rows.length === 0) throw new NotFoundError('Pay run', payRunId);
  return r.rows[0];
}

/**
 * APROBAR ES CERRAR, Y AL CERRAR SE APUNTA LO QUE EL PATRÓN DEBE.
 *
 * La aprobación es el momento en que los números de la corrida dejan de
 * moverse, así que es el momento en que el pasivo patronal —IMSS e INFONAVIT
 * patronales, y el ISN de cada estado— pasa de ser un cálculo a ser una deuda
 * con fecha límite. Hasta esta pieza nadie escribía `employer_tax_liabilities`
 * y las formas que la suman reportaban ceros con aspecto de números.
 *
 * VA DENTRO DE LA MISMA TRANSACCIÓN que el cambio de estado, no después: si
 * el pasivo no se puede escribir, la corrida no queda aprobada. Una corrida
 * aprobada sin su pasivo es exactamente el estado que este tramo repara, y
 * dejarlo ocurrir «sólo cuando falla la segunda mitad» lo vuelve intermitente,
 * que es peor que constante.
 *
 * Lo que NO detiene la aprobación es una tasa de ISN sin capturar: eso vuelve
 * como hallazgo bloqueante en el resultado, con el estado y el periodo
 * nombrados, para que el llamador lo enseñe. Detener la nómina de todos porque
 * a un estado le falta el dato en el catálogo sería cambiar una omisión por
 * una parálisis; lo que no se permite es que se vuelva un cero silencioso.
 */
export async function approvePayRun(
  requestedId: string,
  approvedBy: string,
  scope: Scope,
  options: { dryRun?: boolean } = {}
): Promise<ResultadoAcumulacion> {
  // The run is the one the database found, by the id it writes: PostgreSQL also reads one in capitals or without hyphens
  // (MNE-001-1434).
  let payRunId = requestedId;
  let tenantId = '';
  let pasivo: ResultadoAcumulacion | undefined;
  const alcance = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);
  try {
    await withTransaction(async (client) => {
      // EL ALCANCE VA EN LA MISMA SENTENCIA QUE BLOQUEA (T9c · #96). La consulta
      // no llevaba ni inquilino: un id adivinado aprobaba la corrida de otro
      // despacho, y con ella el pasivo patronal y el permiso para postear y
      // pagar. La entidad tampoco la acotaba nadie —`pay_runs` no tiene
      // `entity_id`—, así que la sociedad hermana caía con sólo cambiar la
      // cabecera, guarda de entidad montada incluida: la guarda valida la
      // entidad DECLARADA, acotar la consulta es otra defensa, y hacen falta
      // las dos.
      //
      // Comprobar aquí y actualizar después por `id` a secas es correcto
      // porque el `FOR UPDATE` de esta misma línea tiene la fila tomada hasta
      // el final de la transacción. Fuera de una transacción con bloqueo, el
      // predicado tiene que ir en el UPDATE —ver `markPayRunPaid`.
      const res = await client.query<{ id: string; status: string; tenant_id: string }>(
        `SELECT id, status, tenant_id FROM pay_runs WHERE id = $1 AND ${alcance.sql} FOR UPDATE`,
        [requestedId, ...alcance.valores]
      );
      if (res.rows.length === 0) throw new NotFoundError('Pay run', requestedId);
      payRunId = res.rows[0].id;
      if (res.rows[0].status !== 'calculated') {
        throw new ConflictError(`Cannot approve pay run in status ${res.rows[0].status}`);
      }
      tenantId = res.rows[0].tenant_id;
      // A PTU run is sealed only while it still ties to its sheet (MNE-001-943).
      await checkPtuAtApproval(client, tenantId, payRunId);
      // One approval of the entity at a time from here on: the checks below and the
      // accrual read what other approvals wrote (MNE-001-1434).
      await lockLiabilitiesOfRun(client, { tenantId, payRunId });
      // Nor one whose months a run approved since charged or moved, nor one that moves
      // quotas out of a month settled since it was calculated.
      await refuseMonthsChargedMeanwhile(client, { tenantId, payRunId });
      await refuseMoveOutOfSettledMonth(client, { tenantId, payRunId });
      await client.query(
        `UPDATE pay_runs SET status = 'approved', approved_by = $1, approved_at = NOW() WHERE id = $2`,
        [approvedBy, payRunId]
      );
      pasivo = await acumularPasivoPatronal({ tenantId, payRunId, approving: true }, client);
      // The rehearsal (MNE-001-068) is the real approval, rolled back: the
      // liability rows and the blocking findings it shows are the ones the
      // approval would write, not a second calculation of them.
      if (options.dryRun === true) throw new ApprovalRehearsal();
    });
  } catch (err) {
    if (!(err instanceof ApprovalRehearsal)) throw err;
    return pasivo!;
  }
  const resultado = pasivo!;
  await dispatchEvent(tenantId, 'payroll.run.approved', {
    pay_run_id: payRunId,
    approved_by: approvedBy,
    pasivo_renglones: resultado.renglones.length,
    hallazgos_bloqueantes: hallazgosQueBloquean(resultado.hallazgos).length,
  });
  payRunStateTransitions.inc({ from: 'calculated', to: 'approved', country: 'unknown' });
  return resultado;
}

/** Thrown inside the approval transaction to roll a rehearsal back. */
class ApprovalRehearsal extends Error {}

export async function markPayRunPaid(payRunId: string, scope: Scope): Promise<void> {
  // `status = 'paid'` AFIRMA QUE EL DINERO SALIÓ, y lo afirmaba sobre
  // cualquier corrida del sistema: un solo UPDATE por `id`, sin inquilino ni
  // entidad. Aquí el alcance va DENTRO del UPDATE y no en una comprobación
  // previa, porque esto no corre en transacción con bloqueo: mirar primero y
  // escribir después deja la ventana entre las dos sentencias.
  const alcance = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);
  const res = await query<{ id: string; tenant_id: string }>(
    `UPDATE pay_runs SET status = 'paid', paid_at = NOW()
     WHERE id = $1 AND ${alcance.sql} AND status = 'approved' RETURNING id, tenant_id`,
    [payRunId, ...alcance.valores]
  );
  if (res.rows[0]) {
    await dispatchEvent(res.rows[0].tenant_id, 'payroll.run.paid', { pay_run_id: res.rows[0].id });
    payRunStateTransitions.inc({ from: 'approved', to: 'paid', country: 'unknown' });
    return;
  }

  // Cero filas dice DOS cosas a la vez, y sólo una de ellas es un 404. La
  // segunda pregunta es por tanto si la corrida está en el alcance; el
  // predicado es el mismo, así que no reabre nada: el UPDATE de arriba ya se
  // negó a escribir, y esto sólo elige qué contestar.
  const visible = await query<{ status: string }>(
    `SELECT status FROM pay_runs WHERE id = $1 AND ${alcance.sql}`,
    [payRunId, ...alcance.valores]
  );
  if (visible.rows.length === 0) throw new NotFoundError('Pay run', payRunId);

  // CONTRACT: in scope and not approved is a 409 that names the status
  // (MNE-001-280): `ok` is answered only when `paid` was written. A run
  // already paid answers the same way, since this call paid nothing.
  throw new ConflictError({
    key: 'payrun.mark_paid.not_approved',
    params: { id: payRunId, status: visible.rows[0].status },
  });
}
