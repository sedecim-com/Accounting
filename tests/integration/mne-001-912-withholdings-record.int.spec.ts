import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerFilingRecordCommand } from '../../src/cli/filing-record-command.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { periodFiledRecord } from '../../src/services/accounting/period-filed-record.js';
import { filedReturnInForce, recordFiledReturn } from '../../src/services/fiscal/filed-returns.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-912, part 2 (#1321) · THE MONTH'S REMITTANCE OF WITHHOLDINGS IS THE
// THIRD OBLIGATION OF THE RECORD OF FILED RETURNS (migration 408)
//
// March: 1,066.67 of IVA and 1,000.00 of ISR withheld on fees of 10,000.00.
// A return is filed in whole pesos (CFF art. 20), so it remits 1,067.00 and
// 1,000.00: 2,067.00. Its amendment remits 200.00 more of ISR, 2,267.00, and
// pays that difference with its own capture line. Every return is invented.
//
// April is filed in one submission, as the SAT's monthly return allows: IVA,
// ISR and withholdings under one operation number and one capture line. June
// is every monthly return of an IEPS taxpayer, and the numbers mistyped on it.
// ============================================================

let f: Fixture;
let email: string;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

async function cli(name: 'record' | 'correct', flags: Record<string, string | undefined>, extra: string[] = []) {
  const r: { exitCode?: number; out: string; err: string } = { out: '', err: '' };
  const [write, writeErr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerFilingRecordCommand(p, {
      palette: plain, shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'filing', name,
      ...Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : [`--${k}=${v}`])),
      ...extra, '-e', f.entityId, '-t', f.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return { ...r, row: r.exitCode === 0 ? (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0] : null };
}

const MARCH = {
  form: 'withholdings', period: '2026-03', 'filed-on': '2026-04-17', acuse: 'OP-SYN-RET0301', 'capture-line': 'LC-SYN-RET0301',
  payable: '2067.00', 'withheld-vat': '1067.00', paid: '2067.00', 'paid-on': '2026-04-17',
};
const kept = async () => (await query<{ n: string }>(
  `SELECT count(*)::text AS n FROM filed_tax_returns WHERE entity_id = $1 AND obligation = 'withholdings'`, [f.entityId])).rows[0].n;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-912 · withholdings record', { taxRegime: '601' });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('filing record --form withholdings', () => {
  it('a rehearsal writes nothing; the run keeps March with its date, its amount and the part that is IVA', async () => {
    const dry = await cli('record', MARCH, ['--json', '--dry-run']);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(await kept()).toBe('0');

    // March's IVA return is another obligation of the same month, with its own acuse.
    const iva = await cli('record', { ...MARCH, form: 'iva', acuse: 'OP-SYN-IVA0301', payable: '900.00', 'withheld-vat': undefined,
      paid: undefined, 'paid-on': undefined }, ['--json']);
    expect(iva.exitCode, iva.err).toBe(0);
    expect(iva.row).toMatchObject({ form: 'iva', withheld_vat: null });

    const r = await cli('record', MARCH, ['--json']);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.row).toMatchObject({
      form: 'withholdings', period: '2026-03', return_type: 'original', filed_on: '2026-04-17', acuse: 'OP-SYN-RET0301',
      payable: '2067.00', in_favor: '0.00', withheld_vat: '1067.00', paid: '2067.00', paid_on: '2026-04-17', credits: '',
    });
    const scope = entityScope(f.tenantId, f.entityId);
    expect(await filedReturnInForce(scope, 'withholdings', '2026-03')).toMatchObject({
      acknowledgementNumber: 'OP-SYN-RET0301', amountPayable: '2067.00', withheldVatPayable: '1067.00',
    });
    expect((await filedReturnInForce(scope, 'iva_monthly', '2026-03'))?.withheldVatPayable).toBeNull();

    // `period reopen` names it with the month's other returns.
    const period = (await query<{ id: string }>(
      `SELECT id FROM fiscal_periods WHERE entity_id = $1 AND start_date = '2026-03-01' LIMIT 1`, [f.entityId])).rows[0];
    expect((await periodFiledRecord(scope, period.id)).filed_returns.map((x) => x.obligation)).toEqual(['iva_monthly', 'withholdings']);
  }, 60_000);

  it('filing correct replaces it, and states the whole month again', async () => {
    const r = await cli('correct', { ...MARCH, 'filed-on': '2026-05-04', acuse: 'OP-SYN-RET0302', 'capture-line': 'LC-SYN-RET0302',
      replaces: 'OP-SYN-RET0301', payable: '2267.00', paid: '200.00', 'paid-on': '2026-05-04' }, ['--json']);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.row).toMatchObject({ return_type: 'amended', replaces: 'OP-SYN-RET0301', payable: '2267.00', withheld_vat: '1067.00', credits_left_out: '' });
    expect(await kept()).toBe('2');
  });

  it('refuses a balance in favour and a credit, and the table refuses them too', async () => {
    const april = { ...MARCH, period: '2026-04', 'filed-on': '2026-05-17', acuse: 'OP-SYN-RET0401', 'paid-on': '2026-05-17' };
    const inFavor = await cli('record', { ...april, payable: undefined, 'in-favor': '10.00', 'withheld-vat': '0', paid: undefined, 'paid-on': undefined });
    expect([inFavor.exitCode, inFavor.err]).toEqual([4, expect.stringContaining('LIVA art. 1o.-A')]);
    const credit = await cli('record', { ...april, credit: 'OP-SYN-RET0301:1.00' });
    expect(credit.exitCode).toBe(4);
    expect(await kept()).toBe('2');

    const insert = (obligation: string, payable: string, inFavour: string, withheld: string | null) => query(
      `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, filed_on, acknowledgement_number,
                                      amount_payable, balance_in_favor, withheld_vat_payable)
       VALUES ($1, $2, '2026-04-01', 'original', '2026-05-17', 'OP-SYN-RAW', $3, $4, $5)`,
      [f.entityId, obligation, payable, inFavour, withheld]);
    const refusal = /filed_tax_return_withheld_vat_is_stated/;
    await expect(insert('withholdings', '100.00', '0', null), 'the IVA part is always stated').rejects.toThrow(refusal);
    await expect(insert('withholdings', '100.00', '0', '100.01'), 'and is part of the total').rejects.toThrow(refusal);
    await expect(insert('withholdings', '0', '5.00', '0'), 'no balance in favour').rejects.toThrow(refusal);
    await expect(insert('iva_monthly', '100.00', '0', '1.00'), 'only a remittance states it').rejects.toThrow(refusal);
    await expect(insert('iva_annual', '100.00', '0', null)).rejects.toThrow(/filed_tax_returns_obligation_check/);
  });

  it('one operation number serves the IVA, the ISR and the withholdings of a submission, and each name finds its own tax', async () => {
    const ALL = { period: '2026-04', 'filed-on': '2026-05-17', acuse: 'OP-SYN-ALL0401' };
    const forms = {
      iva: { ...ALL, form: 'iva', 'in-favor': '900.00' },
      isr: { ...ALL, form: 'isr', payable: '500.00', paid: '500.00', 'paid-on': '2026-05-17', 'capture-line': 'LC-SYN-ALL0401' },
      withholdings: { ...MARCH, ...ALL, 'paid-on': '2026-05-17', 'capture-line': 'LC-SYN-ALL0401' },
    };
    const together = ['--json', '--same-submission'];
    for (const [name, flags] of Object.entries(forms)) {
      const r = await cli('record', flags, name === 'iva' ? ['--json'] : together);
      expect(r.exitCode, `${name}: ${r.err}`).toBe(0);
      expect(r.row).toMatchObject({ acuse: 'OP-SYN-ALL0401', period: '2026-04' });
    }
    const scope = entityScope(f.tenantId, f.entityId);
    const inForce = async () => Object.fromEntries(await Promise.all((['iva_monthly', 'isr_provisional', 'withholdings'] as const).map(
      async (o) => { const x = await filedReturnInForce(scope, o, '2026-04'); return [o, `${x?.acknowledgementNumber} ${x?.amountPayable} ${x?.balanceInFavor}`]; })));
    expect(await inForce()).toEqual({
      iva_monthly: 'OP-SYN-ALL0401 0.00 900.00', isr_provisional: 'OP-SYN-ALL0401 500.00 0.00', withholdings: 'OP-SYN-ALL0401 2067.00 0.00',
    });

    // The same tax with the same number is still one return, whatever its month; so is an amendment with its original's number.
    for (const flags of [forms.isr, forms.withholdings]) {
      const again = await cli('record', { ...flags, period: '2026-05', 'filed-on': '2026-06-17', 'paid-on': '2026-06-17' });
      expect([again.exitCode, again.err]).toEqual([6, expect.stringContaining('OP-SYN-ALL0401 is already recorded for this tax of the entity')]);
    }
    const itself = await cli('correct', { ...forms.withholdings, replaces: 'OP-SYN-ALL0401' });
    expect(itself.exitCode).toBe(6);

    // One amended submission of the IVA and the withholdings: each replaces the return of its own tax, and the ISR stays.
    const amended = { 'filed-on': '2026-06-01', acuse: 'OP-SYN-ALL0402', replaces: 'OP-SYN-ALL0401' };
    const iva = await cli('correct', { ...forms.iva, ...amended, 'in-favor': '800.00' }, ['--json']);
    expect(iva.exitCode, iva.err).toBe(0);
    const ret = await cli('correct', { ...forms.withholdings, ...amended, payable: '2267.00', paid: '200.00', 'paid-on': '2026-06-01' }, together);
    expect(ret.exitCode, ret.err).toBe(0);
    expect(await inForce()).toEqual({
      iva_monthly: 'OP-SYN-ALL0402 0.00 800.00', isr_provisional: 'OP-SYN-ALL0401 500.00 0.00', withholdings: 'OP-SYN-ALL0402 2267.00 0.00',
    });

    // May's IVA credits the balance the IVA return of that number left, and no other row of it.
    const may = await cli('record', { form: 'iva', period: '2026-05', 'filed-on': '2026-06-17', acuse: 'OP-SYN-IVA0501', payable: '100.00',
      credit: 'OP-SYN-ALL0402:800.00' }, ['--json']);
    expect(may.exitCode, may.err).toBe(0);
    const source = await query(
      `SELECT s.obligation, s.acknowledgement_number AS ack, s.balance_in_favor::text AS balance, c.amount::text AS amount
         FROM filed_tax_return_credits c JOIN filed_tax_returns s ON s.id = c.source_return_id WHERE c.entity_id = $1`, [f.entityId]);
    expect(source.rows).toEqual([{ obligation: 'iva_monthly', ack: 'OP-SYN-ALL0402', balance: '800.00', amount: '800.00' }]);
  }, 60_000);

  it('every monthly return is kept, and a number typed on the wrong one is refused', async () => {
    const june = { period: '2026-06', 'filed-on': '2026-07-17' };
    const ALL = { ...june, acuse: 'OP-SYN-ALL0601', 'capture-line': 'LC-SYN-ALL0601' };
    const ok = async (flags: Record<string, string | undefined>, extra: string[] = []) => {
      const r = await cli('record', flags, ['--json', ...extra]);
      expect(r.exitCode, r.err).toBe(0);
      return r.row;
    };
    const refused = async (flags: Record<string, string | undefined>, text: string, extra: string[] = []) => {
      const r = await cli('record', flags, extra);
      expect([r.exitCode, r.err]).toEqual([4, expect.stringContaining(text)]);
    };
    await ok({ ...ALL, form: 'iva', payable: '900.00' });

    // The IVA's number typed on the ISR: refused until the person says it is one submission, and then only if it is.
    const isr = { ...ALL, form: 'isr', payable: '500.00' };
    await refused(isr, 'OP-SYN-ALL0601 is already the iva_monthly return of 2026-06');
    await refused({ ...isr, 'filed-on': '2026-07-16' }, 'recorded with 2026-07-17; this return says 2026-07-16', ['--same-submission']);
    await refused({ ...isr, 'capture-line': 'LC-SYN-OTHER' }, 'recorded with LC-SYN-ALL0601; this return says LC-SYN-OTHER', ['--same-submission']);
    await refused({ ...isr, period: '2026-05' }, 'recorded with 2026-06; this return says 2026-05', ['--same-submission']);
    await refused({ ...isr, acuse: 'OP-SYN-ALL0610' }, 'No other return of this entity has the operation number OP-SYN-ALL0610', ['--same-submission']);
    await ok(isr, ['--same-submission']);
    await ok({ ...ALL, form: 'withholdings', payable: '300.00', 'withheld-vat': '100.00' }, ['--same-submission']);
    expect(await ok({ ...ALL, form: 'ieps', payable: '80.00' }, ['--same-submission'])).toMatchObject({ form: 'ieps', payable: '80.00' });

    // The DIOT and the electronic accounting are submissions of their own, and state no amount.
    await refused({ ...june, form: 'diot', acuse: 'OP-SYN-ALL0601' }, 'always a submission of its own', ['--same-submission']);
    await ok({ ...june, form: 'diot', acuse: 'OP-SYN-DIOT0601' });
    expect(await ok({ ...june, form: 'e-accounting', acuse: 'OP-SYN-CE0601' })).toMatchObject({ form: 'e-accounting', payable: '0.00', paid: null });

    const period = (await query<{ id: string }>(
      `SELECT id FROM fiscal_periods WHERE entity_id = $1 AND start_date = '2026-06-01' LIMIT 1`, [f.entityId])).rows[0];
    expect((await periodFiledRecord(entityScope(f.tenantId, f.entityId), period.id)).filed_returns.map((x) => x.obligation))
      .toEqual(['diot', 'e_accounting', 'ieps_monthly', 'isr_provisional', 'iva_monthly', 'withholdings']);
    await expect(query(
      `INSERT INTO filed_tax_returns (entity_id, obligation, period, return_type, filed_on, acknowledgement_number, amount_payable)
       VALUES ($1, 'diot', '2026-07-01', 'original', '2026-08-17', 'OP-SYN-RAW-DIOT', 1)`, [f.entityId]))
      .rejects.toThrow(/filed_tax_return_informative_pays_nothing/);
  }, 60_000);

  it('two returns written at once under one number do not pass each other', async () => {
    const july = { period: '2026-07', 'filed-on': '2026-08-17', acuse: 'OP-SYN-RACE', payable: '10.00' };
    const done = await Promise.allSettled((['iva_monthly', 'isr_provisional'] as const).map((obligation) =>
      recordFiledReturn(entityScope(f.tenantId, f.entityId), {
        obligation, period: july.period, filedOn: july['filed-on'], acknowledgementNumber: july.acuse, amountPayable: july.payable,
      })));
    expect(done.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});
