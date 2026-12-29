import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { entityFiscalYearBounds } from '../accounting/fiscal-calendar-service.js';
import { parseIncorporationDate } from './fiscal-identity.js';

export interface IncorporationDateUpdate {
  incorporated_on: string;
  /** False when the column already held the day: nothing was written or audited. */
  changed: boolean;
}

/** The day read and judged against the years kept, on `client`, with the entity's row locked. */
async function judged(
  client: pg.PoolClient,
  entityId: string,
  tenantId: string,
  value: string
): Promise<{ day: string; old: string | null }> {
  const { rows: [entity] } = await client.query<{ tax_id: string | null; start_month: number; incorporated_on: string | null }>(
    `SELECT tax_id, fiscal_year_start_month AS start_month, incorporated_on::text AS incorporated_on
       FROM legal_entities WHERE id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE`,
    [entityId, tenantId]
  );
  if (!entity) throw new NotFoundError('Active legal entity', entityId);
  const day = parseIncorporationDate(value, entity.tax_id);
  const old = entity.incorporated_on;
  if (old === day) return { day, old };

  const { rows: years } = await client.query<{ year_number: number; start_date: string }>(
    `SELECT fy.year_number, fy.start_date::text AS start_date
       FROM fiscal_years fy JOIN legal_entities le ON le.id = fy.entity_id AND le.tenant_id = $2
      WHERE fy.entity_id = $1 ORDER BY fy.year_number`,
    [entityId, tenantId]
  );
  // A year misfits when it ended before the day, when it holds the day and
  // starts on another, or when it is the short one the previous day gave.
  const misfit = years.find((y) => {
    const bounds = entityFiscalYearBounds(y.year_number, entity.start_month, day);
    return bounds === null || (y.start_date !== bounds.start && (bounds.start === day || y.start_date === old));
  });
  if (misfit) {
    throw new ConflictError({
      key: 'platform.entity.edit.incorporation_year_kept',
      params: { date: day, year: misfit.year_number, start: misfit.start_date },
    });
  }
  return { day, old };
}

/** Refuses what `setEntityIncorporationDate` would, writing nothing: for a command that writes other things first. */
export async function checkEntityIncorporationDate(entityId: string, tenantId: string, value: string): Promise<void> {
  await withTransaction((client) => judged(client, entityId, tenantId, value));
}

/**
 * Sets the day an existing entity was incorporated (MNE-001-348), the only
 * writer besides `createEntity`. The calendar reads it when it creates a year,
 * so it is refused, naming the year, when a year the entity already keeps
 * would have started on another day: no period is deleted or rewritten here.
 * Scoped to the tenant and audited with both days.
 */
export async function setEntityIncorporationDate(
  entityId: string,
  tenantId: string,
  value: string,
  audit: { userId: string; tenantId: string; reason?: string }
): Promise<IncorporationDateUpdate> {
  return withTransaction(async (client) => {
    const { day, old } = await judged(client, entityId, tenantId, value);
    if (old === day) return { incorporated_on: day, changed: false };

    const updated = await client.query(
      `UPDATE legal_entities SET incorporated_on = $3::date, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
      [entityId, tenantId, day]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError(`Legal entity ${entityId} changed while its incorporation date was being set.`);
    }
    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: entityId,
      userId: audit.userId,
      action: 'update',
      entityType: 'legal_entities',
      entityId,
      oldValues: { incorporated_on: old },
      newValues: { incorporated_on: day },
      reason: audit.reason,
    });
    return { incorporated_on: day, changed: true };
  });
}
