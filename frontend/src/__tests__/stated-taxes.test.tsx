import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { CfdiViewerDialog } from '@/components/CfdiViewerDialog';
import { AppProvider, useApp } from '@/context/AppContext';
import { fromCfdiPreReg, generateCfdiPdfBytes } from '@/utils/cfdi-pdf';
import { sumOf, toCents } from '@/utils/money';

// MNE-001-1440: a tax is the one the receipt states, never what is left between its subtotal and its total. The view
// and the PDF say the same of each document. Synthetic receipts.
let app: ReturnType<typeof useApp>;
const Probe = () => { app = useApp(); return null; };
afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const cfdi = (attributes: string, inside: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:implocal="http://www.sat.gob.mx/implocal" Version="4.0" Fecha="2026-12-01T10:00:00" TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" ${attributes}>${inside}</cfdi:Comprobante>`;
const T = (importe?: string, more = 'TipoFactor="Tasa" TasaOCuota="0.160000"') => `<cfdi:Traslado Base="1.00" Impuesto="002" ${more}${importe === undefined ? '' : ` Importe="${importe}"`}/>`;
const R = (importe: string) => `<cfdi:Retencion Impuesto="001" Importe="${importe}"/>`;
const EXENTO = 'TipoFactor="Exento"';
const taxes = (totals: string, transferred = '', withheld = '') =>
  `<cfdi:Impuestos ${totals}>${withheld && `<cfdi:Retenciones>${withheld}</cfdi:Retenciones>`}${transferred && `<cfdi:Traslados>${transferred}</cfdi:Traslados>`}</cfdi:Impuestos>`;
const concepts = (...each: string[]) =>
  `<cfdi:Conceptos>${each.map((inside) => `<cfdi:Concepto ClaveProdServ="81111500" Cantidad="1" Descripcion="Servicio" ValorUnitario="100.00" Importe="100.00">${inside}</cfdi:Concepto>`).join('')}</cfdi:Conceptos>`;
const local = (attributes: string) => `<cfdi:Complemento><implocal:ImpuestosLocales version="1.0" ${attributes}/></cfdi:Complemento>`;

type Lines = Record<string, string>;
const TRANSFERRED = 'Impuestos trasladados';
const NOT_STATED = 'No informado';
/** Each receipt, with what goes between its subtotal and its total. */
const CASES: Array<[string, string, Lines]> = [
  ['a discount', cfdi('SubTotal="100.00" Descuento="20.00" Total="92.80"', taxes('TotalImpuestosTrasladados="12.80"', T('12.80'))), { Descuento: '20.00', [TRANSFERRED]: '12.80' }],
  ['withholdings', cfdi('SubTotal="100.00" Total="95.33"', taxes('TotalImpuestosRetenidos="20.67" TotalImpuestosTrasladados="16.00"', T('16.00'), R('10.00') + R('10.67'))), { [TRANSFERRED]: '16.00', 'Impuestos retenidos': '20.67' }],
  ['a discount and withholdings', cfdi('SubTotal="100.00" Descuento="20.00" Total="84.80"', taxes('TotalImpuestosRetenidos="8.00" TotalImpuestosTrasladados="12.80"', T('12.80'), R('8.00'))), { Descuento: '20.00', [TRANSFERRED]: '12.80', 'Impuestos retenidos': '8.00' }],
  ['several rates', cfdi('SubTotal="300.00" Total="324.00"', taxes('', T('16.00') + T('8.00', 'TipoFactor="Tasa" TasaOCuota="0.080000"') + T('0.00', 'TipoFactor="Tasa" TasaOCuota="0.000000"'))), { [TRANSFERRED]: '24.00' }],
  ['several rates and an exempt part', cfdi('SubTotal="200.00" Total="216.00"', taxes('', T('16.00') + T(undefined, EXENTO))), { [TRANSFERRED]: '16.00' }],
  ['a rate of zero', cfdi('SubTotal="100.00" Total="100.00"', taxes('TotalImpuestosTrasladados="0.00"', T('0.00'))), { [TRANSFERRED]: '0.00' }],
  ['only exempt', cfdi('SubTotal="100.00" Total="100.00"', taxes('', T(undefined, EXENTO))), { [TRANSFERRED]: 'Exento' }],
  ['only exempt, in its concepts', cfdi('SubTotal="100.00" Total="100.00"', concepts(taxes('', T(undefined, EXENTO)))), { [TRANSFERRED]: 'Exento' }],
  ['no taxes', cfdi('SubTotal="100.00" Total="100.00"', concepts('')), { [TRANSFERRED]: NOT_STATED }],
  ['no taxes, and a total that is another', cfdi('SubTotal="100.00" Total="116.00"', concepts('')), { [TRANSFERRED]: NOT_STATED }],
  ['no subtotal', cfdi('Total="116.00"', ''), { [TRANSFERRED]: NOT_STATED }],
  ['the taxes of its concepts only', cfdi('SubTotal="200.00" Total="214.00"', concepts(taxes('', T('16.00'), R('10.00')), taxes('', T('8.00')))), { [TRANSFERRED]: '24.00', 'Impuestos retenidos': '10.00' }],
  ['those of its concepts and its own', cfdi('SubTotal="100.00" Total="116.00"', concepts(taxes('', T('16.00'))) + taxes('TotalImpuestosTrasladados="16.00"', T('16.00'))), { [TRANSFERRED]: '16.00' }],
  ['a transfer whose amount is missing', cfdi('SubTotal="100.00" Total="116.00"', taxes('', T('8.00') + T())), { [TRANSFERRED]: NOT_STATED }],
  ['taxes that are of another document', cfdi('SubTotal="100.00" Total="116.00"', `<cfdi:Addenda>${taxes('TotalImpuestosTrasladados="99.00"', T('99.00'))}</cfdi:Addenda>`), { [TRANSFERRED]: NOT_STATED }],
  ['local taxes', cfdi('SubTotal="100.00" Total="114.00"', taxes('TotalImpuestosTrasladados="16.00"') + local('TotaldeRetenciones="5.00" TotaldeTraslados="3.00"')), { [TRANSFERRED]: '16.00', 'Traslados locales': '3.00', 'Retenciones locales': '5.00' }],
];
const LABELS = ['Descuento', TRANSFERRED, 'Impuestos retenidos', 'Traslados locales', 'Retenciones locales'];

/** What a text says between the subtotal and the total, by its label. */
const linesOf = (said: string): Lines =>
  Object.fromEntries(LABELS.flatMap((label) => {
    const value = said.match(new RegExp(`${label}:\\s*(No informado|Exento|-?\\$?-?[\\d,.]+)`))?.[1];
    return value === undefined ? [] : [[label, value.replace('$', '')]];
  }));
const shown = async (xml: string) => {
  render(<MemoryRouter><AppProvider><Probe /></AppProvider></MemoryRouter>);
  await act(async () => app.uploadCfdiXml(xml));
  const [read] = app.cfdiPreRegs;
  const model = fromCfdiPreReg(read, 'Entidad', 'EAC200101AB1', { mode: 'demo' });
  const pdf = new TextDecoder('latin1').decode(generateCfdiPdfBytes(model));
  render(<AppProvider><CfdiViewerDialog model={model} onClose={() => undefined} /></AppProvider>);
  return { read, view: screen.getByRole('dialog').textContent ?? '', pdf: Array.from(pdf.matchAll(/\(((?:\\.|[^\\()])*)\) Tj/g), ([, text]) => text).join('\n') };
};

describe('the taxes of an uploaded receipt', { timeout: 30_000 }, () => {
  it.each(CASES)('%s: the view and the PDF say what it states, and nothing else', async (_name, xml, lines) => {
    const { view, pdf } = await shown(xml);
    expect({ view: linesOf(view), pdf: linesOf(pdf) }).toEqual({ view: lines, pdf: lines });
    // The lines as they are drawn say the rest too, with no amount below zero.
    for (const said of [view, pdf]) expect(said).not.toMatch(/NaN|undefined|-\s*\$|\$\s*-/);
  });

  it.each(CASES)('%s: processed in the demo, its entry balances and its tax is the stated one', async (_name, xml, lines) => {
    const { read } = await shown(xml);
    await act(async () => app.processCfdiPreReg(read.id));
    const [entry] = app.journalEntries;
    expect(entry.entry_date).toBe('2026-12-01');
    const cents = (side: 'debit' | 'credit', of = entry.lines) => toCents(sumOf(of.map((line) => line[side])));
    expect(cents('debit')).toBe(cents('credit'));
    expect([toCents(entry.total_debit), toCents(entry.total_credit)]).toEqual([cents('debit'), cents('credit')]);
    const stated = toCents(lines[TRANSFERRED]) ?? 0n;
    expect(cents('debit', entry.lines.filter((line) => line.account_name.startsWith('IVA')))).toBe(stated);
    expect(entry.lines.every((line) => (toCents(line.debit) ?? -1n) >= 0n && (toCents(line.credit) ?? -1n) >= 0n)).toBe(true);
  });

  it('a receipt with no total gives no entry, and no total is made up for it', async () => {
    const { read, view } = await shown(cfdi('SubTotal="100.00"', ''));
    expect(view).not.toContain('11,600');
    const before = app.journalEntries;
    await act(async () => app.processCfdiPreReg(read.id));
    expect(app.journalEntries).toBe(before);
  });
});
