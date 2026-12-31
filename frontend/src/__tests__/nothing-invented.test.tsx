import type React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider, useApp } from '@/context/AppContext';
import { CommercialPage } from '@/pages/CommercialPage';
import { FiscalCfdiPage } from '@/pages/FiscalCfdiPage';
import { PayrollPage } from '@/pages/PayrollPage';
import { buildCreateEmployeePayload } from '@/services/mnemosine-contracts';
import { fromCfdiPreReg, fromCustomerInvoice, fromVendorBill, generateCfdiPdfBytes, parseRealCfdiXml } from '@/utils/cfdi-pdf';
import type { CfdiPreRegistration, CustomerInvoice, EmployeeRecord, VendorBill } from '@/types/mnemosine';

// MNE-001-1440: what a person leaves blank stays blank. The console never fills in an RFC, an NSS, an SSN or a state.
const INVENTED = /XAXX010101000|12345678901|000-00-0000|GIN180422KQ9/;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

const employee: Omit<EmployeeRecord, 'id'> = {
  employee_number: 'EMP-1',
  full_name: 'Persona Sintetica',
  country_code: 'MX',
  tax_id: '',
  nss_or_state: '',
  hire_date: '2026-12-01',
  salary_type: 'salary',
  annual_salary: 1,
  currency: 'MXN',
  status: 'active',
};

// Each case draws a whole page and looks it up by role, which takes jsdom seconds on a busy machine.
describe('a blank identifier', { timeout: 30_000 }, () => {
  it.each(['MX', 'US'] as const)('is absent from the hire that would be sent (%s)', (country_code) => {
    const built = buildCreateEmployeePayload('11111111-1111-4111-8111-111111111111', { ...employee, country_code });
    expect(built.ok).toBe(true);
    const body = built.ok ? built.value : {};
    for (const key of ['rfc', 'nss', 'ssn', 'work_state']) expect(body).not.toHaveProperty(key);
  });

  const show = (page: React.ReactElement) =>
    render(
      <MemoryRouter>
        <AppProvider>{page}</AppProvider>
      </MemoryRouter>,
    );
  const fillAndSave = async (label: string, name: string, save: string) => {
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(label), { target: { value: name } });
    fireEvent.click(within(dialog).getByRole('button', { name: save }));
  };

  it('stays blank in the list of employees', async () => {
    show(<PayrollPage />);
    fireEvent.click(screen.getByRole('tab', { name: /^Colaboradores/ }));
    fireEvent.click(screen.getByRole('button', { name: /colaborador/i }));
    await fillAndSave('Nombre completo', 'Persona Sintetica', 'Registrar');
    expect(await screen.findByText('Persona Sintetica')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/XAXX010101000|12345678901|000-00-0000/);
  });

  it.each(['cliente', 'proveedor'])('stays blank in the list (%s)', async (party) => {
    show(<CommercialPage />);
    fireEvent.click(screen.getByRole('tab', { name: /Cat|Directorio|Clientes y proveedores/i }));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(party, 'i') }));
    await fillAndSave('Razón social', 'Parte Sintetica', 'Guardar');
    expect((await screen.findAllByText('Parte Sintetica')).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('XAXX010101000');
  });

  it('stays blank in the view of an invoice or a bill without an RFC', () => {
    const common = { issue_date: '2026-12-01', due_date: '2026-12-31', subtotal: 1, tax: 0, total: 1, balance_due: 1, currency: 'MXN' };
    const invoice = { ...common, id: 'i', invoice_number: 'F-1', customer_name: 'C', status: 'draft', cfdi_status: 'none' } as CustomerInvoice;
    const bill = { ...common, id: 'b', bill_number: 'B-1', vendor_name: 'V', status: 'draft' } as VendorBill;
    expect(JSON.stringify(fromCustomerInvoice(invoice, 'E', '', { mode: 'live' }))).not.toMatch(INVENTED);
    expect(JSON.stringify(fromVendorBill(bill, 'E', '', { mode: 'live' }))).not.toMatch(INVENTED);
  });

  // The entity on screen has an RFC and the receiver of the CFDI is somebody else.
  describe('of a receiver that is not the entity on screen', () => {
    const [ENTITY, ENTITY_RFC] = ['Entidad Activa', 'EAC200101AB1'];
    const pre = (over: Partial<CfdiPreRegistration>) => ({
      id: 'pre-1', uuid: 'U-1', tipo_comprobante: 'I', emisor_rfc: 'VEN200101AB2', emisor_nombre: 'Vendedor', fecha: '2026-12-01',
      total: 116, metodo_pago: 'PUE', suggested_account: '6100', classification_reason: '', confidence: 1, status: 'pending', ...over,
    }) as CfdiPreRegistration;
    const drawn = (over: Partial<CfdiPreRegistration>) => {
      const model = fromCfdiPreReg(pre(over), ENTITY, ENTITY_RFC, { mode: 'live' });
      return { rfc: model.receptorRfc, name: model.receptorNombre, pdf: new TextDecoder('latin1').decode(generateCfdiPdfBytes(model)) };
    };

    it.each([['absent', undefined], ['empty', '']])('an RFC that is %s stays blank, in the view and in the PDF', (_name, receptor_rfc) => {
      const seen = drawn({ receptor_nombre: 'Tercero Distinto', receptor_rfc });
      expect(seen).toMatchObject({ rfc: '', name: 'Tercero Distinto' });
      expect(seen.pdf).toContain('Tercero Distinto');
      expect(seen.pdf).not.toContain(ENTITY_RFC);
    });

    it('its own RFC is drawn, and without a name it does not get the name of the entity', () => {
      expect(drawn({ receptor_nombre: 'Tercero Distinto', receptor_rfc: 'TDI200101AB3' })).toMatchObject({ rfc: 'TDI200101AB3', name: 'Tercero Distinto' });
      expect(drawn({ receptor_rfc: 'TDI200101AB3' })).toMatchObject({ rfc: 'TDI200101AB3', name: '' });
    });

    it('a CFDI the entity issued to nobody named does not name the entity as its receiver; one it received does', () => {
      expect(drawn({ emisor_rfc: ENTITY_RFC, emisor_nombre: ENTITY })).toMatchObject({ rfc: '', name: '' });
      expect(drawn({})).toMatchObject({ rfc: ENTITY_RFC, name: ENTITY });
    });

    it.each([['absent', undefined], ['empty', ''], ['blank', '  '], ['in lower case', ENTITY_RFC.toLowerCase()]])(
      'with the RFC of the issuer %s and no receiver, the receiver stays blank, in the view and in the PDF',
      (_name, emisor_rfc) => {
        const seen = drawn({ emisor_nombre: ENTITY, emisor_rfc });
        expect(seen).toMatchObject({ rfc: '', name: '' });
        expect(seen.pdf).not.toContain(ENTITY_RFC);
      },
    );

    it('so does an XML of the entity with no RFC of its issuer, read from the file', () => {
      for (const rfc of ['', 'Rfc="" ']) {
        const xml = `<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" Version="4.0" Fecha="2026-12-01T10:00:00" SubTotal="100.00" Total="116.00" TipoDeComprobante="I"><cfdi:Emisor ${rfc}Nombre="${ENTITY}" RegimenFiscal="601"/></cfdi:Comprobante>`;
        const read = Object.fromEntries(Object.entries(parseRealCfdiXml(xml)).filter(([, value]) => value !== undefined));
        expect(read).toMatchObject({ emisor_nombre: ENTITY });
        expect(drawn({ emisor_rfc: '', ...read })).toMatchObject({ rfc: '', name: '' });
      }
    });
  });
});

// The whole way of a file: the importer of the context, the view and the PDF.
describe('the issuer of an uploaded XML is the one of its receipt, or nobody', { timeout: 30_000 }, () => {
  const [ISSUER, RECEIVER, OTHER] = ['VEN200101AB2', 'REC200101AB3', 'OTR200101AB4'];
  let app: ReturnType<typeof useApp>;
  const Probe = () => { app = useApp(); return null; };
  const upload = async (xml: string) => {
    render(<MemoryRouter><AppProvider><Probe /></AppProvider></MemoryRouter>);
    await act(async () => app.uploadCfdiXml(xml));
    const [read] = app.cfdiPreRegs;
    const model = fromCfdiPreReg(read, 'Entidad Activa', 'EAC200101AB1', { mode: 'demo' });
    return { read, model, pdf: new TextDecoder('latin1').decode(generateCfdiPdfBytes(model)) };
  };
  const receipt = (inside: string, attributes = 'SubTotal="100.00" Total="116.00" TipoDeComprobante="I"') =>
    `<?xml version="1.0" encoding="UTF-8"?><cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" xmlns:nomina12="http://www.sat.gob.mx/nomina12" Version="4.0" Fecha="2026-12-01T10:00:00" ${attributes}>${inside}</cfdi:Comprobante>`;
  // Its name carries the word a search over the text would take for the element.
  const receiver = { 'its name first': `Nombre="Emisor de Vales" Rfc="${RECEIVER}"`, 'its RFC first': `Rfc="${RECEIVER}" Nombre="Emisor de Vales"` };
  const issuer = { absent: '', 'with no RFC': '<cfdi:Emisor Nombre="Vendedor"/>', 'with an empty RFC': '<cfdi:Emisor Rfc="" Nombre="Vendedor"/>' };

  it.each(Object.entries(issuer).flatMap(([i, emisor]) => Object.entries(receiver).map(([r, attributes]) => [i, r, emisor, attributes])))(
    'issuer %s, receiver with %s: the RFC of the receiver stays with the receiver',
    async (_i, _r, emisor, attributes) => {
      const { read, model, pdf } = await upload(receipt(`${emisor}<cfdi:Receptor ${attributes}/>`));
      expect([read.emisor_rfc, model.emisorRfc]).toEqual(['', '']);
      expect(model.receptorRfc).toBe(RECEIVER);
      expect(read.emisor_nombre).not.toContain('Vales');
      expect(pdf).toContain('RFC: No informado');
    },
  );

  it.each(Object.entries(receiver))('with an issuer that has its RFC, and a receiver with %s, each keeps its own', async (_name, attributes) => {
    for (const own of [`Rfc="${ISSUER}" Nombre="Vendedor"`, `Nombre="Vendedor" Rfc="${ISSUER}"`]) {
      const { read, model } = await upload(receipt(`<cfdi:Emisor ${own}/><cfdi:Receptor ${attributes}/>`));
      expect(read).toMatchObject({ emisor_rfc: ISSUER, emisor_nombre: 'Vendedor' });
      expect([model.emisorRfc, model.receptorRfc]).toEqual([ISSUER, RECEIVER]);
      cleanup();
    }
  });

  it.each([
    ['a comment', (e: string) => `<!-- ${e} -->`],
    ['an addenda', (e: string) => `<cfdi:Addenda>${e}</cfdi:Addenda>`],
    ['a complement', (e: string) => `<cfdi:Complemento><x:Pago xmlns:x="urn:x">${e}</x:Pago></cfdi:Complemento>`],
    ['a part of the payroll complement', () => `<cfdi:Complemento><nomina12:Nomina><nomina12:Emisor Rfc="${OTHER}" Nombre="Otro"/></nomina12:Nomina></cfdi:Complemento>`],
    ['an element of another namespace', () => `<x:Emisor xmlns:x="urn:x" Rfc="${OTHER}" Nombre="Otro"/>`],
    ['a CDATA', (e: string) => `<cfdi:Addenda><![CDATA[${e}]]></cfdi:Addenda>`],
  ])('an issuer named only in %s is not its issuer', async (_name, within_) => {
    const elsewhere = within_(`<cfdi:Emisor Rfc="${OTHER}" Nombre="Otro"/>`);
    for (const inside of [`${elsewhere}<cfdi:Receptor Rfc="${RECEIVER}" Nombre="Cliente"/>`, `${elsewhere}<cfdi:Emisor Nombre="Vendedor"/><cfdi:Receptor Rfc="${RECEIVER}" Nombre="Cliente"/>`]) {
      const { read, model, pdf } = await upload(receipt(inside));
      expect([read.emisor_rfc, model.emisorRfc]).toEqual(['', '']);
      expect(read.emisor_nombre).not.toBe('Otro');
      expect(pdf).not.toContain(OTHER);
      cleanup();
    }
  });

  it('nor is any other datum taken from elsewhere: not the UUID of a related CFDI, nor its subtotal as its total', async () => {
    const related = '99999999-9999-4999-8999-999999999999';
    const { read } = await upload(receipt(
      `<cfdi:CfdiRelacionados TipoRelacion="04"><cfdi:CfdiRelacionado UUID="${related}"/></cfdi:CfdiRelacionados><cfdi:Emisor Rfc="${ISSUER}" Nombre="V"/>`,
      'SubTotal="77.00" TipoDeComprobante="E"',
    ));
    expect(read.uuid).not.toBe(related);
    expect(read.total).not.toBe('77.00');
    expect(read.tipo_comprobante).toBe('E');
  });

  it('an old CFDI, with its attributes in lower case, still says its issuer', async () => {
    const old = await upload(`<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/3" version="3.2" fecha="2016-12-01T10:00:00" subTotal="100.00" total="116.00" tipoDeComprobante="egreso"><cfdi:Emisor rfc="${ISSUER}" nombre="Vendedor"/><cfdi:Receptor rfc="${RECEIVER}" nombre="Cliente"/></cfdi:Comprobante>`);
    expect(old.read).toMatchObject({ emisor_rfc: ISSUER, emisor_nombre: 'Vendedor', receptor_rfc: RECEIVER, total: '116.00', tipo_comprobante: 'E' });
  });

  it('a file that is no CFDI, or cannot be read, adds no document', async () => {
    for (const other of [`<r:Retenciones xmlns:r="urn:r"><r:Emisor Rfc="${OTHER}"/></r:Retenciones>`, `<cfdi:Emisor Rfc="${OTHER}"`, 'texto']) {
      render(<MemoryRouter><AppProvider><Probe /></AppProvider></MemoryRouter>);
      const before = JSON.stringify(app.cfdiPreRegs);
      await act(async () => app.uploadCfdiXml(other));
      expect(JSON.stringify(app.cfdiPreRegs)).toBe(before);
      expect(document.body.textContent).toContain('No se pudo leer el archivo como un CFDI');
      cleanup();
    }
  });

  // A stamp as the SAT writes it, and the PDF that is drawn with it.
  const [OWN, FOREIGN] = ['AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA', 'BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB'];
  const [SAT, ELSEWHERE] = ['http://www.sat.gob.mx/TimbreFiscalDigital', 'urn:elsewhere'];
  const stamp = (uuid: string, { namespace = SAT, prefix = 't', without = '' } = {}) => {
    const data = { Version: '1.1', UUID: uuid, FechaTimbrado: '2026-12-01T10:05:00', RfcProvCertif: OTHER, SelloCFD: `CFD-${uuid}`, SelloSAT: `SAT-${uuid}`, NoCertificadoSAT: '00001000000500000001' };
    const said = Object.entries(data).filter(([name]) => name !== without).map(([name, value]) => `${name}="${value}"`).join(' ');
    return `<${prefix}:TimbreFiscalDigital xmlns:${prefix}="${namespace}" ${said}/>`;
  };
  const complement = (inside: string) => `<cfdi:Complemento>${inside}</cfdi:Complemento>`;
  const PARTIES = `<cfdi:Emisor Rfc="${ISSUER}" Nombre="Vendedor"/><cfdi:Receptor Rfc="${RECEIVER}" Nombre="Cliente"/>`;
  const SIMULATED = 'SIMULACION / NO VALIDO FISCALMENTE';

  it.each([
    ['alone', complement(stamp(OWN))],
    ['with the usual prefix', complement(stamp(OWN, { prefix: 'tfd' }))],
    ['after one of another namespace', complement(stamp(FOREIGN, { namespace: ELSEWHERE, prefix: 'tfd' }) + stamp(OWN))],
    ['before one of another namespace', complement(stamp(OWN) + stamp(FOREIGN, { namespace: ELSEWHERE }))],
    ['with another in the addenda', `${complement(stamp(OWN))}<cfdi:Addenda>${stamp(FOREIGN)}</cfdi:Addenda>`],
    ['with another inside a second complement', complement(`<x:Otro xmlns:x="urn:x">${stamp(FOREIGN)}</x:Otro>`) + complement(stamp(OWN))],
    ['with a whole receipt in the addenda', `${complement(stamp(OWN))}<cfdi:Addenda><cfdi:Comprobante Version="4.0" Total="9.00">${complement(stamp(FOREIGN))}</cfdi:Comprobante></cfdi:Addenda>`],
  ])('the fiscal stamp of the receipt, %s, gives the UUID, and the PDF is no simulation', async (_name, inside) => {
    const { read, model, pdf } = await upload(receipt(PARTIES + inside));
    expect(read).toMatchObject({ uuid: OWN, emisor_rfc: ISSUER, total: '116.00' });
    expect(pdf).toContain(`UUID\\): ${OWN}`);
    expect(pdf).toContain('REPRESENTACION IMPRESA DE COMPROBANTE');
    expect(pdf).not.toContain(SIMULATED);
    expect([pdf, JSON.stringify({ ...model, xmlRaw: '' })].join()).not.toContain(FOREIGN);
    expect(model.cadenaOriginal).toContain(`|${OTHER}|`);
    expect(model.satVerifyUrl).toContain(`id=${OWN}`);
  });

  it.each([
    ['none', ''],
    ['one of another namespace', complement(stamp(FOREIGN, { namespace: ELSEWHERE, prefix: 'tfd' }))],
    ['one of no namespace', complement(`<TimbreFiscalDigital UUID="${FOREIGN}" FechaTimbrado="2026-12-01T10:05:00" NoCertificadoSAT="1" SelloCFD="a" SelloSAT="b"/>`)],
    ['one outside the complement', stamp(FOREIGN)],
    ['one in the addenda', `<cfdi:Addenda>${stamp(FOREIGN)}</cfdi:Addenda>`],
    ['one inside another complement', complement(`<x:Otro xmlns:x="urn:x">${stamp(FOREIGN)}</x:Otro>`)],
    ['one in a complement of another namespace', `<x:Complemento xmlns:x="urn:x">${stamp(FOREIGN)}</x:Complemento>`],
    ['one in the complement of a concept', `<cfdi:Conceptos><cfdi:Concepto Importe="100.00"><cfdi:ComplementoConcepto>${stamp(FOREIGN)}</cfdi:ComplementoConcepto></cfdi:Concepto></cfdi:Conceptos>`],
    ['two, so neither is known to be its own', complement(stamp(FOREIGN) + stamp(FOREIGN.replace('B', 'C')))],
    ['two, in two complements', complement(stamp(FOREIGN)) + complement(stamp(FOREIGN.replace('B', 'C')))],
    ['one with a UUID that is none', complement(stamp('FOLIO-1'))],
  ])('a receipt whose fiscal stamp is missing (%s) has no UUID, and its PDF is a simulation', async (_name, inside) => {
    const { read, model, pdf } = await upload(receipt(PARTIES + inside));
    expect([read.uuid, model.uuid]).toEqual(['', '']);
    expect(pdf).toContain(`UUID\\): No informado`);
    expect(pdf).toContain(SIMULATED);
    expect(pdf).not.toContain('REPRESENTACION IMPRESA DE COMPROBANTE');
    expect(pdf).not.toMatch(/BBBBBBBB|FOLIO-1/);
    expect(document.body.textContent).toContain('CFDI sin UUID incorporado');
  });

  it.each(['UUID', 'FechaTimbrado', 'NoCertificadoSAT', 'SelloCFD', 'SelloSAT'])('a fiscal stamp without its %s does not take the mark of a simulation off', async (without) => {
    const { model, pdf } = await upload(receipt(PARTIES + complement(stamp(OWN, { without }))));
    expect(model.isSimulated).toBe(true);
    expect(pdf).toContain(SIMULATED);
    expect(pdf).toContain('QR Simulado');
  });

  it.each([['4.0', 'cfd/4', 'c:'], ['3.3', 'cfd/3', 'c:'], ['4.0', 'cfd/4', ''], ['3.3', 'cfd/3', '']])(
    'a CFDI %s of the namespace %s with the prefix «%s» is read whole, and printed as of its version',
    async (version, namespace, p) => {
      const { read, pdf } = await upload(
        `<${p}Comprobante xmlns${p && ':c'}="http://www.sat.gob.mx/${namespace}" Version="${version}" Fecha="2026-12-01T10:00:00" SubTotal="100.00" Total="116.00" TipoDeComprobante="I"><${p}Emisor Rfc="${ISSUER}" Nombre="Vendedor"/><${p}Conceptos><x:Concepto xmlns:x="urn:x" Descripcion="Ajeno"/><${p}Concepto Descripcion="Propio" Importe="100.00"/></${p}Conceptos><${p}Complemento>${stamp(OWN)}</${p}Complemento></${p}Comprobante>`,
      );
      expect(read).toMatchObject({ uuid: OWN, emisor_rfc: ISSUER, total: '116.00' });
      expect(read.conceptos?.map((c) => c.descripcion)).toEqual(['Propio']);
      expect(pdf).toContain(`CFDI ${version} `);
      expect(pdf).not.toContain(version === '3.3' ? 'CFDI 4.0' : 'CFDI 3.3');
      expect(pdf).not.toContain(SIMULATED);
    },
  );

  const whole = receipt(PARTIES + complement(stamp(FOREIGN))).replace(/^<\?xml[^>]*\?>/, '');
  it.each([
    ['inside another document', `<x:Sobre xmlns:x="urn:x">${whole}</x:Sobre>`],
    ['inside another document of the same namespace', `<cfdi:Sobre xmlns:cfdi="http://www.sat.gob.mx/cfd/4">${whole}</cfdi:Sobre>`],
    ['of another namespace', whole.replaceAll('http://www.sat.gob.mx/cfd/4', 'urn:x')],
    ['of a namespace that only begins like it', whole.replaceAll('http://www.sat.gob.mx/cfd/4', 'http://www.sat.gob.mx/cfd/40')],
    ['of no namespace', whole.replaceAll('cfdi:', '')],
    ['in lower case', whole.replaceAll('cfdi:Comprobante', 'cfdi:comprobante')],
    ['cut before its end', whole.slice(0, -20)],
    ['cut, as a browser that keeps the beginning gives it', whole.replace(/(<cfdi:Comprobante[^>]*>)/, '$1<parsererror xmlns="http://www.w3.org/1999/xhtml">error</parsererror>')],
    ['that is only its stamp', stamp(FOREIGN)],
  ])('a receipt %s adds no document', async (_name, xml) => {
    render(<MemoryRouter><AppProvider><Probe /></AppProvider></MemoryRouter>);
    const before = JSON.stringify(app.cfdiPreRegs);
    await act(async () => app.uploadCfdiXml(xml));
    expect(JSON.stringify(app.cfdiPreRegs)).toBe(before);
    expect(document.body.textContent).toContain('No se pudo leer el archivo como un CFDI');
  });

  it('the sample of the page is read whole, from its own elements', async () => {
    render(<MemoryRouter><AppProvider><Probe /><FiscalCfdiPage /></AppProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Incorporar XML CFDI/ }));
    fireEvent.click(screen.getByRole('button', { name: /Cargar XML de ejemplo/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Procesar XML/ })); });
    expect(app.cfdiPreRegs[0]).toMatchObject({ emisor_rfc: 'NAZ190510H41', emisor_nombre: 'Nube Azteca S.A. de C.V.', uuid: 'A91C32D0-88E1-4B77-9C31-1044AA920011', total: '17400.00', metodo_pago: 'PPD' });
  });
});
