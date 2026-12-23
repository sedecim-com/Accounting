import Decimal from 'decimal.js';
import type pg from 'pg';
import { query, withTransaction, currentTenant } from '../../database/connection.js';
import type { EntityScope } from '../../database/scope.js';
import { createJournalEntry, attestEntryAsync } from './posting.js';
import { reopenClosedPeriod, restorePeriodStatus } from './fiscal-calendar-service.js';
import { JournalEntryType } from '../../types/index.js';
import { sqlKeepsMexicanBooks } from '../jurisdiction/jurisdiction.js';
import { filedReturnInForce } from '../fiscal/filed-returns.js';
import { ValidationError, type KeyedText } from '../../utils/errors.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { atMinorUnit } from '../fx/conversion.js';

// ============================================================
// RECLASIFICACIÓN DEL IVA DE CFDI PPD MAL ACREDITADO.
//
// Hasta que el clasificador entró en la ruta viva, toda factura recibida
// mandaba su IVA a «IVA Acreditable» sin mirar el método de pago. Bajo PPD
// el IVA no es acreditable hasta que se paga la factura y llega el REP: lo
// ya registrado sobrestima el IVA acreditable de cada periodo.
//
// La corrección es una RECLASIFICACIÓN, no una reversión del asiento
// completo: los importes eran correctos y la cuenta no. Se mueve el saldo
// de «IVA Acreditable» a «IVA Pendiente de Acreditar» con un asiento
// propio, fechado en el periodo del hecho —reclasificar un IVA de marzo no
// es un movimiento de agosto—.
//
// Idempotente por construcción: cada reclasificación queda marcada con
// source_type='iva_reclass' y source_id = el asiento original, y el censo
// excluye lo ya reclasificado. Correrlo dos veces no duplica nada.
//
// MNE-001-1160: «already reclassed» means a reclass that stands. A reversed
// one gave its VAT back to 1130 (the cap in iva-cash-basis.ts no longer counts
// it), so the census lists the bill again with its current unpaid share; the
// dry run shows it before anything is written.
//
// MNE-001-681 (#854): the same remedy for a received PUE posted before
// MNE-001-492, whose entry also debited its VAT to 1130. It runs for one
// entity and one month (`censusUnpaidLegacyPue`), lists only the bills still
// unpaid, and refuses a month whose VAT return is kept as filed
// (filed_tax_returns, migration 337): that month changes only by an amended
// return (CFF art. 32). A PUE posted since MNE-001-492 debits 1135, so it is
// never listed.
// ============================================================

/** Otra corrida se adelantó: no es un fallo, es la idempotencia funcionando. */
class YaReclasificado extends Error {}

/** Marca que une la reclasificación con el asiento que corrige. */
export const ORIGEN_RECLASIFICACION = 'iva_reclass';

export interface HallazgoIvaPpd {
  entity_id: string;
  /** Saldo pendiente del documento: sólo esa parte del IVA se reclasifica. */
  saldo_documento: string;
  total_documento: string;
  entity_name: string;
  entry_id: string;
  entry_number: string;
  entry_date: Date;
  period_id: string;
  period_name: string;
  period_status: string;
  importe: string;
  cuenta_acreditable_id: string;
  cuenta_acreditable_code: string;
  cuenta_pendiente_id: string | null;
  cuenta_pendiente_code: string | null;
  bill_number: string | null;
  cfdi_uuid: string;
  /** MNE-001-681 · The method the CFDI states: 'PPD', or 'PUE' for a legacy PUE. */
  metodo_pago: string;
  /** MNE-001-681 · The tenant and the entry's month (YYYY-MM), for the filed-return check. */
  tenant_id: string;
  entry_month: string;
  bill_id: string;
  /** MNE-001-681 · What the reclass would move: the VAT of the unpaid share. */
  unpaid_vat: string;
}

const CENSO = `
WITH iva_acreditable AS (
  -- El rol manda; el código es la red por si la entidad no tiene
  -- sembrada la capa semántica.
  SELECT a.id, a.entity_id, a.code
  FROM accounts a
  LEFT JOIN account_roles ar
         ON ar.account_id = a.id AND ar.role = 'iva_acreditable' AND ar.qualifier IS NULL
  WHERE ar.id IS NOT NULL OR a.code = '1130'
),
iva_pendiente AS (
  SELECT a.id, a.entity_id, a.code
  FROM accounts a
  LEFT JOIN account_roles ar
         ON ar.account_id = a.id AND ar.role = 'iva_pendiente_acreditar' AND ar.qualifier IS NULL
  WHERE ar.id IS NOT NULL OR a.code = '1135'
)
SELECT
  le.id   AS entity_id,
  le.name AS entity_name,
  je.id   AS entry_id,
  je.entry_number,
  je.entry_date,
  fp.id     AS period_id,
  fp.period_name,
  fp.status AS period_status,
  jel.debit_amount AS importe,
  b.amount_due::text   AS saldo_documento,
  b.total_amount::text AS total_documento,
  acr.id   AS cuenta_acreditable_id,
  acr.code AS cuenta_acreditable_code,
  pen.id   AS cuenta_pendiente_id,
  pen.code AS cuenta_pendiente_code,
  b.bill_number,
  xd.cfdi_uuid,
  xd.metodo_pago,
  le.tenant_id,
  b.id AS bill_id,
  to_char(je.entry_date, 'YYYY-MM') AS entry_month
FROM journal_entry_lines jel
JOIN iva_acreditable acr ON acr.id = jel.account_id
JOIN journal_entries je  ON je.id = jel.journal_entry_id
JOIN fiscal_periods fp   ON fp.id = je.fiscal_period_id
JOIN legal_entities le   ON le.id = je.entity_id
JOIN bills b             ON b.id = je.source_id AND je.source_type = 'bill'
JOIN pre_registrations pr ON pr.bill_id = b.id
JOIN xml_documents xd    ON xd.id = pr.xml_document_id
LEFT JOIN iva_pendiente pen ON pen.entity_id = le.id
WHERE le.tenant_id = $1
  -- El IVA sobre base de flujo es LIVA, no GAAP: una entidad no mexicana
  -- no tiene IVA acreditable que aparcar. El resto del mecanismo ya la
  -- excluye (ar-ap-posting), y el censo no lo hacía.
  --
  -- EL PREDICADO SE INTERPOLA, NO SE ESCRIBE (J0.1, jurisdicciones.md 3.1):
  -- estaba copiado aquí y en iva-cash-basis, y las dos copias comparaban la
  -- columna en crudo, de modo que un país guardado en minúsculas o en blanco
  -- —CHAR(2) sin CHECK— quedaba fuera del censo aunque su catálogo fuera
  -- mexicano. Y SIGUE DENTRO DEL WHERE a propósito: este censo alimenta a
  -- reclasificar, que escribe asientos y puede reabrir periodos cerrados, así
  -- que la frontera no puede ser un filtro en memoria.
  AND ${sqlKeepsMexicanBooks('le')}
  AND je.status = 'posted'
  AND jel.debit_amount > 0
  AND xd.metodo_pago = $4
  -- MNE-001-681: a legacy PUE is asked for one month, and only while unpaid.
  AND ($5::date IS NULL OR (date_trunc('month', je.entry_date) = $5::date AND b.amount_due > 0))
  AND je.reversed_by_entry_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM journal_entries r
     WHERE r.source_type = $3 AND r.source_id = je.id AND r.status = 'posted'
       AND r.reversed_by_entry_id IS NULL
  )
  AND ($2::uuid IS NULL OR le.id = $2::uuid)
ORDER BY le.name, je.entry_date, je.entry_number`;

/** Qué hay que corregir. No escribe nada. */
export async function censarIvaPpd(
  tenantId: string,
  entityId?: string | null
): Promise<HallazgoIvaPpd[]> {
  const r = await query<HallazgoIvaPpd>(CENSO, [
    tenantId,
    entityId ?? null,
    ORIGEN_RECLASIFICACION,
    'PPD',
    null,
  ]);
  return r.rows.map(withUnpaidVat);
}

const withUnpaidVat = (h: HallazgoIvaPpd): HallazgoIvaPpd => ({
  ...h,
  unpaid_vat: unpaidShareOfIva(h.importe, h.saldo_documento, h.total_documento).toFixed(4),
});

const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Refuses by key when the month's VAT return is kept as filed. */
async function assertMonthNotFiled(scope: EntityScope, month: string, client?: pg.PoolClient): Promise<void> {
  const filed = await filedReturnInForce(scope, 'iva_monthly', month, client);
  if (filed) {
    throw new ValidationError(
      { key: 'iva_reclass.month_filed', params: { month, acknowledgement: filed.acknowledgementNumber } },
      'month'
    );
  }
}

/**
 * MNE-001-681 · The received PUE bills of one entity and month (YYYY-MM)
 * whose entry debited their VAT to the creditable account and that are still
 * unpaid, each with the VAT of its unpaid share. Writes nothing. Refuses by
 * key a malformed month and a month whose VAT return is kept as filed.
 */
export async function censusUnpaidLegacyPue(scope: EntityScope, month: string): Promise<HallazgoIvaPpd[]> {
  if (!ISO_MONTH.test(month)) {
    throw new ValidationError({ key: 'iva_reclass.month_invalid', params: { value: month } }, 'month');
  }
  await assertMonthNotFiled(scope, month);
  const r = await query<HallazgoIvaPpd>(CENSO, [
    scope.tenantId,
    scope.entityId,
    ORIGEN_RECLASIFICACION,
    'PUE',
    `${month}-01`,
  ]);
  return r.rows.map(withUnpaidVat);
}

export interface ResultadoReclasificacion {
  reclasificados: number;
  omitidos: HallazgoIvaPpd[];
  /** By key: whoever prints them renders them in its reader's language (#1373). */
  motivosOmision: Map<string, KeyedText>;
  fallos: Array<string | KeyedText>;
  montoReclasificado: number;
}

/**
 * The part of a document's IVA that is still unpaid, as the entry posts it.
 *
 * ONE rounding, to the figure the entry is posted at (#95): rounding once and
 * posting another scale left the difference in 1130, never creditable.
 * MNE-001-1006: since MNE-001-862 part 2g the ledger posts MXN to the cent
 * and refuses a finer line, so that rounding is to the cent, half up.
 * At four decimals 160 × 773.33 / 1,160 = 106.6662 was refused, and the
 * reclass of a document paid in part posted nothing. Its payments release
 * cents capped by what 1135 holds, so the 106.67 parked here is what they take.
 */
export function unpaidShareOfIva(iva: string, unpaid: string, total: string): Decimal {
  return atMinorUnit(new Decimal(iva).times(new Decimal(unpaid).dividedBy(total)));
}

export interface OpcionesReclasificacion {
  /** Reabre los periodos cerrados y los devuelve a su estado. 'locked' nunca. */
  reabrirCerrados?: boolean;
}

/**
 * Aplica la reclasificación. Cada asiento va en su propia transacción: un
 * fallo aislado no tira los que sí se pudieron corregir, y el censo del
 * siguiente intento vuelve a listarlo.
 */
export async function reclasificarIvaPpd(
  hallazgos: HallazgoIvaPpd[],
  actorUserId: string,
  opts: OpcionesReclasificacion = {}
): Promise<ResultadoReclasificacion> {
  const omitidos: HallazgoIvaPpd[] = [];
  const motivosOmision = new Map<string, KeyedText>();
  const fallos: Array<string | KeyedText> = [];
  // Los asientos creados, para atestarlos DESPUÉS de sus transacciones.
  // Se acumulan en vez de dispararse dentro del bucle porque el orquestador
  // vuelve a leer el asiento de la base: lanzarlo antes del commit es una
  // carrera contra el propio commit.
  const aAtestar: Array<{ entityId: string; entryId: string }> = [];
  let reclasificados = 0;
  let montoReclasificado = 0;

  const omitir = (h: HallazgoIvaPpd, motivo: KeyedText): void => {
    omitidos.push(h);
    motivosOmision.set(h.entry_id, motivo);
  };

  for (const h of hallazgos) {
    if (!h.cuenta_pendiente_id) {
      omitir(h, { key: 'accounting.vat_reclass.no_pending_account', params: { entity: h.entity_name } });
      continue;
    }
    if (h.period_status === 'locked') {
      omitir(h, { key: 'accounting.vat_reclass.period_locked', params: { period: h.period_name } });
      continue;
    }
    if (h.period_status !== 'open' && !opts.reabrirCerrados) {
      omitir(h, { key: 'accounting.vat_reclass.period_not_reopened', params: { period: h.period_name, status: h.period_status } });
      continue;
    }

    // SÓLO SE RECLASIFICA LA PARTE NO PAGADA.
    //
    // Éste era el defecto más caro del guion. Para un gasto PPD que ya se
    // pagó, su IVA YA es acreditable —LIVA art. 5 fracc. III: se acredita
    // cuando se paga— y está correctamente en la 1130. Moverlo a la 1135 lo
    // dejaba varado para siempre: el pago que lo liberaría ya ocurrió, y
    // nada reevalúa un pago contabilizado. El backfill destruía crédito
    // legítimo en vez de repararlo.
    const aReclasificar = unpaidShareOfIva(h.importe, h.saldo_documento, h.total_documento);

    if (aReclasificar.lessThanOrEqualTo(0)) {
      omitir(h, { key: 'accounting.vat_reclass.already_paid', params: { document: h.bill_number ?? h.entry_number } });
      continue;
    }

    const parcial = aReclasificar.lessThan(h.importe);
    const pue = h.metodo_pago === 'PUE';
    const share = ` ${aReclasificar.toFixed(4)} of ${new Decimal(h.importe).toFixed(4)}.`;
    const motivo = pue
      ? `VAT reclass: CFDI ${h.cfdi_uuid} is a PUE posted before MNE-001-492 and still unpaid; ` +
        'its VAT is creditable when paid (LIVA art. 5 fr. III).' + (parcial ? ` Unpaid share only:${share}` : '')
      : `Reclasificación de IVA: el CFDI ${h.cfdi_uuid} es PPD y su IVA no era acreditable ` +
        `al recibir la factura (se acredita con el REP).` +
        (parcial
          ? ` Sólo la parte no pagada: ${aReclasificar.toFixed(4)} de ${new Decimal(h.importe).toFixed(4)}.`
          : '');
    let estadoPrevio: string | null = null;

    try {
      if (h.period_status !== 'open') {
        const r = await reopenClosedPeriod(h.entity_id, h.period_id, actorUserId, motivo);
        estadoPrevio = r.previousStatus;
      }

      await withTransaction(async (client) => {
        // La exclusión del censo se evaluó en una lectura ANTERIOR y
        // separada: entre aquélla y esto cabe otra corrida. Se vuelve a
        // comprobar aquí, dentro de la transacción que escribe, que es lo
        // único que hace cierta la promesa de idempotencia de la cabecera.
        const yaHecha = await client.query(
          `SELECT 1 FROM journal_entries
            WHERE source_type = $1 AND source_id = $2 AND status = 'posted'
              AND reversed_by_entry_id IS NULL
            LIMIT 1`,
          [ORIGEN_RECLASIFICACION, h.entry_id]
        );
        if (yaHecha.rowCount && yaHecha.rowCount > 0) {
          throw new YaReclasificado();
        }
        // MNE-001-681: a return recorded since the dry run closes the month.
        // The filed-returns writer's lock orders this read after its write.
        if (pue) {
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`filed_tax_returns:${h.entity_id}:iva_monthly`]);
          await assertMonthNotFiled(
            { kind: 'entity', tenantId: h.tenant_id, entityId: h.entity_id }, h.entry_month, client
          );
        }

        const asiento = await createJournalEntry(
          h.entity_id,
          h.entry_date,
          JournalEntryType.CORRECTION,
          pue ? `VAT reclass, unpaid PUE — ${h.entry_number}` : `Reclasificación IVA PPD — ${h.entry_number}`,
          [
            {
              account_id: h.cuenta_pendiente_id as string,
              debit_amount: aReclasificar.toFixed(4),
              credit_amount: null,
              description: pue ? `VAT pending credit — CFDI ${h.cfdi_uuid}` : `IVA pendiente de acreditar — CFDI ${h.cfdi_uuid}`,
            },
            {
              account_id: h.cuenta_acreditable_id,
              debit_amount: null,
              credit_amount: aReclasificar.toFixed(4),
              description: pue
                ? `Out of creditable VAT — ${h.bill_number ?? h.entry_number}`
                : `Sale de IVA acreditable — ${h.bill_number ?? h.entry_number}`,
            },
          ],
          actorUserId,
          {
            autoPost: true,
            client,
            sourceType: ORIGEN_RECLASIFICACION,
            sourceId: h.entry_id,
            reference: h.entry_number,
          }
        );
        // Quien pasa `client` se queda con la transacción Y con la
        // atestación posterior al commit: así lo dice el contrato de
        // createJournalEntry (posting.ts). Este módulo no cumplía esa
        // segunda mitad, de modo que cada reclasificación dejaba un asiento
        // posteado sin `entry_hash`. Antes eso sólo lo excluía del sello en
        // silencio; desde ATE-1 vuelve INSELLABLE el periodo entero, así que
        // el incumplimiento del contrato dejó de ser gratis.
        aAtestar.push({ entityId: h.entity_id, entryId: asiento.id });
        // MNE-001-681: one row on the bill says why its VAT left the creditable account.
        await registrarAuditoria(client, {
          tenantId: h.tenant_id,
          legalEntityId: h.entity_id,
          userId: actorUserId,
          action: 'update',
          entityType: 'bills',
          entityId: h.bill_id,
          newValues: { iva_reclass_entry_id: asiento.id, amount: aReclasificar.toFixed(4), month: h.entry_month },
          reason: motivo,
        });
      });
      reclasificados += 1;
      montoReclasificado += aReclasificar.toNumber();
    } catch (e) {
      if (e instanceof YaReclasificado) {
        omitir(h, { key: 'accounting.vat_reclass.reclassed_meanwhile', params: { entry: h.entry_number } });
      } else {
        fallos.push(`${h.entry_number}: ${(e as Error).message}`);
      }
    } finally {
      if (estadoPrevio) {
        await restorePeriodStatus(
          h.entity_id, h.period_id, estadoPrevio, actorUserId,
          'Cierre restaurado tras la reclasificación de IVA PPD.'
        ).catch((e) =>
          fallos.push({
            key: 'accounting.vat_reclass.period_left_open',
            params: { period: h.period_name, reason: (e as Error).message },
          })
        );
      }
    }
  }

  const inquilino = currentTenant();
  if (inquilino) {
    for (const a of aAtestar) attestEntryAsync(inquilino, a.entityId, a.entryId);
  }

  return { reclasificados, omitidos, motivosOmision, fallos, montoReclasificado };
}
