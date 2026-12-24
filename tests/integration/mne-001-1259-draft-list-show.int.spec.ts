import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { AgentContext } from '../../src/ai/context.js';
import { canonicalDraftHash, createDraft, getDraft } from '../../src/ai/draft-service.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { contextOf, draftCli, proposeDraft } from './helpers/draft-cli.js';

// ============================================================
// MNE-001-1259 (#1456) · `draft list` and `draft show`: the review queue and
// one draft of it, read by id, in JSON too.
// ============================================================

let f: Fixture;
let other: Fixture;
let ctx: AgentContext;

const rows = (out: string) => (JSON.parse(out) as { rows: Array<Record<string, unknown>> }).rows;

beforeAll(async () => {
  other = await crearInquilino('MNE-001-1259 other');
  f = await crearInquilino('MNE-001-1259 drafts');
  ctx = contextOf(f, 'MNE-001-1259 drafts');
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('draft list', () => {
  it('gives the pending queue with its status, confidence, lines and total, and any status on request', async () => {
    const pending = await proposeDraft(ctx);
    const rejected = await proposeDraft(ctx, { payload: { description: 'Rejected one' } });
    await query(`UPDATE ai_drafts SET status = 'rejected' WHERE id = $1 AND entity_id = $2`, [rejected, f.entityId]);

    const queue = await draftCli(f, ['list', '--json']);
    expect(queue.code).toBe(0);
    expect(rows(queue.out)).toEqual([{
      id: pending, status: 'pending_review', entry_date: '2026-08-20', description: 'August cleaning service',
      lines: 3, total: '1160.00', confidence: '0.92', cfdi_uuid: '',
    }]);
    expect(rows((await draftCli(f, ['list', '-s', 'rejected', '--json'])).out).map((r) => r.id)).toEqual([rejected]);
    expect(rows((await draftCli(f, ['list', '--all', '--json'])).out).map((r) => r.id)).toEqual([pending, rejected]);
    const both = await draftCli(f, ['list', '-s', 'pending_review', 'rejected', '--limit', '1', '--json']);
    expect(JSON.parse(both.out)).toMatchObject({ total: 2, truncated: true });
    expect(rows(both.out).map((r) => r.id)).toEqual([pending]);
  });

  it('a status that does not exist is a usage error', async () => {
    expect((await draftCli(f, ['list', '-s', 'posted'])).code).toBe(2);
  });
});

describe('draft show', () => {
  it('gives the lines, the reasoning, the model, the CFDI and the hash of what would be approved', async () => {
    const uuid = uuidv4().toUpperCase();
    const xml = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'), 'utf8')
      .replace(/UUID="[^"]+"/, `UUID="${uuid}"`);
    const up = await new PreRegistrationService().processXMLUpload(f.entityId, xml, 'api', f.userId);
    const { id } = await createDraft(ctx, {
      payload: {
        entry_date: '2026-08-20', description: 'Linked to its CFDI', reference: 'B2002',
        lines: [{ account_code: '6100', debit: 1160 }, { account_code: '2110', credit: 1160 }],
      },
      confidence: 0.9, reasoning: 'Consulting on credit', model: 'synthetic-model',
      preRegistrationId: String(up.preRegistration.id),
    });
    const draft = (await getDraft(ctx, id))!;

    const shown = await draftCli(f, ['show', id, '--json']);
    expect(shown.code).toBe(0);
    expect(rows(shown.out)).toHaveLength(1);
    expect(rows(shown.out)[0]).toMatchObject({
      id, status: 'pending_review', entry_date: '2026-08-20', reference: 'B2002', total: '1160.00',
      confidence: '0.90', model: 'synthetic-model', reasoning: 'Consulting on credit', cfdi_uuid: uuid,
      lines: [
        { account_code: '6100', debit: '1160.00', credit: null },
        { account_code: '2110', debit: null, credit: '1160.00' },
      ],
      hash: canonicalDraftHash(draft.payload, draft.origin),
    });
  });

  it("another entity's draft answers as one that does not exist", async () => {
    enterTenant(other.tenantId);
    const foreign = await proposeDraft(contextOf(other, 'MNE-001-1259 other'));
    enterTenant(f.tenantId);
    const absent = uuidv4();
    const [a, b, c] = [
      await draftCli(f, ['show', foreign]), await draftCli(f, ['show', absent]), await draftCli(f, ['show', 'not-an-id']),
    ];
    expect([a.code, b.code, c.code]).toEqual([3, 3, 3]);
    expect(a.err.replace(foreign, '#')).toBe(b.err.replace(absent, '#'));
    expect(a.out + b.out + c.out).toBe('');
  });
});
