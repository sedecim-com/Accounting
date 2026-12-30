import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  fromCfdiPreReg,
  fromCustomerInvoice,
  fromVendorBill,
} from '@/utils/cfdi-pdf';
import type {
  CfdiPreRegistration,
  CustomerInvoice,
  PortfolioEntity,
  VendorBill,
} from '@/types/mnemosine';

const mockUseApp = vi.fn();

vi.mock('@/context/AppContext', () => ({
  useApp: () => mockUseApp(),
}));

import { FiscalCfdiPage } from '@/pages/FiscalCfdiPage';
import { CommercialPage } from '@/pages/CommercialPage';
import { ProfileExecutiveAuditPage } from '@/pages/profiles/ProfileExecutiveAuditPage';

const sampleEntity: PortfolioEntity = {
  entity_id: 'ent-live-1',
  name: 'Operadora Live S.A. de C.V.',
  rfc: 'OLI200101AB1',
  jurisdiction: 'MX',
  gaap: 'NIF',
  currency: 'MXN',
  is_active: true,
  current_period: {
    id: 'per-2026-12',
    name: '2026-12',
    status: 'open',
    start_date: '2026-12-01',
    end_date: '2026-12-31',
  },
  ended_open_periods: 0,
  pending_drafts: 0,
  pending_questions: 0,
};

const samplePreReg: CfdiPreRegistration = {
  id: 'pre-live-1',
  uuid: '11111111-2222-4333-8444-555555555555',
  tipo_comprobante: 'I',
  emisor_rfc: 'PRV190101AA1',
  emisor_nombre: 'Proveedor Real S.A. de C.V.',
  fecha: '2026-12-15',
  total: 11600,
  moneda: 'MXN',
  metodo_pago: 'PUE',
  suggested_account: '6015-01 · Servicios',
  classification_reason: 'Live pre-reg sin XML adjunto',
  confidence: 0.95,
  status: 'ready',
  requires_approval: true,
  approval_status: 'pending',
};

const sampleInvoice: CustomerInvoice = {
  id: 'inv-live-1',
  invoice_number: 'FAC-2026-099',
  customer_name: 'Cliente Real S.A. de C.V.',
  customer_rfc: 'CLI190202BB2',
  issue_date: '2026-12-16',
  due_date: '2027-01-15',
  subtotal: 10000,
  tax: 1600,
  total: 11600,
  balance_due: 11600,
  currency: 'MXN',
  status: 'posted',
  cfdi_status: 'none',
};

const sampleBill: VendorBill = {
  id: 'bill-live-1',
  bill_number: 'CXP-2026-044',
  vendor_name: 'Proveedor CxP S.A. de C.V.',
  vendor_rfc: 'PXP180303CC3',
  issue_date: '2026-12-17',
  due_date: '2027-01-16',
  subtotal: 5000,
  tax: 800,
  total: 5800,
  balance_due: 5800,
  currency: 'MXN',
  status: 'approved',
};

function makeLiveAppState() {
  return {
    apiConfig: { mode: 'live' as const, baseUrl: '', authMode: 'cookie' as const, token: '' },
    activeEntity: sampleEntity,
    cfdiPreRegs: [samplePreReg],
    invoices: [sampleInvoice],
    bills: [sampleBill],
    customers: [],
    vendors: [],
    xmlRules: [],
    xmlBatches: [],
    trialBalance: [],
    journalEntries: [],
    bankLines: [],
    auditLog: [],
    anchors: [],
    uploadCfdiXml: vi.fn(),
    resolveCfdiPreReg: vi.fn(),
    processCfdiPreReg: vi.fn(),
    bulkApproveCfdiPreRegs: vi.fn(),
    addXmlRule: vi.fn(),
    deleteXmlRule: vi.fn(),
    executeXmlBatch: vi.fn(),
    addCustomer: vi.fn(),
    addVendor: vi.fn(),
    addInvoice: vi.fn(),
    postInvoice: vi.fn(),
    stampInvoiceCfdi: vi.fn(),
    recordInvoicePayment: vi.fn(),
    voidInvoice: vi.fn(),
    addBill: vi.fn(),
    approveBill: vi.fn(),
    recordBillPayment: vi.fn(),
    counted: (n: number) => n,
    notify: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockUseApp.mockReset();
});

describe('CFDI visual builders in live mode', () => {
  it('never fabricates SAT stamps or synthetic XML in live mode across all three builders', () => {
    const models = [
      fromCfdiPreReg(samplePreReg, sampleEntity.name, sampleEntity.rfc, { mode: 'live' }),
      fromCustomerInvoice(sampleInvoice, sampleEntity.name, sampleEntity.rfc ?? '', { mode: 'live' }),
      fromVendorBill(sampleBill, sampleEntity.name, sampleEntity.rfc ?? '', { mode: 'live' }),
    ];

    for (const model of models) {
      expect(model.isSimulated).toBe(true);
      expect(model.satVerifyUrl).toMatch(/^SIMULACION-NO-VALIDA-SAT:/);
      expect(model.cadenaOriginal).toContain('SIMULACION');
      expect(model.xmlRaw).toBe('');
    }

    // Only the invoice is known to have no stamp: its status says so. Of the others the list does not say.
    const stamps = models.map((m) => [m.selloCfdi, m.selloSat, m.fechaTimbrado, m.noCertificadoEmisor, m.noCertificadoSat]);
    const [unknown, unstamped] = [Array(5).fill('No informado'), ['SIN TIMBRE FISCAL (NO TIMBRADO)', 'SIN TIMBRE FISCAL (NO TIMBRADO)', 'PENDIENTE', 'N/A', 'N/A']];
    expect(stamps).toEqual([unknown, unstamped, unknown]);
  });

  it('preserves authentic SAT stamps and raw XML in live mode when present', () => {
    const stampedPre: CfdiPreRegistration = {
      ...samplePreReg,
      sello_cfdi: 'REAL-CFDI-STAMP-ABC12345',
      sello_sat: 'REAL-SAT-STAMP-XYZ98765',
      no_certificado_emisor: '00001000000511111111',
      no_certificado_sat: '00001000000522222222',
      fecha_timbrado: '2026-12-15T14:22:01',
      xml_raw: '<cfdi:Comprobante Version="4.0" />',
    };

    const model = fromCfdiPreReg(stampedPre, sampleEntity.name, sampleEntity.rfc, { mode: 'live' });
    expect(model.isSimulated).toBe(false);
    expect(model.selloCfdi).toBe('REAL-CFDI-STAMP-ABC12345');
    expect(model.selloSat).toBe('REAL-SAT-STAMP-XYZ98765');
    expect(model.satVerifyUrl).toContain('https://verificacfdi.facturaelectronica.sat.gob.mx/');
    expect(model.xmlRaw).toBe('<cfdi:Comprobante Version="4.0" />');
  });

  it('retains demo XML preview synthesis for invoice and bill builders in demo mode', () => {
    const invDemo = fromCustomerInvoice(sampleInvoice, sampleEntity.name, sampleEntity.rfc ?? '', { mode: 'demo' });
    const billDemo = fromVendorBill(sampleBill, sampleEntity.name, sampleEntity.rfc ?? '', { mode: 'demo' });

    expect(invDemo.isSimulated).toBe(true);
    expect(invDemo.xmlRaw).toContain('<cfdi:Comprobante');
    expect(billDemo.isSimulated).toBe(true);
    expect(billDemo.xmlRaw).toContain('<cfdi:Comprobante');
  });
});

/** The two seals the viewer shows, each below its heading. */
const seals = () => ['SELLO DIGITAL DEL CFDI', 'SELLO DIGITAL DEL SAT'].map((heading) => screen.getByText(heading).nextElementSibling?.textContent);

describe('UI callers forward apiConfig.mode into cfdi-pdf builders', () => {
  it('FiscalCfdiPage passes live mode and says the stamp is not stated, without synthetic XML', () => {
    mockUseApp.mockReturnValue(makeLiveAppState());

    render(
      <MemoryRouter>
        <FiscalCfdiPage />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Ver CFDI/i }));

    expect(seals()).toEqual(['No informado', 'No informado']);
    expect(screen.getByRole('button', { name: /Descargar XML/i }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('tab', { name: /^XML CFDI$/i }));
    expect(screen.getByText(/Sin XML timbrado disponible/i)).toBeTruthy();
    expect(screen.queryByText(/<cfdi:Comprobante/i)).toBeNull();
  });

  it('CommercialPage passes live mode for both customer invoices and vendor bills', () => {
    mockUseApp.mockReturnValue(makeLiveAppState());

    render(
      <MemoryRouter>
        <CommercialPage />
      </MemoryRouter>,
    );

    // Tab 0: Customer invoices -> fromCustomerInvoice(..., { mode: 'live' })
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    expect(screen.getAllByText('SIN TIMBRE FISCAL (NO TIMBRADO)').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('button', { name: /Descargar XML/i }).hasAttribute('disabled')).toBe(true);

    // Close dialog and switch to Tab 1: Vendor bills -> fromVendorBill(..., { mode: 'live' })
    fireEvent.click(screen.getByLabelText(/Cerrar visualizador CFDI/i));
    fireEvent.click(screen.getByRole('tab', { name: /Facturas proveedores/i }));
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    expect(seals()).toEqual(['No informado', 'No informado']);
    expect(screen.getByRole('button', { name: /Descargar XML/i }).hasAttribute('disabled')).toBe(true);
  });

  it('ProfileExecutiveAuditPage passes live mode for CFDI pre-regs and customer invoices', () => {
    mockUseApp.mockReturnValue(makeLiveAppState());

    render(
      <MemoryRouter>
        <ProfileExecutiveAuditPage />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('tab', { name: /CFDI y facturas/i }));
    const viewButtons = screen.getAllByRole('button', { name: /^Ver$/i });
    expect(viewButtons.length).toBe(2);

    // First row: CFDI pre-reg
    fireEvent.click(viewButtons[0]);
    expect(seals()).toEqual(['No informado', 'No informado']);
    expect(screen.getByRole('button', { name: /Descargar XML/i }).hasAttribute('disabled')).toBe(true);

    // Second row: Customer invoice
    fireEvent.click(screen.getByLabelText(/Cerrar visualizador CFDI/i));
    fireEvent.click(viewButtons[1]);
    expect(screen.getAllByText('SIN TIMBRE FISCAL (NO TIMBRADO)').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('button', { name: /Descargar XML/i }).hasAttribute('disabled')).toBe(true);
  });
});

// MNE-001-1440: an entity without an RFC on file is shown, and printed, without one.
describe('an entity without an RFC, with real data', { timeout: 30_000 }, () => {
  const INVENTED = /GIN180422KQ9|XAXX010101000/;
  const page = (node: React.ReactElement) => {
    mockUseApp.mockReturnValue({ ...makeLiveAppState(), activeEntity: { ...sampleEntity, rfc: undefined } });
    render(<MemoryRouter>{node}</MemoryRouter>);
  };
  const viewerShows = (given: string) => {
    const text = screen.getByRole('dialog').textContent;
    expect(text).toContain(given);
    expect(text).not.toMatch(INVENTED);
    fireEvent.click(screen.getByLabelText(/Cerrar visualizador CFDI/i));
  };
  const pdfHolds = async (button: HTMLElement, given: string) => {
    const blobs: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (b: Blob) => (blobs.push(b), 'blob:x'), revokeObjectURL: () => undefined }));
    fireEvent.click(button);
    const text = await new Promise<string>((done) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result));
      reader.readAsText(blobs[0], 'latin1');
    });
    vi.unstubAllGlobals();
    expect(text).toContain(given);
    expect(text).not.toMatch(INVENTED);
  };

  it('Fiscal: the view and the PDF of a pre-registration', async () => {
    page(<FiscalCfdiPage />);
    fireEvent.click(screen.getByRole('button', { name: /Ver CFDI/i }));
    viewerShows('PRV190101AA1');
    await pdfHolds(screen.getByRole('button', { name: /^PDF$/i }), 'PRV190101AA1');
  });

  it('Commercial: the view of an invoice and of a bill', () => {
    page(<CommercialPage />);
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    viewerShows('CLI190202BB2');
    fireEvent.click(screen.getByRole('tab', { name: /Facturas proveedores/i }));
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    viewerShows(sampleBill.vendor_rfc!);
  });

  it('Audit: the view and the PDF of both', async () => {
    page(<ProfileExecutiveAuditPage />);
    fireEvent.click(screen.getByRole('tab', { name: /CFDI y facturas/i }));
    for (const [row, given] of ['PRV190101AA1', 'CLI190202BB2'].entries()) {
      fireEvent.click(screen.getAllByRole('button', { name: /^Ver$/i })[row]);
      viewerShows(given);
      await pdfHolds(screen.getAllByRole('button', { name: /^PDF$/i })[row], given);
    }
  });
});
