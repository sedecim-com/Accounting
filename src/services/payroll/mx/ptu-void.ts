import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../../database/connection.js';
import type { EntityScope } from '../../../database/scope.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';
import { payRunStateTransitions } from '../../../api/rest/middleware/metrics.js';
import { attestEntryAsync, voidJournalEntryInTx } from '../../accounting/posting.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { FREE_TO_STAMP } from '../../integrations/mexico/pac/stamp-once.js';
import { alcanceDeCorrida } from '../common/alcance-nomina.js';
import {
  PAYROLL_DRAFT_PRODUCER, PAY_RUN_PAYMENT_SOURCE, payRunPaymentReference, payRunReference, referenceKey, referenceKeySql,
} from '../common/pay-run-entry-link.js';
import { lockPtuYear, ptuRunFacts } from './ptu-run.js';

// ============================================================
// VOIDING A PTU RUN GIVES THE PROVISION BACK — MNE-001-943 (#1419), part 2
//
// In one transaction: the mirror of the run's entry and of its payment entry,
// the run's pending state payroll tax rows out, the run `voided` with its
// reason, and the audit row. The mirror credits the PTU provision, and a
// voided run no longer counts as paid, so `ptu run` pays those workers again.
//
// Refused, by key, when undoing it here would leave something outside: a run
// already paid, a paycheck with a live CFDI or in a deposit file, a draft in
// `mnemosine review`, an ISN already deposited.
// ============================================================

export interface PtuVoided {
  year: number;
  workers: number;
  amount: string;
  /** The number of each mirror posted. Empty when the run had not reached the ledger. */
  reversals: string[];
}

/** Rolls the rehearsal back, carrying what it would have done. */
class Rehearsal extends Error {
  constructor(readonly result: PtuVoided) {
    super('rehearsal');
  }
}

export async function voidPtuRun(
  scope: EntityScope,
  payRunId: string,
  act: { userId: string; reason: string; dryRun?: boolean }
): Promise<PtuVoided> {
  let done: Awaited<ReturnType<typeof voidOn>>;
  try {
    done = await withTransaction(async (client) => {
      const outcome = await voidOn(client, scope, payRunId, act);
      if (act.dryRun) throw new Rehearsal(outcome.result);
      return outcome;
    });
  } catch (error) {
    if (error instanceof Rehearsal) return error.result;
    throw error;
  }
  for (const id of done.mirrors) attestEntryAsync(scope.tenantId, scope.entityId, id);
  payRunStateTransitions.inc({ from: done.from, to: 'voided', country: 'MX' });
  return done.result;
}

async function voidOn(
  client: pg.PoolClient,
  scope: EntityScope,
  payRunId: string,
  { userId, reason }: { userId: string; reason: string }
): Promise<{ from: string; mirrors: string[]; result: PtuVoided }> {
  const { tenantId, entityId } = scope;
  const inScope = alcanceDeCorrida(scope, 'pay_runs.pay_period_id', 2);

  // The paychecks first, then the run: the order a stamp takes them in, so a
  // stamp under way ends before this reads its result.
  const { rows: paychecks } = await client.query<{ out: boolean }>(
    `SELECT (NOT (cfdi_status IS NULL OR cfdi_status = ANY($3::text[])) OR direct_deposit_batch_id IS NOT NULL) AS out
       FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2 ORDER BY id FOR UPDATE`,
    [payRunId, tenantId, FREE_TO_STAMP]
  );
  const { rows: [run] } = await client.query<{ status: string }>(
    `SELECT status FROM pay_runs WHERE id = $1 AND ${inScope.sql} FOR UPDATE`,
    [payRunId, ...inScope.valores]
  );
  if (!run) throw new NotFoundError('Pay run', payRunId);
  const facts = await ptuRunFacts(client, tenantId, payRunId);
  if (!facts) throw new ValidationError({ key: 'error.VALIDATION_ERROR.ptu.void.not_a_ptu_run', params: { run: payRunId } });
  await lockPtuYear(client, entityId, facts.year);
  if (run.status !== 'calculated' && run.status !== 'approved') {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.status', params: { run: payRunId, status: run.status } });
  }
  if (paychecks.some((p) => p.out)) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.paycheck_out', params: { run: payRunId } });
  }
  const { rows: drafts } = await client.query<{ id: string }>(
    `SELECT id FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ${referenceKeySql("payload->>'reference'")} = ANY($3::text[])
        AND ai_model = $4 AND status = 'pending_review'
      ORDER BY created_at, id`,
    [tenantId, entityId, [payRunReference(payRunId), payRunPaymentReference(payRunId)].map(referenceKey), PAYROLL_DRAFT_PRODUCER]
  );
  if (drafts.length > 0) {
    throw new ConflictError({
      key: 'error.VALIDATION_ERROR.ptu.void.draft_open',
      params: { run: payRunId, drafts: drafts.map((d) => d.id).join(', ') },
    });
  }

  await client.query(
    `DELETE FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND status = 'pending'`,
    [tenantId, entityId, payRunId]
  );
  const { rows: deposited } = await client.query(
    'SELECT 1 FROM employer_tax_liabilities WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 LIMIT 1',
    [tenantId, entityId, payRunId]
  );
  if (deposited.length > 0) throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.tax_deposited', params: { run: payRunId } });

  // An entry someone already reversed by hand has its mirror: it is left alone.
  const { rows: entries } = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries
      WHERE entity_id = $1 AND source_type = ANY($2) AND source_id = $3
        AND status = 'posted' AND reversed_by_entry_id IS NULL AND NOT is_reversal
      ORDER BY source_type COLLATE "C"`,
    [entityId, ['pay_run', PAY_RUN_PAYMENT_SOURCE], payRunId]
  );
  const mirrors: Array<{ id: string; number: string }> = [];
  for (const entry of entries) {
    const { reversal, followUps } = await voidJournalEntryInTx(client, entry.id, userId, reason);
    for (const m of [reversal, ...followUps]) if (m) mirrors.push({ id: m.id, number: m.entry_number });
  }

  const voided = await client.query(
    `UPDATE pay_runs SET status = 'voided', voided_at = NOW(), void_reason = $${inScope.valores.length + 2}
      WHERE id = $1 AND ${inScope.sql} AND status IN ('calculated', 'approved')`,
    [payRunId, ...inScope.valores, reason]
  );
  if (voided.rowCount !== 1) {
    throw new ConflictError({ key: 'error.VALIDATION_ERROR.ptu.void.status', params: { run: payRunId, status: run.status } });
  }
  const amount = facts.workers.reduce((s, w) => s.plus(w.paid), new Decimal(0)).toFixed(2);
  const reversals = mirrors.map((m) => m.number);
  await registrarAuditoria(client, {
    tenantId, legalEntityId: entityId, userId, action: 'void', entityType: 'pay_runs', entityId: payRunId,
    oldValues: { status: run.status },
    newValues: { status: 'voided', ptu_year: facts.year, ptu: amount, reversals },
    reason,
  });
  return {
    from: run.status,
    mirrors: mirrors.map((m) => m.id),
    result: { year: facts.year, workers: facts.workers.length, amount, reversals },
  };
}
