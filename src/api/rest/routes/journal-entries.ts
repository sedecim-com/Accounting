import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString, uuidString } from '../../../utils/zod-compat.js';
import { schemaMessage } from '../../../utils/zod-client-errors.js';
import { assertPermissions, requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { guardOfTheRoute } from '../middleware/idempotencia.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { requireByIdInScope, entityScope } from '../../../database/scope.js';
import {
  createJournalEntry,
  postJournalEntry,
  voidJournalEntry,
  reverseJournalEntry,
  listJournalEntries,
  listEntryLines,
  resolveLineOrigins,
  MANUAL_ENTRY_TYPES,
} from '../../../services/accounting/index.js';
import type { JournalEntry, JournalEntryLine, PaginationMeta } from '../../../types/index.js';
import { JournalEntryType } from '../../../types/index.js';
import { declararRiesgoRuta } from '../risk.js';
import { arregloAcotado, MAX_RENGLONES_POR_DOCUMENTO } from '../topes.js';

const router = Router();

/**
 * Exige que el asiento sea de la entidad de la petición, o 404.
 *
 * Era la misma forma que se acaba de borrar en el servicio
 * (`assertEntryBelongsTo`): leer `WHERE id = $1` sin acotar y comparar
 * después. La usan `/:id/post`, `/:id/void` y `/:id/reverse` —las tres
 * escrituras que mueven el mayor por UUID—, y en las tres dejaba ventana entre
 * la comprobación y la escritura, y contestaba 403 sobre un asiento ajeno
 * existente frente a 404 sobre uno inventado.
 */
async function assertEntryAccess(req: Request, entryId: string): Promise<void> {
  await requireByIdInScope('journal_entries', entryId, entityScope(req.tenantId!, req.entityId!), {
    columns: 'id',
  });
}

// ─── Schemas ───
const decimalString = z.union([z.string(), z.number()]).transform((v) => String(v));

const journalLineSchema = z
  .object({
    account_id: uuidString(),
    debit_amount: decimalString.nullable().optional(),
    credit_amount: decimalString.nullable().optional(),
    description: z.string().optional(),
    cost_center_id: uuidString().optional(),
    project_id: uuidString().optional(),
    // MNE-001-864 · NIF B-15: the foreign origin of the line. The three travel
    // together; the origin amount takes the line's side, and `assertLineOrigin`
    // refuses a functional amount that is not origin × rate to the minor unit.
    currency_code: z.string().nullable().optional(),
    foreign_amount: decimalString.nullable().optional(),
    exchange_rate: decimalString.nullable().optional(),
  })
  .refine(
    (l) => Boolean(l.debit_amount) !== Boolean(l.credit_amount),
    { message: schemaMessage('error.VALIDATION_ERROR.schema.line_debit_or_credit') }
  );

const createJournalEntrySchema = z.object({
  entity_id: uuidString(),
  entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/, schemaMessage('error.VALIDATION_ERROR.schema.date_format')),
  // CONTRACT (MNE-001-643, breaking): this route writes manual entries, so it
  // takes the types a person may type, as `entry create --type` does. An
  // automatic type (auto_*, payroll, closing, reversing) is the engine's and
  // used to exempt the entry from `allow_manual_entries = false`; it now
  // answers 422 VALIDATION_ERROR on entry_type.
  entry_type: z.enum(MANUAL_ENTRY_TYPES).optional(),
  description: z.string().optional(),
  // Un renglón = un INSERT dentro de la transacción que crea la póliza, con
  // el periodo fiscal bloqueado mientras dura. El porqué del número, en topes.ts.
  lines: arregloAcotado(journalLineSchema, {
    tope: MAX_RENGLONES_POR_DOCUMENTO,
    refusal: 'error.VALIDATION_ERROR.cap.journal_entry_lines',
    minimo: 2,
    mensajeMinimo: schemaMessage('error.VALIDATION_ERROR.schema.entry_min_lines'),
  }),
  auto_post: z.boolean().optional(),
  reference: z.string().optional(),
});

const voidJeSchema = z.object({
  reason: boundedString({ min: 1 }, { min: schemaMessage('error.VALIDATION_ERROR.schema.void_reason_required') }),
  // MNE-001-876: the day of the mirror a posted entry gets, as the reverse
  // route's; without it, the entity's day. A draft gets no mirror.
  reversal_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
});

const reverseJeSchema = z.object({
  reversal_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  // CONTRACT (MNE-001-1047): the match of its bank line stands, though the entry is undone.
  keep_match: z.boolean().optional(),
});

// GET /v1/journal-entries
router.get('/', requirePermission('journal_entries:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const {
    entity_id,
    fiscal_period_id,
    status,
    entry_type,
    start_date,
    end_date,
    source_type,
    page = '1',
    per_page = '50',
  } = req.query;

  const entityId = entity_id as string || req.entityId;
  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, Math.max(1, parseInt(per_page as string, 10)));
  const offset = (pageNum - 1) * perPage;

  // Filtering, counting and ordering moved verbatim into the domain service
  // so the CLI and the agent search the ledger the same way this route does.
  // `entityId` keeps the route's original nullability: without an entity in
  // scope the WHERE matched nothing, and it still does.
  const { rows, total: totalCount } = await listJournalEntries(entityId as string, {
    fiscalPeriodId: fiscal_period_id as string | undefined,
    status: status as string | undefined,
    entryType: entry_type as string | undefined,
    startDate: start_date as string | undefined,
    endDate: end_date as string | undefined,
    sourceType: source_type as string | undefined,
    limit: perPage,
    offset,
  });
  const result = { rows };

  const pagination: PaginationMeta = {
    page: pageNum,
    per_page: perPage,
    total_pages: Math.ceil(totalCount / perPage),
    total_count: totalCount,
    next_cursor: null,
    prev_cursor: null,
  };

  res.json({
    data: result.rows,
    pagination,
    meta: {
      request_id: req.headers['x-request-id'],
      timestamp: new Date().toISOString(),
      version: 'v1',
    },
  });
}));

// GET /v1/journal-entries/:id
//
// DOS DEFECTOS QUE SE TAPABAN EL UNO AL OTRO.
//
// El manejador es `async` y NO iba envuelto en `asyncHandler`. Express 4 no
// captura la promesa rechazada de un manejador asíncrono: no llega al
// errorHandler, no hay respuesta, y la petición queda colgada hasta que el
// unhandledRejection de Node —que desde la v15 aborta por omisión— tumba el
// proceso. O sea que el ForbiddenError de la línea siguiente no devolvía 403:
// mataba el servidor. Pedir en bucle asientos ajenos era una negación de
// servicio de una línea, y la disparaba precisamente el control de seguridad.
//
// Y ese control era la forma equivocada: leer sin acotar y comparar después.
// Aun capturado, respondía 403 —«existe, y no es tuyo»— cuando el asiento era
// de otra entidad, y 404 cuando no existía. Eso convierte la ruta en oráculo
// de existencia sobre el mayor ajeno.
//
// Con `requireByIdInScope` las dos cosas se van a la vez: el filtro entra en
// el SQL, los dos casos salen por el mismo 404, y `asyncHandler` lleva el
// error al pipeline en vez de al suelo.
router.get('/:id', requirePermission('journal_entries:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { include_lines = 'true' } = req.query;

  const entry = await requireByIdInScope<JournalEntry>(
    'journal_entries',
    req.params.id,
    entityScope(req.tenantId!, req.entityId!)
  ) as JournalEntry & { lines?: JournalEntryLine[] };

  if (include_lines === 'true') {
    entry.lines = await listEntryLines(req.params.id);
  }

  res.json({
    data: entry,
    meta: {
      request_id: req.headers['x-request-id'],
      timestamp: new Date().toISOString(),
      version: 'v1',
    },
  });
}));

// POST /v1/journal-entries
// DECLARADA POR LO ALTO, Y LA RAZON ES UN DEFECTO QUE HAY QUE NOMBRAR.
//
// Esta ruta es dos actos: con `auto_post` ausente escribe un borrador
// (escritura) y con `auto_post: true` postea al mayor (irreversible). O sea
// que su clase depende del CUERPO DE LA PETICION — la misma forma que
// `declareRisk` prohibe en el CLI cuando depende del valor de una bandera,
// y peor, porque el cuerpo lo escribe quien llama.
//
// La regla de la casa dice que se parte en dos rutas con dos declaraciones.
// Partirla cambia el contrato HTTP y eso no se decide en este tramo, asi que
// aqui se declara por el acto MAS GRAVE de los dos y queda dicho: mientras
// `auto_post` viva en el cuerpo, esta ruta no puede ser accesible al agente
// ni aunque solo se usara para borradores.
//
// CONTRACT (breaking by refusal): with `auto_post: true` the entry is posted,
// so the request asks for `journal_entries:post` besides
// `journal_entries:create`, as POST /:id/post does. A draft asks for create alone.
const autoPostAsksForPosting = guardOfTheRoute((req, _res, next) => {
  if ((req.body as { auto_post?: unknown } | undefined)?.auto_post === true) {
    assertPermissions(req.user, ['journal_entries:post']);
  }
  next();
});

router.post(
  '/',
  declararRiesgoRuta({
    riesgo: 'irreversible',
    escribe: 'journal_entries + journal_entry_lines; con auto_post: true, POSTEADOS al mayor (y pide además journal_entries:post)',
  }),
  requirePermission('journal_entries:create'),
  autoPostAsksForPosting,
  requireEntityAccess,
  validateBody(createJournalEntrySchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { entity_id, entry_date, entry_type, description, lines, auto_post, reference } = req.body;

    // The body passed `journalLineSchema`: every amount and origin field is a string or absent.
    const bodyLines = lines as Array<Record<string, string | null | undefined>>;
    const origins = await resolveLineOrigins(
      String(entity_id),
      bodyLines.map((line) => ({
        debit: line.debit_amount, credit: line.credit_amount,
        currency: line.currency_code, foreign_amount: line.foreign_amount, exchange_rate: line.exchange_rate,
      }))
    );
    const entry = await createJournalEntry(
      entity_id,
      // The string as the user wrote it (#211). `new Date(entry_date)` was UTC
      // midnight, which west of Greenwich is the previous day in the DATE column.
      entry_date,
      (entry_type || 'standard') as JournalEntryType,
      description || '',
      lines.map((line: Record<string, unknown>, index: number) => ({
        ...origins[index],
        account_id: line.account_id as string,
        debit_amount: line.debit_amount ? String(line.debit_amount) : null,
        credit_amount: line.credit_amount ? String(line.credit_amount) : null,
        description: (line.description as string) || '',
        cost_center_id: line.cost_center_id as string,
        project_id: line.project_id as string,
      })),
      req.user!.user_id,
      { autoPost: auto_post, reference }
    );

    res.status(201).json({
      data: entry,
      meta: {
        request_id: req.headers['x-request-id'],
        timestamp: new Date().toISOString(),
        version: 'v1',
      },
    });
  })
);

// POST /v1/journal-entries/:id/post
router.post(
  '/:id/post',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'journal_entries.status + account_balances' }),
  requirePermission('journal_entries:post'),
  requireEntityAccess,
  asyncHandler(async (req: Request, res: Response) => {
    await assertEntryAccess(req, req.params.id);
    const entry = await postJournalEntry(req.params.id, req.user!.user_id);
    res.json({
      data: entry,
      meta: {
        request_id: req.headers['x-request-id'],
        timestamp: new Date().toISOString(),
        version: 'v1',
      },
    });
  })
);

// POST /v1/journal-entries/:id/void
router.post(
  '/:id/void',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'journal_entries.status o una poliza espejo' }),
  requirePermission('journal_entries:void'),
  requireEntityAccess,
  validateBody(voidJeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { reason, reversal_date } = req.body;
    await assertEntryAccess(req, req.params.id);
    const entry = await voidJournalEntry(req.params.id, req.user!.user_id, reason, { mirrorDate: reversal_date });
    res.json({
      data: entry,
      meta: {
        request_id: req.headers['x-request-id'],
        timestamp: new Date().toISOString(),
        version: 'v1',
      },
    });
  })
);

// POST /v1/journal-entries/:id/reverse
router.post(
  '/:id/reverse',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'una poliza nueva POSTEADA + account_balances' }),
  // CONTRACT (breaking by refusal): the reversal is posted, so it asks for both.
  requirePermission('journal_entries:create', 'journal_entries:post'),
  requireEntityAccess,
  validateBody(reverseJeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { reversal_date, keep_match } = req.body;
    await assertEntryAccess(req, req.params.id);

    // reverseJournalEntry enforces the guards this route used to lack:
    // only posted entries, at most one reversal, atomic linkage; and, as
    // /void does, it refuses a document's entry with 422
    // DOCUMENT_ENTRY_HAS_ITS_OWN_DOOR, naming the document's command (MNE-001-952),
    // and an imported entry to its importer while segregation is enforced (MNE-001-1186).
    const reversalEntry = await reverseJournalEntry(req.params.id, req.user!.user_id, {
      reversalDate: reversal_date,
      // MNE-001-1047: without it, an entry with a reconciled bank line is 422 ENTRY_LINE_RECONCILED, as /void always is.
      keepMatch: keep_match,
    });

    res.status(201).json({
      data: reversalEntry,
      meta: {
        request_id: req.headers['x-request-id'],
        timestamp: new Date().toISOString(),
        version: 'v1',
      },
    });
  })
);

export default router;
