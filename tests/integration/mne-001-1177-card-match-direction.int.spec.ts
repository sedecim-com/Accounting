import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { olvidarAlcances, entityScope } from '../../src/database/scope.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { findBestMatch } from '../../src/services/banking/matching.js';
import {
  aplicarCotejos,
  correrCotejo,
  crearGrupoDeCotejo,
} from '../../src/services/banking/match-service.js';
import bankReconciliationRouter from '../../src/api/rest/routes/bank-reconciliation.js';

// ============================================================
// MNE-001-1177 (#97) · the per-line matcher of a credit-card account reads
// the liability's sign.
//
// A card statement is stored as the issuer prints it, the debt positive
// (MNE-001-1154): a purchase is +, a payment to the card is −. The matcher
// read every bank amount as an asset does (+ in, − out), so on a card a
// purchase looked for customer receipts and a payment looked for vendor
// payments. The lines below are written as the importer stores a card
// statement, whatever its format: the matcher reads `bank_transactions`, never
// the file.
//
// Figures by hand. A 1,160.00 purchase with the card is booked Dr expense /
// Cr card (a CREDIT line on the card's GL account); a 2,230.00 payment to the
// card is Dr card / Cr bank (a DEBIT line). A customer invoice of 1,160.00 and
// a vendor bill of 2,230.00, same day, are the decoys the old reading picked.
// Each case has its own amount because posted book lines outlive `reset`.
//
// The CLI's own path (`bank match run|apply|create`, match-service.ts) read
// the card's statement sign against a document signed in the ledger's frame,
// so after the matcher was fixed it skipped the right card proposal as
// `direccion-opuesta` and refused the pairing by hand. It reads the same rule
// now (`inLedgerFrame`, statement-sign.ts), and an asset account still refuses
// opposite directions.
// ============================================================

let f: Fixture;
let card: string;
let cardGl: string;
let checking: string;
const date = () => fechaEnPeriodo();

async function invoice(total: string): Promise<string> {
  const id = uuidv4();
  const cust = uuidv4();
  const subtotal = (Number(total) / 1.16).toFixed(2);
  const tax = (Number(total) - Number(subtotal)).toFixed(2);
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1,$2,$3,'Cliente','MXN',$4)`,
    [cust, f.entityId, `C-${cust.slice(0, 8)}`, f.userId]
  );
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, invoice_date, due_date,
       subtotal, tax_amount, total_amount, amount_due, amount_paid, currency_code, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$8,0,'MXN','sent',$9)`,
    [id, f.entityId, `INV-${id.slice(0, 8)}`, cust, date(), subtotal, tax, total, f.userId]
  );
  return id;
}

async function bill(total: string): Promise<string> {
  const id = uuidv4();
  const vendor = uuidv4();
  const subtotal = (Number(total) / 1.16).toFixed(2);
  const tax = (Number(total) - Number(subtotal)).toFixed(2);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type,
       payment_terms, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor','XEXX010101000','rfc','Net 30','MXN',$4)`,
    [vendor, f.entityId, `V-${vendor.slice(0, 8)}`, f.userId]
  );
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount,
       amount_due, currency_code, bill_date, due_date, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'MXN',$8,$8,'approved',$9)`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendor, subtotal, tax, total, date(), f.userId]
  );
  return id;
}

/** A posted two-line entry; returns the id of the line on `onCard`'s side. */
async function cardEntry(amount: string, side: 'debit' | 'credit', other: string, memo: string): Promise<string> {
  const onCard = side === 'debit'
    ? { account_id: cardGl, debit_amount: amount, credit_amount: null, description: memo }
    : { account_id: cardGl, debit_amount: null, credit_amount: amount, description: memo };
  const counter = side === 'debit'
    ? { account_id: other, debit_amount: null, credit_amount: amount, description: memo }
    : { account_id: other, debit_amount: amount, credit_amount: null, description: memo };
  const entry = await createJournalEntry(
    f.entityId, date(), JournalEntryType.STANDARD, memo, [onCard, counter], f.userId, { autoPost: true }
  );
  const line = await query<{ id: string }>(
    `SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2`,
    [entry.id, cardGl]
  );
  return line.rows[0].id;
}

async function expenseAccount(): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT a.id FROM accounts a
      WHERE a.entity_id = $1 AND a.account_type = 'expense' AND a.is_active
        AND NOT EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = a.id)
      ORDER BY a.code COLLATE "C" LIMIT 1`,
    [f.entityId]
  );
  return r.rows[0].id;
}

async function bankTx(account: string, amount: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, bank_transaction_id, transaction_date,
       amount, transaction_type, description, is_matched)
     VALUES ($1,$2,$3,$4,$5::numeric,$6,'Movimiento',false)`,
    [id, account, `TX-${id.slice(0, 8)}`, date(), amount, Number(amount) < 0 ? 'debit' : 'credit']
  );
  return id;
}

async function best(account: string, txId: string): Promise<string | undefined> {
  const tx = await query('SELECT * FROM bank_transactions WHERE id = $1', [txId]);
  const r = await findBestMatch(account, tx.rows[0] as never, entityScope(f.tenantId, f.entityId));
  return r?.match_id;
}

async function autoMatch(account: string): Promise<number> {
  const s = await levantar([['/v1/bank-accounts', bankReconciliationRouter]], sesionDe(f));
  try {
    const r = await pedir(s, 'POST', `/v1/bank-accounts/${account}/auto-match`);
    expect(r.status).toBe(200);
    return (r.body.data as { matched: number }).matched;
  } finally {
    await s.cerrar();
  }
}

/**
 * Clears the lines, the matches and the open documents. Book lines stay (a
 * posted line is not unposted), so each case uses its own amount.
 */
async function reset(): Promise<void> {
  await query(
    `DELETE FROM reconciliation_matches WHERE bank_transaction_id IN
       (SELECT id FROM bank_transactions WHERE bank_account_id = ANY($1::uuid[]))`,
    [[card, checking]]
  );
  await query('DELETE FROM bank_transactions WHERE bank_account_id = ANY($1::uuid[])', [[card, checking]]);
  await query(`UPDATE invoices SET status = 'paid' WHERE entity_id = $1`, [f.entityId]);
  await query(`UPDATE bills SET status = 'paid' WHERE entity_id = $1`, [f.entityId]);
}

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-1177 card match direction');
  cardGl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, normal_balance, entity_id, created_by)
     VALUES ($1, '2105-CARD', 'Tarjeta corporativa', 'liability', 'credit', $2, $3)`,
    [cardGl, f.entityId, f.userId]
  );
  card = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Tarjeta corporativa','Banco de prueba',$3,'MXN','credit-card')`,
    [card, f.entityId, cardGl]
  );
  checking = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Operativa','Banco de prueba',$3,'MXN','checking')`,
    [checking, f.entityId, f.roles.banco ?? Object.values(f.cuentas)[0]]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('MNE-001-1177 · a credit-card line is matched in the liability frame', () => {
  it('a 1,160.00 card purchase (+) matches the 1,160.00 expense paid with the card, not a same-day customer invoice', async () => {
    await reset();
    const inv = await invoice('1160.00');
    const expense = await cardEntry('1160.00', 'credit', await expenseAccount(), 'Compra con tarjeta');
    const tx = await bankTx(card, '1160.00');

    const found = await best(card, tx);
    expect(found).toBe(expense);
    expect(found).not.toBe(inv);

    // And the REST auto-match applies it to the book line, never to the invoice.
    expect(await autoMatch(card)).toBe(1);
    const m = await query<{ matched_entity_type: string; matched_entity_id: string }>(
      'SELECT matched_entity_type, matched_entity_id FROM reconciliation_matches WHERE bank_transaction_id = $1',
      [tx]
    );
    expect(m.rows).toEqual([{ matched_entity_type: 'journal_entry_line', matched_entity_id: expense }]);
  });

  it('a 3,480.00 card purchase (+) matches a 3,480.00 vendor bill, not a same-day customer invoice', async () => {
    await reset();
    const inv = await invoice('3480.00');
    const b = await bill('3480.00');
    const tx = await bankTx(card, '3480.00');
    const found = await best(card, tx);
    expect(found).toBe(b);
    expect(found).not.toBe(inv);
  });

  it('a 2,230.00 payment to the card (−) matches the DEBIT line on the card, not a same-day vendor bill', async () => {
    await reset();
    const b = await bill('2230.00');
    const payment = await cardEntry('2230.00', 'debit', f.roles.banco ?? Object.values(f.cuentas)[0], 'Pago a la tarjeta');
    const tx = await bankTx(card, '-2230.00');
    const found = await best(card, tx);
    expect(found).toBe(payment);
    expect(found).not.toBe(b);
  });

  it('an asset account reads as before: a +4,640.00 deposit still matches the receivable, not the payable', async () => {
    await reset();
    const b = await bill('4640.00');
    const inv = await invoice('4640.00');
    const tx = await bankTx(checking, '4640.00');
    const found = await best(checking, tx);
    expect(found).toBe(inv);
    expect(found).not.toBe(b);
  });
});

describe('MNE-001-1177 · the CLI match path reads a credit-card line in the liability frame', () => {
  const scope = () => entityScope(f.tenantId, f.entityId);
  const ctx = () => ({ userId: f.userId });

  it('`bank match run` applies a 5,800.00 card purchase to the expense paid with the card, not to a same-day invoice', async () => {
    await reset();
    await invoice('5800.00');
    const expense = await cardEntry('5800.00', 'credit', await expenseAccount(), 'Compra con tarjeta, run');
    const tx = await bankTx(card, '5800.00');

    const r = await correrCotejo(scope(), { cuentaId: card, txId: tx }, ctx());
    expect(r.omitidos).toEqual([]);
    expect(r.aplicados.map((a) => [a.txId, a.tipo, a.entidadId, a.importe])).toEqual([
      [tx, 'journal_entry_line', expense, '5800.0000'],
    ]);
    const sealed = await query<{ is_reconciled: boolean }>(
      'SELECT is_reconciled FROM journal_entry_lines WHERE id = $1', [expense]
    );
    expect(sealed.rows[0].is_reconciled).toBe(true);
  });

  it('`bank match apply` applies a 6,960.00 card purchase to the vendor bill', async () => {
    await reset();
    await invoice('6960.00');
    const b = await bill('6960.00');
    const tx = await bankTx(card, '6960.00');

    const r = await aplicarCotejos(scope(), [tx], ctx());
    expect(r.omitidos).toEqual([]);
    expect(r.aplicados.map((a) => [a.txId, a.tipo, a.entidadId])).toEqual([[tx, 'bill', b]]);
  });

  it('`bank match create` accepts a 8,120.00 card purchase against the CREDIT line on the card, totals in the ledger frame', async () => {
    await reset();
    const expense = await cardEntry('8120.00', 'credit', await expenseAccount(), 'Compra con tarjeta, create');
    const tx = await bankTx(card, '8120.00');

    const g = await crearGrupoDeCotejo(scope(), { cuentaId: card, banco: [tx], libros: [{ id: expense }] }, ctx());
    expect(g.cuadre).toMatchObject({ totalBanco: '-8120.0000', totalLibros: '-8120.0000', diferencia: '0.0000', cuadra: true });
    expect(g.cotejos.map((c) => [c.txId, c.entidadId, c.importe, c.parcial])).toEqual([[tx, expense, '8120.0000', false]]);
  });

  it('`bank match create` accepts a 9,280.00 payment to the card (−) against the DEBIT line on the card', async () => {
    await reset();
    const payment = await cardEntry('9280.00', 'debit', f.roles.banco ?? Object.values(f.cuentas)[0], 'Pago a la tarjeta, create');
    const tx = await bankTx(card, '-9280.00');

    const g = await crearGrupoDeCotejo(scope(), { cuentaId: card, banco: [tx], libros: [{ id: payment }] }, ctx());
    expect(g.cuadre).toMatchObject({ totalBanco: '9280.0000', totalLibros: '9280.0000', cuadra: true });
  });

  it('on a card, `bank match create` still refuses opposite directions: a purchase against a customer invoice', async () => {
    await reset();
    const inv = await invoice('10440.00');
    const tx = await bankTx(card, '10440.00');
    await expect(
      crearGrupoDeCotejo(
        scope(), { cuentaId: card, banco: [tx], libros: [{ id: inv, tipo: 'invoice' }], residual: 'keep' }, ctx()
      )
    ).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.bank_match.opposite_directions' } });
  });

  it('an asset account reads as before: `bank match create` refuses a deposit against a vendor bill', async () => {
    await reset();
    const b = await bill('11600.00');
    const tx = await bankTx(checking, '11600.00');
    await expect(
      crearGrupoDeCotejo(
        scope(), { cuentaId: checking, banco: [tx], libros: [{ id: b, tipo: 'bill' }], residual: 'keep' }, ctx()
      )
    ).rejects.toMatchObject({ messageKey: { key: 'error.VALIDATION_ERROR.bank_match.opposite_directions' } });
  });
});
