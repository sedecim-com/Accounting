import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { withTransaction } from '../../../database/connection.js';
import { addCalendarDays, daysBetween, toCalendarDate } from '../../../utils/calendar-date.js';
import type { Scope } from '../../../database/scope.js';
import { AppError, ConflictError, NotFoundError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { safeErrorLog } from '../../../utils/safe-error-log.js';
import { pacRouter } from '../../integrations/mexico/pac/pac-router.js';
import { estadoParaPersistir } from '../../integrations/mexico/pac/simulacion.js';
import { cfdiIsFreeToStamp, FREE_TO_STAMP } from '../../integrations/mexico/pac/stamp-once.js';
import { PAY_RUN_TYPES } from '../../../database/enums.js';
import type { PayFrequency } from '../tax-engine/tax-engine.interface.js';
import { OTHER_INCOME_KEY } from './other-income-key.js';
import { DISABILITY_TYPE_KEYS, LEAVE_DEDUCTION_KEY, LEAVE_PERCEPTION_KEY } from './disability-leave.js';
import { storedIsrParts, type StoredIsrEarning } from './isr-exemption.js';
import { EMPLOYMENT_DATES_DETAIL, ordinaryPaidDays, shortOfTheDaysWorked, type EmploymentDates } from './ordinary-paid-days.js';
import { closingContributionBase } from './contribution-base.js';
import { EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL } from './employment-subsidy-month.js';
import { cfdiTimestampAt, placeOfIssueZone } from '../../sat/cfdi40/place-of-issue-clock.js';
import { runIsReleased, type PayRunStatus } from '../common/pay-run-release.js';
import {
  CFDI_EMPLOYEE_NUMBER,
  CONTRACT_TYPE_KEYS,
  EMPLOYEE_FISCAL_PATTERNS,
  MX_STATE_KEYS,
  REGIME_TYPE_KEYS,
  SUBORDINATE_CONTRACTS,
  WAGES_REGIME,
  riskClassOf,
} from '../common/employee-service.js';
import { rfcPersonType } from '../../entity/fiscal-identity.js';
import type { TranslationKey } from '../../../i18n/index.js';

// ============================================================
// CFDI 4.0 PAYROLL — voucher type N (Comprobante Tipo N) + Nomina 1.2 complement
// Generates XML, stamps via multi-PAC router, persists UUID.
// ============================================================

interface CfdiStampResult {
  paycheck_id: string;
  cfdi_uuid: string;
  cfdi_status: 'stamped' | 'failed';
  provider_used: string;
  xml: string;
  fecha_timbrado: string | Date;
  no_certificado_sat: string;
}

/**
 * CONTRACT: a paycheck that holds a payroll CFDI is not stamped again
 * (MNE-001-736, #601). The rule is the one the income CFDI follows too, in
 * stamp-once.ts: `stamped` holds the paycheck; no status, `pending`, `failed`
 * and `cancelled` let it be stamped. A paycheck with no status is shown as
 * `pending` (paycheck-read-service.ts). No door cancels a payroll CFDI yet:
 * `cancelled` is the door left for it.
 */
export const paycheckIsFreeToStamp = cfdiIsFreeToStamp;

/** What the PAC answered, kept outside the transaction that writes it down. */
interface Issued {
  cfdi?: { uuid: string; provider: string };
}

/**
 * EL TIMBRE ES IRREVERSIBLE Y SALE DEL SISTEMA, y la consulta decía
 * `WHERE p.id = $1` (T9c · #96).
 *
 * Recibía `tenantId` en el contexto y NO lo usaba en el SQL: un id de recibo
 * bastaba para armar el CFDI de nómina de cualquier despacho —con el RFC, la
 * CURP y el NSS de su empleado dentro— y mandarlo a timbrar. Medido, una
 * sesión de la sociedad A sobre el recibo de la B llegaba hasta el final y
 * sólo la paraba el guardián del PAC simulado, que es otra puerta que da la
 * casualidad de estar en medio: con un PAC de verdad configurado, el
 * comprobante se emitía.
 *
 * El `JOIN employees e` ya estaba: la entidad no necesita camino aquí, sólo
 * la columna que el JOIN ya trae.
 */
export async function generateAndStampCfdiNomina(
  paycheckId: string,
  context: { tenantId: string; userId: string },
  scope: Scope,
  /** The moment of issue; without it, the clock when the voucher is written. */
  at?: Date
): Promise<CfdiStampResult> {
  // ONE TRANSACTION, AND THE PAYCHECK'S ROW HELD FROM THE READ TO THE WRITE
  // (MNE-001-736, #601). Two stamps of one paycheck at once both read it
  // unstamped and both reached the PAC. The lock is released by the COMMIT, or
  // by Postgres if the process dies, so no marker is left that someone has to
  // clear; the price is one pooled connection and one row for as long as the
  // PAC takes. The other stamp waits for it, bounded by the pool's
  // `lock_timeout`, and then reads the row as the first one left it.
  //
  // THE CONNECTION IS LISTENED TO FOR AS LONG AS THE TRANSACTION HOLDS IT. The
  // transaction is open and idle while the PAC works. `pg` hands the loss of a
  // connection somebody holds to its `error` event, and with nobody listening
  // Node ends the process: the listener is what lets the write fail and say
  // which UUID it could not record. It goes on with the transaction and comes
  // off once the connection is back in the pool, never earlier: `pg` may learn
  // of the loss after the PAC answered, and then it rejects the statement in
  // flight (the UPDATE, or the COMMIT) with the server's FATAL BEFORE it emits
  // the event, which comes with the ROLLBACK (measured, pg 8.23.1, and seen
  // unhandled on develop's CI). A lost connection keeps it, because the driver
  // reports the loss twice and is then dropped by the pool.
  const issued: Issued = {};
  const held: { tx?: PoolClient } = {};
  let lost = false;
  const connectionLost = (): void => {
    lost = true;
  };
  try {
    return await withTransaction((tx) => {
      held.tx = tx;
      tx.on('error', connectionLost);
      return stampHoldingThePaycheck(tx, paycheckId, context, scope, issued, at);
    });
  } catch (error) {
    // Nothing reached the PAC, or the refusal is already the one below.
    if (!issued.cfdi || (error instanceof AppError && error.code === 'PAYROLL_CFDI_NOT_RECORDED')) throw error;
    throw stampNotRecorded(paycheckId, issued.cfdi, error);
  } finally {
    if (!lost) held.tx?.off('error', connectionLost);
  }
}

/**
 * The PAC issued a CFDI and the paycheck does not carry its UUID: the write
 * failed, or the transaction was lost while the PAC worked. The UUID is said
 * here, in the answer and in the log, because nothing else remembers it.
 */
function stampNotRecorded(
  paycheckId: string,
  cfdi: { uuid: string; provider: string },
  cause: unknown
): AppError {
  logger.error('payroll_cfdi_stamped_not_recorded', {
    paycheckId,
    cfdiUuid: cfdi.uuid,
    provider: cfdi.provider,
    error: cause instanceof Error ? safeErrorLog(cause).message : 'the write of the UUID touched no row',
  });
  return new AppError(500, 'PAYROLL_CFDI_NOT_RECORDED', {
    key: 'payrun.cfdi.stamped_not_recorded',
    params: { id: paycheckId, uuid: cfdi.uuid, provider: cfdi.provider },
  });
}

async function stampHoldingThePaycheck(
  tx: PoolClient,
  paycheckId: string,
  context: { tenantId: string; userId: string },
  scope: Scope,
  issued: Issued,
  at?: Date
): Promise<CfdiStampResult> {
  // El eje de entidad va sobre `employees`, que el JOIN ya trae. Un alcance de
  // inquilino no añade nada: `p.tenant_id` ya lo acota.
  const predicadoEntidad =
    scope.kind === 'entity'
      ? { sql: 'e.entity_id = $3', valores: [scope.entityId] }
      : { sql: 'TRUE', valores: [] as string[] };
  const result = await tx.query<{
    paycheck_id: string;
    tenant_id: string;
    cfdi_uuid: string | null;
    cfdi_status: string | null;
    cfdi_stamped_at: Date | null;
    gross_earnings: string;
    net_pay: string;
    isr_withheld: string;
    subsidio_empleo: string;
    subsidio_entregado_efectivo: string;
    subsidy_cash_taken_back: string;
    imss_employee: string;
    infonavit_withheld: string;
    // The driver hands a DATE column over as a `Date`, not as text.
    period_start: Date;
    period_end: Date;
    pay_date: Date;
    tax_year: number;
    emp_first: string;
    emp_middle: string | null;
    emp_last: string;
    emp_second_last: string | null;
    emp_rfc: string | null;
    emp_curp: string | null;
    emp_nss: string | null;
    emp_sbc: string | null;
    emp_number: string;
    tipo_regimen_sat: string | null;
    tipo_contrato_sat: string | null;
    tipo_jornada_sat: string | null;
    riesgo_puesto: string | null;
    puesto: string | null;
    hire_date: Date;
    termination_date: Date | null;
    emp_postal_code: string | null;
    emp_work_state: string | null;
    entity_tax_id: string;
    entity_name: string;
    entity_tax_regime: string | null;
    entity_postal_code: string | null;
    entity_imss_registration: string | null;
    entity_curp: string | null;
    calculated_employment: EmploymentDates | null;
    run_id: string;
    run_status: PayRunStatus;
    run_type: PayRunType;
    pay_frequency: Exclude<PayFrequency, 'annual'>;
  }>(
    `SELECT p.id AS paycheck_id, p.tenant_id,
            p.cfdi_uuid, p.cfdi_status, p.cfdi_stamped_at,
            p.gross_earnings, p.net_pay,
            p.isr_withheld, p.subsidio_empleo, p.subsidio_entregado_efectivo,
            COALESCE(p.calculation_details #>> '{${EMPLOYMENT_SUBSIDY_RECOVERY_DETAIL},in_cash}', '0') AS subsidy_cash_taken_back,
            p.calculation_details -> '${EMPLOYMENT_DATES_DETAIL}' AS calculated_employment,
            p.imss_employee, p.infonavit_withheld,
            pp.period_start, pp.period_end, pp.pay_date, pp.tax_year,
            e.first_name AS emp_first, e.middle_name AS emp_middle, e.last_name AS emp_last,
            e.second_last_name AS emp_second_last, e.work_state AS emp_work_state,
            e.rfc AS emp_rfc, e.curp AS emp_curp, e.nss AS emp_nss, e.sbc AS emp_sbc,
            e.employee_number AS emp_number,
            e.tipo_regimen_sat, e.tipo_contrato_sat, e.tipo_jornada_sat,
            e.riesgo_puesto, e.puesto, e.hire_date, e.termination_date, e.postal_code AS emp_postal_code,
            ent.tax_id AS entity_tax_id, ent.name AS entity_name,
            ent.tax_regime AS entity_tax_regime, ent.tax_postal_code AS entity_postal_code,
            ent.imss_registro_patronal AS entity_imss_registration, ent.curp AS entity_curp,
            pr.id AS run_id, pr.status AS run_status, pr.run_type, ps.frequency AS pay_frequency
     FROM paychecks p
     JOIN pay_runs pr ON pr.id = p.pay_run_id
     JOIN pay_periods pp ON pp.id = pr.pay_period_id
     JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
     JOIN employees e ON e.id = p.employee_id
     JOIN legal_entities ent ON ent.id = e.entity_id
     WHERE p.id = $1 AND p.tenant_id = $2 AND ${predicadoEntidad.sql}
       FOR NO KEY UPDATE OF p FOR KEY SHARE OF pr`,
    [paycheckId, scope.tenantId, ...predicadoEntidad.valores]
  ).catch((error: unknown) => {
    // 55P03 lock_not_available: `lock_timeout` ran out while another stamp, or
    // another writer of the paycheck, held the row. This attempt sent nothing.
    if ((error as { code?: string }).code === '55P03') {
      throw new ConflictError({ key: 'payrun.cfdi.stamp_in_progress', params: { id: paycheckId } });
    }
    throw error;
  });
  if (result.rows.length === 0) throw new NotFoundError('Paycheck', paycheckId);
  const r = result.rows[0];

  // THE RUN'S STATUS, BEFORE ANYTHING ELSE IS READ OR SENT (MNE-001-720, #601).
  // It rides in the statement above, after the scope: a paycheck outside it is
  // still a 404 in any state. A paycheck of a run nobody approved was stamped
  // like any other, and a stamp is cancelled before the SAT, not erased here.
  if (!runIsReleased(r.run_status)) {
    throw new ConflictError({
      key: 'payrun.cfdi.run_not_approved',
      params: { id: paycheckId, run: r.run_id, status: r.run_status },
    });
  }

  // THE PAYCHECK'S OWN CFDI, READ UNDER THE LOCK IN THE STATEMENT ABOVE
  // (MNE-001-736). After the run's status, so a paycheck of an unapproved run
  // still answers that; before anything else is read or sent. A stamp that
  // waited for another one reads the row as that one left it.
  if (!paycheckIsFreeToStamp(r.cfdi_status)) {
    throw new ConflictError({
      key: 'payrun.cfdi.already_stamped',
      params: {
        id: paycheckId,
        uuid: r.cfdi_uuid ?? '-',
        status: r.cfdi_status ?? '-',
        stamped_at: r.cfdi_stamped_at?.toISOString() ?? '-',
      },
    });
  }

  // THE PARTIES' OWN DATA, OR NO STAMP (MNE-001-278, MNE-001-928 and MNE-001-1029, #92).
  // After the two refusals above and before anything else is read: see
  // `payrollCfdiParties`.
  const parties = payrollCfdiParties(r);

  // THE FOUR DATES, AS THE CALENDAR DAYS THE COLUMNS STORE (MNE-001-735, #601).
  // The driver builds a `Date` at local midnight from a DATE column, and a
  // template writes a `Date` as «Fri Aug 14 2026 00:00:00 GMT+0000 (…)»: that
  // text went into the voucher's own number and issue date and into the four
  // dates of the complement, and the unit specs, which hand over strings, never
  // saw it. `toCalendarDate` reads the stored day in any zone and refuses what
  // is not a day, here, before anything is sent: a stamp is not taken back.
  // CONTRACT: FechaPago, FechaInicialPago, FechaFinalPago and
  // FechaInicioRelLaboral are AAAA-MM-DD (the complement's schema, lines 657,
  // 662, 667 and 111).
  const payDate = toCalendarDate(r.pay_date);
  const periodStart = toCalendarDate(r.period_start);
  const periodEnd = toCalendarDate(r.period_end);
  const hireDate = toCalendarDate(r.hire_date);

  // SalarioBaseCotApor IS THE BASE THE QUOTAS PAY ON (MNE-001-1217, #1340):
  // the SBC capped at 25 UMA (LSS art. 28), by the function the IMSS and
  // INFONAVIT engines use, with the UMA of the period's last contribution day.
  // The integrated wage stays the column: the filling guide makes it the wage
  // of LFT art. 84, the one severance pay is computed on (payroll.md).
  // A UMA that cannot be read stops the stamp before anything is sent.
  // CONTRACT: the attribute of the payroll complement the SAT receives.
  const contributionBase =
    parties.integratedWage === null ? null : await closingContributionBase((r.emp_sbc ?? '').trim(), periodStart, periodEnd);

  // Load earnings and deductions, within the paycheck's tenant and entity
  // (MNE-001-640, invariant 4): the scope goes inside each statement, not only
  // inside the one that read the paycheck.
  const childScope = [paycheckId, scope.tenantId, scope.kind === 'entity' ? scope.entityId : null];
  const earnings = await tx.query<StoredPerception>(
    `SELECT cfdi_clave_sat, amount, description, earning_type,
            is_taxable_isr, isr_exempt_amount, isr_taxable_amount, hours, days, disability_type, disability_from, overtime_week
       FROM paycheck_earnings
      WHERE paycheck_id = $1 AND ${paycheckChildInScope('paycheck_earnings')}`,
    childScope
  );
  const deductions = await tx.query<StoredDeduction>(
    `SELECT cfdi_clave_sat, amount, description, deduction_type, days, disability_type, disability_from
       FROM paycheck_deductions
      WHERE paycheck_id = $1 AND NOT is_employer_contribution AND ${paycheckChildInScope('paycheck_deductions')}`,
    childScope
  );

  const totalPercepciones = parseFloat(r.gross_earnings);
  const recovery = subsidyRecoveryNodes({
    subsidy: r.subsidio_empleo, cashTakenBack: r.subsidy_cash_taken_back ?? '0', regime: parties.regime, employee: r.emp_number,
  });
  const deductionsNode = payrollDeductionsNode({
    socialSecurity: r.imss_employee,
    housingCredit: r.infonavit_withheld,
    // A subsidy below zero is what this paycheck takes back: its ISR has a node of its own.
    isrRetained: Decimal.max(0, new Decimal(r.isr_withheld).minus(Decimal.max(0, r.subsidio_empleo))).toFixed(2),
    subsidyRecovery: recovery?.deductions,
    stored: deductions.rows,
  });
  const totalDeducciones = deductionsNode.total;
  // A receipt with no deduction states none of the three (MNE-001-924): see `payrollDeductionsNode`.
  const discount = deductionsNode.xml === '' ? null : totalDeducciones.toFixed(2);

  const subsidyOtherPayment = recovery?.otherPayments ?? employmentSubsidyOtherPayment({
    isr: r.isr_withheld,
    subsidyCaused: r.subsidio_empleo,
    cashHandedOver: r.subsidio_entregado_efectivo ?? '0',
    // The worker's regime as the complement states it below: it decides the subsidy node.
    regime: parties.regime,
    employee: r.emp_number,
  });

  // THE KEY OF EACH PERCEPTION COMES FROM ITS TYPE (MNE-001-931): see `payrollPerceptionsNode`.
  // Before anything is sent, and together with the deductions whose key asks for a node not written yet.
  const perceptionsNode = payrollPerceptionsNode(paycheckId, earnings.rows, deductions.rows);
  const leavesNode = payrollLeavesNode(earnings.rows, deductions.rows);
  const payrollType = payrollTypeForRunType(r.run_type);
  // An ordinary receipt pays days of the employment (MNE-001-1457); an extraordinary one still states
  // #243 · the calendar days of the period, inclusive, less those of a leave it discounts (MNE-001-1273).
  const days = payrollPaidDays({
    paycheckId,
    employee: r.emp_number,
    periodDays: daysBetween(periodStart, periodEnd) + 1,
    ordinaryDays: payrollType === 'O'
      ? () => {
        const receipt = {
          periodStart, periodEnd,
          // The amount in the cents the receipt writes: what it leaves out pays no day.
          earnings: earnings.rows.map((e) => ({
            ...e, amount: centsPaidBy(e), leave_from: e.disability_from ? toCalendarDate(e.disability_from) : null,
            overtime_week: e.overtime_week ? toCalendarDate(e.overtime_week) : null,
          })),
          discountedLeaves: discountedLeavesOf(deductions.rows),
        };
        const daysWith = (employment: EmploymentDates): number => ordinaryPaidDays({ ...receipt, ...employment });
        // The employments the calculation may have read: one, or several that give the same days.
        const statedWith = (...employments: EmploymentDates[]): number => {
          // CONTRACT: the lines prove more days than the receipt would state: 409 before the PAC. The calculation
          // refuses them since MNE-001-1457; an approved run of an earlier version still has them. With several
          // employments, only when each of them contradicts the figure is it certain that it is false.
          const found = employments.map((employment) => shortOfTheDaysWorked({ ...receipt, ...employment }));
          const [short] = found;
          if (short && found.every((f) => f !== null)) {
            throw new ConflictError({
              key: 'payrun.cfdi.paid_days_contradicted',
              params: { id: paycheckId, employee: r.emp_number, ...short },
            });
          }
          return daysWith(employments[0]);
        };
        if (r.calculated_employment) return statedWith(r.calculated_employment);
        // A paycheck of an earlier version did not record its dates: the employee's of today.
        const terminated = r.termination_date ? toCalendarDate(r.termination_date) : null;
        const days = daysWith({ hired: hireDate, terminated });
        // CONTRACT: the end of today may have been written over none or over ANY other one, whichever it is today: only
        // what every end gives is proven, and otherwise it is 409 before the PAC, never a figure that may be false. The
        // hire date is always that of the calculation (no door rewrites it), and so is having no end (none takes one away).
        // NOTE: no time stored says which end the calculation read. `updated_at` is when the writer's transaction BEGAN:
        // it is older than a calculation that ran before that writer committed, and read the end it was replacing.
        if (terminated !== null) {
          const ends = [null, ...Array.from({ length: daysBetween(periodStart, periodEnd) + 2 }, (_, i) => addCalendarDays(periodStart, i - 1))];
          const employments = ends.map((end) => ({ hired: hireDate, terminated: end }));
          const possible = employments.map(daysWith);
          const [fewest, most] = [Math.min(...possible), Math.max(...possible)];
          if (fewest !== most) {
            throw new ConflictError({
              key: 'payrun.cfdi.employment_end_unproven',
              params: { id: paycheckId, employee: r.emp_number, left: terminated, days, fewest, most },
            });
          }
          return statedWith({ hired: hireDate, terminated }, ...employments);
        }
        return statedWith({ hired: hireDate, terminated });
      }
      : undefined,
    received: new Decimal(r.gross_earnings).plus(r.subsidio_entregado_efectivo ?? 0),
    deductions: deductions.rows,
  });

  const paymentPeriodicity = paymentPeriodicityFor(payrollType, r.pay_frequency);
  const seniority = seniorityWeeks(hireDate, periodEnd);

  // CONTRACT: the voucher's subtotal, and the unit value and amount of its one
  // concept, are the perceptions plus the other payments, and its total is the
  // subtotal less the discount (#92, MNE-001-928; the standard of the
  // complement, rev. C, quoted in payroll.md). The total is the stored net
  // pay, which adds the subsidy handed over in cash; the subtotal left it out.
  const subTotal = new Decimal(r.gross_earnings).plus(subsidyOtherPayment?.total ?? 0).toFixed(2);
  const receiverName = [r.emp_first, r.emp_middle, r.emp_last, r.emp_second_last]
    .map((part) => (part ?? '').trim())
    .filter((part) => part !== '')
    .join(' ');

  // CONTRACT: the date of the CFDI is the moment of issue, YYYY-MM-DDThh:mm:ss on
  // the wall clock of the postal code of its place of issue (cfdv40.xsd:729-731;
  // MNE-001-768, #1340), by the clock the income CFDI uses too. It was 10:00:00
  // of the pay date, which has its own attribute: a PAC refuses a CFDI dated in
  // the future or older than 72 hours (RMF 2.7.2.9 fr. I). Read here, once the paycheck's lock is held.
  const issuedAt = cfdiTimestampAt(parties.placeOfIssue, at ?? new Date());

  // CONTRACT: the complement's issuer node carries the CURP of a natural-person employer (NOM6, #1340) and the
  // registration of a contract 01 to 08; with neither, the optional node is left out.
  const issuer = optionalAttribute('Curp', parties.issuerCurp) + optionalAttribute('RegistroPatronal', parties.employerRegistration);

  // Build minimal CFDI 4.0 payroll (Nomina) XML
  // CONTRACT: the receipt carries no FormaPago (decision review #1509). The
  // SAT's payroll guide for CFDI 3.3 asked for 99; the guide for CFDI 4.0, as
  // #1509 quotes it, says the field must not exist, and cfdv40.xsd declares it
  // optional. MetodoPago stays PUE.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:nomina12="http://www.sat.gob.mx/nomina12"
  Version="4.0" TipoDeComprobante="N" Folio="${escapeXml(payrollVoucherNumber(r.emp_number, payDate))}"
  Fecha="${issuedAt}" SubTotal="${subTotal}"
  ${discount === null ? '' : `Descuento="${discount}" `}Total="${parseFloat(r.net_pay).toFixed(2)}"
  Moneda="MXN" LugarExpedicion="${parties.placeOfIssue}" Exportacion="01" MetodoPago="PUE">
  <cfdi:Emisor Rfc="${escapeXml(r.entity_tax_id)}" Nombre="${escapeXml(r.entity_name)}" RegimenFiscal="${parties.issuerRegime}"/>
  <cfdi:Receptor Rfc="${escapeXml(parties.receiverRfc)}" Nombre="${escapeXml(receiverName)}"
    DomicilioFiscalReceptor="${parties.receiverPostalCode}" RegimenFiscalReceptor="605" UsoCFDI="CN01"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="84111505" Cantidad="1" ClaveUnidad="ACT" Descripcion="Pago de nómina"
      ValorUnitario="${subTotal}" Importe="${subTotal}"${discount === null ? '' : ` Descuento="${discount}"`} ObjetoImp="01"/>
  </cfdi:Conceptos>
  <cfdi:Complemento>
    <nomina12:Nomina Version="1.2" TipoNomina="${payrollType}"
      FechaPago="${payDate}" FechaInicialPago="${periodStart}" FechaFinalPago="${periodEnd}"
      NumDiasPagados="${days}" TotalPercepciones="${totalPercepciones.toFixed(2)}"${
        discount === null ? '' : `\n      TotalDeducciones="${discount}"`
      }${subsidyOtherPayment ? ` TotalOtrosPagos="${subsidyOtherPayment.total}"` : ''}>
${issuer === '' ? '' : `      <nomina12:Emisor${issuer}/>\n`}      <nomina12:Receptor Curp="${parties.receiverCurp}"${optionalAttribute('NumSeguridadSocial', parties.socialSecurityNumber)}
        FechaInicioRelLaboral="${hireDate}" Antigüedad="${seniority}"
        TipoContrato="${parties.contract}" TipoJornada="${r.tipo_jornada_sat || '01'}"
        TipoRegimen="${parties.regime}" NumEmpleado="${escapeXml(r.emp_number)}"${optionalAttribute('Puesto', r.puesto?.trim() || null)}${optionalAttribute('RiesgoPuesto', parties.riskClass)}${optionalAttribute('SalarioBaseCotApor', contributionBase)}${optionalAttribute('SalarioDiarioIntegrado', parties.integratedWage)}
        PeriodicidadPago="${paymentPeriodicity}" ClaveEntFed="${parties.workState}"/>
${perceptionsNode}${deductionsNode.xml}${subsidyOtherPayment?.xml ?? ''}${leavesNode}    </nomina12:Nomina>
  </cfdi:Complemento>
</cfdi:Comprobante>`;

  // Stamp via multi-PAC router (reuses existing integration — failover Finkok → SW Sapien → Edicom).
  // The transaction stays open and idle meanwhile; its connection is listened
  // to by generateAndStampCfdiNomina.
  const stamp = await pacRouter.stamp(xml, { tenantId: context.tenantId, userId: context.userId });
  issued.cfdi = { uuid: stamp.uuid, provider: stamp.provider_used };

  // Un folio simulado no se guarda como timbrado: ver el cerrojo en
  // services/integrations/mexico/pac/simulacion.ts.
  const { cfdi_status } = estadoParaPersistir(stamp);

  // The write names its paycheck by the scope and by the state it was read in.
  // The lock makes any other count unreachable; it is checked all the same,
  // because a UUID that is not written down is a CFDI nobody can cancel.
  const written = await tx.query(
    `UPDATE paychecks SET cfdi_uuid = $1, cfdi_status = $2, cfdi_provider = $3, cfdi_stamped_at = NOW()
     WHERE id = $4 AND tenant_id = $5
       AND (cfdi_status IS NULL OR cfdi_status = ANY($6::text[]))
       AND ($7::uuid IS NULL OR EXISTS (
             SELECT 1 FROM employees e WHERE e.id = paychecks.employee_id AND e.entity_id = $7::uuid))`,
    [
      stamp.uuid, cfdi_status, stamp.provider_used, paycheckId, scope.tenantId,
      FREE_TO_STAMP, scope.kind === 'entity' ? scope.entityId : null,
    ]
  );
  if (written.rowCount !== 1) throw stampNotRecorded(paycheckId, issued.cfdi, undefined);

  return {
    paycheck_id: paycheckId,
    cfdi_uuid: stamp.uuid,
    cfdi_status,
    provider_used: stamp.provider_used,
    xml,
    fecha_timbrado: stamp.fecha_timbrado,
    no_certificado_sat: stamp.no_certificado_sat,
  };
}

/**
 * The tenant and the entity of a paycheck's child row, as a predicate over
 * `$2` (the tenant) and `$3` (the entity, or null under a tenant scope). A
 * child table has no entity_id: it reaches its entity through its paycheck's
 * employee, the road the UPDATE of the stamp takes too.
 */
function paycheckChildInScope(table: 'paycheck_earnings' | 'paycheck_deductions'): string {
  return `${table}.tenant_id = $2
       AND ($3::uuid IS NULL OR EXISTS (
             SELECT 1 FROM employees e JOIN paychecks owner ON owner.employee_id = e.id
              WHERE owner.id = ${table}.paycheck_id AND owner.tenant_id = $2 AND e.entity_id = $3::uuid))`;
}

/**
 * CONTRACT: the employment subsidy node of the payroll CFDI (#600, MNE-001-551).
 *
 * When the subsidy caused exceeds the ISR of the paycheck, the complement
 * declares OtroPago 002 with the cash the paycheck stored. That cash is the law
 * of the payment date, already applied by the calculation
 * (`employment_subsidy.excess_over_isr_paid_share`): the excess until
 * 30 April 2024, 0.00 from 1 May 2024. Nothing is decided here.
 *
 * What the SAT's documents say, as read on 2026-11-19:
 * - Guide («Guía de llenado del comprobante del recibo de pago de nómina y su
 *   complemento», CFDI 4.0 / complement 1.2, last change 16 Jan 2026), field
 *   SubsidioCausado: «Se debe registrar el subsidio causado conforme a la
 *   normatividad vigente. El valor de este dato debe ser mayor o igual que el
 *   valor del campo "Importe" de la Información de OtroPago.» So it is the
 *   whole subsidy of the period (`paychecks.subsidio_empleo`), not the part
 *   the ISR absorbed.
 * - Standard of the complement (revision C, 29 Dec 2021), OtroPago.Importe:
 *   «Si el valor del atributo TipoOtroPago es "002", este atributo debe ser
 *   menor o igual que el valor del atributo SubsidioCausado», and only the
 *   other keys must be above zero. Importe="0.00" is therefore valid, and
 *   TotalOtrosPagos must exist whenever OtrosPagos does.
 *
 * CONTRACT: a receipt of regime 02 (wages) always carries the node (#92,
 * MNE-001-279). The standard, as read on 2026-11-27, asks every regime 02
 * receipt for an OtroPago keyed 002 unless one keyed 007 or 008 is there
 * (NOM105 of the SAT's matrix of 29 Dec 2021), and those are only on the
 * receipt that takes back the subsidy of the month (`subsidyRecoveryNodes`). So with the ISR at or above the subsidy the node states an
 * amount of 0.00 and the subsidy caused, which is the part of the ISR the
 * receipt no longer shows as retained; with no subsidy caused it states 0.00
 * in both.
 *
 * Any other regime must not carry the key 002 (NOM106): with nothing caused
 * above the ISR and nothing handed over no node is written, and otherwise the
 * stamp is refused by key (#1340, MNE-001-1039), because the receipt can
 * neither declare that subsidy nor leave it out. The calculation causes none
 * for a contract 09 or above (MNE-001-1080) nor for a regime other than 02
 * (MNE-001-1230): the decree grants it only to LISR art. 94, first paragraph
 * and fr. I. So it is left only on a paycheck calculated before, or on one
 * whose regime was changed after its run. A cash amount with no
 * excess (a stored paycheck that does not add up) is still declared, so Total
 * keeps its identity; one above the subsidy caused is refused, because a
 * stamped CFDI cannot be taken back.
 */
export function employmentSubsidyOtherPayment(p: {
  isr: string;
  subsidyCaused: string;
  cashHandedOver: string;
  /** The worker's regime key, as the complement states it. */
  regime: string;
  /** The employee's number, for the refusal to name. */
  employee: string;
}): { xml: string; total: string } | null {
  const caused = new Decimal(p.subsidyCaused);
  const cash = new Decimal(p.cashHandedOver);
  if (p.regime !== WAGES_REGIME) {
    if (!caused.greaterThan(p.isr) && !cash.greaterThan(0)) return null;
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.cfdi_subsidy_outside_regime',
        params: { employee: p.employee, regime: p.regime, caused: caused.toFixed(2), cash: cash.toFixed(2) },
      },
      'tipo_regimen_sat'
    );
  }
  if (cash.greaterThan(caused)) {
    throw new ValidationError(
      `The employment subsidy handed over in cash (${cash.toFixed(2)}) is above the subsidy caused ` +
        `(${caused.toFixed(2)}): OtroPago 002 cannot state it`,
      'subsidio_entregado_efectivo'
    );
  }
  const total = cash.toFixed(2);
  const xml = `      <nomina12:OtrosPagos>
        <nomina12:OtroPago TipoOtroPago="002" Clave="002" Concepto="Subsidio para el empleo (efectivamente entregado al trabajador)" Importe="${total}">
          <nomina12:SubsidioAlEmpleo SubsidioCausado="${caused.toFixed(2)}"/>
        </nomina12:OtroPago>
      </nomina12:OtrosPagos>
`;
  return { xml, total };
}

/** One node of the deductions: its SAT key, the employer's control key, and what it says. */
export interface DeductionNode {
  type: string;
  key: string;
  concept: string;
  amount: Decimal.Value;
}

/**
 * CONTRACT: the receipt that takes back the subsidy the month's earlier
 * paychecks gave and was not due (#1776, MNE-001-1315), or null for any other.
 *
 * Appendix 7 of the SAT's payroll guide (last change 16 Jan 2026, read
 * 2026-12-23, quoted in src/ai/docs/payroll.md): deduction 107 with the whole;
 * deduction 002 with the ISR not withheld, and the same amount as OtroPago
 * 007; deduction 071 with the subsidy handed over in cash, and the same amount
 * as OtroPago 008. 002 and 007 cancel out, and so do 071 and 008, so the net
 * falls by the 107 alone and the ISR is in the total of taxes withheld. A part
 * of zero writes no node (NOM96). The guide's description of 008 is longer than
 * the 100 characters nomina12.xsd takes, so its parenthesis is left out. With
 * 007 or 008 there is no OtroPago 002 (NOM105), and a regime other than 02
 * states neither (NOM106).
 */
export function subsidyRecoveryNodes(p: {
  /** `paychecks.subsidio_empleo`: below zero on this receipt alone. */
  subsidy: string;
  cashTakenBack: string;
  regime: string;
  employee: string;
}): { deductions: DeductionNode[]; otherPayments: { xml: string; total: string } } | null {
  const total = new Decimal(p.subsidy).negated();
  if (!total.greaterThan(0)) return null;
  if (p.regime !== WAGES_REGIME) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.payroll.cfdi_subsidy_recovery_outside_regime', params: { employee: p.employee, regime: p.regime, amount: total.toFixed(2) } },
      'tipo_regimen_sat'
    );
  }
  const cash = new Decimal(p.cashTakenBack);
  const isr = total.minus(cash);
  const handedOver = 'Ajuste en Subsidio para el empleo (efectivamente entregado al trabajador)';
  const notDue = 'Subsidio efectivamente entregado que no correspondía';
  const payments = [
    { type: '007', concept: 'ISR ajustado por subsidio', amount: isr },
    { type: '008', concept: notDue, amount: cash },
  ].filter((o) => o.amount.greaterThan(0));
  const xml = payments.map((o) => xmlElement('nomina12:OtroPago', [
    ['TipoOtroPago', o.type], ['Clave', o.type], ['Concepto', o.concept], ['Importe', o.amount.toFixed(2)],
  ], '', '        '));
  return {
    deductions: [
      { type: '002', key: 'ISR', concept: 'ISR', amount: isr },
      { type: '107', key: '107', concept: 'Ajuste al Subsidio Causado', amount: total },
      { type: '071', key: '071', concept: handedOver, amount: cash },
    ],
    otherPayments: { xml: xmlElement('nomina12:OtrosPagos', [], xml.join(''), '      '), total: total.toFixed(2) },
  };
}

/**
 * c_TipoPercepcion as the vendored catNomina.xsd enumerates it (downloaded
 * 2026-11-19, src/services/sat/cfdi40/xsd/provenance.json). A spec holds it
 * equal to the file, so a new download that changes the catalogue says so.
 */
export const PERCEPTION_TYPE_KEYS = [
  '001', '002', '003', '004', '005', '006', '009', '010', '011', '012', '013', '014', '015', '019', '020', '021',
  '022', '023', '024', '025', '026', '027', '028', '029', '030', '031', '032', '033', '034', '035', '036', '037',
  '038', '039', '044', '045', '046', '047', '048', '049', '050', '051', '052', '053', '054', '055', '056', '057',
] as const;

/**
 * CONTRACT: the SAT key of each earning type this system names (#1340,
 * MNE-001-931). What each key means is the SAT's catalogue catNomina.xls
 * (omawww.sat.gob.mx, read 2026-12-17; its names are quoted in
 * src/ai/docs/payroll.md): 001 wages, 002 the year-end bonus, 003 profit
 * sharing, 019 overtime, 020 the Sunday premium, 021 the vacation premium and
 * 028 commissions; hours type 01 is double and 02 triple. `overtime` is the
 * double-paid hours within the LFT limit and `overtime_triple` the hours
 * beyond it (see isr-exemption.ts).
 *
 * A type with no single key in the catalogue (`bonus`, `rest_day_worked`,
 * `social_welfare`, a vacation payment…) is left out: its line stores the
 * key the employer chose, or the stamp is refused.
 */
export const PERCEPTION_KEY_BY_EARNING_TYPE: Readonly<Record<string, { key: string; hoursType?: '01' | '02' }>> = {
  salary: { key: '001' },
  hourly: { key: '001' },
  aguinaldo: { key: '002' },
  ptu: { key: '003' },
  overtime: { key: '019', hoursType: '01' },
  overtime_triple: { key: '019', hoursType: '02' },
  sunday_premium: { key: '020' },
  prima_vacacional: { key: '021' },
  commission: { key: '028' },
};

/**
 * The keys whose node this generator does not write yet, and that node. The
 * standard of the complement (rev. C, 29 Dec 2021, read 2026-12-17) asks for
 * the separation node with 022, 023 and 025, the retirement node with 039 and
 * 044, and the shares node with 045. A receipt without the node is rejected,
 * so the key is refused until the datum exists: the settlement run of
 * MNE-001-938. The leaves of 014 and 006 have theirs (`payrollLeavesNode`).
 */
const PERCEPTION_NODE_NOT_WRITTEN: Readonly<Record<string, string>> = {
  '022': 'SeparacionIndemnizacion',
  '023': 'SeparacionIndemnizacion',
  '025': 'SeparacionIndemnizacion',
  '039': 'JubilacionPensionRetiro',
  '044': 'JubilacionPensionRetiro',
  '045': 'AccionesOTitulos',
};

/** One `paycheck_earnings` row as the payroll CFDI reads it. */
export interface StoredPerception extends StoredIsrEarning {
  earning_type: string;
  cfdi_clave_sat: string | null;
  description: string | null;
  /** NUMERIC: the hours an overtime line pays. */
  hours: string | null;
  /** The days on which those hours were worked (migration 393), or those of the leave a 014 line pays (419). */
  days: number | null;
  /** c_TipoIncapacidad of that leave (migration 419). */
  disability_type?: string | null;
  /** The first day of that leave: a DATE, which the driver hands over as a `Date`. */
  disability_from?: Date | string | null;
  /** The first day of the week an overtime line was worked in (migration 422), a DATE too. */
  overtime_week?: Date | string | null;
}

/** One `paycheck_deductions` row as the payroll CFDI reads it. */
export interface StoredDeduction {
  cfdi_clave_sat: string | null;
  amount: string;
  description: string | null;
  deduction_type: string;
  /** The days and the type of the leave a 006 line discounts (migration 419). */
  days?: number | null;
  disability_type?: string | null;
  /** The first day of that leave: a DATE, which the driver hands over as a `Date`. */
  disability_from?: Date | string | null;
}

/**
 * The three totals of the perceptions node, each the sum of the taxed and
 * exempt amounts of its keys, or null when no line carries one of them: the
 * standard (rev. C) says each must exist with its keys and not otherwise.
 * Separation is 022, 023 and 025; retirement 039 and 044; wages every other key.
 */
export function perceptionTotals(
  lines: readonly { key: string; taxable: Decimal.Value; exempt: Decimal.Value }[]
): { wages: string | null; separation: string | null; retirement: string | null } {
  const group = (key: string): 'wages' | 'separation' | 'retirement' =>
    ['022', '023', '025'].includes(key) ? 'separation' : ['039', '044'].includes(key) ? 'retirement' : 'wages';
  const sumOf = (name: 'wages' | 'separation' | 'retirement'): string | null => {
    const mine = lines.filter((l) => group(l.key) === name);
    return mine.length === 0 ? null : Decimal.sum(0, ...mine.map((l) => new Decimal(l.taxable).plus(l.exempt))).toFixed(2);
  };
  return { wages: sumOf('wages'), separation: sumOf('separation'), retirement: sumOf('retirement') };
}

/**
 * CONTRACT: the perceptions node of the payroll CFDI (#1340, MNE-001-931).
 *
 * The key of a line was the one typed on it or 001, so a year-end bonus with
 * no key was declared as wages, no line carried the overtime node, and the
 * wages total was the whole gross. Now the key is the type's in
 * `PERCEPTION_KEY_BY_EARNING_TYPE`; a type outside the table takes the key its
 * line stored, if the catalogue has it. Refused, as items of ONE refusal
 * before anything is sent: a line with no key, a stored key outside the
 * catalogue or other than its type's, a key whose node is not written yet
 * an overtime line whose node cannot be written, a leave line (014, or a
 * deduction 006) that does not state its days and type or is under a cent, and both on one receipt.
 *
 * The overtime node (019): the standard asks for it with the key and not
 * otherwise. The filling guide (CFDI 4.0, complement 1.2, read 2026-12-17,
 * quoted in src/ai/docs/payroll.md) asks for the days on which overtime was
 * worked, the line's `days`; the whole hours, a fraction rounded, here half
 * up; the hours type, from the earning type; and the amount paid for them,
 * the line's amount.
 *
 * The exempt part is the one the ISR was computed with (#297, MNE-001-063):
 * `storedIsrParts` reads back what the row stored.
 *
 * A line of 0.00 paid nothing and is not written: the guide asks for an amount
 * above zero, and the SAT's revision E (in force 1 Jan 2026) rejects a
 * perception whose two amounts are zero (MNE-001-1366).
 */
export function payrollPerceptionsNode(
  paycheckId: string,
  rows: readonly StoredPerception[],
  deductions: readonly StoredDeduction[]
): string {
  const refused: KeyedText[] = [];
  const paid = rows.filter((row) => {
    const { taxable, exempt } = storedIsrParts(row);
    return taxable.toFixed(2) !== '0.00' || exempt.toFixed(2) !== '0.00';
  });
  if (rows.length > 0 && paid.length === 0) refused.push({ key: 'payroll.cfdi.perception.nothing_paid' });
  // CONTRACT (MNE-001-1457): the leave node would state days that neither the perception nor NumDiasPagados carries.
  for (const row of rows.filter((x) => leaveKeyOf(x) === LEAVE_PERCEPTION_KEY && centsPaidBy(x).isZero())) {
    refused.push({ key: 'payroll.cfdi.line.leave_under_a_cent', params: { kind: 'perception', type: row.earning_type, key: LEAVE_PERCEPTION_KEY, amount: row.amount } });
  }
  const lines = paid.map((row) => {
    const parts = storedIsrParts(row);
    const type = row.earning_type;
    const stored = (row.cfdi_clave_sat ?? '').trim();
    const known = Object.hasOwn(PERCEPTION_KEY_BY_EARNING_TYPE, type) ? PERCEPTION_KEY_BY_EARNING_TYPE[type] : undefined;
    const key = known?.key ?? stored;
    if (known !== undefined && stored !== '' && stored !== known.key) {
      refused.push({ key: 'payroll.cfdi.perception.key_contradicts_type', params: { type, stored, expected: known.key } });
    } else if (key === '') {
      refused.push({ key: 'payroll.cfdi.perception.no_key', params: { type } });
    } else if (!(PERCEPTION_TYPE_KEYS as readonly string[]).includes(key)) {
      refused.push({ key: 'payroll.cfdi.perception.key_not_in_catalogue', params: { type, stored: key } });
    } else if (Object.hasOwn(PERCEPTION_NODE_NOT_WRITTEN, key)) {
      refused.push({ key: 'payroll.cfdi.line.node_not_written', params: { type, key, node: PERCEPTION_NODE_NOT_WRITTEN[key] } });
    } else if (key === OTHER_INCOME_KEY && parts.exempt.toFixed(2) !== '0.00') {
      refused.push({ key: 'payroll.cfdi.perception.other_income_exempt', params: { type, exempt: parts.exempt.toFixed(2) } });
    } else if (key === LEAVE_PERCEPTION_KEY && !statesItsLeave(row)) {
      refused.push({ key: 'payroll.cfdi.line.leave_not_recorded', params: { kind: 'perception', type, key } });
    }
    let overtime = '';
    if (key === '019') {
      const hours = row.hours === null ? null : new Decimal(row.hours).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      if (known?.hoursType === undefined) {
        refused.push({ key: 'payroll.cfdi.perception.overtime_hours_type', params: { type } });
      } else {
        if (row.days === null || !Number.isInteger(Number(row.days)) || Number(row.days) < 1) {
          refused.push({ key: 'payroll.cfdi.perception.overtime_days', params: { type } });
        }
        if (hours === null || hours.lessThan(1)) {
          refused.push({ key: 'payroll.cfdi.perception.overtime_hours', params: { type } });
        }
        overtime = xmlElement('nomina12:HorasExtra', [
          ['Dias', String(row.days)],
          ['TipoHoras', known.hoursType],
          ['HorasExtra', hours?.toFixed(0) ?? null],
          ['ImportePagado', parts.taxable.plus(parts.exempt).toFixed(2)],
        ], '', '          ');
      }
    }
    return { key, parts, type, concept: row.description || type, overtime };
  });
  const discounted = deductions.filter((d) => leaveKeyOf(d) === LEAVE_DEDUCTION_KEY);
  for (const d of discounted.filter((x) => !statesItsLeave(x))) {
    refused.push({ key: 'payroll.cfdi.line.leave_not_recorded', params: { kind: 'deduction', type: d.deduction_type, key: LEAVE_DEDUCTION_KEY } });
  }
  for (const d of discounted.filter((x) => centsOf([x.amount]).isZero())) {
    refused.push({ key: 'payroll.cfdi.line.leave_under_a_cent', params: { kind: 'deduction', type: d.deduction_type, key: LEAVE_DEDUCTION_KEY, amount: d.amount } });
  }
  if (discounted.length > 0 && lines.some((l) => l.key === LEAVE_PERCEPTION_KEY)) refused.push({ key: 'payroll.leave.two_keys' });
  if (refused.length > 0) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.cfdi_perceptions_refused',
        params: { id: paycheckId },
        lists: { refused: { join: '; ', items: refused } },
      },
      undefined,
      { refused: refused.map((r) => r.key) }
    );
  }
  // The leaves are ONE perception 014: its two parts add up to the amounts of all of them (NOM87).
  const isLeave = (l: { key: string }): boolean => l.key === LEAVE_PERCEPTION_KEY;
  const leaves = lines.filter(isLeave);
  const written = lines
    .filter((l) => !isLeave(l) || l === leaves[0])
    .map((l) => ({
      ...l,
      taxable: isLeave(l) ? centsOf(leaves.map((x) => x.parts.taxable)) : l.parts.taxable,
      exempt: isLeave(l) ? centsOf(leaves.map((x) => x.parts.exempt)) : l.parts.exempt,
    }));
  const xml = written.map((l) => xmlElement('nomina12:Percepcion', [
    ['TipoPercepcion', l.key],
    ['Clave', controlKey(l.type)],
    ['Concepto', l.concept],
    ['ImporteGravado', l.taxable.toFixed(2)],
    ['ImporteExento', l.exempt.toFixed(2)],
  ], l.overtime, '        '));
  const totals = perceptionTotals(written);
  return xmlElement('nomina12:Percepciones', [
    ['TotalSueldos', totals.wages],
    ['TotalSeparacionIndemnizacion', totals.separation],
    ['TotalJubilacionPensionRetiro', totals.retirement],
    ['TotalGravado', Decimal.sum(0, ...written.map((l) => l.taxable)).toFixed(2)],
    ['TotalExento', Decimal.sum(0, ...written.map((l) => l.exempt)).toFixed(2)],
  ], xml.join(''), '      ');
}

const leaveKeyOf = (line: { cfdi_clave_sat: string | null }): string => (line.cfdi_clave_sat ?? '').trim();

const statesItsLeave = (line: { days?: number | null; disability_type?: string | null }): boolean =>
  Number(line.days ?? 0) >= 1 && (DISABILITY_TYPE_KEYS as readonly string[]).includes(line.disability_type ?? '');

/** A sum of amounts, each to the cent first: what several nodes that state their own cents add up to. */
const centsOf = (amounts: readonly Decimal.Value[]): Decimal =>
  Decimal.sum(0, ...amounts.map((a) => new Decimal(a).toDecimalPlaces(2)));

/** What a perception states on the receipt: its two parts, each to the cent. A line with neither is not on it. */
function centsPaidBy(row: StoredPerception): Decimal {
  const parts = storedIsrParts(row);
  return centsOf([parts.taxable, parts.exempt]);
}

/**
 * CONTRACT: the leaves node of the payroll CFDI (#1340, MNE-001-1258), the
 * last one of the complement, or nothing when no line is keyed 014 or 006.
 *
 * One element per line: the days, the type and the amount the line pays or
 * discounts. The SAT's error matrix, rev. C (read 2026-12-23, quoted in
 * src/ai/docs/payroll.md), ties them: the amounts add up to the taxed and
 * exempt parts of perception 014 (NOM87) or to the amount of deduction 006
 * (NOM95). So each node takes the cents those two take from the same rows, and
 * several lines of a key are one perception or one deduction. What it needs is
 * checked by `payrollPerceptionsNode`, which refuses before this is called.
 */
export function payrollLeavesNode(earnings: readonly StoredPerception[], deductions: readonly StoredDeduction[]): string {
  const leave = (line: { days?: number | null; disability_type?: string | null }, amount: Decimal): string =>
    xmlElement('nomina12:Incapacidad', [
      ['DiasIncapacidad', String(line.days)],
      ['TipoIncapacidad', line.disability_type ?? null],
      ['ImporteMonetario', amount.toFixed(2)],
    ], '', '        ');
  const nodes = [
    ...earnings.filter((e) => leaveKeyOf(e) === LEAVE_PERCEPTION_KEY).map((e) => {
      const parts = storedIsrParts(e);
      return leave(e, centsOf([parts.taxable, parts.exempt]));
    }),
    ...deductions.filter((d) => leaveKeyOf(d) === LEAVE_DEDUCTION_KEY).map((d) => leave(d, centsOf([d.amount]))),
  ];
  return nodes.length === 0 ? '' : xmlElement('nomina12:Incapacidades', [], nodes.join(''), '      ');
}

/**
 * CONTRACT: NumDiasPagados, the days the receipt pays (#1769, MNE-001-1273).
 *
 * The SAT's filling guide (last change 16 Jan 2026, read 2026-12-23, quoted in
 * src/ai/docs/payroll.md) asks for the days paid to the worker, above zero, so
 * the days of a leave the receipt discounts (006) come out. Those of a leave
 * the employer pays (014) stay: they are paid. Where the days a payment covers
 * cannot be detailed the guide has 1 registered: a whole period on leave whose
 * receipt still pays something.
 *
 * CONTRACT: an ordinary receipt states the days of the employment it pays, and
 * not the calendar days of the period (#329, MNE-001-1457): see
 * `ordinaryPaidDays`, whose figure has the leaves out already. The dates of
 * the payment stay those of the period, whoever was hired inside it: the guide
 * defines them as its first and last day.
 *
 * When the discount takes all the receipt pays, nothing was paid, and the
 * guide's question 3 says no payroll CFDI is issued: the stamp is refused by
 * key. A net of zero for another reason (a loan, a garnishment) is still a
 * payment and is stamped.
 *
 * The standard ties the attribute to one other: the subsidy caused has one
 * ceiling for 31 days or fewer and another, by day, above them. The days out
 * never raise the number, so a period of up to 31 days keeps its ceiling.
 */
export function payrollPaidDays(p: {
  paycheckId: string;
  employee: string;
  periodDays: number;
  /** Of an ordinary receipt: the days it pays, its discounted leaves already out. Asked once something was paid. */
  ordinaryDays?: () => number;
  /** The perceptions plus the subsidy handed over in cash. */
  received: Decimal;
  deductions: readonly StoredDeduction[];
}): number {
  const discounted = p.deductions.filter((d) => leaveKeyOf(d) === LEAVE_DEDUCTION_KEY);
  if (discounted.length === 0) return p.ordinaryDays?.() ?? p.periodDays;
  const amount = centsOf(discounted.map((d) => d.amount));
  if (p.received.lessThanOrEqualTo(amount)) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.cfdi_nothing_paid',
        params: { id: p.paycheckId, employee: p.employee, received: p.received.toFixed(2), discounted: amount.toFixed(2) },
      },
      undefined,
      { employee: p.employee, received: p.received.toFixed(2), discounted: amount.toFixed(2) }
    );
  }
  return p.ordinaryDays?.() ?? Math.max(1, p.periodDays - discounted.reduce((days, d) => days + Number(d.days ?? 0), 0));
}

/** The leaves the receipt discounts, by their dates. */
const discountedLeavesOf = (deductions: readonly StoredDeduction[]): { from: string | null; days: number }[] =>
  deductions
    .filter((d) => leaveKeyOf(d) === LEAVE_DEDUCTION_KEY)
    .map((d) => ({ from: d.disability_from ? toCalendarDate(d.disability_from) : null, days: Number(d.days ?? 0) }));

/**
 * One element of the complement on a line of its own: its attributes in the
 * order given, each value escaped and a null one left out, and its children,
 * or none and it closes itself.
 */
function xmlElement(
  name: string,
  attributes: readonly (readonly [string, string | null])[],
  children: string,
  indent: string
): string {
  const written = attributes.map(([attribute, value]) => optionalAttribute(attribute, value)).join('');
  return children === ''
    ? `${indent}<${name}${written}/>\n`
    : `${indent}<${name}${written}>\n${children}${indent}</${name}>\n`;
}

/**
 * CONTRACT: the deductions node of the payroll CFDI adds up to its own
 * children (#92, MNE-001-279).
 *
 * The worker's IMSS and the INFONAVIT credit were inside the total of other
 * deductions and in no node of their own, and that sum is one the PAC checks.
 * Each is a node now, and both totals are computed from the nodes written,
 * grouped by the key each node carries, so they cannot differ from them.
 *
 * What the SAT's documents say, as read on 2026-11-27:
 * - Catalogue of deduction types: 001 is social security, 002 the ISR and 010
 *   the payment of a housing credit. The concept of each node is the
 *   catalogue's own description, as the filling guide's example does.
 * - Standard of the complement (revision C, 29 Dec 2021): the total of taxes
 *   withheld is the sum of the nodes keyed 002 (NOM91); the schema defines
 *   the total of other deductions as that of every other key; the total of
 *   deductions is the sum of the two (NOM39); the amount of a node must be
 *   above zero (NOM96), so an amount of zero writes no node.
 *
 * CONTRACT: with no node keyed 002 the total of taxes withheld is not written
 * (#1076, MNE-001-923). The standard, revision C, as read on 2026-11-27, says
 * that with no deduction keyed 002 the attribute must not exist, and the
 * filling guide (last change 16 Jan 2026) says the same of the field; both
 * are quoted in src/ai/docs/payroll.md. It was written as 0.00, which is the
 * receipt of every worker with no ISR withheld: the one whose subsidy covers
 * it and the one who only earns the minimum wage (LISR art. 96, first paragraph).
 *
 * CONTRACT: with no deduction at all there is no node (#1076, MNE-001-924),
 * and the caller writes neither the total of deductions of the complement nor
 * the discount of the voucher and of its concept. The standard defines the node
 * with at least one child and says the total of deductions must not exist
 * without the node; the filling guide says the same of that total and that the
 * discount is omitted when there is none. All three are quoted in
 * src/ai/docs/payroll.md. It is the receipt of a minimum-wage worker with no
 * credit: no ISR (LISR art. 96) and no quota withheld (LSS art. 36).
 */
export function payrollDeductionsNode(p: {
  /** paychecks.imss_employee: the worker's IMSS contribution. */
  socialSecurity: string;
  /** paychecks.infonavit_withheld: the discount of the INFONAVIT credit. */
  housingCredit: string;
  /** The ISR retained: the ISR of the paycheck less the subsidy credited, never below zero. */
  isrRetained: string;
  /** What the last receipt of a month over the cap takes back (`subsidyRecoveryNodes`). */
  subsidyRecovery?: readonly DeductionNode[];
  stored: readonly StoredDeduction[];
}): { xml: string; total: Decimal } {
  // The leaves discounted are ONE deduction 006: its amount is the sum of theirs (NOM95).
  const leaves = p.stored.filter((d) => leaveKeyOf(d) === LEAVE_DEDUCTION_KEY);
  const stored = p.stored
    .filter((d) => !leaves.includes(d) || d === leaves[0])
    .map((d) => (d === leaves[0] ? { ...d, amount: centsOf(leaves.map((l) => l.amount)).toFixed(2) } : d));
  const lines = ([
    { type: '001', key: 'IMSS', concept: 'Seguridad social', amount: p.socialSecurity },
    { type: '002', key: 'ISR', concept: 'ISR', amount: p.isrRetained },
    ...(p.subsidyRecovery ?? []),
    { type: '010', key: 'INFONAVIT', concept: 'Pago por crédito de vivienda', amount: p.housingCredit },
    ...stored.map((d) => ({
      type: d.cfdi_clave_sat || '004',
      key: d.deduction_type,
      concept: d.description || d.deduction_type,
      amount: d.amount,
    })),
  ] as DeductionNode[])
    .map((line) => ({ ...line, amount: new Decimal(line.amount).toDecimalPlaces(2) }))
    .filter((line) => line.amount.greaterThan(0));
  const sumOf = (isTax: boolean): Decimal =>
    Decimal.sum(0, ...lines.filter((line) => (line.type === '002') === isTax).map((line) => line.amount));
  if (lines.length === 0) return { xml: '', total: new Decimal(0) };
  const taxesWithheld = sumOf(true);
  const otherDeductions = sumOf(false);
  const taxesWithheldAttribute = lines.some((line) => line.type === '002')
    ? ` TotalImpuestosRetenidos="${taxesWithheld.toFixed(2)}"`
    : '';
  const nodes = lines.map(
    (line) =>
      `        <nomina12:Deduccion TipoDeduccion="${line.type}" Clave="${escapeXml(controlKey(line.key))}" ` +
      `Concepto="${escapeXml(line.concept)}" Importe="${line.amount.toFixed(2)}"/>\n`
  );
  const xml =
    `      <nomina12:Deducciones TotalOtrasDeducciones="${otherDeductions.toFixed(2)}"${taxesWithheldAttribute}>\n` +
    `${nodes.join('')}      </nomina12:Deducciones>\n`;
  return { xml, total: taxesWithheld.plus(otherDeductions) };
}

type PayRunType = (typeof PAY_RUN_TYPES)[number];

/**
 * CONTRACT: the parties of the payroll CFDI carry their own data (#92,
 * MNE-001-278). The issuer's regime and the place of issue are the entity's
 * `tax_regime` and `tax_postal_code` (migration 120), the employer
 * registration of the complement is the entity's IMSS registration (the
 * column of migration 032 the IDSE batch reads too), and the receiver's
 * fiscal address is the employee's `postal_code`.
 *
 * What the schemas say: cfdv40.xsd requires LugarExpedicion (c_CodigoPostal),
 * the issuer's RegimenFiscal and DomicilioFiscalReceptor (five digits).
 * The schema of the complement annotates the employer registration as
 * conditional: it is entered when the employer has one, or must have one
 * under rules other than tax law, and
 * an employer of wage earners must register with the IMSS (LSS art. 15 fr. I).
 * The law fixes all four; no firm chooses them, so
 * there is no key of the panel. RegimenFiscalReceptor 605 and UsoCFDI CN01 stay
 * literals: the filling guide fixes them for every payroll receipt.
 *
 * They were zeros and a placeholder registration, which the PAC rejects or the
 * SAT records as the employer's word. A missing datum is refused, never
 * replaced: ONE refusal names every missing datum and the command that fills
 * it, before anything is sent. The item of the registration is its own key so
 * the run that needs the same registration (MNE-001-927) names it the same way.
 *
 * CONTRACT: the receiver is the employee's own record too (#92, MNE-001-928):
 * RFC (the 13 characters of a natural person), CURP, NSS, work risk class and
 * the state where the work is done (`employees.work_state`, the state key
 * the ISN reads), each missing or malformed one an item of the same refusal;
 * there was a generic RFC and CURP, an empty NSS, class "01" and "MEX".
 * The standard of the complement (revision C, 29 Dec 2021, read 2026-12-01,
 * quoted in src/ai/docs/payroll.md): the employer registration must exist for
 * a contract type 01 to 08 and must not exist otherwise, and where it exists
 * the receiver must state the NSS, the start date, the seniority, the risk
 * class and the integrated daily wage; the state is a Mexican key of the
 * SAT's catalogue. So a contract 09 or above (asimilados) states no
 * registration, and its NSS and class only if recorded.
 *
 * CONTRACT: with the registration the receiver states SalarioDiarioIntegrado
 * (#92, MNE-001-1029): `employees.sbc`, the integrated daily wage the run takes
 * for the IMSS quotas, to two decimals rounded half up, or an item of the
 * refusal naming `employee edit --sbc`. A contract 09 or above states none.
 *
 * CONTRACT: where the integrated wage goes, SalarioBaseCotApor goes too
 * (#1340, MNE-001-1064), refused by the same item. The standard (rev. C)
 * declares it optional and leaves it out of its RegistroPatronal rule; the
 * SAT's filling guide asks for it when the employer is obliged and excepts
 * asimilados and whoever is outside LSS arts. 12 and 13 (quoted in
 * payroll.md). Its figure is not this function's: it is the SBC capped at
 * 25 UMA (LSS art. 28, MNE-001-1217), which needs the UMA of the period, so
 * the generator reads it after this refusal (`closingContributionBase`).
 *
 * CONTRACT: what the SAT would reject of these data is an item of the same
 * refusal (#1340, MNE-001-1039), by the rules of its error matrix of the
 * complement, revision C (29 Dec 2021, quoted in payroll.md): the contract
 * and the regime are keys of their catalogues (NOM51, NOM56); a contract 01
 * to 08 goes with a regime 02, 03 or 04 (NOM57) and one of 09 or above with
 * 05 to 99 (NOM58); and an issuer whose RFC has 13 characters states its own
 * CURP (NOM6): `legal_entities.curp`, or an item that names `entity edit
 * --file` (#1340); a legal person states none (NOM5). The employee's number is
 * 1 to 15 characters with no pipe among them (nomina12.xsd), and is refused
 * rather than cut: it is the
 * employer's own.
 */
export function payrollCfdiParties(r: {
  entity_tax_id: string;
  entity_tax_regime: string | null;
  entity_postal_code: string | null;
  entity_imss_registration: string | null;
  entity_curp: string | null;
  emp_number: string;
  emp_postal_code: string | null;
  emp_rfc: string | null;
  emp_curp: string | null;
  emp_nss: string | null;
  emp_sbc: string | null;
  riesgo_puesto: string | null;
  emp_work_state: string | null;
  tipo_contrato_sat: string | null;
  tipo_regimen_sat: string | null;
  paycheck_id: string;
}): {
  issuerRegime: string;
  placeOfIssue: string;
  employerRegistration: string | null;
  /** The employer's own CURP; only of a natural person. */
  issuerCurp: string | null;
  receiverPostalCode: string;
  receiverRfc: string;
  receiverCurp: string;
  socialSecurityNumber: string | null;
  riskClass: string | null;
  /** SalarioDiarioIntegrado to two decimals; only with the employer registration, and then SalarioBaseCotApor too. */
  integratedWage: string | null;
  workState: string;
  contract: string;
  regime: string;
} {
  const present = (v: string | null): string => (v ?? '').trim();
  // The contract the complement states; an employee with none is a wage earner
  // with an indefinite contract, the case the payroll engine computes.
  const contract = present(r.tipo_contrato_sat) || '01';
  const regime = present(r.tipo_regimen_sat) || WAGES_REGIME;
  const subordinate = SUBORDINATE_CONTRACTS.test(contract);
  const registration = present(r.entity_imss_registration);
  const parties = {
    issuerRegime: present(r.entity_tax_regime),
    placeOfIssue: present(r.entity_postal_code),
    employerRegistration: subordinate ? registration : null,
    issuerCurp: rfcPersonType(r.entity_tax_id) === 'fisica' ? present(r.entity_curp) : null,
    receiverPostalCode: present(r.emp_postal_code),
    receiverRfc: present(r.emp_rfc).toUpperCase(),
    receiverCurp: present(r.emp_curp).toUpperCase(),
    socialSecurityNumber: present(r.emp_nss) || null,
    riskClass: present(r.riesgo_puesto) || null,
    workState: present(r.emp_work_state).toUpperCase(),
    contract,
    regime,
  };
  const entity = { entity: r.entity_tax_id };
  const employee = { employee: r.emp_number };
  const missing: KeyedText[] = [];
  if (parties.issuerRegime === '') missing.push({ key: 'payroll.cfdi.party.entity_tax_regime', params: entity });
  if (parties.placeOfIssue === '') {
    missing.push({ key: 'payroll.cfdi.party.entity_postal_code', params: entity });
  } else if (placeOfIssueZone(parties.placeOfIssue) === null) {
    // No zone in the SAT's catalogue, so no local time to date the CFDI with (MNE-001-768).
    missing.push({ key: 'payroll.cfdi.party.entity_postal_code_unknown', params: { ...entity, value: parties.placeOfIssue } });
  }
  if (parties.issuerCurp === '') missing.push({ key: 'payroll.cfdi.party.entity_curp', params: entity });
  if (subordinate && registration === '') missing.push({ key: 'payroll.entity.imss_registration_missing', params: entity });
  if (parties.receiverPostalCode === '') {
    missing.push({ key: 'payroll.cfdi.party.employee_postal_code', params: employee });
  } else if (!/^\d{5}$/.test(parties.receiverPostalCode)) {
    missing.push({
      key: 'payroll.cfdi.party.employee_postal_code_invalid',
      params: { ...employee, value: parties.receiverPostalCode },
    });
  }
  // The receiver (MNE-001-928): each datum missing or not what the schemas take.
  const receiver = (key: TranslationKey, value: string | null, valid: boolean, required = true): void => {
    if (value === null || value === '') {
      if (required) missing.push({ key, params: { ...employee, state: 'missing' } });
    } else if (!valid) {
      missing.push({ key, params: { ...employee, state: 'invalid', value } });
    }
  };
  const riskClass = parties.riskClass === null ? null : riskClassOf(parties.riskClass);
  receiver('payroll.cfdi.party.employee_rfc', parties.receiverRfc, EMPLOYEE_FISCAL_PATTERNS.rfc.test(parties.receiverRfc));
  receiver('payroll.cfdi.party.employee_curp', parties.receiverCurp, EMPLOYEE_FISCAL_PATTERNS.curp.test(parties.receiverCurp));
  receiver(
    'payroll.cfdi.party.employee_nss',
    parties.socialSecurityNumber,
    EMPLOYEE_FISCAL_PATTERNS.nss.test(parties.socialSecurityNumber ?? ''),
    subordinate
  );
  receiver('payroll.cfdi.party.employee_risk_class', parties.riskClass, riskClass !== null, subordinate);
  // SalarioDiarioIntegrado (MNE-001-1029): the standard asks for it with the registration, as the NSS and
  // the class. It is `employees.sbc`, the integrated daily wage the run takes for the IMSS quotas (LSS
  // art. 27 builds it from the payments of LFT art. 84 and excludes nine items; the 25-UMA cap of art. 28
  // is the calculators', not the column's). A contract 09 or above, with no registration, states none.
  // The same item covers SalarioBaseCotApor (MNE-001-1064), the same column capped (MNE-001-1217).
  const wage = subordinate ? present(r.emp_sbc) : '';
  if (subordinate) receiver('payroll.cfdi.party.employee_sbc', wage, positiveAmount(wage));
  receiver('payroll.cfdi.party.employee_work_state', parties.workState, MX_STATE_KEYS.includes(parties.workState));
  // What the SAT rejects of the contract, the regime and the number (MNE-001-1039).
  if (!CONTRACT_TYPE_KEYS.includes(contract)) {
    missing.push({ key: 'payroll.cfdi.party.employee_sat_contract', params: { ...employee, value: contract } });
  } else if (!REGIME_TYPE_KEYS.includes(regime)) {
    missing.push({ key: 'payroll.cfdi.party.employee_sat_regime', params: { ...employee, value: regime } });
  } else if (subordinate !== ['02', '03', '04'].includes(regime)) {
    missing.push({ key: 'payroll.cfdi.party.employee_contract_regime', params: { ...employee, contract, regime } });
  }
  if (!CFDI_EMPLOYEE_NUMBER.test(r.emp_number.replace(/\s+/g, ' ').trim())) missing.push({ key: 'payroll.cfdi.party.employee_number', params: employee });
  if (missing.length > 0) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.payroll.cfdi_parties_missing',
        params: { id: r.paycheck_id },
        lists: { missing: { join: '; ', items: missing } },
      },
      undefined,
      { missing: missing.map((m) => m.key) }
    );
  }
  const base = wage === '' ? null : new Decimal(wage).toFixed(2, Decimal.ROUND_HALF_UP);
  // c_RiesgoPuesto is 1 to 5 and 99; the payroll columns keep the class as 01 to 05.
  return {
    ...parties,
    riskClass: riskClass === null || riskClass === '99' ? riskClass : riskClass.slice(1),
    integratedWage: base,
  };
}

/** A stored amount above zero; anything else is an item of the refusal, never a zero on the receipt. */
function positiveAmount(value: string): boolean {
  return /^\d+(\.\d+)?$/.test(value) && new Decimal(value).greaterThan(0);
}

/**
 * The control key of a perception or a deduction is the employer's own, of
 * 3 to 15 characters in the complement's schema. It is the stored type, cut to
 * 15; a type of one or two characters is padded with underscores.
 */
function controlKey(storedType: string): string {
  return storedType.trim().slice(0, 15).padEnd(3, '_');
}

/** An optional attribute of the complement is written with its value or not at all, never empty. */
function optionalAttribute(name: string, value: string | null): string {
  return value === null || value === '' ? '' : ` ${name}="${escapeXml(value)}"`;
}

/**
 * TipoNomina comes from the run, not from the employee's surname. SAT payroll
 * complement guide: E (extraordinaria) is for a payment outside the ordinary
 * cadence (bonus, final settlement, off-cycle), O for the ordinary one.
 * A correction is refused: it may re-issue an ordinary run (O) or a bonus,
 * final or off-cycle one (E), and pay_runs holds no pointer to the corrected
 * run, so the type cannot be derived.
 */
export function payrollTypeForRunType(runType: PayRunType): 'O' | 'E' {
  switch (runType) {
    case 'regular':
      return 'O';
    case 'bonus':
    case 'final':
    case 'off_cycle':
      return 'E';
    case 'correction':
      throw new ValidationError(
        'A correction run cannot be stamped as a payroll CFDI: its TipoNomina depends on the run it corrects, which is not recorded',
        'run_type'
      );
    default: {
      const unreachable: never = runType;
      throw new ValidationError(`Unknown pay run type for CFDI TipoNomina: ${String(unreachable)}`, 'run_type');
    }
  }
}

/**
 * PeriodicidadPago from the pay schedule, per c_PeriodicidadPago (02 weekly,
 * 03 biweekly, 04 semimonthly, 05 monthly). SAT payroll complement guide: when
 * TipoNomina is E the value is 99, an extraordinary payment has no periodicity.
 */
export function paymentPeriodicityFor(
  kind: 'O' | 'E',
  frequency: Exclude<PayFrequency, 'annual'>
): string {
  if (kind === 'E') return '99';
  switch (frequency) {
    case 'weekly': return '02';
    case 'biweekly': return '03';
    case 'semimonthly':
    case 'quincenal': return '04';
    case 'monthly': return '05';
    default: {
      const unreachable: never = frequency;
      throw new ValidationError(
        `Unknown pay schedule frequency for CFDI PeriodicidadPago: ${String(unreachable)}`,
        'frequency'
      );
    }
  }
}

/**
 * Antigüedad from hire date to the end of the paid period (#1509). A week or
 * more is P{n}W, whole weeks with both days counted; under a week is P{d}D,
 * the days elapsed. The complement's standard (rev. C, 29 Dec 2021) checks
 * the weeks form against (the days elapsed between FechaInicioRelLaboral and
 * FechaFinalPago plus one) divided by seven, and the years/months/days form
 * against the days elapsed, with no plus one: hired 2026-12-10, period end
 * 2026-12-13 is P3D. The weeks form stays for a week or more so receipts
 * already issued do not change. A hire date after the period end is refused
 * by naming the dates: a stamped CFDI cannot be taken back.
 */
export function seniorityWeeks(hireDate: string | Date, periodEnd: string | Date): string {
  const elapsed = daysBetween(hireDate, periodEnd);
  if (elapsed < 0) {
    throw new ValidationError(
      `Hire date ${String(hireDate)} is after the period end ${String(periodEnd)}`,
      'hire_date'
    );
  }
  const weeks = Math.floor((elapsed + 1) / 7);
  return weeks < 1 ? `P${elapsed}D` : `P${weeks}W`;
}

/** cfdv40.xsd, the attribute of the voucher number: maxLength 40, pattern [^|]{1,40}. */
const VOUCHER_NUMBER_MAX_LENGTH = 40;
const VOUCHER_NUMBER_DIGEST_LENGTH = 8;

/**
 * CONTRACT: the voucher number of the payroll CFDI fits the schema, whatever
 * the employee number (#1340, MNE-001-770). cfdv40.xsd takes 1 to 40
 * characters that are not `|`, measured after collapsing whitespace, and
 * employees.employee_number holds up to 30 (008_payroll.sql): a number of 26
 * or more, or one with a `|`, gave a voucher number the schema rejects.
 *
 * It is `NOM-<employee number>-<pay date>` whenever that fits, so the
 * receipts of every number of up to 25 characters keep the one they always
 * had. Otherwise the number is shortened, the same way every time: its first
 * 16 characters, each `|` written `-`, then `.` and the first 8 hexadecimal
 * digits of the SHA-256 of the number, so two numbers that share their start,
 * or differ only in a `|`, still give two. The result is 40 characters at
 * most. The schema calls the attribute the issuer's own internal control, so
 * it is shortened rather than refused. Since MNE-001-1039 the stamp refuses a
 * number NumEmpleado cannot carry (15 characters, no `|`) before this is
 * reached, so the receipts stamped from then on keep the plain form.
 */
export function payrollVoucherNumber(employeeNumber: string, payDate: string): string {
  const number = employeeNumber.replace(/[\t\n\r ]+/g, ' ').trim();
  const room = VOUCHER_NUMBER_MAX_LENGTH - 'NOM--'.length - [...payDate].length;
  const characters = [...number];
  if (characters.length <= room && !number.includes('|')) return `NOM-${number}-${payDate}`;
  const digest = createHash('sha256').update(number, 'utf8').digest('hex').slice(0, VOUCHER_NUMBER_DIGEST_LENGTH);
  const start = characters.slice(0, room - VOUCHER_NUMBER_DIGEST_LENGTH - 1).join('').replace(/\|/g, '-');
  return `NOM-${start}.${digest}-${payDate}`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
