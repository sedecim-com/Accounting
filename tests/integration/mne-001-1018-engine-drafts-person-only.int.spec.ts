import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import {
  createDraft,
  approveDraft,
  autoApproveDraftByPolicy,
  NoMatchingApprovalPolicyError,
} from '../../src/ai/draft-service.js';
import { wouldMatchApproval } from '../../src/ai/approval-policy.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { INCOME_TAX_DRAFT_PRODUCER } from '../../src/services/accruals/income-tax-provision-link.js';
import { BENEFIT_CORRECTION_PRODUCER } from '../../src/services/payroll/common/benefit-payment-correction.js';
import type { AgentContext } from '../../src/ai/context.js';

/**
 * MNE-001-1018 · A graduated approval policy never approves an engine's draft.
 *
 * Two policies granted in advance (`approvals grant --scope draft`), one
 * 'always' and one 'once', both with a cap far above the drafts' amount.
 * The year-end income tax draft (MNE-001-300) and the payroll benefit
 * correction (MNE-001-878) stay pending: no policy approves them, none is
 * spent or touched, and a person approves them in `mnemosine review`. The
 * same policies still approve a draft the AI ingest proposed.
 */

let f: Fixture;
let ctx: AgentContext;

const dateInPeriod = () => {
  const d = fechaEnPeriodo();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function draftOf(model: string, amount: number): Promise<string> {
  const r = await createDraft(ctx, {
    payload: {
      entry_date: dateInPeriod(),
      description: `MNE-001-1018 ${model}`,
      lines: [
        { account_code: '6100', debit: amount },
        { account_code: '1110', credit: amount },
      ],
    },
    confidence: 1,
    reasoning: 'MNE-001-1018',
    model,
  });
  return r.id;
}

async function stateOf(draftId: string): Promise<string> {
  const r = await query<{ status: string }>('SELECT status FROM ai_drafts WHERE id = $1 AND entity_id = $2', [draftId, f.entityId]);
  return r.rows[0].status;
}

async function policies(): Promise<Array<{ mode: string; revoked: boolean; used: boolean }>> {
  const r = await query<{ mode: string; revoked: boolean; used: boolean }>(
    `SELECT mode, revoked_at IS NOT NULL AS revoked, last_used_at IS NOT NULL AS used
       FROM ai_approval_policies WHERE entity_id = $1 ORDER BY mode`,
    [f.entityId]
  );
  return r.rows;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1018 engine drafts');
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1018 engine drafts', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const grantor = `it-${f.userId.slice(0, 8)}@example.test`;
  for (const mode of ['always', 'once']) {
    await query(
      `INSERT INTO ai_approval_policies (id, tenant_id, entity_id, scope, pattern, mode, created_by)
       VALUES ($1, $2, $3, 'draft', '{"kind":"journal_entry","max_amount":"40000"}'::jsonb, $4, $5)`,
      [uuidv4(), f.tenantId, f.entityId, mode, grantor]
    );
  }
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-1018 · no graduated policy approves a close or a correction draft', () => {
  for (const [what, producer] of [
    ['the year-end income tax (close)', INCOME_TAX_DRAFT_PRODUCER],
    ['the payroll benefit correction', BENEFIT_CORRECTION_PRODUCER],
  ] as const) {
    it(`${what}: 17,000.00 under a 40,000.00 policy stays pending, and no policy is spent or touched`, async () => {
      const draftId = await draftOf(producer, 17000);
      await expect(autoApproveDraftByPolicy(ctx, draftId, { configuredMaxAmount: 40000 })).rejects.toThrow(
        NoMatchingApprovalPolicyError
      );
      await expect(autoApproveDraftByPolicy(ctx, draftId, { configuredMaxAmount: 40000 })).rejects.toThrow(
        /only a person approves it in mnemosine review/
      );
      expect(
        await wouldMatchApproval(ctx, 'draft', { kind: 'journal_entry', amount: '17000.00', producer }, { configuredMaxAmount: 40000 })
      ).toBeNull();
      expect(await stateOf(draftId)).toBe('pending_review');
      expect(await policies()).toEqual([
        { mode: 'always', revoked: false, used: false },
        { mode: 'once', revoked: false, used: false },
      ]);
    });
  }

  it('a person approves the correction in review, as before', async () => {
    const draftId = await draftOf(BENEFIT_CORRECTION_PRODUCER, 17000);
    const posted = await approveDraft(ctx, draftId, { userId: f.userId, email: `it-${f.userId.slice(0, 8)}@example.test` });
    expect(posted.entryNumber).toMatch(/^JE-/);
    const r = await query<{ status: string; reviewed_by: string }>(
      'SELECT status, reviewed_by FROM ai_drafts WHERE id = $1 AND entity_id = $2', [draftId, f.entityId]
    );
    expect(r.rows[0]).toEqual({ status: 'approved', reviewed_by: `it-${f.userId.slice(0, 8)}@example.test` });
  });

  it("the control: the same policy approves a draft the AI ingest proposed, for the same amount", async () => {
    const draftId = await draftOf('claude-test', 17000);
    const r = await autoApproveDraftByPolicy(ctx, draftId, { configuredMaxAmount: 40000 });
    expect(r.entryNumber).toMatch(/^JE-/);
    const row = await query<{ status: string; reviewed_by: string }>(
      'SELECT status, reviewed_by FROM ai_drafts WHERE id = $1 AND entity_id = $2', [draftId, f.entityId]
    );
    expect(row.rows[0]).toEqual({ status: 'approved', reviewed_by: `policy:${r.policyId}` });
  });
});
