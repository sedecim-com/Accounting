import { describe, it, expect } from 'vitest';
import { completeMonthsBeforeSale, firstCompleteMonth } from '../../../src/services/assets/tax-months.js';
import { booksOf, type ScheduleRow } from '../../../src/services/assets/asset-book-diff.js';

// MNE-001-1354 (#1778) · LISR art. 31, first paragraph: «el número de meses
// completos del ejercicio en los que el bien haya sido utilizado».

describe('firstCompleteMonth — the first month used whole', () => {
  it.each([
    ['2026-03-20', '2026-03-01', '2026-04-01'], // the panel put the books on day 1; it was used from the 20th
    ['2026-03-01', '2026-03-01', '2026-03-01'], // from day 1 that month counts
    ['2026-03-02', '2026-03-02', '2026-04-01'],
    ['2026-02-10', '2026-05-15', '2026-06-01'], // bought in February, in service in May
    ['2026-02-10', '2026-05-01', '2026-05-01'],
    ['2026-12-31', '2026-12-01', '2027-01-01'], // over the end of the year
  ])('acquired %s, books from %s: tax from %s', (acquired, started, first) => {
    expect(firstCompleteMonth(acquired, started)).toBe(first);
  });
});

describe('completeMonthsBeforeSale — the month of the sale counts only when it was used whole', () => {
  const rows = [{ month: '2026-05' }, { month: '2026-06' }];
  it('leaves June out for a sale on the 15th or the 29th, and keeps it on the 30th', () => {
    expect(completeMonthsBeforeSale(rows, '2026-06-15')).toEqual([{ month: '2026-05' }]);
    expect(completeMonthsBeforeSale(rows, '2026-06-29')).toEqual([{ month: '2026-05' }]);
    expect(completeMonthsBeforeSale(rows, '2026-06-30')).toEqual(rows);
    expect(completeMonthsBeforeSale(rows, null)).toEqual(rows);
  });
});

describe('booksOf — a first month only one of the two books has', () => {
  const row = (book: 'book' | 'tax', month: string, posted: boolean, expense = '100.00'): ScheduleRow => ({
    asset_id: 'a', asset_number: 'AF-1', asset_name: 'x', month, book, posted, expense, idx: null, total: null, tax_from: '2026-04',
  });

  it('with the books posted, March is not a missing month of the tax book, and an old tax row on it is not read', () => {
    const books = booksOf([row('book', '2026-03', true), row('book', '2026-04', true), row('tax', '2026-03', false), row('tax', '2026-04', false)], 'book')!;
    expect(books.missing).toEqual([]);
    expect([books.book.toFixed(2), books.tax.toFixed(2), books.months]).toEqual(['200.00', '100.00', 2]);
  });

  it('with the tax book posted, the March of the books is compared all the same', () => {
    const books = booksOf([row('tax', '2026-04', true), row('book', '2026-03', false), row('book', '2026-04', false)], 'tax')!;
    expect(books.missing).toEqual([]);
    expect([books.book.toFixed(2), books.tax.toFixed(2)]).toEqual(['200.00', '100.00']);
  });

  it('a month the tax book owes and has no row for is still missing', () => {
    expect(booksOf([row('book', '2026-04', true), row('book', '2026-05', true), row('tax', '2026-04', false)], 'book')!.missing).toEqual(['2026-05']);
  });
});
