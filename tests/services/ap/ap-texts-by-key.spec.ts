/**
 * MNE-001-733 (#1369), src/services/ap: what `ap reconcile` says of each item
 * and refuses, and what the opening says while it turns the open documents of
 * the vendors into bills, are keys of the catalogue.
 *
 * Each site is driven here with synthetic rows. What it prints in Spanish is
 * compared with `tests/fixtures/ap/ap-texts-es.json`, recorded by this same
 * spec on the code before the change, so the Spanish twin is what the site
 * printed, byte for byte.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { query } from '../../../src/database/connection.js';
import { t, type Language } from '../../../src/i18n/index.js';
import {
  localizeOpeningReport,
  type OpeningDocument,
  type OpeningPlan,
} from '../../../src/services/accounting/opening-balance.js';
import { apReconcile, itemIn, type PartidaConciliatoria } from '../../../src/services/ap/ap-controls.js';
import {
  planOpeningBills,
  writeOpeningBills,
  type ExistingBill,
  type OpeningBillsContext,
} from '../../../src/services/ap/opening-bills.js';
import { AppError } from '../../../src/utils/errors.js';

const VENDOR = 'Papelera del Centro';

/** A text in both languages: the English is what `message` and `detalle` carry. */
interface Said { en: string; es: string }

async function refusal(act: () => unknown): Promise<Said> {
  const error = await Promise.resolve().then(act).then(() => undefined, (e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error(`expected a refusal, got ${String(error)}`);
  return { en: error.message, es: error.localized('es') };
}

// ---- ap reconcile ----------------------------------------------------

interface Books { manual?: { amount: string; description: string | null }; unposted?: Record<string, unknown>; dead?: { vendor: string | null } }

/** The books of one reconciliation: a control that owes 1,000.00 and the one item under test. */
function books(b: Books): void {
  const manual = b.manual && {
    entry_number: 'PD-2', entry_date: new Date(2026, 2, 20), created_by: 'u-1', total_amount: b.manual.amount, total_entries: 1, ...b.manual,
  };
  const dead = b.dead && {
    bill_number: 'B-3', fecha: '2026-03-05', status: 'void', proveedor: b.dead.vendor, journal_entry_id: 'je-3', entry_number: 'PD-3',
    fecha_asiento: '2026-03-06',
  };
  const rowsOf = (sql: string): unknown[] => {
    if (sql.includes('FROM account_roles')) return [{ id: 'a-2110', code: '2110', name: 'Payable' }];
    if (/AS balance\s+FROM accounts a/.test(sql)) return [{ account_id: 'a-2110', balance: '-1000.0000' }];
    // The report layer answers both movements: the net of a dead bill's entry, asked by id, and the manual entries.
    if (/AS total_entries/.test(sql)) {
      if (/AND je\.id = ANY/.test(sql)) return [{ journal_entry_id: 'je-3', amount: '-300.0000' }];
      return manual ? [manual] : [];
    }
    if (sql.includes('FROM users')) return [{ id: 'u-1', email: 'ana@example.test' }];
    if (sql.includes('AS estado_asiento')) return b.unposted ? [b.unposted] : [];
    if (sql.includes('AS fecha_asiento')) return dead ? [dead] : [];
    return [];
  };
  (query as unknown as Mock).mockImplementation((sql: string) => Promise.resolve({ rows: rowsOf(sql) }));
}

async function item(type: PartidaConciliatoria['tipo'], b: Books, explain: boolean): Promise<Said> {
  books(b);
  const found = (await apReconcile('ent-1', { asOf: '2026-03-31', explain })).partidas.find((x) => x.tipo === type)!;
  const read = (language: Language) => {
    const shown = itemIn(found, language);
    return type === 'residuo' ? `${shown.referencia}: ${shown.detalle}` : shown.detalle;
  };
  expect(read('en')).toBe(type === 'residuo' ? `${found.referencia}: ${found.detalle}` : found.detalle);
  return { en: read('en'), es: read('es') };
}

const UNPOSTED = { bill_number: 'B-9', fecha: '2026-03-10', status: 'approved', saldo: '116.0000', total: '116.0000', grupos: 1 };
const unposted = (vendor: string | null, entryStatus: string | null) => ({ unposted: { ...UNPOSTED, proveedor: vendor, estado_asiento: entryStatus } });

// ---- the opening ------------------------------------------------------

const document = (p: Partial<OpeningDocument> = {}): OpeningDocument => ({
  documento: 'F-1', cuenta: '201-001', contraparte: VENDOR, fecha: '2025-12-01', importe: '11600.00', ivaRate: '0', ...p,
});
const planOf = (...docs: OpeningDocument[]): Pick<OpeningPlan, 'lines' | 'control'> => ({
  lines: docs.map((d) => ({ code: d.cuenta, accountId: 'a-1', debit: null, credit: d.importe, description: d.documento, documento: d })),
  control: [...new Set(docs.map((d) => d.cuenta))].map((code) => ({
    code, name: code, kind: 'cxp' as const, residual: '0', detalle: '0', documentos: 1, cubierto: true,
  })),
});
const CONTEXT: OpeningBillsContext = {
  payableRoleCode: '201-001', pendingIvaCode: '118-001', functionalCurrency: 'MXN', ivaPolicy: 'require_rate', existing: [], stale: [],
};
const HELD: ExistingBill = {
  id: 'b-1', vendor_invoice_number: 'F-1', vendor_name: VENDOR, vendor_rfc: null, cfdi_uuid: 'UUID-1', status: 'approved',
  amount_paid: '0', from_reversed_opening: false,
};

function finding(rule: string, docs: OpeningDocument[], ctx: Partial<OpeningBillsContext> = {}): Promise<Said> {
  const planned = planOpeningBills(planOf(...docs), { ...CONTEXT, ...ctx });
  const read = (language: Language) =>
    localizeOpeningReport(planned, (key, params) => t(key, params, language)).findings.find((f) => f.regla === rule)!.mensaje;
  return Promise.resolve({ en: read('en'), es: read('es') });
}

/** A bill of the reversed opening moves between the plan and the write. */
function changedMeanwhile(write: 'takeover' | 'void'): Promise<Said> {
  const [draft] = planOpeningBills(planOf(document()), CONTEXT).drafts;
  const client = {
    query: vi.fn((sql: string) =>
      Promise.resolve(/UPDATE bills/.test(sql) ? { rows: [], rowCount: 0 } : { rows: [{ id: 'v-1' }], rowCount: 1 })
    ),
  };
  return refusal(() =>
    writeOpeningBills(
      client as unknown as Parameters<typeof writeOpeningBills>[0], 'ent-1', 'usr-1', 'je-1',
      write === 'takeover' ? { drafts: [{ ...draft, replacesId: 'b-1' }], voids: [] } : { drafts: [], voids: ['b-1'] }
    )
  );
}

const SITES: ReadonlyArray<readonly [name: string, act: () => Promise<Said>]> = [
  ['reconcile, a cut date that is no date', () => refusal(() => apReconcile('ent-1', { asOf: new Date(Number.NaN) }))],
  ['reconcile, a cut date not in the calendar', () => refusal(() => apReconcile('ent-1', { asOf: '2026-02-30' }))],
  ['reconcile, no account with the payable role', () => refusal(() => apReconcile('ent-1', { asOf: '2026-03-31' }))],
  ['manual entry, short', () => item('asiento-manual', { manual: { amount: '-750', description: null } }, false)],
  ['manual entry, short, described', () => item('asiento-manual', { manual: { amount: '-750', description: 'Ajuste' } }, false)],
  ['manual entry that credits', () => item('asiento-manual', { manual: { amount: '-750', description: null } }, true)],
  ['manual entry that debits, described', () => item('asiento-manual', { manual: { amount: '200', description: 'Ajuste' } }, true)],
  ['manual entry that nets to zero', () => item('asiento-manual', { manual: { amount: '0', description: null } }, true)],
  ['bill without an entry, short', () => item('gasto-sin-asiento', unposted(VENDOR, null), false)],
  ['bill with a draft entry', () => item('gasto-sin-asiento', unposted(VENDOR, 'draft'), true)],
  ['bill of a vendor without a name', () => item('gasto-sin-asiento', unposted(null, 'draft'), false)],
  ['live entry of a dead bill, short', () => item('asiento-sin-gasto', { dead: { vendor: VENDOR } }, false)],
  ['live entry of a dead bill', () => item('asiento-sin-gasto', { dead: { vendor: null } }, true)],
  ['residue, short', () => item('residuo', {}, false)],
  ['residue', () => item('residuo', {}, true)],
  ['opening, no account has the payable role', () => finding('APE-CXP-SIN-ROL', [document()], { payableRoleCode: null })],
  ['opening, documents outside the role', () => finding('APE-CXP-FUERA-DEL-ROL', [document()], { payableRoleCode: '2110' })],
  ['opening, a balance in the entity\'s favour', () => finding('APE-CXP-SALDO-DEUDOR', [document({ importe: '-250.00' })])],
  ['opening, a rate nobody reads', () => finding('APE-CXP-TASA-INVALIDA', [document({ ivaRate: '16%' })])],
  ['opening, no rate', () => finding('APE-CXP-SIN-TASA', [document({ ivaRate: undefined })])],
  ['opening, a number already taken', () => finding('APE-CXP-FOLIO-TOMADO', [document()], { existing: [HELD] })],
  ['opening, a UUID already taken', () => finding('APE-CXP-FOLIO-TOMADO', [document({ documento: 'F-2', uuid: 'uuid-1' })], { existing: [HELD] })],
  ['opening, a rate assumed', () =>
    finding('APE-CXP-TASA-SUPUESTA', [document({ ivaRate: undefined }), document({ documento: 'F-2', ivaRate: undefined })], { ivaPolicy: 'assume_zero_rate' })],
  ['opening, pending VAT without its role', () => finding('APE-CXP-IVA-SIN-SALDO', [document({ ivaRate: '0.16' })], { pendingIvaCode: null })],
  ['opening, pending VAT not parked', () => finding('APE-CXP-IVA-SIN-SALDO', [document({ ivaRate: '0.16' })])],
  ['opening, bills the reload no longer brings', () =>
    finding('APE-CXP-ANULA-HUERFANAS', [document({ documento: 'F-9' })], {
      stale: [
        { id: 'b-1', vendor_invoice_number: 'F-1', vendor_name: VENDOR },
        { id: 'b-2', vendor_invoice_number: 'F-2', vendor_name: 'Acme Inc' },
      ],
    })],
  ['opening, a bill that changed meanwhile', () => changedMeanwhile('takeover')],
  ['opening, a bill to void that changed meanwhile', () => changedMeanwhile('void')],
];

beforeEach(() => {
  (query as unknown as Mock).mockResolvedValue({ rows: [] });
});

describe('MNE-001-733 · the Spanish is what each site printed before', () => {
  it('matches the texts recorded on the base', async () => {
    const texts: Record<string, string> = {};
    for (const [name, act] of SITES) {
      (query as unknown as Mock).mockResolvedValue({ rows: [] });
      texts[name] = (await act()).es;
    }
    await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot('../../fixtures/ap/ap-texts-es.json');
  });
});

describe('MNE-001-733 · the English comes from the catalogue', () => {
  it.each(SITES)('%s', async (_name, act) => {
    const { en, es } = await act();
    expect(en).not.toBe(es);
    // The vendor, the description of the entry and the account role are typed as they are.
    const prose = en.replace(VENDOR, '').replace('Ajuste', '').replace(/\w+_\w+/g, '');
    expect(judgeLanguage(prose).spanish, en).toBe(false);
  });
});
