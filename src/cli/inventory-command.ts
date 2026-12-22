import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { t } from '../i18n/index.js';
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
import { receiveBillLine } from '../services/inventory/bill-receipts.js';
import type { InvoiceCost } from '../services/inventory/invoice-cost.js';
import { resolveBill } from '../services/ap/bill-service.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  exitCodeFor,
  optionByKey,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  withContext,
  withOutput,
  withSelection,
} from './kernel/index.js';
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
// Part 10 (MNE-001-1211): `count record` compares a physical count with the units
// the item's movements hold at that date, and leaves the difference as a draft.
//
// Part 11 (MNE-001-1212): `nrv record` compares the net realizable value a person
// captured with the cost of the units held, and leaves the write-down as a draft.
// The reports are the later parts of the plan.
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

export interface InventoryCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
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
  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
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
  optionByKey(create, '--json', 'help.inventory.item.create.option.json');
  withContext(create);
  // A master-data write: nothing posts, so the agent proposes and a person creates.
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'inventory_items, audit_log', remote: 'server' });
  create.addHelpText('after', () => `\n${t('help.inventory.item.create.footer')}\n`);
  create.action((code: string, opts: ContextOpts & { name: string; description?: string; type: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const created = await createInventoryItem(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, name: opts.name, description: opts.description, type: opts.type, userId: reviewer.userId }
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
      render([found], { ...opts, idField: 'id', numeric: NUMERIC });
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

  // ---- inventory count record (MNE-001-1211) --------------------------
  const countGroup = describeCommand(family.command('count').alias('conteo'), 'help.inventory.count.description');
  const counted = describeCommand(countGroup.command('record').alias('registrar'), 'help.inventory.count.record.description');
  argumentByKey(counted, '<code>', 'help.inventory.count.record.argument.code');
  optionByKey(counted, '--counted <n>', 'help.inventory.count.record.option.counted', { mandatory: true });
  optionByKey(counted, '--as-of <date>', 'help.inventory.count.record.option.as_of', { mandatory: true });
  optionByKey(counted, '--source <text>', 'help.inventory.count.record.option.source', { mandatory: true });
  optionByKey(counted, '--json', 'help.inventory.count.record.option.json');
  withContext(counted);
  // The only thing it writes is one draft for `mnemosine review`; the movement and the entry are born when a person approves it.
  declareRisk(counted, { risk: 'escritura', agent: true, draftOnly: true, writes: 'ai_drafts (one draft for mnemosine review)', remote: 'server' });
  counted.addHelpText('after', () => `\n${t('help.inventory.count.record.footer')}\n`);
  counted.action((code: string, opts: ContextOpts & { counted: string; asOf: string; source: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const r = await recordInventoryCount(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        { code, counted: opts.counted, asOf: opts.asOf, source: opts.source }
      );
      if (opts.json) {
        render([r], { json: true });
        return;
      }
      const p = deps.palette;
      const said = { code: p.bold(r.item), date: r.as_of, counted: r.counted, booked: r.booked };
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
}
