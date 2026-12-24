import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { recordEntryTrace, type EntryTraceInput } from '../../src/services/payments/entry-trace-service.js';
import { generarPolizas } from '../../src/services/sat/anexo24/polizas-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { AppError, NotFoundError, ValidationError } from '../../src/utils/errors.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';
import { JournalEntryType } from '../../src/types/index.js';

// ============================================================
// MNE-001-595 (#612) · `entry trace record`, AGAINST POSTGRES.
//
// An entry typed with `entry create` that moved the bank has no payment to
// read a trace from. It gets one row of its own, written once from the
// evidence, with one audit row, and no entry created, changed or reversed.
// The voucher then carries its node. Hand figures; every party is synthetic.
// ============================================================

const CLABE = '012180001234567895';
const TO_ACCOUNT = '014180000000002228';
const REQUEST = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
const BENEF = { beneficiary: 'Equipos Sinteticos SA de CV', beneficiaryRfc: 'ESI010101AB1' };

let f: Fixture;
let sister: Fixture;
let bankId: string;
let payrollBankId: string;

/** A posted entry of `amount`: debit `debit`, credit `credit`, typed with no source unless one is given. */
async function typed(date: string, debit: string, credit: string, amount: string, sourceType?: string): Promise<{ id: string; number: string }> {
  const e = await createJournalEntry(
    f.entityId, date, JournalEntryType.STANDARD, 'Compra tecleada',
    [
      { account_id: debit, debit_amount: amount, credit_amount: null, description: 'cargo' },
      { account_id: credit, debit_amount: null, credit_amount: amount, description: 'abono' },
    ],
    f.userId,
    { autoPost: true, ...(sourceType !== undefined ? { sourceType, sourceId: uuidv4() } : {}) }
  );
  return { id: e.id, number: e.entry_number };
}

const transfer = (over: Partial<EntryTraceInput> = {}): EntryTraceInput =>
  ({ bankAccountId: bankId, method: 'transfer', toAccount: TO_ACCOUNT, toBank: '014', ...BENEF, ...over });

const record = (id: string, input: EntryTraceInput, reason = 'CEP de la transferencia', entityId = f.entityId) =>
  recordEntryTrace(entityId, id, input, reason, f.userId);

async function traces(entryId: string) {
  return (await query<Record<string, string | null>>(
    `SELECT method, check_number, cuenta_destino, banco_destino_sat, beneficiario, beneficiario_rfc
       FROM journal_entry_payment_traces WHERE journal_entry_id = $1`, [entryId]
  )).rows;
}

async function auditRows(entryId: string) {
  return (await query<{ action: string; new_values: Record<string, unknown>; reason: string }>(
    `SELECT action, new_values, reason FROM audit_log
      WHERE entity_type = 'journal_entries' AND entity_id = $1 AND new_values->>'evento' = 'complete_trace'`, [entryId]
  )).rows;
}

/** Every entry of the entity and every line, whole: recording a trace touches none. */
async function ledger(): Promise<string> {
  await drainAttestations(2000);
  const r = await query<{ row: unknown }>(
    `SELECT jsonb_build_object('entry', to_jsonb(je), 'lines',
              (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.line_number) FROM journal_entry_lines l WHERE l.journal_entry_id = je.id)) AS row
       FROM journal_entries je WHERE je.entity_id = $1 ORDER BY je.id`, [f.entityId]
  );
  return JSON.stringify(r.rows);
}

const month = (m: string) => generarPolizas(f.entityId, { periodo: `2026-${m}`, solicitud: REQUEST });
const voucherOf = (xml: string, entry: string) =>
  xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '';
const untraced = (r: Awaited<ReturnType<typeof month>>, entry: string) =>
  r.hallazgos.filter((h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry);

beforeAll(async () => {
  f = await crearInquilino('MNE-001-595 entry trace');
  sister = await crearEntidadHermana(f, 'MNE-001-595 sister');
  await query(`UPDATE legal_entities SET name = 'Entidad de Prueba SA', tax_id = 'EPR010101AB1' WHERE id = $1`, [f.entityId]);
  bankId = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id,
       currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Operativa BBVA','BBVA México',$3,'MXN','012',$4,$5,true)`,
    [bankId, f.entityId, f.roles['banco'], encrypt(CLABE), CLABE.slice(-4)]
  );
  payrollBankId = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, sat_bank_code, is_active)
     VALUES ($1,$2,'Nómina Banorte','Banorte',$3,'MXN','072',true)`,
    [payrollBankId, f.entityId, f.cuentas['1112']]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('T1 · a SPEI of 2,500.00 typed as an entry gets its trace', () => {
  it('blocks before naming the command, and after it goes out as a Transferencia, validates and posts nothing', async () => {
    const e = await typed('2026-11-03', f.cuentas['6100'], f.roles['banco'], '2500.00');

    const before = untraced(await month('11'), e.number);
    expect(before).toHaveLength(1);
    expect(before[0].detalle).toContain(`entry trace record ${e.number} --bank <cuenta>`);

    const ledgerBefore = await ledger();
    const r = await record(e.id, transfer());
    expect(r).toMatchObject({ entryNumber: e.number, outcome: 'recorded', method: 'transfer', period: '2026-11', periodStatus: 'open', archivedVoucherFiles: 0 });
    expect(r.fields.map((x) => `${x.flag} ${x.shown}`)).toEqual([
      '--bank Operativa BBVA', '--to-account …2228', '--to-bank 014',
      '--beneficiary Equipos Sinteticos SA de CV', '--beneficiary-rfc ESI010101AB1',
    ]);
    expect(await ledger()).toBe(ledgerBefore);
    expect(await auditRows(e.id)).toEqual([{
      action: 'update', reason: 'CEP de la transferencia',
      new_values: {
        evento: 'complete_trace', method: 'transfer', bank_account_id: bankId, bank_account: 'Operativa BBVA',
        cuenta_destino: '…2228', banco_destino_sat: '014', beneficiario: 'Equipos Sinteticos SA de CV',
        beneficiario_rfc: 'ESI010101AB1', period_status: 'open', journal_entry: e.number, archived_voucher_files: 0,
      },
    }]);

    const after = await month('11');
    expect(untraced(after, e.number)).toEqual([]);
    expect(voucherOf(after.xml, e.number)).toContain(
      `<PLZ:Transferencia CtaOri="${CLABE}" BancoOriNal="012" CtaDest="${TO_ACCOUNT}" BancoDestNal="014" ` +
      'Fecha="2026-11-03" Benef="Equipos Sinteticos SA de CV" RFC="ESI010101AB1" Monto="2500.00" Moneda="MXN"/>'
    );
    expect(validateAgainstOfficialXsd(after.xml, 'journal')).toEqual({ valid: true, errors: [] });
  }, 90_000);
});

describe('T2 · a cheque of 580.00, and a repeat', () => {
  it('goes out as a Cheque from our account; the same values again are unchanged, other values refused', async () => {
    const e = await typed('2026-10-07', f.cuentas['6100'], f.roles['banco'], '580.00');
    const paidByCheck: EntryTraceInput = { bankAccountId: bankId, method: 'check', checkNumber: '000123', ...BENEF };
    expect((await record(e.id, paidByCheck)).outcome).toBe('recorded');
    expect(voucherOf((await month('10')).xml, e.number)).toContain(
      `<PLZ:Cheque Num="000123" BanEmisNal="012" CtaOri="${CLABE}" Fecha="2026-10-07" ` +
      'Benef="Equipos Sinteticos SA de CV" RFC="ESI010101AB1" Monto="580.00" Moneda="MXN"/>'
    );
    expect((await record(e.id, paidByCheck)).outcome).toBe('unchanged');
    const other = await record(e.id, { ...paidByCheck, checkNumber: '000124' }).catch((x: unknown) => x);
    expect(other).toBeInstanceOf(ValidationError);
    expect((other as ValidationError).messageKey?.key).toBe('entry.trace.already_recorded');
    expect(await traces(e.id)).toHaveLength(1);
    expect(await auditRows(e.id)).toHaveLength(1);
  }, 60_000);
});

describe('T3 · the row is insert-only, and isolated by tenant', () => {
  it('an UPDATE and a DELETE are refused by the trigger', async () => {
    const e = await typed('2026-10-08', f.cuentas['6100'], f.roles['banco'], '100.00');
    await record(e.id, transfer());
    await expect(query(`UPDATE journal_entry_payment_traces SET beneficiario = 'Otro' WHERE journal_entry_id = $1`, [e.id]))
      .rejects.toThrow(/insert-only: UPDATE refused/);
    await expect(query('DELETE FROM journal_entry_payment_traces WHERE journal_entry_id = $1', [e.id]))
      .rejects.toThrow(/insert-only: DELETE refused/);
    expect(await traces(e.id)).toHaveLength(1);
  }, 60_000);

  it('the policy loop of rls-policies.sql gave it tenant_isolation, forced, on its tenant_id', async () => {
    const r = await query<{ rls: boolean; forced: boolean; qual: string }>(
      `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, p.qual
         FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname AND p.schemaname = 'public'
        WHERE c.relname = 'journal_entry_payment_traces' AND p.policyname = 'tenant_isolation'`
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ rls: true, forced: true });
    expect(r.rows[0].qual).toContain('tenant_id = app_current_tenant()');
  });

  it('the append_only arrays leave mnemosine_app SELECT and INSERT only — or say the role is not here', async () => {
    const role = await query(`SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_app'`);
    if (role.rows.length === 0) {
      // No role, no privilege to read: criterion E0.3 alone guards the two arrays here.
      expect(role.rows, 'mnemosine_app does not exist in this cluster').toHaveLength(0);
      return;
    }
    const r = await query<{ can_update: boolean; can_delete: boolean; can_insert: boolean; can_select: boolean }>(
      `SELECT has_table_privilege('mnemosine_app', 'public.journal_entry_payment_traces', 'UPDATE') AS can_update,
              has_table_privilege('mnemosine_app', 'public.journal_entry_payment_traces', 'DELETE') AS can_delete,
              has_table_privilege('mnemosine_app', 'public.journal_entry_payment_traces', 'INSERT') AS can_insert,
              has_table_privilege('mnemosine_app', 'public.journal_entry_payment_traces', 'SELECT') AS can_select`
    );
    expect(r.rows[0]).toEqual({ can_update: false, can_delete: false, can_insert: true, can_select: true });
  });
});

describe('T4 · a hard-closed month, and two records at once', () => {
  it('is recorded with no gate, and says the state', async () => {
    const e = await typed('2026-09-15', f.cuentas['6100'], f.roles['banco'], '348.00');
    await query(`UPDATE fiscal_periods SET status = 'hard_close', hard_close_date = NOW() WHERE id = $1`, [f.periodos[9]]);
    const ledgerBefore = await ledger();
    expect(await record(e.id, transfer())).toMatchObject({ period: '2026-09', periodStatus: 'hard_close' });
    expect((await auditRows(e.id))[0].new_values).toMatchObject({ period_status: 'hard_close' });
    expect(await ledger()).toBe(ledgerBefore);
  }, 60_000);

  it('exactly one of two concurrent records writes', async () => {
    const e = await typed('2026-04-15', f.cuentas['6100'], f.roles['banco'], '464.00');
    const outcomes = await Promise.allSettled([
      record(e.id, transfer()),
      record(e.id, transfer({ toAccount: '014180000000003331' })),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0].reason).toBeInstanceOf(AppError);
    expect(await traces(e.id)).toHaveLength(1);
  }, 60_000);
});

describe('T5 · refusals write nothing', () => {
  it.each<[string, () => Promise<{ id: string; number: string }>, Partial<EntryTraceInput>, string]>([
    ['an entry with a source', () => typed('2026-05-04', f.cuentas['6100'], f.roles['banco'], '58.00', 'bill'), {}, 'entry.trace.has_source'],
    ['an entry that moves no bank', () => typed('2026-05-05', f.cuentas['6100'], f.roles['cxp'], '58.00'), {}, 'entry.trace.no_bank'],
    ['an entry that moves two of our banks, told as a payment to a third party', () => typed('2026-05-06', f.cuentas['1112'], f.roles['banco'], '58.00'), {}, 'entry.trace.between_own'],
    ['money that came in', () => typed('2026-05-07', f.roles['banco'], f.cuentas['4100'], '58.00'), {}, 'entry.trace.money_in'],
    ['a bank account the entry did not move', () => typed('2026-05-08', f.cuentas['6100'], f.roles['banco'], '58.00'), { bankAccountId: 'payroll' }, 'entry.trace.bank_not_in_entry'],
    ['no reason', () => typed('2026-05-09', f.cuentas['6100'], f.roles['banco'], '58.00'), { reason: ' ' } as never, 'entry.trace.reason_required'],
  ])('%s', async (_case, make, over, key) => {
    const e = await make();
    const { reason, ...rest } = over as Partial<EntryTraceInput> & { reason?: string };
    const input = transfer({ ...rest, ...(rest.bankAccountId === 'payroll' ? { bankAccountId: payrollBankId } : {}) });
    const err = await record(e.id, input, reason ?? 'CEP').catch((x: unknown) => x);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).messageKey?.key).toBe(key);
    expect(await traces(e.id)).toEqual([]);
    expect(await auditRows(e.id)).toEqual([]);
  }, 60_000);

  it('a draft and a reversal mirror', async () => {
    const draft = await createJournalEntry(f.entityId, '2026-05-10', JournalEntryType.STANDARD, 'Borrador', [
      { account_id: f.cuentas['6100'], debit_amount: '10.00', credit_amount: null, description: 'cargo' },
      { account_id: f.roles['banco'], debit_amount: null, credit_amount: '10.00', description: 'abono' },
    ], f.userId);
    expect(((await record(draft.id, transfer()).catch((x: unknown) => x)) as ValidationError).messageKey?.key).toBe('entry.trace.not_posted');
    const e = await typed('2026-05-11', f.cuentas['6100'], f.roles['banco'], '10.00');
    const mirror = await reverseJournalEntry(e.id, f.userId, { reason: 'duplicado', reversalDate: '2026-05-12' });
    expect(((await record(mirror.id, transfer()).catch((x: unknown) => x)) as ValidationError).messageKey?.key).toBe('entry.trace.mirror');
    expect(await traces(mirror.id)).toEqual([]);
  }, 60_000);

  it('another entity\'s entry answers the same NotFoundError as a random id', async () => {
    const e = await typed('2026-05-13', f.cuentas['6100'], f.roles['banco'], '10.00');
    const theirs = await record(e.id, transfer(), 'CEP', sister.entityId).catch((x: unknown) => x);
    const random = uuidv4();
    const nobody = await record(random, transfer(), 'CEP', sister.entityId).catch((x: unknown) => x);
    expect(theirs).toBeInstanceOf(NotFoundError);
    expect((theirs as Error).message).toBe((nobody as Error).message.replace(random, e.id));
    expect(await traces(e.id)).toEqual([]);
  }, 60_000);
});
