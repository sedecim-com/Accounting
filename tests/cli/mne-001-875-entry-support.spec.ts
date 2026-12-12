import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

// MNE-001-875 (#1068) · `entry support add|list`: the leaves hand the service
// what was typed, look before they write, say what happened by key, and
// declare their risk and locality. The services are doubles.

const CTX = { tenantId: 'T1', entityId: 'E1', entityName: 'Entidad Sintetica SA', country: 'MX', currency: 'MXN' };
const UUID = '5FB2822E-396D-4725-8521-CDC4BDD20CCF';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })), currentTenant: () => 'T1' }));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'U1', email: 'contador@example.test' })) }));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })),
  requireExplicitEntity: vi.fn(async () => CTX),
}));
vi.mock('../../src/services/accounting/fiscal-calendar-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolvePeriod: vi.fn(async () => ({ id: 'P3' })),
}));
vi.mock('../../src/services/accounting/entry-support-service.js', () => ({
  addEntrySupport: vi.fn(),
  listEntrySupports: vi.fn(async () => []),
  listEntriesWithoutSupport: vi.fn(async () => []),
}));

import { registerEntryCommand } from '../../src/cli/entry-command.js';
import { buildCommandManifest } from '../../src/cli/command-manifest.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import {
  addEntrySupport,
  listEntriesWithoutSupport,
} from '../../src/services/accounting/entry-support-service.js';

const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };
let out = '';
let asked: string[] = [];
beforeEach(() => {
  out = '';
  asked = [];
  vi.mocked(addEntrySupport).mockReset();
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
});

function cli(): Command {
  resetDeclarations();
  const program = new Command('mnemosine').exitOverride();
  registerEntryCommand(program, {
    palette,
    home: '/tmp/mnemosine-tests-no-home',
    shutdown: () => undefined,
    reportError: (e: unknown) => { throw e; },
    confirm: async (q: string) => { asked.push(q); return true; },
  } as never);
  return program;
}
const run = (argv: string[]) => cli().parseAsync(['node', 'mnemosine', ...argv, '-e', 'E1']);

const linked = (over: Record<string, unknown> = {}) => ({
  entryNumber: 'JE-2026-00042', cfdiUuid: UUID, counterpartyRfc: 'CCC030303CC3', total: '1160.0000', currencyCode: 'MXN',
  added: true, dryRun: true, ...over,
});

describe('entry support add', () => {
  it('looks first, asks, then links, and says so', async () => {
    vi.mocked(addEntrySupport)
      .mockResolvedValueOnce(linked())
      .mockResolvedValueOnce(linked({ dryRun: false }));
    await run(['entry', 'support', 'add', 'JE-2026-00042', '--cfdi', UUID]);
    expect(vi.mocked(addEntrySupport).mock.calls).toEqual([
      ['E1', 'JE-2026-00042', UUID, 'U1', { dryRun: true }],
      ['E1', 'JE-2026-00042', UUID, 'U1'],
    ]);
    expect(asked).toEqual([
      `Link the CFDI ${UUID} (CCC030303CC3, 1160.0000 MXN) to JE-2026-00042? No command removes a link yet.`,
    ]);
    expect(out).toBe(
      `✔ JE-2026-00042 now carries the CFDI ${UUID} (CCC030303CC3, 1160.0000 MXN); ` +
        'the Anexo 24 journal file declares it as a CompNal of the entry.\n'
    );
  });

  it('--dry-run writes nothing and asks nothing', async () => {
    vi.mocked(addEntrySupport).mockResolvedValueOnce(linked());
    await run(['entry', 'support', 'add', 'JE-2026-00042', '--cfdi', UUID, '--dry-run']);
    expect(vi.mocked(addEntrySupport)).toHaveBeenCalledTimes(1);
    expect(asked).toEqual([]);
    expect(out).toContain('Dry run: JE-2026-00042 would carry the CFDI');
  });

  it('a pair already linked writes nothing, and says it in Spanish too', async () => {
    setLanguage('es');
    vi.mocked(addEntrySupport).mockResolvedValueOnce(linked({ added: false }));
    await run(['entry', 'support', 'add', 'JE-2026-00042', '--cfdi', UUID]);
    expect(vi.mocked(addEntrySupport)).toHaveBeenCalledTimes(1);
    expect(out).toBe(`JE-2026-00042 ya llevaba el CFDI ${UUID}: no se escribió nada.\n`);
  });

  it('without --cfdi it is a usage error, before any read', async () => {
    await expect(run(['entry', 'support', 'add', 'JE-2026-00042'])).rejects.toMatchObject({
      key: 'entry_support.cfdi_required', exitCode: 2,
    });
    expect(vi.mocked(addEntrySupport)).not.toHaveBeenCalled();
  });
});

describe('entry support list', () => {
  it('--missing --period hands the period to the service', async () => {
    await run(['entry', 'support', 'list', '--missing', '--period', '2026-03']);
    expect(vi.mocked(listEntriesWithoutSupport)).toHaveBeenCalledWith('E1', { fiscalPeriodId: 'P3' });
  });

  it('--limit caps the rows shown', async () => {
    const row = (n: string) => ({ entry_number: n, entry_date: '2026-03-12', entry_type: 'standard', description: 'x', total_debits: '1.0000' });
    vi.mocked(listEntriesWithoutSupport).mockResolvedValueOnce([row('JE-1'), row('JE-2')]);
    await run(['entry', 'support', 'list', '--missing', '--limit', '1', '--json']);
    expect((JSON.parse(out) as { rows: Array<{ entry_number: string }> }).rows.map((r) => r.entry_number)).toEqual(['JE-1']);
  });

  it('--missing with --entry is refused', async () => {
    await expect(run(['entry', 'support', 'list', '--missing', '--entry', 'JE-1'])).rejects.toMatchObject({
      key: 'entry_support.missing_with_entry', exitCode: 2,
    });
  });
});

describe('the declarations', () => {
  it('add is irreversible and not the agent\'s, list is a read; both run on the server', () => {
    const byPath = new Map(buildCommandManifest(cli()).commands.map((c) => [c.path, c]));
    expect(byPath.get('entry support add')).toMatchObject({ risk: 'irreversible', agent: false, locality: { remote: 'server' } });
    expect(byPath.get('entry support list')).toMatchObject({
      risk: 'lectura', agent: true, locality: { remote: 'server', file_outputs: ['output'] },
    });
  });
});
