import {
  clasificarRfc,
  rfcIdentificaAlTercero,
  RFC_GENERICO_NACIONAL,
  type DiagnosticoRfc,
} from './rfc.js';
import type { Hallazgo } from './hallazgos.js';
import type { KeyedText } from '../../../utils/errors.js';
import { DIOT_COUNTRY_KEYS, OTHER_COUNTRY } from './countries.js';

// ============================================================
// F07c · EL TERCERO QUE SE DECLARA
//
// Los primeros campos del formato, y los que la 063 le dio dónde vivir: TIPO
// DE TERCERO (04 nacional, 05 extranjero, 15 global), TIPO DE OPERACIÓN (the
// 2025 catalogue, see `TipoOperacion`) y, para el extranjero, su
// identificación fiscal, su país y su nacionalidad.
//
// Decision review #1516: nationality is kept but optional, since the 2025
// layout has no field for it; a country ZZZ carries its place (§3.1 field 7).
//
// TODO ES PURO. Las dos políticas que deciden aquí se LEEN en diot-service.ts
// y entran como argumento, para que la regla se pueda probar con las cuatro
// combinaciones sin sembrar una entidad — y para que quede a la vista que
// contestar la política cambia la respuesta, que es lo que el panel promete.
//
// UNA SOLA INFERENCIA, Y ES LA SEGURA: un proveedor con RFC mexicano bien
// formado es nacional (04). Lo contrario —inferir 05 porque no hay RFC— no se
// hace: el extranjero se declara con sus datos, y no tenerlos no es una
// pista de que lo sea, es la ausencia de la información que haría falta.
// ============================================================

export type TipoTercero = '04' | '05' | '15';
/**
 * Operation types of the 2025 DIOT catalogue (SAT instructivo de carga masiva,
 * Enero 2025, §3.1 — cited in sat-batch.ts): 02 transfer of goods, 03
 * professional services, 06 temporary use of goods, 07 import of goods or
 * services, 08 import by virtual transfer, 85 other. 87 (global operations)
 * is not stored: it follows from third-party type 15.
 */
export type TipoOperacion = '02' | '03' | '06' | '07' | '08' | '85';

const TIPOS_TERCERO: readonly string[] = ['04', '05', '15'];
const TIPOS_OPERACION: readonly string[] = ['02', '03', '06', '07', '08', '85'];

/** Operation types §3.1 accepts for each third-party type. */
export const OPERATIONS_BY_PARTY_TYPE: Readonly<Record<TipoTercero, readonly string[]>> = Object.freeze({
  '04': ['02', '03', '06', '08', '85'],
  '05': ['02', '03', '07'],
  '15': ['87'],
});

/** Values each default-operation policy may hold, besides its "block" value. */
const NATIONAL_DEFAULTS: readonly string[] = ['85', '02', '03', '06'];
const FOREIGN_DEFAULTS: readonly string[] = ['07', '03', '02'];

/** La fila de `vendors`, con lo que la 063 le añadió. */
export interface TerceroCrudo {
  vendorId: string;
  nombre: string;
  taxId: string | null;
  taxIdType: string | null;
  tipoTercero: string | null;
  tipoOperacion: string | null;
  idFiscalExtranjero: string | null;
  paisResidencia: string | null;
  nacionalidad: string | null;
  /** Migration 380: the place of the jurisdiction of country key ZZZ. */
  foreignJurisdiction: string | null;
}

export type Procedencia = 'declarado' | 'inferido' | 'politica';

export interface TerceroDiot {
  vendorId: string;
  nombre: string;
  tipoTercero: TipoTercero;
  tipoOperacion: TipoOperacion;
  /** Presente en el nacional (04) y en el global (15). */
  rfc?: string;
  idFiscalExtranjero?: string;
  paisResidencia?: string;
  nacionalidad?: string;
  /** Present with country key ZZZ: §3.1 field 7. */
  foreignJurisdiction?: string;
  /**
   * De dónde salió cada campo. Va al papel de trabajo: la diferencia entre un
   * 85 que el contador escribió y un 85 que puso el sistema por omisión es
   * exactamente lo que la política promete enseñar.
   */
  procedencia: { tipoTercero: Procedencia; tipoOperacion: Procedencia };
}

export interface PoliticasDelTercero {
  /** `diot_tipo_operacion_por_omision`: '85' | '03' | 'bloquear'. */
  tipoOperacionPorOmision: string;
  /** `diot_tercero_sin_rfc`: 'bloquear' | 'declarar_global'. */
  terceroSinRfc: string;
  /** `diot_default_operation_type_foreign`: '07' | '03' | '02' | 'block'. */
  foreignOperationDefault: string;
}

export interface ResolucionDeTercero {
  /** null cuando algo bloqueante impide declararlo. */
  tercero: TerceroDiot | null;
  hallazgos: Hallazgo[];
}

function tipoOperacionDe(
  crudo: TerceroCrudo,
  partyType: TipoTercero,
  politicas: PoliticasDelTercero,
  hallazgos: Hallazgo[]
): { valor: TipoOperacion; procedencia: Procedencia } | null {
  const foreign = partyType === '05';
  // Global (15) is written as 87 whatever is stored; it borrows the national
  // policy only so the working paper has something to show.
  const allowed = OPERATIONS_BY_PARTY_TYPE[foreign ? '05' : '04'];
  const declarado = (crudo.tipoOperacion ?? '').trim();
  if (TIPOS_OPERACION.includes(declarado)) {
    if (partyType !== '15' && !allowed.includes(declarado)) {
      // Caught while building, not when the batch file is written: the fix is
      // in the vendor record, and `diot check` must already say so.
      hallazgos.push({
        codigo: 'DIOT-OPERATION-TYPE-NOT-ALLOWED',
        severidad: 'bloqueante',
        vendorId: crudo.vendorId,
        mensaje: {
          key: 'diot.finding.operation_type_not_allowed',
          params: { name: crudo.nombre, partyType, operation: declarado, allowed: allowed.join(', ') },
        },
      });
      return null;
    }
    return { valor: declarado as TipoOperacion, procedencia: 'declarado' };
  }

  const key = foreign ? 'diot_default_operation_type_foreign' : 'diot_tipo_operacion_por_omision';
  const politica = (foreign ? politicas.foreignOperationDefault : politicas.tipoOperacionPorOmision).trim();
  const defaults = foreign ? FOREIGN_DEFAULTS : NATIONAL_DEFAULTS;
  if (politica === (foreign ? 'block' : 'bloquear')) {
    hallazgos.push({
      codigo: 'DIOT-TIPO-OPERACION-SIN-DECLARAR',
      severidad: 'bloqueante',
      politica: key,
      vendorId: crudo.vendorId,
      mensaje: { key: 'diot.finding.operation_type_undeclared', params: { name: crudo.nombre } },
    });
    return null;
  }
  if (!defaults.includes(politica)) {
    hallazgos.push({
      codigo: 'DIOT-POLITICA-FUERA-DE-CATALOGO',
      severidad: 'bloqueante',
      politica: key,
      vendorId: crudo.vendorId,
      mensaje: {
        key: 'diot.finding.policy_out_of_catalogue',
        params: { policy: key, value: politica, allowed: defaults.join(', ') },
      },
    });
    return null;
  }

  hallazgos.push({
    codigo: 'DIOT-TIPO-OPERACION-POR-OMISION',
    severidad: 'aviso',
    politica: key,
    vendorId: crudo.vendorId,
    mensaje: {
      key: 'diot.finding.operation_type_by_default',
      params: { name: crudo.nombre, operation: politica, allowed: allowed.join(', ') },
    },
  });
  return { valor: politica as TipoOperacion, procedencia: 'politica' };
}

function resolverExtranjero(crudo: TerceroCrudo, hallazgos: Hallazgo[]): boolean {
  const faltan: KeyedText[] = [];
  if (!(crudo.idFiscalExtranjero ?? '').trim()) faltan.push({ key: 'diot.finding.foreign_incomplete.tax_id' });
  if (!(crudo.paisResidencia ?? '').trim()) faltan.push({ key: 'diot.finding.foreign_incomplete.country' });
  if (faltan.length === 0) return true;

  hallazgos.push({
    codigo: 'DIOT-EXTRANJERO-INCOMPLETO',
    severidad: 'bloqueante',
    vendorId: crudo.vendorId,
    mensaje: {
      key: 'diot.finding.foreign_incomplete',
      params: { name: crudo.nombre },
      lists: { missing: { join: ', ', items: faltan } },
    },
  });
  return false;
}

/**
 * El tercero, resuelto, o la razón por la que no se puede declarar.
 *
 * EL ORDEN IMPORTA: primero el tipo de tercero, porque decide qué se le exige.
 * A un extranjero no se le pide RFC —la DIOT lo identifica por su
 * identificación fiscal—, así que empezar por el RFC habría bloqueado al
 * proveedor extranjero mejor capturado del expediente.
 */
export function resolverTercero(
  crudo: TerceroCrudo,
  politicas: PoliticasDelTercero
): ResolucionDeTercero {
  const hallazgos: Hallazgo[] = [];
  const diag: DiagnosticoRfc = clasificarRfc(crudo.taxId);
  const declarado = (crudo.tipoTercero ?? '').trim();

  let tipoTercero: TipoTercero | null = TIPOS_TERCERO.includes(declarado)
    ? (declarado as TipoTercero)
    : null;
  let procedenciaTipo: Procedencia = tipoTercero === null ? 'inferido' : 'declarado';

  // La única inferencia: RFC mexicano bien formado ⇒ nacional.
  if (tipoTercero === null && rfcIdentificaAlTercero(diag)) tipoTercero = '04';

  let rfc: string | undefined;

  if (tipoTercero === '05') {
    if (!resolverExtranjero(crudo, hallazgos)) return { tercero: null, hallazgos };
  } else if (tipoTercero === '15') {
    // El 15 DECLARADO es legítimo: operaciones con el público en general. Lo
    // que no puede pasar es que arrastre el RFC real de un proveedor, porque
    // entonces el archivo dice dos cosas incompatibles a la vez.
    if (rfcIdentificaAlTercero(diag)) {
      hallazgos.push({
        codigo: 'DIOT-GLOBAL-CON-RFC',
        severidad: 'aviso',
        vendorId: crudo.vendorId,
        mensaje: {
          key: 'diot.finding.global_with_rfc',
          params: { name: crudo.nombre, rfc: diag.rfc, generic: RFC_GENERICO_NACIONAL },
        },
      });
    }
    rfc = RFC_GENERICO_NACIONAL;
  } else {
    // Nacional, declarado o inferido — y también el caso en que no se pudo
    // inferir nada, que es siempre por culpa del RFC y aquí se resuelve.
    if (rfcIdentificaAlTercero(diag)) {
      tipoTercero = '04';
      rfc = diag.rfc;
    } else if (politicas.terceroSinRfc.trim() === 'declarar_global') {
      tipoTercero = '15';
      procedenciaTipo = 'politica';
      rfc = RFC_GENERICO_NACIONAL;
      hallazgos.push({
        codigo: 'DIOT-SIN-RFC-DECLARADO-GLOBAL',
        severidad: 'aviso',
        politica: 'diot_tercero_sin_rfc',
        vendorId: crudo.vendorId,
        mensaje: {
          key: 'diot.finding.no_rfc_declared_global',
          params: { name: crudo.nombre, generic: RFC_GENERICO_NACIONAL },
          lists: { reason: { join: '', items: [diag.motivo] } },
        },
      });
    } else {
      hallazgos.push({
        codigo: 'DIOT-SIN-RFC',
        severidad: 'bloqueante',
        politica: 'diot_tercero_sin_rfc',
        vendorId: crudo.vendorId,
        mensaje: {
          key: 'diot.finding.no_rfc',
          params: { name: crudo.nombre },
          lists: { reason: { join: '', items: [diag.motivo] } },
        },
      });
      return { tercero: null, hallazgos };
    }
  }

  if (tipoTercero === null) return { tercero: null, hallazgos };
  const operacion = tipoOperacionDe(crudo, tipoTercero, politicas, hallazgos);
  if (operacion === null) return { tercero: null, hallazgos };

  return {
    tercero: {
      vendorId: crudo.vendorId,
      nombre: crudo.nombre,
      tipoTercero,
      tipoOperacion: operacion.valor,
      ...(rfc !== undefined ? { rfc } : {}),
      ...(tipoTercero === '05'
        ? {
            idFiscalExtranjero: (crudo.idFiscalExtranjero ?? '').trim(),
            paisResidencia: (crudo.paisResidencia ?? '').trim(),
            nacionalidad: (crudo.nacionalidad ?? '').trim(),
            ...((crudo.foreignJurisdiction ?? '').trim() ? { foreignJurisdiction: (crudo.foreignJurisdiction ?? '').trim() } : {}),
          }
        : {}),
      procedencia: { tipoTercero: procedenciaTipo, tipoOperacion: operacion.procedencia },
    },
    hallazgos,
  };
}

// ------------------------------------------------------------
// THE WRITER'S CHECK (decision review #1516)
//
// `vendor create|edit` and the REST vendor routes write the identity this
// module reads. The check runs on the vendor as it would stand after the
// write, so a pair is never half-changed: it is the same §3.1 the build and
// the batch file apply, said when the datum is captured instead of on the day
// the return is due. Nothing here is a choice: «not declared» (NULL) stays the
// default, and the build keeps inferring 04 from a well-formed RFC.
// ------------------------------------------------------------

/** The `vendors` columns of the DIOT identity (066, 380), as the writer receives them. */
export const VENDOR_DIOT_FIELDS = [
  'tipo_tercero', 'tipo_operacion', 'id_fiscal_extranjero', 'pais_residencia', 'nacionalidad', 'foreign_tax_jurisdiction',
] as const;
export type VendorDiotIdentity = Record<(typeof VENDOR_DIOT_FIELDS)[number], string | null>;

/** Widths of the columns (066, 380), which §3.1 also sets for the tax id (40) and the place (300). */
const MAX_LENGTH: Readonly<Record<string, number>> = { id_fiscal_extranjero: 40, nacionalidad: 100, foreign_tax_jurisdiction: 300 };

/** Trims, upper-cases the codes and turns an empty value into NULL («not declared»). */
export function normalizeDiotValue(field: keyof VendorDiotIdentity, value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return null;
  return field === 'pais_residencia' ? text.toUpperCase() : text;
}

/** The first reason the identity cannot be written, with the column it names; null when it can. */
export function diotIdentityProblem(v: VendorDiotIdentity): { field: keyof VendorDiotIdentity; message: KeyedText } | null {
  const party = v.tipo_tercero;
  const operation = v.tipo_operacion;
  if (party !== null && !TIPOS_TERCERO.includes(party)) {
    return { field: 'tipo_tercero', message: { key: 'error.VALIDATION_ERROR.vendor.diot.party_type_unknown', params: { value: party, allowed: TIPOS_TERCERO.join(', ') } } };
  }
  if (operation !== null && !TIPOS_OPERACION.includes(operation)) {
    return { field: 'tipo_operacion', message: { key: 'error.VALIDATION_ERROR.vendor.diot.operation_type_unknown', params: { value: operation, allowed: TIPOS_OPERACION.join(', ') } } };
  }
  if (party === '15' && operation !== null) {
    return { field: 'tipo_operacion', message: { key: 'error.VALIDATION_ERROR.vendor.diot.global_operation', params: { operation } } };
  }
  if ((party === '04' || party === '05') && operation !== null && !OPERATIONS_BY_PARTY_TYPE[party].includes(operation)) {
    return {
      field: 'tipo_operacion',
      message: { key: 'error.VALIDATION_ERROR.vendor.diot.operation_not_allowed', params: { partyType: party, operation, allowed: OPERATIONS_BY_PARTY_TYPE[party].join(', ') } },
    };
  }
  for (const [field, max] of Object.entries(MAX_LENGTH) as Array<[keyof VendorDiotIdentity, number]>) {
    if ((v[field] ?? '').length > max) return { field, message: { key: 'error.VALIDATION_ERROR.vendor.diot.too_long', params: { field, max } } };
  }
  const country = v.pais_residencia;
  if (country !== null && !DIOT_COUNTRY_KEYS.has(country)) {
    return { field: 'pais_residencia', message: { key: 'error.VALIDATION_ERROR.vendor.diot.country_unknown', params: { country } } };
  }
  if (country === OTHER_COUNTRY && v.foreign_tax_jurisdiction === null) {
    return { field: 'foreign_tax_jurisdiction', message: { key: 'error.VALIDATION_ERROR.vendor.diot.jurisdiction_missing' } };
  }
  if (country !== OTHER_COUNTRY && v.foreign_tax_jurisdiction !== null) {
    return { field: 'foreign_tax_jurisdiction', message: { key: 'error.VALIDATION_ERROR.vendor.diot.jurisdiction_without_zzz', params: { country: country ?? '' } } };
  }
  if (party === '05' && (v.id_fiscal_extranjero === null || country === null)) {
    return { field: v.id_fiscal_extranjero === null ? 'id_fiscal_extranjero' : 'pais_residencia', message: { key: 'error.VALIDATION_ERROR.vendor.diot.foreign_incomplete' } };
  }
  return null;
}
