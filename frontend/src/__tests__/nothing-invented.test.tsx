import type React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider } from '@/context/AppContext';
import { CommercialPage } from '@/pages/CommercialPage';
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
