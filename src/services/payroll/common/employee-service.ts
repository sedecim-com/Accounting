import { v4 as uuidv4 } from 'uuid';
import type pg from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { encrypt } from '../../../utils/encryption.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { todayFor } from '../../policy/today.js';
import { isRealCalendarDate, toCalendarDate } from '../../../utils/calendar-date.js';
import { parseW4, type FormW4 } from '../usa/federal/w4.js';
import { individualTin } from '../../ap/individual-tin.js';
import { MINIMUM_WAGE_ZONES } from '../../../database/enums.js';
import {
  condicionDeAlcance,
  entityScope,
  requireByIdInScope,
  type Scope,
} from '../../../database/scope.js';

// ============================================================
// EMPLOYEE SERVICE
// CRUD with salary versioning.
// ============================================================

export interface EmployeeInput {
  tenant_id: string;
  entity_id: string;
  employee_number: string;
  first_name: string;
  last_name: string;
  second_last_name?: string;
  email?: string;
  phone?: string;
  hire_date: string;
  country_code: 'MX' | 'US';
  salary_type?: 'salary' | 'hourly' | 'commission' | 'contractor_1099';
  annual_salary?: number;
  hourly_rate?: number;
  currency_code?: string;
  pay_schedule_id?: string;

  // MX
  rfc?: string;
  curp?: string;
  nss?: string;
  sbc?: number;
  tipo_regimen_sat?: string;
  tipo_contrato_sat?: string;
  tipo_jornada_sat?: string;
  riesgo_puesto?: string;
  /** The position they hold from `hire_date` on (MNE-001-1375). */
  position?: string;
  infonavit_credit_number?: string;
  infonavit_credit_type?: 'factor' | 'vsm' | 'pesos';
  infonavit_credit_value?: number;
  /** The fiscal address's postal code: the DomicilioFiscalReceptor of the payroll CFDI (MNE-001-278). */
  postal_code?: string;

  // US
  ssn?: string;
  w4_data?: Record<string, unknown>;
  work_state?: string;
  residence_state?: string;
  work_city?: string;

  // Bank
  bank_account?: Record<string, unknown>;
  bank_name?: string;
  /** Override of the entity's minimum-wage zone (LFT art. 486); omitted = the entity's. */
  minimum_wage_zone?: 'general' | 'northern_border';

  created_by: string;
}

/**
 * Registers one employee and seeds the initial compensation history row.
 *
 * Both inserts run in ONE transaction: they used to be two autocommitted
 * statements, so a failure on the second left an employee with no salary
 * history. Passing `opts.client` runs them on the caller's transaction, which
 * is how `employee create --dry-run` rehearses the real path and rolls it back.
 *
 * NOTE: a pay schedule is looked up inside the employee's own entity. The FK
 * only proves the schedule exists somewhere, so a sister company's schedule
 * was accepted and the employee then joined the other entity's pay periods.
 * Out of scope answers 404, like every other scoped read.
 */
export async function createEmployee(
  input: EmployeeInput,
  opts: { client?: pg.PoolClient } = {}
): Promise<string> {
  if (input.country_code === 'MX' && !input.rfc) {
    throw new ValidationError('RFC is required for MX employees');
  }
  if (input.country_code === 'US' && !input.ssn) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.ssn_required' }, 'ssn');
  }
  const ssn = input.ssn ? parseEmployeeSsn(input.ssn) : null;
  // The W-4 as the form holds it, refused by key otherwise, before anything is written (MNE-001-976).
  const w4 = parseW4(input.w4_data);
  const hire = { ...input, position: input.position === undefined ? undefined : parseEmployeePosition(input.position) };
  return opts.client
    ? insertEmployee(opts.client, hire, w4, ssn)
    : withTransaction((client) => insertEmployee(client, hire, w4, ssn));
}

/**
 * A US employee's SSN as Form W-2 box a takes it (MNE-001-1122, #91). General
 * Instructions for Forms W-2 and W-3 (2026), https://www.irs.gov/pub/irs-pdf/iw2w3.pdf,
 * read 2026-12-02: «Employees use a social security number (SSN) (XXX-XX-XXXX)»;
 * «Do not accept an IRS individual taxpayer identification number (ITIN) in
 * place of an SSN for employee identification», an ITIN being «beginning with
 * the number "9" and with a number in one of the following ranges in the fourth
 * and fifth digits: 50–65, 70–88, 90–92 and 94–99». Shape only: whether the SSA
 * issued the number is its verification service's. No refusal echoes it.
 */
export function parseEmployeeSsn(value: string): string {
  const ssn = individualTin(String(value));
  if (ssn === null) throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.ssn_malformed' }, 'ssn');
  const group = Number(ssn.slice(4, 6));
  const itin = ssn.startsWith('9') && ((group >= 50 && group <= 65) || (group >= 70 && group <= 88) || (group >= 90 && group <= 92) || group >= 94);
  if (itin) throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.ssn_is_itin' }, 'ssn');
  return ssn;
}

async function insertEmployee(client: pg.PoolClient, input: EmployeeInput, w4: FormW4, ssn: string | null): Promise<string> {
  if (input.pay_schedule_id) {
    await requireByIdInScope('pay_schedules', input.pay_schedule_id, entityScope(input.tenant_id, input.entity_id), {
      client,
      columns: 'id',
    });
  }

  const id = uuidv4();
  // SECURITY: the SSN is stored encrypted only; no answer, log or audit row of this writer carries it.
  const ssnEncrypted = ssn === null ? null : encrypt(ssn);
  const bankEncrypted = input.bank_account ? encrypt(JSON.stringify(input.bank_account)) : null;

  await client.query(
    `INSERT INTO employees (
      id, tenant_id, entity_id, employee_number,
      first_name, last_name, second_last_name, email, phone,
      hire_date, status, country_code,
      rfc, curp, nss, sbc, tipo_regimen_sat, tipo_contrato_sat, tipo_jornada_sat, riesgo_puesto,
      infonavit_credit_number, infonavit_credit_type, infonavit_credit_value,
      ssn_encrypted, w4_data, work_state, residence_state, work_city,
      salary_type, annual_salary, hourly_rate, currency_code, pay_schedule_id,
      bank_account_encrypted, bank_name, created_by, minimum_wage_zone, postal_code, is_exempt_fit, puesto
    ) VALUES (
      $1, $2, $3, $4,
      $5, $6, $7, $8, $9,
      $10, 'active', $11,
      $12, $13, $14, $15, $16, $17, $18, $19,
      $20, $21, $22,
      $23, $24::jsonb, $25, $26, $27,
      $28, $29, $30, $31, $32,
      $33, $34, $35, $36, $37, $38, $39
    )`,
    [
      id, input.tenant_id, input.entity_id, input.employee_number,
      input.first_name, input.last_name, input.second_last_name || null, input.email || null, input.phone || null,
      input.hire_date, input.country_code,
      input.rfc || null, input.curp || null, input.nss || null, input.sbc || null,
      input.tipo_regimen_sat || null, input.tipo_contrato_sat || null, input.tipo_jornada_sat || null, input.riesgo_puesto || null,
      input.infonavit_credit_number || null, input.infonavit_credit_type || null, input.infonavit_credit_value || null,
      ssnEncrypted, JSON.stringify(w4), input.work_state || null, input.residence_state || null, input.work_city || null,
      input.salary_type || 'salary', input.annual_salary || null, input.hourly_rate || null,
      input.currency_code || (input.country_code === 'MX' ? 'MXN' : 'USD'), input.pay_schedule_id || null,
      bankEncrypted, input.bank_name || null, input.created_by, input.minimum_wage_zone ?? null,
      input.postal_code === undefined ? null : parseEmployeePostalCode(input.postal_code),
      w4.exempt === true, input.position ?? null,
    ]
  );

  // Initial compensation history
  await client.query(
    `INSERT INTO employee_compensation_history (employee_id, effective_date, salary_type, annual_salary, hourly_rate, reason, changed_by)
     VALUES ($1, $2, $3, $4, $5, 'initial', $6)`,
    [id, input.hire_date, input.salary_type || 'salary', input.annual_salary || null, input.hourly_rate || null, input.created_by]
  );

  // The position starts its history where `employee edit --position` goes on with it.
  if (input.position !== undefined) {
    await registrarAuditoria(client, {
      tenantId: input.tenant_id,
      legalEntityId: input.entity_id,
      userId: input.created_by,
      action: 'create',
      entityType: 'employees',
      entityId: id,
      newValues: { puesto: input.position, position_from: toCalendarDate(input.hire_date) },
    });
  }

  return id;
}

/**
 * Un empleado, si el alcance lo alcanza (T9 · #96).
 *
 * Antes tomaba el id y nada más: `GET /payroll/employees/:id` devolvía RFC,
 * CURP, NSS y `annual_salary` de la plantilla de la sociedad hermana con sólo
 * conocer su UUID. Medido — y entre entidades del MISMO inquilino, o sea donde
 * la RLS no acota nada, porque acota por inquilino.
 *
 * El alcance va DENTRO de la consulta, no en una comprobación previa, y la
 * ausencia se contesta como inexistencia: 404 y no 403, para que la respuesta
 * no delate qué empleados tienen las otras sociedades.
 */
export async function getEmployee(id: string, scope: Scope): Promise<Record<string, unknown>> {
  // `employees` lleva `entity_id` propio, así que el ayudante de la casa
  // deduce la columna del esquema y mete el filtro en la misma sentencia.
  // NOTE: a reference that is not a UUID is the employee number printed on
  // the payslip, which is what `employee show` is given at the terminal.
  return await requireByIdInScope(
    'employees',
    id,
    scope,
    { idColumn: UUID_RE.test(id) ? 'id' : 'employee_number', columns: `id, tenant_id, entity_id, employee_number,
            first_name, last_name, second_last_name, email, phone,
            hire_date, termination_date, status, country_code,
            rfc, curp, nss, sbc, tipo_regimen_sat, riesgo_puesto, puesto AS position,
            infonavit_credit_number, infonavit_credit_type, infonavit_credit_value,
            w4_data, work_state, residence_state, work_city,
            salary_type, annual_salary, hourly_rate, currency_code, pay_schedule_id,
            bank_name, metadata, created_at, updated_at` }
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Five digits, as the CFDI's DomicilioFiscalReceptor; anything else is refused by key, never padded. */
export function parseEmployeePostalCode(value: string): string {
  const postalCode = String(value).trim();
  if (!/^\d{5}$/.test(postalCode)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.employee.postal_code_invalid', params: { value: String(value) } },
      'postal_code'
    );
  }
  return postalCode;
}

/**
 * What the payroll CFDI takes of an employee (#92, MNE-001-928), as the SAT's
 * schemas write it: the receiver's RFC is a natural person's and the CURP has
 * the shape the type schema (tdCFDI.xsd) gives both; the NSS is the IMSS's
 * 11 digits (the complement takes 1 to 15; `employees.nss` holds 11).
 */
export const EMPLOYEE_FISCAL_PATTERNS = {
  rfc: /^[A-Z&Ñ]{4}[0-9]{2}(0[1-9]|1[012])(0[1-9]|[12][0-9]|3[01])[A-Z0-9]{2}[0-9A]$/,
  curp: /^[A-Z][AEIOUX][A-Z]{2}[0-9]{2}(0[1-9]|1[012])(0[1-9]|[12][0-9]|3[01])[MHX]([ABCMTZ]S|[BCJMOT]C|[CNPST]L|[GNQ]T|[GQS]R|C[MH]|[MY]N|[DH]G|NE|VZ|DF|SP)[BCDFGHJ-NP-TV-Z]{3}[0-9A-Z][0-9]$/,
  nss: /^[0-9]{11}$/,
} as const;

/**
 * The Mexican states of the SAT's catalogue of states (catCFDI.xsd), the keys
 * the complement takes for the state where the work is done: the standard asks
 * for a Mexican one. CMX is Mexico City; DIF is its old key and is left out.
 */
export const MX_STATE_KEYS: readonly string[] = [
  'AGU', 'BCN', 'BCS', 'CAM', 'CHP', 'CHH', 'COA', 'COL', 'CMX', 'DUR', 'GUA', 'GRO', 'HID', 'JAL', 'MEX', 'MIC',
  'MOR', 'NAY', 'NLE', 'OAX', 'PUE', 'QUE', 'ROO', 'SLP', 'SIN', 'SON', 'TAB', 'TAM', 'TLA', 'VER', 'YUC', 'ZAC',
];

/**
 * c_TipoContrato 01 to 08: a subordinate work relationship, which states the
 * employer registration on the payroll CFDI and contributes to the IMSS on the
 * SBC (LSS art. 12 fr. I). The calculation takes an employee with no contract
 * recorded as 01; the payroll CFDI asks for it (MNE-001-1322).
 */
export const SUBORDINATE_CONTRACTS = /^0[1-8]$/;

/**
 * c_TipoRegimen 02: wages, LISR art. 94 fr. I included. It is the only regime
 * whose receipt may declare the employment subsidy (NOM106) and so the only
 * one whose paycheck causes it (#1340, MNE-001-1230). An employee with no
 * regime recorded is taken as 02.
 */
export const WAGES_REGIME = '02';

/** c_TipoContrato and c_TipoRegimen, as the vendored catNomina.xsd enumerates them; a spec holds them equal to it. */
export const CONTRACT_TYPE_KEYS: readonly string[] = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '99'];
export const REGIME_TYPE_KEYS: readonly string[] = [
  '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '99',
];

/** What the schema of the payroll complement allows as an employee number: from 1 to 15 characters, with no pipe in it. */
export const CFDI_EMPLOYEE_NUMBER = /^[^|]{1,15}$/u;

/** The work risk class as the payroll columns keep it, 01 to 05 or 99; null if it is none. */
export function riskClassOf(value: string): string | null {
  const v = value.trim();
  if (/^0?[1-5]$/.test(v)) return `0${v.slice(-1)}`;
  return v === '99' ? '99' : null;
}

/**
 * A position as it may be typed: 1 to 100 characters with no vertical bar once its spaces are single, as the payroll
 * CFDI takes it. A run of spaces counts as one, so the REST schema, the file of `employee create` and `employee edit`
 * measure the same. `u`: a character is a code point, as the XSD of the SAT and the column count it, not a UTF-16 unit.
 */
export const EMPLOYEE_POSITION = /^\s*[^|\s](?:[^|\s]|\s+(?=[^|\s])){0,99}\s*$/u;

/** The name of a position, one space between words. */
export function parseEmployeePosition(value: unknown): string {
  // `employee create --file` hands over whatever the JSON holds. The refusal says the type and never the value: it may hold anything.
  if (typeof value !== 'string') {
    const got = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.position_type', params: { got } }, 'position');
  }
  if (!EMPLOYEE_POSITION.test(value)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.fiscal_datum_invalid', params: { field: 'position', value } }, 'position');
  }
  return value.trim().replace(/\s+/g, ' ');
}

/** The data `employee edit` sets: the payroll CFDI's receiver, and the employee's minimum-wage zone. */
export interface EmployeeFiscalPatch {
  postal_code?: string;
  rfc?: string;
  curp?: string;
  nss?: string;
  riesgo_puesto?: string;
  work_state?: string;
  /** The integrated daily wage: the IMSS quotas' base and the CFDI's SalarioDiarioIntegrado (MNE-001-1029). */
  sbc?: string;
  /** A US employee's new Form W-4, as furnished: `parseW4` reads it (MNE-001-976). */
  w4_data?: unknown;
  /**
   * A Mexican employee's own minimum-wage zone, when they work in another area
   * than the entity's (migration 336): it measures their IMSS old-age band
   * (decision review #1509), their seniority premium cap and their minimum-wage tests.
   */
  minimum_wage_zone?: string;
  /** A Mexican employee's c_TipoContrato and c_TipoRegimen (MNE-001-1039); the contract also decides their IMSS quotas and subsidy in the next run. */
  tipo_contrato_sat?: string;
  tipo_regimen_sat?: string;
  /**
   * The position and the day they hold it from (MNE-001-1375), for the payroll
   * CFDI and the average the PTU cap takes. Each needs the other. The column keeps
   * the current one, so it is written only when no position on the trail begins
   * later; the audit trail, each one with its day, which the PTU sheet reads.
   */
  position?: string;
  position_from?: string;
  /** The employer's own number of the employee, unique in the tenant: the CFDI's NumEmpleado (MNE-001-1039). */
  employee_number?: string;
}

/** A plain amount for `employees.sbc`, NUMERIC(14,4): no sign, separator or symbol, up to four decimals. */
const SBC_AMOUNT = /^\d{1,10}(\.\d{1,4})?$/;

/**
 * Each datum given, normalized, or a refusal by key that names it and its
 * value; nothing is padded or guessed. A US employee's work state is two
 * letters (the US forms read it); a Mexican one, a key of `MX_STATE_KEYS`.
 */
export function parseEmployeeFiscalPatch(patch: Omit<EmployeeFiscalPatch, 'w4_data'>, country: string): EmployeeFiscalPatch {
  const out: EmployeeFiscalPatch = {};
  const refuse = (field: string, value: string): never => {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.employee.fiscal_datum_invalid', params: { field, value } }, field);
  };
  if (patch.postal_code !== undefined) out.postal_code = parseEmployeePostalCode(patch.postal_code);
  for (const field of ['rfc', 'curp', 'nss'] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    const v = value.trim().toUpperCase();
    out[field] = EMPLOYEE_FISCAL_PATTERNS[field].test(v) ? v : refuse(field, value);
  }
  if (patch.riesgo_puesto !== undefined) {
    out.riesgo_puesto = riskClassOf(patch.riesgo_puesto) ?? refuse('riesgo_puesto', patch.riesgo_puesto);
  }
  if (patch.work_state !== undefined) {
    const v = patch.work_state.trim().toUpperCase();
    const known = country === 'MX' ? MX_STATE_KEYS.includes(v) : /^[A-Z]{2}$/.test(v);
    out.work_state = known ? v : refuse('work_state', patch.work_state);
  }
  if (patch.sbc !== undefined) {
    const v = patch.sbc.trim();
    out.sbc = SBC_AMOUNT.test(v) && /[1-9]/.test(v) ? v : refuse('sbc', patch.sbc);
  }
  if (patch.minimum_wage_zone !== undefined) {
    // A Mexican zone (LFT arts. 90-92): a US employee has none to declare.
    const zone = MINIMUM_WAGE_ZONES.find((z) => z === patch.minimum_wage_zone?.trim());
    out.minimum_wage_zone = country === 'MX' && zone ? zone : refuse('minimum_wage_zone', patch.minimum_wage_zone);
  }
  for (const [field, keys] of [['tipo_contrato_sat', CONTRACT_TYPE_KEYS], ['tipo_regimen_sat', REGIME_TYPE_KEYS]] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    out[field] = country === 'MX' && keys.includes(value.trim()) ? value.trim() : refuse(field, value);
  }
  if (patch.position !== undefined || patch.position_from !== undefined) {
    if (patch.position === undefined || patch.position_from === undefined) {
      throw new ValidationError({ key: 'payroll.employee.edit.position_needs_its_date' }, 'position_from');
    }
    out.position = parseEmployeePosition(patch.position);
    out.position_from = patch.position_from.trim();
    if (!isRealCalendarDate(out.position_from)) {
      throw new ValidationError({ key: 'payroll.employee.edit.position_from_not_a_date', params: { value: patch.position_from } }, 'position_from');
    }
  }
  if (patch.employee_number !== undefined) {
    // The column takes 30 characters; a Mexican employee's number goes on the payroll CFDI, whose schema takes 15.
    const v = patch.employee_number.trim();
    const fits = country === 'MX' ? CFDI_EMPLOYEE_NUMBER.test(v) : /^.{1,30}$/u.test(v);
    out.employee_number = fits ? v : refuse('employee_number', patch.employee_number);
  }
  return out;
}

/** The columns `setEmployeeFiscalData` reads before it writes, besides the employee's number: one per field of `EmployeeFiscalPatch` but the position's day, and the W-4's exemption. */
const FISCAL_COLUMNS = [
  'postal_code', 'rfc', 'curp', 'nss', 'riesgo_puesto', 'work_state', 'sbc', 'w4_data', 'is_exempt_fit', 'minimum_wage_zone',
  'tipo_contrato_sat', 'tipo_regimen_sat', 'puesto',
];

/**
 * THE POSITION HELD ON A DAY (MNE-001-1375). The employee file keeps the
 * position on file today; each one recorded with its day stays on the audit
 * trail, and who needs the position of another day reads it there with the two
 * pieces below, so the rule is written once: the PTU sheet (ptu-distribution.ts)
 * and the payroll receipt (its generator, under payroll/mx).
 *
 * `positionTrail` is the rows of the trail that record a position, for a
 * statement that names them `held`: the employee, the position, the day it
 * begins, the one the file held until then (on a record that replaced it) and
 * when it was recorded. They are always read of one legal entity: the trail also
 * keeps the body of every REST request, which names none, and what a body says
 * of a position is not a record of it. `tenant`, `entity` and `employee` (to read
 * one alone) are SQL.
 */
export const positionTrail = (bound: { tenant: string; entity: string; employee?: string }): string =>
  `SELECT a.entity_id AS employee_id, a.new_values->>'puesto' AS position, (a.new_values->>'position_from')::date AS since,
          a.old_values->>'puesto' AS before, a."timestamp" AS at
     FROM audit_log a
    WHERE a.tenant_id = ${bound.tenant} AND a.legal_entity_id = ${bound.entity}
      AND a.entity_type = 'employees'${bound.employee === undefined ? '' : ` AND a.entity_id = ${bound.employee}`}
      AND a.new_values ? 'position_from'`;

/**
 * The position employee `e` held on `day`, as recorded: of the ones the trail
 * keeps with their day, the one that begins last among those that had begun,
 * whenever it was recorded, and of two that begin the same day the one recorded
 * last, so a correction wins over what it corrects; before the first, the one
 * on file until then. A position with no trail is the one of the column. Reads
 * `held` (`positionTrail`) and the alias `e` of `employees`.
 */
export const positionOn = (day: string): string => `(CASE
  WHEN EXISTS (SELECT 1 FROM held h WHERE h.employee_id = e.id) THEN COALESCE(
    (SELECT h.position FROM held h WHERE h.employee_id = e.id AND h.since <= ${day} ORDER BY h.since DESC, h.at DESC LIMIT 1),
    (SELECT h.before FROM held h WHERE h.employee_id = e.id ORDER BY h.at LIMIT 1))
  ELSE e.puesto END)`;

/** An identifier keeps its last three characters in the audit trail and on the screen, as `employee show` does. */
const MASKED: ReadonlySet<string> = new Set(['rfc', 'curp', 'nss']);
export const maskedIdentifier = (value: string): string => `••••${value.slice(-3)}`;
const shown = (field: string, value: unknown): unknown =>
  typeof value !== 'string' || !MASKED.has(field) ? value : maskedIdentifier(value);

/**
 * The data of an employee's payroll CFDI (#92, MNE-001-278, MNE-001-928 and
 * MNE-001-1029): the postal code of the fiscal address, RFC, CURP, NSS, work
 * risk class, work state and the integrated daily wage (`sbc`, which the next
 * run also takes for the IMSS quotas), which the stamp refuses to write as
 * zeros or a placeholder; the SAT contract and regime and the employee's
 * number, which it refuses when the SAT would (#1340, MNE-001-1039); a
 * Mexican employee's own minimum-wage zone (#1509); the position, from a day
 * between the hire and the entity's today and never after the leaving date
 * (MNE-001-1375); and a US employee's new
 * Form W-4 (MNE-001-976), which replaces the one on file with
 * `employees.is_exempt_fit` beside it, from its
 * `effective_from` (default: the entity's today; Pub 15 §9). Read
 * and locked through the scope, so an employee of the sister company is a 404;
 * written by id inside the same scope, guarded by the row count, and audited
 * with the values it replaced. SECURITY: RFC, CURP and NSS are masked in the
 * audit trail and in the answer.
 */
export async function setEmployeeFiscalData(
  ref: string,
  patch: EmployeeFiscalPatch,
  scope: Scope,
  audit: { userId: string; reason?: string }
): Promise<{ id: string; employee_number: string; values: Record<string, unknown> }> {
  const { w4_data: rawW4, ...fiscal } = patch;
  // The W-4 is read before the database, as the other data are.
  const w4 = rawW4 === undefined ? undefined : parseW4(rawW4);
  return withTransaction(async (client) => {
    const before = await requireByIdInScope<Record<string, unknown> & {
      id: string; employee_number: string; entity_id: string; country_code: string; hire_date: Date | string; termination_date: Date | string | null;
    }>(
      'employees',
      ref,
      scope,
      {
        client,
        idColumn: UUID_RE.test(ref) ? 'id' : 'employee_number',
        columns: ['id', 'employee_number', 'entity_id', 'country_code', 'hire_date', 'termination_date', ...FISCAL_COLUMNS].join(', '),
        forUpdate: true,
      }
    );
    const { position, position_from: since, ...parsed } = parseEmployeeFiscalPatch(fiscal, before.country_code);
    const changes: Record<string, unknown> = { ...parsed };
    if (since !== undefined) {
      const hired = toCalendarDate(before.hire_date);
      const today = await todayFor({ tenantId: scope.tenantId, entityId: before.entity_id }, { client });
      if (since < hired || since > today) {
        throw new ValidationError({ key: 'payroll.employee.edit.position_from_out_of_range', params: { value: since, hired, today } }, 'position_from');
      }
      const left = before.termination_date === null ? null : toCalendarDate(before.termination_date);
      if (left !== null && since > left) {
        throw new ValidationError({ key: 'payroll.employee.edit.position_from_after_leaving', params: { value: since, left } }, 'position_from');
      }
      // The column is the position on file today. A record that begins before one the
      // trail already keeps is history: it goes to the trail and leaves the column alone.
      // One that begins after the leaving, recorded before the leaving was, never began.
      const { rows: later } = await client.query(
        `SELECT 1 FROM audit_log a
          WHERE a.tenant_id = $1 AND a.legal_entity_id = $2 AND a.entity_type = 'employees' AND a.entity_id = $3
            AND a.new_values ? 'position_from' AND (a.new_values->>'position_from')::date > $4::date
            AND ($5::date IS NULL OR (a.new_values->>'position_from')::date <= $5::date)
          LIMIT 1`,
        [scope.tenantId, before.entity_id, before.id, since, left]
      );
      if (later.length === 0) changes.puesto = position;
    }
    // What the trail keeps of a position, whether or not it is the one on file today.
    const dated = since === undefined ? {} : { puesto: position, position_from: since };
    if (w4 !== undefined) {
      // A new W-4 replaces the one on file; paychecks already calculated keep their figures.
      w4.effective_from ??= await todayFor({ tenantId: scope.tenantId, entityId: before.entity_id }, { client });
      changes.w4_data = w4;
      changes.is_exempt_fit = w4.exempt === true;
    }
    // The column names come from the parsed patch's own keys, never from the caller.
    const columns = Object.keys(changes);
    if (columns.length === 0 && since === undefined) throw new ValidationError({ key: 'payroll.employee.edit.nothing_to_set' });
    // A position of the past, given alone, changes no column: only the trail is written.
    if (columns.length > 0) {
      const updated = await client.query(
        `UPDATE employees SET ${columns.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = NOW()
          WHERE id = $${columns.length + 1} AND tenant_id = $${columns.length + 2} AND entity_id = $${columns.length + 3}`,
        [...columns.map((c) => changes[c]), before.id, scope.tenantId, before.entity_id]
      ).catch((error: unknown) => {
        // UNIQUE (tenant_id, employee_number), the only unique column this writes.
        if ((error as { code?: string }).code !== '23505') throw error;
        throw new ConflictError({ key: 'payroll.employee.edit.number_taken', params: { number: String(changes.employee_number) } });
      });
      if (updated.rowCount !== 1) throw new NotFoundError('Employee', ref);
    }
    const masked = (values: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(columns.map((c) => [c, shown(c, values[c] ?? null)]));
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: before.entity_id,
      userId: audit.userId,
      action: 'update',
      entityType: 'employees',
      entityId: before.id,
      oldValues: masked(before),
      newValues: { ...masked(changes), ...dated },
      reason: audit.reason,
    });
    // The answer names the datum `position`, as every JSON surface does; the column and the trail keep their name.
    const answered = Object.fromEntries(Object.entries(masked(changes)).filter(([column]) => column !== 'puesto'));
    const values = since === undefined ? answered : { ...answered, position, position_from: since };
    return { id: before.id, employee_number: (changes.employee_number as string | undefined) ?? before.employee_number, values };
  });
}

export async function listEmployees(
  tenantId: string,
  options: { entity_id?: string; status?: string; country?: string; limit?: number; offset?: number } = {}
): Promise<Record<string, unknown>[]> {
  const params: unknown[] = [tenantId];
  let where = 'WHERE tenant_id = $1';
  if (options.entity_id) { where += ` AND entity_id = $${params.length + 1}`; params.push(options.entity_id); }
  if (options.status) { where += ` AND status = $${params.length + 1}`; params.push(options.status); }
  if (options.country) { where += ` AND country_code = $${params.length + 1}`; params.push(options.country); }

  const result = await query(
    `SELECT id, employee_number, first_name, last_name, email, hire_date,
            status, country_code, salary_type, annual_salary, hourly_rate,
            currency_code, pay_schedule_id, work_state, puesto AS position
     FROM employees ${where}
     ORDER BY last_name, first_name, employee_number
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, options.limit ?? null, options.offset ?? 0]
  );
  return result.rows;
}

/**
 * El sueldo de un empleado, si el alcance lo alcanza (T9b · #96).
 *
 * El UPDATE decía `WHERE id = $4` y nada más: sin inquilino y sin entidad.
 * Medido — `POST /payroll/employees/<empleado de la sociedad B>/compensation`
 * contestaba 200 y le dejaba el sueldo en 1.00 desde 1 234 567.89.
 *
 * El alcance va DENTRO de la misma sentencia, con `condicionDeAlcance`, por la
 * razón que ese ayudante lleva escrita: comprobar con un SELECT y escribir
 * después reabre la ventana entre mirar y escribir.
 *
 * Y la fila de HISTORIAL se escribe sólo si el UPDATE alcanzó algo. Sin esa
 * comprobación, acotar el UPDATE deja igualmente un renglón de historial del
 * empleado ajeno — una escritura menos visible y con su nombre encima.
 */
export async function updateSalary(
  employeeId: string,
  newSalary: { salary_type: string; annual_salary?: number; hourly_rate?: number },
  effectiveDate: string,
  reason: string,
  scope: Scope,
  changedBy: string
): Promise<void> {
  const alcance = await condicionDeAlcance('employees', scope, 5);
  await withTransaction(async (client) => {
    const r = await client.query(
      `UPDATE employees SET salary_type = $1, annual_salary = $2, hourly_rate = $3, updated_at = NOW()
       WHERE id = $4 AND ${alcance.sql}`,
      [newSalary.salary_type, newSalary.annual_salary || null, newSalary.hourly_rate || null, employeeId, alcance.valor]
    );
    // Cero filas = fuera del alcance, y se contesta como inexistencia: 404 y no
    // 403, para que la respuesta no delate qué plantilla tienen las otras
    // sociedades.
    if (r.rowCount === 0) throw new NotFoundError('Employee', employeeId);
    await client.query(
      `INSERT INTO employee_compensation_history (employee_id, effective_date, salary_type, annual_salary, hourly_rate, reason, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [employeeId, effectiveDate, newSalary.salary_type, newSalary.annual_salary || null, newSalary.hourly_rate || null, reason, changedBy]
    );
  });
}

/**
 * La baja de un empleado, si el alcance lo alcanza (T9b · #96).
 *
 * Mismo defecto y misma cura que `updateSalary`, y con más consecuencia: dar de
 * baja es lo que dispara el finiquito. Medido: la plantilla de la sociedad
 * hermana pasaba de `active` a `terminated` con un 200.
 *
 * The position on file becomes the one held on the day of leaving
 * (MNE-001-1375), read from the trail: one recorded to begin after it never
 * began. An employee with no position on the trail keeps the one of the column.
 * The row is locked before the trail is read, as `setEmployeeFiscalData` locks
 * it before it writes there, so a position being recorded at that moment counts.
 */
export async function terminateEmployee(
  employeeId: string,
  terminationDate: string,
  reason: string,
  scope: Scope
): Promise<void> {
  const alcance = await condicionDeAlcance('employees', scope, 4);
  const trail = positionTrail({ tenant: '$5', entity: '$6', employee: '$3' });
  await withTransaction(async (client) => {
    const { entity_id: entityId } = await requireByIdInScope<{ entity_id: string }>(
      'employees', employeeId, scope, { client, columns: 'entity_id', forUpdate: true });
    // The trail is read by the next statement, which sees what the writer of a position committed while this one waited for the row.
    const r = await client.query(
      `WITH held AS (${trail})
       UPDATE employees e SET status = 'terminated', termination_date = $1, termination_reason = $2, updated_at = NOW(),
              puesto = ${positionOn('$1::date')}
        WHERE e.id = $3 AND ${alcance.sql}`,
      [terminationDate, reason, employeeId, alcance.valor, scope.tenantId, entityId]
    );
    if (r.rowCount === 0) throw new NotFoundError('Employee', employeeId);
  });
}

/** The employee a user is, for the routes that answer about whoever asks. */
export interface OwnEmployee {
  id: string;
  ssn_encrypted: string | null;
}

/**
 * The one employee of the firm that holds the email of this user, or null.
 *
 * SECURITY: no column links a user to an employee, and `employees.email` is
 * not unique, so the email is the link only while a single employee holds it.
 * On two of them (in one company or in two of the firm) the answer is a 409
 * and none is picked: what follows is a person's pay (MNE-001-281).
 */
export async function employeeOfUser(userId: string, tenantId: string): Promise<OwnEmployee | null> {
  const r = await query<{ id: string | null; ssn_encrypted: string | null }>(
    `SELECT e.id, e.ssn_encrypted
       FROM users u
       LEFT JOIN employees e ON e.tenant_id = u.tenant_id AND e.email = u.email
      WHERE u.id = $1 AND u.tenant_id = $2
      LIMIT 2`,
    [userId, tenantId]
  );
  if (r.rows.length === 0) throw new NotFoundError('User', userId);
  if (r.rows.length > 1) throw new ConflictError({ key: 'payroll.me.several_employees' });
  const [{ id, ssn_encrypted }] = r.rows;
  return id === null ? null : { id, ssn_encrypted };
}
