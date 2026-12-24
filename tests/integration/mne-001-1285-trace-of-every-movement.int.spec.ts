import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { recordEntryTrace, type EntryTraceInput } from '../../src/services/payments/entry-trace-service.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError, NotFoundError } from '../../src/utils/errors.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-1285 (#1532, #1529) · `entry trace record` COVERS EVERY WAY MONEY
// MOVES, AGAINST POSTGRES.
//
// PolizasPeriodo 1.3 asks for the payment node when money goes out and when it
// comes in, and between the taxpayer's own accounts (XSD 291); Moneda and
// TipCamb off the national currency; and OtrMetodoPago for any other means
// (XSD 401). Each case here is typed, recorded, generated and validated. The
// figures were worked out by hand and every party is synthetic.
// ============================================================

const CLABE = { operating: '012180001234567895', savings: '014180000000004447', dollars: '012180000000005554' };
const PAYER_ACCOUNT = '072180000000003331';
const PAYER = { beneficiary: 'Cliente Sintetico SA de CV', beneficiaryRfc: 'CSI010101AB2' };
const BANK = { beneficiary: 'Banco Sintetico SA', beneficiaryRfc: 'BSI010101AB3' };

let f: Fixture;
let sister: Fixture;
/** Our bank accounts: pesos, pesos, dollars; and one of the sister entity's. */
const bank = { operating: uuidv4(), savings: uuidv4(), dollars: uuidv4(), theirs: uuidv4() };
let gl: Record<'operating' | 'savings' | 'dollars', string>;

interface Line { account: string; debit?: string; credit?: string; usd?: string; rate?: string }
/** A posted entry of these lines, typed with no source unless one is given. */
async function typed(date: string, lines: Line[], sourceType?: string): Promise<{ id: string; number: string }> {
  const e = await createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, 'Movimiento tecleado',
    lines.map((l) => ({
      account_id: l.account, debit_amount: l.debit ?? null, credit_amount: l.credit ?? null, description: 'renglón',
      ...(l.usd !== undefined
        ? { currency_code: 'USD', exchange_rate: l.rate, ...(l.debit !== undefined ? { foreign_debit: l.usd } : { foreign_credit: l.usd }) }
        : {}),
    })),
    f.userId,
    { autoPost: true, ...(sourceType !== undefined ? { sourceType, sourceId: uuidv4() } : {}) }
  );
  return { id: e.id, number: e.entry_number };
}
const record = (id: string, input: EntryTraceInput) => recordEntryTrace(f.entityId, id, input, 'estado de cuenta', f.userId);
const refusal = async (id: string, input: EntryTraceInput): Promise<string | undefined> => {
  const err = await record(id, input).then(() => undefined, (x: unknown) => x as AppError & { messageKey?: { key: string } });
  expect(err).toBeInstanceOf(AppError);
  expect((await query('SELECT 1 FROM journal_entry_payment_traces WHERE journal_entry_id = $1', [id])).rows).toEqual([]);
  return err?.messageKey?.key;
};

const month = (m: string) => generarPolizas(f.entityId, { periodo: `2026-${m}`, solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' } });
const untraced = (r: Awaited<ReturnType<typeof month>>, entry: string) =>
  r.hallazgos.filter((h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry).map((h) => h.detalle);
/** The payment nodes of one voucher, as written, after the month validates. */
async function nodesOf(m: string, entry: string): Promise<string[]> {
  const r = await month(m);
  expect(untraced(r, entry)).toEqual([]);
  expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
  const voucher = r.xml.split('<PLZ:Poliza ').find((b) => b.includes(`NumUnIdenPol="${entry}"`)) ?? '';
  return voucher.match(/<PLZ:(Transferencia|Cheque|OtrMetodoPago) [^>]*>/g) ?? [];
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1285 every movement');
  sister = await crearEntidadHermana(f, 'MNE-001-1285 sister');
  await query(`UPDATE legal_entities SET name = 'Entidad de Prueba SA', tax_id = 'EPR010101AB1' WHERE id = $1`, [f.entityId]);
  gl = { operating: f.roles['banco'], savings: f.cuentas['1110'], dollars: f.cuentas['1112'] };
  const add = (id: string, entityId: string, name: string, account: string, currency: string, code: string, clabe: string) => query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, sat_bank_code,
       clabe_encrypted, clabe_last4, is_active) VALUES ($1,$2,$3,'Banco',$4,$5,$6,$7,$8,true)`,
    [id, entityId, name, account, currency, code, encrypt(clabe), clabe.slice(-4)]
  );
  await add(bank.operating, f.entityId, 'Operativa', gl.operating, 'MXN', '012', CLABE.operating);
  await add(bank.savings, f.entityId, 'Ahorro', gl.savings, 'MXN', '014', CLABE.savings);
  await add(bank.dollars, f.entityId, 'Dólares', gl.dollars, 'USD', '012', CLABE.dollars);
  await add(bank.theirs, sister.entityId, 'De la hermana', sister.roles['banco'], 'MXN', '072', PAYER_ACCOUNT);
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('money that comes in', () => {
  it('10,000.00 received by transfer: the payer is the origin and our account the destination', async () => {
    const e = await typed('2026-03-04', [{ account: gl.operating, debit: '10000.00' }, { account: f.cuentas['4100'], credit: '10000.00' }]);
    const [before] = untraced(await month('03'), e.number);
    expect(before).toContain(`entry trace record ${e.number} --bank <cuenta> --method <transfer|check|other> --payer-bank <clave>`);
    const input: EntryTraceInput = { bankAccountId: bank.operating, method: 'transfer', payerBank: '072', payerAccount: PAYER_ACCOUNT, ...PAYER };
    const r = await record(e.id, input);
    // The account number is shown by its last four digits, here and in the audit row.
    expect(r.fields.map((x) => `${x.flag} ${x.shown}`)).toEqual([
      '--bank Operativa', '--payer-account …3331', '--payer-bank 072',
      '--beneficiary Cliente Sintetico SA de CV', '--beneficiary-rfc CSI010101AB2',
    ]);
    const audit = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM audit_log WHERE entity_type = 'journal_entries' AND entity_id = $1 AND new_values->>'evento' = 'complete_trace'`, [e.id]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].new_values).toMatchObject({ direction: 'in', payer_account: '…3331' });
    expect(JSON.stringify(audit.rows)).not.toContain(PAYER_ACCOUNT);
    expect(await nodesOf('03', e.number)).toEqual([
      `<PLZ:Transferencia CtaOri="${PAYER_ACCOUNT}" BancoOriNal="072" CtaDest="${CLABE.operating}" BancoDestNal="012" ` +
        'Fecha="2026-03-04" Benef="Cliente Sintetico SA de CV" RFC="CSI010101AB2" Monto="10000.00" Moneda="MXN"/>',
    ]);
    expect((await record(e.id, input)).outcome).toBe('unchanged');
  }, 90_000);

  it('a cheque received: its number, and the bank and account it was drawn on', async () => {
    const e = await typed('2026-03-05', [{ account: gl.operating, debit: '750.00' }, { account: f.cuentas['4100'], credit: '750.00' }]);
    const byCheck: EntryTraceInput = { bankAccountId: bank.operating, method: 'check', checkNumber: '000451', ...PAYER };
    expect(await refusal(e.id, byCheck)).toBe('entry.trace.money_in');
    await record(e.id, { ...byCheck, payerBank: '072', payerAccount: PAYER_ACCOUNT });
    expect(await nodesOf('03', e.number)).toEqual([
      `<PLZ:Cheque Num="000451" BanEmisNal="072" CtaOri="${PAYER_ACCOUNT}" Fecha="2026-03-05" ` +
        'Benef="Cliente Sintetico SA de CV" RFC="CSI010101AB2" Monto="750.00" Moneda="MXN"/>',
    ]);
  }, 90_000);
});

describe('a transfer between own accounts', () => {
  it('carries both of our accounts, and this entity as the other party', async () => {
    const e = await typed('2026-04-06', [{ account: gl.savings, debit: '25000.00' }, { account: gl.operating, credit: '25000.00' }]);
    const [before] = untraced(await month('04'), e.number);
    expect(before).toContain(`entry trace record ${e.number} --bank <cuenta de la que salió> --method transfer --to-own-account`);
    await record(e.id, { bankAccountId: bank.operating, method: 'transfer', toOwnAccountId: bank.savings });
    expect(await nodesOf('04', e.number)).toEqual([
      `<PLZ:Transferencia CtaOri="${CLABE.operating}" BancoOriNal="012" CtaDest="${CLABE.savings}" BancoDestNal="014" ` +
        'Fecha="2026-04-06" Benef="Entidad de Prueba SA" RFC="EPR010101AB1" Monto="25000.00" Moneda="MXN"/>',
    ]);
  }, 90_000);

  it('with a charge of the bank inside: the amount is the one that arrived', async () => {
    const e = await typed('2026-04-07', [
      { account: gl.savings, debit: '1000.00' }, { account: f.cuentas['6100'], debit: '5.80' }, { account: gl.operating, credit: '1005.80' },
    ]);
    await record(e.id, { bankAccountId: bank.operating, method: 'transfer', toOwnAccountId: bank.savings });
    const [node] = await nodesOf('04', e.number);
    expect(node).toContain('Monto="1000.00" Moneda="MXN"');
  }, 90_000);

  it('from pesos to dollars: what left, in the currency of the account it left', async () => {
    const e = await typed('2026-04-08', [
      { account: gl.dollars, debit: '18400.00', usd: '1000.00', rate: '18.4' }, { account: f.cuentas['6100'], debit: '100.00' },
      { account: gl.operating, credit: '18500.00' },
    ]);
    await record(e.id, { bankAccountId: bank.operating, method: 'transfer', toOwnAccountId: bank.dollars });
    const [node] = await nodesOf('04', e.number);
    expect(node).toContain(`CtaDest="${CLABE.dollars}" BancoDestNal="012"`);
    expect(node).toContain('Monto="18500.00" Moneda="MXN"/>');
  }, 90_000);

  it('the accounts the wrong way round, a third party as destination, and an account of another entity are refused', async () => {
    const e = await typed('2026-04-09', [{ account: gl.savings, debit: '10.00' }, { account: gl.operating, credit: '10.00' }]);
    expect(await refusal(e.id, { bankAccountId: bank.savings, method: 'transfer', toOwnAccountId: bank.operating })).toBe('entry.trace.bank_not_in_entry');
    expect(await refusal(e.id, { bankAccountId: bank.operating, method: 'transfer', toAccount: PAYER_ACCOUNT, toBank: '072', ...PAYER })).toBe('entry.trace.between_own');
    await expect(record(e.id, { bankAccountId: bank.operating, method: 'transfer', toOwnAccountId: bank.theirs })).rejects.toThrow(NotFoundError);
  }, 60_000);
});

describe('another currency', () => {
  const abroad = { toAccount: '000123456789', toForeignBank: 'Synthetic Bank NA', beneficiary: 'Synthetic Supplies Inc', beneficiaryRfc: 'XEXX010101000' };

  it('500.00 USD at 18.50, kept by the bank line: Moneda USD, TipCamb 18.5 and Monto 500.00', async () => {
    const e = await typed('2026-05-06', [{ account: f.cuentas['6100'], debit: '9250.00' }, { account: gl.dollars, credit: '9250.00', usd: '500.00', rate: '18.5' }]);
    const input: EntryTraceInput = { bankAccountId: bank.dollars, method: 'transfer', ...abroad };
    expect(await refusal(e.id, { ...input, currency: 'USD', exchangeRate: '18.6', foreignAmount: '500.00' })).toBe('entry.trace.currency_differs');
    await record(e.id, input);
    const [node] = await nodesOf('05', e.number);
    expect(node).toContain('Monto="500.00" Moneda="USD" TipCamb="18.5"/>');
    expect(node).toContain('BancoDestNal="999" BancoDestExt="Synthetic Bank NA"');
    // The same trace, stated in full, finds it: the zeros of the column are not another value.
    expect((await record(e.id, { ...input, currency: 'usd', exchangeRate: '18.50', foreignAmount: '500' })).outcome).toBe('unchanged');
  }, 90_000);

  it('typed in pesos alone, the person states it and it must give the pesos of the entry', async () => {
    const e = await typed('2026-05-07', [{ account: f.cuentas['6100'], debit: '9250.00' }, { account: gl.dollars, credit: '9250.00' }]);
    const input: EntryTraceInput = { bankAccountId: bank.dollars, method: 'transfer', ...abroad };
    expect(await refusal(e.id, input)).toBe('error.FX_BANK_CURRENCY_MISMATCH');
    expect(await refusal(e.id, { ...input, currency: 'USD', exchangeRate: '18.5', foreignAmount: '501' })).toBe('entry.trace.currency_not_the_entry');
    await record(e.id, { ...input, currency: 'USD', exchangeRate: '18.5', foreignAmount: '500' });
    expect((await nodesOf('05', e.number))[0]).toContain('Monto="500.00" Moneda="USD" TipCamb="18.5"/>');
  }, 90_000);
});

describe('another means of payment', () => {
  it('a commission of the bank: OtrMetodoPago with the c_MetPagos code the person gives', async () => {
    const e = await typed('2026-06-03', [{ account: f.cuentas['6100'], debit: '116.00' }, { account: gl.operating, credit: '116.00' }], 'bank_fee');
    expect(untraced(await month('06'), e.number)[0]).toContain(`entry trace record ${e.number} `);
    const input: EntryTraceInput = { bankAccountId: bank.operating, method: 'other', satMethod: '99', ...BANK };
    expect(await refusal(e.id, { ...input, satMethod: '03' })).toBe('entry.trace.sat_method');
    expect(await refusal(e.id, { ...input, satMethod: '28' })).toBe('entry.trace.sat_method');
    await record(e.id, input);
    expect(await nodesOf('06', e.number)).toEqual([
      '<PLZ:OtrMetodoPago MetPagoPol="99" Fecha="2026-06-03" Benef="Banco Sintetico SA" RFC="BSI010101AB3" Monto="116.00" Moneda="MXN"/>',
    ]);
  }, 90_000);
});

describe('where the command does not apply, the finding does not propose it', () => {
  it('a source with a record of its own, three bank accounts, and money that comes back to its account', async () => {
    const run = await typed('2026-07-01', [{ account: f.cuentas['6100'], debit: '10.00' }, { account: gl.operating, credit: '10.00' }], 'pay_run_payment');
    const three = await typed('2026-07-02', [
      { account: gl.savings, debit: '10.00' }, { account: gl.dollars, debit: '10.00' }, { account: gl.operating, credit: '20.00' },
    ]);
    const back = await typed('2026-07-03', [{ account: gl.operating, debit: '10.00' }, { account: gl.operating, credit: '10.00' }]);
    const r = await month('07');
    const out: EntryTraceInput = { bankAccountId: bank.operating, method: 'other', satMethod: '99', ...BANK };
    for (const [e, key] of [[run, 'has_source'], [three, 'two_banks'], [back, 'no_net']] as const) {
      const [said] = untraced(r, e.number);
      expect(said, key).toBeDefined();
      expect(said, key).not.toContain('entry trace record');
      expect(await refusal(e.id, out)).toBe(`entry.trace.${key}`);
    }
  }, 90_000);
});
