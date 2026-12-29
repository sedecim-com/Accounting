import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ============================================================
// MNE-001-952 (#1079) · `entry reverse` AND `entry void` REFUSE A DOCUMENT'S
// ENTRY AND NAME THE DOCUMENT'S COMMAND.
//
// NIF B-1 (cited in migration 041): the reversal of a document's entry is the
// document's. The real leaves over doubles: the entry of an invoice, a bill,
// a receipt or a payment is refused by key with the blocked exit (5) before
// the rehearsal, the question or the service; a manual entry, a bank fee's or
// a credit note's is reversed as today. The sources are the AR engine's
// (ENGINE_SOURCE_TYPES) and the AP subledger's (ORIGENES_CXP).
// ============================================================

const CTX = { tenantId: 'T1', entityId: 'E1', entityName: 'Entidad Sintetica SA', country: 'MX', currency: 'MXN' };

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  currentTenant: () => 'T1',
}));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: vi.fn(async () => ({ userId: 'U1', email: 'contador@example.test' })),
}));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })),
  requireExplicitEntity: vi.fn(async () => CTX),
}));
vi.mock('../../src/services/policy/today.js', () => ({ todayFor: vi.fn(async () => '2026-08-01') }));
vi.mock('../../src/services/accounting/journal-entry-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getJournalEntryDetail: vi.fn(async () => ({ entry_number: 'JE-0042', lines: [] })),
  resolveJournalEntry: vi.fn(),
}));
vi.mock('../../src/services/accounting/posting.js', () => ({
  postJournalEntry: vi.fn(),
  reverseJournalEntry: vi.fn(async () => ({ entry_number: 'JE-0043' })),
  voidJournalEntry: vi.fn(async () => ({ entry_number: 'JE-0042', status: 'posted' })),
}));
vi.mock('../../src/services/idempotency/idempotency-store.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  conLlave: vi.fn(async (_c: unknown, _k: unknown, fn: () => Promise<unknown>) => ({ repetido: false, resultado: await fn() })),
}));

import { query } from '../../src/database/connection.js';
import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { getJournalEntryDetail, resolveJournalEntry } from '../../src/services/accounting/journal-entry-service.js';
import { reverseJournalEntry, voidJournalEntry } from '../../src/services/accounting/posting.js';
import { DOCUMENT_ENTRY_COMMANDS, documentCommandOf } from '../../src/services/accounting/document-entry-door.js';
import { ENGINE_SOURCE_TYPES } from '../../src/services/ar/ar-controls.js';
import { ORIGENES_CXP } from '../../src/services/ap/ap-controls.js';

type Localized = Error & { localized?: (l?: 'es' | 'en') => string; key?: string; params?: Record<string, unknown> };
const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

let out = '';
let tty: boolean | undefined;
beforeEach(() => {
  out = '';
  tty = process.stdin.isTTY;
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
  (process.stdin as { isTTY?: boolean }).isTTY = tty;
});

/** The leaf over a posted entry of `source`; what it printed, its exit and its error. */
async function run(argv: string[], source: string | null, lang: 'en' | 'es' = 'en') {
  vi.clearAllMocks();
  (process.stdin as { isTTY?: boolean }).isTTY = false;
  vi.mocked(resolveJournalEntry).mockResolvedValue({
    id: 'J42', entry_number: 'JE-0042', status: 'posted', posted_date: '2026-07-31', source_type: source,
    total_debits: '11600.00', total_credits: '11600.00', reversed_by_entry_id: null,
  } as never);
  if (lang === 'es') setLanguage('es');
  out = '';
  resetDeclarations();
  const state: { code?: number; error?: Localized } = {};
  const cli = new Command('mnemosine').exitOverride();
  registerEntryCommand(cli, {
    palette,
    home: '/tmp/mnemosine-tests-no-home',
    shutdown: (code: number) => { state.code = code; },
    reportError: (e: unknown) => { state.error = e as Localized; },
  });
  await cli.parseAsync(['node', 'mnemosine', ...argv, '-e', 'E1']);
  return { code: state.code, error: state.error, shown: state.error?.localized?.() ?? '', out };
}

const REASON = ['--reason', 'Wrong document'];
const DOCUMENTS: Array<[string, string]> = [
  ['invoice', 'invoice void'],
  ['bill', 'bill void'],
  ['customer_payment', 'receipt reverse'],
  ['vendor_payment', 'payment reverse'],
  // MNE-001-1220: a note was reversed as a manual entry until it had a void of its own.
  ['credit_note', 'credit-note void'],
  ['credit_note_cost', 'credit-note void'],
];

describe('MNE-001-952 · entry reverse and entry void refuse a document\'s entry', () => {
  describe.each([
    ['reverse', ['--yes']],
    ['void', ['--yes']],
    ['reverse', ['--dry-run']],
    ['void', ['--dry-run']],
  ] as const)('entry %s %s', (verb, mode) => {
    it.each(DOCUMENTS)('the entry of a %s is refused, exit 5, naming `%s`; the service is never called', async (source, command) => {
      const seen = await run(['entry', verb, 'JE-0042', ...REASON, ...mode], source);
      expect(seen.code).toBe(5);
      expect(seen.error).toMatchObject({
        key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR',
        params: { entry: 'JE-0042', source, command },
      });
      expect(seen.shown).toBe(
        `Entry JE-0042 belongs to a document (${source}): reversing or voiding it alone would move the ledger back while ` +
          'the document stays as it was, still counted by the DIOT and the IVA paper. Correct it through the document with ' +
          `mnemosine ${command}, which reverses this entry with it. Nothing was written.`
      );
      expect(reverseJournalEntry).not.toHaveBeenCalled();
      expect(voidJournalEntry).not.toHaveBeenCalled();
      expect(getJournalEntryDetail).not.toHaveBeenCalled();
      expect(out).toBe('');
    });
  });

  it.each([
    ['reverse', '--yes'], ['void', '--yes'], ['reverse', '--dry-run'], ['void', '--dry-run'],
  ])("MNE-001-1047 · entry %s %s of the entry that moved a stamped invoice's VAT is refused, exit 5, naming `invoice void`", async (verb, mode) => {
    vi.mocked(query).mockImplementation(async (sql: string) =>
      ({ rows: /journal_entries reclass/.test(sql) ? [{}] : [], rowCount: 0 }) as never);
    try {
      const seen = await run(['entry', verb, 'JE-0042', ...REASON, mode], 'iva_reclass');
      expect(seen.code).toBe(5);
      expect(seen.error).toMatchObject({
        key: 'error.DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR', params: { entry: 'JE-0042', source: 'iva_reclass', command: 'invoice void' },
      });
      expect(reverseJournalEntry).not.toHaveBeenCalled();
      expect(voidJournalEntry).not.toHaveBeenCalled();
      expect(out).toBe('');
    } finally {
      vi.mocked(query).mockImplementation(async () => ({ rows: [], rowCount: 0 }) as never);
    }
  });

  it('the refusal reads in Spanish under es-MX', async () => {
    const seen = await run(['entry', 'reverse', 'JE-0042', ...REASON, '--yes'], 'bill', 'es');
    expect(seen.shown).toBe(
      'La póliza JE-0042 es de un documento (bill): reversarla o anularla sola regresaría el mayor con el documento ' +
        'intacto, y la DIOT y el papel del IVA lo seguirían contando. Corrígela desde el documento con mnemosine bill void, ' +
        'que reversa esta póliza junto con él. No se escribió nada.'
    );
  });

  // The reclass of a purchase is an `iva_reclass` too, and no invoice's.
  it.each([null, 'bank_fee', 'depreciation', 'iva_reclass'])('an entry of source %s is reversed and voided as today', async (source) => {
    const reversed = await run(['entry', 'reverse', 'JE-0042', ...REASON, '--yes'], source);
    expect(reversed.code ?? 0).toBe(0);
    expect(reverseJournalEntry).toHaveBeenCalledTimes(1);
    expect(out).toContain('JE-0043 posted as the reversal of JE-0042');
    const voided = await run(['entry', 'void', 'JE-0042', ...REASON, '--yes'], source);
    expect(voided.code ?? 0).toBe(0);
    expect(voidJournalEntry).toHaveBeenCalledTimes(1);
  });
});

describe('MNE-001-952 · the map names a command for every document source', () => {
  it("covers the AR engine's sources, every AP subledger source and the two entries of cost of sales, and no other", () => {
    // MNE-001-1208: a sale's cost and a return's post to inventory, not to receivables, so neither list has them.
    const expected = [...ENGINE_SOURCE_TYPES, ...ORIGENES_CXP, 'invoice_cost', 'credit_note_cost'];
    expect(new Set(Object.keys(DOCUMENT_ENTRY_COMMANDS))).toEqual(new Set(expected));
  });

  it('names a leaf of the published command manifest for each, and none for a manual entry or an unknown source', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'docs', 'command-manifest.json'), 'utf8')) as {
      commands: Array<{ path: string }>;
    };
    const leaves = new Set(manifest.commands.map((c) => c.path));
    for (const command of Object.values(DOCUMENT_ENTRY_COMMANDS)) expect(leaves.has(command), command).toBe(true);
    expect(documentCommandOf(null)).toBeNull();
    expect(documentCommandOf(undefined)).toBeNull();
    expect(documentCommandOf('bank_fee')).toBeNull();
    expect(documentCommandOf('toString')).toBeNull();
  });
});
