import { describe, it, expect } from 'vitest';
import {
  VENDOR_CREDIT_NOTE_SOURCE,
  planOf,
  refusalOf,
  splitNoteVat,
  spreadCost,
  type RelatedBill,
} from '../../src/services/xml-ingestion/received-credit-note.js';
import type { CfdiFacts } from '../../src/services/xml-ingestion/cfdi-facts.js';
import { ORIGENES_CXP } from '../../src/services/ap/ap-controls.js';
import { t } from '../../src/i18n/index.js';

// MNE-001-489 (#692, part 1/3): the rule of a received credit note as pure
// functions. The issue's case: a PPD bill of 9,280.00 (VAT 1,280.00) and a
// note of 2,320.00 (VAT 320.00) from the same vendor.

const VENDOR = 'SIN060101AB1';
const NOTE_UUID = 'A1B2C3D4-0000-4000-8000-000000000489';

/** One CfdiRelacionados node per type given, each naming the bill's CFDI. */
const related = (...types: string[]): Pick<CfdiFacts, 'relations'> =>
  ({ relations: types.map((type) => ({ tipoRelacion: type, uuids: ['F7C0E1A3'] })) });

function note(over: Partial<CfdiFacts> = {}): CfdiFacts {
  return {
    uuid: NOTE_UUID, tipo: 'E', direction: 'recibido', emisorRfc: VENDOR, receptorRfc: 'EKU9003173C9',
    emisorNombre: 'Servicios Integrales', fecha: new Date('2026-09-10T12:00:00Z'),
    pagadoEnEfectivo: false, moneda: 'MXN', tipoCambio: 1, esMonedaExtranjera: false,
    subtotal: 2000, descuento: 0, total: 2320,
    ivaTrasladado16: 320, ivaTrasladado8: 0, ivaTasaCero: 0, importeExento: 0, iepsTrasladado: 0,
    isrRetenido: 0, ivaRetenido: 0, impuestosLocalesTrasladados: 0, impuestosLocalesRetenidos: 0,
    complementos: [], docsRelacionados: [], ...related('01'),
    esAnticipo: false, clavesProdServ: [], conceptosDescripcion: '',
    ...over,
  };
}

function bill(over: Partial<RelatedBill> = {}): RelatedBill {
  return {
    billNumber: 'A-2001', vendorRfc: VENDOR, status: 'approved', currency: 'MXN', foreignCurrency: false,
    amountDue: '9280.0000', taxAmount: '1280.0000', totalAmount: '9280.0000',
    hasApplicationWithoutRelease: false,
    lines: [{ accountId: 'acc-6100', amount: '8000.0000', roles: ['gasto'] }],
    ...over,
  };
}

describe('splitNoteVat: 1135 up to what the bill still has parked, the rest out of 1130 (U1)', () => {
  it.each([
    ['1280.0000', '320.0000', '0.0000'],
    ['100.0000', '100.0000', '220.0000'],
    ['0.0000', '0.0000', '320.0000'],
  ])('320.00 with %s parked', (parked, fromPending, fromCreditable) => {
    expect(splitNoteVat('320.00', parked)).toEqual({ fromPending, fromCreditable });
  });
});

describe('refusalOf: each reason waits for a person and says why (U2)', () => {
  const said = (n: CfdiFacts, bills: RelatedBill[]): [string, string] => {
    const r = refusalOf(n, bills);
    if (!r) throw new Error('expected a refusal');
    return [r.key, t(r.key, r.params ?? {}, 'en')];
  };
  const mixedRates = bill({ amountDue: '10280.0000', totalAmount: '10280.0000' });

  it.each<[string, CfdiFacts, RelatedBill[], string, RegExp]>([
    ['issued by the entity', note({ direction: 'emitido' }), [bill()], 'not_received', /the entity is not its receiver/],
    ['not type E', note({ tipo: 'I' }), [bill()], 'not_credit_note', /type I with TipoRelacion 01/],
    ['TipoRelacion 07', note(related('07')), [bill()], 'not_credit_note', /type E with TipoRelacion 07/],
    // MNE-001-895: CFDI 4.0 admits several relation nodes (cfdv40.xsd:39); one that is not 01 or 03 is enough to wait.
    ['two nodes, 01 and 07', note(related('01', '07')), [bill()], 'not_credit_note', /type E with TipoRelacion 01, 07\./],
    ['no relation node', note(related()), [bill()], 'not_credit_note', /type E with TipoRelacion -\./],
    ['the note in dollars', note({ moneda: 'USD', esMonedaExtranjera: true }), [bill()], 'note_foreign_currency', /is in USD/],
    ['the bill in dollars', note(), [bill({ currency: 'USD', foreignCurrency: true })], 'bill_foreign_currency', /Bill A-2001 is in USD/],
    ['IEPS transferred', note({ iepsTrasladado: 50 }), [bill()], 'other_taxes', /other than transferred VAT/],
    ['a local tax transferred', note({ impuestosLocalesTrasladados: 30 }), [bill()], 'other_taxes', /other than transferred VAT/],
    ['VAT withheld', note({ ivaRetenido: 10 }), [bill()], 'other_taxes', /other than transferred VAT/],
    ['ISR withheld', note({ isrRetenido: 10 }), [bill()], 'other_taxes', /other than transferred VAT/],
    ['no related bill of the entity', note(), [], 'related_bills', /it names 0/],
    // MNE-001-898: two bills are no longer a refusal of their own; under the default of the spread key they wait by name.
    ['two related bills, spread on hold', note(), [bill(), bill({ billNumber: 'A-2002' })], 'spread_on_hold', /names 2 bills of this entity \(A-2001, A-2002\).*received_credit_note_spread/],
    ['another vendor', note(), [bill({ vendorRfc: 'OTR010101AAA' })], 'other_vendor', /belongs to vendor OTR010101AAA/],
    ['a paid bill', note(), [bill({ status: 'paid', amountDue: '0.0000' })], 'bill_not_payable', /is "paid"/],
    // MNE-001-898, part 2: what was paid is what a note can give back, once.
    ['above what was paid', note(), [bill({ status: 'paid', amountDue: '0.0000', amountPaid: '2319.9900' })], 'exceeds_paid', /is for 2320\.00.*2319\.99 was paid/],
    ['above what earlier notes left of it', note(), [bill({ status: 'paid', amountDue: '0.0000', amountPaid: '9280.0000', creditedOfPaid: '6960.0100' })],
      'exceeds_paid', /9280\.00 was paid of it, of which earlier notes gave back 6960\.01/],
    ['paid by a cheque not cashed', note(), [bill({ status: 'paid', amountDue: '0.0000', amountPaid: '9280.0000', unclearedCheck: 'VPMT-1' })],
      'cheque_not_cashed', /bank check reconcile VPMT-1/],
    ['a paid bill, a line in fixed assets', note(), [bill({ status: 'paid', amountDue: '0.0000', amountPaid: '9280.0000', lines: [{ accountId: 'a', amount: '8000', roles: ['activo_fijo'] }] })],
      'capitalised_line', /role activo_fijo/],
    ['a release never stored', note(), [bill({ hasApplicationWithoutRelease: true })], 'release_not_recorded', /did not record the VAT it released/],
    ['larger than the balance', note(), [bill({ amountDue: '2319.9900' })], 'exceeds_balance', /is for 2320\.00 and bill A-2001 owes 2319\.99/],
    ['the mixed-rate bill, by the ratio', note(), [mixedRates], 'vat_out_of_proportion', /carries 320\.00 of VAT.*288\.87/],
    ['a line in inventory', note(), [bill({ lines: [{ accountId: 'a', amount: '8000', roles: ['inventario'] }] })], 'capitalised_line', /role inventario/],
    ['a line in fixed assets', note(), [bill({ lines: [{ accountId: 'a', amount: '8000', roles: ['activo_fijo'] }] })], 'capitalised_line', /role activo_fijo/],
    ['a prepaid line', note(), [bill({ lines: [{ accountId: 'a', amount: '8000', roles: ['gasto_anticipado'] }] })], 'capitalised_line', /role gasto_anticipado/],
  ])('%s', (_name, n, bills, reason, text) => {
    const [key, message] = said(n, bills);
    expect(key).toBe(`credit_note.received.refusal.${reason}`);
    expect(message).toMatch(text);
    expect(message).toContain(n.uuid);
  });

  it('accepts the note of the issue, a return (03), and a note equal to the balance', () => {
    expect(refusalOf(note(), [bill()])).toBeNull();
    expect(refusalOf(note(related('03')), [bill({ status: 'partially_paid' })])).toBeNull();
    expect(refusalOf(note(related('01', '03')), [bill()])).toBeNull();
    expect(refusalOf(note(), [bill({ amountDue: '2320.0000' })])).toBeNull();
  });

  // MNE-001-898, part 2.
  it('what the note has above the balance of a paid bill is a credit; below it, there is none', () => {
    const creditOf = (over: Partial<RelatedBill>) => {
      const plan = planOf(note(), [bill(over)]);
      return 'shares' in plan ? plan.shares.map((s) => [s.total, s.vat, s.credit]) : plan.refusal.key;
    };
    expect(creditOf({ status: 'paid', amountDue: '0.0000', amountPaid: '9280.0000' })).toEqual([['2320.00', '320.00', '2320.00']]);
    expect(creditOf({ status: 'partially_paid', amountDue: '2000.0000', amountPaid: '7280.0000' })).toEqual([['2320.00', '320.00', '320.00']]);
    expect(creditOf({ status: 'partially_paid', amountDue: '2320.0000', amountPaid: '6960.0000', unclearedCheck: 'VPMT-1' })).toEqual([['2320.00', '320.00', '0.00']]);
  });

  it('a cent of VAT off the ratio is accepted, two are not', () => {
    expect(refusalOf(note({ ivaTrasladado16: 319.99 }), [bill()])).toBeNull();
    expect(said(note({ ivaTrasladado16: 319.98 }), [bill()])[0]).toMatch(/vat_out_of_proportion$/);
  });

  it('reads the Spanish text from the same key', () => {
    const r = refusalOf(note(), [bill({ status: 'paid' })]);
    expect(t(r!.key, r!.params ?? {}, 'es')).toMatch(/El gasto A-2001 está en "paid"/);
  });
});

// MNE-001-898 (#1074, part 1): a note that names several bills. The issue's
// case: 232.00 (200.00 + 32.00) over two unpaid bills of 1,160.00 (160.00 VAT).
describe('planOf: a note over several bills, as received_credit_note_spread says (U4)', () => {
  const small = (over: Partial<RelatedBill> = {}): RelatedBill => bill({
    amountDue: '1160.0000', taxAmount: '160.0000', totalAmount: '1160.0000',
    lines: [{ accountId: 'acc-6100', amount: '1000.0000', roles: ['gasto'] }], ...over,
  });
  const rebate = note({ subtotal: 200, total: 232, ivaTrasladado16: 32 });
  const two = [small({ billNumber: 'A-1', billDate: '2026-08-01' }), small({ billNumber: 'A-2', billDate: '2026-08-15' })];
  const sharesOf = (plan: ReturnType<typeof planOf>) => {
    if (!('shares' in plan)) throw new Error(`expected shares, got ${plan.refusal.key}`);
    return plan.shares.map((s) => [s.bill.billNumber, s.total, s.vat]);
  };
  const reasonOf = (plan: ReturnType<typeof planOf>): [string, string] => {
    if (!('refusal' in plan)) throw new Error('expected a refusal');
    return [plan.refusal.key, t(plan.refusal.key, plan.refusal.params ?? {}, 'en')];
  };

  it('pro_rata_by_total: 116.00 on each bill, 16.00 of VAT each', () => {
    expect(sharesOf(planOf(rebate, two, 'pro_rata_by_total'))).toEqual([['A-1', '116.00', '16.00'], ['A-2', '116.00', '16.00']]);
  });

  it('pro_rata_by_total: by each bill\'s total, to the cent, the remainder on the last bill', () => {
    const three = [small({ billNumber: 'A-1' }), small({ billNumber: 'A-2' }), small({ billNumber: 'A-3' })];
    const n = note({ subtotal: 100, total: 116, ivaTrasladado16: 16 });
    expect(sharesOf(planOf(n, three, 'pro_rata_by_total'))).toEqual([
      ['A-1', '38.67', '5.33'], ['A-2', '38.67', '5.33'], ['A-3', '38.66', '5.34'],
    ]);
    const unequal = [small({ billNumber: 'A-1' }), small({ billNumber: 'A-2', totalAmount: '2320.0000', taxAmount: '320.0000', amountDue: '2320.0000' })];
    expect(sharesOf(planOf(note({ subtotal: 300, total: 348, ivaTrasladado16: 48 }), unequal, 'pro_rata_by_total')))
      .toEqual([['A-1', '116.00', '16.00'], ['A-2', '232.00', '32.00']]);
  });

  it('oldest_first: the oldest bill takes all it owes first, and a bill left with nothing gets no share', () => {
    const owing = [small({ billNumber: 'A-2', billDate: '2026-08-15' }), small({ billNumber: 'A-1', billDate: '2026-08-01', amountDue: '58.0000' })];
    expect(sharesOf(planOf(rebate, owing, 'oldest_first'))).toEqual([['A-1', '58.00', '8.00'], ['A-2', '174.00', '24.00']]);
    expect(sharesOf(planOf(rebate, two, 'oldest_first'))).toEqual([['A-1', '232.00', '32.00']]);
  });

  it('hold, the default, waits and names both bills and the key, in both languages', () => {
    const plan = planOf(rebate, two);
    expect(reasonOf(plan)).toEqual(['credit_note.received.refusal.spread_on_hold',
      expect.stringMatching(/names 2 bills of this entity \(A-1, A-2\).*pending define received_credit_note_spread/)]);
    if ('refusal' in plan) expect(t(plan.refusal.key, plan.refusal.params ?? {}, 'es')).toMatch(/nombra 2 gastos de esta entidad \(A-1, A-2\)/);
  });

  it('every bill is checked before any spread: a paid one, another vendor\'s or one in dollars waits by name', () => {
    expect(reasonOf(planOf(rebate, [two[0], small({ billNumber: 'A-2', status: 'paid', amountDue: '0.0000' })], 'pro_rata_by_total'))[0])
      .toBe('credit_note.received.refusal.bill_not_payable');
    expect(reasonOf(planOf(rebate, [two[0], small({ billNumber: 'A-2', vendorRfc: 'OTR010101AAA' })], 'oldest_first'))[1])
      .toMatch(/bill A-2 belongs to vendor OTR010101AAA/);
    expect(reasonOf(planOf(rebate, [small({ currency: 'USD', foreignCurrency: true }), two[1]], 'hold'))[0])
      .toBe('credit_note.received.refusal.bill_foreign_currency');
  });

  it('a note above what its bills owe together waits; so does a share above its own bill\'s balance', () => {
    const owing = [small({ billNumber: 'A-1', amountDue: '100.0000' }), small({ billNumber: 'A-2', amountDue: '100.0000' })];
    expect(reasonOf(planOf(rebate, owing, 'oldest_first'))).toEqual(['credit_note.received.refusal.exceeds_balances',
      expect.stringMatching(/is for 232\.00 and bills A-1, A-2 owe 200\.00 together/)]);
    const short = [small({ billNumber: 'A-1', amountDue: '100.0000' }), small({ billNumber: 'A-2' })];
    expect(reasonOf(planOf(rebate, short, 'pro_rata_by_total'))).toEqual(['credit_note.received.refusal.share_exceeds_balance',
      expect.stringMatching(/puts 116\.00 on bill A-1 under received_credit_note_spread = pro_rata_by_total, and that bill owes 100\.00/)]);
    expect(sharesOf(planOf(rebate, short, 'oldest_first'))).toEqual([['A-1', '100.00', '13.79'], ['A-2', '132.00', '18.21']]);
  });

  it('with shares it was posted with, plans the undone one alone, at what it was, whatever the spread answers now (MNE-001-1271)', () => {
    const before = [{ bill: two[0], total: '100.0000', stands: true }, { bill: two[1], total: '132.0000', stands: false }];
    expect(sharesOf(planOf(rebate, two, 'hold', before))).toEqual([['A-2', '132.00', '18.21']]);
    expect(sharesOf(planOf(rebate, [small({ billNumber: 'A-1', status: 'paid', amountDue: '0.0000' }), two[1]], 'hold',
      [{ ...before[0] }, before[1]]))).toEqual([['A-2', '132.00', '18.21']]);
    const low = small({ billNumber: 'A-2', amountDue: '50.0000' });
    expect(reasonOf(planOf(rebate, [two[0], low], 'hold', [before[0], { ...before[1], bill: low }]))).toEqual([
      'credit_note.received.refusal.undone_share_exceeds_balance', expect.stringMatching(/had put 132\.00 on bill A-2 before it was undone, and that bill now owes 50\.00/)]);
  });

  it('a share whose VAT is out of its bill\'s proportion waits: a bill at 8 % among bills at 16 %', () => {
    const eight = small({ billNumber: 'A-2', taxAmount: '80.0000', totalAmount: '1080.0000', amountDue: '1080.0000' });
    expect(reasonOf(planOf(rebate, [two[0], eight], 'pro_rata_by_total'))).toEqual(['credit_note.received.refusal.share_vat_out_of_proportion',
      expect.stringMatching(/puts 111\.86 with 15\.43 of VAT on bill A-2.*would carry 8\.29/)]);
  });

  it('a capitalised line on any of the bills waits', () => {
    const stock = small({ billNumber: 'A-2', lines: [{ accountId: 'a', amount: '1000', roles: ['inventario'] }] });
    expect(reasonOf(planOf(rebate, [two[0], stock], 'pro_rata_by_total'))[1]).toMatch(/Bill A-2 has a line .* role inventario/);
  });

  it('one bill posts as before, whatever the key says: the whole note on it', () => {
    for (const spread of ['hold', 'pro_rata_by_total', 'oldest_first'] as const) {
      expect(sharesOf(planOf(note(), [bill()], spread))).toEqual([['A-2001', '2320.00', '320.00']]);
    }
  });
});

describe('spreadCost: where the cost side goes (U3)', () => {
  const lines = [
    { accountId: 'acc-6100', amount: '1000.0000', roles: ['gasto'] },
    { accountId: 'acc-6200', amount: '2000.0000', roles: ['gasto'] },
  ];

  it('bill_accounts prorates over the expense lines and sums exactly', () => {
    expect(spreadCost('2000.00', lines, 'bill_accounts')).toEqual([
      { kind: 'account', accountId: 'acc-6100', amount: '666.6700' },
      { kind: 'account', accountId: 'acc-6200', amount: '1333.3300' },
    ]);
  });

  it('two lines on one account give one credit, and the last one takes the remainder', () => {
    const four = [...lines, { accountId: 'acc-6100', amount: '1000.0000', roles: ['gasto'] },
      { accountId: 'acc-6300', amount: '2000.0000', roles: ['gasto'] }];
    expect(spreadCost('100.00', four, 'bill_accounts')).toEqual([
      { kind: 'account', accountId: 'acc-6100', amount: '33.3300' },
      { kind: 'account', accountId: 'acc-6200', amount: '33.3300' },
      { kind: 'account', accountId: 'acc-6300', amount: '33.3400' },
    ]);
  });

  it('purchase_returns gives one line on the devolucion_compras role', () => {
    expect(spreadCost('2000.00', lines, 'purchase_returns')).toEqual([
      { kind: 'role', role: 'devolucion_compras', amount: '2000.0000' },
    ]);
  });
});

describe('the source type of the entry', () => {
  it('is an origin of the AP subledger, so ap reconcile will not read it as a manual entry', () => {
    expect(VENDOR_CREDIT_NOTE_SOURCE).toBe('vendor_credit_note');
    expect(ORIGENES_CXP).toContain(VENDOR_CREDIT_NOTE_SOURCE);
  });
});
