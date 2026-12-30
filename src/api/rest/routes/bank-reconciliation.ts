import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString, uuidString } from '../../../utils/zod-compat.js';
import { schemaMessage } from '../../../utils/zod-client-errors.js';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, withTransaction } from '../../../database/connection.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { responseLanguage } from '../middleware/locale.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { ConflictError, NotFoundError, NotImplementedError, ValidationError, textIn } from '../../../utils/errors.js';
import { autoMatchUnreconciled } from '../../../services/banking/matching.js';
import { abrirSesion } from '../../../services/banking/reconciliation-service.js';
import { entityScope } from '../../../database/scope.js';
import type { BankTransaction, ReconciliationSession } from '../../../types/index.js';
import { MATCHED_ENTITY_TYPES } from '../../../database/enums.js';
import { finerThanMinorUnit, minorUnitDecimals } from '../../../services/fx/conversion.js';
import { itemErrorText } from '../item-error.js';
import { declararRiesgoRuta } from '../risk.js';
import { declareNotAvailable } from '../not-available.js';
import { arregloAcotado, MAX_MOVIMIENTOS_POR_IMPORTACION } from '../topes.js';

const router = Router();

// ─── Schemas ───
const bankTransactionSchema = z.object({
  bank_transaction_id: boundedString({ min: 1 }),
  transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  posted_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  amount: z.union([z.string(), z.number()]),
  transaction_type: z.enum(['debit', 'credit']).optional(),
  description: z.string(),
  merchant_name: z.string().optional(),
  category: z.string().optional(),
  raw_data: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const importTransactionsSchema = z.object({
  // EL ARREGLO SIN TOPE QUE QUEDABA. Cada movimiento cuesta DOS viajes a la
  // base —comprobar duplicado, insertar— y el manejador los hace en serie:
  // un cuerpo de cien mil filas son doscientos mil viajes atando un worker y
  // una conexión del pool. `xml-ingestion` cerró este mismo hueco en sus dos
  // lotes; éste se quedó abierto. El porqué del número, en topes.ts.
  transactions: arregloAcotado(bankTransactionSchema, {
    tope: MAX_MOVIMIENTOS_POR_IMPORTACION,
    refusal: 'error.VALIDATION_ERROR.cap.bank_transactions',
    minimo: 1,
  }),
  source: z.string().optional(),
  batch_id: z.string().optional(),
});

// The messages of `matched_amount`, rendered once here and not per issue (MNE-001-588).
const REQUIRED = schemaMessage('error.VALIDATION_ERROR.issue.required');
const MATCHED_AMOUNT_POSITIVE = schemaMessage('error.VALIDATION_ERROR.schema.matched_amount_positive');

const matchTransactionSchema = z.object({
  // Pedía 'journal_entry' y 'payment', que no existen, y no dejaba escribir
  // 'journal_entry_line' —el caso más común— ni los dos tipos de pago.
  matched_entity_type: z.enum(MATCHED_ENTITY_TYPES),
  matched_entity_id: uuidString(),
  // CONTRACT: matched_amount is required (422 when absent or not a positive
  // decimal). This changes the published contract: the field was optional and a
  // missing one was stored as 0 (openapi and the body golden are regenerated).
  // The amount is the money the match covers, never a default. The column is
  // an unsigned magnitude DECIMAL(19,4): only a plain positive decimal with at
  // most 15 integer and 4 fractional digits gets through (no NaN, exponent,
  // empty string, zero or negative), so the database never answers 500 to it.
  matched_amount: z.union([z.string(), z.number()], {
    error: (issue) => (issue.input === undefined ? REQUIRED : MATCHED_AMOUNT_POSITIVE),
  }).refine(
    (v) => /^\d{1,15}(\.\d{1,4})?$/.test(String(v)) && new Decimal(String(v)).gt(0),
    schemaMessage('error.VALIDATION_ERROR.schema.matched_amount_scale')
  ),
});

// CONTRACT (MNE-001-286): the session is opened by `abrirSesion`, the service of
// `bank reconciliation open`. `ending_balance_per_bank` is the closing balance the
// caller asserts, as the statement publishes it: it is compared to the statement's
// (422 when they differ) and no longer stored as given. A plain signed decimal
// that fits DECIMAL(19,4). The dates are the exact day the service takes, and
// `statement_id` names the statement when the range has more than one.
const createReconciliationSchema = z.object({
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ending_balance_per_bank: z.union([z.string(), z.number()]).refine(
    (v) => /^-?\d{1,15}(\.\d{1,4})?$/.test(String(v)),
    schemaMessage('error.VALIDATION_ERROR.schema.ending_balance_per_bank_decimal')
  ),
  statement_id: uuidString().optional(),
});


// ============================================================
// LA CUENTA Y EL MOVIMIENTO, ACOTADOS POR LA ENTIDAD DE QUIEN LLAMA
//
// El arreglo de `auto-match` (más abajo) cerró UNA de las ocho rutas de este
// archivo y no barrió las hermanas. Ejecutado contra Postgres con dos
// entidades del mismo inquilino, el mismo ataque seguía funcionando por
// cuatro de ellas: con el UUID de una cuenta ajena se le METÍAN movimientos
// al extracto (`import` → 200, una fila nueva), se le LEÍA el extracto
// (`unmatched` → 200 con sus movimientos), se COTEJABA su movimiento contra
// una factura (`match` → 200, fila en reconciliation_matches) y se le ABRÍA
// una sesión de conciliación (`reconciliations` → 201).
//
// La última es la peor: `period-close.ts` lee el estado de la sesión como
// evidencia de que la cuenta fue verificada, así que abrir sesiones en los
// libros de otro es escribir en SU cierre.
//
// Dos rutas de este archivo daban una falsa sensación de acotamiento con
// `WHERE entity_id = (SELECT entity_id FROM bank_accounts WHERE id = $1)`.
// Eso no acota nada: deduce la entidad DE LA CUENTA QUE PIDE EL ATACANTE, así
// que siempre casa. La entidad tiene que venir del TOKEN, nunca del parámetro.
//
// 404 y no 403, como el resto del sistema: quien no es dueño no distingue una
// cuenta ajena de una inexistente.
//
// Y ACOTAR NO BASTA SI LA ENTIDAD NO ESTÁ VALIDADA. La primera versión de este
// arreglo filtraba por `req.entityId` sin montar `requireEntityAccess`, y el
// criterio E2.1 lo cazó: `req.entityId` sale de la cabecera `x-entity-id`, así
// que sin esa guarda el atacante nombra la entidad hermana y el filtro nuevo lo
// obedece — se acota, pero a la entidad que él eligió. Por eso las siete rutas
// montan la guarda: valida que TODA entidad que la petición nombre sea suya.
// ============================================================

interface CallerBankAccount {
  id: string;
  entity_id: string;
  account_name: string;
  currency_code: string;
}

async function cuentaDelLlamador(req: Request, accountId: string): Promise<CallerBankAccount> {
  const r = await query<CallerBankAccount>(
    'SELECT id, entity_id, account_name, currency_code FROM bank_accounts WHERE id = $1 AND entity_id = $2',
    [accountId, req.entityId]
  );
  if (r.rows.length === 0) throw new NotFoundError('Bank Account', accountId);
  return r.rows[0];
}

async function movimientoDelLlamador(req: Request, txId: string): Promise<BankTransaction> {
  const r = await query<BankTransaction>(
    `SELECT bt.* FROM bank_transactions bt
       JOIN bank_accounts ba ON ba.id = bt.bank_account_id
      WHERE bt.id = $1 AND ba.entity_id = $2`,
    [txId, req.entityId]
  );
  if (r.rows.length === 0) throw new NotFoundError('Bank Transaction', txId);
  return r.rows[0];
}

// SECURITY: the table that holds each matchable document kind, and how it reaches its
// legal entity (the matched document must belong to the caller's entity; 404 and
// not 403, see the banner above). Fixed literals: the type comes from a closed enum, never SQL.
const DOCUMENT_ENTITY_SQL: Record<(typeof MATCHED_ENTITY_TYPES)[number], string> = {
  invoice: 'SELECT 1 FROM invoices WHERE id = $1 AND entity_id = $2',
  bill: 'SELECT 1 FROM bills WHERE id = $1 AND entity_id = $2',
  // MNE-001-498 · a transfer of customer credit moved no money, so it is no bank match.
  customer_payment: "SELECT 1 FROM customer_payments WHERE id = $1 AND entity_id = $2 AND payment_method <> 'balance_transfer'",
  // MNE-001-898 · nor did the balance a vendor's credit note left.
  vendor_payment: "SELECT 1 FROM vendor_payments WHERE id = $1 AND entity_id = $2 AND payment_method <> 'vendor_credit'",
  journal_entry_line:
    'SELECT 1 FROM journal_entry_lines l JOIN journal_entries je ON je.id = l.journal_entry_id WHERE l.id = $1 AND je.entity_id = $2',
};

/** 404 unless the matched document belongs to the caller's entity (same answer as a missing one). */
async function callerOwnedDocument(req: Request, kind: (typeof MATCHED_ENTITY_TYPES)[number], id: string): Promise<void> {
  const r = await query(DOCUMENT_ENTITY_SQL[kind], [id, req.entityId]);
  if (r.rows.length === 0) throw new NotFoundError('Matched document', id);
}

/**
 * MNE-001-1020 (#1066) · `bank statement import`'s refusal, at this door: a
 * movement finer than the minor unit of the account's currency would enter and
 * then be skipped by the treasury as `finer-than-minor-unit`, never reaching the
 * books. CONTRACT: the whole body is refused with 422 VALIDATION_ERROR before
 * any row is written, naming the first such transaction; before, it entered.
 */
function refuseFinerThanMinorUnit(
  transactions: ReadonlyArray<{ bank_transaction_id: string; amount: string | number }>,
  account: CallerBankAccount
): void {
  const currency = account.currency_code.trim().toUpperCase();
  // An amount that is not a number is left to the row's own error, as before.
  const finer = (amount: string | number): boolean => {
    try {
      return finerThanMinorUnit(currency, [String(amount).trim()]) !== undefined;
    } catch {
      return false;
    }
  };
  const index = transactions.findIndex((tx) => finer(tx.amount));
  if (index < 0) return;
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.bank_movement_minor_unit.rest',
    params: {
      index,
      reference: transactions[index].bank_transaction_id,
      amount: String(transactions[index].amount).trim(),
      currency,
      decimals: minorUnitDecimals(currency),
      account: account.account_name,
    },
  });
}

// POST /v1/bank-accounts/:account_id/import
router.post('/:account_id/import', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'bank_transactions (staging bancario); NUNCA journal_entries' }), requirePermission('journal_entries:create'), requireEntityAccess, validateBody(importTransactionsSchema), asyncHandler(async (req: Request, res: Response) => {
  const { transactions } = req.body;
  const account = await cuentaDelLlamador(req, req.params.account_id);
  refuseFinerThanMinorUnit(transactions, account);

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const tx of transactions) {
    try {
      const existing = await query(
        `SELECT id FROM bank_transactions WHERE bank_account_id = $1 AND bank_transaction_id = $2`,
        [req.params.account_id, tx.bank_transaction_id]
      );

      if (existing.rows.length > 0) { skipped++; continue; }

      await query(
        `INSERT INTO bank_transactions (
          id, bank_account_id, bank_transaction_id, transaction_date, posted_date,
          amount, transaction_type, description, merchant_name, category, raw_data, import_batch_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          uuidv4(), req.params.account_id, tx.bank_transaction_id,
          tx.transaction_date, tx.posted_date || null,
          tx.amount, tx.transaction_type || 'debit',
          tx.description, tx.merchant_name || null, tx.category || null,
          tx.raw_data ? JSON.stringify(tx.raw_data) : null,
          req.body.batch_id || uuidv4(),
        ]
      );
      imported++;
    } catch (err) {
      errors.push(`Transaction ${tx.bank_transaction_id}: ${itemErrorText(err, res)}`);
    }
  }

  res.json({
    data: { imported, skipped, errors, batch_id: req.body.batch_id },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/bank-accounts/:account_id/transactions/unmatched
router.get('/:account_id/transactions/unmatched', requirePermission('journal_entries:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  await cuentaDelLlamador(req, req.params.account_id);
  const result = await query<BankTransaction>(
    `SELECT * FROM bank_transactions
     WHERE bank_account_id = $1 AND is_matched = false
     ORDER BY transaction_date DESC`,
    [req.params.account_id]
  );

  res.json({
    data: result.rows,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/bank-transactions/:id/match-suggestions
router.get('/transactions/:id/suggestions', requirePermission('journal_entries:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const tx = await movimientoDelLlamador(req, req.params.id);
  const amount = new Decimal(tx.amount).abs();
  const tolerance = amount.times(0.01); // 1% tolerance

  // Find matching invoices
  const invoiceMatches = await query(
    `SELECT 'invoice' as type, id, invoice_number as reference, total_amount as amount, invoice_date as date
     FROM invoices
     WHERE entity_id = $1
     AND ABS(total_amount - $2) <= $3
     AND status IN ('sent', 'partially_paid')
     ORDER BY ABS(total_amount - $2) ASC
     LIMIT 5`,
    [req.entityId, amount.toFixed(4), tolerance.toFixed(4)]
  );

  // Find matching bills.
  //
  // Acotada DIRECTAMENTE por la entidad del token, igual que la consulta de
  // facturas de arriba. Decía `entity_id = (SELECT entity_id FROM bank_accounts
  // WHERE id = $1)`, y eso no sólo no acotaba nada —deducía la entidad de la
  // cuenta que pedía quien llamaba— sino que dejó de funcionar cuando el
  // arreglo de la frontera hizo que `$1` pasara a ser la ENTIDAD y no la
  // cuenta: una entidad nunca es un `bank_accounts.id`, así que la subconsulta
  // devolvía NULL y `entity_id = NULL` no es cierto para ninguna fila.
  //
  // Las sugerencias de gastos salían VACÍAS siempre, con 200 y sin una palabra.
  // Acotar y romper se ven igual desde fuera si nadie prueba el caso PROPIO;
  // por eso `banco-frontera.int.spec.ts` gana una prueba positiva.
  const billMatches = await query(
    `SELECT 'bill' as type, id, bill_number as reference, total_amount as amount, bill_date as date
     FROM bills
     WHERE entity_id = $1
     AND ABS(total_amount - $2) <= $3
     AND status IN ('approved', 'posted', 'partially_paid')
     ORDER BY ABS(total_amount - $2) ASC
     LIMIT 5`,
    [req.entityId, amount.toFixed(4), tolerance.toFixed(4)]
  );

  const suggestions = [...invoiceMatches.rows, ...billMatches.rows].map((match) => {
    const matchAmt = new Decimal(match.amount as string);
    const diff = matchAmt.minus(amount).abs();
    const confidence = diff.isZero() ? 1.0 : Math.max(0, 1 - diff.dividedBy(amount).toNumber());

    return { ...match, confidence: Math.round(confidence * 100) / 100 };
  });

  suggestions.sort((a, b) => b.confidence - a.confidence);

  res.json({
    data: suggestions,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/bank-transactions/:id/match
router.post('/transactions/:id/match', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'reconciliation_matches + bank_transactions.is_matched' }), requirePermission('journal_entries:create'), requireEntityAccess, validateBody(matchTransactionSchema), asyncHandler(async (req: Request, res: Response) => {
  const { matched_entity_type, matched_entity_id, matched_amount } = req.body as z.infer<typeof matchTransactionSchema>;
  const tx = await movimientoDelLlamador(req, req.params.id);
  await callerOwnedDocument(req, matched_entity_type, matched_entity_id);

  // A match never books more than the bank movement (systems rule, not a policy
  // fork: no treatment covers a match larger than the movement it settles).
  // Covering less is a legitimate partial match and is flagged as such.
  const amount = new Decimal(String(matched_amount));
  const movement = new Decimal(String(tx.amount)).abs();
  if (amount.gt(movement)) {
    throw new ValidationError('matched_amount cannot exceed the bank transaction amount', 'matched_amount');
  }

  await withTransaction(async (client) => {
    // Seal first: the guarded UPDATE is what makes a second match of the same
    // movement impossible. Entity scope is re-stated in the same statement.
    const sealed = await client.query(
      `UPDATE bank_transactions bt
          SET is_matched = true, matched_at = NOW(), matched_by = $1
         FROM bank_accounts ba
        WHERE bt.id = $2 AND bt.is_matched = false
          AND ba.id = bt.bank_account_id AND ba.entity_id = $3`,
      [req.user!.user_id, req.params.id, req.entityId]
    );
    if (sealed.rowCount !== 1) {
      throw new ConflictError(`Bank transaction ${req.params.id} is already matched`);
    }

    await client.query(
      `INSERT INTO reconciliation_matches (
        id, bank_transaction_id, match_type, matched_entity_type,
        matched_entity_id, matched_amount, is_partial, matched_by
      ) VALUES ($1, $2, 'manual', $3, $4, $5, $6, $7)`,
      [uuidv4(), req.params.id, matched_entity_type, matched_entity_id, amount.toFixed(4), amount.lt(movement), req.user!.user_id]
    );
  });

  res.json({
    data: { matched: true },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/bank-accounts/:account_id/reconciliations
//
// MNE-001-286 (#97): this route used to insert its own row, with
// beginning_balance 0, no statement_id and no overlap guard. That session could
// not close (its bank balance was never observed), could not be deleted and held
// the range, so `bank reconciliation open` then refused the month. It now delegates to the
// same service, in the same transaction: balances from the imported statement,
// statement_id, overlap, gap and opening-drift guards, and the audit row. With
// no statement for the range it refuses (422) instead of opening at zero.
router.post('/:account_id/reconciliations', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'reconciliation_sessions (in_progress, from the imported statement, by the service of bank reconciliation open); NEVER journal_entries' }), requirePermission('journal_entries:create'), requireEntityAccess, validateBody(createReconciliationSchema), asyncHandler(async (req: Request, res: Response) => {
  const { start_date, end_date, ending_balance_per_bank, statement_id } = req.body as z.infer<typeof createReconciliationSchema>;

  const cuenta = await cuentaDelLlamador(req, req.params.account_id);

  const opened = await abrirSesion(
    entityScope(req.tenantId!, req.entityId!),
    {
      cuenta: cuenta.id,
      desde: start_date,
      hasta: end_date,
      saldoFinalDeclarado: String(ending_balance_per_bank),
      statementId: statement_id,
    },
    { userId: req.user!.user_id }
  );

  const session = await query<ReconciliationSession>(
    'SELECT * FROM reconciliation_sessions WHERE id = $1 AND entity_id = $2',
    [opened.sesionId, req.entityId]
  );

  res.status(201).json({
    data: { ...session.rows[0], warnings: opened.avisos.map((w) => textIn(w, responseLanguage(res))) },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/reconciliations/:id
router.get('/reconciliations/:id', requirePermission('journal_entries:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const session = await query<ReconciliationSession>(
    'SELECT * FROM reconciliation_sessions WHERE id = $1 AND entity_id = $2',
    [req.params.id, req.entityId]
  );
  if (session.rows.length === 0) throw new NotFoundError('Reconciliation Session', req.params.id);

  const matches = await query(
    `SELECT rm.*, bt.amount as bank_amount, bt.description as bank_description, bt.transaction_date
     FROM reconciliation_matches rm
     JOIN bank_transactions bt ON bt.id = rm.bank_transaction_id
     WHERE rm.reconciliation_session_id = $1
     ORDER BY bt.transaction_date`,
    [req.params.id]
  );

  const unmatchedCount = await query<{ count: string }>(
    `SELECT COUNT(*) as count FROM bank_transactions
     WHERE bank_account_id = $1 AND is_matched = false
     AND transaction_date BETWEEN $2 AND $3`,
    [session.rows[0].bank_account_id, session.rows[0].start_date, session.rows[0].end_date]
  );

  // CAUTION for whoever renders this: `variance`, `ending_balance_per_books`,
  // `outstanding_checks` and `deposits_in_transit` come straight off the row.
  // Until `bank reconciliation close` computes them (arithmetic_computed_at is
  // set) they are their DEFAULT 0: a zero then means "not calculated", not
  // "agrees with the bank". After close they are the arithmetic frozen at close;
  // `bank reconciliation status` recomputes it live.
  res.json({
    data: {
      ...session.rows[0],
      matches: matches.rows,
      matched_count: matches.rows.length,
      unmatched_count: parseInt(unmatchedCount.rows[0].count, 10),
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/bank-accounts/:account_id/auto-match (ML matching)
//
// El account_id llegaba crudo al motor, y esta ruta no lleva
// requireEntityAccess. Con el UUID de una cuenta ajena se conciliaba su
// extracto entero: is_matched = true sobre SUS movimientos y filas nuevas en
// reconciliation_matches. Y el efecto no se queda en el banco —period-close.ts
// lee el estado de conciliación como evidencia de cierre—, así que era una
// escritura contable en los libros de otro.
router.post('/:account_id/auto-match', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'reconciliation_matches + bank_transactions.is_matched sobre el extracto entero' }), requirePermission('journal_entries:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const result = await autoMatchUnreconciled(req.params.account_id, {
    scope: entityScope(req.tenantId!, req.entityId!),
  });

  res.json({
    data: result,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/reconciliations/:id/complete — WITHDRAWN
//
// This was the most dangerous endpoint in the file, and the danger was
// entirely in who read its output.
//
// The whole implementation was one UPDATE setting status = 'balanced'.
// It never computed ending_balance_per_books, never compared it to
// ending_balance_per_bank, never looked at whether a single transaction
// in the period was still unmatched, and never posted the entries a
// reconciliation exists to find — bank fees, interest earned, NSF
// returns, the FX difference on a foreign-currency account. Those
// columns (ending_balance_per_books, variance, outstanding_checks,
// deposits_in_transit, bank_charges, bank_interest) kept their DEFAULT
// 0 and the session reported variance 0 — a zero that means "nobody
// subtracted anything", displayed as "the account agrees".
//
// Then period-close.ts:44-61 reads status IN ('balanced','approved',
// 'posted') as the evidence that the account is reconciled, and ticks
// "Bank reconciliations complete" on the close checklist. So one
// unconditional UPDATE turned into a signed statement that the cash
// balance had been verified against the bank. That is the difference
// between an unfinished feature and a false attestation.
//
// What changed since (F05c, F05d, MNE-001-286): the arithmetic exists, in the
// CLI. `bank reconciliation close <session>` computes the book balance and the
// variance and reaches 'balanced' only at zero (or the firm's tolerance), with
// a CHECK in the database; `approve` signs it and `post` posts the adjustments.
// The route that OPENS a session here now goes through that same service. This
// one still refuses: closing is an attestation a person makes (IA ✗ and
// irreversible in the CLI), and the REST does not offer it. The refusal names
// the command that does.
const COMPLETE_RECONCILIATION_REFUSAL =
  'The REST API cannot complete a bank reconciliation. Close the session with ' +
  '`mnemosine bank reconciliation close <session>`, which computes the book balance and the ' +
  'variance and marks it balanced only when they agree; `approve` signs it and `post` posts ' +
  'the adjustments it found. Marking the session balanced here, without that arithmetic, ' +
  'would tell the period-close checklist that this account was verified against the bank.';
// The risk class describes the ACT, not the state of the implementation: whoever
// wires this route again finds it already declared as a close.
router.post('/reconciliations/:id/complete', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'nothing: it answers 501. The act it names is the close of the session (reconciliation_sessions.status), which the period-close checklist reads as evidence that the account agrees.' }), requirePermission('journal_entries:create'), declareNotAvailable(COMPLETE_RECONCILIATION_REFUSAL), asyncHandler(async () => {
  throw new NotImplementedError(COMPLETE_RECONCILIATION_REFUSAL);
}));

export default router;
