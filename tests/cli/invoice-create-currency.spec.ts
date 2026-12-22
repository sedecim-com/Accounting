import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';

// MNE-001-1166 (#1296): `invoice create` and POST /v1/invoices reach the same
// currency by one rule, which lives in createInvoice. The command sends what
// was typed with --currency, or nothing, and no longer copies the customer's
// currency itself: a copy of the rule here is a second rule, and a customer
// stored with a blank currency reached the invoice as three spaces.

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({
  resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }),
}));
vi.mock('../../src/services/accounting/account-service.js', () => ({
  resolveAccount: (_entity: string, code: string) =>
    Promise.resolve({ id: `A${code}`, code, name: `Cuenta ${code}`, account_type: 'revenue', is_active: true }),
}));
const createInvoice = vi.fn();
vi.mock('../../src/services/ar/invoice-service.js', async () => {
  const real = await vi.importActual<typeof import('../../src/services/ar/invoice-service.js')>(
    '../../src/services/ar/invoice-service.js'
  );
  return { ...real, createInvoice: (...a: unknown[]) => createInvoice(...a) as unknown };
});
let customerCurrency: string | null = 'USD';
vi.mock('../../src/services/ar/customer-service.js', async () => {
  const real = await vi.importActual<typeof import('../../src/services/ar/customer-service.js')>(
    '../../src/services/ar/customer-service.js'
  );
  return {
    ...real,
    resolveCustomer: () =>
      Promise.resolve({
        id: 'C1', customer_number: 'C-001', company_name: 'Grupo Alameda', is_active: true,
        payment_terms: 'Net 30', currency_code: customerCurrency,
      }),
  };
});

const id = (s: string) => s;
let exitCode: number | undefined;
let errs: unknown[] = [];

async function run(argv: string[]): Promise<void> {
  errs = [];
  exitCode = undefined;
  const writeOut = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const program = new Command('mnemosine').exitOverride();
    registerInvoiceCommand(program, {
      palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id },
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { errs.push(e); },
    } as never);
    await program.parseAsync(['node', 'mnemosine', ...argv, '--entity', 'E1', '--json']);
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
}

const CREATE = [
  'invoice', 'create', '--customer', 'C-001', '--date', '2026-07-15', '--due-date', '2026-08-14',
  '--line', 'account=4100;price=1000;tax-rate=16',
];
const sent = () => (createInvoice.mock.calls[0][0] as { currency_code: string | null }).currency_code;

beforeEach(() => {
  process.env.MNEMOSINE_ENTITY = 'E1';
  customerCurrency = 'USD';
  createInvoice.mockReset().mockResolvedValue({
    invoice_number: 'INV-1', total_amount: '1160.00', currency_code: 'USD', due_date: '2026-08-14',
  });
});

describe('MNE-001-1166 · invoice create leaves the currency to the service', () => {
  it('sends no currency when none was typed, whatever the customer keeps', async () => {
    await run(CREATE);
    expect(exitCode, String(errs[0])).toBe(0);
    expect(sent()).toBeNull();
  });

  it('a customer stored with a blank currency does not reach the invoice as spaces', async () => {
    customerCurrency = '   ';
    await run(CREATE);
    expect(exitCode, String(errs[0])).toBe(0);
    expect(sent()).toBeNull();
  });

  it('a typed --currency is sent, upper-cased, as before', async () => {
    await run([...CREATE, '--currency', 'eur']);
    expect(exitCode, String(errs[0])).toBe(0);
    expect(sent()).toBe('EUR');
  });
});
