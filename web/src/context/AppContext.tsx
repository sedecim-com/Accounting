import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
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
  executeMnemosineRequest,
  generateIdempotencyKey,
  type ApiConfig,
} from '@/services/mnemosine-api';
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

interface ToastState {
  open: boolean;
  message: string;
  severity: 'success' | 'info' | 'warning' | 'error';
}

interface AppContextValue {
  apiConfig: ApiConfig;
  updateApiConfig: (patch: Partial<ApiConfig>) => void;
  liveSyncing: boolean;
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
  bankLines: BankStatementLine[];
  matchBankLine: (id: string, entryRef: string) => void;
  autoMatchBankLines: () => Promise<void>;
  importBankLines: (lines: Omit<BankStatementLine, 'id'>[]) => void;
  customers: CustomerParty[];
  addCustomer: (c: Omit<CustomerParty, 'id'>) => Promise<void>;
  vendors: VendorParty[];
  addVendor: (v: Omit<VendorParty, 'id'>) => Promise<void>;
  invoices: CustomerInvoice[];
  addInvoice: (inv: Omit<CustomerInvoice, 'id' | 'invoice_number'>) => Promise<void>;
  stampInvoiceCfdi: (id: string) => Promise<void>;
  postInvoice: (id: string) => Promise<void>;
  recordInvoicePayment: (id: string, amount: number) => Promise<void>;
  voidInvoice: (id: string) => Promise<void>;
  bills: VendorBill[];
  addBill: (bill: Omit<VendorBill, 'id' | 'bill_number'>) => Promise<void>;
  approveBill: (id: string) => Promise<void>;
  recordBillPayment: (id: string, amount: number) => Promise<void>;
  cfdiPreRegs: CfdiPreRegistration[];
  uploadCfdiXml: (xmlText: string) => Promise<void>;
  resolveCfdiPreReg: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  processCfdiPreReg: (id: string) => Promise<void>;
  bulkApproveCfdiPreRegs: () => Promise<void>;
  xmlRules: XmlProcessingRule[];
  addXmlRule: (rule: Omit<XmlProcessingRule, 'id'>) => Promise<void>;
  deleteXmlRule: (id: string) => Promise<void>;
  xmlBatches: XmlProcessingBatch[];
  executeXmlBatch: (id: string) => Promise<void>;
  payrollRuns: PayrollRun[];
  employees: EmployeeRecord[];
  advancePayrollRun: (id: string) => Promise<void>;
  markPayrollPaid: (id: string) => Promise<void>;
  createPayrollRun: (periodLabel: string, jurisdiction: 'MX' | 'US') => Promise<void>;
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

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [apiConfig, setApiConfig] = useState<ApiConfig>(() => {
    try {
      const saved = localStorage.getItem('mnemosine_api_config_v1');
      if (saved) return JSON.parse(saved) as ApiConfig;
    } catch {
      // ignore
    }
    const isRemoteHost =
      typeof window !== 'undefined' &&
      !['localhost', '127.0.0.1'].includes(window.location.hostname);
    return {
      mode: 'demo',
      baseUrl: isRemoteHost ? '' : 'http://localhost:3000',
      token: '',
      entityId: DEMO_ENTITIES[0].entity_id,
      language: 'es-MX',
      useGatewayCookie: false,
    };
  });

  const [liveSyncing, setLiveSyncing] = useState(false);
  const [entities, setEntities] = useState<PortfolioEntity[]>(DEMO_ENTITIES);
  const [accounts, setAccounts] = useState<AccountItem[]>(DEMO_ACCOUNTS);
  const [journalEntries, setJournalEntries] = useState<JournalEntry[]>(DEMO_JOURNAL_ENTRIES);
  const [extraPostedEntries, setExtraPostedEntries] = useState<JournalEntry[]>([]);
  const [closeStatus, setCloseStatus] = useState<PeriodCloseStatus>(DEMO_CLOSE_STATUS);
  const [bankLines, setBankLines] = useState<BankStatementLine[]>(DEMO_BANK_LINES);
  const [customers, setCustomers] = useState<CustomerParty[]>(DEMO_CUSTOMERS);
  const [vendors, setVendors] = useState<VendorParty[]>(DEMO_VENDORS);
  const [invoices, setInvoices] = useState<CustomerInvoice[]>(DEMO_INVOICES);
  const [bills, setBills] = useState<VendorBill[]>(DEMO_BILLS);
  const [cfdiPreRegs, setCfdiPreRegs] = useState<CfdiPreRegistration[]>(DEMO_CFDI_PRE);
  const [xmlRules, setXmlRules] = useState<XmlProcessingRule[]>(DEMO_XML_RULES);
  const [xmlBatches, setXmlBatches] = useState<XmlProcessingBatch[]>(DEMO_XML_BATCHES);
  const [payrollRuns, setPayrollRuns] = useState<PayrollRun[]>(DEMO_PAYROLL_RUNS);
  const [employees, setEmployees] = useState<EmployeeRecord[]>(DEMO_EMPLOYEES);
  const [fixedAssets, setFixedAssets] = useState<FixedAssetItem[]>(DEMO_FIXED_ASSETS);
  const [inventoryItems] = useState<InventoryItem[]>(DEMO_INVENTORY);
  const [aiDrafts, setAiDrafts] = useState<AiDraftItem[]>(DEMO_AI_DRAFTS);
  const [aiQuestions, setAiQuestions] = useState<AiQuestionItem[]>(DEMO_AI_QUESTIONS);
  const [aiPrecedents, setAiPrecedents] = useState<AiPrecedentItem[]>(DEMO_AI_PRECEDENTS);
  const [integrations, setIntegrations] = useState<AdminIntegrationItem[]>(DEMO_INTEGRATIONS);
  const [webhooks, setWebhooks] = useState<WebhookSubscription[]>(DEMO_WEBHOOKS);
  const [anchors, setAnchors] = useState<BlockchainAnchorItem[]>(DEMO_BLOCKCHAIN_ANCHORS);
  const [activeProfileId, setActiveProfileIdState] = useState<UserProfileId>(() => {
    const saved = localStorage.getItem('mnemosine_user_profile_v1') as UserProfileId | null;
    return saved || 'completo';
  });
  const [ocrDocuments, setOcrDocuments] = useState<OcrDocumentItem[]>(DEMO_OCR_DOCUMENTS);
  const [ruleProposals, setRuleProposals] = useState<RuleChangeProposal[]>(DEMO_RULE_PROPOSALS);
  const [auditLog, setAuditLog] = useState<AuditDecisionLog[]>(DEMO_AUDIT_LOG);
  const [validations, setValidations] = useState<Record<string, FichaValidationRecord>>(() => loadValidationOverrides());
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [toast, setToast] = useState<ToastState>({ open: false, message: '', severity: 'info' });

  const notify = useCallback((message: string, severity: ToastState['severity'] = 'success') => {
    setToast({ open: true, message, severity });
  }, []);

  const updateApiConfig = useCallback((patch: Partial<ApiConfig>) => {
    setApiConfig((prev) => {
      const next = { ...prev, ...patch };
      localStorage.setItem('mnemosine_api_config_v1', JSON.stringify(next));
      return next;
    });
  }, []);

  const setActiveEntityId = useCallback(
    (id: string) => {
      updateApiConfig({ entityId: id });
    },
    [updateApiConfig],
  );

  const activeEntity = useMemo(
    () => entities.find((e) => e.entity_id === apiConfig.entityId) ?? entities[0],
    [entities, apiConfig.entityId],
  );

  // Dynamically reflect newly posted entries / approved AI drafts into the Trial Balance
  const trialBalance = useMemo<TrialBalanceRow[]>(() => {
    const map = new Map<string, TrialBalanceRow>();
    for (const row of DEMO_TRIAL_BALANCE) {
      map.set(row.account_code, { ...row });
    }
    for (const je of extraPostedEntries) {
      for (const line of je.lines) {
        const existing = map.get(line.account_code);
        if (existing) {
          existing.debit_total += line.debit;
          existing.credit_total += line.credit;
          existing.ending_balance = existing.beginning_balance + existing.debit_total - existing.credit_total;
        } else {
          const acc = accounts.find((a) => a.code === line.account_code);
          map.set(line.account_code, {
            account_code: line.account_code,
            account_name: line.account_name,
            account_type: acc?.account_type ?? 'expense',
            beginning_balance: 0,
            debit_total: line.debit,
            credit_total: line.credit,
            ending_balance: line.debit - line.credit,
          });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) => a.account_code.localeCompare(b.account_code));
  }, [extraPostedEntries, accounts]);

  const syncFromLiveApi = useCallback(async () => {
    if (apiConfig.mode !== 'live') {
      notify('Estás en Modo Demo Sandbox. Activa "API en Vivo" en Conexión y Ajustes para sincronizar con tu servidor.', 'info');
      return;
    }
    setLiveSyncing(true);
    try {
      const [portRes, accRes, jeRes, draftsRes, qRes] = await Promise.all([
        executeMnemosineRequest(apiConfig, 'GET', '/v1/portfolio', undefined, undefined, { includeEntityHeader: false }),
        executeMnemosineRequest(apiConfig, 'GET', '/v1/accounts', undefined, { per_page: '100' }),
        executeMnemosineRequest(apiConfig, 'GET', '/v1/journal-entries', undefined, { per_page: '50' }),
        executeMnemosineRequest(apiConfig, 'GET', '/v1/ai/drafts'),
        executeMnemosineRequest(apiConfig, 'GET', '/v1/ai/questions'),
      ]);

      let synced = 0;
      if (portRes.ok && Array.isArray((portRes.data as { data?: unknown })?.data)) {
        const rows = (portRes.data as { data: PortfolioEntity[] }).data;
        if (rows.length > 0) {
          setEntities(rows);
          synced++;
        }
      }
      if (accRes.ok && Array.isArray((accRes.data as { data?: unknown })?.data)) {
        setAccounts((accRes.data as { data: AccountItem[] }).data);
        synced++;
      }
      if (jeRes.ok && Array.isArray((jeRes.data as { data?: unknown })?.data)) {
        const rows = (jeRes.data as { data: JournalEntry[] }).data;
        setJournalEntries(rows);
        synced++;
      }
      if (draftsRes.ok && Array.isArray((draftsRes.data as { data?: unknown })?.data)) {
        setAiDrafts((draftsRes.data as { data: AiDraftItem[] }).data);
        synced++;
      }
      if (qRes.ok && Array.isArray((qRes.data as { data?: unknown })?.data)) {
        setAiQuestions((qRes.data as { data: AiQuestionItem[] }).data);
        synced++;
      }

      if (synced > 0) {
        notify(`Sincronizado con Mnemosine API (${synced} módulos actualizados).`, 'success');
      } else {
        notify(`No se pudo sincronizar con ${apiConfig.baseUrl}: ${portRes.error || accRes.error || 'verifica token y CORS'}`, 'error');
      }
    } finally {
      setLiveSyncing(false);
    }
  }, [apiConfig, notify]);

  const addAccount = useCallback(
    async (acc: Omit<AccountItem, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/accounts', {
          ...acc,
          entity_id: apiConfig.entityId,
        });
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
                debit_amount: l.debit > 0 ? l.debit.toFixed(2) : null,
                credit_amount: l.credit > 0 ? l.credit.toFixed(2) : null,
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
      setCloseStatus((prev) => {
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
    [notify],
  );

  const runPeriodClose = useCallback(
    async (mode: 'soft' | 'hard') => {
      if (apiConfig.mode === 'live') {
        const endpoint =
          mode === 'soft'
            ? `/v1/fiscal-periods/${closeStatus.period_id}/soft-close`
            : `/v1/fiscal-periods/${closeStatus.period_id}/hard-close`;
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          endpoint,
          { entity_id: apiConfig.entityId },
          undefined,
          { idempotencyKey: generateIdempotencyKey() },
        );
        if (!res.ok) {
          notify(`Error API en cierre: ${res.error}`, 'error');
          return;
        }
      }
      const nextStatus = mode === 'soft' ? 'soft_closed' : 'hard_closed';
      setCloseStatus((prev) => ({ ...prev, period_status: nextStatus }));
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
      setBankLines((prev) =>
        prev.map((l) => (l.id === id ? { ...l, match_status: 'matched', matched_entry: entryRef, confidence: 1 } : l)),
      );
      notify(`Movimiento bancario cotejado con ${entryRef} (MNE-FUN-073).`);
    },
    [notify],
  );

  const importBankLines = useCallback(
    (lines: Omit<BankStatementLine, 'id'>[]) => {
      const created = lines.map((l, idx) => ({ ...l, id: `bnk-imp-${Date.now()}-${idx}` }));
      setBankLines((prev) => [...created, ...prev]);
      notify(`${created.length} movimiento(s) importados al staging bancario sin tocar el mayor (MNE-FUN-066).`, 'info');
    },
    [notify],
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
      const parsed = parseRealCfdiXml(xmlText);
      const uuidMatch = xmlText.match(/UUID="([^"]+)"/i);
      const rfcMatch = xmlText.match(/Emisor[^>]*Rfc="([^"]+)"/i);
      const nombreMatch = xmlText.match(/Emisor[^>]*Nombre="([^"]+)"/i);
      const totalMatch = xmlText.match(/Total="([0-9.]+)"/i);
      const metodoMatch = xmlText.match(/MetodoPago="(PUE|PPD)"/i);
      const tipoMatch = xmlText.match(/TipoDeComprobante="(I|E|P|N)"/i);

      const newPre: CfdiPreRegistration = {
        ...parsed,
        id: `pre-${Date.now()}`,
        uuid: parsed.uuid || uuidMatch?.[1] || generateIdempotencyKey().toUpperCase(),
        tipo_comprobante: parsed.tipo_comprobante || (tipoMatch?.[1] as 'I' | 'E' | 'P' | 'N') || 'I',
        emisor_rfc: parsed.emisor_rfc || rfcMatch?.[1] || 'XAXX010101000',
        emisor_nombre: parsed.emisor_nombre || nombreMatch?.[1] || 'Emisor extraído de XML CFDI 4.0',
        fecha: parsed.fecha || new Date().toISOString().slice(0, 10),
        total: parsed.total ?? (totalMatch ? parseFloat(totalMatch[1]) : 11600),
        moneda: parsed.moneda || 'MXN',
        metodo_pago: parsed.metodo_pago || (metodoMatch?.[1] as 'PUE' | 'PPD') || 'PUE',
        xml_raw: xmlText,
        suggested_account: '6015-01 · Servicios Tecnológicos y Nube',
        classification_reason: 'XML parseado como dato no confiable (nunca instrucción); clasificado en bandeja para revisión humana (MNE-FUN-142).',
        confidence: 0.91,
        status: 'pending',
      };
      setCfdiPreRegs((prev) => [newPre, ...prev]);
      notify(`CFDI ${newPre.uuid.slice(0, 13)}… incorporado a pre-registros para revisión (MNE-FUN-142).`);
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
      setCfdiPreRegs((prev) => prev.map((p) => (p.id === id ? { ...p, status: decision } : p)));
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
        const total = target.lines.reduce((acc, l) => acc + l.debit, 0);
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
        const res = await executeMnemosineRequest(apiConfig, 'PATCH', `/v1/accounts/${id}`, patch);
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
      if (target && Math.abs(target.balance ?? 0) > 0.01) {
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
        const res = await executeMnemosineRequest(apiConfig, 'POST', `/v1/journal-entries/${id}/void`, {});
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

  const autoMatchBankLines = useCallback(async () => {
    if (apiConfig.mode === 'live') {
      const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/bank-accounts/default/auto-match', {});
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
        ? `Auto-cotejo aplicado a ${count} movimiento(s) sugerido(s) (POST /v1/bank-accounts/:id/auto-match).`
        : 'No había movimientos sugeridos pendientes de auto-cotejo.',
      count > 0 ? 'success' : 'info',
    );
  }, [apiConfig, notify]);

  const addCustomer = useCallback(
    async (c: Omit<CustomerParty, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/customers', c);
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
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/vendors', v);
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
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/invoices', inv, undefined, {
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
    [apiConfig, invoices.length, notify],
  );

  const recordInvoicePayment = useCallback(
    async (id: string, amount: number) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          `/v1/invoices/${id}/payments`,
          { amount, payment_date: new Date().toISOString().slice(0, 10) },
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
          const nextBal = Math.max(0, Number((i.balance_due - amount).toFixed(2)));
          return { ...i, balance_due: nextBal, status: nextBal === 0 ? 'paid' : 'partial' };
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
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/bills', bill, undefined, {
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
    [apiConfig, bills.length, notify],
  );

  const recordBillPayment = useCallback(
    async (id: string, amount: number) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(
          apiConfig,
          'POST',
          '/v1/bills/payments',
          { bill_id: id, amount, payment_date: new Date().toISOString().slice(0, 10) },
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
          const nextBal = Math.max(0, Number((b.balance_due - amount).toFixed(2)));
          return { ...b, balance_due: nextBal, status: nextBal === 0 ? 'paid' : b.status };
        }),
      );
      notify('Pago a proveedor aplicado y saldo CxP actualizado (POST /v1/bills/payments).');
    },
    [apiConfig, notify],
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
      const base = Number((item.total / 1.16).toFixed(2));
      const iva = Number((item.total - base).toFixed(2));
      const ivaAcc = item.metodo_pago === 'PUE' ? { code: '1180-01', name: 'IVA Acreditable Pagado' } : { code: '1190-01', name: 'IVA Pendiente de Acreditar (PPD)' };
      const je: JournalEntry = {
        id: `je-cfdi-${Date.now()}`,
        entry_number: `POL-CFDI-${String(journalEntries.length + 1).padStart(3, '0')}`,
        entry_date: item.fecha,
        description: `CFDI ${item.uuid.slice(0, 8)} · ${item.emisor_nombre} (${item.metodo_pago})`,
        status: 'posted',
        source: 'cfdi',
        total_debit: item.total,
        total_credit: item.total,
        currency_code: item.moneda,
        lines: [
          { account_code: '6015-01', account_name: 'Servicios Tecnológicos y Nube', debit: base, credit: 0 },
          { account_code: ivaAcc.code, account_name: ivaAcc.name, debit: iva, credit: 0 },
          { account_code: '2010-01', account_name: 'Proveedores Nacionales (Control CxP)', debit: 0, credit: item.total },
        ],
      };
      setJournalEntries((prev) => [je, ...prev]);
      setExtraPostedEntries((prev) => [...prev, je]);
      notify(`CFDI procesado en libro mayor como ${je.entry_number} (${item.metodo_pago} -> ${ivaAcc.code}).`);
    },
    [apiConfig, cfdiPreRegs, journalEntries.length, notify],
  );

  const bulkApproveCfdiPreRegs = useCallback(async () => {
    const pendingIds = cfdiPreRegs.filter((p) => p.status === 'pending').map((p) => p.id);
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
    setCfdiPreRegs((prev) => prev.map((p) => (p.status === 'pending' ? { ...p, status: 'approved' } : p)));
    notify(`${pendingIds.length} pre-registro(s) CFDI aprobados en lote (POST /v1/xml/pre-registrations/bulk).`);
  }, [apiConfig, cfdiPreRegs, notify]);

  const addXmlRule = useCallback(
    async (rule: Omit<XmlProcessingRule, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/xml/processing-rules', rule);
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
    async (periodLabel: string, jurisdiction: 'MX' | 'US') => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/payroll/pay-runs', {
          period_label: periodLabel,
          jurisdiction,
        });
        if (!res.ok) {
          notify(`Error API al crear corrida: ${res.error}`, 'error');
          return;
        }
      }
      const staff = employees.filter((e) => e.country_code === jurisdiction && e.status === 'active');
      const gross = Math.round(staff.reduce((s, e) => s + e.annual_salary / 24, 0)) || 95000;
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
    [apiConfig, employees, notify],
  );

  const addEmployee = useCallback(
    async (emp: Omit<EmployeeRecord, 'id'>) => {
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/payroll/employees', emp);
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
      const endpointMap: Record<string, string> = {
        SUA: '/v1/payroll/sua',
        'IMSS-IDSE': '/v1/payroll/imss-idse/batch',
        'Form-941': '/v1/payroll/form-941',
        'Form-940': '/v1/payroll/form-940',
        'W-2': '/v1/payroll/w2',
        NACHA: '/v1/payroll/nacha',
      };
      const path = endpointMap[filingType] || '/v1/payroll/tax-filings';
      if (apiConfig.mode === 'live') {
        const res = await executeMnemosineRequest(apiConfig, 'POST', path, {});
        if (!res.ok) {
          notify(`Error API generando ${filingType}: ${res.error}`, 'error');
          return;
        }
      }
      notify(`Archivo de presentación ${filingType} preparado (${path}). Revisa antes de carga manual.`);
    },
    [apiConfig, notify],
  );

  const addFixedAsset = useCallback(
    (asset: Omit<FixedAssetItem, 'id'>) => {
      setFixedAssets((prev) => [{ ...asset, id: `fa-${Date.now()}` }, ...prev]);
      notify(`Activo ${asset.asset_code} agregado en seguimiento (en producción usar CLI: mnemosine asset create).`);
    },
    [notify],
  );

  const runMonthlyDepreciation = useCallback(async () => {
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
  }, [activeEntity.currency, fixedAssets, journalEntries.length, notify]);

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
      const res = await executeMnemosineRequest(apiConfig, 'POST', '/v1/admin/blockchain/commit-period', {
        entity_id: apiConfig.entityId,
        period_id: closeStatus.period_id,
      });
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
    [appendAudit, notify],
  );

  const submitOcrForApproval = useCallback(
    (id: string) => {
      const target = ocrDocuments.find((d) => d.id === id);
      setOcrDocuments((prev) => prev.map((d) => (d.id === id ? { ...d, status: 'pending_approval' } : d)));
      if (target) {
        appendAudit('Perfil 3 · Ingesta PDF / OCR', 'Turnó documento OCR a autorización 4 ojos', target.filename, 'submitted');
      }
      notify('Documento OCR enviado a la bandeja de autorización del Perfil 4.', 'info');
    },
    [appendAudit, notify, ocrDocuments],
  );

  const reviewOcrDocument = useCallback(
    (id: string, decision: 'approved' | 'rejected', notes?: string) => {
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
    [appendAudit, journalEntries.length, notify, ocrDocuments],
  );

  const proposeAutoRule = useCallback(
    (prop: Omit<RuleChangeProposal, 'id' | 'created_at' | 'proposed_by' | 'status'>) => {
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
    [appendAudit, notify],
  );

  const reviewRuleProposal = useCallback(
    (id: string, decision: 'approved' | 'rejected', notes?: string) => {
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
    [appendAudit, notify, ruleProposals],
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
    liveSyncing,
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
        open={toast.open}
        autoHideDuration={4400}
        onClose={() => setToast((t) => ({ ...t, open: false }))}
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
