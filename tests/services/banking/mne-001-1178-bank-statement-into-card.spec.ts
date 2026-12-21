import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizarExtracto } from '../../../src/services/banking/bank-statement-service.js';
import { leerExtracto } from '../../../src/services/banking/parsers/index.js';
import type { ExtractoLeido } from '../../../src/services/banking/parsers/tipos.js';
import { t } from '../../../src/i18n/index.js';
import { AppError, ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-1178 (#97) · A BANK STATEMENT DOES NOT ENTER A CREDIT CARD.
//
// A card statement is stored in the card's frame, the debt positive
// (MNE-001-1154), and the reconciliation of a credit-card account reads it so.
// A bank statement (an OFX <STMTRS>, a CSV, a camt.053, an MT940) declares no
// card and is written in the holder's frame, money held positive: on develop
// it entered a credit-card account as it came, with an asset's sign, and a
// purchase of 64.15 lowered the debt it raised. Only a statement that declares
// itself a card's (today an OFX or QFX <CCSTMTRS>) enters a card; anything else
// is refused by key, naming the account and the format, before anything is
// written. The files are the synthetic fixtures under tests/fixtures/bank and
// a CSV written here; they are read with the real readers, as the CLI reads
// them.
// ============================================================

const KEY = 'error.VALIDATION_ERROR.bank_statement.not_card_statement';
const FIXTURES = path.resolve(__dirname, '../../fixtures/bank');
const CARD = { account_name: 'Lakeside Card', currency_code: 'USD', account_type: 'credit-card' };

const fixture = (name: string): ExtractoLeido => leerExtracto(readFileSync(path.join(FIXTURES, name)));

const CSV = [
  'fecha,descripcion,importe,saldo',
  '2026-11-04,COMPRA PAPELERIA,-100.00,-100.00',
  '2026-11-15,PAGO A LA TARJETA,250.00,150.00',
  '',
].join('\n');

function refusal(read: ExtractoLeido): AppError {
  try {
    normalizarExtracto(read, CARD, null, {});
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected a refusal');
}

describe('MNE-001-1178 · normalizarExtracto refuses a bank statement in a credit-card account', () => {
  it('an OFX <STMTRS> (a checking statement) is refused by key, naming the account and the format', () => {
    const read = fixture('lakeside-checking-2026-11.ofx');
    expect(read.formato).toBe('ofx');
    expect(read.accountType).toBeUndefined();

    const err = refusal(read);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.statusCode).toBe(422);
    expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format: 'ofx' } });
    expect(t(KEY, err.messageKey!.params!, 'en')).toBe(
      'The file is an OFX bank account statement (<STMTRS>), not a credit card statement, and "Lakeside Card" ' +
        'is a credit-card account: its lines are written as money held, and in a card they would enter with ' +
        'the sign of an asset, a purchase lowering the debt it raises. Only a statement that declares itself ' +
        'a card’s, an OFX or QFX <CCSTMTRS>, enters a credit-card account. Nothing was imported.'
    );
    expect(t(KEY, err.messageKey!.params!, 'es')).toBe(
      'El archivo es un estado de cuenta bancaria OFX (<STMTRS>), no un estado de tarjeta de crédito, y ' +
        '«Lakeside Card» es una cuenta de tipo credit-card: sus líneas están escritas como dinero que se tiene, ' +
        'y en una tarjeta entrarían con el signo de un activo, una compra bajando la deuda que sube. Sólo entra ' +
        'a una cuenta credit-card un estado que se declara de tarjeta, un <CCSTMTRS> de OFX o QFX. No se importó nada.'
    );
  });

  it('a QFX <STMTRS> is refused the same way, as QFX', () => {
    const err = refusal(fixture('lakeside-checking-2026-10.qfx'));
    expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format: 'qfx' } });
  });

  it('a CSV is refused by key, naming the account and CSV', () => {
    const read = leerExtracto(CSV);
    expect(read.formato).toBe('csv');

    const err = refusal(read);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format: 'csv' } });
    expect(t(KEY, err.messageKey!.params!, 'en')).toMatch(/^The file is a CSV bank statement, not a credit card statement, and "Lakeside Card"/);
    expect(t(KEY, err.messageKey!.params!, 'es')).toMatch(/^El archivo es un estado de cuenta bancaria CSV, no un estado de tarjeta de crédito, y «Lakeside Card»/);
  });

  it('a camt.053 and an MT940 are refused too, each named by its format', () => {
    for (const [format, shown, article] of [['camt053', 'camt.053', 'a'], ['mt940', 'MT940', 'an']] as const) {
      const read: ExtractoLeido = {
        formato: format,
        moneda: 'USD',
        saldoInicial: '0',
        saldoFinal: '-100.00',
        lineas: [{ fecha: '2026-11-04', importe: '-100.00', descripcion: 'COMPRA', crudo: {} }],
        avisos: [],
      };
      const err = refusal(read);
      expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format } });
      expect(t(KEY, err.messageKey!.params!, 'en')).toContain(`is ${article} ${shown} bank statement,`);
      expect(t(KEY, err.messageKey!.params!, 'es')).toContain(`bancaria ${shown},`);
    }
  });

  it('the OFX card statement (<CCSTMTRS>) still enters the card, debt positive', () => {
    const n = normalizarExtracto(fixture('lakeside-card-2026-11.ofx'), CARD, null, {});
    expect(n.saldoInicial).toBe('600.0000');
    expect(n.saldoFinal).toBe('492.5000');
  });

  it('the same CSV still enters a checking account', () => {
    const n = normalizarExtracto(leerExtracto(CSV), { ...CARD, account_type: 'checking' }, null, {});
    expect(n.saldoFinal).toBe('150.0000');
  });
});
