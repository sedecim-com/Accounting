import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { AgentContext } from '../../src/ai/context.js';
import { approveDraft, canonicalDraftHash, createDraft, getDraft, rejectDraft, type Reviewer } from '../../src/ai/draft-service.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { createDraftEntry } from '../../src/services/accounting/journal-entry-service.js';
import { createJournalEntry, drainAttestations, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { contextOf, draftCli, entryCli, proposeDraft, type CliResult } from './helpers/draft-cli.js';

// ============================================================
// MNE-001-1262 (#1366) · `entry explain` and `draft explain`: why an entry is
// in the books, from what is stored. The two roads from an entry to its draft
// have a case each: `source_type`/`source_id`, and `ai_drafts.journal_entry_id`
// for one that posted as a bill (a pay run: mne-001-069-pay-run-post).
// ============================================================

let f: Fixture;
let sibling: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;

const OPEN = '<<<UNTRUSTED_CFDI_DATA>>>';
const CLOSE = '<<<END_UNTRUSTED_CFDI_DATA>>>';
const fence = (text: string) => `${OPEN}${text}${CLOSE}`;
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) as string;

type Json = Record<string, unknown>;
function rowOf(r: CliResult): Json & { draft?: Json; entry?: Json } {
  expect(r.code, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Json[] }).rows[0];
}
const hashOf = async (id: string): Promise<string> => {
  const d = (await getDraft(ctx, id))!;
  return canonicalDraftHash(d.payload, d.origin);
};

/** A second person of the firm, so that who created and who posted an entry are not the same one. */
async function colleague(): Promise<Reviewer> {
  const userId = uuidv4();
  const email = `poster-${userId.slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'Second', 'Person', '["owner"]'::jsonb, '["*"]'::jsonb, '[]'::jsonb, true)`,
    [userId, f.tenantId, email]
  );
  return { userId, email };
}

const handEntry = (createdBy: string, entityId = f.entityId) => createDraftEntry({
  entityId, createdBy, date: '2026-08-20', description: 'Petty cash',
  lines: [{ account: '6100', debit: '50.00' }, { account: '1110', credit: '50.00' }],
});

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1262 explain', { runningYearOpen: true });
  sibling = await crearEntidadHermana(f, 'MNE-001-1262 sibling');
  ctx = contextOf(f, 'MNE-001-1262 explain');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'proveedor_desconocido_al_aprobar', 'preguntar', 'mne-001-1262@example.test');
  const { email } = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0];
  reviewer = { userId: f.userId, email };
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('an entry approved from a draft', () => {
  it('of a received CFDI posts as a bill, and still names the CFDI, the draft, the model and the reviewer', async () => {
    const uuid = uuidv4().toUpperCase();
    const xml = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'), 'utf8')
      .replace('MetodoPago="PUE"', 'MetodoPago="PPD"').replace('FormaPago="03"', 'FormaPago="99"')
      .replace(/UUID="[^"]+"/, `UUID="${uuid}"`);
    const up = await new PreRegistrationService().processXMLUpload(f.entityId, xml, 'api', f.userId);
    const { id } = await createDraft(ctx, {
      payload: {
        entry_date: '2026-08-20', description: 'August cleaning',
        lines: [{ account_code: '6100', debit: 1000 }, { account_code: '1135', debit: 160 }, { account_code: '2110', credit: 1160 }],
      },
      confidence: 0.9, reasoning: 'Same vendor as in July', model: 'synthetic-model', preRegistrationId: String(up.preRegistration.id),
    });
    const hash = await hashOf(id);
    const { entryId, entryNumber } = await approveDraft(ctx, id, reviewer, undefined, hash, undefined, { taxId: 'SIN060101AB1' });
    const stored = async () => (await query('SELECT d.*, (SELECT count(*) FROM audit_log) AS log FROM ai_drafts d WHERE id = $1', [id])).rows;
    const before = await stored();

    const row = rowOf(await entryCli(f, ['explain', entryNumber, '--json']));
    expect(row).toMatchObject({
      entry_number: entryNumber, entry_id: entryId, status: 'posted', origin: 'draft', source_type: 'bill',
      created: { email: reviewer.email }, posted: { email: reviewer.email },
      draft: {
        id, status: 'approved', cfdi_uuid: uuid, issuer_rfc: 'SIN060101AB1', proposed_by: 'agent', model: 'synthetic-model',
        reasoning: fence('Same vendor as in July'), corrected: false, approved_hash: hash,
        review: { by: 'person', who: reviewer.email, at: ISO, notes: null },
        consulted: { kept: false },
      },
    });
    expect(row.source_id).not.toBe(id);

    const text = (await entryCli(f, ['explain', entryNumber])).out;
    for (const part of [uuid, id, 'synthetic-model', fence('Same vendor as in July'), reviewer.email, hash, 'it was not kept', 'not a verified fact']) {
      expect(text).toContain(part);
    }
    // The draft says the same, with the entry it became.
    const { draft, ...entry } = row;
    expect(rowOf(await draftCli(f, ['explain', id, '--json']))).toEqual({ ...draft, entry });
    expect(await stored()).toEqual(before);
  });

  it('with no document is reached by its source alone', async () => {
    const id = await proposeDraft(ctx);
    const account = async (code: string) =>
      (await query<{ id: string }>('SELECT id FROM accounts WHERE entity_id = $1 AND code = $2', [f.entityId, code])).rows[0].id;
    const entry = await createJournalEntry(f.entityId, '2026-08-20', JournalEntryType.STANDARD, 'By its source', [
      { account_id: await account('6100'), debit_amount: '10.00', credit_amount: null, description: 'Service' },
      { account_id: await account('1110'), debit_amount: null, credit_amount: '10.00', description: 'Cash' },
    ], f.userId, { sourceType: 'ai_draft', sourceId: id });
    expect((await getDraft(ctx, id))!.journal_entry_id).toBeNull();
    expect(rowOf(await entryCli(f, ['explain', entry.entry_number, '--json']))).toMatchObject({ origin: 'draft', draft: { id } });
  });

  it('that a person corrected says so, with what changed and the hash of what they approved', async () => {
    const id = await proposeDraft(ctx);
    const { payload } = (await getDraft(ctx, id))!;
    const corrected = { ...payload, description: 'Cleaning, corrected' };
    const { entryNumber } = await approveDraft(ctx, id, reviewer, undefined, undefined, { payload: corrected, basedOnHash: await hashOf(id) });
    const { draft } = rowOf(await entryCli(f, ['explain', entryNumber, '--json']));
    expect(draft).toMatchObject({
      corrected: true, approved_hash: canonicalDraftHash(corrected),
      review: { notes: expect.stringContaining('Cleaning, corrected') as string },
    });
  });

  it('its reversal does not claim the draft: it names the entry it reverses', async () => {
    const id = await proposeDraft(ctx);
    const { entryId, entryNumber } = await approveDraft(ctx, id, reviewer);
    const mirror = await reverseJournalEntry(entryId, f.userId);
    expect(rowOf(await entryCli(f, ['explain', mirror.entry_number, '--json']))).toMatchObject({
      origin: 'reversal', reverses: entryNumber, draft: null,
    });
    expect(rowOf(await entryCli(f, ['explain', entryNumber, '--json']))).toMatchObject({ reversed_by: mirror.entry_number, draft: { id } });
  });
});

describe('an entry typed by hand', () => {
  it('says so and names who created it and who posted it, with no section of the agent', async () => {
    const poster = await colleague();
    const entry = await handEntry(f.userId);
    expect(rowOf(await entryCli(f, ['explain', entry.entry_number, '--json']))).toMatchObject({ origin: 'hand', posted: null });
    await postJournalEntry(entry.id, poster.userId);
    // The names come from the audit log, not from the columns of the entry.
    const r = await entryCli(f, ['explain', entry.entry_number, '--json']);
    expect(rowOf(r)).toMatchObject({
      origin: 'hand', source_type: null, draft: null,
      created: { user_id: f.userId, email: reviewer.email, at: ISO }, posted: { user_id: poster.userId, email: poster.email, at: ISO },
    });
    const text = (await entryCli(f, ['explain', entry.entry_number])).out;
    expect(text).toContain('entered it by hand');
    expect(text).toMatch(new RegExp(`created by: ${reviewer.email}[^]*posted by: ${poster.email}`));
    expect(text).not.toMatch(/agent|model|draft:|decision/i);
  });
});

describe('another entity', () => {
  it("an entry or a draft of a sibling company answers as one that does not exist", async () => {
    const entry = await handEntry(sibling.userId, sibling.entityId);
    const draft = await proposeDraft(contextOf(sibling, 'MNE-001-1262 sibling'));
    for (const [cli, foreign, absent] of [[entryCli, entry.id, uuidv4()], [draftCli, draft, uuidv4()]] as const) {
      const [a, b] = [await cli(f, ['explain', foreign]), await cli(f, ['explain', absent])];
      expect([a.code, b.code]).toEqual([3, 3]);
      expect(a.err.replace(foreign, '#')).toBe(b.err.replace(absent, '#'));
      expect(a.out + b.out).toBe('');
    }
    expect((await entryCli(f, ['explain', 'JE-1999-99999'])).code).toBe(3);
    enterTenant(f.tenantId);
  });
});

describe('draft explain', () => {
  it('a pending draft has no decision, no entry and no approved hash', async () => {
    const id = await proposeDraft(ctx);
    expect(rowOf(await draftCli(f, ['explain', id, '--json']))).toMatchObject({
      id, status: 'pending_review', review: null, corrected: null, approved_hash: null, entry: null, consulted: { kept: false },
    });
    expect((await draftCli(f, ['explain', id])).out).toContain('nobody has reviewed it yet');
  });

  it('a rejected one gives who rejected it and the reason, and does not say it posted', async () => {
    const id = await proposeDraft(ctx);
    await rejectDraft(ctx, id, reviewer, 'It belongs to July');
    expect(rowOf(await draftCli(f, ['explain', id, '--json']))).toMatchObject({
      status: 'rejected', corrected: null, entry: null, review: { by: 'person', who: reviewer.email, notes: fence('It belongs to July') },
    });
    expect((await draftCli(f, ['explain', id])).out).not.toMatch(/hash|corrected/);
  });

  it('one posted by threshold is not said to have been read by the person it is recorded under', async () => {
    const id = await proposeDraft(ctx);
    await approveDraft(ctx, id, reviewer, 'auto-post by threshold (confidence 0.99, amount 1160.00)');
    expect(rowOf(await draftCli(f, ['explain', id, '--json']))).toMatchObject({ review: { by: 'threshold', who: reviewer.email } });
    expect((await draftCli(f, ['explain', id])).out).not.toContain('reviewed by:');
  });
});
