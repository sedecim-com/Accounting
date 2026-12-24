import { describe, it, expect, vi } from 'vitest';
import type pg from 'pg';
import { pueDueAfterMonth, statedPaymentMethod } from '../../../src/services/ar/invoice-payment-method.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { t } from '../../../src/i18n/index.js';

// ============================================================
// MNE-001-1334 (#1531) · THE METHOD OF A SALE, WITHOUT A DATABASE
//
// RMF 2026 rule 2.7.1.39: a PUE is collected whole by the last day of the
// month its CFDI is issued in. The day itself is in time.
// ============================================================

const books = (country: string, standard: string): pg.PoolClient => ({
  query: vi.fn(async () => ({ rows: [{ incorporation_country: country, accounting_standard: standard }] })),
}) as unknown as pg.PoolClient;
const mexican = () => books('MX', 'mx_nif');
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(ValidationError);
  return (e as ValidationError).messageKey;
};

describe('what an invoice states', () => {
  it.each([['PUE', 'PUE'], ['PPD', 'PPD'], [' ppd ', 'PPD']])('%j is %s', async (typed, method) => {
    expect(await statedPaymentMethod(mexican(), 'e', typed)).toBe(method);
  });

  it.each([undefined, null, '', '  '])('%j is no answer on Mexican books, and the refusal says both and the rules', async (typed) => {
    const said = (await refusal(statedPaymentMethod(mexican(), 'e', typed)))!;
    expect(said.key).toBe('error.VALIDATION_ERROR.invoice.payment_method_missing');
    for (const lang of ['en', 'es'] as const) {
      const text = t(said.key, {}, lang);
      for (const part of ['--payment-method PUE', '--payment-method PPD', 'cfdi_metodo_pago', '2.7.1.32', '2.7.1.39']) expect(text).toContain(part);
    }
  });

  it('another word is refused with the two it takes', async () => {
    expect(await refusal(statedPaymentMethod(mexican(), 'e', 'contado')))
      .toEqual({ key: 'error.VALIDATION_ERROR.invoice.payment_method_unknown', params: { value: 'contado', allowed: 'PUE, PPD' } });
  });

  it('other books store nothing, and refuse one that is stated', async () => {
    expect(await statedPaymentMethod(books('US', 'us_gaap'), 'e', undefined)).toBeNull();
    expect((await refusal(statedPaymentMethod(books('US', 'us_gaap'), 'e', 'PUE')))?.key)
      .toBe('error.VALIDATION_ERROR.invoice.payment_method_not_mexican');
  });
});

describe('a PUE due after its month', () => {
  const late = (method: string | null, date: string, due: string) =>
    pueDueAfterMonth({ invoice_number: 'INV-1', cfdi_metodo_pago: method, invoice_date: date, due_date: due });

  it.each([
    ['PUE', '2026-07-20', '2026-07-31', null],
    ['PUE', '2026-07-20', '2026-08-01', '2026-07-31'],
    ['PUE', '2028-02-10', '2028-03-01', '2028-02-29'],
    ['PUE', '2026-12-31', '2027-01-02', '2026-12-31'],
    ['PPD', '2026-07-20', '2026-09-03', null],
    [null, '2026-07-20', '2026-09-03', null],
  ])('%s of %s due on %s: last day %s', (method, date, due, lastDay) => {
    expect(late(method, date, due)?.lastDay ?? null).toBe(lastDay);
  });

  it('the notice names the invoice, both days, the rule and the command that changes it', () => {
    const notice = late('PUE', '2026-07-20', '2026-09-03')!;
    for (const lang of ['en', 'es'] as const) {
      const text = t('ar.invoice.pue_due_after_month', { ...notice }, lang);
      for (const part of ['INV-1', '2026-09-03', '2026-07-31', 'RMF 2026, 2.7.1.39', 'invoice edit INV-1 --payment-method PPD']) expect(text).toContain(part);
    }
  });
});
