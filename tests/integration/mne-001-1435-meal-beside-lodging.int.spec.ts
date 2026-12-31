import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, reopenPolicy, resolvePolicy } from '../../src/services/policy/policy-service.js';
import { seedAccountRoles } from '../../src/services/xml-ingestion/account-roles-seed.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { construirDiot } from '../../src/services/sat/diot/index.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1435 · A MEAL BESIDE A HOTEL NIGHT, ON CREDIT, PAID BY TWO REP.
//
// LISR art. 28 fr. XX limits the consumption in the restaurant alone, and LIVA
// art. 5o. fr. I its VAT. By hand, lodging 10,000.00 + 1,600.00 and breakfast
// 500.00 + 80.00 = 12,180.00:
//   6100 10,000.00 and 42.50 · 1135 1,600.00 + 6.80 = 1,606.80 · 6900 457.50 + 73.20 = 530.70.
// Each half, 6,090.00, pays 840.00 of VAT: 803.40 creditable and 36.60 not. The
// ledger (1130), the VAT paper and the DIOT say the same in September and October.
//
// And a pet-food purchase on the generic key 01010101, which the word «comida»
// holds: answered `gasto` it is the cost of sales it was (5100), not 6100.
// ============================================================

const service = new PreRegistrationService();
type Sold = [key: string, text: string, amount: number, discount?: number, exempt?: 'exempt'];
const two = (n: number) => new Decimal(n).toFixed(2);
/** An Importe as the file states it: with its fraction of a cent, when it has one. */
const stated = (n: number) => (Number(n.toFixed(2)) === n ? n.toFixed(2) : String(Number(n.toFixed(6))));
const stamp = (uuid: string, date: string) =>
  `<tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="${date}T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/>`;
const NAMESPACES = 'xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:pago20="http://www.sat.gob.mx/Pagos20" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0"';

let f: Fixture;
let taxId: string;

/** `cash`: paid in cash (FormaPago 01). `ieps`: a rate of IEPS on every concept, which the VAT is computed on too. */
interface Paid { cash?: true; ieps?: number }
function invoice(uuid: string, rfc: string, sold: Sold[], method: 'PPD' | 'PUE' = 'PPD', { cash, ieps = 0 }: Paid = {}): string {
  // SubTotal and Descuento, each at the cent on its own.
  const gross = Number(two(sold.reduce((s, c) => s.plus(c[2]), new Decimal(0)).toNumber()));
  const discount = Number(two(sold.reduce((s, c) => s.plus(c[3] ?? 0), new Decimal(0)).toNumber()));
  const base = gross - discount;
  const vat = Number(sold.reduce((s, [, , amount, less = 0, exempt]) => s + (exempt ? 0 : (amount - less) * (1 + ieps) * 0.16), 0).toFixed(6));
  const excise = Number((base * ieps).toFixed(2));
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante ${NAMESPACES} Serie="B" Folio="${uuid.slice(0, 8)}" Fecha="2026-08-10T09:00:00" ${method === 'PPD' ? 'FormaPago="99"' : `FormaPago="${cash ? '01' : '04'}"`} MetodoPago="${method}" TipoDeComprobante="I" Moneda="MXN" SubTotal="${two(gross)}" ${discount ? `Descuento="${two(discount)}" ` : ''}Total="${two(Number((base + excise + Number(two(vat))).toFixed(4)))}" LugarExpedicion="06600">
<cfdi:Emisor Rfc="${rfc}" Nombre="Proveedor ${rfc}" RegimenFiscal="601"/><cfdi:Receptor Rfc="${taxId}" Nombre="Demo" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos>${sold.map(([key, text, amount, less = 0, exempt]) => `<cfdi:Concepto ClaveProdServ="${key}" ClaveUnidad="E48" Descripcion="${text}" Cantidad="1" ValorUnitario="${stated(amount)}" Importe="${stated(amount)}" ${less ? `Descuento="${stated(less)}" ` : ''}ObjetoImp="02"><cfdi:Impuestos><cfdi:Traslados>${ieps ? `<cfdi:Traslado Base="${stated(amount - less)}" Impuesto="003" TipoFactor="Tasa" TasaOCuota="${ieps.toFixed(6)}" Importe="${((amount - less) * ieps).toFixed(4)}"/>` : ''}<cfdi:Traslado Base="${stated((amount - less) * (1 + ieps))}" Impuesto="002" ${exempt ? 'TipoFactor="Exento"' : `TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${((amount - less) * (1 + ieps) * 0.16).toFixed(6)}"`}/></cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>`).join('')}</cfdi:Conceptos>
<cfdi:Impuestos TotalImpuestosTrasladados="${two(Number(two(vat)) + excise)}"/><cfdi:Complemento>${stamp(uuid, '2026-08-10')}</cfdi:Complemento></cfdi:Comprobante>`;
}

/** The REP of one half of the hotel bill. */
function halfPaid(bill: string, installment: number, date: string, before: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante ${NAMESPACES} Serie="P" Folio="${installment}" Fecha="${date}T12:00:00" TipoDeComprobante="P" Moneda="XXX" SubTotal="0" Total="0" LugarExpedicion="06600" Exportacion="01">
<cfdi:Emisor Rfc="HOT010101AB1" Nombre="Hotel" RegimenFiscal="601"/><cfdi:Receptor Rfc="${taxId}" Nombre="Demo" UsoCFDI="CP01" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
<cfdi:Conceptos><cfdi:Concepto ClaveProdServ="84111506" ClaveUnidad="ACT" Descripcion="Pago" Cantidad="1" ValorUnitario="0" Importe="0" ObjetoImp="01"/></cfdi:Conceptos>
<cfdi:Complemento><pago20:Pagos Version="2.0"><pago20:Totales MontoTotalPagos="6090.00"/><pago20:Pago FechaPago="${date}T12:00:00" FormaDePagoP="03" MonedaP="MXN" TipoCambioP="1" Monto="6090.00"><pago20:DoctoRelacionado IdDocumento="${bill}" MonedaDR="MXN" EquivalenciaDR="1" NumParcialidad="${installment}" ImpSaldoAnt="${two(before)}" ImpPagado="6090.00" ImpSaldoInsoluto="${two(before - 6090)}" ObjetoImpDR="02"><pago20:ImpuestosDR><pago20:TrasladosDR><pago20:TrasladoDR BaseDR="5250.00" ImpuestoDR="002" TipoFactorDR="Tasa" TasaOCuotaDR="0.160000" ImporteDR="840.00"/></pago20:TrasladosDR></pago20:ImpuestosDR></pago20:DoctoRelacionado></pago20:Pago></pago20:Pagos>${stamp(uuidv4().toUpperCase(), date)}</cfdi:Complemento></cfdi:Comprobante>`;
}

async function upload(uuid: string, rfc: string, sold: Sold[], method: 'PPD' | 'PUE' = 'PPD', paid: Paid = {}): Promise<string> {
  const up = await service.processXMLUpload(f.entityId, invoice(uuid, rfc, sold, method, paid), 'api', f.userId);
  const id = String(up.preRegistration.id);
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, f.entityId, f.cuentas['6100']]
  );
  return id;
}

/** What `bill inbox run` does with it; the lines of the bill's entry. */
async function run(id: string): Promise<{ bill: string; lines: string[] }> {
  const row = await query<Record<string, unknown>>(`SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
  const bill = ((await service.processToAccounting(row.rows[0], f.userId)).bill as { id: string }).id;
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM bills b JOIN journal_entry_lines l ON l.journal_entry_id = b.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE b.id = $1 AND b.entity_id = $2 ORDER BY a.code COLLATE "C", l.debit_amount DESC`,
    [bill, f.entityId]
  );
  return { bill, lines: rows.map((r) => r.line) };
}

/** The firm the cases of a block run on, with its two vendors and the panel answers given. */
async function firm(name: string, panel: Record<string, string> = {}): Promise<void> {
  f = await crearInquilino(name);
  taxId = (await query<{ tax_id: string }>(`SELECT tax_id FROM legal_entities WHERE id = $1`, [f.entityId])).rows[0].tax_id;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  for (const [key, value] of Object.entries({ lleva_inventarios: 'periodico', ...panel })) {
    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, key, value, f.userId);
  }
  for (const [rfc, merchandise] of [['HOT010101AB1', false], ['PET010101AB1', true]] as const) {
    await createVendor({
      entity_id: f.entityId, company_name: `Proveedor ${rfc}`, created_by: f.userId, tax_id: rfc, tax_id_type: 'rfc',
      currency_code: 'MXN', supplies_merchandise: merchandise,
    });
  }
}

beforeAll(() => firm('MNE-001-1435 meal beside a hotel night'), 300_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-1435 · a hotel bill with breakfast, on credit', () => {
  it('cuts the breakfast alone, and two REP credit 803.40 each month in the ledger, the VAT paper and the DIOT', async () => {
    const uuid = uuidv4().toUpperCase();
    // Fixture descriptions stay in Spanish: they are invoice data.
    const hotel = await run(await upload(uuid, 'HOT010101AB1', [['90111800', 'Hospedaje cinco noches', 10000], ['90101501', 'Desayuno', 500]]));
    expect(hotel.lines).toEqual(['1135 1606.80/0.00', '2110 0.00/12180.00', '6100 10000.00/0.00', '6100 42.50/0.00', '6900 530.70/0.00']);

    for (const [n, date, before] of [[1, '2026-09-10', 12180], [2, '2026-10-05', 6090]] as const) {
      const rep = await service.processXMLUpload(f.entityId, halfPaid(uuid, n, date, before), 'api', f.userId);
      await service.processToAccounting(rep.preRegistration, f.userId);
    }
    for (const month of [9, 10]) {
      const diot = await construirDiot({ tenantId: f.tenantId, entityId: f.entityId, anio: 2026, mes: month });
      const doc = diot.renglones.flatMap((r) => r.documentos).find((d) => d.billId === hotel.bill);
      expect(doc, `month ${month}`).toMatchObject({ ivaPagado: '803.4000', nonCreditableVat: '36.6000' });
      const paper = await buildIvaWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month });
      expect([paper.figures.creditable.tasa16.iva, paper.ledger.iva_acreditable], `month ${month}`).toEqual(['803.4000', '803.4000']);
      expect(paper.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    }
  }, 180_000);

  // Two yearly services of 500.004 less 500.00 leave 0.01 between them. A gift of 20,000.00 beside them brought back every
  // amount given away, and the bill of a cent waited to be told whether it was an asset or a prepaid expense.
  it.each(['PPD', 'PUE'] as const)('%s: a gift of 20,000.00 beside leftovers of a cent asks nothing and posts the cent', async (method) => {
    const left: Sold[] = [['81112200', 'Poliza anual de soporte', 500.004, 500], ['81112200', 'Poliza anual', 500.004, 500]];
    const gift: Sold = ['81112200', 'Poliza anual de cortesia', 20000, 20000];
    for (const sold of [[...left, gift], [gift, ...left]]) {
      expect((await run(await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method))).lines).toEqual(['2110 0.00/0.01', '6100 0.01/0.00']);
    }
  }, 120_000);
});

// Lodging 10,000.00 less 1,000.00 and breakfast 500.00 less 100.00 (9,400.00 + 1,504.00 = 10,904.00), each coded to an
// account of its own: 9,000.00 and 400.00 x 0.085 = 34.00; VAT 1,440.00 + 5.44; 366.00 + 58.56 = 424.56 to 6900.
describe('MNE-001-1435 · a discounted hotel bill, each concept coded to its own account', () => {
  it.each(['PPD', 'PUE'] as const)('%s: 9,000.00 on 6120 and 34.00 on 6200, and the bill keeps each line at its net', async (method) => {
    const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1',
      [['90111800', 'Hospedaje cinco noches', 10000, 1000], ['90101501', 'Desayuno', 500, 100]], method);
    await query(
      `UPDATE pre_registrations SET lines = jsonb_set(jsonb_set(lines, '{0,account_id}', to_jsonb($3::text)), '{1,account_id}', to_jsonb($4::text))
        WHERE id = $1 AND entity_id = $2`,
      [id, f.entityId, f.cuentas['6120'], f.cuentas['6200']]
    );
    const hotel = await run(id);
    expect(hotel.lines).toEqual(['1135 1445.44/0.00', '2110 0.00/10904.00', '6120 9000.00/0.00', '6200 34.00/0.00', '6900 424.56/0.00']);
    const { rows } = await query<{ line: string }>(
      `SELECT a.code || ' ' || bl.line_amount::numeric(19,2) || '/' || bl.tax_amount::numeric(19,2) AS line
         FROM bill_lines bl JOIN bills b ON b.id = bl.bill_id JOIN accounts a ON a.id = bl.account_id
        WHERE bl.bill_id = $1 AND b.entity_id = $2 ORDER BY bl.line_number`,
      [hotel.bill, f.entityId]
    );
    expect(rows.map((r) => r.line)).toEqual(['6120 9000.00/1440.00', '6200 400.00/64.00']);
  }, 60_000);
});

describe('MNE-001-1435 · food_service_kind answered «gasto»', () => {
  it('leaves merchandise on the cost of sales it had without the question', async () => {
    const id = await upload(uuidv4().toUpperCase(), 'PET010101AB1', [['01010101', 'Comida seca para perros 20 kg', 4000]]);
    await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer: 'gasto' }, f.userId);
    expect((await run(id)).lines).toEqual(['1135 640.00/0.00', '2110 0.00/4640.00', '5100 4000.00/0.00']);
  }, 60_000);
});

/** Each line of the document coded to the account given, as a person codes it before it is posted. */
async function codeLines(id: string, codes: string[]): Promise<void> {
  for (const [i, code] of codes.entries()) {
    await query(
      `UPDATE pre_registrations SET lines = jsonb_set(lines, ARRAY[$3::text, 'account_id'], to_jsonb($4::text)) WHERE id = $1 AND entity_id = $2`,
      [id, f.entityId, String(i), f.cuentas[code]]
    );
  }
}

/** The account and net of each line of the bill, in its order. */
async function billLines(bill: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || bl.line_amount::numeric(19,2) AS line
       FROM bill_lines bl JOIN bills b ON b.id = bl.bill_id JOIN accounts a ON a.id = bl.account_id
      WHERE bl.bill_id = $1 AND b.entity_id = $2 ORDER BY bl.line_number`,
    [bill, f.entityId]
  );
  return rows.map((r) => r.line);
}

// Merchandise 1,000.00 + 160.00 and catering 500.00 + 80.00 of a vendor of merchandise, both coded to 6100, on periodic
// books: 1,740.00. The merchandise is cost of sales whatever is answered of the catering, which was what moved it.
//   split_85: 42.50 · 6.80 · 457.50 + 73.20 = 530.70.
describe('MNE-001-1435 · the answer about the catering leaves the merchandise beside it on 5100', () => {
  const GOODS: Sold = ['10121800', 'Alimento para aves', 1000];
  const CATERING: Sold = ['90101600', 'Banquete', 500];
  const EXPECTED: Record<string, { entry: string[]; catering: string }> = {
    gasto: { entry: ['1135 240.00/0.00', '2110 0.00/1740.00', '5100 1000.00/0.00', '5100 500.00/0.00'], catering: '5100 500.00' },
    no_deducible: { entry: ['1135 160.00/0.00', '2110 0.00/1740.00', '5100 1000.00/0.00', '6900 580.00/0.00'], catering: '6900 500.00' },
    split_85: { entry: ['1135 166.80/0.00', '2110 0.00/1740.00', '5100 1000.00/0.00', '6100 42.50/0.00', '6900 530.70/0.00'], catering: '6100 500.00' },
  };
  it.each(['PPD', 'PUE'] as const)('%s: in the entry and in the bill lines, with the three answers and in either order', async (method) => {
    for (const [answer, { entry, catering }] of Object.entries(EXPECTED)) for (const sold of [[GOODS, CATERING], [CATERING, GOODS]]) {
      const id = await upload(uuidv4().toUpperCase(), 'PET010101AB1', sold, method);
      await codeLines(id, ['6100', '6100']);
      await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer }, f.userId);
      const { bill, lines } = await run(id);
      expect(lines, answer).toEqual(entry);
      expect(await billLines(bill), answer).toEqual(sold.map((s) => (s === GOODS ? '5100 1000.00' : catering)));
    }
  }, 180_000);
});

// A computer of 30,000.00 + 4,800.00 coded to 1210, and catering of 500.00, under the default `hold` of
// `capitalized_purchase_not_deductible`. Given away, the catering is no part of the purchase and its answer contradicts nothing.
describe('MNE-001-1435 · an asset beside catering, processed again after both answers', () => {
  const answered = async (method: 'PPD' | 'PUE', discount: number, food: string) => {
    const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['43211500', 'Equipo de cómputo', 30000], ['90101600', 'Banquete', 500, discount]], method);
    await codeLines(id, ['1210', '6100']);
    await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'gasto_vs_activo', answer: 'activo_fijo' }, f.userId);
    await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer: food }, f.userId);
    return run(id);
  };
  it.each(['PPD', 'PUE'] as const)('%s: given away it is posted with any answer; billed and not deductible it still waits', async (method) => {
    for (const food of ['no_deducible', 'gasto', 'split_85']) {
      expect((await answered(method, 500, food)).lines, food).toEqual(['1135 4800.00/0.00', '1210 30000.00/0.00', '2110 0.00/34800.00']);
    }
    await expect(answered(method, 0, 'no_deducible')).rejects.toMatchObject({ message: expect.stringMatching(/capitalized_purchase_not_deductible/) });
  }, 180_000);
});

// Catering alone, 30,000.00 + 4,800.00: as a meal 2,550.00 and 408.00 stay, and 31,842.00 is not deducted. Answered an asset
// too, it posted 30,000.00 on 1210 with its 4,800.00 credited, and the split was lost.
describe('MNE-001-1435 · one catering answered a meal and an asset', () => {
  it.each(['PPD', 'PUE'] as const)('%s: held naming both, in either order, with nothing posted; with one changed, it posts', async (method) => {
    const both = [['food_service_kind', 'split_85'], ['gasto_vs_activo', 'activo_fijo']] as const;
    for (const answers of [both, [...both].reverse()]) {
      const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['90101600', 'Banquete', 30000]], method);
      await codeLines(id, ['6100']);
      await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      for (const [decision, answer] of answers) await answerHeldDecision(f.entityId, id, { decision, answer }, f.userId);
      await expect(run(id)).rejects.toMatchObject({
        code: 'CFDI_REQUIERE_DECISION',
        messageKey: {
          key: 'error.CFDI_REQUIERE_DECISION.answers_combination_not_built',
          params: { answers: 'gasto_vs_activo = activo_fijo, food_service_kind = split_85', panelKey: 'none', id },
        },
      });
      expect((await query(`SELECT bill_id, journal_entry_id FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows)
        .toEqual([{ bill_id: null, journal_entry_id: null }]);
      await answerHeldDecision(f.entityId, id, { decision: 'gasto_vs_activo', answer: 'gasto' }, f.userId);
      expect((await run(id)).lines).toEqual(['1135 408.00/0.00', '2110 0.00/34800.00', '6100 2550.00/0.00', '6900 31842.00/0.00']);
    }
  }, 180_000);
});

// Lodging 1,000.00 + 160.00 and a bar bill of 200.00 + 32.00: fr. XX names the consumption in the bar, 232.00.
describe('MNE-001-1435 · a bar beside a hotel night', () => {
  it.each(['PPD', 'PUE'] as const)('%s: 232.00 to 6900, and the lodging keeps its deduction and its credit', async (method) => {
    const hotel = await run(await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['90101502', 'Bar', 200], ['90111800', 'Hospedaje', 1000]], method));
    expect(hotel.lines).toEqual(['1135 160.00/0.00', '2110 0.00/1392.00', '6100 1000.00/0.00', '6900 232.00/0.00']);
  }, 60_000);
});

// «Consumo de alimentos» on the generic key, 500.00 + 80.00, beside food of 1,000.00 + 160.00: 1,740.00 in all. Beside
// catering it is the same question; beside a restaurant it is asked on its own, and the restaurant keeps its rule.
//   split_85, either way: 1,500.00 x 0.085 = 127.50 · 20.40 · 1,372.50 + 219.60 = 1,592.10. Before, 585.00 · 93.60 · 1,061.40.
//   restaurant and no_deducible for the generic line: 85.00 · 13.60 · 915.00 + 146.40 + 580.00 = 1,641.40.
describe('MNE-001-1435 · an answer reaches the concepts it was asked of, and no others', () => {
  const GENERIC: Sold = ['01010101', 'Consumo de alimentos', 500];
  const answered = async (sold: Sold[], method: 'PPD' | 'PUE', answer: string) => {
    const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method);
    await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer }, f.userId);
    return (await run(id)).lines;
  };
  it.each(['PPD', 'PUE'] as const)('%s: beside catering and beside a restaurant, in either order', async (method) => {
    const SPLIT = ['1135 20.40/0.00', '2110 0.00/1740.00', '6100 85.00/0.00', '6100 42.50/0.00', '6900 1592.10/0.00'];
    for (const known of [['90101600', 'Banquete', 1000], ['90101501', 'Restaurante', 1000]] as Sold[]) {
      expect(await answered([known, GENERIC], method, 'split_85'), known[0]).toEqual(SPLIT);
      expect(await answered([GENERIC, known], method, 'split_85'), known[0]).toEqual(SPLIT);
    }
    expect(await answered([['90101501', 'Restaurante', 1000], GENERIC], method, 'no_deducible'))
      .toEqual(['1135 13.60/0.00', '2110 0.00/1740.00', '6100 85.00/0.00', '6900 1641.40/0.00']);
    expect(await answered([['90111800', 'Hospedaje', 10000], ['90101600', 'Banquete', 500]], method, 'no_deducible'))
      .toEqual(['1135 1600.00/0.00', '2110 0.00/12180.00', '6100 10000.00/0.00', '6900 580.00/0.00']);
  }, 120_000);

  // An exempt concept of 100.00 beside a meal of 50.03125 + 8.005 (158.04): the VAT is the meal's, to its last cent.
  it.each(['PPD', 'PUE'] as const)('%s: the cent the VAT was rounded by is no credit: 0.68 and 53.11, or 58.04 and no 1135', async (method) => {
    const sold: Sold[] = [['91111500', 'Servicio exento', 100, 0, 'exempt'], ['90101600', 'Banquete', 50.03125]];
    expect(await answered(sold, method, 'split_85')).toEqual(['1135 0.68/0.00', '2110 0.00/158.04', '6100 100.00/0.00', '6100 4.25/0.00', '6900 53.11/0.00']);
    expect(await answered(sold, method, 'no_deducible')).toEqual(['2110 0.00/158.04', '6100 100.00/0.00', '6900 58.04/0.00']);
  }, 60_000);
});

// By hand, the panel answered no_deducible: the breakfast, 500.00 + 80.00 = 580.00, goes to 6900 and the lodging stays
// whole. Before, its deductible share, 0.00, was planned as a line and the database refused the entry (23514).
// Lodging 100.005 and breakfast 50.005 (174.01): 100.01 and 4.25 · 16.68 · 45.75 + 7.32 = 53.07.
describe('MNE-001-1435 · posted in whole cents, and with no line of 0.00', () => {
  const post = async (sold: Sold[], method: 'PPD' | 'PUE') => (await run(await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method))).lines;

  it('concepts that state fractions of a cent add up to the CFDI, PPD and PUE', async () => {
    for (const method of ['PPD', 'PUE'] as const) {
      expect(await post([['90111800', 'Hospedaje', 100.005], ['90101501', 'Desayuno', 50.005]], method), method)
        .toEqual(['1135 16.68/0.00', '2110 0.00/174.01', '6100 100.01/0.00', '6100 4.25/0.00', '6900 53.07/0.00']);
    }
  }, 60_000);

  // Catering given away, 500.00 less 500.00, beside the room: nothing to move to 6900, and the answer is followed. A share of
  // 0.00 between two breakfasts of 0.030 and 0.029 leaves no line on either.
  it.each(['PPD', 'PUE'] as const)('%s: catering of 0.00 answered no_deducible is posted when it is processed again', async (method) => {
    const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['90111800', 'Hospedaje', 1000], ['90101600', 'Banquete de cortesía', 500, 500]], method);
    await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer: 'no_deducible' }, f.userId);
    expect((await run(id)).lines).toEqual(['1135 160.00/0.00', '2110 0.00/1160.00', '6100 1000.00/0.00']);
    expect((await post([['90111800', 'Hospedaje', 100.005], ['90101501', 'Café', 0.030], ['90101501', 'Té', 0.029]], method)).filter((l) => l.startsWith('6100')))
      .toEqual(['6100 100.01/0.00']);
  }, 60_000);

  // Lodging 1,000.004 and catering 500.004 given away: SubTotal 1,500.01 less Descuento 500.00 is 1,000.01, all of it the
  // lodging's. The cent went to 6900 with two of the three answers. A bar drink given away took the whole bill there.
  it.each(['PPD', 'PUE'] as const)('%s: the cent of the header is not of catering given away, whatever the answer, nor is a bar drink the bill', async (method) => {
    const LODGING = ['1135 160.00/0.00', '2110 0.00/1160.01', '6100 1000.01/0.00'];
    for (const answer of ['gasto', 'no_deducible', 'split_85']) {
      const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['90111800', 'Hospedaje', 1000.004], ['90101600', 'Banquete de cortesía', 500.004, 500.004]], method);
      await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer }, f.userId);
      expect((await run(id)).lines, answer).toEqual(LODGING);
    }
    expect(await post([['90111800', 'Hospedaje', 1000], ['90101502', 'Bebida de cortesía', 200, 200]], method))
      .toEqual(['1135 160.00/0.00', '2110 0.00/1160.00', '6100 1000.00/0.00']);
  }, 60_000);
});

// What a concept keeps is decided on its exact amounts, and rounded once. Of each case, the ledger says what the plan did.
describe('MNE-001-1435 · a fraction of a cent decides no question and moves no account', () => {
  const ORDERS = <T,>(xs: T[]): T[][] => [xs, [...xs].reverse()];
  /** The ids of the questions the run left on the CFDI. */
  const questions = async (id: string): Promise<string[]> => (await query<{ id: string }>(
    `SELECT d->>'id' AS id FROM pre_registrations pr JOIN xml_documents x ON x.id = pr.xml_document_id AND x.entity_id = pr.entity_id
       JOIN cfdi_classifications cc ON cc.entity_id = pr.entity_id AND lower(cc.cfdi_uuid) = lower(x.cfdi_uuid)
       CROSS JOIN LATERAL jsonb_array_elements(cc.decisions) AS d
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY d->>'id' COLLATE "C"`,
    [id, f.entityId]
  )).rows.map((r) => r.id);

  // Gas for a restaurant 500.00 + 80.00 in cash, a fuel and a meal, and another gas of which a discount leaves 0.004. It
  // posted 42.50, 6.80 and 530.70 with the fuel answered deductible.
  it('two answers about one gas are held naming both, whatever is left of the gas beside it; «not for vehicles» posts the split', async () => {
    for (const sold of ORDERS<Sold>([['15111510', 'Gas LP para restaurante', 500], ['15111510', 'Gas LP cocina', 500.004, 500]])) {
      const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, 'PUE', { cash: true });
      await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      await answerHeldDecision(f.entityId, id, { decision: 'combustible_efectivo', answer: 'gasto' }, f.userId);
      await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer: 'split_85' }, f.userId);
      await expect(run(id)).rejects.toMatchObject({ messageKey: { params: { answers: 'food_service_kind = split_85, combustible_efectivo = gasto' } } });
      expect((await query(`SELECT bill_id, journal_entry_id FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, f.entityId])).rows)
        .toEqual([{ bill_id: null, journal_entry_id: null }]);
      await answerHeldDecision(f.entityId, id, { decision: 'combustible_efectivo', answer: 'not_vehicle_fuel' }, f.userId);
      expect((await run(id)).lines).toEqual(['1135 6.80/0.00', '2110 0.00/580.00', '6100 42.50/0.00', '6900 530.70/0.00']);
    }
  }, 120_000);

  // Lodging 1,000.004 on 6120 and catering 500.004 less 500.00 on 6200. With the catering second, 6200 received 0.01.
  it.each(['PPD', 'PUE'] as const)('%s: 1,000.01 on the lodging and nothing on the account of the catering, in either order', async (method) => {
    for (const sold of ORDERS<Sold>([['90111800', 'Hospedaje', 1000.004], ['90101600', 'Banquete', 500.004, 500]])) {
      const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method);
      await codeLines(id, sold.map(([key]) => (key === '90111800' ? '6120' : '6200')));
      await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
      await answerHeldDecision(f.entityId, id, { decision: 'food_service_kind', answer: 'no_deducible' }, f.userId);
      expect((await run(id)).lines).toEqual(['1135 160.00/0.00', '2110 0.00/1160.01', '6120 1000.01/0.00']);
    }
  }, 120_000);

  // An exempt service of 100.00 and eight bar drinks that leave 0.032 between them, with 0.00512 of VAT: the header has 0.03
  // and 0.01. They posted 100.03 on the service and a VAT credit of 0.01 that no service gave (LIVA art. 5o.).
  it.each(['PPD', 'PUE'] as const)('%s: the leftovers of eight drinks are of the bar, never of the exempt service, and a full discount is of nobody', async (method) => {
    const drinks = (less: number) => Array.from({ length: 8 }, (_, n): Sold => ['90101502', `Bebida ${n + 1}`, 500.004, less]);
    for (const [less, lines] of [[500, ['2110 0.00/100.04', '6120 100.00/0.00', '6900 0.04/0.00']], [500.004, ['2110 0.00/100.00', '6120 100.00/0.00']]] as Array<[number, string[]]>) {
      for (const sold of ORDERS<Sold>([['80141600', 'Servicio exento', 100, 0, 'exempt'], ...drinks(less)])) {
        const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method);
        await codeLines(id, sold.map(([key]) => (key === '80141600' ? '6120' : '6200')));
        expect((await run(id)).lines).toEqual(lines);
      }
    }
  }, 120_000);

  // Two services of 100.004 with one description, one exempt, on 6120 and on 6200: 200.01 between them.
  it.each(['PPD', 'PUE'] as const)('%s: two services alike coded to two accounts post the same on each, in either order', async (method) => {
    const seen: string[][] = [];
    for (const sold of ORDERS<Sold>([['80141600', 'Servicio', 100.004, 0, 'exempt'], ['80141600', 'Servicio', 100.004]])) {
      const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method);
      await codeLines(id, sold.map((c) => (c[4] ? '6120' : '6200')));
      seen.push((await run(id)).lines);
    }
    expect(seen[0].slice(0, 2)).toEqual(['1135 16.00/0.00', '2110 0.00/216.01']);
    expect(seen[0].slice(2).map((l) => l.split(' ')[1]).sort()).toEqual(['100.00/0.00', '100.01/0.00']);
    expect(seen[1]).toEqual(seen[0]);
  }, 120_000);

  // A yearly service and a courtesy of 500.005 less 500.005: SubTotal 20,500.00, Descuento 500.01. It was held as 20,000.00.
  it.each(['PPD', 'PUE'] as const)('%s: a service of 19,999.99 is no asset for a courtesy, nor one of 4,999.99 prepaid', async (method) => {
    for (const [amount, vat, total, asked] of [[19999.99, '3200.00', '23199.99', ['gasto_vs_anticipado']], [4999.99, '800.00', '5799.99', []]] as Array<[number, string, string, string[]]>) {
      for (const sold of ORDERS<Sold>([['80141600', 'Servicio anual', amount], ['80141600', 'Cortesia', 500.005, 500.005]])) {
        const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method);
        expect((await run(id)).lines).toEqual([`1135 ${vat}/0.00`, `2110 0.00/${total}`, `6100 ${two(amount)}/0.00`]);
        expect(await questions(id)).toEqual(asked);
      }
    }
  }, 120_000);
});

describe('MNE-001-1435 · a firm whose panel answered no_deducible for restaurant meals', () => {
  const post = async (sold: Sold[], method: 'PPD' | 'PUE') => (await run(await upload(uuidv4().toUpperCase(), 'HOT010101AB1', sold, method))).lines;
  beforeAll(() => firm('MNE-001-1435 meals not deducted', { politica_restaurantes: 'no_deducible' }), 300_000);

  it('takes the breakfast to 6900 and leaves the lodging, PPD and PUE', async () => {
    for (const method of ['PPD', 'PUE'] as const) {
      expect(await post([['90111800', 'Hospedaje cinco noches', 10000], ['90101501', 'Desayuno', 500]], method), method)
        .toEqual(['1135 1600.00/0.00', '2110 0.00/12180.00', '6100 10000.00/0.00', '6900 580.00/0.00']);
    }
  }, 60_000);

  // 20,000.00 + 3,200.00 reaches the capitalization threshold. Answered «an expense», it went to 6100 with 3,200.00 creditable.
  it.each(['PPD', 'PUE'] as const)('%s: a restaurant bill that waits for «asset or expense», answered expense, posts 23,200.00 to 6900 with no credit', async (method) => {
    const id = await upload(uuidv4().toUpperCase(), 'HOT010101AB1', [['90101501', 'Cena de fin de año', 20000]], method);
    await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(f.entityId, id, { decision: 'gasto_vs_activo', answer: 'gasto' }, f.userId);
    await query(`UPDATE pre_registrations SET status = 'ready' WHERE id = $1 AND entity_id = $2`, [id, f.entityId]);
    expect((await run(id)).lines).toEqual(['2110 0.00/23200.00', '6900 23200.00/0.00']);
  }, 60_000);
});

// In cash, of a vendor of merchandise on periodic books, with the VAT of a refused asset sent to 6900 by the panel.
describe('MNE-001-1435 · paid in cash, each concept keeps the account of its own rule', () => {
  beforeAll(() => firm('MNE-001-1435 paid in cash', { capitalized_purchase_not_deductible: 'vat_to_non_deductible_expense' }), 300_000);
  /** The decisions the run left on the CFDI: `id` when it asks, `id=answer` when a person answered it. */
  const trail = async (id: string): Promise<string[]> => (await query<{ d: string }>(
    `SELECT d->>'id' || COALESCE('=' || (d->>'answer'), '') AS d
       FROM pre_registrations pr JOIN xml_documents x ON x.id = pr.xml_document_id AND x.entity_id = pr.entity_id
       JOIN cfdi_classifications cc ON cc.entity_id = pr.entity_id AND lower(cc.cfdi_uuid) = lower(x.cfdi_uuid)
       CROSS JOIN LATERAL jsonb_array_elements(cc.decisions) AS d
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY 1`,
    [id, f.entityId]
  )).rows.map((r) => r.d);
  /** Held, answered and posted: what it asked, what it took, the entry, and the account of each bill line. */
  const post = async (sold: Sold[], answers: Record<string, string>, paid: Paid) => {
    const id = await upload(uuidv4().toUpperCase(), 'PET010101AB1', sold, 'PUE', paid);
    if (Object.keys(answers).length > 0) await expect(run(id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    const asked = await trail(id);
    for (const [decision, answer] of Object.entries(answers)) await answerHeldDecision(f.entityId, id, { decision, answer }, f.userId);
    const { bill, lines } = await run(id);
    return { asked, taken: await trail(id), lines, bill: await billLines(bill) };
  };
  const COMPUTER: Sold = ['43211500', 'Equipo de cómputo', 30000];
  const CATERING: Sold = ['90101600', 'Banquete', 500];
  const GOODS: Sold = ['10121800', 'Alimento para aves', 3000];

  // Equipment 30,000.00 + 4,800.00 and catering 500.00 + 80.00 = 35,380.00: 5,380.00 is not deductible. The catering was in 1210.
  it('case A: equipment and catering, both refused: 30,000.00 on 1210 and 5,380.00 on 6900, in either order, and on the bill', async () => {
    const answers = { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible', food_service_kind: 'no_deducible' };
    const expected = {
      asked: ['efectivo_no_deducible', 'food_service_kind', 'gasto_vs_activo'],
      taken: ['efectivo_no_deducible=no_deducible', 'food_service_kind=no_deducible', 'gasto_vs_activo=activo_fijo'],
      lines: ['1210 30000.00/0.00', '2110 0.00/35380.00', '6900 5380.00/0.00'],
    };
    expect(await post([COMPUTER, CATERING], answers, { cash: true })).toEqual({ ...expected, bill: ['1210 30000.00', '6900 500.00'] });
    expect(await post([CATERING, COMPUTER], answers, { cash: true })).toEqual({ ...expected, bill: ['6900 500.00', '1210 30000.00'] });
  }, 120_000);

  // Merchandise 3,000.00 + 480.00 more: 38,860.00. In cash it is refused too, 5,380.00 + 3,480.00; by card only the catering is.
  it('case A with a third line of merchandise: refused with the rest in cash, and on 5100 by card, in either order', async () => {
    const byCard = { gasto_vs_activo: 'activo_fijo', food_service_kind: 'no_deducible' };
    for (const sold of [[COMPUTER, CATERING, GOODS], [GOODS, CATERING, COMPUTER]]) {
      const bill = (goods: string) => sold.map((c) => (c === COMPUTER ? '1210 30000.00' : c === CATERING ? '6900 500.00' : `${goods} 3000.00`));
      expect(await post(sold, { ...byCard, efectivo_no_deducible: 'no_deducible' }, { cash: true })).toEqual({
        asked: ['efectivo_no_deducible', 'food_service_kind', 'gasto_vs_activo'],
        taken: ['efectivo_no_deducible=no_deducible', 'food_service_kind=no_deducible', 'gasto_vs_activo=activo_fijo'],
        lines: ['1210 30000.00/0.00', '2110 0.00/38860.00', '6900 8860.00/0.00'], bill: bill('6900'),
      });
      expect(await post(sold, byCard, {})).toEqual({
        asked: ['food_service_kind', 'gasto_vs_activo'], taken: ['food_service_kind=no_deducible', 'gasto_vs_activo=activo_fijo'],
        lines: ['1135 5280.00/0.00', '1210 30000.00/0.00', '2110 0.00/38860.00', '5100 3000.00/0.00', '6900 580.00/0.00'], bill: bill('5100'),
      });
    }
  }, 180_000);

  // LP gas for a restaurant 500.00 + 80.00 raises two questions, fuel and food: 42.50, 6.80 and 530.70 are the split. It went
  // whole to the expense with its 80.00 credited, and beside a bar of 200.00 + 32.00 the refusal of the gas was lost too.
  it('two questions about one concept: the answer about food reaches the gas, alone and beside a bar, or the two are named', async () => {
    const GAS: Sold = ['15111510', 'Gas LP para restaurante', 500];
    const DRINKS: Sold = ['90101502', 'Bar', 200];
    const answered = (fuel: string, food: string) => ({ combustible_efectivo: fuel, food_service_kind: food });
    for (const answers of [answered('not_vehicle_fuel', 'split_85'), Object.fromEntries(Object.entries(answered('not_vehicle_fuel', 'split_85')).reverse())]) {
      const { asked, lines } = await post([GAS], answers, { cash: true });
      expect(asked).toEqual(['combustible_efectivo', 'food_service_kind']);
      // The vendor sells merchandise and the books are periodic, but a meal is never merchandise.
      expect(lines).toEqual(['1135 6.80/0.00', '2110 0.00/580.00', '6100 42.50/0.00', '6900 530.70/0.00']);
    }
    for (const sold of [[GAS, DRINKS], [DRINKS, GAS]]) {
      expect((await post(sold, answered('not_vehicle_fuel', 'no_deducible'), { cash: true })).lines).toEqual(['2110 0.00/812.00', '6900 812.00/0.00']);
    }
    await expect(post([GAS, DRINKS], answered('gasto', 'split_85'), { cash: true })).rejects.toMatchObject({
      messageKey: { params: { answers: 'food_service_kind = split_85, combustible_efectivo = gasto' } },
    });
  }, 180_000);

  // Merchandise 3,000.00, IEPS 8 % 240.00, VAT 3,240.00 x 0.16 = 518.40: 3,758.40. Stated, `costo` took it to 6100.
  it('case B: merchandise with IEPS stays on 5100, whether the panel states the treatment or not, in cash with the form corrected and by card', async () => {
    const scope = { tenantId: f.tenantId, entityId: f.entityId };
    const inCash = () => post([GOODS], { efectivo_no_deducible: 'gasto' }, { cash: true, ieps: 0.08 });
    const card = () => post([GOODS], {}, { ieps: 0.08 });
    const COST = { lines: ['1135 518.40/0.00', '2110 0.00/3758.40', '5100 3240.00/0.00'], bill: ['5100 3000.00'] };
    // Not stated, the treatment is a question of the panel and the default posts; stated, the run no longer asks it.
    expect(await inCash()).toMatchObject({ ...COST, asked: ['efectivo_no_deducible', 'ieps_acreditable'], taken: ['efectivo_no_deducible=gasto', 'ieps_acreditable'] });
    expect(await card()).toMatchObject(COST);
    await resolvePolicy(scope, 'tratamiento_ieps', 'costo', f.userId);
    expect(await inCash()).toEqual({ ...COST, asked: ['efectivo_no_deducible'], taken: ['efectivo_no_deducible=gasto'] });
    expect(await card()).toMatchObject({ ...COST, taken: [] });
    await reopenPolicy(scope, 'tratamiento_ieps');
    await resolvePolicy(scope, 'tratamiento_ieps', 'acreditable', f.userId);
    await seedAccountRoles(f.entityId, f.tenantId, f.userId);
    const CREDITED = { lines: ['1135 518.40/0.00', '1166 240.00/0.00', '2110 0.00/3758.40', '5100 3000.00/0.00'], bill: ['5100 3000.00'] };
    expect(await inCash()).toEqual({ ...CREDITED, asked: ['efectivo_no_deducible'], taken: ['efectivo_no_deducible=gasto'] });
    expect(await card()).toMatchObject({ ...CREDITED, taken: [] });
  }, 180_000);
});
