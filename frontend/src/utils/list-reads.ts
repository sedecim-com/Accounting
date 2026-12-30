/** The lists a page shows, counts or adds up. */
export type ListName =
  | 'entities' | 'accounts' | 'entries' | 'customers' | 'vendors' | 'invoices' | 'bills' | 'preRegs' | 'rules' | 'employees'
  | 'payPeriods' | 'drafts' | 'questions' | 'webhooks' | 'integrations' | 'close'
  // With real data the console never asks for these: no page may count them.
  | 'bankLines' | 'batches' | 'payrollRuns' | 'assets' | 'inventory' | 'precedents' | 'anchors' | 'ocr' | 'proposals' | 'auditLog';

/** How much of a list the last sync read. One that is not here was not read. */
export type ListReads = Partial<Record<ListName, 'whole' | 'partial' | 'failed'>>;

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
