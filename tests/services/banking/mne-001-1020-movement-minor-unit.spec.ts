import { describe, it, expect } from 'vitest';
import { refuseMovementFinerThanMinorUnit } from '../../../src/services/banking/bank-statement-service.js';
import { t } from '../../../src/i18n/index.js';
import { AppError, ValidationError } from '../../../src/utils/errors.js';
import type { LineaLeida } from '../../../src/services/banking/parsers/tipos.js';

// ============================================================
// MNE-001-1020 (#1066) · A STATEMENT MOVEMENT FINER THAN THE MINOR UNIT OF ITS
// ACCOUNT'S CURRENCY IS REFUSED AT IMPORT.
//
// Since PR #1123 the treasury skips such a movement as `finer-than-minor-unit`,
// so a file with a fee of -348.1234 entered whole and that fee never reached
// the books. The importer now refuses the file, by key, naming the movement,
// its line in the file, its date, the amount and the currency. The decimals
// are the currency's own (`minorUnitDecimals`): MXN and USD 2, JPY 0, KWD 3.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.bank_movement_minor_unit';

const line = (date: string, amount: string, fileLine?: number, ofx = false): LineaLeida => ({
  fecha: date,
  importe: amount,
  descripcion: 'movimiento',
  crudo: fileLine === undefined ? {} : ofx ? { __line: fileLine } : { __linea: fileLine },
});

const account = (currency: string) => ({ account_name: `Operativa ${currency}`, currency_code: currency });

function refusal(lines: LineaLeida[], currency: string, file = 'febrero.csv'): AppError {
  try {
    refuseMovementFinerThanMinorUnit(lines, account(currency), file);
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected a refusal');
}

describe('MNE-001-1020 · refuseMovementFinerThanMinorUnit', () => {
  it('a peso movement of -348.1234 is refused, naming movement 2, line 3 of the file, its date, the amount and MXN', () => {
    const err = refusal([line('2026-02-03', '1000.00', 2), line('2026-02-18', '-348.1234', 3)], 'MXN');
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.statusCode).toBe(422);
    expect(err.messageKey).toEqual({
      key: KEY,
      params: {
        file: 'febrero.csv', row: 2, line: 3, date: '2026-02-18', amount: '-348.1234',
        currency: 'MXN', decimals: 2, account: 'Operativa MXN',
      },
    });
    expect(t(KEY, err.messageKey!.params!, 'en')).toBe(
      'febrero.csv: movement 2 (line 3), dated 2026-02-18, states -348.1234, finer than the minor unit of MXN ' +
        '(2 decimals), the currency of the account "Operativa MXN". Nothing was imported: the books post MXN at ' +
        'its minor unit, so this movement would never reach them. Correct the amount in the file, or ask the bank ' +
        'for the statement again, and import it again.'
    );
    expect(t(KEY, err.messageKey!.params!, 'es')).toBe(
      'febrero.csv: el movimiento 2 (renglón 3), del 2026-02-18, trae -348.1234, más fino que la unidad mínima ' +
        'de MXN (2 decimales), la moneda de la cuenta «Operativa MXN». No se importó nada: los libros registran ' +
        'MXN a su unidad mínima, así que ese movimiento nunca llegaría a ellos. Corrige el importe en el archivo, ' +
        'o pide de nuevo el estado al banco, e impórtalo otra vez.'
    );
  });

  it('cents, and four decimals that are trailing zeros, enter in pesos', () => {
    expect(() =>
      refuseMovementFinerThanMinorUnit([line('2026-02-18', '-348.12'), line('2026-02-19', '-348.1200')], account('MXN'), 'f.csv')
    ).not.toThrow();
  });

  it('a reader that keeps no line (camt.053) still names the movement', () => {
    const err = refusal([line('2026-02-18', '0.005')], 'MXN', 'febrero.xml');
    expect(err.messageKey!.params).toMatchObject({ row: 1, line: 'none' });
    expect(t(KEY, err.messageKey!.params!, 'en')).toMatch(/^febrero\.xml: movement 1, dated 2026-02-18, states 0\.005,/);
  });

  it('a dollar account takes cents of a dollar and refuses 12.345, naming USD and the OFX line', () => {
    expect(() => refuseMovementFinerThanMinorUnit([line('2026-10-02', '-12.34', 40, true)], account('USD'), 'f.ofx')).not.toThrow();
    const err = refusal([line('2026-10-02', '-12.345', 40, true)], 'USD', 'f.ofx');
    expect(err.messageKey!.params).toMatchObject({ amount: '-12.345', currency: 'USD', decimals: 2, line: 40 });
  });

  it('a yen account takes no decimals: 1500.00 enters, 1500.50 is refused', () => {
    expect(() => refuseMovementFinerThanMinorUnit([line('2026-02-18', '1500.00')], account('JPY'), 'f.csv')).not.toThrow();
    expect(refusal([line('2026-02-18', '1500.50')], 'JPY').messageKey!.params).toMatchObject({ currency: 'JPY', decimals: 0 });
  });

  it('a dinar account takes three decimals: 1.234 enters, 1.2345 is refused', () => {
    expect(() => refuseMovementFinerThanMinorUnit([line('2026-02-18', '1.234')], account('KWD'), 'f.csv')).not.toThrow();
    expect(refusal([line('2026-02-18', '1.2345')], 'KWD').messageKey!.params).toMatchObject({ currency: 'KWD', decimals: 3 });
  });

  it('the first finer movement is the one named', () => {
    const err = refusal([line('2026-02-01', '1.001', 2), line('2026-02-02', '2.002', 3)], 'MXN');
    expect(err.messageKey!.params).toMatchObject({ row: 1, amount: '1.001' });
  });
});
