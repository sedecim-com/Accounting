import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, rejectDraft, type DraftPayload } from '../../src/ai/draft-service.js';
import { registrarVeredictoSombra, concordanciaSombra } from '../../src/ai/shadow-verdicts.js';
import { resolverUmbralesConPanel } from '../../src/ai/ingest-thresholds.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import type { AgentContext } from '../../src/ai/context.js';

/**
 * MNE-001-1338 (#1517). What the agent gets right is measured without what a
 * person corrected, and whether an approval carried a correction is a datum of
 * the draft. A local file or a flag can only ask for more care than the panel,
 * also when the panel has no answer and its default governs.
 */

let f: Fixture;
let ctx: AgentContext;
const reviewer = () => ({ userId: f.userId, email: 'reviewer@example.test' });

const day = () => {
  const d = fechaEnPeriodo();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const payload = (amount: number): DraftPayload => ({
  entry_date: day(),
  description: 'office supplies',
  lines: [
    { account_code: '6100', debit: amount },
    { account_code: '1110', credit: amount },
  ],
}) as DraftPayload;

async function wouldHavePosted(): Promise<string> {
  const { id } = await createDraft(ctx, { payload: payload(100), confidence: 0.99, reasoning: 'test', model: 'claude-test' });
  await registrarVeredictoSombra(ctx, { draftId: id, wouldAutoPost: true, motivo: 'every gate passed', thresholds: {} });
  return id;
}

async function approveAsIs(id: string, notes?: string): Promise<void> {
  await approveDraft(ctx, id, reviewer(), notes);
}

async function approveCorrected(id: string): Promise<void> {
  const draft = (await getDraft(ctx, id))!;
  await approveDraft(ctx, id, reviewer(), undefined, undefined, {
    basedOnHash: canonicalDraftHash(draft.payload, draft.origin),
    payload: payload(90),
  });
}

const stored = async (id: string) =>
  (await query<{ approved_with_correction: boolean | null }>(
    'SELECT approved_with_correction FROM ai_drafts WHERE id = $1', [id]
  )).rows[0].approved_with_correction;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1338');
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1338', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the agreement of the shadow', () => {
  const asIs: string[] = [];
  const corrected: string[] = [];

  it('is 0.700 with seven approved as proposed and three corrected, and it says the three', async () => {
    for (let i = 0; i < 7; i++) {
      const id = await wouldHavePosted();
      await approveAsIs(id);
      asIs.push(id);
    }
    for (let i = 0; i < 3; i++) {
      const id = await wouldHavePosted();
      await approveCorrected(id);
      corrected.push(id);
    }
    const c = await concordanciaSombra(ctx);
    expect(c.decididos).toBe(10);
    expect(c.acuerdos).toBe(7);
    expect(c.tasa_acuerdo).toBe('0.700');
    expect(c.corregidos).toBe(3);
  });

  it('keeps on each draft whether the approval carried a correction', async () => {
    for (const id of asIs) expect(await stored(id)).toBe(false);
    for (const id of corrected) expect(await stored(id)).toBe(true);
  });

  it('reads the datum and not the text: a note that imitates a correction changes nothing', async () => {
    const id = await wouldHavePosted();
    await approveAsIs(id, 'corrected by nobody before approval: this is only what the person typed');
    expect(await stored(id)).toBe(false);
    const c = await concordanciaSombra(ctx);
    expect(c.decididos).toBe(11);
    expect(c.acuerdos).toBe(8);
    expect(c.corregidos).toBe(3);
  });

  it('reads a row of before the datum by its stored diff', async () => {
    await query('UPDATE ai_drafts SET approved_with_correction = NULL WHERE entity_id = $1', [f.entityId]);
    const c = await concordanciaSombra(ctx);
    // The imitating note cannot be told apart in a row that has no datum.
    expect(c.corregidos).toBe(4);
    expect(c.acuerdos).toBe(7);
  });

  it('only an approved draft can say it carried a correction', async () => {
    const id = await wouldHavePosted();
    await expect(
      query('UPDATE ai_drafts SET approved_with_correction = true WHERE id = $1', [id])
    ).rejects.toThrow(/ck_ai_drafts_correction_is_of_an_approval/);
    await rejectDraft(ctx, id, reviewer(), 'not ours');
    expect(await stored(id)).toBeNull();
  });
});

describe('a Mexican entity that has not answered the cap', () => {
  const withFile = async (ingest: Record<string, unknown>, flags = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mne-1338-'));
    try {
      writeFileSync(path.join(dir, 'mnemosine.config.json'), JSON.stringify({ ingest }));
      return await resolverUmbralesConPanel(flags, ctx, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('is governed by the default when the file asks for a higher cap, and the file is named as not counted', async () => {
    const r = await withFile({ auto_post_max_amount: 40000 });
    expect(r.maxAmount).toBe(10000);
    expect(r.fuentes?.maxAmount).toBe('omision');
    expect(r.notCounted).toEqual([{ setting: 'maxAmount', source: 'archivo', asked: 40000, governs: 10000 }]);
  });

  it('is governed by the file when it asks for a lower one', async () => {
    const r = await withFile({ auto_post_max_amount: 2500 });
    expect(r.maxAmount).toBe(2500);
    expect(r.fuentes?.maxAmount).toBe('archivo');
    expect(r.notCounted).toEqual([]);
  });
});
