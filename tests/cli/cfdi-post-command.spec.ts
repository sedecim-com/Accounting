import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerCfdiCommand } from '../../src/cli/cfdi-command.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { AccountingError, NotFoundError, ValidationError } from '../../src/utils/errors.js';
import { resetLanguage, setLanguage, t } from '../../src/i18n/index.js';
import { helpKeyOf, installHelpChrome } from '../../src/cli/kernel/help.js';

// MNE-001-418 (#620): `cfdi post <uuid>` over a mocked postIssuedCfdiByHand; the real door is driven in
// tests/integration/ing3-issued-cfdi-by-hand.int.spec.ts. The help is checked with `helpKeyOf` directly:
// tests/cli/helpers/help-by-key.ts loads the whole program, which these mocks cannot serve.
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: () => Promise.resolve({ userId: 'U1', email: 'a@b.c' }) }));
vi.mock('../../src/services/accounting/account-service.js', () => ({
  resolveAccount: (_entity: string, code: string) => Promise.resolve({ id: `id-of-${code}`, code }),
}));
const cfdiSpy = vi.fn();
vi.mock('../../src/services/xml-ingestion/cfdi-query-service.js', () => ({
  getCfdiByUuid: (...args: unknown[]) => cfdiSpy(...args) as unknown,
}));
const doorSpy = vi.fn();
vi.mock('../../src/services/xml-ingestion/pre-registration-service.js', () => ({
  PreRegistrationService: class { postIssuedCfdiByHand = (...args: unknown[]) => doorSpy(...args) as unknown; },
}));

const UUID = '3F2504E0-4F89-11D3-9A0C-0305E82C3301';
const cfdi = (method: string | null) => ({ cfdi_uuid: UUID, receptor_rfc: 'SIN060101AB1', total: '9280.00', moneda: 'MXN', metodo_pago: method });
const posting = (dryRun: boolean) => ({
  dryRun, tenantId: 'T1', preRegistrationId: 'PRE-1',
  invoice: { id: 'I1', number: 'INV-2026-00001', status: 'sent', amountDue: '9280.00' },
  entry: { id: 'J1', number: 'JE-2026-000001' },
  lines: [{ accountCode: '1120', accountName: 'Clientes', debit: '9280.00', credit: null, description: 'x' }],
  references: [] as Array<{ line: number; accountCode: string; accountName: string }>,
  warnings: [],
});

let out = '';
const colour = (s: string) => s;
const say = (s: unknown) => { out += String(s); return true; };
function build(confirm?: () => Promise<boolean>) {
  const state: { exitCode?: number; errs: unknown[] } = { errs: [] };
  const program = new Command('mnemosine').exitOverride();
  installHelpChrome(program);
  registerCfdiCommand(program, {
    palette: { dim: colour, bold: colour, cyan: colour, red: colour, green: colour, yellow: colour } as never,
    shutdown: (c: number) => { state.exitCode = c; }, reportError: (e: unknown) => { state.errs.push(e); }, confirm,
    parkedReceipts: () => Promise.resolve([{ id: 'REP-1' }] as never),
  });
  return { program, state };
}
async function run(argv: string[], confirm?: () => Promise<boolean>) {
  const { program, state } = build(confirm);
  await program.parseAsync(['node', 'mnemosine', 'cfdi', 'post', ...argv]);
  return state;
}

beforeEach(() => {
  out = '';
  doorSpy.mockReset().mockImplementation((o: { dryRun?: boolean }) => Promise.resolve(posting(o.dryRun === true)));
  cfdiSpy.mockReset().mockResolvedValue(cfdi('PPD'));
  vi.spyOn(process.stdout, 'write').mockImplementation(say);
  vi.spyOn(process.stderr, 'write').mockImplementation(say);
});
afterEach(() => { vi.restoreAllMocks(); resetLanguage(); });

describe('cfdi post, the terminal command of the hand door (MNE-001-418)', () => {
  it('is irreversible and closed to the agent, with help by key in en and es', () => {
    const { program } = build();
    const leaf = program.commands[0].commands.find((c) => c.name() === 'post')!;
    expect(riskOf(leaf)).toMatchObject({ risk: 'irreversible', agentAllowed: false });
    expect(leaf.aliases()).toContain('contabilizar');
    expect(leaf.options.map((o) => o.long)).toEqual(expect.arrayContaining(['--account', '--dry-run', '--yes', '--json']));
    for (const described of [leaf, ...leaf.options, ...leaf.registeredArguments]) {
      expect(helpKeyOf(described)).toMatch(/^(cli\.|help\.cfdi\.post\.(description|option\.[a-z_]+|argument\.[a-z_]+)$)/);
    }
    setLanguage('es');
    const help = leaf.helpInformation().replace(/\s+/g, ' ');
    for (const key of ['help.cfdi.post.description', 'help.cfdi.post.option.account'] as const) {
      expect(t(key, {}, 'es')).not.toBe(t(key, {}, 'en'));
      expect(help).toContain(t(key, {}, 'es'));
    }
  });

  it('with no terminal and no --yes it refuses (exit 10) and never calls the door', async () => {
    expect((await run([UUID])).exitCode).toBe(10);
    expect((await run([UUID], () => Promise.resolve(false))).exitCode).toBe(10);
    expect(doorSpy).not.toHaveBeenCalled();
  });

  it('--dry-run asks nothing, calls the door with dryRun and prints the invoice, the entry and the pre-registration id', async () => {
    const state = await run([UUID, '--dry-run', '--account', '4200']);
    expect(state).toMatchObject({ exitCode: 0, errs: [] });
    expect(doorSpy).toHaveBeenCalledWith({ entityId: 'E1', cfdiUuid: UUID, userId: 'U1', revenueAccountId: 'id-of-4200', dryRun: true });
    for (const shown of ['INV-2026-00001', 'JE-2026-000001', '1120', 'bill inbox edit PRE-1 --line', 'Nothing was written']) {
      expect(out).toContain(shown);
    }
  });

  it('--yes posts, says where a PPD parks its VAT and names rep reconcile; --json gives one row', async () => {
    expect((await run([UUID, '--yes'])).exitCode).toBe(0);
    expect(doorSpy).toHaveBeenCalledWith({ entityId: 'E1', cfdiUuid: UUID, userId: 'U1', revenueAccountId: undefined, dryRun: false });
    expect(out).toMatch(/INV-2026-00001.*JE-2026-000001/);
    expect(out).toContain('2125');
    expect(out).toContain('mnemosine rep reconcile');
    out = '';
    cfdiSpy.mockResolvedValue(cfdi(null));
    await run([UUID], () => Promise.resolve(true));
    expect(out).toContain('receipt record');
    out = '';
    await run([UUID, '--yes', '--json']);
    const row = { invoice_number: 'INV-2026-00001', status: 'sent', amount_due: '9280.00', entry_number: 'JE-2026-000001', dry_run: false };
    expect(JSON.parse(out)).toMatchObject({ rows: [row] });
  });

  // MNE-001-522 (#670, decision 4): a line migration 334 uncoded keeps the expense account it held as a reference.
  it('prints the account each line held before it was re-typed, as a reference that is not posted, in en and es', async () => {
    const referenced = () => Promise.resolve({ ...posting(true), references: [{ line: 1, accountCode: '6100', accountName: 'Gastos generales' }] });
    doorSpy.mockImplementation(referenced);
    await run([UUID, '--dry-run']);
    const said = { line: 1, code: '6100', name: 'Gastos generales' };
    expect(out).toContain(t('cfdi.post.previous_account', said, 'en'));
    expect(t('cfdi.post.previous_account', said, 'es')).not.toBe(t('cfdi.post.previous_account', said, 'en'));
    out = '';
    setLanguage('es');
    await run([UUID, '--dry-run']);
    expect(out).toContain(t('cfdi.post.previous_account', said, 'es'));
    out = '';
    doorSpy.mockImplementation((o: { dryRun?: boolean }) => Promise.resolve(posting(o.dryRun === true)));
    await run([UUID, '--dry-run']);
    expect(out).not.toContain('6100');
  });

  it.each<[string, () => Error, number]>([
    ['an AI draft in review', () => new AccountingError('ISSUED_CFDI_DRAFT_IN_REVIEW', { key: 'error.ISSUED_CFDI_DRAFT_IN_REVIEW', params: { uuid: UUID } }), 11],
    ['a CFDI held for a decision', () => new AccountingError('CFDI_REQUIERE_DECISION', 'held'), 11],
    ['a CFDI that is not open', () => new AccountingError('ISSUED_CFDI_NOT_OPEN', 'not open'), 5],
    ['a UUID already invoiced', () => new AccountingError('CFDI_ALREADY_INVOICED', 'already'), 5],
    ['a validation refusal', () => new ValidationError('not a revenue account'), 4],
    ['an unknown UUID', () => new NotFoundError('CFDI', UUID), 3],
  ])('%s keeps the door\'s message and exits with its code', async (_name, refusal, code) => {
    doorSpy.mockRejectedValue(refusal());
    const state = await run([UUID, '--yes']);
    expect(state.exitCode).toBe(code);
    expect((state.errs[0] as { localized(): string }).localized()).toBe((refusal() as AccountingError).localized());
  });

  // MNE-001-897 (#1074): an issued type E comes back as the credit note of its invoice.
  it('an issued credit note is said as the note on its invoice, with the apply step; --json adds its number', async () => {
    const noted = (o: { dryRun?: boolean }) => Promise.resolve({
      ...posting(o.dryRun === true),
      creditNote: { id: 'N1', number: 'CN-2026-00001', status: 'issued', total: '116.00' },
      lines: [{ accountCode: '4400', accountName: 'Devoluciones', debit: '100.0000', credit: null, description: 'x' }],
    });
    doorSpy.mockImplementation(noted);
    expect((await run([UUID, '--yes'])).exitCode).toBe(0);
    const said = { uuid: UUID, rfc: 'SIN060101AB1', invoice: 'INV-2026-00001', entry: 'JE-2026-000001', note: 'CN-2026-00001' };
    expect(out).toContain(t('cfdi.post.posted_credit_note', said));
    expect(out).toContain('mnemosine credit-note apply CN-2026-00001 --invoice "INV-2026-00001:116.00"');
    expect(out).not.toContain('rep reconcile');
    out = '';
    await run([UUID, '--dry-run']);
    expect(out).toContain(t('cfdi.post.would_post_credit_note', said));
    expect(out).not.toContain('bill inbox edit');
    out = '';
    await run([UUID, '--yes', '--json']);
    expect(JSON.parse(out)).toMatchObject({ rows: [{ invoice_number: 'INV-2026-00001', credit_note_number: 'CN-2026-00001' }] });
  });

  it('a malformed UUID is a usage error (exit 2) before anything is read', async () => {
    expect((await run(['not-a-uuid', '--yes'])).exitCode).toBe(2);
    expect(cfdiSpy).not.toHaveBeenCalled();
  });
});
