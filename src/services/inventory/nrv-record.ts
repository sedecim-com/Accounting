import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { createDraft } from '../../ai/draft-service.js';
import { AccountingError, ConflictError, ValidationError } from '../../utils/errors.js';
import { jurisdictionOf, type AccountingStandard } from '../jurisdiction/jurisdiction.js';
import { getPolicy } from '../policy/policy-service.js';
import { replayItem } from './costing.js';
import {
  INVENTORY_NRV_PRODUCER,
  NRV_WRITEDOWN_CREDITS,
  nrvChange,
  nrvFigures,
  nrvReference,
  standingAllowance,
  type NrvWritedownCredit,
} from './nrv-link.js';
import { showInventoryItem } from './item-service.js';
import { loadMovements, loadPeriods, lockItems, nextSeq, periodOf, type InventoryScope } from './movement-ledger.js';

// ============================================================
// MNE-001-1212 (#1464, part 11 of 14) · `inventory nrv record`
//
// What a person expects the units held of an item to bring at a date, net of
// what it takes to finish and sell them, with its source, against their cost
// (nrv-link.ts says how, and by what norm). The figure is never estimated here.
//
//   · nothing to change: nothing is written, and the answer says so;
//   · otherwise ONE draft in `mnemosine review`, dated on the capture. A
//     write-down: Dr the inventory-adjustment role · Cr the allowance role or
//     the item's inventory account, as the panel key answers; a recovery, the
//     reverse, where the write-down stands. No entry until a person approves,
//     and a period with that draft pending does not close (period-close.ts).
//   · one draft per item waits at a time, so capturing twice proposes once;
//     once approved, the same figure at the same date changes nothing.
// ============================================================

export const NRV_WRITEDOWN_CREDIT_KEY = 'inventory_nrv_writedown_credit';

/** Where a write-down is charged (5100 unless the firm repoints it), and the allowance that may carry it (1149). */
const ADJUSTMENT_ROLE = 'ajuste_inventario';
const ALLOWANCE_ROLE = 'estimacion_inventario';

export interface NrvInput {
  code: string;
  /** The net realizable value of all the units held at the date, zero or more, at the cent. */
  nrv: string;
  /** YYYY-MM-DD: compared with the cost at the end of that day. */
  asOf: string;
  /** Where the figure comes from. Kept on the draft and in the audit row. */
  source: string;
}

export type NrvOutcome = {
  item: string;
  as_of: string;
  quantity: string;
  /** What the units held cost, before any write-down. */
  cost: string;
  nrv: string;
  /** The write-down that stood on them before this capture. */
  written_down: string;
  /** Below zero, a write-down; above, a recovery. */
  adjustment: string;
  credit: NrvWritedownCredit;
  /** Null when nothing changes: nothing was written. */
  draft: { id: string; accounts: string[] } | null;
};

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Where the entity credits a write-down. An answer the key does not offer is refused, never read as the default. */
export async function readNrvWritedownCredit(scope: InventoryScope, client?: pg.PoolClient): Promise<NrvWritedownCredit> {
  const { value } = await getPolicy(scope, NRV_WRITEDOWN_CREDIT_KEY, client);
  if (!(NRV_WRITEDOWN_CREDITS as readonly string[]).includes(value)) {
    throw new AccountingError('INVENTORY_NRV_CREDIT_UNKNOWN', {
      key: 'error.INVENTORY_NRV_CREDIT_UNKNOWN', params: { value, options: NRV_WRITEDOWN_CREDITS.join(', ') },
    });
  }
  return value as NrvWritedownCredit;
}

async function roleAccount(client: pg.PoolClient, scope: InventoryScope, role: string): Promise<string> {
  const code = (await client.query<{ code: string }>(
    `SELECT a.code FROM account_roles ar JOIN accounts a ON a.id = ar.account_id AND a.entity_id = ar.entity_id
      WHERE ar.entity_id = $1 AND ar.tenant_id = $2 AND ar.role = $3 AND ar.qualifier IS NULL`,
    [scope.entityId, scope.tenantId, role]
  )).rows[0]?.code;
  if (!code) throw new AccountingError('MISSING_ROLE_ACCOUNT', { key: 'error.MISSING_ROLE_ACCOUNT.inventory_nrv', params: { role } });
  return code;
}

export async function recordNetRealizableValue(scope: InventoryScope, input: NrvInput): Promise<NrvOutcome> {
  const raw = input.nrv.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
    throw new ValidationError({ key: 'inventory.nrv.amount_invalid', params: { amount: input.nrv } }, 'nrv');
  }
  const nrv = new Decimal(raw).toFixed(2);
  if (!validDate(input.asOf)) {
    throw new ValidationError({ key: 'inventory.nrv.date_invalid', params: { date: input.asOf } }, 'asOf');
  }
  const source = input.source.trim();
  if (!source) throw new ValidationError({ key: 'inventory.nrv.source_required' }, 'source');
  const { id } = await showInventoryItem(scope, input.code);

  return withTransaction(async (client) => {
    // The lock serialises two captures of one item, and a capture with a document that moves it.
    const item = (await lockItems(client, scope, [id])).get(id)!;
    const waiting = (await client.query<{ id: string }>(
      `SELECT id FROM ai_drafts
        WHERE entity_id = $1 AND ai_model = $2 AND payload->>'reference' = $3 AND status = 'pending_review'`,
      [scope.entityId, INVENTORY_NRV_PRODUCER, nrvReference(id)]
    )).rows[0];
    if (waiting) {
      throw new ConflictError({ key: 'inventory.nrv.draft_open', params: { code: item.code, draft: waiting.id } });
    }
    const standing = await standingAllowance(client, scope, id);
    if (standing.last && standing.last > input.asOf) {
      throw new ConflictError({ key: 'inventory.nrv.later_recorded', params: { code: item.code, date: input.asOf, last: standing.last } });
    }

    const credit = await readNrvWritedownCredit(scope, client);
    const rows = await loadMovements(client, scope, id);
    const figures = nrvFigures(item.formula, rows, input.asOf, nrv, standing.amount, credit);
    const change = nrvChange(figures);
    const outcome = {
      item: item.code, as_of: input.asOf, quantity: figures.quantity, cost: figures.cost, nrv,
      written_down: figures.written_down, adjustment: change.toFixed(2), credit,
    };
    if (change.isZero()) return { ...outcome, draft: null };

    const down = change.lt(0);
    const amount = change.abs().toFixed(2);
    // The corpus carries no US GAAP text on this. A recovery waits there for the
    // United States work of release 1.2, as LIFO does (cost-formula.ts); a write-down is proposed.
    const usGaap = (await booksOf(client, scope)) === 'us_gaap';
    if (usGaap && !down) {
      throw new AccountingError('INVENTORY_NRV_RECOVERY_US_GAAP', { key: 'error.INVENTORY_NRV_RECOVERY_US_GAAP', params: { code: item.code, amount } });
    }
    const period = periodOf(await loadPeriods(client, scope.entityId), input.asOf);
    if (!period || period.status === 'hard_close' || period.status === 'locked') {
      throw new AccountingError('INVENTORY_NRV_PERIOD_CLOSED', {
        key: 'inventory.nrv.period_closed', params: { code: item.code, date: input.asOf, amount },
      });
    }
    const results = await roleAccount(client, scope, ADJUSTMENT_ROLE);
    const allowanceAccount = new Decimal(figures.allowance).isZero() ? null : await roleAccount(client, scope, ALLOWANCE_ROLE);

    const what = down ? 'Write-down to net realizable value' : 'Recovery of a write-down to net realizable value';
    const description = `${what} of ${item.code} at ${input.asOf}: cost ${figures.cost}, net realizable value ${nrv}`;
    const line = (account_code: string, signed: Decimal) => ({
      account_code, description, ...(signed.gt(0) ? { debit: signed.toNumber() } : { credit: signed.abs().toNumber() }),
    });
    const balanceLines = [
      ...(allowanceAccount ? [line(allowanceAccount, new Decimal(figures.allowance))] : []),
      ...(new Decimal(figures.inventory).isZero() ? [] : [line(item.inventoryCode, new Decimal(figures.inventory))]),
    ];
    const resultsLine = line(results, change.neg());
    const accounts = balanceLines.map((l) => l.account_code);

    // What approving it would change on the sales dated after the capture: only what the item itself takes.
    const before = new Map(replayItem(item.formula, rows).movements.map((m) => [m.id, m.shouldValue]));
    const after = new Decimal(figures.inventory).isZero() ? [] : replayItem(item.formula, [...rows, {
      id: 'nrv', seq: nextSeq(rows), movementDate: input.asOf, kind: 'cost_adjustment' as const, quantity: '0', value: figures.inventory, writedown: true,
    }]).movements.filter((m) => before.has(m.id) && !m.shouldValue.eq(before.get(m.id)!));
    const recost = after.reduce((s, m) => s.plus(m.shouldValue).minus(before.get(m.id)!), new Decimal(0));

    const draft = await createDraft(scope, {
      payload: {
        entry_date: input.asOf,
        description,
        reference: nrvReference(id),
        lines: down ? [resultsLine, ...balanceLines] : [...balanceLines, resultsLine],
        nrv: { ...figures, nrv, source, credit, allowance_account: allowanceAccount },
      },
      confidence: 1,
      reasoning: [
        `At ${input.asOf} the ${figures.quantity} units held of ${item.code} cost ${figures.cost}, and a person captured ${nrv} as their net ` +
          `realizable value. A write-down of ${Decimal.max(new Decimal(figures.cost).minus(nrv), 0).toFixed(2)} is needed and ${figures.written_down} stands.`,
        down
          ? `The ${amount} still to write down go to results on ${results} and are credited to ${accounts.join(' and ')}, as ` +
            `${NRV_WRITEDOWN_CREDIT_KEY} = ${credit} says. ` + (usGaap
              ? 'The manuals of this system carry no US GAAP text on this comparison: a person confirms it.'
              : 'Inventory is carried at the lower of cost and net realizable value (NIF C-4 as nif-registro.md summarises it), and the ' +
                'write-down is credited to an allowance or to the inventory (IAS 2 as niif-activos.md carries it).')
          : `The ${amount} no longer needed go back to results on ${results}, from ${accounts.join(' and ')}, where they stand: a recovery is ` +
            'mandatory and never exceeds what was written down (IAS 2 as niif-activos.md carries it).',
        ...(item.formula === 'specific_identification'
          ? ['The item is sold by its lots and the figure is one for all it holds: the sum, lot by lot, of the lower of its cost and its net ' +
             'realizable value, so that a lot worth more than its cost does not hide the loss of another. The person who captured it confirms that' +
             (new Decimal(figures.inventory).isZero() ? '.' : '; what goes to the inventory is spread over the lots by their value.')]
          : []),
        ...(after.length > 0
          ? [`Approving it also costs again ${after.length} later movement(s) of the item, ${recost.abs().toFixed(2)} ${recost.lt(0) ? 'more' : 'less'} ` +
            'in total: an entry of its own in an open period, a draft for a closed one.']
          : []),
        'Nothing is posted until a person approves this draft; it is refused if what the item held at that date changes before then.',
        `Source of the net realizable value: ${source}`,
      ].join(' '),
      model: INVENTORY_NRV_PRODUCER,
      userRequest: source,
    }, client);
    return { ...outcome, draft: { id: draft.id, accounts } };
  });
}

async function booksOf(client: pg.PoolClient, scope: InventoryScope): Promise<AccountingStandard> {
  return jurisdictionOf((await client.query<{ incorporation_country: string | null; accounting_standard: string | null }>(
    `SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1 AND tenant_id = $2`,
    [scope.entityId, scope.tenantId]
  )).rows[0]).books;
}
