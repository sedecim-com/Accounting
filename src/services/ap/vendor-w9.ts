import { withTransaction } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { encrypt } from '../../utils/encryption.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { jurisdictionOf } from '../jurisdiction/jurisdiction.js';
import { normalizeTaxId, redactBankSecrets } from './vendor-service.js';

// ============================================================
// THE FORM W-9 OF A VENDOR (MNE-001-991 part 1, #124)
//
// What a US payer keeps from the W-9 its payee gave it, so the 1099-NEC can
// leave as `ready` (form-1099-nec.ts). Form W-9 (Rev. March 2024),
// https://www.irs.gov/pub/irs-pdf/fw9.pdf, read on 2026-12-01:
//   - Part I: «For individuals, this is generally your social security number
//     (SSN)… For other entities, it is your employer identification number
//     (EIN)»; a resident alien with no SSN gives the «IRS ITIN… in the entry
//     space for the Social security number».
//   - Line 3a: one of seven boxes; an LLC enters «C = C corporation, S = S
//     corporation, P = Partnership».
//   - Line 4: «Exempt payee code (if any)», codes 1 to 13.
// The shape of each number: Instructions for Forms 1099-MISC and 1099-NEC
// (Rev. December 2026), https://www.irs.gov/pub/irs-pdf/i1099mec.pdf, read on
// 2026-12-01, «Recipient's TIN»: «SSNs, ITINs, and ATINs should be in the
// XXX-XX-XXXX format. EINs should be in the XX-XXXXXXX format.» Shape only:
// whether the IRS issued the number is TIN matching, out of scope.
//
// AN INDIVIDUAL'S TIN IS NEVER STORED OR SHOWN IN CLEAR (#96, the rule of
// `employees.ssn_encrypted` and MNE-001-282): `vendors.tin_encrypted` holds it
// (AES-256-GCM, src/utils/encryption.ts) with `tin_last4` beside it, and
// `tax_id` stays NULL. No error message echoes the number, the audit row keeps
// the last four digits, and every vendor reader drops the encrypted column. An
// EIN is a business number and keeps its home in `tax_id`, as today.
//
// A W-9 is what a US payer collects: an entity whose `jurisdictionOf(...).fiscal`
// is not 'US' is refused by key, and its vendor row is not touched.
// ============================================================

export const W9_TIN_TYPES = ['ssn', 'itin', 'ein'] as const;
export type W9TinType = (typeof W9_TIN_TYPES)[number];

/** Form W-9 line 3a; `llc_c`, `llc_s`, `llc_p` are the LLC box with its code. */
export const W9_TAX_CLASSIFICATIONS = [
  'individual_sole_proprietor', 'c_corporation', 's_corporation', 'partnership',
  'trust_estate', 'llc_c', 'llc_s', 'llc_p', 'other',
] as const;

/** An SSN, ITIN or ATIN: nine digits as XXX-XX-XXXX, the hyphens optional. Also an employee's SSN (MNE-001-1122). */
export const INDIVIDUAL_TIN_RE = /^(\d{3})-?(\d{2})-?(\d{4})$/;

/** The number in the IRS's XXX-XX-XXXX, or null when it is not nine digits so. Never echoes it. */
export function individualTin(raw: string): string | null {
  const m = INDIVIDUAL_TIN_RE.exec(raw.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface W9Input {
  tinType: string;
  tin: string;
  /** YYYY-MM-DD, the day the W-9 was received; never after today. */
  receivedOn: string;
  taxClassification: string;
  exemptPayeeCode?: number | null;
}

export interface CheckedW9 {
  tinType: W9TinType;
  /** XXX-XX-XXXX for an SSN or ITIN, XX-XXXXXXX for an EIN. */
  tin: string;
  last4: string;
  receivedOn: string;
  taxClassification: (typeof W9_TAX_CLASSIFICATIONS)[number];
  exemptPayeeCode: number | null;
}

/** Validates a W-9 before anything is written. Never puts the TIN in an error. */
export function checkW9(input: W9Input, today: Date = new Date()): CheckedW9 {
  const tinType = input.tinType.trim().toLowerCase() as W9TinType;
  if (!(W9_TIN_TYPES as readonly string[]).includes(tinType)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.vendor.w9_tin_type_unknown', params: { value: input.tinType, types: W9_TIN_TYPES.join(', ') } },
      'tin_type'
    );
  }
  const raw = input.tin.trim();
  let tin: string | null = null;
  if (tinType === 'ein') {
    try {
      tin = normalizeTaxId(raw, 'ein').taxId;
    } catch {
      tin = null;
    }
  } else {
    tin = individualTin(raw);
  }
  if (!tin) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.w9_tin_malformed', params: { type: tinType } }, 'tin');
  }

  const taxClassification = input.taxClassification.trim().toLowerCase() as CheckedW9['taxClassification'];
  if (!(W9_TAX_CLASSIFICATIONS as readonly string[]).includes(taxClassification)) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.vendor.w9_classification_unknown',
        params: { value: input.taxClassification, classes: W9_TAX_CLASSIFICATIONS.join(', ') },
      },
      'tax_classification'
    );
  }

  const code = input.exemptPayeeCode ?? null;
  if (code !== null && !(Number.isInteger(code) && code >= 1 && code <= 13)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.w9_exempt_payee_code', params: { value: String(code) } }, 'exempt_payee_code');
  }

  const receivedOn = input.receivedOn.trim();
  const parsed = new Date(`${receivedOn}T00:00:00Z`);
  const todayIso = today.toISOString().slice(0, 10);
  if (!ISO_DATE_RE.test(receivedOn) || Number.isNaN(parsed.getTime())
      || parsed.toISOString().slice(0, 10) !== receivedOn || receivedOn > todayIso) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.w9_received_on', params: { value: receivedOn, today: todayIso } }, 'received_on');
  }

  return { tinType, tin, last4: tin.slice(-4), receivedOn, taxClassification, exemptPayeeCode: code };
}

export interface VendorW9Recorded {
  /** The vendor after the W-9, bank secrets and the encrypted TIN dropped. */
  vendor: Record<string, unknown>;
  previous: { tax_id: string | null; tax_id_type: string | null; tin_last4: string | null };
}

/**
 * Records the W-9 of a vendor of a US entity: the TIN by its type, the date
 * received, the line 3a classification and the line 4 exempt payee code. A new
 * W-9 replaces the previous one; the audit row keeps both, by last four digits.
 * Two queries: the vendor and its entity, locked; the guarded UPDATE.
 */
export async function recordVendorW9(
  id: string,
  scope: EntityScope,
  input: W9Input,
  ctx: { userId: string; reason?: string | null }
): Promise<VendorW9Recorded> {
  const w9 = checkW9(input);
  const individual = w9.tinType !== 'ein';

  return withTransaction(async (client) => {
    // Invariant 4: the vendor, its entity and the tenant in one statement.
    const found = await client.query<{
      tax_id: string | null; tax_id_type: string | null; tin_last4: string | null; tin_encrypted: string | null;
      incorporation_country: string | null; accounting_standard: string | null;
    }>(
      `SELECT v.tax_id, v.tax_id_type, v.tin_last4, v.tin_encrypted, e.incorporation_country, e.accounting_standard
         FROM vendors v JOIN legal_entities e ON e.id = v.entity_id
        WHERE v.id = $1 AND v.entity_id = $2 AND e.tenant_id = $3
        FOR UPDATE OF v`,
      [id, scope.entityId, scope.tenantId]
    );
    const before = found.rows[0];
    if (!before) throw new NotFoundError('Vendor', id);
    const fiscal = jurisdictionOf(before).fiscal;
    if (fiscal !== 'US') {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.vendor.w9_entity_not_us', params: { jurisdiction: fiscal } }, 'entity');
    }

    // Invariant 3: the state read under the lock is in the WHERE, and rowCount is read.
    const updated = await client.query(
      `UPDATE vendors
          SET tax_id = $4, tax_id_type = $5, tin_encrypted = $6, tin_last4 = $7,
              w9_received_on = $8, w9_tax_classification = $9, w9_exempt_payee_code = $10, updated_at = NOW()
        WHERE id = $1 AND entity_id = $2
          AND entity_id IN (SELECT id FROM legal_entities WHERE tenant_id = $3)
          AND tax_id IS NOT DISTINCT FROM $11 AND tin_encrypted IS NOT DISTINCT FROM $12
        RETURNING *`,
      [
        id, scope.entityId, scope.tenantId,
        individual ? null : w9.tin, w9.tinType, individual ? encrypt(w9.tin) : null, individual ? w9.last4 : null,
        w9.receivedOn, w9.taxClassification, w9.exemptPayeeCode,
        before.tax_id, before.tin_encrypted,
      ]
    );
    if (updated.rowCount !== 1) throw new NotFoundError('Vendor', id);

    const previous = { tax_id: before.tax_id, tax_id_type: before.tax_id_type, tin_last4: before.tin_last4 };
    await registrarAuditoria(client, {
      tenantId: scope.tenantId,
      legalEntityId: scope.entityId,
      userId: ctx.userId,
      action: 'update',
      entityType: 'vendor',
      entityId: id,
      oldValues: previous,
      newValues: {
        tax_id: individual ? null : w9.tin,
        tax_id_type: w9.tinType,
        tin_last4: w9.last4,
        w9_received_on: w9.receivedOn,
        w9_tax_classification: w9.taxClassification,
        w9_exempt_payee_code: w9.exemptPayeeCode,
      },
      reason: ctx.reason ?? null,
    });

    return { vendor: redactBankSecrets(updated.rows[0] as Record<string, unknown>), previous };
  });
}
