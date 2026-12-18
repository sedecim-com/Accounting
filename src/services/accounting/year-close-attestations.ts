import type pg from 'pg';
import { query } from '../../database/connection.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';

// ============================================================
// MNE-001-869 (#1068) · THE ATTESTATIONS A FISCAL YEAR'S SEAL WAITS FOR.
//
// Three judgements the annual statements rest on, which the system does not
// make: the entity goes on as a going concern (NIF A-2, going concern uncertainties), the events after
// the close were weighed (NIF B-13), and the economic environment was
// verified (NIF B-10). A person signs each; the seal of the year reads that
// each kind has a signature (box `year-attestations-signed`).
//
// SECURITY: a human act. The only writer is `closing attestation record` (declared
// `agent: false`), and criterion E5.1 keeps this module and its signer off
// every agent tool. The rows are append-only (migration 395): a signature is
// never edited, a newer one is signed beside it.
// ============================================================

export const YEAR_CLOSE_ATTESTATION_KINDS = ['going_concern', 'subsequent_events', 'inflationary_environment'] as const;
export type YearCloseAttestationKind = (typeof YEAR_CLOSE_ATTESTATION_KINDS)[number];

/** The norm each kind answers, as the agent's corpus under src/ai/docs carries it. */
export const SOURCE_OF_ATTESTATION: Readonly<Record<YearCloseAttestationKind, string>> = {
  going_concern: 'NIF A-2, going concern uncertainties',
  subsequent_events: 'NIF B-13',
  inflationary_environment: 'NIF B-10',
};

export interface YearCloseAttestation {
  id: string;
  kind: YearCloseAttestationKind;
  year: number;
  statement: string;
  source: string;
  signed_by: string;
  signed_at: string;
}

export function isYearCloseAttestationKind(value: string): value is YearCloseAttestationKind {
  return (YEAR_CLOSE_ATTESTATION_KINDS as readonly string[]).includes(value);
}

/**
 * Signs one attestation of `year` for the entity, as `signedBy`. The fiscal
 * year is looked up inside the entity and the tenant: another's is not found.
 */
export async function signYearCloseAttestation(
  scope: { tenantId: string; entityId: string },
  input: { year: number; kind: string; statement: string; signedBy: string }
): Promise<YearCloseAttestation> {
  if (!isYearCloseAttestationKind(input.kind)) {
    throw new ValidationError(
      { key: 'closing.attestation.unknown_kind', params: { kind: input.kind, kinds: YEAR_CLOSE_ATTESTATION_KINDS.join(', ') } },
      'kind'
    );
  }
  const statement = input.statement.trim();
  if (statement === '') throw new ValidationError({ key: 'closing.attestation.statement_required' }, 'statement');
  const r = await query<YearCloseAttestation>(
    `INSERT INTO year_close_attestations (entity_id, fiscal_year_id, kind, statement, source, signed_by)
     SELECT fy.entity_id, fy.id, $3, $4, $5, $6
       FROM fiscal_years fy JOIN legal_entities le ON le.id = fy.entity_id
      WHERE fy.entity_id = $1 AND le.tenant_id = $2 AND fy.year_number = $7
     RETURNING id, kind, $7::int AS year, statement, source, signed_by, signed_at::text`,
    [scope.entityId, scope.tenantId, input.kind, statement, SOURCE_OF_ATTESTATION[input.kind], input.signedBy, input.year]
  );
  if (r.rows.length === 0) throw new NotFoundError({ key: 'error.FISCAL_YEAR_NOT_FOUND', params: { year: input.year } });
  return r.rows[0];
}

/**
 * The kinds the fiscal year of `periodId` has no signature for, in the order
 * of the list. One statement, bounded by entity.
 */
export async function missingYearCloseAttestations(
  entityId: string,
  periodId: string,
  client?: pg.PoolClient
): Promise<YearCloseAttestationKind[]> {
  const sql = `SELECT DISTINCT a.kind
                 FROM fiscal_periods fp
                 JOIN year_close_attestations a ON a.entity_id = fp.entity_id AND a.fiscal_year_id = fp.fiscal_year_id
                WHERE fp.id = $2 AND fp.entity_id = $1`;
  const r = client ? await client.query<{ kind: string }>(sql, [entityId, periodId]) : await query<{ kind: string }>(sql, [entityId, periodId]);
  const signed = new Set(r.rows.map((x) => x.kind));
  return YEAR_CLOSE_ATTESTATION_KINDS.filter((k) => !signed.has(k));
}
