import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction } from '../../../database/connection.js';
import { requireByIdInScope, type EntityScope } from '../../../database/scope.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { ValidationError } from '../../../utils/errors.js';
import type { TranslationKey } from '../../../i18n/index.js';

// ============================================================
// WHAT WAS PAID BEFORE THE SYSTEM (decision review #1515, migration 385)
//
// The yearly caps (Social Security wage base, Additional Medicare threshold,
// FUTA and SUTA wage bases) count every wage the employer paid the worker in
// the calendar year (IRS Pub 15, 2026: the wage base is «the maximum wage
// subject to the tax for the year»; FUTA «applies to the first $7,000 you pay
// to each employee as wages during the year»). An employer that adopts the
// system mid-year enters here, once per worker, year and base, what it paid
// before: `employee opening-ytd add` and `POST /payroll/employees/:id/opening-ytd`.
// The year-to-date readers (ytd-service.ts) add the row in force.
//
// In Mexico the same table holds the four figures of the year the annual ISR
// counts (LISR art. 97; MNE-001-934, migration 432; mx/annual-isr.ts). A base
// is recorded only for a worker of its country.
//
// INSERT only, with its audit row; a correction is a new row and the highest
// seq is in force. It is not a predecessor employer's wages (MNE-001-1119).
// The W-2 and Form 940 of a year with a row are refused by key until they can
// carry those wages: `workersWithOpeningYtd` names the workers.
// ============================================================

export const US_OPENING_YTD_BASES = ['social_security', 'medicare', 'futa', 'suta'] as const;
/** The year's total income of wages, its taxable part, the ISR withheld and the employment subsidy caused. */
export const MX_OPENING_YTD_BASES = ['isr_total_income', 'isr_taxable_income', 'isr_withheld', 'employment_subsidy'] as const;
export type MxOpeningYtdBase = (typeof MX_OPENING_YTD_BASES)[number];
/** Persisted (the CHECK of the table): never rename one. */
export const OPENING_YTD_BASES = [...US_OPENING_YTD_BASES, ...MX_OPENING_YTD_BASES] as const;
export type OpeningYtdBase = (typeof OPENING_YTD_BASES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OpeningYtdInput {
  year: string | number;
  base: string;
  state?: string;
  wages: string | number;
  source: string;
  reason: string;
}

export interface ParsedOpeningYtd {
  year: number;
  base: OpeningYtdBase;
  state: string | null;
  wages: string;
  source: string;
  reason: string;
}

type Refusal = TranslationKey extends infer K
  ? K extends `error.VALIDATION_ERROR.payroll.opening_ytd.${infer R}` ? R : never
  : never;

const invalid = (key: Refusal, params: Record<string, string>, field: string): ValidationError =>
  new ValidationError({ key: `error.VALIDATION_ERROR.payroll.opening_ytd.${key}`, params }, field);

/** What `employee opening-ytd add` accepts, refused by key before anything is read or written. */
export function parseOpeningYtdInput(input: OpeningYtdInput): ParsedOpeningYtd {
  const yearText = String(input.year).trim();
  if (!/^\d{4}$/.test(yearText) || Number(yearText) < 2000 || Number(yearText) > 2200) {
    throw invalid('year_invalid', { value: yearText }, 'year');
  }
  const base = input.base.trim() as OpeningYtdBase;
  if (!OPENING_YTD_BASES.includes(base)) {
    throw invalid('base_invalid', { value: input.base, bases: OPENING_YTD_BASES.join(' | ') }, 'base');
  }
  const state = input.state === undefined ? null : input.state.trim().toUpperCase();
  if ((base === 'suta') !== (state !== null) || (state !== null && !/^[A-Z]{2}$/.test(state))) {
    throw invalid('state_for_suta', { base, value: input.state ?? '—' }, 'state');
  }
  const wagesText = String(input.wages).trim();
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(wagesText)) throw invalid('wages_invalid', { value: wagesText }, 'wages');
  const source = input.source.trim();
  if (source === '') throw invalid('source_missing', {}, 'source');
  const reason = input.reason.trim();
  if (reason === '') throw invalid('reason_missing', {}, 'reason');
  return { year: Number(yearText), base, state, wages: new Decimal(wagesText).toFixed(2), source, reason };
}

export interface OpeningYtdRow {
  id: string;
  seq: number;
  employee_number: string;
  calendar_year: number;
  base: OpeningYtdBase;
  state: string | null;
  wages: string;
  source: string;
  reason: string;
  recorded_at: string;
}

const ROW_COLUMNS = `oy.id, oy.seq::int AS seq, e.employee_number, oy.calendar_year, oy.base, oy.state,
  oy.wages::text AS wages, oy.source, oy.reason, oy.recorded_at`;

/** The employee, by id or payslip number, inside the scope (another entity's is a 404). */
const employeeOf = (employee: string, scope: EntityScope, client?: pg.PoolClient) =>
  requireByIdInScope<{ id: string; employee_number: string; country_code: string }>('employees', employee, scope, {
    idColumn: UUID.test(employee) ? 'id' : 'employee_number',
    columns: 'id, employee_number, country_code',
    client,
  });

/**
 * Records one opening figure: INSERT only, with its audit row, in one
 * transaction. The employee is resolved inside the scope; the row carries
 * the scope's entity.
 */
export async function addOpeningYtd(
  employee: string,
  input: OpeningYtdInput,
  scope: EntityScope,
  audit: { userId: string }
): Promise<OpeningYtdRow> {
  const parsed = parseOpeningYtdInput(input);
  return withTransaction(async (client) => {
    const e = await employeeOf(employee, scope, client);
    const bases: readonly string[] = e.country_code === 'MX' ? MX_OPENING_YTD_BASES : US_OPENING_YTD_BASES;
    if (!bases.includes(parsed.base)) {
      throw invalid('base_of_another_country', {
        employee: e.employee_number, country: e.country_code, base: parsed.base, bases: bases.join(' | '),
      }, 'base');
    }
    const { rows } = await client.query<OpeningYtdRow>(
      `WITH oy AS (
         INSERT INTO payroll_opening_ytd (entity_id, employee_id, calendar_year, base, state, wages, source, reason, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *)
       SELECT ${ROW_COLUMNS} FROM oy JOIN employees e ON e.id = oy.employee_id`,
      [scope.entityId, e.id, parsed.year, parsed.base, parsed.state, parsed.wages, parsed.source, parsed.reason, audit.userId]
    );
    const row = rows[0];
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: audit.userId,
      action: 'create',
      entityType: 'payroll_opening_ytd',
      entityId: row.id,
      newValues: { ...row },
      reason: parsed.reason,
    });
    return row;
  });
}

/** Every opening figure of the employee, a correction after what it corrects. */
export async function listOpeningYtd(employee: string, scope: EntityScope): Promise<OpeningYtdRow[]> {
  const e = await employeeOf(employee, scope);
  const { rows } = await query<OpeningYtdRow>(
    `SELECT ${ROW_COLUMNS}
       FROM payroll_opening_ytd oy
       JOIN employees e ON e.id = oy.employee_id AND e.tenant_id = $3
      WHERE oy.employee_id = $1 AND oy.entity_id = $2
      ORDER BY oy.calendar_year DESC, oy.base, oy.state COLLATE "C" NULLS FIRST, oy.seq`,
    [e.id, scope.entityId, scope.tenantId]
  );
  return rows;
}

/**
 * The workers of the entity (or the one given) with US wages paid before the
 * system in the year: the W-2 and Form 940 refuse while this is not empty.
 * SECURITY: names and employee numbers only.
 */
export async function workersWithOpeningYtd(
  tenantId: string,
  entityId: string,
  taxYear: number,
  employeeId?: string
): Promise<Array<{ name: string; employee_number: string }>> {
  const { rows } = await query<{ name: string; employee_number: string }>(
    `SELECT e.first_name || ' ' || e.last_name AS name, e.employee_number
       FROM employees e
      WHERE e.tenant_id = $1 AND e.entity_id = $2 AND ($4::uuid IS NULL OR e.id = $4)
        AND EXISTS (SELECT 1 FROM payroll_opening_ytd oy
                     WHERE oy.employee_id = e.id AND oy.entity_id = $2 AND oy.calendar_year = $3
                       AND oy.base = ANY($5))
      ORDER BY e.employee_number COLLATE "C", e.id`,
    [tenantId, entityId, taxYear, employeeId ?? null, [...US_OPENING_YTD_BASES]]
  );
  return rows;
}
