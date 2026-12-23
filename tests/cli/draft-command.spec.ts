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
  validateDraftPayload: vi.fn(async () => ({ errors: [] })),
}));

import {
  approveDraft, canonicalDraftHash, getDraft, listDrafts, rejectDraft, resolveReviewer, validateDraftPayload, type DraftRow,
} from '../../src/ai/draft-service.js';
import { buildCommandManifest } from '../../src/cli/command-manifest.js';
import { registerDraftCommand } from '../../src/cli/draft-command.js';
import { exitCodeFor, printable } from '../../src/cli/kernel/index.js';
import { resetOutputTargets } from '../../src/cli/kernel/output.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';
import { ConflictError } from '../../src/utils/errors.js';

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

describe('draft approve and draft reject (MNE-001-1260)', () => {
  const OTHER = ID.replace(/1$/, '2');
  const a = draft();
  const b = draft({ id: OTHER, payload: { ...draft().payload, description: 'Second' } });
  const approved = { entryId: 'e-1', entryNumber: 'JE-2026-00001' };
  const nothingDone = () => {
    expect(approveDraft).not.toHaveBeenCalled();
    expect(rejectDraft).not.toHaveBeenCalled();
  };
  beforeEach(() => {
    vi.mocked(getDraft).mockImplementation(async (_ctx, id) => [a, b].find((d) => d.id === id) ?? null);
    vi.mocked(approveDraft).mockResolvedValue(approved);
    vi.mocked(rejectDraft).mockResolvedValue(undefined);
  });

  it('are closed to the agent, in the declaration and in the manifest', () => {
    const p = program();
    expect(riskOf(leaf(p, 'approve'))).toMatchObject({ risk: 'irreversible', agentAllowed: false });
    expect(riskOf(leaf(p, 'reject'))).toMatchObject({ risk: 'escritura', agentAllowed: false });
    const manifest = buildCommandManifest(p).commands;
    for (const path of ['draft approve', 'draft reject']) expect(manifest.find((c) => c.path === path)).toMatchObject({ agent: false });
  });

  it('approves each id with its own hash, in the name of the reviewer', async () => {
    const r = await run('approve', ID, OTHER, '--hash', hashOf(a), '--hash', hashOf(b).toUpperCase(), '--yes', '--user', 'reviewer@example.test', '--json');
    expect(r.code, r.err).toBe(0);
    expect(resolveReviewer).toHaveBeenCalledWith('ten-1', 'reviewer@example.test');
    expect(vi.mocked(approveDraft).mock.calls.map((c) => [c[1], c[2].userId, c[4], c[5], c[6]])).toEqual([
      [ID, 'usr-1', hashOf(a), undefined, undefined], [OTHER, 'usr-1', hashOf(b), undefined, undefined],
    ]);
  });

  it.each([
    ['no id', ['approve', '--yes']],
    ['no hash', ['approve', ID, '--yes']],
    ['a hash that is not one', ['approve', ID, '--hash', 'abc', '--yes']],
    ['fewer hashes than ids', ['approve', ID, OTHER, '--hash', hashOf(a), '--yes']],
    ['no --yes', ['approve', ID, '--hash', hashOf(a)]],
    ['--query with --yes', ['approve', '--query', 'amount>=1', '--yes']],
    ['--query with ids', ['approve', ID, '--query', 'amount>=1']],
    ['a query with a field it does not know', ['approve', '--query', 'vendor=RENTAS SA account=6100']],
    ['a query that is not one', ['approve', '--query', 'everything']],
    ['a confidence that is not a number', ['approve', '--query', 'confidence>=high']],
    ['reject without a reason', ['reject', ID]],
    ['reject with a blank reason', ['reject', ID, '--reason', '  ']],
  ])('%s is a usage error, and nothing is approved or rejected', async (_name, argv) => {
    expect((await run(...argv)).code).toBe(2);
    nothingDone();
  });

  it('checks every draft before it posts the first: a changed one stops them all', async () => {
    const r = await run('approve', ID, OTHER, '--hash', hashOf(a), '--hash', hashOf(a), '--yes');
    expect(r.code).toBe(6);
    vi.mocked(validateDraftPayload).mockResolvedValueOnce({ errors: ['Account 9999 does not exist'] } as never);
    const invalid = await run('approve', ID, '--hash', hashOf(a), '--yes');
    expect(invalid.code).toBe(4);
    expect(invalid.error?.message).toContain('Account 9999');
    nothingDone();
  });

  it('a failure halfway prints what did post and says where it stopped', async () => {
    vi.mocked(approveDraft).mockResolvedValueOnce(approved).mockRejectedValueOnce(new ConflictError('taken'));
    const r = await run('approve', ID, OTHER, '--hash', hashOf(a), '--hash', hashOf(b), '--yes', '--json');
    expect(r.code).toBe(6);
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual([{ id: ID, entry_number: 'JE-2026-00001', entry_id: 'e-1', total: '1160.00' }]);
    expect(r.err).toContain('1 of 2');
  });

  it('--query lists by the issuer, the confidence and the amount, and leaves the engines to the menu', async () => {
    const origin = { pre_registration_id: 'p', cfdi_uuid: 'U', xml_hash: 'h', issuer_name: 'Rentás SA de CV', issuer_rfc: 'REN010101AA1' };
    const rent = draft({ origin });
    vi.mocked(listDrafts).mockResolvedValue([
      rent, draft({ id: OTHER, origin, ai_confidence: '0.50' }), draft({ id: ID.replace(/1$/, '3') }),
      draft({ id: ID.replace(/1$/, '4'), origin, ai_model: 'mnemosine/payroll' }),
    ]);
    for (const q of ['vendor=RENTAS SA confidence>=0.9', 'vendor=ren010101aa1 confidence>=0.92 amount<=1160']) {
      const r = await run('approve', '--query', q, '--dry-run', '--json');
      expect(r.code, r.err).toBe(0);
      expect((JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows.map((x) => [x.id, x.hash])).toEqual([[ID, hashOf(rent)]]);
      expect(r.err).toContain('1 draft for 1,160.00 in all');
      expect(r.err).toContain('1 more matches');
    }
    nothingDone();
  });

  it('reject checks every id, keeps the reason as it was given and posts nothing', async () => {
    expect((await run('reject', ID, OTHER, '--reason', ' Wrong account ')).code).toBe(0);
    expect(vi.mocked(rejectDraft).mock.calls.map((c) => [c[1], c[3]])).toEqual([[ID, 'Wrong account'], [OTHER, 'Wrong account']]);
    vi.mocked(rejectDraft).mockClear();
    expect((await run('reject', ID, ID.replace(/1$/, '9'), '--reason', 'x')).code).toBe(3);
    expect((await run('reject', ID, '--dry-run')).code).toBe(0);
    nothingDone();
  });
});
