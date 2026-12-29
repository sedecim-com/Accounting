import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

vi.mock('../../src/database/connection.js', () => ({
  query: (sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
    if (/FROM accounts WHERE entity_id/.test(sql)) {
      return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: `account-${code}`, code })) });
    }
    if (/FROM legal_parameters/.test(sql)) {
      return Promise.resolve({ rows: [{ value: '0.0850', unit: 'rate', effective_from: '2014-01-01', source_url: 'https://example.test/lisr', source_note: null }] });
    }
    throw new Error(`Unexpected query: ${sql}`);
  },
}));

import { planearAsiento, planContabilizable } from '../../src/services/xml-ingestion/cfdi-posting-plan.js';

// ============================================================
// MNE-001-1435 · THE LINES OF A CUT MEAL ADD UP TO THE CENTS OF THE DOCUMENT,
// AND NONE OF THEM IS ZERO.
//
// c_ClaveProdServ 90111800 lodging, 90101501 restaurant; share 0.085.
//
// By hand, lodging 100.005 and breakfast 50.005 (SubTotal 150.01, VAT 24.00):
//   expense 150.01 - 50.005 + 4.25 = 104.255 -> 104.26 = 100.01 + 4.25;
//   VAT 24.00 - 8.00 + 0.68 = 16.68; not deductible 45.75 + 7.32 = 53.07; in all, 174.01.
// Before, the lodging went whole, 100.005, and the entry was a half cent short.
// ============================================================
const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'],
];
const LODGING = '90111800';
const MEAL = '90101501';
const CATERING = '90101600';
interface Concept { key: string; amount: string; discount?: string; exempt?: true }

const total = (cs: Concept[], of: (c: Concept) => Decimal.Value) => cs.reduce((s, c) => s.plus(of(c)), new Decimal(0));
const net = (c: Concept) => new Decimal(c.amount).minus(c.discount ?? 0);
const vatOf = (c: Concept) => (c.exempt ? new Decimal(0) : net(c).times('0.16').toDecimalPlaces(6));

function xml(cs: Concept[], method: 'PPD' | 'PUE'): string {
  const subtotal = total(cs, (c) => c.amount).toDecimalPlaces(2);
  const discount = total(cs, (c) => c.discount ?? 0).toDecimalPlaces(2);
  const vat = total(cs, vatOf).toDecimalPlaces(2);
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="C" Folio="1" Fecha="2026-08-20T10:00:00" ${method === 'PPD' ? 'FormaPago="99" MetodoPago="PPD"' : 'FormaPago="04" MetodoPago="PUE"'} TipoDeComprobante="I" Moneda="MXN" SubTotal="${subtotal.toFixed(2)}" ${discount.isZero() ? '' : `Descuento="${discount.toFixed(2)}" `}Total="${subtotal.minus(discount).plus(vat).toFixed(2)}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="HOT010101AB1" Nombre="Hotel" RegimenFiscal="601"/><cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${cs.map((c) => `<cfdi:Concepto ClaveProdServ="${c.key}" ClaveUnidad="E48" Descripcion="Servicio" Cantidad="1" ValorUnitario="${c.amount}" Importe="${c.amount}" ${c.discount ? `Descuento="${c.discount}" ` : ''}ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${net(c).toString()}" Impuesto="002" ${c.exempt ? 'TipoFactor="Exento"' : `TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${vatOf(c).toString()}"`}/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${vat.toFixed(2)}"/><cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="14350000-1435-4435-8435-143500001435" FechaTimbrado="2026-08-20T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento></cfdi:Comprobante>`;
}

/** The plan of that CFDI, concept k coded to account `coded-k`. */
const planOf = (cs: Concept[], extra: Record<string, unknown> = {}, method: 'PPD' | 'PUE' = 'PPD') =>
  planearAsiento({
    entityId: 'e1', entityRfc: 'XAXX010101000', xml: xml(cs, method), referencia: 'BILL',
    renglones: cs.map((c, i) => ({
      line_number: i + 1, descripcion: `Concept ${i + 1}`, importe: Number(c.amount), account_id: `coded-${i + 1}`,
      ...(c.discount ? { discount: Number(c.discount) } : {}), vat: vatOf(c).toNumber(),
    })),
    vendorExists: true, periodOpen: true, satStatus: 'vigente', ...extra,
  });
type Plan = Awaited<ReturnType<typeof planOf>>;
const lines = (p: Plan) => p.lineas.map((l) => `${l.account_id} ${l.debit_amount ?? '-'}/${l.credit_amount ?? '-'}`);
const debits = (p: Plan) => total([], () => 0).plus(p.lineas.reduce((s, l) => s.plus(l.debit_amount ?? 0), new Decimal(0))).toFixed(4);

/** Balanced at the CFDI's total, every line above zero and in whole cents. */
function expectSound(p: Plan, name = ''): void {
  expect(planContabilizable(p), name).toMatchObject({ ok: true });
  for (const l of p.lineas) {
    const amount = new Decimal(l.debit_amount ?? l.credit_amount ?? 0);
    expect(amount.greaterThan(0), `${name} ${l.account_id} ${amount.toString()}`).toBe(true);
    expect(amount.decimalPlaces(), `${name} ${l.account_id} ${amount.toString()}`).toBeLessThanOrEqual(2);
  }
}

describe.each(['PPD', 'PUE'] as const)('MNE-001-1435 · a meal beside something else, %s', (method) => {
  it('100.005 and 50.005: 100.01 + 4.25, 16.68 and 53.07 are the 174.01 of the CFDI', async () => {
    const p = await planOf([{ key: LODGING, amount: '100.005' }, { key: MEAL, amount: '50.005' }], {}, method);
    expectSound(p);
    expect(lines(p)).toEqual(['coded-1 100.0100/-', 'coded-2 4.2500/-', 'account-1135 16.6800/-', 'account-6900 53.0700/-', 'account-2110 -/174.0100']);
  });

  it('333.337 and 66.663: 333.34 + 5.67, 54.24 and 70.75 are 464.00', async () => {
    const p = await planOf([{ key: LODGING, amount: '333.337' }, { key: MEAL, amount: '66.663' }], {}, method);
    expectSound(p);
    expect(lines(p)).toEqual(['coded-1 333.3400/-', 'coded-2 5.6700/-', 'account-1135 54.2400/-', 'account-6900 70.7500/-', 'account-2110 -/464.0000']);
  });

  it('the panel answered no_deducible leaves no line for the breakfast: 10,000.00 · 1,600.00 · 580.00', async () => {
    const p = await planOf([{ key: LODGING, amount: '10000' }, { key: MEAL, amount: '500' }], { answers: { consumo_restaurante: 'no_deducible' } }, method);
    expectSound(p);
    expect(lines(p)).toEqual(['coded-1 10000.0000/-', 'account-1135 1600.0000/-', 'account-6900 580.0000/-', 'account-2110 -/12180.0000']);
  });
});

// Lodging 10,000.00 less 1,000.00 and breakfast 500.00 less 100.00, 9,400.00 + 1,504.00 = 10,904.00: 9,000.00 and
// 400.00 x 0.085 = 34.00, each on its account; VAT 1,440.00 + 5.44; not deductible 366.00 + 58.56 = 424.56.
// Read gross, the two added up to 10,042.50 and the 9,034.00 went whole to the account of the role.
describe.each(['PPD', 'PUE'] as const)('MNE-001-1435 · each concept opens net of its own discount, %s', (method) => {
  const DISCOUNTED: Concept[] = [{ key: LODGING, amount: '10000', discount: '1000' }, { key: MEAL, amount: '500', discount: '100' }];
  it('a meal beside a lodging: 9,000.00 and 34.00 on the two accounts they were coded to', async () => {
    const p = await planOf(DISCOUNTED, {}, method);
    expectSound(p);
    expect(p.desglose).toBe('abierta');
    expect(p.avisos.join('\n')).not.toMatch(/desglose/);
    expect(lines(p)).toEqual(['coded-1 9000.0000/-', 'coded-2 34.0000/-', 'account-1135 1445.4400/-', 'account-6900 424.5600/-', 'account-2110 -/10904.0000']);
  });

  it('with no meal, and where the VAT is cost of each concept', async () => {
    const plain = [DISCOUNTED[0], { key: '91111500', amount: '500', discount: '100' }];
    const p = await planOf(plain, {}, method);
    expect(p.desglose).toBe('abierta');
    expect(lines(p).slice(0, 2)).toEqual(['coded-1 9000.0000/-', 'coded-2 400.0000/-']);
    const cost = await planOf(plain, { purchaseTaxIsCost: true, cashBasisVat: false }, method);
    expect(cost.desglose).toBe('abierta');
    expect(lines(cost)).toEqual(['coded-1 10440.0000/-', 'coded-2 464.0000/-', 'account-2110 -/10904.0000']);
  });
});

// An exempt concept of 100.00 and a meal of 50.03125 + 8.005 (SubTotal 150.03, VAT 8.01, total 158.04). The VAT is the
// meal's to the cent: nothing else on the CFDI carries any. By hand:
//   no_deducible: 100.00 on the expense, no 1135, 50.03 + 8.01 = 58.04 on 6900. Before, 0.01 stayed creditable.
//   split_85: 50.03 x 0.085 = 4.25; 8.01 x 0.085 = 0.68; 45.78 + 7.33 = 53.11. Before, 0.69.
describe.each(['PPD', 'PUE'] as const)('MNE-001-1435 · the cent the VAT was rounded by is the meal\'s and no credit, %s', (method) => {
  const beside = (key: string): Concept[] => [{ key: '91111500', amount: '100', exempt: true }, { key, amount: '50.03125' }];
  it.each([[MEAL, 'consumo_restaurante'], [CATERING, 'food_service_kind']])('%s beside an exempt concept: 58.04, or 0.68 and 53.11', async (key, question) => {
    const none = await planOf(beside(key), { answers: { [question]: 'no_deducible' } }, method);
    expectSound(none);
    expect(lines(none)).toEqual(['coded-1 100.0000/-', 'account-6900 58.0400/-', 'account-2110 -/158.0400']);
    const split = await planOf(beside(key), { answers: { [question]: 'split_85' } }, method);
    expectSound(split);
    expect(lines(split)).toEqual(['coded-1 100.0000/-', 'coded-2 4.2500/-', 'account-1135 0.6800/-', 'account-6900 53.1100/-', 'account-2110 -/158.0400']);
  });

  it('an exempt meal beside a taxed concept leaves the credit whole: 8.01', async () => {
    const p = await planOf([{ key: LODGING, amount: '50.03125' }, { key: MEAL, amount: '100', exempt: true }], { answers: { consumo_restaurante: 'no_deducible' } }, method);
    expectSound(p);
    expect(lines(p)).toEqual(['coded-1 50.0300/-', 'account-1135 8.0100/-', 'account-6900 100.0000/-', 'account-2110 -/158.0400']);
  });
});

describe('MNE-001-1435 · the same with more concepts', () => {
  it('two meals beside a room, and three concepts whose thirds fall a tenth of a cent short of the subtotal', async () => {
    const two = await planOf([{ key: LODGING, amount: '100.003' }, { key: MEAL, amount: '50.003' }, { key: MEAL, amount: '50.004' }]);
    expectSound(two);
    expect(lines(two).slice(0, 3)).toEqual(['coded-1 100.0000/-', 'coded-2 4.2500/-', 'coded-3 4.2500/-']);
    const thirds = await planOf([{ key: LODGING, amount: '33.333' }, { key: '91111500', amount: '33.333' }, { key: MEAL, amount: '33.333' }]);
    expectSound(thirds);
    expect(lines(thirds).slice(0, 3)).toEqual(['coded-1 33.3300/-', 'coded-2 33.3400/-', 'coded-3 2.8300/-']);
  });

  it('a meal so small that its share is under half a cent leaves no line either', async () => {
    expectSound(await planOf([{ key: LODGING, amount: '100' }, { key: MEAL, amount: '0.05' }]));
  });

  it('300 CFDIs of two to six concepts, meals and not, at one to six decimals, with and without discounts: all sound, each on its own account', async () => {
    let seed = 1435;
    const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    for (let run = 0; run < 300; run++) {
      const decimals = 1 + next(6);
      const discounted = next(3) === 0;
      const cs: Concept[] = Array.from({ length: 2 + next(5) }, (_, k) => {
        const amount = new Decimal(1 + next(50000)).div(100).plus(new Decimal(next(1000000)).div(1000000)).toDecimalPlaces(decimals);
        return {
          key: k === 0 ? MEAL : [LODGING, MEAL, CATERING][next(3)], amount: amount.toString(),
          ...(next(3) === 0 ? { exempt: true as const } : {}),
          ...(discounted ? { discount: amount.times(next(50)).div(100).toDecimalPlaces(decimals).toString() } : {}),
        };
      });
      const answers = {
        consumo_restaurante: next(4) === 0 ? 'no_deducible' : 'split_85',
        food_service_kind: ['no_deducible', 'split_85', 'gasto'][next(3)],
      };
      const SHARE: Record<string, string> = { no_deducible: '0', split_85: '0.085', gasto: '1' };
      const kept = (c: Concept) => (c.key === MEAL ? SHARE[answers.consumo_restaurante] : c.key === CATERING ? SHARE[answers.food_service_kind] : '1');
      const p = await planOf(cs, { answers });
      const name = `run ${run} ${JSON.stringify(answers)} ${JSON.stringify(cs)}`;
      expectSound(p, name);
      // Each question's cut may round its VAT by half a cent; the CFDI's own cent is never credit.
      const credit = new Decimal(p.lineas.find((l) => l.account_id === 'account-1135')?.debit_amount ?? 0);
      const creditable = total(cs, (c) => vatOf(c).times(kept(c)));
      expect(credit.minus(creditable).toNumber(), `${name}: ${credit.toFixed(2)} for ${creditable.toString()}`).toBeLessThanOrEqual(0.015);
      if (creditable.isZero()) expect(credit.toFixed(2), name).toBe('0.00');
      // A CFDI with nothing deductible has no expense to open; any other opens, concept by concept.
      if (!cs.every((c) => kept(c) === '0')) {
        expect(p.desglose, name).toBe('abierta');
        expect(lines(p).filter((l) => l.startsWith('account-6100')), name).toEqual([]);
        cs.forEach((c, k) => {
          const posted = new Decimal(p.lineas.find((l) => l.account_id === `coded-${k + 1}`)?.debit_amount ?? 0);
          const exact = net(c).times(kept(c));
          // A cumulative cent, and on the largest line the cents the roundings of the document leave.
          expect(posted.minus(exact).abs().toNumber(), `${name} concept ${k + 1}: ${posted.toFixed(2)} for ${exact.toString()}`).toBeLessThanOrEqual(0.03);
        });
      }
      expect(debits(p)).toBe(new Decimal(p.clasificacion.facts.total).toFixed(4));
    }
  });
});

describe('a CFDI with no meal posts in cents too: the ledger refuses a finer line (LINE_FINER_THAN_MINOR_UNIT)', () => {
  it('333.337 and 66.663 as 333.34 and 66.66; three of 33.333 add up to their 100.00', async () => {
    const plain = await planOf([{ key: LODGING, amount: '333.337' }, { key: '91111500', amount: '66.663' }]);
    expectSound(plain);
    expect(lines(plain).slice(0, 2)).toEqual(['coded-1 333.3400/-', 'coded-2 66.6600/-']);
    const thirds = await planOf(Array.from({ length: 3 }, () => ({ key: LODGING, amount: '33.333' })));
    expectSound(thirds);
    expect(lines(thirds).slice(0, 3)).toEqual(['coded-1 33.3300/-', 'coded-2 33.3400/-', 'coded-3 33.3300/-']);
  });

  it('a concept given away, at 0.00, leaves no line', async () => {
    expectSound(await planOf([{ key: LODGING, amount: '1000' }, { key: '91111500', amount: '0' }]));
  });
});
