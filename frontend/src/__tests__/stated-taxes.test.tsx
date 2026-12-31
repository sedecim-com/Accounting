import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CfdiViewerDialog } from '@/components/CfdiViewerDialog';
import { AppProvider, useApp } from '@/context/AppContext';
import { DEMO_CFDI_PRE } from '@/data/demo-data';
import { AccountingPage } from '@/pages/AccountingPage';
import { FiscalCfdiPage } from '@/pages/FiscalCfdiPage';
import { downloadCfdiPdf, folioOf, fromCfdiPreReg, generateCfdiPdfBytes } from '@/utils/cfdi-pdf';
import { minus, sumOf, toCents } from '@/utils/money';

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

  // Of these the demonstration has no account for a part: a withholding, a local tax or a transfer that nobody identifies.
  const NO_ACCOUNT = ['withholdings', 'a discount and withholdings', 'the taxes of its concepts only', 'a transfer whose amount is missing', 'local taxes'];
  it.each(CASES.filter(([name]) => !NO_ACCOUNT.includes(name)))('%s: processed in the demo, its entry balances and its tax is the stated one', async (_name, xml, lines) => {
    const { read } = await shown(xml);
    await act(async () => app.processCfdiPreReg(read.id));
    const [entry] = app.journalEntries;
    expect(entry.entry_date).toBe('2026-12-01');
    const cents = (side: 'debit' | 'credit', of = entry.lines) => toCents(sumOf(of.map((line) => line[side])));
    expect(cents('debit')).toBe(cents('credit'));
    expect([toCents(entry.total_debit), toCents(entry.total_credit)]).toEqual([cents('debit'), cents('credit')]);
    const stated = toCents(lines[TRANSFERRED]) ?? 0n;
    expect(cents('debit', entry.lines.filter((line) => line.account_name.startsWith('IVA')))).toBe(stated);
    expect(entry.lines.map((line) => line.account_code)).toEqual(['6015-01', ...(stated > 0n ? ['1180-01'] : []), '2010-01']);
    expect(entry.lines.every((line) => (toCents(line.debit) ?? -1n) >= 0n && (toCents(line.credit) ?? -1n) >= 0n)).toBe(true);
  });

  it('a receipt with no total gives no entry, and no total is made up for it', async () => {
    const { read, view } = await shown(cfdi('SubTotal="100.00"', ''));
    expect(view).not.toContain('11,600');
    const before = app.journalEntries;
    await act(async () => app.processCfdiPreReg(read.id));
    expect(app.journalEntries).toBe(before);
  });

  /** A transfer of a tax by its code. */
  const of = (tax: string, importe?: string) => T(importe, 'TipoFactor="Tasa" TasaOCuota="0.080000"').replace('Impuesto="002"', `Impuesto="${tax}"`);
  const W = (tax: string, importe?: string) => `<cfdi:Retencion Impuesto="${tax}"${importe === undefined ? '' : ` Importe="${importe}"`}/>`;
  const SUM = (transferred: string) => `TotalImpuestosTrasladados="${transferred}"`;
  const HELD = (withheld: string) => `TotalImpuestosRetenidos="${withheld}"`;
  const NOT_IVA = /traslados que no son IVA o que no se identifican/;
  const WITHHELD = /impuestos retenidos/;
  const LOCAL = /impuestos locales/;

  // Each tax alone and together, by the account it would go to.
  const POSTED: Array<[string, string, Lines]> = [
    ['only IVA', cfdi('SubTotal="108.00" Total="125.28"', taxes(SUM('17.28'), of('002', '17.28'))), { '6015-01': '108.00', '1180-01': '17.28', '2010-01': '-125.28' }],
    ['only IVA, PPD', cfdi('SubTotal="108.00" Total="125.28"', taxes(SUM('17.28'), of('002', '17.28'))).replace('PUE', 'PPD'), { '6015-01': '108.00', '1190-01': '17.28', '2010-01': '-125.28' }],
    ['IVA of two rates', cfdi('SubTotal="200.00" Total="224.00"', taxes(SUM('24.00'), of('002', '16.00') + of('002', '8.00'))), { '6015-01': '200.00', '1180-01': '24.00', '2010-01': '-224.00' }],
    ['IVA whose total is only in its summary, and its kind in its concepts', cfdi('SubTotal="100.00" Total="116.00"', concepts(taxes('', of('002', '16.00'))) + taxes(SUM('16.00'))), { '6015-01': '100.00', '1180-01': '16.00', '2010-01': '-116.00' }],
    ['IVA and an IEPS of zero', cfdi('SubTotal="100.00" Total="116.00"', taxes(SUM('16.00'), of('002', '16.00') + of('003', '0.00'))), { '6015-01': '100.00', '1180-01': '16.00', '2010-01': '-116.00' }],
    ['IVA and withholdings of zero', cfdi('SubTotal="100.00" Total="116.00"', taxes(`${HELD('0.00')} ${SUM('16.00')}`, of('002', '16.00'), W('001', '0.00')) + local('TotaldeRetenciones="0.00" TotaldeTraslados="0.00"')), { '6015-01': '100.00', '1180-01': '16.00', '2010-01': '-116.00' }],
  ];
  it.each(POSTED)('%s: each amount goes to its account', async (_name, xml, accounts) => {
    const { read } = await shown(xml);
    await act(async () => app.processCfdiPreReg(read.id));
    const [entry] = app.journalEntries;
    expect(entry.description).toContain('CFDI sin UUID');
    expect(Object.fromEntries(entry.lines.map((line) => [line.account_code, toCents(minus(line.debit, line.credit))]))).toEqual(
      Object.fromEntries(Object.entries(accounts).map(([code, amount]) => [code, toCents(amount)])),
    );
    expect(toCents(sumOf(entry.lines.map((line) => minus(line.debit, line.credit))))).toBe(0n);
  });

  // A tax of four decimals on each side of the half cent, against amounts of two.
  it.each([
    ['16.005000', '116.04', '16.01', '100.03'], ['16.004999', '116.03', '16.00', '100.03'],
    ['16.015000', '116.05', '16.02', '100.03'], ['0.005000', '100.04', '0.01', '100.03'],
    ['0.004999', '100.03', undefined, '100.03'], ['16.0050', '116.0350', '16.01', '100.03'],
  ])('IVA of %s in a total of %s: the lines as the journal draws them add up', async (tax, total, iva, base) => {
    const { read } = await shown(cfdi(`SubTotal="100.03" Total="${total}"`, concepts(taxes('', of('002', tax)))));
    await act(async () => app.processCfdiPreReg(read.id));
    const [entry] = app.journalEntries;
    const drawn = (side: 'debit' | 'credit') => entry.lines.map((line) => toCents(line[side])!).reduce((sum, cents) => sum + cents, 0n);
    expect(drawn('debit')).toBe(drawn('credit'));
    expect([toCents(entry.total_debit), toCents(entry.total_credit)]).toEqual([drawn('debit'), drawn('credit')]);
    expect(entry.lines.map((line) => [line.account_code, String(line.debit)])).toEqual([['6015-01', base], ...(iva ? [['1180-01', iva]] : []), ['2010-01', '0']]);
    cleanup();
  });

  it('the diary draws the entry of a tax of half a cent with its debits equal to its credit', async () => {
    render(<MemoryRouter><AppProvider><Probe /><AccountingPage /></AppProvider></MemoryRouter>);
    await act(async () => app.uploadCfdiXml(cfdi('SubTotal="100.03" Total="116.04"', concepts(taxes('', of('002', '16.005000'))))));
    await act(async () => app.processCfdiPreReg(app.cfdiPreRegs[0].id));
    fireEvent.click(screen.getByRole('tab', { name: /Pólizas y mayor/ }));
    const said = document.body.textContent ?? '';
    for (const amount of ['100.03', '16.01', '116.04']) expect(said).toContain(amount);
    expect(said).not.toContain('100.04');
  });

  /** A CFDI 3.2 as it is written: its attributes in lower case, and the form and the method under the names each other has today. */
  const OLD = (pay: string) => `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/3" version="3.2" folio="79" fecha="2016-12-01T10:00:00" ${pay} subTotal="100.00" total="116.00" Moneda="MXN" tipoDeComprobante="ingreso"><cfdi:Emisor rfc="AAA010101AAA" nombre="Proveedor"/><cfdi:Receptor rfc="EAC200101AB1" nombre="Entidad"/><cfdi:Conceptos><cfdi:Concepto cantidad="1" unidad="SERVICIO" descripcion="Servicio" valorUnitario="100.00" importe="100.00"/></cfdi:Conceptos><cfdi:Impuestos totalImpuestosTrasladados="16.00"><cfdi:Traslados><cfdi:Traslado impuesto="IVA" tasa="16.00" importe="16.00"/></cfdi:Traslados></cfdi:Impuestos></cfdi:Comprobante>`;
  it.each([
    ['in instalments', 'formaDePago="Pago en parcialidades" metodoDePago="TRANSFERENCIA"'],
    ['in one payment', 'formaDePago="Pago en una sola exhibición" metodoDePago="03"'],
    ['with a method that is of today in its form', 'formaDePago="PUE" metodoDePago="PUE"'],
  ])('a CFDI 3.2 %s: its taxes are read, no moment of payment is told, and nothing is posted', async (_name, pay) => {
    const { read, view, pdf } = await shown(OLD(pay));
    expect([read.version_cfdi, read.tipo_comprobante, read.folio, read.iva_desglosado, read.metodo_pago]).toEqual(['3.2', 'I', '79', '16.00', '']);
    for (const said of [view, pdf]) {
      expect(linesOf(said)).toEqual({ [TRANSFERRED]: '16.00' });
      expect(said).not.toMatch(/PUE|PPD|inmediato|A-79|01010101|E48/);
      expect(said).toMatch(/M[eé]todo(?: de pago)?: No informado/i);
    }
    const before = app.journalEntries;
    await act(async () => app.processCfdiPreReg(read.id));
    expect(app.journalEntries).toBe(before);
    expect(document.body.textContent).toContain('El documento no informa si se paga en una exhibición o en parcialidades (PUE o PPD)');
  });

  // What the entry needs and the document does not say, or says otherwise.
  const PLAIN = cfdi('SubTotal="100.00" Total="116.00"', taxes(SUM('16.00'), of('002', '16.00')));
  it.each([
    ['no method', PLAIN.replace(' MetodoPago="PUE"', ''), /no informa si se paga/],
    ['a method that is none', PLAIN.replace('"PUE"', '"XYZ"'), /no informa si se paga/],
    ['no day', PLAIN.replace(' Fecha="2026-12-01T10:00:00"', ''), /no informa su fecha/],
    ['no currency', PLAIN.replace(' Moneda="MXN"', ''), /no informa su moneda/],
    ['no type', PLAIN.replace(' TipoDeComprobante="I"', ''), /no informa su tipo/],
    ['a credit note', PLAIN.replace('Comprobante="I"', 'Comprobante="E"'), /CFDI de ingreso/],
    ['a tax over its total', PLAIN.replace('Total="116.00"', 'Total="10.00"'), /no cabe en su total/],
  ])('%s: none is supposed, and nothing is posted', async (_name, xml, said) => {
    const { read } = await shown(xml);
    const before = app.journalEntries;
    await act(async () => app.processCfdiPreReg(read.id));
    expect(app.journalEntries).toBe(before);
    expect(document.body.textContent).toMatch(said);
  });

  it('with no method and no IVA, the whole total goes to the expense', async () => {
    const { read } = await shown(cfdi('SubTotal="100.00" Total="100.00"', concepts('')).replace(' MetodoPago="PUE"', ''));
    await act(async () => app.processCfdiPreReg(read.id));
    expect(app.journalEntries[0].lines.map((line) => line.account_code)).toEqual(['6015-01', '2010-01']);
    expect(app.journalEntries[0].description).toContain('(método no informado)');
  });

  const LEFT_OUT: Array<[string, string, RegExp]> = [
    ['only IEPS', cfdi('SubTotal="100.00" Total="108.00"', taxes(SUM('8.00'), of('003', '8.00'))), NOT_IVA],
    ['IVA and IEPS', cfdi('SubTotal="100.00" Total="125.28"', taxes(SUM('25.28'), of('002', '17.28') + of('003', '8.00'))), NOT_IVA],
    ['IVA and IEPS, in its concepts only', cfdi('SubTotal="100.00" Total="125.28"', concepts(taxes('', of('002', '17.28') + of('003', '8.00')))), NOT_IVA],
    ['IVA and IEPS, whose total is not in its summary', cfdi('SubTotal="100.00" Total="125.28"', taxes('', of('002', '17.28') + of('003', '8.00'))), NOT_IVA],
    ['only ISR, as a transfer', cfdi('SubTotal="100.00" Total="108.00"', taxes(SUM('8.00'), of('001', '8.00'))), NOT_IVA],
    ['a total of transfers that nobody breaks down', cfdi('SubTotal="100.00" Total="116.00"', taxes(SUM('16.00'))), NOT_IVA],
    ['a total that is more than its IVA', cfdi('SubTotal="100.00" Total="124.00"', taxes(SUM('24.00'), of('002', '16.00'))), NOT_IVA],
    ['IVA whose amount is missing', cfdi('SubTotal="100.00" Total="116.00"', taxes('', of('002'))), NOT_IVA],
    ['IVA, and an IEPS whose amount is missing', cfdi('SubTotal="100.00" Total="125.28"', taxes('', of('002', '17.28') + of('003'))), NOT_IVA],
    ['ISR withheld', cfdi('SubTotal="100.00" Total="106.00"', taxes(`${HELD('10.00')} ${SUM('16.00')}`, of('002', '16.00'), W('001', '10.00'))), WITHHELD],
    ['IVA withheld', cfdi('SubTotal="100.00" Total="105.33"', taxes(`${HELD('10.67')} ${SUM('16.00')}`, of('002', '16.00'), W('002', '10.67'))), WITHHELD],
    ['ISR and IVA withheld', cfdi('SubTotal="100.00" Total="95.33"', taxes(`${HELD('20.67')} ${SUM('16.00')}`, of('002', '16.00'), W('001', '10.00') + W('002', '10.67'))), WITHHELD],
    ['a withholding whose amount is missing', cfdi('SubTotal="100.00" Total="106.00"', taxes(SUM('16.00'), of('002', '16.00'), W('001'))), WITHHELD],
    ['a local transfer', cfdi('SubTotal="100.00" Total="119.00"', taxes(SUM('16.00'), of('002', '16.00')) + local('TotaldeRetenciones="0.00" TotaldeTraslados="3.00"')), LOCAL],
    ['a local withholding', cfdi('SubTotal="100.00" Total="111.00"', taxes(SUM('16.00'), of('002', '16.00')) + local('TotaldeRetenciones="5.00" TotaldeTraslados="0.00"')), LOCAL],
    ...CASES.filter(([name]) => NO_ACCOUNT.includes(name)).map(([name, xml]): [string, string, RegExp] => [name, xml, /no se generó ninguna póliza/]),
  ];
  it.each(LEFT_OUT)('%s: the demonstration has no account for it, says so and posts nothing', async (_name, xml, said) => {
    const { read } = await shown(xml);
    const before = [app.journalEntries, app.trialBalance];
    await act(async () => app.processCfdiPreReg(read.id));
    expect([app.journalEntries, app.trialBalance]).toEqual(before);
    expect(document.body.textContent).toMatch(said);
    expect(document.body.textContent).toContain('no se generó ninguna póliza');
  });

  it('IEPS beside IVA: the view and the PDF go on giving the whole of the transfers', async () => {
    const { view, pdf } = await shown(LEFT_OUT[1][1]);
    expect([linesOf(view), linesOf(pdf)]).toEqual([{ [TRANSFERRED]: '25.28' }, { [TRANSFERRED]: '25.28' }]);
  });

  it('the received CFDI of the demonstration and its sample file go on giving their entry', async () => {
    render(<MemoryRouter><AppProvider><Probe /><FiscalCfdiPage /></AppProvider></MemoryRouter>);
    for (const document of app.cfdiPreRegs) {
      await act(async () => app.processCfdiPreReg(document.id));
      const [entry] = app.journalEntries;
      expect(entry.description).toContain(document.uuid.slice(0, 8));
      const iva = entry.lines.filter((line) => ['1180-01', '1190-01'].includes(line.account_code));
      expect(toCents(sumOf(iva.map((line) => line.debit)))).toBe(toCents(document.iva!));
    }
    fireEvent.click(screen.getByRole('button', { name: /Incorporar XML CFDI/ }));
    fireEvent.click(screen.getByRole('button', { name: /ejemplo/i }));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Procesar XML' })); });
    const [sample] = app.cfdiPreRegs;
    await act(async () => app.processCfdiPreReg(sample.id));
    expect(app.journalEntries[0].lines.map((line) => [line.account_code, toCents(minus(line.debit, line.credit))])).toEqual([['6015-01', 1500000n], ['1190-01', 240000n], ['2010-01', -1740000n]]);
  });
});

// The file of a document is what it says: only the examples of the demonstration, which bring no file, are completed.
describe('the number and the parties of an uploaded receipt', { timeout: 30_000 }, () => {
  const STAMP = '<cfdi:Complemento><tfd:TimbreFiscalDigital xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="1.1" UUID="0a1b2c3d-1111-4222-8333-abcdefabcdef" FechaTimbrado="2026-12-01T10:05:00" RfcProvCertif="SPR190613I52" SelloCFD="AAAAselloCFD" SelloSAT="BBBBselloSAT" NoCertificadoSAT="00001000000500000001"/></cfdi:Complemento>';
  const numbered = (number: string, inside: string) => cfdi(`NoCertificado="00001000000500000002" SubTotal="100.00" Total="116.00" ${number}`, taxes('TotalImpuestosTrasladados="16.00"', T('16.00')) + inside);
  const NUMBERS: Array<[string, string, string]> = [
    ['a series only', 'Serie="FX"', 'FX'], ['a folio only', 'Folio="79"', '79'], ['both', 'Serie="FX" Folio="79"', 'FX-79'], ['neither', '', ''],
  ];
  it.each(NUMBERS.flatMap(([name, number, said]) => [[`${name}, stamped`, number, said, STAMP], [`${name}, not stamped`, number, said, '']]))(
    '%s: the view, the PDF and the name of its file say that, and no other', async (_name, number, said, stamp) => {
      const { read, view, pdf } = await shown(numbered(number, stamp));
      const model = fromCfdiPreReg(read, 'Entidad', 'EAC200101AB1', { mode: 'demo' });
      expect(folioOf(model)).toBe(said);
      expect(model.isSimulated).toBe(!stamp);
      expect(pdf).toContain(`Serie/Folio: ${said || NOT_STATED}`);
      for (const text of [view, pdf]) {
        expect(text).not.toMatch(/A-\d|06600|601 - |G03 - |03 - Transferencia/);
        expect(text).not.toContain(read.id.slice(-4));
        // What says to have been signed is signed by somebody.
        if (!stamp) expect(text).not.toMatch(/00001000000504465028|T12:04:19/);
      }
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
      expect(downloadCfdiPdf(model)).toBe(['CFDI', said, model.uuid.slice(0, 8)].filter(Boolean).join('_') + '.pdf');
      click.mockRestore();
      vi.unstubAllGlobals();
    });

  it('a receiver that the file does not name is not the entity on screen', async () => {
    const { read } = await shown(numbered('', `<cfdi:Emisor Rfc="AAA010101AAA" Nombre="Proveedor"/>${STAMP}`));
    const model = fromCfdiPreReg(read, 'Entidad', 'EAC200101AB1', { mode: 'demo' });
    expect([model.receptorRfc, model.receptorNombre]).toEqual(['', '']);
  });

  it('the drawing of a QR is never said to verify, stamped or not', async () => {
    for (const stamp of [STAMP, '']) {
      const { view, pdf } = await shown(numbered('', stamp));
      for (const text of [view, pdf]) {
        expect(text).toMatch(stamp ? /QR ilustrativo/ : /QR simulado/i);
        expect(text).not.toMatch(/verificaci[oó]n sat|QR verificaci/i);
      }
      cleanup();
    }
  });

  it('an example of the demonstration, which brings no file, goes on being completed and marked as simulated', () => {
    const model = fromCfdiPreReg({ ...DEMO_CFDI_PRE[0], serie: undefined, folio: undefined, sello_sat: undefined }, 'Entidad', 'EAC200101AB1', { mode: 'demo' });
    expect([model.serie, model.folio.length > 0, model.isSimulated]).toEqual(['A', true, true]);
  });
});
