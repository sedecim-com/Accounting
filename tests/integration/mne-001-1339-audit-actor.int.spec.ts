import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import type OpenAI from 'openai';
import { query, withTransaction, closeDatabase } from '../../src/database/connection.js';
import { bootstrapTenant, type AgentContext } from '../../src/ai/context.js';
import {
  approveDraft, autoApproveDraftByPolicy, canonicalDraftHash, createDraft, getDraft, type Reviewer,
} from '../../src/ai/draft-service.js';
import { ingestCfdiFiles, type DraftCapture } from '../../src/ai/ingest-service.js';
import { OpenAiCompatSession } from '../../src/ai/providers/openai-compat.js';
import { registerAuditCommand } from '../../src/cli/audit-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { registrarAuditoria } from '../../src/services/audit/audit-log.js';
import { ensureSystemUser } from '../../src/services/entity/entity-service.js';
import { auditLogMiddleware } from '../../src/api/rest/middleware/audit.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1339 (#1517) · THE TRAIL SAYS WHAT KIND OF ACTOR DID IT
//
// One entry per path (a policy, the threshold, a person in review), one row of
// the system and one of the API, and the reading of all of them with
// `audit list`. The rows are read from the table, not from the service.
// ============================================================

interface ActorRow { action: string; user_id: string; actor_type: string | null; actor_label: string | null }

let f: Fixture;
let ctx: AgentContext;
let reviewer: Reviewer;
let dir: string;
const entryOf = { policy: '', threshold: '', person: '' };
const old = randomUUID();
let policyId: string;

const rowsOf = async (objectId: string): Promise<ActorRow[]> =>
  (await query<ActorRow>(
    `SELECT action, user_id, actor_type, actor_label FROM audit_log
      WHERE tenant_id = $1 AND entity_id = $2 ORDER BY timestamp, id`,
    [f.tenantId, objectId]
  )).rows;

const day = () => {
  const d = fechaEnPeriodo();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function draft(amount: number): Promise<string> {
  const { id } = await createDraft(ctx, {
    payload: {
      entry_date: day(), description: 'office supplies',
      lines: [{ account_code: '6100', debit: amount }, { account_code: '1110', credit: amount }],
    },
    confidence: 0.7, reasoning: 'test', model: 'claude-test',
  });
  return id;
}

/** One received CFDI of a known vendor, drafted by a fake model and posted by the threshold. */
async function postByThreshold(): Promise<string> {
  const xml = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8')
    .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', randomUUID().toUpperCase());
  const file = path.join(dir, 'received.xml');
  fs.writeFileSync(file, xml);
  const capture: DraftCapture = { drafts: [] };
  const call = {
    id: 'call_0', type: 'function',
    function: {
      name: 'draft_journal_entry',
      arguments: JSON.stringify({
        entry_date: '2026-08-20', description: 'Servicios Integrales B2001', reference: 'B2001',
        confidence: 0.97, reasoning: 'Consulting expense on credit',
        lines: [
          { account_code: '6100', debit: 8000, description: 'Consultoria agosto' },
          { account_code: '1135', debit: 1280 },
          { account_code: '2110', credit: 9280 },
        ],
      }),
    },
  };
  const create = vi.fn()
    .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] })
    .mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'Draft created.' }, finish_reason: 'stop' }] });
  const session = new OpenAiCompatSession(
    { chat: { completions: { create } } } as unknown as OpenAI,
    { name: 'fake', type: 'openai-compatible', model: 'fake-model', base_url: 'http://localhost.invalid/v1', stream: false, apiKey: 'sk-test' },
    ctx, 'system',
    { onDraftCreated: (d) => capture.drafts.push(d), draftOrigin: () => capture.origin },
    { grounding: { enabled: false }, cwd: dir }
  );
  const report = await ingestCfdiFiles({
    ctx, reviewer, files: [file], session, capture,
    thresholds: { autoPost: true, minConfidence: 0.95, maxAmount: 10000 },
  });
  expect(report.results[0].status, report.results[0].detail).toBe('auto_post');
  return (await query<{ id: string }>(
    'SELECT journal_entry_id AS id FROM ai_drafts WHERE id = $1', [capture.drafts[0].draftId]
  )).rows[0].id;
}

const same = (x: string): string => x;
async function audit(argv: string[]): Promise<{ code?: number; out: string; err: string }> {
  const r: { code?: number; out: string; err: string } = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((x: string | Uint8Array) => { r.out += String(x); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((x: string | Uint8Array) => { r.err += String(x); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    bootstrapTenant(f.tenantId);
    const program = new Command('mnemosine').exitOverride();
    registerAuditCommand(program, {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same } as never,
      shutdown: (code: number) => { r.code ??= code; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
      home: '/tmp/mne-001-1339-no-home',
    });
    await program.parseAsync(['node', 'mnemosine', 'audit', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } catch (e) {
    r.err += `${(e as Error).message}\n`;
    r.code ??= 1;
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const listed = async (argv: string[]): Promise<Array<Record<string, unknown>>> => {
  const r = await audit(['list', '--json', '--limit', '500', ...argv]);
  expect(r.code, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1339');
  ctx = {
    entityId: f.entityId, entityName: 'MNE-001-1339', tenantId: f.tenantId,
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  reviewer = { userId: f.userId, email };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1339-'));
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1339', 'Servicios Integrales SA', 'SIN060101AB1', 'rfc', 'MXN', $3)`,
    [randomUUID(), f.entityId, f.userId]
  );
  // A row of before the migration: it names nobody's kind.
  await query(
    `INSERT INTO audit_log (user_id, tenant_id, legal_entity_id, action, entity_type, entity_id)
     VALUES ($1, $2, $3, 'update', 'customers', $4)`,
    [f.userId, f.tenantId, f.entityId, old]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  fs.rmSync(dir, { recursive: true, force: true });
  await closeDatabase();
});

describe('each path says what kind of actor posted the entry', () => {
  it('by a policy: the policy, and the person who granted it is kept', async () => {
    policyId = randomUUID();
    await query(
      `INSERT INTO ai_approval_policies (id, tenant_id, entity_id, scope, pattern, mode, created_by)
       VALUES ($1, $2, $3, 'draft', '{"kind":"journal_entry","max_amount":"1000"}'::jsonb, 'always', $4)`,
      [policyId, f.tenantId, f.entityId, reviewer.email]
    );
    const posted = await autoApproveDraftByPolicy(ctx, await draft(500), { configuredMaxAmount: 10000 });
    entryOf.policy = posted.entryId;
    const rows = await rowsOf(posted.entryId);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['create', 'post']));
    for (const r of rows) {
      expect(r).toMatchObject({ actor_type: 'policy', actor_label: policyId, user_id: f.userId });
    }
  });

  it('by the threshold: its cap and its confidence', async () => {
    entryOf.threshold = await postByThreshold();
    const rows = await rowsOf(entryOf.threshold);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['create', 'post']));
    for (const r of rows) {
      expect(r.actor_type).toBe('threshold');
      expect(r.actor_label).toMatch(/cap 10000 MXN/);
      expect(r.actor_label).toMatch(/minimum confidence 0\.95/);
      expect(r.actor_label).toMatch(/confidence of the draft 0\.97/);
    }
  });

  it('approved in review: the person', async () => {
    const id = await draft(700);
    const shown = (await getDraft(ctx, id))!;
    const posted = await approveDraft(ctx, id, reviewer, undefined, canonicalDraftHash(shown.payload, shown.origin));
    entryOf.person = posted.entryId;
    const rows = await rowsOf(posted.entryId);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) expect(r).toMatchObject({ actor_type: 'person', actor_label: null, user_id: f.userId });
  });

  it('a task of the system: system', async () => {
    const object = randomUUID();
    await withTransaction(async (client) => {
      await registrarAuditoria(client, {
        tenantId: f.tenantId, legalEntityId: f.entityId, userId: await ensureSystemUser(client, f.tenantId),
        action: 'create', entityType: 'fiscal_period', entityId: object,
      });
    });
    expect(await rowsOf(object)).toMatchObject([{ actor_type: 'system', actor_label: null }]);
  });

  it('a request of the API: the person of its session, with the address and the request kept', async () => {
    const object = randomUUID();
    const res = { statusCode: 200, json: (b: unknown) => b, send: (b: unknown) => b };
    auditLogMiddleware(
      {
        method: 'PATCH', path: `/v1/customers/${object}`, originalUrl: `/v1/customers/${object}`, body: { name: 'x' },
        headers: {}, ip: '127.0.0.1', get: () => 'a-test-agent', user: { user_id: f.userId, tenant_id: f.tenantId },
      } as never,
      res as never, () => undefined
    );
    res.json({ id: object });
    await vi.waitFor(async () => expect(await rowsOf(object)).toHaveLength(1), { timeout: 10_000 });
    expect(await rowsOf(object)).toMatchObject([{ actor_type: 'person', user_id: f.userId }]);
    const kept = await query<{ user_agent: string; request_id: string | null; ip: string }>(
      'SELECT user_agent, request_id, host(ip_address) AS ip FROM audit_log WHERE entity_id = $1', [object]
    );
    expect(kept.rows[0]).toMatchObject({ user_agent: 'a-test-agent', ip: '127.0.0.1' });
    expect(kept.rows[0].request_id).not.toBeNull();
  });

  it('the actor of a policy does not reach what comes after it', async () => {
    const object = randomUUID();
    await withTransaction((client) => registrarAuditoria(client, {
      tenantId: f.tenantId, legalEntityId: f.entityId, userId: f.userId,
      action: 'update', entityType: 'customers', entityId: object,
    }));
    expect(await rowsOf(object)).toMatchObject([{ actor_type: 'person' }]);
  });
});

describe('the table holds the vocabulary', () => {
  const insert = (type: string | null, label: string | null) => query(
    `INSERT INTO audit_log (user_id, tenant_id, action, entity_type, entity_id, actor_type, actor_label)
     VALUES ($1, $2, 'update', 'customers', $3, $4, $5)`,
    [f.userId, f.tenantId, randomUUID(), type, label]
  );

  it('refuses a kind it does not know, and a policy or a threshold with no name', async () => {
    await expect(insert('robot', 'x')).rejects.toThrow(/audit_log_actor_type_check/);
    await expect(insert('policy', null)).rejects.toThrow(/ck_audit_log_actor_label/);
    await expect(insert('threshold', null)).rejects.toThrow(/ck_audit_log_actor_label/);
    await expect(insert(null, 'a label with no kind')).rejects.toThrow(/ck_audit_log_actor_label/);
  });
});

describe('audit list answers who did it', () => {
  it('--actor agent: what the policy and the threshold did, and nothing else', async () => {
    const rows = await listed(['--actor', 'agent']);
    expect(new Set(rows.map((r) => r.actor_type))).toEqual(new Set(['policy', 'threshold']));
    const objects = new Set(rows.map((r) => r.object_id));
    expect(objects).toContain(entryOf.policy);
    expect(objects).toContain(entryOf.threshold);
    expect(objects).not.toContain(entryOf.person);
  });

  it('--actor human: what a person did; the row of before is not claimed for anybody', async () => {
    const rows = await listed(['--actor', 'human']);
    expect(new Set(rows.map((r) => r.actor_type))).toEqual(new Set(['person']));
    expect(rows.map((r) => r.object_id)).toContain(entryOf.person);
    expect(rows.map((r) => r.object_id)).not.toContain(old);
    const said = await audit(['list', '--actor', 'human']);
    expect(said.err).toMatch(/1 row .*not known/);
  });

  it('--actor system: the tasks of the system', async () => {
    expect(new Set((await listed(['--actor', 'system'])).map((r) => r.actor_type))).toEqual(new Set(['system']));
  });

  it('the row of before is stored as unknown, and shown as such', async () => {
    expect(await rowsOf(old)).toMatchObject([{ actor_type: null, actor_label: null }]);
    const all = await audit(['list', '--entity-type', 'customers', '--fields', 'object_id,actor_type']);
    expect(all.out).toMatch(new RegExp(`${old}.*not known`));
    const id = (await query<{ id: string }>('SELECT id FROM audit_log WHERE entity_id = $1', [old])).rows[0].id;
    expect((await audit(['show', id])).out).toMatch(/not known/);
  });

  it('audit show names the policy next to the person who granted it', async () => {
    const id = (await query<{ id: string }>(
      `SELECT id FROM audit_log WHERE entity_id = $1 AND action = 'post'`, [entryOf.policy]
    )).rows[0].id;
    const shown = await audit(['show', id]);
    expect(shown.out).toContain(reviewer.email);
    expect(shown.out).toContain(`policy ${policyId}`);
  });
});
