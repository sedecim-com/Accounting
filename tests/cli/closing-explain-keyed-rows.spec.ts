import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerClosingCommand } from '../../src/cli/closing-command.js';
import { explainCloseCheck } from '../../src/services/accounting/close-explain.js';
import { runLedgerChecks } from '../../src/services/accounting/ledger-checks.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import type { ClosablePeriod } from '../../src/ai/close-service.js';

// ============================================================
// MNE-001-782 (#150). The rows of `closing explain ledger-integrity` that come
// from a keyed finding (MNE-001-662's `year-sweep`) carry that key and its
// params, and the leaf paints them at the edge in the reader's language, as
// `ledger check` does. A row without a key comes out as it did. The real
// `explainCloseCheck` runs; only the database and the ledger checks are
// replaced, so the row is the one the service builds.
// ============================================================

vi.mock('../../src/database/connection.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  // The only query the ledger-integrity path runs is the ownership of the period.
  query: vi.fn(async () => ({ rows: [{ ok: 1 }], rowCount: 1 })),
}));
vi.mock('../../src/services/accounting/ledger-checks.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  runLedgerChecks: vi.fn(),
}));
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
}));
const PERIOD: ClosablePeriod = {
  id: 'P-2026-01', period_name: 'January 2026', period_number: 1,
  start_date: '2026-01-01', end_date: '2026-01-31',
  status: 'open', year_number: 2026, overdue: false,
};
vi.mock('../../src/ai/close-service.js', () => ({
  listClosablePeriods: () => Promise.resolve([PERIOD]),
  nextPeriodToClose: () => Promise.resolve(PERIOD),
  getCloseReadiness: () => Promise.reject(new Error('not used')),
}));

const PARAMS = {
  period: 'December 2025', posted: '2026-01-15', sealed: 'Year-end adjustments 2025',
  sealed_at: '2026-01-10', accounts: '4100',
};
const EN =
  'posted to December 2025 on 2026-01-15, after Year-end adjustments 2025 swept the fiscal year on 2026-01-10: ' +
  '4100 no longer agree with that sweep. Close Year-end adjustments 2025 again (period reopen, then close twice), ' +
  'or reverse the entry';
const ES =
  'posteada en December 2025 el 2026-01-15, después de que Year-end adjustments 2025 barrió el ejercicio el ' +
  '2026-01-10: 4100 ya no cuadran con ese barrido. Cierra Year-end adjustments 2025 otra vez (period reopen y ' +
  'después close dos veces), o reversa la póliza';
/** A finding with no key: its text is whatever the service wrote, in any language. */
const UNKEYED = 'posteada el 2026-01-20 sin fila \'post\' en audit_log — un hecho sin autor';

vi.mocked(runLedgerChecks).mockResolvedValue([
  {
    check: 'year-sweep', severity: 'blocking', referencia: 'JE-2026-000009', detalle: EN,
    detail_key: 'ledger.check.year_sweep.found', detail_params: PARAMS,
  },
  { check: 'audit-trail', severity: 'blocking', referencia: 'JE-2026-000011', detalle: UNKEYED },
  { check: 'continuity', severity: 'warning', referencia: '2026', detalle: 'not blocking, not listed' },
]);

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

async function runExplain(argv: string[]) {
  const out: string[] = [];
  const errs: unknown[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => (out.push(String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine').exitOverride();
    registerClosingCommand(p, { palette: plain, shutdown: () => undefined, reportError: (e) => { errs.push(e); } });
    await p.parseAsync(['node', 'mnemosine', 'closing', 'explain', 'ledger-integrity', ...argv]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  expect(errs).toEqual([]);
  return out.join('');
}

const jsonRows = async () =>
  (JSON.parse(await runExplain(['--json'])) as { rows: Array<Record<string, unknown>> }).rows;

afterEach(() => resetLanguage());

describe('closing explain ledger-integrity: a keyed finding keeps its key (MNE-001-782)', () => {
  it('the service row carries detail_key and detail_params; a row without a key is today\'s three fields', async () => {
    const explained = await explainCloseCheck('E1', 'P-2026-01', 'ledger-integrity');
    expect(explained.renglones).toEqual([
      {
        check: 'year-sweep', referencia: 'JE-2026-000009', detalle: EN,
        detail_key: 'ledger.check.year_sweep.found', detail_params: PARAMS,
      },
      { check: 'audit-trail', referencia: 'JE-2026-000011', detalle: UNKEYED },
    ]);
  });

  it('under en-US the table prints the English byte for byte, and --json carries text, key and params', async () => {
    setLanguage('en');
    const table = await runExplain([]);
    expect(table).toContain(EN);
    expect(table).toContain(UNKEYED);
    expect(table, 'the table shows the text, not the key').not.toContain('ledger.check.year_sweep.found');
    const rows = await jsonRows();
    expect(rows[0]).toEqual({
      check: 'year-sweep', referencia: 'JE-2026-000009', detalle: EN,
      detail_key: 'ledger.check.year_sweep.found', detail_params: PARAMS,
      fix_with: 'mnemosine ledger check --period <YYYY-MM>',
    });
    // The json rows are rectangular (the output contract): beside a keyed row, an unkeyed one says null.
    expect(rows[1]).toEqual({
      check: 'audit-trail', referencia: 'JE-2026-000011', detalle: UNKEYED,
      detail_key: null, detail_params: null, fix_with: 'mnemosine ledger check --period <YYYY-MM>',
    });
  });

  it('with no keyed finding, --json keeps today\'s columns', async () => {
    setLanguage('en');
    vi.mocked(runLedgerChecks).mockResolvedValueOnce([
      { check: 'audit-trail', severity: 'blocking', referencia: 'JE-2026-000011', detalle: UNKEYED },
    ]);
    const rows = await jsonRows();
    expect(rows.map((r) => Object.keys(r))).toEqual([['check', 'referencia', 'detalle', 'fix_with']]);
  });

  it('under es-MX the table prints the Spanish, and --json carries the Spanish with the same key and params', async () => {
    setLanguage('es');
    const table = await runExplain([]);
    expect(table).toContain(ES);
    expect(table).not.toContain('no longer agree with that sweep');
    expect(table).toContain(UNKEYED);
    const rows = await jsonRows();
    expect(rows[0]).toMatchObject({
      detalle: ES, detail_key: 'ledger.check.year_sweep.found', detail_params: PARAMS,
    });
    expect(rows[1].detalle).toBe(UNKEYED);
  });
});
