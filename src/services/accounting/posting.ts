import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { getPolicy } from '../policy/policy-service.js';
import { todayFor } from '../policy/today.js';
import type pg from 'pg';
import { withTransaction, currentTenant } from '../../database/connection.js';
import { requireIdsOfEntity } from '../../database/scope.js';
import { traeCamposFx, verificarOrigenFx, finerThanMinorUnit, minorUnitDecimals, DECIMALES_IMPORTE } from '../fx/conversion.js';
import { validateJournalEntry } from './validation.js';
import { judgeSoftClosedPosting } from './soft-close-posting.js';
import { nextEntityNumber } from '../../utils/sequence.js';
import { AccountingError, ErrorCodes, type KeyedText } from '../../utils/errors.js';
import { blockchainOrchestrator } from '../blockchain/orchestrator.js';
import { writeDraftOpeningDocuments } from './opening-draft-documents.js';
import { documentEntryRefusal } from './document-entry-door.js';
import { importedBatchOf } from './batch-entry-door.js';
import { ROWS_OF_A_RUN } from '../accruals/month-lock.js';
import { JournalEntryStatus } from '../../types/index.js';
import type {
  JournalEntry,
  JournalEntryLine,
  JournalEntryType,
} from '../../types/index.js';

// ============================================================
// POSTING ENGINE
// All physical writes to journal_entries / journal_entry_lines /
// account_balances live in this module. Document-driven posting
// (invoices, bills, payments) lives in ar-ap-posting.ts and goes
// through createJournalEntry like every other caller.
// ============================================================

interface JournalEntryLineInput {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
  // `string | null` como sus vecinos de abajo, y no `string | undefined`: un
  // llamador que reemplaza líneas necesita poder decir «esta no lleva centro
  // de costo» de forma explícita, y no sólo callándose (X1a).
  cost_center_id?: string | null;
  project_id?: string | null;
  // R4 · NIF B-15: el origen en moneda extranjera. Los cuatro viajan JUNTOS
  // (CHECK de la 001) y la conversión se VERIFICA contra ellos antes del
  // INSERT — ver verificarOrigenFx. Una línea en la moneda funcional no los
  // trae; una en moneda extranjera no puede no traerlos.
  currency_code?: string | null;
  foreign_debit?: string | null;
  foreign_credit?: string | null;
  exchange_rate?: string | null;
  // Structured facts about the line (`journal_entry_lines.tags`). Today only
  // the IEPS release writes one: the invoice and receipt it moved IEPS for,
  // which is how an unapply reads back what that receipt moved
  // (ieps-cash-basis.ts). A reversal does not copy it.
  tags?: Record<string, unknown> | null;
}

/**
 * MNE-001-862 part 2g · The adjusting entry of `ledger subcent correct`
 * (MNE-001-863), named by BOTH marks it carries: the producer on each line's
 * `tags`, which no hand door, REST route or AI approval writes, and the
 * reference on the entry, which alone is free text. Persisted: never rename
 * them.
 */
export const SUBCENT_ADJUSTMENT_PRODUCER = 'mnemosine/subcent-adjustment';
export const subcentAdjustmentReference = (entityId: string): string => `subcent-adjust:${entityId}`;

/**
 * MNE-001-1006 · THE ENGINES THAT UNDO A POSTED EVENT FROM THE FIGURES ITS
 * ROWS STORED. A row written before MNE-001-862 part 1 can hold four
 * decimals: a receipt of 386.665 stored 386.6650 on its allocation and moved
 * the invoice by exactly that. Its unapply reopens the invoice by the stored
 * figure, so its entry mirrors that figure as stored, as a reversal does:
 * rounded, the invoice would owe 386.665 against a ledger that reopened
 * 386.67, and the census of MNE-001-863 corrects an account, never a row, so
 * a refusal would leave the payment applied for good. Only the figures the
 * rows stored can be finer: the IVA share is read at the cent (parts 2d,
 * 2e), and since part 1 no door stores a fraction. Persisted source types:
 * never rename them. Every other engine that re-posts a stored figure is
 * refused by `refuseFinerThanMinorUnit`.
 *
 * Part 2 adds the two pairs that take a posted restitution back out when what
 * caused it is undone: a credit note's restitution from a receipt's kept cash,
 * once the receipt is reversed, and a note's restitution from a held cheque,
 * once the note is reversed after the cashing. Each posts the sum of the
 * note's own tagged lines, so a note posted at 13.7931 is taken out at
 * 13.7931, or the fraction would stay in 2150 for no reason. The receipt's
 * source also carries `postReceiptReversalVatEntry`, a figure it computes
 * itself: that engine cuts it to the cent before it posts.
 */
export const UNDOES_STORED_FIGURES: ReadonlySet<string> = new Set([
  'receipt_unapplication', // postReceiptUnapplicationEntry (ar-ap-posting.ts)
  'vendor_unapplication', // postVendorUnapplicationEntry (ar-ap-posting.ts)
  'receipt_reversal_iva', // postReceiptReversalRestitutionEntry (ar-ap-posting.ts)
  'held_restitution_reversal', // followNoteReversal (ar-ap-posting.ts)
]);

/**
 * MNE-001-862 part 2g · THE LEDGER BOOKS THE FUNCTIONAL CURRENCY AT ITS MINOR
 * UNIT. Half a cent on an account leaves an Anexo 24 trial balance that does
 * not add up once rounded, so a line finer than the unit is refused, naming
 * it; never cut, which would move money its producer did not state.
 *
 * Three writers are exempt, all by marks only the engine sets:
 *   - the mirror of a posted entry (`isReversal`, set by
 *     `reverseWithinTransaction` alone): it cancels what was posted before at
 *     four decimals exactly as it was posted;
 *   - the unapply of a receipt or of a vendor payment, and the pair that
 *     takes a note's restitution back out (MNE-001-1006, its source type in
 *     `UNDOES_STORED_FIGURES`): it takes back what was stored or posted, and
 *     the document reopens by exactly that;
 *   - a line of the subcent adjustment: its job is to take those fractions
 *     out. A line, not the entry: each finer line carries the producer.
 */
export function refuseFinerThanMinorUnit(
  entityId: string,
  description: string,
  lines: readonly Pick<JournalEntryLineInput, 'debit_amount' | 'credit_amount' | 'tags'>[],
  functionalCurrency: string,
  options?: { isReversal?: boolean; reference?: string | null; sourceType?: string | null; draft?: string }
): void {
  if (options?.isReversal || UNDOES_STORED_FIGURES.has(options?.sourceType ?? '')) return;
  const adjustment = options?.reference === subcentAdjustmentReference(entityId);
  lines.forEach((line, i) => {
    const amount = finerThanMinorUnit(functionalCurrency, [line.debit_amount, line.credit_amount]);
    if (amount === undefined || (adjustment && line.tags?.producer === SUBCENT_ADJUSTMENT_PRODUCER)) return;
    const params = { line: i + 1, amount, currency: functionalCurrency, decimals: minorUnitDecimals(functionalCurrency), description };
    throw new AccountingError('LINE_FINER_THAN_MINOR_UNIT', options?.draft === undefined
      ? { key: 'error.LINE_FINER_THAN_MINOR_UNIT', params }
      : { key: 'error.LINE_FINER_THAN_MINOR_UNIT.draft', params: { ...params, entry: options.draft } });
  });
}

/** An account marked monetary in its currency, as the period statement brings it (MNE-001-866). */
interface MonetaryAccount {
  id: string;
  code: string;
  currency: string;
}

/**
 * The closing revaluation's `source_type` (FX_REVALUATION_SOURCE in
 * fx-revaluation.ts, which imports this module): its lines move the
 * functional value only, by design. No hand door, REST route or AI approval
 * sets a source type.
 */
const REVALUATION_SOURCE = 'fx_revaluation';

/**
 * MNE-001-866 · A LINE ON A MONETARY ACCOUNT CARRIES ITS AMOUNT IN THE ACCOUNT'S
 * CURRENCY. The closing revaluation measures a marked account from its lines'
 * FX columns (NIF B-15); a line without them, or in another currency, is a
 * balance it cannot measure, so it is refused, naming it. Exempt, by marks
 * only the engine sets, as in `refuseFinerThanMinorUnit`: the mirror of a
 * posted entry, the revaluation's own entry, and a line of the sub-cent
 * adjustment, whose job is the functional fraction alone.
 */
function refuseLineWithoutOriginOnMonetary(
  entityId: string,
  description: string,
  lines: readonly JournalEntryLineInput[],
  monetary: readonly MonetaryAccount[],
  options?: { isReversal?: boolean; reference?: string; sourceType?: string }
): void {
  if (monetary.length === 0 || options?.isReversal || options?.sourceType === REVALUATION_SOURCE) return;
  const adjustment = options?.reference === subcentAdjustmentReference(entityId);
  const marked = new Map(monetary.map((a) => [a.id, a]));
  lines.forEach((line, i) => {
    const account = marked.get(line.account_id);
    if (!account || line.currency_code === account.currency) return;
    if (adjustment && line.tags?.producer === SUBCENT_ADJUSTMENT_PRODUCER) return;
    throw new AccountingError('LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT', {
      key: 'error.LINE_WITHOUT_ORIGIN_ON_MONETARY_ACCOUNT',
      params: { line: i + 1, account: account.code, currency: account.currency, stated: line.currency_code ?? 'none', description },
    });
  });
}

// Attestations are fire-and-forget but must survive process shutdown: the
// registry lets short-lived callers (the CLI) drain in-flight attestations
// before closing the pool instead of silently losing them.
const pendingAttestations = new Set<Promise<unknown>>();

/**
 * Launch a blockchain attestation for a posted entry. Call AFTER the
 * transaction that posted the entry has committed — the orchestrator reads
 * the entry back from the database.
 */
export function attestEntryAsync(tenantId: string, entityId: string, journalEntryId: string): void {
  const p = blockchainOrchestrator
    .attestJournalEntry({ tenantId, entityId, journalEntryId })
    .catch((err) => console.warn('Blockchain attestation skipped:', (err as Error).message));
  pendingAttestations.add(p);
  void p.finally(() => pendingAttestations.delete(p));
}

/** Wait (bounded) for in-flight attestations — call before pool.end(). */
export async function drainAttestations(timeoutMs = 10_000): Promise<void> {
  if (pendingAttestations.size === 0) return;
  await Promise.race([
    Promise.allSettled([...pendingAttestations]),
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs).unref();
    }),
  ]);
}

/**
 * EL CANDADO DE CUATRO OJOS, EN EL ÚNICO SITIO QUE LAS DOS PUERTAS CRUZAN.
 *
 * Vivía DENTRO de `postJournalEntry`, y por eso sólo mordía a quien entraba
 * por ahí: `entry post` y las dos rutas `/:id/post`. La otra puerta al mayor
 * —`createJournalEntry` con `autoPost`, que es lo que sirven
 * `POST /v1/journal-entries {"auto_post":true}` y la mutación GraphQL
 * `createJournalEntry(input:{autoPost:true})`— postea en el mismo acto de
 * crear y NO pasaba por aquí. El control existía, se vendía, y se eludía con
 * una bandera JSON mientras `entry-command.ts` declaraba por escrito que ese
 * mismo `auto_post` «is deliberately not exposed» precisamente por esto.
 *
 * No se copia en la ruta: copiado, dentro de seis meses las dos copias dirían
 * cosas distintas y sólo una estaría probada. Se extrae, y las dos ramas del
 * motor lo atraviesan. Cualquier puerta futura que quiera llegar al mayor
 * pasa por `createJournalEntry` o por `postJournalEntry`, y las dos llaman
 * aquí.
 *
 * QUÉ QUEDA EXENTO Y POR QUÉ. Sólo la póliza que una persona redactó a mano:
 *   - `source_type` no nulo → la póliza la generó un flujo del sistema
 *     (factura, nómina, borrador de IA, conciliación, cierre de ejercicio) y
 *     el maker real queda trazado por `source_type`/`source_id`;
 *   - `is_reversal` → la reversa es DERIVADA de un asiento ya posteado; su
 *     contenido no es discrecional y exigir un segundo par de ojos sólo
 *     produciría falsos positivos. MNE-001-1186: except the undo of an
 *     imported entry, which asks for its importer (importedEntrySegregation).
 * Las dos marcas las pone el motor, NUNCA el cuerpo de una petición: ni la
 * ruta REST ni el resolver GraphQL pueden fijar `sourceType` ni `isReversal`,
 * así que la exención no se puede falsificar desde fuera. `entry_type` viaja
 * en el cuerpo, y por eso NO se usa para eximir: sería la misma bandera JSON
 * otra vez. MNE-001-643: the REST body takes only the manual types now, and
 * `allow_manual_entries` exempts by these same two marks (engine-origin.ts).
 *
 * Cerrado al declarar, abierto al escribir: sólo el literal 'exigir' bloquea
 * y sólo 'alertar' anota; un valor desconocido cae al lado que no congela la
 * operación, igual que `ingest_auto_post`.
 *
 * Devuelve la nota para la fila de auditoría ('alertar'), o null.
 */
/**
 * EL NÚCLEO DEL CANDADO, para las puertas que saben algo que el asiento no.
 *
 * `autorizarPosteo` compara el creador del ASIENTO contra quien lo postea, y
 * eso basta para la póliza manual. No basta para el LOTE IMPORTADO: ahí el
 * asiento lo crea y lo postea el mismo acto —`createJournalEntry` con
 * autoPost—, así que `created_by` es SIEMPRE quien aplica y la comparación
 * sale trivialmente falsa. El par de ojos del lote se compara contra quien lo
 * IMPORTÓ, un dato que sólo el lote tiene.
 *
 * Por eso el candado se comparte en vez de copiarse: una segunda copia en
 * batch-service diría lo mismo hoy y otra cosa dentro de seis meses, que es
 * exactamente cómo se abrieron las tres puertas que G3 vino a cerrar.
 */
export async function exigirSegregacion(args: {
  tenantId: string;
  entityId: string;
  creador: string;
  ejecutor: string;
  referencia: string;
  /** What the refusal says, when the door has more to name than its reference. */
  refusal?: KeyedText;
}): Promise<string | null> {
  if (args.creador !== args.ejecutor) return null;
  const politica = await getPolicy(
    { tenantId: args.tenantId, entityId: args.entityId },
    'segregacion_de_funciones'
  );
  if (politica.value === 'exigir') {
    throw new AccountingError(
      'SOD_QUIEN_CREA_NO_POSTEA',
      args.refusal ?? { key: 'error.SOD_QUIEN_CREA_NO_POSTEA.apply', params: { reference: args.referencia } }
    );
  }
  if (politica.value === 'alertar') {
    return 'SoD: quien aplica es quien lo preparó (política en alertar)';
  }
  return null;
}

/**
 * MNE-001-1186 (#592) · THE SAME LOCK ON THE UNDO OF ONE IMPORTED ENTRY.
 *
 * `batch reverse` refuses whoever imported the batch while segregation is
 * enforced (MNE-001-772); `entry reverse` and `entry void` asked nothing, so
 * the same person undid the batch one entry at a time. The two unitary doors
 * ask here with the importer, and the CLI asks before it rehearses. It is the
 * batch's rule and not a flat refusal: a batch with one entry already undone
 * is refused by `batch reverse`, which sends the rest to these doors. An entry
 * of any other source is nobody's import, and null. So is one whose staged row
 * is gone: nobody can say who imported it.
 *
 * Returns the note for the audit row ('alertar'), or null.
 */
export async function importedEntrySegregation(
  client: pg.PoolClient | null,
  tenantId: string,
  entry: Pick<JournalEntry, 'entry_number' | 'entity_id' | 'source_type' | 'source_id'>,
  userId: string
): Promise<string | null> {
  if (entry.source_type !== 'import_batch' || !entry.source_id) return null;
  const scope = { tenantId, entityId: entry.entity_id };
  const origin = await importedBatchOf(client, scope, entry.source_id);
  if (!origin) return null;
  return exigirSegregacion({
    ...scope,
    creador: origin.importer,
    ejecutor: userId,
    referencia: entry.entry_number,
    refusal: {
      key: 'error.SOD_QUIEN_CREA_NO_POSTEA.imported_entry',
      params: { entry: entry.entry_number, batch: origin.batchId },
    },
  });
}

async function autorizarPosteo(
  entry: Pick<JournalEntry, 'entry_number' | 'entity_id' | 'source_type' | 'created_by' | 'is_reversal'>,
  tenantId: string,
  userId: string
): Promise<string | null> {
  // La exención por `source_type` existe para los asientos que genera un
  // DOCUMENTO del negocio —una factura, un pago, una corrida de
  // depreciación—: ahí no hay «quien creó el borrador» distinto de quien lo
  // aplica, y exigir cuatro ojos sería exigirlos contra el motor.
  //
  // EL LOTE IMPORTADO NO ES ESO. `import_batch` tiene DOS actos humanos —uno
  // importa, otro postea— y es el camino que más asientos mueve de una vez.
  // Eximirlo abría la CUARTA puerta al mayor: probado, la misma persona hacía
  // `entry import` + `batch post` sin que nadie le pidiera el segundo par de
  // ojos, mientras `entry create` + `entry post` sí se lo pedía. Dos caminos
  // para el mismo acto contable, uno con candado y otro sin él, que es
  // exactamente lo que G3 vino a cerrar.
  if (entry.source_type || entry.is_reversal) return null;
  if (entry.created_by !== userId) return null;

  const politica = await getPolicy(
    { tenantId, entityId: entry.entity_id },
    'segregacion_de_funciones'
  );
  if (politica.value === 'exigir') {
    throw new AccountingError(
      'SOD_QUIEN_CREA_NO_POSTEA',
      { key: 'error.SOD_QUIEN_CREA_NO_POSTEA.post', params: { entry: entry.entry_number } }
    );
  }
  if (politica.value === 'alertar') {
    return 'SoD: quien postea es quien creó el borrador (política en alertar)';
  }
  return null;
}

export async function createJournalEntry(
  entityId: string,
  // A calendar date: 'YYYY-MM-DD', or a Date read by its local fields. See
  // `toCalendarDate` (#211) — pass the string you hold, never `new Date(str)`.
  entryDate: Date | string,
  entryType: JournalEntryType,
  description: string,
  lines: JournalEntryLineInput[],
  createdBy: string,
  options?: {
    sourceType?: string;
    sourceId?: string;
    reference?: string;
    autoPost?: boolean;
    /** Marks this entry as the mirror of reversesEntryId (set by reverseJournalEntry). */
    isReversal?: boolean;
    reversesEntryId?: string;
    /**
     * Run inside this caller-owned transaction client instead of opening a
     * new transaction. The caller commits — and is then responsible for
     * calling attestEntryAsync(tenantId, entityId, entry.id) after commit
     * when autoPost is set (attestation must see committed data).
     */
    client?: pg.PoolClient;
    /**
     * Book into THIS period, which must still contain the date and accept
     * postings. Needed where two periods share a date: December 31 belongs to
     * December and to the year-end adjustment period (13), and the date alone
     * picks December. The annual close names period 13 (#304).
     */
    fiscalPeriodId?: string;
  }
): Promise<JournalEntry> {
  // Holder object: TS cannot track assignments made inside the closure, so a
  // plain `let` would narrow to null at the post-transaction check.
  const attest: { info: { tenantId: string; entityId: string; entryId: string } | null } = { info: null };

  const run = async (client: pg.PoolClient): Promise<JournalEntry> => {
    // ONE calendar day, and the period, the folio series and the stored date all
    // come from it (#211). West of Greenwich a UTC-midnight Date used to reach
    // all three as the previous day: an entry dated March 1st booked into
    // February, and one dated January 1st refused because December 31st of
    // the previous year has no period. With a single string they cannot
    // disagree with each other, whatever the process clock is.
    const entryDay = toCalendarDate(entryDate);

    // Find the fiscal period for the entry date. The same statement brings the
    // entity's functional currency, which every line is judged by (MNE-001-862),
    // and the entity's accounts marked monetary (MNE-001-866): a handful at most.
    const periodResult = await client.query<{ id: string; functional_currency: string; monetary?: MonetaryAccount[] }>(
      `SELECT fp.id, le.functional_currency,
              (SELECT COALESCE(json_agg(json_build_object('id', a.id, 'code', a.code, 'currency', TRIM(a.currency_code))), '[]'::json)
                 FROM accounts a
                WHERE a.entity_id = fp.entity_id AND a.fx_monetary IS TRUE) AS monetary
       FROM fiscal_periods fp
       JOIN legal_entities le ON le.id = fp.entity_id
       WHERE fp.entity_id = $1
       AND fp.start_date <= $2::date AND fp.end_date >= $2::date
       AND fp.status NOT IN ('hard_close', 'locked')
       AND ($3::uuid IS NULL OR fp.id = $3::uuid)
       ORDER BY fp.period_number ASC LIMIT 1`,
      [entityId, entryDay, options?.fiscalPeriodId ?? null]
    );

    if (periodResult.rows.length === 0) {
      throw new AccountingError(
        ErrorCodes.PERIOD_CLOSED,
        // MNE-001-876: a mirror's day may be one nobody typed (the entity's
        // today), so its refusal names the day and the entry it mirrors.
        options?.isReversal
          ? { key: 'error.PERIOD_CLOSED.mirror', params: { entry: options.reference ?? '', date: entryDay } }
          : { key: 'error.PERIOD_CLOSED.no_open_period' }
      );
    }

    const fiscalPeriodId = periodResult.rows[0].id;
    const monedaFuncional = periodResult.rows[0].functional_currency;

    // R4 · LA MONEDA EXTRANJERA, CONVERTIDA EN EL ORIGEN (NIF B-15).
    //
    // Durante un año este INSERT escribió nueve columnas e ignoró las cuatro
    // de moneda extranjera que la 001 trae desde el día uno: todo asiento en
    // dólares perdía su origen al nacer. Ahora las escribe — pero antes las
    // VERIFICA, porque el CHECK de la 001 solo exige que viajen juntas, no
    // que digan la verdad: el importe funcional debe SER foreign × rate
    // redondeado half-up al centavo (MNE-001-862), y una moneda declarada sin su origen
    // completo se rechaza aquí con un error legible en vez de dejar salir el
    // error crudo del CHECK. La moneda funcional llega con el periodo: ningún
    // asiento paga una consulta por ella.
    if (lines.some(traeCamposFx)) {
      lines.forEach((line, i) => verificarOrigenFx(line, monedaFuncional, i + 1, options?.isReversal));
    }
    refuseFinerThanMinorUnit(entityId, description, lines, monedaFuncional, options);
    refuseLineWithoutOriginOnMonetary(entityId, description, lines, periodResult.rows[0].monetary ?? [], options);

    // A draft names accounts of its entity, as a posted entry does: with
    // autoPost, `validateJournalEntry` asks it of the same lines below.
    if (!options?.autoPost) await requireIdsOfEntity('accounts', lines.map((l) => l.account_id), entityId, client);

    // Generate entry number (atomic per-entity counter; the row lock it
    // takes lives until this transaction commits, so concurrent posts can
    // never draw the same number — COUNT(*) here used to collide).
    const entryNumber = await nextEntityNumber(client, entityId, 'journal_entry', 'JE', entryDay);

    // Create journal entry
    const entryId = uuidv4();
    await client.query(
      `INSERT INTO journal_entries (
        id, entry_number, entry_type, entity_id, fiscal_period_id,
        source_type, source_id, reference, entry_date, status,
        description, created_by, is_reversal, reverses_entry_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'draft', $10, $11, $12, $13)`,
      [
        entryId, entryNumber, entryType, entityId, fiscalPeriodId,
        options?.sourceType || null, options?.sourceId || null,
        options?.reference || null, entryDay, description, createdBy,
        options?.isReversal ?? false, options?.reversesEntryId || null,
      ]
    );

    // Create lines
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      await client.query(
        `INSERT INTO journal_entry_lines (
          id, journal_entry_id, line_number, account_id,
          debit_amount, credit_amount, description,
          cost_center_id, project_id,
          currency_code, foreign_debit, foreign_credit, exchange_rate, tags
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::jsonb, '{}'::jsonb))`,
        [
          uuidv4(), entryId, i + 1, line.account_id,
          line.debit_amount, line.credit_amount, line.description,
          line.cost_center_id || null, line.project_id || null,
          line.currency_code ?? null, line.foreign_debit ?? null,
          line.foreign_credit ?? null, line.exchange_rate ?? null,
          line.tags ? JSON.stringify(line.tags) : null,
        ]
      );
    }

    // Fetch the created entry with lines
    const entryResult = await client.query<JournalEntry>(
      'SELECT * FROM journal_entries WHERE id = $1',
      [entryId]
    );
    const linesResult = await client.query<JournalEntryLine>(
      'SELECT * FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number',
      [entryId]
    );

    const entry = entryResult.rows[0];
    const entryLines = linesResult.rows;

    // El rastro se escribe en ESTA transacción, no aparte: si el asiento
    // no llega a confirmarse, su registro de auditoría tampoco.
    const tenantId = await tenantParaAuditoria(client, entityId);
    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entityId,
      userId: createdBy,
      action: 'create',
      entityType: 'journal_entries',
      entityId: entryId,
      newValues: resumenAsiento(entry, entryLines),
      reason: options?.isReversal ? `Reversión de ${options?.reference ?? 'un asiento'}` : null,
    });

    // Auto-post if configured (inline within same transaction)
    if (options?.autoPost) {
      // Validate. A soft-closed period is judged under the lock below, where
      // its refusal keeps its key (MNE-001-868).
      const validation = await validateJournalEntry(entry, entryLines, { softCloseJudgedUnderLock: true });
      if (!validation.isValid) {
        throw new AccountingError(
          'VALIDATION_FAILED',
          { key: 'error.VALIDATION_FAILED', lists: { errors: { join: '; ', items: validation.reasons } } }
        );
      }

      // EL CANDADO QUE ESTA RAMA NO ATRAVESABA. Crear-y-postear es UN acto de
      // UNA persona: aquí `entry.created_by === createdBy` siempre, así que
      // sobre una póliza manual la coincidencia que el maker-checker vigila
      // es total por construcción. Va ANTES de tocar el periodo y los saldos,
      // y en el mismo orden que `postJournalEntry` —validar, resolver
      // inquilino, autorizar, bloquear— para que las dos puertas fallen por
      // la misma razón y en el mismo punto.
      const notaSoD = await autorizarPosteo(entry, tenantId, createdBy);

      // Mismo candado que postJournalEntry (R1): el autoPost también postea.
      await bloquearPeriodoParaPostear(client, entry, tenantId);

      const now = new Date();
      await client.query(
        `UPDATE journal_entries SET status = 'posted', posted_date = $1, posted_by = $2 WHERE id = $3`,
        [now, createdBy, entryId]
      );

      // Crear y contabilizar son dos hechos distintos aunque ocurran en el
      // mismo instante: el libro los distingue y el rastro también.
      await registrarAuditoria(client, {
        tenantId,
        legalEntityId: entityId,
        userId: createdBy,
        action: 'post',
        entityType: 'journal_entries',
        entityId: entryId,
        oldValues: { status: 'draft' },
        newValues: { status: 'posted', posted_by: createdBy },
        // La misma nota que deja `entry post` con la política en 'alertar':
        // si el rastro no la lleva por esta puerta, la bitácora certifica un
        // control que nadie consultó.
        reason: notaSoD,
      });

      for (const line of entryLines) {
        await client.query(
          `INSERT INTO account_balances (account_id, fiscal_period_id, entity_id, debit_total, credit_total, ending_balance)
           VALUES ($1, $2, $3, COALESCE($4::NUMERIC, 0), COALESCE($5::NUMERIC, 0), COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0))
           ON CONFLICT (account_id, fiscal_period_id)
           DO UPDATE SET
             debit_total = account_balances.debit_total + COALESCE($4::NUMERIC, 0),
             credit_total = account_balances.credit_total + COALESCE($5::NUMERIC, 0),
             ending_balance = account_balances.ending_balance + COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0),
             updated_at = NOW()`,
          [line.account_id, entry.fiscal_period_id, entry.entity_id, line.debit_amount, line.credit_amount]
        );
      }

      const finalEntry = await client.query<JournalEntry>(
        'SELECT * FROM journal_entries WHERE id = $1',
        [entryId]
      );

      // Attestation launches AFTER commit (see below) — the orchestrator
      // reads the entry back from the DB, so launching pre-commit races.
      // El inquilino ya se resolvió arriba para la auditoría.
      attest.info = { tenantId, entityId, entryId };

      return { ...finalEntry.rows[0], lines: entryLines };
    }

    return { ...entry, lines: entryLines };
  };

  if (options?.client) {
    // Caller owns the transaction (and post-commit attestation).
    return run(options.client);
  }

  const result = await withTransaction(run);
  if (attest.info) {
    attestEntryAsync(attest.info.tenantId, attest.info.entityId, attest.info.entryId);
  }
  return result;
}

export async function postJournalEntry(
  entryId: string,
  userId: string
): Promise<JournalEntry> {
  // EL AGUJERO QUE ESTA FUNCIÓN TENÍA EN LA CADENA DE INTEGRIDAD.
  //
  // `attestEntryAsync` se disparaba al crear con autoPost, al revertir y al
  // anular — nunca al postear un borrador. Y postear un borrador es el camino
  // normal: lo usa `entry post`, las dos superficies HTTP y el posteo de
  // nómina, que crea sin autoPost y postea aparte. Todo asiento nacido
  // borrador quedaba fuera de la cadena, sin `entry_hash`, y por tanto fuera
  // del sello del periodo, que sólo abarcaba lo que tuviera hash.
  //
  // Mismo molde que las otras tres: titular fuera, relleno dentro de la
  // transacción, disparo DESPUÉS del commit — el orquestador vuelve a leer el
  // asiento de la base, así que dispararlo antes es una carrera.
  const attest: { info: { tenantId: string; entityId: string; entryId: string } | null } = {
    info: null,
  };

  const result = await withTransaction(async (client) => {
    const entryResult = await client.query<JournalEntry>(
      'SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE',
      [entryId]
    );

    if (entryResult.rows.length === 0) {
      throw new AccountingError('ENTRY_NOT_FOUND', { key: 'error.ENTRY_NOT_FOUND' });
    }

    const entry = entryResult.rows[0];

    if (entry.status === JournalEntryStatus.POSTED) {
      throw new AccountingError('ALREADY_POSTED', { key: 'error.ALREADY_POSTED.post' });
    }

    if (entry.status === JournalEntryStatus.VOID) {
      throw new AccountingError('ENTRY_VOID', { key: 'error.ENTRY_VOID.post' });
    }

    const linesResult = await client.query<JournalEntryLine>(
      'SELECT * FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number',
      [entryId]
    );

    // Validate. A soft-closed period is judged under the lock below, where
    // its refusal keeps its key (MNE-001-868).
    const validation = await validateJournalEntry(entry, linesResult.rows, { softCloseJudgedUnderLock: true });
    if (!validation.isValid) {
      throw new AccountingError(
        'VALIDATION_FAILED',
        { key: 'error.VALIDATION_FAILED', lists: { errors: { join: '; ', items: validation.reasons } } }
      );
    }

    // MNE-001-1006 · A draft is a stored figure posted later. One written
    // before part 2g of MNE-001-862 can hold a line finer than the minor
    // unit, and posting it would put that fraction on the ledger: it is
    // refused as at its creation, naming the draft, whose way out is to edit
    // that line (`entry edit`). The same three writers are exempt: the
    // subcent adjustment's draft is posted here. The currency is asked for
    // only when a line has decimals at all: no unit is finer than a whole one.
    if (linesResult.rows.some((l) => [l.debit_amount, l.credit_amount].some((a) => a != null && new Decimal(a).decimalPlaces() > 0))) {
      const currency = await client.query<{ functional_currency: string }>(
        'SELECT functional_currency FROM legal_entities WHERE id = $1',
        [entry.entity_id]
      );
      refuseFinerThanMinorUnit(entry.entity_id, entry.description ?? '', linesResult.rows, currency.rows[0].functional_currency, {
        isReversal: entry.is_reversal, reference: entry.reference, sourceType: entry.source_type, draft: entry.entry_number,
      });
    }

    // Se resuelve una sola vez y sirve para tres cosas: la política de
    // segregación, la auditoría y la atestación. Es la variante ESTRICTA
    // —lanza si no resuelve—, así que no hace falta condicionar el titular
    // como hacen reverse y void, que usan la blanda. (MNE-001-868: and the
    // soft-close key, which the period lock below reads with it.)
    const tenantId = await tenantParaAuditoria(client, entry.entity_id);

    // F01 · MAKER-CHECKER HUMANO (decisión §5, resuelta como panel).
    //
    // El cuerpo de la compuerta ya NO vive aquí: vive en `autorizarPosteo`,
    // que es el único sitio que las dos puertas al mayor atraviesan. Aquí la
    // pregunta es genuina —crear y postear son dos actos, y pueden ser dos
    // personas—; en la rama `autoPost` de `createJournalEntry` son uno solo.
    // Las dos preguntan lo mismo al mismo código.
    const notaSoD = await autorizarPosteo(entry, tenantId, userId);

    // Candado compartido sobre el periodo (R1): la validación de arriba lee
    // el estado FUERA de esta transacción, así que un cierre concurrente
    // podía colarse entre la lectura y el UPDATE. El FOR SHARE se cruza con
    // el FOR UPDATE del cierre: o el posteo entra antes de que el cierre
    // tome su foto del checklist, o espera a que el cierre decida.
    await bloquearPeriodoParaPostear(client, entry, tenantId);

    // Post the entry
    const now = new Date();
    await client.query(
      `UPDATE journal_entries
       SET status = 'posted', posted_date = $1, posted_by = $2
       WHERE id = $3`,
      [now, userId, entryId]
    );

    await registrarAuditoria(client, {
      tenantId,
      legalEntityId: entry.entity_id,
      userId,
      action: 'post',
      entityType: 'journal_entries',
      entityId: entryId,
      oldValues: { status: entry.status },
      newValues: { status: 'posted', posted_by: userId },
      reason: notaSoD,
    });

    // Update account balances
    for (const line of linesResult.rows) {
      await client.query(
        `INSERT INTO account_balances (account_id, fiscal_period_id, entity_id, debit_total, credit_total, ending_balance)
         VALUES ($1, $2, $3, COALESCE($4::NUMERIC, 0), COALESCE($5::NUMERIC, 0), COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0))
         ON CONFLICT (account_id, fiscal_period_id)
         DO UPDATE SET
           debit_total = account_balances.debit_total + COALESCE($4::NUMERIC, 0),
           credit_total = account_balances.credit_total + COALESCE($5::NUMERIC, 0),
           ending_balance = account_balances.ending_balance + COALESCE($4::NUMERIC, 0) - COALESCE($5::NUMERIC, 0),
           updated_at = NOW()`,
        [line.account_id, entry.fiscal_period_id, entry.entity_id, line.debit_amount, line.credit_amount]
      );
    }

    // #1510: a draft opening writes the invoices and bills its load kept, in
    // this transaction, so its balance and its documents are born together.
    await writeDraftOpeningDocuments(client, entry, userId);

    const updatedEntry = await client.query<JournalEntry>(
      'SELECT * FROM journal_entries WHERE id = $1',
      [entryId]
    );

    attest.info = { tenantId, entityId: entry.entity_id, entryId };

    return { ...updatedEntry.rows[0], lines: linesResult.rows };
  });

  // Sin guardas: las cuatro salidas alternativas de arriba son excepciones y
  // abortan la transacción, así que llegar aquí significa que el asiento
  // quedó posteado. Y como ALREADY_POSTED lanza, este camino no puede atestar
  // dos veces el mismo asiento.
  if (attest.info) {
    attestEntryAsync(attest.info.tenantId, attest.info.entityId, attest.info.entryId);
  }
  return result;
}

/**
 * El inquilino del asiento, o un error. Un movimiento del libro mayor sin
 * rastro no debe existir: si no se puede determinar a quién pertenece, no
 * se escribe. En la práctica siempre resuelve —la clave foránea garantiza
 * que la entidad existe— y el error señala un fallo de contexto, no un
 * dato faltante.
 */
/**
 * Candado compartido del periodo dentro de la transacción de posteo (R1).
 *
 * La regla 4 de validación lee el estado del periodo con una consulta de
 * POOL, fuera de la transacción: entre esa lectura y el UPDATE que postea,
 * un cierre concurrente podía confirmar — y el asiento aterrizaba en un
 * periodo cuyo checklist ya se había fotografiado sin él. El FOR SHARE se
 * cruza con el FOR UPDATE que el cierre toma sobre su fila: los posteos
 * concurren entre sí (SHARE no bloquea SHARE) y el cierre serializa contra
 * todos. La re-verificación usa la MISMA regla que la validación.
 * MNE-001-868: hard_close and locked refuse; soft_close takes what the panel
 * key `soft_close_posting` says, and its refusal is thrown here, by key;
 * future only warns. A soft close that commits while the entry is in flight
 * judges it as if it had come first.
 */
async function bloquearPeriodoParaPostear(
  client: pg.PoolClient,
  entry: Pick<JournalEntry, 'fiscal_period_id' | 'entity_id' | 'entry_type' | 'source_type' | 'is_reversal'>,
  tenantId: string
): Promise<void> {
  const r = await client.query<{ status: string; period_name: string }>(
    'SELECT status, period_name FROM fiscal_periods WHERE id = $1 FOR SHARE',
    [entry.fiscal_period_id]
  );
  const p = r.rows[0];
  if (!p) {
    throw new AccountingError('PERIOD_NOT_FOUND', { key: 'error.PERIOD_NOT_FOUND.posting' });
  }
  if (p.status === 'hard_close' || p.status === 'locked') {
    throw new AccountingError(
      'PERIOD_CLOSED',
      { key: 'error.PERIOD_CLOSED.in_flight', params: { period: p.period_name, status: p.status } }
    );
  }
  await judgeSoftClosedPosting({ tenantId, entityId: entry.entity_id }, p, entry, client);
}

async function tenantParaAuditoria(client: pg.PoolClient, entityId: string): Promise<string> {
  const tenantId = await resolveTenantId(client, entityId);
  if (!tenantId) {
    throw new AccountingError(
      'TENANT_NO_RESUELTO',
      { key: 'error.TENANT_NO_RESUELTO.entry', params: { entity: entityId } }
    );
  }
  return tenantId;
}

/** Resumen del asiento para el rastro: un renglón de auditoría es un
 *  extracto, no una copia de la tabla.
 *
 *  MNE-001-289: the totals foot the lines with Decimal and keep the ledger's
 *  scale, DECIMAL(19,4). Number and toFixed(2) wrote 1234.57 for an entry
 *  the ledger holds at 1234.5678, and `audit_log` is append-only: a figure
 *  rounded here is never corrected later. */
function resumenAsiento(
  entry: JournalEntry,
  lines: JournalEntryLine[]
): Record<string, unknown> {
  const suma = (campo: 'debit_amount' | 'credit_amount'): string =>
    lines.reduce((acc, l) => acc.plus(l[campo] ?? 0), new Decimal(0)).toFixed(DECIMALES_IMPORTE);
  return {
    entry_number: entry.entry_number,
    entry_type: entry.entry_type,
    entry_date: entry.entry_date,
    description: entry.description,
    fiscal_period_id: entry.fiscal_period_id,
    source_type: entry.source_type ?? null,
    source_id: entry.source_id ?? null,
    line_count: lines.length,
    total_debit: suma('debit_amount'),
    total_credit: suma('credit_amount'),
  };
}

/** currentTenant() when set; otherwise a lookup (same pattern as createJournalEntry). */
async function resolveTenantId(
  client: pg.PoolClient,
  entityId: string
): Promise<string | undefined> {
  const fromContext = currentTenant();
  if (fromContext) return fromContext;
  const lookup = await client.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM legal_entities WHERE id = $1',
    [entityId]
  );
  return lookup.rows[0]?.tenant_id;
}

/**
 * Shared reversal core. Creates the posted mirror of a POSTED entry inside
 * the caller's transaction and links both directions. The caller must have
 * locked the entry (FOR UPDATE) and must fire attestation AFTER commit.
 *
 * Guards (both were missing from the REST route and corrupted balances):
 * - only posted entries reverse — a draft never touched account_balances,
 *   so its mirror would inject a one-sided movement into the ledger;
 * - one reversal per entry — each extra mirror would hit balances again.
 *
 * Se exporta PARA batch-service.ts (`batch reverse`) y para nadie más:
 * reversar un lote importado exige N espejos bajo UNA transacción del
 * llamador —todo o nada—, que es exactamente lo que esta función sabe hacer.
 * Los actos unitarios siguen entrando por reverseJournalEntry / voidJournalEntry,
 * que abren su propia transacción y disparan la atestación tras el commit.
 */
export async function reverseWithinTransaction(
  client: pg.PoolClient,
  entry: JournalEntry,
  userId: string,
  description: string,
  reversalDate: Date | string,
  /** The period the mirror is booked into; see createJournalEntry's option. */
  fiscalPeriodId?: string,
  /** The segregation note of the act, kept in its audit row (MNE-001-1186). */
  sodNote?: string | null
): Promise<JournalEntry> {
  if (entry.status !== JournalEntryStatus.POSTED) {
    throw new AccountingError(
      'ENTRY_NOT_POSTED',
      { key: 'error.ENTRY_NOT_POSTED', params: { entry: entry.entry_number, status: entry.status } }
    );
  }
  if (entry.reversed_by_entry_id) {
    throw new AccountingError(
      'ALREADY_REVERSED',
      { key: 'error.ALREADY_REVERSED', params: { entry: entry.entry_number } }
    );
  }
  // MNE-001-879: the entry of an approved asset disposal is not reversed
  // while its asset is `disposed`. Every door that reverses or voids an entry
  // comes through here; `asset restore` gives the asset back its state first,
  // in the same transaction, and only then reverses it. Loaded on demand:
  // assets/ imports this module. MNE-001-1061: so is the entry that booked the
  // VAT of that sale when its CFDI came later (`asset_sale_vat`).
  if (entry.source_type === 'ai_draft' || entry.source_type === 'asset_sale_vat') {
    const { disposedAssetOfEntry } = await import('../assets/asset-disposal-link.js');
    const asset = await disposedAssetOfEntry(client, entry);
    if (asset) {
      throw new AccountingError(
        'ASSET_DISPOSAL_NOT_REVERSIBLE',
        {
          key: entry.source_type === 'ai_draft' ? 'error.ASSET_DISPOSAL_NOT_REVERSIBLE' : 'error.ASSET_DISPOSAL_NOT_REVERSIBLE.sale_vat',
          params: { entry: entry.entry_number, asset },
        }
      );
    }
  }
  // MNE-001-1211: nor is the entry of an approved physical count. No part of
  // #1464 reverses its movement, so the ledger would take the units back while
  // the item stays adjusted. Another count of the item corrects it.
  if (entry.source_type === 'ai_draft') {
    const { countedItemOfEntry } = await import('../inventory/count-link.js');
    const code = await countedItemOfEntry(client, entry);
    if (code) {
      throw new AccountingError(
        'INVENTORY_COUNT_NOT_REVERSIBLE',
        { key: 'error.INVENTORY_COUNT_NOT_REVERSIBLE', params: { entry: entry.entry_number, code } }
      );
    }
    // MNE-001-1212: nor that of an approved write-down of inventory; another capture corrects it.
    const { writtenDownItemOfEntry } = await import('../inventory/nrv-link.js');
    const writtenDown = await writtenDownItemOfEntry(client, entry);
    if (writtenDown) {
      throw new AccountingError(
        'INVENTORY_NRV_NOT_REVERSIBLE',
        { key: 'error.INVENTORY_NRV_NOT_REVERSIBLE', params: { entry: entry.entry_number, code: writtenDown } }
      );
    }
  }

  // CONTRACT (MNE-001-1433): nor is a mirror, when the month it would put back
  // was run again since, or its schedule was cancelled. Any entry of a run's
  // chain waits here for the run of its month, and that run for it.
  if (entry.reverses_entry_id || (entry.source_type && ROWS_OF_A_RUN[entry.source_type])) {
    const { refuseReturnOfReplacedInstalment } = await import('../accruals/instalment-return.js');
    await refuseReturnOfReplacedInstalment(client, entry);
  }

  const linesResult = await client.query<JournalEntryLine>(
    'SELECT * FROM journal_entry_lines WHERE journal_entry_id = $1 ORDER BY line_number',
    [entry.id]
  );

  const reversalLines: JournalEntryLineInput[] = linesResult.rows.map((line) => ({
    account_id: line.account_id,
    debit_amount: line.credit_amount,
    credit_amount: line.debit_amount,
    description: `Reversal: ${line.description || ''}`,
    cost_center_id: line.cost_center_id || undefined,
    project_id: line.project_id || undefined,
    // R4 · NIF B-15: el espejo espeja TAMBIÉN el origen. Sin estas cuatro,
    // la reversa de un asiento en dólares nacía sólo en funcional — la
    // pérdida de origen de siempre, reintroducida por la puerta de la
    // reversión. Los lados extranjeros se cruzan igual que los funcionales,
    // y la verificación del motor vuelve a pasar porque el original ya pasó.
    currency_code: line.currency_code ?? undefined,
    foreign_debit: line.foreign_credit ?? undefined,
    foreign_credit: line.foreign_debit ?? undefined,
    exchange_rate: line.exchange_rate ?? undefined,
  }));

  const reversal = await createJournalEntry(
    entry.entity_id,
    reversalDate,
    'reversing' as JournalEntryType,
    description,
    reversalLines,
    userId,
    {
      autoPost: true,
      client,
      reference: entry.entry_number,
      isReversal: true,
      reversesEntryId: entry.id,
      ...(fiscalPeriodId ? { fiscalPeriodId } : {}),
    }
  );

  await client.query('UPDATE journal_entries SET reversed_by_entry_id = $1 WHERE id = $2', [
    reversal.id,
    entry.id,
  ]);

  // El asiento original NO se anula (NIF B-1: se corrige por reversión, no
  // por edición): sigue contabilizado. Lo que cambia es que ya tiene
  // espejo, y eso es lo que registra el rastro.
  await registrarAuditoria(client, {
    tenantId: await tenantParaAuditoria(client, entry.entity_id),
    legalEntityId: entry.entity_id,
    userId,
    action: 'update',
    entityType: 'journal_entries',
    entityId: entry.id,
    oldValues: { reversed_by_entry_id: null },
    newValues: {
      reversed_by_entry_id: reversal.id,
      reversal_entry_number: reversal.entry_number,
      ...(sodNote ? { sod: sodNote } : {}),
    },
    reason: description,
  });

  return reversal;
}

/**
 * Reverse a posted entry (NIF B-1: corrections by reversal, never by edit).
 * Atomic: mirror + linkage commit together; attestation fires after commit.
 * The entry of a document (an invoice, a bill, a receipt, a payment) is
 * refused by key, naming the document's command (MNE-001-952): the engines
 * reverse their own entries through reverseWithinTransaction instead. That of
 * an imported batch follows the batch's segregation of duties (MNE-001-1186).
 */
export async function reverseJournalEntry(
  entryId: string,
  userId: string,
  options?: { reason?: string; reversalDate?: Date | string }
): Promise<JournalEntry> {
  const attest: { info: { tenantId: string; entityId: string; entryIds: string[] } | null } = {
    info: null,
  };

  const reversal = await withTransaction(async (client) => {
    const entryResult = await client.query<JournalEntry>(
      'SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE',
      [entryId]
    );
    if (entryResult.rows.length === 0) {
      throw new AccountingError('ENTRY_NOT_FOUND', { key: 'error.ENTRY_NOT_FOUND' });
    }
    const entry = entryResult.rows[0];
    // MNE-001-952: a document's entry is reversed by its document, never alone.
    const refusal = documentEntryRefusal(entry);
    if (refusal) throw refusal;
    const sodNote = await importedEntrySegregation(client, await tenantParaAuditoria(client, entry.entity_id), entry, userId);

    const description = options?.reason
      ? `Reversal of ${entry.entry_number}: ${options.reason}`
      : `Reversal of ${entry.entry_number}`;
    const created = await reverseWithinTransaction(
      client,
      entry,
      userId,
      description,
      options?.reversalDate ?? (await mirrorDay(client, entry.entity_id)),
      undefined,
      sodNote
    );
    const followUps = await reversalFollowUps(client, entry, created, userId);

    const tenantId = await resolveTenantId(client, entry.entity_id);
    if (tenantId) attest.info = { tenantId, entityId: entry.entity_id, entryIds: [created, ...followUps].map((e) => e.id) };
    return created;
  });

  const info = attest.info;
  if (info) {
    for (const id of info.entryIds) attestEntryAsync(info.tenantId, info.entityId, id);
  }
  return reversal;
}

/**
 * MNE-001-876 · The day a mirror takes when its caller names none: the
 * entity's day by `zona_horaria` (#242), never the process clock. `new Date()`,
 * read by its local fields, booked the mirror of a void typed at 18:30 on
 * January 31st in Mexico City, on a server in UTC, on February 1st.
 * Exported for `batch reverse` (decision review #1503), so the batch's
 * mirrors take the same day as a single entry's.
 */
export async function mirrorDay(client: pg.PoolClient, entityId: string): Promise<string> {
  return todayFor({ tenantId: await tenantParaAuditoria(client, entityId), entityId }, { client });
}

/**
 * MNE-001-612 · What the reversal of one entry posts besides its mirror, in
 * the same transaction: a credit note's, whose held restitution the cheque's
 * cashing already netted (`followNoteReversal`), and whose returned units leave
 * inventory again (MNE-001-1208, `reverseNoteReturns`). Loaded on demand,
 * since both modules import this one. The caller attests what it returns
 * after commit.
 *
 * MNE-001-646 · A depreciation entry posts nothing more, but its asset card
 * is a stored sum of the rows the ledger backs, so it is refreshed here:
 * the mirror and the card commit together. Loaded on demand for the same
 * reason (assets/depreciation.ts imports this module).
 * MNE-001-1433 · So does the reversal of a mirror: it puts the instalment back,
 * or takes it out again. A mirror carries no source, so the entry its chain
 * starts at is the one that says which card.
 */
async function reversalFollowUps(
  client: pg.PoolClient,
  entry: JournalEntry,
  mirror: JournalEntry,
  userId: string
): Promise<JournalEntry[]> {
  const first = entry.reverses_entry_id ? await firstOfChain(client, entry) : entry;
  if (first.source_type === 'depreciation') {
    const { refreshAssetCard } = await import('../assets/depreciation.js');
    const refreshed = first.source_id ? await refreshAssetCard(client, entry.entity_id, first.source_id) : 0;
    if (refreshed !== 1) {
      throw new AccountingError(
        'ASSET_CARD_NOT_REFRESHED',
        { key: 'error.ASSET_CARD_NOT_REFRESHED', params: { entry: entry.entry_number } }
      );
    }
    return [];
  }
  if (entry.source_type !== 'credit_note') return [];
  const { followNoteReversal } = await import('./ar-ap-posting.js');
  const { reverseNoteReturns } = await import('../inventory/sale-returns.js');
  return [...await followNoteReversal(client, entry, mirror, userId), ...await reverseNoteReturns(client, entry, mirror, userId)];
}

/** The entry a chain of reversals starts at, read from one of its mirrors: what it was posted for. */
async function firstOfChain(client: pg.PoolClient, mirror: JournalEntry): Promise<Pick<JournalEntry, 'source_type' | 'source_id'>> {
  const { rows } = await client.query<Pick<JournalEntry, 'source_type' | 'source_id'>>(
    `WITH RECURSIVE chain AS (
       SELECT $1::uuid AS id
       UNION ALL
       SELECT m.reverses_entry_id FROM chain JOIN journal_entries m ON m.id = chain.id AND m.entity_id = $2
        WHERE m.reverses_entry_id IS NOT NULL
     )
     SELECT je.source_type, je.source_id FROM chain JOIN journal_entries je ON je.id = chain.id AND je.entity_id = $2
      WHERE je.reverses_entry_id IS NULL`,
    [mirror.id, mirror.entity_id]
  );
  return rows[0];
}

/**
 * Core of the annulment, running on the CALLER's transaction client.
 * Returns the updated entry and the reversal (if one was created); the
 * caller must fire attestEntryAsync for the reversal AFTER commit.
 * Semantics (NIF B-1: corrections by reversal, never by edit):
 * - draft/pending entries never touched the ledger: simply marked 'void';
 * - posted entries STAY 'posted' and get a linked posted mirror. Flipping
 *   a posted entry to 'void' (the old behavior) made mv_trial_balance /
 *   mv_account_balance_summary — which filter status='posted' — diverge
 *   from account_balances. "Annulled" is expressed by reversed_by_entry_id.
 * `mirrorDate` dates that mirror (MNE-001-876); without it, the entity's day.
 * A draft gets no mirror, so the date has nothing to date there.
 * `sodNote` is the unitary door's segregation note, kept in the 'void' row.
 */
export async function voidJournalEntryInTx(
  client: pg.PoolClient,
  entryId: string,
  userId: string,
  reason: string,
  mirrorDate?: Date | string,
  sodNote?: string | null
): Promise<{ entry: JournalEntry; reversal: JournalEntry | null; followUps: JournalEntry[] }> {
  const entryResult = await client.query<JournalEntry>(
    'SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE',
    [entryId]
  );

  if (entryResult.rows.length === 0) {
    throw new AccountingError('ENTRY_NOT_FOUND', { key: 'error.ENTRY_NOT_FOUND' });
  }

  const entry = entryResult.rows[0];

  if (entry.status === JournalEntryStatus.VOID) {
    throw new AccountingError('ALREADY_VOID', { key: 'error.ALREADY_VOID' });
  }

  let reversal: JournalEntry | null = null;
  let followUps: JournalEntry[] = [];
  if (entry.status === JournalEntryStatus.POSTED) {
    // reverseWithinTransaction rejects a second void via ALREADY_REVERSED.
    reversal = await reverseWithinTransaction(
      client,
      entry,
      userId,
      `Reversal of ${entry.entry_number}: ${reason}`,
      mirrorDate ?? (await mirrorDay(client, entry.entity_id))
    );
    followUps = await reversalFollowUps(client, entry, reversal, userId);
    await client.query(
      `UPDATE journal_entries SET notes = COALESCE(notes, '') || $1 WHERE id = $2`,
      [`\nVoided: ${reason}`, entryId]
    );
  } else {
    await client.query(
      `UPDATE journal_entries SET status = 'void', notes = COALESCE(notes, '') || $1 WHERE id = $2`,
      [`\nVoided: ${reason}`, entryId]
    );
  }

  const updatedEntry = await client.query<JournalEntry>(
    'SELECT * FROM journal_entries WHERE id = $1',
    [entryId]
  );

  await registrarAuditoria(client, {
    tenantId: await tenantParaAuditoria(client, entry.entity_id),
    legalEntityId: entry.entity_id,
    userId,
    action: 'void',
    entityType: 'journal_entries',
    entityId: entryId,
    oldValues: { status: entry.status },
    // Un asiento contabilizado sigue 'posted' y se anula por reversión: el
    // rastro dice cuál de los dos caminos se tomó.
    newValues: {
      ...(reversal
        ? { status: updatedEntry.rows[0].status, reversed_by_entry_id: reversal.id }
        : { status: 'void' }),
      ...(sodNote ? { sod: sodNote } : {}),
    },
    reason,
  });

  return { entry: updatedEntry.rows[0], reversal, followUps };
}

/**
 * The unitary void, its own transaction and attestation after commit. Like
 * reverseJournalEntry it refuses a document's entry by key, naming the
 * document's command (MNE-001-952), and asks an imported one's segregation of
 * duties (MNE-001-1186); the engines call voidJournalEntryInTx.
 */
export async function voidJournalEntry(
  entryId: string,
  userId: string,
  reason: string,
  options?: { mirrorDate?: Date | string }
): Promise<JournalEntry> {
  const attest: { info: { tenantId: string; entityId: string; entryIds: string[] } | null } = {
    info: null,
  };

  const result = await withTransaction(async (client) => {
    // MNE-001-952: a document's entry is voided by its document, never alone.
    // Read under the same lock the core takes; the core reports a missing entry.
    const target = await client.query<JournalEntry>('SELECT * FROM journal_entries WHERE id = $1 FOR UPDATE', [entryId]);
    const found = target.rows[0];
    const refusal = found ? documentEntryRefusal(found) : null;
    if (refusal) throw refusal;
    const sodNote = found
      ? await importedEntrySegregation(client, await tenantParaAuditoria(client, found.entity_id), found, userId)
      : null;
    const { entry, reversal, followUps } = await voidJournalEntryInTx(client, entryId, userId, reason, options?.mirrorDate, sodNote);
    if (reversal) {
      const tenantId = await resolveTenantId(client, entry.entity_id);
      if (tenantId) {
        // MNE-001-612: and what the reversal posted besides its mirror.
        attest.info = { tenantId, entityId: entry.entity_id, entryIds: [reversal, ...followUps].map((e) => e.id) };
      }
    }
    return entry;
  });

  const info = attest.info;
  if (info) {
    for (const id of info.entryIds) attestEntryAsync(info.tenantId, info.entityId, id);
  }
  return result;
}

