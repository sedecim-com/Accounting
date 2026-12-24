import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../../database/connection.js';
import { queryTrialBalanceRows } from '../../reporting/report-service.js';
import { NotFoundError, ValidationError } from '../../../utils/errors.js';
import { entityUsesCashBasisIva, vatNotCredited } from '../../accounting/iva-cash-basis.js';
import { getPolicy } from '../../policy/policy-service.js';
import {
  desglosarDocumento,
  desgloseCero,
  ivaDelDesglose,
  sumarDesgloses,
  DECIMALES_DIOT,
  UNSTATED_REGIME_TREATMENTS,
  type PoliticaBaseExenta,
  type UnstatedRegimeTreatment,
} from './desglose.js';
import { hechosDelMes, rangoDelMes, readVendorUndoIvaMonth, type HechoPagado } from './hechos.js';
import { bloquean, type Hallazgo } from './hallazgos.js';
import { readWithheldVatCreditMonth } from '../../accounting/withheld-vat-parking.js';
import { withheldVatOfDiot } from './withheld-vat.js';
import { normalizarRfc } from './rfc.js';
import { resolverTercero, type PoliticasDelTercero, type TerceroCrudo } from './tercero.js';
import type { Proration } from '../../fiscal/iva-workpaper.js';
import type { BorderRegionDeclaration } from '../../jurisdiction/border-region.js';
import { borderRegionOfMonth, hasBorderRate, returnsAboveActs, splitCreditNotes } from './sat-batch.js';
import type {
  DiotConstruida,
  DocumentoDelRenglon,
  PoliticaAplicada,
  RenglonDiot,
  TotalesDiot,
} from './modelo.js';

// ============================================================
// F07c · LA DIOT, ARMADA
//
// Junta las cuatro piezas: el hecho (hechos.ts, que es el mayor), el desglose
// por tasa (desglose.ts, que es aritmética), el tercero (tercero.ts, que es
// el catálogo) y las tres políticas del panel.
//
// LAS TRES POLÍTICAS SE LEEN AQUÍ, CON SU CLAVE LITERAL, y cada una cambia el
// resultado de verdad:
//   · diot_tipo_operacion_por_omision → con qué tipo se declara un proveedor
//     que no lo tiene capturado, o si no se declara la DIOT.
//   · diot_tercero_sin_rfc            → si el proveedor sin RFC usable
//     bloquea la declaración o viaja como tercero global (15).
//   · diot_iva_exento_y_base          → si un renglón exento sin base
//     bloquea, se deriva del subtotal o se omite.
//   · diot_untaxed_line_without_regime → whether a bill line captured with no
//     tax and no regime blocks the month or is left out (#1511).
//   · diot_default_operation_type_foreign → the same, for a foreign supplier
//     (05), whose catalogue (§3.1: 02, 03, 07) excludes the national 85.
//   · diot_creditable_iva_proportion → whether the SAT batch file declares
//     all IVA paid as tied exclusively to taxed activities, or at the IVA
//     workpaper's proportion in the proportion boxes (MNE-001-1167; applied in
//     sat-batch.ts). Its default is refused here when the ledger shows exempt
//     revenue in the fiscal year, or the paper prorates the month
//     (proportionFindings).
//   · diot_third_party_vat → whether a bill paid on behalf of a third party
//     (the third-party receivable role, MNE-001-1003) is left out of the DIOT, the default,
//     or declared with its IVA as not creditable (thirdPartyVatTreatment).
//   · withheld_vat_credit_month → the IVA withheld to a supplier is declared
//     as creditable after its remittance, its one answer (MNE-001-909, 1307;
//     withheld-vat.ts).
//
// ARMAR NO SE NIEGA; ENTREGAR SÍ. `construirDiot` termina siempre y devuelve
// todos los hallazgos, porque las dos políticas que se niegan prometen
// nombrar a los proveedores EN PLURAL: lanzar al primero obligaría a una
// vuelta por proveedor. El que se planta es el serializador, que mira
// `bloquean()`.
// ============================================================

/** SAT código agrupador for exempt sales: 401.07 and its cash and credit children. */
export const EXEMPT_REVENUE_GROUPING_CODES: readonly string[] = ['401.07', '401.08', '401.09'];

/**
 * What `diot_creditable_iva_proportion` says about this DIOT.
 *
 * `taxed_only` declares every peso of IVA as tied exclusively to taxed
 * activities. That is only true for an entity with no exempt activity, so
 * exempt revenue in the fiscal year (up to the DIOT month) blocks it, whether
 * the value was answered or not. Left unanswered, it travels as a notice on
 * every DIOT, so the default is never applied in silence.
 */
export function proportionFindings(
  policy: { value: string; defined: boolean },
  exemptRevenue: string,
  proration: Proration | null = null
): Hallazgo[] {
  const policyKey = 'diot_creditable_iva_proportion';
  // MNE-001-1167 · The file declares the IVA as the paper credits it; what is named is the proportion it used,
  // or that the ledger's exempt revenue moved none (the paper's acts are the month's collected sales).
  if (policy.value === 'workpaper_proration') {
    if (proration) {
      return [{
        codigo: 'DIOT-IVA-AT-WORKPAPER-PROPORTION',
        severidad: 'aviso',
        politica: policyKey,
        mensaje: {
          key: 'diot.finding.iva_at_workpaper_proportion',
          params: {
            factor: proration.factor, taxedActs: proration.taxedActs, totalActs: proration.totalActs,
            from: proration.reference.desde, to: proration.reference.hasta,
          },
        },
      }];
    }
    if (!new Decimal(exemptRevenue).greaterThan(0)) return [];
    return [{
      codigo: 'DIOT-EXEMPT-REVENUE-NOT-PRORATED',
      severidad: 'aviso',
      politica: policyKey,
      mensaje: { key: 'diot.finding.exempt_revenue_not_prorated', params: { exemptRevenue, groupingCodes: EXEMPT_REVENUE_GROUPING_CODES.join(', ') } },
    }];
  }
  if (policy.value !== 'taxed_only') return [];
  const findings: Hallazgo[] = [];
  if (proration) {
    findings.push({
      codigo: 'DIOT-WORKPAPER-PRORATION-UNDER-TAXED-ONLY',
      severidad: 'bloqueante',
      politica: policyKey,
      mensaje: {
        key: 'diot.finding.workpaper_proration_under_taxed_only',
        params: { factor: proration.factor, from: proration.reference.desde, to: proration.reference.hasta },
      },
    });
  }
  if (new Decimal(exemptRevenue).greaterThan(0)) {
    findings.push({
      codigo: 'DIOT-EXEMPT-REVENUE-WITHOUT-PROPORTION',
      severidad: 'bloqueante',
      politica: 'diot_creditable_iva_proportion',
      mensaje: {
        key: 'diot.finding.exempt_revenue_without_proportion',
        params: { exemptRevenue, groupingCodes: EXEMPT_REVENUE_GROUPING_CODES.join(', ') },
      },
    });
  }
  if (!policy.defined) {
    findings.push({
      codigo: 'DIOT-PROPORTION-BY-DEFAULT',
      severidad: 'aviso',
      politica: 'diot_creditable_iva_proportion',
      mensaje: { key: 'diot.finding.proportion_by_default' },
    });
  }
  return findings;
}

/**
 * Exempt revenue (credit − debit) posted from January 1 to the end of the DIOT
 * month, read through report-service on the DIOT's client (MNE-001-437, #101).
 * Closing entries are left out, as the provisional ISR leaves them out
 * (MNE-001-059): in December the year-end close sweeps the very revenue this
 * looks for, and with it counted the month would not block `taxed_only`. The
 * report panel does not touch a tax figure (`ignoreClosingPolicy`).
 */
export async function exemptRevenueOfYear(
  client: pg.PoolClient,
  entityId: string,
  year: number,
  until: string
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM accounts WHERE entity_id = $1 AND codigo_agrupador_sat = ANY($2::text[])`,
    [entityId, [...EXEMPT_REVENUE_GROUPING_CODES]]
  );
  const exempt = new Set(rows.map((r) => r.id));
  const balance = await queryTrialBalanceRows(
    entityId,
    { sinceDate: `${String(year)}-01-01`, untilDate: until, ignoreClosingPolicy: true, excludeClosingEntries: true },
    client
  );
  return balance
    .filter((r) => exempt.has(r.account_id))
    .reduce((sum, r) => sum.plus(r.credit_total).minus(r.debit_total), new Decimal(0))
    .toFixed(4);
}

export interface OpcionesDiot {
  tenantId: string;
  entityId: string;
  anio: number;
  /** 1–12. */
  mes: number;
  /** Para leer dentro de la transacción del llamador. */
  client?: pg.PoolClient;
}

interface FilaContribuyente {
  tenant_id: string;
  name: string;
  tax_id: string | null;
  tax_id_type: string | null;
  incorporation_country: string | null;
  border_region: BorderRegionDeclaration['region'] | null;
  border_region_from: string | null;
}

/**
 * El contribuyente que declara.
 *
 * ACOTADO POR INQUILINO Y CON EL RFC NORMALIZADO, que son los dos defectos de
 * gravedad 2 que la auditoría de F07b encontró en la función equivalente de
 * la balanza: sin `tenant_id` en el WHERE, y con la RLS inerte, verificar la
 * declaración de una entidad ajena resolvía —y archivaba— datos de otro
 * despacho; y sin normalizar, el mismo RFC guardado con espacios funcionaba
 * por un camino y moría por el otro.
 */
async function contribuyente(
  client: pg.PoolClient,
  tenantId: string,
  entityId: string
): Promise<{ rfc: string; razonSocial: string; borderRegion: BorderRegionDeclaration | null }> {
  const { rows } = await client.query<FilaContribuyente>(
    `SELECT tenant_id, name, tax_id, tax_id_type, incorporation_country,
            border_region, to_char(border_region_from, 'YYYY-MM-DD') AS border_region_from
       FROM legal_entities
      WHERE id = $1 AND tenant_id = $2`,
    [entityId, tenantId]
  );
  const fila = rows[0];
  if (!fila) throw new NotFoundError('Entidad legal', entityId);

  if (!(await entityUsesCashBasisIva(client, entityId))) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.diot.entity_not_mexican',
        params: { name: fila.name, country: fila.incorporation_country ?? '—' },
      },
      'entity_id'
    );
  }

  const rfc = normalizarRfc(fila.tax_id);
  if (rfc === '') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.diot.entity_without_rfc', params: { name: fila.name } }, 'tax_id');
  }
  const borderRegion = fila.border_region && fila.border_region_from ? { region: fila.border_region, from: fila.border_region_from } : null;
  return { rfc, razonSocial: fila.name, borderRegion };
}

async function terceros(
  client: pg.PoolClient,
  entityId: string,
  vendorIds: readonly string[]
): Promise<Map<string, TerceroCrudo>> {
  const porId = new Map<string, TerceroCrudo>();
  if (vendorIds.length === 0) return porId;
  const { rows } = await client.query<{
    id: string;
    company_name: string;
    tax_id: string | null;
    tax_id_type: string | null;
    tipo_tercero: string | null;
    tipo_operacion: string | null;
    id_fiscal_extranjero: string | null;
    pais_residencia: string | null;
    nacionalidad: string | null;
    foreign_tax_jurisdiction: string | null;
  }>(
    `SELECT id, company_name, tax_id, tax_id_type, tipo_tercero, tipo_operacion,
            id_fiscal_extranjero, pais_residencia, nacionalidad, foreign_tax_jurisdiction
       FROM vendors
      WHERE entity_id = $1 AND id = ANY($2::uuid[])`,
    [entityId, [...vendorIds]]
  );
  for (const r of rows) {
    porId.set(r.id, {
      vendorId: r.id,
      nombre: r.company_name,
      taxId: r.tax_id,
      taxIdType: r.tax_id_type,
      tipoTercero: r.tipo_tercero,
      tipoOperacion: r.tipo_operacion,
      idFiscalExtranjero: r.id_fiscal_extranjero,
      paisResidencia: r.pais_residencia,
      nacionalidad: r.nacionalidad,
      foreignJurisdiction: r.foreign_tax_jurisdiction,
    });
  }
  return porId;
}

const BASES_EXENTAS: readonly string[] = ['exigir_base', 'derivar_del_subtotal', 'omitir_y_avisar'];

/**
 * `diot_untaxed_line_without_regime` as the breakdown applies it (#1511). A
 * value its catalogue does not hold blocks the month, as for the other keys,
 * and the lines are treated under the default meanwhile.
 */
export function unstatedRegimeTreatment(value: string, findings: Hallazgo[]): UnstatedRegimeTreatment {
  if ((UNSTATED_REGIME_TREATMENTS as readonly string[]).includes(value)) return value as UnstatedRegimeTreatment;
  findings.push({
    codigo: 'DIOT-POLITICA-FUERA-DE-CATALOGO',
    severidad: 'bloqueante',
    politica: 'diot_untaxed_line_without_regime',
    mensaje: {
      key: 'diot.finding.policy_out_of_catalogue',
      params: { policy: 'diot_untaxed_line_without_regime', value, allowed: UNSTATED_REGIME_TREATMENTS.join(', ') },
    },
  });
  return 'block';
}

/** MNE-001-1003 · The panel key that decides whether the DIOT declares a bill paid on behalf of a third party. */
export const THIRD_PARTY_VAT_POLICY = 'diot_third_party_vat';

/** Its answers, the default first. */
export const THIRD_PARTY_VAT_TREATMENTS = ['exclude', 'declare_not_creditable'] as const;
export type ThirdPartyVatTreatment = (typeof THIRD_PARTY_VAT_TREATMENTS)[number];

/**
 * `diot_third_party_vat` as the DIOT applies it. A value its catalogue does
 * not hold blocks the month, as for the other keys, and the bills are left out
 * meanwhile.
 */
export function thirdPartyVatTreatment(value: string, findings: Hallazgo[]): ThirdPartyVatTreatment {
  if ((THIRD_PARTY_VAT_TREATMENTS as readonly string[]).includes(value)) return value as ThirdPartyVatTreatment;
  findings.push({
    codigo: 'DIOT-POLITICA-FUERA-DE-CATALOGO',
    severidad: 'bloqueante',
    politica: THIRD_PARTY_VAT_POLICY,
    mensaje: {
      key: 'diot.finding.policy_out_of_catalogue',
      params: { policy: THIRD_PARTY_VAT_POLICY, value, allowed: THIRD_PARTY_VAT_TREATMENTS.join(', ') },
    },
  });
  return 'exclude';
}

/**
 * MNE-001-1003 · Under `exclude`, the facts of the bills paid on behalf of a
 * third party leave the DIOT: the IVA is the third party's, not the entity's.
 * Each is named with `DIOT-THIRD-PARTY-LEFT-OUT`, and the notice that would
 * have put its IVA in field 37 goes with it. Under `declare_not_creditable`
 * nothing changes: the IVA is declared as not creditable, as for a
 * non-deductible expense.
 */
export function leaveOutThirdPartyBills(
  treatment: ThirdPartyVatTreatment,
  facts: readonly HechoPagado[],
  factFindings: readonly Hallazgo[],
  thirdPartyBills: ReadonlySet<string>
): { facts: HechoPagado[]; findings: Hallazgo[] } {
  if (treatment !== 'exclude' || thirdPartyBills.size === 0) return { facts: [...facts], findings: [...factFindings] };
  const leftOut = facts.filter((h) => thirdPartyBills.has(h.billId));
  const out = new Set(leftOut.map((h) => h.billId));
  return {
    facts: facts.filter((h) => !out.has(h.billId)),
    findings: [
      ...factFindings.filter((h) => !(h.codigo === 'DIOT-IVA-NOT-CREDITABLE' && h.documentId && out.has(h.documentId))),
      ...leftOut.map((h): Hallazgo => ({
        codigo: 'DIOT-THIRD-PARTY-LEFT-OUT',
        severidad: 'aviso',
        politica: THIRD_PARTY_VAT_POLICY,
        documentId: h.billId,
        documentNumber: h.billNumber,
        mensaje: { key: 'diot.finding.third_party_left_out', params: { billNumber: h.billNumber, iva: h.nonCreditableVat } },
      })),
    ],
  };
}

export async function construirDiot(opciones: OpcionesDiot): Promise<DiotConstruida> {
  const { tenantId, entityId, anio, mes } = opciones;
  if (!Number.isInteger(mes) || mes < 1 || mes > 12) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.diot.month', params: { month: String(mes) } }, 'mes');
  }

  const ejecutar = async (client: pg.PoolClient): Promise<DiotConstruida> => {
    const { rfc, razonSocial, borderRegion } = await contribuyente(client, tenantId, entityId);
    const ctx = { tenantId, entityId };

    // ── LAS TRES POLÍTICAS DEL PANEL ────────────────────────────────────
    const pTipoOperacion = await getPolicy(ctx, 'diot_tipo_operacion_por_omision', client);
    const pSinRfc = await getPolicy(ctx, 'diot_tercero_sin_rfc', client);
    const pBaseExenta = await getPolicy(ctx, 'diot_iva_exento_y_base', client);
    const pUnstatedRegime = await getPolicy(ctx, 'diot_untaxed_line_without_regime', client);
    const pForeignOperation = await getPolicy(ctx, 'diot_default_operation_type_foreign', client);
    // Applied by the SAT batch serializer (sat-batch.ts): it decides which
    // creditable-IVA box of the 2025 layout carries the IVA paid.
    const pProportion = await getPolicy(ctx, 'diot_creditable_iva_proportion', client);
    // MNE-001-754: the month that takes out an undone vendor payment, read once and handed to the facts.
    const pUndoMonth = await readVendorUndoIvaMonth(ctx, client);
    // MNE-001-1003: whether a bill paid on behalf of a third party is declared at all.
    const pThirdPartyVat = await getPolicy(ctx, THIRD_PARTY_VAT_POLICY, client);
    // MNE-001-909: the month that credits the IVA withheld to a supplier, as the IVA workpaper reads it.
    const pWithheldVat = await readWithheldVatCreditMonth(ctx, client);

    const politicas: PoliticaAplicada[] = [
      pTipoOperacion,
      pSinRfc,
      pBaseExenta,
      pUnstatedRegime,
      pForeignOperation,
      pProportion,
      pUndoMonth,
      pThirdPartyVat,
      pWithheldVat,
    ].map((p) => ({
      clave: p.key,
      valor: p.value,
      definida: p.defined,
    }));

    // MNE-001-1167 · The paper's own reading of the proportion, so the file and the return never disagree.
    // NOTE: imported when called: iva-workpaper imports this folder's index, which exports this module.
    const { proportionOfMonth, prorate, unstatedInProportion } = await import('../../fiscal/iva-workpaper.js');
    const reading = await proportionOfMonth(client, ctx, anio, mes);
    const prorated = (paid: string): Proration | null => prorate(reading.method, reading.reference, reading.acts, paid);
    const hallazgos: Hallazgo[] = proportionFindings(
      pProportion,
      await exemptRevenueOfYear(client, entityId, anio, rangoDelMes(anio, mes).hasta),
      prorated('0')
    );
    // Under `workpaper_proration` a proportion the paper cannot read blocks the file as it blocks the return.
    if (pProportion.value === 'workpaper_proration') {
      hallazgos.push(...reading.findings);
      // MNE-001-1306: a sale that never said its regime stops the proportion here as it does there; the notice is the paper's.
      const unstated = unstatedInProportion(reading, anio, '0', prorated('0'));
      if (unstated?.severidad === 'bloqueante') hallazgos.push(unstated);
    }

    // Un valor fuera del catálogo de la política se detiene aquí: es más
    // barato que descubrirlo repartido por veinte mensajes de proveedor.
    if (!BASES_EXENTAS.includes(pBaseExenta.value)) {
      hallazgos.push({
        codigo: 'DIOT-POLITICA-FUERA-DE-CATALOGO',
        severidad: 'bloqueante',
        politica: 'diot_iva_exento_y_base',
        mensaje: {
          key: 'diot.finding.exempt_base_policy_out_of_catalogue',
          params: { value: pBaseExenta.value, first: BASES_EXENTAS[0], second: BASES_EXENTAS[1], third: BASES_EXENTAS[2] },
        },
      });
    }
    const politicaBaseExenta = (
      BASES_EXENTAS.includes(pBaseExenta.value) ? pBaseExenta.value : 'exigir_base'
    ) as PoliticaBaseExenta;
    const unstatedRegime = unstatedRegimeTreatment(pUnstatedRegime.value, hallazgos);
    const thirdPartyVat = thirdPartyVatTreatment(pThirdPartyVat.value, hallazgos);

    const politicasTercero: PoliticasDelTercero = {
      tipoOperacionPorOmision: pTipoOperacion.value,
      terceroSinRfc: pSinRfc.value,
      foreignOperationDefault: pForeignOperation.value,
    };

    // ── EL HECHO ────────────────────────────────────────────────────────
    const ledger = await hechosDelMes(client, entityId, anio, mes, pUndoMonth.value);
    const { facts: hechos, findings: hallazgosDelMayor } = leaveOutThirdPartyBills(
      thirdPartyVat, ledger.hechos, ledger.hallazgos, ledger.thirdPartyBills
    );
    hallazgos.push(...hallazgosDelMayor);

    // ── EL DESGLOSE, DOCUMENTO POR DOCUMENTO ────────────────────────────
    const withheldVat = await withheldVatOfDiot(
      client, ctx, { year: anio, month: mes }, pUndoMonth.value, politicaBaseExenta, pWithheldVat.retired, hechos
    );
    const porTercero = new Map<string, { documentos: DocumentoDelRenglon[]; retenido: Decimal }>();
    for (const h of hechos) {
      const { desglose: whole, hallazgos: hallazgosDelDoc } = desglosarDocumento({
        documentId: h.billId,
        documentNumber: h.billNumber,
        renglones: h.renglones,
        ivaCabecera: h.ivaCabecera,
        ivaPagado: h.ivaPagado,
        porcion: h.porcion,
        politicaBaseExenta,
        unstatedRegime,
      });
      hallazgos.push(...hallazgosDelDoc);
      const desglose = withheldVat.creditedOf(h, whole);
      if (h.renglones.length === 0) {
        hallazgos.push({
          codigo: 'DIOT-SIN-RENGLONES',
          severidad: 'bloqueante',
          documentId: h.billId,
          documentNumber: h.billNumber,
          mensaje: { key: 'diot.finding.bill_without_lines', params: { billNumber: h.billNumber } },
        });
      }

      const acumulado = porTercero.get(h.vendorId) ?? { documentos: [], retenido: new Decimal(0) };
      acumulado.documentos.push({
        billId: h.billId,
        billNumber: h.billNumber,
        metodo: h.metodo.metodo,
        origenDelMetodo: h.metodo.origin,
        ivaPagado: desglose === whole ? h.ivaPagado : ivaDelDesglose(desglose),
        // MNE-001-1370: by the day the money left, below.
        ivaRetenido: new Decimal(0).toFixed(DECIMALES_DIOT),
        ...(new Decimal(h.nonCreditableVat).isZero() ? {} : { nonCreditableVat: h.nonCreditableVat }),
        desglose,
      });
      porTercero.set(h.vendorId, acumulado);
    }

    // MNE-001-1370 · Field 48 is what the month withheld, on the day its money left (LIVA art. 1o.-A). The bill
    // of an advance is applied, and its acts declared, in a later month: it has its withholding here and no acts.
    for (const w of ledger.withheldByMoney) {
      if (thirdPartyVat === 'exclude' && ledger.thirdPartyBills.has(w.billId)) continue;
      const row = porTercero.get(w.vendorId) ?? { documentos: [], retenido: new Decimal(0) };
      const own = row.documentos.find((d) => d.billId === w.billId);
      if (own) own.ivaRetenido = w.amount;
      else {
        row.documentos.push({
          billId: w.billId, billNumber: w.billNumber, metodo: w.method.metodo, origenDelMetodo: w.method.origin,
          ivaPagado: new Decimal(0).toFixed(DECIMALES_DIOT), ivaRetenido: w.amount, desglose: desgloseCero(),
        });
        hallazgos.push({
          codigo: 'DIOT-WITHHELD-ON-ADVANCE', severidad: 'aviso', documentId: w.billId, documentNumber: w.billNumber,
          mensaje: { key: 'diot.finding.withheld_on_advance', params: { billNumber: w.billNumber, amount: new Decimal(w.amount).toFixed(2) } },
        });
      }
      row.retenido = row.retenido.plus(w.amount);
      porTercero.set(w.vendorId, row);
    }

    // MNE-001-909 · Before the credit notes below: the VAT remitted is declared beside the month's acts of the
    // supplier, and §3.3 compares it with their value before the notes (field 12), not net of them.
    hallazgos.push(...withheldVat.addRemitted((id) => porTercero.get(id)?.documentos));

    // ── THE RECEIVED CREDIT NOTES (MNE-001-791) ─────────────────────────
    // Each takes off its month what its own entry took out of 1130, read by the IVA paper's own reader in one
    // statement for the month, so the DIOT and the return never disagree.
    // NOTE: imported when called, as the workpaper above: it imports this folder's index.
    const { receivedCreditNotesOfRange } = await import('../../fiscal/received-credit-notes.js');
    const received = await receivedCreditNotesOfRange(client, entityId, rangoDelMes(anio, mes), politicaBaseExenta);
    hallazgos.push(...received.findings);
    const billsOfNotes = [...new Set(received.notes.map((n) => n.billId))];
    const { thirdParty } = thirdPartyVat === 'exclude'
      ? await vatNotCredited(client, entityId, billsOfNotes)
      : { thirdParty: new Set<string>() };
    for (const n of received.notes) {
      const ref = { documentId: n.billId, documentNumber: n.documentNumber };
      if (thirdParty.has(n.billId)) {
        hallazgos.push({
          codigo: 'DIOT-THIRD-PARTY-LEFT-OUT', severidad: 'aviso', politica: THIRD_PARTY_VAT_POLICY, ...ref,
          mensaje: { key: 'diot.finding.third_party_credit_note_left_out', params: { uuid: n.uuid } },
        });
        continue;
      }
      // MNE-001-898, part 2: a bill already paid was declared whole by its payments, with its VAT as not creditable.
      if (n.reversedOn === null && n.billNotCredited && new Decimal(n.gaveBack).greaterThan(0)) {
        hallazgos.push({
          codigo: 'DIOT-CREDIT-NOTE-ON-PAID-BILL', severidad: 'aviso', ...ref,
          mensaje: { key: 'diot.finding.credit_note_on_paid_bill', params: { uuid: n.uuid, amount: n.gaveBack } },
        });
      }
      // MNE-001-1219: its VAT left the account that took its bill's, and no month declared the balance it lowered.
      if (n.breakdown === null && n.reversedOn === null && n.billNotCredited) continue;
      if (n.breakdown === null && n.reversedOn === null) {
        hallazgos.push({
          codigo: 'DIOT-CREDIT-NOTE-WITHOUT-VAT', severidad: 'aviso', ...ref,
          mensaje: { key: 'diot.finding.credit_note_without_vat', params: { uuid: n.uuid, total: n.total } },
        });
        continue;
      }
      if (n.breakdown === null) {
        hallazgos.push({
          codigo: 'DIOT-CREDIT-NOTE-REVERSED', severidad: 'aviso', ...ref,
          mensaje: { key: 'diot.finding.credit_note_reversed', params: { uuid: n.uuid, reversedOn: n.reversedOn ?? '', declaredHere: n.datedHere ? 'yes' : 'no' } },
        });
        continue;
      }
      const row = porTercero.get(n.vendorId) ?? { documentos: [], retenido: new Decimal(0) };
      row.documentos.push({
        billId: n.billId, billNumber: n.documentNumber, creditNote: n.uuid,
        ivaPagado: ivaDelDesglose(n.breakdown), ivaRetenido: new Decimal(0).toFixed(DECIMALES_DIOT), desglose: n.breakdown,
      });
      porTercero.set(n.vendorId, row);
    }

    // ── EL TERCERO ──────────────────────────────────────────────────────
    const crudos = await terceros(client, entityId, [...porTercero.keys()]);
    const renglones: RenglonDiot[] = [];

    for (const [vendorId, acumulado] of porTercero) {
      const crudo = crudos.get(vendorId);
      if (!crudo) {
        // No debería ocurrir —el gasto referencia al proveedor por clave
        // foránea—, salvo que el gasto sea de otra entidad. Se dice.
        hallazgos.push({
          codigo: 'DIOT-TERCERO-AJENO',
          severidad: 'bloqueante',
          vendorId,
          mensaje: {
            key: 'diot.finding.vendor_of_another_entity',
            params: { bills: acumulado.documentos.map((d) => d.billNumber).join(', '), vendorId },
          },
        });
        continue;
      }

      const { tercero, hallazgos: hallazgosDelTercero } = resolverTercero(crudo, politicasTercero);
      hallazgos.push(...hallazgosDelTercero);
      if (!tercero) continue;

      renglones.push({
        tercero,
        desglose: acumulado.documentos.reduce((acc, d) => sumarDesgloses(acc, d.desglose), desgloseCero()),
        ivaRetenido: acumulado.retenido.toDecimalPlaces(DECIMALES_DIOT).toFixed(DECIMALES_DIOT),
        documentos: acumulado.documentos,
      });
    }

    // MNE-001-1200 · A third party at 8 % needs the entity's border region in the month: the SAT file
    // declares it in that region's boxes (sat-batch.ts, BORDER_FIELDS) and has no other place for it.
    const period = { anio, mes, ...rangoDelMes(anio, mes) };
    if (borderRegionOfMonth({ borderRegion, periodo: period }) === null) {
      for (const r of renglones.filter((x) => hasBorderRate(splitCreditNotes(x).acts))) {
        hallazgos.push({
          codigo: 'DIOT-BORDER-REGION-NOT-DECLARED',
          severidad: 'bloqueante',
          vendorId: r.tercero.vendorId,
          mensaje: {
            key: 'diot.finding.border_region_not_declared',
            params: {
              vendor: `${r.tercero.nombre} (${r.tercero.rfc ?? r.tercero.idFiscalExtranjero ?? r.tercero.vendorId})`,
              base: new Decimal(splitCreditNotes(r).acts.tasa8.base).toFixed(2),
              iva: new Decimal(splitCreditNotes(r).acts.tasa8.iva).toFixed(2),
              declared: borderRegion?.region ?? 'undeclared',
              from: borderRegion?.from ?? '',
              to: period.hasta,
            },
          },
        });
      }
    }

    // MNE-001-791 · §3.2 admits returns only up to the acts of their field: what is left is in no field, and is said.
    for (const x of returnsAboveActs(renglones)) {
      const t = x.row.tercero;
      hallazgos.push({
        codigo: 'DIOT-RETURNS-ABOVE-ACTS',
        severidad: 'aviso',
        vendorId: t.vendorId,
        mensaje: {
          key: 'diot.finding.returns_above_acts',
          params: {
            who: `${t.nombre} (${t.rfc ?? t.idFiscalExtranjero ?? t.vendorId})`,
            notes: [...new Set(x.notes.map((n) => n.creditNote))].join(', '),
            base: x.base,
            iva: x.iva,
          },
        },
      });
    }

    renglones.sort((a, b) =>
      (a.tercero.rfc ?? a.tercero.idFiscalExtranjero ?? a.tercero.nombre).localeCompare(
        b.tercero.rfc ?? b.tercero.idFiscalExtranjero ?? b.tercero.nombre
      )
    );

    const desgloseTotal = renglones.reduce((acc, r) => sumarDesgloses(acc, r.desglose), desgloseCero());
    const retenidoTotal = renglones.reduce(
      (acc, r) => acc.plus(r.ivaRetenido),
      new Decimal(0)
    );
    const totales: TotalesDiot = {
      desglose: desgloseTotal,
      ivaRetenido: retenidoTotal.toDecimalPlaces(DECIMALES_DIOT).toFixed(DECIMALES_DIOT),
      ivaAcreditablePagado: ivaDelDesglose(desgloseTotal),
      nonCreditableVat: renglones
        .flatMap((r) => r.documentos)
        .reduce((acc, d) => acc.plus(d.nonCreditableVat ?? '0'), new Decimal(0))
        .toFixed(DECIMALES_DIOT),
      terceros: renglones.length,
      documentos: renglones.reduce((n, r) => n + r.documentos.length, 0),
    };

    return {
      periodo: period,
      rfc,
      razonSocial,
      renglones,
      totales,
      politicas,
      hallazgos,
      proration: prorated(totales.ivaAcreditablePagado),
      borderRegion,
    };
  };

  return opciones.client ? ejecutar(opciones.client) : withTransaction(ejecutar);
}

/** Atajo legible: ¿esta DIOT se puede entregar tal cual? */
export function esEntregable(diot: DiotConstruida): boolean {
  return bloquean(diot.hallazgos).length === 0;
}

export type { HechoPagado };
