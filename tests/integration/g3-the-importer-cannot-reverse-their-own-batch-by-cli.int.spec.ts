import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  createJournalEntry, drainAttestations, postJournalEntry, reverseJournalEntry, voidJournalEntry,
} from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { seedPolicies, resolvePolicy, reopenPolicy } from '../../src/services/policy/policy-service.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { registerBatchCommand } from '../../src/cli/batch-command.js';
import { logger } from '../../src/utils/logger.js';

// ============================================================
// G3 · #592 (MNE-001-772) — THE FOUR-EYES LOCK ON THE UNDO OF AN IMPORTED
// BATCH, DRIVEN THROUGH THE REAL COMMANDS.
//
// `batch post` asks `segregacion_de_funciones` whether whoever imported the
// batch may apply it (MNE-001-642). `batch reverse` asked nothing: with the
// policy on `exigir`, the importer could not post their own batch but could
// undo it alone. The rule is the same comparison, importer against whoever
// acts, so the poster (always a second person under `exigir`) may reverse and
// a two-user firm can still correct a batch.
//
// No ids are picked by hand: the spec types `--user <email>` into
// `entry import`, `batch check`, `batch post` and `batch reverse`, and reads
// what the ledger and the audit log hold afterwards. Synthetic data only.
//
// MNE-001-1186 · THE SAME UNDO, ENTRY BY ENTRY. `entry reverse` and
// `entry void` of an entry the batch posted asked nothing either, so the
// importer refused at `batch reverse` undid the batch one entry at a time.
// They follow the same rule now; a manual entry is reversed as before.
// ============================================================

let f: Fixture;
let ana: { id: string; email: string };
let beto: { id: string; email: string };
let dir: string;
let bankCode: string;
let receivableCode: string;

interface Run {
  exitCode?: number;
  errors: Array<{ code?: string; message: string }>;
  out: string;
}

/** One real CLI invocation: `mnemosine <family> <argv…> --entity … --tenant …`. */
async function cli(family: 'entry' | 'batch', ...argv: string[]): Promise<Run> {
  const program = new Command('mnemosine').exitOverride();
  const r: Run = { errors: [], out: '' };
  const id = (s: string) => s;
  const deps = {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (c: number) => { r.exitCode = c; },
    reportError: (e: unknown) => {
      // `entry` translates the domain error to the exit contract and keeps its code in `detail`.
      const err = e as { code?: string; message?: string; detail?: { code?: string } };
      r.errors.push({ code: err.code ?? err.detail?.code, message: String(err.message ?? e) });
    },
    confirm: () => Promise.resolve(true),
    home: dir,
  };
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    if (family === 'entry') registerEntryCommand(program, deps);
    else registerBatchCommand(program, deps);
    await program.parseAsync(['node', 'mnemosine', family, ...argv, '--entity', f.entityId, '--tenant', f.tenantId]);
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return r;
}

async function policy(value: string): Promise<void> {
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  await reopenPolicy(ctx, 'segregacion_de_funciones', 'it@example.test').catch(() => undefined);
  await resolvePolicy(ctx, 'segregacion_de_funciones', value, 'sod@example.test');
}

/** `entry import` + `batch check` typed by `importer`, `batch post` typed by `poster`: one entry of 1,250.00. */
async function postedBatch(
  importer: { email: string },
  poster: { email: string },
  label: string
): Promise<string> {
  const file = path.join(dir, `${label}.csv`);
  fs.writeFileSync(
    file,
    'entry_key,entry_date,description,account_code,debit,credit,line_description\n' +
      `L1,2026-08-15,${label},${bankCode},1250.00,,debit\n` +
      `L1,2026-08-15,${label},${receivableCode},,1250.00,credit\n`
  );
  const imported = await cli('entry', 'import', file, '--user', importer.email);
  expect(imported.errors).toEqual([]);
  const batchId = (await query<{ id: string }>(
    `SELECT id FROM journal_entry_import_batches
      WHERE tenant_id = $1 AND entity_id = $2 AND file_name = $3`,
    [f.tenantId, f.entityId, file]
  )).rows[0].id;
  const checked = await cli('batch', 'check', batchId, '--user', importer.email);
  expect(checked.errors).toEqual([]);
  const posted = await cli('batch', 'post', batchId, '--yes', '--user', poster.email);
  expect(posted.errors).toEqual([]);
  return batchId;
}

/** What the ledger and the audit log hold of a batch's reversal. */
async function reversalOf(batchId: string): Promise<{
  mirroredBy: Array<string | null>;
  audit: Array<{ user_id: string; reason: string | null; sod: unknown }>;
}> {
  const entries = await query<{ mirrored_by: string | null }>(
    `SELECT m.created_by AS mirrored_by
       FROM journal_entries je
       JOIN journal_entry_import_rows r ON r.id = je.source_id AND r.tenant_id = $2 AND r.batch_id = $1
       LEFT JOIN journal_entries m ON m.id = je.reversed_by_entry_id AND m.entity_id = je.entity_id
      WHERE je.entity_id = $3 AND je.source_type = 'import_batch'`,
    [batchId, f.tenantId, f.entityId]
  );
  const audit = await query<{ user_id: string; reason: string | null; sod: unknown }>(
    `SELECT user_id::text AS user_id, reason, new_values->'sod' AS sod
       FROM audit_log
      WHERE tenant_id = $1 AND entity_type = 'journal_entry_import_batches'
        AND entity_id = $2 AND new_values->>'evento' = 'reverse'`,
    [f.tenantId, batchId]
  );
  return { mirroredBy: entries.rows.map((e) => e.mirrored_by), audit: audit.rows };
}

async function user(first: string): Promise<{ id: string; email: string }> {
  const id = uuidv4();
  const email = `${first}-${id.slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name,
      roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', $4, 'Synthetic', '["owner"]'::jsonb, '["*"]'::jsonb, $5::jsonb, true)`,
    [id, f.tenantId, email, first, JSON.stringify([f.entityId])]
  );
  return { id, email };
}

beforeAll(async () => {
  f = await crearInquilino('G3 importer cannot reverse by CLI', { runningYearOpen: true });
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  ana = await user('ana');
  beto = await user('beto');
  const codes = await query<{ id: string; code: string }>(
    'SELECT id, code FROM accounts WHERE entity_id = $1 AND id = ANY($2::uuid[])',
    [f.entityId, [f.roles.banco, f.roles.cxc]]
  );
  bankCode = codes.rows.find((r) => r.id === f.roles.banco)!.code;
  receivableCode = codes.rows.find((r) => r.id === f.roles.cxc)!.code;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g3-reverse-'));
});

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('G3 · the importer cannot reverse their own batch from the terminal', () => {
  it('refuses `batch reverse` to whoever ran `entry import`, writes nothing, and lets the poster reverse', async () => {
    await policy('exigir');
    const batchId = await postedBatch(ana, beto, 'reverse-own-batch');

    const own = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'wrong month', '--user', ana.email);
    expect(own.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);
    expect(own.exitCode).not.toBe(0);
    expect(await reversalOf(batchId)).toEqual({ mirroredBy: [null], audit: [] });

    // The preview refuses too: it runs the same code the real act runs.
    const preview = await cli('batch', 'reverse', batchId, '--dry-run', '--user', ana.email);
    expect(preview.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);

    // The poster is a second person already: a two-user firm can still correct.
    const second = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'wrong month', '--user', beto.email);
    expect(second.errors).toEqual([]);
    expect(second.exitCode).toBe(0);
    expect(await reversalOf(batchId)).toEqual({
      mirroredBy: [beto.id],
      audit: [{ user_id: beto.id, reason: 'wrong month', sod: null }],
    });
  });

  it('compares a batch staged before MNE-001-642, whose created_by holds the e-mail', async () => {
    await policy('exigir');
    const batchId = await postedBatch(ana, beto, 'reverse-staged-before-the-change');
    const old = await query(
      `UPDATE journal_entry_import_batches SET created_by = $3
        WHERE id = $1 AND tenant_id = $2 AND status = 'posted'`,
      [batchId, f.tenantId, ana.email]
    );
    expect(old.rowCount).toBe(1);

    const own = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'wrong month', '--user', ana.email);
    expect(own.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);
    expect(await reversalOf(batchId)).toEqual({ mirroredBy: [null], audit: [] });

    const second = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'wrong month', '--user', beto.email);
    expect(second.errors).toEqual([]);
    expect((await reversalOf(batchId)).mirroredBy).toEqual([beto.id]);
  });

  it('with the policy on `alertar` the importer reverses and the note is kept with the reason', async () => {
    await policy('alertar');
    const batchId = await postedBatch(ana, ana, 'reverse-alert-only');
    const warn = vi.spyOn(logger, 'warn');
    try {
      const own = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'duplicated file', '--user', ana.email);
      expect(own.errors).toEqual([]);
      const notes = warn.mock.calls
        .map((c): unknown => c[0])
        .filter((m): m is string => typeof m === 'string' && m.includes(batchId));
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(/^SoD: /);
    } finally {
      warn.mockRestore();
    }
    const { mirroredBy, audit } = await reversalOf(batchId);
    expect(mirroredBy).toEqual([ana.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ user_id: ana.id, reason: 'duplicated file' });
    expect(audit[0].sod).toEqual(expect.stringMatching(/^SoD: /));
  });

  it('with the policy off nobody is asked for a second pair of eyes', async () => {
    await policy('off');
    const batchId = await postedBatch(ana, ana, 'reverse-policy-off');
    const own = await cli('batch', 'reverse', batchId, '--yes', '--reason', 'duplicated file', '--user', ana.email);
    expect(own.errors).toEqual([]);
    expect(await reversalOf(batchId)).toEqual({
      mirroredBy: [ana.id],
      audit: [{ user_id: ana.id, reason: 'duplicated file', sod: null }],
    });
  });
});

/** The number of the batch's one entry. */
async function entryOf(batchId: string): Promise<{ id: string; number: string }> {
  const r = await query<{ id: string; number: string }>(
    `SELECT je.id, je.entry_number AS number
       FROM journal_entries je
       JOIN journal_entry_import_rows r ON r.id = je.source_id AND r.tenant_id = $2 AND r.batch_id = $1
      WHERE je.entity_id = $3 AND je.source_type = 'import_batch'`,
    [batchId, f.tenantId, f.entityId]
  );
  expect(r.rows).toHaveLength(1);
  return r.rows[0];
}

/** The segregation notes the audit log keeps about one entry. */
async function notesOf(entryId: string): Promise<Array<{ user_id: string; sod: string }>> {
  const r = await query<{ user_id: string; sod: string }>(
    `SELECT user_id::text AS user_id, new_values->>'sod' AS sod
       FROM audit_log
      WHERE tenant_id = $1 AND entity_type = 'journal_entries' AND entity_id = $2 AND new_values ? 'sod'`,
    [f.tenantId, entryId]
  );
  return r.rows;
}

describe.each(['reverse', 'void'] as const)('MNE-001-1186 · nor undo it with `entry %s`', (verb) => {
  it('refuses the importer naming `batch reverse`, the preview too, writes nothing, and lets the poster through', async () => {
    await policy('exigir');
    const batchId = await postedBatch(ana, beto, `entry-${verb}-own-batch`);
    const entry = await entryOf(batchId);

    const own = await cli('entry', verb, entry.number, '--yes', '--reason', 'wrong month', '--user', ana.email);
    expect(own.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);
    expect(own.errors[0].message).toContain(entry.number);
    expect(own.errors[0].message).toContain(`mnemosine batch reverse ${batchId}`);
    expect(own.exitCode).toBe(5);

    const preview = await cli('entry', verb, entry.number, '--dry-run', '--user', ana.email);
    expect(preview.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);

    // The door of the REST route is the service itself.
    const byService = verb === 'reverse'
      ? reverseJournalEntry(entry.id, ana.id, { reason: 'wrong month' })
      : voidJournalEntry(entry.id, ana.id, 'wrong month');
    await expect(byService).rejects.toMatchObject({ code: 'SOD_QUIEN_CREA_NO_POSTEA', statusCode: 422 });
    expect((await reversalOf(batchId)).mirroredBy).toEqual([null]);

    const second = await cli('entry', verb, entry.number, '--yes', '--reason', 'wrong month', '--user', beto.email);
    expect(second.errors).toEqual([]);
    expect((await reversalOf(batchId)).mirroredBy).toEqual([beto.id]);
    expect(await notesOf(entry.id)).toEqual([]);
  });

  it('recognises the importer of a batch staged before MNE-001-642 by their e-mail', async () => {
    await policy('exigir');
    const batchId = await postedBatch(ana, beto, `entry-${verb}-staged-before`);
    const old = await query(
      `UPDATE journal_entry_import_batches SET created_by = $3
        WHERE id = $1 AND tenant_id = $2 AND status = 'posted'`,
      [batchId, f.tenantId, ana.email]
    );
    expect(old.rowCount).toBe(1);
    const { number } = await entryOf(batchId);
    const own = await cli('entry', verb, number, '--yes', '--reason', 'wrong month', '--user', ana.email);
    expect(own.errors.map((e) => e.code)).toEqual(['SOD_QUIEN_CREA_NO_POSTEA']);
    expect((await reversalOf(batchId)).mirroredBy).toEqual([null]);
  });

  it('with the policy on `alertar` it goes through and the audit row of the act keeps the note, once', async () => {
    await policy('alertar');
    const batchId = await postedBatch(ana, ana, `entry-${verb}-alert-only`);
    const entry = await entryOf(batchId);
    const own = await cli('entry', verb, entry.number, '--yes', '--reason', 'duplicated file', '--user', ana.email);
    expect(own.errors).toEqual([]);
    expect((await reversalOf(batchId)).mirroredBy).toEqual([ana.id]);
    expect(await notesOf(entry.id)).toEqual([{ user_id: ana.id, sod: expect.stringMatching(/^SoD: /) as string }]);
  });

  it('with the policy off nothing changes', async () => {
    await policy('off');
    const batchId = await postedBatch(ana, ana, `entry-${verb}-policy-off`);
    const entry = await entryOf(batchId);
    const own = await cli('entry', verb, entry.number, '--yes', '--reason', 'duplicated file', '--user', ana.email);
    expect(own.errors).toEqual([]);
    expect((await reversalOf(batchId)).mirroredBy).toEqual([ana.id]);
    expect(await notesOf(entry.id)).toEqual([]);
  });

  it('a manual entry is undone by whoever wrote it, also under `exigir`', async () => {
    await policy('exigir');
    const manual = await createJournalEntry(
      f.entityId, '2026-08-15', JournalEntryType.STANDARD, `manual for ${verb}`,
      [
        { account_id: f.roles.banco, debit_amount: '1250.00', credit_amount: null, description: 'debit' },
        { account_id: f.roles.cxc, debit_amount: null, credit_amount: '1250.00', description: 'credit' },
      ],
      ana.id
    );
    await postJournalEntry(manual.id, beto.id);
    const own = await cli('entry', verb, manual.entry_number, '--yes', '--reason', 'wrong month', '--user', ana.email);
    expect(own.errors).toEqual([]);
    expect(await notesOf(manual.id)).toEqual([]);
  });
});
