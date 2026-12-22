import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString, emailString, integerNumber, uuidString } from '../../../utils/zod-compat.js';
import { schemaMessage } from '../../../utils/zod-client-errors.js';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../../database/connection.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { AppError, NotFoundError, ValidationError, ConflictError, ForbiddenError } from '../../../utils/errors.js';
import { responseLanguage } from '../middleware/locale.js';
import { t } from '../../../i18n/index.js';
import { PreRegistrationService, DuplicateError } from '../../../services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../../services/xml-ingestion/decision-answers.js';
import { missingToProcess } from '../../../services/xml-ingestion/processing-permission.js';
import { requireByIdInScope, entityScope } from '../../../database/scope.js';
import { hasPermission } from '../../../auth/roles.js';
import { declararRiesgoRuta } from '../risk.js';
import { arregloAcotado } from '../topes.js';
import { createProcessingRuleSchema } from '../../../services/xml-ingestion/processing-rules.js';

const router = Router();
const service = new PreRegistrationService();

// ============================================================
// LOS PRE-REGISTROS SE DIRECCIONAN POR UUID Y NADIE LOS ACOTABA.
//
// Las seis rutas `/pre-registrations/:id` (y la de lote) tomaban el id de la
// URL y lo pasaban al SQL a secas. Ninguna lleva `requireEntityAccess`, y no
// serviría de nada si la llevara: ese middleware mira `req.entityId`, no el
// parámetro de ruta.
//
// La peor era `/:id/process`: carga la fila entera sin acotar y se la entrega
// a `processToAccounting`, que POSTEA AL MAYOR. Con el UUID de un pre-registro
// ajeno se contabilizaba el gasto de otra entidad en sus propios libros —el
// documento trae su entity_id, así que el asiento nace bien formado y va a
// parar al mayor de la víctima—.
//
// Las otras cinco no postean, pero mutan: aprobar, rechazar, reasignar
// proveedor o cuenta contable, cambiar las líneas. Cerrar sólo `/process` y
// dejar `/reject` abierta no cierra el camino, así que van las seis.
//
// `req.entityId` es de fiar desde que `authenticate` contrasta la cabecera
// x-entity-id contra las entidades del token.
// ============================================================
const alcance = (req: Request) => entityScope(req.tenantId!, req.entityId!);

/** A pre-registration as the API answers it: `error_details` carries the reason, and `stack` stays out. */
function asAnswered(row: Record<string, unknown>): Record<string, unknown> {
  const { stack, ...details } = (row.error_details ?? {}) as Record<string, unknown>;
  return stack === undefined ? row : { ...row, error_details: details };
}

/** Cuántos XML admite un solo POST. Ver el porqué en xml_contents. */
const MAX_XML_POR_LOTE = 100;

// ─── Schemas ───
export const uploadXmlSchema = z.object({
  entity_id: uuidString().optional(),
  xml_content: boundedString({ min: 1 }).optional(),
  // TOPE DURO AL LOTE.
  //
  // El manejador itera este arreglo llamando a processXMLUpload por elemento:
  // cada vuelta parsea un XML y golpea la base. Sin tope, un cliente
  // autenticado ata un worker el tiempo que quiera con un solo POST —hasta los
  // 10 MB que admite el parser de JSON—. Es la `js/loop-bound-injection` que
  // CodeQL señala: iterar sobre un .length que viene del usuario.
  //
  // 100 es el lote grande razonable de un despacho; más que eso es un trabajo
  // por lotes, no una petición HTTP, y para eso está `mnemosine ingest`.
  xml_contents: arregloAcotado(boundedString({ min: 1 }), {
    tope: MAX_XML_POR_LOTE,
    refusal: 'error.VALIDATION_ERROR.cap.xml_documents',
  }).optional(),
  source: z.string().optional(),
}).refine((o) => !!(o.xml_content || (o.xml_contents && o.xml_contents.length > 0)), {
  message: schemaMessage('error.VALIDATION_ERROR.schema.xml_content_required'),
});

const updatePreRegSchema = z.object({
  vendor_id: uuidString().nullable().optional(),
  default_account_id: uuidString().nullable().optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).nullable().optional(),
  notes: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  lines: z.array(z.record(z.string(), z.unknown())).optional(),
}).refine((o) => Object.keys(o).length > 0, { message: schemaMessage('error.VALIDATION_ERROR.schema.at_least_one_field_required') });

const rejectPreRegSchema = z.object({
  reason: boundedString({ min: 1 }),
  notes: z.string().optional(),
});

const approvePreRegSchema = z.object({
  notes: z.string().optional(),
});

const answerPreRegSchema = z.object({
  decision: boundedString({ min: 1 }),
  answer: boundedString({ min: 1 }),
});

export const bulkPreRegSchema = z.object({
  action: z.enum(['process', 'approve', 'reject', 'set_batch']),
  // EL MISMO TOPE DURO, por la misma razón y con más motivo. El manejador
  // recorre `ids` con al menos un viaje a la base por elemento, y con
  // action:'process' cada vuelta POSTEA AL MAYOR. Sin tope, una sola petición
  // —que gasta 1 de las 1000 del bucket horario del inquilino— ata un worker y
  // el pool de conexiones durante cientos de miles de operaciones en serie: el
  // freno por petición no ve esa amplificación. `xml_contents` ya se acotó aquí
  // arriba por esto mismo; que este quedara sin acotar era el descuido.
  ids: arregloAcotado(uuidString(), {
    tope: MAX_XML_POR_LOTE,
    refusal: 'error.VALIDATION_ERROR.cap.pre_registration_ids',
    minimo: 1,
  }),
  params: z.record(z.string(), z.unknown()).optional(),
});

const updateProcessingRuleSchema = z.object({
  rule_name: boundedString({ min: 1, max: 255 }).optional(),
  description: z.string().optional(),
  priority: integerNumber().optional(),
  is_active: z.boolean().optional(),
  conditions: z.record(z.string(), z.unknown()).optional(),
  actions: z.record(z.string(), z.unknown()).optional(),
}).refine((o) => Object.keys(o).length > 0, { message: schemaMessage('error.VALIDATION_ERROR.schema.at_least_one_field_required') });

const createBatchSchema = z.object({
  entity_id: uuidString().optional(),
  batch_name: boundedString({ max: 255 }).optional(),
  description: z.string().optional(),
  scheduled_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(),
  scheduled_time: z.string().optional(),
  include_filters: z.record(z.string(), z.unknown()).optional(),
  auto_post: z.boolean().optional(),
  notify_on_complete: z.boolean().optional(),
  notify_emails: z.array(emailString()).optional(),
});

// ============================================================
// XML UPLOAD
// ============================================================

// POST /v1/xml/upload - Upload XML content (JSON body with base64 or string)
//
// IRREVERSIBLE, no `escritura`, y la diferencia no es de matiz.
//
// Esta ruta se declaraba `escritura` diciendo escribir «xml_documents +
// pre_registrations», que es lo que hace en el camino manual. Pero
// `processXMLUpload` entra en `processToAccounting` cuando el motor de
// reglas del inquilino dejó el pre-registro en modo automático —una regla
// puede concederse ese modo ella misma, applyRuleActions—, y
// `processToAccounting` llama a `createJournalEntry` con `autoPost: true`.
// La propia respuesta lo delata: devuelve `bill_id` y `journal_entry_id`.
// O sea que este POST postea al mayor, y quien lo lea en el censo tenía que
// poder verlo.
//
// La hoja gemela del binario ya lo decía con estas palabras: `mnemosine
// ingest` declara `irreversible` con «xml_documents, pre_registrations,
// bills; y con auto-posteo, asientos POSTEADOS» (src/cli/mnemosine.ts). El
// mismo acto no puede tener dos clases según por qué puerta entre: eso es
// exactamente el segundo motor con menos reglas que este censo existe para
// cerrar.
//
// Y la clase de menos no era inocua. `escritura` es la ÚNICA que puede
// abrirse al agente (con soloBorrador); `irreversible` no puede abrirse
// nunca. Declarada de menos, esta ruta quedaba a un booleano de ser
// invocable por el agente. Además, `irreversible` es lo que le cuelga la
// llave de idempotencia: hasta ahora un reintento de red sobre un lote de
// CFDI no tenía con qué deduplicarse aquí.
router.post('/upload', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'xml_documents + pre_registrations + bills; con auto-proceso, asientos POSTEADOS, también el de una nota de crédito recibida si una regla exige document_type = credit_note' }), requirePermission('bills:create'), requireEntityAccess, validateBody(uploadXmlSchema), asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, xml_content, xml_contents, source = 'api' } = req.body;
  const entityId = entity_id || req.entityId;

  if (!entityId) throw new ValidationError('entity_id is required');

  // Support single or batch upload.
  //
  // LA FORMA SE VUELVE A AFIRMAR AQUÍ, y no porque el esquema no la garantice.
  // `uploadXmlSchema` ya acota `xml_contents` a MAX_XML_POR_LOTE y `validateBody`
  // lo rechaza con 422 antes de que este manejador corra, así que estas guardas
  // no se ejecutan nunca: se midieron con once formas hostiles —objeto con
  // `length` gigante, array-like, string, number, null, __proto__, arreglos de
  // 101 a 50 000— y ninguna las alcanzó.
  //
  // Existen porque el análisis estático no tiene modelo de zod. `js/loop-bound-injection`
  // marca el bucle de abajo como acotado por entrada del usuario, y la única
  // barrera que su consulta reconoce es una llamada a `Array.isArray`. El tope
  // se escribe con la MISMA constante que el esquema —no con una cifra propia—
  // porque una guarda muerta que anuncia un límite distinto del real es peor
  // que no tenerla: se lee como el contrato y no lo es.
  const recibidos: unknown = xml_contents ?? (xml_content ? [xml_content] : []);
  if (!Array.isArray(recibidos) || recibidos.length > MAX_XML_POR_LOTE) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.xml.batch_cap', params: { max: MAX_XML_POR_LOTE } });
  }
  const xmls: string[] = recibidos as string[];

  const results: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];

  for (let i = 0; i < xmls.length; i++) {
    try {
      const result = await service.processXMLUpload(entityId, xmls[i], source, req.user!.user_id);
      results.push({
        index: i,
        status: 'success',
        xml_document_id: result.xmlDocument.id,
        pre_registration_id: result.preRegistration.id,
        cfdi_uuid: result.xmlDocument.cfdi_uuid,
        processing_mode: result.preRegistration.processing_mode,
        was_auto_processed: result.autoProcessed,
        bill_id: result.bill?.id,
        journal_entry_id: result.journalEntry?.id,
        requires_review: result.preRegistration.processing_mode === 'manual',
      });
    } catch (err) {
      if (err instanceof DuplicateError) {
        errors.push({ index: i, status: 'duplicate', existing_id: err.existingId, error: err.message });
      } else {
        errors.push({ index: i, status: 'error', error: (err as Error).message });
      }
    }
  }

  res.status(201).json({
    data: {
      uploaded: xmls.length,
      processed: results.filter((r) => r.was_auto_processed).length,
      failed: errors.length,
      results,
      errors,
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// ============================================================
// PRE-REGISTRATIONS
// ============================================================

// GET /v1/pre-registrations
router.get('/pre-registrations', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const {
    entity_id, status, processing_mode, validation_status,
    requires_approval, vendor_id, date_from, date_to, search,
    page = '1', per_page = '50',
  } = req.query;
  const entityId = entity_id as string || req.entityId;

  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, parseInt(per_page as string, 10));

  let where = 'WHERE pr.entity_id = $1';
  const params: unknown[] = [entityId];
  let idx = 2;

  if (status) { where += ` AND pr.status = $${idx++}`; params.push(status); }
  if (processing_mode) { where += ` AND pr.processing_mode = $${idx++}`; params.push(processing_mode); }
  if (validation_status) { where += ` AND pr.validation_status = $${idx++}`; params.push(validation_status); }
  if (requires_approval !== undefined) { where += ` AND pr.requires_approval = $${idx++}`; params.push(requires_approval === 'true'); }
  if (vendor_id) { where += ` AND pr.vendor_id = $${idx++}`; params.push(vendor_id); }
  if (date_from) { where += ` AND pr.document_date >= $${idx++}`; params.push(date_from); }
  if (date_to) { where += ` AND pr.document_date <= $${idx++}`; params.push(date_to); }
  if (search) {
    where += ` AND (pr.external_reference ILIKE $${idx} OR xd.emisor_nombre ILIKE $${idx} OR xd.cfdi_uuid ILIKE $${idx})`;
    params.push(`%${search}%`);
    idx++;
  }

  const countResult = await query<{ count: string }>(
    `SELECT COUNT(*) as count FROM pre_registrations pr
     LEFT JOIN xml_documents xd ON xd.id = pr.xml_document_id ${where}`,
    params
  );

  const result = await query(
    `SELECT pr.*, xd.cfdi_uuid, xd.emisor_rfc, xd.emisor_nombre, xd.cfdi_fecha,
            v.company_name as vendor_name, v.vendor_number
     FROM pre_registrations pr
     LEFT JOIN xml_documents xd ON xd.id = pr.xml_document_id
     LEFT JOIN vendors v ON v.id = pr.vendor_id
     ${where} ORDER BY pr.created_at DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...params, perPage, (pageNum - 1) * perPage]
  );

  res.json({
    data: result.rows.map(asAnswered),
    pagination: {
      page: pageNum, per_page: perPage,
      total_pages: Math.ceil(parseInt(countResult.rows[0].count, 10) / perPage),
      total_count: parseInt(countResult.rows[0].count, 10),
      next_cursor: null, prev_cursor: null,
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/pre-registrations/stats
router.get('/pre-registrations/stats', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, date_from, date_to } = req.query;
  const entityId = entity_id as string || req.entityId;

  let dateFilter = '';
  const params: unknown[] = [entityId];
  let idx = 2;
  if (date_from) { dateFilter += ` AND document_date >= $${idx++}`; params.push(date_from); }
  if (date_to) { dateFilter += ` AND document_date <= $${idx++}`; params.push(date_to); }

  const byStatus = await query<{ status: string; count: string }>(
    `SELECT status, COUNT(*)::text as count FROM pre_registrations
     WHERE entity_id = $1 ${dateFilter} GROUP BY status`,
    params
  );

  const byMode = await query<{ processing_mode: string; count: string }>(
    `SELECT processing_mode, COUNT(*)::text as count FROM pre_registrations
     WHERE entity_id = $1 ${dateFilter} GROUP BY processing_mode`,
    params
  );

  const totals = await query<{ total: string; completed: string; pending_approval: string }>(
    `SELECT COUNT(*)::text as total,
            COUNT(*) FILTER (WHERE status = 'completed')::text as completed,
            COUNT(*) FILTER (WHERE requires_approval = true AND approval_status = 'pending')::text as pending_approval
     FROM pre_registrations WHERE entity_id = $1 ${dateFilter}`,
    params
  );

  const total = parseInt(totals.rows[0]?.total || '0', 10);
  const completed = parseInt(totals.rows[0]?.completed || '0', 10);

  res.json({
    data: {
      total,
      by_status: Object.fromEntries(byStatus.rows.map((r) => [r.status, parseInt(r.count, 10)])),
      by_processing_mode: Object.fromEntries(byMode.rows.map((r) => [r.processing_mode, parseInt(r.count, 10)])),
      auto_processing_rate: total > 0 ? completed / total : 0,
      pending_approval: parseInt(totals.rows[0]?.pending_approval || '0', 10),
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/pre-registrations/:id
//
// Va envuelto en asyncHandler, y no es cosmético: Express 4 no captura la
// promesa rechazada de un manejador asíncrono. Sin envolver, el 404 que ahora
// devuelve un id ajeno no llegaría al errorHandler — dejaría la petición
// colgada y el unhandledRejection de Node abortaría el proceso. Acotar sin
// envolver habría cambiado una fuga de datos por una caída del servidor.
//
// NOTA: quedan 61 manejadores `async` sin envolver en src/api/rest/routes/.
// Los que lanzan NotFoundError sobre un id inexistente son una negación de
// servicio de una petición. Está fuera del alcance de TEN-2 y anotado.
router.get('/pre-registrations/:id', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const result = await query(
    `SELECT pr.*, xd.cfdi_uuid, xd.emisor_rfc, xd.emisor_nombre, xd.cfdi_fecha,
            xd.sat_validation_status, xd.sat_estado,
            v.company_name as vendor_name, v.vendor_number
     FROM pre_registrations pr
     LEFT JOIN xml_documents xd ON xd.id = pr.xml_document_id
     LEFT JOIN vendors v ON v.id = pr.vendor_id
     WHERE pr.id = $1 AND pr.entity_id = $2`,
    [req.params.id, req.entityId]
  );
  if (result.rows.length === 0) throw new NotFoundError('Pre-Registration', req.params.id);

  res.json({
    data: asAnswered(result.rows[0]),
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// PATCH /v1/pre-registrations/:id
router.patch('/pre-registrations/:id', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pre_registrations' }), requirePermission('bills:create'), requireEntityAccess, validateBody(updatePreRegSchema), asyncHandler(async (req: Request, res: Response) => {
  const { vendor_id, lines, due_date, notes, tags, default_account_id } = req.body;

  const updates: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (vendor_id !== undefined) { updates.push(`vendor_id = $${idx++}`); params.push(vendor_id); }
  if (default_account_id !== undefined) { updates.push(`default_account_id = $${idx++}`); params.push(default_account_id); }
  if (due_date !== undefined) { updates.push(`due_date = $${idx++}`); params.push(due_date); }
  if (notes !== undefined) { updates.push(`notes = $${idx++}`); params.push(notes); }
  if (tags !== undefined) { updates.push(`tags = $${idx++}::jsonb`); params.push(JSON.stringify(tags)); }
  if (lines !== undefined) { updates.push(`lines = $${idx++}::jsonb`); params.push(JSON.stringify(lines)); }

  if (updates.length === 0) throw new ValidationError('No valid fields to update');

  updates.push(`updated_at = NOW()`);
  params.push(req.params.id, req.entityId);

  const result = await query(
    `UPDATE pre_registrations SET ${updates.join(', ')}
      WHERE id = $${idx} AND entity_id = $${idx + 1} RETURNING *`,
    params
  );
  if (result.rows.length === 0) throw new NotFoundError('Pre-Registration', req.params.id);

  res.json({
    data: asAnswered(result.rows[0]),
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/pre-registrations/:id/process
router.post('/pre-registrations/:id/process', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'bills o vendor/customer_payments + journal_entries POSTEADOS; una nota de credito recibida, su poliza y bills.amount_due; con allow_new_vendor, tambien un vendor nuevo' }), requirePermission('bills:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // El filtro va DENTRO del SQL. Cero filas significa a la vez «no existe» y
  // «no es de tu entidad»: la respuesta es 404 en los dos casos y no hay rama
  // donde el programa pueda distinguirlos.
  const preReg = await requireByIdInScope<Record<string, unknown>>(
    'pre_registrations',
    req.params.id,
    alcance(req)
  );
  if (preReg.status === 'completed') throw new ConflictError('Pre-registration already processed');

  // Un pre-registro de PAGO registra cobros o pagos, no gastos: el permiso de
  // la ruta (`bills:create`) cubre el REP recibido, y un REP EMITIDO, que
  // registra cobros de clientes, pide además `invoices:create`. La pregunta es
  // una sola para esta ruta, `/bulk` y el lote (processing-permission.ts).
  const missing = await missingToProcess(preReg, req.user!.permissions);
  if (missing) {
    // The detail follows the negotiated language; the message stays the prose of every 403.
    res.vary('Accept-Language');
    throw new ForbiddenError('Insufficient permissions', {
      required: [missing],
      detail: t('error.FORBIDDEN.detail.issued_payment_receipt', {}, responseLanguage(res)),
    });
  }

  // El alta del emisor como proveedor es opt-in y por petición. Ésta es una
  // ruta INTERACTIVA —hay una persona autenticada detrás de cada llamada— así
  // que puede autorizarla, pero tiene que escribirlo: sin el campo, el
  // servicio rechaza y dice qué proveedor se iba a crear.
  const permitirProveedorNuevo =
    (req.body as { allow_new_vendor?: unknown } | undefined)?.allow_new_vendor === true;

  const result = await service.processToAccounting(preReg, req.user!.user_id, {
    permitirProveedorNuevo,
  });

  res.json({
    data: {
      pre_registration_id: req.params.id,
      status: 'completed',
      result: {
        // Un REP no genera póliza propia: casa con un pago existente o crea
        // uno, y la póliza es la de ese pago.
        type: result.bill ? 'bill' : result.paymentId ? 'payment' : 'journal_entry',
        bill_id: result.bill?.id,
        payment_id: result.paymentId,
        journal_entry_id: result.journalEntry?.id ?? null,
      },
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/pre-registrations/:id/answer
// MNE-001-906: a person's answer to a decision this CFDI is held on, kept in its trail. It posts
// nothing: /process does, with the answer. The permission is /process's, whose act it completes.
router.post('/pre-registrations/:id/answer', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'cfdi_classifications.decisions' }), requirePermission('bills:create'), requireEntityAccess, validateBody(answerPreRegSchema), asyncHandler(async (req: Request, res: Response) => {
  const { decision, answer } = req.body as { decision: string; answer: string };
  if (!uuidString().safeParse(req.params.id).success) throw new NotFoundError('Pre-Registration', req.params.id);
  const kept = await answerHeldDecision(req.entityId!, req.params.id, { decision, answer }, req.user!.user_id);

  res.json({
    data: {
      pre_registration_id: kept.preRegistrationId,
      cfdi_uuid: kept.cfdiUuid,
      decision: kept.decision,
      answer: kept.answer,
      answered_by: kept.answeredBy,
      answered_at: kept.answeredAt,
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

/** Rejects one pre-registration of the entity: the one statement of the single route and of `/bulk`. */
async function rejectPreRegistration(req: Request, id: string, reason: string, notes?: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await query<Record<string, unknown>>(
    `UPDATE pre_registrations SET status = 'rejected', notes = COALESCE(notes,'') || $1
      WHERE id = $2 AND entity_id = $3 RETURNING *`,
    [`\nRejected: ${reason}${notes ? ' - ' + notes : ''}`, id, req.entityId]
  );
  return rows[0];
}

/** Approves one pre-registration pending approval: the one statement of the single route and of `/bulk`. */
async function approvePreRegistration(req: Request, id: string, notes?: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await query<Record<string, unknown>>(
    `UPDATE pre_registrations SET
      approval_status = 'approved', approved_by = $1, approved_at = NOW(),
      approval_notes = $2
     WHERE id = $3 AND entity_id = $4 AND requires_approval = true AND approval_status = 'pending'
     RETURNING *`,
    [req.user!.user_id, notes || null, id, req.entityId]
  );
  return rows[0];
}

// POST /v1/pre-registrations/:id/reject
router.post('/pre-registrations/:id/reject', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pre_registrations.status' }), requirePermission('bills:void'), requireEntityAccess, validateBody(rejectPreRegSchema), asyncHandler(async (req: Request, res: Response) => {
  const { reason, notes } = req.body;

  const rejected = await rejectPreRegistration(req, req.params.id, reason, notes);
  if (!rejected) throw new NotFoundError('Pre-Registration', req.params.id);

  res.json({
    data: asAnswered(rejected),
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/pre-registrations/:id/approve
router.post('/pre-registrations/:id/approve', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pre_registrations.approval_status; el acto contable es /process' }), requirePermission('bills:approve'), requireEntityAccess, validateBody(approvePreRegSchema), asyncHandler(async (req: Request, res: Response) => {
  const { notes } = req.body;

  const approved = await approvePreRegistration(req, req.params.id, notes);
  if (!approved) throw new NotFoundError('Pre-Registration pending approval', req.params.id);

  res.json({
    data: asAnswered(approved),
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

/**
 * El renglon de un id que el lote no pudo tocar. El texto es el MISMO que
 * `new NotFoundError('Pre-Registration', id)` pone en la ruta individual, para
 * que un id ajeno se lea igual se pida suelto o dentro de un lote.
 */
function noEncontrado(id: string): { id: string; status: string; error: string } {
  return { id, status: 'error', error: `Pre-Registration with id ${id} not found` };
}

/** The permission of each bulk action whose single route asks for another than `bills:create`, which this route asks for. */
const BULK_PERMISSION: Partial<Record<string, string>> = { approve: 'bills:approve', reject: 'bills:void' };

const missingPermission = (permission: string): ForbiddenError =>
  new ForbiddenError({ key: 'error.FORBIDDEN.missing_permission', params: { permission } });

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

// POST /v1/pre-registrations/bulk
// LA MISMA FORMA QUE POST /v1/journal-entries, y aqui aun mas descarada: el
// ACTO viaja en el cuerpo (`action`), asi que una sola ruta es a la vez
// aprobar, rechazar, agrupar y POSTEAR. Se declara por la rama mas grave —
// `process`— porque es la unica lectura honesta de una ruta cuya clase no se
// sabe hasta abrir el JSON. Partirla en cuatro rutas es lo que pide la regla
// del CLI; cambia el contrato HTTP y no se decide en este tramo.
router.post('/pre-registrations/bulk', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'lo que haga `action`; con process, todo lo que postea /pre-registrations/:id/process, por cada id' }), requirePermission('bills:create'), requireEntityAccess, validateBody(bulkPreRegSchema), asyncHandler(async (req: Request, res: Response) => {
  const { action, ids, params = {} } = req.body as z.infer<typeof bulkPreRegSchema>;

  const results: Array<{ id: string; status: string; error?: string }> = [];

  // SECURITY: each action asks for the permission of its single route
  // (MNE-001-526). It is refused per id, so the answer keeps its shape.
  const needed = BULK_PERMISSION[action];
  const refusedAction = needed !== undefined && !hasPermission(req.user!.permissions, needed);

  // `bulkPreRegSchema` ya validó el cuerpo: `ids` es un arreglo acotado de UUID.
  for (const id of ids) {
    try {
      if (refusedAction) throw missingPermission(needed);
      switch (action) {
        case 'process': {
          // Antes: si la fila no aparecía se reportaba `success` igual. Un id
          // ajeno y un id inexistente daban la misma respuesta satisfactoria
          // que uno propio contabilizado, así que el lote mentía en las dos
          // direcciones. Ahora requireByIdInScope lanza y el catch de abajo lo
          // registra como error de ESE id, sin detener el resto.
          const preReg = await requireByIdInScope<Record<string, unknown>>(
            'pre_registrations',
            id,
            alcance(req)
          );
          const missing = await missingToProcess(preReg, req.user!.permissions);
          if (missing) throw missingPermission(missing);
          // Igual que la ruta individual: interactiva, así que el alta de
          // proveedor puede autorizarse, pero hay que escribirla en
          // `params.allow_new_vendor`. Vale para TODO el lote porque el lote
          // es una sola orden de una sola persona; el que no la escribe no
          // crea contrapartes y recibe el motivo por id.
          await service.processToAccounting(preReg, req.user!.user_id, {
            permitirProveedorNuevo:
              params.allow_new_vendor === true,
          });
          results.push({ id, status: 'success' });
          break;
        }
        // LAS TRES RAMAS QUE DECIAN `success` SOBRE CERO FILAS.
        //
        // `process` ya lo tenia arreglado (requireByIdInScope lanza), y las
        // tres de al lado se quedaron como estaban: el UPDATE se ejecutaba,
        // nadie miraba `rowCount`, y `success` salia igual para un id
        // propio aprobado que para uno inexistente o de otra entidad. En un
        // lote la mentira se multiplica: un `approve` de cien ids ajenos
        // devolvia cien `success` y ni una sola fila cambiada.
        //
        // `RETURNING id` con cero filas es lo mismo que ve la ruta
        // individual, y ahi ya era 404. Aqui no puede serlo —el lote sigue
        // con los demas— asi que se convierte en el error DE ESE ID, con el
        // mismo texto que daria la ruta individual.
        case 'approve': {
          const approved = await approvePreRegistration(req, id, textOf(params.notes));
          if (!approved) throw new NotFoundError('Pre-Registration pending approval', id);
          results.push({ id, status: 'success' });
          break;
        }
        case 'reject': {
          const rejected = await rejectPreRegistration(req, id, textOf(params.reason) ?? 'No reason', textOf(params.notes));
          results.push(rejected ? { id, status: 'success' } : noEncontrado(id));
          break;
        }
        case 'set_batch': {
          // The batch is one of this entity, asked in the same statement. Any other,
          // a value that is no UUID included, reads as a batch that does not exist.
          const batchId = uuidString().safeParse(params.batch_id);
          const r = await query<{ id: string }>(
            `UPDATE pre_registrations SET scheduled_batch_id = $1, processing_mode = 'batch'
              WHERE id = $2 AND entity_id = $3
                AND EXISTS (SELECT 1 FROM processing_batches b WHERE b.id = $1 AND b.entity_id = $3)
              RETURNING id`,
            [batchId.success ? batchId.data : null, id, req.entityId]
          );
          if (r.rows.length === 0) {
            // Which of the two is missing: the document or the batch.
            const own = await query(`SELECT 1 FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, req.entityId]);
            if (own.rows.length > 0) throw new NotFoundError('Processing Batch', String(params.batch_id));
            results.push(noEncontrado(id));
            break;
          }
          results.push({ id, status: 'success' });
          break;
        }
        default:
          results.push({ id, status: 'error', error: `Unknown action: ${String(action)}` });
      }
    } catch (err) {
      // A keyed refusal in the negotiated language, as the single route's error handler gives it.
      results.push({ id, status: 'error', error: err instanceof AppError ? err.localized(responseLanguage(res)) : (err as Error).message });
    }
  }

  res.json({
    data: { action, total: ids.length, results },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// ============================================================
// PROCESSING RULES
// ============================================================

// GET /v1/processing-rules
router.get('/processing-rules', requirePermission('settings:manage'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, rule_type, is_active } = req.query;
  const entityId = entity_id as string || req.entityId;

  let where = 'WHERE entity_id = $1';
  const params: unknown[] = [entityId];
  let idx = 2;

  if (rule_type) { where += ` AND rule_type = $${idx++}`; params.push(rule_type); }
  if (is_active !== undefined) { where += ` AND is_active = $${idx++}`; params.push(is_active === 'true'); }

  const result = await query(
    `SELECT * FROM processing_rules ${where} ORDER BY priority ASC, created_at DESC`,
    params
  );

  res.json({
    data: result.rows,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/processing-rules
router.post('/processing-rules', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'processing_rules' }), requirePermission('settings:manage'), requireEntityAccess, validateBody(createProcessingRuleSchema), asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, rule_name, rule_code, rule_type, priority, conditions, actions, description, applies_to_document_types, is_active } = req.body;
  const entityId = entity_id || req.entityId;

  const result = await query(
    `INSERT INTO processing_rules (
      id, entity_id, rule_name, rule_code, description, rule_type,
      priority, conditions, actions, applies_to_document_types, is_active, created_by
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12)
    RETURNING *`,
    [
      uuidv4(), entityId, rule_name, rule_code || null, description || null, rule_type,
      priority || 100, JSON.stringify(conditions), JSON.stringify(actions),
      applies_to_document_types || null,
      is_active !== false,
      req.user!.user_id,
    ]
  );

  res.status(201).json({
    data: result.rows[0],
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// PUT /v1/processing-rules/:id
router.put('/processing-rules/:id', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'processing_rules' }), requirePermission('settings:manage'), requireEntityAccess, validateBody(updateProcessingRuleSchema), asyncHandler(async (req: Request, res: Response) => {
  const fields = ['rule_name', 'description', 'priority', 'is_active'];
  const updates: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  for (const f of fields) {
    if (req.body[f] !== undefined) { updates.push(`${f} = $${idx++}`); params.push(req.body[f]); }
  }
  if (req.body.conditions) { updates.push(`conditions = $${idx++}::jsonb`); params.push(JSON.stringify(req.body.conditions)); }
  if (req.body.actions) { updates.push(`actions = $${idx++}::jsonb`); params.push(JSON.stringify(req.body.actions)); }

  if (updates.length === 0) throw new ValidationError('No valid fields to update');

  updates.push(`updated_at = NOW()`);
  params.push(req.params.id, req.entityId);

  // `AND entity_id`: la regla se direcciona por UUID y hasta aquí nadie
  // miraba de quién era. RLS no cubre esto — su predicado es el INQUILINO, y
  // dos entidades hermanas de una holding lo comparten—, así que con el UUID
  // de una regla de la sociedad de al lado se le reescribía el motor de
  // reglas: `actions` decide a qué cuenta va cada CFDI y si se contabiliza
  // solo. Cero filas se trata como «no existe», indistinguible de «no es
  // tuya» a propósito (el porqué, en database/scope.ts).
  const result = await query(
    `UPDATE processing_rules SET ${updates.join(', ')}
      WHERE id = $${idx} AND entity_id = $${idx + 1} RETURNING *`,
    params
  );
  if (result.rows.length === 0) throw new NotFoundError('Processing Rule', req.params.id);

  res.json({
    data: result.rows[0],
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// DELETE /v1/processing-rules/:id
router.delete('/processing-rules/:id', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'DELETE de processing_rules: borrado duro, sin copia' }), requirePermission('settings:manage'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // Mismo `AND entity_id` que el PUT de arriba, y aquí importa más: esto es
  // un borrado duro y sin copia —así lo dice su propia declaración—, o sea el
  // acto que la clase `irreversible` describe. Sin acotar, un UUID ajeno
  // borraba la regla de otra entidad del mismo inquilino.
  const result = await query(
    'DELETE FROM processing_rules WHERE id = $1 AND entity_id = $2',
    [req.params.id, req.entityId]
  );
  if (result.rowCount === 0) throw new NotFoundError('Processing Rule', req.params.id);
  res.status(204).send();
}));

// ============================================================
// PROCESSING BATCHES
// ============================================================

// GET /v1/processing-batches
router.get('/processing-batches', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, status, scheduled_date } = req.query;
  const entityId = entity_id as string || req.entityId;

  let where = 'WHERE entity_id = $1';
  const params: unknown[] = [entityId];
  let idx = 2;

  if (status) { where += ` AND status = $${idx++}`; params.push(status); }
  if (scheduled_date) { where += ` AND scheduled_date = $${idx++}`; params.push(scheduled_date); }

  const result = await query(
    `SELECT * FROM processing_batches ${where} ORDER BY scheduled_date DESC, created_at DESC`,
    params
  );

  res.json({
    data: result.rows,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/processing-batches
router.post('/processing-batches', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'processing_batches (el lote, sin ejecutarlo)' }), requirePermission('bills:create'), requireEntityAccess, validateBody(createBatchSchema), asyncHandler(async (req: Request, res: Response) => {
  const {
    entity_id, batch_name, description, scheduled_date, scheduled_time,
    include_filters, auto_post, notify_on_complete, notify_emails,
  } = req.body;
  const entityId = entity_id || req.entityId;

  const batchCount = await query<{ count: string }>(
    `SELECT COUNT(*) as count FROM processing_batches WHERE entity_id = $1`,
    [entityId]
  );
  const year = new Date().getFullYear();
  const batchNumber = `BATCH-${year}-${(parseInt(batchCount.rows[0].count, 10) + 1).toString().padStart(5, '0')}`;

  const result = await query(
    `INSERT INTO processing_batches (
      id, entity_id, batch_number, batch_name, description,
      scheduled_date, scheduled_time, include_filters,
      auto_post, notify_on_complete, notify_emails,
      status, created_by
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,'scheduled',$12)
    RETURNING *`,
    [
      uuidv4(), entityId, batchNumber, batch_name || batchNumber, description || null,
      scheduled_date || null, scheduled_time || null,
      include_filters ? JSON.stringify(include_filters) : null,
      auto_post !== false, notify_on_complete !== false,
      notify_emails || null, req.user!.user_id,
    ]
  );

  res.status(201).json({
    data: result.rows[0],
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/processing-batches/:id/execute
router.post('/processing-batches/:id/execute', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'lo mismo que /pre-registrations/:id/process, por cada renglon del lote' }), requirePermission('bills:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // LA FRONTERA DE ENTIDAD, en la ruta de este archivo que más pesa.
  //
  // `processBatch` recorre los pre-registros del lote y los mete por
  // `processToAccounting`: crea facturas de proveedor y POSTEA sus asientos.
  // Con el UUID de un lote de la entidad hermana, esta ruta contabilizaba en
  // los libros de la otra sociedad — el mismo camino que TEN-2 ya había
  // cerrado en `/pre-registrations/:id/process` y que quedó abierto por el
  // lote, que hace lo mismo N veces.
  //
  // El alcance viaja al servicio y entra en su UPDATE de arranque, en vez de
  // comprobarse aquí con un SELECT previo: un SELECT y luego un UPDATE por id
  // deja abierta la ventana entre comprobar y escribir.
  const results = await service.processBatch(req.params.id, req.user!.user_id, req.entityId!, req.user!.permissions);

  res.json({
    data: results,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/processing-batches/:id/progress
router.get('/processing-batches/:id/progress', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // LA MISMA FRONTERA QUE SUS DOS VECINAS, VEINTE LÍNEAS MÁS ARRIBA (TEN-10).
  //
  // `/execute` y `/cancel` se acotaron porque MUTAN. Ésta sólo lee, y por eso
  // se quedó fuera del barrido: leía `WHERE id = $1` a secas y enseñaba el
  // avance del lote de la sociedad hermana —su estado, cuántos renglones lleva
  // y cuántos le fallaron—, además de contestar si ese UUID sigue vivo. RLS no
  // lo tapa: acota por INQUILINO, y las dos hermanas lo comparten.
  //
  // El filtro va DENTRO del SELECT, así que cero filas significa a la vez «no
  // existe» y «no es tuyo», y las dos cosas salen por el mismo 404. Distinguirlas
  // —por código o por prosa— reabre el oráculo que el SQL acaba de cerrar.
  const b = await requireByIdInScope<Record<string, unknown>>(
    'processing_batches',
    req.params.id,
    alcance(req)
  );
  const total = Number(b.total_items) || 0;
  const processed = Number(b.processed_items) || 0;

  res.json({
    data: {
      status: b.status,
      total_items: total,
      processed_items: processed,
      successful_items: Number(b.successful_items) || 0,
      failed_items: Number(b.failed_items) || 0,
      percent_complete: total > 0 ? Math.round((processed / total) * 100) : 0,
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/processing-batches/:id/cancel
router.post('/processing-batches/:id/cancel', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'processing_batches.status = cancelled' }), requirePermission('bills:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // `AND entity_id`: cancelar el lote de la entidad hermana detenía su
  // procesamiento programado desde una sesión que no es la suya.
  const result = await query(
    `UPDATE processing_batches SET status = 'cancelled'
      WHERE id = $1 AND entity_id = $2 AND status IN ('scheduled', 'running') RETURNING *`,
    [req.params.id, req.entityId]
  );
  if (result.rows.length === 0) throw new NotFoundError('Cancellable Batch', req.params.id);

  res.json({
    data: result.rows[0],
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// ============================================================
// XML DOCUMENTS (read-only)
// ============================================================

// GET /v1/xml-documents
router.get('/xml-documents', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, status, emisor_rfc, date_from, date_to, page = '1', per_page = '50' } = req.query;
  const entityId = entity_id as string || req.entityId;

  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, parseInt(per_page as string, 10));

  let where = 'WHERE entity_id = $1';
  const params: unknown[] = [entityId];
  let idx = 2;

  if (status) { where += ` AND processing_status = $${idx++}`; params.push(status); }
  if (emisor_rfc) { where += ` AND emisor_rfc = $${idx++}`; params.push(emisor_rfc); }
  if (date_from) { where += ` AND cfdi_fecha >= $${idx++}`; params.push(date_from); }
  if (date_to) { where += ` AND cfdi_fecha <= $${idx++}`; params.push(date_to); }

  const result = await query(
    `SELECT id, entity_id, document_type, cfdi_uuid, cfdi_serie, cfdi_folio, cfdi_fecha,
            emisor_rfc, emisor_nombre, receptor_rfc, total, moneda,
            sat_validation_status, processing_status, imported_at
     FROM xml_documents ${where}
     ORDER BY cfdi_fecha DESC
     LIMIT $${idx++} OFFSET $${idx}`,
    [...params, perPage, (pageNum - 1) * perPage]
  );

  res.json({
    data: result.rows,
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// GET /v1/xml-documents/:id
router.get('/xml-documents/:id', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // #588: RLS bounds by tenant only, so `WHERE id = $1` handed out the CFDI of
  // a sibling entity of the same firm. The entity goes inside the SQL, so a
  // foreign id and a nonexistent one leave by the same 404.
  const doc = await requireByIdInScope<Record<string, unknown>>('xml_documents', req.params.id, alcance(req));

  // xml_document_lines has no entity_id: it reaches its entity through the
  // parent. The join keeps the scope in this query too, instead of trusting
  // that the read above ran first.
  const lines = await query(
    `SELECT l.* FROM xml_document_lines l
       JOIN xml_documents d ON d.id = l.xml_document_id
      WHERE l.xml_document_id = $1 AND d.entity_id = $2
      ORDER BY l.line_number`,
    [req.params.id, req.entityId]
  );

  res.json({
    data: { ...doc, lines: lines.rows },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

export default router;
