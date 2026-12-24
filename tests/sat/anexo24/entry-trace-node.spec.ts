import { describe, it, expect } from 'vitest';
import { paymentOfTrace, rastroDePago } from '../../../src/services/sat/anexo24/polizas-service.js';
import { polizaConDineroSinRastro } from '../../../src/services/sat/anexo24/polizas-invariantes.js';
import { encrypt } from '../../../src/utils/encryption.js';

// ============================================================
// MNE-001-595 (#612) · the payment node of a typed bank entry, from the
// trace `entry trace record` kept: the entry's date, the bank line's amount,
// our bank account's CLABE and code, and the beneficiary and RFC that were
// typed. And the remedy the panel's `warn` now names. Every row is synthetic;
// the figures are the month spec's computers, written by hand.
// ============================================================

type BankAccount = NonNullable<Parameters<typeof rastroDePago>[2]>;
type Trace = Parameters<typeof paymentOfTrace>[0];

const OUR_CLABE = '012180000000001111';
const TO_ACCOUNT = '014180000000002228';
const ENTRY = { entry_number: 'JE-2025-00012', entry_date: '2025-12-01' };
const passThrough = (raw: string): string => raw;

const bank: BankAccount = {
  id: 'ba-1', account_name: 'BBVA Operativa MXN', gl_account_id: 'gl-1111', sat_bank_code: '012', bank_name: 'BBVA México',
  clabe_encrypted: encrypt(OUR_CLABE), clabe_last4: '1111', account_number_encrypted: null, account_number_last4: null, bank_is_foreign: false, currency_code: 'MXN',
};

const trace = (over: Partial<Trace> = {}): Trace => ({
  id: 'tr-1', journal_entry_id: 'je-1', bank_account_id: 'ba-1', method: 'transfer', check_number: null,
  cuenta_destino: TO_ACCOUNT, banco_destino_sat: '014', banco_destino_extranjero: null,
  direction: 'out', to_bank_account_id: null, payer_account: null, payer_bank_code: null, payer_foreign_bank: null,
  sat_method_code: null, currency_code: 'MXN', exchange_rate: null, foreign_amount: null,
  beneficiario: 'Equipos Sinteticos SA de CV', beneficiario_rfc: 'ESI010101AB1', ...over,
});

describe('a typed bank entry with its trace goes out with its node (MNE-001-595)', () => {
  it('a transfer: our CLABE and bank as the origin, the typed destination, the bank line amount', () => {
    const r = rastroDePago(paymentOfTrace(trace(), ENTRY, '36000.0000'), 'sale', bank, passThrough, ENTRY.entry_number);
    expect(r.motivo).toBeUndefined();
    expect(r.pago).toEqual({
      clase: 'transferencia', ctaOri: OUR_CLABE, bancoOriNal: '012', bancoDestNal: '014', ctaDest: TO_ACCOUNT,
      fecha: '2025-12-01', benef: 'Equipos Sinteticos SA de CV', rfc: 'ESI010101AB1', monto: '36000.00', moneda: 'MXN',
    });
  });

  it('a cheque: its number, our bank as the issuer and our account as the origin', () => {
    const r = rastroDePago(
      paymentOfTrace(trace({ method: 'check', check_number: '000123', cuenta_destino: null, banco_destino_sat: null }), ENTRY, '580.0000'),
      'sale', bank, passThrough, ENTRY.entry_number
    );
    expect(r.pago).toEqual({
      clase: 'cheque', num: '000123', banEmisNal: '012', ctaOri: OUR_CLABE, fecha: '2025-12-01',
      benef: 'Equipos Sinteticos SA de CV', rfc: 'ESI010101AB1', monto: '580.00', moneda: 'MXN',
    });
  });

  it('a bank account with no c_Banco code leaves it out and names the account, as for a payment', () => {
    const r = rastroDePago(paymentOfTrace(trace(), ENTRY, '36000.0000'), 'sale', { ...bank, sat_bank_code: null }, passThrough, ENTRY.entry_number);
    expect(r.pago).toBeUndefined();
    expect(r.missingOnBankAccount).toContain('BBVA Operativa MXN');
  });
});

describe('the remedy of a typed bank entry with no trace names `entry trace record`', () => {
  const remedy = 'entry trace record JE-2025-00012 --bank <cuenta>';
  const typed = {
    numUnIdenPol: 'JE-2025-00012', motivo: 'el asiento toca una cuenta de banco', withoutRegisteredPayment: true,
    entryTraceRecord: `${remedy} --method <transfer|check> --beneficiary <nombre> --beneficiary-rfc <rfc> --reason <motivo>`,
  };

  it('under warn it is said with the warning, and under block with the blocking finding', () => {
    const [warned] = polizaConDineroSinRastro([typed], 'warn');
    expect(warned).toMatchObject({ severity: 'warning' });
    expect(warned.detalle).toContain(`Dale su rastro con su evidencia (\`${typed.entryTraceRecord}\`) y vuelve a generar.`);
    const [blocked] = polizaConDineroSinRastro([typed], 'block');
    expect(blocked).toMatchObject({ severity: 'blocking' });
    expect(blocked.detalle).toContain(remedy);
  });

  it('an entry the command would refuse is not sent to it', () => {
    const { entryTraceRecord: _none, ...fee0 } = typed;
    const [fee] = polizaConDineroSinRastro([fee0], 'warn');
    expect(fee.detalle).not.toContain('entry trace record');
  });
});
