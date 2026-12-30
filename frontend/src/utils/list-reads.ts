/** The lists a page shows, counts or adds up. */
export type ListName =
  | 'entities' | 'accounts' | 'entries' | 'customers' | 'vendors' | 'invoices' | 'bills' | 'preRegs' | 'rules' | 'employees'
  | 'payPeriods' | 'drafts' | 'questions' | 'webhooks' | 'integrations' | 'close'
  // With real data the console never asks for these: no page may count them.
  | 'bankLines' | 'batches' | 'payrollRuns' | 'assets' | 'inventory' | 'precedents' | 'anchors' | 'ocr' | 'proposals' | 'auditLog';

/** How much of a list the last sync read. One that is not here was not read. */
export type ListReads = Partial<Record<ListName, 'whole' | 'partial' | 'failed'>>;

/** Whether rows of that list came with the last sync, all of them or a part. */
export const wasRead = (read: ListReads[ListName]): boolean => read === 'whole' || read === 'partial';

/** The lists the console asks the API for, as a person calls them. */
const NAMES: Partial<Record<ListName, string>> = {
  entities: 'entidades',
  accounts: 'catálogo de cuentas',
  entries: 'pólizas',
  customers: 'clientes',
  vendors: 'proveedores',
  invoices: 'facturas de clientes',
  bills: 'facturas de proveedores',
  preRegs: 'CFDI recibidos',
  rules: 'reglas XML',
  employees: 'colaboradores',
  payPeriods: 'periodos de nómina',
  drafts: 'borradores de IA',
  questions: 'aclaraciones',
  webhooks: 'webhooks',
  integrations: 'integraciones',
  close: 'diagnóstico de cierre',
};

/** After the session ended: none of what the console asks for is known. */
export const NOTHING_READ: ListReads = Object.fromEntries(Object.keys(NAMES).map((list) => [list, 'failed']));

const ROUTES: Partial<Record<ListName, string>> = {
  entities: '/v1/portfolio',
  accounts: '/v1/accounts',
  entries: '/v1/journal-entries',
  customers: '/v1/customers',
  vendors: '/v1/vendors',
  invoices: '/v1/invoices',
  bills: '/v1/bills',
  preRegs: '/v1/xml/pre-registrations',
  rules: '/v1/xml/processing-rules',
  employees: '/v1/payroll/employees',
  payPeriods: '/v1/payroll/pay-periods',
  drafts: '/v1/ai/drafts',
  questions: '/v1/ai/questions',
  webhooks: '/v1/webhooks',
  integrations: '/v1/admin/integrations',
  close: '/v1/fiscal-periods',
};

/** What the API asks of whoever reads each list, as its catalog of routes says. */
const NEEDS: Partial<Record<ListName, string[]>> = {
  entities: ['accounts:read', 'journal_entries:read'],
  accounts: ['accounts:read'],
  entries: ['journal_entries:read'],
  customers: ['invoices:read'],
  vendors: ['bills:read'],
  invoices: ['invoices:read'],
  bills: ['bills:read'],
  preRegs: ['bills:read'],
  rules: ['settings:manage'],
  employees: ['payroll:read'],
  payPeriods: ['payroll:read'],
  drafts: ['journal_entries:read'],
  questions: ['journal_entries:read'],
  webhooks: ['settings:manage'],
  integrations: ['settings:manage'],
  close: ['accounts:read', 'periods:close'],
};

/**
 * The lists that go with a route when it is refused: the one it reads, whole or one row of it, and those that need the
 * permission it needs. Of a route that needs several, the refusal does not say which one is missing.
 */
export const listsOfRoute = (path: string, permissions: readonly string[] = []): ListName[] =>
  (Object.keys(ROUTES) as ListName[]).filter(
    (list) => path === ROUTES[list] || path.startsWith(`${ROUTES[list]}/`) || (permissions.length === 1 && NEEDS[list]?.includes(permissions[0])),
  );

/** What to call a list in a sentence. */
export const nameOf = (list: ListName): string => NAMES[list] ?? list;

/**
 * MNE-001-1440: how a route bounds its answer. `paged` says how many there are; `whole` has no limit; a number
 * is the most it gives without saying whether there are more.
 */
export type Bound = 'paged' | 'whole' | number;

/** What an answer of the API says of its list. It is whole only when that is proved: one as long as its limit may be the first part of more. */
export const readOf = (res: { ok: boolean; data: unknown }, bound: Bound): 'whole' | 'partial' | 'failed' => {
  const body = res.data as { data?: unknown; pagination?: { total_count?: unknown }; meta?: { omitted?: { unresolved?: unknown } } } | null;
  if (!res.ok || !Array.isArray(body?.data)) return 'failed';
  if (Number(body.meta?.omitted?.unresolved ?? 0) > 0) return 'partial';
  if (bound === 'whole') return 'whole';
  const read = body.data.length;
  return (bound === 'paged' ? Number(body.pagination?.total_count ?? NaN) <= read : read < bound) ? 'whole' : 'partial';
};

/** What is said of the lists that were not read whole: an empty table reads the same whether there is nothing or the read failed. */
export const unreadNotices = (reads: ListReads): { failed: string; partial: string } => {
  const named = (read: 'failed' | 'partial') =>
    (Object.keys(NAMES) as ListName[]).filter((list) => reads[list] === read).map((list) => NAMES[list]).join(', ');
  const [failed, partial] = [named('failed'), named('partial')];
  return {
    failed: failed && `No se pudo leer: ${failed}. Que no aparezca nada ahí no quiere decir que no haya.`,
    partial: partial && `Lectura incompleta: ${partial}. Se ve sólo una parte, y por eso no se cuenta.`,
  };
};

/** Of the drafts of the AI, when they were not read whole. Neither how many await a signature nor that none does is known then. */
export const draftsUnread = (read: ListReads['drafts']): string =>
  read === 'partial'
    ? 'Los borradores de IA se leyeron sólo en parte, los más recientes: puede haber más pendientes de firma que aquí no se ven.'
    : 'No se leyeron los borradores de IA: no se sabe si hay pendientes de firma.';
