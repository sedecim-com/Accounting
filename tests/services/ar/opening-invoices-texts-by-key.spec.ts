/**
 * MNE-001-732 (#1369): what the opening says while it turns the open documents
 * of the customers into invoices is a key of the catalogue.
 *
 * Each site is driven here with synthetic documents. What it prints in Spanish
 * is compared with `tests/fixtures/ar/opening-invoices-texts-es.json`, recorded
 * by this same spec on the code before the change, so the Spanish twin is what
 * the site printed, byte for byte.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn() }));

import { judgeLanguage } from '../../../scripts/language/extract.js';
import { t, type Language } from '../../../src/i18n/index.js';
import {
  localizeOpeningReport,
  type OpeningDocument,
  type OpeningPlan,
} from '../../../src/services/accounting/opening-balance.js';
import {
  planOpeningInvoices,
  writeOpeningInvoices,
  type OpeningInvoiceDraft,
  type OpeningInvoicesContext,
} from '../../../src/services/ar/opening-invoices.js';
import { AppError } from '../../../src/utils/errors.js';

const document = (p: Partial<OpeningDocument> = {}): OpeningDocument => ({
  documento: 'A-1', cuenta: '105-001', contraparte: 'Aceros del Norte SA', fecha: '2025-11-02',
  importe: '4000.00', ivaRate: '0', ...p,
});

const planOf = (doc: OpeningDocument): Pick<OpeningPlan, 'lines' | 'control'> => ({
  lines: [
    { code: doc.cuenta, accountId: 'a-1', debit: doc.importe, credit: null, description: doc.documento, documento: doc },
  ],
  control: [{ code: doc.cuenta, name: doc.cuenta, kind: 'cxc', residual: '0', detalle: '0', documentos: 1, cubierto: true }],
});

const CONTEXT: OpeningInvoicesContext = {
  receivableRoleCode: '105-001', pendingIvaCode: '209-001', cashBasisIva: true, ivaPolicy: 'require_rate',
  functionalCurrency: 'MXN', existing: [], stale: [],
};

/** A text in both languages, as a surface renders it. */
interface Said { en: string; es: string }

function finding(rule: string, doc: OpeningDocument, ctx: Partial<OpeningInvoicesContext> = {}): Said {
  const planned = planOpeningInvoices(planOf(doc), { ...CONTEXT, ...ctx });
  const read = (language: Language) =>
    localizeOpeningReport(planned, (key, params) => t(key, params, language)).findings.find((f) => f.regla === rule)!.mensaje;
  return { en: read('en'), es: read('es') };
}

/** The invoice of the reversed opening is collected between the plan and the write. */
async function changedMeanwhile(): Promise<Said> {
  const [draft] = planOpeningInvoices(planOf(document()), CONTEXT).drafts;
  const client = {
    query: vi.fn((sql: string) =>
      Promise.resolve(sql.includes('UPDATE invoices') ? { rows: [], rowCount: 0 } : { rows: [{ id: 'c-1', n: '0' }], rowCount: 1 })
    ),
  };
  const taken: OpeningInvoiceDraft = { ...draft, replacesId: 'i-1' };
  const error = await writeOpeningInvoices(
    client as unknown as Parameters<typeof writeOpeningInvoices>[0], 'ent-1', 'usr-1', 'je-1', { drafts: [taken], voids: [] }
  ).then(() => undefined, (e: unknown) => e);
  if (!(error instanceof AppError)) throw new Error(`expected a refusal, got ${String(error)}`);
  expect(error.code).toBe('RESOURCE_ALREADY_EXISTS');
  return { en: error.message, es: error.localized('es') };
}

const HELD = { id: 'i-1', invoice_number: 'A-1', status: 'sent', amount_paid: '0', from_reversed_opening: false };

const SITES: ReadonlyArray<readonly [name: string, act: () => Said | Promise<Said>]> = [
  ['no account has the receivable role', () => finding('APE-CXC-SIN-ROL', document(), { receivableRoleCode: null })],
  ['the role is on another account', () => finding('APE-CXC-OTRA-CUENTA', document(), { receivableRoleCode: '1120' })],
  ['a balance in the customer\'s favour', () => finding('APE-CXC-SALDO-A-FAVOR', document({ importe: '-250.00' }))],
  ['a number that names another invoice', () => finding('APE-CXC-FOLIO-TOMADO', document(), { existing: [HELD] })],
  ['an invoice that changed while the opening loaded', changedMeanwhile],
];

describe('MNE-001-732 · the Spanish is what each site printed before', () => {
  it('matches the texts recorded on the base', async () => {
    const texts: Record<string, string> = {};
    for (const [name, act] of SITES) texts[name] = (await act()).es;
    await expect(`${JSON.stringify(texts, null, 2)}\n`).toMatchFileSnapshot('../../fixtures/ar/opening-invoices-texts-es.json');
  });
});

describe('MNE-001-732 · the English comes from the catalogue', () => {
  it.each(SITES)('%s', async (_name, act) => {
    const { en, es } = await act();
    expect(en).not.toBe(es);
    // The name of the counterparty is typed as it is.
    expect(judgeLanguage(en.replace('Aceros del Norte SA', '')).spanish, en).toBe(false);
  });
});
