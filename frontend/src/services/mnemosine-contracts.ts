import type {
  AccountItem,
  CustomerInvoice,
  CustomerParty,
  EmployeeRecord,
  VendorBill,
  VendorParty,
  XmlProcessingRule,
} from '@/types/mnemosine';
import { type Amount, centsText, demoNumber, isPositive } from '@/utils/money';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ContractBuildResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function isUuid(value: string | undefined | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

/**
 * CONTRACT: POST /v1/bank-accounts/:account_id/auto-match (src/api/rest/routes/bank-reconciliation.ts)
 * Requires a real bank account UUID, never a literal placeholder such as "default".
 */
export function buildAutoMatchBankAccountPath(accountId: string | undefined | null): ContractBuildResult<string> {
  if (!isUuid(accountId)) {
    return {
      ok: false,
      error: 'Selecciona una cuenta bancaria real (UUID válido) sincronizada desde /v1/accounts antes de ejecutar auto-cotejo.',
    };
  }
  return { ok: true, value: `/v1/bank-accounts/${accountId.trim()}/auto-match` };
}

/**
 * CONTRACT: POST /v1/fiscal-periods/:id/(soft-close|hard-close) (src/api/rest/routes/fiscal-periods.ts)
 */
export function buildPeriodCloseRequest(
  periodId: string | undefined | null,
  entityId: string | undefined | null,
  mode: 'soft' | 'hard',
): ContractBuildResult<{ path: string; body: { entity_id?: string } }> {
  if (!isUuid(periodId)) {
    return {
      ok: false,
      error: 'No hay un periodo fiscal real sincronizado (UUID inválido). Sincroniza /v1/fiscal-periods primero.',
    };
  }
  const suffix = mode === 'soft' ? 'soft-close' : 'hard-close';
  return {
    ok: true,
    value: {
      path: `/v1/fiscal-periods/${periodId.trim()}/${suffix}`,
      body: isUuid(entityId) ? { entity_id: entityId.trim() } : {},
    },
  };
}

/**
 * CONTRACT: POST /v1/payroll/pay-runs (src/api/rest/routes/payroll.ts: createPayRunSchema)
 * Requires `{ pay_period_id: uuid, run_type?: 'regular' | 'off_cycle' | 'bonus' | 'adjustment' | 'final', notes?: string }`.
 */
export function buildCreatePayRunPayload(input: {
  payPeriodId: string | undefined | null;
  runType?: 'regular' | 'off_cycle' | 'bonus' | 'adjustment' | 'final';
  notes?: string;
}): ContractBuildResult<{
  pay_period_id: string;
  run_type: 'regular' | 'off_cycle' | 'bonus' | 'adjustment' | 'final';
  notes?: string;
}> {
  if (!isUuid(input.payPeriodId)) {
    return {
      ok: false,
      error: 'Selecciona un periodo de nómina real (pay_period_id UUID de /v1/payroll/pay-periods) antes de crear la corrida.',
    };
  }
  const trimmedNotes = input.notes?.trim();
  return {
    ok: true,
    value: {
      pay_period_id: input.payPeriodId.trim(),
      run_type: input.runType ?? 'regular',
      ...(trimmedNotes ? { notes: trimmedNotes } : {}),
    },
  };
}

/**
 * CONTRACT: POST /v1/journal-entries/:id/void (src/api/rest/routes/journal-entries.ts: voidJeSchema)
 * Requires non-empty `reason`.
 */
export function buildVoidJournalEntryPayload(reason?: string): { reason: string } {
  const clean = reason?.trim();
  return { reason: clean && clean.length > 0 ? clean : 'Anulada desde consola web Mnemosine' };
}

/**
 * CONTRACT: POST /v1/accounts (src/api/rest/routes/accounts.ts: createAccountSchema)
 */
export function buildCreateAccountPayload(
  entityId: string | undefined | null,
  acc: Omit<AccountItem, 'id'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId)) {
    return { ok: false, error: 'Se requiere entity_id UUID válido para crear la cuenta en modo live.' };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      code: acc.code,
      name: acc.name,
      account_type: acc.account_type,
      ...(acc.account_subtype ? { account_subtype: acc.account_subtype } : {}),
      ...(acc.fs_category ? { fs_category: acc.fs_category } : {}),
      normal_balance: acc.normal_balance,
      currency_code: acc.currency_code,
      allow_manual_entries: acc.allow_manual_entries,
      is_header: acc.is_header,
    },
  };
}

/**
 * CONTRACT: PATCH /v1/accounts/:id (src/api/rest/routes/accounts.ts: updateAccountSchema)
 */
export function buildUpdateAccountPayload(patch: Partial<AccountItem>): Record<string, unknown> {
  const allowed: Record<string, unknown> = {};
  if (patch.name !== undefined) allowed.name = patch.name;
  if (patch.is_active !== undefined) allowed.is_active = patch.is_active;
  if (patch.fs_category !== undefined) allowed.fs_category = patch.fs_category;
  if (patch.account_subtype !== undefined) allowed.account_subtype = patch.account_subtype;
  return allowed;
}

/**
 * CONTRACT: POST /v1/customers (src/api/rest/routes/customers.ts: createCustomerSchema)
 */
export function buildCreateCustomerPayload(
  entityId: string | undefined | null,
  customer: Omit<CustomerParty, 'id'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId)) {
    return { ok: false, error: 'Se requiere entity_id UUID válido para registrar cliente en modo live.' };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      company_name: customer.company_name,
      ...(customer.tax_id ? { tax_id: customer.tax_id } : {}),
      ...(customer.email ? { email: customer.email } : {}),
      ...(customer.payment_terms ? { payment_terms: customer.payment_terms } : {}),
      ...(customer.currency_code ? { currency_code: customer.currency_code } : {}),
    },
  };
}

/**
 * CONTRACT: POST /v1/vendors (src/api/rest/routes/vendors.ts: createVendorSchema)
 */
export function buildCreateVendorPayload(
  entityId: string | undefined | null,
  vendor: Omit<VendorParty, 'id'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId)) {
    return { ok: false, error: 'Se requiere entity_id UUID válido para registrar proveedor en modo live.' };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      company_name: vendor.company_name,
      ...(vendor.tax_id ? { tax_id: vendor.tax_id } : {}),
      ...(vendor.email ? { email: vendor.email } : {}),
      ...(vendor.payment_terms ? { payment_terms: vendor.payment_terms } : {}),
      ...(vendor.currency_code ? { currency_code: vendor.currency_code } : {}),
      ...(vendor.tipo_tercero ? { tipo_tercero: vendor.tipo_tercero.slice(0, 2) } : {}),
      ...(vendor.tipo_operacion ? { tipo_operacion: vendor.tipo_operacion.slice(0, 2) } : {}),
    },
  };
}

/**
 * CONTRACT: POST /v1/invoices (src/api/rest/routes/invoices.ts: createInvoiceSchema)
 */
export function buildCreateInvoicePayload(
  entityId: string | undefined | null,
  customerId: string | undefined | null,
  revenueAccountId: string | undefined | null,
  inv: Omit<CustomerInvoice, 'id' | 'invoice_number'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId) || !isUuid(customerId) || !isUuid(revenueAccountId)) {
    return {
      ok: false,
      error: 'Crear factura en vivo requiere entity_id, customer_id y una cuenta de ingresos (UUID válidos).',
    };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      customer_id: customerId.trim(),
      invoice_date: inv.issue_date,
      due_date: inv.due_date,
      currency_code: inv.currency,
      lines: [
        {
          description: `Servicios facturados a ${inv.customer_name}`,
          quantity: 1,
          unit_price: centsText(inv.subtotal),
          revenue_account_id: revenueAccountId.trim(),
          tax_rate: isPositive(inv.subtotal) ? Number((demoNumber(inv.tax) / demoNumber(inv.subtotal)).toFixed(4)) : 0,
        },
      ],
    },
  };
}

/**
 * CONTRACT: POST /v1/invoices/:id/payments (src/api/rest/routes/invoices.ts: strict recordPaymentSchema)
 */
export function buildRecordInvoicePaymentPayload(
  amount: Amount,
  paymentDate: string,
  paymentMethod = 'bank_transfer',
): { payment_date: string; payment_method: string; payment_amount: string } {
  return {
    payment_date: paymentDate,
    payment_method: paymentMethod,
    payment_amount: centsText(amount),
  };
}

/**
 * CONTRACT: POST /v1/bills (src/api/rest/routes/bills.ts: createBillSchema)
 */
export function buildCreateBillPayload(
  entityId: string | undefined | null,
  vendorId: string | undefined | null,
  expenseAccountId: string | undefined | null,
  bill: Omit<VendorBill, 'id' | 'bill_number'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId) || !isUuid(vendorId) || !isUuid(expenseAccountId)) {
    return {
      ok: false,
      error: 'Registrar factura CxP en vivo requiere entity_id, vendor_id y una cuenta de gasto (UUID válidos).',
    };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      vendor_id: vendorId.trim(),
      bill_date: bill.issue_date,
      due_date: bill.due_date,
      currency_code: bill.currency,
      lines: [
        {
          account_id: expenseAccountId.trim(),
          description: `Factura proveedor ${bill.vendor_name}`,
          quantity: 1,
          unit_price: centsText(bill.subtotal),
          tax_amount: centsText(bill.tax),
        },
      ],
    },
  };
}

/**
 * CONTRACT: POST /v1/bills/payments (src/api/rest/routes/bills.ts: vendorPaymentSchema)
 */
export function buildRecordBillPaymentPayload(
  entityId: string | undefined | null,
  vendorId: string | undefined | null,
  billId: string | undefined | null,
  amount: Amount,
  paymentDate: string,
  paymentMethod = 'bank_transfer',
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId) || !isUuid(vendorId) || !isUuid(billId)) {
    return {
      ok: false,
      error: 'Registrar pago CxP en vivo requiere entity_id, vendor_id y bill_id (UUID válidos).',
    };
  }
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      vendor_id: vendorId.trim(),
      payment_amount: centsText(amount),
      payment_method: paymentMethod,
      payment_date: paymentDate,
      applications: [
        {
          bill_id: billId.trim(),
          amount_applied: centsText(amount),
        },
      ],
    },
  };
}

/**
 * CONTRACT: POST /v1/xml/processing-rules (src/services/xml-ingestion/processing-rules.ts)
 */
export function buildCreateProcessingRulePayload(
  entityId: string | undefined | null,
  rule: Omit<XmlProcessingRule, 'id'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId)) {
    return { ok: false, error: 'Se requiere entity_id UUID válido para crear reglas XML en modo live.' };
  }
  const conditions: Record<string, unknown> = {};
  if (rule.match_rfc) conditions.emisor_rfc = rule.match_rfc;
  if (rule.match_keyword) conditions.concepto_contains = rule.match_keyword;
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      rule_name: rule.name,
      rule_type: 'account_mapping',
      conditions,
      actions: {
        set_account: rule.target_account,
        set_processing_mode: rule.auto_approve ? 'auto' : 'manual',
      },
      is_active: rule.is_active,
    },
  };
}

/**
 * CONTRACT: POST /v1/payroll/employees (src/api/rest/routes/payroll.ts: createEmployeeSchema)
 */
export function buildCreateEmployeePayload(
  entityId: string | undefined | null,
  emp: Omit<EmployeeRecord, 'id'>,
): ContractBuildResult<Record<string, unknown>> {
  if (!isUuid(entityId)) {
    return { ok: false, error: 'Se requiere entity_id UUID válido para dar de alta colaboradores en modo live.' };
  }
  const parts = emp.full_name.trim().split(/\s+/);
  const firstName = parts[0] || emp.full_name.trim();
  const lastName = parts.slice(1).join(' ') || firstName;
  return {
    ok: true,
    value: {
      entity_id: entityId.trim(),
      employee_number: emp.employee_number,
      first_name: firstName,
      last_name: lastName,
      country_code: emp.country_code,
      hire_date: emp.hire_date,
      salary_type: emp.salary_type,
      annual_salary: emp.annual_salary,
      // What the person left blank goes out absent, never filled in: the API says what it needs.
      ...(emp.tax_id ? { [emp.country_code === 'MX' ? 'rfc' : 'ssn']: emp.tax_id } : {}),
      ...(emp.nss_or_state ? { [emp.country_code === 'MX' ? 'nss' : 'work_state']: emp.nss_or_state } : {}),
    },
  };
}

/**
 * CONTRACT: POST /v1/payroll/(sua|imss-idse/batch|form-941|form-940|w2|nacha)
 */
export function buildPayrollFilingRequest(
  filingType: string,
  ctx: {
    entityId?: string | null;
    year: number;
    month: number;
    quarter: number;
    employeeId?: string | null;
    payRunId?: string | null;
    entityName?: string;
  },
): ContractBuildResult<{ path: string; body: Record<string, unknown> }> {
  const entityField = isUuid(ctx.entityId) ? { entity_id: ctx.entityId.trim() } : {};
  switch (filingType) {
    case 'SUA':
      return {
        ok: true,
        value: { path: '/v1/payroll/sua', body: { ...entityField, year: ctx.year, month: ctx.month } },
      };
    case 'Form-941':
      return {
        ok: true,
        value: { path: '/v1/payroll/form-941', body: { ...entityField, tax_year: ctx.year, quarter: ctx.quarter } },
      };
    case 'Form-940':
      return {
        ok: true,
        value: { path: '/v1/payroll/form-940', body: { ...entityField, tax_year: ctx.year } },
      };
    case 'W-2':
      if (!isUuid(ctx.employeeId)) {
        return { ok: false, error: 'Generar W-2 en modo live requiere seleccionar un colaborador real (employee_id UUID).' };
      }
      return {
        ok: true,
        value: { path: '/v1/payroll/w2', body: { employee_id: ctx.employeeId.trim(), tax_year: ctx.year } },
      };
    case 'IMSS-IDSE':
      return {
        ok: true,
        value: { path: '/v1/payroll/imss-idse/batch', body: { ...entityField, movements: [] } },
      };
    case 'NACHA':
      if (!isUuid(ctx.payRunId)) {
        return { ok: false, error: 'Generar NACHA en modo live requiere una corrida real (pay_run_id UUID).' };
      }
      return {
        ok: true,
        value: {
          path: '/v1/payroll/nacha',
          body: {
            pay_run_id: ctx.payRunId.trim(),
            company_info: { name: ctx.entityName || 'Mnemosine Entity' },
          },
        },
      };
    default:
      return { ok: false, error: `Tipo de entregable de nómina no soportado: ${filingType}` };
  }
}

/**
 * CONTRACT: POST /v1/admin/blockchain/commit-period (src/api/rest/routes/blockchain.ts: commitPeriodSchema)
 */
export function buildCommitPeriodPayload(
  entityId: string | undefined | null,
  periodId: string | undefined | null,
): ContractBuildResult<{ entity_id: string; period_id: string }> {
  if (!isUuid(entityId) || !isUuid(periodId)) {
    return {
      ok: false,
      error: 'Sellar periodo en blockchain requiere entity_id y period_id UUID válidos.',
    };
  }
  return { ok: true, value: { entity_id: entityId.trim(), period_id: periodId.trim() } };
}
