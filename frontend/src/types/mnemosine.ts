import type { Amount } from '@/utils/money';

export type RiskLevel = 'lectura' | 'escritura' | 'irreversible' | 'externo';

export type ValidationStatus = 'pendiente-de-validacion' | 'confirmado' | 'requiere-cambio';

export interface CliVariant {
  ruta: string;
  opcion?: string;
}

export interface DomainMeta {
  code: string;
  name: string;
  slug: string;
  summary: string;
  fichasCount: number;
  cliCount: number;
  restCount: number;
  capabilities: string[];
  guideId: string | null;
  inventoryId: string | null;
  catalogId: string | null;
}

export interface FichaIndexEntry {
  id: string;
  tarea: string;
  nota: string;
  dominio: string;
  dominioCode: string;
  capacidad: string;
  tipo: string;
  estado: string;
  disponibilidad: string;
  cli_principal: string[];
  cli_variantes: (string | CliVariant)[];
  rest: string[];
  excerpt: string;
  backlinkCount: number;
  linkCount: number;
}

export interface BacklinkRef {
  kind: 'ficha' | 'doc';
  id: string;
  title: string;
}

export interface FichaFull extends FichaIndexEntry {
  frontmatter: Record<string, string>;
  body: string;
  links: string[];
  backlinks: BacklinkRef[];
  relPath: string;
}

export interface KbDocIndexEntry {
  id: string;
  title: string;
  category:
    | 'inicio'
    | 'mapa'
    | 'guia'
    | 'inventario'
    | 'catalogo'
    | 'referencia'
    | 'validacion'
    | 'cobertura'
    | 'otros';
  dominioCode: string | null;
  relPath: string;
  excerpt: string;
  links: string[];
  backlinks: BacklinkRef[];
}

export interface KbDocFull extends KbDocIndexEntry {
  frontmatter: Record<string, string>;
  body: string;
}

export interface KbIndex {
  commit: string;
  repository: string;
  stats: {
    fichas: number;
    cliCommands: number;
    restOps: number;
    restPaths: number;
    domains: number;
    capabilities: number;
    docs: number;
    unimplementedRest: number;
    publicRest: number;
    policies?: number;
  };
  domains: DomainMeta[];
  fichas: FichaIndexEntry[];
  docs: KbDocIndexEntry[];
  noteLookup: Record<string, { kind: 'ficha' | 'doc'; id: string; title: string }>;
  operativas: { metodo?: string; ruta?: string; proposito?: string }[];
}

export interface OpenApiParam {
  name: string;
  in: string;
  required: boolean;
  description: string;
  type: string;
}

export interface OpenApiOperation {
  id: string;
  method: string;
  path: string;
  key: string;
  tag: string;
  dominioCode?: string;
  summary: string;
  risk: string;
  writes: string;
  agentAllowed: boolean;
  permissions?: string[];
  requiresDryRun?: boolean;
  requiresLiveGate?: boolean;
  requiresIdempotency?: boolean;
  unimplemented: boolean;
  unimplementedReason?: string;
  publicRoute: boolean;
  parameters: OpenApiParam[];
  requestBodyExample: unknown;
  responses: string[];
  linkedFichas: string[];
}

export interface CliCommandArg {
  name: string;
  type?: string;
  required?: boolean;
}

export interface CliCommandOption {
  name: string;
  flags: string;
  type?: string;
  required?: boolean;
}

export interface CliCommandEntry {
  path: string;
  aliases: string[];
  risk: string;
  agent: boolean;
  draft_only: boolean;
  arguments: CliCommandArg[];
  options: CliCommandOption[];
  description: string;
  linkedFichas: string[];
  dominioCode: string;
}

export interface PolicyCatalogEntry {
  key: string;
  category: string;
  question: string;
  impact: string;
  defaultValue: string;
  options: string[];
  scope: string;
}

// ─── Mnemosine Operational Domain Types (matching sedecim-com/Accounting REST API) ───

export interface PortfolioPeriod {
  id: string;
  name: string;
  status: 'open' | 'soft_closed' | 'hard_closed' | 'locked' | string;
  start_date: string;
  end_date: string;
}

export interface PortfolioEntity {
  entity_id: string;
  name: string;
  rfc?: string;
  jurisdiction: 'MX' | 'US';
  gaap: 'NIF' | 'US-GAAP' | 'IFRS';
  currency: 'MXN' | 'USD';
  is_active: boolean;
  current_period: PortfolioPeriod | null;
  ended_open_periods: number;
  pending_drafts: number;
  pending_questions: number;
}

export interface AccountItem {
  id: string;
  code: string;
  name: string;
  account_type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
  account_subtype?: string;
  fs_category?: string;
  normal_balance: 'debit' | 'credit';
  currency_code: string;
  is_header: boolean;
  allow_manual_entries: boolean;
  is_active: boolean;
  sat_code?: string;
  balance?: Amount;
}

export interface JournalEntryLine {
  account_code: string;
  account_name: string;
  debit: Amount;
  credit: Amount;
  memo?: string;
}

export interface JournalEntry {
  id: string;
  entry_number: string;
  entry_date: string;
  description: string;
  status: 'draft' | 'pending_approval' | 'posted' | 'reversed';
  source: 'manual' | 'cfdi' | 'bank' | 'payroll' | 'ai_draft' | 'closing';
  total_debit: Amount;
  total_credit: Amount;
  currency_code: string;
  lines: JournalEntryLine[];
}

export interface CloseCheckItem {
  code: string;
  label: string;
  severity: 'blocking' | 'warning' | 'pass';
  status: 'failed' | 'warning' | 'passed';
  detail: string;
  affected_count?: number;
  related_ficha?: string;
}

export interface PeriodCloseStatus {
  period_id: string;
  period_name: string;
  period_status: PortfolioPeriod['status'];
  can_close: boolean;
  is_year_end: boolean;
  blockers: CloseCheckItem[];
  warnings: CloseCheckItem[];
  checks: CloseCheckItem[];
}

export interface BankStatementLine {
  id: string;
  date: string;
  description: string;
  reference: string;
  amount: number;
  type: 'credit' | 'debit';
  match_status: 'matched' | 'suggested' | 'unmatched';
  matched_entry?: string;
  confidence?: number;
}

export interface CustomerParty {
  id: string;
  company_name: string;
  tax_id: string;
  /** What kind of identifier `tax_id` is. A list may leave it unsaid. */
  tax_id_type?: string | null;
  email?: string;
  currency_code: string;
  payment_terms: string;
  balance_due: Amount;
  is_active: boolean;
}

export interface VendorParty {
  id: string;
  company_name: string;
  tax_id: string;
  /** What kind of identifier `tax_id` is. A list may leave it unsaid. */
  tax_id_type?: string | null;
  email?: string;
  currency_code: string;
  payment_terms: string;
  tipo_tercero: string;
  tipo_operacion: string;
  balance_due: Amount;
  is_active: boolean;
}

export interface CustomerInvoice {
  id: string;
  invoice_number: string;
  customer_name: string;
  customer_rfc?: string;
  issue_date: string;
  due_date: string;
  subtotal: Amount;
  tax: Amount;
  total: Amount;
  balance_due: Amount;
  currency: string;
  status: 'draft' | 'posted' | 'partial' | 'paid' | 'cancelled';
  /** Blank when the list does not say it. */
  cfdi_status: '' | 'none' | 'pending' | 'stamped' | 'failed' | 'cancelled';
  cfdi_uuid?: string;
}

export interface VendorBill {
  id: string;
  bill_number: string;
  vendor_name: string;
  vendor_rfc?: string;
  issue_date: string;
  due_date: string;
  subtotal: Amount;
  tax: Amount;
  total: Amount;
  balance_due: Amount;
  currency: string;
  status: 'draft' | 'approved' | 'posted' | 'paid';
  cfdi_uuid?: string;
}

export interface CfdiConcepto {
  clave_prod_serv: string;
  cantidad: Amount;
  clave_unidad: string;
  unidad?: string;
  descripcion: string;
  valor_unitario: Amount;
  importe: Amount;
  iva_tasa?: number;
}

export interface CfdiPreRegistration {
  id: string;
  uuid: string;
  version_cfdi?: string;
  serie?: string;
  folio?: string;
  /** Blank: the installation does not state it. So is a blank method, or an amount that is NaN. */
  tipo_comprobante: 'I' | 'E' | 'P' | 'N' | '';
  emisor_rfc: string;
  emisor_nombre: string;
  emisor_regimen?: string;
  receptor_rfc?: string;
  receptor_nombre?: string;
  receptor_uso_cfdi?: string;
  lugar_expedicion?: string;
  fecha: string;
  subtotal?: Amount;
  descuento?: Amount;
  /** The total of the transferred taxes, as the document states it: IVA, and any other. NaN when it lists some and not their amount. */
  iva?: Amount;
  /** Of that total, what the document identifies as IVA. Only this may be credited as such. */
  iva_desglosado?: Amount;
  /** Its transfers are exempt, so there is no amount to state. */
  iva_exento?: boolean;
  /** NaN when it lists some and not their amount. */
  retenciones?: Amount;
  /** State and local taxes, of their own complement (`implocal`). */
  locales_trasladados?: Amount;
  locales_retenidos?: Amount;
  total: Amount;
  moneda: string;
  forma_pago?: string;
  metodo_pago: 'PUE' | 'PPD' | '';
  conceptos?: CfdiConcepto[];
  xml_raw?: string;
  sello_cfdi?: string;
  sello_sat?: string;
  no_certificado_emisor?: string;
  no_certificado_sat?: string;
  /** The provider that certified it, as its stamp names it. */
  rfc_prov_certif?: string;
  fecha_timbrado?: string;
  suggested_account: string;
  classification_reason: string;
  confidence: number;
  /** How far the installation is with the document: `ready`, `completed`… It says nothing of its approval. */
  status: string;
  requires_approval: boolean;
  /** `not_required`, `pending`, `approved` or `rejected`; blank when it is not stated. */
  approval_status: string;
}

export interface PayPeriodItem {
  id: string;
  pay_schedule_id?: string;
  period_start: string;
  period_end: string;
  pay_date?: string;
  status?: string;
}

export interface PayrollRun {
  id: string;
  period_label: string;
  jurisdiction: 'MX' | 'US';
  employees_count: number;
  gross_total: number;
  deductions_total: number;
  employer_contributions: number;
  net_total: number;
  currency: string;
  status: 'calculated' | 'approved' | 'posted';
}

export interface EmployeeRecord {
  id: string;
  employee_number: string;
  full_name: string;
  country_code: 'MX' | 'US';
  tax_id: string;
  nss_or_state: string;
  hire_date: string;
  salary_type: 'salary' | 'hourly';
  annual_salary: Amount;
  currency: 'MXN' | 'USD';
  status: 'active' | 'terminated';
}

export interface FixedAssetItem {
  id: string;
  asset_code: string;
  name: string;
  category: string;
  acquisition_date: string;
  cost: number;
  residual_value: number;
  useful_life_months: number;
  lisr_rate_pct: number;
  accumulated_dep_nif: number;
  accumulated_dep_fiscal: number;
  monthly_dep_nif: number;
  monthly_dep_fiscal: number;
  status: 'active' | 'retired';
}

export interface InventoryItem {
  id: string;
  sku: string;
  name: string;
  cost_formula: 'weighted_average' | 'fifo' | 'specific';
  quantity_on_hand: number;
  unit_cost: number;
  total_value: number;
  nrv_unit_value: number;
  gl_account: string;
}

export interface AiDraftItem {
  id: string;
  created_at: string;
  entry_date: string;
  description: string;
  source_ref: string;
  confidence: number;
  status: 'pending_review' | 'approved' | 'rejected';
  reasoning: string;
  will_post_on_approve: boolean;
  lines: JournalEntryLine[];
}

export interface AiQuestionItem {
  id: string;
  created_at: string;
  question: string;
  context_ref: string;
  suggested_options: string[];
  status: 'pending' | 'answered' | 'dismissed';
  answer?: string;
  is_precedent?: boolean;
}

export interface AiPrecedentItem {
  id: string;
  pattern: string;
  account_code: string;
  account_name: string;
  rationale: string;
  created_by: string;
  created_at: string;
}

export interface TrialBalanceRow {
  account_code: string;
  account_name: string;
  account_type: string;
  beginning_balance: number;
  debit_total: number;
  credit_total: number;
  ending_balance: number;
}

export interface XmlProcessingRule {
  id: string;
  name: string;
  match_rfc?: string;
  match_keyword?: string;
  target_account: string;
  auto_approve: boolean;
  is_active: boolean;
}

export interface XmlProcessingBatch {
  id: string;
  label: string;
  created_at: string;
  total_items: number;
  processed_items: number;
  status: 'queued' | 'running' | 'completed' | 'cancelled';
}

export interface AdminIntegrationItem {
  provider: string;
  category: 'PAC' | 'Banco' | 'SAT' | 'IA';
  mode: 'sandbox' | 'production' | 'disabled';
  status: 'healthy' | 'degraded' | 'unconfigured';
  priority: number;
  last_checked: string;
  note: string;
}

export interface WebhookSubscription {
  id: string;
  url: string;
  events: string[];
  is_active: boolean;
  last_status: number | null;
  last_delivery_at: string | null;
  deliveries: { id: string; event: string; status: number; timestamp: string; latency_ms: number }[];
}

export interface BlockchainAnchorItem {
  id: string;
  period_name: string;
  merkle_root: string;
  chain: 'internal-hashchain' | 'bitcoin-testnet' | 'bitcoin-mainnet';
  txid?: string;
  status: 'committed' | 'anchored' | 'pending';
  created_at: string;
  entries_count: number;
}

export interface OcrDocumentItem {
  id: string;
  filename: string;
  doc_kind: 'estado_cuenta_pdf' | 'factura_extranjera' | 'comprobante_gasto' | 'otro_documento';
  uploaded_at: string;
  uploaded_by: string;
  pages: number;
  ocr_confidence: number;
  extracted_date: string;
  extracted_vendor_or_bank: string;
  extracted_reference: string;
  extracted_amount: number;
  currency: string;
  matched_rule_name: string;
  suggested_account_code: string;
  suggested_account_name: string;
  extracted_lines_count: number;
  status: 'ocr_ready' | 'pending_approval' | 'approved' | 'rejected';
  reviewer_notes?: string;
}

export interface RuleChangeProposal {
  id: string;
  created_at: string;
  proposed_by: string;
  rule_name: string;
  match_pattern: string;
  target_account: string;
  iva_treatment: 'PUE' | 'PPD' | 'EXENTO';
  estimated_matches: number;
  status: 'pending_approval' | 'approved' | 'rejected';
  reviewer_notes?: string;
}

export interface AuditDecisionLog {
  id: string;
  timestamp: string;
  actor_profile: string;
  action: string;
  target_ref: string;
  outcome: 'approved' | 'rejected' | 'posted' | 'submitted';
  notes?: string;
}
