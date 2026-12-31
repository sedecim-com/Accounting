import type {
  AccountItem,
  AiDraftItem,
  AiQuestionItem,
  CfdiConcepto,
  CfdiPreRegistration,
  CloseCheckItem,
  CustomerInvoice,
  CustomerParty,
  EmployeeRecord,
  JournalEntry,
  PayPeriodItem,
  PeriodCloseStatus,
  PortfolioEntity,
  VendorBill,
  VendorParty,
  WebhookSubscription,
  XmlProcessingRule,
} from '@/types/mnemosine';
import { type Amount, isAmount } from '@/utils/money';
import { periodStatusFromApi } from '@/utils/states';

/**
 * MNE-001-1440: the lists of the API are rows of its database. They name things
 * otherwise than the screens do, and carry amounts as text and days as instants.
 * Each function below turns one row into what the screens read. What a row does
 * not state stays unstated, a blank text or NaN, and the screens say so.
 */
export type ApiRow = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
/** An amount as the API gives it: as text it keeps every digit, and a number has no room for all of them. */
const amount = (value: unknown): Amount => ((typeof value === 'string' || typeof value === 'number') && isAmount(value) ? value : NaN);
/** A share of one, not an amount of money. */
const ratio = (value: unknown): number => Number(amount(value));
const day = (value: unknown): string => text(value).slice(0, 10);
const list = (value: unknown): ApiRow[] => (Array.isArray(value) ? (value as ApiRow[]) : []);

/** The shape of an RFC, with a day that exists: the same rule as the API's own check of a vendor. */
const hasRfcShape = (id: string): boolean => {
  const [, year, month, date] = /^[A-ZÑ&]{3,4}(\d{2})(\d{2})(\d{2})[A-Z0-9]{3}$/.exec(id.toUpperCase()) ?? [];
  if (!year) return false;
  const born = new Date(Date.UTC(2000 + Number(year), Number(month) - 1, Number(date)));
  return born.getUTCMonth() === Number(month) - 1 && born.getUTCDate() === Number(date);
};

/** Whether the tax id of a party is an RFC. A party may be on file without the kind of its id: only its shape can say it then. */
export const isRfc = (party: { tax_id?: unknown; tax_id_type?: unknown }): boolean =>
  text(party.tax_id_type) ? party.tax_id_type === 'rfc' : hasRfcShape(text(party.tax_id));

/** The RFC a party has on file, or none. */
const rfcOf = (parties: readonly ApiRow[], id: unknown): string => {
  const party = parties.find((p) => p.id === id);
  return party && isRfc(party) ? text(party.tax_id) : '';
};

/** `document_type` of the inbox, in the letters of the SAT. A document of another kind is not a CFDI. */
const CFDI_TYPE: Record<string, CfdiPreRegistration['tipo_comprobante']> = {
  bill: 'I', expense: 'I', invoice: 'I', credit_note: 'E', payment: 'P',
};

export function entityFromApi(row: ApiRow): PortfolioEntity {
  const period = row.current_period as ApiRow | null | undefined;
  return {
    ...row,
    jurisdiction: text(row.jurisdiction),
    gaap: text(row.gaap),
    currency: text(row.currency),
    current_period: period ? { ...period, status: periodStatusFromApi(period.status) } : null,
  } as unknown as PortfolioEntity;
}

export function preRegistrationFromApi(row: ApiRow, accounts: readonly AccountItem[] = []): CfdiPreRegistration {
  const lines = list(row.lines);
  const suggested = row.default_account_id ?? lines[0]?.suggested_account_id;
  const account = accounts.find((a) => a.id === suggested);
  return {
    id: text(row.id),
    uuid: text(row.cfdi_uuid),
    folio: text(row.external_reference),
    tipo_comprobante: CFDI_TYPE[text(row.document_type)] ?? '',
    emisor_rfc: text(row.emisor_rfc),
    emisor_nombre: text(row.emisor_nombre),
    // `document_date` is a day; `cfdi_fecha` an instant, which may fall on the next day in UTC.
    fecha: day(row.document_date) || day(row.cfdi_fecha),
    subtotal: amount(row.subtotal),
    iva: amount(row.tax_amount),
    total: amount(row.total_amount),
    moneda: text(row.currency_code),
    metodo_pago: '',
    conceptos: lines.map((line): CfdiConcepto => ({
      clave_prod_serv: text(line.clave_prod_serv),
      cantidad: amount(line.cantidad),
      clave_unidad: text(line.clave_unidad),
      descripcion: text(line.descripcion),
      valor_unitario: amount(line.valor_unitario),
      importe: amount(line.importe),
    })),
    suggested_account: account ? `${account.code} · ${account.name}` : '',
    classification_reason: '',
    confidence: ratio(row.account_mapping_confidence ?? lines[0]?.suggested_account_confidence),
    status: text(row.status),
    requires_approval: row.requires_approval === true,
    approval_status: text(row.approval_status),
  };
}

const documentFromApi = (row: ApiRow) => ({
  id: text(row.id),
  due_date: day(row.due_date),
  subtotal: amount(row.subtotal),
  tax: amount(row.tax_amount),
  total: amount(row.total_amount),
  balance_due: amount(row.amount_due),
  currency: text(row.currency_code),
  cfdi_uuid: text(row.cfdi_uuid) || undefined,
});

export function invoiceFromApi(row: ApiRow, customers: readonly ApiRow[] = []): CustomerInvoice {
  return {
    ...documentFromApi(row),
    invoice_number: text(row.invoice_number),
    customer_name: text(row.customer_name),
    customer_rfc: rfcOf(customers, row.customer_id),
    issue_date: day(row.invoice_date),
    status: text(row.status) as CustomerInvoice['status'],
    cfdi_status: text(row.cfdi_status) as CustomerInvoice['cfdi_status'],
  };
}

export function billFromApi(row: ApiRow, vendors: readonly ApiRow[] = []): VendorBill {
  return {
    ...documentFromApi(row),
    bill_number: text(row.bill_number),
    vendor_name: text(row.vendor_name),
    vendor_rfc: rfcOf(vendors, row.vendor_id),
    issue_date: day(row.bill_date),
    status: text(row.status) as VendorBill['status'],
  };
}

/** A customer or a vendor. The list does not say what it owes or is owed. */
export function partyFromApi<P extends CustomerParty | VendorParty>(row: ApiRow): P {
  return { ...row, tax_id: text(row.tax_id), balance_due: amount(row.balance_due) } as unknown as P;
}

/** The list of entries gives the totals of each one, and not its lines nor its currency. */
export function entryFromApi(row: ApiRow): JournalEntry {
  return {
    id: text(row.id),
    entry_number: text(row.entry_number),
    entry_date: day(row.entry_date),
    description: text(row.description),
    status: text(row.status) as JournalEntry['status'],
    source: text(row.source_type) as JournalEntry['source'],
    total_debit: amount(row.total_debits),
    total_credit: amount(row.total_credits),
    currency_code: text(row.currency_code),
    lines: [],
  };
}

/** The entry a draft proposes travels in its `payload`. */
export function draftFromApi(row: ApiRow): AiDraftItem {
  const payload = (row.payload ?? {}) as ApiRow;
  const origin = (row.origin ?? {}) as ApiRow;
  return {
    id: text(row.id),
    created_at: day(row.created_at),
    entry_date: day(payload.entry_date),
    description: text(payload.description),
    source_ref: text(origin.cfdi_uuid) || text(payload.reference),
    confidence: ratio(row.ai_confidence),
    status: text(row.status) as AiDraftItem['status'],
    reasoning: text(row.ai_reasoning),
    will_post_on_approve: true,
    lines: list(payload.lines).map((line) => ({
      account_code: text(line.account_code),
      account_name: '',
      debit: amount(line.debit ?? 0),
      credit: amount(line.credit ?? 0),
      memo: text(line.description),
    })),
  };
}

export function questionFromApi(row: ApiRow): AiQuestionItem {
  return {
    id: text(row.id),
    created_at: day(row.created_at),
    question: text(row.question),
    context_ref: text(row.context),
    suggested_options: Array.isArray(row.options) ? row.options.map(String) : [],
    status: text(row.status) as AiQuestionItem['status'],
    answer: text(row.answer) || undefined,
    is_precedent: row.is_precedent === true,
  };
}

/** The list of employees does not give their identifiers. */
export function employeeFromApi(row: ApiRow): EmployeeRecord {
  return {
    id: text(row.id),
    employee_number: text(row.employee_number),
    full_name: [text(row.first_name), text(row.last_name)].filter(Boolean).join(' '),
    country_code: text(row.country_code) as EmployeeRecord['country_code'],
    tax_id: '',
    nss_or_state: text(row.work_state),
    hire_date: day(row.hire_date),
    salary_type: text(row.salary_type) as EmployeeRecord['salary_type'],
    annual_salary: amount(row.annual_salary),
    currency: text(row.currency_code) as EmployeeRecord['currency'],
    status: text(row.status) as EmployeeRecord['status'],
  };
}

export function payPeriodFromApi(row: ApiRow): PayPeriodItem {
  return { ...row, period_start: day(row.period_start), period_end: day(row.period_end), pay_date: day(row.pay_date) } as unknown as PayPeriodItem;
}

/** What a rule looks at, in the words of the terminal: `emisor_rfc equals SIN060101AB1`. */
const conditionText = (node: ApiRow): string => {
  const parts = [node.all, node.any, node.conditions].flatMap(list).map(conditionText);
  if (parts.length > 0) return parts.join(' · ');
  const value = node.value === null || node.value === undefined ? '' : String(node.value);
  return [text(node.field), text(node.operator), value].filter(Boolean).join(' ');
};

/** A rule says what it looks at in `conditions` and what it does in `actions`. */
export function ruleFromApi(row: ApiRow, accounts: readonly AccountItem[] = []): XmlProcessingRule {
  const actions = (row.actions ?? {}) as ApiRow;
  const account = accounts.find((a) => a.id === actions.set_account);
  return {
    id: text(row.id),
    name: text(row.rule_name),
    match_keyword: conditionText((row.conditions ?? {}) as ApiRow),
    target_account: account ? `${account.code} · ${account.name}` : '',
    auto_approve: actions.set_processing_mode === 'auto',
    is_active: row.is_active === true,
  };
}

/** The list of webhooks does not give their deliveries. */
export function webhookFromApi(row: ApiRow): WebhookSubscription {
  return {
    id: text(row.id),
    url: text(row.url),
    events: Array.isArray(row.events) ? row.events.map(String) : [],
    is_active: row.is_active === true,
    last_status: null,
    last_delivery_at: null,
    deliveries: [],
  };
}

/** What keeps a period from closing: the API gives sentences, and the list of checks apart. */
export function closeStatusFromApi(row: ApiRow, period: { id: string; name: string; status: string }): PeriodCloseStatus {
  const sentences = (value: unknown, severity: CloseCheckItem['severity'], status: CloseCheckItem['status']): CloseCheckItem[] =>
    (Array.isArray(value) ? value : []).map((label, i) => ({ code: `${severity}-${i + 1}`, label: String(label), severity, status, detail: '' }));
  return {
    period_id: period.id,
    period_name: period.name,
    period_status: periodStatusFromApi(period.status),
    can_close: row.can_close === true,
    is_year_end: false,
    blockers: sentences(row.blocking_issues, 'blocking', 'failed'),
    warnings: sentences(row.warnings, 'warning', 'warning'),
    checks: list(row.checklist).map((check) => ({
      code: text(check.codigo),
      label: text(check.item),
      severity: check.is_complete === true ? 'pass' : (text(check.severity) as CloseCheckItem['severity']),
      status: check.is_complete === true ? 'passed' : check.severity === 'warning' ? 'warning' : 'failed',
      detail: text(check.details),
    })),
  };
}
