import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';

// MNE-001-852 (#1320): an advance is billed to the contract liability, the
// account of the role ingreso_cobrado_por_anticipado, so `invoice create` no
// longer says of that account that it is not revenue. It says it of every
// other account that is not, and of the 2158 itself while no role names it.

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }),
}));
const TYPES: Record<string, string> = { '4100': 'revenue', '2158': 'liability', '2150': 'liability' };
vi.mock('../../src/services/accounting/account-service.js', () => ({
  resolveAccount: (_entity: string, code: string) =>
    Promise.resolve({ id: `A${code}`, code, name: `Cuenta ${code}`, account_type: TYPES[code], is_active: true }),
}));
const listAccountRoles = vi.fn();
vi.mock('../../src/services/accounting/account-roles-service.js', () => ({
  listAccountRoles: (...a: unknown[]) => listAccountRoles(...a) as unknown,
}));
vi.mock('../../src/services/ar/invoice-service.js', async () => {
  const real = await vi.importActual<typeof import('../../src/services/ar/invoice-service.js')>(
    '../../src/services/ar/invoice-service.js'
  );
  return {
    ...real,
    createInvoice: () => Promise.resolve({ invoice_number: 'INV-1', total_amount: '1160.00', currency_code: 'MXN', due_date: '2026-08-14' }),
  };
});
vi.mock('../../src/services/ar/customer-service.js', async () => {
  const real = await vi.importActual<typeof import('../../src/services/ar/customer-service.js')>(
    '../../src/services/ar/customer-service.js'
  );
  return {
    ...real,
    resolveCustomer: () =>
      Promise.resolve({
        id: 'C1', customer_number: 'C-001', company_name: 'Synthetic Customer', is_active: true,
        payment_terms: 'Net 30', currency_code: 'MXN',
      }),
  };
});

const id = (s: string) => s;

/** What `invoice create` says on stderr about a line to each account. */
async function notesFor(...accounts: string[]): Promise<string[]> {
  let code: number | undefined;
  const err: string[] = [];
  const errs: unknown[] = [];
  const writeOut = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const program = new Command('mnemosine').exitOverride();
    registerInvoiceCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id },
      shutdown: (c: number) => { code = c; },
      reportError: (e: unknown) => { errs.push(e); },
    } as never);
    await program.parseAsync([
      'node', 'mnemosine', 'invoice', 'create', '--customer', 'C-001', '--date', '2026-07-15', '--due-date', '2026-08-14',
      ...accounts.flatMap((a) => ['--line', `account=${a};price=1000;tax-rate=16`]),
      '--entity', 'E1', '--json',
    ]);
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
  expect(code, String(errs[0])).toBe(0);
  return err.filter((l) => l.includes('not revenue'));
}

beforeEach(() => {
  process.env.MNEMOSINE_ENTITY = 'E1';
  listAccountRoles.mockReset().mockResolvedValue([{ role: 'ingreso_cobrado_por_anticipado', qualifier: null, account_id: 'A2158' }]);
});

describe('MNE-001-852 · invoice create and the contract liability', () => {
  it('says nothing of the account of the role', async () => {
    expect(await notesFor('2158')).toEqual([]);
    expect(listAccountRoles).toHaveBeenCalledWith('E1', { role: 'ingreso_cobrado_por_anticipado' });
  });

  it('still warns of another liability, and reads the role once for the two lines', async () => {
    const notes = await notesFor('2158', '2150', '2150');
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('2150');
    expect(listAccountRoles).toHaveBeenCalledTimes(1);
  });

  it('warns of 2158 while the role names no account, or names it only for a qualifier', async () => {
    listAccountRoles.mockResolvedValue([]);
    expect(await notesFor('2158')).toHaveLength(1);
    listAccountRoles.mockResolvedValue([{ role: 'ingreso_cobrado_por_anticipado', qualifier: 'x', account_id: 'A2158' }]);
    expect(await notesFor('2158')).toHaveLength(1);
  });

  it('a revenue line says nothing and reads no role', async () => {
    expect(await notesFor('4100')).toEqual([]);
    expect(listAccountRoles).not.toHaveBeenCalled();
  });
});
