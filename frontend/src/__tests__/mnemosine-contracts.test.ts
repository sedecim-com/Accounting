import { describe, it, expect } from 'vitest';
import {
  buildAutoMatchBankAccountPath,
  buildCommitPeriodPayload,
  buildCreateBillPayload,
  buildCreateCustomerPayload,
  buildCreateEmployeePayload,
  buildCreateInvoicePayload,
  buildCreatePayRunPayload,
  buildCreateProcessingRulePayload,
  buildCreateVendorPayload,
  buildPayrollFilingRequest,
  buildPeriodCloseRequest,
  buildRecordBillPaymentPayload,
  buildRecordInvoicePaymentPayload,
  buildUpdateAccountPayload,
  buildVoidJournalEntryPayload,
} from '@/services/mnemosine-contracts';

const ENTITY_UUID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_UUID = '22222222-2222-4222-8222-222222222222';
const PERIOD_UUID = '33333333-3333-4333-8333-333333333333';
const PARTY_UUID = '44444444-4444-4444-8444-444444444444';
const BILL_UUID = '55555555-5555-4555-8555-555555555555';

describe('mnemosine-contracts OpenAPI alignment', () => {
  it('rejects literal "default" in bank auto-match and accepts real UUIDs', () => {
    expect(buildAutoMatchBankAccountPath('default').ok).toBe(false);
    expect(buildAutoMatchBankAccountPath('').ok).toBe(false);

    const ok = buildAutoMatchBankAccountPath(ACCOUNT_UUID);
    expect(ok).toEqual({
      ok: true,
      value: `/v1/bank-accounts/${ACCOUNT_UUID}/auto-match`,
    });
  });

  it('builds POST /v1/payroll/pay-runs with pay_period_id UUID instead of period_label/jurisdiction', () => {
    expect(buildCreatePayRunPayload({ payPeriodId: 'per-2026-12-nomada' }).ok).toBe(false);

    const ok = buildCreatePayRunPayload({
      payPeriodId: PERIOD_UUID,
      runType: 'regular',
      notes: '2026-12 Quincena 2',
    });
    expect(ok).toEqual({
      ok: true,
      value: {
        pay_period_id: PERIOD_UUID,
        run_type: 'regular',
        notes: '2026-12 Quincena 2',
      },
    });
  });

  it('rejects demo period_id on period close and builds valid soft/hard-close paths', () => {
    expect(buildPeriodCloseRequest('per-2026-12-nomada', ENTITY_UUID, 'soft').ok).toBe(false);

    const ok = buildPeriodCloseRequest(PERIOD_UUID, ENTITY_UUID, 'hard');
    expect(ok).toEqual({
      ok: true,
      value: {
        path: `/v1/fiscal-periods/${PERIOD_UUID}/hard-close`,
        body: { entity_id: ENTITY_UUID },
      },
    });
  });

  it('always sends a non-empty reason for POST /v1/journal-entries/:id/void', () => {
    expect(buildVoidJournalEntryPayload().reason.length).toBeGreaterThan(0);
    expect(buildVoidJournalEntryPayload('Duplicada').reason).toBe('Duplicada');
  });

  it('matches strict recordPaymentSchema for POST /v1/invoices/:id/payments', () => {
    const body = buildRecordInvoicePaymentPayload(1500.5, '2026-12-28');
    expect(body).toEqual({
      payment_date: '2026-12-28',
      payment_method: 'bank_transfer',
      payment_amount: '1500.50',
    });
    expect('amount' in body).toBe(false);
  });

  it('matches vendorPaymentSchema for POST /v1/bills/payments', () => {
    const res = buildRecordBillPaymentPayload(ENTITY_UUID, PARTY_UUID, BILL_UUID, 890, '2026-12-28');
    expect(res).toEqual({
      ok: true,
      value: {
        entity_id: ENTITY_UUID,
        vendor_id: PARTY_UUID,
        payment_amount: '890.00',
        payment_method: 'bank_transfer',
        payment_date: '2026-12-28',
        applications: [{ bill_id: BILL_UUID, amount_applied: '890.00' }],
      },
    });
  });

  it('includes entity_id on customers, vendors, invoices, bills, XML rules, employees, and blockchain commit', () => {
    const cust = buildCreateCustomerPayload(ENTITY_UUID, {
      company_name: 'Cliente Demo SA',
      tax_id: 'CLI010101AA1',
      currency_code: 'MXN',
      payment_terms: 'NET30',
      balance_due: 0,
      is_active: true,
    });
    expect(cust.ok && cust.value.entity_id).toBe(ENTITY_UUID);

    const vend = buildCreateVendorPayload(ENTITY_UUID, {
      company_name: 'Proveedor Demo SA',
      tax_id: 'PRO010101AA1',
      currency_code: 'MXN',
      payment_terms: 'NET30',
      tipo_tercero: '04 - Proveedor nacional',
      tipo_operacion: '85 - Otros',
      balance_due: 0,
      is_active: true,
    });
    expect(vend.ok && vend.value.tipo_tercero).toBe('04');
    expect(vend.ok && vend.value.tipo_operacion).toBe('85');

    const inv = buildCreateInvoicePayload(ENTITY_UUID, PARTY_UUID, ACCOUNT_UUID, {
      customer_name: 'Cliente Demo SA',
      issue_date: '2026-12-28',
      due_date: '2027-01-27',
      subtotal: 1000,
      tax: 160,
      total: 1160,
      balance_due: 1160,
      currency: 'MXN',
      status: 'draft',
      cfdi_status: 'none',
    });
    expect(inv.ok && Array.isArray(inv.value.lines)).toBe(true);

    const bill = buildCreateBillPayload(ENTITY_UUID, PARTY_UUID, ACCOUNT_UUID, {
      vendor_name: 'Proveedor Demo SA',
      issue_date: '2026-12-28',
      due_date: '2027-01-27',
      subtotal: 500,
      tax: 80,
      total: 580,
      balance_due: 580,
      currency: 'MXN',
      status: 'draft',
    });
    expect(bill.ok && Array.isArray(bill.value.lines)).toBe(true);

    const rule = buildCreateProcessingRulePayload(ENTITY_UUID, {
      name: 'Nube AWS',
      match_rfc: 'AWS010101AA1',
      target_account: '6015-01',
      auto_approve: false,
      is_active: true,
    });
    expect(rule.ok && rule.value.rule_name).toBe('Nube AWS');
    expect(rule.ok && rule.value.rule_type).toBe('account_mapping');

    const emp = buildCreateEmployeePayload(ENTITY_UUID, {
      employee_number: 'EMP-101',
      full_name: 'Ana Sofia Lopez',
      country_code: 'MX',
      tax_id: 'LOPA900101AA1',
      nss_or_state: '12345678901',
      hire_date: '2026-01-15',
      salary_type: 'salary',
      annual_salary: 480000,
      currency: 'MXN',
      status: 'active',
    });
    expect(emp.ok && emp.value.first_name).toBe('Ana');
    expect(emp.ok && emp.value.last_name).toBe('Sofia Lopez');
    expect(emp.ok && emp.value.rfc).toBe('LOPA900101AA1');

    const commit = buildCommitPeriodPayload(ENTITY_UUID, PERIOD_UUID);
    expect(commit).toEqual({
      ok: true,
      value: { entity_id: ENTITY_UUID, period_id: PERIOD_UUID },
    });
  });

  it('strips non-updatable fields in PATCH /v1/accounts/:id and builds valid payroll filings', () => {
    const patch = buildUpdateAccountPayload({
      id: ACCOUNT_UUID,
      code: '1010',
      name: 'Caja General',
      is_active: true,
    });
    expect(patch).toEqual({ name: 'Caja General', is_active: true });

    const sua = buildPayrollFilingRequest('SUA', { entityId: ENTITY_UUID, year: 2026, month: 12, quarter: 4 });
    expect(sua).toEqual({
      ok: true,
      value: { path: '/v1/payroll/sua', body: { entity_id: ENTITY_UUID, year: 2026, month: 12 } },
    });

    const w2Missing = buildPayrollFilingRequest('W-2', { entityId: ENTITY_UUID, year: 2026, month: 12, quarter: 4 });
    expect(w2Missing.ok).toBe(false);
  });
});
