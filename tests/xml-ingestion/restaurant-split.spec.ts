import { describe, it, expect, vi, beforeEach } from 'vitest';

const { fakeQuery, readRate } = vi.hoisted(() => ({
  fakeQuery: vi.fn<(sql: string, params: unknown[]) => Promise<unknown>>(),
  readRate: vi.fn<(key: string, onDate: string) => Promise<unknown>>(),
}));
vi.mock('../../src/database/connection.js', () => ({ query: (sql: string, params: unknown[]) => fakeQuery(sql, params) }));
vi.mock('../../src/services/jurisdiction/legal-parameters.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/jurisdiction/legal-parameters.js')>()),
  legalParameterAt: (_j: string, key: string, onDate: string) => readRate(key, onDate),
}));

import { classifyXml, type Classification } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { planearAsiento } from '../../src/services/xml-ingestion/cfdi-posting-plan.js';
import {
  LegalParameterUnavailableError,
  type LegalParameterInForce,
} from '../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-908 (#1075) · A RESTAURANT MEAL UNDER split_85 IS SPLIT INTO ITS
// DEDUCTIBLE SHARE AND ITS NON-DEDUCTIBLE SHARE, WITH ITS IVA IN THE SAME
// PROPORTION (LISR art. 28 fr. XX; LIVA art. 5o. fr. I).
//
// Hand figures, at the cent, the rate being the row of the CFDI's date:
//   2,000.00 + 320.00 at 0.0850: 2,000.00 × 0.085 = 170.00 deductible, 1,830.00 not;
//     320.00 × 0.085 = 27.20 creditable, 292.80 not; 6900 = 1,830.00 + 292.80 = 2,122.80;
//     170.00 + 27.20 + 2,122.80 = 2,320.00.
//   1,000.00 + 160.00: 85.00 and 915.00; 13.60 and 146.40; 6900 = 1,061.40.
//   333.33 + 53.33: 333.33 × 0.085 = 28.33305 → 28.33, 305.00 not; 53.33 × 0.085 = 4.53305 → 4.53,
//     48.80 not; 6900 = 353.80; 28.33 + 4.53 + 353.80 = 386.66.
//   2,000.00 + 320.00 at a SYNTHETIC 0.0400 from 2030-01-01 (no such reform exists): 80.00 and
//     12.80; 6900 = 1,920.00 + 307.20 = 2,227.20.
//   Two concepts of 100.01 and 899.99 (1,000.00 + 160.00): 100.01 × 0.085 = 8.50085 → 8.50;
//     1,000.00 × 0.085 = 85.00, so the second is 85.00 − 8.50 = 76.50.
// ============================================================

const RATE = 'income_tax.restaurant_deductible_rate';
const LISR = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf';
const ROWS = [
  { from: '2014-01-01', value: '0.0850', url: LISR },
  { from: '2030-01-01', value: '0.0400', url: 'https://example.invalid/mne-001-908-synthetic' },
];

const calls: string[] = [];
function rowsReader(rows: typeof ROWS) {
  return async (key: string, onDate: string): Promise<LegalParameterInForce> => {
    calls.push(`${key}@${onDate}`);
    const row = rows.filter((r) => key === RATE && r.from <= onDate).sort((a, b) => b.from.localeCompare(a.from))[0];
    if (!row) throw new LegalParameterUnavailableError('MX', key, onDate, 'never_loaded', 'none');
    return { jurisdiction: 'MX', key, value: row.value, unit: 'rate', effectiveFrom: row.from, sourceUrl: row.url, sourceNote: null };
  };
}

interface Meal { date?: string; concepts: Array<[number, number]>; paymentForm?: string; description?: string; key?: string }

/** A received PUE meal, keyed 90101501 (Restaurantes) unless told; each concept is [amount, its VAT]. A meal only its
 * description names is asked, not split (decision review #1507, bar-and-catering-meals.spec.ts). */
function xml(m: Meal): string {
  const date = m.date ?? '2026-08-20';
  const sub = m.concepts.reduce((s, [a]) => s + a, 0);
  const iva = m.concepts.reduce((s, [, v]) => s + v, 0);
  const concept = ([a, v]: [number, number]) => `
    <cfdi:Concepto ClaveProdServ="${m.key ?? '90101501'}" ClaveUnidad="E48" Descripcion="${m.description ?? 'Consumo de alimentos en restaurante'}"
      Cantidad="1" ValorUnitario="${a.toFixed(2)}" Importe="${a.toFixed(2)}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${a.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${v.toFixed(2)}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="R" Folio="1" Fecha="${date}T14:00:00" FormaPago="${m.paymentForm ?? '04'}" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="MXN" SubTotal="${sub.toFixed(2)}" Total="${(sub + iva).toFixed(2)}" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="RES010101AB1" Nombre="Restaurante Sintetico SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>${m.concepts.map(concept).join('')}
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${iva.toFixed(2)}"><cfdi:Traslados><cfdi:Traslado Base="${sub.toFixed(2)}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${iva.toFixed(2)}"/></cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="90890890-0908-4908-8908-090809080908" FechaTimbrado="${date}T14:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLES: Array<[string, string]> = [
  ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['cxp', '2110'],
  ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'],
];
const roleMap = (roles = ROLES) => new Map(roles.map(([r, code]) => [r, { code, name: `Account ${code}` }]));

const classify = (m: Meal, extra: Record<string, unknown> = {}) =>
  classifyXml(xml(m), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: roleMap(), satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: rowsReader(ROWS), ...extra,
  });

const entry = (c: Classification) => c.lines.map((l) => `${l.role} ${(l.debit ?? 0).toFixed(2)}/${(l.credit ?? 0).toFixed(2)}`);
const MEAL: Meal = { concepts: [[2000, 320]] };

beforeEach(() => {
  calls.length = 0;
  fakeQuery.mockReset();
  readRate.mockReset();
  readRate.mockImplementation(rowsReader(ROWS));
});

describe('split_85 splits the expense and its IVA at the rate of the CFDI date', () => {
  it('unanswered, the default split_85 proposes DR 6100 170.00 · DR 1135 27.20 · DR 6900 2,122.80 · CR 2110 2,320.00', async () => {
    const c = await classify(MEAL);
    expect(entry(c)).toEqual([
      'gasto 170.00/0.00', 'iva_pendiente_acreditar 27.20/0.00', 'gasto_no_deducible 2122.80/0.00', 'cxp 0.00/2320.00',
    ]);
    expect(c.verdict).toBe('ready');
    expect(c.decisions.find((d) => d.id === 'consumo_restaurante')).toMatchObject({ severity: 'advisory', default: 'split_85' });
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });

  it('answered split_85 (the panel), the same entry, and the rate is still read once', async () => {
    const c = await classify(MEAL, { answers: { consumo_restaurante: 'split_85' } });
    expect(entry(c)).toEqual([
      'gasto 170.00/0.00', 'iva_pendiente_acreditar 27.20/0.00', 'gasto_no_deducible 2122.80/0.00', 'cxp 0.00/2320.00',
    ]);
    expect(c.decisions.map((d) => d.id)).not.toContain('consumo_restaurante');
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });

  it('1,000.00 + 160.00: 85.00 and 13.60 stay; 915.00 + 146.40 = 1,061.40 to 6900', async () => {
    expect(entry(await classify({ concepts: [[1000, 160]] }))).toEqual([
      'gasto 85.00/0.00', 'iva_pendiente_acreditar 13.60/0.00', 'gasto_no_deducible 1061.40/0.00', 'cxp 0.00/1160.00',
    ]);
  });

  it('every part is at the cent and the parts add up to the CFDI exactly (333.33 + 53.33)', async () => {
    const c = await classify({ concepts: [[333.33, 53.33]] });
    expect(entry(c)).toEqual([
      'gasto 28.33/0.00', 'iva_pendiente_acreditar 4.53/0.00', 'gasto_no_deducible 353.80/0.00', 'cxp 0.00/386.66',
    ]);
    const cents = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-9;
    expect(c.lines.every((l) => cents(l.debit ?? l.credit ?? 0))).toBe(true);
    expect(c.warnings.join(' ')).not.toMatch(/does not balance/);
  });

  it('a change of vigency changes the split on its own day (synthetic 0.0400 from 2030-01-01)', async () => {
    expect(entry(await classify({ ...MEAL, date: '2029-12-31' }))[0]).toBe('gasto 170.00/0.00');
    expect(entry(await classify({ ...MEAL, date: '2030-01-01' }))).toEqual([
      'gasto 80.00/0.00', 'iva_pendiente_acreditar 12.80/0.00', 'gasto_no_deducible 2227.20/0.00', 'cxp 0.00/2320.00',
    ]);
  });

  it('mutant · the row deleted: an answered split_85 is refused by key, never split at a rate nobody loaded', async () => {
    const e = await classify(MEAL, { answers: { consumo_restaurante: 'split_85' }, readLegalParameter: rowsReader([]) })
      .then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect((e as AppError).messageKey?.params).toMatchObject({ key: RATE, date: '2026-08-20' });
  });

  it('the line descriptions say why: the share of LISR 28-XX, and the IVA that is not creditable', async () => {
    const c = await classify(MEAL);
    expect(c.lines.find((l) => l.role === 'gasto')!.description).toContain('LISR art. 28 fr. XX');
    expect(c.lines.find((l) => l.role === 'gasto_no_deducible')!.description).toContain('LIVA art. 5o. fr. I');
  });

  it('an entity without the non-deductible role is held naming it, not posted whole', async () => {
    const c = await classify(MEAL, { roleMap: roleMap(ROLES.filter(([r]) => r !== 'gasto_no_deducible')) });
    expect(c.missingRoles).toEqual(['gasto_no_deducible']);
    expect(c.verdict).toBe('needs_input');
  });
});

// MNE-001-1056: on an entity whose purchase tax is cost the VAT joins the meal before the split:
// 2,320.00 × 0.085 = 197.20 deductible, 2,122.80 to 6900, and no VAT line.
describe('an entity whose purchase tax is cost splits the meal with its VAT in it', () => {
  it('2,000.00 + 320.00: DR 6100 197.20 · DR 6900 2,122.80 · CR 2110 2,320.00', async () => {
    const c = await classify(MEAL, { purchaseTaxIsCost: true, cashBasisVat: false });
    expect(entry(c)).toEqual(['gasto 197.20/0.00', 'gasto_no_deducible 2122.80/0.00', 'cxp 0.00/2320.00']);
    expect(c.verdict).toBe('ready');
  });
});

describe('the other answers keep their roads', () => {
  it('no_deducible (the panel): 2,320.00 whole to 6900, no rate read (MNE-001-906)', async () => {
    const c = await classify(MEAL, { answers: { consumo_restaurante: 'no_deducible' } });
    expect(entry(c)).toEqual(['gasto_no_deducible 2320.00/0.00', 'cxp 0.00/2320.00']);
    expect(calls).toEqual([]);
  });

  it('gasto (per diem meeting its requisites): 2,000.00 deductible and 320.00 parked, no rate read', async () => {
    const c = await classify(MEAL, { answers: { consumo_restaurante: 'gasto' } });
    expect(entry(c)).toEqual(['gasto 2000.00/0.00', 'iva_pendiente_acreditar 320.00/0.00', 'cxp 0.00/2320.00']);
    expect(calls).toEqual([]);
  });

  it('a meal in cash above the limit answered no_deducible goes whole to 6900, not split', async () => {
    const c = await classify({ concepts: [[5000, 800]], paymentForm: '01' }, {
      answers: { efectivo_no_deducible: 'no_deducible' },
      readLegalParameter: async (key: string, onDate: string) =>
        key === RATE ? rowsReader(ROWS)(key, onDate)
          : { jurisdiction: 'MX', key, value: '2000.0000', unit: 'MXN', effectiveFrom: '2014-01-01', sourceUrl: LISR, sourceNote: null },
    });
    expect(entry(c)).toEqual(['gasto_no_deducible 5800.00/0.00', 'cxp 0.00/5800.00']);
  });

  it('a CFDI that is not a meal is not split and reads no rate', async () => {
    const c = await classify({ concepts: [[2000, 320]], description: 'Servicio de limpieza', key: '72101500' });
    expect(entry(c)).toEqual(['gasto 2000.00/0.00', 'iva_pendiente_acreditar 320.00/0.00', 'cxp 0.00/2320.00']);
    expect(calls).toEqual([]);
  });
});

describe('which CFDI is a meal: the class 9010 of c_ClaveProdServ, not lodging', () => {
  it('a restaurant key alone (90101501) is a meal and is split', async () => {
    const c = await classify({ concepts: [[2000, 320]], description: 'Servicio', key: '90101501' });
    expect(entry(c)[0]).toBe('gasto 170.00/0.00');
  });

  it('a hotel room (90111800), a travel agent (90121500) and dried fruit (50101700) are not meals: not asked, not split', async () => {
    for (const key of ['90111800', '90121500', '50101700']) {
      const c = await classify({ concepts: [[2000, 320]], description: 'Servicio', key });
      expect(c.decisions.map((d) => d.id)).not.toContain('consumo_restaurante');
      expect(entry(c)).toEqual(['gasto 2000.00/0.00', 'iva_pendiente_acreditar 320.00/0.00', 'cxp 0.00/2320.00']);
    }
    expect(calls).toEqual([]);
  });
});

describe('the posting plan opens the deductible share by concept, at the same share', () => {
  beforeEach(() => {
    fakeQuery.mockImplementation((sql: string, params: unknown[]) => {
      if (/FROM account_roles/.test(sql)) return Promise.resolve({ rows: ROLES.map(([role, code]) => ({ role, code, name: code, qualifier: null })) });
      if (/FROM accounts WHERE entity_id/.test(sql)) {
        return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: `account-${code}`, code })) });
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
  });

  const plan = (concepts: Array<[number, number]>, accounts: string[]) =>
    planearAsiento({
      entityId: 'e1', entityRfc: 'XAXX010101000', xml: xml({ concepts }), referencia: 'BILL-908',
      renglones: concepts.map(([a], i) => ({ line_number: i + 1, descripcion: `Meal ${i + 1}`, importe: a, account_id: accounts[i] })),
      vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });

  it('two concepts coded to two accounts: 8.50 and 76.50, their own accounts, no notice of a mismatch', async () => {
    const p = await plan([[100.01, 16], [899.99, 144]], ['account-meals', 'account-travel']);
    expect(p.desglose).toBe('abierta');
    expect(p.lineas.map((l) => `${l.account_id} ${l.debit_amount ?? '-'}/${l.credit_amount ?? '-'}`)).toEqual([
      'account-meals 8.5000/-', 'account-travel 76.5000/-', 'account-1135 13.6000/-', 'account-6900 1061.4000/-', 'account-2110 -/1160.0000',
    ]);
    expect(p.avisos.join(' ')).not.toMatch(/no coincide/);
  });

  // MNE-001-1056: (100.01 + 16.00) × 0.085 = 9.86085 → 9.86; 1,160.00 × 0.085 = 98.60, so the second is 88.74.
  it('with the VAT in the cost each concept opens with its own VAT at the share: 9.86 and 88.74', async () => {
    const concepts: Array<[number, number]> = [[100.01, 16], [899.99, 144]];
    const p = await planearAsiento({
      entityId: 'e1', entityRfc: 'XAXX010101000', xml: xml({ concepts }), referencia: 'BILL-1056',
      renglones: concepts.map(([a, v], i) => ({ line_number: i + 1, descripcion: `Meal ${i + 1}`, importe: a, vat: v, account_id: ['account-meals', 'account-travel'][i] })),
      vendorExists: true, periodOpen: true, satStatus: 'vigente', cashBasisVat: false, purchaseTaxIsCost: true,
    });
    expect(p.desglose).toBe('abierta');
    expect(p.lineas.map((l) => `${l.account_id} ${l.debit_amount ?? '-'}/${l.credit_amount ?? '-'}`)).toEqual([
      'account-meals 9.8600/-', 'account-travel 88.7400/-', 'account-6900 1061.4000/-', 'account-2110 -/1160.0000',
    ]);
  });

  it('the acceptance case through the plan: 170.00 on the coded account, 2,122.80 on 6900', async () => {
    const p = await plan([[2000, 320]], ['account-6150']);
    expect(p.lineas.map((l) => `${l.account_id} ${l.debit_amount ?? '-'}/${l.credit_amount ?? '-'}`)).toEqual([
      'account-6150 170.0000/-', 'account-1135 27.2000/-', 'account-6900 2122.8000/-', 'account-2110 -/2320.0000',
    ]);
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });
});
