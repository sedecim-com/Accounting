import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';
import type { LegalParameterInForce } from '../../src/services/jurisdiction/legal-parameters.js';
import { WITHHOLDING_KEYS, type LegalParameterReader } from '../../src/services/xml-ingestion/withholding-law.js';
import { keyedOperationOf, PRODUCT_KEY_FAMILIES } from '../../src/services/xml-ingestion/withholding-families.js';
import { DEFAULT_THRESHOLDS } from '../../src/services/xml-ingestion/cfdi-decisions.js';

// ============================================================
// MNE-001-057 · #309: freight (4 % VAT) and RESICO (1.25 % ISR) are withheld
// by law, and a CFDI whose declared withholding differs from the law's is
// held with a question to the accountant, never corrected. The law is
// injected here; the integration spec reads migration 175.
// ============================================================

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', name), 'utf-8');
const FREIGHT = fixture('fletes-pm.xml');
const RESICO = fixture('resico-pf-626.xml');
const LEASE = fixture('arrendamiento-pf-606.xml');
const ENTITY_RFC = 'EMP010101AB1';

const LAW: Record<string, string> = {
  [WITHHOLDING_KEYS.professionalFeesIsr]: '0.1000',
  [WITHHOLDING_KEYS.leaseIsr]: '0.1000',
  [WITHHOLDING_KEYS.vatThirds]: '2.0000',
  [WITHHOLDING_KEYS.freightVat]: '0.0400',
  [WITHHOLDING_KEYS.resicoIsr]: '0.0125',
};

function readerOf(law: Record<string, string>, calls: string[] = []): LegalParameterReader {
  return async (key, onDate) => {
    calls.push(`${key}@${onDate}`);
    return {
      jurisdiction: 'MX', key, value: law[key], unit: 'rate', effectiveFrom: '2006-12-05',
      sourceUrl: 'https://example.test/law', sourceNote: null,
    } satisfies LegalParameterInForce;
  };
}

const SEEDED = new Map(Object.entries(ROLE_MAP).map(([role, code]) => [role, { code, name: code }]));
const classify = (xml: string, read: LegalParameterReader, entityRfc = ENTITY_RFC) =>
  classifyXml(xml, {
    entityId: 'e1', entityRfc, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: read,
    // MNE-001-922: an 8 % CFDI of 2026-08-05 is judged against the border decree; this is migration 376's northern row.
    readBorderRate: async (key: string) => ({
      jurisdiction: 'MX', key, value: '0.0800', unit: 'rate', effectiveFrom: '2019-01-01', sourceUrl: 'https://dof.gob.mx/nota_detalle.php?codigo=5547485&fecha=31/12/2018', sourceNote: null,
    }),
  });
const withheld = (c: Awaited<ReturnType<typeof classify>>) =>
  c.lines.filter((l) => l.role.endsWith('_retenido_por_pagar')).map((l) => [l.accountCode, l.credit]);

/** Rewrites the declared VAT withheld of the freight fixture, keeping the CFDI balanced. */
function freightDeclaring(vat: string): string {
  const total = (11600 - Number(vat)).toFixed(2);
  return FREIGHT.replace(/Importe="400\.00"/g, `Importe="${vat}"`)
    .replace('TotalImpuestosRetenidos="400.00"', `TotalImpuestosRetenidos="${vat}"`)
    .replace('Total="11200.00"', `Total="${total}"`);
}

describe('withholdings on freight and RESICO, by law', () => {
  it('freight to a legal entity: 4 % of the consideration as VAT, whoever the carrier is, and no ISR', async () => {
    const calls: string[] = [];
    const c = await classify(FREIGHT, readerOf(LAW, calls));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2142', 400]]);
    expect(calls).toEqual([`${WITHHOLDING_KEYS.freightVat}@2026-08-03`]);
  });

  it('an individual in RESICO: 1.25 % ISR and two thirds of the VAT on a professional service', async () => {
    const calls: string[] = [];
    const c = await classify(RESICO, readerOf(LAW, calls));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 125], ['2142', 1066.67]]);
    expect(calls).toEqual([
      `${WITHHOLDING_KEYS.resicoIsr}@2026-08-04`,
      `${WITHHOLDING_KEYS.vatThirds}@2026-08-04`,
    ]);
  });

  it('a RESICO sale of goods: 1.25 % ISR and no VAT withheld, and it posts', async () => {
    const goods = RESICO.replace(/\s*<cfdi:Retencion [^>]*Impuesto="002"[^>]*\/>/g, '')
      .replace('TotalImpuestosRetenidos="1191.67"', 'TotalImpuestosRetenidos="125.00"')
      .replace('Total="10408.33"', 'Total="11475.00"')
      .replace('ClaveProdServ="80101500"', 'ClaveProdServ="44121600"');
    const c = await classify(goods, readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 125]]);
  });

  it('a RESICO carrier: the freight VAT and the RESICO ISR together', async () => {
    const xml = freightDeclaring('400.00')
      .replace('Rfc="TCA010101AB2" Nombre="Transportes de Carga Sinteticos SA de CV" RegimenFiscal="601"',
        'Rfc="MOPL800101HB3" Nombre="Lucia Morales Pena" RegimenFiscal="626"')
      .replace('<cfdi:Retencion Base="10000.00" Impuesto="002"',
        '<cfdi:Retencion Base="10000.00" Impuesto="001" TipoFactor="Tasa" TasaOCuota="0.012500" Importe="125.00"/>\n' +
        '          <cfdi:Retencion Base="10000.00" Impuesto="002"')
      .replace('<cfdi:Retencion Impuesto="002"', '<cfdi:Retencion Impuesto="001" Importe="125.00"/><cfdi:Retencion Impuesto="002"')
      .replace('TotalImpuestosRetenidos="400.00"', 'TotalImpuestosRetenidos="525.00"')
      .replace('Total="11200.00"', 'Total="11075.00"');
    const c = await classify(xml, readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 125], ['2142', 400]]);
  });

  it('ACCEPTANCE: a CFDI withholding that differs from the computed one is flagged, held and asked, not corrected', async () => {
    // The carrier declares 6 % instead of the 4 % of RLIVA 3-II.
    const c = await classify(freightDeclaring('600.00'), readerOf(LAW));
    expect(c.verdict).toBe('needs_input');
    // The reason of the hold names both figures, not an entry that fails to balance.
    expect(c.reason).toMatch(/VAT 400\.00, but the CFDI declares ISR 0\.00 and VAT 600\.00/);
    expect(c.decisions.map((d) => [d.id, d.severity])).toEqual([['withholding_mismatch', 'blocking']]);
    expect(c.decisions[0].question).toMatch(/TCA010101AB2/);
    // It can be answered: the options are the panel key's, the default holds.
    expect(c.decisions[0].options.map((o) => o.value))
      .toEqual(['request_substitute_cfdi', 'withhold_by_law', 'record_as_issued']);
    expect(c.decisions[0].default).toBe('request_substitute_cfdi');
    expect(c.decisions[0].context).toMatch(/vat\.withholding\.freight_rate = 0\.0400/);
    // The law's amount is what would be booked; the CFDI's 600 is never taken.
    expect(withheld(c)).toEqual([['2142', 400]]);
  });

  it('a RESICO CFDI declaring the 10 % of an ordinary individual is flagged the same way', async () => {
    const xml = RESICO.replace(/Importe="125\.00"/g, 'Importe="1000.00"')
      .replace('TotalImpuestosRetenidos="1191.67"', 'TotalImpuestosRetenidos="2066.67"')
      .replace('Total="10408.33"', 'Total="9533.33"');
    const c = await classify(xml, readerOf(LAW));
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/ISR 125\.00 and VAT 1066\.67, but the CFDI declares ISR 1000\.00/);
    expect(c.decisions.map((d) => d.id)).toContain('withholding_mismatch');
  });

  it('a lease\'s discrepancy (MNE-001-056) is now said as the reason too, not as an unbalanced entry', async () => {
    const c = await classify(LEASE, readerOf({ ...LAW, [WITHHOLDING_KEYS.leaseIsr]: '0.2000' }));
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/^Withholding by law on a lease CFDI: ISR 1600\.00/);
    expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
  });

  it('within the rounding the CFDI\'s cents stand and nothing is asked', async () => {
    const c = await classify(freightDeclaring('400.01'), readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(c.decisions).toEqual([]);
    expect(withheld(c)).toEqual([['2142', 400.01]]);
  });

  it('freight to an individual is not withheld: the law is not read', async () => {
    const calls: string[] = [];
    const xml = FREIGHT.replace(/EMP010101AB1/g, 'XAXX010101000');
    await classify(xml, readerOf(LAW, calls), 'XAXX010101000');
    expect(calls).toEqual([]);
  });

  it('freight next to a good is not computed: it may be part of the sale (LIVA 12), and the warning says so', async () => {
    const calls: string[] = [];
    const xml = cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 16, vatWithheld: 400 },
      { code: '44121600', amount: 1000, vat: 16 },
    ]);
    const c = await classify(xml, readerOf(LAW, calls));
    expect(calls).toEqual([]);
    // What the CFDI declares is booked.
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2142', 400]]);
    expect(c.warnings.join('\n')).toMatch(/Land freight of 10000\.00 billed next to goods: .*VAT withheld 400\.00.*LIVA art\. 12/);
  });
});

// ── Review of PR #525 ────────────────────────────────────────

const CARRIER = { rfc: 'TCA010101AB2', regime: '601' };
const RESICO_PF = { rfc: 'MOPL800101HB3', regime: '626' };

interface ConceptSpec { code: string; amount: number; vat?: 16 | 8 | 0; isrWithheld?: number; vatWithheld?: number }

const money = (n: number) => n.toFixed(2);

function conceptXml(k: ConceptSpec): string {
  const transfer = k.vat === undefined
    ? ''
    : `<cfdi:Traslados><cfdi:Traslado Base="${money(k.amount)}" Impuesto="002" TipoFactor="Tasa" ` +
      `TasaOCuota="${(k.vat / 100).toFixed(6)}" Importe="${money((k.amount * k.vat) / 100)}"/></cfdi:Traslados>`;
  const rets =
    (k.isrWithheld ? `<cfdi:Retencion Base="${money(k.amount)}" Impuesto="001" TipoFactor="Tasa" TasaOCuota="0.012500" Importe="${money(k.isrWithheld)}"/>` : '') +
    (k.vatWithheld ? `<cfdi:Retencion Base="${money(k.amount)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.040000" Importe="${money(k.vatWithheld)}"/>` : '');
  return `<cfdi:Concepto ClaveProdServ="${k.code}" ClaveUnidad="E48" Unidad="Servicio" Descripcion="x" Cantidad="1" ` +
    `ValorUnitario="${money(k.amount)}" Importe="${money(k.amount)}" ObjetoImp="${k.vat === undefined ? '01' : '02'}">` +
    `<cfdi:Impuestos>${transfer}${rets ? `<cfdi:Retenciones>${rets}</cfdi:Retenciones>` : ''}</cfdi:Impuestos></cfdi:Concepto>`;
}

/** A balanced CFDI received by ENTITY_RFC with the given concepts. */
function cfdiOf(issuer: { rfc: string; regime: string }, concepts: ConceptSpec[]): string {
  const sum = (f: (k: ConceptSpec) => number) => concepts.reduce((s, k) => s + f(k), 0);
  const subtotal = sum((k) => k.amount);
  const vat = sum((k) => (k.vat === undefined ? 0 : (k.amount * k.vat) / 100));
  const isr = sum((k) => k.isrWithheld ?? 0);
  const vatWithheld = sum((k) => k.vatWithheld ?? 0);
  const rates = [...new Set(concepts.map((k) => k.vat).filter((r): r is 16 | 8 | 0 => r !== undefined))];
  const globalTransfers = rates.map((r) => {
    const base = sum((k) => (k.vat === r ? k.amount : 0));
    return `<cfdi:Traslado Base="${money(base)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="${(r / 100).toFixed(6)}" Importe="${money((base * r) / 100)}"/>`;
  }).join('');
  const globalWithholdings =
    (isr ? `<cfdi:Retencion Impuesto="001" Importe="${money(isr)}"/>` : '') +
    (vatWithheld ? `<cfdi:Retencion Impuesto="002" Importe="${money(vatWithheld)}"/>` : '');
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Serie="T" Folio="1" Fecha="2026-08-05T10:00:00" FormaPago="03" MetodoPago="PUE" TipoDeComprobante="I" Moneda="MXN" SubTotal="${money(subtotal)}" Total="${money(subtotal + vat - isr - vatWithheld)}" LugarExpedicion="64000">
  <cfdi:Emisor Rfc="${issuer.rfc}" Nombre="Emisor Sintetico" RegimenFiscal="${issuer.regime}"/>
  <cfdi:Receptor Rfc="${ENTITY_RFC}" Nombre="Empresa Sintetica SA de CV" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>${concepts.map(conceptXml).join('')}</cfdi:Conceptos>
  <cfdi:Impuestos${isr + vatWithheld ? ` TotalImpuestosRetenidos="${money(isr + vatWithheld)}"` : ''} TotalImpuestosTrasladados="${money(vat)}">${globalWithholdings ? `<cfdi:Retenciones>${globalWithholdings}</cfdi:Retenciones>` : ''}${globalTransfers ? `<cfdi:Traslados>${globalTransfers}</cfdi:Traslados>` : ''}</cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="5C0E0A56-0001-4057-8057-000000000999" FechaTimbrado="2026-08-05T10:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001000000500000001" SelloSAT="s"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
}

const answering = (xml: string, answer: string) =>
  classifyXml(xml, {
    entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: readerOf(LAW), answers: { withholding_mismatch: answer },
  });

describe('withholding_mismatch: the question has answers, and the panel gives them', () => {
  const sixPercent = () => freightDeclaring('600.00');

  it('request_substitute_cfdi holds the CFDI with nothing proposed and asks nothing more', async () => {
    const c = await answering(sixPercent(), 'request_substitute_cfdi');
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/withholding_mismatch=request_substitute_cfdi: ask the vendor for a substitute CFDI/);
    expect(c.lines).toEqual([]);
    expect(c.decisions).toEqual([]);
  });

  it("withhold_by_law proposes the law's figure and holds it for review", async () => {
    const c = await answering(sixPercent(), 'withhold_by_law');
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/^Held for review by policy withholding_mismatch=withhold_by_law/);
    expect(c.decisions).toEqual([]);
    expect(withheld(c)).toEqual([['2142', 400]]);
  });

  it('record_as_issued RELEASES the CFDI: it posts as declared, marked for the close, with the warning kept', async () => {
    const c = await answering(sixPercent(), 'record_as_issued');
    expect(c.verdict, c.reason).toBe('ready');
    expect(c.decisions).toEqual([]);
    expect(withheld(c)).toEqual([['2142', 600]]);
    expect(c.facts.withholdingMismatch).toBe('record_as_issued');
    expect(c.warnings.join('\n')).toMatch(/Recorded as declared by policy withholding_mismatch=record_as_issued.*CFF 26-I/);
  });

  it('an unknown answer is no answer: the CFDI stays held and the question is asked', async () => {
    const c = await answering(sixPercent(), 'anything');
    expect(c.verdict).toBe('needs_input');
    expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
  });

  it('a RESICO consultant declaring no withholding follows the panel: held by default, released by record_as_issued', async () => {
    const xml = cfdiOf(RESICO_PF, [{ code: '80101500', amount: 10000, vat: 16 }]);
    const held = await classify(xml, readerOf(LAW));
    expect(held.verdict).toBe('needs_input');
    expect(held.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
    const released = await answering(xml, 'record_as_issued');
    expect(released.verdict, released.reason).toBe('ready');
    expect(withheld(released)).toEqual([]);
  });

  it('a 612 fee with no ISR withheld keeps following fees_without_withholding, whatever withholding_mismatch says', async () => {
    const xml = cfdiOf({ rfc: 'MOPL800101HB3', regime: '612' }, [{ code: '80101500', amount: 10000, vat: 16 }]);
    const c = await answering(xml, 'record_as_issued');
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/fees_without_withholding=request_substitute_cfdi/);
  });
});

describe('freight VAT is withheld only on the VAT the carrier transferred', () => {
  it('zero-rated international freight (LIVA 29-V) with no VAT and no withholding posts with none', async () => {
    const calls: string[] = [];
    const c = await classify(cfdiOf(CARRIER, [{ code: '78101806', amount: 10000, vat: 0 }]), readerOf(LAW, calls));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('only the concepts that carry VAT are the base: a zero-rated leg next to a taxed one', async () => {
    const c = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 1000, vat: 16, vatWithheld: 40 },
      { code: '78101806', amount: 4000, vat: 0 },
    ]), readerOf(LAW));
    // 4 % of the whole consideration (200) would even exceed the 160 of VAT charged.
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2142', 40]]);
  });

  // MNE-001-1201 (#1465) · 10 000.00 at 8 %: RLIVA 3-II gives 4 % of the consideration, 400.00; RMF 2026 rule 11.9.3
  // fr. IV, read as half the rate, 200.00. The texts do not say which, so what the carrier declares stands.
  it.each([400, 200, 0])('freight at the 8 % border rate declaring %s: it stands, and the warning names both rules and amounts', async (declared) => {
    const calls: string[] = [];
    const xml = cfdiOf(CARRIER, [{ code: '78101802', amount: 10000, vat: 8, vatWithheld: declared }]);
    const c = await classify(xml, readerOf(LAW, calls));
    expect(calls).toEqual([`${WITHHOLDING_KEYS.freightVat}@2026-08-05`]);
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual(declared ? [['2142', declared]] : []);
    const notice = c.warnings.join('\n');
    expect(notice).toContain(`the VAT withheld the carrier declares (${declared.toFixed(2)}) is booked unchecked`);
    expect(notice).toContain('RLIVA art. 3 fr. II sets 4 % of the consideration, 400.00 on 10000.00');
    expect(notice).toMatch(/RMF 2026 rule 11\.9\.3 fr\. IV .* halved it would be 200\.00/);
  });

  it('next to a leg at 16 %, only the one at 8 % takes the halved reading: 5 000.00 at 16 % and 10 000.00 at 8 %', async () => {
    const c = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 8, vatWithheld: 400 },
      { code: '78101802', amount: 5000, vat: 16, vatWithheld: 200 },
    ]), readerOf(LAW));
    // 4 % of 15 000.00 = 600.00; 2 % of 10 000.00 + 4 % of 5 000.00 = 400.00.
    expect(c.warnings.join('\n')).toMatch(/600\.00 on 15000\.00.*halved it would be 400\.00/);
  });

  it('freight at 16 % has no such warning', async () => {
    const c = await classify(cfdiOf(CARRIER, [{ code: '78101802', amount: 10000, vat: 16, vatWithheld: 400 }]), readerOf(LAW));
    expect(c.warnings.join('\n')).not.toMatch(/border/);
  });
});

describe('RESICO: two thirds of the VAT come from the concepts, never from what the CFDI declares', () => {
  it('a RESICO sale of goods that declares 2/3 of the VAT withheld is a discrepancy, not the law', async () => {
    const xml = cfdiOf(RESICO_PF, [{ code: '44121600', amount: 10000, vat: 16, isrWithheld: 125, vatWithheld: 1066.67 }]);
    const c = await classify(xml, readerOf(LAW));
    expect(c.verdict).toBe('needs_input');
    expect(c.reason).toMatch(/ISR 125\.00 and VAT 0\.00, but the CFDI declares ISR 125\.00 and VAT 1066\.67/);
    expect(c.decisions.map((d) => d.id)).toEqual(['withholding_mismatch']);
  });
});

describe('by_concept layout: RESICO ISR withheld lands where the layout declares', () => {
  const byConceptMap = new Map([
    ...SEEDED,
    ['isr_retenido_por_pagar', { code: '2145', name: 'ISR Retenido por Servicios Profesionales' }],
    ['isr_retenido_por_pagar:lease', { code: '2144', name: 'ISR Retenido por Arrendamiento' }],
  ]);
  const byConcept = (xml: string) =>
    classifyXml(xml, {
      entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: byConceptMap, satStatus: 'vigente', vendorExists: true,
      periodOpen: true, readLegalParameter: readerOf(LAW),
    });

  it('a RESICO real-estate lease is a lease: 2144 (216.03)', async () => {
    const xml = cfdiOf(RESICO_PF, [{ code: '80131502', amount: 10000, vat: 16, isrWithheld: 125, vatWithheld: 1066.67 }]);
    const c = await byConcept(xml);
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2144', 125], ['2142', 1066.67]]);
  });

  it('a RESICO sale of goods falls back to the default ISR mapping: 2145, as the layout text says', async () => {
    const c = await byConcept(cfdiOf(RESICO_PF, [{ code: '44121600', amount: 10000, vat: 16, isrWithheld: 125 }]));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2145', 125]]);
  });
});

// ── MNE-001-1313 (#1524) · the operations of LIVA 1-A II the classifier did not know ──

const INDIVIDUAL = { rfc: 'MOPL800101HB3', regime: '612' };
/** The SAT keys used below, with the catalogue's own description. */
const CRANE = '72154503'; // Servicio de alquiler de grúas
const COMMISSION = '80141628'; // Servicio de distribuidores por comisión
const STEEL_SCRAP = '11191602'; // Chatarra de acero básico
const LOADING = '78121601'; // Carga y descarga de mercancías

const answeringWith = (xml: string, answers: Record<string, string>) =>
  classifyXml(xml, {
    entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: readerOf(LAW), answers,
  });
const asked = (c: Awaited<ReturnType<typeof classify>>) => c.decisions.filter((d) => d.severity === 'blocking').map((d) => d.id);

describe('MNE-001-1313: the lease of movable goods and the commission of an individual', () => {
  it.each([['a crane', CRANE, 'movable lease'], ['a commission', COMMISSION, 'commission']])(
    '%s of 10,000.00 + 1,600.00 with nothing withheld is asked, and 1,066.67 proposed, with no ISR', async (_name, code, label) => {
      const c = await classify(cfdiOf(INDIVIDUAL, [{ code, amount: 10000, vat: 16 }]), readerOf(LAW));
      expect(c.verdict).toBe('needs_input');
      expect(asked(c)).toEqual(['withholding_mismatch']);
      expect(c.reason).toContain(`on a ${label} CFDI: ISR 0.00 and VAT 1066.67, but the CFDI declares ISR 0.00 and VAT 0.00`);
      expect(withheld(c)).toEqual([['2142', 1066.67]]);
    });

  it.each([['a crane', CRANE], ['a commission', COMMISSION]])(
    '%s of an individual in RESICO: the 1.25 % of ISR and 1,066.67 of VAT', async (_name, code) => {
      const bare = await classify(cfdiOf(RESICO_PF, [{ code, amount: 10000, vat: 16, isrWithheld: 125 }]), readerOf(LAW));
      expect(asked(bare)).toEqual(['withholding_mismatch']);
      expect(withheld(bare)).toEqual([['2141', 125], ['2142', 1066.67]]);
      const right = await classify(cfdiOf(RESICO_PF, [{ code, amount: 10000, vat: 16, isrWithheld: 125, vatWithheld: 1066.67 }]), readerOf(LAW));
      expect(right.verdict, right.reason).toBe('ready');
    });

  it('the one that declares it posts, and a legal entity that rents or sells on commission withholds nothing', async () => {
    const right = await classify(cfdiOf(INDIVIDUAL, [{ code: CRANE, amount: 10000, vat: 16, vatWithheld: 1066.67 }]), readerOf(LAW));
    expect(right.verdict, right.reason).toBe('ready');
    expect(withheld(right)).toEqual([['2142', 1066.67]]);
    for (const code of [CRANE, COMMISSION]) {
      const c = await classify(cfdiOf(CARRIER, [{ code, amount: 10000, vat: 16 }]), readerOf(LAW));
      expect(c.verdict, c.reason).toBe('ready');
    }
  });

  it('10 % of ISR declared on a crane is a discrepancy: LISR 106 and 116 do not reach it', async () => {
    for (const regime of ['612', '606']) {
      const c = await classify(
        cfdiOf({ ...INDIVIDUAL, regime }, [{ code: CRANE, amount: 10000, vat: 16, isrWithheld: 1000, vatWithheld: 1066.67 }]), readerOf(LAW));
      expect(c.reason, regime).toContain('ISR 0.00 and VAT 1066.67, but the CFDI declares ISR 1000.00');
      expect(asked(c), regime).toEqual(['withholding_mismatch']);
    }
  });

  it('fees next to a crane: the ISR is taken on the fees alone, two thirds of the VAT on both', async () => {
    const c = await classify(cfdiOf(INDIVIDUAL, [
      { code: '80101500', amount: 10000, vat: 16, isrWithheld: 1000, vatWithheld: 1066.67 },
      { code: CRANE, amount: 3000, vat: 16, vatWithheld: 320 },
    ]), readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 1000], ['2142', 1386.67]]);
  });

  it('a RESICO consultant who also sells goods: the VAT of the service alone', async () => {
    const c = await classify(cfdiOf(RESICO_PF, [
      { code: '80101500', amount: 10000, vat: 16, isrWithheld: 125, vatWithheld: 1066.67 },
      { code: '44121600', amount: 1000, vat: 16, isrWithheld: 12.5 },
    ]), readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2141', 137.5], ['2142', 1066.67]]);
  });

  it('a trailer is rented, not carried: the longest family wins over land freight', async () => {
    const c = await classify(cfdiOf(INDIVIDUAL, [{ code: '78101805', amount: 10000, vat: 16 }]), readerOf(LAW));
    expect(c.reason).toContain('on a movable lease CFDI: ISR 0.00 and VAT 1066.67');
  });
});

describe('MNE-001-1313: waste bought for the industry or the trade', () => {
  const scrap = (vatWithheld?: number) => cfdiOf(CARRIER, [{ code: STEEL_SCRAP, amount: 10000, vat: 16, vatWithheld }]);

  it('10,000.00 of scrap with nothing withheld: the whole 1,600.00 is proposed, whoever sells it, and what it is for is asked', async () => {
    for (const issuer of [CARRIER, INDIVIDUAL]) {
      const c = await classify(cfdiOf(issuer, [{ code: STEEL_SCRAP, amount: 10000, vat: 16 }]), readerOf(LAW));
      expect(c.verdict).toBe('needs_input');
      expect(asked(c)).toEqual(['scrap_use']);
      expect(c.decisions[0].options.map((o) => o.value)).toEqual(['industry_or_trade', 'other_use']);
      expect(c.reason).toContain('ISR 0.00 and VAT 1600.00');
      expect(c.reason).toContain('LIVA art. 1o.-A fr. II b)');
      expect(withheld(c)).toEqual([['2142', 1600]]);
    }
  });

  it('for its industry or trade: the firm\'s answer to a mismatch then applies', async () => {
    const c = await answeringWith(scrap(), { scrap_use: 'industry_or_trade' });
    expect(asked(c)).toEqual(['withholding_mismatch']);
    expect(withheld(c)).toEqual([['2142', 1600]]);
    const held = await answeringWith(scrap(), { scrap_use: 'industry_or_trade', withholding_mismatch: 'request_substitute_cfdi' });
    expect(held.reason).toMatch(/ask the vendor for a substitute CFDI/);
  });

  it('for another use nothing is withheld, and it posts', async () => {
    const c = await answeringWith(scrap(), { scrap_use: 'other_use', withholding_mismatch: 'request_substitute_cfdi' });
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([]);
  });

  it('the firm\'s answer to a mismatch never answers what the waste is for', async () => {
    for (const policy of ['request_substitute_cfdi', 'withhold_by_law', 'record_as_issued']) {
      const c = await answeringWith(scrap(), { withholding_mismatch: policy });
      expect(asked(c), policy).toEqual(['scrap_use']);
      expect(c.lines.length, policy).toBeGreaterThan(0);
    }
  });

  it('the one that declares the whole VAT posts and asks nothing', async () => {
    const c = await classify(scrap(1600), readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(withheld(c)).toEqual([['2142', 1600]]);
  });

  it('on periodic inventories, scrap of a merchandise vendor still goes to cost of sales once answered', async () => {
    const c = await classifyXml(scrap(), {
      entityId: 'e1', entityRfc: ENTITY_RFC, roleMap: SEEDED, satStatus: 'vigente', vendorExists: true, periodOpen: true,
      readLegalParameter: readerOf(LAW), answers: { scrap_use: 'industry_or_trade', withholding_mismatch: 'withhold_by_law' }, merchandiseVendor: true,
      thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: 'periodico' },
    });
    expect(c.lines.map((l) => l.role)).toContain('costo_ventas');
  });
});

describe('MNE-001-1313: freight next to other services', () => {
  it('freight of 10,000.00 and loading of 2,000.00: 4 % of the freight alone, 400.00', async () => {
    const bare = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 16 }, { code: LOADING, amount: 2000, vat: 16 },
    ]), readerOf(LAW));
    expect(bare.reason).toContain('on a freight CFDI: ISR 0.00 and VAT 400.00, but the CFDI declares ISR 0.00 and VAT 0.00');
    expect(withheld(bare)).toEqual([['2142', 400]]);
    const right = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 16, vatWithheld: 400 }, { code: LOADING, amount: 2000, vat: 16 },
    ]), readerOf(LAW));
    expect(right.verdict, right.reason).toBe('ready');
    const onBoth = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 16, vatWithheld: 400 }, { code: LOADING, amount: 2000, vat: 16, vatWithheld: 80 },
    ]), readerOf(LAW));
    expect(onBoth.reason).toContain('VAT 400.00, but the CFDI declares ISR 0.00 and VAT 480.00');
  });

  it('freight at 8 % next to loading keeps its notice, on the freight alone, and its declared figures', async () => {
    const c = await classify(cfdiOf(CARRIER, [
      { code: '78101802', amount: 10000, vat: 8 }, { code: LOADING, amount: 2000, vat: 8 },
    ]), readerOf(LAW));
    expect(c.verdict, c.reason).toBe('ready');
    expect(c.warnings.join('\n')).toMatch(/4 % of the consideration, 400\.00 on 10000\.00.*halved it would be 200\.00/);
  });
});

describe('MNE-001-1313: the families of product keys are data', () => {
  it('each family has the description of the SAT, and no prefix twice', () => {
    expect(PRODUCT_KEY_FAMILIES.every((x) => /^\d{6}(\d{2})?$/.test(x.prefix) && x.satDescription.length > 0)).toBe(true);
    expect(new Set(PRODUCT_KEY_FAMILIES.map((x) => x.prefix)).size).toBe(PRODUCT_KEY_FAMILIES.length);
    expect(PRODUCT_KEY_FAMILIES.find((x) => x.prefix === CRANE)?.satDescription).toBe('Servicio de alquiler de grúas');
  });

  it.each([
    ['78101802', 'land_freight'], ['78101805', 'movable_lease'], ['80131502', 'real_estate_lease'], ['80131505', 'movable_lease'],
    ['11191607', 'scrap'], ['11141608', null], ['80131601', null], ['81112502', null], ['', null],
  ])('%s is %s', (key, operation) => {
    expect(keyedOperationOf(key)).toBe(operation);
  });
});
