import { withTransaction } from '../../../../database/connection.js';
import { ConflictError } from '../../../../utils/errors.js';
import type { TranslationKey } from '../../../../i18n/index.js';

/** Statuses of a filing this engine may still rewrite; any other one is a return a person answers for. */
const OPEN = ['draft', 'ready'];
const CLOSED = ['filed', 'accepted', 'amended'];

export interface OneFiling {
  tenantId: string;
  entityId: string;
  formType: '941' | '940' | 'w2';
  taxYear: number;
  /** 'Q1' to 'Q4' for a quarterly return; null for an annual one (008's convention). */
  period: string | null;
  /** The employee of a W-2, which is one per employee; employer returns carry none. */
  employeeId?: string;
  data: unknown;
  /** The refusal of a return already filed: its key and what it names besides status and id. */
  alreadyFiled: { key: TranslationKey; params: Record<string, string> };
}

/**
 * ONE filing per entity, form and period, and per employee for a W-2
 * (tax_form_filings has no unique key to lean on for the 941 and 940, as SUA's
 * sheet found): under a lock of the period, the newest draft or ready row is
 * refreshed, else one is inserted. A return already filed, accepted or amended
 * is refused by key and left as it is: correcting it is a 941-X, an amended 940
 * or a W-2c, which this engine does not make. Rows that migration 364 marked
 * superseded are history and never chosen.
 * MNE-001-980 wrote it for the 941; MNE-001-981 shares it with the 940 and
 * MNE-001-641 with the W-2, whose unique index (364) backs the lock.
 */
export async function saveOneFiling(f: OneFiling): Promise<{ id: string; action: 'created' | 'refreshed' }> {
  return withTransaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `form_${f.formType}:${f.entityId}:${f.taxYear}:${f.period ?? 'year'}${f.employeeId ? `:${f.employeeId}` : ''}`,
    ]);
    const rows = await c.query<{ id: string; status: string }>(
      `SELECT id, status FROM tax_form_filings
        WHERE tenant_id = $1 AND entity_id = $2 AND form_type = $3 AND tax_year = $4 AND period IS NOT DISTINCT FROM $5
          AND employee_id IS NOT DISTINCT FROM $6 AND superseded_by IS NULL
        ORDER BY created_at DESC, id`,
      [f.tenantId, f.entityId, f.formType, f.taxYear, f.period, f.employeeId ?? null]
    );
    const closed = rows.rows.find((r) => CLOSED.includes(r.status));
    if (closed) {
      throw new ConflictError({ key: f.alreadyFiled.key, params: { ...f.alreadyFiled.params, status: closed.status, id: closed.id } });
    }
    const open = rows.rows.find((r) => OPEN.includes(r.status));
    if (open) {
      await c.query(`UPDATE tax_form_filings SET data = $2::jsonb, status = 'ready' WHERE id = $1`, [open.id, JSON.stringify(f.data)]);
      return { id: open.id, action: 'refreshed' as const };
    }
    const created = await c.query<{ id: string }>(
      `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, period, status, data, employee_id)
       VALUES ($1, $2, $3, $4, $5, 'ready', $6::jsonb, $7) RETURNING id`,
      [f.tenantId, f.entityId, f.formType, f.taxYear, f.period, JSON.stringify(f.data), f.employeeId ?? null]
    );
    return { id: created.rows[0].id, action: 'created' as const };
  });
}
