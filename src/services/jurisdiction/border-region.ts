import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { BORDER_REGIONS } from '../../database/enums.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { addCalendarDays, isRealCalendarDate } from '../../utils/calendar-date.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { findLegalParameterAt, isLegalFigure, type LegalParameter } from './legal-parameters.js';

// ============================================================
// MNE-001-922 (#1465) · THE 8 % OF THE BORDER REGION IS DATED LAW
//
// The 8 % is a credit of 50 % of the LIVA art. 1 rate that the incentive
// decrees for the northern region (DOF 31-12-2018, its eleventh article) and
// the southern one (DOF 30-12-2020, its tenth article) grant to sales, services
// and leases from establishments in the region, with a notice filed with the
// SAT (corpus: src/ai/docs/mexico-cfdi.md, "Border region at 8 %"). Each region's rate is a
// row of legal_parameters, and its end a row with value NULL (migration 376):
// the decree of DOF 31-12-2025 extends both to 31-12-2026 and nothing later.
//
// A CFDI at 8 % is judged on its own date:
//   · a SALE (issued) needs the entity to have declared its region, from a day
//     not after the CFDI's, and that region's row in force;
//   · a PURCHASE (received) needs the rate in force in either region: the
//     seller applies the credit of its region, and the decree asks nothing of
//     the buyer's.
// Outside the validity of the text the CFDI is refused by key, naming it.
// ============================================================

export type BorderRegionDeclared = (typeof BORDER_REGIONS)[number];
export type BorderRegion = Exclude<BorderRegionDeclared, 'none'>;

/** The `legal_parameters` key (jurisdiction MX) of each region's rate. */
export const BORDER_RATE_KEYS: Readonly<Record<BorderRegion, string>> = {
  northern: 'vat.border_rate.northern',
  southern: 'vat.border_rate.southern',
};

/** What the entity declared: the region and the first day it applies. */
export interface BorderRegionDeclaration {
  region: BorderRegionDeclared;
  from: string;
}

/** The row of a key in force on a date, repeal included, or null (`findLegalParameterAt`). */
export type BorderRateReader = (key: string, onDate: string) => Promise<LegalParameter | null>;
const fromTable: BorderRateReader = (key, onDate) => findLegalParameterAt('MX', key, onDate);

const inForce = (row: LegalParameter | null): boolean => row !== null && row.value !== null && isLegalFigure(row.value);

function decreeNotInForce(date: string, region: BorderRegion | 'any', row: LegalParameter | null): AppError {
  const ended = row !== null && row.value === null;
  return new AppError(422, 'BORDER_RATE_NOT_IN_FORCE', {
    key: 'error.BORDER_RATE_NOT_IN_FORCE',
    params: {
      date,
      region,
      gap: row === null ? 'not_in_force' : ended ? 'ended' : 'malformed',
      ended: ended ? addCalendarDays(row.effectiveFrom, -1) : '',
      source: row?.sourceUrl ?? '',
    },
  });
}

/**
 * Refuses a CFDI at 8 % that the decrees do not cover on `date`. `direction` is
 * the CFDI's for the entity: the issued one is a sale, any other a purchase.
 *
 * @throws AppError BORDER_REGION_NOT_DECLARED for a sale by an entity with no
 *   region in force that day; BORDER_RATE_NOT_IN_FORCE when no row of the rate
 *   is in force on the date (the decree ended, or had not begun).
 */
export async function assertBorderRateInForce(
  doc: { direction: string; date: string },
  declared: BorderRegionDeclaration | null | undefined,
  read: BorderRateReader = fromTable
): Promise<void> {
  if (doc.direction === 'emitido') {
    if (!declared || declared.region === 'none' || declared.from > doc.date) {
      throw new AppError(422, 'BORDER_REGION_NOT_DECLARED', {
        key: 'error.BORDER_REGION_NOT_DECLARED',
        params: { date: doc.date, declared: declared?.region ?? 'undeclared', from: declared?.from ?? '' },
      });
    }
    const row = await read(BORDER_RATE_KEYS[declared.region], doc.date);
    if (!inForce(row)) throw decreeNotInForce(doc.date, declared.region, row);
    return;
  }
  const northern = await read(BORDER_RATE_KEYS.northern, doc.date);
  if (inForce(northern) || inForce(await read(BORDER_RATE_KEYS.southern, doc.date))) return;
  throw decreeNotInForce(doc.date, 'any', northern);
}

/** The border rate of a sale, or why the entity has none that day; `from` is its declaration's first day, or ''. */
export type SaleBorderRate =
  | { rate: string }
  | { rate: null; why: 'undeclared' | 'none' | 'starts_later' | 'not_in_force'; from: string };

/**
 * MNE-001-1305 (#1531) · The rate the decrees give a sale of the entity on
 * `date`, by the rule `assertBorderRateInForce` applies to an issued CFDI:
 * the region declared from a day not after it, and that region's row in force.
 */
export async function saleBorderRate(
  declared: BorderRegionDeclaration | null, date: string, read: BorderRateReader = fromTable
): Promise<SaleBorderRate> {
  if (!declared) return { rate: null, why: 'undeclared', from: '' };
  if (declared.region === 'none') return { rate: null, why: 'none', from: declared.from };
  if (declared.from > date) return { rate: null, why: 'starts_later', from: declared.from };
  const row = await read(BORDER_RATE_KEYS[declared.region], date);
  return row !== null && row.value !== null && inForce(row)
    ? { rate: row.value }
    : { rate: null, why: 'not_in_force', from: declared.from };
}

/** Parses a declaration as `entity edit` receives it; refuses by key before anything is read. */
export function parseBorderRegionDeclaration(input: { region: string; from?: string; evidence?: string }): {
  region: BorderRegionDeclared; from: string; evidence: string | null;
} {
  const region = BORDER_REGIONS.find((r) => r === input.region.trim());
  if (!region) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.border_region.unknown', params: { value: input.region, allowed: BORDER_REGIONS.join(', ') } }, 'border_region');
  }
  const from = input.from?.trim() ?? '';
  if (!isRealCalendarDate(from)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.border_region.from', params: { value: from } }, 'border_region_from');
  }
  const evidence = input.evidence?.trim() || null;
  if (region !== 'none' && evidence === null) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.border_region.evidence', params: { region } }, 'border_region_evidence');
  }
  return { region, from, evidence };
}

/** Declares the entity's border region: validated first, scoped to the tenant, guarded and audited. */
export async function declareBorderRegion(
  entityId: string,
  tenantId: string,
  input: { region: string; from?: string; evidence?: string },
  audit: { userId: string; tenantId: string; reason?: string },
  client?: pg.PoolClient
): Promise<{ border_region: BorderRegionDeclared; border_region_from: string; border_region_evidence: string | null }> {
  const declared = parseBorderRegionDeclaration(input);
  const write = async (client: pg.PoolClient): Promise<{ border_region: BorderRegionDeclared; border_region_from: string; border_region_evidence: string | null }> => {
    const before = await client.query<{ border_region: string | null; border_region_from: string | null; border_region_evidence: string | null }>(
      `SELECT border_region, to_char(border_region_from, 'YYYY-MM-DD') AS border_region_from, border_region_evidence
         FROM legal_entities WHERE id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE`,
      [entityId, tenantId]
    );
    if (before.rows.length === 0) throw new NotFoundError('Active legal entity', entityId);
    const updated = await client.query(
      `UPDATE legal_entities
          SET border_region = $3, border_region_from = $4::date, border_region_evidence = $5, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
      [entityId, tenantId, declared.region, declared.from, declared.evidence]
    );
    if (updated.rowCount !== 1) throw new ConflictError(`Legal entity ${entityId} changed while its border region was being declared.`);
    const after = { border_region: declared.region, border_region_from: declared.from, border_region_evidence: declared.evidence };
    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: entityId,
      userId: audit.userId,
      action: 'update',
      entityType: 'legal_entities',
      entityId,
      oldValues: { ...before.rows[0] },
      newValues: after,
      reason: audit.reason,
    });
    return after;
  };
  return client ? write(client) : withTransaction(write);
}
