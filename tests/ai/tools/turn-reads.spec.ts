import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../../src/ai/draft-service.js', async (original) => ({
  ...(await original<typeof import('../../../src/ai/draft-service.js')>()),
  createDraft: vi.fn(),
}));

import type { AgentContext } from '../../../src/ai/context.js';
import { createDraft } from '../../../src/ai/draft-service.js';
import { buildTools, MAX_TOOL_RESULT_CHARS } from '../../../src/ai/tools/index.js';
import { TurnReads, type Consulted, type ToolDeps } from '../../../src/ai/tools/observer.js';
import type { CompactPanel, PolicyDetail } from '../../../src/ai/tools/policy-tools.js';
import { query } from '../../../src/database/connection.js';
import { POLICY_CATALOG } from '../../../src/services/policy/pending-catalog.js';

// ============================================================
// MNE-001-1263 · the record of a turn holds what the tools RETURNED: not what
// was asked for, nor what a result left out or lost to the cap. The two whole
// sessions, against a database: tests/integration/mne-001-1263-draft-consulted.
// ============================================================

const mockQuery = query as unknown as Mock;
const mockCreate = createDraft as unknown as Mock;
const CTX: AgentContext = {
  entityId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', entityName: 'Acme MX', tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AME010101AAA',
};
const NOTHING: Consulted = { precedents: [], policy_keys: [], policy_keys_listed: [] };

let readsRef: { current: TurnReads };
beforeEach(() => {
  mockQuery.mockReset();
  mockCreate.mockReset().mockResolvedValue({ id: 'd-1', totalDebits: '1.00', totalCredits: '1.00' });
  readsRef = { current: new TurnReads() };
});

/** Runs a tool as the session ships it, with the cap on its result. */
async function run(name: string, input: unknown, deps: Partial<ToolDeps> = {}): Promise<string> {
  const tool = buildTools(CTX, { model: 'm', readsRef, ...deps }).find((t) => t.name === name)! as unknown as { run: (i: unknown) => Promise<string> };
  return tool.run(input);
}
const precedent = (id: string, answer = '6100') => ({
  id, question: `Q-${id}`, answer, context: null, topic: `T-${id}`, answered_by: 'ana@example.test', answered_at: new Date('2026-08-01'),
});
const policy = (key: string, over: Record<string, unknown> = {}) => ({
  key, category: 'contable', question: 'q', impact: null, options: [], default_value: '1', default_rationale: null,
  status: 'pending', resolved_value: null, resolution_notes: null, entity_id: null, asked_jurisdiction: 'MX', ...over,
});
const panelRows = (rows: unknown[]) => mockQuery.mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: [] });
const DRAFT = { entry_date: '2026-08-01', description: 'Rent', confidence: 0.9, reasoning: 'x', lines: [{ account_code: '1', debit: 1 }, { account_code: '2', credit: 1 }] };

describe('search_precedents', () => {
  it('records the id of each precedent, which its answer does not carry', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [precedent('p-1'), precedent('p-2')] });
    expect(await run('search_precedents', { search: 'rent' })).not.toContain('"id"');
    expect(readsRef.current.consulted()).toEqual({ ...NOTHING, precedents: ['p-1', 'p-2'] });
  });

  it.each([[400], [3000], [9000], [40000]])('leaves out the ones the cap cut, with answers of %i characters', async (size) => {
    // Each answer names its own rule, so the conflict note and its list are there too.
    const rows = Array.from({ length: 20 }, (_, i) => ({ ...precedent(`p-${i}`, `<<<${i}`.padEnd(size, 'x')) }));
    mockQuery.mockResolvedValueOnce({ rows });
    const out = await run('search_precedents', { search: 'rent' });
    const reached = rows.filter((r) => out.includes(`"question":"${r.question}"`)).map((r) => r.id);
    expect(readsRef.current.consulted().precedents).toEqual(reached);
    expect(reached.length > 0).toBe(true);
    expect(reached.length < 20).toBe(size > 400);
    expect(out.length > MAX_TOOL_RESULT_CHARS).toBe(size > 400);
  });
});

describe('ask_user', () => {
  it('records the precedent born from an answer given in the chat, and not a question left pending', async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    const { precedent_id: id } = JSON.parse(await run('ask_user', { question: 'Which?' }, { askUser: () => Promise.resolve('6100') })) as { precedent_id: string };
    expect(readsRef.current.consulted().precedents).toEqual([id]);
    readsRef.current = new TurnReads();
    await run('ask_user', { question: 'Which?' });
    expect(readsRef.current.consulted()).toEqual(NOTHING);
  });
});

describe('get_accounting_policies', () => {
  it('records the keys it returned: not an unknown one, nor one left out for lack of room', async () => {
    panelRows(POLICY_CATALOG.map((p) => policy(p.key, { status: 'resolved', resolved_value: 'x', resolution_notes: 'n'.repeat(1900) })));
    const detail = JSON.parse(await run('get_accounting_policies', { keys: [...POLICY_CATALOG.map((p) => p.key), 'no_such_key'] })) as PolicyDetail;
    expect(detail.not_included!.length).toBeGreaterThan(0);
    expect(detail.unknown_keys).toEqual(['no_such_key']);
    expect(readsRef.current.consulted()).toEqual({ ...NOTHING, policy_keys: detail.policies.map((p) => p.key) });
  });

  it('the compact list records only the rows that carry a value, and a key read in full is named once', async () => {
    panelRows(Array.from({ length: 500 }, (_, i) => policy(`synthetic_policy_key_number_${i}`)));
    const list = JSON.parse(await run('get_accounting_policies', {})) as CompactPanel;
    expect(list.not_listed!.length).toBeGreaterThan(0);
    expect(readsRef.current.consulted()).toEqual({ ...NOTHING, policy_keys_listed: list.policies.map((p) => p.key) });
    panelRows([policy('synthetic_policy_key_number_0')]);
    await run('get_accounting_policies', { keys: ['synthetic_policy_key_number_0'] });
    const after = readsRef.current.consulted();
    expect(after.policy_keys).toEqual(['synthetic_policy_key_number_0']);
    expect(after.policy_keys_listed).toEqual(list.policies.slice(1).map((p) => p.key));
  });
});

describe('the turn a read belongs to', () => {
  it('is the one it was asked in: an answer that arrives late does not enter the next', async () => {
    let answer!: (r: unknown) => void;
    mockQuery.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const cancelled = readsRef.current;
    const late = run('search_precedents', { search: 'rent' });
    readsRef.current = new TurnReads();
    answer({ rows: [precedent('p-late')] });
    await late;
    await run('draft_journal_entry', DRAFT);
    expect(mockCreate.mock.calls[0][1]).toMatchObject({ consulted: NOTHING });
    expect(cancelled.consulted().precedents).toEqual(['p-late']);
  });

  it('a harness that keeps no record makes a draft without one, never one that says «nothing»', async () => {
    await run('draft_journal_entry', DRAFT, { readsRef: undefined });
    expect((mockCreate.mock.calls[0][1] as { consulted?: Consulted }).consulted).toBeUndefined();
  });
});
