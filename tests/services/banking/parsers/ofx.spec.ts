import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readOfx } from '../../../../src/services/banking/parsers/ofx.js';
import { textIn, ValidationError } from '../../../../src/utils/errors.js';

// ============================================================
// MNE-001-340 (#124, J1·13) · the OFX/QFX reader.
//
// The two fixtures are HAND-BUILT and ANONYMIZED: the exact structure a US
// retail bank exports (OFX 1.02 SGML with Intuit's QFX elements, and OFX 2.2
// XML), with fake names, the public test routing number 123456780, a fake
// account number and fake FITIDs.
// ============================================================

const FIXTURES = path.resolve(__dirname, '../../../fixtures/bank');
const OCTOBER_QFX = readFileSync(path.join(FIXTURES, 'lakeside-checking-2026-10.qfx'));
const NOVEMBER_OFX = readFileSync(path.join(FIXTURES, 'lakeside-checking-2026-11.ofx'));

/** A minimal SGML statement around the given transactions. */
function sgml(transactions: string, tail = '</BANKTRANLIST>\n<LEDGERBAL>\n<BALAMT>10.00\n<DTASOF>20261031\n</LEDGERBAL>\n</STMTRS>\n</STMTTRNRS>\n</BANKMSGSRSV1>\n</OFX>\n'): string {
  return (
    'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\n\n<OFX>\n<BANKMSGSRSV1>\n<STMTTRNRS>\n<TRNUID>0\n<STMTRS>\n' +
    '<CURDEF>USD\n<BANKACCTFROM>\n<BANKID>123456780\n<ACCTID>11112222\n<ACCTTYPE>CHECKING\n</BANKACCTFROM>\n' +
    '<BANKTRANLIST>\n<DTSTART>20261001\n<DTEND>20261031\n' +
    transactions +
    tail
  );
}

function refusal(run: () => unknown): ValidationError {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return e as ValidationError;
  }
  throw new Error('expected a refusal');
}

describe('readOfx · OFX 1.02 SGML with Intuit elements (QFX)', () => {
  const statement = readOfx(OCTOBER_QFX, { format: 'qfx' });

  it('reads the statement header: account, currency, period and the ledger balance, and no opening balance', () => {
    expect(statement).toMatchObject({
      formato: 'qfx',
      cuentaDeclarada: '000004829173',
      moneda: 'USD',
      periodoInicio: '2026-10-01',
      periodoFin: '2026-10-31',
      saldoFinal: '7806.22',
    });
    // OFX carries no opening balance: the reader does not invent one.
    expect(statement.saldoInicial).toBeUndefined();
    expect(statement.avisos).toEqual([]);
  });

  it('reads every transaction with its FITID as the native reference, signed as the bank writes it', () => {
    expect(statement.lineas).toHaveLength(11);
    expect(statement.lineas.map((l) => l.importe)).toEqual([
      '4250.00', '-86.42', '-1450.00', '-132.18', '-200.00', '-57.30',
      '-500.00', '4250.00', '-1875.00', '-12.00', '0.87',
    ]);
    // 3,618.25 + 4,187.97 = 7,806.22, the ledger balance of the file.
    const sum = statement.lineas.reduce((acc, l) => acc + Math.round(Number(l.importe) * 100), 0);
    expect(sum).toBe(418797);
    expect(statement.lineas[0]).toMatchObject({
      fecha: '2026-10-01',
      referencia: '202610010461829304411',
      tipo: 'DIRECTDEP',
      descripcion: 'ACME PAYROLL SVC DIRECT DEP PPD ID: 9000012345',
    });
    expect(new Set(statement.lineas.map((l) => l.referencia)).size).toBe(11);
  });

  it('decodes entities, keeps the check number and the bank row in crudo', () => {
    expect(statement.lineas[5].descripcion).toBe('PINE & OAK HARDWARE POS PURCHASE 10/13 SPRINGFIELD OR');
    expect(statement.lineas[2]).toMatchObject({ descripcion: 'CHECK 1042', tipo: 'CHECK' });
    expect(statement.lineas[2].crudo).toMatchObject({ CHECKNUM: '1042', FITID: '202610050461829304413' });
    expect(statement.lineas[2].crudo.__line).toEqual(expect.any(Number));
  });
});

describe('readOfx · OFX 2.2 XML', () => {
  const statement = readOfx(NOVEMBER_OFX, { format: 'ofx' });

  it('reads the same structure written as XML', () => {
    expect(statement).toMatchObject({
      formato: 'ofx',
      cuentaDeclarada: '000004829173',
      moneda: 'USD',
      periodoInicio: '2026-10-31',
      periodoFin: '2026-11-30',
      saldoFinal: '12787.42',
    });
    expect(statement.lineas).toHaveLength(10);
    expect(statement.lineas.slice(0, 2).map((l) => l.referencia)).toEqual([
      '202610310461829304420',
      '202610310461829304421',
    ]);
    expect(statement.lineas[4]).toMatchObject({ fecha: '2026-11-06', importe: '-1450.00', descripcion: 'CHECK 1043' });
  });
});

describe('readOfx · the grammar', () => {
  it('an SGML element with no value does not swallow the elements after it', () => {
    const read = readOfx(
      sgml('<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>-5.00\n<FITID>A1\n<MEMO>\n<NAME>CORNER CAFE\n</STMTTRN>\n'),
      { format: 'ofx' }
    );
    expect(read.lineas).toEqual([
      expect.objectContaining({ fecha: '2026-10-03', importe: '-5.00', referencia: 'A1', descripcion: 'CORNER CAFE' }),
    ]);
  });

  it("keeps the bank's local date: an evening posting with a negative offset stays on its day", () => {
    const read = readOfx(
      sgml('<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261031200000.000[-5:EST]\n<DTAVAIL>20261101\n<TRNAMT>-5.00\n<FITID>A1\n<NAME>X\n</STMTTRN>\n'),
      { format: 'ofx' }
    );
    expect(read.lineas[0]).toMatchObject({ fecha: '2026-10-31', fechaValor: '2026-11-01' });
  });

  it('accepts the decimal comma the specification allows', () => {
    const read = readOfx(
      sgml('<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>-1250,50\n<FITID>A1\n<NAME>X\n</STMTTRN>\n'),
      { format: 'ofx' }
    );
    expect(read.lineas[0].importe).toBe('-1250.50');
  });

  it('refuses a truncated file by key: half a statement would enter with the whole balance', () => {
    const cut = sgml('<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>-5.00\n<FITID>A1\n', '');
    expect(refusal(() => readOfx(cut, { format: 'ofx' })).messageKey?.key).toBe(
      'error.VALIDATION_ERROR.bank_ofx.truncated'
    );
    const half = OCTOBER_QFX.subarray(0, Math.floor(OCTOBER_QFX.length / 2));
    expect(refusal(() => readOfx(half, { format: 'qfx' })).messageKey?.key).toBe(
      'error.VALIDATION_ERROR.bank_ofx.truncated'
    );
  });

  it('refuses a closing tag that closes nothing, by key', () => {
    const stray = sgml('</STMTTRN>\n');
    const e = refusal(() => readOfx(stray, { format: 'ofx' }));
    expect(e.messageKey).toMatchObject({ key: 'error.VALIDATION_ERROR.bank_ofx.malformed', params: { tag: 'STMTTRN' } });
  });

  it('refuses what is not OFX and a statement of no bank account, by key', () => {
    expect(refusal(() => readOfx('fecha,importe\n', { format: 'ofx' })).messageKey?.key).toBe(
      'error.VALIDATION_ERROR.bank_ofx.not_ofx'
    );
    expect(refusal(() => readOfx('', { format: 'ofx' })).messageKey?.key).toBe('error.VALIDATION_ERROR.bank_ofx.empty');
    const failed =
      '<OFX>\n<BANKMSGSRSV1>\n<STMTTRNRS>\n<TRNUID>0\n<STATUS>\n<CODE>2000\n<SEVERITY>ERROR\n' +
      '<MESSAGE>Try again later\n</STATUS>\n</STMTTRNRS>\n</BANKMSGSRSV1>\n</OFX>\n';
    expect(refusal(() => readOfx(failed, { format: 'ofx' })).messageKey).toMatchObject({
      key: 'error.VALIDATION_ERROR.bank_ofx.no_statement',
      params: { code: '2000', message: 'Try again later' },
    });
  });

  it('warns of a line without FITID and of a FITID the file repeats: neither can be deduplicated by it', () => {
    const read = readOfx(
      sgml(
        '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>-5.00\n<NAME>NO ID\n</STMTTRN>\n' +
          '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261004\n<TRNAMT>-6.00\n<FITID>R1\n<NAME>A\n</STMTTRN>\n' +
          '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261005\n<TRNAMT>-7.00\n<FITID>R1\n<NAME>B\n</STMTTRN>\n'
      ),
      { format: 'ofx' }
    );
    expect(read.lineas).toHaveLength(3);
    expect(read.lineas[0].referencia).toBeUndefined();
    expect(read.avisos).toHaveLength(2);
    expect(read.avisos.map((w) => textIn(w, 'en')).join(' ')).toMatch(/FITID/);
    expect(read.avisos.map((w) => textIn(w, 'en')).join(' ')).toMatch(/R1/);
  });

  it('carries a REPLACE or DELETE correction with the FITID it names, for the importer to apply (MNE-001-1155)', () => {
    const read = readOfx(
      sgml(
        '<STMTTRN>\n<TRNTYPE>POS\n<DTPOSTED>20261003\n<TRNAMT>-45.00\n<FITID>P1\n<NAME>CAFE\n</STMTTRN>\n' +
          '<STMTTRN>\n<TRNTYPE>POS\n<DTPOSTED>20261003\n<TRNAMT>-54.00\n<FITID>P2\n<CORRECTFITID>P1\n' +
          '<CORRECTACTION>REPLACE\n<NAME>CAFE\n</STMTTRN>\n' +
          '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261004\n<TRNAMT>-6.00\n<FITID>X1\n<CORRECTFITID>Q9\n' +
          '<CORRECTACTION>delete\n<NAME>GONE\n</STMTTRN>\n'
      ),
      { format: 'ofx' }
    );
    expect(read.lineas.map((l) => l.correction)).toEqual([
      undefined,
      { action: 'REPLACE', target: 'P1' },
      { action: 'DELETE', target: 'Q9' },
    ]);
    expect(read.avisos).toEqual([]);
  });

  it('keeps a correction it cannot apply as a line of its own, and warns', () => {
    const read = readOfx(
      sgml(
        '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>-5.00\n<FITID>A1\n<CORRECTFITID>Z1\n' +
          '<CORRECTACTION>MERGE\n<NAME>X\n</STMTTRN>\n' +
          '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261004\n<TRNAMT>-7.00\n<FITID>A2\n<CORRECTACTION>REPLACE\n' +
          '<NAME>Y\n</STMTTRN>\n'
      ),
      { format: 'ofx' }
    );
    expect(read.lineas).toHaveLength(2);
    expect(read.lineas.every((l) => l.correction === undefined)).toBe(true);
    expect(read.avisos).toHaveLength(2);
    expect(textIn(read.avisos[0], 'en')).toMatch(/MERGE of Z1/);
    expect(textIn(read.avisos[1], 'en')).toMatch(/REPLACE of none/);
  });

  it('skips a line whose amount cannot be read and says so', () => {
    const read = readOfx(
      sgml('<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261003\n<TRNAMT>abc\n<FITID>A1\n<NAME>X\n</STMTTRN>\n'),
      { format: 'ofx' }
    );
    expect(read.lineas).toEqual([]);
    expect(read.avisos).toHaveLength(1);
  });
});

// ============================================================
// MNE-001-1154 · a credit card statement (CCSTMTRS) is read, in the card's
// own frame. The fixture is HAND-BUILT: fake card number (…8842), fake FITIDs,
// fake merchants. OFX writes a card from the holder's view (a purchase is a
// negative TRNAMT, the debt a negative BALAMT; unverified against the
// specification): the reader stores it as the card prints it, debt positive,
// which is what the reconciliation of a liability expects (`enMarcoDelMayor`).
// ============================================================

describe('readOfx · a credit card statement (CCSTMTRS), MNE-001-1154', () => {
  const card = readOfx(readFileSync(path.join(FIXTURES, 'lakeside-card-2026-11.ofx')), { format: 'ofx' });

  it('is read, not refused: the declared card account, the period and the debt as a positive balance', () => {
    expect(card).toMatchObject({
      formato: 'ofx',
      accountType: 'credit-card',
      cuentaDeclarada: '9999000000008842',
      moneda: 'USD',
      periodoInicio: '2026-11-01',
      periodoFin: '2026-11-30',
      saldoFinal: '492.50',
    });
    expect(card.saldoInicial).toBeUndefined();
    expect(card.avisos).toEqual([]);
  });

  it('a charge of 100.00 raises the debt and a payment of 250.00 lowers it: opposite signs, each with its FITID', () => {
    expect(card.lineas.map((l) => [l.referencia, l.importe, l.tipo])).toEqual([
      ['2026110488420001', '100.00', 'debit'],
      ['2026111588420002', '-250.00', 'credit'],
      ['2026112288420003', '42.50', 'debit'],
    ]);
    // The bank's own type stays in the raw line.
    expect(card.lineas[1].crudo).toMatchObject({ TRNTYPE: 'PAYMENT', TRNAMT: '250.00' });
  });

  it('a bank account statement keeps the holder frame and declares no account type', () => {
    const bank = readOfx(NOVEMBER_OFX, { format: 'ofx' });
    expect(bank.accountType).toBeUndefined();
    expect(bank.lineas[0].importe).toBe('-12.00');
  });
});
