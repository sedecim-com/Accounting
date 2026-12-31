import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import pg from 'pg';
import { query, withTransaction } from '../../database/connection.js';
import { createJournalEntry, attestEntryAsync } from '../accounting/posting.js';
import { conversionCentLine } from '../accounting/ar-ap-posting.js';
import { convertirAFuncional, resolverTipoCambio } from '../accounting/moneda-origen.js';
import {
  planearAsiento, planContabilizable, singleExpenseRole, type OpcionesPlan, type PlanDeAsiento,
} from './cfdi-posting-plan.js';
import { answerablePending, answerWithoutEntry, documentAnswers, optionsText, type AnswerWithoutEntry } from './decision-answers.js';
import { getPolicy, getPolicyAmount } from '../policy/policy-service.js';
import { thresholdsInDocumentCurrency, type DocumentThreshold } from './threshold-currency.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { getPolicySpec } from '../policy/pending-catalog.js';
import { keepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { purchaseTaxIsCost } from '../accounting/purchase-tax-cost.js';
import {
  decideMetodoPago,
  entityUsesCashBasisIva,
  ivaRoleFor,
  ivaTreatmentNote,
} from '../accounting/iva-cash-basis.js';
import type { AccountRole } from './cfdi-taxonomy.js';
import {
  LEGACY_ROLE_CODES, ELIGIBLE_EXPENSE_ACCOUNT_SQL, NO_ELIGIBLE_SUGGESTION,
  eligibleExpenseAccounts, eligibleSuggestions, pickLineAccount,
} from './expense-line-account.js';
import { JournalEntryType } from '../../types/index.js';
import { CFDIParser, CFDIParsed, CFDIConcepto, type CFDIImpuesto } from './cfdi-parser.js';
import { money, satKey, sumTax } from './cfdi-amounts.js';
import { ppdIepsWithoutRole, registerIssuedInvoice } from './issued-invoice-approval.js';
import { IEPS_UNCOLLECTED_ROLE } from '../accounting/ieps-cash-basis.js';
import { TIPO_RELACION, exchangeRateMissing, extractPagosCompletos, hasRelation, relatedUuids } from './cfdi-facts.js';
import type { ReceivedRelation } from './cfdi-classifier.js';
import { ligarPagoREP, type ResultadoREP } from './rep-linkage.js';
import { postReceivedCreditNote } from './received-credit-note-posting.js';
import { postIssuedCreditNote } from './issued-credit-note.js';
import { standingSubstitute, substitutedChain, substitutionLinks } from './substitution-chain.js';
import { SATValidationService } from './sat-validation.js';
import { noteBillCfdiAlreadyCancelled } from '../ap/bill-cfdi-cancellation.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from '../sat/diot/rfc.js';
import {
  claimVoidedBillCfdi, recordVoidedBillCfdiPosted, releaseVoidedBillCfdi,
} from './voided-bill-cfdi.js';
import { claimForPosting, closePosting, failPosting, POSTED_TYPES, type PostingClaim } from './posting-claim.js';
import { missingToProcess } from './processing-permission.js';
import { tenantDe } from '../audit/audit-log.js';

/**
 * Tipo de comprobante del SAT → el vocabulario de `pre_registrations`.
 *
 * 'I' es ingreso —para quien lo recibe, un gasto— y 'P' es el recibo
 * electrónico de pago. Lo demás sigue cayendo en 'credit_note' por descarte,
 * como antes; lo que cambia es que el REP deje de hacerlo, porque no es una
 * nota de crédito y tratarlo como tal lo mataba con UNSUPPORTED_TYPE.
 */
function tipoDocumentoDe(tipo: string | undefined, direction: CfdiDirection): string {
  // ING-3 (#320): an 'I' the entity ISSUED is its sale, never its expense.
  // 'invoice' is outside what `bill inbox run` and the draft approval accept.
  if (tipo === 'I') return direction === 'issued' ? 'invoice' : 'bill';
  if (tipo === 'P') return 'payment';
  return 'credit_note';
}
import { RulesEngine, autoRuleRequiring, Rule, RuleActions, RuleEvaluationResult } from './rules-engine.js';
import {
  AccountingError, AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorMessageKey,
} from '../../utils/errors.js';
import { nextEntityNumber, nextVendorNumber, type Queryable } from '../../utils/sequence.js';
import { guardVendorInvoice } from '../ap/vendor-invoice-guard.js';
import { safeErrorLog } from '../../utils/safe-error-log.js';
import type { BorderRegionDeclaration } from '../jurisdiction/border-region.js';

/**
 * Which side of the operation the entity is on (ING-3 · #320). The RFC of the
 * entity decides it, never the CFDI alone: the same XML is 'issued' for one
 * client of the firm and 'received' for another (F02).
 */
export type CfdiDirection = 'issued' | 'received' | 'foreign';

export function cfdiDirection(entityRfc: string, issuerRfc: string, receiverRfc: string): CfdiDirection {
  const norm = (v: string) => (v ?? '').trim().toUpperCase();
  const own = norm(entityRfc);
  if (own && norm(issuerRfc) === own) return 'issued';
  if (own && norm(receiverRfc) === own) return 'received';
  return 'foreign';
}

/** The entity's RFC, scoped by its id; the direction of every CFDI hangs on it. */
export async function entityRfcOf(entityId: string): Promise<string> {
  const r = await query<{ tax_id: string }>(`SELECT tax_id FROM legal_entities WHERE id = $1`, [entityId]);
  if (r.rows.length === 0) throw new NotFoundError('Entity', entityId);
  return r.rows[0].tax_id;
}

/** The reason a CFDI where the entity is neither party is refused, before anything is written. */
export function foreignCfdiReason(entityRfc: string, issuerRfc: string, receiverRfc: string): string {
  return (
    `CFDI issued by ${issuerRfc} to ${receiverRfc}, and this entity is ${entityRfc}: it is not a party ` +
    'to the operation, so it can be neither its sale nor its expense. Check that it was loaded into the right entity.'
  );
}

/**
 * MNE-001-777: the plan of `planDeAsiento` with the tenant it read with the entity, so the
 * trail that `guardarClasificacion` writes from it does not ask the entity again.
 */
type PlanWithTenant = PlanDeAsiento & { tenantId: string };

export class DuplicateError extends Error {
  constructor(message: string, public existingId: string) {
    super(message);
    this.name = 'DuplicateError';
  }
}

/**
 * El código del rechazo por proveedor no autorizado.
 *
 * Va aparte del mensaje porque `processToAccounting` lo MIRA: un pre-registro
 * rechazado por esto no es un documento roto, es un documento que espera a una
 * persona, y tiene que quedar en 'draft'/'needs_review' como el que pide una
 * decisión contable. Si cayera en 'error'/'invalid', un lote lanzado sin la
 * autorización dejaría la bandeja entera marcada como defectuosa cuando lo
 * único que falta es que alguien diga que sí.
 */
export const PROVEEDOR_NUEVO_SIN_AUTORIZAR = 'PROVEEDOR_NUEVO_SIN_AUTORIZAR';

/**
 * Se intentó dar de alta al emisor de un CFDI sin que el llamador lo autorizara.
 *
 * Es un `ValidationError` (422 → salida 3 en el CLI) con código propio, para
 * que el manejador pueda distinguirlo de «este documento está mal».
 */
/**
 * #1511 · A vendor on file whose name resembles the issuer's but whose RFC is
 * another (or missing): `matchVendor` offers it in `suggested_vendor_data`,
 * never books to it.
 */
export interface SimilarVendor {
  vendor_id: string;
  vendor_number: string;
  company_name: string;
  tax_id: string | null;
  name_similarity: number;
}

export class ProveedorNuevoSinAutorizar extends ValidationError {
  constructor(nombre: string, rfc: string, similar?: SimilarVendor) {
    super(
      similar
        ? {
            key: 'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR.similar_vendor',
            params: {
              name: nombre, rfc, number: similar.vendor_number, similar: similar.company_name,
              similarRfc: similar.tax_id ?? 'none',
            },
          }
        : { key: 'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR', params: { name: nombre, rfc } },
      'vendor_id',
      { suggested_vendor: { company_name: nombre, tax_id: rfc }, ...(similar ? { similar_vendor: similar } : {}) }
    );
    this.name = 'ProveedorNuevoSinAutorizar';
    this.code = PROVEEDOR_NUEVO_SIN_AUTORIZAR;
  }
}

/**
 * The refusals MNE-001-728 moved to a key whose text was stored, or passed on as
 * a string, in Spanish: `pre_registrations.error_message`, the batch's
 * `error_log`, the REP retry and the agent's ingest detail.
 */
const KEYS_STORED_IN_SPANISH: ReadonlySet<string> = new Set([
  'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR',
  'error.AP_ACCOUNT_MISSING',
  'error.MISSING_ROLE_ACCOUNT.seed_identity',
  'error.REP_SIN_XML',
  'error.ENTITY_NOT_FOUND.pre_registration',
  'error.REP_SIN_PAGOS',
  'error.CFDI_REQUIERE_DECISION.not_a_party',
  'error.CFDI_REQUIERE_DECISION.missing_accounts',
  'error.CFDI_REQUIERE_DECISION.unbalanced',
]);

/**
 * The text of a refusal that a service stores or passes on as a string: what
 * that string said before the refusal took a key. A service cannot know who
 * will read the row (E4.2 `report-labels-come-from-the-catalog`), so it keeps
 * the language of the record. The keys above render in Spanish, as they were
 * stored. Prose, and the keys of other folders, which were already stored in
 * English, keep their `message`. Storing key and parameters and rendering them
 * on read is I16's (docs/language.md §3.6).
 */
export function reasonText(err: unknown): string {
  if (err instanceof AppError && err.messageKey && KEYS_STORED_IN_SPANISH.has(err.messageKey.key)) {
    return err.localized('es');
  }
  return (err as Error).message;
}

/**
 * Lo que el LLAMADOR autoriza, que no es lo mismo que lo que el documento pide.
 *
 * Viaja con la orden de contabilizar, nunca con la fila: dos llamadas sobre el
 * mismo pre-registro pueden legítimamente decidir distinto según quién las
 * haga. Por omisión todo es `false` — el que no dice nada no crea contrapartes.
 */
export interface OpcionesDeProceso {
  /**
   * Autoriza dar de alta al emisor del CFDI cuando no está en el catálogo.
   *
   * Sólo lo pone un camino INTERACTIVO donde una persona escribió la
   * autorización (`bill inbox run --allow-new-vendor`, o `allow_new_vendor`
   * en el cuerpo de la petición REST). Ningún camino automático —reglas del
   * despacho, lote programado, agente, webhook— lo pone jamás.
   */
  permitirProveedorNuevo?: boolean;
}

export interface LineWithSuggestion {
  line_number: number;
  clave_prod_serv: string;
  clave_unidad: string;
  descripcion: string;
  cantidad: number;
  valor_unitario: number;
  importe: number;
  descuento?: number;
  impuestos?: CFDIConcepto['impuestos'];
  suggested_account_id: string | null;
  suggested_account_confidence: number;
  suggestion_reason: string;
  account_id?: string;
  cost_center_id?: string;
  /**
   * MNE-001-522 (#670, decision 4): the expense account the line held before
   * migration 334 re-typed its row from 'bill' to 'invoice' and uncoded it. A
   * reference the review prints; no door reads it as coding.
   */
  previous_account_id?: string;
}

/** What the hand door of an issued CFDI wrote, or would write under `dryRun`. */
export interface IssuedCfdiPosting {
  dryRun: boolean;
  tenantId: string;
  preRegistrationId: string;
  /** The customer invoice the CFDI became; for an issued credit note, the invoice it names. */
  invoice: { id: string; number: string; status: string; amountDue: string };
  /** MNE-001-897: an issued type E becomes this customer credit note, issued and not applied. */
  creditNote?: { id: string; number: string; status: string; total: string };
  entry: { id: string; number: string };
  /** The entry's lines, read back inside the transaction: under `dryRun`, the rows that were rolled back. */
  lines: Array<{ accountCode: string; accountName: string; debit: string | null; credit: string | null; description: string }>;
  /** The account each line held before migration 334 uncoded it: shown beside the entry, never posted. */
  references: Array<{ line: number; accountCode: string; accountName: string }>;
  /** The classifier's warnings: this door stores none, so the caller prints them. */
  warnings: string[];
}

/** The entry's lines as the hand door returns them, read back inside its transaction. */
async function entryLinesOf(client: pg.PoolClient, entryId: string, entityId: string): Promise<IssuedCfdiPosting['lines']> {
  const { rows } = await client.query<IssuedCfdiPosting['lines'][number]>(
    `SELECT a.code AS "accountCode", a.name AS "accountName", l.debit_amount::text AS debit,
            l.credit_amount::text AS credit, l.description
       FROM journal_entry_lines l
       JOIN journal_entries je ON je.id = l.journal_entry_id AND je.entity_id = $2
       JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
    [entryId, entityId]
  );
  return rows;
}

/** Internal sentinel: unwinds the transaction after computing a dry run. */
class IssuedCfdiDryRun extends Error {
  constructor(readonly result: IssuedCfdiPosting) {
    super('dry-run');
  }
}

const unsupportedType = (type: unknown): AccountingError =>
  new AccountingError('UNSUPPORTED_TYPE', `Unsupported document type: ${String(type)}`);

export class PreRegistrationService {
  private parser = new CFDIParser();
  private satValidator = new SATValidationService();
  private rulesEngine = new RulesEngine();

  /**
   * Main entry point: process uploaded XML
   */
  async processXMLUpload(
    entityId: string,
    xmlContent: string,
    source: 'manual_upload' | 'email' | 'api' | 'sftp' | 'sat_download',
    uploadedBy: string
  ): Promise<{
    xmlDocument: Record<string, unknown>;
    preRegistration: Record<string, unknown>;
    autoProcessed: boolean;
    bill?: Record<string, unknown>;
    journalEntry?: Record<string, unknown>;
    direction: CfdiDirection;
  }> {
    const parsed = this.parser.parseIncoming(xmlContent);
    const validation = this.parser.validate(parsed);
    if (!validation.valid) {
      throw new ValidationError(`Invalid CFDI: ${validation.errors.join('; ')}`);
    }

    // ING-3 (#320): the direction is decided before anything is written. A
    // CFDI the entity is not a party to is refused here; one it issued never
    // reaches the vendor match, the tenant rules or the AI expense draft.
    const entityRfc = await entityRfcOf(entityId);
    const direction = cfdiDirection(entityRfc, parsed.emisor.rfc, parsed.receptor.rfc);
    if (direction === 'foreign') {
      throw new ValidationError(foreignCfdiReason(entityRfc, parsed.emisor.rfc, parsed.receptor.rfc));
    }

    const hash = this.parser.calculateHash(xmlContent);
    const cfdiUuid = parsed.timbreFiscalDigital!.uuid;

    // F02 · EL ESPEJO: el dedupe es POR ENTIDAD (046), no global. Las dos
    // partes de una operación pueden ser clientes del despacho, y el MISMO
    // XML entra dos veces — el emisor como 'emitido', el receptor como
    // 'recibido'. Lo que sigue prohibido es la misma entidad dos veces.
    // The UUID is compared in any letter case: a row stored before its case was
    // settled is the same document (migration 420 holds the table to it too).
    const existing = await query<{ id: string }>(
      `SELECT id FROM xml_documents
        WHERE entity_id = $1 AND (lower(cfdi_uuid) = lower($2) OR xml_hash = $3) LIMIT 1`,
      [entityId, cfdiUuid, hash]
    );
    if (existing.rows.length > 0) {
      throw new DuplicateError(`CFDI already exists: ${existing.rows[0].id}`, existing.rows[0].id);
    }

    const taxBreakdown = this.parser.calculateTaxBreakdown(parsed);
    const documentType = this.parser.mapTipoComprobante(parsed.tipoDeComprobante);

    // Save XML document
    const xmlDocId = uuidv4();
    await query(
      `INSERT INTO xml_documents (
        id, entity_id, document_type,
        cfdi_uuid, cfdi_version, cfdi_serie, cfdi_folio, cfdi_fecha, cfdi_fecha_timbrado,
        emisor_rfc, emisor_nombre, emisor_regimen_fiscal,
        receptor_rfc, receptor_nombre, receptor_uso_cfdi,
        receptor_regimen_fiscal, receptor_domicilio_fiscal,
        subtotal, descuento, total, moneda, tipo_cambio,
        total_impuestos_trasladados, total_impuestos_retenidos,
        total_iva_16, total_iva_8, total_iva_0, total_isr_retenido, total_iva_retenido,
        forma_pago, metodo_pago,
        xml_content, xml_hash,
        import_source, imported_by, processing_status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,'pending')`,
      [
        xmlDocId, entityId, documentType,
        cfdiUuid, parsed.version, parsed.serie || null, parsed.folio || null,
        parsed.fecha, parsed.timbreFiscalDigital!.fechaTimbrado,
        parsed.emisor.rfc, parsed.emisor.nombre, parsed.emisor.regimenFiscal,
        parsed.receptor.rfc, parsed.receptor.nombre, parsed.receptor.usoCFDI,
        parsed.receptor.regimenFiscalReceptor || null, parsed.receptor.domicilioFiscalReceptor || null,
        parsed.subTotal, parsed.descuento || 0, parsed.total,
        parsed.moneda, parsed.tipoCambio || 1,
        parsed.impuestos.totalImpuestosTrasladados || 0,
        parsed.impuestos.totalImpuestosRetenidos || 0,
        taxBreakdown.iva_16, taxBreakdown.iva_8, taxBreakdown.iva_0,
        taxBreakdown.isr_retenido, taxBreakdown.iva_retenido,
        parsed.formaPago || null, parsed.metodoPago || null,
        xmlContent, hash,
        source, uploadedBy,
      ]
    );

    // Save XML lines (conceptos)
    for (let i = 0; i < parsed.conceptos.length; i++) {
      const c = parsed.conceptos[i];
      await query(
        `INSERT INTO xml_document_lines (
          id, xml_document_id, line_number,
          clave_prod_serv, clave_unidad, unidad, no_identificacion, descripcion,
          cantidad, valor_unitario, importe, descuento,
          impuestos, objeto_imp
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          uuidv4(), xmlDocId, i + 1,
          c.claveProdServ, c.claveUnidad, c.unidad || null, c.noIdentificacion || null,
          c.descripcion, c.cantidad, c.valorUnitario, c.importe, c.descuento || 0,
          c.impuestos ? JSON.stringify(c.impuestos) : null, c.objetoImp || null,
        ]
      );
    }

    // Fetch saved doc
    const xmlDocResult = await query('SELECT * FROM xml_documents WHERE id = $1', [xmlDocId]);
    const xmlDocument = xmlDocResult.rows[0];

    // Async SAT validation (non-blocking)
    this.satValidator.validateAndUpdate(xmlDocId).catch((err) =>
      console.error('SAT validation error:', safeErrorLog(err))
    );

    // Create pre-registration
    const preRegistration = await this.createPreRegistration(entityId, xmlDocument, parsed, uploadedBy, direction);

    return this.applyRulesAndProcess(entityId, xmlDocument, preRegistration, direction, uploadedBy);
  }

  /**
   * ING-2 (#319): reprocess a CFDI already in the mirror whose processing
   * failed (model down, no key, a rule or posting error). Re-ingesting it used
   * to answer «duplicate» and leave the pre-registration stranded.
   *
   * Only a pre-registration that nothing has consumed is taken: no bill, no
   * entry, and no draft bound to it waiting for a human or already approved
   * (a second AI turn would draft the same expense twice). The claim is a
   * guarded UPDATE, so two concurrent retries cannot both take it. Returns
   * null, and writes nothing, when the CFDI is not reprocessable.
   */
  async reprocessXmlDocument(
    entityId: string,
    xmlDocumentId: string,
    userId: string
  ): Promise<{
    xmlDocument: Record<string, unknown>;
    preRegistration: Record<string, unknown>;
    autoProcessed: boolean;
    direction: CfdiDirection;
  } | null> {
    const doc = await query<Record<string, unknown>>(
      'SELECT * FROM xml_documents WHERE id = $1 AND entity_id = $2',
      [xmlDocumentId, entityId]
    );
    if (doc.rows.length === 0) return null;
    const xmlDocument = doc.rows[0];

    const claimed = await query<Record<string, unknown>>(
      `UPDATE pre_registrations pr
          SET status = 'draft', error_message = NULL, error_details = NULL, updated_at = NOW()
        WHERE pr.xml_document_id = $1 AND pr.entity_id = $2
          AND pr.status IN ('draft', 'ready', 'error')
          AND pr.bill_id IS NULL AND pr.journal_entry_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM ai_drafts d
             WHERE d.pre_registration_id = pr.id AND d.entity_id = pr.entity_id
               AND d.status IN ('pending_review', 'approved'))
        RETURNING pr.*`,
      [xmlDocumentId, entityId]
    );
    if (claimed.rowCount !== 1) return null;

    const direction = cfdiDirection(
      await entityRfcOf(entityId),
      String(xmlDocument.emisor_rfc),
      String(xmlDocument.receptor_rfc)
    );
    return this.applyRulesAndProcess(entityId, xmlDocument, claimed.rows[0], direction, userId);
  }

  /** The deterministic layer after registration: tenant rules, then auto-processing. */
  private async applyRulesAndProcess(
    entityId: string,
    xmlDocument: Record<string, unknown>,
    preRegistration: Record<string, unknown>,
    direction: CfdiDirection,
    uploadedBy: string
  ): Promise<{
    xmlDocument: Record<string, unknown>;
    preRegistration: Record<string, unknown>;
    autoProcessed: boolean;
    bill?: Record<string, unknown>;
    journalEntry?: Record<string, unknown>;
    direction: CfdiDirection;
  }> {
    // An issued REP still goes on: procesarREP reads the direction and books
    // the collection. Any other issued CFDI waits for its AR path (#320, S3);
    // the tenant rules are written for expenses and never see it.
    if (direction === 'issued' && preRegistration.document_type !== 'payment') {
      return { xmlDocument, preRegistration, autoProcessed: false, direction };
    }

    // Apply rules
    const rules = await this.getRulesForEntity(entityId);
    const ruleResults = await this.rulesEngine.evaluate(preRegistration, xmlDocument, rules);
    const updated = await this.applyRuleActions(preRegistration, ruleResults.aggregatedActions, ruleResults.results);

    // Auto-process if applicable
    let autoProcessed = false;
    let bill: Record<string, unknown> | undefined;
    let journalEntry: Record<string, unknown> | undefined;

    if (
      updated.processing_mode === 'auto' &&
      // A credit note posts by itself only under a rule of THIS evaluation
      // that sets auto and requires `document_type equals credit_note`
      // (#692): a catch-all rule never reaches it, and the column is not
      // evidence, since an `auto` of an earlier run survives a deleted rule.
      // Any other note stays ready for a person.
      (updated.document_type !== 'credit_note' ||
        autoRuleRequiring(rules, ruleResults.results, ruleResults.aggregatedActions, 'credit_note') !== null) &&
      updated.validation_status === 'valid' &&
      !updated.requires_approval &&
      updated.status === 'ready'
    ) {
      try {
        // NUNCA crea proveedores. Esta rama no la decide una persona: la
        // decide el motor de reglas del inquilino, que un renglón antes pudo
        // haber puesto processing_mode='auto' él mismo (applyRuleActions).
        // Una regla que se autoconcede el modo automático no puede además
        // fabricar contrapartes desde el XML. El CFDI cuyo emisor no está en
        // el catálogo queda en la bandeja, que es donde una persona lo ve.
        const result = await this.processToAccounting(updated, uploadedBy, {
          permitirProveedorNuevo: false,
        });
        autoProcessed = true;
        bill = result.bill;
        journalEntry = result.journalEntry ?? undefined;
      } catch (err) {
        console.error('Auto-processing failed:', safeErrorLog(err));
      }
    }

    return { xmlDocument, preRegistration: updated, autoProcessed, bill, journalEntry, direction };
  }

  private async createPreRegistration(
    entityId: string,
    xmlDocument: Record<string, unknown>,
    parsed: CFDIParsed,
    userId: string,
    direction: CfdiDirection
  ): Promise<Record<string, unknown>> {
    // The issuer of an issued CFDI is the entity itself: matching it as a
    // vendor is what put the entity's own sale in the inbox as «new vendor».
    const vendorMatch =
      direction === 'issued'
        ? { vendor: null, confidence: 0, method: 'issued_by_entity', isNew: false, suggestedData: null }
        : await this.matchVendor(entityId, parsed.emisor);
    const lines = await this.buildLinesWithSuggestions(entityId, parsed.conceptos, vendorMatch.vendor);
    const dueDate = this.calculateDueDate(parsed.fecha, vendorMatch.vendor?.payment_terms as string);

    const preRegId = uuidv4();
    await query(
      `INSERT INTO pre_registrations (
        id, entity_id, xml_document_id, source_type, document_type,
        vendor_id, vendor_match_confidence, vendor_match_method, is_new_vendor, suggested_vendor_data,
        external_reference, document_date, due_date,
        currency_code, exchange_rate,
        subtotal, tax_amount, total_amount, tax_breakdown,
        lines, processing_mode, validation_status, status, created_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        preRegId, entityId, xmlDocument.id, 'xml_cfdi',
        // Un CFDI tipo P es un RECIBO DE PAGO, no una nota de crédito. Caía en
        // 'credit_note' por descarte y moría en processToAccounting con
        // UNSUPPORTED_TYPE: el pre-registro quedaba en 'error' y el
        // comprobante que sostiene el acreditamiento del IVA no llegaba a
        // ninguna parte. El vocabulario de la columna ya admitía 'payment'.
        tipoDocumentoDe(parsed.tipoDeComprobante, direction),
        vendorMatch.vendor?.id || null,
        vendorMatch.confidence, vendorMatch.method,
        vendorMatch.isNew, vendorMatch.suggestedData ? JSON.stringify(vendorMatch.suggestedData) : null,
        `${parsed.serie || ''}${parsed.folio || ''}`, parsed.fecha, dueDate,
        parsed.moneda, parsed.tipoCambio || 1,
        parsed.subTotal, parsed.impuestos.totalImpuestosTrasladados || 0, parsed.total,
        JSON.stringify(parsed.impuestos),
        JSON.stringify(lines),
        'manual', 'pending', 'draft', userId,
      ]
    );

    const result = await query('SELECT * FROM pre_registrations WHERE id = $1', [preRegId]);
    return result.rows[0];
  }

  private async matchVendor(
    entityId: string,
    emisor: CFDIParsed['emisor']
  ): Promise<{
    vendor: Record<string, unknown> | null;
    confidence: number;
    method: string;
    isNew: boolean;
    suggestedData: Record<string, unknown> | null;
  }> {
    // Decision review of 15 Dec 2026 (#1511): the issuer's RFC is a requisite
    // of the CFDI (CFF art. 29-A fr. I) and the DIOT declares each purchase
    // under its vendor's `tax_id` (LIVA art. 32 fr. VIII), so the RFC is what
    // identifies the vendor. A similar name never does: it booked the bill to
    // another taxpayer. The two SAT generic RFCs identify nobody, and several
    // vendors legitimately carry them: only there may the name decide, among
    // the vendors that carry that same generic RFC.
    const rfc = String(emisor.rfc ?? '').trim().toUpperCase();
    const generic = rfc === RFC_GENERICO_NACIONAL || rfc === RFC_GENERICO_EXTRANJERO;

    if (!generic) {
      const exactMatch = await query<Record<string, unknown>>(
        `SELECT * FROM vendors WHERE entity_id = $1 AND upper(trim(tax_id)) = $2 AND is_active = true LIMIT 1`,
        [entityId, rfc]
      );
      if (exactMatch.rows.length > 0) {
        return { vendor: exactMatch.rows[0], confidence: 1.0, method: 'exact_rfc', isNew: false, suggestedData: null };
      }
    }

    // Name similarity (pg_trgm). Under a generic RFC only the vendors that
    // carry it compete: one with its own RFC is another taxpayer.
    const fuzzyMatch = await query<Record<string, unknown>>(
      `SELECT *, similarity(company_name, $2) as name_similarity
       FROM vendors WHERE entity_id = $1 AND is_active = true
         AND similarity(company_name, $2) > 0.5
         AND ($3::text IS NULL OR upper(trim(tax_id)) = $3)
       ORDER BY name_similarity DESC LIMIT 1`,
      [entityId, emisor.nombre, generic ? rfc : null]
    );
    const byName = fuzzyMatch.rows[0];
    if (byName && generic && Number(byName.name_similarity) > 0.7) {
      return {
        vendor: byName,
        confidence: Number(byName.name_similarity),
        method: 'fuzzy_name',
        isNew: false,
        suggestedData: null,
      };
    }

    return {
      vendor: null,
      confidence: 0,
      method: 'no_match',
      isNew: true,
      suggestedData: {
        company_name: emisor.nombre,
        tax_id: emisor.rfc,
        tax_id_type: 'rfc',
        regimen_fiscal: emisor.regimenFiscal,
        // A vendor whose name resembles the issuer's but whose RFC is another
        // (or missing) is offered to the person, never booked to.
        ...(byName
          ? {
              similar_vendor: {
                vendor_id: byName.id,
                vendor_number: byName.vendor_number,
                company_name: byName.company_name,
                tax_id: byName.tax_id ?? null,
                name_similarity: Number(byName.name_similarity),
              },
            }
          : {}),
      },
    };
  }

  private async buildLinesWithSuggestions(
    entityId: string,
    conceptos: CFDIConcepto[],
    vendor: Record<string, unknown> | null
  ): Promise<LineWithSuggestion[]> {
    const lines: LineWithSuggestion[] = [];

    for (let i = 0; i < conceptos.length; i++) {
      const c = conceptos[i];
      const suggestion = await this.suggestAccount(entityId, c.claveProdServ, c.descripcion, vendor);

      lines.push({
        line_number: i + 1,
        clave_prod_serv: c.claveProdServ,
        clave_unidad: c.claveUnidad,
        descripcion: c.descripcion,
        cantidad: c.cantidad,
        valor_unitario: c.valorUnitario,
        importe: c.importe,
        descuento: c.descuento,
        impuestos: c.impuestos,
        suggested_account_id: suggestion.accountId,
        suggested_account_confidence: suggestion.confidence,
        suggestion_reason: suggestion.reason,
      });
    }

    return lines;
  }

  private async suggestAccount(
    entityId: string,
    claveProdServ: string,
    descripcion: string,
    vendor: Record<string, unknown> | null
  ): Promise<{ accountId: string | null; confidence: number; reason: string }> {
    // MNE-001-487 (#684): every step filters by ELIGIBLE_EXPENSE_ACCOUNT_SQL
    // before it ranks, so a control account is never the answer and a refused
    // candidate lets the next step speak.

    // 1. Vendor default
    const vendorDefault = vendor?.default_expense_account_id as string | undefined;
    if (vendorDefault && (await eligibleExpenseAccounts({ query }, entityId, [vendorDefault])).has(vendorDefault)) {
      return { accountId: vendorDefault, confidence: 0.8, reason: 'vendor_default' };
    }

    // 2. SAT code mapping
    const satMapping = await query<{ account_id: string; confidence: string }>(
      `SELECT m.account_id, m.confidence FROM sat_code_mappings m
         JOIN accounts a ON a.id = m.account_id
       WHERE m.entity_id = $1 AND m.is_active = true
         AND (m.sat_code = $2 OR $2 LIKE m.sat_code_prefix || '%')
         AND ${ELIGIBLE_EXPENSE_ACCOUNT_SQL}
       ORDER BY LENGTH(COALESCE(m.sat_code_prefix, m.sat_code)) DESC, m.confidence DESC, a.code LIMIT 1`,
      [entityId, claveProdServ]
    );
    if (satMapping.rows.length > 0) {
      return {
        accountId: satMapping.rows[0].account_id,
        confidence: Number(satMapping.rows[0].confidence),
        reason: 'sat_code_mapping',
      };
    }

    // 3. Historical pattern (same vendor or similar description). An issuer
    // with no vendor has no history: it used to inherit every vendor's.
    // MNE-001-1191: a line on the non-deductible account is there for how that one CFDI was paid or
    // answered, which says nothing of the next one.
    if (!vendor?.id) return { accountId: null, confidence: 0, reason: 'no_match' };
    const historical = await query<{ account_id: string; frequency: string }>(
      `SELECT bl.account_id, COUNT(*) as frequency
       FROM bill_lines bl
       JOIN bills b ON b.id = bl.bill_id
       JOIN accounts a ON a.id = bl.account_id
       WHERE b.entity_id = $1
         AND (b.vendor_id = $2::uuid OR similarity(bl.description, $3) > 0.7)
         AND ${ELIGIBLE_EXPENSE_ACCOUNT_SQL}
         AND NOT EXISTS (SELECT 1 FROM account_roles nd
                          WHERE nd.entity_id = $1 AND nd.account_id = a.id AND nd.role = 'gasto_no_deducible')
       GROUP BY bl.account_id, a.code ORDER BY frequency DESC, a.code LIMIT 1`,
      [entityId, vendor.id, descripcion]
    );
    if (historical.rows.length > 0) {
      const freq = Number(historical.rows[0].frequency);
      return {
        accountId: historical.rows[0].account_id,
        confidence: Math.min(0.9, 0.5 + freq * 0.1),
        reason: 'historical_pattern',
      };
    }

    return { accountId: null, confidence: 0, reason: 'no_match' };
  }

  private calculateDueDate(documentDate: Date, paymentTerms?: string): Date {
    const due = new Date(documentDate);
    let days = 30; // default Net 30
    if (paymentTerms) {
      const match = paymentTerms.match(/\d+/);
      if (match) days = parseInt(match[0], 10);
    }
    due.setDate(due.getDate() + days);
    return due;
  }

  private async getRulesForEntity(entityId: string): Promise<Rule[]> {
    const result = await query<Record<string, unknown>>(
      `SELECT * FROM processing_rules WHERE entity_id = $1 AND is_active = true ORDER BY priority ASC`,
      [entityId]
    );

    return result.rows.map((r) => ({
      id: r.id as string,
      name: r.rule_name as string,
      priority: r.priority as number,
      conditions: r.conditions as Rule['conditions'],
      actions: r.actions as Rule['actions'],
      isActive: r.is_active as boolean,
    }));
  }

  private async applyRuleActions(
    preReg: Record<string, unknown>,
    actions: RuleActions,
    results: RuleEvaluationResult[]
  ): Promise<Record<string, unknown>> {
    const matchedResults = results.filter((r) => r.matched);

    let newStatus = preReg.status as string;
    let newValidationStatus = 'valid';
    let validationErrors: unknown = null;

    if (actions.reject) {
      newStatus = 'rejected';
      newValidationStatus = 'invalid';
      validationErrors = [{ code: 'RULE_REJECTION', message: actions.reject_reason || 'Rejected by rule' }];
    } else {
      newStatus = 'ready';
    }

    const newLines = actions.set_account
      ? (preReg.lines as LineWithSuggestion[]).map((l) => ({
          ...l,
          account_id: actions.set_account || l.suggested_account_id || undefined,
        }))
      : preReg.lines;

    // A reprocessed document may be approved already. A rule that asks for
    // approval, or that codes it anew, leaves it to be approved again.
    const recoded = 'lines IS DISTINCT FROM $12::jsonb OR default_account_id IS DISTINCT FROM COALESCE($2, default_account_id)';
    const withdrawn = `approval_status = 'approved' AND ($5 = true OR ${recoded})`;

    await query(
      `UPDATE pre_registrations SET
        default_account_id = COALESCE($2, default_account_id),
        account_mapping_method = COALESCE($3, account_mapping_method),
        processing_mode = COALESCE($4, processing_mode),
        requires_approval = COALESCE($5, requires_approval),
        approval_status = CASE WHEN $5 = true OR (${withdrawn}) THEN 'pending' ELSE approval_status END,
        approved_by = CASE WHEN ${withdrawn} THEN NULL ELSE approved_by END,
        approved_at = CASE WHEN ${withdrawn} THEN NULL ELSE approved_at END,
        batch_priority = COALESCE($6, batch_priority),
        tags = COALESCE($7::jsonb, tags),
        status = $8,
        validation_status = $9,
        validation_errors = $10::jsonb,
        rules_applied = $11::jsonb,
        lines = $12::jsonb,
        updated_at = NOW()
       WHERE id = $1`,
      [
        preReg.id,
        actions.set_account || null,
        actions.set_account ? 'rule' : null,
        actions.set_processing_mode || null,
        actions.require_approval || null,
        actions.set_priority || null,
        actions.add_tags ? JSON.stringify(actions.add_tags) : null,
        newStatus,
        newValidationStatus,
        validationErrors ? JSON.stringify(validationErrors) : null,
        JSON.stringify(matchedResults),
        JSON.stringify(newLines),
      ]
    );

    // ING-2 (#319): the trace of which rule decided lives on the
    // pre-registration (`rules_applied`); the rule itself counts how often it
    // fired, which is what `bill rule list` shows the firm. NOTE: no rowCount
    // check on purpose: a rule deleted meanwhile leaves nothing to count, and
    // the trace on the pre-registration already stands.
    if (matchedResults.length > 0) {
      await query(
        `UPDATE processing_rules SET times_matched = COALESCE(times_matched, 0) + 1, last_matched_at = NOW()
          WHERE entity_id = $1 AND id = ANY($2::uuid[])`,
        [preReg.entity_id, matchedResults.map((r) => r.ruleId)]
      );
    }

    const result = await query('SELECT * FROM pre_registrations WHERE id = $1', [preReg.id]);
    return result.rows[0];
  }

  /**
   * Process pre-registration to accounting (creates bill + journal entry)
   */
  async processToAccounting(
    preReg: Record<string, unknown>,
    userId: string,
    opciones: OpcionesDeProceso = {}
  ): Promise<{
    bill?: Record<string, unknown>;
    journalEntry?: Record<string, unknown> | null;
    paymentId?: string;
  }> {
    // One guarded claim (posting-claim.ts): a row of its entity, open and, when it asks for approval,
    // approved. The CFDI of a voided bill keeps that bill on `bill_id`, and only `reprocessVoidedBill`
    // takes it, with a person's reason (MNE-001-1011).
    if (!POSTED_TYPES.includes(preReg.document_type)) throw unsupportedType(preReg.document_type);
    return this.postClaimed(await claimForPosting(preReg), userId, opciones);
  }

  /**
   * MNE-001-1011 · A person processes again the CFDI of a bill voided by
   * mistake, from the inbox, by the pre-registration's id and with a reason.
   * One guarded claim (`claimVoidedBillCfdi`) takes it once, and refuses a
   * CFDI the SAT reports cancelled or one a live bill already carries; then
   * the same posting as any received CFDI, and an audit row that names the
   * void bill, the new one and the reason. A failed posting puts the row back
   * where it was, so the next try asks for a reason again.
   */
  async reprocessVoidedBill(
    preReg: Record<string, unknown>,
    userId: string,
    reason: string,
    options: OpcionesDeProceso = {}
  ): Promise<{ bill?: Record<string, unknown>; journalEntry?: Record<string, unknown> | null; paymentId?: string }> {
    const entityId = String(preReg.entity_id);
    const claim = await claimVoidedBillCfdi(entityId, String(preReg.id), reason);
    let result: Awaited<ReturnType<PreRegistrationService['postClaimed']>>;
    try {
      result = await this.postClaimed({ row: claim.preRegistration, token: claim.token }, userId, options);
    } catch (err) {
      await releaseVoidedBillCfdi(entityId, claim);
      throw err;
    }
    const bill = result.bill as { id: string; bill_number: string };
    await withTransaction(async (client) => recordVoidedBillCfdiPosted(client, {
      tenantId: await tenantDe(client, entityId), entityId, userId, reason: reason.trim(), claim,
      bill: bill.bill_number, billId: bill.id,
    }));
    return result;
  }

  /** The posting of a pre-registration its caller already claimed (`processing`). */
  private async postClaimed(
    claim: PostingClaim,
    userId: string,
    options: OpcionesDeProceso
  ): Promise<{
    bill?: Record<string, unknown>;
    journalEntry?: Record<string, unknown> | null;
    paymentId?: string;
  }> {
    const preReg = claim.row;
    try {
      // Un REP no genera póliza propia: o casa con un pago ya registrado —cuyo
      // asiento ya existe— o crea el pago, y entonces la póliza es la de ese
      // pago. Por eso el asiento es opcional aquí.
      let result: {
        bill?: Record<string, unknown>;
        journalEntry?: Record<string, unknown> | null;
        paymentId?: string;
      };

      switch (preReg.document_type) {
        case 'bill':
          // It closes the row inside its own transaction.
          return await this.createBillFromPreReg(claim, userId, options);
        case 'payment':
          result = await this.procesarREP(preReg, userId);
          break;
        // A vendor's credit note lowers the bill it names (MNE-001-555). It creates no bill, so
        // `bill_id` stays null: the related bill keeps its one pre-registration.
        case 'credit_note':
          result = { journalEntry: (await postReceivedCreditNote(preReg as never, userId)) as unknown as Record<string, unknown> };
          break;
        default:
          throw unsupportedType(preReg.document_type);
      }

      await withTransaction((client) => closePosting(client, claim, userId, { paymentId: result.paymentId, entryId: result.journalEntry?.id as string | undefined }));
      return result;
    } catch (error) {
      // Un CFDI que necesita una decisión no es un error del sistema: es un
      // documento que espera a una persona. Se distingue para que no se
      // pierda entre fallos reales y para que la razón quede legible.
      // Un proveedor sin autorizar cae en el mismo cajón por la misma razón:
      // el documento está bien, lo que falta es el sí de una persona.
      const codigo = (error as { code?: string }).code;
      const requiereDecision =
        codigo === 'CFDI_REQUIERE_DECISION' || codigo === PROVEEDOR_NUEVO_SIN_AUTORIZAR;

      // The row keeps the reason; what the program was doing goes to the log.
      if (!(error instanceof AppError)) console.error('Posting a pre-registration failed:', safeErrorLog(error));
      await failPosting(claim, reasonText(error), requiereDecision);
      throw error;
    }
  }

  /**
   * Las líneas del asiento de una factura recibida.
   *
   * Cuando hay CFDI, manda el clasificador: él decide el caso, si el IVA va
   * a acreditable o a pendiente de acreditar, y contra qué cuenta de
   * control. El desglose por renglón —reglas del inquilino y sugerencias—
   * sigue decidiendo a qué cuenta de gasto va cada concepto.
   *
   * Sin CFDI (alta manual, importación) no hay nada que clasificar y se
   * conserva el armado directo, que asume pago en una exhibición porque es
   * lo único que se puede asumir cuando no hay método de pago declarado.
   */
  private async lineasDelAsiento(
    preReg: Record<string, unknown>,
    lines: LineWithSuggestion[],
    billNumber: string,
    fx: ReceivedFx | null = null
  ): Promise<{
    lineas: Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null; description: string; expense?: true }>;
    /** F02: true cuando la política cfdi_periodo_cerrado manda la póliza al periodo abierto. */
    fechaContableHoy: boolean;
    /** MNE-001-1001: `PlanDeAsiento.movedToRoleAccount`, the document lines posted to the account of their role. */
    movedToRoleAccount: Array<{ line_number: number; account_id: string }>;
  }> {
    const plan = await this.planDeAsiento(preReg, lines, billNumber, undefined, fx);

    if (!plan) {
      return { lineas: await this.lineasSinCfdi(preReg, lines, billNumber), fechaContableHoy: false, movedToRoleAccount: [] };
    }

    // F02 · EL RASTRO DEL CLASIFICADOR (E1.2 pagado): la 015 prometió que
    // cfdi_classifications guardaría POR QUÉ un XML se registró como se
    // registró, y el clasificador calculaba todo esto en cada ingesta y lo
    // tiraba. Se escribe ANTES del veredicto de contabilizable: el rastro
    // de un CFDI bloqueado vale tanto como el de uno posteado — es el que
    // el reproceso y el auditor van a leer.
    const { ok, motivo } = planContabilizable(plan);
    // MNE-001-906: an answer the entry cannot honour yet keeps a postable CFDI held.
    // MNE-001-1435: the classifier says which answers are about the same concepts and have no entry together.
    const { answersApart } = plan.clasificacion;
    const awaited: AnswerWithoutEntry | null = answersApart !== undefined ? { why: 'combination', answers: answersApart } : ok
      ? answerWithoutEntry(plan.documentAnswers ?? {}, {
          lineRoles: new Set(plan.clasificacion.lines.map((l) => l.role)),
          openedOffRoleAccount: plan.openedOffRoleAccount ?? {},
          capitalizedNotDeductible: plan.capitalizedNotDeductible,
          answeredOnNothing: plan.clasificacion.answeredOnNothing,
        })
      : null;
    await this.guardarClasificacion(preReg, plan, awaited !== null);

    if (awaited?.why === 'combination') {
      // MNE-001-1004: the answers together have no entry; the refusal names them all.
      throw new AccountingError('CFDI_REQUIERE_DECISION', {
        key: 'error.CFDI_REQUIERE_DECISION.answers_combination_not_built',
        params: { answers: awaited.answers, panelKey: awaited.panelKey ?? 'none', id: String(preReg.id) },
      });
    }
    if (!ok) {
      // No se contabiliza a medias: el pre-registro queda marcado para
      // revisión con la razón y las decisiones que faltan (ver el catch de
      // processToAccounting).
      // MNE-001-906: held on decisions a person answers for this CFDI, the refusal says how.
      const pending = answerablePending(plan.clasificacion.decisions);
      throw new AccountingError(
        'CFDI_REQUIERE_DECISION',
        typeof motivo === 'string' && pending.length > 0
          ? {
              key: 'error.CFDI_REQUIERE_DECISION.answer_per_document',
              params: { reason: motivo, id: String(preReg.id), options: optionsText(pending) },
            }
          : motivo
      );
    }
    if (awaited) {
      const { why, decision, answer, role, account } = awaited;
      throw new AccountingError(
        'CFDI_REQUIERE_DECISION',
        why === 'not_followed'
          ? { key: 'error.CFDI_REQUIERE_DECISION.answer_not_followed', params: { decision, answer, role } }
          : {
              key: 'error.CFDI_REQUIERE_DECISION.answer_entry_not_built',
              params: { decision, answer, role, account: account ?? '', id: String(preReg.id) },
            }
      );
    }

    // Los avisos del clasificador —IVA de moneda extranjera, partidas
    // exentas, un desglose que no cuadró— se guardan con el documento. Un
    // aviso que no queda en ninguna parte no es un aviso.
    if (plan.avisos.length > 0) {
      await query(
        `UPDATE pre_registrations
            SET validation_status = 'warnings', validation_warnings = $2::jsonb
          WHERE id = $1 AND entity_id = $3 AND status = 'processing'`,
        [preReg.id, JSON.stringify(plan.avisos), preReg.entity_id]
      );
    }

    return {
      lineas: plan.lineas.map((l) => ({
        account_id: l.account_id,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        description: l.description,
        ...(l.expense ? { expense: l.expense } : {}),
      })),
      fechaContableHoy: plan.fechaContableHoy === true,
      movedToRoleAccount: plan.movedToRoleAccount ?? [],
    };
  }

  /**
   * F02: el UPSERT del rastro. Llave (entity_id, lower(cfdi_uuid)) — la de la 420.
   * El veredicto del clasificador se mapea al vocabulario de la tabla:
   * ready→ready, needs_input→pending, blocked→blocked, no_posting→skipped;
   * 'posted' lo escribe processToAccounting al completar, con el asiento.
   */
  private async guardarClasificacion(
    preReg: Record<string, unknown>,
    plan: PlanWithTenant,
    /** MNE-001-906: a postable CFDI the door still holds is `blocked`, not `ready`. */
    held = false
  ): Promise<void> {
    const c = plan.clasificacion;
    const estado =
      held ? 'blocked'
      : c.verdict === 'ready' ? 'ready'
      : c.verdict === 'needs_input' ? 'pending'
      : c.verdict === 'blocked' ? 'blocked'
      : 'skipped';
    await query(
      `INSERT INTO cfdi_classifications (
        id, tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction,
        case_id, facts, decisions, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (entity_id, lower(cfdi_uuid))
      DO UPDATE SET case_id = EXCLUDED.case_id, facts = EXCLUDED.facts,
                    -- MNE-001-906: what a person answered stays, read from the row at the write, so an
                    -- answer given while this run classified is not lost; the rest is what is pending now.
                    decisions = (
                      SELECT COALESCE(jsonb_agg(d.element ORDER BY d.answered DESC, d.position), '[]'::jsonb)
                        FROM (
                          SELECT kept.element, kept.position, true AS answered
                            FROM jsonb_array_elements(cfdi_classifications.decisions) WITH ORDINALITY AS kept(element, position)
                           WHERE kept.element ? 'answer'
                          UNION ALL
                          SELECT asked.element, asked.position, false
                            FROM jsonb_array_elements(EXCLUDED.decisions) WITH ORDINALITY AS asked(element, position)
                           WHERE NOT EXISTS (
                                   SELECT 1 FROM jsonb_array_elements(cfdi_classifications.decisions) AS was(element)
                                    WHERE was.element ? 'answer' AND was.element->>'id' = asked.element->>'id')
                        ) d),
                    status = EXCLUDED.status,
                    updated_at = NOW()`,
      [
        uuidv4(), plan.tenantId, preReg.entity_id,
        c.facts.uuid, c.facts.tipo, c.facts.direction,
        c.case?.id ?? null, JSON.stringify(c.facts), JSON.stringify(c.decisions),
        estado,
      ]
    );
  }

  /** null cuando el pre-registro no viene de un CFDI. */
  private async planDeAsiento(
    preReg: Record<string, unknown>,
    lines: LineWithSuggestion[],
    billNumber: string,
    /** Only the hand door of an issued CFDI passes it: the revenue line opens by concept. */
    revenueLines?: OpcionesPlan['revenueLines'],
    /** MNE-001-894: the rate a received CFDI in another currency is converted at; without it the classifier holds it. */
    fx: ReceivedFx | null = null,
    /** MNE-001-999 and 1027: the live bill this CFDI substitutes, or the CFDI that substitutes it, as the door found them. */
    related: ReceivedRelation = {}
  ): Promise<PlanWithTenant | null> {
    if (!preReg.xml_document_id) return null;

    // MNE-001-906: the answers a person gave for this CFDI ride on the read of its XML, from its trail.
    // #1508: so does whether its vendor supplies merchandise for resale: the pre-registration's
    // vendor when it has one, else the one active vendor whose tax id is the issuer's RFC (two
    // under one RFC, a generic one, say no).
    const doc = await query<{
      xml_content: string; sat_validation_status: string | null; decisions: unknown; moneda: string;
      supplies_merchandise: boolean;
    }>(
      `SELECT x.xml_content, x.sat_validation_status, cc.decisions, x.moneda,
              (SELECT count(*) = 1 AND bool_and(v.supplies_merchandise)
                 FROM vendors v
                WHERE v.entity_id = x.entity_id AND v.is_active = true
                  AND (v.id = $2::uuid OR ($2::uuid IS NULL AND UPPER(TRIM(v.tax_id)) = UPPER(TRIM(x.emisor_rfc))))
              ) IS TRUE AS supplies_merchandise
         FROM xml_documents x
         LEFT JOIN cfdi_classifications cc ON cc.entity_id = x.entity_id AND lower(cc.cfdi_uuid) = lower(x.cfdi_uuid)
        WHERE x.id = $1`,
      [preReg.xml_document_id, preReg.vendor_id ?? null]
    );
    if (doc.rows.length === 0 || !doc.rows[0].xml_content) return null;

    // MNE-001-742: the two columns of `keepsMexicanBooks` ride on the read this door already made, so
    // asking the entity before parking its VAT costs no statement; MNE-001-1056 asks `purchaseTaxIsCost` of them too.
    const entidad = await query<{
      tax_id: string; tenant_id: string; incorporation_country: string; accounting_standard: string; functional_currency: string;
      border_region: BorderRegionDeclaration['region'] | null; border_region_from: string | null;
    }>(
      `SELECT tax_id, tenant_id, incorporation_country, accounting_standard, functional_currency,
              border_region, to_char(border_region_from, 'YYYY-MM-DD') AS border_region_from
         FROM legal_entities WHERE id = $1`,
      [preReg.entity_id]
    );
    if (entidad.rows.length === 0) {
      throw new AccountingError('ENTITY_NOT_FOUND', `Entity ${String(preReg.entity_id)} not found`);
    }

    const periodo = await query<{ id: string }>(
      `SELECT id FROM fiscal_periods
        WHERE entity_id = $1 AND start_date <= $2 AND end_date >= $2
          AND status NOT IN ('hard_close', 'locked')
        LIMIT 1`,
      [preReg.entity_id, preReg.document_date]
    );
    const periodOpen = periodo.rows.length > 0;

    // F02 · E1.3: LOS UMBRALES SALEN DEL PANEL. La inyección existía
    // diseñada (PolicyThresholds) y el llamador de producción nunca la
    // inyectaba: el despacho contestaba y no cambiaba nada. Además, una
    // política CONTESTADA se vuelve respuesta automática de su decisión —
    // el clasificador deja de preguntar lo que el despacho ya respondió.
    const ctx = { tenantId: entidad.rows[0].tenant_id, entityId: preReg.entity_id as string };
    //
    // NOTE(#128): the prepaid floor was the fifth threshold the classifier
    // accepts and the only one never read here, so the deferral question
    // kept the 5,000 constant whatever the firm answered. The accrual
    // service reads the same policy when a schedule is created
    // (prepaid-service.ts), so the question and its answer now agree.
    const [
      capitalizationLine, polRestaurantes, polIeps, polInventarios, prepaidLine, unwithheldFees, withholdingMismatch,
    ] = await Promise.all([
      getPolicyAmount(ctx, 'umbral_capitalizacion_mxn'),
      getPolicy(ctx, 'politica_restaurantes'),
      getPolicy(ctx, 'tratamiento_ieps'),
      getPolicy(ctx, 'lleva_inventarios'),
      getPolicyAmount(ctx, 'umbral_anticipado_mxn'),
      // MNE-001-148: professional fees that declare no ISR withheld.
      getPolicy(ctx, 'fees_without_withholding'),
      // MNE-001-057: any other declared withholding that differs from the law's.
      getPolicy(ctx, 'withholding_mismatch'),
    ]);
    // MNE-001-325: the thresholds are in the entity's legal currency; a USD
    // line meets an MXN CFDI at the rate of its day, read once for both, or
    // asks without one. MNE-001-1058: they meet the CFDI in the currency it is
    // measured in: the books' when this door converts it (the classifier
    // measures its subtotal at `fx.rate`, no read here), its own otherwise. One
    // the classifier holds on its currency is not measured at all.
    const cfdiCurrency = doc.rows[0].moneda;
    const measuredIn = fx ? fx.functional : cfdiCurrency;
    const heldOnCurrency = !fx && cfdiCurrency !== 'XXX' && cfdiCurrency !== entidad.rows[0].functional_currency;
    const [capitalization, prepaid]: DocumentThreshold[] = heldOnCurrency
      ? [{ amount: capitalizationLine.amount, rate: null }, { amount: prepaidLine.amount, rate: null }]
      : await thresholdsInDocumentCurrency(ctx, [capitalizationLine, prepaidLine], {
          currency: measuredIn,
          date: toCalendarDate(preReg.document_date as Date | string),
        });
    const answeredHere = documentAnswers(doc.rows[0].decisions);
    const answers: Record<string, string> = { ...answeredHere };
    // MNE-001-1004: read only for a CFDI with two answers or more, the only one it can decide.
    const capitalizedNotDeductible =
      Object.keys(answeredHere).length > 1 ? (await getPolicy(ctx, 'capitalized_purchase_not_deductible')).value : undefined;
    if (polRestaurantes.defined) answers.consumo_restaurante = polRestaurantes.value;
    if (polIeps.defined) answers.ieps_acreditable = polIeps.value;
    if (withholdingMismatch.defined) answers.withholding_mismatch = withholdingMismatch.value;

    // cfdi_periodo_cerrado: solo el literal 'periodo_actual' registra solo;
    // 'preguntar', 'reabrir' o un valor desconocido escalan como siempre.
    let fechaContableHoy = false;
    if (!periodOpen) {
      const polPeriodo = await getPolicy(ctx, 'cfdi_periodo_cerrado');
      if (polPeriodo.value === 'periodo_actual') {
        answers.periodo_cerrado = 'periodo_actual';
        fechaContableHoy = true;
      }
    }

    const plan = await planearAsiento({
      entityId: preReg.entity_id as string,
      entityRfc: entidad.rows[0].tax_id,
      xml: doc.rows[0].xml_content,
      referencia: billNumber,
      renglones: lines.map((l) => ({
        line_number: l.line_number,
        descripcion: l.descripcion,
        importe: l.importe,
        discount: l.descuento,
        vat: sumTax(l.impuestos?.traslados, '002').toNumber(),
        ieps: sumTax(l.impuestos?.traslados, '003').toNumber(),
        account_id: l.account_id ?? null,
        suggested_account_id: l.suggested_account_id,
        cost_center_id: l.cost_center_id,
      })),
      revenueLines,
      cuentaGastoPorDefecto: (preReg.default_account_id as string) ?? null,
      // El proveedor ya quedó resuelto o creado antes de llegar aquí.
      vendorExists: true,
      merchandiseVendor: doc.rows[0].supplies_merchandise,
      periodOpen: fechaContableHoy ? true : periodOpen,
      satStatus: mapearEstadoSat(doc.rows[0].sat_validation_status),
      answers,
      cashBasisVat: keepsMexicanBooks(entidad.rows[0].incorporation_country, entidad.rows[0].accounting_standard),
      // MNE-001-1056: on an entity of the United States the VAT of a received CFDI is cost of its lines.
      purchaseTaxIsCost: purchaseTaxIsCost(entidad.rows[0]),
      functionalCurrency: entidad.rows[0].functional_currency,
      borderRegion: entidad.rows[0].border_region && entidad.rows[0].border_region_from
        ? { region: entidad.rows[0].border_region, from: entidad.rows[0].border_region_from } : null,
      ...(fx ? { foreignRate: { rate: fx.rate, basis: fx.basis } } : {}),
      ...related,
      thresholds: {
        capitalizationThreshold: capitalization.amount,
        restaurantPolicy: polRestaurantes.value,
        iepsTreatment: polIeps.value,
        inventoryPolicy: polInventarios.value,
        prepaidThreshold: prepaid.amount,
        unwithheldFees: unwithheldFees.value,
        capitalizedNotDeductible,
      },
    });
    plan.documentAnswers = answeredHere;
    plan.capitalizedNotDeductible = capitalizedNotDeductible;
    const unconverted = [
      ['umbral_capitalizacion_mxn', capitalizationLine, capitalization, 'gasto_vs_activo'],
      ['umbral_anticipado_mxn', prepaidLine, prepaid, 'gasto_vs_anticipado'],
    ] as const;
    for (const [key, line, threshold, decision] of unconverted) {
      if (!threshold.missingRate) continue;
      // Said where the person reads the question: the refusal carries the reason.
      const why =
        `${key} is ${line.amount} ${line.currency} and the entity's exchange-rate source ` +
        `has no ${line.currency}/${measuredIn} rate for this CFDI's date, so I ask instead of comparing: ` +
        'load it with `mnemosine fx rate set`.';
      plan.avisos.push(why);
      if (plan.clasificacion.decisions.some((d) => d.id === decision)) {
        plan.clasificacion.reason = `${plan.clasificacion.reason} (${why})`;
      }
    }
    if (fechaContableHoy) {
      plan.fechaContableHoy = true;
      plan.avisos.push(
        'CFDI de periodo cerrado: la póliza se registra en el periodo abierto por la política ' +
          'cfdi_periodo_cerrado=periodo_actual; la fecha fiscal del documento no cambia.'
      );
    }
    return Object.assign(plan, { tenantId: entidad.rows[0].tenant_id });
  }

  /** Armado directo para documentos sin CFDI. */
  private async lineasSinCfdi(
    preReg: Record<string, unknown>,
    lines: LineWithSuggestion[],
    billNumber: string
  ): Promise<Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null; description: string }>> {
    const entityId = preReg.entity_id as string;
    // A transaction, so the reads carry the tenant: on a bare client the
    // application's role reads no account role, and AP looked missing.
    return withTransaction(async (cliente) => {
      // Sin CFDI no hay MetodoPago declarado, pero eso no autoriza a inventar
      // un tratamiento propio: el mismo gasto no puede caer en una cuenta u
      // otra según por qué puerta entró. Antes esta función resolvía por los
      // códigos literales '2110' y '1130' y mandaba TODO el IVA a acreditable
      // sin mirar el método, contradiciendo a AR/AP y a la ingesta con CFDI.
      //
      // Ahora usa la MISMA decisión (decideMetodoPago, con su supuesto
      // conservador) y el MISMO mapa de roles (ivaRoleFor, que se lo pregunta
      // a la taxonomía CFDI). Una entidad no mexicana no se toca: su impuesto
      // no es IVA acreditable y sigue posteando donde siempre.
      const flujo = await entityUsesCashBasisIva(cliente, entityId);
      const decision = decideMetodoPago('received', {
        terms: null,
        memo: (preReg.notes as string) ?? null,
      });
      const rolIva: AccountRole = flujo
        ? ivaRoleFor('received', decision.metodo)
        : 'iva_acreditable';

      const cuentas = await cuentasPorRol(cliente, entityId, ['cxp', rolIva]);
      const cxp = cuentas.get('cxp');
      if (!cxp) {
        throw new AccountingError('AP_ACCOUNT_MISSING', { key: 'error.AP_ACCOUNT_MISSING' });
      }

      const jeLines: Array<{ account_id: string; debit_amount: string | null; credit_amount: string | null; description: string }> = [
        {
          account_id: cxp,
          debit_amount: null,
          credit_amount: new Decimal(preReg.total_amount as string).toFixed(4),
          description: `Bill ${billNumber}`,
        },
      ];

      for (const line of lines) {
        // The lines arrive resolved by createBillFromPreReg, which has refused one with no account.
        jeLines.push({
          account_id: pickLineAccount(line, preReg.default_account_id as string | null, NO_ELIGIBLE_SUGGESTION) as string,
          debit_amount: new Decimal(line.importe).toFixed(4),
          credit_amount: null,
          description: line.descripcion,
        });
      }

      const totalTax = new Decimal(preReg.tax_amount as string);
      if (totalTax.greaterThan(0)) {
        const cuentaIva = cuentas.get(rolIva);
        if (!cuentaIva) {
          // Antes se descartaba la línea en silencio con un `&& iva`, y el
          // asiento salía descuadrado lejos del origen.
          throw new AccountingError('MISSING_ROLE_ACCOUNT', {
            key: 'error.MISSING_ROLE_ACCOUNT.seed_identity',
            params: { role: rolIva },
          });
        }
        jeLines.push({
          account_id: cuentaIva,
          debit_amount: totalTax.toFixed(4),
          credit_amount: null,
          // El supuesto queda escrito en el renglón, no sólo en este archivo.
          description: `${ivaTreatmentNote('received', decision)} — Bill ${billNumber}`,
        });
      }
      return jeLines;
    });
  }

  /**
   * UN REP INGERIDO NO CONTABILIZA: LIGA.
   *
   * Todo lo demás que pasa por aquí crea una póliza. Éste no, y es
   * deliberado. Un recibo electrónico de pago documenta un movimiento de
   * banco que o bien ya se registró —y entonces su póliza existe— o bien hay
   * que registrar por la puerta de pagos, que es la que sabe aplicar el pago
   * a los documentos y, con eso, liberar el IVA aparcado.
   *
   * Postear aquí el efectivo, como especificaba el plan anterior, abona el
   * banco por segunda vez cuando el pago también se capturó a mano; y si
   * además se escriben las líneas de IVA, el impuesto se traspasa dos veces
   * sin que nada proteste, porque el tope de lo aparcado recorta el exceso en
   * silencio y la póliza acaba cuadrando. Un número equivocado que cuadra no
   * lo encuentra nadie.
   *
   * Un comprobante puede traer varios nodos `Pago`: son varios movimientos de
   * banco y se resuelven uno por uno. Si alguno queda para revisión, el
   * comprobante entero espera a una persona — se lanza la misma señal que usa
   * un CFDI que necesita una decisión, así que el pre-registro cae en
   * `needs_review` con el motivo legible en vez de en `error`.
   */
  private async procesarREP(
    preReg: Record<string, unknown>,
    userId: string
  ): Promise<{ journalEntry?: Record<string, unknown> | null; paymentId?: string }> {
    const doc = await query<{
      xml_content: string;
      cfdi_uuid: string;
      emisor_rfc: string;
      receptor_rfc: string;
      cfdi_fecha: Date;
    }>(
      `SELECT xml_content, cfdi_uuid, emisor_rfc, receptor_rfc, cfdi_fecha
         FROM xml_documents WHERE id = $1`,
      [preReg.xml_document_id]
    );
    if (doc.rows.length === 0 || !doc.rows[0].xml_content) {
      throw new AccountingError('REP_SIN_XML', { key: 'error.REP_SIN_XML' });
    }

    const entidad = await query<{ tax_id: string; functional_currency: string; tenant_id: string }>(
      `SELECT tax_id, functional_currency, tenant_id FROM legal_entities WHERE id = $1`,
      [preReg.entity_id]
    );
    if (entidad.rows.length === 0) {
      throw new AccountingError('ENTITY_NOT_FOUND', { key: 'error.ENTITY_NOT_FOUND.pre_registration' });
    }
    const { tax_id: rfc, functional_currency: moneda, tenant_id: tenantId } = entidad.rows[0];

    const pagos = extractPagosCompletos(new CFDIParser().parse(doc.rows[0].xml_content));
    if (pagos.length === 0) {
      throw new AccountingError('REP_SIN_PAGOS', { key: 'error.REP_SIN_PAGOS' });
    }

    // Emisor o receptor. Del lado emitido el REP lo expedimos nosotros y
    // documenta un cobro; del recibido lo expide el proveedor y documenta un
    // pago nuestro. Son dos subledgers distintos.
    // Emisor, receptor… o ninguno. La primera versión decidía por descarte
    // —«si no lo emitimos, lo recibimos»— y un comprobante AJENO (de otro RFC
    // a otro RFC, algo común en un buzón compartido o una descarga masiva
    // equivocada) se habría procesado como pago nuestro a un proveedor.
    if (doc.rows[0].emisor_rfc !== rfc && doc.rows[0].receptor_rfc !== rfc) {
      throw new AccountingError('CFDI_REQUIERE_DECISION', {
        key: 'error.CFDI_REQUIERE_DECISION.not_a_party',
        params: { issuer: doc.rows[0].emisor_rfc, receiver: doc.rows[0].receptor_rfc, entity: rfc },
      });
    }
    const direction = doc.rows[0].emisor_rfc === rfc ? 'emitido' : 'recibido';

    const resultados: ResultadoREP[] = [];
    for (const [indice, pago] of pagos.entries()) {
      resultados.push(
        await ligarPagoREP({
          tenantId,
          entityId: preReg.entity_id as string,
          userId,
          cfdiUuid: doc.rows[0].cfdi_uuid,
          direction,
          indice,
          pago,
          fechaCfdi: new Date(doc.rows[0].cfdi_fecha),
          monedaFuncional: moneda,
        })
      );
    }

    // MNE-001-503 (#698): the warnings of every posted node, saved before the
    // review throw below: a posted node answers `ya_ligado` on the next run and
    // never warns again, and the catch of processToAccounting leaves them as
    // they are. A held node's warnings describe a payment not made; it gives
    // them again on the run that links it.
    const warnings = resultados.flatMap((r, node) =>
      r.accion === 'revision' ? [] : r.avisos.map((w) => `Nodo ${node}: ${w}`)
    );
    const paraRevision = resultados.filter((r) => r.accion === 'revision');
    // With no node held the call runs even with nothing new, so a reconciled
    // REP whose earlier run saved warnings says so in its status.
    if (warnings.length > 0 || paraRevision.length === 0) {
      await appendRepWarnings(preReg.entity_id as string, preReg.id as string, warnings);
    }

    if (paraRevision.length > 0) {
      // Los nodos anteriores pueden haber creado o casado pagos YA: cada
      // ligadura es su propia transacción y no se puede des-postear un pago
      // legítimo porque otro nodo necesite una decisión. Lo que sí se puede
      // —y es obligatorio— es que el estado lo DIGA: un needs_review que
      // calla que la mitad del dinero ya se movió haría que el revisor
      // reprocesara desde cero, y sólo la idempotencia lo salvaría de
      // duplicar. El motivo enumera lo hecho y lo pendiente.
      const hechos = resultados
        .map((r, i) => ({ r, i }))
        .filter((x) => x.r.accion !== 'revision');
      const prefijo =
        hechos.length > 0
          ? `OJO: ${hechos.length} de ${resultados.length} nodos de pago YA quedaron resueltos ` +
            `(${hechos.map((x) => `nodo ${x.i}: ${x.r.accion}${x.r.paymentId ? ` → ${x.r.paymentId}` : ''}`).join('; ')}). ` +
            'Reprocesar es seguro: la idempotencia los salta. Pendiente: '
          : '';
      throw new AccountingError(
        'CFDI_REQUIERE_DECISION',
        prefijo + paraRevision.map((r) => r.motivo).join(' · ')
      );
    }

    const conPago = resultados.find((r) => r.paymentId);
    const asiento = conPago?.paymentId
      ? (
          await query(
            `SELECT je.* FROM journal_entries je
              WHERE je.source_type IN ('vendor_payment','customer_payment')
                AND je.source_id = $1
              ORDER BY je.created_at DESC LIMIT 1`,
            [conPago.paymentId]
          )
        ).rows[0] ?? null
      : null;

    return { journalEntry: asiento, paymentId: conPago?.paymentId };
  }

  /**
   * A LINE WITH NO ACCOUNT (MNE-001-553, #684): the panel key
   * `received_line_without_account` decides. `refuse`, the default, gives it
   * none and the bill-lines thunk refuses it. `role_generic_account` asks the
   * classifier once, before the bill exists, and gives it the account of the
   * plan's one expense role; when the plan leaves a doubt about which account
   * that is, the line is refused as under `refuse`, with the reason in `why`.
   */
  private async accountForUncodedLines(
    client: pg.PoolClient,
    preReg: Record<string, unknown>,
    lines: LineWithSuggestion[],
    fx: ReceivedFx | null = null
  ): Promise<{ accountId?: string; why?: string }> {
    const entityId = preReg.entity_id as string;
    const entity = await client.query<{ tenant_id: string }>(`SELECT tenant_id FROM legal_entities WHERE id = $1`, [entityId]);
    if (entity.rows.length === 0) throw new AccountingError('ENTITY_NOT_FOUND', `Entity ${entityId} not found`);
    const tenantId = entity.rows[0].tenant_id;
    const answer = (await getPolicy({ tenantId, entityId }, 'received_line_without_account', client)).value;
    if (answer === 'refuse') return {};
    if (answer !== 'role_generic_account') {
      throw new AccountingError(
        'POLICY_VALUE_UNKNOWN',
        `received_line_without_account = "${answer}" is not a value this system knows (refuse | role_generic_account); nothing was posted.`
      );
    }
    const refused = (why: string) => ({ why: `received_line_without_account = role_generic_account: ${why}` });
    // The reference only words the plan's descriptions, which this read discards.
    const plan = await this.planDeAsiento(preReg, lines, String(preReg.external_reference ?? ''), undefined, fx);
    if (!plan) return refused('the document has no CFDI to classify');
    const role = singleExpenseRole(plan.clasificacion.lines);
    if ('why' in role) return refused(role.why);
    const account = await client.query<{ id: string }>(
      `SELECT a.id FROM accounts a
         JOIN legal_entities le ON le.id = a.entity_id AND le.tenant_id = $2
        WHERE a.entity_id = $1 AND a.code = $3`,
      [entityId, tenantId, role.accountCode]
    );
    if (account.rows.length !== 1) return refused(`the role ${role.role} has no account in this entity`);
    return { accountId: account.rows[0].id };
  }

  /**
   * THE BILL AND ITS ENTRY ARE ONE ACT (#498).
   *
   * The INSERTs of `bills` and `bill_lines` used to autocommit before the
   * classifier ran, so a CFDI held for a decision -- or an entry that
   * failed for any other reason -- kept a `posted` bill with its
   * `amount_due` and no entry: the AP subledger carried a payable the ledger
   * never booked, and every re-run added another. Now the bill, its lines, the
   * entry and the link share one transaction, as in the approval of an AI
   * draft (#318), and a hold rolls all of it back. So does a vendor the caller
   * authorized in this same run: the next run asks for that yes again.
   *
   * NOTE: the classifier's reads and its two writes -- the trail in
   * `cfdi_classifications` and the pre-registration's `validation_warnings` --
   * stay on the pool on purpose. They commit even when the hold rolls the bill
   * back: they are what the reviewer and the reprocess read.
   *
   * WHICH ACCOUNT A LINE POSTS TO (MNE-001-552, #684): its own, then the one a
   * person gave the whole document, then its suggestion while it is eligible.
   * The lines are resolved once, here, and the bill lines and the entry read
   * the same resolved lines. A suggestion stored before #684 is rechecked on
   * this read and the stored row is not rewritten. A line the three leave
   * with no account follows the panel key (`accountForUncodedLines`).
   */
  private async createBillFromPreReg(
    claim: PostingClaim,
    userId: string,
    opciones: OpcionesDeProceso = {}
  ): Promise<{ bill: Record<string, unknown>; journalEntry: Record<string, unknown> }> {
    const preReg = claim.row;
    const stored = preReg.lines as LineWithSuggestion[];
    const entityId = preReg.entity_id as string;

    // MNE-001-894 (#1073): a CFDI in another currency is asked first, before the vendor and the
    // coding. Refused, the classifier's hold is kept in the trail, which is what `cfdi explain` reads.
    // MNE-001-999: so is one that substitutes a live bill or applies an advance, and before the currency.
    // MNE-001-1027: and one that a later CFDI of its issuer substitutes.
    let refusal: unknown;
    let relation: ReceivedRelation = {};
    const result = await withTransaction(async (client) => {
      let fx: ReceivedFx | null;
      try {
        const related = await receivedRelationRefusal(client, preReg);
        if (related) {
          relation = related.relation;
          throw related.error;
        }
        fx = await receivedFxOf(client, preReg);
      } catch (err) {
        refusal = err;
        throw err;
      }
      const eligible = await eligibleSuggestions(client, entityId, stored);
      const picked = stored.map((line) => ({
        ...line,
        account_id: pickLineAccount(line, preReg.default_account_id as string | null, eligible),
      }));
      // Invariant 6: a line left with no account is a fork the panel answers, read only when one exists.
      const generic = picked.every((line) => line.account_id) ? {} : await this.accountForUncodedLines(client, preReg, picked, fx);
      const lines = picked.map((line) => ({ ...line, account_id: line.account_id ?? generic.accountId }));
      const { billId, billNumber } = await insertarFacturaDePreRegistro(
        client,
        // The bill keeps the CFDI's currency and amounts, at the rate its entry is converted with.
        fx ? { ...preReg, exchange_rate: fx.rate } : preReg,
        userId,
        opciones,
        {
          subtotal: preReg.subtotal,
          taxAmount: billHeaderVat(preReg),
          totalAmount: preReg.total_amount,
          amountDue: preReg.total_amount,
          amountPaid: 0,
          status: 'posted',
        },
        () =>
          lines.map((line) => {
            const accountId = line.account_id;
            if (!accountId) {
              // The refusal stays here, after the vendor is resolved or refused: an unknown issuer still exits 11.
              throw new ValidationError(`Line ${line.line_number}: no account assigned${generic.why ? ` (${generic.why})` : ''}`);
            }
            // Only the IVA transfer is `tax_amount`: taking the first transfer
            // wrote an IEPS that came ahead of it as if it were VAT (#284). The
            // header follows the same rule through `billHeaderVat` (#691).
            const { tax, ...vat } = vatColumnsOf(line.impuestos?.traslados);
            // CONTRACT: net of the concept's discount, what its entry debits; a credit note is shared by it (MNE-001-1435).
            const amount = new Decimal(line.importe).minus(line.descuento ?? 0);
            return {
              line_number: line.line_number,
              account_id: accountId,
              description: line.descripcion,
              quantity: line.cantidad,
              unit_price: line.valor_unitario,
              line_amount: amount.toFixed(4),
              tax_amount: tax,
              total_amount: amount.plus(tax).toFixed(4),
              ...vat,
            };
          })
      );

      // ── El asiento lo gobierna el clasificador fiscal.
      // Antes se armaba aquí a mano y TODO el IVA iba a la 1130 «IVA
      // Acreditable», sin mirar el método de pago. Bajo PPD el IVA no es
      // acreditable hasta que se paga la factura y llega el REP: cada
      // factura a crédito adelantaba un acreditamiento inexistente.
      const plan = await this.lineasDelAsiento(preReg, lines, billNumber, fx);
      // MNE-001-1001: a line the entry took to the account of its role says so on the bill too, since a
      // credit note under `received_credit_note_cost = bill_accounts` reverses the bill's lines.
      // MNE-001-1191: so does a line of an expense posted whole. Between expense accounts the purchase
      // still serves the acts its coding said (LIVA art. 5o. fr. V), so the line keeps that destination.
      const moved = plan.movedToRoleAccount;
      if (moved.length > 0) {
        const written = await client.query(
          `UPDATE bill_lines bl
              SET account_id = m.account_id,
                  iva_credit_destination = CASE
                    WHEN posted.account_type = 'expense' AND coded.account_type = 'expense'
                     AND posted.iva_credit_destination IS DISTINCT FROM coded.iva_credit_destination
                    THEN COALESCE(coded.iva_credit_destination, 'mixed') ELSE bl.iva_credit_destination END
             FROM unnest($3::int[], $4::uuid[]) AS m(line_number, account_id), bills b, accounts coded, accounts posted
            WHERE bl.bill_id = $1 AND b.id = bl.bill_id AND b.entity_id = $2 AND bl.line_number = m.line_number
              AND coded.id = bl.account_id AND coded.entity_id = b.entity_id
              AND posted.id = m.account_id AND posted.entity_id = b.entity_id`,
          [billId, entityId, moved.map((m) => m.line_number), moved.map((m) => m.account_id)]
        );
        if (written.rowCount !== moved.length) {
          throw new AccountingError('BILL_LINK_FAILED', `Bill ${billNumber} changed while its lines were being written; everything was rolled back.`);
        }
      }
      const jeLines = fx
        ? await convertedEntry(client, entityId, plan.lineas, plan.lineas.filter((l) => l.expense), fx, `Bill ${billNumber}`)
        : plan.lineas;
      // F02 · cfdi_periodo_cerrado='periodo_actual': la PÓLIZA va al periodo
      // abierto (fecha contable = hoy); la factura conserva su fecha fiscal.
      const fechaContable = plan.fechaContableHoy
        ? new Date()
        : new Date(preReg.document_date as string);

      const journalEntry = await createJournalEntry(
        entityId,
        fechaContable,
        JournalEntryType.AUTO_INVOICE,
        `Bill ${billNumber} - ${preReg.external_reference}`,
        jeLines,
        userId,
        { sourceType: 'bill', sourceId: billId, autoPost: true, client }
      );

      const linked = await client.query<Record<string, unknown>>(
        `UPDATE bills SET journal_entry_id = $1, updated_at = NOW()
          WHERE id = $2 AND entity_id = $3 AND journal_entry_id IS NULL
          RETURNING *`,
        [journalEntry.id, billId, entityId]
      );
      if (linked.rowCount !== 1) {
        throw new AccountingError(
          'BILL_LINK_FAILED',
          `Bill ${billNumber} changed while its entry was being posted; everything was rolled back.`
        );
      }
      // Last, and in this transaction: a run that no longer holds the row undoes its bill and its entry (MNE-001-527).
      await closePosting(client, claim, userId, { billId, entryId: journalEntry.id });
      const tenant = await client.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM legal_entities WHERE id = $1`,
        [entityId]
      );

      return { bill: linked.rows[0], journalEntry, tenantId: tenant.rows[0].tenant_id };
    }).catch(async (err: unknown) => {
      if (err === refusal) {
        const held = await this.planDeAsiento(
          preReg, stored, typeof preReg.external_reference === 'string' ? preReg.external_reference : '', undefined, null, relation
        );
        if (held) await this.guardarClasificacion(preReg, held);
      }
      throw err;
    });

    // The caller owns the transaction, so it owns the attestation too: the
    // orchestrator reads the entry back, and only after the commit is it there.
    attestEntryAsync(result.tenantId, entityId, result.journalEntry.id);

    return {
      bill: result.bill,
      journalEntry: result.journalEntry as unknown as Record<string, unknown>,
    };
  }

  /**
   * THE HAND DOOR OF AN ISSUED CFDI (MNE-001-417, #620).
   *
   * Without a model, only the approval of an AI draft took a sale into
   * receivables. Here the customer invoice, its entry and the close of the
   * pre-registration are one transaction, as createBillFromPreReg is for a
   * received CFDI, through the core the approval uses (registerIssuedInvoice),
   * so both doors check the same figures. The entry is the classifier's; a
   * person's coding only chooses each concept's revenue account: the line's
   * own, then `revenueAccountId`, then the stored default, then `ingreso`.
   *
   * It is not a case of processToAccounting on purpose: that would open the
   * REST routes, the scheduled batch and `bill inbox run` to issued rows.
   *
   * An issued type E (a `credit_note` pre-registration) is registered as the
   * customer credit note of the one invoice it names (issued-credit-note.ts,
   * MNE-001-897), in the same transaction and with the same dry run.
   *
   * NOTE: it writes nothing on the pool: no classifier trail and no stored
   * warning. A refusal leaves only its message; warnings go to the caller.
   *
   * With `dryRun` the same act runs and is rolled back, so what it returns is
   * what would be written, folio included.
   */
  async postIssuedCfdiByHand(opts: {
    entityId: string;
    cfdiUuid: string;
    userId: string;
    /** The revenue account of every concept with no account of its own. */
    revenueAccountId?: string;
    /** Why this CFDI is not the sale already typed by hand (MNE-001-1432). */
    anotherSaleReason?: string;
    dryRun?: boolean;
  }): Promise<IssuedCfdiPosting> {
    try {
      const posted = await withTransaction(async (client) => {
        const result = await this.postIssuedCfdiInTransaction(client, opts);
        if (opts.dryRun) throw new IssuedCfdiDryRun(result);
        return result;
      });
      attestEntryAsync(posted.tenantId, opts.entityId, posted.entry.id);
      return posted;
    } catch (err) {
      if (err instanceof IssuedCfdiDryRun) return err.result;
      throw err;
    }
  }

  private async postIssuedCfdiInTransaction(
    client: pg.PoolClient,
    opts: { entityId: string; cfdiUuid: string; userId: string; revenueAccountId?: string; anotherSaleReason?: string; dryRun?: boolean }
  ): Promise<IssuedCfdiPosting> {
    const { entityId, userId } = opts;
    const found = await client.query<Record<string, unknown>>(
      `SELECT p.*, x.cfdi_uuid AS x_cfdi_uuid, x.emisor_rfc AS x_emisor_rfc, x.receptor_rfc AS x_receptor_rfc,
              x.metodo_pago AS x_metodo_pago, le.tax_id AS entity_rfc, le.tenant_id, le.functional_currency
         FROM xml_documents x
         JOIN pre_registrations p ON p.xml_document_id = x.id AND p.entity_id = x.entity_id
         JOIN legal_entities le ON le.id = x.entity_id
        WHERE x.entity_id = $1 AND lower(x.cfdi_uuid) = lower($2)
        ORDER BY p.created_at DESC LIMIT 1
        FOR UPDATE OF p`,
      [entityId, opts.cfdiUuid]
    );
    const preReg = found.rows[0];
    if (!preReg) throw new NotFoundError('CFDI', opts.cfdiUuid);
    const uuid = String(preReg.x_cfdi_uuid);
    const preRegistrationId = String(preReg.id);
    const unsupported = (reason: string, detail = '') =>
      new ValidationError({ key: 'error.ISSUED_CFDI_NOT_SUPPORTED', params: { uuid, reason, detail } });

    if (cfdiDirection(String(preReg.entity_rfc), String(preReg.x_emisor_rfc), String(preReg.x_receptor_rfc)) !== 'issued') {
      throw unsupported('received', preRegistrationId);
    }
    // MNE-001-897: an issued type E is born a credit_note pre-registration; this door registers it as one.
    const creditNote = preReg.document_type === 'credit_note';
    if (preReg.document_type !== 'invoice' && !creditNote) throw unsupported('document_type', String(preReg.document_type));
    if (preReg.result_id || !['ready', 'draft', 'error'].includes(String(preReg.status))) {
      if (preReg.result_type === 'credit_note') {
        const note = await client.query<{ credit_note_number: string; status: string }>(
          `SELECT credit_note_number, status FROM credit_notes WHERE id = $1 AND entity_id = $2`,
          [preReg.result_id, entityId]
        );
        throw new AccountingError('ISSUED_CFDI_NOT_OPEN', {
          key: 'error.ISSUED_CFDI_NOT_OPEN.credit_note',
          params: { uuid, note: note.rows[0]?.credit_note_number ?? String(preReg.result_id), status: note.rows[0]?.status ?? 'none' },
        });
      }
      // MNE-001-1061: the CFDI of an asset's sale is refused naming the asset, whose disposal booked it.
      if (preReg.result_type === 'asset_disposal') {
        const asset = await client.query<{ asset_number: string }>(
          `SELECT asset_number FROM fixed_assets WHERE id = $1 AND entity_id = $2`,
          [preReg.result_id, entityId]
        );
        throw new AccountingError('ISSUED_CFDI_NOT_OPEN', {
          key: 'error.ISSUED_CFDI_NOT_OPEN.asset_disposal',
          params: { uuid, asset: asset.rows[0]?.asset_number ?? String(preReg.result_id) },
        });
      }
      const invoice = await client.query<{ invoice_number: string }>(
        `SELECT invoice_number FROM invoices WHERE id = $1 AND entity_id = $2`,
        [preReg.result_type === 'invoice' ? preReg.result_id : null, entityId]
      );
      throw new AccountingError('ISSUED_CFDI_NOT_OPEN', {
        key: 'error.ISSUED_CFDI_NOT_OPEN',
        params: { uuid, status: String(preReg.status), invoice: invoice.rows[0]?.invoice_number ?? 'none' },
      });
    }
    // Read without a lock: the approval locks its draft first and this pre-registration second, so
    // locking the draft here, with the pre-registration already held, could deadlock with it.
    const draft = await client.query(
      `SELECT 1 FROM ai_drafts
        WHERE pre_registration_id = $1 AND entity_id = $2 AND status IN ('pending_review', 'approved')`,
      [preRegistrationId, entityId]
    );
    if (draft.rows.length > 0) {
      throw new AccountingError('ISSUED_CFDI_DRAFT_IN_REVIEW', { key: 'error.ISSUED_CFDI_DRAFT_IN_REVIEW', params: { uuid } });
    }
    if (creditNote) {
      if (opts.anotherSaleReason) throw new ValidationError({ key: 'error.ISSUED_CFDI_ANOTHER_SALE_CREDIT_NOTE', params: { uuid } });
      const posted = await postIssuedCreditNote(client, {
        id: preRegistrationId, entityId, xmlDocumentId: String(preReg.xml_document_id),
        documentDate: preReg.document_date as Date, entityRfc: String(preReg.entity_rfc),
      }, userId);
      return {
        dryRun: opts.dryRun === true, tenantId: String(preReg.tenant_id), preRegistrationId,
        invoice: posted.invoice, creditNote: posted.creditNote, entry: posted.entry,
        lines: await entryLinesOf(client, posted.entry.id, entityId), references: [], warnings: [],
      };
    }
    if (preReg.currency_code !== preReg.functional_currency) throw unsupported('currency', String(preReg.currency_code));

    const reference = typeof preReg.external_reference === 'string' && preReg.external_reference ? preReg.external_reference : uuid;
    const lines = (preReg.lines ?? []) as LineWithSuggestion[];
    const storedDefault = (preReg.default_account_id as string | null) ?? null;
    const plan = await this.planDeAsiento(preReg, lines, reference, {
      callerAccountId: opts.revenueAccountId ?? null,
      storedDefaultAccountId: storedDefault,
    });
    if (!plan) throw new NotFoundError('The XML of CFDI', uuid);
    const { facts, decisions } = plan.clasificacion;
    // #699 · Said as the draft door says it: the role is missing until the backfill, not a decision to answer.
    if (plan.clasificacion.missingRoles.includes(IEPS_UNCOLLECTED_ROLE)) throw ppdIepsWithoutRole(uuid, facts.iepsTrasladado);
    const postable = planContabilizable(plan);
    if (!postable.ok) {
      // No trail is written here, so the message is the only place that says how to answer.
      const commands = decisions
        .filter((d) => d.severity === 'blocking' && getPolicySpec(d.topic))
        .map((d) => `mnemosine pending define ${d.topic}${d.id === 'periodo_cerrado' ? ' periodo_actual' : ''}`);
      throw new AccountingError('CFDI_REQUIERE_DECISION', {
        key: 'error.ISSUED_CFDI_HELD',
        params: { uuid, commands: commands.join(' · ') || 'none' },
        // MNE-001-821: nested, so a keyed reason reads in the reader's language; the classifier's prose stays as it is.
        lists: { reason: { join: '', items: [postable.motivo] } },
      });
    }
    const caseId = plan.clasificacion.case?.id;
    if (caseId !== 'ingreso_emitido_ppd' && caseId !== 'ingreso_emitido_pue') {
      throw facts.esAnticipo ? unsupported('advance') : unsupported('other', String(caseId));
    }
    // An applied advance (TipoRelacion 07) and a substitute (04) of a live invoice are refused by
    // registerIssuedInvoice below, the core this door shares with the approval of a draft (MNE-001-895).
    if (plan.revenueLinesMismatch) {
      throw new ValidationError({
        key: 'error.ISSUED_CFDI_REVENUE_LINES_MISMATCH',
        params: { uuid, lines: plan.revenueLinesMismatch.linesTotal, revenue: plan.revenueLinesMismatch.revenueTotal },
      });
    }
    // The case credits the `ingreso` role: another kind of account is another treatment, not a coding.
    // `bill inbox edit` accepts any postable account, so the check is here. Same precedence as planearAsiento.
    const coded = lines
      .map((l) => ({ line: l.account_id ? String(l.line_number) : 'none', id: l.account_id || opts.revenueAccountId || storedDefault }))
      .filter((c): c is { line: string; id: string } => !!c.id);
    const accounts = await client.query<{ id: string; code: string; account_type: string; normal_balance: string; usable: boolean }>(
      `SELECT id, code, account_type, normal_balance, (is_active AND NOT is_header) AS usable
         FROM accounts WHERE id = ANY($1::uuid[]) AND entity_id = $2`,
      [coded.map((c) => c.id), entityId]
    );
    for (const c of coded) {
      const a = accounts.rows.find((row) => row.id === c.id);
      if (!a || !a.usable || a.account_type !== 'revenue' || a.normal_balance !== 'credit') {
        throw new ValidationError({
          key: 'error.ISSUED_CFDI_REVENUE_ACCOUNT',
          params: { uuid, account: a?.code ?? c.id, type: a?.account_type ?? 'unknown', balance: a?.normal_balance ?? 'unknown', line: c.line },
        }, 'account');
      }
    }

    const invoice = await registerIssuedInvoice(client, {
      tenantId: String(preReg.tenant_id), entityId, preRegistrationId, userId,
      description: `CFDI ${reference}`,
      lines: plan.lineas.map((l) => ({
        accountId: l.account_id, debit: l.debit_amount, credit: l.credit_amount, description: l.description,
      })),
      door: 'manual',
      anotherSaleReason: opts.anotherSaleReason,
    });
    const method = decideMetodoPago('issued', { cfdiMetodoPago: preReg.x_metodo_pago });
    const entry = await createJournalEntry(
      entityId,
      // The CFDI's date as pg returns it; under cfdi_periodo_cerrado=periodo_actual the entry goes to
      // the open period and the invoice keeps its date, as a bill does.
      plan.fechaContableHoy ? new Date() : (preReg.document_date as Date),
      JournalEntryType.AUTO_INVOICE,
      // The note postInvoiceEntry writes, so the assumption is legible in the ledger itself.
      `Invoice ${invoice.invoiceNumber} - ${reference}` + (method.assumed ? ` · MetodoPago missing: ${method.metodo} assumed` : ''),
      plan.lineas,
      userId,
      { sourceType: 'invoice', sourceId: invoice.invoiceId, autoPost: true, client }
    );
    await invoice.close(entry.id);

    const born = await client.query<{ status: string; amountDue: string }>(
      `SELECT status, amount_due::text AS "amountDue" FROM invoices WHERE id = $1 AND entity_id = $2`,
      [invoice.invoiceId, entityId]
    );
    const held = lines.filter((l) => l.previous_account_id);
    const previous = await client.query<{ id: string; code: string; name: string }>(
      `SELECT id::text, code, name FROM accounts WHERE id::text = ANY($1::text[]) AND entity_id = $2`,
      [held.map((l) => String(l.previous_account_id).toLowerCase()), entityId]
    );
    const references = held.map((l) => {
      const a = previous.rows.find((row) => row.id === String(l.previous_account_id).toLowerCase());
      return { line: l.line_number, accountCode: a?.code ?? String(l.previous_account_id), accountName: a?.name ?? '' };
    });
    return {
      dryRun: opts.dryRun === true,
      tenantId: String(preReg.tenant_id),
      preRegistrationId,
      invoice: { id: invoice.invoiceId, number: invoice.invoiceNumber, ...born.rows[0] },
      entry: { id: entry.id, number: entry.entry_number },
      lines: await entryLinesOf(client, entry.id, entityId),
      references,
      warnings: plan.avisos,
    };
  }

  /**
   * Ejecuta un lote programado.
   *
   * EL ARRANQUE COMPRUEBA QUE EL LOTE EXISTA. El UPDATE que lo pone en
   * `running` no miraba cuantas filas habia tocado, y con cero seguia
   * adelante: la consulta de renglones tampoco encontraba nada —van
   * ligados por `scheduled_batch_id`— y POST /processing-batches/:id/execute
   * contestaba 200 con `{total: 0, successful: 0, failed: 0, errors: []}`.
   * Un lote inexistente y un lote vacio daban la MISMA respuesta, y la
   * respuesta se lee como «el lote corrio y no habia nada que hacer».
   *
   * `RETURNING id` convierte eso en 404, que es todo lo que este arreglo
   * hace. Queda NOMBRADO y sin decidir lo de al lado: hoy nada impide
   * relanzar un lote que ya esta en `running`, y dos corridas simultaneas
   * se reparten los renglones que la otra aun no haya marcado. Cerrar eso
   * es elegir de que estados se puede arrancar —y si un lote `completed`
   * se puede repetir—, que es una decision sobre el ciclo de vida del
   * lote y no sobre si el UPDATE encontro fila.
   */
  async processBatch(
    batchId: string,
    userId: string,
    /**
     * La entidad que ejecuta. Obligatoria: el lote se direcciona por UUID y
     * lo que hace es POSTEAR, asi que sin acotar por entidad un UUID ajeno
     * contabilizaba en los libros de la sociedad hermana —RLS no lo cubre,
     * su predicado es el inquilino y las hermanas lo comparten—.
     */
    entityId: string,
    /** SECURITY: what the session may do. Each row asks what its single route asks (`missingToProcess`). */
    permissions: readonly string[]
  ): Promise<{ total: number; successful: number; failed: number; errors: Array<{ id: string; error: string }> }> {
    // El alcance entra en el MISMO UPDATE que arranca el lote, no en un
    // SELECT previo: comprobar por un lado y escribir por otro deja abierta
    // la ventana entre las dos consultas. Cero filas es «no existe» o «no es
    // de esta entidad», indistinguibles a proposito.
    const arranque = await query(
      `UPDATE processing_batches SET status = 'running', started_at = NOW(), executed_by = $1
        WHERE id = $2 AND entity_id = $3 RETURNING id`,
      [userId, batchId, entityId]
    );
    if (arranque.rows.length === 0) {
      throw new NotFoundError('Processing Batch', batchId);
    }

    const preRegs = await query<Record<string, unknown>>(
      `SELECT * FROM pre_registrations
       WHERE scheduled_batch_id = $1 AND entity_id = $2 AND status = 'ready' AND processing_mode = 'batch'
       ORDER BY batch_priority ASC, created_at ASC`,
      [batchId, entityId]
    );

    const results = { total: preRegs.rows.length, successful: 0, failed: 0, errors: [] as Array<{ id: string; error: string }> };

    for (const preReg of preRegs.rows) {
      try {
        if (preReg.requires_approval && preReg.approval_status !== 'approved') {
          results.errors.push({ id: preReg.id as string, error: 'Requires approval' });
          results.failed++;
          continue;
        }
        const missing = await missingToProcess(preReg, permissions);
        if (missing) throw new ForbiddenError({ key: 'error.FORBIDDEN.missing_permission', params: { permission: missing } });
        // NUNCA crea proveedores. Un lote programado corre desatendido sobre
        // N documentos: quien pulsó «ejecutar» aprobó el lote, no el emisor de
        // cada comprobante que hay dentro. El que traiga proveedor nuevo se
        // queda en la bandeja con su motivo y no detiene a los demás.
        await this.processToAccounting(preReg, userId, { permitirProveedorNuevo: false });
        results.successful++;
      } catch (error) {
        results.failed++;
        results.errors.push({ id: preReg.id as string, error: reasonText(error) });
      }
    }

    const closed = await query(
      `UPDATE processing_batches SET
        status = $2, completed_at = NOW(),
        total_items = $3, processed_items = $3,
        successful_items = $4, failed_items = $5,
        results_summary = $6::jsonb, error_log = $7::jsonb
       WHERE id = $1 AND entity_id = $8 AND status = 'running'`,
      [
        batchId,
        results.failed > 0 ? 'completed_with_errors' : 'completed',
        results.total, results.successful, results.failed,
        JSON.stringify(results), JSON.stringify(results.errors), entityId,
      ]
    );
    // Cancelled, or closed by another run, while this one worked: its state stays, and the answer says what was done.
    if (closed.rowCount !== 1) {
      throw new ConflictError({ key: 'inbox.batch.no_longer_running', params: { successful: results.successful, total: results.total } });
    }

    return results;
  }
}

/** One `bill_lines` row, already decided by the caller. */
export interface BillLineRow {
  line_number: number;
  account_id: string;
  description: string | null;
  quantity: string | number;
  unit_price: string | number;
  line_amount: string | number;
  tax_amount: string | number;
  total_amount: string | number;
  tags?: Record<string, unknown>;
  /** The three VAT columns of migration 066 that the DIOT reads (#284). */
  tax_rate: string | null;
  factor_type: BillLineVat['factor_type'];
  acts_value: string | null;
}

interface BillHeader {
  subtotal: unknown;
  taxAmount: unknown;
  totalAmount: unknown;
  amountDue: unknown;
  amountPaid: unknown;
  status: 'posted' | 'paid';
}

/**
 * THE NON-POSTING CORE OF A BILL BORN FROM A PRE-REGISTRATION (#318).
 *
 * Vendor lookup (with the `permitirProveedorNuevo` gate), bill number and the
 * INSERTs of `bills` and `bill_lines` -- and nothing else. It posts no entry:
 * the inbox path posts the classifier's entry after it, and the approval of an
 * AI draft posts the entry the human approved. One core, two consumers, so an
 * approved draft lands in the same service as `bill inbox run` instead of a
 * parallel one.
 *
 * `buildLines` is a thunk so the inbox path keeps its old order of failures:
 * the vendor is resolved (or refused) before a line without an account is.
 */
/** MNE-001-894: the panel key that says at which rate a received CFDI in another currency is born. */
export const RECEIVED_CFDI_RATE_KEY = 'received_cfdi_exchange_rate';

/** The rate a received CFDI in another currency is converted at, and which answer of the key chose it. */
export interface ReceivedFx {
  currency: string;
  functional: string;
  /** As posted on each line and kept on the bill: the CFDI's TipoCambio, or the published rate of its day. */
  rate: string;
  basis: 'document_rate' | 'published_rate';
}

/**
 * MNE-001-894 (#1073) · How a received document in a currency other than the
 * entity's is born: null when the currency is the entity's own; the rate to
 * convert it at when the firm chose one; a refusal, thrown, otherwise.
 *
 * Both functions that turn a received CFDI into a bill ask it before they
 * write: `createBillFromPreReg` (the inbox, the REST routes, the upload's auto
 * mode, its retry) and the approval of a draft bound to the CFDI. The firm
 * answers `received_cfdi_exchange_rate` (invariant 6; NIF B-15):
 *   · `hold`, the default, or any value this reader does not know: refused.
 *     Nothing is posted at a rate the firm did not choose, and posting the
 *     figures as they stand recorded USD 1,160.00 as MXN 1,160.00;
 *   · `document_rate`: the CFDI's TipoCambio, as `bill create` takes the
 *     document's; one that states none, or 1, is refused;
 *   · `published_rate`: the rate published for the CFDI's date by the source
 *     the firm chose in the panel; with none it fails closed naming
 *     `fx rate set`, and the CFDI waits.
 * The comparison is with the entity's own currency, not with MXN.
 */
async function receivedFxOf(client: pg.PoolClient, preReg: Record<string, unknown>): Promise<ReceivedFx | null> {
  const entity = await client.query<{ functional_currency: string; tenant_id: string }>(
    `SELECT functional_currency, tenant_id FROM legal_entities WHERE id = $1`,
    [preReg.entity_id]
  );
  const functional = entity.rows[0]?.functional_currency?.trim();
  const currency = typeof preReg.currency_code === 'string' ? preReg.currency_code.trim() : '';
  if (!functional || currency === '' || currency === functional) return null;

  // Only for a CFDI in another currency: the pre-registration stores 1 for a TipoCambio the
  // CFDI never stated, so whether it stated one is read from the XML itself.
  const doc = await client.query<{ xml_content: string | null }>(
    `SELECT xml_content FROM xml_documents WHERE id = $1 AND entity_id = $2`,
    [preReg.xml_document_id, preReg.entity_id]
  );
  const xml = doc.rows[0]?.xml_content;
  const stored = preReg.exchange_rate;
  const stated = new Decimal(typeof stored === 'string' || typeof stored === 'number' ? stored : 1);
  const params = {
    currency, functional, rate: stated.toString(),
    stated: xml && exchangeRateMissing(new CFDIParser().parse(xml)) ? 'no' : 'yes',
  };
  const ctx = { tenantId: entity.rows[0].tenant_id, entityId: preReg.entity_id as string };
  const answer = (await getPolicy(ctx, RECEIVED_CFDI_RATE_KEY, client)).value;
  if (answer === 'document_rate') {
    if (params.stated === 'no' || !stated.greaterThan(0) || stated.equals(1)) {
      throw new AccountingError('CFDI_REQUIERE_DECISION', { key: 'error.CFDI_REQUIERE_DECISION.received_rate_not_stated', params });
    }
    return { currency, functional, rate: stated.toString(), basis: answer };
  }
  if (answer === 'published_rate') {
    const published = await resolverTipoCambio(client, ctx, { de: currency, a: functional, fecha: preReg.document_date as Date | string })
      // No published rate is the CFDI waiting for a person, not a failure of the system: same key, held.
      .catch((err: unknown) => {
        throw err instanceof AccountingError && err.code === 'FX_RATE_MISSING' && err.messageKey
          ? new AccountingError('CFDI_REQUIERE_DECISION', err.messageKey)
          : err;
      });
    return { currency, functional, rate: new Decimal(published.tasa).toString(), basis: answer };
  }
  throw new AccountingError('CFDI_REQUIERE_DECISION', { key: 'error.CFDI_REQUIERE_DECISION.received_foreign_currency', params });
}

/**
 * MNE-001-999 (#1073) · Why a received invoice (type I) is not posted for what
 * its CfdiRelacionados say, or null. Asked first by the two functions that turn
 * a received CFDI into a bill, before they write:
 *   · TipoRelacion 04 naming a CFDI whose bill is still live (any status but
 *     void or cancelled): the substitute would book the purchase a second
 *     time. It names the bill; a person voids it (`bill void`) and runs the
 *     CFDI again. A 04 whose CFDI has no live bill is the purchase itself;
 *   · MNE-001-1027: a later received type I of the same issuer whose node 04
 *     names this CFDI, and whose pre-registration nobody rejected: this one is
 *     cancelled at the SAT and its substitute is the purchase, posted or not.
 *     It names the substitute; a person rejects one of the two;
 *   · MNE-001-1032: both reads follow the chain of the issuer's nodes 04. In
 *     A ← B ← C, C is held on A's live bill through B, and A on C through a
 *     rejected B: a rejected link does not release what the next one
 *     substitutes (substitution-chain.ts);
 *   · TipoRelacion 07: the invoice applies an advance already paid, which has
 *     no door yet (MNE-001-898), so it waits.
 * Both callers hold a pre-registration of type `bill`, which only a received
 * type I becomes (`tipoDocumentoDe`), so the type is not asked again. The XML
 * is read only when it carries a CfdiRelacionados node; the issuer's CFDIs of
 * the entity that carry a node 04 once, for both walks; the bills only when
 * the chain names one, by the index on (entity_id, lower(cfdi_uuid)).
 */
async function receivedRelationRefusal(
  db: Queryable,
  preReg: Record<string, unknown>
): Promise<{ error: AccountingError; relation: ReceivedRelation } | null> {
  const doc = await db.query<{ xml_content: string | null; cfdi_uuid: string; emisor_rfc: string }>(
    `SELECT CASE WHEN xml_content LIKE '%CfdiRelacionados%' THEN xml_content END AS xml_content, cfdi_uuid, emisor_rfc
       FROM xml_documents WHERE id = $1 AND entity_id = $2`,
    [preReg.xml_document_id, preReg.entity_id]
  );
  if (doc.rows.length === 0) return null;
  const { xml_content: xml, cfdi_uuid: uuid, emisor_rfc: issuer } = doc.rows[0];
  const related = { relations: xml ? new CFDIParser().parse(xml).cfdiRelacionados : [] };
  const refused = (relation: ReceivedRelation, key: ErrorMessageKey['key'], params: Record<string, string>) =>
    ({ relation, error: new AccountingError('CFDI_REQUIERE_DECISION', { key, params: { uuid, ...params } }) });

  // MNE-001-1032: one read of the issuer's nodes 04 serves both walks, back to a live bill and forward to a substitute.
  const links = await substitutionLinks(db, String(preReg.entity_id), issuer, String(preReg.xml_document_id));
  const chain = substitutedChain(uuid, relatedUuids(related, TIPO_RELACION.SUSTITUCION), links);
  const live = chain.length === 0 ? [] : (await db.query<{ bill_number: string; status: string; cfdi_uuid: string }>(
    `SELECT bill_number, status, cfdi_uuid FROM bills
      WHERE entity_id = $1 AND cfdi_uuid IS NOT NULL AND lower(cfdi_uuid) = ANY($2::text[])
        AND status NOT IN ('void', 'cancelled')
      ORDER BY array_position($2::text[], lower(cfdi_uuid)), created_at, bill_number COLLATE "C" LIMIT 1`,
    [preReg.entity_id, chain.map((hop) => hop.uuid)]
  )).rows;
  if (live.length > 0) {
    const through = chain.find((hop) => hop.uuid === live[0].cfdi_uuid.toLowerCase())?.through ?? [];
    const substitutedBill = { uuid: live[0].cfdi_uuid, billNumber: live[0].bill_number, status: live[0].status, through };
    const params = { substituted: substitutedBill.uuid, bill: substitutedBill.billNumber };
    return through.length === 0
      ? refused({ substitutedBill }, 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill', params)
      : refused({ substitutedBill }, 'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill_through',
        { ...params, through: through.join(', ') });
  }

  const substitute = standingSubstitute(uuid, links);
  if (substitute) {
    const params = { substitute: substitute.uuid, id: String(preReg.id) };
    return substitute.through.length === 0
      ? refused({ substitutedBy: substitute.uuid }, 'error.CFDI_REQUIERE_DECISION.received_substituted_by', params)
      : refused({ substitutedBy: substitute.uuid }, 'error.CFDI_REQUIERE_DECISION.received_substituted_through',
        { ...params, through: substitute.through.join(', ') });
  }

  if (hasRelation(related, TIPO_RELACION.APLICACION_ANTICIPO)) {
    return refused({}, 'error.CFDI_REQUIERE_DECISION.received_applies_advance',
      { advances: relatedUuids(related, TIPO_RELACION.APLICACION_ANTICIPO).join(', ') });
  }
  return null;
}

/** A line of an entry built from a CFDI's own figures, before it is converted. */
interface DocumentCurrencyLine {
  account_id: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
}

/**
 * MNE-001-894, part 2 · An entry built from a CFDI's own figures, converted to
 * the entity's currency: each line is its amount × the rate at the minor unit,
 * with its four FX columns (NIF B-15; the engine verifies each one), and the
 * cent the rounded lines may leave is the one of MNE-001-862, on the account
 * `fx_conversion_cent_difference` names. `document` are the lines of the
 * document itself, which is where `largest_line` looks.
 */
export async function convertedEntry<L extends DocumentCurrencyLine>(
  client: pg.PoolClient,
  entityId: string,
  lines: L[],
  document: L[],
  fx: ReceivedFx,
  label: string
): Promise<DocumentCurrencyLine[]> {
  const converted = lines.map((l) => ({
    ...l,
    debit_amount: l.debit_amount === null ? null : convertirAFuncional(l.debit_amount, fx.rate, fx.functional),
    credit_amount: l.credit_amount === null ? null : convertirAFuncional(l.credit_amount, fx.rate, fx.functional),
    currency_code: fx.currency,
    exchange_rate: fx.rate,
    ...(l.debit_amount === null ? { foreign_credit: l.credit_amount ?? undefined } : { foreign_debit: l.debit_amount }),
  }));
  const own = converted.filter((_, i) => document.includes(lines[i]));
  const rest = converted.filter((_, i) => !document.includes(lines[i]));
  const cent = await conversionCentLine(client, entityId, [...rest.slice(0, 1), ...own, ...rest.slice(1)], own.length, label);
  return cent ? [...converted, cent] : converted;
}

async function insertarFacturaDePreRegistro(
  db: pg.PoolClient,
  preReg: Record<string, unknown>,
  userId: string,
  opciones: OpcionesDeProceso,
  header: BillHeader,
  buildLines: () => BillLineRow[]
): Promise<{ billId: string; billNumber: string; vendorId: string }> {
  // ING-3 (#320): the last door before `bills`, shared by `bill inbox run` and
  // the draft approval. Migration 334 (#670) re-typed to 'invoice' the open rows
  // born 'bill' before the direction existed, with this same predicate. The
  // guard stays for what it left: a row consumed or rejected by then, and an
  // entity whose RFC changed since. Its own sale is never its expense, whatever
  // the row says.
  const own = await db.query<{ emisor_rfc: string }>(
    `SELECT x.emisor_rfc FROM xml_documents x JOIN legal_entities le ON le.id = x.entity_id
      WHERE x.id = $1 AND x.entity_id = $2 AND UPPER(TRIM(x.emisor_rfc)) = UPPER(TRIM(le.tax_id))`,
    [preReg.xml_document_id, preReg.entity_id]
  );
  if (own.rows.length > 0) {
    throw new AccountingError(
      'CFDI_ISSUED_BY_ENTITY',
      `This CFDI was issued by the entity itself (RFC ${own.rows[0].emisor_rfc}): it is a sale, not a vendor bill. ` +
        'Nothing was posted: an issued CFDI never becomes a vendor bill.'
    );
  }
  let vendorId = preReg.vendor_id as string | null;

  // ── EL ALTA DE PROVEEDOR ES UNA DECISIÓN, NO UN EFECTO COLATERAL.
  //
  // Aquí nacía una CONTRAPARTE con el nombre y el RFC que venían dentro de
  // un XML de un tercero, y en la misma llamada nacía el pasivo a su favor
  // y su póliza posteada. Nadie aprobaba nada: bastaba con que un CFDI
  // llegara —por la subida REST, por el agente, o porque una regla del
  // despacho puso processing_mode='auto'— para que el catálogo de
  // proveedores creciera solo. Un dato maestro que ningún humano miró es
  // exactamente lo que un control interno existe para impedir.
  //
  // Ahora el alta sólo ocurre si QUIEN LLAMA la autorizó. El default es no,
  // y el no es un rechazo que dice qué proveedor se iba a crear y cómo
  // seguir. La BÚSQUEDA por RFC se queda fuera de la puerta a propósito:
  // encontrar un proveedor que ya existe no crea nada, y es justo lo que
  // hace que «dalo de alta y vuelve a ejecutar» funcione.
  if (!vendorId && preReg.is_new_vendor && preReg.suggested_vendor_data) {
    const data = preReg.suggested_vendor_data as Record<string, unknown>;
    // #1511: a generic RFC identifies nobody, so it finds no vendor here.
    const issuerRfc = typeof data.tax_id === 'string' ? data.tax_id.trim().toUpperCase() : '';
    const vendorResult =
      !issuerRfc || issuerRfc === RFC_GENERICO_NACIONAL || issuerRfc === RFC_GENERICO_EXTRANJERO
        ? { rows: [] }
        : await db.query<{ id: string }>(
            `SELECT id FROM vendors WHERE entity_id = $1 AND upper(trim(tax_id)) = $2 LIMIT 1`,
            [preReg.entity_id, issuerRfc]
          );
    if (vendorResult.rows.length > 0) {
      vendorId = vendorResult.rows[0].id;
    } else if (!opciones.permitirProveedorNuevo) {
      const texto = (v: unknown, alterno: string): string =>
        typeof v === 'string' && v.trim() ? v : alterno;
      throw new ProveedorNuevoSinAutorizar(
        texto(data.company_name, 'emisor sin nombre'),
        texto(data.tax_id, 'sin RFC'),
        data.similar_vendor as SimilarVendor | undefined
      );
    } else {
      const newId = uuidv4();
      // MNE-001-399: the one vendor counter every writer shares (series =
      // year of creation: a vendor is master data, not a dated document).
      const vendorNumber = await nextVendorNumber(db, preReg.entity_id as string);

      await db.query(
        `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
         VALUES ($1, $2, $3, $4, $5, 'rfc', 'MXN', $6)`,
        [newId, preReg.entity_id, vendorNumber, data.company_name, data.tax_id, userId]
      );
      vendorId = newId;
    }
  }

  if (!vendorId) throw new ValidationError('Vendor is required to create a bill');
  // MNE-001-953: a bill of this issuer captured by hand with the same number refuses the CFDI; two CFDIs are the UUID guard's.
  await guardVendorInvoice(db, {
    entityId: preReg.entity_id as string, vendorId, invoiceNumber: preReg.external_reference as string | null, withoutUuidOnly: true,
  });

  const billId = uuidv4();
  // MNE-001-399: one counter shared with `bill create`, series = the CFDI's
  // own date. The row lock of the UPSERT makes concurrent approvals draw
  // distinct numbers; the number is consumed only if the caller's
  // transaction commits.
  const billNumber = await nextEntityNumber(db, preReg.entity_id as string, 'bill', 'BILL', preReg.document_date as Date | string);

  await db.query(
    // El UUID fiscal viaja con el gasto desde su nacimiento (migración
    // 037). Antes sólo existía por el rodeo pre_registrations→xml_documents,
    // que muere con el pre-registro; la columna directa es la que hacen
    // baratos el DIOT, el amarre y la ligadura del REP.
    `INSERT INTO bills (
      id, entity_id, bill_number, vendor_id, vendor_invoice_number,
      subtotal, tax_amount, total_amount, amount_due, amount_paid,
      currency_code, exchange_rate, bill_date, due_date, status, created_by,
      cfdi_uuid
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
      (SELECT cfdi_uuid FROM xml_documents WHERE id = $17 AND entity_id = $2))`,
    [
      billId, preReg.entity_id, billNumber, vendorId, preReg.external_reference,
      header.subtotal, header.taxAmount, header.totalAmount,
      header.amountDue, header.amountPaid,
      preReg.currency_code, preReg.exchange_rate,
      preReg.document_date, preReg.due_date, header.status, userId,
      preReg.xml_document_id ?? null,
    ]
  );

  for (const line of buildLines()) {
    await db.query(
      `INSERT INTO bill_lines (
        id, bill_id, line_number, account_id, description,
        quantity, unit_price, line_amount, tax_amount, total_amount, tags,
        tax_rate, tipo_factor, valor_actos
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)`,
      [
        uuidv4(), billId, line.line_number, line.account_id, line.description,
        line.quantity, line.unit_price, line.line_amount, line.tax_amount, line.total_amount,
        JSON.stringify(line.tags ?? {}),
        line.tax_rate, line.factor_type, line.acts_value,
      ]
    );
  }
  // MNE-001-601: a CFDI its mirror or census already reports cancelled marks
  // the bill in this same step, not at the next sweep.
  await noteBillCfdiAlreadyCancelled(db, preReg.entity_id as string, billId);

  return { billId, billNumber, vendorId };
}

/** One line of the entry the human approved, as the draft service validated it. */
export interface ApprovedLine {
  account_code: string;
  debit?: number;
  credit?: number;
  description?: string;
}

export interface ApprovedDraftBill {
  billId: string;
  billNumber: string;
  /**
   * MNE-001-894: set when the CFDI is in another currency. The approved lines carry the CFDI's own
   * figures, as the reconciliation demands; this converts them, with their FX columns, to be posted.
   */
  convert?(lines: DocumentCurrencyLine[]): Promise<DocumentCurrencyLine[]>;
  /**
   * Second half of the act, called once the approved entry is posted with
   * `sourceType: 'bill'`: links the entry to the bill and closes the
   * pre-registration. Same client, same transaction.
   */
  close(journalEntryId: string): Promise<void>;
}

export { money, sumTax };

const RECONCILED_ROLES: AccountRole[] = [
  'cxp', 'banco', 'iva_acreditable', 'iva_pendiente_acreditar',
  'isr_retenido_por_pagar', 'iva_retenido_por_pagar',
];

/**
 * THE VAT A CFDI BILL STORES IN ITS HEADER (MNE-001-488 · #691).
 *
 * `bills.tax_amount` is read as VAT by the payment's release, the short
 * payment, the REP's cross-check and the DIOT, so it holds the CFDI's IVA
 * (002) transfers alone, as the lines do. `pre_registrations.tax_amount` stays
 * the XML's total of transferred taxes, IEPS included: processing rules test it.
 *
 * NOTE: with no summary to read (a document with no CFDI, or a summary that
 * lists no transfer) the stored total stands. Guessing a split there would
 * invent a figure.
 */
export function billHeaderVat(preReg: { tax_amount?: unknown; tax_breakdown?: unknown }): unknown {
  const transfers = (preReg.tax_breakdown as Partial<CFDIParsed['impuestos']> | null | undefined)?.traslados;
  if (!Array.isArray(transfers) || transfers.length === 0) return preReg.tax_amount;
  return sumTax(transfers, '002').toFixed(4);
}

/** What one bill line says about its VAT: the columns 066 added and the DIOT reads. */
export interface BillLineVat {
  /** Sum of the concept's IVA (002) transfers, unrounded. Never IEPS or any other tax. */
  tax: string;
  factor_type: 'tasa' | 'cuota' | 'exento';
  /** Percent (0.160000 -> '16.00'), as `invoice_lines.tax_rate`. Null when there is no single rate. */
  tax_rate: string | null;
  /** The transfer's Base: the DIOT's value of the acts. Null when the CFDI did not say it. */
  acts_value: string | null;
}

/**
 * THE VAT OF ONE CFDI CONCEPT, AS ITS BILL LINE STORES IT (MNE-001-027 · #284).
 *
 * The CFDI says the factor type, the rate and the base on the IVA transfer
 * itself, so they are copied at ingestion, which is the only time the document
 * is at hand. A concept with no IVA transfer, or with more than one, keeps the
 * column defaults: there is no single rate to copy, and the DIOT then measures
 * the line from its amounts and says so instead of trusting a guess made here.
 */
export function vatColumnsOf(transfers: CFDIImpuesto[] | undefined): BillLineVat {
  const vat = (transfers ?? []).filter((t) => satKey(t.impuesto) === '002');
  const tax = vat.reduce((s, t) => s.plus(t.importe ?? 0), new Decimal(0)).toString();
  if (vat.length !== 1) return { tax, factor_type: 'tasa', tax_rate: null, acts_value: null };
  const [t] = vat;
  const factor_type = t.tipoFactor === 'Exento' ? 'exento' : t.tipoFactor === 'Cuota' ? 'cuota' : 'tasa';
  return {
    tax,
    factor_type,
    tax_rate: factor_type === 'tasa' && t.tasaOCuota != null ? new Decimal(t.tasaOCuota).times(100).toFixed(2) : null,
    acts_value: t.base != null ? new Decimal(t.base).toFixed(4) : null,
  };
}

/**
 * The regime every concept of a CFDI shares, or null when they differ.
 *
 * `lineas_factura_desde = poliza` builds the bill lines from the approved
 * entry's debits, not from the concepts, so a line has no concept of its own to
 * read. When all the concepts share one factor type and rate that regime is
 * every line's; when they mix, no line can claim one and the columns keep their
 * defaults.
 *
 * `base` is the sum of the Bases the concepts DECLARED, and null as soon as one
 * concept omitted its Base (WIT-01 on #418): a matching regime is no licence to
 * take the entry's debit as the value of the acts. A base nobody declared stays
 * unknown, and `diot_iva_exento_y_base` decides what the DIOT does about it.
 */
export function uniformVatColumns(
  concepts: Array<Pick<LineWithSuggestion, 'impuestos'>>
): (Pick<BillLineVat, 'factor_type' | 'tax_rate'> & { base: string | null }) | null {
  const regimes = concepts.map((c) => vatColumnsOf(c.impuestos?.traslados));
  const [first] = regimes;
  if (!first || (first.factor_type === 'tasa' && first.tax_rate === null)) return null;
  const same = regimes.every((r) => r.factor_type === first.factor_type && r.tax_rate === first.tax_rate);
  if (!same) return null;
  const declared = regimes.every((r) => r.acts_value !== null);
  const base = declared
    ? regimes.reduce((s, r) => s.plus(r.acts_value as string), new Decimal(0)).toFixed(4)
    : null;
  return { factor_type: first.factor_type, tax_rate: first.tax_rate, base };
}

/**
 * Splits a declared base across the lines of an approved entry in proportion
 * to their debits, the last line taking the rounding so the parts add up to the
 * declared base exactly. An unknown base stays unknown on every line.
 */
export function spreadDeclaredBase(base: string | null, debits: Decimal[]): Array<string | null> {
  if (base === null) return debits.map(() => null);
  const total = new Decimal(base);
  const weight = debits.reduce((s, d) => s.plus(d), new Decimal(0));
  let given = new Decimal(0);
  return debits.map((d, i) => {
    const share = i === debits.length - 1 || weight.isZero()
      ? total.minus(given)
      : total.times(d).dividedBy(weight).toDecimalPlaces(4);
    given = given.plus(share);
    return share.toFixed(4);
  });
}

/**
 * THE VENDOR BILL BORN FROM AN APPROVED AI DRAFT (ING-1 · #318).
 *
 * Called by approveDraftInternal, inside the approval's transaction, BEFORE the
 * approved entry is posted: the entry then posts with `sourceType: 'bill'` so
 * the cash-basis VAT, the PPD census and the AP controls see it like any other
 * bill. Any throw here rolls the whole approval back and the draft stays
 * pending.
 *
 * What it guarantees:
 *   - the pre-registration is locked, entity-scoped, and still open
 *     ('ready' | 'draft' | 'error', no bill yet): a second draft of the same
 *     CFDI finds nothing to bill and fails;
 *   - the vendor must already exist, unless `proveedor_desconocido_al_aprobar`
 *     is 'preguntar' AND a person answered yes for this very RFC
 *     (`newVendorTaxId`); then the inbox path's own vendor creation runs on
 *     this client, so vendor, bill and entry commit or roll back together;
 *   - the approved entry matches the CFDI figure by figure within
 *     `cfdi_tolerancia_cuadre`, and a mismatch is refused, never absorbed.
 *     On cash-basis books its VAT is in iva_pendiente_acreditar, or in
 *     iva_acreditable for a PUE the entry pays from the bank (MNE-001-492);
 *   - the bill header comes from the XML; its lines follow
 *     `lineas_factura_desde`.
 */
export async function registrarFacturaDeBorradorAprobado(
  client: pg.PoolClient,
  opts: {
    tenantId: string;
    entityId: string;
    preRegistrationId: string;
    approvedLines: ApprovedLine[];
    approvedDescription: string;
    accountIdByCode: Map<string, string>;
    userId: string;
    /**
     * The issuer RFC a person agreed to register, answering yes in
     * `mnemosine review`. Only the interactive review sets it; every
     * unattended door leaves it out, so for them 'preguntar' is 'rechazar'.
     */
    newVendorTaxId?: string;
  }
): Promise<ApprovedDraftBill> {
  const { entityId, preRegistrationId, userId } = opts;

  const locked = await client.query<Record<string, unknown>>(
    `SELECT p.*, x.cfdi_uuid AS x_cfdi_uuid, x.subtotal AS x_subtotal,
            COALESCE(x.descuento, 0) AS x_descuento, x.total AS x_total, x.metodo_pago AS x_metodo_pago
       FROM pre_registrations p
       JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = p.entity_id
      WHERE p.id = $1 AND p.entity_id = $2 AND p.document_type = 'bill'
        AND p.status IN ('ready', 'draft', 'error') AND p.bill_id IS NULL
      FOR UPDATE OF p`,
    [preRegistrationId, entityId]
  );
  const preReg = locked.rows[0];
  if (!preReg) {
    throw new AccountingError(
      'CFDI_ALREADY_BILLED',
      `The CFDI behind this draft (pre-registration ${preRegistrationId}) is no longer open: it was already ` +
        'turned into a bill, or it is not a received invoice. Nothing was posted; reject this draft.'
    );
  }
  const uuid = String(preReg.x_cfdi_uuid);
  // MNE-001-894: the approval reconciles the entry against the CFDI's own figures, so a CFDI in
  // another currency is asked first: refused, or converted when the approved entry is posted.
  // MNE-001-999: and one that substitutes a live bill, or applies an advance, would post the purchase twice.
  const related = await receivedRelationRefusal(client, preReg);
  if (related) throw related.error;
  const fx = await receivedFxOf(client, preReg);

  // Invariant 6: both forks are declared in pending-catalog.ts and read here.
  const policyCtx = { tenantId: opts.tenantId, entityId };
  const linesFrom = (await getPolicy(policyCtx, 'lineas_factura_desde', client)).value;
  if (linesFrom !== 'poliza' && linesFrom !== 'conceptos_cfdi') {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN',
      params: { policy: 'lineas_factura_desde', value: String(linesFrom), known: ['poliza', 'conceptos_cfdi'].join(' | ') },
    });
  }
  const unknownVendor = (await getPolicy(policyCtx, 'proveedor_desconocido_al_aprobar', client)).value;
  if (unknownVendor !== 'rechazar' && unknownVendor !== 'preguntar') {
    throw new AccountingError('POLICY_VALUE_UNKNOWN', {
      key: 'error.POLICY_VALUE_UNKNOWN',
      params: { policy: 'proveedor_desconocido_al_aprobar', value: String(unknownVendor), known: ['rechazar', 'preguntar'].join(' | ') },
    });
  }
  const answered = new Decimal((await getPolicy(policyCtx, 'cfdi_tolerancia_cuadre', client)).value || '0.01');
  const tolerance = answered.isNegative() ? new Decimal('0.01') : answered;

  // Which accounts play each role: every qualifier, plus the legacy code
  // fallback for entities seeded before account_roles existed.
  const byRole = new Map<string, Set<string>>();
  const add = (role: string, accountId: string) => {
    if (!byRole.has(role)) byRole.set(role, new Set());
    byRole.get(role)!.add(accountId);
  };
  const seeded = await client.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles WHERE entity_id = $1 AND role = ANY($2::text[])`,
    [entityId, RECONCILED_ROLES]
  );
  for (const r of seeded.rows) add(r.role, r.account_id);
  for (const [role, id] of await cuentasPorRol(client, entityId, RECONCILED_ROLES)) add(role, id);
  const accountsOf = (...roles: string[]) => new Set(roles.flatMap((x) => [...(byRole.get(x) ?? [])]));
  const ap = accountsOf('cxp');
  const bank = accountsOf('banco');
  const vat = accountsOf('iva_acreditable', 'iva_pendiente_acreditar');
  const isrWithheld = accountsOf('isr_retenido_por_pagar');
  const vatWithheld = accountsOf('iva_retenido_por_pagar');
  const withRole = new Set([...ap, ...bank, ...vat, ...isrWithheld, ...vatWithheld]);

  const lines = opts.approvedLines.map((l) => ({
    ...l,
    accountId: opts.accountIdByCode.get(l.account_code) as string,
    dr: money(l.debit),
    cr: money(l.credit),
  }));
  const net = (accounts: Set<string>, side: 'debit' | 'credit'): Decimal =>
    lines
      .filter((l) => accounts.has(l.accountId))
      .reduce((s, l) => s.plus(side === 'debit' ? l.dr.minus(l.cr) : l.cr.minus(l.dr)), new Decimal(0));
  const expenses = lines.filter((l) => !withRole.has(l.accountId) && l.dr.gt(0));

  // THE CFDI RULES THE AMOUNTS. The taxes come from the XML's own summary node
  // (Comprobante/Impuestos, stored in tax_breakdown), which is what the issuer
  // declared in total; the per-concept breakdown can be absent.
  const summary = (preReg.tax_breakdown ?? {}) as Partial<CFDIParsed['impuestos']>;
  const toAp = net(ap, 'credit');
  const paid = toAp.isZero() && preReg.x_metodo_pago === 'PUE' && net(bank, 'credit').gt(0);
  // MNE-001-492: on cash-basis books the VAT sits in one role, as at the issued
  // door. Owed to vendors, PUE or PPD, it waits in iva_pendiente_acreditar for
  // the payment that releases it; paid in the entry itself, it is creditable
  // now, since no payment would ever release it from 1135.
  const vatRole = !(await entityUsesCashBasisIva(client, entityId))
    ? null
    : paid ? 'iva_acreditable' : 'iva_pendiente_acreditar';
  // `figure` stays in English in the error's details; `name` is the figure of the catalog.
  const figures: Array<{ figure: string; name: string; entry: Decimal; cfdi: Decimal; counted?: 'paid' | 'owed' }> = [
    {
      name: paid ? 'total_paid' : 'total_owed',
      figure: paid ? 'total (credit to bank, paid PUE)' : 'total (credit to accounts payable)',
      entry: paid ? net(bank, 'credit') : toAp,
      cfdi: money(preReg.x_total),
    },
    {
      name: 'vat',
      figure: 'transferred VAT',
      entry: net(vatRole ? accountsOf(vatRole) : vat, 'debit'),
      cfdi: sumTax(summary.traslados, '002'),
      ...(vatRole ? { counted: paid ? 'paid' as const : 'owed' as const } : {}),
    },
  ];
  // NOTE: the 'single' withholding layout (MNE-001-147) and entities seeded
  // before MNE-001-056 (2140) point both withholding roles at one account;
  // then only their sum can be checked, and it is. Every qualifier counts, so
  // the lease and fees ISR accounts of 'by_concept' are checked together.
  if ([...isrWithheld].some((id) => vatWithheld.has(id))) {
    figures.push({
      name: 'withheld',
      figure: 'withholdings (ISR + VAT, same account)',
      entry: net(new Set([...isrWithheld, ...vatWithheld]), 'credit'),
      cfdi: sumTax(summary.retenciones, '001').plus(sumTax(summary.retenciones, '002')),
    });
  } else {
    figures.push(
      { name: 'isr_withheld', figure: 'ISR withheld', entry: net(isrWithheld, 'credit'), cfdi: sumTax(summary.retenciones, '001') },
      { name: 'vat_withheld', figure: 'VAT withheld', entry: net(vatWithheld, 'credit'), cfdi: sumTax(summary.retenciones, '002') }
    );
  }
  figures.push({
    name: 'expenses',
    figure: 'subtotal minus discount (non-tax debits)',
    entry: expenses.reduce((s, l) => s.plus(l.dr), new Decimal(0)),
    cfdi: money(preReg.x_subtotal).minus(money(preReg.x_descuento)),
  });
  const mismatches = figures.filter((c) => c.entry.minus(c.cfdi).abs().gt(tolerance));
  if (mismatches.length > 0) {
    // What the CFDI's own total leaves apart. IEPS or a local tax does it, and this check asks for
    // neither. It is no proof that no draft fits: the tolerance is per figure, so two of them can
    // absorb a remainder that is above it.
    const other = money(preReg.x_total)
      .plus(sumTax(summary.retenciones, '001')).plus(sumTax(summary.retenciones, '002'))
      .minus(money(preReg.x_subtotal)).plus(money(preReg.x_descuento)).minus(sumTax(summary.traslados, '002'));
    throw new AccountingError(
      'CFDI_RECONCILIATION_FAILED',
      {
        key: 'error.CFDI_RECONCILIATION_FAILED.received',
        params: {
          uuid, id: preReg.id as string, tolerance: tolerance.toFixed(2),
          other: other.abs().gt(tolerance) ? other.toFixed(2) : 'none',
        },
        lists: { figures: { join: '; ', items: mismatches.map((c) => ({
          key: 'error.CFDI_RECONCILIATION_FAILED.received_figure' as const,
          params: {
            figure: c.name, entry: c.entry.toFixed(2), cfdi: c.cfdi.toFixed(2),
            difference: c.entry.minus(c.cfdi).toFixed(2), counted: c.counted ?? 'no',
          },
        })) } },
      },
      { cfdi_uuid: uuid, figures: mismatches.map((c) => c.figure) }
    );
  }

  const concepts = Array.isArray(preReg.lines) ? (preReg.lines as LineWithSuggestion[]) : [];
  const regime = uniformVatColumns(concepts);
  const bases = spreadDeclaredBase(regime?.base ?? null, expenses.map((l) => l.dr));
  const rows = linesFrom === 'poliza'
    ? expenses.map((l, i): BillLineRow => ({
        line_number: i + 1,
        account_id: l.accountId,
        description: l.description ?? opts.approvedDescription,
        quantity: 1,
        unit_price: l.dr.toFixed(2),
        line_amount: l.dr.toFixed(2),
        tax_amount: 0,
        total_amount: l.dr.toFixed(2),
        // Only the Bases the CFDI declared are spread across the debits; the
        // debit itself is never taken as the base (WIT-01 on #418).
        factor_type: regime?.factor_type ?? 'tasa',
        tax_rate: regime?.tax_rate ?? null,
        acts_value: bases[i],
      }))
    : linesPerConcept(uuid, preReg.lines as LineWithSuggestion[], expenses);

  // A payment moves the bank at its own day's rate, which no CFDI states: in another currency the
  // approved entry credits the vendor, and `payment create` records the payment.
  if (fx && paid) {
    throw new AccountingError('CFDI_REQUIERE_DECISION', {
      key: 'error.CFDI_REQUIERE_DECISION.received_foreign_paid_draft',
      params: { uuid, currency: fx.currency },
    });
  }

  let bill: { billId: string; billNumber: string };
  try {
    bill = await insertarFacturaDePreRegistro(
      client,
      fx ? { ...preReg, exchange_rate: fx.rate } : preReg,
      userId,
      // The vendor is created only when the firm chose 'preguntar' and a
      // person said yes to THIS issuer, compared under the pre-registration
      // lock. Never a literal `false` here: criterion E0.3 counts that literal
      // to prove the two UNATTENDED branches deny it.
      { permitirProveedorNuevo: unknownVendor === 'preguntar' && consentsTo(opts.newVendorTaxId, preReg) },
      {
        subtotal: preReg.x_subtotal,
        taxAmount: billHeaderVat(preReg),
        totalAmount: preReg.x_total,
        amountDue: paid ? 0 : preReg.x_total,
        amountPaid: paid ? preReg.x_total : 0,
        status: paid ? 'paid' : 'posted',
      },
      () => rows
    );
  } catch (err) {
    if ((err as { code?: string }).code !== PROVEEDOR_NUEVO_SIN_AUTORIZAR) throw err;
    const suggested = ((err as ValidationError).details?.suggested_vendor ?? {}) as Record<string, unknown>;
    const rfc = String(suggested.tax_id ?? '');
    const name = String(suggested.company_name ?? '');
    const e = new ValidationError(
      `CFDI ${uuid} is issued by "${name}" (RFC ${rfc}), who is not in this ` +
        'entity\'s vendor catalog. Approving would create a bill against a vendor nobody registered. Register ' +
        `it with \`${vendorCreateCommand(name, rfc)}\` and approve again; the draft stays pending and ` +
        'nothing was posted.',
      'vendor_id',
      // Tells `mnemosine review` it may offer the registration: only when the
      // firm chose 'preguntar'. The offer names the RFC the yes is bound to.
      { suggested_vendor: suggested, register_on_approval: unknownVendor === 'preguntar' }
    );
    e.code = PROVEEDOR_NUEVO_SIN_AUTORIZAR;
    throw e;
  }

  return {
    ...bill,
    ...(fx
      ? {
          convert: (posted: DocumentCurrencyLine[]) =>
            convertedEntry(client, entityId, posted, posted.filter((l) => l.debit_amount !== null && !withRole.has(l.account_id)), fx, `Bill ${bill.billNumber}`),
        }
      : {}),
    async close(journalEntryId: string): Promise<void> {
      const linked = await client.query(
        `UPDATE bills SET journal_entry_id = $1, updated_at = NOW()
          WHERE id = $2 AND entity_id = $3 AND journal_entry_id IS NULL`,
        [journalEntryId, bill.billId, entityId]
      );
      // Approving the draft satisfies the pre-registration's own approval
      // requirement and records the reviewer (#318, question 6).
      const closed = await client.query(
        `UPDATE pre_registrations SET
           status = 'completed', result_type = 'bill', result_id = $1,
           bill_id = $1, journal_entry_id = $2, processed_at = NOW(), processed_by = $3,
           error_message = NULL,
           approval_status = CASE WHEN requires_approval THEN 'approved' ELSE approval_status END,
           approved_by = CASE WHEN requires_approval THEN $3::uuid ELSE approved_by END,
           approved_at = CASE WHEN requires_approval THEN NOW() ELSE approved_at END
          WHERE id = $4 AND entity_id = $5 AND status IN ('ready', 'draft', 'error') AND bill_id IS NULL`,
        [bill.billId, journalEntryId, userId, preRegistrationId, entityId]
      );
      const processed = await client.query(
        `UPDATE xml_documents SET processing_status = 'completed'
          WHERE id = $1 AND entity_id = $2 AND processing_status IS DISTINCT FROM 'completed'`,
        [preReg.xml_document_id, entityId]
      );
      if (linked.rowCount !== 1 || closed.rowCount !== 1 || processed.rowCount !== 1) {
        throw new AccountingError(
          'CFDI_ALREADY_BILLED',
          `CFDI ${uuid} changed while the draft was being approved; everything was rolled back.`
        );
      }
    },
  };
}

/**
 * The command the refusal prints, runnable as printed. Name AND RFC come from
 * a third party's XML, and a valid RFC may carry '&' (cfdi-parser's pattern),
 * which the shell would read as «run in the background». Both go through
 * single quotes, where the shell expands nothing; the one character left,
 * the quote itself, becomes '\'' (same rule as completion-command.ts
 * shellQuote).
 */
export function vendorCreateCommand(name: string, rfc: string): string {
  const q = (raw: string) => `'${raw.replace(/'/g, "'\\''")}'`;
  return `mnemosine vendor create ${q(name)} --tax-id ${q(rfc)}`;
}

/** Whether the RFC a person agreed to register is the issuer of this pre-registration. */
function consentsTo(taxId: string | undefined, preReg: Record<string, unknown>): boolean {
  const issuer = (preReg.suggested_vendor_data as { tax_id?: unknown } | null)?.tax_id;
  const norm = (v: unknown) => String(v ?? '').trim().toUpperCase();
  return taxId !== undefined && norm(taxId) !== '' && norm(taxId) === norm(issuer);
}

/**
 * The vendor `mnemosine review` may offer to register after a refused
 * approval: only when the refusal says the firm chose 'preguntar'. Null for
 * any other error, and for 'rechazar'.
 */
export function vendorToRegister(err: unknown): { name: string; rfc: string } | null {
  const e = err as { code?: string; details?: Record<string, unknown> } | null;
  if (e?.code !== PROVEEDOR_NUEVO_SIN_AUTORIZAR || e.details?.register_on_approval !== true) return null;
  const v = (e.details.suggested_vendor ?? {}) as Record<string, unknown>;
  const rfc = typeof v.tax_id === 'string' ? v.tax_id : '';
  return rfc ? { name: String(v.company_name ?? ''), rfc } : null;
}

/**
 * `lineas_factura_desde = conceptos_cfdi`: one bill line per CFDI concept, the
 * account taken from the approved entry ONLY when the entry splits one to one
 * with the concepts (same count, each concept's net amount matching a distinct
 * non-tax debit). Anything else is refused: never prorated.
 */
function linesPerConcept(
  uuid: string,
  concepts: LineWithSuggestion[],
  expenses: Array<{ accountId: string; dr: Decimal }>
): BillLineRow[] {
  const list = Array.isArray(concepts) ? concepts : [];
  const refuse = (why: string) =>
    new AccountingError(
      'BILL_LINES_DO_NOT_MATCH_CONCEPTS',
      `lineas_factura_desde = conceptos_cfdi needs the approved entry to split one to one with the ` +
        `${list.length} concept(s) of CFDI ${uuid}; ${why}. Approve with lineas_factura_desde = poliza, or ` +
        'correct the draft. Nothing was prorated and nothing was posted.'
    );
  if (list.length !== expenses.length) {
    throw refuse(`the entry has ${expenses.length} non-tax debit(s)`);
  }
  const free = [...expenses];
  return list.map((c, i) => {
    const amount = money(c.importe).minus(money(c.descuento));
    const k = free.findIndex((g) => g.dr.equals(amount));
    if (k < 0) throw refuse(`no debit of the entry is ${amount.toFixed(2)}, the amount of concept ${i + 1}`);
    const [match] = free.splice(k, 1);
    const tax = sumTax(c.impuestos?.traslados, '002');
    const { factor_type, tax_rate, acts_value } = vatColumnsOf(c.impuestos?.traslados);
    return {
      factor_type,
      tax_rate,
      acts_value,
      line_number: i + 1,
      account_id: match.accountId,
      description: c.descripcion,
      quantity: c.cantidad,
      unit_price: c.valor_unitario,
      line_amount: amount.toFixed(2),
      tax_amount: tax.toFixed(2),
      total_amount: amount.plus(tax).toFixed(2),
      tags: { clave_prod_serv: c.clave_prod_serv },
    };
  });
}

/**
 * Appends warnings to a REP's pre-registration being processed, never
 * replacing the ones it already holds. A warning that is saved nowhere is not
 * a warning. The status becomes `warnings` whenever the row then holds any,
 * also when this call adds none; a row with none keeps its status and NULL.
 */
export async function appendRepWarnings(
  entityId: string,
  preRegistrationId: string,
  warnings: string[]
): Promise<void> {
  const saved = await query(
    `UPDATE pre_registrations
        SET validation_warnings = CASE WHEN $3::jsonb = '[]'::jsonb THEN validation_warnings
                                       ELSE COALESCE(validation_warnings, '[]'::jsonb) || $3::jsonb END,
            validation_status = CASE WHEN $3::jsonb = '[]'::jsonb
                                      AND COALESCE(validation_warnings, '[]'::jsonb) = '[]'::jsonb
                                     THEN validation_status ELSE 'warnings' END
      WHERE id = $1 AND entity_id = $2 AND document_type = 'payment' AND status = 'processing'`,
    [preRegistrationId, entityId, JSON.stringify(warnings)]
  );
  if (saved.rowCount !== 1) {
    throw new AccountingError(
      'REP_WARNING_NOT_SAVED',
      `The warnings of payment receipt ${preRegistrationId} could not be saved: it is not a receipt of this entity being processed.`
    );
  }
}

/** El vocabulario de xml_documents.sat_validation_status al del clasificador. */
function mapearEstadoSat(
  estado: string | null
): 'vigente' | 'cancelado' | 'no_encontrado' | 'sin_validar' {
  switch (estado) {
    case 'valid': return 'vigente';
    case 'cancelled': return 'cancelado';
    case 'not_found': return 'no_encontrado';
    default: return 'sin_validar';
  }
}

/**
 * Rol contable → id de cuenta, dentro de la entidad.
 *
 * El rol manda. El código heredado (LEGACY_ROLE_CODES, expense-line-account.ts)
 * queda de red para las entidades sembradas antes de que existiera la capa
 * semántica, que todavía no han pasado por el relleno de account_roles (E1.1).
 */
async function cuentasPorRol(
  cliente: pg.PoolClient,
  entityId: string,
  roles: AccountRole[]
): Promise<Map<string, string>> {
  const porRol = new Map<string, string>();

  const r = await cliente.query<{ role: string; account_id: string }>(
    `SELECT role, account_id FROM account_roles
      WHERE entity_id = $1 AND qualifier IS NULL AND role = ANY($2::text[])`,
    [entityId, roles]
  );
  for (const fila of r.rows) porRol.set(fila.role, fila.account_id);

  const faltan = roles.filter((rol) => !porRol.has(rol));
  if (faltan.length === 0) return porRol;

  const codigos = faltan.map((rol) => LEGACY_ROLE_CODES[rol]).filter((c): c is string => !!c);
  if (codigos.length === 0) return porRol;

  const c = await cliente.query<{ id: string; code: string }>(
    `SELECT id, code FROM accounts WHERE entity_id = $1 AND code = ANY($2::text[])`,
    [entityId, codigos]
  );
  const porCodigo = new Map(c.rows.map((x) => [x.code, x.id]));
  for (const rol of faltan) {
    const id = porCodigo.get(LEGACY_ROLE_CODES[rol] as string);
    if (id) porRol.set(rol, id);
  }
  return porRol;
}
