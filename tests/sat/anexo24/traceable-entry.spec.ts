import { describe, it, expect } from 'vitest';
import {
  moneyAccountsOf, moneyLegsOf, movementOf, takesOwnTrace, traceCommandFor, transferredLeg, type MoneyLine,
} from '../../../src/services/sat/anexo24/traceable-entry.js';

// ============================================================
// MNE-001-1285 (#1532) · how an entry with no payment behind it moved the
// money, read from its lines: the reading `entry trace record` refuses by and
// the journal file proposes that command by. The figures are synthetic.
// ============================================================

const line = (account: string, over: Partial<MoneyLine>): MoneyLine => ({
  account_id: account, code: account, debit_amount: null, credit_amount: null, currency_code: null,
  foreign_debit: null, foreign_credit: null, exchange_rate: null, ...over,
});
const MONEY = new Set(['A', 'B', 'C']);
const legs = (...lines: MoneyLine[]) => moneyLegsOf(lines, MONEY);
const usd = (over: Partial<MoneyLine>): Partial<MoneyLine> => ({ currency_code: 'USD', exchange_rate: '18.5', ...over });

describe('the money accounts an entry moved', () => {
  it('one leg per money account, positive when the money went out, and nothing for the rest', () => {
    const r = legs(line('A', { credit_amount: '100' }), line('X', { debit_amount: '70' }), line('A', { debit_amount: '30' }));
    expect(r.map((l) => [l.accountId, l.netOut.toFixed(2), l.foreign])).toEqual([['A', '70.00', null]]);
  });

  it('the foreign amount and rate the lines keep; two rates give the one of the whole', () => {
    const [one] = legs(line('A', usd({ credit_amount: '9250', foreign_credit: '500' })));
    expect([one.foreign?.currency, one.foreign?.amount.toFixed(), one.foreign?.rate.toFixed()]).toEqual(['USD', '500', '18.5']);
    const [two] = legs(
      line('A', usd({ credit_amount: '1850', foreign_credit: '100' })),
      line('A', usd({ credit_amount: '1900', foreign_credit: '100', exchange_rate: '19' }))
    );
    expect([two.foreign?.amount.toFixed(), two.foreign?.rate.toFixed()]).toEqual(['200', '18.75']);
  });

  it('a line in pesos beside one in dollars keeps no single currency', () => {
    const [r] = legs(line('A', usd({ credit_amount: '1850', foreign_credit: '100' })), line('A', { credit_amount: '10' }));
    expect(r.foreign).toBeNull();
  });
});

describe('the money accounts of an entry, today and in a refund (MNE-001-1251)', () => {
  const both = [line('D', { debit_amount: '50' }), line('C', { credit_amount: '50' })];
  const of = (source_type: string | null, undoes: string | null = null) => [...moneyAccountsOf({ source_type, undoes }, both, MONEY)];

  it('a refund by its own side, whichever account is of a bank today, and its mirror by the other', () => {
    expect(of('vendor_credit_refund')).toEqual(['D']);
    expect(of('credit_note_refund')).toEqual(['C']);
    expect(of(null, 'vendor_credit_refund')).toEqual(['C']);
    expect(of(null, 'credit_note_refund')).toEqual(['D']);
  });

  it('any other entry by the accounts of today', () => {
    for (const [source, undoes] of [[null, null], ['bank_fee', null], [null, 'bank_fee'], ['vendor_payment', null]] as const) {
      expect(of(source, undoes)).toEqual([...MONEY]);
    }
  });
});

describe('the movement', () => {
  it('out, in, and between two of ours', () => {
    expect(movementOf(legs(line('A', { credit_amount: '5' })))).toMatchObject({ direction: 'out' });
    expect(movementOf(legs(line('A', { debit_amount: '5' })))).toMatchObject({ direction: 'in' });
    expect(movementOf(legs(line('B', { debit_amount: '5' }), line('A', { credit_amount: '5' }))))
      .toMatchObject({ direction: 'own', from: { accountId: 'A' }, to: { accountId: 'B' } });
  });

  it('what one node cannot tell', () => {
    const why = (...l: MoneyLine[]) => { const m = movementOf(legs(...l)); return m.direction === null ? m.why : m.direction; };
    expect(why(line('X', { debit_amount: '5' }))).toBe('no_bank');
    expect(why(line('A', { debit_amount: '5' }), line('A', { credit_amount: '5' }))).toBe('no_net');
    expect(why(line('A', { credit_amount: '5' }), line('B', { credit_amount: '5' }))).toBe('two_banks');
    expect(why(line('A', { credit_amount: '9' }), line('B', { debit_amount: '5' }), line('C', { debit_amount: '4' }))).toBe('two_banks');
  });

  it('between own accounts, what arrived when the bank kept a charge; between two currencies, what left', () => {
    const [from, to] = legs(line('A', { credit_amount: '1005.80' }), line('B', { debit_amount: '1000' }));
    expect(transferredLeg(from, to, true)).toBe(to);
    expect(transferredLeg(from, to, false)).toBe(from);
    const [even, other] = legs(line('A', { credit_amount: '10' }), line('B', { debit_amount: '10' }));
    expect(transferredLeg(even, other, true)).toBe(even);
  });
});

describe('the entries the command takes, and the line the finding prints', () => {
  const entry = (over = {}) => ({ entry_number: 'JE-2026-00012', source_type: null, is_reversal: false, ...over });
  const out = legs(line('A', { credit_amount: '5' }));

  it('typed ones and the five sources that register no payment; never a mirror', () => {
    for (const s of [null, 'bank_fee', 'bank_interest', 'bank_reconciliation', 'credit_note_refund', 'vendor_credit_refund']) {
      expect(takesOwnTrace(s, false), String(s)).toBe(true);
      expect(takesOwnTrace(s, true), String(s)).toBe(false);
    }
    for (const s of ['vendor_payment', 'customer_payment', 'pay_run_payment', 'bill']) expect(takesOwnTrace(s, false), s).toBe(false);
  });

  it('names the flags of its direction', () => {
    expect(traceCommandFor(entry(), out, MONEY)).toContain('entry trace record JE-2026-00012 --bank <cuenta> --method <transfer|check|other> --beneficiary');
    expect(traceCommandFor(entry(), legs(line('A', { debit_amount: '5' })), MONEY)).toContain('--payer-bank <clave>');
    expect(traceCommandFor(entry(), legs(line('A', { credit_amount: '5' }), line('B', { debit_amount: '5' })), MONEY)).toContain('--to-own-account');
  });

  it('is not proposed where the command would refuse: another source, no single movement, or no registered bank account', () => {
    expect(traceCommandFor(entry({ source_type: 'pay_run_payment' }), out, MONEY)).toBeUndefined();
    expect(traceCommandFor(entry({ is_reversal: true }), out, MONEY)).toBeUndefined();
    expect(traceCommandFor(entry(), [], MONEY)).toBeUndefined();
    expect(traceCommandFor(entry(), out, new Set(['B']))).toBeUndefined();
    expect(traceCommandFor(entry({ source_type: 'credit_note_refund' }), out, new Set(['B']), true)).toContain('entry trace record');
    expect(traceCommandFor(entry(), legs(line('A', { credit_amount: '5' }), line('B', { debit_amount: '5' })), new Set(['A']))).toBeUndefined();
  });
});
