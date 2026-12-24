import { v4 as uuidv4 } from 'uuid';
import { toCalendarDate } from '../../../utils/calendar-date.js';
import { createHash } from 'crypto';
import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../../database/connection.js';
import { decrypt } from '../../../utils/encryption.js';
import { ConflictError, NotFoundError, ValidationError, type KeyedText } from '../../../utils/errors.js';
import type { EntityScope } from '../../../database/scope.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { corridaEnEntidad } from '../common/alcance-nomina.js';
import { runIsReleased, type PayRunStatus } from '../common/pay-run-release.js';
import type { NachaCompanyInfo } from './nacha-company.js';

// ============================================================
// NACHA ACH Direct Deposit File Generator (PPD format)
// 94-char fixed-width records. Mandatory for bank submission.
// Reference: NACHA Operating Rules.
// ============================================================

function pad(value: string | number, len: number, left = false, fill = ' '): string {
  const s = String(value);
  if (s.length > len) return s.slice(0, len);
  return left ? fill.repeat(len - s.length) + s : s + fill.repeat(len - s.length);
}

function padN(n: number, len: number): string {
  return pad(Math.round(n).toString(), len, true, '0');
}

// #241 · El fichero ACH lleva la fecha efectiva del pago, y se leía por sus
// campos UTC: `pay_date` es DATE y pg lo entrega a medianoche LOCAL, así que al
// oeste de Greenwich un 2026-01-01 salía como `251231` — día Y año. Y el mismo
// `pay_date` se inserta crudo en `direct_deposit_batches.effective_date`, de
// modo que el fichero que va al banco y la fila que lo registra se
// contradecían en la misma operación.
export function yymmdd(date: Date | string): string {
  const [yyyy, mm, dd] = toCalendarDate(date).split('-');
  return yyyy.slice(2) + mm + dd;
}

function hhmm(): string {
  const d = new Date();
  return String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0');
}

/** The files whose paychecks go in no other; one `rejected` or `returned` lets them go. */
const LIVE_BATCH = ['draft', 'submitted', 'settled'];
/** The files a person can replace: never one the bank settled. */
const REPLACEABLE_BATCH = ['draft', 'submitted', 'returned'];

/** The file a person declares never delivered, or refused by the bank, and why. */
export interface DepositReplacement {
  batchId: string;
  reason: string;
}

/** Why a paycheck of the run is not in the file. */
export type DepositExclusionReason =
  | 'already_in_file'
  | 'no_net_pay'
  | 'employee_not_us'
  | 'no_bank_account'
  | 'incomplete_bank_account';

/** A paycheck the file does not carry. No bank datum goes in here: it is printed, answered and audited. */
export interface DepositExclusion {
  paycheck_id: string;
  employee_number: string;
  employee_name: string;
  net_pay: string;
  reason: DepositExclusionReason;
  /** Whether somebody is still owed this pay, by other means; false when there is nothing to pay or another file pays it. */
  payment_pending: boolean;
  /** With `already_in_file`: the file that has it, and the day it was made. */
  batch_id?: string;
  file_made_on?: string;
}

/** Who the file carries, without the account. */
export interface DepositInclusion {
  paycheck_id: string;
  employee_number: string;
  employee_name: string;
  net_pay: string;
}

/** What the file says of its run (MNE-001-1348): `included` and `excluded` add up to `run_net_pay`. */
export interface DepositFileSummary {
  total_amount: number;
  entry_count: number;
  excluded: DepositExclusion[];
  excluded_total: string;
  run_net_pay: string;
  /** The file this one takes the place of, or null. */
  replaces_batch_id: string | null;
}

/** The file to replace, with the status it had. */
interface ReplacedFile { id: string; status: string }

interface AssembledFile {
  content: string;
  included: DepositInclusion[];
  summary: DepositFileSummary;
  payDate: string;
  tenantId: string;
  replaced: ReplacedFile | null;
}

interface BankAccount { routing?: string; account?: string; account_type?: string }

/** The account of an employee, or null when what is stored cannot be read. The datum itself is never said. */
function readBankAccount(encrypted: string): BankAccount | null {
  try {
    const bank: unknown = JSON.parse(decrypt(encrypted));
    return typeof bank === 'object' && bank !== null ? bank : null;
  } catch {
    return null;
  }
}

/** Why no paycheck is left for a file, counted by reason; those in a file, by file. */
function nothingLeft(payRunId: string, excluded: readonly DepositExclusion[]): ConflictError {
  const groups = new Map<string, DepositExclusion[]>();
  for (const e of excluded) {
    const group = `${e.reason} ${e.batch_id ?? ''}`;
    groups.set(group, [...(groups.get(group) ?? []), e]);
  }
  const items: KeyedText[] = [...groups.values()].map((rows) => ({
    key: `payrun.deposit_file.nothing_left.${rows[0].reason}` as const,
    params: { count: rows.length, batch: rows[0].batch_id ?? '', day: rows[0].file_made_on ?? '' },
  }));
  return new ConflictError({
    key: 'payrun.deposit_file.nothing_left',
    params: { id: payRunId },
    lists: { reasons: { join: '; ', items: items.length > 0 ? items : [{ key: 'payrun.deposit_file.nothing_left.no_paychecks' }] } },
  });
}

/** The file to replace, which must be of this run and not settled. */
async function fileToReplace(
  client: pg.PoolClient, scope: EntityScope, payRunId: string, batchId: string
): Promise<ReplacedFile> {
  // The run was read in the entity above, so its id carries the entity. The id
  // is compared as text: one that is not a uuid is not found, like any other.
  const { rows } = await client.query<ReplacedFile>(
    'SELECT id, status FROM direct_deposit_batches WHERE id::text = lower($1) AND pay_run_id = $2 AND tenant_id = $3',
    [batchId, payRunId, scope.tenantId]
  );
  if (rows.length === 0) {
    throw new NotFoundError({ key: 'payrun.deposit_file.batch_not_found', params: { id: payRunId, batch: batchId } });
  }
  if (!REPLACEABLE_BATCH.includes(rows[0].status)) {
    throw new ConflictError({
      key: 'payrun.deposit_file.not_replaceable', params: { batch: batchId, status: rows[0].status },
    });
  }
  return rows[0];
}

/** The replacement as it is stored; without a reason it is refused. */
function statedReplacement(replaces: DepositReplacement | undefined): DepositReplacement | undefined {
  if (replaces === undefined) return undefined;
  const reason = replaces.reason.trim();
  if (reason === '') throw new ValidationError({ key: 'payrun.deposit_file.reason_required' }, 'reason');
  return { batchId: replaces.batchId, reason };
}

/**
 * The ACH file the bank executes, and its response carries every employee's
 * routing and account number DECRYPTED.
 *
 * TEN-11 (#235), measured against Postgres: a session granted only company A
 * asked for company B's pay run and got B's employees' account numbers in the
 * response, plus a batch written over B's run. The run was read with
 * `WHERE pr.id = $1` and nothing else — and a run that did not exist threw a
 * plain Error (500) while a foreign one answered 200, so the status code told
 * the caller which ids exist.
 *
 * The scope is an ENTITY scope by type, not any `Scope`: a tenant scope would
 * compile and reopen exactly the axis this closes. And the entity is reached
 * by path (run → period → schedule), because `pay_runs` has no `entity_id`
 * column — the generic helper would fall back to `tenant_id` and return the
 * sibling's row (measured in T9c). Two traps kept out on purpose:
 * `alcanceDeCorrida` emits an unqualified `tenant_id`, ambiguous with two
 * tables in the FROM; and the path column is `pr.pay_period_id`, never
 * `pp.id` — inside `corridaEnEntidad` the alias `pp` shadows the outer one and
 * the EXISTS would be true for every row.
 */
async function assembleFile(
  client: pg.PoolClient,
  scope: EntityScope,
  payRunId: string,
  companyInfo: NachaCompanyInfo,
  // `lock` when the file is written: the second of two at once waits here and
  // then reads the paychecks as the first left them. The run and then its
  // paychecks, the order of the entry of the run (gl-posting-service.ts).
  { lock, replaces }: { lock: boolean; replaces?: DepositReplacement }
): Promise<AssembledFile> {
  const payRun = await client.query<{ tenant_id: string; pay_date: string; status: PayRunStatus; net: string }>(
    `SELECT pr.tenant_id, pp.pay_date, pr.status, COALESCE(pr.total_net_pay, 0)::text AS net FROM pay_runs pr
     JOIN pay_periods pp ON pp.id = pr.pay_period_id
     WHERE pr.id = $1 AND pr.tenant_id = $2 AND ${corridaEnEntidad('pr.pay_period_id', 3)}
     ${lock ? 'FOR UPDATE OF pr' : ''}`,
    [payRunId, scope.tenantId, scope.entityId]
  );
  // 404, identical to a run that does not exist. It used to be a plain Error:
  // a 500 here and a 200 on a foreign run is an oracle.
  if (payRun.rows.length === 0) throw new NotFoundError('Pay run', payRunId);

  // THE RUN'S STATUS, BEFORE A PAYCHECK IS READ (MNE-001-720, #601): it rides
  // in the statement above, after the scope. A run nobody approved got its
  // file and its batch like any other, and since MNE-001-657 that batch is
  // what stops the run from being calculated again. Refused here, no account
  // is read or decrypted.
  if (!runIsReleased(payRun.rows[0].status)) {
    throw new ConflictError({
      key: 'payrun.deposit_file.run_not_approved',
      params: { id: payRunId, status: payRun.rows[0].status },
    });
  }

  const replaced = replaces ? await fileToReplace(client, scope, payRunId, replaces.batchId) : null;

  const paychecks = await client.query<{
    id: string;
    net_pay: string;
    first_name: string;
    last_name: string;
    employee_number: string;
    country_code: string;
    bank_account_encrypted: string | null;
    batch_id: string | null;
    batch_created_at: Date | null;
  }>(
    `SELECT p.id, p.net_pay, e.first_name, e.last_name, e.employee_number, e.country_code, e.bank_account_encrypted,
            b.id AS batch_id, b.created_at AS batch_created_at
     FROM paychecks p
     JOIN employees e ON e.id = p.employee_id
     LEFT JOIN direct_deposit_batches b
       ON b.id = p.direct_deposit_batch_id AND b.status = ANY($3) AND b.id IS DISTINCT FROM $4::uuid
     WHERE p.pay_run_id = $1 AND e.entity_id = $2
     ORDER BY e.employee_number COLLATE "C", p.id`,
    // The employee's entity too, not only the run's. A paycheck belongs to its
    // EMPLOYEE (alcance-nomina.ts), and while a foreign employee can still be
    // hung on an own run through `/calculate` (TEN-12), this file must not
    // decrypt that employee's account. That paycheck is not named either: the
    // run then does not add up, and the file stops below.
    [payRunId, scope.entityId, LIVE_BATCH, replaced?.id ?? null]
  );

  // EVERY PAYCHECK OF THE RUN IS IN THE FILE OR IN THE LIST OF THOSE LEFT OUT
  // (MNE-001-1348, #1533). The query used to drop who had no account and the
  // loop used to skip an account it could not read, so a person went unpaid
  // and nobody was told.
  const paid: (DepositInclusion & { bank: { routing: string; account: string; account_type?: string }; indName: string })[] = [];
  const excluded: DepositExclusion[] = [];
  const unreadable: string[] = [];
  for (const p of paychecks.rows) {
    const net = new Decimal(p.net_pay);
    const who = {
      paycheck_id: p.id,
      employee_number: p.employee_number,
      employee_name: `${p.first_name} ${p.last_name}`,
      net_pay: net.toFixed(2),
    };
    const leaveOut = (reason: DepositExclusionReason): void => {
      excluded.push({ ...who, reason, payment_pending: reason !== 'no_net_pay' });
    };
    // A paycheck goes in one file: the bank executes each one it is given.
    if (p.batch_id !== null && p.batch_created_at !== null) {
      excluded.push({
        ...who, reason: 'already_in_file', payment_pending: false,
        batch_id: p.batch_id, file_made_on: toCalendarDate(p.batch_created_at),
      });
      continue;
    }
    if (!net.greaterThan(0)) { leaveOut('no_net_pay'); continue; }
    if (p.country_code !== 'US') { leaveOut('employee_not_us'); continue; }
    if (!p.bank_account_encrypted) { leaveOut('no_bank_account'); continue; }
    const bank = readBankAccount(p.bank_account_encrypted);
    if (bank === null) { unreadable.push(`${who.employee_number} ${who.employee_name}`); continue; }
    if (!bank.routing || !bank.account) { leaveOut('incomplete_bank_account'); continue; }
    paid.push({
      ...who,
      bank: { routing: bank.routing, account: bank.account, account_type: bank.account_type },
      indName: who.employee_name.toUpperCase(),
    });
  }
  // SECURITY: the refusal names the employee and never what was stored.
  if (unreadable.length > 0) {
    throw new ConflictError({
      key: 'payrun.deposit_file.bank_account_unreadable',
      params: { id: payRunId, count: unreadable.length, employees: unreadable.join(', ') },
    });
  }
  const sum = (rows: readonly { net_pay: string }[]): Decimal =>
    rows.reduce((total, row) => total.plus(row.net_pay), new Decimal(0));
  const [includedTotal, excludedTotal, runNet] = [sum(paid), sum(excluded), new Decimal(payRun.rows[0].net)];
  if (!includedTotal.plus(excludedTotal).equals(runNet)) {
    throw new ConflictError({
      key: 'payrun.deposit_file.does_not_add_up',
      params: {
        id: payRunId, included: includedTotal.toFixed(2), excluded: excludedTotal.toFixed(2), net: runNet.toFixed(2),
      },
    });
  }

  if (paid.length === 0) throw nothingLeft(payRunId, excluded);

  const effectiveDate = yymmdd(payRun.rows[0].pay_date);
  // La fecha de creación del fichero salía del día UTC —`toISOString()`—, que
  // no es el reloj de nadie: un fichero generado a las 19:00 en México llevaba
  // la fecha del día siguiente. Se pasa el instante y `toCalendarDate` lo lee
  // por sus campos LOCALES, que es el día de la oficina que lo genera. De qué
  // reloj debe salir «hoy» en el resto del sistema es una decisión de panel
  // pendiente (#242); lo que aquí se corrige es que no sea de UTC.
  const fileCreationDate = yymmdd(new Date());
  const fileIdModifier = 'A';
  const batchNumber = 1;

  // File Header (Type 1)
  const fileHeader =
    '1' +
    '01' +
    pad(companyInfo.immediate_destination, 10, true) +
    pad(companyInfo.immediate_origin, 10, true) +
    fileCreationDate +
    hhmm() +
    fileIdModifier +
    '094' +
    '10' +
    '1' +
    pad('BANK', 23) +
    pad(companyInfo.company_name, 23) +
    pad('', 8);

  // Batch Header (Type 5)
  const batchHeader =
    '5' +
    '200' +
    pad(companyInfo.company_name, 16) +
    pad('', 20) +
    pad(companyInfo.company_identification, 10) +
    'PPD' +
    pad('PAYROLL', 10) +
    pad(companyInfo.company_descriptive_date || '', 6) +
    effectiveDate +
    pad('', 3) +
    '1' +
    pad(companyInfo.odfi_routing.slice(0, 8), 8) +
    padN(batchNumber, 7);

  // Entry Detail records (Type 6)
  const entries: string[] = [];
  let hashTotal = 0;
  const debitTotal = 0;
  let creditTotal = 0;
  let entryCount = 0;

  for (const { bank, indName, ...p } of paid) {
    const routing = bank.routing.replace(/\D/g, '').padStart(9, '0').slice(0, 9);
    const transactionCode = bank.account_type === 'savings' ? '32' : '22';
    const cents = new Decimal(p.net_pay).times(100).toNumber();

    const entry =
      '6' +
      transactionCode +
      routing.slice(0, 8) +
      routing.slice(8, 9) +
      pad(bank.account, 17) +
      padN(cents, 10) +
      pad(p.employee_number, 15) +
      pad(indName, 22) +
      '  ' +
      '0' +
      pad(companyInfo.odfi_routing.slice(0, 8), 8) +
      padN(entryCount + 1, 7);

    entries.push(entry);
    hashTotal += parseInt(routing.slice(0, 8), 10);
    creditTotal += cents;
    entryCount++;
  }

  // Batch Control (Type 8)
  const hashStr = String(hashTotal).slice(-10).padStart(10, '0');
  const batchControl =
    '8' +
    '200' +
    padN(entryCount, 6) +
    hashStr +
    padN(debitTotal, 12) +
    padN(creditTotal, 12) +
    pad(companyInfo.company_identification, 10) +
    pad('', 19) +
    pad('', 6) +
    pad(companyInfo.odfi_routing.slice(0, 8), 8) +
    padN(batchNumber, 7);

  // File Control (Type 9)
  const totalRecords = 2 + entries.length + 2; // header + batch + entries + batchctrl + filectrl
  const blockCount = Math.ceil(totalRecords / 10);
  const fileControl =
    '9' +
    padN(1, 6) +         // batch count
    padN(blockCount, 6) +
    padN(entryCount, 8) +
    hashStr +
    padN(debitTotal, 12) +
    padN(creditTotal, 12) +
    pad('', 39);

  let content = [fileHeader, batchHeader, ...entries, batchControl, fileControl].join('\r\n') + '\r\n';

  // Pad to full blocks of 10 with filler records (94 chars of '9')
  const currentRecords = totalRecords;
  const paddingRecords = (10 - (currentRecords % 10)) % 10;
  for (let i = 0; i < paddingRecords; i++) {
    content += '9'.repeat(94) + '\r\n';
  }

  return {
    content,
    included: paid.map(({ bank: _bank, indName: _name, ...who }) => who),
    summary: {
      total_amount: creditTotal / 100,
      entry_count: entryCount,
      excluded,
      excluded_total: excludedTotal.toFixed(2),
      run_net_pay: runNet.toFixed(2),
      replaces_batch_id: replaced?.id ?? null,
    },
    payDate: payRun.rows[0].pay_date,
    tenantId: payRun.rows[0].tenant_id,
    replaced,
  };
}

/**
 * THE DRY RUN: who would go in the file and who would not, under the same
 * refusals. It writes nothing and hands out no account number.
 */
export async function previewNachaFile(
  scope: EntityScope,
  payRunId: string,
  companyInfo: NachaCompanyInfo,
  replacement?: DepositReplacement
): Promise<DepositFileSummary & { included: DepositInclusion[] }> {
  const replaces = statedReplacement(replacement);
  const { summary, included } = await withTransaction((client) =>
    assembleFile(client, scope, payRunId, companyInfo, { lock: false, replaces })
  );
  return { ...summary, included };
}

/** The replaced file ends as `rejected` and lets its paychecks go, under the lock of the run. */
async function rejectReplaced(
  client: pg.PoolClient,
  r: { scope: EntityScope; payRunId: string; replaced: ReplacedFile; reason: string; by: string; userId: string }
): Promise<void> {
  const { tenantId, entityId } = r.scope;
  const { id, status: was } = r.replaced;
  const rejected = await client.query(
    `UPDATE direct_deposit_batches SET status = 'rejected'
      WHERE id = $1 AND pay_run_id = $2 AND tenant_id = $3 AND status = $4 AND status = ANY($5)`,
    [id, r.payRunId, tenantId, was, REPLACEABLE_BATCH]
  );
  if (rejected.rowCount !== 1) {
    throw new ConflictError({ key: 'payrun.deposit_file.changed_meanwhile', params: { id: r.payRunId } });
  }
  // The count is recorded and not compared with the file's: a file made before
  // a paycheck went in one file only may have none left.
  const released = await client.query(
    'UPDATE paychecks SET direct_deposit_batch_id = NULL WHERE direct_deposit_batch_id = $1 AND pay_run_id = $2 AND tenant_id = $3',
    [id, r.payRunId, tenantId]
  );
  await registrarAuditoria(client, {
    tenantId,
    legalEntityId: entityId,
    userId: r.userId,
    action: 'update',
    entityType: 'direct_deposit_batches',
    entityId: id,
    oldValues: { status: was },
    newValues: {
      status: 'rejected', pay_run_id: r.payRunId, replaced_by_batch_id: r.by, paychecks_released: released.rowCount,
    },
    reason: r.reason,
  });
}

/**
 * Builds the file and records it: its batch, the paychecks it carries and its
 * audit row, all of them or none.
 *
 * CONTRACT: `excluded` names every paycheck the file does not carry, with its
 * reason (MNE-001-1348). None of them is linked to the batch, so each can
 * still be paid by other means, or go in a second file of the run. A paycheck
 * in a live file goes in no other: when that file was never delivered or the
 * bank refused it, `replaces` rejects it and makes this one in its place.
 *
 * `deliver` puts the content where it is going before the commit: if that
 * fails, there is no batch either.
 */
export async function generateNachaFile(
  scope: EntityScope,
  payRunId: string,
  companyInfo: NachaCompanyInfo,
  ctx: { userId: string; replaces?: DepositReplacement; deliver?: (content: string) => void }
): Promise<DepositFileSummary & { content: string; batch_id: string }> {
  const replaces = statedReplacement(ctx.replaces);
  return withTransaction(async (client) => {
    const { content, included, summary, payDate, tenantId, replaced } =
      await assembleFile(client, scope, payRunId, companyInfo, { lock: true, replaces });
    const batchId = uuidv4();
    const sha256 = createHash('sha256').update(content).digest('hex');
    const total = new Decimal(summary.total_amount).toFixed(2);
    await client.query(
      `INSERT INTO direct_deposit_batches (
        id, tenant_id, pay_run_id, rail, total_amount, entry_count, effective_date, status, file_sha256
      ) VALUES ($1, $2, $3, 'ach_nacha', $4, $5, $6, 'draft', $7)`,
      [batchId, tenantId, payRunId, total, summary.entry_count, payDate, sha256]
    );

    if (replaced) {
      await rejectReplaced(client, {
        scope, payRunId, replaced, reason: replaces!.reason, by: batchId, userId: ctx.userId,
      });
    }

    // The ids that went into the file, not "any `entryCount` paychecks of the
    // run": that `LIMIT` had no ORDER BY, so which rows got linked to this batch
    // was up to the planner — including paychecks that were skipped for having
    // no bank data, and ones already travelling in another batch. The statement
    // asks again that no live file holds them, whatever was read above.
    const linked = await client.query(
      `UPDATE paychecks p SET direct_deposit_batch_id = $1, payment_method = 'direct_deposit'
       WHERE p.pay_run_id = $2 AND p.tenant_id = $4 AND p.id = ANY($3::uuid[])
         AND (p.direct_deposit_batch_id IS NULL
              OR EXISTS (SELECT 1 FROM direct_deposit_batches b
                          WHERE b.id = p.direct_deposit_batch_id AND NOT b.status = ANY($5)))`,
      [batchId, payRunId, included.map((p) => p.paycheck_id), tenantId, LIVE_BATCH]
    );
    if (linked.rowCount !== included.length) {
      throw new ConflictError({ key: 'payrun.deposit_file.changed_meanwhile', params: { id: payRunId } });
    }

    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: scope.entityId,
      userId: ctx.userId,
      action: 'create',
      entityType: 'direct_deposit_batches',
      entityId: batchId,
      newValues: {
        pay_run_id: payRunId,
        entry_count: summary.entry_count,
        total_amount: total,
        excluded: summary.excluded,
        excluded_total: summary.excluded_total,
        run_net_pay: summary.run_net_pay,
        file_sha256: sha256,
        ...(replaced && { replaces_batch_id: replaced.id }),
      },
      reason: replaces?.reason,
    });
    ctx.deliver?.(content);
    return { content, batch_id: batchId, ...summary };
  });
}
