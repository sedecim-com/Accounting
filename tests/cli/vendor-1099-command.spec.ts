import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

// ============================================================
// MNE-001-991 part 2 (#124) · `vendor w9 record` and `vendor 1099
// generate|list|mark-filed` over doubles: what each leaf hands to its service,
// what it refuses before the service runs, and that no TIN ever reaches argv,
// stdout or stderr. The services are measured against Postgres in
// tests/integration/mne-001-991-vendor-1099-commands.int.spec.ts.
// ============================================================

const CTX = { tenantId: 't1', entityId: 'e1', entityName: 'Synthetic Works Inc', country: 'US', currency: 'USD' };
const SSN = '000-22-5555';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(async (sql: string) => { throw new Error(`query must not be called: ${sql}`); }),
  currentTenant: () => 't1',
}));
vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'u1' })) }));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: CTX })),
  requireExplicitEntity: vi.fn(async () => CTX),
}));
vi.mock('../../src/services/ap/vendor-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveVendor: vi.fn(async () => ({ id: 'v1', vendor_number: 'VND-0004', company_name: 'Contractor D' })),
}));
vi.mock('../../src/services/ap/vendor-w9.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  recordVendorW9: vi.fn(async () => ({
    vendor: { id: 'v1', vendor_number: 'VND-0004', company_name: 'Contractor D', tax_id: null, tax_id_type: 'ssn', tin_last4: '5555' },
    previous: { tax_id: null, tax_id_type: null, tin_last4: null },
  })),
}));
vi.mock('../../src/services/ap/form-1099-nec-filings.js', () => ({
  generate1099NecForUsPayer: vi.fn(async () => ({
    taxYear: 2026, threshold: '2000.0000', generated: [], locked: [], withdrawn: [], excluded: [],
  })),
  list1099NecFilings: vi.fn(async () => [FILING]),
  mark1099NecFiled: vi.fn(async () => ({ marked: [{ ...FILING, status: 'filed', filedOn: '2027-01-20' }], leftDraft: 0 })),
}));

const FILING = {
  id: 'f1', vendorId: 'v1', vendorNumber: 'VND-0004', vendorName: 'Contractor D', status: 'ready',
  box1a: '2268.15', tinStatus: 'valid', tinType: 'ssn', tinLast4: '5555', backupWithholding: null,
  filedOn: null, receiptId: null,
};

import { registerVendorCommand } from '../../src/cli/vendor-command.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';
import { resetLanguage } from '../../src/i18n/index.js';
import { recordVendorW9 } from '../../src/services/ap/vendor-w9.js';
import {
  generate1099NecForUsPayer,
  list1099NecFilings,
  mark1099NecFiled,
} from '../../src/services/ap/form-1099-nec-filings.js';

type Localized = Error & { localized: (l: 'es' | 'en') => string };
const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

let out = '';
let err = '';
beforeEach(() => {
  vi.clearAllMocks();
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
});

function piped(text: string): NodeJS.ReadableStream & { isTTY?: boolean } {
  return Readable.from([Buffer.from(text)]);
}

function program(io: { stdin?: NodeJS.ReadableStream & { isTTY?: boolean }; readSecret?: (p: string) => Promise<string | null> } = {}) {
  resetDeclarations();
  const state: { code?: number; error?: Localized; cli: Command } = { cli: new Command('mnemosine').exitOverride() };
  state.cli.configureOutput({ writeErr: () => undefined });
  registerVendorCommand(state.cli, {
    palette,
    home: '/tmp/mnemosine-tests-no-home',
    shutdown: (c: number) => { state.code = c; },
    reportError: (e: unknown) => { state.error = e as Localized; },
    ...io,
  });
  return state;
}
async function run(argv: string[], io: Parameters<typeof program>[0] = {}) {
  const state = program(io);
  await state.cli.parseAsync(['node', 'mnemosine', ...argv]);
  return state;
}
const leaf = (cli: Command, path: string) =>
  path.split(' ').reduce<Command | undefined>((c, name) => c?.commands.find((x) => x.name() === name), cli) as Command;

const RECORD = ['vendor', 'w9', 'record', 'VND-0004', '--tin-type', 'ssn', '--received-on', '2026-11-02',
  '--classification', 'individual_sole_proprietor'];

describe('vendor w9 record', () => {
  it('is a write no agent may invoke, and has no flag that could carry the TIN', () => {
    const { cli } = program();
    const record = leaf(cli, 'vendor w9 record');
    expect(record.aliases()).toEqual(['registrar']);
    expect(riskOf(record)).toMatchObject({ risk: 'escritura', agent: false, writes: 'vendors.tin_encrypted/w9_*' });
    expect(record.options.map((o) => o.long).filter((l) => /tin$|tax-id$/.test(String(l)))).toEqual([]);
  });

  it('reads the TIN from a pipe and hands the service the W-9, who and why; prints only the last four', async () => {
    const state = await run([...RECORD, '--exempt-payee-code', '5', '--reason', 'W-9 of November'], { stdin: piped(`${SSN}\n`) });
    expect(state.error).toBeUndefined();
    expect(state.code).toBe(0);
    expect(recordVendorW9).toHaveBeenCalledWith(
      'v1',
      { kind: 'entity', tenantId: 't1', entityId: 'e1' },
      { tinType: 'ssn', tin: SSN, receivedOn: '2026-11-02', taxClassification: 'individual_sole_proprietor', exemptPayeeCode: 5 },
      { userId: 'u1', reason: 'W-9 of November' }
    );
    expect(out).toContain('***-**-5555');
    expect(out + err).not.toContain(SSN);
    expect(out + err).not.toContain('000225555');
  });

  it('on a terminal asks with the hidden prompt, never reading the echoing stdin', async () => {
    const tty = Object.assign(piped('must not be read'), { isTTY: true });
    const readSecret = vi.fn(async () => SSN);
    await run(RECORD, { stdin: tty, readSecret });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordVendorW9).mock.calls[0][2]).toMatchObject({ tin: SSN });
  });

  it('refuses a terminal with no prompt, a cancelled prompt and an exempt code that is not a number, before the service', async () => {
    const tty = Object.assign(piped(''), { isTTY: true });
    expect((await run(RECORD, { stdin: tty })).code).toBe(2);
    expect((await run(RECORD, { stdin: tty, readSecret: async () => null })).code).toBe(2);
    expect((await run([...RECORD, '--exempt-payee-code', 'five'], { stdin: piped(SSN) })).code).toBe(2);
    expect(recordVendorW9).not.toHaveBeenCalled();
  });
});

describe('vendor 1099', () => {
  it('generate and mark-filed are writes no agent may invoke; list is a read the agent may', () => {
    const { cli } = program();
    expect(leaf(cli, 'vendor 1099 generate').aliases()).toEqual(['generar']);
    expect(leaf(cli, 'vendor 1099 list').aliases()).toEqual(['listar']);
    expect(leaf(cli, 'vendor 1099 mark-filed').aliases()).toEqual(['marcar-presentado']);
    expect(riskOf(leaf(cli, 'vendor 1099 generate'))).toMatchObject({ risk: 'escritura', agent: false, writes: 'tax_form_filings' });
    expect(riskOf(leaf(cli, 'vendor 1099 mark-filed'))).toMatchObject({ risk: 'escritura', agent: false, writes: 'tax_form_filings.status' });
    expect(riskOf(leaf(cli, 'vendor 1099 list'))).toMatchObject({ risk: 'lectura', agent: true });
  });

  it('generate takes the year and shows the forms it left; a year that is not one is refused before the service', async () => {
    const state = await run(['vendor', '1099', 'generate', '--year', '2026']);
    expect(state.error).toBeUndefined();
    expect(generate1099NecForUsPayer).toHaveBeenCalledWith({ kind: 'entity', tenantId: 't1', entityId: 'e1' }, 2026);
    expect(list1099NecFilings).toHaveBeenCalledWith({ kind: 'entity', tenantId: 't1', entityId: 'e1' }, 2026);
    expect(out).toContain('VND-0004');
    expect(out).toContain('***-**-5555');
    expect((await run(['vendor', '1099', 'generate', '--year', '26.5'])).code).toBe(2);
    expect(generate1099NecForUsPayer).toHaveBeenCalledTimes(1);
  });

  it('list shows the masked TIN and box 1a, never the number', async () => {
    await run(['vendor', '1099', 'list', '--year', '2026', '--json']);
    const { rows } = JSON.parse(out) as { rows: Array<Record<string, unknown>> };
    expect(rows[0]).toMatchObject({ vendor_number: 'VND-0004', status: 'ready', box_1a: '2268.15', tin: '***-**-5555' });
    expect(out).not.toContain(SSN);
  });

  it('mark-filed takes one vendor or --all-ready, never both or neither', async () => {
    const one = await run(['vendor', '1099', 'mark-filed', 'VND-0004', '--year', '2026', '--filed-on', '2027-01-20', '--receipt-id', '1099-SYN-0001']);
    expect(one.error).toBeUndefined();
    expect(mark1099NecFiled).toHaveBeenCalledWith(
      { kind: 'entity', tenantId: 't1', entityId: 'e1' }, 2026, 'v1',
      { filedOn: '2027-01-20', receiptId: '1099-SYN-0001' }, { userId: 'u1', reason: null }
    );
    await run(['vendor', '1099', 'mark-filed', '--all-ready', '--year', '2026', '--filed-on', '2027-01-20']);
    expect(vi.mocked(mark1099NecFiled).mock.calls[1][2]).toBeNull();
    expect((await run(['vendor', '1099', 'mark-filed', '--year', '2026', '--filed-on', '2027-01-20'])).code).toBe(2);
    expect((await run(['vendor', '1099', 'mark-filed', 'VND-0004', '--all-ready', '--year', '2026', '--filed-on', '2027-01-20'])).code).toBe(2);
    expect(mark1099NecFiled).toHaveBeenCalledTimes(2);
  });
});
