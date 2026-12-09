import { query, withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
import { generate1099Nec, type Form1099NecResult } from './form-1099-nec.js';

// ============================================================
// THE DOORS OF THE 1099-NEC (MNE-001-991 part 2, #124)
//
// What `vendor 1099 generate|list|mark-filed` stand on. The engine
// (form-1099-nec.ts) computes box 1a and keeps one `tax_form_filings` row per
// vendor and year; this file is what a person reaches it through.
//
// Sources, read on 2026-12-02:
//   - Instructions for Forms 1099-MISC and 1099-NEC (Rev. December 2026),
//     https://www.irs.gov/pub/irs-pdf/i1099mec.pdf, box 1a: «Enter
//     nonemployee compensation (NEC) of $2,000 or more»;
//     «For tax years beginning after 2025, the minimum threshold amount … increased
//     to $2,000». The figure is the one migration 250 loaded by date; nothing
//     here repeats it.
//   - Form 1099-NEC (Rev. December 2026), https://www.irs.gov/pub/irs-pdf/f1099nec.pdf:
//     the December 2026 revision is used «to report amounts for calendar year
//     2026 with the first filings with the IRS beginning in January 2027». So a
//     return is marked filed on a day after its year ends, and never after today.
//
// A US PAYER ONLY: a 1099 is a United States information return, so an entity
// whose `jurisdictionOf(...).fiscal` is not 'US' is refused by key in all three
// doors, as the W-9 is (vendor-w9.ts). The entity is read with its tenant in the
// same statement; crossing the boundary is a 404.
//
// MARK FILED records a fact a person did elsewhere (IRIS, FIRE or paper): this
// binary transmits nothing. Only a `ready` form is marked: a draft has no valid
// TIN and is for review. Each form marked keeps its audit row with who and why.
//
// SECURITY: nothing here reads or returns a TIN, only the last four digits and
// the type the engine stored in the filing's `data`.
// ============================================================

/** One row of `vendor 1099 list`; amounts at the cent, as the form states them. */
export interface Form1099NecFiling {
  id: string;
  vendorId: string;
  vendorNumber: string;
  vendorName: string;
  status: string;
  box1a: string;
  tinStatus: string | null;
  tinType: string | null;
  tinLast4: string | null;
  /** Backup withholding exposure (TIN missing), or null. */
  backupWithholding: string | null;
  filedOn: string | null;
  receiptId: string | null;
}

/** The entity, in its tenant, governed by US tax law; else refused. */
async function requireUsPayer(scope: EntityScope): Promise<void> {
  const found = await query<{ incorporation_country: string | null; accounting_standard: string | null }>(
    `SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [scope.entityId, scope.tenantId]
  );
  const entity = found.rows[0];
  if (!entity) throw new NotFoundError('Entity', scope.entityId);
  const fiscal = jurisdictionOf(entity).fiscal;
  if (fiscal !== 'US') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_entity_not_us', params: { jurisdiction: fiscal } }, 'entity');
  }
}

/** Regenerates the year's forms; a year after the current one has nothing paid yet to report. */
export async function generate1099NecForUsPayer(
  scope: EntityScope,
  taxYear: number,
  today: Date = new Date()
): Promise<Form1099NecResult> {
  const current = today.getUTCFullYear();
  if (!Number.isInteger(taxYear) || taxYear > current) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_year', params: { value: String(taxYear), current: String(current) } }, 'year');
  }
  await requireUsPayer(scope);
  return generate1099Nec(scope.tenantId, scope.entityId, taxYear);
}

const FILING_COLUMNS = `
  f.id, f.vendor_id, v.vendor_number, v.company_name, f.status,
  (f.data->>'box_1_nonemployee_compensation')::numeric(19,2)::text AS box_1a,
  f.data->>'tin_status' AS tin_status,
  f.data->'recipient'->>'tin_type' AS tin_type,
  f.data->'recipient'->>'tin_last4' AS tin_last4,
  (f.data->'backup_withholding'->>'amount')::numeric(19,2)::text AS backup_withholding,
  to_char(f.filed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS filed_on,
  f.confirmation_number`;

interface FilingRow {
  id: string; vendor_id: string; vendor_number: string; company_name: string; status: string; box_1a: string;
  tin_status: string | null; tin_type: string | null; tin_last4: string | null; backup_withholding: string | null;
  filed_on: string | null; confirmation_number: string | null;
}

const toFiling = (r: FilingRow): Form1099NecFiling => ({
  id: r.id,
  vendorId: r.vendor_id,
  vendorNumber: r.vendor_number,
  vendorName: r.company_name,
  status: r.status,
  box1a: r.box_1a,
  tinStatus: r.tin_status,
  tinType: r.tin_type,
  tinLast4: r.tin_last4,
  backupWithholding: r.backup_withholding,
  filedOn: r.filed_on,
  receiptId: r.confirmation_number,
});

/** The 1099-NEC forms of the year, by vendor number. One query, scoped by tenant and entity. */
export async function list1099NecFilings(scope: EntityScope, taxYear: number): Promise<Form1099NecFiling[]> {
  await requireUsPayer(scope);
  const r = await query<FilingRow>(
    `SELECT ${FILING_COLUMNS}
       FROM tax_form_filings f
       JOIN vendors v ON v.id = f.vendor_id AND v.entity_id = f.entity_id
      WHERE f.tenant_id = $1 AND f.entity_id = $2 AND f.form_type = '1099_nec' AND f.tax_year = $3
      ORDER BY v.vendor_number, f.vendor_id`,
    [scope.tenantId, scope.entityId, taxYear]
  );
  return r.rows.map(toFiling);
}

export interface Mark1099NecFiledResult {
  marked: Form1099NecFiling[];
  /** Drafts of the year left as they were (only counted when marking every ready form). */
  leftDraft: number;
}

/**
 * Marks filed the `ready` form of one vendor (`vendorId`), or every ready form
 * of the year (`null`). Two statements under one transaction: the forms read
 * and locked, the guarded UPDATE; then one audit row per form.
 */
export async function mark1099NecFiled(
  scope: EntityScope,
  taxYear: number,
  vendorId: string | null,
  filing: { filedOn: string; receiptId?: string | null },
  ctx: { userId: string; reason?: string | null },
  today: Date = new Date()
): Promise<Mark1099NecFiledResult> {
  const filedOn = filing.filedOn.trim();
  const todayIso = today.toISOString().slice(0, 10);
  const parsed = new Date(`${filedOn}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(filedOn) || Number.isNaN(parsed.getTime())
      || parsed.toISOString().slice(0, 10) !== filedOn || filedOn <= `${taxYear}-12-31` || filedOn > todayIso) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.vendor.form_1099_filed_on', params: { value: filedOn, year: String(taxYear), today: todayIso } },
      'filed_on'
    );
  }
  const receiptId = filing.receiptId?.trim() || null;
  if (receiptId !== null && receiptId.length > 100) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_receipt_id', params: { length: receiptId.length } }, 'receipt_id');
  }
  await requireUsPayer(scope);

  return withTransaction(async (client) => {
    // Invariant 4: tenant and entity in the SQL; the rows locked for the UPDATE below.
    const found = await client.query<{ id: string; status: string }>(
      `SELECT f.id, f.status FROM tax_form_filings f
        WHERE f.tenant_id = $1 AND f.entity_id = $2 AND f.form_type = '1099_nec' AND f.tax_year = $3
          AND f.vendor_id IS NOT NULL AND ($4::uuid IS NULL OR f.vendor_id = $4)
        FOR UPDATE`,
      [scope.tenantId, scope.entityId, taxYear, vendorId]
    );
    const ready = found.rows.filter((r) => r.status === 'ready').map((r) => r.id);
    if (vendorId !== null) {
      const one = found.rows[0];
      if (!one) throw new NotFoundError({ key: 'error.RESOURCE_NOT_FOUND.vendor.form_1099_none', params: { year: String(taxYear) } });
      if (one.status === 'draft') {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_not_ready', params: { year: String(taxYear) } }, 'status');
      }
      if (one.status !== 'ready') {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_already_filed', params: { year: String(taxYear), status: one.status } }, 'status');
      }
    } else if (ready.length === 0) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_nothing_ready', params: { year: String(taxYear) } }, 'status');
    }

    // Invariant 3: the state read under the lock is in the WHERE, and rowCount is read.
    const updated = await client.query<{ id: string }>(
      `UPDATE tax_form_filings
          SET status = 'filed', filed_at = ($4::date)::timestamp AT TIME ZONE 'UTC', confirmation_number = $5
        WHERE id = ANY($3::uuid[]) AND tenant_id = $1 AND entity_id = $2 AND status = 'ready'
        RETURNING id`,
      [scope.tenantId, scope.entityId, ready, filedOn, receiptId]
    );
    if (updated.rowCount !== ready.length) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.form_1099_nothing_ready', params: { year: String(taxYear) } }, 'status');
    }
    for (const id of ready) {
      await registrarAuditoria(client, {
        tenantId: scope.tenantId,
        legalEntityId: scope.entityId,
        userId: ctx.userId,
        action: 'update',
        entityType: 'tax_form_filings',
        entityId: id,
        oldValues: { status: 'ready' },
        newValues: { status: 'filed', filed_on: filedOn, receipt_id: receiptId, tax_year: taxYear },
        reason: ctx.reason ?? null,
      });
    }

    const marked = await client.query<FilingRow>(
      `SELECT ${FILING_COLUMNS}
         FROM tax_form_filings f
         JOIN vendors v ON v.id = f.vendor_id AND v.entity_id = f.entity_id
        WHERE f.id = ANY($3::uuid[]) AND f.tenant_id = $1 AND f.entity_id = $2
        ORDER BY v.vendor_number, f.vendor_id`,
      [scope.tenantId, scope.entityId, ready]
    );
    return {
      marked: marked.rows.map(toFiling),
      leftDraft: vendorId === null ? found.rows.filter((r) => r.status === 'draft').length : 0,
    };
  });
}
