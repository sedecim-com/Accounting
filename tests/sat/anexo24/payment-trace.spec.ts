import { describe, it, expect } from 'vitest';
import { rastroDePago } from '../../../src/services/sat/anexo24/polizas-service.js';
import { polizaConDineroSinRastro } from '../../../src/services/sat/anexo24/polizas-invariantes.js';
import { encrypt } from '../../../src/utils/encryption.js';

// ============================================================
// The payment node of one voucher, without a database: what `rastroDePago`
// leaves out when a c_Banco code is missing, and the remedy the accountant
// reads for each cause. Every row is synthetic.
// ============================================================

type Payment = Parameters<typeof rastroDePago>[0];
type BankAccount = NonNullable<Parameters<typeof rastroDePago>[2]>;

const CLABE = '012180001234567895';
const ENTRY = 'JE-2026-0042';
/** Our entity: since #856 it names no payment node, so it is only looked for to be absent. */
const OURS = { nombre: 'Entidad de Prueba SA', rfc: 'EPR010101AB1' };
const passThrough = (raw: string): string => raw;

const payment = (over: Partial<Payment> = {}): Payment => ({
  payment_number: 'VPMT-2026-00007',
  payment_amount: '116.0000',
  payment_date: '2026-10-15',
  payment_method: 'spei',
  currency_code: 'MXN',
  exchange_rate: '1',
  bank_account_id: 'ba-1',
  check_number: null,
  cuenta_destino: '002180009876543210',
  banco_destino_sat: '002',
  banco_destino_extranjero: null,
  cuenta_origen: null,
  banco_origen_sat: null,
  banco_origen_extranjero: null,
  cfdi_uuid: null,
  contraparte: 'Fletes del Norte SA',
  contraparte_id: 'v-1',
  contraparte_rfc: 'FNO010101AB1',
  ...over,
});

const account = (over: Partial<BankAccount> = {}): BankAccount => ({
  id: 'ba-1',
  account_name: 'Operativa BBVA',
  gl_account_id: 'gl-1',
  sat_bank_code: '012',
  bank_name: 'BBVA México',
  clabe_encrypted: encrypt(CLABE),
  clabe_last4: CLABE.slice(-4),
  account_number_encrypted: null,
  account_number_last4: null,
  bank_is_foreign: false, currency_code: 'MXN',
  ...over,
});

/** MNE-001-502 · F of the plan: an own account at a foreign bank, no c_Banco code, no CLABE, a person marked it. */
const F_NUMBER = '000123456789';
const F_BANK = 'First Example Bank, N.A.';
const foreignAccount = (over: Partial<BankAccount> = {}): BankAccount =>
  account({
    id: 'ba-f', account_name: 'Cuenta en Nueva York', sat_bank_code: null, bank_name: F_BANK,
    clabe_encrypted: null, clabe_last4: null,
    account_number_encrypted: encrypt(F_NUMBER), account_number_last4: F_NUMBER.slice(-4),
    bank_is_foreign: true, currency_code: 'MXN', ...over,
  });

/** What the accountant reads: the motive from the service, the remedy from the invariant. */
function finding(
  p: Payment,
  direction: 'sale' | 'entra',
  bank: BankAccount | undefined
): { node: boolean; text: string } {
  const r = rastroDePago(p, direction, bank, passThrough, ENTRY);
  if (r.pago !== undefined) return { node: true, text: '' };
  const [h] = polizaConDineroSinRastro([
    {
      numUnIdenPol: ENTRY,
      motivo: r.motivo ?? '',
      ...(r.missingOnRecord !== undefined ? { missingOnRecord: r.missingOnRecord } : {}),
      ...(r.missingOnBankAccount !== undefined ? { missingOnBankAccount: r.missingOnBankAccount } : {}),
      ...(r.bankAccountFlag !== undefined ? { bankAccountFlag: r.bankAccountFlag } : {}),
      ...(r.completedBy !== undefined ? { completedBy: r.completedBy } : {}),
    },
  ]);
  return { node: false, text: h!.detalle };
}

/** What the capture command offered: a payment already registered is never sent back to it. */
const CAPTURE_REMEDY = 'payment create';
const ACCOUNT_REMEDY = 'bank account edit';

describe('a payment node without its c_Banco code: the remedy follows the cause', () => {
  it('complete, the node goes out with the three codes', () => {
    const check = rastroDePago(
      payment({ payment_method: 'check', check_number: '30001' }), 'sale', account(), passThrough, ENTRY
    );
    expect(check.pago).toMatchObject({ clase: 'cheque', banEmisNal: '012' });
    const transfer = rastroDePago(payment(), 'sale', account(), passThrough, ENTRY);
    expect(transfer.pago).toMatchObject({ clase: 'transferencia', bancoOriNal: '012', bancoDestNal: '002' });
    // #856: a vendor payment keeps naming the vendor, the party paid.
    expect(transfer.pago).toMatchObject({ benef: 'Fletes del Norte SA', rfc: 'FNO010101AB1' });
  });

  it.each([
    ['Cheque', 'BanEmisNal', payment({ payment_method: 'check', check_number: '30001' })],
    ['Transferencia', 'BancoOriNal', payment()],
  ] as const)('%s from a linked account without the code names that account', (node, attribute, p) => {
    const f = finding(p, 'sale', account({ sat_bank_code: null }));
    expect(f.node).toBe(false);
    expect(f.text).toContain(`el nodo ${node} exige ${attribute}`);
    expect(f.text).toContain('«Operativa BBVA» (id ba-1)');
    expect(f.text).toContain(`${ACCOUNT_REMEDY} <cuenta> --sat-bank-code`);
    expect(f.text).not.toContain('payment create');
  });

  it.each([
    ['Cheque', 'BanEmisNal', payment({ payment_method: 'check', check_number: '30001', bank_account_id: null })],
    ['Transferencia', 'BancoOriNal', payment({ bank_account_id: null })],
  ] as const)('%s of a payment with no bank account says so, and links one on the registered payment (MNE-001-569)', (node, attribute, p) => {
    const f = finding(p, 'sale', undefined);
    expect(f.node).toBe(false);
    expect(f.text).toContain(`el nodo ${node} exige ${attribute}`);
    expect(f.text).toContain('se registró sin cuenta bancaria');
    // There is no account to edit: the bank account is linked to the payment.
    expect(f.text).not.toContain(ACCOUNT_REMEDY);
    expect(f.text).toContain('`payment trace record VPMT-2026-00007 --bank <cuenta> --reason <motivo>`');
    expect(f.text).not.toContain(CAPTURE_REMEDY);
    expect(f.text).not.toContain('ningún comando');
    // Reversing and paying again leaves the month blocked: never prescribed.
    expect(f.text).not.toContain('payment reverse');
  });

  it('a customer transfer with no payer bank: completed on the registered receipt (MNE-001-570)', () => {
    const f = finding(
      payment({ payment_number: 'CPMT-2026-00003', cuenta_destino: null, banco_destino_sat: null }),
      'entra',
      account()
    );
    expect(f.node).toBe(false);
    expect(f.text).toContain('el nodo Transferencia exige BancoOriNal');
    expect(f.text).toContain('`receipt trace record CPMT-2026-00003 --payer-bank <clave> --reason <motivo>`');
    expect(f.text).not.toContain('payment create');
    expect(f.text).not.toContain('receipt record');
    expect(f.text).not.toContain('ningún comando');
  });

  // MNE-001-401 (#532): a foreign bank is declared as 999 with its name.
  it('a foreign destination bank goes out as 999 with its name in BancoDestExt', () => {
    const r = rastroDePago(
      payment({ cuenta_destino: 'GB29NWBK60161331926819', banco_destino_sat: null, banco_destino_extranjero: 'Bank of Nowhere' }),
      'sale', account(), passThrough, ENTRY
    );
    expect(r.motivo).toBeUndefined();
    expect(r.pago).toEqual({
      clase: 'transferencia',
      ctaOri: CLABE,
      bancoOriNal: '012',
      ctaDest: 'GB29NWBK60161331926819',
      bancoDestNal: '999',
      bancoDestExt: 'Bank of Nowhere',
      fecha: '2026-10-15',
      benef: 'Fletes del Norte SA',
      rfc: 'FNO010101AB1',
      monto: '116.00',
      moneda: 'MXN',
    });
  });

  it('the foreign bank name goes through the sanitizer it is given, with the voucher and the field', () => {
    const calls: string[][] = [];
    const recording = (raw: string, entry: string, field: string): string => {
      calls.push([raw, entry, field]);
      return raw.replace(/\s+/g, ' ').trim();
    };
    const r = rastroDePago(
      payment({ banco_destino_sat: null, banco_destino_extranjero: 'Bank of\nNowhere\t ' }), 'sale', account(), recording, ENTRY
    );
    expect(r.pago).toMatchObject({ bancoDestNal: '999', bancoDestExt: 'Bank of Nowhere' });
    // The stored value is trimmed first, as every captured trace field is.
    expect(calls).toContainEqual(['Bank of\nNowhere', ENTRY, 'BancoDestExt del pago VPMT-2026-00007']);
  });

  it('a name of 150 characters, the column and the attribute limit, goes out whole', () => {
    const name = 'B'.repeat(150);
    const r = rastroDePago(payment({ banco_destino_sat: null, banco_destino_extranjero: name }), 'sale', account(), passThrough, ENTRY);
    expect(r.pago).toMatchObject({ bancoDestExt: name });
  });

  it('a customer transfer with no account that received it gets no payment remedy either', () => {
    const f = finding(
      payment({ payment_number: 'CPMT-2026-00001', bank_account_id: null, cuenta_destino: null, banco_destino_sat: null }),
      'entra',
      undefined
    );
    expect(f.node).toBe(false);
    // Our bank account is named first (#611): it is what BancoDestNal and CtaDest come from.
    expect(f.text).toContain('el nodo Transferencia exige BancoDestNal');
    expect(f.text).toContain('se registró sin cuenta bancaria');
    expect(f.text).not.toContain('payment create');
    // MNE-001-570: the receipt gets its bank account linked, as a vendor payment does.
    expect(f.text).toContain('`receipt trace record CPMT-2026-00001 --bank <cuenta> --reason <motivo>`');
    expect(f.text).not.toContain('ningún comando');
  });

  it('a destination bank not captured: completed on the registered payment (MNE-001-568)', () => {
    const f = finding(payment({ banco_destino_sat: null }), 'sale', account());
    expect(f.text).toContain('el nodo Transferencia exige BancoDestNal');
    expect(f.text).toContain('`payment trace record VPMT-2026-00007 --to-bank <clave> --reason <motivo>`');
    expect(f.text).not.toContain(CAPTURE_REMEDY);
    expect(f.text).not.toContain('ningún comando');
  });

  it('no finding cites a tracker number', () => {
    const texts = [
      finding(payment({ payment_method: 'check', check_number: '1' }), 'sale', account({ sat_bank_code: null })),
      finding(payment({ bank_account_id: null }), 'sale', undefined),
      finding(payment({ cuenta_destino: null }), 'entra', account()),
      ...RECEIPT_GAPS.map(([, p, bank]) => finding(p, 'entra', bank)),
      finding(payment({ banco_destino_sat: null }), 'sale', account()),
    ].map((f) => f.text);
    for (const t of texts) {
      expect(t).not.toBe('');
      expect(t).not.toMatch(/#\d/);
    }
  });
});

// ============================================================
// #611 · A receipt's payment node: the origin is the customer's (its bank,
// its account, the cheque it drew), the destination is our bank account.
// Hand figures from the plan: T1, T2, C1, F1 and G1-G7.
// ============================================================

const PAYER_ACCOUNT = '002180009876543210';
/** A receipt as `receipt record` stores it: no destination captured, the payer's origin captured. */
const receipt = (over: Partial<Payment> = {}): Payment =>
  payment({
    payment_number: 'PMT-2026-00011',
    cuenta_destino: null,
    banco_destino_sat: null,
    banco_origen_sat: '002',
    cuenta_origen: PAYER_ACCOUNT,
    contraparte: 'Cliente Puntual SA',
    contraparte_id: 'c-1',
    contraparte_rfc: 'CPU010101AB1',
    ...over,
  });
const customerCheckPayment = (over: Partial<Payment> = {}): Payment =>
  receipt({ payment_method: 'check', check_number: '4501', banco_origen_sat: '072', cuenta_origen: '1234567890', payment_amount: '232.0000', bank_account_id: null, ...over });

/** The receipt causes the plan names G1-G7: the case, the receipt, our bank account, and the remedy the reader must find. */
const RECEIPT_GAPS: ReadonlyArray<readonly [string, Payment, BankAccount | undefined, string, string]> = [
  ['G1 a transfer with no payer bank', receipt({ banco_origen_sat: null }), account(), 'Transferencia exige BancoOriNal', 'receipt trace record PMT-2026-00011 --payer-bank <clave>'],
  ['G3 a cheque with no number', customerCheckPayment({ check_number: null }), undefined, 'el nodo Cheque lo exige', 'receipt trace record PMT-2026-00011 --check-number <número>'],
  ['G4 a cheque with no payer bank', customerCheckPayment({ banco_origen_sat: null }), undefined, 'Cheque exige BanEmisNal', 'receipt trace record PMT-2026-00011 --payer-bank <clave>'],
  ['G5 a cheque with no drawn-on account', customerCheckPayment({ cuenta_origen: null }), undefined, 'Cheque exige CtaOri', 'receipt trace record PMT-2026-00011 --payer-account <cuenta>'],
  ['G6 a transfer into an account with no c_Banco code', receipt(), account({ sat_bank_code: null }), 'Transferencia exige BancoDestNal', '--sat-bank-code <clave>'],
  ['G7 a transfer into an account with no number', receipt(), account({ clabe_encrypted: null }), 'Transferencia exige CtaDest', 'bank account edit <cuenta> --clabe'],
];

describe('a receipt declares the payer as the origin and our bank account as the destination (#611)', () => {
  it('T1: a complete transfer goes out with the payer bank and account, and ours as the destination', () => {
    const r = rastroDePago(receipt({ payment_amount: '116.0000' }), 'entra', account(), passThrough, ENTRY);
    expect(r.pago).toEqual({
      clase: 'transferencia',
      ctaOri: PAYER_ACCOUNT,
      bancoOriNal: '002',
      ctaDest: CLABE,
      bancoDestNal: '012',
      fecha: '2026-10-15',
      benef: 'Cliente Puntual SA',
      rfc: 'CPU010101AB1',
      monto: '116.00',
      moneda: 'MXN',
    });
  });

  it('T2: without the payer account the node still goes out, with no CtaOri (optional in the XSD)', () => {
    const r = rastroDePago(receipt({ cuenta_origen: null }), 'entra', account(), passThrough, ENTRY);
    expect(r.pago).toMatchObject({ clase: 'transferencia', bancoOriNal: '002', ctaDest: CLABE, bancoDestNal: '012' });
    expect(r.pago).not.toHaveProperty('ctaOri');
  });

  it('C1: a customer cheque declares the customer bank and account, never ours, and needs no bank account of ours', () => {
    const r = rastroDePago(customerCheckPayment(), 'entra', undefined, passThrough, ENTRY);
    expect(r.pago).toMatchObject({
      clase: 'cheque', num: '4501', banEmisNal: '072', ctaOri: '1234567890',
      benef: 'Cliente Puntual SA', rfc: 'CPU010101AB1', monto: '232.00',
    });
    const deposited = rastroDePago(customerCheckPayment(), 'entra', account(), passThrough, ENTRY);
    expect(deposited.pago).toMatchObject({ banEmisNal: '072', ctaOri: '1234567890' });
    expect(JSON.stringify(deposited.pago)).not.toContain(CLABE);
  });

  it('F1: a receipt in dollars carries its currency and rate', () => {
    const r = rastroDePago(
      receipt({ payment_amount: '100.0000', currency_code: 'USD', exchange_rate: '18.50' }), 'entra', account(), passThrough, ENTRY
    );
    expect(r.pago).toMatchObject({ clase: 'transferencia', monto: '100.00', moneda: 'USD', tipCamb: '18.5' });
  });

  // #1506 (decision review): PolizasPeriodo_1_3.xsd:62-70 allows TipCamb five
  // fraction digits; the payment's DECIMAL(19,10) rate is rounded half up to fit.
  it.each([
    ['a six-decimal rate', '17.1234560000', '17.12346'],
    ['a tie, half up and not to even', '17.1234450000', '17.12345'],
    ['an inverse rate', '0.0584000327', '0.0584'],
    ['a rate that already fits', '18.5000000000', '18.5'],
  ])('F1b: %s, %s, is declared as TipCamb %s', (_case, rate, declared) => {
    const r = rastroDePago(
      receipt({ payment_amount: '100.0000', currency_code: 'USD', exchange_rate: rate }), 'entra', account(), passThrough, ENTRY
    );
    expect(r.pago).toMatchObject({ moneda: 'USD', tipCamb: declared });
  });

  it.each(RECEIPT_GAPS)('%s: no node, and a remedy that is true and is no vendor command', (_case, p, bank, node, remedy) => {
    const f = finding(p, 'entra', bank);
    expect(f.node).toBe(false);
    expect(f.text).toContain(node);
    expect(f.text).toContain(remedy);
    expect(f.text).not.toContain('payment create');
    // MNE-001-570: a registered receipt is completed, never recorded again.
    expect(f.text).not.toContain('receipt record');
    expect(f.text).not.toMatch(/#\d/);
  });

  // MNE-001-401 (#532): the customer's foreign bank, stored by #611, is declared as 999 with its name.
  it('G2: a transfer from a foreign payer bank goes out as 999 with its name in BancoOriExt', () => {
    const r = rastroDePago(
      receipt({ banco_origen_sat: null, banco_origen_extranjero: 'Bank of Nowhere' }), 'entra', account(), passThrough, ENTRY
    );
    expect(r.motivo).toBeUndefined();
    expect(r.pago).toMatchObject({
      clase: 'transferencia', ctaOri: PAYER_ACCOUNT, bancoOriNal: '999', bancoOriExt: 'Bank of Nowhere', ctaDest: CLABE, bancoDestNal: '012',
    });
  });

  it('a customer cheque from a foreign bank goes out as 999 with its name in BanEmisExt', () => {
    const r = rastroDePago(
      customerCheckPayment({ banco_origen_sat: null, banco_origen_extranjero: 'Banco de Ultramar SA' }), 'entra', undefined, passThrough, ENTRY
    );
    expect(r.pago).toMatchObject({
      clase: 'cheque', num: '4501', banEmisNal: '999', banEmisExt: 'Banco de Ultramar SA', ctaOri: '1234567890', monto: '232.00',
    });
  });

  it('a customer cheque from a foreign bank with no drawn-on account is still named for CtaOri', () => {
    const f = finding(customerCheckPayment({ banco_origen_sat: null, banco_origen_extranjero: 'Banco de Ultramar SA', cuenta_origen: null }), 'entra', undefined);
    expect(f.node).toBe(false);
    expect(f.text).toContain('Cheque exige CtaOri');
  });
});

// ============================================================
// #856 · A collection's payment node names the customer: its RFC is the
// «tercero vinculado» PolizasPeriodo 1.3 asks for, and its name goes with it
// so the pair names one party (the owner's decision of 20 Nov). Our entity
// appears in neither. Hand figures from the plan: U3-U5.
// ============================================================

describe('a collection names the customer as Benef and RFC (#856)', () => {
  it.each([
    ['cash', '01'],
    ['other', '99'],
  ] as const)('U3: a %s receipt goes out in OtrMetodoPago with the customer, never our entity', (method, code) => {
    const r = rastroDePago(receipt({ payment_method: method }), 'entra', account(), passThrough, ENTRY);
    expect(r.pago).toEqual({
      clase: 'otro', metPagoPol: code, fecha: '2026-10-15',
      benef: 'Cliente Puntual SA', rfc: 'CPU010101AB1', monto: '116.00', moneda: 'MXN',
    });
    expect(JSON.stringify(r.pago)).not.toContain(OURS.rfc);
    expect(JSON.stringify(r.pago)).not.toContain(OURS.nombre);
  });

  it('U4: the customer RFC is compacted and upper-cased, as the vendor one is', () => {
    const r = rastroDePago(receipt({ contraparte_rfc: ' cpu 010101 ab1 ' }), 'entra', account(), passThrough, ENTRY);
    expect(r.pago).toMatchObject({ clase: 'transferencia', rfc: 'CPU010101AB1' });
  });

  it.each([
    ['a SPEI from a customer with no RFC', receipt({ contraparte_rfc: null }),
      'el beneficiario de la transferencia PMT-2026-00011, el cliente «Cliente Puntual SA» (id c-1), no tiene RFC capturado, y el nodo Transferencia lo exige',
      'el registro del cliente «Cliente Puntual SA» (id c-1)'],
    ['a cash receipt from a customer with a malformed RFC', receipt({ payment_method: 'cash', contraparte_rfc: 'CPU12345' }),
      'el beneficiario del pago PMT-2026-00011, el cliente «Cliente Puntual SA» (id c-1), tiene «CPU12345» como RFC, ' +
        'que no tiene forma de RFC (12 caracteres persona moral o 13 física), y el nodo OtrMetodoPago lo exige',
      'el registro del cliente «Cliente Puntual SA» (id c-1)'],
    ['a cheque from a customer with a blank name', customerCheckPayment({ contraparte: '  ' }),
      'el beneficiario del cheque 4501, el cliente (id c-1), no tiene nombre (el nombre del cliente está vacío), y el nodo Cheque lo exige',
      'el registro del cliente (id c-1)'],
  ] as const)('U5: %s leaves no node and names the customer record', (_case, p, motive, record) => {
    const r = rastroDePago(p, 'entra', account(), passThrough, ENTRY);
    expect(r.pago).toBeUndefined();
    expect(r.motivo).toBe(motive);
    expect(r.missingOnRecord).toBe(record);
    const f = finding(p, 'entra', account());
    expect(f.text).toContain(`El dato falta en ${record}, no en el pago`);
    expect(f.text).not.toContain('de la entidad');
    expect(f.text).not.toContain('receipt record');
    expect(f.text).not.toContain('payment create');
  });
});

// ============================================================
// MNE-001-568/569/570 (#612, parts 1-3/4) · EVERY CAUSE OF A REGISTERED PAYMENT, AND
// ITS REMEDY. A payment already registered is never sent back to the command
// that captures one (`payment create`, `receipt record`): the remedy names
// the record that lacks the datum, or the command that completes it on that
// payment. None is left with no command: a foreign bank, the last one, is
// declared as 999 with its name (MNE-001-401).
// ============================================================

/** `site` is the branch of `rastroDePago` that names the cause. */
interface Cause {
  name: string;
  direction: 'sale' | 'entra';
  payment: Payment;
  bank: BankAccount | undefined;
  remedy: string;
  site: string;
}

const vendorCheck = (over: Partial<Payment> = {}): Payment => payment({ payment_method: 'check', check_number: '30001', ...over });
const CAUSES: readonly Cause[] = [
  { name: 'a vendor without RFC', direction: 'sale', payment: payment({ contraparte_rfc: null }), bank: account(), remedy: 'falta en el registro del proveedor', site: 'payee' },
  { name: 'a cheque with no number', direction: 'sale', payment: vendorCheck({ check_number: null }), bank: account(), remedy: '`payment trace record VPMT-2026-00007 --check-number <número> --reason <motivo>`', site: 'sale-check-number' },
  // MNE-001-1379: a number stored before the capture refused it, 24 digits over the node's 20.
  { name: 'a cheque with a number too long', direction: 'sale', payment: vendorCheck({ check_number: '000000000000000041234567' }), bank: account(), remedy: '`payment trace record VPMT-2026-00007 --check-number <número> --reason <motivo>`', site: 'sale-check-number' },
  { name: 'a cheque from an account with no c_Banco code', direction: 'sale', payment: vendorCheck(), bank: account({ sat_bank_code: null }), remedy: 'bank account edit <cuenta> --sat-bank-code <clave>', site: 'our-bank-code' },
  { name: 'a cheque with no bank account', direction: 'sale', payment: vendorCheck({ bank_account_id: null }), bank: undefined, remedy: '`payment trace record VPMT-2026-00007 --bank <cuenta> --reason <motivo>`', site: 'our-bank-none' },
  { name: 'a cheque from an account with no number', direction: 'sale', payment: vendorCheck(), bank: account({ clabe_encrypted: null }), remedy: 'bank account edit <cuenta> --clabe <18 dígitos>', site: 'sale-check-account' },
  { name: 'a transfer with no destination account', direction: 'sale', payment: payment({ cuenta_destino: null, banco_destino_sat: null }), bank: account(), remedy: '`payment trace record VPMT-2026-00007 --to-account <cuenta> --reason <motivo>`', site: 'sale-to-account' },
  { name: 'a transfer from an account with no c_Banco code', direction: 'sale', payment: payment(), bank: account({ sat_bank_code: null }), remedy: 'bank account edit <cuenta> --sat-bank-code <clave>', site: 'our-bank-code' },
  { name: 'a transfer with no bank account', direction: 'sale', payment: payment({ bank_account_id: null }), bank: undefined, remedy: '`payment trace record VPMT-2026-00007 --bank <cuenta> --reason <motivo>`', site: 'our-bank-none' },
  { name: 'a transfer with no destination bank', direction: 'sale', payment: payment({ banco_destino_sat: null }), bank: account(), remedy: '`payment trace record VPMT-2026-00007 --to-bank <clave> --reason <motivo>`', site: 'sale-to-bank' },
  { name: 'a receipt from a customer with no RFC', direction: 'entra', payment: receipt({ contraparte_rfc: null }), bank: account(), remedy: 'falta en el registro del cliente «Cliente Puntual SA» (id c-1)', site: 'payee' },
  { name: 'a customer cheque with no number', direction: 'entra', payment: customerCheckPayment({ check_number: null }), bank: undefined, remedy: '`receipt trace record PMT-2026-00011 --check-number <número> --reason <motivo>`', site: 'entra-check-number' },
  { name: 'a customer cheque with a number too long', direction: 'entra', payment: customerCheckPayment({ check_number: '000000000000000041234567' }), bank: undefined, remedy: '`receipt trace record PMT-2026-00011 --check-number <número> --reason <motivo>`', site: 'entra-check-number' },
  { name: 'a customer cheque with no payer bank', direction: 'entra', payment: customerCheckPayment({ banco_origen_sat: null }), bank: undefined, remedy: '`receipt trace record PMT-2026-00011 --payer-bank <clave> --reason <motivo>`', site: 'payer-bank' },
  { name: 'a customer cheque with no drawn-on account', direction: 'entra', payment: customerCheckPayment({ cuenta_origen: null }), bank: undefined, remedy: '`receipt trace record PMT-2026-00011 --payer-account <cuenta> --reason <motivo>`', site: 'entra-check-account' },
  { name: 'a receipt with no bank account', direction: 'entra', payment: receipt({ bank_account_id: null }), bank: undefined, remedy: '`receipt trace record PMT-2026-00011 --bank <cuenta> --reason <motivo>`', site: 'our-bank-none' },
  { name: 'a receipt into an account with no c_Banco code', direction: 'entra', payment: receipt(), bank: account({ sat_bank_code: null }), remedy: 'bank account edit <cuenta> --sat-bank-code <clave>', site: 'our-bank-code' },
  { name: 'a receipt into an account with no number', direction: 'entra', payment: receipt(), bank: account({ clabe_encrypted: null }), remedy: 'bank account edit <cuenta> --clabe <18 dígitos>', site: 'entra-to-account' },
  { name: 'a receipt with no payer bank', direction: 'entra', payment: receipt({ banco_origen_sat: null }), bank: account(), remedy: '`receipt trace record PMT-2026-00011 --payer-bank <clave> --reason <motivo>`', site: 'payer-bank' },
  // MNE-001-502: our foreign bank's name goes out whole or not at all.
  { name: 'a cheque from a foreign-bank account whose name is over 150', direction: 'sale', payment: vendorCheck(), bank: foreignAccount({ bank_name: 'B'.repeat(151) }), remedy: 'bank account edit <cuenta> --bank <nombre de hasta 150 caracteres>', site: 'our-foreign-name' },
  { name: 'a receipt into a foreign-bank account with a blank name', direction: 'entra', payment: receipt(), bank: foreignAccount({ bank_name: '  ' }), remedy: 'bank account edit <cuenta> --bank <nombre de hasta 150 caracteres>', site: 'our-foreign-name' },
];

describe('every cause of a registered payment has a remedy that is true (MNE-001-568)', () => {
  const textOf = (c: Cause): string => {
    const r = rastroDePago(c.payment, c.direction, c.bank, passThrough, ENTRY);
    expect(r.pago, c.name).toBeUndefined();
    const [h] = polizaConDineroSinRastro([{ numUnIdenPol: ENTRY, motivo: r.motivo ?? '', ...r }]);
    return h!.detalle;
  };

  it.each(CAUSES.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const text = textOf(c);
    expect(text).toContain(c.remedy);
    expect(text).not.toMatch(/#\d/);
    // Never the capture command of the other side, and never a reversal.
    expect(text).not.toContain(c.direction === 'sale' ? 'receipt record' : 'payment create');
    expect(text).not.toContain('payment reverse');
    // A registered payment is never sent back to a capture command (MNE-001-570: the receipt's too).
    expect(text).not.toContain('payment create');
    expect(text).not.toContain('receipt record');
  });

  // MNE-001-401 (#532) and MNE-001-1379: a foreign bank is declared as 999 and a long
  // cheque number is corrected, the last two causes that no command completed.
  it('every cause names a record, a bank account or a command: none is left without a remedy', () => {
    const none = CAUSES.filter((c) => {
      const r = rastroDePago(c.payment, c.direction, c.bank, passThrough, ENTRY);
      return (r.missingOnRecord ?? r.missingOnBankAccount ?? r.completedBy) === undefined;
    });
    expect(none.map((c) => c.name)).toEqual([]);
  });

  it('the receipt leaf completes what `receipt record` captures, naming the receipt by its number (MNE-001-570)', () => {
    const completed = CAUSES.filter((c) => c.remedy.startsWith('`receipt trace record'));
    expect(completed.map((c) => c.site)).toEqual(['entra-check-number', 'entra-check-number', 'payer-bank', 'entra-check-account', 'our-bank-none', 'payer-bank']);
    for (const c of completed) {
      const r = rastroDePago(c.payment, c.direction, c.bank, passThrough, ENTRY);
      expect(r.completedBy).toMatch(/^receipt trace record PMT-2026-00011 --/);
      expect(textOf(c)).toContain('Complétalo en el pago ya registrado');
    }
  });

  it('the leaf completes what the vendor side captures, naming the payment by its number', () => {
    const completed = CAUSES.filter((c) => c.remedy.startsWith('`payment trace record'));
    expect(completed.map((c) => c.site)).toEqual(['sale-check-number', 'sale-check-number', 'our-bank-none', 'sale-to-account', 'our-bank-none', 'sale-to-bank']);
    for (const c of completed) {
      const r = rastroDePago(c.payment, c.direction, c.bank, passThrough, ENTRY);
      expect(r.completedBy).toMatch(/^payment trace record VPMT-2026-00007 --/);
      expect(textOf(c)).toContain('Complétalo en el pago ya registrado');
    }
  });

  it('no cause is left out: one row per branch of `rastroDePago` that names a motive', () => {
    const branches = (rastroDePago.toString().match(/\bmotivo:/g) ?? []).length;
    expect(new Set(CAUSES.map((c) => c.site)).size).toBe(branches);
  });
});

// ============================================================
// MNE-001-502 (#697, part 1) · AN OWN ACCOUNT A PERSON MARKED AS AT A FOREIGN
// BANK. It has no c_Banco code, so it is declared as 999 with its bank's name
// in the `*Ext` of our side. The same account unmarked stays named: nothing
// infers the mark. Hand figures P1-P5 and the lengths, from the plan.
// ============================================================

describe('an own account marked as at a foreign bank goes out as 999 with its name (MNE-001-502)', () => {
  const N = (over: Partial<BankAccount> = {}): BankAccount => foreignAccount({ bank_is_foreign: false, ...over });
  /** A cheque of 58.00 (P1, P4). */
  const check4001 = vendorCheck({ check_number: '4001', payment_amount: '58.0000' });
  /** A SPEI of 116.00 to a CLABE at bank 012 (P2, P5). */
  const spei = payment({ cuenta_destino: CLABE, banco_destino_sat: '012' });
  /** A receipt of 232.00 from a payer at bank 072 (P3). */
  const received = receipt({ payment_amount: '232.0000', banco_origen_sat: '072' });

  it('P1: the cheque 4001 from F carries BanEmisNal 999 and BanEmisExt with F\'s name', () => {
    const r = rastroDePago(check4001, 'sale', foreignAccount(), passThrough, ENTRY);
    expect(r.motivo).toBeUndefined();
    expect(r.pago).toEqual({
      clase: 'cheque', num: '4001', banEmisNal: '999', banEmisExt: F_BANK, ctaOri: F_NUMBER,
      fecha: '2026-10-15', benef: 'Fletes del Norte SA', rfc: 'FNO010101AB1', monto: '58.00', moneda: 'MXN',
    });
  });

  it('P2: the SPEI from F carries BancoOriNal 999 and BancoOriExt, and the destination stays 012 with no name', () => {
    const r = rastroDePago(spei, 'sale', foreignAccount(), passThrough, ENTRY);
    expect(r.pago).toEqual({
      clase: 'transferencia', ctaOri: F_NUMBER, bancoOriNal: '999', bancoOriExt: F_BANK, ctaDest: CLABE, bancoDestNal: '012',
      fecha: '2026-10-15', benef: 'Fletes del Norte SA', rfc: 'FNO010101AB1', monto: '116.00', moneda: 'MXN',
    });
  });

  it('P3: a receipt into F carries BancoDestNal 999 and BancoDestExt, and the payer bank 072 with no name', () => {
    const r = rastroDePago(received, 'entra', foreignAccount(), passThrough, ENTRY);
    expect(r.pago).toEqual({
      clase: 'transferencia', ctaOri: PAYER_ACCOUNT, bancoOriNal: '072', ctaDest: F_NUMBER, bancoDestNal: '999', bancoDestExt: F_BANK,
      fecha: '2026-10-15', benef: 'Cliente Puntual SA', rfc: 'CPU010101AB1', monto: '232.00', moneda: 'MXN',
    });
  });

  it('a transfer from F to a foreign destination carries both names', () => {
    const r = rastroDePago(
      payment({ cuenta_destino: 'GB29NWBK60161331926819', banco_destino_sat: null, banco_destino_extranjero: 'Bank of Nowhere' }),
      'sale', foreignAccount(), passThrough, ENTRY
    );
    expect(r.pago).toMatchObject({ bancoOriNal: '999', bancoOriExt: F_BANK, bancoDestNal: '999', bancoDestExt: 'Bank of Nowhere' });
  });

  it.each([
    ['P4 the cheque 4001', 'sale', check4001, 'el nodo Cheque exige BanEmisNal'],
    ['P5 the SPEI', 'sale', spei, 'el nodo Transferencia exige BancoOriNal'],
    ['the receipt', 'entra', received, 'el nodo Transferencia exige BancoDestNal'],
  ] as const)('%s from N, unmarked, stays named, and the remedy names both ways out', (_case, direction, p, node) => {
    // N has F's foreign-looking name, no code and no CLABE: none of it marks it.
    const f = finding(p, direction, N());
    expect(f.node).toBe(false);
    expect(f.text).toContain('«Cuenta en Nueva York» (id ba-f), que no tiene clave c_Banco');
    expect(f.text).toContain(node);
    expect(f.text).toContain('`bank account edit <cuenta> --sat-bank-code <clave>`');
    expect(f.text).toContain('si su banco no reside en México');
    expect(f.text).toContain('`bank account edit <cuenta> --foreign-bank --reason <motivo>`');
    expect(f.text).not.toContain('999');
  });

  it('a marked account that has a code declares the code and never a name with it', () => {
    const r = rastroDePago(check4001, 'sale', foreignAccount({ sat_bank_code: '012' }), passThrough, ENTRY);
    expect(r.pago).toMatchObject({ banEmisNal: '012' });
    expect(r.pago).not.toHaveProperty('banEmisExt');
  });

  it('F with no account number: the cheque stays named for its origin account', () => {
    const f = finding(check4001, 'sale', foreignAccount({ account_number_encrypted: null, account_number_last4: null }));
    expect(f.node).toBe(false);
    expect(f.text).toContain('no se pudo resolver la cuenta de origen');
  });

  it('the name goes through the sanitizer it is given, naming the voucher and our bank account', () => {
    const calls: string[][] = [];
    const recording = (raw: string, entry: string, field: string): string => {
      calls.push([raw, entry, field]);
      return raw.replace(/\s+/g, ' ').trim();
    };
    const r = rastroDePago(spei, 'sale', foreignAccount({ bank_name: 'First Example\nBank, N.A.' }), recording, ENTRY);
    expect(r.pago).toMatchObject({ bancoOriNal: '999', bancoOriExt: F_BANK });
    expect(calls).toContainEqual([
      'First Example\nBank, N.A.', ENTRY, 'BancoOriExt de la cuenta bancaria «Cuenta en Nueva York» (id ba-f)',
    ]);
  });

  // The XSD counts characters, which are code points: '𝔅' (U+1D505) is one
  // character and two UTF-16 units.
  const OUTSIDE_BMP = '\u{1D505}';

  it('a name of 150 code points (151 UTF-16 units) goes out whole', () => {
    const name = 'B'.repeat(149) + OUTSIDE_BMP;
    expect(name.length).toBe(151);
    const r = rastroDePago(check4001, 'sale', foreignAccount({ bank_name: name }), passThrough, ENTRY);
    expect(r.pago).toMatchObject({ banEmisNal: '999', banEmisExt: name });
  });

  it('the length is counted after the sanitizer: 150 once its spaces collapse goes out', () => {
    const r = rastroDePago(
      spei, 'sale', foreignAccount({ bank_name: `${'B'.repeat(75)}  \n ${'B'.repeat(74)}` }),
      (raw) => raw.replace(/\s+/g, ' ').trim(), ENTRY
    );
    expect(r.pago).toMatchObject({ bancoOriExt: `${'B'.repeat(75)} ${'B'.repeat(74)}` });
  });

  it.each([
    ['Cheque', 'BanEmisExt', 'sale', check4001, 'el cheque 4001 sale de'],
    ['Transferencia', 'BancoOriExt', 'sale', spei, 'la transferencia VPMT-2026-00007 sale de'],
    ['Transferencia', 'BancoDestExt', 'entra', received, 'el cobro PMT-2026-00011 entra a'],
  ] as const)('a name of 151 code points leaves the %s node out, names %s, 151 and 150, and is never truncated', (node, attribute, direction, p, what) => {
    const name = 'B'.repeat(150) + OUTSIDE_BMP;
    const r = rastroDePago(p, direction, foreignAccount({ bank_name: name }), passThrough, ENTRY);
    expect(r.pago).toBeUndefined();
    expect(r.motivo).toBe(
      `${what} la cuenta bancaria «Cuenta en Nueva York» (id ba-f), de banco extranjero, cuyo nombre de banco tiene ` +
        `151 caracteres; el nodo ${node} lo declara en ${attribute}, que admite 150, y el nombre no se recorta`
    );
    const f = finding(p, direction, foreignAccount({ bank_name: name }));
    expect(f.text).toContain('`bank account edit <cuenta> --bank <nombre de hasta 150 caracteres>`');
    expect(f.text).not.toContain('--sat-bank-code');
  });

  it('a blank name leaves the node out and names the account', () => {
    const r = rastroDePago(check4001, 'sale', foreignAccount({ bank_name: ' \t ' }), passThrough, ENTRY);
    expect(r.pago).toBeUndefined();
    expect(r.motivo).toBe(
      'el cheque 4001 sale de la cuenta bancaria «Cuenta en Nueva York» (id ba-f), de banco extranjero, cuyo nombre de ' +
        'banco está vacío; el nodo Cheque lo declara en BanEmisExt'
    );
    expect(r.missingOnBankAccount).toBe('la cuenta bancaria «Cuenta en Nueva York» (id ba-f)');
  });
});

describe('the c_MetPagos code of a card payment (MNE-001-959)', () => {
  const card = (method: string): Payment => payment({ payment_method: method, payment_amount: '1160.0000' });

  it('a debit card declares 99 unless the caller passes the panel\'s code, in the OtrMetodoPago node', () => {
    expect(rastroDePago(card('debit_card'), 'sale', account(), passThrough, ENTRY).pago).toMatchObject({
      clase: 'otro', metPagoPol: '99', monto: '1160.00',
    });
    expect(rastroDePago(card('debit_card'), 'sale', account(), passThrough, ENTRY, '07').pago).toMatchObject({
      clase: 'otro', metPagoPol: '07',
    });
  });

  it('a collection by debit card follows the same answer: the code describes the instrument, not the direction', () => {
    expect(rastroDePago(card('debit_card'), 'entra', account(), passThrough, ENTRY, '03').pago).toMatchObject({
      clase: 'otro', metPagoPol: '03',
    });
  });

  it('the panel\'s code moves no other method: credit card 04, cash 01, other 99', () => {
    for (const [method, code] of [['credit_card', '04'], ['cash', '01'], ['other', '99']] as const) {
      expect(rastroDePago(card(method), 'sale', account(), passThrough, ENTRY, '03').pago).toMatchObject({ metPagoPol: code });
    }
  });
});
