import { createHash } from 'node:crypto';
import type pg from 'pg';
import Decimal from 'decimal.js';
import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction } from '../database/connection.js';
import { createJournalEntry, attestEntryAsync } from '../services/accounting/posting.js';
import { actingAs } from '../services/audit/audit-log.js';
import { resolveLineOrigins, type OriginLine } from '../services/accounting/journal-entry-service.js';
import { JournalEntryType } from '../types/index.js';
import { matchApproval, onlyAPersonApproves, type MatchApprovalOpts } from './approval-policy.js';
import { registrarFacturaDeBorradorAprobado } from '../services/xml-ingestion/pre-registration-service.js';
import { registerInvoiceFromApprovedDraft } from '../services/xml-ingestion/issued-invoice-approval.js';
import {
  PAY_RUN_PAYMENT_SOURCE,
  linkPayRunEntry,
  payRunOfDraft,
  payRunPaymentOfDraft,
} from '../services/payroll/common/pay-run-entry-link.js';
import { requirePtuRunTies } from '../services/payroll/mx/ptu-run.js';
import { yearEndPeriodOfDraft } from '../services/accruals/income-tax-provision-link.js';
import { yearEndCountPeriodOfDraft } from '../services/inventory/year-end-count-link.js';
import { assetOfDisposalDraft, closeDisposedAsset, type DisposalSale } from '../services/assets/asset-disposal-link.js';
import { closeCancelledSchedule, scheduleOfCancellationDraft } from '../services/accruals/schedule-cancellation-link.js';
import { itemOfRecostDraft, settleApprovedRecost, type RecostLine } from '../services/inventory/movement-ledger.js';
import { itemOfCountDraft, settleApprovedCount, type CountedUnits } from '../services/inventory/count-link.js';
import { itemOfNrvDraft, settleApprovedNrv, type CapturedNrv } from '../services/inventory/nrv-link.js';
import { IVA_SETTLEMENT_SOURCE, isIvaSettlementDraft } from '../services/fiscal/iva-settlement-link.js';
import {
  sujetoAutenticado,
  decidirSujeto,
  autenticacionExigida,
  avisarIdentidadDeclarada,
} from '../auth/sujeto-activo.js';
import { config } from '../config/index.js';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors.js';
import type { AgentContext } from './context.js';
import type { Consulted } from './tools/observer.js';

// ============================================================
// AI DRAFT SERVICE
// The AI creates drafts (ai_drafts); a human approves them with
// `mnemosine review`, which creates and posts the real journal
// entry via createJournalEntry (all engine validations apply).
// ============================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DraftLine {
  account_code: string;
  debit?: number;
  credit?: number;
  description?: string;
  /**
   * MNE-001-1025 · the line's foreign origin, as `entry create` states it
   * (MNE-001-864): the three together or none, and debit/credit IS
   * foreign_amount × exchange_rate at the functional minor unit.
   */
  currency?: string;
  foreign_amount?: number;
  exchange_rate?: number;
}

/** The three origin fields of a draft line, in the order the hash and the diff name them. */
const ORIGIN_FIELDS = ['currency', 'foreign_amount', 'exchange_rate'] as const;
const hasOrigin = (l: DraftLine): boolean => ORIGIN_FIELDS.some((k) => l?.[k] != null);
/** An origin field as text, the same for the hash, the diff and the check: 18.5 and 18.50 are one rate. */
const originText = (v: unknown): string | null => (v == null ? null : typeof v === 'string' ? v : JSON.stringify(v));

/** A draft line in the shape of MNE-001-864's check, its amount as it will post (2 decimals). */
function originLine(l: DraftLine): OriginLine {
  return {
    debit: normalizedAmount(l.debit) ?? undefined,
    credit: normalizedAmount(l.credit) ?? undefined,
    currency: originText(l.currency),
    foreign_amount: originText(l.foreign_amount),
    exchange_rate: originText(l.exchange_rate),
  };
}

export interface DraftPayload {
  entry_date: string;
  description: string;
  reference?: string;
  lines: DraftLine[];
  /** A sale's proceeds and their account; written only by `asset dispose` (MNE-001-879 part 3). */
  sale?: DisposalSale;
  /** The movements a re-costing draft corrects; written only by the inventory movement writer (MNE-001-1205). */
  recost?: RecostLine[];
  /** The units a physical count found; written only by `inventory count record` (MNE-001-1211). */
  count?: CountedUnits;
  /** The net realizable value a person captured; written only by `inventory nrv record` (MNE-001-1212). */
  nrv?: CapturedNrv;
}

export interface DraftRow {
  id: string;
  entity_id: string;
  status: 'pending_review' | 'approved' | 'rejected';
  payload: DraftPayload;
  ai_confidence: string;
  ai_reasoning: string;
  ai_model: string;
  user_request: string | null;
  journal_entry_id: string | null;
  review_notes: string | null;
  reviewed_by: string | null;
  created_at: Date;
  /** The CFDI pre-registration the SYSTEM linked this draft to at ingest (#318); null otherwise. */
  pre_registration_id?: string | null;
  /** Filled by listDrafts/getDraft from the link; null for an unlinked draft. */
  origin?: DraftOrigin | null;
}

/**
 * THE CFDI A DRAFT WAS PROPOSED FOR (#318). Approving a linked draft creates
 * the vendor bill from this CFDI, so the approval is bound to it as well: the
 * three identifying fields enter the canonical hash. The rest is display only.
 */
export interface DraftOrigin {
  pre_registration_id: string;
  cfdi_uuid: string | null;
  xml_hash: string | null;
  issuer_rfc?: string | null;
  issuer_name?: string | null;
  payment_method?: string | null;
  total?: string | null;
  /** ING-3 (#320): 'invoice' when the entity issued the CFDI; approving then creates the AR invoice. */
  document_type?: string | null;
  receiver_rfc?: string | null;
  receiver_name?: string | null;
}

/**
 * Draft columns plus its CFDI origin. Both joins are entity-scoped on the
 * draft's own entity: a link can never surface another entity's CFDI.
 */
const DRAFT_SELECT = `SELECT d.id, d.entity_id, d.status, d.payload, d.ai_confidence, d.ai_reasoning,
        d.ai_model, d.user_request, d.journal_entry_id, d.review_notes, d.reviewed_by, d.created_at,
        d.pre_registration_id, x.cfdi_uuid AS origin_cfdi_uuid, x.xml_hash AS origin_xml_hash,
        x.emisor_rfc AS origin_issuer_rfc, x.emisor_nombre AS origin_issuer_name,
        x.metodo_pago AS origin_payment_method, x.total::text AS origin_total,
        p.document_type AS origin_document_type, x.receptor_rfc AS origin_receiver_rfc,
        x.receptor_nombre AS origin_receiver_name
   FROM ai_drafts d
   LEFT JOIN pre_registrations p ON p.id = d.pre_registration_id AND p.entity_id = d.entity_id
   LEFT JOIN xml_documents x ON x.id = p.xml_document_id AND x.entity_id = d.entity_id`;

type DraftSqlRow = DraftRow & Record<`origin_${string}`, string | null>;

function withOrigin(row: DraftSqlRow): DraftRow {
  const { origin_cfdi_uuid, origin_xml_hash, origin_issuer_rfc, origin_issuer_name,
    origin_payment_method, origin_total, origin_document_type, origin_receiver_rfc,
    origin_receiver_name, ...draft } = row;
  return {
    ...draft,
    origin: row.pre_registration_id
      ? {
          pre_registration_id: row.pre_registration_id,
          cfdi_uuid: origin_cfdi_uuid ?? null,
          xml_hash: origin_xml_hash ?? null,
          issuer_rfc: origin_issuer_rfc ?? null,
          issuer_name: origin_issuer_name ?? null,
          payment_method: origin_payment_method ?? null,
          total: origin_total ?? null,
          document_type: origin_document_type ?? null,
          receiver_rfc: origin_receiver_rfc ?? null,
          receiver_name: origin_receiver_name ?? null,
        }
      : null,
  };
}

/**
 * Un importe TAL Y COMO POSTEARÁ (2 decimales), o null cuando no es un número
 * usable. Vive fuera de canonicalDraftHash porque el DIFF modelo-vs-humano
 * tiene que normalizar EXACTAMENTE igual que el hash: si el diff viera un
 * cambio donde el hash no lo ve —o al revés— «esta corrección no cambia nada»
 * y «el contenido cambió tras la revisión» dejarían de ser la misma verdad.
 */
function normalizedAmount(v: number | undefined | null): string | null {
  return v !== undefined && v !== null && typeof v === 'number' && Number.isFinite(v)
    ? new Decimal(v).toDecimalPlaces(2).toFixed(2)
    : null;
}

/**
 * Canonical sha256 (hex) of a draft payload: fixed alphabetical key
 * order, amounts normalized to 2-decimal strings (10000, 10000.0 and
 * "what will post" all hash alike), absent optionals as null. The
 * reviewer approves THIS content — approveDraft recomputes the hash
 * from the payload read under the row lock and aborts on mismatch,
 * closing the TOCTOU window between human review and posting.
 */
export function canonicalDraftHash(payload: DraftPayload, origin?: DraftOrigin | null): string {
  const amount = normalizedAmount;
  // `origin` is added ONLY for a draft linked to a CFDI, and between `lines`
  // and `reference` to keep the alphabetical order: every unlinked draft (and
  // reconciliation-service's use of this function) hashes byte-identically.
  const canonical = {
    description: payload.description ?? null,
    entry_date: payload.entry_date ?? null,
    // MNE-001-1025: the origin enters ONLY for a line that states one, in its
    // alphabetical place, so every draft without one hashes byte-identically.
    lines: (Array.isArray(payload.lines) ? payload.lines : []).map((l) => ({
      account_code: l.account_code ?? null,
      credit: amount(l.credit),
      ...(hasOrigin(l) ? { currency: originText(l.currency) } : {}),
      debit: amount(l.debit),
      description: l.description ?? null,
      ...(hasOrigin(l) ? { exchange_rate: originText(l.exchange_rate), foreign_amount: originText(l.foreign_amount) } : {}),
    })),
    ...(origin
      ? {
          origin: {
            cfdi_uuid: origin.cfdi_uuid ?? null,
            pre_registration_id: origin.pre_registration_id,
            xml_hash: origin.xml_hash ?? null,
          },
        }
      : {}),
    reference: payload.reference ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Una línea del borrador, dicha en una frase, para el diff de altas y bajas. */
function describeLine(l: DraftLine): string {
  const d = normalizedAmount(l?.debit);
  const c = normalizedAmount(l?.credit);
  const side = d !== null ? `debit ${d}` : c !== null ? `credit ${c}` : 'no amount';
  return `${l?.account_code ?? '(no account)'} ${side}`;
}

/**
 * EL DATO MÁS VALIOSO DEL PRODUCTO: qué propuso el modelo y qué aprobó el
 * humano. Devuelve una línea por diferencia, vacío si no hay ninguna.
 *
 * Compara EXACTAMENTE los mismos campos, y con la misma normalización, que
 * canonicalDraftHash. Esa equivalencia es una propiedad, no una casualidad:
 * `diff vacío` ⟺ `mismo hash`. Si el diff normalizara de más —recortando
 * espacios de una descripción, digamos— habría correcciones que cambian el
 * hash y no aparecen en ninguna nota: la corrección se registraría vacía y la
 * pista de por qué el asiento posteado no es el propuesto se perdería.
 */
export function diffDraftPayloads(proposed: DraftPayload, approved: DraftPayload): string[] {
  const cambios: string[] = [];
  const muestra = (v: string | null): string => (v === null ? '(none)' : `"${v}"`);

  for (const field of ['entry_date', 'description', 'reference'] as const) {
    const antes = proposed?.[field] ?? null;
    const despues = approved?.[field] ?? null;
    if (antes !== despues) cambios.push(`${field}: ${muestra(antes)} → ${muestra(despues)}`);
  }

  const antes = Array.isArray(proposed?.lines) ? proposed.lines : [];
  const despues = Array.isArray(approved?.lines) ? approved.lines : [];
  for (let i = 0; i < Math.max(antes.length, despues.length); i++) {
    const n = i + 1;
    const a = antes[i];
    const b = despues[i];
    if (a && !b) {
      cambios.push(`line ${n}: removed (${describeLine(a)})`);
      continue;
    }
    if (!a && b) {
      cambios.push(`line ${n}: added (${describeLine(b)})`);
      continue;
    }
    if (!a || !b) continue;
    if ((a.account_code ?? null) !== (b.account_code ?? null)) {
      cambios.push(
        `line ${n} account_code: ${muestra(a.account_code ?? null)} → ${muestra(b.account_code ?? null)}`
      );
    }
    for (const side of ['debit', 'credit'] as const) {
      const x = normalizedAmount(a[side]);
      const y = normalizedAmount(b[side]);
      if (x !== y) cambios.push(`line ${n} ${side}: ${x ?? '(none)'} → ${y ?? '(none)'}`);
    }
    if ((a.description ?? null) !== (b.description ?? null)) {
      cambios.push(
        `line ${n} description: ${muestra(a.description ?? null)} → ${muestra(b.description ?? null)}`
      );
    }
    for (const field of ORIGIN_FIELDS) {
      const x = originText(a[field]);
      const y = originText(b[field]);
      const show = (v: string | null) => (field === 'currency' ? muestra(v) : v ?? '(none)');
      if (x !== y) cambios.push(`line ${n} ${field}: ${show(x)} → ${show(y)}`);
    }
  }
  return cambios;
}

/** Tope del trozo de descripción que un precedente hereda del borrador. */
const PRECEDENT_SITUATION_MAX = 120;

/** La regla y el criterio que un rechazo PROPONE sembrar. */
export interface RejectionPrecedent {
  rule: string;
  criterion: string;
}

/**
 * EL RECHAZO QUE PODRÍA ENSEÑAR — y que por sí solo no enseña nada.
 *
 * Esto sólo REDACTA la propuesta: la situación sale del borrador rechazado y
 * el criterio es el motivo que el humano escribió. Nada se siembra aquí. La
 * siembra es teachMemory, y sólo la ejecuta el bucle de revisión cuando el
 * revisor contesta que sí, atribuida a él. Un precedente que naciera de un
 * rechazo sin ese sí sería el sistema aprendiendo por su cuenta.
 *
 * NO lleva `topic` a propósito: buildMemoryDigest imprime `topic ?? question`,
 * así que un topic común («draft-rejection») colapsaría TODOS los precedentes
 * sembrados así a la misma línea del digest y el modelo perdería justo lo que
 * distingue un rechazo de otro — la situación.
 */
export function rejectionPrecedent(draft: DraftRow, reason: string): RejectionPrecedent {
  // El payload es JSONB: llega lo que el modelo escribió, no lo que el tipo
  // promete. Nada de esto puede reventar el bucle de revisión.
  const p: Partial<DraftPayload> = draft?.payload ?? {};
  // Una sola línea: `question` viaja al digest, donde una fila es una línea.
  const unaLinea = (s: string): string => s.replace(/\s+/g, ' ').trim();

  let situacion = unaLinea(typeof p.description === 'string' ? p.description : '');
  if (situacion.length > PRECEDENT_SITUATION_MAX) {
    situacion = situacion.slice(0, PRECEDENT_SITUATION_MAX - 1) + '…';
  }
  const codes = [
    ...new Set(
      (Array.isArray(p.lines) ? p.lines : [])
        .map((l) => (typeof l?.account_code === 'string' ? l.account_code.trim() : ''))
        .filter((c) => c !== '')
    ),
  ];
  const cabeza = situacion !== '' ? `A draft like "${situacion}"` : 'A draft with no description';
  return {
    rule: codes.length > 0 ? `${cabeza}, posting to ${codes.join(', ')}` : cabeza,
    criterion: unaLinea(reason),
  };
}

export interface DraftValidation {
  errors: string[];
  totalDebits: Decimal;
  totalCredits: Decimal;
  accountIdByCode: Map<string, string>;
  /** MNE-001-1025: the engine's four FX columns of each line that states an origin, by line index. */
  originByLine: Map<number, Awaited<ReturnType<typeof resolveLineOrigins>>[number]>;
}

/**
 * Structural + catalog validation of a draft payload. The definitive
 * validation happens again inside createJournalEntry at approval time;
 * this pass exists so the AI gets immediate, actionable feedback.
 */
export async function validateDraftPayload(
  entityId: string,
  payload: DraftPayload,
  /** The draft is bound to a CFDI (#318): its lines state no origin of their own. */
  opts: { linkedToCfdi?: boolean } = {}
): Promise<DraftValidation> {
  const errors: string[] = [];
  const originByLine: DraftValidation['originByLine'] = new Map();
  let totalDebits = new Decimal(0);
  let totalCredits = new Decimal(0);

  if (!DATE_RE.test(payload.entry_date)) {
    errors.push(`entry_date "${payload.entry_date}" is not in YYYY-MM-DD format`);
  } else if (Number.isNaN(new Date(payload.entry_date).getTime())) {
    errors.push(`entry_date "${payload.entry_date}" is not a valid date`);
  }
  if (!payload.description?.trim()) {
    errors.push('description is required');
  }
  if (!Array.isArray(payload.lines) || payload.lines.length < 2) {
    errors.push('The journal entry needs at least 2 lines');
  }

  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  const errorsBeforeLines = errors.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const n = i + 1;

    // The payload is JSONB written by the model (or any future producer):
    // defend against missing codes and non-numeric amounts, which would
    // otherwise crash rendering/approval further down.
    if (typeof line.account_code !== 'string' || !line.account_code.trim()) {
      errors.push(`Line ${n}: account_code is required`);
      continue;
    }
    const hasDebit = line.debit !== undefined && line.debit !== null;
    const hasCredit = line.credit !== undefined && line.credit !== null;

    if (hasDebit === hasCredit) {
      errors.push(`Line ${n}: must have exactly one of debit or credit`);
      continue;
    }
    if ((hasDebit && typeof line.debit !== 'number') || (hasCredit && typeof line.credit !== 'number')) {
      errors.push(`Line ${n}: the amount must be numeric`);
      continue;
    }
    // Validate the amount AS IT WILL POST (2 decimals): 0.004 rounds to 0.00
    // and would trip the engine's positive-amount rule at approval.
    const amount = new Decimal(hasDebit ? line.debit! : line.credit!).toDecimalPlaces(2);
    if (amount.lessThanOrEqualTo(0)) {
      errors.push(`Line ${n}: the amount must be positive (rounded to 2 decimals)`);
      continue;
    }
    if (hasDebit) totalDebits = totalDebits.plus(amount);
    else totalCredits = totalCredits.plus(amount);
    // MNE-001-894 converts a CFDI's lines with the CFDI's currency and rate:
    // the approval would overwrite an origin stated here and convert the amount twice.
    if (opts.linkedToCfdi && hasOrigin(line)) {
      errors.push(`Line ${n}: a draft for a CFDI takes its currency from the CFDI; state no currency, foreign_amount or exchange_rate`);
    }
  }
  const linesWellFormed = errors.length === errorsBeforeLines;

  // Exact equality on the rounded amounts: journal_entries has a CHECK of
  // total_debits = total_credits on posting — a tolerance here would accept
  // drafts that can never post.
  if (!totalDebits.equals(totalCredits)) {
    errors.push(
      `The journal entry does not balance: debits ${totalDebits.toFixed(2)} vs credits ${totalCredits.toFixed(2)}`
    );
  }

  // A draft for a date without an open fiscal period can never be approved —
  // fail fast so the AI can propose a different date instead of stranding it.
  if (DATE_RE.test(payload.entry_date)) {
    const period = await query<{ id: string }>(
      `SELECT id FROM fiscal_periods
       WHERE entity_id = $1 AND start_date <= $2 AND end_date >= $2
         AND status NOT IN ('hard_close', 'locked')
       LIMIT 1`,
      [entityId, payload.entry_date]
    );
    if (period.rows.length === 0) {
      errors.push(
        `There is no open fiscal period for the date ${payload.entry_date}; the journal entry could not be posted`
      );
    }
  }

  // Resolve account codes against the entity's catalog
  const codes = [...new Set(lines.map((l) => l.account_code).filter((c) => typeof c === 'string' && c.trim()))];
  const accountIdByCode = new Map<string, string>();
  if (codes.length > 0) {
    const placeholders = codes.map((_, i) => `$${i + 2}`).join(',');
    const result = await query<{
      id: string; code: string; is_active: boolean; is_header: boolean; allow_manual_entries: boolean;
    }>(
      `SELECT id, code, is_active, is_header, allow_manual_entries
       FROM accounts WHERE entity_id = $1 AND code IN (${placeholders})`,
      [entityId, ...codes]
    );
    const byCode = new Map(result.rows.map((a) => [a.code, a]));
    for (const code of codes) {
      const acct = byCode.get(code);
      if (!acct) {
        errors.push(`Account "${code}" does not exist in this entity's chart of accounts`);
      } else if (!acct.is_active) {
        errors.push(`Account "${code}" is inactive`);
      } else if (acct.is_header) {
        errors.push(`Account "${code}" is a grouping (header) account; use a detail account`);
      } else if (!acct.allow_manual_entries) {
        errors.push(`Account "${code}" does not accept manual journal entries`);
      } else {
        accountIdByCode.set(code, acct.id);
      }
    }
  }

  // MNE-001-1025: the origin of a line is judged by MNE-001-864's own check,
  // the one `entry create` runs, on the amounts as they will post; the engine
  // checks it again when the draft is approved. A draft with no origin reads nothing.
  if (linesWellFormed && lines.some(hasOrigin)) {
    try {
      const columns = await resolveLineOrigins(entityId, lines.map(originLine));
      columns.forEach((c, i) => { if (c.currency_code) originByLine.set(i, c); });
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      errors.push(err.message);
    }
  }

  return { errors, totalDebits, totalCredits, accountIdByCode, originByLine };
}

export interface CreateDraftInput {
  payload: DraftPayload;
  confidence: number;
  reasoning: string;
  model: string;
  userRequest?: string;
  /**
   * The CFDI pre-registration this draft is proposed for (#318). Set by the
   * ingest pipeline through the session, never by the model; the row is born
   * with it, so there is no moment in which the draft is approvable unbound.
   */
  preRegistrationId?: string;
  /**
   * What the agent's tools had returned when it proposed this (MNE-001-1263).
   * Set by the draft tool from the record of the turn, never by the model.
   * Absent for an engine: the row then says it was not kept.
   */
  consulted?: Consulted;
}

export async function createDraft(
  ctx: Pick<AgentContext, 'tenantId' | 'entityId'>,
  input: CreateDraftInput,
  /**
   * The caller's transaction, when the draft must be born under a lock the
   * caller holds (a pay run's entry, MNE-001-069): the INSERT then commits or
   * rolls back with the caller's own checks.
   */
  client?: pg.PoolClient
): Promise<{ id: string; totalDebits: string; totalCredits: string }> {
  const validation = await validateDraftPayload(ctx.entityId, input.payload, {
    linkedToCfdi: Boolean(input.preRegistrationId),
  });
  if (validation.errors.length > 0) {
    throw new DraftValidationError(validation.errors);
  }

  const id = uuidv4();
  // The link, when there is one, must point at a pre-registration of THIS
  // entity: the row is inserted only if it does, so a stale or foreign id
  // can never produce a draft bound to another entity's CFDI.
  const inserted = await (client ? client.query.bind(client) : query)(
    `INSERT INTO ai_drafts (
      id, tenant_id, entity_id, draft_type, status, payload,
      ai_confidence, ai_reasoning, ai_model, user_request, pre_registration_id, consulted
    )
    SELECT $1, $2, $3, 'journal_entry', 'pending_review', $4::jsonb, $5, $6, $7, $8, $9::uuid, $10::jsonb
     WHERE $9::uuid IS NULL
        OR EXISTS (SELECT 1 FROM pre_registrations WHERE id = $9::uuid AND entity_id = $3)`,
    [
      id, ctx.tenantId, ctx.entityId,
      JSON.stringify(input.payload),
      input.confidence.toFixed(2), input.reasoning, input.model,
      input.userRequest ?? null,
      input.preRegistrationId ?? null,
      input.consulted ? JSON.stringify(input.consulted) : null,
    ]
  );
  if (inserted.rowCount !== 1) {
    throw new Error(`The CFDI pre-registration ${input.preRegistrationId} does not belong to this entity`);
  }

  return {
    id,
    totalDebits: validation.totalDebits.toFixed(2),
    totalCredits: validation.totalCredits.toFixed(2),
  };
}

export class DraftValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Invalid draft:\n- ${errors.join('\n- ')}`);
    this.name = 'DraftValidationError';
  }
}

export async function listDrafts(
  ctx: AgentContext,
  status?: DraftRow['status'],
  opts?: { limit?: number; newestFirst?: boolean }
): Promise<DraftRow[]> {
  const conditions = ['d.entity_id = $1'];
  const params: unknown[] = [ctx.entityId];
  if (status) {
    conditions.push('d.status = $2');
    params.push(status);
  }
  const order = opts?.newestFirst ? 'DESC' : 'ASC';
  const limit = opts?.limit ? ` LIMIT ${Math.max(1, Math.floor(opts.limit))}` : '';
  const result = await query<DraftSqlRow>(
    `${DRAFT_SELECT}
     WHERE ${conditions.join(' AND ')}
     ORDER BY d.created_at ${order}${limit}`,
    params
  );
  return result.rows.map(withOrigin);
}

export async function getDraft(ctx: AgentContext, draftId: string): Promise<DraftRow | null> {
  const result = await query<DraftSqlRow>(
    `${DRAFT_SELECT} WHERE d.id = $1 AND d.entity_id = $2`,
    [draftId, ctx.entityId]
  );
  return result.rows[0] ? withOrigin(result.rows[0]) : null;
}

export interface Reviewer {
  userId: string;
  email: string;
}

/**
 * QUIÉN FIRMA ESTA ESCRITURA (G3).
 *
 * `journal_entries.created_by` es un UUID de `users`, y de ahí el hecho
 * pasa a `audit_log.user_id`, que no se puede reescribir (033). Así que
 * lo que decida esta función queda certificado para siempre.
 *
 * Hasta este tramo lo decidía `--user <correo>` y nada más: la bandera
 * que teclea quien ejecuta el comando. Ahora la identidad la trae la
 * sesión OIDC —que existía completa y no consumía nadie— y `--user`
 * queda reducida a lo único que puede hacer honestamente: RESTRINGIR.
 * Nombrarte a ti mismo se acepta; nombrar a otro se rechaza.
 *
 * Sin proveedor de identidad configurado, la bandera sigue siendo la
 * única identidad que hay y el comportamiento no cambia — pero lo dice
 * (`avisarIdentidadDeclarada`) en vez de callárselo.
 *
 * NO la use quien ya sabe a quién atribuir por otra vía: la aprobación
 * por política atribuye al humano que la concedió y para eso está
 * `resolvePolicyGrantor`, que no autentica porque el otorgante no es
 * quien está delante de la terminal.
 *
 * `flag` is the option the person typed `email` in, for the messages:
 * `audit list --user` already means whose rows, so there it is `--as`.
 */
export async function resolveReviewer(tenantId: string, email?: string, flag = '--user'): Promise<Reviewer> {
  const sesion = await sujetoAutenticado();
  const elegido = decidirSujeto(sesion, email, {
    exigeAutenticacion: autenticacionExigida(),
    flag,
  });

  if (!elegido.autenticado && email) {
    avisarIdentidadDeclarada(email, flag);
  }

  // Con sesión se busca primero por el `sub` del proveedor, que no
  // cambia: el correo sí puede cambiar en el IdP, y atar la atribución a
  // un dato mutable es cómo se pierde el rastro de una persona que se
  // casó o cambió de dominio. El correo queda como respaldo para la
  // identidad todavía no vinculada, que es lo que hace el alta JIT.
  if (elegido.subject) {
    const porIdentidad = await query<{ id: string; email: string }>(
      `SELECT u.id, u.email FROM identities i
       JOIN users u ON u.id = i.user_id
       WHERE i.provider = $1 AND i.subject = $2
         AND u.tenant_id = $3 AND u.is_active = true
       LIMIT 1`,
      [config.auth.provider, elegido.subject, tenantId]
    );
    if (porIdentidad.rows.length > 0) {
      return { userId: porIdentidad.rows[0].id, email: porIdentidad.rows[0].email };
    }
  }

  if (elegido.email) {
    return usuarioActivoPorCorreo(tenantId, elegido.email, elegido.autenticado);
  }

  return unicoUsuarioActivo(tenantId, flag);
}

/**
 * El humano que concedió una política de auto-aprobación.
 *
 * NO pasa por la sesión, y es deliberado: el otorgante es a quien la
 * política atribuye, no quien está ejecutando el comando —de hecho lo
 * normal es que no haya nadie ejecutando nada—. Someterlo a la regla de
 * `--user` haría que ninguna política aprobara nunca mientras hubiera
 * una sesión abierta de otra persona.
 */
export async function resolvePolicyGrantor(tenantId: string, email: string): Promise<Reviewer> {
  return usuarioActivoPorCorreo(tenantId, email, false);
}

async function usuarioActivoPorCorreo(
  tenantId: string,
  email: string,
  autenticado: boolean
): Promise<Reviewer> {
  const result = await query<{ id: string; email: string }>(
    `SELECT id, email FROM users
     WHERE tenant_id = $1 AND is_active = true AND email = $2
     LIMIT 1`,
    [tenantId, email]
  );
  if (result.rows.length === 0) {
    // Con sesión el mensaje es otro problema: te autenticaste bien y no
    // tienes fila en este inquilino. Decir «no existe ese usuario» ahí
    // manda a buscar un error de tecleo que no hay.
    throw new Error(
      autenticado
        ? `Tu sesión (${email}) está verificada pero no corresponde a ningún usuario activo de este inquilino; un administrador tiene que darte de alta`
        : `No active user with email ${email} exists in this tenant`
    );
  }
  return { userId: result.rows[0].id, email: result.rows[0].email };
}

async function unicoUsuarioActivo(tenantId: string, flag: string): Promise<Reviewer> {
  const result = await query<{ id: string; email: string }>(
    `SELECT id, email FROM users
     WHERE tenant_id = $1 AND is_active = true
     ORDER BY created_at ASC LIMIT 2`,
    [tenantId]
  );
  if (result.rows.length === 0) {
    throw new Error('There are no active users in this tenant to attribute the review to');
  }
  if (result.rows.length > 1) {
    throw new Error(
      flag === '--user'
        ? 'There are multiple active users in this tenant; specify the reviewer with --user <email> to attribute the journal entry correctly'
        : `There are multiple active users in this tenant; say which one you are with ${flag} <email>`
    );
  }
  return { userId: result.rows[0].id, email: result.rows[0].email };
}

/**
 * Approve a pending draft: creates AND posts the real journal entry through
 * the accounting engine (fiscal period lookup, balance, account and period
 * validations all apply), then marks the draft approved.
 *
 * Runs as ONE transaction with a row lock on the draft: a concurrent
 * approver blocks on FOR UPDATE, then sees a non-pending status and errors —
 * and a failure anywhere rolls back both the posted entry and the draft
 * update, so a draft can never end up pending with an entry already posted.
 *
 * `expectedHash` binds the approval to exact content: pass the
 * canonicalDraftHash computed when the payload was SHOWN to the reviewer;
 * if the payload read under the row lock hashes differently, the content
 * drifted between review and approval and the approval is invalidated.
 *
 * `correction` es corregir-y-aprobar: lo que se postea es la versión del
 * HUMANO, no la del modelo. Ver DraftCorrection.
 *
 * `newVendor` is a person's yes to registering the CFDI issuer (#318, PR1b).
 * Only the interactive `mnemosine review` passes it, after asking; the
 * threshold auto-post, the REST route and the onboarding never do, and the
 * policy path cannot reach this parameter at all.
 */
export async function approveDraft(
  ctx: AgentContext,
  draftId: string,
  reviewer: Reviewer,
  notes?: string,
  expectedHash?: string,
  correction?: DraftCorrection,
  newVendor?: NewVendorConsent
): Promise<{ entryId: string; entryNumber: string }> {
  return approveDraftInternal(ctx, draftId, reviewer, notes, expectedHash, reviewer.email, correction, newVendor);
}

/**
 * A reviewer's yes to «register vendor X (RFC Y)?», bound to the RFC they were
 * shown. Honored only when `proveedor_desconocido_al_aprobar` is 'preguntar'
 * and the RFC is the issuer of the CFDI read under the lock.
 */
export interface NewVendorConsent {
  taxId: string;
}

/**
 * CORREGIR-Y-APROBAR. Un revisor que arregla una cuenta y aprueba está
 * enseñando, y hasta hoy ese gesto no existía: sólo aprobar tal cual o vetar.
 *
 * Las dos garantías que NO puede romper:
 *
 *  1. `basedOnHash` es el hash del borrador que el revisor VIO antes de
 *     editar, y approveDraftInternal lo compara con el payload leído BAJO EL
 *     CERROJO. Editar no afloja la detección de deriva: si otra sesión tocó
 *     el borrador mientras el humano escribía, la corrección se apoyaba en
 *     una versión que ya no existe y la aprobación se invalida.
 *  2. `approved_content_hash` pasa a ser el hash de ESTE payload —lo que el
 *     humano realmente aprobó—, no el de la propuesta del modelo. Dejarlo en
 *     el viejo haría que la columna jurara que el humano consintió un
 *     contenido que él mismo tachó: la garantía rota EN SILENCIO.
 *
 * `ai_drafts.payload` NO se reescribe: sigue siendo lo que propuso el modelo,
 * que es la evidencia de la que sale el diff. Lo que aprobó el humano queda
 * posteado en journal_entries, y qué cambió, en review_notes.
 */
export interface DraftCorrection {
  /** El payload editado: lo que el humano aprueba y lo que se postea. */
  payload: DraftPayload;
  /** canonicalDraftHash del borrador tal y como se le mostró al revisor. */
  basedOnHash: string;
}

const draftNotFound = (id: string): NotFoundError =>
  new NotFoundError({ key: 'error.RESOURCE_NOT_FOUND.draft', params: { id } });

/**
 * Refuses a draft that is no longer pending or, given the hash of what was
 * reviewed, one whose content changed since. Returns the hash of what it
 * holds. The approval asks it under the row lock; `draft approve` also asks
 * it of every draft before it posts the first one.
 */
export function requirePending(draft: DraftRow, expectedHash?: string): string {
  if (draft.status !== 'pending_review') {
    throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.draft.already_reviewed', params: { status: draft.status } });
  }
  const storedHash = canonicalDraftHash(draft.payload, draft.origin);
  if (expectedHash !== undefined && storedHash !== expectedHash) {
    throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.draft.changed_after_review' });
  }
  return storedHash;
}

/**
 * Shared approval core for the human path (approveDraft) and the policy
 * path (autoApproveDraftByPolicy). Identical transaction, row lock, hash
 * binding and guarded update — the ONLY difference is what lands in
 * reviewed_by (`reviewer.email` vs `policy:<id>`).
 */
async function approveDraftInternal(
  ctx: AgentContext,
  draftId: string,
  reviewer: Reviewer,
  notes: string | undefined,
  expectedHash: string | undefined,
  reviewedByAs: string,
  correction?: DraftCorrection,
  newVendor?: NewVendorConsent
): Promise<{ entryId: string; entryNumber: string }> {
  // Entries the approval posted besides its own (a count or a write-down that re-costs later movements).
  let alsoPosted: string[] = [];
  return withTransaction(async (client) => {
    const locked = await client.query<DraftSqlRow>(
      `${DRAFT_SELECT} WHERE d.id = $1 AND d.entity_id = $2 FOR UPDATE OF d`,
      [draftId, ctx.entityId]
    );
    const draft = locked.rows[0] ? withOrigin(locked.rows[0]) : undefined;
    if (!draft) throw draftNotFound(draftId);
    // Drift detection: the hash of what the human reviewed must match the
    // payload we are about to post, read UNDER the row lock.
    const storedHash = requirePending(draft, expectedHash);
    const origin = draft.origin ?? null;

    // CORREGIR-Y-APROBAR. Sin corrección esto es literalmente el camino de
    // antes: approvedPayload === draft.payload y contentHash === storedHash.
    let approvedPayload = draft.payload;
    let notesToStore: string | null = notes ?? null;
    if (correction !== undefined) {
      // La corrección se comprueba contra el payload BAJO CERROJO por su
      // cuenta, sin depender de que el llamador haya pasado expectedHash: un
      // camino que edita sin pasarlo no puede quedar con menos guardia que el
      // que sólo aprueba.
      if (correction.basedOnHash !== storedHash) {
        throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.draft.correction_on_another_version' });
      }
      const diff = diffDraftPayloads(draft.payload, correction.payload);
      // El diff se escribe POR CONSTRUCCIÓN: no hay forma de corregir y
      // aprobar sin dejar registrado qué se cambió.
      if (diff.length === 0) {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.draft.correction_changes_nothing' });
      }
      approvedPayload = correction.payload;
      notesToStore = [
        `corrected by ${reviewer.email} before approval:`,
        ...diff.map((d) => `  ${d}`),
        ...(notes ? [notes] : []),
      ].join('\n');
    }
    const contentHash = canonicalDraftHash(approvedPayload, origin);

    // FLOOR: an entry can only ever post into an OPEN fiscal period —
    // validateDraftPayload re-checks fiscal_periods here (under the lock),
    // and the accounting engine enforces it again inside createJournalEntry.
    // No configuration or approval policy bypasses this validation.
    // Re-validate: the catalog may have changed since the AI drafted it.
    // Se valida LO QUE SE VA A POSTEAR: una corrección pasa por el mismo
    // colador que la propuesta del modelo, cuadre y catálogo incluidos.
    const validation = await validateDraftPayload(ctx.entityId, approvedPayload, { linkedToCfdi: origin !== null });
    if (validation.errors.length > 0) {
      throw new DraftValidationError(validation.errors);
    }

    // Same 2-decimal normalization the validator used — validated amounts
    // are byte-identical to posted amounts. A line with an origin posts its
    // four FX columns too (MNE-001-1025); one without posts what it always did.
    const lines = approvedPayload.lines.map((l, i) => ({
      account_id: validation.accountIdByCode.get(l.account_code)!,
      debit_amount:
        l.debit !== undefined && l.debit !== null ? new Decimal(l.debit).toDecimalPlaces(2).toFixed(2) : null,
      credit_amount:
        l.credit !== undefined && l.credit !== null ? new Decimal(l.credit).toDecimalPlaces(2).toFixed(2) : null,
      description: l.description ?? approvedPayload.description,
      ...validation.originByLine.get(i),
    }));

    // ING-1 (#318): a draft linked to a received CFDI turns into the vendor
    // bill in THIS transaction. The bill is born first so the entry posts with
    // `sourceType: 'bill'` like the inbox path's own entry; the reconciliation
    // against the XML runs inside and a mismatch rolls everything back.
    // ING-3 (#320): one the entity issued turns into its customer invoice the
    // same way, and the entry posts with `sourceType: 'invoice'`.
    // MNE-001-1028: unless it is the sale of an asset linked to its CFDI; then
    // no document is born, and the approval of the disposal closes the CFDI.
    const disposedAssetId = assetOfDisposalDraft(draft);
    const invoice = origin?.document_type === 'invoice' && !disposedAssetId
      ? await registerInvoiceFromApprovedDraft(client, {
          tenantId: ctx.tenantId,
          entityId: ctx.entityId,
          preRegistrationId: origin.pre_registration_id,
          approvedLines: approvedPayload.lines,
          approvedDescription: approvedPayload.description,
          accountIdByCode: validation.accountIdByCode,
          userId: reviewer.userId,
        })
      : null;
    const bill = origin && !invoice && !disposedAssetId
      ? await registrarFacturaDeBorradorAprobado(client, {
          tenantId: ctx.tenantId,
          entityId: ctx.entityId,
          preRegistrationId: origin.pre_registration_id,
          approvedLines: approvedPayload.lines,
          approvedDescription: approvedPayload.description,
          accountIdByCode: validation.accountIdByCode,
          userId: reviewer.userId,
          newVendorTaxId: newVendor?.taxId,
        })
      : null;

    // MNE-001-069: a pay run's draft (the payroll engine's, read from the
    // STORED payload so a correction cannot redirect it) posts as the run's
    // entry, exactly as `pay-run post --post` would: typed PAYROLL, sourced
    // `pay_run`, and linked from the run in this same transaction.
    const payRunId = payRunOfDraft(draft);
    // MNE-001-941: the payment of a run whose net was owed is a payroll entry
    // of that run too, sourced as `pay-run post --post` sources it, never linked.
    const paidRunId = payRunId ? null : payRunPaymentOfDraft(draft);
    // MNE-001-300: the year's income tax (also read from the STORED payload)
    // is a year-end adjustment: December 31 alone would pick December, so its
    // entry names period 13 and is typed adjusting. MNE-001-884: so is the
    // year-end count of the inventory, refused if it no longer lands on the count.
    const yearEndPeriodId =
      (await yearEndPeriodOfDraft(client, ctx.entityId, draft)) ??
      (await yearEndCountPeriodOfDraft(client, { tenantId: ctx.tenantId, entityId: ctx.entityId }, draft, approvedPayload));
    // MNE-001-915: the month's IVA determination (read from the STORED draft, as
    // the pay run's) posts sourced `iva_settlement`, which the IVA paper's
    // tie-outs leave out: the entry empties 2120 and 1130 by design.
    const ivaSettlement = isIvaSettlementDraft(draft);

    const entry = await createJournalEntry(
      ctx.entityId,
      new Date(`${approvedPayload.entry_date}T00:00:00`),
      payRunId || paidRunId ? JournalEntryType.PAYROLL : yearEndPeriodId ? JournalEntryType.ADJUSTING : JournalEntryType.STANDARD,
      approvedPayload.description,
      // MNE-001-894: the approved lines of a CFDI in another currency are its own figures; posted converted.
      bill?.convert ? await bill.convert(lines) : lines,
      reviewer.userId,
      {
        sourceType: invoice ? 'invoice' : bill ? 'bill' : payRunId ? 'pay_run' : paidRunId ? PAY_RUN_PAYMENT_SOURCE
          : ivaSettlement ? IVA_SETTLEMENT_SOURCE : 'ai_draft',
        sourceId: invoice ? invoice.invoiceId : bill ? bill.billId : payRunId ?? paidRunId ?? draftId,
        reference: approvedPayload.reference,
        autoPost: true,
        client, // same transaction as the draft update below
        ...(yearEndPeriodId ? { fiscalPeriodId: yearEndPeriodId } : {}),
      }
    );
    await (invoice ?? bill)?.close(entry.id);
    if (payRunId) {
      // MNE-001-943: a PTU run still ties to its distribution sheet here.
      await requirePtuRunTies(client, ctx.tenantId, payRunId);
      await linkPayRunEntry(client, {
        payRunId,
        tenantId: ctx.tenantId,
        entityId: ctx.entityId,
        journalEntryId: entry.id,
      });
    }
    // MNE-001-879: a disposal draft (read from the STORED payload, as the pay
    // run's) leaves its asset `disposed` in this same transaction.
    if (disposedAssetId) {
      await closeDisposedAsset(client, {
        assetId: disposedAssetId, tenantId: ctx.tenantId, entityId: ctx.entityId, userId: reviewer.userId,
        entryId: entry.id, entryNumber: entry.entry_number, preRegistrationId: origin?.pre_registration_id ?? null,
        proposedDate: draft.payload.entry_date, sale: draft.payload.sale ?? null,
        approved: approvedPayload,
      });
    }
    // MNE-001-888: a cancellation draft (read from the STORED payload, as the
    // disposal's) leaves its schedule `cancelled` in this same transaction.
    const cancelledScheduleId = scheduleOfCancellationDraft(draft);
    if (cancelledScheduleId) {
      await closeCancelledSchedule(client, {
        scheduleId: cancelledScheduleId, tenantId: ctx.tenantId, entityId: ctx.entityId, userId: reviewer.userId,
        entryNumber: entry.entry_number, proposedDate: draft.payload.entry_date, reason: draft.user_request,
        approved: approvedPayload,
      });
    }
    // MNE-001-1205: a re-costing draft (read from the STORED payload, as the
    // disposal's) writes its item's recost rows in this same transaction, or
    // rolls back if the replay no longer gives what it proposed.
    const recostItemId = itemOfRecostDraft(draft);
    if (recostItemId) {
      await settleApprovedRecost(client, {
        itemId: recostItemId, scope: { tenantId: ctx.tenantId, entityId: ctx.entityId }, userId: reviewer.userId,
        entryId: entry.id, proposedDate: draft.payload.entry_date, stored: draft.payload.recost ?? [],
        approved: approvedPayload,
      });
    }
    // MNE-001-1211: the draft of a physical count (read from the STORED payload,
    // as the re-costing's) writes its item's adjustment in this same transaction,
    // or rolls back if the item moved after the count was recorded.
    const countedItemId = itemOfCountDraft(draft);
    if (countedItemId) {
      alsoPosted = await settleApprovedCount(client, {
        itemId: countedItemId, scope: { tenantId: ctx.tenantId, entityId: ctx.entityId }, userId: reviewer.userId,
        draftId, entryId: entry.id, countedOn: draft.payload.entry_date, stored: draft.payload.count!,
        approved: approvedPayload,
      });
    }
    // MNE-001-1212: so does the draft of a net realizable value; it rolls back if
    // what the item held at its date changed after the figure was captured.
    const writtenDownItemId = itemOfNrvDraft(draft);
    if (writtenDownItemId) {
      alsoPosted = await settleApprovedNrv(client, {
        itemId: writtenDownItemId, scope: { tenantId: ctx.tenantId, entityId: ctx.entityId }, userId: reviewer.userId,
        draftId, entryId: entry.id, asOf: draft.payload.entry_date, stored: draft.payload.nrv!,
        approved: approvedPayload,
      });
    }

    const updated = await client.query(
      `UPDATE ai_drafts
       SET status = 'approved', journal_entry_id = $1,
           reviewed_by = $2, reviewed_at = NOW(), review_notes = $3,
           approved_content_hash = $4, approved_with_correction = $5
       WHERE id = $6 AND entity_id = $7 AND status = 'pending_review'`,
      [entry.id, reviewedByAs, notesToStore, contentHash, correction !== undefined, draftId, ctx.entityId]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.draft.changed_status', params: { id: draftId } });
    }

    return { entryId: entry.id, entryNumber: entry.entry_number };
  }).then((result) => {
    // Attestation must run post-commit (it reads the entry back from the DB).
    for (const id of [result.entryId, ...alsoPosted]) attestEntryAsync(ctx.tenantId, ctx.entityId, id);
    return result;
  });
}

/**
 * FAIL-CLOSED amount derivation for the policy path: total debits as
 * they will post (2 decimals), or null when ANY line is malformed —
 * the payload is AI-written JSONB, so nothing lenient (no skipping bad
 * lines, no defaulting to 0). A null result must block auto-approval.
 */
export function deriveDraftAmount(payload: DraftPayload): string | null {
  const lines = payload.lines;
  if (!Array.isArray(lines) || lines.length === 0) return null;
  let total = new Decimal(0);
  for (const line of lines) {
    if (line === null || typeof line !== 'object') return null;
    const hasDebit = line.debit !== undefined && line.debit !== null;
    const hasCredit = line.credit !== undefined && line.credit !== null;
    if (hasDebit === hasCredit) return null; // both or neither: malformed
    const raw = hasDebit ? line.debit : line.credit;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
    if (hasDebit) total = total.plus(new Decimal(raw).toDecimalPlaces(2));
  }
  return total.toDecimalPlaces(2).toFixed(2);
}

/**
 * Candidate kind for policy matching: the payload's own `kind` (or
 * legacy `entry_type`) when it is a non-empty string, otherwise
 * 'journal_entry'. This is what a `mnemosine approvals grant --kind`
 * pattern matches against — so a '--kind payroll' policy can actually
 * match a payroll draft instead of being dead on arrival.
 */
export function deriveDraftKind(payload: DraftPayload): string {
  const p = payload as unknown as Record<string, unknown>;
  for (const field of ['kind', 'entry_type'] as const) {
    const value = p[field];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return 'journal_entry';
}

/** El «no casó» tiene nombre: la ingesta lo distingue del «casó y falló». */
export class NoMatchingApprovalPolicyError extends Error {
  readonly code = 'NO_MATCHING_APPROVAL_POLICY';
}

/**
 * Policy path: approve a pending draft because a stored approval policy
 * (src/ai/approval-policy.ts) authorizes it. A3: es la VÍA SECUNDARIA de
 * la ingesta — cuando una compuerta DISCRECIONAL del auto-post no basta
 * (confianza, monto, proveedor), una política otorgada por un humano puede
 * autorizar; las compuertas de INTEGRIDAD (sospecha, multi-draft, moneda,
 * cuadre) jamás se saltan. approveDraft remains the HUMAN path, untouched.
 *
 * Safety properties:
 * - matching is conservative and the FLOOR wins: matchApproval caps any
 *   policy amount at FLOOR_MAX_AUTO_POST via Math.min, and the open
 *   fiscal-period floor still runs inside the approval transaction;
 * - the approval is hash-bound to the payload the policy MATCHED: if the
 *   draft drifts before the row lock, the approval is invalidated;
 * - reviewed_by records WHICH policy authorized it ('policy:<id>'), and
 *   matchApproval touches last_used_at (consuming 'once' policies
 *   atomically). The posted entry's created_by is the human who GRANTED
 *   the policy, resolved as a real user of the tenant.
 * A 'once' policy consumed by a match whose approval then fails stays
 * consumed: spending it on a failure is the fail-closed direction.
 * - MNE-001-1018: a draft one of the repository's engines produced (a
 *   year-end close, a correction, a pay run...) is refused before any
 *   policy is read, whatever its pattern or cap; only a person approves
 *   it in `mnemosine review` (onlyAPersonApproves).
 */
export async function autoApproveDraftByPolicy(
  ctx: AgentContext,
  draftId: string,
  opts?: MatchApprovalOpts
): Promise<{ entryId: string; entryNumber: string; policyId: string }> {
  const draft = await getDraft(ctx, draftId);
  if (!draft) throw draftNotFound(draftId);
  if (draft.status !== 'pending_review') {
    throw new Error(`Draft ${draftId} is not pending review (status: ${draft.status})`);
  }
  if (onlyAPersonApproves(draft.ai_model)) {
    throw new NoMatchingApprovalPolicyError(
      `Draft ${draftId} was produced by ${draft.ai_model}: no approval policy covers an engine's draft; ` +
        'only a person approves it in mnemosine review'
    );
  }

  // Candidate amount = total debits AS THEY WILL POST (2 decimals),
  // derived FAIL CLOSED from the schema-guaranteed line structure: the
  // payload is JSONB, so a malformed line (missing/non-numeric/negative
  // amount, both or neither side set) or an empty lines array means no
  // trustworthy amount exists — and then NO policy may auto-approve the
  // draft; it stays pending for human review.
  const total = deriveDraftAmount(draft.payload);
  if (total === null) {
    throw new Error(
      `No trustworthy amount can be derived for draft ${draftId}; ` +
        'no policy may auto-approve it — it stays pending for human review'
    );
  }
  const policy = await matchApproval(
    ctx,
    'draft',
    { kind: deriveDraftKind(draft.payload), amount: total, producer: draft.ai_model },
    opts
  );
  if (!policy) {
    throw new NoMatchingApprovalPolicyError(
      `No approval policy authorizes draft ${draftId}; it stays pending for human review`
    );
  }

  // Attribution: journal_entries.created_by must be a real user — the
  // human who granted the policy. If they no longer resolve (deactivated),
  // this fails closed and the draft stays pending.
  const reviewer = await resolvePolicyGrantor(ctx.tenantId, policy.created_by);

  // Hash binding to the exact content the policy matched.
  const matchedHash = canonicalDraftHash(draft.payload, draft.origin);
  const result = await actingAs({ type: 'policy', label: policy.id }, () =>
    approveDraftInternal(
      ctx,
      draftId,
      reviewer,
      `auto-approved by policy ${policy.id} (${policy.mode})`,
      matchedHash,
      `policy:${policy.id}`
    )
  );
  return { ...result, policyId: policy.id };
}

export async function rejectDraft(
  ctx: AgentContext,
  draftId: string,
  reviewer: Reviewer,
  reason: string
): Promise<void> {
  const result = await query(
    `UPDATE ai_drafts
     SET status = 'rejected', reviewed_by = $1, reviewed_at = NOW(), review_notes = $2
     WHERE id = $3 AND entity_id = $4 AND status = 'pending_review'`,
    [reviewer.email, reason, draftId, ctx.entityId]
  );
  if (result.rowCount === 0) {
    throw new NotFoundError({ key: 'error.RESOURCE_NOT_FOUND.draft.none_pending', params: { id: draftId } });
  }
}
