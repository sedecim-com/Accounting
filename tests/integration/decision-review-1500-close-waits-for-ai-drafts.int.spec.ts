import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, closeOverEarlierOpenPeriods, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createFiscalYear } from '../../src/services/accounting/fiscal-calendar-service.js';
import { approveDraft, createDraft, rejectDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { getCloseReadiness, listClosablePeriods } from '../../src/ai/close-service.js';
import type { AgentContext } from '../../src/ai/context.js';
import fiscalPeriodsRouter from '../../src/api/rest/routes/fiscal-periods.js';

// ============================================================
// Decision review #1500 · REST CLOSES A PERIOD WHILE AI DRAFTS DATED IN IT
// ARE STILL PENDING
//
// RCFF art. 33 apartado B fr. I: entries are made «en el mes en que se
// realicen las operaciones». A pending AI draft dated in March is an
// operation of March; once March is sealed it can no longer post there.
//
// The CLI refused (getCloseReadiness), REST did not: the routes call
// softClosePeriod / hardClosePeriod, whose checklist did not look at
// ai_drafts. The hand case of the acceptance: March 2027 has one pending
// draft dated 2027-03-15. Both closes are refused naming it and the status
// does not move; once it is approved (soft) or rejected (hard), the same
// calls go through. A pending draft dated 2027-04-01 stays pending the whole
// time and never blocks March.
// ============================================================

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let march: string;
let server: Servidor;
let aprilDraft: string;

async function draftOn(entryDate: string): Promise<string> {
  const d = await createDraft(ctx, {
    payload: {
      entry_date: entryDate,
      description: 'Synthetic office supplies',
      lines: [
        { account_code: '5100', debit: 1160 },
        { account_code: '4100', credit: 1160 },
      ],
    },
    confidence: 0.9, reasoning: 'synthetic', model: 'test-model',
  });
  return d.id;
}

async function statusOf(periodId: string): Promise<string> {
  const { rows } = await query<{ status: string }>(
    'SELECT status FROM fiscal_periods WHERE id = $1 AND entity_id = $2',
    [periodId, f.entityId]
  );
  return rows[0].status;
}

function messageOf(body: Record<string, unknown>): string {
  return (body.errors as Array<{ message: string }>)[0].message;
}

beforeAll(async () => {
  f = await crearInquilino('Decision review #1500 · close waits for AI drafts');
  // It closes a later month with the ones before it open: the order of the
  // closes is not what this spec tests (MNE-001-950).
  await closeOverEarlierOpenPeriods(f);
  enterTenant(f.tenantId);
  // Seen from 15 April 2027, January to April 2027 are open.
  await createFiscalYear(f.entityId, 2027, new Date('2027-04-15T12:00:00Z'));
  march = (await query<{ id: string }>(
    `SELECT fp.id FROM fiscal_periods fp JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
      WHERE fp.entity_id = $1 AND fy.year_number = 2027 AND fp.period_number = 3`,
    [f.entityId]
  )).rows[0].id;
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'Decision review #1500',
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  reviewer = { userId: f.userId, email };
  aprilDraft = await draftOn('2027-04-01');
  server = await levantar([['/v1/fiscal-periods', fiscalPeriodsRouter]], sesionDe(f));
});

afterAll(async () => {
  await server?.cerrar();
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a pending AI draft dated in March 2027 holds March open on every door', () => {
  let draft: string;

  it('POST soft-close is refused, the refusal names the draft, and March stays open', async () => {
    draft = await draftOn('2027-03-15');
    const r = await pedir(server, 'POST', `/v1/fiscal-periods/${march}/soft-close`, {});
    expect(r.status).toBe(422);
    const message = messageOf(r.body);
    expect(message).toMatch(/^No se puede cerrar el periodo: 1 borrador de la IA con fecha de este periodo sigue en revisión/);
    expect(message).toContain(draft);
    expect(message).not.toContain(aprilDraft);
    expect(await statusOf(march)).toBe('open');
  });

  it('the CLI readiness reports that draft once, not twice', async () => {
    const period = (await listClosablePeriods(ctx)).find((p) => p.id === march)!;
    const readiness = await getCloseReadiness(ctx, period);
    expect(readiness.canClose).toBe(false);
    expect(readiness.ai.pendingDrafts).toBe(1);
    expect(readiness.blockingIssues.filter((i) => i.includes('AI draft'))).toHaveLength(1);
  });

  it('once the draft is approved, the same soft-close goes through', async () => {
    await approveDraft(ctx, draft, reviewer);
    const r = await pedir(server, 'POST', `/v1/fiscal-periods/${march}/soft-close`, {});
    expect(r.status).toBe(200);
    expect(await statusOf(march)).toBe('soft_close');
  });

  it('POST hard-close is refused over a draft dated in March that arrived after the soft close', async () => {
    draft = await draftOn('2027-03-15');
    const r = await pedir(server, 'POST', `/v1/fiscal-periods/${march}/hard-close`, {});
    expect(r.status).toBe(422);
    const message = messageOf(r.body);
    expect(message).toMatch(/^No se puede cerrar el periodo: 1 borrador de la IA con fecha de este periodo sigue en revisión/);
    expect(message).toContain(draft);
    expect(await statusOf(march)).toBe('soft_close');
  });

  it('once the draft is rejected, the same hard-close goes through; the April draft never blocked it', async () => {
    await rejectDraft(ctx, draft, reviewer, 'synthetic: not a March operation after all');
    const r = await pedir(server, 'POST', `/v1/fiscal-periods/${march}/hard-close`, {});
    expect(r.status).toBe(200);
    expect(await statusOf(march)).toBe('hard_close');
    const april = (await query<{ status: string }>(
      'SELECT status FROM ai_drafts WHERE id = $1 AND entity_id = $2', [aprilDraft, f.entityId]
    )).rows[0].status;
    expect(april).toBe('pending_review');
  });
});
