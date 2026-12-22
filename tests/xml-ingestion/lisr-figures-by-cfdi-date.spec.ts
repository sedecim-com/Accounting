import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import * as decisions from '../../src/services/xml-ingestion/cfdi-decisions.js';
import {
  LegalParameterUnavailableError,
  type LegalParameterInForce,
} from '../../src/services/jurisdiction/legal-parameters.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-326 (#123) · LISR art. 27 fr. III and art. 28 fr. XX are read from
// legal_parameters on the date of the CFDI, never from a constant.
//
// The rows of 2014-01-01 are the seed's (legal-parameters-seed.ts): 2,000.00 MXN
// and 0.0850. The rows of 2030-01-01 are SYNTHETIC, a change of vigency made up
// for this test only, so that the figure can be seen to come from the row of
// the CFDI's date: no such reform exists.
//
// Hand figures: 2,000.00 × 0.085 = 170.00 and 2,000.00 − 170.00 = 1,830.00;
// 2,000.00 × 0.040 = 80.00 and 2,000.00 − 80.00 = 1,920.00. 5,800.00 is above
// 2,000.00 and not above 6,000.00.
// ============================================================

const CASH = 'income_tax.cash_payment_deduction_limit';
const RATE = 'income_tax.restaurant_deductible_rate';
const LISR = 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf';
const SYNTHETIC = 'https://example.invalid/mne-001-326-synthetic';

type Rows = Record<string, Array<{ from: string; value: string; unit: string; url: string }>>;

const SEED: Rows = {
  [CASH]: [{ from: '2014-01-01', value: '2000.0000', unit: 'MXN', url: LISR }],
  [RATE]: [{ from: '2014-01-01', value: '0.0850', unit: 'rate', url: LISR }],
};
const REFORMED: Rows = {
  [CASH]: [...SEED[CASH], { from: '2030-01-01', value: '6000.0000', unit: 'MXN', url: SYNTHETIC }],
  [RATE]: [...SEED[RATE], { from: '2030-01-01', value: '0.0400', unit: 'rate', url: SYNTHETIC }],
};

/** The reader of legal-parameters.ts over rows in memory: the greatest `from` not after the date, or it throws. */
function readerOf(rows: Rows, calls: string[] = []) {
  return async (key: string, onDate: string): Promise<LegalParameterInForce> => {
    calls.push(`${key}@${onDate}`);
    const all = rows[key] ?? [];
    const row = all.filter((r) => r.from <= onDate).sort((a, b) => b.from.localeCompare(a.from))[0];
    if (!row) {
      throw new LegalParameterUnavailableError('MX', key, onDate, all.length ? 'not_yet_in_force' : 'never_loaded', 'none');
    }
    return { jurisdiction: 'MX', key, value: row.value, unit: row.unit, effectiveFrom: row.from, sourceUrl: row.url, sourceNote: null };
  };
}

interface Cfdi { date: string; paymentForm?: string; subtotal: number; iva: number; description?: string; key?: string }

function xml(o: Cfdi): string {
  const total = o.subtotal + o.iva;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="A" Folio="1" Fecha="${o.date}T12:00:00" FormaPago="${o.paymentForm ?? '03'}" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="MXN" SubTotal="${o.subtotal}" Total="${total}" LugarExpedicion="06600">
  <cfdi:Emisor Rfc="SIN060101AB1" Nombre="Proveedor SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="${o.key ?? '01010101'}" ClaveUnidad="E48" Descripcion="${o.description ?? 'Servicio general'}"
      Cantidad="1" ValorUnitario="${o.subtotal}" Importe="${o.subtotal}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados><cfdi:Traslado Base="${o.subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${o.iva}"/></cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${o.iva}"/>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE" FechaTimbrado="${o.date}T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLE_MAP = new Map(
  [['gasto', '6100'], ['gasto_no_deducible', '6900'], ['cxp', '2110'], ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135']]
    .map(([r, code]) => [r, { code, name: `Cuenta ${code}` }])
);

const classify = (o: Cfdi, rows: Rows, extra: Record<string, unknown> = {}, calls: string[] = []) =>
  classifyXml(xml(o), {
    entityId: 'e1', entityRfc: 'XAXX010101000', roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true,
    periodOpen: true, readLegalParameter: readerOf(rows, calls), ...extra,
  });

const cash = (date: string): Cfdi => ({ date, paymentForm: '01', subtotal: 5000, iva: 800 });
// Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
// Keyed 90101501 (Restaurantes): a meal only its description names is asked, not split (decision review #1507).
const meal = (date: string): Cfdi => ({ date, subtotal: 2000, iva: 320, description: 'Consumo de alimentos en restaurante', key: '90101501' });

/** The refusal of a figure with no row in force, as a caller sees it. */
async function refusal(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
}

describe('LISR art. 27 fr. III: the cash limit of the CFDI date', () => {
  it('on the first day of the law the limit is the row of 2014-01-01: 5,800.00 in cash is asked', async () => {
    const c = await classify(cash('2014-01-01'), SEED);
    const d = c.decisions.find((x) => x.id === 'efectivo_no_deducible')!;
    expect(d.severity).toBe('blocking');
    expect(d.context).toContain('2,000.00 MXN');
    expect(d.context).toContain(`${CASH}, in force since 2014-01-01: ${LISR}`);
  });

  it('the day before, no row is in force: refused by key, naming the parameter, the date and the command', async () => {
    const e = await refusal(classify(cash('2013-12-31'), SEED));
    expect(e.code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect(e.statusCode).toBe(422);
    expect(e.messageKey).toEqual({
      key: 'error.LEGAL_PARAMETER_NOT_IN_FORCE',
      params: { key: CASH, jurisdiction: 'MX', date: '2013-12-31', gap: 'not_yet_in_force', command: 'npm run migrate' },
    });
    for (const lang of ['en', 'es'] as const) {
      expect(e.localized(lang)).toContain(CASH);
      expect(e.localized(lang)).toContain('2013-12-31');
      expect(e.localized(lang)).toContain('npm run migrate');
    }
  });

  it('a change of vigency moves the answer on its own day (synthetic 6,000.00 from 2030-01-01)', async () => {
    const before = await classify(cash('2029-12-31'), REFORMED);
    expect(before.decisions.map((d) => d.id)).toContain('efectivo_no_deducible');
    expect(before.verdict).toBe('needs_input');

    const after = await classify(cash('2030-01-01'), REFORMED);
    expect(after.decisions.map((d) => d.id)).not.toContain('efectivo_no_deducible');
    expect(after.verdict).toBe('ready');
  });

  it('mutant · the row deleted: the CFDI is refused, not posted as if the limit were none', async () => {
    const e = await refusal(classify(cash('2026-08-20'), { [RATE]: SEED[RATE] }));
    expect(e.messageKey?.params).toMatchObject({ key: CASH, gap: 'never_loaded' });
  });

  it('an answered CFDI is judged by the same row: the answer moves the expense only above the limit', async () => {
    const c = await classify(cash('2026-08-20'), SEED, { answers: { efectivo_no_deducible: 'no_deducible' } });
    expect(c.lines.map((l) => `${l.role} ${l.debit ?? 0}/${l.credit ?? 0}`)).toEqual(['gasto_no_deducible 5800/0', 'cxp 0/5800']);
  });
});

describe('LISR art. 28 fr. XX: the restaurant rate of the CFDI date', () => {
  it('the question shows the shares of the rate in force, with its source', async () => {
    const c = await classify(meal('2026-08-20'), SEED);
    const d = c.decisions.find((x) => x.id === 'consumo_restaurante')!;
    expect(d.context).toContain('Deductible (8.5%): 170.00 MXN · Non-deductible: 1,830.00 MXN');
    expect(d.context).toContain(`${RATE}, in force since 2014-01-01: ${LISR}`);
    expect(c.verdict).toBe('ready');
  });

  it('a change of vigency changes the shares on its own day (synthetic 4 % from 2030-01-01)', async () => {
    const before = (await classify(meal('2029-12-31'), REFORMED)).decisions.find((x) => x.id === 'consumo_restaurante')!;
    expect(before.context).toContain('Deductible (8.5%): 170.00 MXN · Non-deductible: 1,830.00 MXN');
    const after = (await classify(meal('2030-01-01'), REFORMED)).decisions.find((x) => x.id === 'consumo_restaurante')!;
    expect(after.context).toContain('Deductible (4%): 80.00 MXN · Non-deductible: 1,920.00 MXN');
  });

  it('mutant · the row deleted: refused by key, naming the rate', async () => {
    const e = await refusal(classify(meal('2026-08-20'), { [CASH]: SEED[CASH] }));
    expect(e.code).toBe('LEGAL_PARAMETER_NOT_IN_FORCE');
    expect(e.messageKey?.params).toMatchObject({ key: RATE, date: '2026-08-20', gap: 'never_loaded' });
  });

  it('no text carries the figure of the law: the question and the options are read without it', () => {
    const d = decisions.getDecision('consumo_restaurante')!;
    // An article number is not a figure; a percentage or an amount is.
    expect(`${d.question} ${d.options.map((o) => o.label).join(' ')}`).not.toMatch(/%|\d[.,]\d/);
    expect(decisions.getDecision('efectivo_no_deducible')!.question).not.toMatch(/%|\d[.,]\d/);
  });
});

describe('a figure is read only where it is used, once', () => {
  it('a transfer reads nothing; cash reads the limit once; a meal reads the rate once', async () => {
    const calls: string[] = [];
    await classify({ date: '2026-08-20', subtotal: 1000, iva: 160 }, {}, {}, calls);
    expect(calls).toEqual([]);
    await classify(cash('2026-08-20'), SEED, {}, calls);
    expect(calls).toEqual([`${CASH}@2026-08-20`]);
    calls.length = 0;
    await classify(meal('2026-08-20'), SEED, {}, calls);
    expect(calls).toEqual([`${RATE}@2026-08-20`]);
  });

  it('a meal the panel already answered asks nothing, so it reads no rate', async () => {
    const calls: string[] = [];
    const c = await classify(meal('2026-08-20'), {}, { answers: { consumo_restaurante: 'no_deducible' } }, calls);
    expect(calls).toEqual([]);
    expect(c.lines[0]).toMatchObject({ role: 'gasto_no_deducible', debit: 2320 });
  });
});

describe('the constants are gone', () => {
  it('cfdi-decisions exports neither CASH_DEDUCTION_LIMIT_MXN nor RESTAURANT_DEDUCTIBLE_RATE', () => {
    expect(Object.keys(decisions)).not.toContain('CASH_DEDUCTION_LIMIT_MXN');
    expect(Object.keys(decisions)).not.toContain('RESTAURANT_DEDUCTIBLE_RATE');
  });

  it('policy-preview.ts holds no restaurant rate of its own', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/services/policy/policy-preview.ts'), 'utf-8');
    expect(src).not.toMatch(/RESTAURANT_DEDUCTIBLE_RATE|0\.085/);
  });
});
