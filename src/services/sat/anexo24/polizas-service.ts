import Decimal from 'decimal.js';
import { query, currentTenant } from '../../../database/connection.js';
import { NotFoundError, ValidationError, textIn } from '../../../utils/errors.js';
import { decrypt } from '../../../utils/encryption.js';
import { getPolicy } from '../../policy/policy-service.js';
import { assertSatTaxpayer } from '../../jurisdiction/jurisdiction.js';
import { getTrialBalance } from '../../reporting/report-service.js';
import { VENDOR_CREDIT_NOTE_SOURCE } from '../../xml-ingestion/received-credit-note.js';
import { PAY_RUN_PAYMENT_SOURCE } from '../../payroll/common/pay-run-entry-link.js';
import { CREDIT_NOTE_REFUND_SOURCE } from '../../ar/customer-service.js';
import { VENDOR_CREDIT_REFUND_SOURCE } from '../../ap/vendor-credit-balance.js';
import { bankAccountsOfRefunds } from '../../accounting/refund-mirror.js';
import { formatearImporte, naturDe } from './balanza-invariantes.js';
import { closingPeriodOf, resolverPeriodoDeBalanza, type PeriodoDeBalanza } from './balanza-service.js';
import { archivarArtefacto, hashDelXml, type ArtefactoArchivado } from './artefactos.js';
import { importeAnexo24 } from './xml.js';
import { cfdisByLine, paymentSideOf, settledBy, settledDocumentsOf, type SettledDocument } from './settled-documents.js';
import { moneyAccountsOf, moneyLegsOf, movementOf, takesOwnTrace, traceCommandFor, transferredLeg } from './traceable-entry.js';
import { MINIMUM_LEVELS, minimumFilingAccounts } from './minimum-levels.js';
import { CHECK_NUMBER_MAX, EXT_MAX_CHARACTERS, FOREIGN_BANK_CODE, extCharacters, xsdLength } from './official-enumerations.js';
import {
  construirPolizasXml,
  nombreDelArchivoDePolizas,
  RFC_PATTERN,
  VERSION_POLIZAS,
  type Comprobante,
  type NodoDePago,
  type Poliza,
  type Solicitud,
  type Transaccion,
} from './polizas-xml.js';
import {
  construirAuxiliarCuentasXml,
  construirAuxiliarFoliosXml,
  nombreDelArchivoAuxiliar,
  VERSION_AUX_CTAS,
  VERSION_AUX_FOLIOS,
  type CuentaAuxiliar,
  type DetalleDeFolios,
  type MovimientoAuxiliar,
} from './polizas-auxiliar-xml.js';
import {
  comprobanteSinRfcUsable,
  contarHallazgos,
  correrVerificaciones,
  nationalUuids,
  originCfdiWithoutNode,
  totalesDePolizas,
  xsdFindings,
  POLIZA_CHECK_NAMES,
  UNTRACED_MONEY_TREATMENTS,
  type UntracedMoney,
  type UntracedMoneyTreatment,
  type CatalogoDeBancos,
  type HallazgoPoliza,
  type DroppedCfdi,
  type VoucherCfdis,
  type PolizaCheckName,
} from './polizas-invariantes.js';

// ============================================================
// F07d · LAS PÓLIZAS Y SU RASTRO DE PAGO
//
// Las dos filas del catálogo que este archivo sirve
// (docs/cli-command-catalog.md:2066 y :2067):
//
//   `e-accounting voucher generate`   → las pólizas del periodo, con el nodo
//                                       de evidencia correcto por transacción.
//   `e-accounting subledger generate` → el auxiliar de folios o el de cuenta y
//                                       subcuenta, que el SAT pide sólo a
//                                       requerimiento.
//
// EL MÓDULO ESTÁ PARTIDO IGUAL QUE EL CATÁLOGO DE F07b: la forma del archivo
// vive en `polizas-xml.ts` / `polizas-auxiliar-xml.ts`, las verificaciones en
// `polizas-invariantes.ts` (funciones puras, sin base), y aquí sólo la E/S.
// Eso es lo que permite fijar un XML esperado carácter a carácter en una
// prueba unitaria — la única forma de defender «bytes idénticos para entradas
// idénticas».
//
// ── LO QUE ESTE TRAMO NO INVENTA ────────────────────────────────────────
//
// La fila de `voucher generate` dice que está BLOQUEADA por `cfdi link add`:
// «sin UUID, RFC de contraparte y método de pago en la línea de asiento no hay
// póliza emisible». Sigue sin haber `cfdi link add` y NO se ha añadido: no es
// de este frente. Lo que sí hay es el vínculo que el motor ya escribe —
// `journal_entries.source_type` + `source_id`—, y por ahí se resuelve el
// comprobante SIN inventar una tabla nueva:
//
//   source_type 'bill'             → bills.cfdi_uuid + el RFC del proveedor
//   source_type 'invoice'          → invoices.cfdi_uuid + el RFC del cliente
//   source_type 'credit_note'      → credit_notes.cfdi_uuid (its own type-E CFDI) + the customer's RFC
//   source_type 'vendor_credit_note' → the received note's own CFDI row (`xml_documents`, by the
//                                    UUID in `reference`) + its issuer's RFC (MNE-001-896)
//   source_type 'pay_run'          → one CompNal per stamped receipt of the run + the worker's RFC
//   source_type 'vendor_payment'   → the payment's REP, if any, the CFDI of each bill it
//                                    settles (MNE-001-1284), and its TRACE
//   source_type 'customer_payment' → the same on the receipt's side, with its invoices
//   the later events of either     → an application, an application taken off, a cheque
//                                    cleared or cashed: the REP and the documents that event
//                                    moves (settled-documents.ts)
//   source_type 'pay_run_payment'  → the receipts of the run it pays
//   source_type 'credit_note_refund' → the note's own CFDI
//   source_type 'vendor_credit_refund' → the received note's own CFDI, as its entry's (MNE-001-1251)
//
// MNE-001-1284: every line the document moves carries its CFDI, the bank's
// included, and not only the line of the control account
// (PolizasPeriodo_1_3.xsd:24 asks for it on each account affected). The
// payment node stays on the money line alone. A document settled with no
// UUID is named by `origin-cfdi-without-node`, and none is made up.
//
// MNE-001-896: a CFDI node in another currency states the document's rate too,
// when the document keeps one (PolizasPeriodo_1_3.xsd:62 makes it required
// once the information exists). A CFDI the origin carries and the file does
// not declare is named by the check `origin-cfdi-without-node` (RMF 2026 rule
// 2.8.1.5, section III).
//
// MNE-001-875: a CFDI a person linked to the entry with `entry support add`
// (journal_entry_supports, migration 372) is declared as well, read from the
// CFDI this entity holds; that is how a hand entry gets its CompNal.
//
// Lo que ese camino NO alcanza —un asiento con dos comprobantes de distinta
// contraparte que nadie ligó— se queda sin nodo y SE DICE, con el número de
// póliza, y decirlo es mejor que fabricar una liga que no existe.
//
// ── LA FRONTERA DE ENTIDAD, DENTRO DEL SQL ──────────────────────────────
//
// Octava aparición en el proyecto y segunda en algo que se entrega a la
// autoridad. La lección de F07b es literal: acotar sólo por entidad deja la
// frontera en manos de RLS, y RLS no está siempre puesto —la suite de
// integración corre como superusuario a propósito—. Sin el inquilino dentro
// del SQL, generar las pólizas de una entidad ajena archivaría un artefacto
// FISCAL con el tenant_id del otro despacho y el usuario de esta sesión como
// autor.
// ============================================================

/** Lo que identifica al contribuyente en el archivo. */
interface Contribuyente {
  tenant_id: string;
  rfc: string;
  tax_id_type: string;
  incorporation_country: string;
  name: string;
}

/**
 * El contribuyente, con el inquilino DENTRO del SQL y el RFC normalizado.
 *
 * DEUDA DECLARADA: `balanza-service.ts` tiene una gemela privada de esta
 * función, con el mismo SQL y la misma normalización. Debería vivir una sola
 * vez, y no se ha unificado en este commit porque `balanza-service.ts` es de
 * F07b, ya entregado, y este frente no lo toca. La forma correcta es subirla a
 * un módulo común del Anexo 24; queda dicho aquí para que no se descubra
 * dentro de un año como una copia que nadie recuerda haber hecho.
 *
 * La normalización del RFC no es cosmética: F07b midió que con un RFC guardado
 * con espacios o en minúsculas —`legal_entities.tax_id` no tiene CHECK— el
 * catálogo salía bien y la balanza moría culpando al dato equivocado.
 */
async function contribuyente(entityId: string): Promise<Contribuyente> {
  const inquilino = currentTenant() ?? null;
  const r = await query<Contribuyente>(
    `SELECT tenant_id, tax_id AS rfc, tax_id_type, incorporation_country, name
       FROM legal_entities
      WHERE id = $1 AND ($2::uuid IS NULL OR tenant_id = $2::uuid)`,
    [entityId, inquilino]
  );
  const e = r.rows[0];
  if (!e) throw new NotFoundError('Legal entity', entityId);
  assertSatTaxpayer(e, 'polizas');
  return { ...e, rfc: e.rfc.trim().toUpperCase() };
}

// ------------------------------------------------------------
// LO QUE SE LEE DEL MAYOR
// ------------------------------------------------------------

interface FilaDePoliza {
  id: string;
  entry_number: string;
  entry_date: string;
  description: string | null;
  source_type: string | null;
  source_id: string | null;
  /** The mirror of a reversal: it carries no source either, and takes no trace of its own. */
  is_reversal: boolean;
  /** The source of the entry a mirror undoes, for the money line of an undone refund (`moneyAccountsOf`). */
  undoes: string | null;
  /** A received credit note keeps its own UUID here (received-credit-note-posting.ts). */
  reference: string | null;
}

interface FilaDeRenglon {
  journal_entry_id: string;
  line_number: number;
  account_id: string;
  code: string;
  name: string;
  description: string | null;
  debit_amount: string | null;
  credit_amount: string | null;
  /** MNE-001-1285 · the line's own currency, amount and rate, for the trace of an entry with no payment. */
  currency_code: string | null;
  foreign_debit: string | null;
  foreign_credit: string | null;
  exchange_rate: string | null;
}

/**
 * Las pólizas POSTEADAS del periodo, acotadas por entidad.
 *
 * Sólo `posted`: un borrador no es una póliza, es una intención, y entregar
 * intenciones a la autoridad declara movimientos que no ocurrieron. Las
 * anuladas (`void`) tampoco entran; su reversa sí, porque la reversa es un
 * asiento posteado de pleno derecho y el mayor la tiene.
 *
 * MNE-001-1283: December's file also carries the vouchers of the year-end
 * period (13), whose id comes in `closingPeriodId`: the SAT's schemas have no
 * month 13 for these files.
 */
async function polizasDelPeriodo(
  entityId: string,
  periodo: PeriodoDeBalanza,
  closingPeriodId: string | null
): Promise<FilaDePoliza[]> {
  // One query, so a voucher that both the dates and the year-end period reach
  // comes out once: December 31 belongs to the two periods.
  const byPeriod = periodo.fiscal_period_id !== undefined;
  const r = await query<FilaDePoliza>(
    `SELECT id, entry_number, entry_date::text AS entry_date, description,
            source_type, source_id::text AS source_id, reference,
            (is_reversal OR reverses_entry_id IS NOT NULL) AS is_reversal,
            (SELECT o.source_type FROM journal_entries o
              WHERE o.id = journal_entries.reverses_entry_id AND o.entity_id = $1) AS undoes
       FROM journal_entries
      WHERE entity_id = $1 AND status = 'posted'
        AND (fiscal_period_id = ANY($2::uuid[])
             OR (entry_date >= $3::date AND entry_date <= $4::date))
      ORDER BY entry_date, entry_number`,
    [
      entityId,
      [periodo.fiscal_period_id, closingPeriodId].filter((id) => typeof id === 'string'),
      byPeriod ? null : periodo.desde,
      byPeriod ? null : periodo.hasta,
    ]
  );
  return r.rows;
}

/**
 * Los renglones, con la entidad en LAS DOS tablas.
 *
 * La cuenta se une con `a.entity_id = $1`: una línea cuya cuenta fuera de otra
 * entidad no puede entrar en este archivo. Si eso llegara a pasar, la línea
 * desaparece y la póliza queda descuadrada — y el hallazgo `poliza-cuadra` la
 * denuncia con su número, que es mejor que emitirla coja en silencio.
 */
async function renglonesDe(entityId: string, ids: readonly string[]): Promise<FilaDeRenglon[]> {
  if (ids.length === 0) return [];
  const r = await query<FilaDeRenglon>(
    `SELECT jel.journal_entry_id::text AS journal_entry_id, jel.line_number,
            jel.account_id::text AS account_id, a.code, a.name, jel.description,
            jel.debit_amount::text AS debit_amount, jel.credit_amount::text AS credit_amount,
            jel.currency_code, jel.foreign_debit::text AS foreign_debit, jel.foreign_credit::text AS foreign_credit,
            jel.exchange_rate::text AS exchange_rate
       FROM journal_entry_lines jel
       JOIN journal_entries je ON je.id = jel.journal_entry_id AND je.entity_id = $1
       JOIN accounts a ON a.id = jel.account_id AND a.entity_id = $1
      WHERE jel.journal_entry_id = ANY($2::uuid[])
      ORDER BY jel.journal_entry_id, jel.line_number`,
    [entityId, [...ids]]
  );
  return r.rows;
}

/** Las cuentas de mayor por las que se mueve dinero en esta entidad. */
async function cuentasDeDinero(entityId: string): Promise<Set<string>> {
  const r = await query<{ account_id: string }>(
    `SELECT gl_account_id::text AS account_id FROM bank_accounts WHERE entity_id = $1
      UNION
     SELECT account_id::text FROM account_roles
      WHERE entity_id = $1 AND role = 'banco' AND qualifier IS NULL`,
    [entityId]
  );
  return new Set(r.rows.map((x) => x.account_id));
}

/**
 * Las cuentas de CONTROL de terceros: proveedores y clientes.
 *
 * Es de donde cuelga el comprobante, y saberlo importa. La alternativa fácil
 * —colgarlo del primer renglón que no sea de banco— habría atado el archivo al
 * ORDEN EN QUE EL MOTOR ESCRIBE LAS LÍNEAS, que no es un hecho contable: en el
 * asiento de un gasto ese primer renglón puede ser el del gasto o el del IVA
 * según cómo se arme, y una prueba que hoy pasa lo haría por casualidad.
 */
async function cuentasDeControl(entityId: string): Promise<Set<string>> {
  const r = await query<{ account_id: string }>(
    `SELECT account_id::text AS account_id FROM account_roles
      WHERE entity_id = $1 AND role IN ('cxp', 'cxc') AND qualifier IS NULL`,
    [entityId]
  );
  return new Set(r.rows.map((x) => x.account_id));
}

interface FilaDeCuentaBancaria {
  id: string;
  /** How `bank account edit` and the reader know the account. */
  account_name: string;
  gl_account_id: string;
  sat_bank_code: string | null;
  bank_name: string;
  clabe_encrypted: string | null;
  clabe_last4: string | null;
  account_number_encrypted: string | null;
  account_number_last4: string | null;
  /** MNE-001-502 · a person recorded that the bank is not resident in Mexico (343). */
  bank_is_foreign: boolean;
  currency_code: string | null;
}

/**
 * LA CUENTA DE ORIGEN, QUE ESTÁ CIFRADA.
 *
 * `CtaOri` es el número de cuenta de donde salió el dinero, y en este esquema
 * la CLABE y el número de cuenta viven cifrados (051): las superficies enseñan
 * los últimos cuatro y nada más. Aquí se DESCIFRA, y esa decisión merece
 * decirse:
 *
 *   · El archivo va a la autoridad, que es precisamente quien tiene derecho al
 *     número completo — es el dato que hace seguible la deducción.
 *   · Poner los últimos cuatro en su lugar sería PEOR que dejarlo vacío:
 *     declararía como número de cuenta algo que no lo es, y el archivo se
 *     aceptaría. Un dato falso que pasa la validación es el peor resultado.
 *   · Y si la llave no descifra —clave rotada, dato migrado—, no se sustituye
 *     por nada: el nodo sale sin CtaOri y el hallazgo lo dice.
 *
 * El número descifrado NO se devuelve al llamador ni se imprime: sólo entra al
 * XML. Quien quiera verlo, abre el archivo que va a firmar.
 */
async function cuentasBancarias(entityId: string): Promise<Map<string, FilaDeCuentaBancaria>> {
  const r = await query<FilaDeCuentaBancaria>(
    `SELECT id::text AS id, account_name, gl_account_id::text AS gl_account_id, sat_bank_code, bank_name,
            clabe_encrypted, clabe_last4, account_number_encrypted, account_number_last4, bank_is_foreign, currency_code
       FROM bank_accounts WHERE entity_id = $1`,
    [entityId]
  );
  return new Map(r.rows.map((x) => [x.id, x]));
}

/** El número de cuenta en claro, o `undefined` si no hay o no descifra. */
function numeroDeCuenta(b: FilaDeCuentaBancaria | undefined): string | undefined {
  if (!b) return undefined;
  const cifrado = b.clabe_encrypted ?? b.account_number_encrypted;
  if (cifrado === null || cifrado === undefined) return undefined;
  try {
    const claro = decrypt(cifrado).trim();
    return claro === '' ? undefined : claro;
  } catch {
    // No se adivina y no se sustituye por los últimos cuatro: ver la nota de
    // `cuentasBancarias`. El nodo saldrá sin CtaOri y el hallazgo lo nombrará.
    return undefined;
  }
}

/** El c_Banco tal como esté hoy, con la distinción que decide todo. */
async function catalogoDeBancos(): Promise<CatalogoDeBancos> {
  const r = await query<{ clave: string }>(
    `SELECT clave FROM sat_bancos WHERE vigente = true`
  );
  return { sembrado: r.rows.length > 0, claves: new Set(r.rows.map((x) => x.clave)) };
}

// ------------------------------------------------------------
// EL RASTRO DE PAGO Y LA EVIDENCIA
// ------------------------------------------------------------

interface FilaDePago {
  payment_number: string;
  payment_amount: string;
  payment_date: string;
  payment_method: string;
  currency_code: string;
  exchange_rate: string;
  bank_account_id: string | null;
  check_number: string | null;
  cuenta_destino: string | null;
  banco_destino_sat: string | null;
  banco_destino_extranjero: string | null;
  /** #611 · the customer's side of a receipt (335); NULL on a vendor payment, whose origin is ours. */
  cuenta_origen: string | null;
  banco_origen_sat: string | null;
  banco_origen_extranjero: string | null;
  cfdi_uuid: string | null;
  /** Nombre y RFC de la contraparte, ya resueltos por el JOIN. */
  contraparte: string;
  /** The vendor's or customer's id, to name it when its name is blank. */
  contraparte_id: string;
  contraparte_rfc: string | null;
}

/**
 * LOS PAGOS DEL PERIODO, EN UNA CONSULTA Y NO EN UNA POR PÓLIZA.
 *
 * La versión obvia era resolver el pago dentro del bucle de pólizas. Un mes
 * corriente son cientos o miles de asientos, y eso son cientos o miles de idas
 * a Postgres para construir UN archivo: el generador se volvería inusable justo
 * en la entidad que más lo necesita. Se leen por lote, acotados por entidad
 * DENTRO del SQL, y el bucle sólo mira el mapa.
 */
async function pagosAProveedores(
  entityId: string,
  ids: readonly string[]
): Promise<Map<string, FilaDePago>> {
  if (ids.length === 0) return new Map();
  const r = await query<FilaDePago & { id: string }>(
    `SELECT vp.id::text AS id,
            vp.payment_number, vp.payment_amount::text AS payment_amount,
            vp.payment_date::text AS payment_date, vp.payment_method, vp.currency_code,
            vp.exchange_rate::text AS exchange_rate, vp.bank_account_id::text AS bank_account_id,
            vp.check_number, vp.cuenta_destino, vp.banco_destino_sat, vp.banco_destino_extranjero,
            NULL::text AS cuenta_origen, NULL::text AS banco_origen_sat, NULL::text AS banco_origen_extranjero,
            vp.cfdi_uuid, v.id::text AS contraparte_id, v.company_name AS contraparte,
            v.tax_id AS contraparte_rfc
       FROM vendor_payments vp
       JOIN vendors v ON v.id = vp.vendor_id AND v.entity_id = $1
      WHERE vp.id = ANY($2::uuid[]) AND vp.entity_id = $1`,
    [entityId, [...ids]]
  );
  return new Map(r.rows.map((x) => [x.id, x]));
}

async function cobrosDeClientes(
  entityId: string,
  ids: readonly string[]
): Promise<Map<string, FilaDePago>> {
  if (ids.length === 0) return new Map();
  const r = await query<FilaDePago & { id: string }>(
    `SELECT cp.id::text AS id,
            cp.payment_number, cp.payment_amount::text AS payment_amount,
            cp.payment_date::text AS payment_date, cp.payment_method, cp.currency_code,
            cp.exchange_rate::text AS exchange_rate, cp.bank_account_id::text AS bank_account_id,
            cp.check_number, cp.cuenta_destino, cp.banco_destino_sat, cp.banco_destino_extranjero,
            cp.cuenta_origen, cp.banco_origen_sat, cp.banco_origen_extranjero,
            cp.cfdi_uuid, c.id::text AS contraparte_id,
            COALESCE(c.company_name, TRIM(COALESCE(c.first_name,'') || ' ' || COALESCE(c.last_name,''))) AS contraparte,
            c.tax_id AS contraparte_rfc
       FROM customer_payments cp
       JOIN customers c ON c.id = cp.customer_id AND c.entity_id = $1
      WHERE cp.id = ANY($2::uuid[]) AND cp.entity_id = $1`,
    [entityId, [...ids]]
  );
  return new Map(r.rows.map((x) => [x.id, x]));
}

/** MNE-001-595 · the trace `entry trace record` kept for an entry with no payment behind it (370). */
interface EntryTraceRow {
  id: string;
  journal_entry_id: string;
  bank_account_id: string;
  method: string;
  check_number: string | null;
  cuenta_destino: string | null;
  banco_destino_sat: string | null;
  banco_destino_extranjero: string | null;
  direction: 'out' | 'in' | 'own';
  to_bank_account_id: string | null;
  payer_account: string | null;
  payer_bank_code: string | null;
  payer_foreign_bank: string | null;
  sat_method_code: string | null;
  currency_code: string;
  exchange_rate: string | null;
  foreign_amount: string | null;
  beneficiario: string;
  beneficiario_rfc: string;
}

/** The traces of the period's entries that take one, by entry, in one query and bounded by entity. */
async function entryTracesOf(entityId: string, ids: readonly string[]): Promise<Map<string, EntryTraceRow>> {
  if (ids.length === 0) return new Map();
  const r = await query<EntryTraceRow>(
    `SELECT id::text AS id, journal_entry_id::text AS journal_entry_id, bank_account_id::text AS bank_account_id,
            method, check_number, cuenta_destino, banco_destino_sat, banco_destino_extranjero,
            direction, to_bank_account_id::text AS to_bank_account_id, payer_account, payer_bank_code, payer_foreign_bank,
            sat_method_code, currency_code, exchange_rate::text AS exchange_rate, foreign_amount::text AS foreign_amount,
            beneficiario, beneficiario_rfc
       FROM journal_entry_payment_traces
      WHERE entity_id = $1 AND journal_entry_id = ANY($2::uuid[])`,
    [entityId, [...ids]]
  );
  return new Map(r.rows.map((x) => [x.journal_entry_id, x]));
}

/**
 * MNE-001-595 · AN ENTRY'S OWN TRACE, READ AS THE PAYMENT IT STANDS FOR, so
 * `rastroDePago` builds its node with the same checks: the entry's date, the
 * amount the bank line moved, our bank account read live, and the other party
 * and RFC the trace typed. In another currency (MNE-001-1285) the amount is the
 * trace's own, with its rate. Exported for its unit spec.
 */
export function paymentOfTrace(
  t: EntryTraceRow,
  f: Pick<FilaDePoliza, 'entry_number' | 'entry_date'>,
  amount: string
): FilaDePago {
  return {
    payment_number: f.entry_number,
    payment_amount: t.foreign_amount ?? amount,
    payment_date: f.entry_date,
    payment_method: t.method === 'transfer' ? 'spei' : t.method,
    currency_code: t.currency_code,
    exchange_rate: t.exchange_rate ?? '1',
    bank_account_id: t.bank_account_id,
    check_number: t.check_number,
    cuenta_destino: t.cuenta_destino,
    banco_destino_sat: t.banco_destino_sat,
    banco_destino_extranjero: t.banco_destino_extranjero,
    cuenta_origen: t.payer_account,
    banco_origen_sat: t.payer_bank_code,
    banco_origen_extranjero: t.payer_foreign_bank,
    cfdi_uuid: null,
    contraparte: t.beneficiario,
    contraparte_id: t.id,
    contraparte_rfc: t.beneficiario_rfc,
  };
}

/**
 * MNE-001-1285 · The payment node of an entry's own trace. Money out and money
 * in are a payment's and a receipt's. Between own accounts the destination is
 * read as a receipt's (the account that received, its bank and its gaps) and
 * then declared as the destination of the transfer the first account sent.
 */
function nodeOfTrace(t: EntryTraceRow, f: FilaDePoliza, L: Pick<Lectura, 'renglones' | 'dinero' | 'bancos'>, clean: Saneador): RastroResuelto {
  const from = L.bancos.get(t.bank_account_id);
  const to = t.to_bank_account_id === null ? undefined : L.bancos.get(t.to_bank_account_id);
  const lines = L.renglones.get(f.id) ?? [];
  const m = movementOf(moneyLegsOf(lines, moneyAccountsOf(f, lines, L.dinero)));
  // The command refused every movement a node cannot tell, and a posted entry's lines do not change.
  const leg = m.direction === 'own' ? transferredLeg(m.from, m.to, from?.currency_code === to?.currency_code) : m.direction === null ? undefined : m.leg;
  const row = paymentOfTrace(t, f, (leg?.netOut ?? new Decimal(0)).abs().toFixed(4));
  if (t.direction !== 'own') {
    return rastroDePago(row, t.direction === 'in' ? 'entra' : 'sale', from, clean, f.entry_number, undefined, t.sat_method_code ?? undefined);
  }
  const received = rastroDePago({ ...row, banco_origen_sat: FOREIGN_BANK_CODE }, 'entra', to, SANEADOR_MUDO, f.entry_number);
  if (received.pago?.clase !== 'transferencia') return received;
  const destination = received.pago;
  return rastroDePago(
    {
      ...row, cuenta_destino: destination.ctaDest,
      ...(destination.bancoDestExt === undefined ? { banco_destino_sat: destination.bancoDestNal } : { banco_destino_extranjero: to?.bank_name ?? null }),
    },
    'sale', from, clean, f.entry_number
  );
}

/**
 * Los métodos de pago que el sistema registra, traducidos al c_MetPagos.
 *
 * NOTE: `28` is the CFDI's c_FormaPago for a debit card, and it is not on
 * c_MetPagos in CatalogosParaEsqContE.xsd (01-17, 98, 99), so it made every
 * journal file with a debit-card payment invalid (#404). Section H of the
 * Anexo 24 RMF 2026, the catalogue of payment methods (read on the SAT's
 * site and quoted in mexico-cfdi.md), names no debit card either: 03 is a
 * transfer, 04 credit cards (false for a debit card), 07 digital cards and
 * 99 the residual code. So the debit card's code is the panel's
 * (`anexo24_debit_card_method`, MNE-001-959); `debit_card` here is only its
 * default, 99, which makes no claim about the instrument.
 */
export const METODO_A_SAT: Readonly<Record<string, string>> = {
  cash: '01',
  check: '02',
  spei: '03',
  wire: '03',
  ach: '03',
  credit_card: '04',
  debit_card: '99',
  other: '99',
};

/** The panel key that chooses the c_MetPagos code of a debit-card payment (MNE-001-959). */
export const DEBIT_CARD_MET_PAGOS_KEY = 'anexo24_debit_card_method';

/**
 * The codes the key offers, each on the XSD's list: 99 the residual code
 * (the default), 03 transfer (the card moves funds out of the account) and
 * 07 digital cards. No other code is offered: each names another instrument.
 */
export const DEBIT_CARD_MET_PAGOS = ['99', '03', '07'] as const;

/** A value outside the offered codes (written straight into the table) falls back to the default. */
export function debitCardMetPago(answer: string): string {
  return (DEBIT_CARD_MET_PAGOS as readonly string[]).includes(answer) ? answer : METODO_A_SAT.debit_card;
}

/** Where the missing datum lives, which decides the remedy the finding prescribes. */
export type RemedyCause = Pick<
  UntracedMoney,
  'missingOnRecord' | 'missingOnBankAccount' | 'bankAccountFlag' | 'completedBy'
>;

/** The defined fields of a cause only: `exactOptionalPropertyTypes` refuses an undefined one. */
function remedyCause(c: RemedyCause): RemedyCause {
  return {
    ...(c.missingOnRecord !== undefined ? { missingOnRecord: c.missingOnRecord } : {}),
    ...(c.missingOnBankAccount !== undefined ? { missingOnBankAccount: c.missingOnBankAccount } : {}),
    ...(c.bankAccountFlag !== undefined ? { bankAccountFlag: c.bankAccountFlag } : {}),
    ...(c.completedBy !== undefined ? { completedBy: c.completedBy } : {}),
  };
}

interface RastroResuelto extends RemedyCause {
  pago?: NodoDePago;
  /** Por qué no se pudo construir el nodo, cuando `pago` es undefined. */
  motivo?: string;
}

/**
 * MNE-001-1283 · A cheque number stored before the capture refused it. The
 * node is left out and its voucher is named: written, it would fail the whole
 * file against the schema with no voucher in the message. `completedBy` is the
 * command that replaces it (MNE-001-1379).
 */
function checkNumberGap(number: string, completedBy: string): RastroResuelto {
  return {
    motivo: textIn({ key: 'anexo24.voucher.cheque_number_too_long', params: { cheque: number, max: CHECK_NUMBER_MAX } }, 'es'),
    completedBy,
  };
}

/**
 * LIMPIA UN TEXTO QUE VA A UN ATRIBUTO Y DEJA CONSTANCIA SI TUVO QUE CAMBIARLO.
 *
 * Es la firma de la función `texto()` de `generarPolizas`. Viaja como
 * parámetro —en vez de que cada sitio llame a `limpiar()` por su cuenta—
 * porque lo que importa no es limpiar: es DENUNCIAR, con el número de póliza,
 * que el texto que se emite no es el que estaba guardado.
 */
type Saneador = (crudo: string, numUnIdenPol: string, campo: string) => string;

/** Cuando no hay a quién denunciarle nada (el auxiliar de folios). */
const SANEADOR_MUDO: Saneador = (crudo) => limpiar(crudo).texto;

/**
 * DE UN PAGO REGISTRADO AL NODO QUE EL ANEXO 24 DECLARA.
 *
 * Tres formas y la elección no es libre: el método del pago la fija. Un pago
 * por cheque va en `Cheque` —con su número, que es la columna que hasta este
 * commit nadie escribía—, una transferencia en `Transferencia`, y el resto en
 * `OtrMetodoPago`, que es el nodo que existe justamente para no tener que
 * mentir sobre los otros dos.
 *
 * `sentido` decide de qué lado está nuestra cuenta bancaria: en un pago sale
 * de ella (es la ORIGEN) y en un cobro entra (es la DESTINO). Tratar los dos
 * igual pondría el dinero saliendo de la cuenta del cliente hacia la nuestra
 * declarada como origen, que es el rastro exactamente al revés.
 *
 * EL TEXTO LIBRE DE ESTE NODO PASA POR EL SANEADOR, y esa es una corrección de
 * la verificación adversarial. `DesCta` y `Concepto` ya se limpiaban; `Benef`
 * salía CRUDO de `vendors.company_name`, que es texto libre de 255 caracteres
 * del mismo origen que el nombre de cuenta —un catálogo importado de Excel—.
 * Se midió: un proveedor llamado «Aceros del Bajío\nSA de CV» hacía que
 * `exigirValorDeAtributo` lanzara y MATABA la generación del mes entera, con
 * un mensaje que nombra `@Benef` y no la póliza ni al proveedor. Un archivo
 * que se cae por un dato de UNA póliza no deja ni la lista de lo que hay que
 * arreglar, que es justamente el producto de este comando.
 *
 * Exported for the unit spec that ties its bank-code checks to the builder's
 * guard, and the cause of each gap to the remedy the accountant reads.
 */
export function rastroDePago(
  p: FilaDePago,
  sentido: 'sale' | 'entra',
  banco: FilaDeCuentaBancaria | undefined,
  sanear: Saneador,
  numUnIdenPol: string,
  /** The panel's code for a debit card (`debitCardMetPago`); 99 when the caller read none. */
  debitCardCode: string = METODO_A_SAT.debit_card,
  /** The c_MetPagos code an entry's own trace names (MNE-001-1285); a payment's comes from its method. */
  satMethodCode?: string
): RastroResuelto {
  const monto = importeAnexo24(p.payment_amount).texto;
  const moneda = p.currency_code;
  const tipCamb = rateAttribute(moneda, p.exchange_rate);

  // EL BENEFICIARIO Y SU RFC SON LA CONTRAPARTE, en los dos sentidos (#856).
  // PolizasPeriodo 1.3 define el RFC de los tres nodos de pago como «el
  // distinto del contribuyente que envía los datos, es decir, el RFC del
  // tercero vinculado»: el proveedor en un pago, el cliente en un cobro. El
  // nombre va con él para que el par nombre a una sola parte en el cruce de la
  // autoridad; así lo decidió el dueño el 20 de noviembre, sin clave de panel.
  // Nuestro propio RFC en un cobro validaba contra el patrón y contradecía la
  // documentación del esquema.
  const crudoBenef = p.contraparte;
  // A blank name does not go through the sanitizer: `limpiar('')` returns
  // '-', and a «-» declared as the beneficiary is a value nobody captured.
  // It stays blank, and `payeeGap` below turns it into the entry's motive.
  const blankBenef = crudoBenef.trim() === '';
  // Sanitizing records a notice that the Benef «se emite como» the cleaned
  // text, so it runs only once the node is certain to be emitted: a node left
  // out for a payee gap has no Benef to report.
  const emittedBenef = (): string =>
    sanear(crudoBenef, numUnIdenPol, `Benef del pago ${p.payment_number}`);
  // El RFC no se «limpia», se compacta: un espacio interior no se sustituye
  // por otro espacio, se quita. Es la misma normalización que `normalizarRfc`
  // en la DIOT, y por el mismo motivo — un RFC con un espacio guardado no es
  // otro RFC.
  const rfcBenef = (p.contraparte_rfc ?? '').toUpperCase().replace(/\s+/g, '');

  // BENEF AND RFC ARE REQUIRED ON ALL THREE NODES (#530). PolizasPeriodo 1.3
  // declares both use="required" on Cheque, Transferencia and OtrMetodoPago
  // alike: Benef with minLength 1, RFC with the RFC pattern. Leaving either
  // out does not make a thinner trace, it makes the SAT reject the whole
  // file, and an RFC without the shape of one fails the XSD and matches no one
  // in the authority's cross-check. So the node is left out and the entry is
  // named.
  //
  // The datum lives on the payee's record, not on the payment, so the motive
  // names that record: the vendor in a payment, the customer in a collection.
  // Its id goes along because a blank name is one of the causes.
  const shownName = blankBenef ? '' : ` «${limpiar(crudoBenef).texto}»`;
  const payee =
    sentido === 'sale'
      ? { who: 'el proveedor', record: 'del proveedor' }
      : { who: 'el cliente', record: 'del cliente' };
  const named = `${shownName} (id ${p.contraparte_id})`;
  const payeeGap = (node: string, which: string): RastroResuelto | undefined => {
    let said: string | undefined;
    if (blankBenef) {
      said = `no tiene nombre (el nombre ${payee.record} está vacío)`;
    } else if (rfcDeclarable(rfcBenef) === null) {
      said =
        rfcBenef === ''
          ? 'no tiene RFC capturado'
          : `tiene «${rfcBenef}» como RFC, que no tiene forma de RFC (12 caracteres persona moral o 13 física)`;
    }
    if (said === undefined) return undefined;
    return {
      motivo: `el beneficiario ${which}, ${payee.who}${named}, ${said}, y el nodo ${node} lo exige`,
      missingOnRecord: `el registro ${payee.record}${named}`,
    };
  };

  const crudoCuenta = numeroDeCuenta(banco);
  const nuestraCuenta =
    crudoCuenta === undefined ? undefined : crudoCuenta.replace(/\s+/g, '') || undefined;
  // MNE-001-502 · An account a person marked as at a foreign bank has no
  // c_Banco code (343's CHECK): it is declared as FOREIGN_BANK_CODE with its
  // bank_name in our side's `*Ext`. Only the mark does it. A missing code,
  // the name or the currency never do, and a code, if one were there, wins
  // with no name: a code is never sent together with a name.
  const ourCode = (banco?.sat_bank_code ?? '').trim() || undefined;
  const ourBankIsForeign = ourCode === undefined && banco?.bank_is_foreign === true;
  const nuestroBanco = ourCode ?? (ourBankIsForeign ? FOREIGN_BANK_CODE : undefined);
  const cuentaCapturada = (p.cuenta_destino ?? '').replace(/\s+/g, '') || undefined;
  const bancoCapturadoNal = (p.banco_destino_sat ?? '').trim() || undefined;
  const bancoCapturadoExt = (p.banco_destino_extranjero ?? '').trim() || undefined;
  // MNE-001-401 (#532): a foreign bank is declared as FOREIGN_BANK_CODE with
  // its full name in the `*Ext`. The name is free text (VARCHAR(150) in 064
  // and 335, the XSD's 150), so it goes through `sanear` like the beneficiary,
  // and only when the node is certain to be emitted.
  const foreignBankName = (raw: string, attribute: string): string =>
    sanear(raw, numUnIdenPol, `${attribute} del pago ${p.payment_number}`);

  // THE BANK CODES ARE REQUIRED TOO (#532). PolizasPeriodo 1.3 declares
  // Cheque/@BanEmisNal, Transferencia/@BancoOriNal and Transferencia/@BancoDestNal
  // use="required", type c_Banco. A foreign bank's name (`*Ext`) goes on top of
  // the code, never instead of it. A node without the code makes the SAT
  // reject the whole file, so the node is left out and the entry is named.
  const bankGap = (node: string, attribute: string, why: string): string =>
    `${why}, y el nodo ${node} exige ${attribute}`;
  // Our bank's code comes from the bank account the payment names, read when
  // the file is generated. Two causes, two remedies: with an account linked,
  // editing it fixes even a payment already registered; with none linked
  // (`--bank` is optional), `payment trace record --bank` (MNE-001-569) or
  // `receipt trace record --bank` (MNE-001-570) links one, checked against
  // the entry's lines. Reversing and registering again is never the remedy:
  // it leaves the original entry and its mirror untraced.
  //
  // What each leaf completes on a payment already registered, named by its
  // number so the line can be copied: the vendor side's, or the receipt's.
  const traceRecord = (flag: string): string =>
    `${sentido === 'sale' ? 'payment' : 'receipt'} trace record ${p.payment_number} ${flag} --reason <motivo>`;
  const namedAccount = (b: FilaDeCuentaBancaria): string =>
    `la cuenta bancaria «${limpiar(b.account_name).texto}» (id ${b.id})`;
  const ourBankGap = (node: string, attribute: string, what: string): RastroResuelto => {
    if (banco === undefined) {
      return {
        motivo: bankGap(node, attribute, `${what} se registró sin cuenta bancaria, así que no hay de ` +
          `dónde tomar la clave c_Banco de nuestro banco`),
        completedBy: traceRecord('--bank <cuenta>'),
      };
    }
    const account = namedAccount(banco);
    return {
      motivo: bankGap(node, attribute, `${what} ${sentido === 'sale' ? 'sale de' : 'entra a'} ${account}, que no tiene clave c_Banco`),
      missingOnBankAccount: account,
    };
  };
  // MNE-001-502 · our foreign bank's name, whole or not at all. The XSD caps
  // each `*Ext` at 150 characters, which are code points, counted on the text
  // as the sanitizer leaves it (`extCharacters`, the count `bank account` warns by).
  // A longer or blank name leaves the node out and names the account: it is
  // never truncated, because a cut name is a name nobody captured. `sanear`
  // runs only once the name goes out, so it reports only what is emitted.
  const ourForeignBank = (node: string, attribute: string, what: string): { ext?: string; gap?: RastroResuelto } => {
    if (!ourBankIsForeign || banco === undefined) return {};
    const blank = banco.bank_name.trim() === '';
    const length = extCharacters(banco.bank_name);
    if (blank || length > EXT_MAX_CHARACTERS) {
      const account = namedAccount(banco);
      return {
        gap: {
          motivo:
            `${what} ${sentido === 'sale' ? 'sale de' : 'entra a'} ${account}, de banco extranjero, cuyo nombre de banco ` +
            (blank
              ? `está vacío; el nodo ${node} lo declara en ${attribute}`
              : `tiene ${length} caracteres; el nodo ${node} lo declara en ${attribute}, que admite ` +
                `${EXT_MAX_CHARACTERS}, y el nombre no se recorta`),
          missingOnBankAccount: account,
          bankAccountFlag: `--bank <nombre de hasta ${EXT_MAX_CHARACTERS} caracteres>`,
        },
      };
    }
    return { ext: sanear(banco.bank_name, numUnIdenPol, `${attribute} de ${namedAccount(banco)}`) };
  };

  // #611 · In a receipt the origin is the customer's: its bank (the issuer of
  // its cheque) and its account, as `receipt record` captured them. A foreign
  // payer bank is declared as 999 with its name in `*Ext` (MNE-001-401).
  const payerForeign = (p.banco_origen_extranjero ?? '').trim() || undefined;
  const payerBank = (p.banco_origen_sat ?? '').trim() || (payerForeign !== undefined ? FOREIGN_BANK_CODE : undefined);
  const payerAccount = (p.cuenta_origen ?? '').replace(/\s+/g, '') || undefined;
  // A foreign payer bank already resolved to FOREIGN_BANK_CODE above, so the
  // only gap left is a receipt with no payer bank at all.
  const payerBankGap = (node: string, attribute: string, what: string): RastroResuelto => ({
    motivo: bankGap(node, attribute, `el banco del cliente de ${what} no está capturado`),
    completedBy: traceRecord('--payer-bank <clave>'),
  });

  if (p.payment_method === 'check' && sentido === 'entra') {
    // A customer's cheque: the customer's bank issued it, drawn on the
    // customer's account. Our bank account is not part of this node.
    const num = (p.check_number ?? '').trim();
    const what = num === '' ? `el cobro ${p.payment_number}` : `el cheque ${num}`;
    const gap = payeeGap('Cheque', num === '' ? `del cobro ${p.payment_number}` : `del cheque ${num}`);
    if (gap !== undefined) return gap;
    if (num === '') {
      return {
        motivo:
          `el cobro ${p.payment_number} se recibió en cheque y no tiene número de cheque capturado; ` +
          `el nodo Cheque lo exige`,
        completedBy: traceRecord('--check-number <número>'),
      };
    }
    if (xsdLength(num) > CHECK_NUMBER_MAX) return checkNumberGap(num, traceRecord('--check-number <número>'));
    if (payerBank === undefined) return payerBankGap('Cheque', 'BanEmisNal', what);
    if (payerAccount === undefined) {
      return {
        motivo: bankGap('Cheque', 'CtaOri', `la cuenta contra la que se giró ${what} no está capturada`),
        completedBy: traceRecord('--payer-account <cuenta>'),
      };
    }
    return {
      pago: {
        clase: 'cheque',
        num,
        banEmisNal: payerBank,
        ...(payerForeign !== undefined ? { banEmisExt: foreignBankName(payerForeign, 'BanEmisExt') } : {}),
        ctaOri: payerAccount,
        fecha: p.payment_date,
        benef: emittedBenef(),
        rfc: rfcBenef,
        monto,
        moneda,
        ...(tipCamb !== undefined ? { tipCamb } : {}),
      },
    };
  }

  if (p.payment_method === 'check') {
    const num = (p.check_number ?? '').trim();
    // The payee's record goes first. Its gap survives a new payment, so naming
    // the payment's gap first would have the reader pay again and find the
    // new entry blocked by the same record: two blocking entries for one.
    const gap = payeeGap('Cheque', num === '' ? `del pago ${p.payment_number}` : `del cheque ${num}`);
    if (gap !== undefined) return gap;
    if (num === '') {
      return {
        motivo:
          `el pago ${p.payment_number} se hizo por cheque y no tiene número de cheque capturado; ` +
          `el nodo Cheque lo exige`,
        completedBy: traceRecord('--check-number <número>'),
      };
    }
    if (xsdLength(num) > CHECK_NUMBER_MAX) return checkNumberGap(num, traceRecord('--check-number <número>'));
    if (banco === undefined || nuestroBanco === undefined) return ourBankGap('Cheque', 'BanEmisNal', `el cheque ${num}`);
    const foreign = ourForeignBank('Cheque', 'BanEmisExt', `el cheque ${num}`);
    if (foreign.gap !== undefined) return foreign.gap;
    if (nuestraCuenta === undefined) {
      const account = namedAccount(banco);
      return {
        motivo:
          `el pago ${p.payment_number} es un cheque y no se pudo resolver la cuenta de origen: ` +
          `${account} no tiene número guardado o no descifra`,
        missingOnBankAccount: account,
        bankAccountFlag: '--clabe <18 dígitos>',
      };
    }
    return {
      pago: {
        clase: 'cheque',
        num,
        banEmisNal: nuestroBanco,
        ...(foreign.ext !== undefined ? { banEmisExt: foreign.ext } : {}),
        ctaOri: nuestraCuenta,
        fecha: p.payment_date,
        benef: emittedBenef(),
        rfc: rfcBenef,
        monto,
        moneda,
        ...(tipCamb !== undefined ? { tipCamb } : {}),
      },
    };
  }

  if (p.payment_method === 'spei' || p.payment_method === 'wire' || p.payment_method === 'ach') {
    // The payee's record first, for the same reason as in the check above.
    const gap = payeeGap('Transferencia', `de la transferencia ${p.payment_number}`);
    if (gap !== undefined) return gap;
    if (sentido === 'entra') {
      // #611 · A receipt: the customer's bank and account are the origin, our
      // bank account the destination. Our account goes first: editing it
      // fixes even a receipt already registered, and its gap survives a new one.
      const what = `el cobro ${p.payment_number}`;
      if (banco === undefined || nuestroBanco === undefined) return ourBankGap('Transferencia', 'BancoDestNal', what);
      const foreign = ourForeignBank('Transferencia', 'BancoDestExt', what);
      if (foreign.gap !== undefined) return foreign.gap;
      const receivingAccount = cuentaCapturada ?? nuestraCuenta;
      if (receivingAccount === undefined) {
        const account = namedAccount(banco);
        return {
          motivo: bankGap('Transferencia', 'CtaDest', `${what} entra a ${account}, que no tiene número de cuenta guardado o no descifra`),
          missingOnBankAccount: account,
          bankAccountFlag: '--clabe <18 dígitos>',
        };
      }
      if (payerBank === undefined) return payerBankGap('Transferencia', 'BancoOriNal', `la transferencia ${p.payment_number}`);
      return {
        pago: {
          clase: 'transferencia',
          ...(payerAccount !== undefined ? { ctaOri: payerAccount } : {}),
          bancoOriNal: payerBank,
          ...(payerForeign !== undefined ? { bancoOriExt: foreignBankName(payerForeign, 'BancoOriExt') } : {}),
          ctaDest: receivingAccount,
          bancoDestNal: nuestroBanco,
          ...(foreign.ext !== undefined ? { bancoDestExt: foreign.ext } : {}),
          fecha: p.payment_date,
          benef: emittedBenef(),
          rfc: rfcBenef,
          monto,
          moneda,
          ...(tipCamb !== undefined ? { tipCamb } : {}),
        },
      };
    }
    const ctaDest = cuentaCapturada;
    if (ctaDest === undefined) {
      return {
        motivo:
          `el pago ${p.payment_number} es una transferencia y no tiene cuenta destino capturada; ` +
          `es el dato obligatorio del nodo Transferencia`,
        completedBy: traceRecord('--to-account <cuenta>'),
      };
    }
    const who = `la transferencia ${p.payment_number}`;
    if (nuestroBanco === undefined) return ourBankGap('Transferencia', 'BancoOriNal', who);
    const foreign = ourForeignBank('Transferencia', 'BancoOriExt', who);
    if (foreign.gap !== undefined) return foreign.gap;
    if (bancoCapturadoNal === undefined && bancoCapturadoExt === undefined) {
      return {
        motivo: bankGap('Transferencia', 'BancoDestNal', `${who} no tiene banco destino capturado`),
        completedBy: traceRecord('--to-bank <clave>'),
      };
    }
    const nodo: NodoDePago = {
      clase: 'transferencia',
      ...(nuestraCuenta !== undefined ? { ctaOri: nuestraCuenta } : {}),
      bancoOriNal: nuestroBanco,
      ...(foreign.ext !== undefined ? { bancoOriExt: foreign.ext } : {}),
      // The row stores one fact (064's CHECK): a national code, or a foreign name.
      bancoDestNal: bancoCapturadoNal ?? FOREIGN_BANK_CODE,
      ...(bancoCapturadoExt !== undefined ? { bancoDestExt: foreignBankName(bancoCapturadoExt, 'BancoDestExt') } : {}),
      ctaDest,
      fecha: p.payment_date,
      benef: emittedBenef(),
      rfc: rfcBenef,
      monto,
      moneda,
      ...(tipCamb !== undefined ? { tipCamb } : {}),
    };
    return { pago: nodo };
  }

  // El resto —efectivo, tarjeta, «otro»— va al nodo que existe para eso. No es
  // un cajón de sastre: es el nodo con el que el Anexo 24 admite que hubo un
  // pago que no fue ni cheque ni transferencia, y llevar un pago en efectivo
  // al nodo Transferencia sería una afirmación falsa sobre cómo se movió.
  const gap = payeeGap('OtrMetodoPago', `del pago ${p.payment_number}`);
  if (gap !== undefined) return gap;
  return {
    pago: {
      clase: 'otro',
      metPagoPol: satMethodCode ?? (p.payment_method === 'debit_card' ? debitCardCode : (METODO_A_SAT[p.payment_method] ?? '99')),
      fecha: p.payment_date,
      benef: emittedBenef(),
      rfc: rfcBenef,
      monto,
      moneda,
      ...(tipCamb !== undefined ? { tipCamb } : {}),
    },
  };
}

interface FilaDeDocumento {
  cfdi_uuid: string | null;
  total: string;
  currency_code: string;
  contraparte_rfc: string | null;
  /** The document's own rate; null where the document keeps none. */
  tipo_cambio: string | null;
}

/** A stamped payroll receipt of a run: its CFDI, the worker, the net pay it states. */
interface PayrollReceiptRow extends FilaDeDocumento {
  cfdi_uuid: string;
  employee_number: string;
}

/** The fraction digits PolizasPeriodo_1_3.xsd and AuxiliarFolios_1_3.xsd allow TipCamb. */
const TIPCAMB_DECIMALS = 5;

/**
 * The rate attribute only off the national currency and only when the rate
 * exists (PolizasPeriodo_1_3.xsd:62): a rate of 1.0 on MXN adds a datum that
 * means nothing.
 *
 * #1506 (decision review): the schema types TipCamb as xs:decimal with
 * `fractionDigits value="5"` (PolizasPeriodo_1_3.xsd:62-70, also :127, :180,
 * :275, :385, :448; AuxiliarFolios_1_3.xsd:61-68, :130, :188), and its
 * documentation makes it required once the rate is known. A rate is stored as
 * DECIMAL(19,10): a received CFDI's six-decimal TipoCambio, or a rate stored as
 * the inverse of a quote, used to go out as it stands and the XSD refused the
 * whole month. It is rounded half up to five decimals here, only in the
 * attribute: the document and its entry keep the full rate, and the amounts,
 * already at the cent, do not move.
 */
function rateAttribute(currency: string, rate: string | null): string | undefined {
  if (currency === 'MXN' || rate === null) return undefined;
  return new Decimal(rate).toDecimalPlaces(TIPCAMB_DECIMALS, Decimal.ROUND_HALF_UP).toString();
}

/**
 * MNE-001-875 · The origins whose voucher already declares the CFDI of its own
 * document, read by `soporteDe` below: `entry support add` refuses them, so a
 * CFDI is never linked twice to one voucher.
 */
export const SOURCES_WITH_OWN_CFDI: readonly string[] = [
  'bill', 'invoice', 'credit_note', VENDOR_CREDIT_NOTE_SOURCE, VENDOR_CREDIT_REFUND_SOURCE, 'pay_run', 'vendor_payment', 'customer_payment',
];

/** The sources whose entry keeps the UUID of a received credit note in `reference`: the note's, and its refund's. */
const RECEIVED_NOTE_SOURCES: readonly (string | null)[] = [VENDOR_CREDIT_NOTE_SOURCE, VENDOR_CREDIT_REFUND_SOURCE];

/** The source types whose document carries the voucher's own CFDI. */
type DocumentSource = 'bill' | 'invoice' | 'credit_note';
const DOCUMENT_SOURCES: readonly string[] = ['bill', 'invoice', 'credit_note'];
const DOCUMENT_NOUN: Readonly<Record<DocumentSource, string>> = {
  bill: 'el gasto',
  invoice: 'la factura',
  credit_note: 'la nota de crédito',
};

/** The accounts that keep the money of a payment left on account: no settled document moves them. */
async function advanceAccounts(entityId: string): Promise<Set<string>> {
  const r = await query<{ account_id: string }>(
    `SELECT account_id::text AS account_id FROM account_roles
      WHERE entity_id = $1 AND role IN ('anticipo_proveedores', 'anticipo_clientes') AND qualifier IS NULL`,
    [entityId]
  );
  return new Set(r.rows.map((x) => x.account_id));
}

/** Los documentos del periodo, también por lote y con la entidad en el SQL. */
async function documentosDePolizas(
  entityId: string,
  tipo: DocumentSource,
  ids: readonly string[]
): Promise<Map<string, FilaDeDocumento>> {
  if (ids.length === 0) return new Map();
  // A credit note's own stamped CFDI (type E, migration 049) is the voucher's
  // CompNal exactly as an invoice's is; its counterparty is the customer. A
  // note in another currency posts at its invoice's rate (MNE-001-955 part 2,
  // postCreditNoteEntry), so its TipCamb is that rate, the one its entry used.
  const sql =
    tipo === 'bill'
      ? `SELECT b.id::text AS id, b.cfdi_uuid, b.total_amount::text AS total, b.currency_code,
                v.tax_id AS contraparte_rfc, b.exchange_rate::text AS tipo_cambio
           FROM bills b JOIN vendors v ON v.id = b.vendor_id AND v.entity_id = $1
          WHERE b.id = ANY($2::uuid[]) AND b.entity_id = $1`
      : tipo === 'invoice'
        ? `SELECT i.id::text AS id, i.cfdi_uuid, i.total_amount::text AS total, i.currency_code,
                c.tax_id AS contraparte_rfc, i.exchange_rate::text AS tipo_cambio
           FROM invoices i JOIN customers c ON c.id = i.customer_id AND c.entity_id = $1
          WHERE i.id = ANY($2::uuid[]) AND i.entity_id = $1`
        : `SELECT n.id::text AS id, n.cfdi_uuid, n.total_amount::text AS total, n.currency_code,
                c.tax_id AS contraparte_rfc, i.exchange_rate::text AS tipo_cambio
           FROM credit_notes n JOIN customers c ON c.id = n.customer_id AND c.entity_id = $1
           LEFT JOIN invoices i ON i.id = n.invoice_id AND i.entity_id = $1
          WHERE n.id = ANY($2::uuid[]) AND n.entity_id = $1`;
  const r = await query<FilaDeDocumento & { id: string }>(sql, [entityId, [...ids]]);
  return new Map(r.rows.map((x) => [x.id, x]));
}

/**
 * The received credit notes, by their own CFDI row and keyed by the upper-case
 * UUID their entry keeps in `reference`. The row is the note's facts (total,
 * currency, rate, issuer); the entry's total would only be derived from them.
 */
async function receivedCreditNoteRows(entityId: string, uuids: readonly string[]): Promise<Map<string, FilaDeDocumento>> {
  if (uuids.length === 0) return new Map();
  const r = await query<FilaDeDocumento & { cfdi_uuid: string }>(
    `SELECT x.cfdi_uuid, x.total::text AS total, x.moneda AS currency_code,
            x.emisor_rfc AS contraparte_rfc, x.tipo_cambio::text AS tipo_cambio
       FROM xml_documents x
      WHERE x.entity_id = $1 AND upper(x.cfdi_uuid) = ANY($2::text[])`,
    [entityId, uuids.map((u) => u.toUpperCase())]
  );
  return new Map(r.rows.map((x) => [x.cfdi_uuid.toUpperCase(), x]));
}

/** MNE-001-875 · A CFDI linked to an entry by hand, as the file reads it. */
interface LinkedCfdiRow extends FilaDeDocumento {
  cfdi_uuid: string;
  cancelled: boolean;
}

/**
 * MNE-001-875 · The CFDI linked to each entry with `entry support add`, by
 * entry id. The link, the entry and the CFDI are all of this entity, in the
 * SQL. The counterparty is the CFDI's other party: its issuer, unless the
 * issuer is this entity. The UUID is written upper case, as the SAT's
 * TimbreFiscalDigital writes it.
 */
async function linkedCfdiRows(entityId: string, entryIds: readonly string[]): Promise<Map<string, LinkedCfdiRow[]>> {
  if (entryIds.length === 0) return new Map();
  const r = await query<LinkedCfdiRow & { journal_entry_id: string }>(
    `SELECT s.journal_entry_id::text AS journal_entry_id, upper(btrim(x.cfdi_uuid)) AS cfdi_uuid,
            x.total::text AS total, x.moneda AS currency_code, x.tipo_cambio::text AS tipo_cambio,
            CASE WHEN upper(btrim(x.emisor_rfc)) = upper(btrim(le.tax_id)) THEN x.receptor_rfc ELSE x.emisor_rfc END
              AS contraparte_rfc,
            (x.sat_validation_status = 'cancelled') AS cancelled
       FROM journal_entry_supports s
       JOIN journal_entries je ON je.id = s.journal_entry_id AND je.entity_id = $1
       JOIN xml_documents x ON x.id = s.xml_document_id AND x.entity_id = $1
       JOIN legal_entities le ON le.id = s.entity_id
      WHERE s.entity_id = $1 AND s.journal_entry_id = ANY($2::uuid[])
      ORDER BY s.journal_entry_id, s.linked_at, x.cfdi_uuid COLLATE "C"`,
    [entityId, [...entryIds]]
  );
  const byEntry = new Map<string, LinkedCfdiRow[]>();
  for (const { journal_entry_id, ...row } of r.rows) {
    byEntry.set(journal_entry_id, [...(byEntry.get(journal_entry_id) ?? []), row]);
  }
  return byEntry;
}

/**
 * The stamped receipts of each pay run, the entity on the worker. Only
 * `stamped`: a `failed` one holds a simulated UUID (the PAC simulator) and a
 * cancelled one supports nothing. The receipt states the net pay as its Total
 * and is in MXN (the payroll CFDI generator). Ordered so equal books give
 * equal bytes.
 * NOTE: `paychecks.cfdi_uuid` is a UUID column, which prints in lower case;
 * the UUID is written as the SAT's TimbreFiscalDigital writes it, upper case.
 */
async function payrollReceiptRows(entityId: string, runIds: readonly string[]): Promise<Map<string, PayrollReceiptRow[]>> {
  if (runIds.length === 0) return new Map();
  const r = await query<PayrollReceiptRow & { pay_run_id: string }>(
    `SELECT pc.pay_run_id::text AS pay_run_id, upper(pc.cfdi_uuid::text) AS cfdi_uuid, pc.net_pay::text AS total,
            'MXN' AS currency_code, e.rfc AS contraparte_rfc, NULL::text AS tipo_cambio, e.employee_number
       FROM paychecks pc JOIN employees e ON e.id = pc.employee_id AND e.entity_id = $1
      WHERE pc.pay_run_id = ANY($2::uuid[]) AND pc.cfdi_status = 'stamped' AND pc.cfdi_uuid IS NOT NULL
      ORDER BY e.employee_number COLLATE "C", pc.cfdi_uuid`,
    [entityId, [...runIds]]
  );
  const byRun = new Map<string, PayrollReceiptRow[]>();
  for (const { pay_run_id, ...receipt } of r.rows) {
    byRun.set(pay_run_id, [...(byRun.get(pay_run_id) ?? []), receipt]);
  }
  return byRun;
}

// ------------------------------------------------------------
// LA CONSTRUCCIÓN
// ------------------------------------------------------------

export interface OpcionesDePolizas {
  /** `--period`: nombre del periodo, 2026-02, o el id de un periodo fiscal. */
  periodo?: string;
  /** A qué requerimiento responde el archivo. No tiene valor por omisión. */
  solicitud: Solicitud;
  /** `--validate-uuids`. */
  validarUuids?: boolean;
  /** Quién genera. Sin él NO se archiva: `generado_por` es NOT NULL. */
  generadoPor?: string;
  /** `--dry-run`: recorre el camino entero, produce el XML y no archiva. */
  dryRun?: boolean;
  /** Verificaciones a correr. Por omisión, todas. */
  checks?: readonly PolizaCheckName[];
}

export interface MetaDePolizas {
  tenant_id: string;
  entity_id: string;
  rfc: string;
  anio: number;
  mes: string;
  period_name: string;
  desde: string;
  hasta: string;
  polizas: number;
  transacciones: number;
  /** Cuántas pólizas llevan nodo de pago resuelto. */
  con_rastro: number;
  /** Valor efectivo de `efirma_sellado_contabilidad_electronica`. */
  criterio_sellado: string;
  /** SIEMPRE false. No hay camino que selle. */
  sellada: boolean;
  /** false cuando `sat_bancos` está vacío: la clave de banco no se validó. */
  bancos_sembrados: boolean;
}

export interface PolizasGeneradas {
  xml: string;
  hash: string;
  bytes: number;
  nombre: string;
  meta: MetaDePolizas;
  hallazgos: HallazgoPoliza[];
  conteo: { blocking: number; warning: number };
  /**
   * false si hay un hallazgo que bloquea. El XML se construye igual.
   * CONTRACT: true only when the official XSD accepted these bytes (#608).
   */
  puedeEntregarse: boolean;
  totales: { debe: string; haber: string };
  /** null en ensayo, sin autor, o cuando no se puede entregar. */
  artefacto: ArtefactoArchivado | null;
  notaDeSellado: string;
}

const NOTA_SIN_SELLAR =
  'El archivo sale SIN SELLAR y NADA se ha presentado ante el SAT. La e.firma es el contribuyente ' +
  'firmando, no el software: construir el archivo y firmarlo son actos distintos y de manos distintas.';

/** Lo que se leyó del mayor, ya montado, para que las dos salidas lo compartan. */
interface Lectura {
  e: Contribuyente;
  periodo: PeriodoDeBalanza;
  /** MNE-001-1283 · December of a year with a year-end period, whose vouchers are here too. */
  withClosing: boolean;
  filas: FilaDePoliza[];
  renglones: Map<string, FilaDeRenglon[]>;
  dinero: Set<string>;
  control: Set<string>;
  bancos: Map<string, FilaDeCuentaBancaria>;
  catalogoBancos: CatalogoDeBancos;
  /** El soporte de cada póliza, ya resuelto por lote y no una consulta por fila. */
  gastos: Map<string, FilaDeDocumento>;
  facturas: Map<string, FilaDeDocumento>;
  creditNotes: Map<string, FilaDeDocumento>;
  /** MNE-001-896 · by the upper-case UUID of the note. */
  receivedNotes: Map<string, FilaDeDocumento>;
  payrollReceipts: Map<string, PayrollReceiptRow[]>;
  pagos: Map<string, FilaDePago>;
  cobros: Map<string, FilaDePago>;
  /** MNE-001-1284 · what each payment settles, by payment id. */
  settledBills: Map<string, SettledDocument[]>;
  settledInvoices: Map<string, SettledDocument[]>;
  /** MNE-001-1284 · the accounts of money left on account. */
  advances: Set<string>;
  /** MNE-001-595 · the traces of the entries with no payment behind them, by entry id. */
  entryTraces: Map<string, EntryTraceRow>;
  /** MNE-001-1251 · the bank account each refund was recorded through, by entry id. */
  refundBanks: Map<string, { id: string; name: string }>;
  /** MNE-001-875 · by entry id. */
  linkedCfdis: Map<string, LinkedCfdiRow[]>;
  /** MNE-001-959 · the c_MetPagos code the panel gives a debit-card payment. */
  debitCardCode: string;
}

/** Los `source_id` de las pólizas cuyo origen es de un tipo dado. */
function origenes(filas: readonly FilaDePoliza[], tipo: string): string[] {
  // Con un bucle y no con filter+map: `filter` no estrecha `source_id` de
  // `string | null`, así que la versión corta necesitaba un `as string` — una
  // aserción que sólo calla al compilador y que sobreviviría al día en que
  // alguien borrara la condición.
  const ids: string[] = [];
  for (const f of filas) {
    if (f.source_type === tipo && f.source_id !== null) ids.push(f.source_id);
  }
  return ids;
}

/** The `source_id` of the entries of one side's payments: the payment and its later events. */
function paymentIdsOf(filas: readonly FilaDePoliza[], side: 'vendor' | 'customer'): string[] {
  return [...new Set(filas.flatMap((f) => (paymentSideOf(f.source_type) === side && f.source_id !== null ? [f.source_id] : [])))];
}

async function leer(entityId: string, opts: OpcionesDePolizas): Promise<Lectura> {
  const e = await contribuyente(entityId);
  const periodo = await resolverPeriodoDeBalanza(entityId, {
    ...(opts.periodo !== undefined ? { periodo: opts.periodo } : {}),
  });
  const closing = periodo.mes === '12' ? await closingPeriodOf(entityId, periodo.anio) : null;
  // The year-end period named by its id or its name reads as December, and a
  // file with its vouchers alone would be December's without December.
  if (closing !== null && closing.id === periodo.fiscal_period_id) {
    throw new ValidationError({ key: 'e_accounting.request.closing_in_december' });
  }
  const filas = await polizasDelPeriodo(entityId, periodo, closing?.id ?? null);
  const lineas = await renglonesDe(entityId, filas.map((f) => f.id));
  const renglones = new Map<string, FilaDeRenglon[]>();
  for (const l of lineas) {
    const lista = renglones.get(l.journal_entry_id) ?? [];
    lista.push(l);
    renglones.set(l.journal_entry_id, lista);
  }
  const noteUuids = filas.flatMap((f) =>
    RECEIVED_NOTE_SOURCES.includes(f.source_type) && f.reference !== null ? [f.reference.trim()] : []
  );
  const vendorPaymentIds = paymentIdsOf(filas, 'vendor');
  const receiptIds = paymentIdsOf(filas, 'customer');
  const [dinero, control, bancos, catalogoBancos, gastos, facturas, creditNotes, receivedNotes, payrollReceipts, pagos, cobros, settledBills, settledInvoices, advances, entryTraces, refundBanks, linkedCfdis, debitCardCode] =
    await Promise.all([
      cuentasDeDinero(entityId),
      cuentasDeControl(entityId),
      cuentasBancarias(entityId),
      catalogoDeBancos(),
      documentosDePolizas(entityId, 'bill', origenes(filas, 'bill')),
      documentosDePolizas(entityId, 'invoice', origenes(filas, 'invoice')),
      documentosDePolizas(entityId, 'credit_note', [...origenes(filas, 'credit_note'), ...origenes(filas, CREDIT_NOTE_REFUND_SOURCE)]),
      receivedCreditNoteRows(entityId, noteUuids),
      payrollReceiptRows(entityId, [...new Set([...origenes(filas, 'pay_run'), ...origenes(filas, PAY_RUN_PAYMENT_SOURCE)])]),
      pagosAProveedores(entityId, vendorPaymentIds),
      cobrosDeClientes(entityId, receiptIds),
      settledDocumentsOf(entityId, 'vendor', vendorPaymentIds),
      settledDocumentsOf(entityId, 'customer', receiptIds),
      advanceAccounts(entityId),
      entryTracesOf(entityId, filas.filter((f) => takesOwnTrace(f.source_type, f.is_reversal)).map((f) => f.id)),
      bankAccountsOfRefunds(
        { query }, entityId, filas.filter((f) => f.source_type === VENDOR_CREDIT_REFUND_SOURCE || f.source_type === CREDIT_NOTE_REFUND_SOURCE).map((f) => f.id)
      ),
      linkedCfdiRows(entityId, filas.map((f) => f.id)),
      debitCardCodeOf(entityId, e.tenant_id),
    ]);
  return {
    e, periodo, withClosing: closing !== null, filas, renglones, dinero, control, bancos, catalogoBancos,
    gastos, facturas, creditNotes, receivedNotes, payrollReceipts, pagos, cobros, settledBills, settledInvoices, advances,
    entryTraces, refundBanks, linkedCfdis, debitCardCode,
  };
}

/** El comprobante y el rastro de una póliza, resueltos por su origen. */
interface Soporte extends RemedyCause {
  comprobantes: Comprobante[];
  pago?: NodoDePago;
  motivoSinRastro?: string;
  /**
   * El CFDI existe y su RFC de contraparte NO SIRVE para declararlo, así que
   * el nodo de comprobante se queda fuera. Es la explicación, para que la
   * póliza aparezca por su número en vez de perder el comprobante en silencio.
   * One per CFDI left out: a pay run carries one per receipt.
   */
  dropped?: Omit<DroppedCfdi, 'numUnIdenPol'>[];
  /** MNE-001-896 · Every UUID the origin carries, declared or not. */
  originCfdis?: string[];
  /** MNE-001-1284 · The node of each settled document, by its number: a line that names one carries that one. */
  settled?: ReadonlyMap<string, Comprobante>;
  /** MNE-001-1284 · The settled documents that hold no UUID, by their number. */
  withoutUuid?: string[];
}

/** What the origin of a voucher carries, for `origin-cfdi-without-node`; nothing when it carries nothing. */
function voucherOrigin(numUnIdenPol: string, s: Soporte): VoucherCfdis[] {
  const uuids = s.originCfdis ?? [];
  if (uuids.length === 0 && s.withoutUuid === undefined) return [];
  return [{ numUnIdenPol, uuids, ...(s.withoutUuid !== undefined ? { withoutUuid: s.withoutUuid } : {}) }];
}

/** One CFDI of the origin: its CompNal, or why its counterparty RFC cannot travel. */
type OriginCfdi =
  | { uuid: string; node: Comprobante }
  | { uuid: string; dropped: Omit<DroppedCfdi, 'numUnIdenPol'> };

function originCfdi(doc: FilaDeDocumento & { cfdi_uuid: string }, who: string): OriginCfdi {
  const uuid = doc.cfdi_uuid;
  const rfc = rfcDeclarable(doc.contraparte_rfc);
  if (rfc === null) {
    return {
      uuid,
      dropped: {
        uuid,
        motivo:
          `${who} trae el CFDI ` +
          `${uuid} y el RFC de la contraparte es «${(doc.contraparte_rfc ?? '').trim()}», ` +
          `que no tiene forma de RFC. El comprobante NO se declara: la autoridad cruza ese RFC ` +
          `contra las declaraciones del tercero, y uno mal formado no encuentra nada. Corrige el ` +
          `RFC del tercero y vuelve a generar.`,
      },
    };
  }
  const rate = rateAttribute(doc.currency_code, doc.tipo_cambio);
  return {
    uuid,
    node: {
      clase: 'nacional',
      uuid,
      rfc,
      montoTotal: importeAnexo24(doc.total).texto,
      ...(doc.currency_code !== 'MXN' ? { moneda: doc.currency_code } : {}),
      ...(rate !== undefined ? { tipCamb: rate } : {}),
    },
  };
}

/** The support of a voucher whose origin carries these CFDI and no payment. */
function supportOfCfdis(cfdis: readonly OriginCfdi[]): Soporte {
  return {
    comprobantes: cfdis.flatMap((c) => ('node' in c ? [c.node] : [])),
    dropped: cfdis.flatMap((c) => ('dropped' in c ? [c.dropped] : [])),
    originCfdis: cfdis.map((c) => c.uuid),
  };
}

/**
 * EL RFC QUE EL COMPROBANTE PUEDE LLEVAR.
 *
 * Es el mismo patrón que `polizas-xml.ts` exige en `CompNal/@RFC`, comprobado
 * AQUÍ y no allí, y la diferencia es todo el arreglo: allí LANZA, y la
 * verificación adversarial midió que un solo proveedor con un RFC de once
 * caracteres —`vendors.tax_id` es VARCHAR(50) SIN CHECK, lo dice la cabecera
 * de `diot/rfc.ts`— MATABA la generación del mes entera. El comando cuyo
 * producto es «la lista de lo que le falta a estas pólizas» no puede morirse
 * por una fila: se queda sin ESE nodo y se nombra la póliza.
 *
 * La comparación con la DIOT no es retórica: con el mismo dato, la DIOT emite
 * `DIOT-SIN-RFC` nombrando al proveedor y sigue con los demás.
 *
 * The pattern is the builder's own `RFC_PATTERN`, imported and not copied:
 * what this gate lets through is what the builder's guards accept, and
 * official-xsd.spec.ts ties the two. Exported for that test.
 */
export function rfcDeclarable(crudo: string | null): string | null {
  const rfc = (crudo ?? '').toUpperCase().replace(/\s+/g, '');
  return RFC_PATTERN.test(rfc) ? rfc : null;
}

/**
 * MNE-001-875 · The support of a voucher: what its origin carries, then each
 * CFDI linked to it by hand that the origin does not already declare. A linked
 * CFDI the SAT reports cancelled supports nothing: it gets no node and stays
 * a CFDI of the voucher, so `origin-cfdi-without-node` names it.
 */
function soporteDe(f: FilaDePoliza, L: Lectura, sanear: Saneador = SANEADOR_MUDO): Soporte {
  const trace = L.entryTraces.get(f.id);
  const source = originSupport(f, L, sanear);
  // MNE-001-595 · the trace `entry trace record` kept, for an entry with no payment registered behind it.
  const node: RastroResuelto = trace === undefined ? {} : nodeOfTrace(trace, f, L, sanear);
  const origin: Soporte = {
    ...source,
    ...(node.pago !== undefined ? { pago: node.pago } : {}),
    ...(node.motivo !== undefined ? { motivoSinRastro: node.motivo } : {}),
    ...remedyCause(node),
  };
  const declared = new Set((origin.originCfdis ?? []).map((u) => u.toUpperCase()));
  const linked = (L.linkedCfdis.get(f.id) ?? []).filter((d) => !declared.has(d.cfdi_uuid));
  if (linked.length === 0) return origin;
  // NOTE: the reason it joins is Spanish prose, so the noun is rendered in Spanish too.
  const who = textIn({ key: 'anexo24.voucher.origin.linked_support' }, 'es');
  const extra = supportOfCfdis(linked.filter((d) => !d.cancelled).map((d) => originCfdi(d, who)));
  return {
    ...origin,
    comprobantes: [...origin.comprobantes, ...extra.comprobantes],
    dropped: [...(origin.dropped ?? []), ...(extra.dropped ?? [])],
    originCfdis: [...(origin.originCfdis ?? []), ...linked.map((d) => d.cfdi_uuid)],
  };
}

/**
 * MNE-001-1284 · The CFDI of a payment's entry: its REP, the CFDI that
 * documents the movement, and then the one of each document the entry settles,
 * at the document's own total, currency and rate. A document with no UUID is
 * returned apart, by its number, for the finding that names it.
 */
function paymentCfdis(p: FilaDePago, f: FilaDePoliza, side: 'vendor' | 'customer', L: Lectura): Soporte {
  const cfdis: OriginCfdi[] = [];
  if (p.cfdi_uuid !== null) {
    const rfc = rfcDeclarable(p.contraparte_rfc);
    const rate = rateAttribute(p.currency_code, p.exchange_rate);
    cfdis.push(
      rfc !== null
        ? {
            uuid: p.cfdi_uuid,
            node: {
              clase: 'nacional',
              uuid: p.cfdi_uuid,
              rfc,
              montoTotal: importeAnexo24(p.payment_amount).texto,
              ...(p.currency_code !== 'MXN' ? { moneda: p.currency_code } : {}),
              ...(rate !== undefined ? { tipCamb: rate } : {}),
            },
          }
        : {
            uuid: p.cfdi_uuid,
            dropped: {
              uuid: p.cfdi_uuid,
              motivo:
                `el pago ${p.payment_number} trae el REP ${p.cfdi_uuid} y el RFC de la contraparte es ` +
                `«${(p.contraparte_rfc ?? '').trim()}», que no tiene forma de RFC. El comprobante de pago ` +
                `NO se declara.`,
            },
          }
    );
  }
  const documents = settledBy(
    (side === 'vendor' ? L.settledBills : L.settledInvoices).get(f.source_id ?? '') ?? [],
    f.id,
    (L.renglones.get(f.id) ?? []).map((l) => l.description)
  );
  const settled = new Map<string, Comprobante>();
  const withoutUuid: string[] = [];
  for (const d of documents) {
    const uuid = (d.cfdi_uuid ?? '').trim();
    if (uuid === '') {
      withoutUuid.push(d.number);
      continue;
    }
    // Two rows with one UUID are one CompNal: the file does not repeat a CFDI on a line.
    if (cfdis.some((c) => c.uuid.toUpperCase() === uuid.toUpperCase())) continue;
    const cfdi = originCfdi({ ...d, cfdi_uuid: uuid }, `${DOCUMENT_NOUN[side === 'vendor' ? 'bill' : 'invoice']} ${d.number}`);
    cfdis.push(cfdi);
    if ('node' in cfdi) settled.set(d.number, cfdi.node);
  }
  return { ...supportOfCfdis(cfdis), settled, ...(withoutUuid.length > 0 ? { withoutUuid } : {}) };
}

function originSupport(f: FilaDePoliza, L: Lectura, sanear: Saneador): Soporte {
  const documentSource = f.source_type === CREDIT_NOTE_REFUND_SOURCE ? 'credit_note' : f.source_type;
  if (documentSource !== null && DOCUMENT_SOURCES.includes(documentSource)) {
    if (f.source_id === null) return { comprobantes: [] };
    const source = documentSource as DocumentSource;
    const doc =
      source === 'bill'
        ? L.gastos.get(f.source_id)
        : source === 'invoice'
          ? L.facturas.get(f.source_id)
          : L.creditNotes.get(f.source_id);
    if (!doc || doc.cfdi_uuid === null) return { comprobantes: [] };
    return supportOfCfdis([originCfdi({ ...doc, cfdi_uuid: doc.cfdi_uuid }, DOCUMENT_NOUN[source])]);
  }

  // MNE-001-896 · The received note's UUID is on the entry itself, so it is a
  // CFDI of the origin even when its row is missing: then no node is made up
  // and `origin-cfdi-without-node` names it.
  // CONTRACT (MNE-001-1251): the voucher of its refund in money carries the same CFDI.
  if (RECEIVED_NOTE_SOURCES.includes(f.source_type)) {
    const uuid = (f.reference ?? '').trim();
    if (uuid === '') return { comprobantes: [] };
    const note = L.receivedNotes.get(uuid.toUpperCase());
    if (note === undefined) return { comprobantes: [], originCfdis: [uuid] };
    // NOTE: the reason it joins is Spanish prose, so the noun is rendered in Spanish too.
    const who = textIn({ key: 'anexo24.voucher.origin.received_credit_note' }, 'es');
    return supportOfCfdis([originCfdi({ ...note, cfdi_uuid: note.cfdi_uuid ?? uuid }, who)]);
  }

  if (f.source_type === 'pay_run' || f.source_type === PAY_RUN_PAYMENT_SOURCE) {
    const receipts = f.source_id !== null ? (L.payrollReceipts.get(f.source_id) ?? []) : [];
    return supportOfCfdis(
      receipts.map((r) =>
        originCfdi(r, textIn({ key: 'anexo24.voucher.origin.payroll_receipt', params: { employee: r.employee_number } }, 'es'))
      )
    );
  }

  const side = paymentSideOf(f.source_type);
  if (side !== null) {
    const p = f.source_id === null ? undefined : (side === 'vendor' ? L.pagos : L.cobros).get(f.source_id);
    // Only the payment's own entry moves the money; a later event on it declares its CFDI and no trace.
    if (f.source_type !== 'vendor_payment' && f.source_type !== 'customer_payment') {
      return p === undefined ? { comprobantes: [] } : paymentCfdis(p, f, side, L);
    }
    if (f.source_id === null) {
      return { comprobantes: [], motivoSinRastro: 'el asiento dice venir de un pago y no dice de cuál' };
    }
    if (p === undefined) {
      return {
        comprobantes: [],
        motivoSinRastro: `el pago ${f.source_id} del que dice venir el asiento no existe en esta entidad`,
      };
    }
    const banco = p.bank_account_id !== null ? L.bancos.get(p.bank_account_id) : undefined;
    const rastro = rastroDePago(p, side === 'vendor' ? 'sale' : 'entra', banco, sanear, f.entry_number, L.debitCardCode);
    return {
      ...paymentCfdis(p, f, side, L),
      ...(rastro.pago !== undefined ? { pago: rastro.pago } : {}),
      ...(rastro.motivo !== undefined ? { motivoSinRastro: rastro.motivo } : {}),
      ...remedyCause(rastro),
    };
  }

  return { comprobantes: [] };
}

/**
 * MNE-001-571 (#612) · THE TRACE OF ONE REGISTERED PAYMENT, judged as
 * `voucher generate` will judge its voucher: the same row, the same bank
 * account read live, the same `rastroDePago`. `side` is the payment's
 * table. Null when the payment is not this entity's, or when the entity
 * files no Anexo 24 (it is not a SAT taxpayer: `assertSatTaxpayer`). The causes come back
 * already in the invariant's shape (`remedyCause`), so the finding can be
 * written from them as the generator writes it.
 */
export async function traceOfOnePayment(
  entityId: string,
  side: 'vendor' | 'customer',
  paymentId: string
): Promise<{ voucher: string; paymentNumber: string; traced: boolean; motive: string; causes: RemedyCause } | null> {
  // Only the gate: an entity that files no Anexo 24 (not Mexican, or no RFC) has no voucher
  // to warn about. The payee is the counterparty, never the entity (#856).
  try {
    await contribuyente(entityId);
  } catch (err) {
    if (err instanceof ValidationError) return null;
    throw err;
  }
  const rows = side === 'vendor' ? await pagosAProveedores(entityId, [paymentId]) : await cobrosDeClientes(entityId, [paymentId]);
  const payment = rows.get(paymentId);
  if (payment === undefined) return null;
  const entry = await query<{ entry_number: string }>(
    `SELECT je.entry_number FROM ${side === 'vendor' ? 'vendor_payments' : 'customer_payments'} t
       JOIN journal_entries je ON je.id = t.journal_entry_id AND je.entity_id = $1
      WHERE t.id = $2 AND t.entity_id = $1`,
    [entityId, paymentId]
  );
  const voucher = entry.rows[0]?.entry_number ?? payment.payment_number;
  const bankAccount =
    payment.bank_account_id !== null ? (await cuentasBancarias(entityId)).get(payment.bank_account_id) : undefined;
  const result = rastroDePago(payment, side === 'vendor' ? 'sale' : 'entra', bankAccount, SANEADOR_MUDO, voucher);
  return {
    voucher,
    paymentNumber: payment.payment_number,
    traced: result.pago !== undefined,
    motive: result.motivo ?? '',
    causes: remedyCause(result),
  };
}

/**
 * `e-accounting voucher generate` · las pólizas del periodo.
 *
 * NO LANZA ante un hallazgo bloqueante: devuelve el XML construido con
 * `puedeEntregarse: false` y la lista entera. Es el criterio del catálogo de
 * F07b y no el de la balanza, y aquí importa más: el hallazgo típico de este
 * archivo es «a estas nueve pólizas les falta el rastro», y esa lista es el
 * producto. Un `throw` la habría convertido en una cadena de texto.
 *
 * Sí lanza cuando la petición es imposible —la entidad no existe, no es del
 * inquilino, no tiene RFC, el periodo no es un mes—: eso no es un hallazgo del
 * archivo, es un error de uso.
 */
export async function generarPolizas(
  entityId: string,
  opts: OpcionesDePolizas
): Promise<PolizasGeneradas> {
  const L = await leer(entityId, opts);
  const criterioSellado = await selladoDe(entityId, L.e.tenant_id);
  const untracedMoney = await untracedMoneyOf(entityId, L.e.tenant_id);

  const polizas: Poliza[] = [];
  const sinRastro: UntracedMoney[] = [];
  const sinComprobante: DroppedCfdi[] = [];
  const originCfdis: VoucherCfdis[] = [];
  const normalizados: { numUnIdenPol: string; campo: string; texto: string }[] = [];
  let conRastro = 0;
  const traceable = new Set([...L.bancos.values()].map((b) => b.gl_account_id));

  /** Limpia y, si tuvo que cambiar algo, lo apunta para que salga en un aviso. */
  const texto = (crudo: string, numUnIdenPol: string, campo: string): string => {
    const r = limpiar(crudo);
    if (r.cambiado) normalizados.push({ numUnIdenPol, campo, texto: r.texto });
    return r.texto;
  };

  for (const f of L.filas) {
    const lineas = L.renglones.get(f.id) ?? [];
    // El saneador viaja al soporte: el texto libre del nodo de pago —el
    // beneficiario, el nombre del banco extranjero— se limpia por el MISMO
    // camino que `DesCta` y `Concepto`, y por tanto se denuncia igual.
    const soporte = soporteDe(f, L, texto);
    for (const d of soporte.dropped ?? []) sinComprobante.push({ numUnIdenPol: f.entry_number, ...d });
    originCfdis.push(...voucherOrigin(f.entry_number, soporte));
    const money = moneyAccountsOf(f, lineas, L.dinero);
    const mueveDinero = lineas.some((l) => money.has(l.account_id));

    // DÓNDE CUELGA CADA NODO, y por qué ahí:
    //   · the CFDI, on every line it moves (MNE-001-1284): the expense, the
    //     VAT, the vendor and the bank. A line that names one of the documents
    //     a payment settles carries that one and not the others (`cfdisByLine`);
    //   · el pago, del renglón de la CUENTA DE DINERO, que es la que el
    //     movimiento bancario mueve, y sólo de ése.
    const iDinero = lineas.findIndex((l) => money.has(l.account_id));
    // The control line is the one of the vendors' or customers' account or, in
    // an entry that touches neither, the first that moves no money. It takes a
    // CFDI no other line took.
    const iRol = lineas.findIndex((l) => L.control.has(l.account_id));
    const iControl = iRol >= 0 ? iRol : lineas.findIndex((l) => !money.has(l.account_id));

    // Money moved with NO registered payment behind it (a bank fee from
    // reconciliation, a pay run, a transfer between own accounts). Whether it
    // blocks or only warns is the firm's answer to
    // `anexo24_voucher_money_without_trace`; a payment that exists and lacks
    // data (`motivoSinRastro`) always blocks.
    const withoutRegisteredPayment =
      mueveDinero && soporte.pago === undefined && soporte.motivoSinRastro === undefined;

    // The advance account of the payment's own entry holds what settled nothing;
    // in an application the same account is what the document consumes.
    const ownEntry = f.source_type === 'vendor_payment' || f.source_type === 'customer_payment';
    const cfdis = cfdisByLine(
      lineas, soporte.comprobantes, soporte.settled ?? new Map(), ownEntry ? L.advances : new Set(), Math.max(iControl, 0)
    );
    const transacciones: Transaccion[] = lineas.map((l, i) => {
      const debe = importeAnexo24(l.debit_amount ?? '0').texto;
      const haber = importeAnexo24(l.credit_amount ?? '0').texto;
      const comprobantes = cfdis[i];
      const pagos = i === iDinero && soporte.pago !== undefined ? [soporte.pago] : [];
      return {
        numCta: l.code,
        // El nombre de la cuenta también se limpia: un catálogo importado de
        // Excel trae saltos de línea, y el constructor rechaza el atributo
        // entero. Es el mismo caso que el `Desc` del catálogo de F07b.
        desCta: texto(l.name, f.entry_number, `DesCta de ${l.code}`),
        concepto: texto(
          l.description ?? f.description ?? f.entry_number,
          f.entry_number,
          `Concepto del renglón ${l.line_number}`
        ),
        debe,
        haber,
        ...(comprobantes.length > 0 ? { comprobantes } : {}),
        ...(pagos.length > 0 ? { pagos } : {}),
      };
    });

    if (mueveDinero) {
      if (soporte.pago !== undefined && iDinero >= 0) {
        conRastro++;
      } else {
        const traceCommand = traceCommandFor(f, moneyLegsOf(lineas, money), traceable, L.refundBanks.has(f.id));
        sinRastro.push({
          numUnIdenPol: f.entry_number,
          ...(withoutRegisteredPayment ? { withoutRegisteredPayment: true } : {}),
          // MNE-001-595 · proposed only when `entry trace record` would take the entry (MNE-001-1285).
          ...(withoutRegisteredPayment && traceCommand !== undefined ? { entryTraceRecord: traceCommand } : {}),
          ...remedyCause(soporte),
          motivo:
            soporte.motivoSinRastro ??
            `el asiento toca una cuenta de banco y no viene de ningún pago registrado ` +
              `(source_type ${f.source_type ?? 'nulo'}), así que no hay de dónde sacar la cuenta ` +
              `origen, el banco ni el beneficiario sin inventarlos`,
        });
      }
    }

    polizas.push({
      numUnIdenPol: f.entry_number,
      fecha: f.entry_date,
      concepto: texto(f.description ?? f.entry_number, f.entry_number, 'Concepto de la póliza'),
      transacciones,
    });
  }

  const hallazgos = correrVerificaciones(
    {
      polizas,
      sinRastro,
      untracedMoney,
      sinComprobante,
      originCfdis,
      bancos: L.catalogoBancos,
      validarUuids: opts.validarUuids === true,
      normalizados,
    },
    opts.checks ?? POLIZA_CHECK_NAMES
  );

  // A blocked file is still built, off-list codes included, because looking
  // at it is how the accountant fixes it (f07d). One the checks let through
  // keeps the builder's last-resort assertion: it cannot fire once they ran.
  const xml = construirPolizasXml(
    {
      rfc: L.e.rfc,
      anio: L.periodo.anio,
      mes: L.periodo.mes,
      solicitud: opts.solicitud,
      polizas,
    },
    { allowOffList: contarHallazgos(hallazgos).blocking > 0 }
  );

  // The schema's verdict comes AFTER the findings above, which name the
  // voucher, and never replaces them (#608). Whatever `opts.checks` asked for.
  hallazgos.push(...xsdFindings(xml, 'journal'));
  const conteo = contarHallazgos(hallazgos);
  const puedeEntregarse = conteo.blocking === 0;

  const meta: MetaDePolizas = {
    tenant_id: L.e.tenant_id,
    entity_id: entityId,
    rfc: L.e.rfc,
    anio: L.periodo.anio,
    mes: L.periodo.mes,
    period_name: L.periodo.period_name,
    desde: L.periodo.desde,
    hasta: L.periodo.hasta,
    polizas: polizas.length,
    transacciones: polizas.reduce((a, p) => a + p.transacciones.length, 0),
    con_rastro: conRastro,
    criterio_sellado: criterioSellado,
    sellada: false,
    bancos_sembrados: L.catalogoBancos.sembrado,
  };

  const artefacto = await archivarSiProcede(
    { entityId, meta, xml, hallazgos, puedeEntregarse, opts },
    'poliza',
    VERSION_POLIZAS
  );

  return {
    xml,
    hash: hashDelXml(xml),
    bytes: Buffer.byteLength(xml, 'utf8'),
    nombre: nombreDelArchivoDePolizas({ rfc: L.e.rfc, anio: L.periodo.anio, mes: L.periodo.mes }),
    meta,
    hallazgos,
    conteo,
    puedeEntregarse,
    totales: totalesDePolizas(polizas),
    artefacto,
    notaDeSellado: NOTA_SIN_SELLAR,
  };
}

// ------------------------------------------------------------
// LOS DOS AUXILIARES
// ------------------------------------------------------------

export type ClaseDeAuxiliar = 'folios' | 'accounts';

export interface AuxiliarGenerado {
  clase: ClaseDeAuxiliar;
  xml: string;
  hash: string;
  bytes: number;
  nombre: string;
  meta: MetaDePolizas;
  /**
   * For `folios`, a warning for every CFDI left out because its counterparty
   * RFC is unusable (`comprobante-sin-rfc-usable`), named by voucher, so the
   * auxiliary never drops a CFDI in silence; and, from MNE-001-896, one per
   * voucher whose origin carries a CFDI no node declares. For both, last, the one finding
   * that blocks: the official XSD's verdict on the bytes (`xsd`, #608).
   */
  findings: HallazgoPoliza[];
  /** CONTRACT: true only when the official XSD accepted these bytes (#608). */
  deliverable: boolean;
  artefacto: ArtefactoArchivado | null;
  notaDeSellado: string;
}

/**
 * `e-accounting subledger generate --kind folios|accounts`.
 *
 * LA FILA DEL CATÁLOGO, LITERAL: «Genera el auxiliar de folios de comprobantes
 * o el auxiliar de cuenta y subcuenta, que el SAT pide sólo a requerimiento».
 * Son dos archivos distintos y `--kind` elige cuál; no hay valor por omisión
 * porque entregar el auxiliar equivocado a un requerimiento es no contestarlo.
 *
 * COMPARTE CON LAS PÓLIZAS TODO LO QUE DE VERDAD ES LO MISMO: la lectura del
 * mayor (`leer`), la cabecera de solicitud, el nodo de comprobante y el
 * serializador. Ver la cabecera de `polizas-auxiliar-xml.ts`.
 */
export async function generarAuxiliar(
  entityId: string,
  clase: ClaseDeAuxiliar,
  opts: OpcionesDePolizas
): Promise<AuxiliarGenerado> {
  const L = await leer(entityId, opts);
  const criterioSellado = await selladoDe(entityId, L.e.tenant_id);

  const base = {
    rfc: L.e.rfc,
    anio: L.periodo.anio,
    mes: L.periodo.mes,
    solicitud: opts.solicitud,
  };

  let xml: string;
  let polizasContadas = 0;
  let transacciones = 0;
  let findings: HallazgoPoliza[] = [];

  if (clase === 'folios') {
    const detalles: DetalleDeFolios[] = [];
    const droppedCfdis: DroppedCfdi[] = [];
    const originCfdis: VoucherCfdis[] = [];
    for (const f of L.filas) {
      const soporte = soporteDe(f, L);
      for (const d of soporte.dropped ?? []) droppedCfdis.push({ numUnIdenPol: f.entry_number, ...d });
      originCfdis.push(...voucherOrigin(f.entry_number, soporte));
      // Sólo las pólizas CON comprobante. Una sin él no se omite por comodidad:
      // el auxiliar de folios relaciona folios, y un nodo vacío no relaciona
      // nada — el vacío ya lo denuncia `voucher generate`, que es su sitio.
      if (soporte.comprobantes.length === 0) continue;
      detalles.push({
        numUnIdenPol: f.entry_number,
        fecha: f.entry_date,
        comprobantes: soporte.comprobantes,
      });
    }
    polizasContadas = detalles.length;
    transacciones = detalles.reduce((a, d) => a + d.comprobantes.length, 0);
    xml = construirAuxiliarFoliosXml({ ...base, detalles });
    findings = [
      ...comprobanteSinRfcUsable(droppedCfdis),
      ...originCfdiWithoutNode(
        detalles.map((d) => nationalUuids(d.numUnIdenPol, d.comprobantes)),
        originCfdis,
        droppedCfdis
      ),
    ];
  } else {
    const cuentas = await cuentasDelAuxiliar(entityId, L);
    polizasContadas = L.filas.length;
    transacciones = cuentas.reduce((a, c) => a + c.movimientos.length, 0);
    xml = construirAuxiliarCuentasXml({ ...base, cuentas });
  }
  findings.push(...xsdFindings(xml, clase === 'folios' ? 'voucherAuxiliary' : 'accountAuxiliary'));
  const deliverable = contarHallazgos(findings).blocking === 0;

  const meta: MetaDePolizas = {
    tenant_id: L.e.tenant_id,
    entity_id: entityId,
    rfc: L.e.rfc,
    anio: L.periodo.anio,
    mes: L.periodo.mes,
    period_name: L.periodo.period_name,
    desde: L.periodo.desde,
    hasta: L.periodo.hasta,
    polizas: polizasContadas,
    transacciones,
    con_rastro: 0,
    criterio_sellado: criterioSellado,
    sellada: false,
    bancos_sembrados: L.catalogoBancos.sembrado,
  };

  const artefacto = await archivarSiProcede(
    { entityId, meta, xml, hallazgos: findings, puedeEntregarse: deliverable, opts },
    clase === 'folios' ? 'auxiliar_folios' : 'auxiliar_cuentas',
    clase === 'folios' ? VERSION_AUX_FOLIOS : VERSION_AUX_CTAS
  );

  return {
    clase,
    xml,
    hash: hashDelXml(xml),
    bytes: Buffer.byteLength(xml, 'utf8'),
    nombre: nombreDelArchivoAuxiliar(base, clase),
    meta,
    findings,
    deliverable,
    artefacto,
    notaDeSellado: NOTA_SIN_SELLAR,
  };
}

/**
 * Las cuentas del auxiliar, con su saldo inicial y final.
 *
 * LOS SALDOS NO SE VUELVEN A CALCULAR: salen de `getTrialBalance`, que es la
 * misma función que alimenta la balanza de F07b, y el SIGNO se resuelve con
 * `formatearImporte` y `naturDe`, que son las de `balanza-invariantes`. Repetir
 * aquí la resta de saldos habría sido la enésima copia — y, peor, una copia con
 * la trampa dentro: el mayor lleva la cuenta acreedora en negativo y el Anexo
 * 24 la declara en su propia naturaleza. Un `abs()` da la misma cifra por la
 * razón equivocada y falla justo en la acreedora sobregirada.
 */
async function cuentasDelAuxiliar(entityId: string, L: Lectura): Promise<CuentaAuxiliar[]> {
  const tb = await getTrialBalance(entityId, {
    ...(L.periodo.fiscal_period_id !== undefined
      ? { fiscalPeriodId: L.periodo.fiscal_period_id }
      : { sinceDate: L.periodo.desde, untilDate: L.periodo.hasta }),
  });

  // La naturaleza NO viene en la balanza y se pide aparte, de `normal_balance`
  // y no de `account_type`: una `contra_asset` —la depreciación acumulada— es
  // de tipo activo y de naturaleza ACREEDORA, y derivarla del tipo la
  // publicaría del revés. Es la nota de `naturDe` en balanza-invariantes.
  const nb = await query<{
    account_id: string;
    code: string;
    name: string;
    parent_code: string | null;
    is_header: boolean;
    codigo_agrupador_sat: string | null;
    normal_balance: string;
  }>(
    `SELECT a.id::text AS account_id, a.code, a.name, p.code AS parent_code, a.is_header,
            a.codigo_agrupador_sat, a.normal_balance
       FROM accounts a
       LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = $1
      WHERE a.entity_id = $1`,
    [entityId]
  );
  const naturPorCuenta = new Map(nb.rows.map((r) => [r.account_id, naturDe(r.normal_balance)]));

  // THE POPULATION OF THE PANEL (#1514). At the legal minimum an account two
  // or more levels under its cuenta de mayor is not declared: its movements
  // and balances go to the first-level subaccount it rolls up into, the
  // account the catalogue and the trial balance declare for it. Any other
  // answer keeps every account with movement on its own.
  const levels = await levelsOf(entityId, L.e.tenant_id);
  const filedUnder = levels === MINIMUM_LEVELS ? minimumFilingAccounts(nb.rows) : null;
  const idByCode = new Map(nb.rows.map((r) => [r.code, r.account_id]));
  const codeById = new Map(nb.rows.map((r) => [r.account_id, r.code]));
  const filedAccountOf = (accountId: string): string => {
    const under = filedUnder?.get(codeById.get(accountId) ?? '');
    return under === undefined ? accountId : (idByCode.get(under) ?? accountId);
  };

  const saldos = new Map<string, { ini: Decimal; fin: Decimal }>();
  for (const r of tb.rows) {
    const id = filedAccountOf(r.account_id);
    const s = saldos.get(id) ?? { ini: new Decimal(0), fin: new Decimal(0) };
    saldos.set(id, {
      ini: s.ini.plus(r.beginning_balance ?? '0'),
      fin: s.fin.plus(r.final_balance ?? r.ending_balance),
    });
  }

  // MNE-001-1283: with the year-end vouchers in December's file, the final
  // balance is the one after them, and December's own stops before. So it is
  // the opening plus every line the file lists, closing entries included even
  // when the reports leave them out: they are vouchers of the file.
  if (L.withClosing) {
    for (const s of saldos.values()) s.fin = s.ini;
    for (const l of [...L.renglones.values()].flat()) {
      const s = saldos.get(filedAccountOf(l.account_id));
      if (s) s.fin = s.fin.plus(l.debit_amount ?? '0').minus(l.credit_amount ?? '0');
    }
  }

  // Los movimientos, por cuenta, en el orden en que el mayor los tiene.
  const porCuenta = new Map<string, MovimientoAuxiliar[]>();
  const nombres = new Map(nb.rows.map((r) => [r.account_id, { code: r.code, name: r.name }]));
  for (const f of L.filas) {
    for (const l of L.renglones.get(f.id) ?? []) {
      const id = filedAccountOf(l.account_id);
      const lista = porCuenta.get(id) ?? [];
      lista.push({
        fecha: f.entry_date,
        numUnIdenPol: f.entry_number,
        concepto: limpiar(l.description ?? f.description ?? f.entry_number).texto,
        debe: importeAnexo24(l.debit_amount ?? '0').texto,
        haber: importeAnexo24(l.credit_amount ?? '0').texto,
      });
      porCuenta.set(id, lista);
    }
  }

  const cuentas: CuentaAuxiliar[] = [];
  for (const [accountId, movimientos] of porCuenta) {
    const s = saldos.get(accountId);
    const n = nombres.get(accountId);
    if (!n) continue;
    const signo = (naturPorCuenta.get(accountId) ?? 'D') === 'A' ? -1 : 1;
    cuentas.push({
      numCta: n.code,
      desCta: limpiar(n.name).texto,
      saldoIni: formatearImporte((s?.ini ?? new Decimal(0)).times(signo)),
      saldoFin: formatearImporte((s?.fin ?? new Decimal(0)).times(signo)),
      movimientos,
    });
  }
  // Por NumCta: el orden de las filas es parte de los bytes, y los bytes son lo
  // que un humano compara contra la entrega del mes pasado.
  cuentas.sort((a, b) => (a.numCta < b.numCta ? -1 : a.numCta > b.numCta ? 1 : 0));
  return cuentas;
}

// ------------------------------------------------------------
// LO COMÚN
// ------------------------------------------------------------

/**
 * El criterio de sellado. Se lee con su clave literal dentro de la llamada,
 * que es lo que E1.3 mide y lo que hace que contestar el panel cambie algo:
 * el valor viaja al artefacto, para que dentro de seis meses nadie tenga que
 * adivinar si aquel archivo iba firmado.
 */
async function selladoDe(entityId: string, tenantId: string): Promise<string> {
  // El contexto lleva SIEMPRE la entidad, no sólo el inquilino: dos sociedades
  // del mismo despacho pueden haber contestado distinto sobre su e.firma. Es
  // el mismo criterio que `contextoDePolitica` en balanza-service.
  const ctx = { tenantId: currentTenant() ?? tenantId, entityId };
  return (await getPolicy(ctx, 'efirma_sellado_contabilidad_electronica')).value;
}

/**
 * The firm's answer to `anexo24_niveles_a_presentar` (#1514), read with the
 * entity in the context like the sealing policy: which accounts the accounts
 * auxiliary declares, the same ones as the catalogue and the trial balance.
 */
async function levelsOf(entityId: string, tenantId: string): Promise<string> {
  const ctx = { tenantId: currentTenant() ?? tenantId, entityId };
  return (await getPolicy(ctx, 'anexo24_niveles_a_presentar')).value;
}

/**
 * The firm's answer to `anexo24_voucher_money_without_trace`, read with the
 * entity in the context like the sealing policy. A value outside the two
 * options (written straight into the table) falls back to the default,
 * `block`: an unknown answer never loosens what reaches the authority.
 */
async function untracedMoneyOf(entityId: string, tenantId: string): Promise<UntracedMoneyTreatment> {
  const ctx = { tenantId: currentTenant() ?? tenantId, entityId };
  const value = (await getPolicy(ctx, 'anexo24_voucher_money_without_trace')).value;
  return (UNTRACED_MONEY_TREATMENTS as readonly string[]).includes(value)
    ? (value as UntracedMoneyTreatment)
    : 'block';
}

/**
 * The firm's answer to `anexo24_debit_card_method`, read with the entity in
 * the context like the sealing policy, once per file. A value outside the
 * offered codes falls back to 99, which claims no instrument.
 */
async function debitCardCodeOf(entityId: string, tenantId: string): Promise<string> {
  const ctx = { tenantId: currentTenant() ?? tenantId, entityId };
  return debitCardMetPago((await getPolicy(ctx, 'anexo24_debit_card_method')).value);
}

async function archivarSiProcede(
  a: {
    entityId: string;
    meta: MetaDePolizas;
    xml: string;
    hallazgos: readonly HallazgoPoliza[];
    puedeEntregarse: boolean;
    opts: OpcionesDePolizas;
  },
  tipo: 'poliza' | 'auxiliar_folios' | 'auxiliar_cuentas',
  version: string
): Promise<ArtefactoArchivado | null> {
  const generadoPor = a.opts.dryRun === true ? undefined : a.opts.generadoPor;
  if (generadoPor === undefined || !a.puedeEntregarse) return null;
  return archivarArtefacto({
    tenantId: a.meta.tenant_id,
    entityId: a.entityId,
    tipo,
    version,
    rfc: a.meta.rfc,
    anio: a.meta.anio,
    mes: Number(a.meta.mes),
    tipoEnvio: 'N',
    xml: a.xml,
    politicaSellado: a.meta.criterio_sellado,
    hallazgos: a.hallazgos,
    generadoPor,
  });
}

/**
 * Deja el texto en condiciones de viajar en un atributo, Y DICE SI LO CAMBIÓ.
 *
 * `exigirValorDeAtributo` (xml.ts) RECHAZA el salto de línea, y con razón: la
 * normalización de XML 1.0 lo convertiría en espacio a espaldas del
 * contribuyente. Pero un concepto de asiento con salto de línea es un dato
 * normal —se teclea en un editor, o se pega desde Excel—, así que se limpia
 * ANTES en vez de dejar que el archivo entero muera por una póliza.
 *
 * Devolver `cambiado` no es un detalle: es lo que permite DENUNCIARLO, que es
 * el criterio exacto de `CAT-DESC-NORMALIZADA` en el catálogo de F07b. Limpiar
 * en silencio entrega un texto que el contribuyente nunca escribió.
 *
 * El texto vacío sale como `-`: un atributo obligatorio vacío invalida el
 * nodo, y un guion se ve.
 */
function limpiar(texto: string): { texto: string; cambiado: boolean } {
  const limpio = texto.replace(/\s+/g, ' ').trim();
  if (limpio === '') return { texto: '-', cambiado: texto !== '-' };
  return { texto: limpio, cambiado: limpio !== texto };
}
