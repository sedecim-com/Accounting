import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

const { ENTITY } = vi.hoisted(() => ({
  ENTITY: {
    entityId: 'ent-1', entityName: 'Synthetic Entity', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'EPR010101AB1',
  },
}));
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ENTITY),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));
vi.mock('../../src/ai/draft-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/ai/draft-service.js')>()),
  listDrafts: vi.fn(),
  getDraft: vi.fn(),
  approveDraft: vi.fn(),
  rejectDraft: vi.fn(),
  resolveReviewer: vi.fn(async () => ({ userId: 'usr-1', email: 'reviewer@example.test' })),
}));

import {
  canonicalDraftHash, getDraft, listDrafts, type DraftRow,
} from '../../src/ai/draft-service.js';
import { registerDraftCommand } from '../../src/cli/draft-command.js';
import { exitCodeFor, printable } from '../../src/cli/kernel/index.js';
import { resetOutputTargets } from '../../src/cli/kernel/output.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';

// ============================================================
// #1456 · the `draft` family: what its leaves declare, what they print and
// what they refuse before they reach the ledger. The service is mocked; the
// integration specs of each task run the same leaves against the database.
// ============================================================

const ID = '11111111-1111-4111-8111-111111111111';
const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

function draft(over: Partial<DraftRow> = {}): DraftRow {
  return {
    id: ID, entity_id: 'ent-1', status: 'pending_review',
    payload: {
      entry_date: '2026-08-20', description: 'August rent',
      lines: [{ account_code: '6100', debit: 1160 }, { account_code: '1110', credit: 1160 }],
    },
    ai_confidence: '0.92', ai_reasoning: 'As in July.', ai_model: 'synthetic-model', user_request: null,
    journal_entry_id: null, review_notes: null, reviewed_by: null, created_at: new Date('2026-08-21T01:02:03Z'),
    pre_registration_id: null, origin: null, ...over,
  };
}
const hashOf = (d: DraftRow) => canonicalDraftHash(d.payload, d.origin);

function program(shutdown: (code: number) => void = () => undefined, reportError: (e: unknown) => void = () => undefined): Command {
  resetDeclarations();
  resetOutputTargets();
  const p = new Command('mnemosine').exitOverride();
  registerDraftCommand(p, { palette: plain as never, shutdown, reportError });
  return p;
}
const leaf = (p: Command, name: string): Command =>
  p.commands.find((c) => c.name() === 'draft')!.commands.find((c) => c.name() === name)!;

let out: string[];
let err: string[];
async function run(...argv: string[]): Promise<{ code: number; out: string; err: string; error?: Error }> {
  out = []; err = [];
  let code = -1;
  let error: Error | undefined;
  const p = program((c) => { code = c; }, (e) => { error = e as Error; });
  try {
    await p.parseAsync(['node', 'mnemosine', 'draft', ...argv]);
  } catch (e) {
    error = e as Error;
    code = exitCodeFor(e);
  }
  return { code, out: out.join(''), err: err.join(''), error };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out?.push(String(s)); return true; }) as never);
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err?.push(String(s)); return true; }) as never);
});
afterEach(() => { vi.restoreAllMocks(); });

const ESC = String.fromCharCode(27);

describe('printable: third-party text on a terminal', () => {
  it('turns line breaks into a space and any other control or bidi character into a mark', () => {
    expect(printable(`a\r\nb\tc${ESC}[2Kd\u009be\u202ef`)).toBe('a b c\ufffd[2Kd\ufffde\ufffdf');
    expect(printable('Señal de «renta» 1,160.00 €')).toBe('Señal de «renta» 1,160.00 €');
  });
});

describe('draft list and draft show (MNE-001-1259)', () => {
  it('are reads, open to the agent', () => {
    const p = program();
    for (const name of ['list', 'show']) expect(riskOf(leaf(p, name))).toMatchObject({ risk: 'lectura', agent: true });
  });

  it('list pages the queue and says how many there are', async () => {
    vi.mocked(listDrafts).mockResolvedValue([1, 2, 3].map((n) => draft({ id: ID.replace(/1$/, String(n)) })));
    const r = await run('list', '--limit', '1', '--offset', '1', '--json');
    expect(listDrafts).toHaveBeenCalledWith(ENTITY, 'pending_review');
    expect(JSON.parse(r.out)).toMatchObject({ count: 1, total: 3, rows: [{ id: ID.replace(/1$/, '2'), total: '1160.00' }] });
  });

  it('no format prints a control sequence that came in the reasoning, a line or the CFDI', async () => {
    const hostile = `ok${ESC}[2K\nApproved`;
    const d = draft({
      ai_reasoning: hostile,
      payload: { entry_date: '2026-08-20', description: hostile, reference: hostile, lines: [{ account_code: '6100', debit: 1, description: hostile }] },
      origin: { pre_registration_id: 'p', cfdi_uuid: 'U', xml_hash: null, issuer_name: hostile, issuer_rfc: 'AAA010101AAA', document_type: 'bill', total: '1.00' },
    });
    vi.mocked(getDraft).mockResolvedValue(d);
    vi.mocked(listDrafts).mockResolvedValue([d]);
    for (const argv of [['show', ID], ['show', ID, '--format', 'csv'], ['list'], ['list', '--format', 'md']]) {
      const r = await run(...argv);
      expect(r.code, argv.join(' ')).toBe(0);
      expect(r.out).not.toContain(ESC);
      expect(r.out).not.toContain('\nApproved');
    }
    const row = (JSON.parse((await run('show', ID, '--json')).out) as { rows: Array<Record<string, unknown>> }).rows[0];
    expect(row.reasoning).toBe('ok\ufffd[2K Approved');
    // The hash is of the stored content, never of what was cleaned to print it.
    expect(row.hash).toBe(hashOf(d));
  });

  it('show prints the card of the review with the model and the hash, and a malformed draft does not break it', async () => {
    vi.mocked(getDraft).mockResolvedValue(draft());
    const r = await run('show', ID);
    for (const text of [ID, 'August rent', 'As in July.', 'synthetic-model', '1160.00', hashOf(draft())]) expect(r.out).toContain(text);
    vi.mocked(getDraft).mockResolvedValue(draft({ payload: { entry_date: '2026-08-20', description: 'x' } as never }));
    expect((await run('show', ID)).code).toBe(0);
  });

  it('an id that is not one asks the database nothing and answers not found', async () => {
    const r = await run('show', "1' OR '1'='1");
    expect(r.code).toBe(3);
    expect(getDraft).not.toHaveBeenCalled();
  });
});
