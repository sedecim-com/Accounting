import type pg from 'pg';
import { query } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { NotFoundError } from '../../utils/errors.js';
import { periodText } from '../fiscal/filed-returns.js';

// ============================================================
// WHAT OF A PERIOD ALREADY LEFT THE SYSTEM (MNE-001-951, #1068)
//
// `period reopen` reopened a filed month without a word. Three records say
// that a month went out, each with its own key, and this reads all three for
// one fiscal period so the reopen can name them before it writes:
//
//   · filed_tax_returns (337): the returns a person recorded as filed.
//     Each covers a month, two, a quarter or a year, and a fiscal period names
//     every one that covers a day of it. Period 13 has the annual return only:
//     its day is December's, whose monthly returns are period 12's.
//   · sat_anexo24_artefactos (062): the Anexo 24 files as generated, keyed by
//     the year and month the file declares. Period 13 is month 13 of the year
//     it ends in, as the generator of the closing trial balance already rules;
//     any other period is the months its dates cover.
//   · closing_packs (083): the dossier of the month, keyed by the period.
//
// It reads, never writes, and decides nothing: whether a complementary return
// is owed depends on what the correction changes, which only a person knows.
// Entity and tenant go inside the SQL (scope.ts): a period of another entity
// or tenant answers 404, never an empty record.
// ============================================================

export interface FiledReturnOfPeriod {
  obligation: string;
  /** As the record writes it: 2026-08, 2026-B4, 2026-Q3 or FY2026. */
  period: string;
  /** The state of a payroll tax; null on any other return. */
  state: string | null;
  return_type: string;
  filed_on: string;
  acknowledgement: string;
}

export interface Anexo24FileOfPeriod {
  /** The stored file kind, as migration 062 spells it (catalogue, trial balance, entries, the two auxiliaries). */
  kind: string;
  year: number;
  /** 1–12, or 13 for the closing trial balance. */
  month: number;
  /** N normal, C complementary. */
  submission: string;
  sealed: boolean;
  generated_at: string;
  sha256: string;
}

export interface ClosingPackOfPeriod {
  seal: string;
  generated_at: string;
}

export interface PeriodFiledRecord {
  filed_returns: FiledReturnOfPeriod[];
  anexo24_files: Anexo24FileOfPeriod[];
  closing_packs: ClosingPackOfPeriod[];
}

/**
 * True when the period has something recorded as filed or generated for the
 * SAT. An obligation whose last return left it without effect is not filed
 * (MNE-001-748): each chain comes in the order it was filed, so its last row says it.
 */
export function complementaryMayBeDue(record: PeriodFiledRecord): boolean {
  const last = new Map(record.filed_returns.map((r) => [`${r.obligation} ${r.period} ${r.state ?? ''}`, r.return_type]));
  return [...last.values()].some((type) => type !== 'no_effect') || record.anexo24_files.length > 0;
}

export async function periodFiledRecord(
  scope: EntityScope,
  periodId: string,
  client?: pg.PoolClient
): Promise<PeriodFiledRecord> {
  const run = client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
  const r = await run<{ filed_returns: FiledReturnOfPeriod[]; anexo24_files: Anexo24FileOfPeriod[]; closing_packs: ClosingPackOfPeriod[] }>(
    `WITH p AS (
       SELECT fp.id, fp.entity_id, fp.start_date, fp.end_date,
              (fp.period_number = 13 AND fp.period_type IN ('adjustment', 'closing')) AS year_end
         FROM fiscal_periods fp
         JOIN legal_entities le ON le.id = fp.entity_id AND le.tenant_id = $2
        WHERE fp.id = $3 AND fp.entity_id = $1
     )
     SELECT
       (SELECT coalesce(json_agg(json_build_object(
                 'obligation', r.obligation,
                 'period', ${periodText('r')},
                 'state', r.state_code,
                 'return_type', r.return_type,
                 'filed_on', to_char(r.filed_on, 'YYYY-MM-DD'),
                 'acknowledgement', r.acknowledgement_number)
               ORDER BY r.period, r.obligation COLLATE "C", r.state_code, r.seq), '[]'::json)
          FROM filed_tax_returns r
         WHERE r.entity_id = p.entity_id AND (NOT p.year_end OR r.period_months = 12)
           AND r.period <= p.end_date AND r.period + make_interval(months => r.period_months) > p.start_date) AS filed_returns,
       (SELECT coalesce(json_agg(json_build_object(
                 'kind', a.tipo,
                 'year', a.anio,
                 'month', a.mes,
                 'submission', a.tipo_envio,
                 'sealed', a.sellado,
                 'generated_at', to_char(a.generado_en AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                 'sha256', a.hash_sha256)
               ORDER BY a.anio, a.mes, a.tipo COLLATE "C", a.generado_en), '[]'::json)
          FROM sat_anexo24_artefactos a
         WHERE a.entity_id = p.entity_id
           AND CASE WHEN p.year_end
                    THEN a.anio = extract(year FROM p.end_date)
                     AND (a.mes = 13 OR (a.mes = 12 AND a.tipo IN ('poliza', 'auxiliar_folios', 'auxiliar_cuentas')))
                    ELSE a.mes <= 12
                     AND make_date(a.anio, a.mes, 1) BETWEEN date_trunc('month', p.start_date)::date AND p.end_date
               END) AS anexo24_files,
       (SELECT coalesce(json_agg(json_build_object(
                 'seal', c.seal,
                 'generated_at', to_char(c.generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
               ORDER BY c.generated_at), '[]'::json)
          FROM closing_packs c
         WHERE c.entity_id = p.entity_id AND c.fiscal_period_id = p.id) AS closing_packs
     FROM p`,
    [scope.entityId, scope.tenantId, periodId]
  );
  const row = r.rows[0];
  if (!row) throw new NotFoundError('Fiscal period', periodId);
  return { filed_returns: row.filed_returns, anexo24_files: row.anexo24_files, closing_packs: row.closing_packs };
}
