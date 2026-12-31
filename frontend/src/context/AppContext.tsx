import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Snackbar from '@mui/material/Snackbar';
import {
  DEMO_ACCOUNTS,
  DEMO_AI_DRAFTS,
  DEMO_AI_PRECEDENTS,
  DEMO_AI_QUESTIONS,
  DEMO_AUDIT_LOG,
  DEMO_BANK_LINES,
  DEMO_BILLS,
  DEMO_BLOCKCHAIN_ANCHORS,
  DEMO_CFDI_PRE,
  DEMO_CLOSE_STATUS,
  DEMO_CUSTOMERS,
  DEMO_EMPLOYEES,
  DEMO_ENTITIES,
  DEMO_FIXED_ASSETS,
  DEMO_INTEGRATIONS,
  DEMO_INVENTORY,
  DEMO_INVOICES,
  DEMO_JOURNAL_ENTRIES,
  DEMO_OCR_DOCUMENTS,
  DEMO_PAYROLL_RUNS,
  DEMO_RULE_PROPOSALS,
  DEMO_TRIAL_BALANCE,
  DEMO_VENDORS,
  DEMO_WEBHOOKS,
  DEMO_XML_BATCHES,
  DEMO_XML_RULES,
} from '@/data/demo-data';
import { getProfileById, type UserProfileId, type UserProfileSpec } from '@/config/profiles';
import { parseRealCfdiXml } from '@/utils/cfdi-pdf';
import {
  loadValidationOverrides,
  saveValidationOverride,
  type FichaValidationRecord,
} from '@/services/kb-service';
import {
  API_CONFIG_STORAGE_KEY,
  executeMnemosineRequest,
  generateIdempotencyKey,
  loadApiConfigFromStorage,
  logoutGatewaySession,
  personOf,
  SESSION_IS_CLOSING,
  sessionHostOf,
  sessionIsClosing,
  serializeApiConfigForStorage,
  READ_ONLY_CONSOLE,
  type ApiConfig,
  type ApiExecutionResult,
} from '@/services/mnemosine-api';
import {
  buildAutoMatchBankAccountPath,
  buildCommitPeriodPayload,
  buildCreateAccountPayload,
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
  isUuid,
} from '@/services/mnemosine-contracts';
import { type ListName, type ListReads, NOTHING_READ, listsOfRoute, nameOf, readOf, wasRead } from '@/utils/list-reads';
import { awaitsApproval, periodStatusFromApi } from '@/utils/states';
import { type Amount, centsText, demoNumber, isAmount, isPositive, minus, sumOf, toCents } from '@/utils/money';
import {
  type ApiRow,
  billFromApi,
  closeStatusFromApi,
  draftFromApi,
  employeeFromApi,
  entityFromApi,
  entryFromApi,
  invoiceFromApi,
  partyFromApi,
  payPeriodFromApi,
  preRegistrationFromApi,
  questionFromApi,
  ruleFromApi,
  webhookFromApi,
} from '@/services/live-rows';
import type {
  AccountItem,
  AdminIntegrationItem,
  AiDraftItem,
  AiPrecedentItem,
  AiQuestionItem,
  AuditDecisionLog,
  BankStatementLine,
  BlockchainAnchorItem,
  CfdiPreRegistration,
  CustomerInvoice,
  CustomerParty,
  EmployeeRecord,
  FixedAssetItem,
  InventoryItem,
  JournalEntry,
  OcrDocumentItem,
  PayPeriodItem,
  PayrollRun,
  PeriodCloseStatus,
  PortfolioEntity,
  RuleChangeProposal,
  TrialBalanceRow,
  VendorBill,
  VendorParty,
  WebhookSubscription,
  XmlProcessingBatch,
  XmlProcessingRule,
} from '@/types/mnemosine';

/** What stands for a number nobody read: a zero would say that there is nothing. */
export const NOT_READ = '—';

/** The most rows these routes give, newest first, without saying how many there are. */
const DRAFTS_LIMIT = 100;
const PAY_PERIODS_LIMIT = 100;

interface ToastState {
  /** Each notice counts its own time on screen. */
  number: number;
  open: boolean;
  message: string;
  severity: 'success' | 'info' | 'warning' | 'error';
}

/**
 * A request, by its two lives (MNE-001-1440). That of its session: what the answer says of the access holds for as long
 * as no other session has begun, whatever is on screen by then. And that of its rows: they are shown only in the
 * reading they were asked for.
 */
export interface Asked {
  config: ApiConfig;
  /** How many sessions had ended here. */
  session: number;
  reading: number;
}

interface AppContextValue {
  apiConfig: ApiConfig;
  updateApiConfig: (patch: Partial<ApiConfig>) => void;
  /** Changes when what is on screen stops being of the entity, the server, the person or the mode it was read for. */
  reading: number;
  /**
   * How many syncs have begun. After one the console holds only what that sync reads, so an answer that was asked
   * apart before it, shown or on its way, is no longer shown (MNE-001-1440).
   */
  syncs: number;
  signOut: () => Promise<ApiExecutionResult>;
  /** A request that begins now. Each one that may be answered about the access keeps its own, and gives it to `accessAfter`. */
  asking: () => Asked;
  /**
   * What an answer says of the access: a session that ended, or a refused route that goes with a list that was read
   * (`permissions` are those the route needs), takes what was read with it off the screen, also when the entity
   * changed since it was asked. Gives the reading that answer may be shown in, or none if it came late.
   */
  accessAfter: (asked: Asked, path: string, status: number, permissions?: readonly string[]) => number | null;
  liveSyncing: boolean;
  listReads: ListReads;
  /** The number, if it can be said: with real data, only when each of its lists was read whole (MNE-001-1440). */
  counted: (n: number, ...lists: ListName[]) => number | typeof NOT_READ;
  syncFromLiveApi: () => Promise<void>;
  entities: PortfolioEntity[];
  activeEntity: PortfolioEntity;
  setActiveEntityId: (id: string) => void;
  // Operational state (interactive in demo mode + wired to /v1 REST when live)
  accounts: AccountItem[];
  addAccount: (acc: Omit<AccountItem, 'id'>) => Promise<void>;
  updateAccount: (id: string, patch: Partial<AccountItem>) => Promise<void>;
  archiveAccount: (id: string) => Promise<void>;
  journalEntries: JournalEntry[];
  addJournalEntry: (entry: Omit<JournalEntry, 'id' | 'entry_number'>) => Promise<void>;
  postJournalEntry: (id: string) => Promise<void>;
  reverseJournalEntry: (id: string) => Promise<void>;
  voidJournalEntry: (id: string) => Promise<void>;
  trialBalance: TrialBalanceRow[];
  closeStatus: PeriodCloseStatus;
  resolveBlockerDemo: (code: string) => void;
  runPeriodClose: (mode: 'soft' | 'hard') => Promise<void>;
  bankAccounts: AccountItem[];
  bankLines: BankStatementLine[];
  matchBankLine: (id: string, entryRef: string) => void;
  autoMatchBankLines: (bankAccountId?: string) => Promise<void>;
  importBankLines: (lines: Omit<BankStatementLine, 'id'>[]) => void;
  customers: CustomerParty[];
  addCustomer: (c: Omit<CustomerParty, 'id'>) => Promise<void>;
  vendors: VendorParty[];
  addVendor: (v: Omit<VendorParty, 'id'>) => Promise<void>;
  invoices: CustomerInvoice[];
  addInvoice: (inv: Omit<CustomerInvoice, 'id' | 'invoice_number'>) => Promise<void>;
  stampInvoiceCfdi: (id: string) => Promise<void>;
  postInvoice: (id: string) => Promise<void>;
  recordInvoicePayment: (id: string, amount: Amount) => Promise<void>;
  voidInvoice: (id: string) => Promise<void>;
  bills: VendorBill[];
  addBill: (bill: Omit<VendorBill, 'id' | 'bill_number'>) => Promise<void>;
  approveBill: (id: string) => Promise<void>;
  recordBillPayment: (id: string, amount: Amount) => Promise<void>;
  cfdiPreRegs: CfdiPreRegistration[];
  uploadCfdiXml: (xmlText: string) => Promise<void>;
  resolveCfdiPreReg: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  processCfdiPreReg: (id: string) => Promise<void>;
  /** Of those documents, the ones that await approval: the ones the button counts. */
  bulkApproveCfdiPreRegs: (documents: readonly CfdiPreRegistration[]) => Promise<void>;
  xmlRules: XmlProcessingRule[];
  addXmlRule: (rule: Omit<XmlProcessingRule, 'id'>) => Promise<void>;
  deleteXmlRule: (id: string) => Promise<void>;
  xmlBatches: XmlProcessingBatch[];
  executeXmlBatch: (id: string) => Promise<void>;
  payrollRuns: PayrollRun[];
  payPeriods: PayPeriodItem[];
  employees: EmployeeRecord[];
  advancePayrollRun: (id: string) => Promise<void>;
  markPayrollPaid: (id: string) => Promise<void>;
  createPayrollRun: (periodLabel: string, jurisdiction: 'MX' | 'US', payPeriodId?: string) => Promise<void>;
  addEmployee: (emp: Omit<EmployeeRecord, 'id'>) => Promise<void>;
  terminateEmployee: (id: string) => Promise<void>;
  generatePayrollFiling: (filingType: string) => Promise<void>;
  fixedAssets: FixedAssetItem[];
  addFixedAsset: (asset: Omit<FixedAssetItem, 'id'>) => void;
  runMonthlyDepreciation: () => Promise<void>;
  inventoryItems: InventoryItem[];
  aiDrafts: AiDraftItem[];
  resolveAiDraft: (id: string, decision: 'approved' | 'rejected', reason?: string) => Promise<void>;
  aiQuestions: AiQuestionItem[];
  aiPrecedents: AiPrecedentItem[];
  answerAiQuestion: (id: string, answer: string, isPrecedent: boolean) => Promise<void>;
  dismissAiQuestion: (id: string) => Promise<void>;
  // Domain 09: Admin, Integrations, Webhooks & Blockchain
  integrations: AdminIntegrationItem[];
  testIntegration: (provider: string) => Promise<void>;
  webhooks: WebhookSubscription[];
  addWebhook: (url: string, events: string[]) => Promise<void>;
  deleteWebhook: (id: string) => Promise<void>;
  testWebhook: (id: string) => Promise<void>;
  retryWebhookDelivery: (webhookId: string, deliveryId: string) => Promise<void>;
  anchors: BlockchainAnchorItem[];
  commitPeriodBlockchain: () => Promise<void>;
  anchorBitcoinNow: () => Promise<void>;
  // Multi-profile SoD workflow (Perfiles 1-6 + Vista Completa)
  activeProfileId: UserProfileId;
  activeProfile: UserProfileSpec;
  setActiveProfileId: (id: UserProfileId) => void;
  ocrDocuments: OcrDocumentItem[];
  uploadOcrDocument: (doc: Omit<OcrDocumentItem, 'id' | 'uploaded_at' | 'uploaded_by'>) => void;
  submitOcrForApproval: (id: string) => void;
  reviewOcrDocument: (id: string, decision: 'approved' | 'rejected', notes?: string) => void;
  ruleProposals: RuleChangeProposal[];
  proposeAutoRule: (prop: Omit<RuleChangeProposal, 'id' | 'created_at' | 'proposed_by' | 'status'>) => void;
  reviewRuleProposal: (id: string, decision: 'approved' | 'rejected', notes?: string) => void;
  auditLog: AuditDecisionLog[];
  // KB validations
  validations: Record<string, FichaValidationRecord>;
  setFichaValidation: (fichaId: string, record: FichaValidationRecord) => void;
  // Command palette & notifications
  commandPaletteOpen: boolean;
  setCommandPaletteOpen: (open: boolean) => void;
  notify: (message: string, severity?: ToastState['severity']) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export const useApp = () => {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp debe usarse dentro de AppProvider');
  return ctx;
};

const EMPTY_LIVE_ENTITY: PortfolioEntity = {
  // With no entity read, its jurisdiction, its framework and its currency are not known either: blank, as the API leaves them.
  ...entityFromApi({}),
  entity_id: '',
  name: 'Sin entidad sincronizada (API en Vivo)',
  is_active: true,
  current_period: null,
  ended_open_periods: 0,
  pending_drafts: 0,
  pending_questions: 0,
};

const EMPTY_LIVE_CLOSE_STATUS: PeriodCloseStatus = {
  period_id: '',
  period_name: 'Sin periodo fiscal sincronizado',
  period_status: '',
  can_close: false,
  is_year_end: false,
  blockers: [],
  warnings: [],
  checks: [],
};

/** What stands for the name of a period that neither the portfolio nor the list of periods gives. */
const PERIOD_NOT_NAMED = '(nombre no leído)';

/** The server and the person a request goes to. A renewed token of the same person is the same connection. */
const connectionOf = (config: ApiConfig): string =>
  JSON.stringify([config.baseUrl, personOf(config.token), config.useGatewayCookie]);

/** The session a request carries: the cookie of its host, on any port, or the token of a person at a server. */
const sessionOf = (config: ApiConfig): string => (config.useGatewayCookie ? `cookie ${sessionHostOf(config.baseUrl)}` : connectionOf(config));

/** The lists that are of the firm: they are asked without an entity, and stay when another one is chosen. */
const OF_THE_FIRM: readonly ListName[] = ['entities', 'webhooks', 'integrations'];

/** Written and erased when a session is closed: the browser tells its other tabs, which share the cookie. */
const SIGNED_OUT_KEY = 'console_signed_out_v1';

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [apiConfig, setApiConfig] = useState<ApiConfig>(() => {
    const isRemoteHost =
      typeof window !== 'undefined' &&
      !['localhost', '127.0.0.1'].includes(window.location.hostname);
    const defaults: ApiConfig = {
      mode: 'demo',
      baseUrl: isRemoteHost ? '' : 'http://localhost:3000',
      token: '',
      entityId: DEMO_ENTITIES[0].entity_id,
      language: 'es-MX',
      useGatewayCookie: true,
    };
    return loadApiConfigFromStorage(typeof window !== 'undefined' ? window.localStorage : undefined, defaults);
  });

  /**
   * Counts the changes of whose real data is on screen: the entity, the server, the person, the mode or the
   * end of the session. An answer asked under another count is of something no longer there (MNE-001-1440).
   */
  const readingRef = useRef(0);
  const [reading, setReading] = useState(0);
  const [toast, setToast] = useState<ToastState>({ number: 0, open: false, message: '', severity: 'info' });
  /** Of those changes, the ones after which the rows a sync asked for are of something else. The others only take a list off the screen. */
  const targetRef = useRef(0);
  const newReading = useCallback((ofSomethingElse = true): void => {
    if (ofSomethingElse) targetRef.current++;
    setReading(++readingRef.current);
    // The last notice may name a document, an entity or a file of what is no longer on screen.
    setToast((t) => ({ ...t, open: false, message: '' }));
  }, []);
  /** Counts the sessions that ended here: signing in again gives the same configuration, and it is another session. */
  const sessionsRef = useRef(0);
  /** The configuration in force now, which a request reads instead of the one of the last render. */
  const configRef = useRef(apiConfig);
  const asking = useCallback((): Asked => ({ config: configRef.current, session: sessionsRef.current, reading: readingRef.current }), []);
  const lastSync = useRef(0);
  /** What the running sync, or the last one, was answered of each list. A later refusal of the list takes it back. */
  const answersRef = useRef(new Map<ListName, ApiExecutionResult>());
  const [syncs, setSyncs] = useState(0);
  const isInitialLive = apiConfig.mode === 'live';
  const [liveSyncing, setLiveSyncing] = useState(false);
  const [listReads, setListReads] = useState<ListReads>({});
  /** The reads of what is on screen now, which a sync compares with its own. */
  const readsRef = useRef<ListReads>({});
  const putReads = useCallback((reads: ListReads) => {
    readsRef.current = reads;
    setListReads(reads);
  }, []);
  const counted = useCallback(
    (n: number, ...lists: ListName[]) => (apiConfig.mode !== 'live' || lists.every((list) => listReads[list] === 'whole') ? n : NOT_READ),
    [apiConfig.mode, listReads],
  );
  const [entities, setEntities] = useState<PortfolioEntity[]>(() => (isInitialLive ? [] : DEMO_ENTITIES));
  const [accounts, setAccounts] = useState<AccountItem[]>(() => (isInitialLive ? [] : DEMO_ACCOUNTS));
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>(() => (isInitialLive ? [] : DEMO_JOURNAL_ENTRIES));
  const [extraPostedEntries, setExtraPostedEntries] = useState<JournalEntry[]>([]);
  /** The diagnosis of the close as it was read, without what the portfolio says of its period: see `closeStatus`. */
  const [diagnosis, setDiagnosis] = useState<PeriodCloseStatus>(() =>
    isInitialLive ? EMPTY_LIVE_CLOSE_STATUS : DEMO_CLOSE_STATUS,
  );
  const [bankLines, setBankLines] = useState<BankStatementLine[]>(() => (isInitialLive ? [] : DEMO_BANK_LINES));
  const [customers, setCustomers] = useState<CustomerParty[]>(() => (isInitialLive ? [] : DEMO_CUSTOMERS));
  const [vendors, setVendors] = useState<VendorParty[]>(() => (isInitialLive ? [] : DEMO_VENDORS));
  const [invoices, setInvoices] = useState<CustomerInvoice[]>(() => (isInitialLive ? [] : DEMO_INVOICES));
  const [bills, setBills] = useState<VendorBill[]>(() => (isInitialLive ? [] : DEMO_BILLS));
  const [cfdiPreRegs, setCfdiPreRegs] = useState<CfdiPreRegistration[]>(() => (isInitialLive ? [] : DEMO_CFDI_PRE));
  const [xmlRules, setXmlRules] = useState<XmlProcessingRule[]>(() => (isInitialLive ? [] : DEMO_XML_RULES));
  const [xmlBatches, setXmlBatches] = useState<XmlProcessingBatch[]>(() => (isInitialLive ? [] : DEMO_XML_BATCHES));
  const [payrollRuns, setPayrollRuns] = useState<PayrollRun[]>(() => (isInitialLive ? [] : DEMO_PAYROLL_RUNS));
  const [payPeriods, setPayPeriods] = useState<PayPeriodItem[]>([]);
  const [employees, setEmployees] = useState<EmployeeRecord[]>(() => (isInitialLive ? [] : DEMO_EMPLOYEES));
  const [fixedAssets, setFixedAssets] = useState<FixedAssetItem[]>(() => (isInitialLive ? [] : DEMO_FIXED_ASSETS));
  const [inventoryItems, setInventoryItems] = useState<InventoryItem[]>(() => (isInitialLive ? [] : DEMO_INVENTORY));
  const [aiDrafts, setAiDrafts] = useState<AiDraftItem[]>(() => (isInitialLive ? [] : DEMO_AI_DRAFTS));
  const [aiQuestions, setAiQuestions] = useState<AiQuestionItem[]>(() => (isInitialLive ? [] : DEMO_AI_QUESTIONS));
  const [aiPrecedents, setAiPrecedents] = useState<AiPrecedentItem[]>(() => (isInitialLive ? [] : DEMO_AI_PRECEDENTS));
  const [integrations, setIntegrations] = useState<AdminIntegrationItem[]>(() => (isInitialLive ? [] : DEMO_INTEGRATIONS));
  const [webhooks, setWebhooks] = useState<WebhookSubscription[]>(() => (isInitialLive ? [] : DEMO_WEBHOOKS));
  const [anchors, setAnchors] = useState<BlockchainAnchorItem[]>(() => (isInitialLive ? [] : DEMO_BLOCKCHAIN_ANCHORS));
  const [activeProfileId, setActiveProfileIdState] = useState<UserProfileId>(() => {
    try {
      const saved = localStorage.getItem('mnemosine_user_profile_v1') as UserProfileId | null;
      return saved || 'completo';
    } catch {
      return 'completo';
    }
  });
  const [ocrDocuments, setOcrDocuments] = useState<OcrDocumentItem[]>(() => (isInitialLive ? [] : DEMO_OCR_DOCUMENTS));
  const [ruleProposals, setRuleProposals] = useState<RuleChangeProposal[]>(() =>
    isInitialLive ? [] : DEMO_RULE_PROPOSALS,
  );
  const [auditLog, setAuditLog] = useState<AuditDecisionLog[]>(() => (isInitialLive ? [] : DEMO_AUDIT_LOG));
  const [validations, setValidations] = useState<Record<string, FichaValidationRecord>>(() => loadValidationOverrides());
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  const notify = useCallback((message: string, severity: ToastState['severity'] = 'success') => {
    setToast((t) => ({ open: true, message, severity, number: t.number + 1 }));
  }, []);

  /**
   * What never leaves this browser (assets, depreciation, OCR, rules, bank lines, a blocker marked as
   * solved) is a simulation: beside real data it would read as done, so it only runs in the demo (MNE-001-1440).
   *
   * The mode is the one in force now, not the one of the page that began it: a file that finishes loading
   * after the change ends nowhere, and neither does one begun in a demo that was left and entered again.
   */
  const onlyInDemo = useCallback((): boolean => {
    if (configRef.current.mode === 'live') {
      notify(READ_ONLY_CONSOLE, 'error');
      return false;
    }
    if (reading !== readingRef.current) {
      notify('Cambiaste de modo antes de que terminara: no se hizo nada.', 'info');
      return false;
    }
    return true;
  }, [notify, reading]);

  /** What was read for one entity: with another one on screen, or none, it is not shown (MNE-001-1440). */
  const clearEntityRows = useCallback(() => {
    const { entities, webhooks, integrations } = readsRef.current;
    putReads({ entities, webhooks, integrations });
    setAccounts([]);
    setJournalEntries([]);
    setExtraPostedEntries([]);
    setDiagnosis(EMPTY_LIVE_CLOSE_STATUS);
    setBankLines([]);
    setCustomers([]);
    setVendors([]);
    setInvoices([]);
    setBills([]);
    setCfdiPreRegs([]);
    setXmlRules([]);
    setXmlBatches([]);
    setPayrollRuns([]);
    setPayPeriods([]);
    setEmployees([]);
    setFixedAssets([]);
    setInventoryItems([]);
    setAiDrafts([]);
    setAiQuestions([]);
    setAiPrecedents([]);
    setAnchors([]);
    setOcrDocuments([]);
    setRuleProposals([]);
    setAuditLog([]);
  }, [putReads]);

  const resetToLiveEmptyState = useCallback(() => {
    setEntities([]);
    setIntegrations([]);
    setWebhooks([]);
    clearEntityRows();
    putReads({});
  }, [clearEntityRows, putReads]);

  const restoreDemoState = useCallback(() => {
    putReads({});
    setEntities(DEMO_ENTITIES);
    setAccounts(DEMO_ACCOUNTS);
    setJournalEntries(DEMO_JOURNAL_ENTRIES);
    setExtraPostedEntries([]);
    setDiagnosis(DEMO_CLOSE_STATUS);
    setBankLines(DEMO_BANK_LINES);
    setCustomers(DEMO_CUSTOMERS);
    setVendors(DEMO_VENDORS);
    setInvoices(DEMO_INVOICES);
    setBills(DEMO_BILLS);
    setCfdiPreRegs(DEMO_CFDI_PRE);
    setXmlRules(DEMO_XML_RULES);
    setXmlBatches(DEMO_XML_BATCHES);
    setPayrollRuns(DEMO_PAYROLL_RUNS);
    setPayPeriods([]);
    setEmployees(DEMO_EMPLOYEES);
    setFixedAssets(DEMO_FIXED_ASSETS);
    setInventoryItems(DEMO_INVENTORY);
    setAiDrafts(DEMO_AI_DRAFTS);
    setAiQuestions(DEMO_AI_QUESTIONS);
    setAiPrecedents(DEMO_AI_PRECEDENTS);
    setIntegrations(DEMO_INTEGRATIONS);
    setWebhooks(DEMO_WEBHOOKS);
    setAnchors(DEMO_BLOCKCHAIN_ANCHORS);
    setOcrDocuments(DEMO_OCR_DOCUMENTS);
    setRuleProposals(DEMO_RULE_PROPOSALS);
    setAuditLog(DEMO_AUDIT_LOG);
  }, [putReads]);

  const keepConfig = useCallback((next: ApiConfig) => {
    configRef.current = next;
    setApiConfig(next);
    try {
      // SECURITY: Never persist bearer token to localStorage.
      localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify(serializeApiConfigForStorage(next)));
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const updateApiConfig = useCallback(
    (patch: Partial<ApiConfig>) => {
      const prev = configRef.current;
      const next: ApiConfig = { ...prev, ...patch };
      if (patch.mode === 'live' && prev.mode !== 'live') {
        if (!isUuid(next.entityId)) {
          next.entityId = '';
        }
        resetToLiveEmptyState();
      } else if (patch.mode === 'demo' && prev.mode !== 'demo') {
        if (!DEMO_ENTITIES.some((e) => e.entity_id === next.entityId)) {
          next.entityId = DEMO_ENTITIES[0].entity_id;
        }
        restoreDemoState();
      } else if (next.mode === 'live' && connectionOf(prev) !== connectionOf(next)) {
        // Another server or another person: nothing on screen is theirs, the entities included.
        resetToLiveEmptyState();
        // Nor is the entity they had chosen. With no session before, it is the one this browser remembered.
        if (patch.entityId === undefined && (prev.useGatewayCookie || prev.token.trim())) next.entityId = '';
      } else if (next.mode === 'live' && prev.entityId !== next.entityId) {
        clearEntityRows();
      }
      const live = prev.mode === 'live' || next.mode === 'live';
      if (live && (prev.mode !== next.mode || prev.entityId !== next.entityId || connectionOf(prev) !== connectionOf(next))) newReading();
      keepConfig(next);
    },
    [clearEntityRows, keepConfig, newReading, resetToLiveEmptyState, restoreDemoState],
  );

  /**
   * A session ends, whoever says it: the person here or in another tab, the browser, or the API with a 401. Neither
   * what was read nor the entity that was chosen waits for the next one, on screen or in this browser.
   */
  const leave = useCallback((reads: ListReads = {}) => {
    sessionsRef.current++;
    if (configRef.current.mode !== 'live') return;
    resetToLiveEmptyState();
    putReads(reads);
    newReading();
    keepConfig({ ...configRef.current, entityId: '' });
  }, [keepConfig, newReading, putReads, resetToLiveEmptyState]);

  /**
   * Closes the session of the gateway. Nothing read with it stays on screen, the entities included, nor
   * enters later: what was on its way belongs to another reading, and until the server answers nothing is
   * asked with it (`sessionIsClosing`). So the answer of the server clears nothing: by then the screen may
   * show another server. That holds too when the server cannot be told, since whoever asked is leaving.
   */
  const signOut = useCallback((): Promise<ApiExecutionResult> => {
    const { baseUrl } = configRef.current;
    const tellOtherTabs = () => {
      try {
        localStorage.setItem(SIGNED_OUT_KEY, JSON.stringify([sessionHostOf(baseUrl), Date.now()]));
        localStorage.removeItem(SIGNED_OUT_KEY);
      } catch {
        // ignore storage quota errors
      }
    };
    const closed = logoutGatewaySession(baseUrl).finally(tellOtherTabs);
    tellOtherTabs();
    leave();
    return closed;
  }, [leave]);

  /** The other two ways a session of the gateway ends for this page without a request of its own. */
  useEffect(() => {
    const withCookie = () => configRef.current.useGatewayCookie;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== SIGNED_OUT_KEY || !event.newValue || !withCookie()) return;
      if ((JSON.parse(event.newValue) as unknown[])[0] !== sessionHostOf(configRef.current.baseUrl)) return;
      leave();
      if (configRef.current.mode === 'live') notify('La sesión se cerró en otra pestaña.', 'info');
    };
    // «Back» after signing in again brings this page as it was, and somebody else may hold the cookie now.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && withCookie()) leave();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [leave, notify]);

  /**
   * The API answered 401 to what was asked with that session: it is no longer valid, so nothing read with it
   * stays, whatever the other requests answered. Unless it was renewed since for the same person.
   */
  const sessionEnded = useCallback(
    (asked: Asked) => {
      if (configRef.current.token !== asked.config.token) {
        if (asked.reading === readingRef.current) notify('La sesión se renovó mientras se consultaba. Sincroniza otra vez.', 'info');
        return;
      }
      leave(NOTHING_READ);
      notify('La sesión terminó o ya no es válida, y lo que se había leído con ella se retiró. Inicia sesión y sincroniza otra vez.', 'error');
    },
    [leave, notify],
  );

  /**
   * The API refused a route. What goes is what was read under it: of the entity it was asked for, everything, since a
   * row may name another list. With another entity on screen, only the lists of the firm, which stay from one entity to
   * the next: the rows of this one were read apart, and the refusal says nothing of them.
   */
  const listsRefused = useCallback(
    (asked: Asked, path: string, permissions?: readonly string[]) => {
      const sameEntity = asked.config.entityId === configRef.current.entityId;
      const refused = listsOfRoute(path, permissions).filter((list) => sameEntity || OF_THE_FIRM.includes(list));
      for (const list of refused) {
        const answer = answersRef.current.get(list);
        if (answer) answer.ok = false;
      }
      const lost = refused.filter((list) => wasRead(readsRef.current[list]));
      if (lost.length === 0) return;
      const names = lost.map(nameOf).join(', ');
      if (sameEntity) resetToLiveEmptyState();
      else {
        putReads({ ...readsRef.current, ...Object.fromEntries(lost.map((list) => [list, 'failed'])) });
        if (lost.includes('entities')) setEntities([]);
        if (lost.includes('webhooks')) setWebhooks([]);
        if (lost.includes('integrations')) setIntegrations([]);
      }
      newReading(false);
      notify(
        sameEntity
          ? `La API ya no te permite leer: ${names}. Se retiró lo leído; sincroniza para ver lo que sí puedes consultar.`
          : `La API ya no te permite leer: ${names}. Se retiró de la pantalla.`,
        'warning',
      );
    },
    [newReading, notify, putReads, resetToLiveEmptyState],
  );

  const accessAfter = useCallback(
    (asked: Asked, path: string, status: number, permissions?: readonly string[]): number | null => {
      const now = configRef.current;
      const shown = asked.reading === readingRef.current;
      const sameSession = asked.session === sessionsRef.current && sessionOf(asked.config) === sessionOf(now);
      if (sameSession && asked.config.mode === 'live' && now.mode === 'live' && path.startsWith('/v1/')) {
        if (status === 401) sessionEnded(asked);
        else if (status === 403) listsRefused(asked, path, permissions);
      }
      return shown ? readingRef.current : null;
    },
    [listsRefused, sessionEnded],
  );

  const setActiveEntityId = useCallback(
    (id: string) => {
      const { mode, entityId } = configRef.current;
      updateApiConfig({ entityId: id });
      if (mode === 'live' && entityId !== id) notify('Cambiaste de entidad. Sincroniza para ver sus datos.', 'info');
    },
    [notify, updateApiConfig],
  );

  // With real data an id that is not in the list is no entity known here: its rows never get the name and RFC of the first one.
  const activeEntity = useMemo(
    () =>
      entities.find((e) => e.entity_id === apiConfig.entityId) ??
      (apiConfig.mode === 'live' ? undefined : entities[0]) ??
      EMPTY_LIVE_ENTITY,
    [entities, apiConfig.entityId, apiConfig.mode],
  );

  /**
   * The state of the close, with what the portfolio says of its period. That is read from the portfolio each time and
   * kept nowhere else, so it goes with it when the API refuses it, before or after the diagnosis (MNE-001-1440).
   */
  const closeStatus = useMemo<PeriodCloseStatus>(() => {
    const period = apiConfig.mode === 'live' ? activeEntity.current_period : null;
    return period?.id && period.id === diagnosis.period_id
      ? { ...diagnosis, period_name: period.name || diagnosis.period_name, period_status: period.status || diagnosis.period_status }
      : diagnosis;
  }, [activeEntity, apiConfig.mode, diagnosis]);

  const bankAccounts = useMemo(
    () =>
      accounts.filter(
        (a) =>
          a.account_type === 'asset' &&
          !a.is_header &&
          (a.account_subtype === 'bank' ||
            a.account_subtype === 'cash' ||
            a.code.startsWith('1020') ||
            /banco|bank/i.test(a.name)),
      ),
    [accounts],
  );

  // Dynamically reflect newly posted entries / approved AI drafts into the Trial Balance (demo only)
  const trialBalance = useMemo<TrialBalanceRow[]>(() => {
    if (apiConfig.mode === 'live') {
      return [];
    }
    const map = new Map<string, TrialBalanceRow>();
    for (const row of DEMO_TRIAL_BALANCE) {
      map.set(row.account_code, { ...row });
    }
    for (const je of extraPostedEntries) {
      for (const line of je.lines) {
        const existing = map.get(line.account_code);
        if (existing) {
          existing.debit_total += demoNumber(line.debit);
          existing.credit_total += demoNumber(line.credit);
          existing.ending_balance = existing.beginning_balance + existing.debit_total - existing.credit_total;
        } else {
          const acc = accounts.find((a) => a.code === line.account_code);
          map.set(line.account_code, {
            account_code: line.account_code,
            account_name: line.account_name,
            account_type: acc?.account_type ?? 'expense',
            beginning_balance: 0,
            debit_total: demoNumber(line.debit),
            credit_total: demoNumber(line.credit),
            ending_balance: demoNumber(minus(line.debit, line.credit)),
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.account_code.localeCompare(b.account_code));
  }, [apiConfig.mode, extraPostedEntries, accounts]);

  /**
   * Reads everything again. After it the screen holds only what this sync read: a list that was refused, or that
   * could not be read because the network or the server failed, is empty and named as not read. A failure is no
   * withdrawal of access, but the console is not told whose session the cookie is, so it cannot vouch for rows
   * of an earlier reading. When a list that was on screen is lost, or the entity is no longer one of this
   * person's, the pages start over: no viewer, form or answer keeps a copy of it (MNE-001-1440).
   *
   * Its rows enter only while they are those of the last sync, for the entity and the session on screen. What its
   * answers say of the access is heard also after that (`accessAfter`).
   */
  const syncFromLiveApi = useCallback(async () => {
    const asked = asking();
    if (asked.config.mode !== 'live') {
      notify('Estás en Modo Demo Sandbox. Activa "API en Vivo" en Conexión y Ajustes para sincronizar con tu servidor.', 'info');
      return;
    }
    if (sessionIsClosing(asked.config)) {
      notify(SESSION_IS_CLOSING, 'info');
      return;
    }
    const sync = ++lastSync.current;
    setSyncs(sync);
    answersRef.current = new Map();
    setLiveSyncing(true);
    try {
      let target = targetRef.current;
      let refused = false;
      const outdated = () => refused || sync !== lastSync.current || target !== targetRef.current;
      const rowsOf = (res: ApiExecutionResult): ApiRow[] => {
        const data = (res.data as { data?: unknown } | null)?.data;
        return res.ok && Array.isArray(data) ? (data as ApiRow[]) : [];
      };

      /** One read. What its answer says of the access is applied at once, without waiting for the others, and also when it comes late. */
      const ask = async (as: Asked, path: string, query?: Record<string, string>, ofTheEntity = true) => {
        const res = await executeMnemosineRequest(as.config, 'GET', path, undefined, query, { includeEntityHeader: ofTheEntity });
        accessAfter(as, path, res.status);
        // With no session there is nothing to go on with, also when a renewed one keeps what was read.
        if (res.status === 401) refused = true;
        if (!outdated()) for (const list of listsOfRoute(path)) answersRef.current.set(list, res);
        return res;
      };

      const portRes = await ask(asked, '/v1/portfolio', undefined, false);
      if (outdated()) return;
      const entitiesRead = readOf(portRes, 'whole');
      const liveEntities = rowsOf(portRes).map(entityFromApi);
      const stillTheirs = liveEntities.some((e) => e.entity_id === asked.config.entityId);
      if (Object.values(readsRef.current).some(wasRead) && (wasRead(entitiesRead) ? !stillTheirs : wasRead(readsRef.current.entities))) {
        resetToLiveEmptyState();
        newReading(false);
      }
      // Its read is recorded as it is shown, before the rest: a refusal takes back only what is recorded, and with
      // another entity on screen this sync says no more.
      putReads({ ...readsRef.current, entities: entitiesRead });
      setEntities(liveEntities);
      if (liveEntities.length > 0 && !stillTheirs) {
        updateApiConfig({ entityId: liveEntities[0].entity_id });
        target = targetRef.current;
      }
      // The one in force: with the entity just chosen, and the token if it was renewed meanwhile.
      const effective = asking();
      const effectiveConfig = effective.config;

      const [
        accRes,
        jeRes,
        periodsRes,
        custRes,
        vendRes,
        invRes,
        billRes,
        preRes,
        rulesRes,
        empRes,
        payPeriodsRes,
        draftsRes,
        qRes,
        whRes,
        intRes,
      ] = await Promise.all([
        ask(effective, '/v1/accounts', { per_page: '100' }),
        ask(effective, '/v1/journal-entries', { per_page: '50' }),
        ask(effective, '/v1/fiscal-periods'),
        ask(effective, '/v1/customers', { per_page: '100' }),
        ask(effective, '/v1/vendors', { per_page: '100' }),
        ask(effective, '/v1/invoices', { per_page: '100' }),
        ask(effective, '/v1/bills', { per_page: '100' }),
        ask(effective, '/v1/xml/pre-registrations'),
        ask(effective, '/v1/xml/processing-rules'),
        ask(effective, '/v1/payroll/employees'),
        ask(effective, '/v1/payroll/pay-periods'),
        ask(effective, '/v1/ai/drafts'),
        ask(effective, '/v1/ai/questions'),
        ask(effective, '/v1/webhooks', undefined, false),
        ask(effective, '/v1/admin/integrations', undefined, false),
      ]);
      if (outdated()) return;
      /** What was read goes on screen, less what was refused since. */
      const show = () => {
        const reads: ListReads = {
          entities: readOf(portRes, 'whole'),
          accounts: readOf(accRes, 'paged'),
          entries: readOf(jeRes, 'paged'),
          customers: readOf(custRes, 'paged'),
          vendors: readOf(vendRes, 'paged'),
          invoices: readOf(invRes, 'paged'),
          bills: readOf(billRes, 'paged'),
          preRegs: readOf(preRes, 'paged'),
          rules: readOf(rulesRes, 'whole'),
          employees: readOf(empRes, 'whole'),
          payPeriods: readOf(payPeriodsRes, PAY_PERIODS_LIMIT),
          drafts: readOf(draftsRes, DRAFTS_LIMIT),
          questions: readOf(qRes, 'whole'),
          webhooks: readOf(whRes, 'whole'),
          integrations: readOf(intRes, 'whole'),
        };
        if ((Object.keys(reads) as ListName[]).some((list) => wasRead(readsRef.current[list]) && !wasRead(reads[list]))) newReading(false);
        putReads(reads);
        setEntities(rowsOf(portRes).map(entityFromApi));
        const [liveAccounts, liveCustomers, liveVendors] = [accRes, custRes, vendRes].map(rowsOf);
        setAccounts(liveAccounts as unknown as AccountItem[]);
        setJournalEntries(rowsOf(jeRes).map(entryFromApi));
        setCustomers(liveCustomers.map((row) => partyFromApi<CustomerParty>(row)));
        setVendors(liveVendors.map((row) => partyFromApi<VendorParty>(row)));
        setInvoices(rowsOf(invRes).map((row) => invoiceFromApi(row, liveCustomers)));
        setBills(rowsOf(billRes).map((row) => billFromApi(row, liveVendors)));
        setCfdiPreRegs(rowsOf(preRes).map((row) => preRegistrationFromApi(row, liveAccounts as unknown as AccountItem[])));
        setXmlRules(rowsOf(rulesRes).map((row) => ruleFromApi(row, liveAccounts as unknown as AccountItem[])));
        setEmployees(rowsOf(empRes).map(employeeFromApi));
        setPayPeriods(rowsOf(payPeriodsRes).map(payPeriodFromApi));
        setAiDrafts(rowsOf(draftsRes).map(draftFromApi));
        setAiQuestions(rowsOf(qRes).map(questionFromApi));
        setWebhooks(rowsOf(whRes).map(webhookFromApi));
        setIntegrations(rowsOf(intRes) as unknown as AdminIntegrationItem[]);
      };
      show();
      // Until its own answer comes, the state of the close is not known.
      setDiagnosis(EMPTY_LIVE_CLOSE_STATUS);

      // Sync real fiscal period close status instead of keeping demo period_id
      const known = rowsOf(portRes).map(entityFromApi);
      const currentPeriod = (known.find((e) => e.entity_id === effectiveConfig.entityId) ?? known[0])?.current_period;
      const livePeriods = rowsOf(periodsRes);
      const targetPeriodId = currentPeriod?.id ?? ((livePeriods.find((p) => p.status === 'open') ?? livePeriods[0])?.id as string | undefined);
      if (isUuid(targetPeriodId)) {
        const shownIn = readingRef.current;
        const closeRes = await ask(effective, `/v1/fiscal-periods/${targetPeriodId}/close-status`);
        if (outdated()) return;
        // A list refused meanwhile took the others off the screen with it.
        if (shownIn !== readingRef.current) show();
        // What the portfolio says of the period is not copied here (`closeStatus`): only what the list of periods says.
        if (closeRes.ok && (closeRes.data as { data?: PeriodCloseStatus })?.data) {
          const listed = rowsOf(periodsRes).find((p) => p.id === targetPeriodId);
          setDiagnosis(
            closeStatusFromApi((closeRes.data as { data: ApiRow }).data, {
              id: targetPeriodId,
              name: String(listed?.period_name || PERIOD_NOT_NAMED),
              status: periodStatusFromApi(listed?.status) || NOT_READ,
            }),
          );
          putReads({ ...readsRef.current, close: 'whole' });
        } else {
          // What the list of periods says is recorded with the diagnosis, and there is none.
          setDiagnosis({ ...EMPTY_LIVE_CLOSE_STATUS, period_id: targetPeriodId });
          putReads({ ...readsRef.current, close: 'failed' });
        }
      }

      const synced = Object.values(readsRef.current).filter(wasRead).length;
      if (synced > 0) {
        notify(`Sincronizado con Mnemosine API (${synced} módulos actualizados).`, 'success');
      } else {
        notify(
          `No se pudo sincronizar con ${asked.config.baseUrl || 'mismo origen'}: ${portRes.error || accRes.error || 'verifica sesión del Gateway / credenciales'}`,
          'error',
        );
      }
    } finally {
      if (sync === lastSync.current) setLiveSyncing(false);
    }
  }, [accessAfter, asking, newReading, notify, putReads, resetToLiveEmptyState, updateApiConfig]);

  const addAccount = useCallback(
    async (acc: Omit<AccountItem, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const built = buildCreateAccountPayload(apiConfig.entityId, acc);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/accounts', built.value);
        if (!res.ok) {
          notify(`Error API al crear cuenta: ${res.error}`, 'error');
          return;
        }
      }
      const created: AccountItem = { ...acc, id: `acc-${Date.now()}` };
      setAccounts((prev) => [...prev, created].sort((a, b) => a.code.localeCompare(b.code)));
      notify(`Cuenta ${created.code} — ${created.name} creada en el catálogo (MNE-FUN-002).`);
    },
    [apiConfig, notify],
  );

  const addJournalEntry = useCallback(
    async (entry: Omit<JournalEntry, 'id' | 'entry_number'>) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          '/v1/journal-entries',
          {
            entity_id: apiConfig.entityId,
            entry_date: entry.entry_date,
            description: entry.description,
            auto_post: false,
            lines: entry.lines.map((l) => {
              const found = accounts.find((a) => a.code === l.account_code);
              return {
                account_id: found?.id ?? l.account_code,
                debit_amount: isPositive(l.debit) ? centsText(l.debit) : null,
                credit_amount: isPositive(l.credit) ? centsText(l.credit) : null,
                description: l.memo,
              };
            }),
          },
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API al crear póliza: ${res.error}`, 'error');
          return;
        }
      }
      const seq = String(journalEntries.length + 1).padStart(3, '0');
      const created: JournalEntry = {
        ...entry,
        id: `je-${Date.now()}`,
        entry_number: `POL-2026-12-${seq}`,
      };
      setJournalEntries((prev) => [created, ...prev]);
      notify(`Póliza ${created.entry_number} guardada como borrador (MNE-FUN-017).`);
    },
    [accounts, apiConfig, journalEntries.length, notify],
  );

  const postJournalEntry = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/journal-entries/${id}/post`, undefined, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al contabilizar póliza: ${res.error}`, 'error');
          return;
        }
      }
      const target = journalEntries.find((e) => e.id === id);
      setJournalEntries((prev) => prev.map((e) => (e.id === id ? { ...e, status: 'posted' } : e)));
      if (target && target.status !== 'posted') {
        setExtraPostedEntries((prev) => [...prev, { ...target, status: 'posted' }]);
      }
      notify('Póliza contabilizada en el libro mayor y reflejada en la balanza (MNE-FUN-022).', 'success');
    },
    [apiConfig, journalEntries, notify],
  );

  const reverseJournalEntry = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          `/v1/journal-entries/${id}/reverse`,
          { reversal_date: new Date().toISOString().slice(0, 10) },
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API al reversar póliza: ${res.error}`, 'error');
          return;
        }
      }
      const target = journalEntries.find((e) => e.id === id);
      if (!target) return;
      const mirror: JournalEntry = {
        id: `je-rev-${Date.now()}`,
        entry_number: `${target.entry_number}-REV`,
        entry_date: new Date().toISOString().slice(0, 10),
        description: `Reversa espejo de ${target.entry_number}: ${target.description}`,
        status: 'posted',
        source: target.source,
        total_debit: target.total_credit,
        total_credit: target.total_debit,
        currency_code: target.currency_code,
        lines: target.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
      };
      setJournalEntries((prev) => [mirror, ...prev.map((e) => (e.id === id ? { ...e, status: 'reversed' as const } : e))]);
      setExtraPostedEntries((prev) => [...prev, mirror]);
      notify(`Asiento espejo ${mirror.entry_number} generado conforme NIF B-1 (MNE-FUN-023).`, 'warning');
    },
    [apiConfig, journalEntries, notify],
  );

  const resolveBlockerDemo = useCallback(
    (code: string) => {
      if (!onlyInDemo()) return;
      setDiagnosis((prev) => {
        const target = prev.blockers.find((b) => b.code === code);
        if (!target) return prev;
        const remaining = prev.blockers.filter((b) => b.code !== code);
        return {
          ...prev,
          blockers: remaining,
          can_close: remaining.length === 0,
          checks: [
            ...prev.checks,
            {
              ...target,
              severity: 'pass',
              status: 'passed',
              detail: `Resuelto en sesión de validación. ${target.label}`,
            },
          ],
        };
      });
      notify('Bloqueo marcado como resuelto para evaluar el diagnóstico de cierre.', 'info');
    },
    [notify, onlyInDemo],
  );

  const runPeriodClose = useCallback(
    async (mode: 'soft' | 'hard') => {
      if (apiConfig.mode === 'live') {
        const built = buildPeriodCloseRequest(closeStatus.period_id, apiConfig.entityId, mode);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          built.value.path,
          built.value.body,
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API en cierre: ${res.error}`, 'error');
          return;
        }
      }
      const nextStatus = mode === 'soft' ? 'soft_closed' : 'hard_closed';
      setDiagnosis((prev) => ({ ...prev, period_status: nextStatus }));
      setEntities((prev) =>
        prev.map((e) =>
          e.entity_id === activeEntity.entity_id && e.current_period
            ? { ...e, current_period: { ...e.current_period, status: nextStatus } }
            : e,
        ),
      );
      notify(
        mode === 'soft'
          ? 'Cierre preliminar (soft-close) ejecutado (MNE-FUN-046).'
          : 'Cierre definitivo (hard-close) ejecutado con arrastre de saldos (MNE-FUN-047).',
        'success',
      );
    },
    [activeEntity.entity_id, apiConfig, closeStatus.period_id, notify],
  );

  const matchBankLine = useCallback(
    (id: string, entryRef: string) => {
      if (!onlyInDemo()) return;
      setBankLines((prev) =>
        prev.map((l) => (l.id === id ? { ...l, match_status: 'matched', matched_entry: entryRef, confidence: 1 } : l)),
      );
      notify(`Movimiento bancario cotejado con ${entryRef} (MNE-FUN-073).`);
    },
    [notify, onlyInDemo],
  );

  const importBankLines = useCallback(
    (lines: Omit<BankStatementLine, 'id'>[]) => {
      if (!onlyInDemo()) return;
      const created = lines.map((l, idx) => ({ ...l, id: `bnk-imp-${Date.now()}-${idx}` }));
      setBankLines((prev) => [...created, ...prev]);
      notify(`${created.length} movimiento(s) importados al staging bancario sin tocar el mayor (MNE-FUN-066).`, 'info');
    },
    [notify, onlyInDemo],
  );

  const postInvoice = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/invoices/${id}/send`, {}, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al emitir factura: ${res.error}`, 'error');
          return;
        }
      }
      setInvoices((prev) => prev.map((i) => (i.id === id ? { ...i, status: 'posted' } : i)));
      notify('Factura emitida y contabilizada en libros (sin transmitir correo ni timbrar CFDI automáticamente).', 'info');
    },
    [apiConfig, notify],
  );

  const stampInvoiceCfdi = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/invoices/${id}/cfdi/stamp`, {}, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al timbrar CFDI: ${res.error}`, 'error');
          return;
        }
      }
      const uuid = `${crypto.randomUUID ? crypto.randomUUID().toUpperCase() : 'CFD1-4000-8000-DEMO'}`;
      setInvoices((prev) =>
        prev.map((i) =>
          i.id === id
            ? { ...i, status: i.status === 'draft' ? 'posted' : i.status, cfdi_status: 'stamped', cfdi_uuid: uuid }
            : i,
        ),
      );
      notify(`CFDI 4.0 timbrado en modo sandbox (UUID ${uuid.slice(0, 13)}…). Recuerda que producción requiere PAC productivo.`);
    },
    [apiConfig, notify],
  );

  const approveBill = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/bills/${id}/approve`, {}, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al aprobar factura: ${res.error}`, 'error');
          return;
        }
      }
      setBills((prev) =>
        prev.map((b) => (b.id === id ? { ...b, status: b.status === 'draft' ? 'approved' : 'posted' } : b)),
      );
      notify('Factura de proveedor aprobada con reconocimiento de pasivo e IVA (MNE-FUN-131).');
    },
    [apiConfig, notify],
  );

  const uploadCfdiXml = useCallback(
    async (xmlText: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          '/v1/xml/upload',
          { entity_id: apiConfig.entityId, xml_content: xmlText, source: 'web-ui' },
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API al incorporar XML: ${res.error}`, 'error');
          return;
        }
      }
      // What the receipt does not say of itself is not looked for elsewhere in the file: it would be of somebody else.
      const parsed = parseRealCfdiXml(xmlText);
      if (!Object.entries(parsed).some(([datum, value]) => datum !== 'xml_raw' && value !== undefined)) {
        notify('No se pudo leer el archivo como un CFDI: no se incorporó nada. Revisa que sea el XML completo.', 'error');
        return;
      }
      const newPre: CfdiPreRegistration = {
        ...parsed,
        id: `pre-${Date.now()}`,
        // What the receipt does not say stays blank: its UUID, its day, its currency or its method.
        uuid: parsed.uuid || '',
        version_cfdi: parsed.version_cfdi || '',
        tipo_comprobante: parsed.tipo_comprobante || '',
        emisor_rfc: parsed.emisor_rfc || '',
        emisor_nombre: parsed.emisor_nombre || '',
        fecha: parsed.fecha || '',
        total: parsed.total ?? NaN,
        moneda: parsed.moneda || '',
        metodo_pago: parsed.metodo_pago || '',
        xml_raw: xmlText,
        suggested_account: '6015-01 · Servicios Tecnológicos y Nube',
        classification_reason: 'XML parseado como dato no confiable (nunca instrucción); clasificado en bandeja para revisión humana (MNE-FUN-142).',
        confidence: 0.91,
        status: 'ready',
        requires_approval: true,
        approval_status: 'pending',
      };
      setCfdiPreRegs((prev) => [newPre, ...prev]);
      notify(`CFDI ${newPre.uuid ? `${newPre.uuid.slice(0, 13)}…` : 'sin UUID'} incorporado a pre-registros para revisión (MNE-FUN-142).`);
    },
    [apiConfig, notify],
  );

  const resolveCfdiPreReg = useCallback(
    async (id: string, decision: 'approved' | 'rejected') => {
      if (apiConfig.mode === 'live') {
        const endpoint =
          decision === 'approved'
            ? `/v1/xml/pre-registrations/${id}/approve`
            : `/v1/xml/pre-registrations/${id}/reject`;
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          endpoint,
          decision === 'approved' ? {} : { reason: 'Rechazado desde consola web' },
        );
        if (!res.ok) {
          notify(`Error API en pre-registro CFDI: ${res.error}`, 'error');
          return;
        }
      }
      setCfdiPreRegs((prev) =>
        prev.map((p) => (p.id !== id ? p : { ...p, approval_status: decision, status: decision === 'rejected' ? 'rejected' : p.status })),
      );
      notify(
        decision === 'approved'
          ? 'Pre-registro CFDI aprobado y listo para procesarse en contabilidad.'
          : 'Pre-registro CFDI rechazado y marcado para revisión manual.',
        decision === 'approved' ? 'success' : 'warning',
      );
    },
    [apiConfig, notify],
  );

  const advancePayrollRun = useCallback(
    async (id: string) => {
      const target = payrollRuns.find((r) => r.id === id);
      if (!target || target.status === 'posted') return;
      const nextEndpoint =
        target.status === 'calculated'
          ? `/v1/payroll/pay-runs/${id}/approve`
          : `/v1/payroll/pay-runs/${id}/post-to-gl`;
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', nextEndpoint, {}, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API en nómina: ${res.error}`, 'error');
          return;
        }
      }
      setPayrollRuns((prev) =>
        prev.map((r) => {
          if (r.id !== id) return r;
          if (r.status === 'calculated') return { ...r, status: 'approved' };
          if (r.status === 'approved') return { ...r, status: 'posted' };
          return r;
        }),
      );
      notify(
        target.status === 'calculated'
          ? 'Corrida de nómina aprobada (POST /v1/payroll/pay-runs/:id/approve).'
          : 'Corrida de nómina contabilizada en libro mayor (POST /v1/payroll/pay-runs/:id/post-to-gl).',
      );
    },
    [apiConfig, notify, payrollRuns],
  );

  const resolveAiDraft = useCallback(
    async (id: string, decision: 'approved' | 'rejected', reason?: string) => {
      if (apiConfig.mode === 'live') {
        const endpoint = decision === 'approved' ? `/v1/ai/drafts/${id}/approve` : `/v1/ai/drafts/${id}/reject`;
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          endpoint,
          decision === 'approved' ? { notes: reason || undefined } : { reason: reason || 'Rechazado por revisor humano' },
          undefined,
          decision === 'approved' ? { idempotencyKey: generateIdempotencyKey() } : undefined,
        );
        if (!res.ok) {
          notify(`Error API al resolver borrador IA: ${res.error}`, 'error');
          return;
        }
      }
      const target = aiDrafts.find((d) => d.id === id);
      setAiDrafts((prev) => prev.map((d) => (d.id === id ? { ...d, status: decision } : d)));
      if (decision === 'approved' && target) {
        const total = sumOf(target.lines.map((l) => l.debit));
        const created: JournalEntry = {
          id: `je-ai-${Date.now()}`,
          entry_number: `POL-AI-${String(journalEntries.length + 1).padStart(3, '0')}`,
          entry_date: target.entry_date,
          description: target.description,
          status: 'posted',
          source: 'ai_draft',
          total_debit: total,
          total_credit: total,
          currency_code: 'MXN',
          lines: target.lines,
        };
        setJournalEntries((prev) => [created, ...prev]);
        setExtraPostedEntries((prev) => [...prev, created]);
        setEntities((prev) =>
          prev.map((e) =>
            e.entity_id === activeEntity.entity_id
              ? { ...e, pending_drafts: Math.max(0, e.pending_drafts - 1) }
              : e,
          ),
        );
        notify(`Borrador IA aprobado por humano y contabilizado como ${created.entry_number} (MNE-FUN-344).`);
      } else {
        notify('Borrador IA rechazado con registro de motivo (MNE-FUN-344).', 'warning');
      }
    },
    [activeEntity.entity_id, aiDrafts, apiConfig, journalEntries.length, notify],
  );

  const answerAiQuestion = useCallback(
    async (id: string, answer: string, isPrecedent: boolean) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/ai/questions/${id}/answer`, {
          answer,
          is_precedent: isPrecedent,
        });
        if (!res.ok) {
          notify(`Error API al responder aclaración: ${res.error}`, 'error');
          return;
        }
      }
      const target = aiQuestions.find((q) => q.id === id);
      setAiQuestions((prev) =>
        prev.map((q) => (q.id === id ? { ...q, status: 'answered', answer, is_precedent: isPrecedent } : q)),
      );
      if (isPrecedent && target) {
        setAiPrecedents((prev) => [
          {
            id: `prec-${Date.now()}`,
            pattern: target.context_ref,
            account_code: '6015-01',
            account_name: 'Regla aprendida por aclaración',
            rationale: answer,
            created_by: 'revisor@despacho.mx',
            created_at: new Date().toISOString().slice(0, 10),
          },
          ...prev,
        ]);
      }
      setEntities((prev) =>
        prev.map((e) =>
          e.entity_id === activeEntity.entity_id
            ? { ...e, pending_questions: Math.max(0, e.pending_questions - 1) }
            : e,
        ),
      );
      notify(
        isPrecedent
          ? 'Aclaración respondida y guardada como precedente contable de la firma (MNE-FUN-351).'
          : 'Aclaración respondida para este documento (MNE-FUN-351).',
      );
    },
    [activeEntity.entity_id, aiQuestions, apiConfig, notify],
  );

  const updateAccount = useCallback(
    async (id: string, patch: Partial<AccountItem>) => {
      if (apiConfig.mode === 'live') {
        const payload = buildUpdateAccountPayload(patch);
        const res = await executeMnemosineRequest(apiConfig, 'PATCH', `/v1/accounts/${id}`, payload);
        if (!res.ok) {
          notify(`Error API al editar cuenta: ${res.error}`, 'error');
          return;
        }
      }
      setAccounts((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
      notify('Cuenta actualizada en el catálogo (PATCH /v1/accounts/:id).');
    },
    [apiConfig, notify],
  );

  const archiveAccount = useCallback(
    async (id: string) => {
      const target = accounts.find((a) => a.id === id);
      if (target && toCents(target.balance ?? 0) !== 0n) {
        notify('No se puede archivar una cuenta con saldo distinto de cero (MNE-FUN-005).', 'warning');
        return;
      }
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'DELETE', `/v1/accounts/${id}`);
        if (!res.ok) {
          notify(`Error API al archivar cuenta: ${res.error}`, 'error');
          return;
        }
      }
      setAccounts((prev) => prev.map((a) => (a.id === id ? { ...a, is_active: false } : a)));
      notify('Cuenta archivada sin borrar su historia contable (MNE-FUN-005).', 'info');
    },
    [accounts, apiConfig, notify],
  );

  const voidJournalEntry = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          `/v1/journal-entries/${id}/void`,
          buildVoidJournalEntryPayload(),
        );
        if (!res.ok) {
          notify(`Error API al anular borrador: ${res.error}`, 'error');
          return;
        }
      }
      setJournalEntries((prev) => prev.filter((e) => e.id !== id));
      notify('Póliza en borrador anulada (POST /v1/journal-entries/:id/void).', 'warning');
    },
    [apiConfig, notify],
  );

  const autoMatchBankLines = useCallback(
    async (bankAccountId?: string) => {
      if (apiConfig.mode === 'live') {
        const resolvedAccountId = bankAccountId ?? bankAccounts.find((a) => isUuid(a.id))?.id;
        const built = buildAutoMatchBankAccountPath(resolvedAccountId);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', built.value, {});
        if (!res.ok) {
          notify(`Error API en auto-cotejo: ${res.error}`, 'error');
          return;
        }
      }
      let count = 0;
      setBankLines((prev) =>
        prev.map((l) => {
          if (l.match_status === 'suggested') {
            count++;
            return { ...l, match_status: 'matched', confidence: 1 };
          }
          return l;
        }),
      );
      notify(
        count > 0
          ? `Auto-cotejo aplicado a ${count} movimiento(s) sugerido(s) (POST /v1/bank-accounts/:account_id/auto-match).`
          : 'No había movimientos sugeridos pendientes de auto-cotejo.',
        count > 0 ? 'success' : 'info',
      );
    },
    [apiConfig, bankAccounts, notify],
  );

  const addCustomer = useCallback(
    async (c: Omit<CustomerParty, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const built = buildCreateCustomerPayload(apiConfig.entityId, c);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/customers', built.value);
        if (!res.ok) {
          notify(`Error API al crear cliente: ${res.error}`, 'error');
          return;
        }
      }
      setCustomers((prev) => [{ ...c, id: `cust-${Date.now()}` }, ...prev]);
      notify(`Cliente ${c.company_name} registrado (POST /v1/customers).`);
    },
    [apiConfig, notify],
  );

  const addVendor = useCallback(
    async (v: Omit<VendorParty, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const built = buildCreateVendorPayload(apiConfig.entityId, v);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/vendors', built.value);
        if (!res.ok) {
          notify(`Error API al crear proveedor: ${res.error}`, 'error');
          return;
        }
      }
      setVendors((prev) => [{ ...v, id: `vend-${Date.now()}` }, ...prev]);
      notify(`Proveedor ${v.company_name} registrado con parámetros DIOT (POST /v1/vendors).`);
    },
    [apiConfig, notify],
  );

  const addInvoice = useCallback(
    async (inv: Omit<CustomerInvoice, 'id' | 'invoice_number'>) => {
      if (apiConfig.mode === 'live') {
        const matchedCustomer = customers.find(
          (c) => c.company_name.toLowerCase() === inv.customer_name.toLowerCase(),
        );
        const revenueAcc = accounts.find((a) => a.account_type === 'revenue' && !a.is_header && isUuid(a.id));
        const built = buildCreateInvoicePayload(apiConfig.entityId, matchedCustomer?.id, revenueAcc?.id, inv);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/invoices', built.value, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al crear factura: ${res.error}`, 'error');
          return;
        }
      }
      const num = `FAC-2026-${String(invoices.length + 101).padStart(3, '0')}`;
      setInvoices((prev) => [{ ...inv, id: `inv-${Date.now()}`, invoice_number: num }, ...prev]);
      notify(`Factura ${num} creada en borrador (POST /v1/invoices).`);
    },
    [accounts, apiConfig, customers, invoices.length, notify],
  );

  const recordInvoicePayment = useCallback(
    async (id: string, amount: Amount) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          `/v1/invoices/${id}/payments`,
          buildRecordInvoicePaymentPayload(amount, new Date().toISOString().slice(0, 10)),
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API al registrar cobro: ${res.error}`, 'error');
          return;
        }
      }
      setInvoices((prev) =>
        prev.map((i) => {
          if (i.id !== id) return i;
          const left = minus(i.balance_due, amount);
          return isPositive(left) ? { ...i, balance_due: left, status: 'partial' } : { ...i, balance_due: 0, status: 'paid' };
        }),
      );
      notify('Cobro registrado y saldo CxC actualizado; listo para REP si es PPD (POST /v1/invoices/:id/payments).');
    },
    [apiConfig, notify],
  );

  const voidInvoice = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/invoices/${id}/void`, {});
        if (!res.ok) {
          notify(`Error API al anular factura: ${res.error}`, 'error');
          return;
        }
      }
      setInvoices((prev) => prev.map((i) => (i.id === id ? { ...i, status: 'cancelled', balance_due: 0 } : i)));
      notify('Factura anulada en libros (POST /v1/invoices/:id/void).', 'warning');
    },
    [apiConfig, notify],
  );

  const addBill = useCallback(
    async (bill: Omit<VendorBill, 'id' | 'bill_number'>) => {
      if (apiConfig.mode === 'live') {
        const matchedVendor = vendors.find((v) => v.company_name.toLowerCase() === bill.vendor_name.toLowerCase());
        const expenseAcc = accounts.find((a) => a.account_type === 'expense' && !a.is_header && isUuid(a.id));
        const built = buildCreateBillPayload(apiConfig.entityId, matchedVendor?.id, expenseAcc?.id, bill);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/bills', built.value, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al registrar factura de proveedor: ${res.error}`, 'error');
          return;
        }
      }
      const num = `CXP-2026-${String(bills.length + 401).padStart(3, '0')}`;
      setBills((prev) => [{ ...bill, id: `bill-${Date.now()}`, bill_number: num }, ...prev]);
      notify(`Factura de proveedor ${num} registrada en borrador (POST /v1/bills).`);
    },
    [accounts, apiConfig, bills.length, notify, vendors],
  );

  const recordBillPayment = useCallback(
    async (id: string, amount: Amount) => {
      if (apiConfig.mode === 'live') {
        const targetBill = bills.find((b) => b.id === id);
        const matchedVendor = targetBill
          ? vendors.find((v) => v.company_name.toLowerCase() === targetBill.vendor_name.toLowerCase())
          : undefined;
        const built = buildRecordBillPaymentPayload(
          apiConfig.entityId,
          matchedVendor?.id,
          id,
          amount,
          new Date().toISOString().slice(0, 10),
        );
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          '/v1/bills/payments',
          built.value,
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API al registrar pago CxP: ${res.error}`, 'error');
          return;
        }
      }
      setBills((prev) =>
        prev.map((b) => {
          if (b.id !== id) return b;
          const left = minus(b.balance_due, amount);
          return isPositive(left) ? { ...b, balance_due: left } : { ...b, balance_due: 0, status: 'paid' };
        }),
      );
      notify('Pago a proveedor aplicado y saldo CxP actualizado (POST /v1/bills/payments).');
    },
    [apiConfig, bills, notify, vendors],
  );

  const processCfdiPreReg = useCallback(
    async (id: string) => {
      const item = cfdiPreRegs.find((c) => c.id === id);
      if (!item) return;
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/xml/pre-registrations/${id}/process`, {}, undefined, {
          idempotencyKey: generateIdempotencyKey(),
        });
        if (!res.ok) {
          notify(`Error API al procesar CFDI: ${res.error}`, 'error');
          return;
        }
      }
      if (!isAmount(item.total)) {
        notify('El documento no informa su total: no se generó ninguna póliza.', 'warning');
        return;
      }
      // Each line goes to the cent, as the journal shows it, and what the rounding leaves stays in the expense: a line
      // rounded apart from the others left the debits a cent over the credit.
      const total = centsText(item.total);
      const iva = centsText(item.iva_desglosado ?? 0);
      const base = minus(total, iva);
      if ([iva, base].some((amount) => toCents(amount)! < 0n)) {
        notify('El IVA del documento no cabe en su total: no se generó ninguna póliza.', 'warning');
        return;
      }
      // The entry of a purchase is of an invoice with its day, its currency and an amount, and IVA goes to one account or
      // another by its method. None of them is supposed when the document does not say it.
      const missing = [
        !item.fecha && 'su fecha',
        !item.moneda && 'su moneda',
        !item.tipo_comprobante && 'su tipo',
        isPositive(iva) && !item.metodo_pago && 'si se paga en una exhibición o en parcialidades (PUE o PPD)',
      ].filter(Boolean);
      if (missing.length > 0) {
        notify(`El documento no informa ${missing.join(', ')}: no se generó ninguna póliza.`, 'warning');
        return;
      }
      if (item.xml_raw && item.tipo_comprobante !== 'I') {
        notify('La demostración sólo tiene póliza para un CFDI de ingreso: no se generó ninguna póliza.', 'warning');
        return;
      }
      // Only IVA has an account here. What the document transfers of another tax, does not tell apart, withholds or
      // charges for a state goes to none: which one is a matter of criterion, so it is not simulated (MNE-001-1440).
      const states = (amount: Amount | undefined) => amount !== undefined && toCents(amount) !== 0n;
      const unplaced = [
        toCents(item.iva ?? 0) !== toCents(item.iva_desglosado ?? 0) && 'traslados que no son IVA o que no se identifican',
        states(item.retenciones) && 'impuestos retenidos',
        (states(item.locales_trasladados) || states(item.locales_retenidos)) && 'impuestos locales',
      ].filter(Boolean);
      if (unplaced.length > 0) {
        notify(`El documento trae ${unplaced.join(', ')}: la demostración no tiene cuenta para eso y no se generó ninguna póliza.`, 'warning');
        return;
      }
      // Without a stated tax, the entry has none: the whole total goes to the expense.
      const ivaAcc = item.metodo_pago === 'PUE' ? { code: '1180-01', name: 'IVA Acreditable Pagado' } : { code: '1190-01', name: 'IVA Pendiente de Acreditar (PPD)' };
      const je: JournalEntry = {
        id: `je-cfdi-${Date.now()}`,
        entry_number: `POL-CFDI-${String(journalEntries.length + 1).padStart(3, '0')}`,
        entry_date: item.fecha,
        description: `CFDI ${item.uuid.slice(0, 8) || 'sin UUID'} · ${item.emisor_nombre || item.emisor_rfc || 'emisor no informado'} (${item.metodo_pago || 'método no informado'})`,
        status: 'posted',
        source: 'cfdi',
        total_debit: total,
        total_credit: total,
        currency_code: item.moneda,
        lines: [
          { account_code: '6015-01', account_name: 'Servicios Tecnológicos y Nube', debit: base, credit: 0 },
          ...(isPositive(iva) ? [{ account_code: ivaAcc.code, account_name: ivaAcc.name, debit: iva, credit: 0 }] : []),
          { account_code: '2010-01', account_name: 'Proveedores Nacionales (Control CxP)', debit: 0, credit: total },
        ],
      };
      setJournalEntries((prev) => [je, ...prev]);
      setExtraPostedEntries((prev) => [...prev, je]);
      notify(`CFDI procesado en libro mayor como ${je.entry_number} (${isPositive(iva) ? `${item.metodo_pago} -> ${ivaAcc.code}` : 'sin partida de IVA: el documento no lo traslada o no lo informa'}).`);
    },
    [apiConfig, cfdiPreRegs, journalEntries.length, notify],
  );

  const bulkApproveCfdiPreRegs = useCallback(async (documents: readonly CfdiPreRegistration[]) => {
    const pendingIds = documents.filter(awaitsApproval).map((p) => p.id);
    if (pendingIds.length === 0) {
      notify('No hay pre-registros pendientes por aprobar.', 'info');
      return;
    }
    if (apiConfig.mode === 'live') {
      const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/xml/pre-registrations/bulk', {
        action: 'approve',
        ids: pendingIds,
      });
      if (!res.ok) {
        notify(`Error API en aprobación masiva: ${res.error}`, 'error');
        return;
      }
    }
    setCfdiPreRegs((prev) => prev.map((p) => (pendingIds.includes(p.id) ? { ...p, approval_status: 'approved' } : p)));
    notify(`${pendingIds.length} pre-registro(s) CFDI aprobados en lote (POST /v1/xml/pre-registrations/bulk).`);
  }, [apiConfig, notify]);

  const addXmlRule = useCallback(
    async (rule: Omit<XmlProcessingRule, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const built = buildCreateProcessingRulePayload(apiConfig.entityId, rule);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/xml/processing-rules', built.value);
        if (!res.ok) {
          notify(`Error API al crear regla XML: ${res.error}`, 'error');
          return;
        }
      }
      setXmlRules((prev) => [{ ...rule, id: `rule-${Date.now()}` }, ...prev]);
      notify(`Regla de clasificación "${rule.name}" creada (POST /v1/xml/processing-rules).`);
    },
    [apiConfig, notify],
  );

  const deleteXmlRule = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'DELETE', `/v1/xml/processing-rules/${id}`);
        if (!res.ok) {
          notify(`Error API al eliminar regla: ${res.error}`, 'error');
          return;
        }
      }
      setXmlRules((prev) => prev.filter((r) => r.id !== id));
      notify('Regla de clasificación eliminada (DELETE /v1/xml/processing-rules/:id).', 'info');
    },
    [apiConfig, notify],
  );

  const executeXmlBatch = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/xml/processing-batches/${id}/execute`, {});
        if (!res.ok) {
          notify(`Error API al ejecutar lote XML: ${res.error}`, 'error');
          return;
        }
      }
      setXmlBatches((prev) =>
        prev.map((b) => (b.id === id ? { ...b, processed_items: b.total_items, status: 'completed' } : b)),
      );
      notify('Lote de procesamiento XML ejecutado (POST /v1/xml/processing-batches/:id/execute).');
    },
    [apiConfig, notify],
  );

  const markPayrollPaid = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/payroll/pay-runs/${id}/mark-paid`, {});
        if (!res.ok) {
          notify(`Error API al marcar pago: ${res.error}`, 'error');
          return;
        }
      }
      notify('Dispersión de nómina marcada como pagada (POST /v1/payroll/pay-runs/:id/mark-paid).');
    },
    [apiConfig, notify],
  );

  const createPayrollRun = useCallback(
    async (periodLabel: string, jurisdiction: 'MX' | 'US', payPeriodId?: string) => {
      if (apiConfig.mode === 'live') {
        const resolvedPayPeriodId = payPeriodId ?? payPeriods.find((p) => isUuid(p.id))?.id;
        const built = buildCreatePayRunPayload({
          payPeriodId: resolvedPayPeriodId,
          runType: 'regular',
          notes: periodLabel,
        });
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/payroll/pay-runs', built.value);
        if (!res.ok) {
          notify(`Error API al crear corrida: ${res.error}`, 'error');
          return;
        }
      }
      const staff = employees.filter((e) => e.country_code === jurisdiction && e.status === 'active');
      const gross = Math.round(staff.reduce((s, e) => s + demoNumber(e.annual_salary) / 24, 0)) || 95000;
      const deductions = Math.round(gross * 0.21);
      const employer = Math.round(gross * 0.16);
      setPayrollRuns((prev) => [
        {
          id: `pr-${Date.now()}`,
          period_label: periodLabel,
          jurisdiction,
          employees_count: Math.max(1, staff.length),
          gross_total: gross,
          deductions_total: deductions,
          employer_contributions: employer,
          net_total: gross - deductions,
          currency: jurisdiction === 'MX' ? 'MXN' : 'USD',
          status: 'calculated',
        },
        ...prev,
      ]);
      notify(`Corrida ${periodLabel} (${jurisdiction}) calculada y lista para aprobación (POST /v1/payroll/pay-runs).`);
    },
    [apiConfig, employees, notify, payPeriods],
  );

  const addEmployee = useCallback(
    async (emp: Omit<EmployeeRecord, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const built = buildCreateEmployeePayload(apiConfig.entityId, emp);
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/payroll/employees', built.value);
        if (!res.ok) {
          notify(`Error API al dar de alta colaborador: ${res.error}`, 'error');
          return;
        }
      }
      setEmployees((prev) => [{ ...emp, id: `emp-${Date.now()}` }, ...prev]);
      notify(`Colaborador ${emp.full_name} dado de alta (POST /v1/payroll/employees).`);
    },
    [apiConfig, notify],
  );

  const terminateEmployee = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/payroll/employees/${id}/terminate`, {
          termination_date: new Date().toISOString().slice(0, 10),
        });
        if (!res.ok) {
          notify(`Error API en baja laboral: ${res.error}`, 'error');
          return;
        }
      }
      setEmployees((prev) => prev.map((e) => (e.id === id ? { ...e, status: 'terminated' } : e)));
      notify('Baja registrada; calcula finiquito vía POST /v1/payroll/finiquito.', 'warning');
    },
    [apiConfig, notify],
  );

  const generatePayrollFiling = useCallback(
    async (filingType: string) => {
      const now = new Date();
      const built = buildPayrollFilingRequest(filingType, {
        entityId: apiConfig.entityId,
        year: now.getUTCFullYear(),
        month: now.getUTCMonth() + 1,
        quarter: Math.floor(now.getUTCMonth() / 3) + 1,
        employeeId: employees.find((e) => isUuid(e.id))?.id,
        payRunId: payrollRuns.find((r) => isUuid(r.id))?.id,
        entityName: activeEntity.name,
      });
      if (apiConfig.mode === 'live') {
        if (!built.ok) {
          notify(built.error, 'error');
          return;
        }
        const res = await executeMnemosineRequest(apiConfig, 'POST', built.value.path, built.value.body);
        if (!res.ok) {
          notify(`Error API generando ${filingType}: ${res.error}`, 'error');
          return;
        }
      }
      const displayPath = built.ok ? built.value.path : '/v1/payroll/tax-filings';
      notify(`Archivo de presentación ${filingType} preparado (${displayPath}). Revisa antes de carga manual.`);
    },
    [activeEntity.name, apiConfig, employees, notify, payrollRuns],
  );

  const addFixedAsset = useCallback(
    (asset: Omit<FixedAssetItem, 'id'>) => {
      if (!onlyInDemo()) return;
      setFixedAssets((prev) => [{ ...asset, id: `fa-${Date.now()}` }, ...prev]);
      notify(`Activo ${asset.asset_code} agregado en seguimiento (en producción usar CLI: mnemosine asset create).`);
    },
    [notify, onlyInDemo],
  );

  const runMonthlyDepreciation = useCallback(async () => {
    if (!onlyInDemo()) return;
    const activeAssets = fixedAssets.filter((a) => a.status === 'active');
    const totalNif = Number(activeAssets.reduce((s, a) => s + a.monthly_dep_nif, 0).toFixed(2));
    if (totalNif <= 0) return;
    setFixedAssets((prev) =>
      prev.map((a) =>
        a.status === 'active'
          ? {
              ...a,
              accumulated_dep_nif: Number((a.accumulated_dep_nif + a.monthly_dep_nif).toFixed(2)),
              accumulated_dep_fiscal: Number((a.accumulated_dep_fiscal + a.monthly_dep_fiscal).toFixed(2)),
            }
          : a,
      ),
    );
    const je: JournalEntry = {
      id: `je-dep-${Date.now()}`,
      entry_number: `POL-DEP-${String(journalEntries.length + 1).padStart(3, '0')}`,
      entry_date: new Date().toISOString().slice(0, 10),
      description: `Depreciación mensual NIF C-6 (${activeAssets.length} activos)`,
      status: 'posted',
      source: 'closing',
      total_debit: totalNif,
      total_credit: totalNif,
      currency_code: activeEntity.currency,
      lines: [
        { account_code: '6050-01', account_name: 'Depreciación Contable Mensual', debit: totalNif, credit: 0 },
        { account_code: '1569-01', account_name: 'Depreciación Acumulada de Equipo', debit: 0, credit: totalNif },
      ],
    };
    setJournalEntries((prev) => [je, ...prev]);
    setExtraPostedEntries((prev) => [...prev, je]);
    notify(`Depreciación mensual aplicada y contabilizada como ${je.entry_number} (CLI: depreciation run / post).`);
  }, [activeEntity.currency, fixedAssets, journalEntries.length, notify, onlyInDemo]);

  const dismissAiQuestion = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/ai/questions/${id}/dismiss`, {});
        if (!res.ok) {
          notify(`Error API al descartar aclaración: ${res.error}`, 'error');
          return;
        }
      }
      setAiQuestions((prev) => prev.map((q) => (q.id === id ? { ...q, status: 'dismissed' } : q)));
      setEntities((prev) =>
        prev.map((e) =>
          e.entity_id === activeEntity.entity_id
            ? { ...e, pending_questions: Math.max(0, e.pending_questions - 1) }
            : e,
        ),
      );
      notify('Aclaración descartada (POST /v1/ai/questions/:id/dismiss).', 'info');
    },
    [activeEntity.entity_id, apiConfig, notify],
  );

  const testIntegration = useCallback(
    async (provider: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/admin/integrations/${provider}/test`, {});
        if (!res.ok) {
          notify(`Prueba de ${provider} falló: ${res.error}`, 'error');
          return;
        }
      }
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
      setIntegrations((prev) =>
        prev.map((i) => (i.provider === provider ? { ...i, last_checked: now, status: i.mode === 'disabled' ? 'unconfigured' : 'healthy' } : i)),
      );
      notify(`Prueba de conectividad ejecutada para ${provider} (POST /v1/admin/integrations/${provider}/test).`);
    },
    [apiConfig, notify],
  );

  const addWebhook = useCallback(
    async (url: string, events: string[]) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/webhooks', { url, events });
        if (!res.ok) {
          notify(`Error API al crear webhook: ${res.error}`, 'error');
          return;
        }
      }
      setWebhooks((prev) => [
        {
          id: `wh-${Date.now()}`,
          url,
          events,
          is_active: true,
          last_status: null,
          last_delivery_at: null,
          deliveries: [],
        },
        ...prev,
      ]);
      notify('Suscripción webhook registrada (POST /v1/webhooks).');
    },
    [apiConfig, notify],
  );

  const deleteWebhook = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'DELETE', `/v1/webhooks/${id}`);
        if (!res.ok) {
          notify(`Error API al eliminar webhook: ${res.error}`, 'error');
          return;
        }
      }
      setWebhooks((prev) => prev.filter((w) => w.id !== id));
      notify('Webhook eliminado (DELETE /v1/webhooks/:id).', 'info');
    },
    [apiConfig, notify],
  );

  const testWebhook = useCallback(
    async (id: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/webhooks/${id}/test`, {});
        if (!res.ok) {
          notify(`Error al probar webhook: ${res.error}`, 'error');
          return;
        }
      }
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
      setWebhooks((prev) =>
        prev.map((w) =>
          w.id === id
            ? {
                ...w,
                last_status: 200,
                last_delivery_at: now,
                deliveries: [{ id: `del-${Date.now()}`, event: 'webhook.test', status: 200, timestamp: now, latency_ms: 95 }, ...w.deliveries],
              }
            : w,
        ),
      );
      notify('Entrega de prueba enviada (HTTP 200 · POST /v1/webhooks/:id/test).');
    },
    [apiConfig, notify],
  );

  const retryWebhookDelivery = useCallback(
    async (webhookId: string, deliveryId: string) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/webhooks/deliveries/${deliveryId}/retry`, {});
        if (!res.ok) {
          notify(`Error al reintentar entrega: ${res.error}`, 'error');
          return;
        }
      }
      setWebhooks((prev) =>
        prev.map((w) =>
          w.id === webhookId
            ? {
                ...w,
                last_status: 200,
                deliveries: w.deliveries.map((d) => (d.id === deliveryId ? { ...d, status: 200, latency_ms: 118 } : d)),
              }
            : w,
        ),
      );
      notify('Entrega webhook reintentada con éxito (POST /v1/webhooks/deliveries/:id/retry).');
    },
    [apiConfig, notify],
  );

  const commitPeriodBlockchain = useCallback(async () => {
    if (apiConfig.mode === 'live') {
      const built = buildCommitPeriodPayload(apiConfig.entityId, closeStatus.period_id);
      if (!built.ok) {
        notify(built.error, 'error');
        return;
      }
      const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/admin/blockchain/commit-period', built.value);
      if (!res.ok) {
        notify(`Error API al sellar periodo: ${res.error}`, 'error');
        return;
      }
    }
    const root = `${Date.now().toString(16)}a83f44c19d0e2b778a124e91f00c3d2e84b1c3e20a7d55a0124b9e11f0`.slice(0, 64);
    setAnchors((prev) => [
      {
        id: `anc-${Date.now()}`,
        period_name: closeStatus.period_name,
        merkle_root: root,
        chain: 'internal-hashchain',
        status: 'committed',
        created_at: new Date().toISOString().slice(0, 10),
        entries_count: journalEntries.length + 140,
      },
      ...prev,
    ]);
    notify('Raíz Merkle del periodo sellada en cadena criptográfica (POST /v1/admin/blockchain/commit-period).');
  }, [apiConfig, closeStatus.period_id, closeStatus.period_name, journalEntries.length, notify]);

  const anchorBitcoinNow = useCallback(async () => {
    if (apiConfig.mode === 'live') {
      const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/admin/blockchain/bitcoin/anchor-now', {
        entity_id: apiConfig.entityId,
      });
      if (!res.ok) {
        notify(`Error API en anclaje Bitcoin: ${res.error}`, 'error');
        return;
      }
    }
    const txid = `btctest${Date.now().toString(16)}90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f607`.slice(0, 64);
    setAnchors((prev) =>
      prev.map((a, idx) => (idx === 0 ? { ...a, chain: 'bitcoin-testnet', txid, status: 'anchored' } : a)),
    );
    notify('Anclaje OP_RETURN ejecutado en Bitcoin (POST /v1/admin/blockchain/bitcoin/anchor-now).');
  }, [apiConfig, notify]);

  const activeProfile = useMemo(() => getProfileById(activeProfileId), [activeProfileId]);

  const setActiveProfileId = useCallback(
    (id: UserProfileId) => {
      setActiveProfileIdState(id);
      localStorage.setItem('mnemosine_user_profile_v1', id);
      const spec = getProfileById(id);
      notify(`Interfaz optimizada para: ${spec.numberLabel} · ${spec.shortName}.`, 'info');
    },
    [notify],
  );

  const appendAudit = useCallback(
    (actor_profile: string, action: string, target_ref: string, outcome: AuditDecisionLog['outcome'], notes?: string) => {
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
      setAuditLog((prev) => [{ id: `aud-${Date.now()}`, timestamp: now, actor_profile, action, target_ref, outcome, notes }, ...prev]);
    },
    [],
  );

  const uploadOcrDocument = useCallback(
    (doc: Omit<OcrDocumentItem, 'id' | 'uploaded_at' | 'uploaded_by'>) => {
      if (!onlyInDemo()) return;
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
      const created: OcrDocumentItem = {
        ...doc,
        id: `ocr-${Date.now()}`,
        uploaded_at: now,
        uploaded_by: 'Perfil 3 · Operativo Ingesta OCR',
      };
      setOcrDocuments((prev) => [created, ...prev]);
      appendAudit('Perfil 3 · Ingesta PDF / OCR', 'Procesó documento con OCR', created.filename, 'submitted', `Regla aplicada: ${created.matched_rule_name}`);
      notify(`OCR completado para ${created.filename} (${Math.round(created.ocr_confidence * 100)}% confianza). Revisa y turna al Perfil 4.`);
    },
    [appendAudit, notify, onlyInDemo],
  );

  const submitOcrForApproval = useCallback(
    (id: string) => {
      if (!onlyInDemo()) return;
      const target = ocrDocuments.find((d) => d.id === id);
      setOcrDocuments((prev) => prev.map((d) => (d.id === id ? { ...d, status: 'pending_approval' } : d)));
      if (target) {
        appendAudit('Perfil 3 · Ingesta PDF / OCR', 'Turnó documento OCR a autorización 4 ojos', target.filename, 'submitted');
      }
      notify('Documento OCR enviado a la bandeja de autorización del Perfil 4.', 'info');
    },
    [appendAudit, notify, ocrDocuments, onlyInDemo],
  );

  const reviewOcrDocument = useCallback(
    (id: string, decision: 'approved' | 'rejected', notes?: string) => {
      if (!onlyInDemo()) return;
      const target = ocrDocuments.find((d) => d.id === id);
      if (!target) return;
      setOcrDocuments((prev) => prev.map((d) => (d.id === id ? { ...d, status: decision, reviewer_notes: notes } : d)));
      if (decision === 'approved') {
        if (target.doc_kind === 'estado_cuenta_pdf') {
          setBankLines((prev) => [
            {
              id: `bnk-ocr-${Date.now()}`,
              date: target.extracted_date,
              description: `[OCR] ${target.extracted_vendor_or_bank}`,
              reference: target.extracted_reference,
              amount: target.extracted_amount,
              type: 'debit',
              match_status: 'suggested',
              matched_entry: 'POL-OCR-AUTO',
              confidence: target.ocr_confidence,
            },
            ...prev,
          ]);
        } else {
          const je: JournalEntry = {
            id: `je-ocr-${Date.now()}`,
            entry_number: `POL-OCR-${String(journalEntries.length + 1).padStart(3, '0')}`,
            entry_date: target.extracted_date,
            description: `[OCR Autorizado] ${target.extracted_vendor_or_bank} (${target.filename})`,
            status: 'posted',
            source: 'ai_draft',
            total_debit: target.extracted_amount,
            total_credit: target.extracted_amount,
            currency_code: target.currency,
            lines: [
              { account_code: target.suggested_account_code, account_name: target.suggested_account_name, debit: target.extracted_amount, credit: 0, memo: target.matched_rule_name },
              { account_code: '2010-01', account_name: 'Proveedores Nacionales (Control CxP)', debit: 0, credit: target.extracted_amount, memo: target.extracted_reference },
            ],
          };
          setJournalEntries((prev) => [je, ...prev]);
          setExtraPostedEntries((prev) => [...prev, je]);
        }
        appendAudit('Perfil 4 · Autorizador Único', 'Autorizó registro OCR del Perfil 3', target.filename, 'approved', notes);
        notify(`Documento OCR ${target.filename} autorizado y aplicado en contabilidad/bancos.`);
      } else {
        appendAudit('Perfil 4 · Autorizador Único', 'Rechazó documento OCR del Perfil 3', target.filename, 'rejected', notes || 'Observación de auditoría');
        notify(`Documento OCR ${target.filename} rechazado y devuelto al Perfil 3.`, 'warning');
      }
    },
    [appendAudit, journalEntries.length, notify, ocrDocuments, onlyInDemo],
  );

  const proposeAutoRule = useCallback(
    (prop: Omit<RuleChangeProposal, 'id' | 'created_at' | 'proposed_by' | 'status'>) => {
      if (!onlyInDemo()) return;
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16);
      const created: RuleChangeProposal = {
        ...prop,
        id: `rprop-${Date.now()}`,
        created_at: now,
        proposed_by: 'Perfil 2 · Configurador Autoclasificación',
        status: 'pending_approval',
      };
      setRuleProposals((prev) => [created, ...prev]);
      appendAudit('Perfil 2 · Autoclasificación', 'Propuso regla de autoclasificación bulk', created.rule_name, 'submitted', `Patrón: ${created.match_pattern}`);
      notify(`Regla "${created.rule_name}" enviada al Perfil 4 para autorización.`);
    },
    [appendAudit, notify, onlyInDemo],
  );

  const reviewRuleProposal = useCallback(
    (id: string, decision: 'approved' | 'rejected', notes?: string) => {
      if (!onlyInDemo()) return;
      const target = ruleProposals.find((r) => r.id === id);
      if (!target) return;
      setRuleProposals((prev) => prev.map((r) => (r.id === id ? { ...r, status: decision, reviewer_notes: notes } : r)));
      if (decision === 'approved') {
        setXmlRules((prev) => [
          {
            id: `rule-ap-${Date.now()}`,
            name: target.rule_name,
            match_keyword: target.match_pattern,
            target_account: target.target_account,
            auto_approve: false,
            is_active: true,
          },
          ...prev,
        ]);
        appendAudit('Perfil 4 · Autorizador Único', 'Autorizó y activó regla del Perfil 2', target.rule_name, 'approved', notes);
        notify(`Regla "${target.rule_name}" autorizada y activada en el motor de autoclasificación.`);
      } else {
        appendAudit('Perfil 4 · Autorizador Único', 'Rechazó regla propuesta por Perfil 2', target.rule_name, 'rejected', notes || 'Requiere ajuste de cuenta');
        notify(`Regla "${target.rule_name}" rechazada y devuelta al Perfil 2.`, 'warning');
      }
    },
    [appendAudit, notify, onlyInDemo, ruleProposals],
  );

  const setFichaValidation = useCallback(
    (fichaId: string, record: FichaValidationRecord) => {
      const updated = saveValidationOverride(fichaId, record);
      setValidations(updated);
      notify(`Validación de ${fichaId} guardada (${record.status}).`);
    },
    [notify],
  );

  const value: AppContextValue = {
    apiConfig,
    updateApiConfig,
    reading,
    syncs,
    signOut,
    asking,
    accessAfter,
    liveSyncing,
    listReads,
    counted,
    syncFromLiveApi,
    entities,
    activeEntity,
    setActiveEntityId,
    accounts,
    addAccount,
    updateAccount,
    archiveAccount,
    journalEntries,
    addJournalEntry,
    postJournalEntry,
    reverseJournalEntry,
    voidJournalEntry,
    trialBalance,
    closeStatus,
    resolveBlockerDemo,
    runPeriodClose,
    bankAccounts,
    bankLines,
    matchBankLine,
    autoMatchBankLines,
    importBankLines,
    customers,
    addCustomer,
    vendors,
    addVendor,
    invoices,
    addInvoice,
    stampInvoiceCfdi,
    postInvoice,
    recordInvoicePayment,
    voidInvoice,
    bills,
    addBill,
    approveBill,
    recordBillPayment,
    cfdiPreRegs,
    uploadCfdiXml,
    resolveCfdiPreReg,
    processCfdiPreReg,
    bulkApproveCfdiPreRegs,
    xmlRules,
    addXmlRule,
    deleteXmlRule,
    xmlBatches,
    executeXmlBatch,
    payrollRuns,
    payPeriods,
    employees,
    advancePayrollRun,
    markPayrollPaid,
    createPayrollRun,
    addEmployee,
    terminateEmployee,
    generatePayrollFiling,
    fixedAssets,
    addFixedAsset,
    runMonthlyDepreciation,
    inventoryItems,
    aiDrafts,
    resolveAiDraft,
    aiQuestions,
    aiPrecedents,
    answerAiQuestion,
    dismissAiQuestion,
    integrations,
    testIntegration,
    webhooks,
    addWebhook,
    deleteWebhook,
    testWebhook,
    retryWebhookDelivery,
    anchors,
    commitPeriodBlockchain,
    anchorBitcoinNow,
    activeProfileId,
    activeProfile,
    setActiveProfileId,
    ocrDocuments,
    uploadOcrDocument,
    submitOcrForApproval,
    reviewOcrDocument,
    ruleProposals,
    proposeAutoRule,
    reviewRuleProposal,
    auditLog,
    validations,
    setFichaValidation,
    commandPaletteOpen,
    setCommandPaletteOpen,
    notify,
  };

  return (
    <AppContext.Provider value={value}>
      {children}
      <Snackbar
        key={toast.number}
        open={toast.open}
        autoHideDuration={4400}
        // The click that raises a notice is also a click away from the one before: it must not take the new one down.
        onClose={(_, reason) => { if (reason !== 'clickaway') setToast((t) => ({ ...t, open: false })); }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        <Alert
          onClose={() => setToast((t) => ({ ...t, open: false }))}
          severity={toast.severity}
          variant="filled"
          sx={{ borderRadius: 2, fontWeight: 600 }}
        >
          {toast.message}
        </Alert>
      </Snackbar>
    </AppContext.Provider>
  );
};
