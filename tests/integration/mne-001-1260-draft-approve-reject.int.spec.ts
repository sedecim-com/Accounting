import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import type { AgentContext } from '../../src/ai/context.js';
import { createDraft } from '../../src/ai/draft-service.js';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { contextOf, draftCli, proposeDraft } from './helpers/draft-cli.js';

// ============================================================
// MNE-001-1260 (#1456) · `draft approve` and `draft reject`: a person approves
// by id what they saw, bound to its hash, and rejects with a reason.
// ============================================================

let f: Fixture;
let other: Fixture;
let ctx: AgentContext;

const rows = (out: string) => (JSON.parse(out) as { rows: Array<Record<string, unknown>> }).rows;

/** The hash a person reads in `draft show`. */
async function hashSeen(id: string): Promise<string> {
  return String(rows((await draftCli(f, ['show', id, '--json'])).out)[0].hash);
}

async function entries(): Promise<number> {
  return Number((await query<{ n: string }>('SELECT COUNT(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
}

async function stateOf(id: string) {
  return (await query<{ status: string; reviewed_by: string | null; review_notes: string | null; journal_entry_id: string | null }>(
    'SELECT status, reviewed_by, review_notes, journal_entry_id FROM ai_drafts WHERE id = $1', [id]
  )).rows[0];
}

const emailOf = async (userId: string): Promise<string> =>
  (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId])).rows[0].email;

/** Runs the refusal and checks that it left the ledger and the draft as they were. */
async function refused(id: string, argv: string[], code: number): Promise<string> {
  const before = await entries();
  const r = await draftCli(f, argv);
  expect(r.code, r.err).toBe(code);
  expect(r.out).toBe('');
  expect(await entries()).toBe(before);
  expect((await stateOf(id)).status).toBe('pending_review');
  return r.err;
}

beforeAll(async () => {
  other = await crearInquilino('MNE-001-1260 other');
  f = await crearInquilino('MNE-001-1260 approvals');
  ctx = contextOf(f, 'MNE-001-1260 approvals');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('draft approve', () => {
  it('posts one entry of 1,160.00 in the name of the reviewer, and approving it again leaves one', async () => {
    const id = await proposeDraft(ctx);
    const hash = await hashSeen(id);
    const before = await entries();

    const r = await draftCli(f, ['approve', id, '--hash', hash, '--yes', '--json']);
    expect(r.code, r.err).toBe(0);
    const state = await stateOf(id);
    expect(state).toMatchObject({ status: 'approved', reviewed_by: await emailOf(f.userId) });
    expect(rows(r.out)).toEqual([{ id, entry_id: state.journal_entry_id, entry_number: expect.any(String) as string, total: '1160.00' }]);
    const entry = (await query<{ status: string; created_by: string; total: string }>(
      `SELECT e.status, e.created_by, SUM(l.debit_amount)::numeric(19,2)::text AS total
         FROM journal_entries e JOIN journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.id = $1 AND e.entity_id = $2 GROUP BY e.id`,
      [state.journal_entry_id, f.entityId]
    )).rows[0];
    expect(entry).toEqual({ status: 'posted', created_by: f.userId, total: '1160.00' });

    const again = await draftCli(f, ['approve', id, '--hash', hash, '--yes']);
    expect(again.code).toBe(6);
    expect(await entries()).toBe(before + 1);
  });

  it('a draft that changed after it was seen posts nothing', async () => {
    const id = await proposeDraft(ctx);
    const hash = await hashSeen(id);
    await query(`UPDATE ai_drafts SET payload = jsonb_set(payload, '{description}', '"Another service"') WHERE id = $1`, [id]);
    expect(await refused(id, ['approve', id, '--hash', hash, '--yes'], 6)).toContain('changed after review');
  });

  it('with several, one that cannot be approved stops all of them before the first posts', async () => {
    const [a, b] = [await proposeDraft(ctx), await proposeDraft(ctx, { payload: { description: 'Second' } })];
    const hash = await hashSeen(a);
    await refused(a, ['approve', a, b, '--hash', hash, '--hash', hash, '--yes'], 6);
    const both = await draftCli(f, ['approve', a, b, '--hash', hash, '--hash', await hashSeen(b), '--yes', '--json']);
    expect(both.code, both.err).toBe(0);
    expect(rows(both.out).map((r) => r.id)).toEqual([a, b]);
  });

  it("another entity's draft is not found", async () => {
    enterTenant(other.tenantId);
    const foreign = await proposeDraft(contextOf(other, 'MNE-001-1260 other'));
    enterTenant(f.tenantId);
    for (const argv of [['approve', foreign, '--hash', 'a'.repeat(64), '--yes'], ['reject', foreign, '--reason', 'not ours']]) {
      expect((await draftCli(f, argv)).code).toBe(3);
    }
    enterTenant(other.tenantId);
    expect((await stateOf(foreign)).status).toBe('pending_review');
    enterTenant(f.tenantId);
  });

  it('a reviewer who is not an active user of the firm approves and rejects nothing', async () => {
    const id = await proposeDraft(ctx);
    const hash = await hashSeen(id);
    enterTenant(other.tenantId);
    const outsider = await emailOf(other.userId);
    enterTenant(f.tenantId);
    const inactive = `inactive-${uuidv4().slice(0, 8)}@example.test`;
    await query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
       VALUES ($1, $2, $3, 'x', 'In', 'Active', '["owner"]'::jsonb, '["*"]'::jsonb, '[]'::jsonb, false)`,
      [uuidv4(), f.tenantId, inactive]
    );
    for (const user of [outsider, inactive]) {
      expect(await refused(id, ['approve', id, '--hash', hash, '--yes', '--user', user], 1)).toContain(user);
      await refused(id, ['reject', id, '--reason', 'no', '--user', user], 1);
    }
  });

  it('the draft of an engine stays in the menu of review', async () => {
    for (const model of ['mnemosine/income-tax-provision', 'mnemosine/benefit-correction']) {
      const id = await proposeDraft(ctx, { model });
      const hash = await hashSeen(id);
      expect(await refused(id, ['approve', id, '--hash', hash, '--yes'], 11)).toContain('mnemosine review');
      expect(await refused(id, ['reject', id, '--reason', 'no'], 11)).toContain('mnemosine review');
    }
  });

  it('a draft that would register a vendor is sent to review, and registers nothing', async () => {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'proveedor_desconocido_al_aprobar', 'preguntar', 'mne-001-1260@example.test');
    const xml = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'), 'utf8')
      .replace('MetodoPago="PUE"', 'MetodoPago="PPD"').replace('FormaPago="03"', 'FormaPago="99"')
      .replace(/UUID="[^"]+"/, `UUID="${uuidv4().toUpperCase()}"`);
    const up = await new PreRegistrationService().processXMLUpload(f.entityId, xml, 'api', f.userId);
    const { id } = await createDraft(ctx, {
      payload: {
        entry_date: '2026-08-20', description: 'Cleaning of an unknown vendor',
        lines: [
          { account_code: '6100', debit: 1000 }, { account_code: '1135', debit: 160 }, { account_code: '2110', credit: 1160 },
        ],
      },
      confidence: 0.9, reasoning: 'New vendor', model: 'synthetic-model', preRegistrationId: String(up.preRegistration.id),
    });
    const message = await refused(id, ['approve', id, '--hash', await hashSeen(id), '--yes'], 11);
    expect(message).toContain('SIN060101AB1');
    expect(message).toContain('mnemosine review');
    const vendors = await query('SELECT 1 FROM vendors WHERE entity_id = $1', [f.entityId]);
    expect(vendors.rows).toHaveLength(0);
  });

  it('--dry-run and --query post nothing, and --query lists what it would approve with its hash', async () => {
    const id = await proposeDraft(ctx, { payload: { description: 'Big one', lines: [{ account_code: '6100', debit: 9000 }, { account_code: '1110', credit: 9000 }] } });
    const hash = await hashSeen(id);
    const before = await entries();
    expect((await draftCli(f, ['approve', id, '--hash', hash, '--dry-run'])).code).toBe(0);
    const listed = await draftCli(f, ['approve', '--query', 'amount>=9000 confidence>=0.9', '--dry-run', '--json']);
    expect(listed.code, listed.err).toBe(0);
    expect(rows(listed.out)).toEqual([expect.objectContaining({ id, total: '9000.00', hash })]);
    expect(await entries()).toBe(before);
    expect((await stateOf(id)).status).toBe('pending_review');
  });
});

describe('draft reject', () => {
  it('needs a reason, keeps it and does not touch the ledger', async () => {
    const id = await proposeDraft(ctx);
    await refused(id, ['reject', id], 2);
    const before = await entries();
    const r = await draftCli(f, ['reject', id, '--reason', 'Wrong account', '--json']);
    expect(r.code, r.err).toBe(0);
    expect(rows(r.out)).toEqual([{ id, status: 'rejected', reason: 'Wrong account' }]);
    expect(await stateOf(id)).toMatchObject({
      status: 'rejected', review_notes: 'Wrong account', reviewed_by: await emailOf(f.userId), journal_entry_id: null,
    });
    expect(await entries()).toBe(before);
    expect((await draftCli(f, ['reject', id, '--reason', 'again'])).code).toBe(6);
  });
});
