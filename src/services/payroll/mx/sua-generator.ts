import Decimal from 'decimal.js';
import { query } from '../../../database/connection.js';
import { SuaMismatchError, ValidationError, textIn, type ErrorMessageKey } from '../../../utils/errors.js';
import { splitByContributionMonth } from '../tax-engine/tax-tables.js';
import { CERTIFIED_LEAVE_DETAIL, imssShareInMonth, type CertifiedLeaveDetail } from './disability-leave.js';
import { CONTRIBUTIONS_ELSEWHERE_DETAIL } from './employment-subsidy.js';
import { daysChargedInMonth, quotaMonthsColumn, quotaRangeColumns, storedQuotaInMonth, type QuotaMonth } from './quota-days.js';

// ============================================================
// THE MONTH'S QUOTA RECONCILIATION SHEET (MNE-001-929, #92)
//
// A fixed-width text with one record of thirteen fields per employee: who the
// worker is, the SBC, the contribution days of the month, the four IMSS and
// INFONAVIT quotas the approved paychecks add up to, checked against the
// employer liability, and the month's leave days (MNE-001-1273). It is NOT the import file of the SUA, the IMSS program
// an employer settles the quotas with: the official import layout is not
// versioned in this repository, and the SUA does not import this file. So the
// file says so in its first line and in its name, and no text calls it the
// SUA file. The module, the command path and the stored form type keep their
// names until MNE-001-930 brings the official layout.
// ============================================================

/** What opens a line that is a note and not a worker's record: a record opens with the NSS. */
export const SHEET_NOTE_MARK = '# ';

/** The name the sheet is offered under: what it is, the entity and the month. */
export function sheetFileName(entityId: string, year: number, month: number): string {
  return `cotejo_cuotas_${entityId.slice(0, 8)}_${year}${String(month).padStart(2, '0')}.txt`;
}

/**
 * The first line of the sheet: what the file is, and that the SUA does not
 * import it. A delivered file keeps the language it is written in, Spanish,
 * whoever exports it (MNE-001-830's rule), so no reader's language is read.
 */
export function sheetFirstLine(year: number, month: number): string {
  const period = `${year}-${String(month).padStart(2, '0')}`;
  return SHEET_NOTE_MARK + textIn({ key: 'payroll.sua.sheet.first_line', params: { period } }, 'es');
}

function pad(value: string | number, len: number, left = false, fill = ' '): string {
  const s = String(value);
  if (s.length > len) return s.slice(0, len);
  return left ? fill.repeat(len - s.length) + s : s + fill.repeat(len - s.length);
}

function padN(n: number, len: number): string {
  return pad(Math.round(n).toString(), len, true, '0');
}

/**
 * EL COTEJO CONTRA EL PASIVO YA APUNTADO, Y POR QUÉ NO SE CANCELA SOLO (#92).
 *
 * The sheet adds up the paychecks on the fly. `employer_tax_liabilities`
 * carries what the employer RECORDED as owed, written by another road and at
 * another moment (when the run is approved, by `acumularPasivoPatronal`).
 * They are two independent roads to the same figure, so checking one against
 * the other measures something; a round trip through the same code would not.
 *
 * Both paths attribute a period that straddles two months the same way, by the
 * contribution days of each month (`splitByContributionMonth`, #231): before,
 * the liability took it whole by `period_end` while this file demanded the
 * whole period inside the month, and a straddling week was 500.00 the books
 * declared and the IMSS file did not.
 *
 * Ausencia y discrepancia NO son lo mismo, y por eso se tratan distinto. Que no
 * haya pasivo apuntado significa «no hay contra qué cotejar» —corridas
 * aprobadas antes de que existiera el acumulador—: se NOMBRA y se sigue. Que
 * haya y no cuadre significa que una de las dos cifras es falsa, y entonces no
 * se entrega el archivo: se dice cuál es cada una.
 */
export interface HallazgoSua {
  codigo: 'sin_pasivo_que_cotejar' | 'el_archivo_no_cuadra_con_el_pasivo';
  concepto: 'imss_employer' | 'infonavit_employer';
  detalle: string;
  bloquea: boolean;
  /** The figure the file declares, and the one recorded in the liability (null: none recorded). */
  file_amount: string;
  ledger_amount: string | null;
}

const SUA_MISMATCH_FINDINGS = 'findings';

/** A finding of the cross-check and the key its text is rendered from. */
interface CheckedFinding {
  finding: HallazgoSua;
  text: ErrorMessageKey;
}

/**
 * The blocking findings a refused sheet carries in its `SuaMismatchError`
 * (a ValidationError: 422, exit 4) `details.findings`, by code and figure, so
 * a caller can render them its own way. The refusal is thrown at the call site
 * on purpose: the E4.1 floor criterion reads that the mismatch is thrown, not
 * warned.
 */
export function suaMismatchFindings(err: unknown): HallazgoSua[] | null {
  if (!(err instanceof ValidationError)) return null;
  const findings = err.details?.[SUA_MISMATCH_FINDINGS];
  return Array.isArray(findings) ? (findings as HallazgoSua[]) : null;
}

// `hallazgos` is the JSON key already persisted in tax_form_filings.data; it
// stays as written, so it is a key of the stored document, not a new name.
export type SuaFilingData = Record<'hallazgos', HallazgoSua[]> & {
  employee_count: number;
  totals: { imss_employer: number; imss_employee: number; infonavit_employer: number; infonavit_employee: number };
};

/**
 * Records the month's sheet as ONE draft filing per (tenant, entity, year,
 * month): a re-export refreshes the draft instead of piling up another row
 * (tax_form_filings has no unique key to lean on). The UPDATE is guarded by
 * status and scope and its rowCount decides whether to INSERT; a filing that
 * already left 'draft' is never touched, and a new export after it opens a
 * new draft.
 */
export async function recordSuaFiling(
  tenantId: string,
  entityId: string,
  year: number,
  month: number,
  data: SuaFilingData
): Promise<void> {
  const params = [tenantId, entityId, year, String(month).padStart(2, '0'), JSON.stringify(data)];
  const updated = await query(
    `UPDATE tax_form_filings SET data = $5::jsonb
      WHERE tenant_id = $1 AND entity_id = $2 AND form_type = 'sua'
        AND tax_year = $3 AND period = $4 AND status = 'draft'`,
    params
  );
  if ((updated.rowCount ?? 0) > 0) return;
  await query(
    `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data)
     VALUES ($1, $2, 'sua', $3, $4, 'draft', $5::jsonb)`,
    params
  );
}

interface SuaEmployee {
  nss: string;
  rfc: string;
  curp: string;
  last_name: string;
  second_last_name: string;
  first_name: string;
  sbc: number;
  days_worked: number;
  /** The month's days of a leave, out of `days_worked`: the two add up to the days of its periods (MNE-001-1273). */
  leave_days: number;
  imss_employer_amount: number;
  imss_employee_amount: number;
  infonavit_employer_amount: number;
  infonavit_employee_amount: number;
}

export async function generateSuaFile(
  tenantId: string,
  entityId: string,
  year: number,
  month: number,
  opts: { record?: boolean } = {}
): Promise<{
  content: string;
  filename: string;
  employee_count: number;
  hallazgos: HallazgoSua[];
  filing: SuaFilingData;
}> {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 0));
  const periodStart = start.toISOString().slice(0, 10);
  const periodEnd = end.toISOString().slice(0, 10);

  const result = await query<{
    employee_id: string;
    nss: string;
    rfc: string;
    curp: string;
    last_name: string;
    second_last_name: string | null;
    first_name: string;
    sbc: string;
    imss_employee: string | null;
    imss_employer: string | null;
    infonavit_withheld: string | null;
    infonavit_employer: string | null;
    certified_leave: CertifiedLeaveDetail | null;
    /** Its pay period: two schedules with the same dates are the same contribution days. */
    paid_from: string | null;
    paid_to: string | null;
    /** CONTRACT: the days its quotas were charged for: null when it charged none (MNE-001-1434). */
    period_start: string | null;
    period_end: string | null;
    /** What it charged in each month, when another paycheck of its period charged other days. */
    quota_months: QuotaMonth[] | null;
    /** It charged beside other paychecks of the period, or pays PTU alone. */
    leans: boolean;
  }>(
    // EL MES Y EL ESTADO ACOTAN LOS RECIBOS, NO LOS ADORNAN (#92).
    //
    // La consulta anterior ponía esas dos condiciones en los `ON` de dos
    // `LEFT JOIN` POSTERIORES al de `paychecks`, y ahí no descartan nada: un
    // recibo de otro mes, o de una corrida en borrador, sobrevivía con `pr` y
    // `pp` en NULL y `p` intacto. Los `SUM(p.imss_*)` sumaban entonces la
    // HISTORIA ENTERA del empleado, mientras los días —que salen de `pp`, el
    // que sí se anula— sí quedaban acotados al mes. Medido: dos años de
    // antigüedad en quincenal daban 3.500,00 de cuota patronal junto a 31 días
    // cotizados, en el mismo renglón.
    // The sheet is what the employer checks the month's quotas with.
    //
    // El arreglo no es mover un `AND`: es que los filtros vivan donde filtran.
    // Los movimientos del mes se arman en una tabla derivada con JOINs
    // INTERNOS —ahí una condición que no se cumple sí elimina la fila— y el
    // empleado se le cuelga por fuera con `LEFT JOIN`, para que la plantilla
    // siga saliendo completa: quien no tuvo movimientos en el mes aparece en
    // ceros y no desaparece del archivo.
    //
    // A PERIOD THAT OVERLAPS THE MONTH ENTERS, NOT ONLY ONE INSIDE IT (#231).
    // A week straddling two months used to meet neither bound and was declared
    // in no month. Each payslip now comes back whole with its period, and
    // `splitByContributionMonth` keeps only this month's contribution days and
    // their share of every amount — the same split the liability books.
    `SELECT
       e.id AS employee_id, e.nss, e.rfc, e.curp,
       e.last_name, e.second_last_name, e.first_name,
       e.sbc,
       m.imss_employee::text, m.imss_employer::text,
       m.infonavit_withheld::text, m.infonavit_employer::text, m.certified_leave,
       m.paid_from, m.paid_to, m.period_start, m.period_end, m.quota_months, m.leans
     FROM employees e
     LEFT JOIN (
       SELECT p.employee_id,
              p.imss_employee, p.imss_employer,
              p.infonavit_withheld, p.infonavit_employer, p.calculation_details -> $5::text AS certified_leave,
              pp.period_start::text AS paid_from, pp.period_end::text AS paid_to,
              ${quotaRangeColumns('p', 'pp.period_start', 'pp.period_end')}, ${quotaMonthsColumn('p')},
              p.calculation_details ? $6::text AS leans
         FROM paychecks p
         JOIN pay_runs pr ON pr.id = p.pay_run_id
         JOIN pay_periods pp ON pp.id = pr.pay_period_id
        WHERE pr.status IN ('approved', 'paid')
          AND pp.period_start <= $4 AND pp.period_end >= $3
     ) m ON m.employee_id = e.id
     WHERE e.tenant_id = $1 AND e.entity_id = $2 AND e.country_code = 'MX'`,
    [tenantId, entityId, periodStart, periodEnd, CERTIFIED_LEAVE_DETAIL, CONTRIBUTIONS_ELSEWHERE_DETAIL]
  );

  const records: string[] = [];
  const byEmployee = new Map<string, SuaEmployee>();
  // The days of a period are counted once per worker, whatever the number of
  // payslips the period has (MNE-001-658): the fortnight and a year-end bonus
  // paid in its own run are the same fifteen contribution days.
  // A day of a leave the IMSS certified is quoted only in retirement (LSS art.
  // 31 fr. IV) and is not counted, whichever payslip of the period states it (MNE-001-1258):
  // it goes in a column of its own, as the SUA prints its quoted and its leave days.
  // Of two payslips that state different days (a termination was recorded, or its
  // date corrected, between them) hold the most days of one that charged them:
  // the days beside the amounts of the line are the ones the amounts paid.
  // And one that charged beside another adds only its own days, so before the other
  // is approved the month shows no day without its amounts (MNE-001-1434).
  const countedPeriods = new Map<string, { employee: SuaEmployee; payslips: Parameters<typeof daysChargedInMonth>[0][number][] }>();
  const sheetMonth = periodStart.slice(0, 7);
  for (const r of result.rows) {
    let e = byEmployee.get(r.employee_id);
    if (!e) {
      e = {
        nss: r.nss || '',
        rfc: r.rfc || '',
        curp: r.curp || '',
        last_name: r.last_name,
        second_last_name: r.second_last_name || '',
        first_name: r.first_name,
        sbc: parseFloat(r.sbc),
        days_worked: 0,
        leave_days: 0,
        imss_employer_amount: 0,
        imss_employee_amount: 0,
        infonavit_employer_amount: 0,
        infonavit_employee_amount: 0,
      };
      byEmployee.set(r.employee_id, e);
    }
    if (!r.period_start || !r.period_end) continue;
    const share = (amount: string | null) => {
      const s = splitByContributionMonth(r.period_start!, r.period_end!, amount ?? '0').find(
        (x) => x.start >= periodStart && x.start <= periodEnd
      );
      return s ?? { days: 0, amount: new Decimal(0) };
    };
    // Added through Decimal: float sums of cents drift, and the cross-check
    // below compares these totals with `equals`.
    const add = (acc: number, column: 'infonavit_employer' | 'infonavit_credit', amount: string | null) =>
      (storedQuotaInMonth(r.quota_months, column, sheetMonth) ?? share(amount).amount).plus(acc).toNumber();
    const period = `${r.employee_id}|${r.paid_from}|${r.paid_to}`;
    const counted = countedPeriods.get(period) ?? { employee: e, payslips: [] };
    countedPeriods.set(period, counted);
    counted.payslips.push({ ...r, imss_employer: r.imss_employer ?? 0, infonavit_employer: r.infonavit_employer ?? 0 });
    const addImss = (acc: number, side: 'employee' | 'employer', amount: string | null) =>
      (storedQuotaInMonth(r.quota_months, `imss_${side}`, sheetMonth)
        ?? imssShareInMonth(r.certified_leave, side, amount, sheetMonth) ?? share(amount).amount).plus(acc).toNumber();
    e.imss_employer_amount = addImss(e.imss_employer_amount, 'employer', r.imss_employer);
    e.imss_employee_amount = addImss(e.imss_employee_amount, 'employee', r.imss_employee);
    e.infonavit_employer_amount = add(e.infonavit_employer_amount, 'infonavit_employer', r.infonavit_employer);
    e.infonavit_employee_amount = add(e.infonavit_employee_amount, 'infonavit_credit', r.infonavit_withheld);
  }
  for (const { employee, payslips } of countedPeriods.values()) {
    const { days, leave } = daysChargedInMonth(payslips, sheetMonth);
    employee.days_worked += days - leave;
    employee.leave_days += leave;
  }
  const employees = [...byEmployee.values()];

  for (const e of employees) {
    // Thirteen fields, the sheet's own layout: it is not the official import
    // layout of the SUA, which is not in this repository (MNE-001-930). A new
    // field goes at the END: whoever reads the sheet by position keeps every offset.
    const line =
      pad(e.nss, 11) +                                        // 1-11   NSS
      pad(e.rfc, 13) +                                        // 12-24  RFC
      pad(e.curp, 18) +                                       // 25-42  CURP
      pad(e.last_name, 27) +                                  // 43-69
      pad(e.second_last_name, 27) +                           // 70-96
      pad(e.first_name, 27) +                                 // 97-123
      padN(e.sbc * 100, 8) +                                  // SBC cents
      padN(e.days_worked, 2) +                                // Days worked
      padN(e.imss_employer_amount * 100, 10) +                // IMSS employer
      padN(e.imss_employee_amount * 100, 10) +                // IMSS employee
      padN(e.infonavit_employer_amount * 100, 10) +           // INFONAVIT employer
      padN(e.infonavit_employee_amount * 100, 10) +           // INFONAVIT employee
      padN(e.leave_days, 2);                                  // 174-175 Days on leave, not in the days above
    records.push(line);
  }

  const content = [sheetFirstLine(year, month), ...records].join('\r\n') + '\r\n';
  const filename = sheetFileName(entityId, year, month);

  const totales = {
    imss_employer: employees.reduce((s, e) => s.plus(e.imss_employer_amount), new Decimal(0)),
    infonavit_employer: employees.reduce((s, e) => s.plus(e.infonavit_employer_amount), new Decimal(0)),
  };
  const checked = await cotejarContraElPasivo(
    tenantId, entityId, periodStart, periodEnd, totales
  );
  const hallazgos = checked.map((c) => c.finding);
  const bloqueantes = checked.filter((c) => c.finding.bloquea);
  if (bloqueantes.length > 0) {
    // No se entrega, y NO se persiste la declaración: un `tax_form_filings` en
    // 'draft' con una cifra que no cuadra es exactamente el archivo que alguien
    // acaba dando por bueno sin volver a mirarlo.
    throw new SuaMismatchError(
      bloqueantes.map((c) => c.text),
      { [SUA_MISMATCH_FINDINGS]: bloqueantes.map((c) => c.finding) }
    );
  }

  const filing: SuaFilingData = {
    employee_count: employees.length,
    hallazgos,
    totals: {
      imss_employer: employees.reduce((s, e) => s + e.imss_employer_amount, 0),
      imss_employee: employees.reduce((s, e) => s + e.imss_employee_amount, 0),
      infonavit_employer: employees.reduce((s, e) => s + e.infonavit_employer_amount, 0),
      infonavit_employee: employees.reduce((s, e) => s + e.infonavit_employee_amount, 0),
    },
  };
  // `record: false` lets the terminal record only after the file is safely
  // written, and lets --dry-run build and check without recording.
  if (opts.record !== false) await recordSuaFiling(tenantId, entityId, year, month, filing);

  return { content, filename, employee_count: employees.length, hallazgos, filing };
}

/**
 * Lo que el patrón YA APUNTÓ que debe este mes, por el camino del acumulador.
 *
 * Read by `period_end` inside the month: the accumulator writes one row per
 * month a period touches, each ending inside its own month (#231), and the
 * month-end row ends on the month's last day.
 */
async function cotejarContraElPasivo(
  tenantId: string,
  entityId: string,
  mesInicio: string,
  mesFin: string,
  totales: { imss_employer: Decimal; infonavit_employer: Decimal }
): Promise<CheckedFinding[]> {
  const apuntado = await query<{ tax_type: string; total: string }>(
    `SELECT tax_type, COALESCE(SUM(amount), 0)::text AS total
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2
        AND tax_type IN ('imss_employer', 'infonavit_employer')
        AND period_end >= $3::date AND period_end <= $4::date
      GROUP BY tax_type`,
    [tenantId, entityId, mesInicio, mesFin]
  );
  const porConcepto = new Map(apuntado.rows.map((r) => [r.tax_type, new Decimal(r.total)]));

  // The detail is stored with the filing (`recordSuaFiling`) and travels in
  // the refusal's details: stored text keeps its language, Spanish. The key
  // goes with it, so the refusal renders the same finding in its reader's.
  const checked: CheckedFinding[] = [];
  const push = (finding: Omit<HallazgoSua, 'detalle'>, text: ErrorMessageKey): void => {
    const { codigo: code, concepto: concept, ...figures } = finding;
    const stored = SuaMismatchError.storedDetail(text);
    checked.push({ text, finding: { codigo: code, concepto: concept, detalle: stored, ...figures } });
  };
  for (const concepto of ['imss_employer', 'infonavit_employer'] as const) {
    const enElArchivo = totales[concepto];
    const enLosLibros = porConcepto.get(concepto);
    const file = enElArchivo.toFixed(2);
    if (enLosLibros === undefined) {
      // Si el archivo tampoco declara nada, no hay nada que cotejar ni nada
      // que avisar: un mes sin nómina es un mes sin nómina.
      if (enElArchivo.isZero()) continue;
      push({ codigo: 'sin_pasivo_que_cotejar', concepto, bloquea: false, file_amount: file, ledger_amount: null }, {
        key: 'payroll.sua.finding.no_liability',
        params: { file, concept: concepto, monthStart: mesInicio, monthEnd: mesFin },
      });
      continue;
    }
    if (!enElArchivo.equals(enLosLibros)) {
      const ledger = enLosLibros.toFixed(2);
      push({ codigo: 'el_archivo_no_cuadra_con_el_pasivo', concepto, bloquea: true, file_amount: file, ledger_amount: ledger }, {
        key: 'payroll.sua.finding.mismatch',
        params: { concept: concepto, file, ledger, difference: enLosLibros.minus(enElArchivo).toFixed(2) },
      });
    }
  }
  return checked;
}
