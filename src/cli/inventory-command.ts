import * as readline from 'node:readline/promises';
import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { t, type TranslationKey } from '../i18n/index.js';
import {
  ITEM_TYPES,
  MERCHANDISE,
  createInventoryItem,
  listInventoryItems,
  showInventoryItem,
} from '../services/inventory/item-service.js';
import { openInventoryItem, type WriteResult } from '../services/inventory/movement-writer.js';
import { recordInventoryCount } from '../services/inventory/count-record.js';
import { recordNetRealizableValue } from '../services/inventory/nrv-record.js';
import { reconcileInventory } from '../services/inventory/reconcile.js';
import { costOfSales, showInventoryCard, valueInventory, type CostOfSalesRow } from '../services/inventory/movement-reports.js';
import { resolvePeriodRange } from '../services/reporting/report-service.js';
import { dayOrToday } from '../services/policy/today.js';
import { receiveBillLine } from '../services/inventory/bill-receipts.js';
import type { InvoiceCost } from '../services/inventory/invoice-cost.js';
import { assignSaleLine } from '../services/inventory/sale-assign.js';
import type { CostReversal, NoteReturn } from '../services/inventory/sale-returns.js';
import { resolveBill } from '../services/ap/bill-service.js';
import { resolveInvoice } from '../services/ar/invoice-service.js';
import {
  abortedByUser,
  argumentByKey,
  checkExitCode,
  declareRisk,
  describeCommand,
  exitCodeFor,
  gateMutation,
  legible,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
  withSelection,
  withStrict,
} from './kernel/index.js';
import { confirmarConReintento, yesNoPrompt } from './kernel/confirmacion.js';
import type { Palette } from './palette.js';

// ============================================================
// mnemosine inventory — the inventory cost engine (#1464)
//
// Part 3 of 14 (MNE-001-1204): the item master. `item create` gives an entity
// an item of merchandise, with the formula of the panel key
// `inventory_cost_formula` and its accounts from the roles; `item list` and
// `item show` read them.
//
// Part 4 (MNE-001-1205): `opening record` loads the units an item holds when the
// entity adopts the engine, through the movement writer, and posts nothing.
//
// Part 5 (MNE-001-1206): `receipt record` takes into an item a line of a posted bill
// that went to its inventory account; `bill approve` receives the lines that
// name an item, and `bill void` reverses them (bill-receipts.ts).
//
// Part 8 (MNE-001-1209): `sale assign` gives an item to a line of a sale whose
// CFDI was issued outside the system, and posts its cost (sale-assign.ts). A
// sale invoiced here is costed by `invoice issue` (invoice-cost.ts).
//
// Part 9 (MNE-001-1210): `item create --specific` gives an item that is not
// interchangeable, sold by its lots; `item show` lists them with the number
// `lot=` and `sale assign --lot` name each by (lots.ts).
//
// Part 10 (MNE-001-1211): `count record` compares a physical count with the units
// the item's movements hold at that date, and leaves the difference as a draft;
// an item sold by its lots is counted lot by lot, `--lot` (MNE-001-1214).
//
// Part 11 (MNE-001-1212): `nrv record` compares the net realizable value a person
// captured with the cost of the units held, and leaves the write-down as a draft.
//
// Part 13 (MNE-001-1214): `reconcile` compares the inventory accounts with the
// movements of the items at a date, as the close checklist does (reconcile.ts).
//
// Part 14 (MNE-001-1215): `card show`, `valuation show` and `cost-of-sales show`
// are the reports of the engine, read from the movements (movement-reports.ts).
// ============================================================

/** One line per re-costing entry or draft a write of movements caused, for the commands that cause them. */
export function recostNotices(written: Pick<WriteResult, 'entries' | 'drafts'> | null): string[] {
  return [
    ...(written?.entries ?? []).map((e) => t('inventory.recost.entry_posted', { entry: e.number, date: e.date, amount: e.amount })),
    ...(written?.drafts ?? []).map((d) => t('inventory.recost.draft_proposed', { draft: d.id, date: d.date, amount: d.amount })),
  ];
}

/** What `invoice issue` tells about its sales of items: the cost entry, uncosted lines, units on negative stock, re-costing. */
export function invoiceCostNotices(cost: InvoiceCost | null): string[] {
  if (!cost) return [];
  return [
    ...(cost.costEntry ? [t('inventory.invoice.cost_posted', { entry: cost.costEntry.number, date: cost.costEntry.date, amount: cost.costEntry.amount })] : []),
    ...cost.lines.filter((l) => l.uncosted).map((l) => t('inventory.invoice.uncosted', { line: l.line, item: l.item, quantity: l.uncovered })),
    ...cost.lines.filter((l) => !l.uncosted && Number(l.uncovered) > 0).map((l) => t('inventory.invoice.uncovered', { line: l.line, item: l.item, quantity: l.uncovered })),
    ...recostNotices(cost),
  ];
}

/** What `credit-note issue` tells about the units it returned, and `invoice void` about the cost it took back. */
export function returnNotices(done: NoteReturn | CostReversal | null): string[] {
  if (!done) return [];
  return [
    ...('lines' in done ? done.lines.map((l) => t('inventory.return.line', { ...l })) : []),
    ...('lines' in done && done.costEntry ? [t('inventory.return.cost_posted', { entry: done.costEntry.number, date: done.costEntry.date, amount: done.costEntry.amount })] : []),
    ...('costReversals' in done ? done.costReversals.map((e) => t('inventory.void.cost_reversed', { entry: e.number, date: e.date, amount: e.amount })) : []),
    ...recostNotices(done),
  ];
}

export interface InventoryCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Answers the question of an irreversible leaf; the terminal does when absent. */
  confirm?: (question: string) => Promise<boolean>;
}

interface ContextOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  format?: string;
  output?: string;
  fields?: string | boolean;
  quiet?: boolean;
}

const NUMERIC = ['quantity', 'value', 'unit_cost'];

export function registerInventoryCommand(program: Command, deps: InventoryCommandDeps): void {
  /** `fn` gives the exit code of a leaf that judges what it read; the others give none, which is 0. */
  const run = async (fn: () => Promise<number | void>): Promise<void> => {
    try {
      await deps.shutdown((await fn()) ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };
  const activeEntity = (opts: ContextOpts) => {
    bootstrapTenant(opts.tenant);
    return resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
  };
  /** With no terminal to ask on, --yes says it. */
  const confirmOrAbort = async (question: string): Promise<void> => {
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) throw abortedByUser({ key: 'ap.payment.confirm.no_terminal', params: { question } });
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const said = await confirmarConReintento((q) => rl.question(q).catch(() => null), yesNoPrompt(question));
      if (!said.si) throw abortedByUser();
    } finally {
      rl.close();
    }
  };

  const family = describeCommand(program.command('inventory').alias('inventario'), 'help.inventory.description');
  const item = describeCommand(family.command('item').alias('articulo'), 'help.inventory.item.description');

  // ---- inventory item create ------------------------------------------
  const create = describeCommand(item.command('create').alias('crear'), 'help.inventory.item.create.description');
  argumentByKey(create, '<code>', 'help.inventory.item.create.argument.code');
  optionByKey(create, '--name <text>', 'help.inventory.item.create.option.name', { mandatory: true });
  optionByKey(create, '--description <text>', 'help.inventory.item.create.option.description');
  optionByKey(create, '--type <type>', 'help.inventory.item.create.option.type', {
    params: { types: ITEM_TYPES.join(', ') },
    defaultValue: MERCHANDISE,
  });
  optionByKey(create, '--specific', 'help.inventory.item.create.option.specific');
  optionByKey(create, '--json', 'help.inventory.item.create.option.json');
  withContext(create);
  // A master-data write: nothing posts, so the agent proposes and a person creates.
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'inventory_items, audit_log', remote: 'server' });
  create.addHelpText('after', () => `\n${t('help.inventory.item.create.footer')}\n`);
  create.action((code: string, opts: ContextOpts & { name: string; description?: string; type: string; specific?: boolean }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const created = await createInventoryItem(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, name: opts.name, description: opts.description, type: opts.type, specific: opts.specific, userId: reviewer.userId }
      );
      if (opts.json) {
        render([created], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(
        `${p.green('✔')} ${t('inventory.item.created', { code: p.bold(created.code), name: created.name })} ` +
          p.dim(t('inventory.item.created_detail', {
            formula: created.formula,
            inventory: created.inventory_account,
            cogs: created.cogs_account,
          })) + '\n'
      );
    })
  );

  // ---- inventory item list --------------------------------------------
  const list = describeCommand(item.command('list').alias('listar'), 'help.inventory.item.list.description');
  withOutput(withSelection(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  list.addHelpText('after', () => `\n${t('help.inventory.item.list.footer')}\n`);
  list.action((opts: ContextOpts & { limit?: number; offset?: number; all?: boolean; status?: string[] }) =>
    run(async () => {
      const { ctx } = await activeEntity(opts);
      // An item is active or inactive: it has no other state.
      const status = [...new Set(opts.status ?? [])];
      if (status.some((s) => s !== 'active' && s !== 'inactive')) {
        throw usageError({ key: 'inventory.item.status_unknown', params: { value: status.join(',') } });
      }
      const { rows, total } = await listInventoryItems(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        {
          active: status.length === 1 ? status[0] === 'active' : undefined,
          limit: opts.all ? undefined : (opts.limit ?? 50),
          offset: opts.offset,
        }
      );
      render(rows.map(({ id: _id, description: _d, revenue_account: _r, created_at: _c, ...row }) => row), {
        ...opts, total, numeric: NUMERIC,
      });
    })
  );

  // ---- inventory item show --------------------------------------------
  const show = describeCommand(item.command('show').alias('ver'), 'help.inventory.item.show.description');
  argumentByKey(show, '<code>', 'help.inventory.item.show.argument.code');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.inventory.item.show.footer')}\n`);
  show.action((code: string, opts: ContextOpts) =>
    run(async () => {
      const { ctx } = await activeEntity(opts);
      const found = await showInventoryItem({ tenantId: ctx.tenantId, entityId: ctx.entityId }, code);
      if (!found.lots || !legible(opts)) {
        render([found], { ...opts, idField: 'id', numeric: NUMERIC });
        return;
      }
      // An item sold by its lots reads as two tables: the item, then the number a sale names each lot by.
      const { lots, ...facts } = found;
      render([facts], { ...opts, idField: 'id', numeric: NUMERIC });
      if (lots.length === 0) process.stdout.write(`${deps.palette.dim(t('inventory.lot.none', { code: found.code }))}\n`);
      else render(lots, { ...opts, idField: 'lot', numeric: ['quantity', 'remaining', 'unit_cost', 'remaining_value'] });
    })
  );

  // ---- inventory opening record ---------------------------------------
  const openingGroup = describeCommand(family.command('opening').alias('apertura'), 'help.inventory.opening.description');
  const opening = describeCommand(openingGroup.command('record').alias('registrar'), 'help.inventory.opening.record.description');
  argumentByKey(opening, '<code>', 'help.inventory.opening.record.argument.code');
  optionByKey(opening, '--quantity <n>', 'help.inventory.opening.record.option.quantity', { mandatory: true });
  optionByKey(opening, '--value <amount>', 'help.inventory.opening.record.option.value', { mandatory: true });
  optionByKey(opening, '--as-of <date>', 'help.inventory.opening.record.option.as_of', { mandatory: true });
  optionByKey(opening, '--source <text>', 'help.inventory.opening.record.option.source', { mandatory: true });
  optionByKey(opening, '--json', 'help.inventory.opening.record.option.json');
  withContext(opening);
  // A subledger write a person vouches for with its source: nothing posts, and the agent does not load stock.
  declareRisk(opening, { risk: 'escritura', agent: false, writes: 'inventory_movements, inventory_items, inventory_layers, audit_log', remote: 'server' });
  opening.addHelpText('after', () => `\n${t('help.inventory.opening.record.footer')}\n`);
  opening.action((code: string, opts: ContextOpts & { quantity: string; value: string; asOf: string; source: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const opened = await openInventoryItem(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, quantity: opts.quantity, value: opts.value, asOf: opts.asOf, source: opts.source, userId: reviewer.userId }
      );
      if (opts.json) {
        render([opened], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(
        `${p.green('✔')} ${t('inventory.opening.recorded', { code: p.bold(opened.code), quantity: opened.quantity, value: opened.value })} ` +
          p.dim(t('inventory.opening.recorded_detail')) + '\n'
      );
    })
  );

  // ---- inventory receipt record (MNE-001-1206) ------------------------
  const receiptGroup = describeCommand(family.command('receipt').alias('recepcion'), 'help.inventory.receipt.description');
  const receive = describeCommand(receiptGroup.command('record').alias('registrar'), 'help.inventory.receipt.record.description');
  optionByKey(receive, '--bill <ref>', 'help.inventory.receipt.record.option.bill', { mandatory: true });
  optionByKey(receive, '--line <n>', 'help.inventory.receipt.record.option.line', { mandatory: true });
  optionByKey(receive, '--item <code>', 'help.inventory.receipt.record.option.item', { mandatory: true });
  optionByKey(receive, '--quantity <n>', 'help.inventory.receipt.record.option.quantity');
  optionByKey(receive, '--value <amount>', 'help.inventory.receipt.record.option.value');
  optionByKey(receive, '--json', 'help.inventory.receipt.record.option.json');
  withContext(receive);
  // Nothing posts for the receipt; a re-costing it causes posts as the writer's own entry, so the agent does not receive.
  declareRisk(receive, {
    risk: 'escritura', agent: false, remote: 'server',
    writes: 'inventory_movements, inventory_items, inventory_layers, journal_entries (re-costing), ai_drafts, audit_log',
  });
  receive.addHelpText('after', () => `\n${t('help.inventory.receipt.record.footer')}\n`);
  receive.action((opts: ContextOpts & { bill: string; line: string; item: string; quantity?: string; value?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const line = Number(opts.line);
      if (!Number.isInteger(line) || line < 1) throw usageError({ key: 'ap.bill.line_number_invalid', params: { line: String(opts.line) } });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const bill = await resolveBill(ctx.entityId, opts.bill);
      const received = await receiveBillLine(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { billId: bill.id, line, itemCode: opts.item, quantity: opts.quantity, value: opts.value, userId: reviewer.userId }
      );
      const { scope: _s, movements: _m, ...shown } = received;
      if (opts.json) {
        render([shown], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(
        `${p.green('✔')} ${t('inventory.receive.recorded', {
          code: p.bold(received.item), quantity: received.quantity, value: received.value, bill: received.bill, line, date: received.date,
        })} ${p.dim(t('inventory.receive.recorded_detail'))}\n`
      );
      for (const n of recostNotices(received)) process.stdout.write(`  ${n}\n`);
    })
  );

  // ---- inventory sale assign (MNE-001-1209) ---------------------------
  const saleGroup = describeCommand(family.command('sale').alias('venta'), 'help.inventory.sale.description');
  const assign = describeCommand(saleGroup.command('assign').alias('asignar'), 'help.inventory.sale.assign.description');
  optionByKey(assign, '--invoice <ref>', 'help.inventory.sale.assign.option.invoice', { mandatory: true });
  optionByKey(assign, '--line <n>', 'help.inventory.sale.assign.option.line', { mandatory: true });
  optionByKey(assign, '--item <code>', 'help.inventory.sale.assign.option.item', { mandatory: true });
  optionByKey(assign, '--unit <key>', 'help.inventory.sale.assign.option.unit', { mandatory: true });
  optionByKey(assign, '--quantity <n>', 'help.inventory.sale.assign.option.quantity');
  optionByKey(assign, '--lot <n>', 'help.inventory.sale.assign.option.lot');
  optionByKey(assign, '--json', 'help.inventory.sale.assign.option.json');
  withContext(assign);
  // It posts the cost of the sale, so it is irreversible and human-only, rehearsed before the question.
  declareRisk(assign, {
    risk: 'irreversible', agent: false, remote: 'server',
    llave: { innecesaria: t('inventory.assign.key_unneeded') },
    writes: 'invoice_line_lots, inventory_movements, inventory_items, inventory_layers, journal_entries (cost of sales, re-costing), account_balances, ai_drafts, audit_log',
  });
  assign.addHelpText('after', () => `\n${t('help.inventory.sale.assign.footer')}\n`);
  assign.action((opts: ContextOpts & { invoice: string; line: string; item: string; unit: string; quantity?: string; lot?: string; yes?: boolean }) =>
    run(async () => {
      const { dryRun } = gateMutation(assign, opts as unknown as Record<string, unknown>);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const line = Number(opts.line);
      if (!Number.isInteger(line) || line < 1) throw usageError({ key: 'inventory.assign.line_invalid', params: { line: String(opts.line) } });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const invoice = await resolveInvoice(ctx.entityId, opts.invoice);
      const act = (rehearse: boolean) => assignSaleLine(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { invoiceId: invoice.id, line, itemCode: opts.item, unit: opts.unit, quantity: opts.quantity, lot: opts.lot, userId: reviewer.userId, dryRun: rehearse }
      );
      const said = (r: Awaited<ReturnType<typeof act>>) => ({
        code: r.lot ? t('inventory.lot.named', { code: r.item, lot: r.lot }) : r.item,
        quantity: r.quantity, unit: r.unit, invoice: r.invoice, line: r.line, date: r.date, cost: r.lines[0].cost,
      });
      if (!dryRun && !opts.yes) await confirmOrAbort(t('inventory.assign.question', said(await act(true))));
      const r = await act(dryRun);

      if (opts.json) {
        render([{
          invoice: r.invoice, line: r.line, item: r.item, lot: r.lot, quantity: r.quantity, unit: r.unit, date: r.date, cost: r.lines[0].cost,
          unassigned: r.unassigned, uncosted: r.lines[0].uncosted, cost_entry: r.costEntry,
          inventory_recost: { entries: r.entries, drafts: r.drafts }, dry_run: r.dryRun,
        }], { json: true });
        return;
      }
      const p = deps.palette;
      process.stdout.write(dryRun
        ? `${p.bold(t('inventory.assign.would_assign', said(r)))}\n`
        : `${p.green('✔')} ${t('inventory.assign.assigned', said(r))}\n`);
      for (const n of invoiceCostNotices(r)) process.stdout.write(`  ${n}\n`);
      if (Number(r.unassigned) > 0) process.stdout.write(`  ${t('inventory.assign.unassigned', { line, unassigned: r.unassigned, unit: r.unit })}\n`);
      if (dryRun) process.stderr.write(p.dim(`${t('dry_run_rolled_back')}\n`));
    })
  );

  // ---- inventory count record (MNE-001-1211) --------------------------
  const countGroup = describeCommand(family.command('count').alias('conteo'), 'help.inventory.count.description');
  const counted = describeCommand(countGroup.command('record').alias('registrar'), 'help.inventory.count.record.description');
  argumentByKey(counted, '<code>', 'help.inventory.count.record.argument.code');
  optionByKey(counted, '--counted <n>', 'help.inventory.count.record.option.counted', { mandatory: true });
  optionByKey(counted, '--as-of <date>', 'help.inventory.count.record.option.as_of', { mandatory: true });
  optionByKey(counted, '--lot <n>', 'help.inventory.count.record.option.lot');
  optionByKey(counted, '--source <text>', 'help.inventory.count.record.option.source', { mandatory: true });
  optionByKey(counted, '--json', 'help.inventory.count.record.option.json');
  withContext(counted);
  // The only thing it writes is one draft for `mnemosine review`; the movement and the entry are born when a person approves it.
  declareRisk(counted, { risk: 'escritura', agent: true, draftOnly: true, writes: 'ai_drafts (one draft for mnemosine review)', remote: 'server' });
  counted.addHelpText('after', () => `\n${t('help.inventory.count.record.footer')}\n`);
  counted.action((code: string, opts: ContextOpts & { counted: string; asOf: string; lot?: string; source: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await recordInventoryCount(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, counted: opts.counted, asOf: opts.asOf, lot: opts.lot, source: opts.source }
      );
      if (opts.json) {
        render([r], { json: true });
        return;
      }
      const p = deps.palette;
      const said = {
        code: p.bold(r.lot === null ? r.item : t('inventory.lot.named', { code: r.item, lot: r.lot })), date: r.as_of, counted: r.counted, booked: r.booked,
      };
      if (!r.draft) {
        process.stdout.write(`${p.green('✔')} ${t('inventory.count.matches', said)}\n`);
        return;
      }
      const short = r.difference.startsWith('-');
      const difference = { ...said, units: r.difference.replace('-', ''), value: r.value.replace('-', '') };
      process.stdout.write(`${p.green('✔')} ${t(short ? 'inventory.count.shortage' : 'inventory.count.surplus', difference)}\n`);
      process.stdout.write(`  ${t('inventory.count.drafted', { draft: r.draft.id })}\n`);
      if (short) process.stdout.write(`  ${t('inventory.count.vat_not_computed')}\n`);
    })
  );

  // ---- inventory nrv record (MNE-001-1212) ----------------------------
  const nrvGroup = describeCommand(family.command('nrv').alias('vnr'), 'help.inventory.nrv.description');
  const nrv = describeCommand(nrvGroup.command('record').alias('registrar'), 'help.inventory.nrv.record.description');
  argumentByKey(nrv, '<code>', 'help.inventory.nrv.record.argument.code');
  optionByKey(nrv, '--nrv <amount>', 'help.inventory.nrv.record.option.nrv', { mandatory: true });
  optionByKey(nrv, '--as-of <date>', 'help.inventory.nrv.record.option.as_of', { mandatory: true });
  optionByKey(nrv, '--source <text>', 'help.inventory.nrv.record.option.source', { mandatory: true });
  optionByKey(nrv, '--json', 'help.inventory.nrv.record.option.json');
  withContext(nrv);
  // As the count: one draft for `mnemosine review`, and the entry is born when a person approves it.
  declareRisk(nrv, { risk: 'escritura', agent: true, draftOnly: true, writes: 'ai_drafts (one draft for mnemosine review)', remote: 'server' });
  nrv.addHelpText('after', () => `\n${t('help.inventory.nrv.record.footer')}\n`);
  nrv.action((code: string, opts: ContextOpts & { nrv: string; asOf: string; source: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await recordNetRealizableValue(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, nrv: opts.nrv, asOf: opts.asOf, source: opts.source }
      );
      if (opts.json) {
        render([r], { json: true });
        return;
      }
      const p = deps.palette;
      const said = { code: p.bold(r.item), date: r.as_of, quantity: r.quantity, cost: r.cost, nrv: r.nrv, written: r.written_down };
      if (!r.draft) {
        process.stdout.write(`${p.green('✔')} ${t('inventory.nrv.no_change', said)}\n`);
        return;
      }
      const change = { ...said, amount: r.adjustment.replace('-', ''), accounts: r.draft.accounts.join(', ') };
      const key = r.adjustment.startsWith('-') ? 'inventory.nrv.write_down' : 'inventory.nrv.recovery';
      process.stdout.write(`${p.green('✔')} ${t(key, change)}\n`);
      process.stdout.write(`  ${t('inventory.nrv.drafted', { draft: r.draft.id })}\n`);
    })
  );

  // ---- inventory reconcile (MNE-001-1214) -----------------------------
  const reconcile = describeCommand(family.command('reconcile').alias('conciliar'), 'help.inventory.reconcile.description');
  withStrict(withOutput(withContext(reconcile)));
  optionByKey(reconcile, '--as-of <date>', 'help.inventory.reconcile.option.as_of');
  declareRisk(reconcile, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  reconcile.addHelpText('after', () => `\n${t('help.inventory.reconcile.footer')}\n`);
  reconcile.action((opts: ContextOpts & { asOf?: string; strict?: boolean }) =>
    run(async () => {
      const { ctx } = await activeEntity(opts);
      const scope = { tenantId: ctx.tenantId, entityId: ctx.entityId };
      const r = await reconcileInventory(scope, await dayOrToday(scope, opts.asOf));
      const exit = checkExitCode(
        { blocking: r.balanced ? 0 : 1, warning: r.waiting.length + r.uncosted.length + r.stale_items.length },
        { strict: opts.strict === true }
      );
      if (!legible(opts)) {
        render([r], { ...opts, idField: 'as_of', numeric: ['control', 'subledger', 'difference'] });
        return exit;
      }
      const p = deps.palette;
      const out = process.stdout;
      if (!r.applies) {
        out.write(`${t('inventory.reconcile.not_adopted', { entity: ctx.entityName, date: r.as_of })}\n`);
        return exit;
      }
      out.write(`\n${p.bold(t('inventory.reconcile.title'))} ${p.dim(`· ${ctx.entityName} · ${r.as_of}`)}\n\n`);
      const rows = r.accounts.flatMap((a): Array<[string, string]> => [
        [t('inventory.reconcile.row.control', { account: a.account, name: a.name }), a.control],
        [t('inventory.reconcile.row.subledger'), a.subledger],
        [t('inventory.reconcile.row.difference'), a.difference],
      ]);
      const width = Math.max(...rows.map(([label]) => label.length)) + 1;
      for (const [label, value] of rows) out.write(`  ${p.dim(label.padEnd(width))}${value.padStart(16)}\n`);
      out.write(
        r.balanced
          ? `\n${p.green('✔')} ${t('inventory.reconcile.balanced')}\n`
          : `\n${p.red('✘')} ${t('inventory.reconcile.unbalanced', { difference: p.bold(r.difference) })}\n`
      );
      const section = (title: string, list: ReadonlyArray<Record<string, unknown>>, idField: string, numeric: string[]): void => {
        if (list.length === 0) return;
        out.write(`\n${p.bold(title)} ${p.dim(`(${list.length})`)}\n`);
        render([...list], { format: 'table', idField, numeric });
      };
      section(t('inventory.reconcile.causes_title'), r.causes, 'reference', ['amount']);
      if (r.causes_omitted > 0) out.write(`  ${p.yellow(t('inventory.reconcile.causes_more', { count: r.causes_omitted }))}\n`);
      if (r.causes.length > 0) out.write(`  ${p.dim(t('inventory.reconcile.causes_note'))}\n`);
      section(t('inventory.reconcile.waiting_title'), r.waiting, 'draft', ['amount']);
      section(t('inventory.reconcile.uncosted_title'), r.uncosted, 'item', ['quantity']);
      section(t('inventory.reconcile.stale_title'), r.stale_items, 'item', ['quantity', 'value', 'movements_quantity', 'movements_value']);
      return exit;
    })
  );

  // ---- the reports (MNE-001-1215) -------------------------------------
  // Data goes to stdout; titles, totals and the comparison with the ledger go to stderr, so a csv stays a csv.
  const note = (message: string): void => { process.stderr.write(`${deps.palette.dim(message)}\n`); };

  const cardGroup = describeCommand(family.command('card').alias('tarjeta'), 'help.inventory.card.description');
  const card = describeCommand(cardGroup.command('show').alias('ver'), 'help.inventory.card.show.description');
  argumentByKey(card, '<code>', 'help.inventory.card.show.argument.code');
  withOutput(withContext(card));
  optionByKey(card, '--since <date>', 'cli.flag.since');
  optionByKey(card, '--until <date>', 'cli.flag.until');
  declareRisk(card, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  card.addHelpText('after', () => `\n${t('help.inventory.card.show.footer')}\n`);
  card.action((code: string, opts: ContextOpts & { since?: string; until?: string }) =>
    run(async () => {
      const { ctx } = await activeEntity(opts);
      const r = await showInventoryCard({ tenantId: ctx.tenantId, entityId: ctx.entityId }, code, { since: opts.since, until: opts.until });
      note(t('inventory.card.title', {
        item: r.item, name: r.name, entity: ctx.entityName, formula: r.formula,
        since: r.since ?? t('inventory.card.from_start'), until: r.until ?? t('inventory.card.to_last'),
      }));
      const kindOf = (kind: string, row: Record<string, unknown>): string => {
        if (kind === 'recost') return `↳ ${t('inventory.card.kind.recost', { number: String(row.corrects) })}`;
        // A late cost names its bill; a write-down comes from a capture and names none.
        const named = kind === 'cost_adjustment' ? (row.document ? 'late_cost' : 'write_down') : kind;
        return t(`inventory.card.kind.${named}` as TranslationKey);
      };
      render(r.rows, {
        ...opts, idField: 'number', labelled: { kind: kindOf },
        numeric: ['number', 'corrects', 'lot', 'units_in', 'units_out', 'unit_cost', 'value', 'units_held', 'value_held'],
      });
      note(t('inventory.card.balances', {
        opening_units: r.opening.units, opening_value: r.opening.value, closing_units: r.closing.units, closing_value: r.closing.value,
      }));
      if (r.rows.some((row) => row.corrects !== null)) note(t('inventory.card.corrected_note'));
    })
  );

  const valuationGroup = describeCommand(family.command('valuation').alias('valuacion'), 'help.inventory.valuation.description');
  const valuation = describeCommand(valuationGroup.command('show').alias('ver'), 'help.inventory.valuation.show.description');
  withOutput(withContext(valuation));
  optionByKey(valuation, '--as-of <date>', 'help.inventory.valuation.show.option.as_of');
  declareRisk(valuation, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  valuation.addHelpText('after', () => `\n${t('help.inventory.valuation.show.footer')}\n`);
  valuation.action((opts: ContextOpts & { asOf?: string }) =>
    run(async () => {
      const { ctx } = await activeEntity(opts);
      const scope = { tenantId: ctx.tenantId, entityId: ctx.entityId };
      const r = await valueInventory(scope, await dayOrToday(scope, opts.asOf));
      note(r.applies
        ? t('inventory.valuation.title', { date: r.as_of, entity: ctx.entityName })
        : t('inventory.reconcile.not_adopted', { entity: ctx.entityName, date: r.as_of }));
      render(r.items, { ...opts, idField: 'item', numeric: ['quantity', 'unit_cost', 'value', 'allowance', 'net'] });
      if (!r.applies) return;
      note(t('inventory.valuation.totals', { count: r.items.length, value: r.value, allowance: r.allowance, net: r.net }));
      for (const a of [...r.accounts, ...r.allowance_accounts]) {
        const line = t('inventory.valuation.control', { ...a });
        if (new Decimal(a.difference).isZero()) note(line);
        else process.stderr.write(`${deps.palette.yellow(t('inventory.valuation.differs', { line, date: r.as_of }))}\n`);
      }
    })
  );

  const costGroup = describeCommand(family.command('cost-of-sales').alias('costo-de-ventas'), 'help.inventory.cost_of_sales.description');
  const cost = describeCommand(costGroup.command('show').alias('ver'), 'help.inventory.cost_of_sales.show.description');
  withOutput(withContext(cost));
  optionByKey(cost, '--period <expr>', 'cli.flag.period');
  declareRisk(cost, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  cost.addHelpText('after', () => `\n${t('help.inventory.cost_of_sales.show.footer')}\n`);
  cost.action((opts: ContextOpts & { period?: string }) =>
    run(async () => {
      if (!opts.period) throw usageError({ key: 'inventory.cost_of_sales.period_required' });
      const { ctx } = await activeEntity(opts);
      const range = await resolvePeriodRange(ctx.entityId, opts.period);
      const rows = await costOfSales({ tenantId: ctx.tenantId, entityId: ctx.entityId }, { since: range.start_date, until: range.end_date });
      note(t('inventory.cost_of_sales.title', { entity: ctx.entityName, start: range.start_date, end: range.end_date }));
      const amounts = ['sold', 'returned', 'voided', 'recosted', 'cost_of_sales'] as const satisfies ReadonlyArray<keyof CostOfSalesRow>;
      render(rows, { ...opts, idField: 'item', numeric: ['units', ...amounts] });
      const [sold, returned, voided, recosted, total] = amounts.map((c) => rows.reduce((s, r) => s.plus(r[c]), new Decimal(0)).toFixed(2));
      note(t('inventory.cost_of_sales.totals', { sold, returned, voided, recosted, total }));
    })
  );
}
