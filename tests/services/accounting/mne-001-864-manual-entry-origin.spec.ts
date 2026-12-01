import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../../src/services/accounting/posting.js', () => ({ createJournalEntry: vi.fn() }));
vi.mock('../../../src/services/accounting/validation.js', () => ({ validateJournalEntry: vi.fn() }));

import {
  assertLineOrigin,
  checkDraftDocument,
  createDraftEntry,
  parseEntryDocument,
  resolveLineOrigins,
  type DraftLineInput,
} from '../../../src/services/accounting/journal-entry-service.js';
import { normalizarPayload } from '../../../src/services/accounting/batch-service.js';
import { parseCsvEntradas } from '../../../src/services/accounting/entry-import-service.js';
import { query } from '../../../src/database/connection.js';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { validateJournalEntry } from '../../../src/services/accounting/validation.js';
import { ValidationError } from '../../../src/utils/errors.js';

// MNE-001-864 (#1066) · a hand entry keeps its foreign origin (NIF B-15).
// By hand: USD 10,000.00 × 18.50 = 185,000.00; USD 2.50 × 4.25 = 10.625, half
// a cent that goes up to 10.63; USD 33.35 × 17.1141 = 570.755235 → 570.76.

const mockQuery = query as unknown as Mock;
const mockCreate = createJournalEntry as unknown as Mock;
const mockValidate = validateJournalEntry as unknown as Mock;
const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const USD = { currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' };
const loan = (functional = '185000.00', origin: Partial<DraftLineInput> = USD): DraftLineInput[] => [
  { account: '1112', debit: functional, ...origin },
  { account: '2510', credit: functional, ...origin },
];
const refusal = (f: () => void): { en: string; es: string } => {
  try { f(); } catch (e) { const v = e as ValidationError; return { en: v.message, es: v.localized('es') }; }
  throw new Error('no refusal');
};

beforeEach(() => {
  mockQuery.mockReset();
  mockCreate.mockReset();
  mockValidate.mockReset();
  mockValidate.mockResolvedValue({ isValid: true, errors: [], warnings: [] });
});

describe('assertLineOrigin · the functional amount is origin × rate, to the minor unit', () => {
  it('accepts the loan, a line with no origin, and a functional amount with trailing zeros', () => {
    expect(() => assertLineOrigin(loan(), 'MXN')).not.toThrow();
    expect(() => assertLineOrigin(loan('185000.0000'), 'MXN')).not.toThrow();
    expect(() => assertLineOrigin([{ debit: '100.00' }, { credit: '100.00', currency: null, foreign_amount: '', exchange_rate: undefined }], 'MXN')).not.toThrow();
  });

  it('refuses a cent of difference, with the three figures, in English and in Spanish', () => {
    expect(refusal(() => assertLineOrigin(loan('185000.01'), 'MXN'))).toEqual({
      en: 'Line 1: 10000.00 USD at 18.50 is 185000.00 MXN, rounded half-up to the minor unit, but the line states 185000.01. The amount in the books is the foreign amount times its rate: correct one of the three.',
      es: 'Renglón 1: 10000.00 USD a 18.50 son 185000.00 MXN, con redondeo al alza desde la mitad a la unidad mínima, pero el renglón dice 185000.01. El importe en libros es el importe de origen por su tipo de cambio: corrige uno de los tres.',
    });
  });

  it('rounds half-up at the cent: 10.625 is 10.63, and 570.755235 is 570.76', () => {
    const one = (functional: string, foreign_amount: string, exchange_rate: string) => () =>
      assertLineOrigin([{ debit: functional, currency: 'USD', foreign_amount, exchange_rate }], 'MXN');
    expect(one('10.63', '2.50', '4.25')).not.toThrow();
    expect(one('10.62', '2.50', '4.25')).toThrow(/is 10\.63 MXN/);
    expect(one('570.76', '33.35', '17.1141')).not.toThrow();
    expect(one('570.75', '33.35', '17.1141')).toThrow(/is 570\.76 MXN/);
  });

  it('judges by the functional currency: a yen ledger books 10,000.00 dollars at 150.255 as 1,502,550', () => {
    expect(() => assertLineOrigin([{ debit: '1502550', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '150.255' }], 'JPY')).not.toThrow();
  });

  it('refuses an origin stated in part, naming on line 2 what is missing', () => {
    const lines = [{ debit: '185000.00' }, { credit: '185000.00', currency: 'USD', exchange_rate: '' }];
    expect(refusal(() => assertLineOrigin(lines, 'MXN'))).toEqual({
      en: 'Line 2: a line in another currency states its currency, its amount in that currency and its exchange rate together; foreign_amount, exchange_rate is missing. Give the three, or none for a line in the currency of the books.',
      es: 'Renglón 2: un renglón en otra moneda dice juntos su moneda, su importe en esa moneda y su tipo de cambio; falta foreign_amount, exchange_rate. Da los tres, o ninguno si el renglón está en la moneda de los libros.',
    });
    expect(() => assertLineOrigin([{ debit: '185000.00', foreign_amount: '10000.00', exchange_rate: '18.50' }], 'MXN')).toThrow(/^Line 1: .*; currency is missing/);
  });

  it('refuses what is not a currency, and the currency of the books', () => {
    expect(refusal(() => assertLineOrigin(loan('185000.00', { ...USD, currency: 'usd' }), 'MXN'))).toEqual({
      en: 'Line 1: "usd" is not a currency code. Write the three capital letters of ISO 4217, e.g. USD or EUR.',
      es: 'Renglón 1: "usd" no es una clave de moneda. Escribe las tres letras mayúsculas de ISO 4217, por ejemplo USD o EUR.',
    });
    expect(refusal(() => assertLineOrigin(loan('185000.00', { ...USD, currency: 'MXN' }), 'MXN'))).toEqual({
      en: 'Line 1: MXN is the currency of the books, so the line has no foreign origin. Leave out the currency, the foreign amount and the exchange rate.',
      es: 'Renglón 1: MXN es la moneda de los libros, así que el renglón no tiene origen en otra moneda. Quita la moneda, el importe de origen y el tipo de cambio.',
    });
  });

  it('refuses a foreign amount finer than its own minor unit, negative or with a separator', () => {
    expect(refusal(() => assertLineOrigin(loan('185000.09', { ...USD, foreign_amount: '10000.005' }), 'MXN'))).toEqual({
      en: 'Line 1: "10000.005" is not an amount of USD. Write a positive number with at most 2 decimals and no thousands separator.',
      es: 'Renglón 1: "10000.005" no es un importe en USD. Escribe un número positivo con 2 decimales como máximo y sin separador de miles.',
    });
    for (const foreign_amount of ['-10000.00', '10,000.00', '0']) {
      expect(() => assertLineOrigin(loan('185000.00', { ...USD, foreign_amount }), 'MXN')).toThrow(/is not an amount of USD/);
    }
  });

  it('refuses a rate that is not a positive number of at most ten decimals', () => {
    expect(refusal(() => assertLineOrigin(loan('185000.00', { ...USD, exchange_rate: '18,50' }), 'MXN'))).toEqual({
      en: 'Line 1: "18,50" is not an exchange rate. Write a positive number with at most 10 decimals, e.g. 18.50.',
      es: 'Renglón 1: "18,50" no es un tipo de cambio. Escribe un número positivo con 10 decimales como máximo, por ejemplo 18.50.',
    });
    for (const exchange_rate of ['0', '-18.50', '18.12345678901']) {
      expect(() => assertLineOrigin(loan('185000.00', { ...USD, exchange_rate }), 'MXN')).toThrow(/is not an exchange rate/);
    }
  });
});

describe('the doors hand the origin to the engine', () => {
  const account = (id: string) => ({ rows: [{ id, code: id, is_active: true, is_header: false }] });

  it('entry create: the dollars take the side of the line, and the functional currency is read once', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ functional_currency: 'MXN' }] })
      .mockResolvedValueOnce(account('acc-bank'))
      .mockResolvedValueOnce(account('acc-loan'));
    mockCreate.mockResolvedValue({ id: 'e1' });
    await createDraftEntry({ entityId: ENTITY, createdBy: 'u1', date: '2026-08-10', lines: loan() });
    expect(mockCreate.mock.calls[0][4]).toEqual([
      expect.objectContaining({ account_id: 'acc-bank', debit_amount: '185000.00', currency_code: 'USD', foreign_debit: '10000.00', foreign_credit: null, exchange_rate: '18.50' }),
      expect.objectContaining({ account_id: 'acc-loan', credit_amount: '185000.00', currency_code: 'USD', foreign_debit: null, foreign_credit: '10000.00', exchange_rate: '18.50' }),
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('entry create refuses a wrong product before resolving any account', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ functional_currency: 'MXN' }] });
    await expect(createDraftEntry({ entityId: ENTITY, createdBy: 'u1', date: '2026-08-10', lines: loan('185000.01') })).rejects.toThrow(/^Line 1: 10000\.00 USD at 18\.50 is 185000\.00 MXN/);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('entry check and the dry run judge the same lines, origin included, with no query more', async () => {
    const period = { rows: [{ id: 'p8', period_name: 'August 2026', status: 'open', functional_currency: 'MXN' }] };
    mockQuery.mockResolvedValueOnce(period).mockResolvedValueOnce(account('acc-bank')).mockResolvedValueOnce(account('acc-loan'));
    await checkDraftDocument({ entityId: ENTITY, createdBy: '', date: '2026-08-10', lines: loan() });
    expect(mockValidate.mock.calls[0][1]).toEqual([
      expect.objectContaining({ line_number: 1, currency_code: 'USD', foreign_debit: '10000.00', foreign_credit: null, exchange_rate: '18.50' }),
      expect.objectContaining({ line_number: 2, currency_code: 'USD', foreign_debit: null, foreign_credit: '10000.00', exchange_rate: '18.50' }),
    ]);
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce(period);
    await expect(checkDraftDocument({ entityId: ENTITY, createdBy: '', date: '2026-08-10', lines: loan('185000.01') })).rejects.toThrow(ValidationError);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('the REST lines: no query for an entry in the currency of the books, one for an entry with an origin', async () => {
    expect(await resolveLineOrigins(ENTITY, [{ debit: '100.00' }, { credit: '100.00' }])).toEqual([
      { currency_code: null, foreign_debit: null, foreign_credit: null, exchange_rate: null },
      { currency_code: null, foreign_debit: null, foreign_credit: null, exchange_rate: null },
    ]);
    expect(mockQuery).not.toHaveBeenCalled();
    mockQuery.mockResolvedValue({ rows: [{ functional_currency: 'MXN' }] });
    expect((await resolveLineOrigins(ENTITY, loan()))[1]).toEqual({ currency_code: 'USD', foreign_debit: null, foreign_credit: '10000.00', exchange_rate: '18.50' });
    await expect(resolveLineOrigins(ENTITY, [{ debit: 'abc', ...USD }])).rejects.toThrow(/but the line states abc/);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });
});

describe('the documents state the origin per line', () => {
  it('entry create --file: currency (or currency_code), foreign_amount and exchange_rate, as text or as JSON numbers', () => {
    const doc = parseEntryDocument(JSON.stringify({
      date: '2026-08-10',
      lines: [
        { account: '1112', debit: '185000.00', currency: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' },
        { account: '2510', credit: '185000.00', currency_code: 'USD', foreign_amount: 10000, exchange_rate: 18.5 },
        { account: '6100', debit: '1.00' },
      ],
    }));
    expect(doc.lines[0]).toMatchObject(USD);
    expect(doc.lines[1]).toMatchObject({ currency: 'USD', foreign_amount: '10000', exchange_rate: '18.5' });
    expect(doc.lines[2]).toMatchObject({ currency: undefined, foreign_amount: undefined, exchange_rate: undefined });
  });

  it('entry import, ndjson: the same keys reach the draft', () => {
    const draft = normalizarPayload(ENTITY, 'u1', { date: '2026-08-10', lines: [{ account: '1112', debit: '185000.00', ...USD }, { account: 2510, credit: 185000, currency_code: 'USD', foreign_amount: 10000, exchange_rate: 18.5 }] });
    expect(draft.lines[0]).toMatchObject(USD);
    expect(draft.lines[1]).toMatchObject({ currency: 'USD', foreign_amount: '10000', exchange_rate: '18.5' });
    expect(() => normalizarPayload(ENTITY, 'u1', { date: '2026-08-10', lines: [{ account: '1112', debit: '1.00', currency: 840 }] })).toThrow(ValidationError);
  });

  it('entry import, csv: three optional columns after the line description; an empty cell is no origin', () => {
    const lot = parseCsvEntradas([
      'entry_key,entry_date,description,account_code,debit,credit,line_description,currency,foreign_amount,exchange_rate',
      'L1,2026-08-10,USD loan,1112,185000.00,,received,USD,10000.00,18.50',
      'L1,2026-08-10,USD loan,2510,,185000.00,loan,,,',
      'L2,2026-08-10,pesos,6100,10.00,,',
      'L2,2026-08-10,pesos,1110,,10.00',
    ].join('\n'));
    const lines = lot.filas.map((row) => (row.payload as { lines: DraftLineInput[] }).lines);
    expect(lines[0][0]).toMatchObject(USD);
    expect(lines[0][1]).toMatchObject({ currency: null, foreign_amount: null, exchange_rate: null });
    expect(lines[1][1]).toMatchObject({ credit: '10.00', currency: null, foreign_amount: null, exchange_rate: null });
    expect(lot.invalidas).toBe(0);
  });
});
