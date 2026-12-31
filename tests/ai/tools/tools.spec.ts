import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

// El criterio de los asientos de cierre se resuelve contra el panel, y estas
// pruebas cuentan consultas de informe. Se fija en su valor por omisión —el
// estado de resultados los excluye, la balanza los cuenta— y el aviso se
// silencia: aquí no hay ningún cierre que anunciar.
vi.mock('../../../src/services/reporting/criterio-cierre.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-cierre.js')>();
  return {
    ...actual,
    criterioDeCierreEnInformes: vi.fn(async () => ({
      valor: 'estado_sin_cierre_balanza_con_cierre',
      enEstadoDeResultados: false,
      enBalanza: true,
    })),
    avisoDeCierreEnRango: vi.fn(async () => null),
  };
});

// T13 · Mismo trato para el criterio de las cuentas archivadas: la balanza lo
// consulta, y esta suite mockea `connection` sin `currentTenant`. Se sustituye
// el LECTOR y se deja real el SQL que construye.
vi.mock('../../../src/services/reporting/criterio-archivadas.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-archivadas.js')>();
  return {
    ...actual,
    criterioDeCuentasArchivadas: vi.fn(async () => ({
      valor: 'retirar_cuando_no_tiene_nada',
      retirarSinCifras: true,
    })),
  };
});

// The aging as of a date reads its instants on the entity's calendar (#1504);
// the zone has its own tests, and here these tests count report queries.
vi.mock('../../../src/services/policy/today.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/policy/today.js')>()),
  zoneForEntity: vi.fn(async () => 'America/Mexico_City'),
}));

import { buildTools, MAX_TOOL_RESULT_CHARS } from '../../../src/ai/tools/index.js';
import { query } from '../../../src/database/connection.js';
import type { AgentContext } from '../../../src/ai/context.js';
import type { BetaTool, BetaToolResultContentBlockParam } from '@anthropic-ai/sdk/resources/beta';

// A3: los resultados con datos de terceros viajan envueltos en marcadores
// UNTRUSTED; parsear = des-envolver primero. Los sin envoltura pasan igual.
/** What `get_trial_balance` answers, as far as these cases read it. */
interface TrialBalanceSaid {
  accounts: Array<{ account_code: string }>;
  totals: Record<string, unknown>;
  rounding_residual?: unknown;
}

function parseResultado(r: string): any {
  const abre = r.indexOf('<<<UNTRUSTED_CFDI_DATA>>>');
  if (abre < 0) return JSON.parse(r);
  const cuerpo = r.slice(
    abre + '<<<UNTRUSTED_CFDI_DATA>>>'.length,
    r.lastIndexOf('<<<END_UNTRUSTED_CFDI_DATA>>>')
  );
  return JSON.parse(cuerpo);
}


/**
 * The concrete shape `betaZodTool` produces: a plain `BetaTool` plus `run`.
 * The builders return a union over many different input schemas and a tool is
 * looked up here by a runtime name string, which TypeScript cannot map back to
 * a single union member — so `run` on the raw union demands the intersection of
 * every tool's schema at once.
 */
type ToolHandle<Input = Record<string, unknown>> = BetaTool & {
  run: (input: Input) => Promise<string | BetaToolResultContentBlockParam[]>;
};

const mockQuery = query as unknown as Mock;

const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  entityName: 'Acme MX',
  tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN',
  country: 'MX',
  accountingStandard: 'mx_nif',
  taxId: 'AME010101AAA',
};

function getTool(name: string): ToolHandle {
  const tool = buildTools(CTX, { model: 'claude-opus-5' }).find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} not found`);
  return tool as ToolHandle;
}

describe('buildTools', () => {
  it('exposes 25 uniquely named runnable tools', () => {
    const tools = buildTools(CTX, { model: 'claude-opus-5' });
    expect(tools).toHaveLength(25);
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of tools) expect(typeof t.run).toBe('function');
    expect(names).toEqual(
      expect.arrayContaining([
        'search_accounts', 'search_customers', 'search_vendors',
        'search_journal_entries', 'get_journal_entry',
        'get_trial_balance', 'get_balance_sheet', 'get_income_statement',
        'get_aged_receivables', 'get_aged_payables', 'get_general_ledger',
        'draft_journal_entry', 'list_drafts',
        'ask_user', 'search_precedents', 'read_docs',
        'external_pull', 'get_entity_status', 'external_diff_trial_balance', 'external_push', 'list_external_ops',
        'skills_list', 'skill_view', 'session_search',
        // A7·2 · el panel de políticas del despacho, legible por el agente.
        'get_accounting_policies',
      ])
    );
  });

  it('notifies the observer with tool name and input', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const seen: Array<[string, unknown]> = [];
    const tool = buildTools(CTX, {
      model: 'claude-opus-5',
      observe: (name, input) => seen.push([name, input]),
    }).find((t) => t.name === 'search_accounts')! as ToolHandle;
    await tool.run({ search: 'banco' });
    expect(seen).toEqual([['search_accounts', { search: 'banco' }]]);
  });
});

describe('tool-result size cap', () => {
  beforeEach(() => mockQuery.mockReset());

  it('truncates string results over the cap with an actionable marker', async () => {
    // 50 rows with 1000-char names → JSON well past 32000 chars
    const rows = Array.from({ length: 50 }, (_, i) => ({
      code: String(1000 + i), name: 'x'.repeat(1000), account_type: 'asset',
      account_subtype: null, normal_balance: 'debit', allow_manual_entries: true, fs_category: null,
    }));
    mockQuery.mockResolvedValueOnce({ rows });
    const out = (await getTool('search_accounts').run({})) as string;
    const marker =
      `\n[... result truncated at ${MAX_TOOL_RESULT_CHARS} chars — ` +
      `refine your query (filters, date ranges, pagination) to see the rest]`;
    expect(out.endsWith(marker)).toBe(true);
    expect(out.length).toBe(MAX_TOOL_RESULT_CHARS + marker.length);
  });

  it('leaves short results untouched', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ code: '1101', name: 'Bancos', account_type: 'asset', account_subtype: null, normal_balance: 'debit', allow_manual_entries: true, fs_category: null }],
    });
    const out = (await getTool('search_accounts').run({})) as string;
    expect(out).not.toContain('truncated at');
    expect(parseResultado(out).accounts[0].code).toBe('1101');
  });
});

describe('search_accounts', () => {
  beforeEach(() => mockQuery.mockReset());

  it('scopes by entity and applies search + type filters', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ code: '1101', name: 'Bancos', account_type: 'asset', account_subtype: null, normal_balance: 'debit', allow_manual_entries: true, fs_category: 'current_assets' }],
    });
    const out = await getTool('search_accounts').run({ search: 'banco', account_type: 'asset' });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/entity_id = \$1/);
    expect(sql).toMatch(/code ILIKE \$2 OR name ILIKE \$2/);
    expect(sql).toMatch(/account_type = \$3/);
    expect(params).toEqual([CTX.entityId, '%banco%', 'asset']);
    const parsed = parseResultado(out as string);
    expect(parsed.count).toBe(1);
    expect(parsed.accounts[0].code).toBe('1101');
  });

  it('returns a friendly message when empty', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const out = await getTool('search_accounts').run({});
    expect(out).toMatch(/No results/);
  });

  it('flags truncation past 50 rows', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({
      code: String(1000 + i), name: `Cuenta ${i}`, account_type: 'asset',
      account_subtype: null, normal_balance: 'debit', allow_manual_entries: true, fs_category: null,
    }));
    mockQuery.mockResolvedValueOnce({ rows });
    const parsed = parseResultado((await getTool('search_accounts').run({})) as string);
    expect(parsed.truncated).toBe(true);
    expect(parsed.count).toBe(50);
  });
});

describe('search_journal_entries', () => {
  beforeEach(() => mockQuery.mockReset());

  it('combines text, date and account filters with correct params', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getTool('search_journal_entries').run({
      search: 'renta', date_from: '2026-01-01', date_to: '2026-06-30', account_code: '5201',
    });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/je\.description ILIKE \$2 OR je\.reference ILIKE \$2/);
    expect(sql).toMatch(/je\.entry_date >= \$3/);
    expect(sql).toMatch(/je\.entry_date <= \$4/);
    expect(sql).toMatch(/a\.code = \$5/);
    expect(params).toEqual([CTX.entityId, '%renta%', '2026-01-01', '2026-06-30', '5201']);
  });
});

describe('get_journal_entry', () => {
  beforeEach(() => mockQuery.mockReset());

  it('returns header with lines and omits the internal id', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: 'je-id', entry_number: 'JE-2026-00042', entry_date: '2026-05-01', entry_type: 'standard', status: 'posted', description: 'Renta mayo', reference: null, total_debits: '10000.0000', total_credits: '10000.0000', source_type: null, posted_date: null }],
      })
      .mockResolvedValueOnce({
        rows: [
          { line_number: 1, account_code: '5201', account_name: 'Renta de oficinas', debit_amount: '10000.0000', credit_amount: null, description: null },
          { line_number: 2, account_code: '1101', account_name: 'Bancos', debit_amount: null, credit_amount: '10000.0000', description: null },
        ],
      });
    const parsed = parseResultado((await getTool('get_journal_entry').run({ entry_number: 'JE-2026-00042' })) as string);
    expect(parsed.id).toBeUndefined();
    expect(parsed.entry_number).toBe('JE-2026-00042');
    expect(parsed.lines).toHaveLength(2);
    expect(parsed.lines[0].account_code).toBe('5201');
  });

  it('reports a missing entry', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const out = await getTool('get_journal_entry').run({ entry_number: 'JE-XXX' });
    expect(out).toMatch(/does not exist/);
  });
});

describe('get_trial_balance', () => {
  beforeEach(() => mockQuery.mockReset());

  it('computes totals and balance flag', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { account_code: '1101', account_name: 'Bancos', account_type: 'asset', debit_total: '1500.00', credit_total: '500.00', ending_balance: '1000.00' },
        { account_code: '4101', account_name: 'Ventas', account_type: 'revenue', debit_total: '0.00', credit_total: '1000.00', ending_balance: '-1000.00' },
      ],
    });
    const parsed = parseResultado((await getTool('get_trial_balance').run({})) as string);
    expect(parsed.totals.total_debits).toBe('1500.00');
    expect(parsed.totals.total_credits).toBe('1500.00');
    expect(parsed.totals.is_balanced).toBe(true);
    expect(parsed.currency).toBe('MXN');
  });

  it('filters zero-balance accounts when asked', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { account_code: '1101', account_name: 'Bancos', account_type: 'asset', debit_total: '100.00', credit_total: '100.00', ending_balance: '0.00' },
        { account_code: '1102', account_name: 'Caja', account_type: 'asset', debit_total: '50.00', credit_total: '0.00', ending_balance: '50.00' },
      ],
    });
    const parsed = parseResultado((await getTool('get_trial_balance').run({ only_with_balance: true })) as string);
    expect(parsed.accounts).toHaveLength(1);
    expect(parsed.accounts[0].account_code).toBe('1102');
  });

  // MNE-001-1303. Two different facts, and only one of them is rounding. By hand, 100.00 sold and
  // collected whole: the customer moved 100.00 on each side and is not listed. In the second case the
  // two debits of 50.005 also read 50.01 each: 100.02 listed, less 100.01 of the ledger, is +0.01.
  it.each([
    ['the omitted account alone', [['1111', '100.0000', '0.0000', '100.0000'], ['1120', '100.0000', '100.0000', '0.0000'], ['4100', '0.0000', '100.0000', '-100.0000']], '200.00', undefined],
    ['with a rounding of the listed ones', [
      ['5101', '50.0050', '0.0000', '50.0050'], ['5102', '50.0050', '0.0000', '50.0050'], ['1120', '100.0100', '100.0100', '0.0000'], ['2100', '0.0000', '100.0100', '-100.0100'],
    ], '200.02', { debit_total: '0.01', credit_total: null }],
  ])('what an omitted account moved is not a rounding residual: %s', async (_case, accounts, total, residual) => {
    mockQuery.mockResolvedValueOnce({
      rows: accounts.map(([account_code, debit_total, credit_total, ending_balance]) => ({
        account_code, account_name: '', account_type: 'asset', debit_total, credit_total, ending_balance,
      })),
    });
    const parsed = parseResultado((await getTool('get_trial_balance').run({ only_with_balance: true })) as string) as TrialBalanceSaid;
    expect(parsed.accounts.map((a) => a.account_code)).not.toContain('1120');
    expect(parsed.totals).toEqual({ total_debits: total, total_credits: total, is_balanced: true });
    expect(parsed.rounding_residual).toEqual(residual);
  });

  // Two ledgers, one answer: 100.0040 listed, and 100.0040 or 100.0060 on each side of the account left out.
  // The subtraction says 100.01 of both, and the first of them moved 100.00.
  it('what an omitted account moved is not in the filtered answer: its own row says it', async () => {
    const ledger = (omitted: string) => ({
      rows: [['1111', '100.0040', '0.0000', '100.0040'], ['1120', omitted, omitted, '0.0000'], ['4100', '0.0000', '100.0040', '-100.0040']].map(
        ([account_code, debit_total, credit_total, ending_balance]) => ({ account_code, account_name: '', account_type: 'asset', debit_total, credit_total, ending_balance })
      ),
    });
    const said = async (omitted: string, filter: Record<string, unknown>) => {
      mockQuery.mockResolvedValueOnce(ledger(omitted));
      return parseResultado((await getTool('get_trial_balance').run(filter)) as string) as Omit<TrialBalanceSaid, 'accounts'> & { accounts: Array<Record<string, string>> };
    };
    const one = await said('100.0040', { only_with_balance: true });
    expect(await said('100.0060', { only_with_balance: true })).toEqual(one);
    expect(one.totals.total_debits).toBe('200.01');
    expect(one.rounding_residual).toBeUndefined();
    const own = async (omitted: string) => (await said(omitted, {})).accounts.find((a) => a.account_code === '1120')!.debit_total;
    expect([await own('100.0040'), await own('100.0060')]).toEqual(['100.00', '100.01']);
  });

  it('the tool and its guide say the two facts apart, with the figures of the case above', () => {
    expect(getTool('get_trial_balance').description).toMatch(/not the rounding that rounding_residual names. Never subtract the rounded figures/);
    const guide = readFileSync(path.join(__dirname, '../../../src/ai/docs/reports.md'), 'utf-8');
    for (const figure of ['the totals say 200.00, and there is no `rounding_residual`', '50.01 + 50.01 = 100.02', 'the total says 200.02 and the residual is +0.01', '100.00 listed, 200.01 in total and no residual', 'read its own row']) {
      expect(guide).toContain(figure);
    }
    expect(guide).not.toContain('(rows − total)');
    expect(guide).not.toContain('total − (rows');
  });

  it('foots exactly past 10^16, whatever the order of the accounts (MNE-001-1303)', async () => {
    const row = (debit_total: string, credit_total: string) => ({ account_code: '1', account_name: '', account_type: 'asset', debit_total, credit_total, ending_balance: '1' });
    const rows = [...Array.from({ length: 200 }, () => row('50000000000000.0000', '50000000000000.0000')), row('0.0004', '0'), row('0.0004', '0'), row('0', '0.0008')];
    for (const ordered of [rows, [...rows].reverse()]) {
      mockQuery.mockResolvedValueOnce({ rows: ordered });
      const parsed = parseResultado((await getTool('get_trial_balance').run({})) as string) as TrialBalanceSaid;
      expect(parsed.totals).toEqual({ total_debits: '10000000000000000.00', total_credits: '10000000000000000.00', is_balanced: true });
    }
  });

  it('passes as_of_date as a query param', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getTool('get_trial_balance').run({ as_of_date: '2026-06-30' });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/je\.entry_date <= \$2/);
    expect(params).toEqual([CTX.entityId, '2026-06-30']);
  });
});

describe('get_balance_sheet', () => {
  beforeEach(() => mockQuery.mockReset());

  /** La forma que publica la herramienta, para no leerla como `any`. */
  interface Balance {
    assets: { total: string; accounts: Array<{ code: string; category: string; balance: string }> };
    liabilities: { total: string };
    equity: { total: string; result_of_the_period?: string };
    total_liabilities_and_equity: string;
    out_of_balance: string;
    is_balanced: boolean;
  }
  const balance = (r: unknown): Balance => parseResultado(r as string) as Balance;

  /**
   * DOS consultas, y ése es el punto del tramo.
   *
   * Antes esta herramienta hacía UNA y ensamblaba su propio
   * `total_liabilities_and_equity = pasivo + capital`: el resultado del
   * ejercicio no barrido se quedaba fuera y el estado no cuadraba. Ahora
   * proyecta `getBalanceSheet`, que consulta los saldos permanentes Y el
   * resultado no cerrado. El juego de datos de esta suite lo prueba: el de
   * antes cuadraba POR CONSTRUCCIÓN —sin una sola cuenta de resultados— así
   * que no podía ponerse rojo ni con el defecto delante.
   */
  const sembrar = (resultadoNoBarrido: string) => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 'a1', account_type: 'asset', fs_category: 'non_current_assets', code: '1200', name: 'Equipo', balance: '1000.00' },
        { id: 'a2', account_type: 'contra_asset', fs_category: 'non_current_assets', code: '1290', name: 'Dep. acumulada', balance: '-400.00' },
        { id: 'a3', account_type: 'liability', fs_category: 'current_liabilities', code: '2101', name: 'Proveedores', balance: '-500.00' },
        { id: 'a4', account_type: 'equity', fs_category: 'equity', code: '3101', name: 'Capital', balance: '-100.00' },
      ],
    });
    // queryUnclosedEarnings: saldo en signo debe-positivo.
    mockQuery.mockResolvedValueOnce({ rows: [{ balance: resultadoNoBarrido }] });
  };

  it('nets contra accounts against their section instead of adding abs values', async () => {
    sembrar('0');
    const parsed = balance(await getTool('get_balance_sheet').run({ as_of_date: '2026-06-30' }));
    expect(parsed.assets.total).toBe('600.00');
    expect(parsed.liabilities.total).toBe('500.00');
    expect(parsed.equity.total).toBe('100.00');
    expect(parsed.total_liabilities_and_equity).toBe('600.00');
    // contra account shows negative in its section's natural sign
    const contra = parsed.assets.accounts.find((a) => a.code === '1290');
    expect(contra?.balance).toBe('-400.00');
    // Y la categoría cruda que esta herramienta ya publicaba.
    expect(contra?.category).toBe('non_current_assets');
  });

  it('FOOTS: el resultado no barrido entra en el capital y el estado cuadra', async () => {
    // Un mayor con 200 de utilidad sin cerrar: debe-positivo −200.
    sembrar('-200.00');
    const parsed = balance(await getTool('get_balance_sheet').run({ as_of_date: '2026-06-30' }));
    expect(parsed.equity.result_of_the_period).toBe('200.00');
    expect(parsed.equity.total).toBe('300.00');
    // Antes publicaba 600.00 de activo contra 600.00 de pasivo+capital PORQUE
    // el juego cuadraba solo; con resultado sin barrer publicaba 600 contra 600
    // y se comía los 200. Ahora el activo NO cuadra y lo dice.
    expect(parsed.total_liabilities_and_equity).toBe('800.00');
    expect(parsed.out_of_balance).toBe('-200.00');
    expect(parsed.is_balanced).toBe(false);
  });

  it('publica con qué notar un descuadre, que es lo que no tenía', async () => {
    sembrar('0');
    const parsed = balance(await getTool('get_balance_sheet').run({ as_of_date: '2026-06-30' }));
    expect(parsed).toHaveProperty('out_of_balance');
    expect(parsed).toHaveProperty('is_balanced');
    expect(parsed.is_balanced).toBe(true);
  });

  it('pre-filters the join so only posted entries can contribute', async () => {
    sembrar('0');
    await getTool('get_balance_sheet').run({ as_of_date: '2026-06-30' });
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/LEFT JOIN \(journal_entry_lines jel\s+JOIN journal_entries je/);
    expect(sql).toMatch(/je\.status = 'posted'/);
  });
});

describe('get_income_statement', () => {
  beforeEach(() => mockQuery.mockReset());

  it('reports revenue credit-natural, expenses debit-natural, and net income', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { account_type: 'revenue', code: '4101', name: 'Ventas', debit_total: '200.00', credit_total: '10200.00' },
        { account_type: 'expense', code: '5201', name: 'Renta', debit_total: '4000.00', credit_total: '0.00' },
      ],
    });
    const parsed = parseResultado(
      (await getTool('get_income_statement').run({ start_date: '2026-01-01', end_date: '2026-06-30' })) as string
    );
    expect(parsed.revenue.total).toBe('10000.00');
    expect(parsed.expenses.total).toBe('4000.00');
    expect(parsed.net_income).toBe('6000.00');
  });
});

describe('get_aged_receivables', () => {
  beforeEach(() => mockQuery.mockReset());

  it('totals amount_due', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { customer_name: 'Cliente A', customer_number: 'C-1', invoice_number: 'F-1', invoice_date: '2026-05-01', due_date: '2026-05-31', currency_code: 'MXN', total_amount: '1160.00', amount_due: '1160.00', book_amount_due: '1160.00', days_overdue: 30 },
        { customer_name: 'Cliente B', customer_number: 'C-2', invoice_number: 'F-2', invoice_date: '2026-06-01', due_date: '2026-07-01', currency_code: 'MXN', total_amount: '580.00', amount_due: '80.00', book_amount_due: '80.00', days_overdue: -10 },
      ],
    });
    const parsed = parseResultado((await getTool('get_aged_receivables').run({ as_of_date: '2026-06-21' })) as string);
    expect(parsed.total_due).toBe('1240.00');
    expect(parsed.count).toBe(2);
  });

  /** What the two cases below read of the tool's answer. */
  interface AgedReceivablesAnswer {
    total_due: string;
    totals_by_currency: unknown;
    invoices: unknown[];
    rounding_residual?: unknown;
  }

  // MNE-001-647 (#596). USD 100 at 17.50 is 1 750 in the books; the defect
  // told the agent 1 160 + 100 = 1 260 «MXN».
  it('a dollar invoice says USD, and total_due is the book value in the entity currency', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { customer_name: 'Cliente A', customer_number: 'C-1', invoice_number: 'F-1', invoice_date: '2026-05-01', due_date: '2026-05-31', currency_code: 'MXN', total_amount: '1160.0000', amount_due: '1160.0000', book_amount_due: '1160.0000', days_overdue: 30 },
        { customer_name: 'Cliente C', customer_number: 'C-3', invoice_number: 'F-3', invoice_date: '2026-06-01', due_date: '2026-07-01', currency_code: 'USD', total_amount: '100.0000', amount_due: '100.0000', book_amount_due: '1750.0000', days_overdue: -10 },
      ],
    });
    const parsed = parseResultado((await getTool('get_aged_receivables').run({ as_of_date: '2026-06-21' })) as string) as AgedReceivablesAnswer;
    expect(parsed.total_due).toBe('2910.00');
    expect(parsed.totals_by_currency).toEqual([
      { currency_code: 'MXN', documents: 1, amount_due: '1160.00', book_amount_due: '1160.00' },
      { currency_code: 'USD', documents: 1, amount_due: '100.00', book_amount_due: '1750.00' },
    ]);
    expect(parsed.invoices[1]).toMatchObject({ currency_code: 'USD', amount_due: '100.00', book_amount_due: '1750.00' });
    expect(parsed.rounding_residual).toBeUndefined();
  });

  // 10.005 + 10.005 = 20.01 in the books; the two rows read 10.01 each (half
  // up), 20.02: one cent over, named on the column that foots to total_due.
  it('a rounding residual is named on book_amount_due', async () => {
    const row = { customer_name: 'Cliente A', customer_number: 'C-1', invoice_date: '2026-05-01', due_date: '2026-05-31', currency_code: 'MXN', total_amount: '10.0050', amount_due: '10.0050', book_amount_due: '10.0050', days_overdue: 1 };
    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, invoice_number: 'F-1' }, { ...row, invoice_number: 'F-2' }] });
    const parsed = parseResultado((await getTool('get_aged_receivables').run({ as_of_date: '2026-06-21' })) as string) as AgedReceivablesAnswer;
    expect(parsed.total_due).toBe('20.01');
    expect(parsed.rounding_residual).toEqual({ book_amount_due: '0.01' });
  });

  // MNE-001-648 (#596): a stated date is read as that date, and the answer says which balances it carries.
  it('as_of_date reads the balances of that day; omitted, the current ones', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const dated = parseResultado((await getTool('get_aged_receivables').run({ as_of_date: '2026-06-21' })) as string) as { balance_basis: string };
    expect(dated.balance_basis).toBe('as_of_date');
    expect(String(mockQuery.mock.calls.at(-1)![0])).toContain('i.invoice_date <= $2::date');

    const current = parseResultado((await getTool('get_aged_receivables').run({})) as string) as { balance_basis: string };
    expect(current.balance_basis).toBe('current');
    expect(String(mockQuery.mock.calls.at(-1)![0])).toContain('AND i.amount_due > 0');
  });
});

describe('get_aged_payables', () => {
  beforeEach(() => mockQuery.mockReset());

  // MNE-001-649 (#596): the payables twin of the receivables case above.
  it('as_of_date reads the balances of that day; omitted, the current ones', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const dated = parseResultado((await getTool('get_aged_payables').run({ as_of_date: '2026-06-21' })) as string) as { balance_basis: string };
    expect(dated.balance_basis).toBe('as_of_date');
    expect(String(mockQuery.mock.calls.at(-2)![0])).toContain('b.bill_date <= $2::date');

    const current = parseResultado((await getTool('get_aged_payables').run({})) as string) as { balance_basis: string };
    expect(current.balance_basis).toBe('current');
    expect(String(mockQuery.mock.calls.at(-2)![0])).toContain('AND b.amount_due > 0');
    expect(current).not.toHaveProperty('vendor_credits');
  });

  // MNE-001-898: the second statement reads what a vendor owes the entity; it is told beside the total, never off it.
  it('a balance in the entity\'s favour is told apart from what is owed', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [{
        vendor_name: 'Servicios', credit_number: 'VCR-2026-00001', credit_date: '2026-09-10', credit_note_uuid: 'u', bill_number: 'BILL-1',
        currency_code: 'MXN', amount: '116.0000', amount_left: '58.0000',
      }],
    });
    const seen = parseResultado((await getTool('get_aged_payables').run({ as_of_date: '2026-10-31' })) as string) as Record<string, unknown>;
    expect(seen).toMatchObject({
      total_due: '0.00', total_vendor_credits: '58.00', vendor_credits: [{ credit_number: 'VCR-2026-00001', amount: '116.00', amount_left: '58.00' }],
    });
  });
});

describe('get_general_ledger', () => {
  beforeEach(() => mockQuery.mockReset());

  it('sums period debits/credits and scopes to posted + account code', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        { entry_number: 'JE-1', entry_date: '2026-05-01', entry_description: 'x', debit_amount: '100.00', credit_amount: null, line_description: null },
        { entry_number: 'JE-2', entry_date: '2026-05-02', entry_description: 'y', debit_amount: null, credit_amount: '40.00', line_description: null },
      ],
    });
    const parsed = parseResultado((await getTool('get_general_ledger').run({ account_code: '1101' })) as string);
    expect(parsed.period_debits).toBe('100.00');
    expect(parsed.period_credits).toBe('40.00');
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/je\.status = 'posted'/);
    // The 100-movement cap is now a BOUND parameter (101 = one row past the
    // cap, which is how truncation is detected) rather than a literal in the
    // SQL: the query moved to services/reporting/report-service.ts, shared
    // with /v1/reports/general-ledger and `mnemosine report general-ledger`.
    expect(params).toEqual([CTX.entityId, '1101', 101, 0]);
  });
});
