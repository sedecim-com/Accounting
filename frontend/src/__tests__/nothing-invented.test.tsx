import type React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider } from '@/context/AppContext';
import { CommercialPage } from '@/pages/CommercialPage';
import { PayrollPage } from '@/pages/PayrollPage';
import { buildCreateEmployeePayload } from '@/services/mnemosine-contracts';
import { fromCustomerInvoice, fromVendorBill } from '@/utils/cfdi-pdf';
import type { CustomerInvoice, EmployeeRecord, VendorBill } from '@/types/mnemosine';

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
});
