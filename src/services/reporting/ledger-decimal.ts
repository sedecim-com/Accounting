import DecimalJs from 'decimal.js';

/**
 * The decimal the statements add up with: exact at the ledger's scale (MNE-001-1303).
 *
 * decimal.js rounds the result of every operation to 20 significant digits.
 * From 10,000,000,000,000,000.00 up that leaves fewer than the four decimals
 * of the ledger, so a total was rounded at each step and depended on the order
 * of the accounts: a balance that foots read as untied, and a gap was lost.
 * 40 digits leave 36 before the point, more than any sum of DECIMAL(19,4)
 * columns reaches. A statement only adds, subtracts and changes signs, so a
 * sum that never passed 20 digits is the same one here.
 *
 * NOTE: a constructor of its own and not `Decimal.set`, which would move the
 * divisions of the whole program: rates, taxes and depreciation.
 */
export const Decimal = DecimalJs.clone({ precision: 40 });
export type Decimal = DecimalJs;
