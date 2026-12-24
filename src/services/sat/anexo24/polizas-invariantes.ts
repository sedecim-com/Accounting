import Decimal from 'decimal.js';
import { textIn, type KeyedText } from '../../../utils/errors.js';
import { DECIMALES_IMPORTE_ANEXO24 } from './xml.js';
import { FOREIGN_BANK_CODE } from './official-enumerations.js';
import { officialXsdRefusal, type OfficialSchema } from './official-xsd.js';
import {
  COMPROBANTES_DE_POLIZA,
  describeOffListValue,
  offListValuesOfPayment,
  offListValuesOfVoucher,
  PREFIJO_POLIZAS,
  type Comprobante,
  type NodoDePago,
  type Poliza,
  type Transaccion,
} from './polizas-xml.js';

// ============================================================
// F07d · LAS INVARIANTES DE LAS PÓLIZAS, SIN TOCAR LA BASE
//
// El modelo es el de `balanza-invariantes.ts` (F07b) y el de
// `statement-checks.ts`: verificaciones con NOMBRE, cada una una función de
// datos a hallazgos, y NINGUNA consulta. Eso no es aseo — es la condición
// para que el caso raro se pueda escribir en una prueba unitaria de cuatro
// líneas en vez de sembrando una entidad entera.
//
// LO QUE ESTE ARCHIVO DECIDE, Y POR QUÉ NO LO DECIDE EL PANEL
//
// El criterio «una póliza mueve dinero y no trae el rastro de pago: ¿se
// entrega igual o se para?» ES una bifurcación de criterio, y en esta casa
// eso va al panel. NO EXISTE esa política y este tramo NO la añade
// (pending-catalog.ts está fuera de mi frente). Así que se elige un defecto
// y se argumenta, que es lo que se pidió:
//
//   EL DEFECTO ES BLOQUEAR, y el argumento es el plazo. Una póliza que mueve
//   dinero sin nodo de pago es un rechazo del SAT, no una imperfección: el
//   Anexo 24 pide el rastro justamente para poder seguir la deducción hasta
//   el banco, y es el nodo que la autoridad revisa primero. Las pólizas se
//   entregan A REQUERIMIENTO, con un plazo corto ya corriendo; enterarse por
//   el rechazo gasta ese plazo entero. Bloquear cuesta una corrida más;
//   entregar cuesta el requerimiento.
//
//   Y BLOQUEAR AQUÍ NO ES CALLARSE: el generador NO lanza, devuelve el XML
//   construido con `puedeEntregarse: false` y la lista de pólizas nombradas
//   UNA A UNA por su NumUnIdenPol. Quien lo lea puede mirar el archivo y
//   saber exactamente a qué pago le falta el dato. Un `throw` habría
//   convertido esa lista en una cadena de texto, que es lo que F07b ya
//   aprendió con el catálogo.
//
// SOBRE EL CATÁLOGO DE BANCOS: si `sat_bancos` está vacío, la comprobación de
// la clave de banco NO PUEDE AFIRMAR NADA, y lo dice en un aviso en vez de
// aceptar en silencio. Es literalmente la lección de F07a con el c_CodAgrup:
// rechazar contra un catálogo ausente es inventarse una respuesta, y
// aprobar contra un catálogo ausente es inventarse la contraria.
//
// TWO LISTS FOR c_Banco, AND WHAT EACH ONE SAYS (#404). The official XSD
// declares c_Banco as a closed enumeration, and it is always there: a code off
// it is refused by the SAT's schema whatever `sat_bancos` holds, so it blocks
// first and names the XSD. `sat_bancos` is the list in force that the firm
// seeds (migration 064); it can only narrow the XSD's list, and it is checked
// second. The same holds for c_Moneda, c_MetPagos and the CFD_CBB_Serie
// pattern (`code-in-official-list`). The builder refuses these values only as
// a last resort; the service builds the XML anyway so the accountant can look
// at what is wrong.
// ============================================================

export const POLIZA_CHECK_NAMES = [
  'poliza-cuadra',
  'poliza-con-dinero-sin-rastro',
  'banco-en-catalogo',
  'code-in-official-list',
  'uuid-de-comprobante',
  'comprobante-sin-rfc-usable',
  'renglon-con-un-solo-lado',
  'texto-normalizado',
  'origin-cfdi-without-node',
  'xsd',
] as const;
// NOTE: 'xsd' (MNE-001-667, #608) is the SAT's own schema over the finished
// bytes of the vouchers file or of an auxiliary. It is the one check that is
// not a function of the data: it runs xmllint, so `correrVerificaciones`
// leaves it to the generator that holds the bytes (`xsdFindings`, below), and
// a generator always runs it. Last, so its finding comes after the ones that
// name the voucher.

export type PolizaCheckName = (typeof POLIZA_CHECK_NAMES)[number];

export interface HallazgoPoliza {
  check: PolizaCheckName;
  severity: 'blocking' | 'warning';
  /** El NumUnIdenPol de la póliza señalada. Vacío si es del archivo entero. */
  referencia: string;
  /** El porqué, en español y CON LA CIFRA o el dato que falla dentro. */
  detalle: string;
  /** The catalogue key of `detalle`, when it has one: today, the `xsd` finding. */
  messageKey?: KeyedText;
}

/** Veredicto de una clave de banco contra el c_Banco. Los tres casos separados. */
export type EstadoDeBanco = 'valido' | 'fuera_de_catalogo' | 'sin_catalogo' | 'sin_clave';

/**
 * El c_Banco tal como se pudo leer, con la distinción que decide todo: no es
 * lo mismo «esa clave no está» que «no hay catálogo contra el que mirar».
 */
export interface CatalogoDeBancos {
  /** false = la tabla `sat_bancos` está vacía. */
  sembrado: boolean;
  /** Las claves vigentes. Vacío cuando no está sembrado. */
  claves: ReadonlySet<string>;
}

export function estadoDeBanco(clave: string | undefined, cat: CatalogoDeBancos): EstadoDeBanco {
  const c = (clave ?? '').trim();
  if (c === '') return 'sin_clave';
  if (!cat.sembrado) return 'sin_catalogo';
  return cat.claves.has(c) ? 'valido' : 'fuera_de_catalogo';
}

/**
 * The answers to `anexo24_voucher_money_without_trace`
 * (src/services/policy/pending-catalog.ts), which explains them and why
 * declaring an OtrMetodoPago node is not one of them.
 */
export const UNTRACED_MONEY_TREATMENTS = ['block', 'warn'] as const;
export type UntracedMoneyTreatment = (typeof UNTRACED_MONEY_TREATMENTS)[number];

/** A voucher that moves money and carries no payment node, and why. */
export interface UntracedMoney {
  numUnIdenPol: string;
  motivo: string;
  /**
   * true when no registered payment stands behind the entry (a bank fee from
   * reconciliation, a pay run, a transfer between own accounts): the case the
   * policy governs. false or absent: a payment exists and lacks data, which
   * always blocks, because the fix is to complete that payment.
   */
  withoutRegisteredPayment?: boolean;
  /**
   * The record that lacks the datum when it is not the payment (the payee's
   * name or RFC lives on the vendor, the customer or the entity), named so the
   * reader can find it. Absent: the datum belongs on the payment itself.
   */
  missingOnRecord?: string;
  /**
   * The bank account that lacks its c_Banco code, named so the reader can
   * complete it. The code is read from that account when the file is
   * generated, so editing the account fixes a payment already registered.
   */
  missingOnBankAccount?: string;
  /**
   * The option of `bank account edit` that completes that bank account, when
   * it is not its c_Banco code: a receipt into it also needs its number for
   * CtaDest (#611), and a foreign bank's name must fit its `*Ext`
   * (MNE-001-502). Absent: `--sat-bank-code <clave>`, or the foreign-bank mark.
   */
  bankAccountFlag?: string;
  /**
   * Why no command completes the datum today, when that is the truth. The
   * finding then says so instead of prescribing a remedy that fixes nothing.
   */
  noCommandFixes?: string;
  /**
   * MNE-001-568 · The command line that completes the datum on the payment
   * already registered, named by its number. A registered payment is never
   * sent back to the command that captures one: paying again posts twice.
   */
  completedBy?: string;
  /**
   * MNE-001-595 · The command line that gives a typed bank entry (no source,
   * not a mirror) the trace of its transfer or check, named by its number.
   * Absent on money with a source, such as a bank fee from reconciliation.
   */
  entryTraceRecord?: string;
}

/** Lo que una verificación necesita saber y no puede deducir del árbol. */
export interface ContextoDePolizas {
  polizas: readonly Poliza[];
  /**
   * Los NumUnIdenPol de las pólizas que MUEVEN DINERO —tocan una cuenta de
   * banco o de caja— y a las que no se les pudo resolver ningún nodo de pago,
   * con el motivo por el que no se pudo. Lo calcula el servicio, que es quien
   * sabe qué cuenta es un banco; aquí sólo se convierte en hallazgo.
   */
  sinRastro: readonly UntracedMoney[];
  /**
   * The firm's answer to `anexo24_voucher_money_without_trace`: what a voucher
   * that moves money with NO registered payment behind it gets. Absent means
   * the key's default, `block`.
   */
  untracedMoney?: UntracedMoneyTreatment;
  bancos: CatalogoDeBancos;
  /** `--validate-uuids`: comprobar la forma de los UUID de los CFDI. */
  validarUuids: boolean;
  /**
   * Las pólizas cuyo CFDI EXISTE y se queda fuera del archivo porque el RFC de
   * la contraparte no tiene forma de RFC, con el porqué. Lo resuelve el
   * servicio, que es quien lee `vendors.tax_id`; aquí se convierte en aviso.
   */
  sinComprobante: readonly DroppedCfdi[];
  /**
   * MNE-001-896 · The UUIDs each voucher's origin carries: the document's own
   * CFDI, the REP of a payment, the received credit note, every stamped
   * receipt of a pay run. The service reads them; here they are compared with
   * the nodes the voucher declares. Absent: nothing to compare.
   */
  originCfdis?: readonly VoucherCfdis[];
  /**
   * Los textos a los que hubo que quitarles un salto de línea o una racha de
   * espacios para que pudieran viajar en un atributo. Lo hace el servicio, que
   * es quien tiene el dato crudo; aquí se convierte en aviso.
   */
  normalizados: readonly { numUnIdenPol: string; campo: string; texto: string }[];
}

/** CFDI of one voucher, by UUID: the ones its origin carries, or the ones it declares. */
export interface VoucherCfdis {
  numUnIdenPol: string;
  uuids: readonly string[];
  /** MNE-001-1284 · The documents the voucher settles that hold no UUID, by their number. */
  withoutUuid?: readonly string[];
}

/** A CFDI that exists and is left out of the file, with the reason (the RFC check's input). */
export interface DroppedCfdi {
  numUnIdenPol: string;
  motivo: string;
  /** MNE-001-896 · So `origin-cfdi-without-node` does not name it a second time. */
  uuid?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hallazgo(
  check: PolizaCheckName,
  severity: 'blocking' | 'warning',
  referencia: string,
  detalle: string
): HallazgoPoliza {
  return { check, severity, referencia, detalle };
}

/**
 * LA PÓLIZA CUADRA **EN LAS CIFRAS QUE SE PRESENTAN**.
 *
 * No es lo mismo que el mayor cuadre. El mayor es DECIMAL(19,4) y el archivo
 * declara DOS decimales, así que entre el libro y el XML hay un redondeo por
 * renglón — y redondear cada renglón por separado puede romper una igualdad
 * que en el libro era exacta:
 *
 *     Debe 0.005 + 0.005 = 0.01   ·  Haber 0.01        (cuadra en el libro)
 *     redondeado: 0.01 + 0.01 = 0.02 ≠ 0.01            (NO cuadra en el archivo)
 *
 * La autoridad suma lo que se le entregó, no lo que hay en el libro. Es la
 * misma trampa que `balanza-invariantes` documenta para las cuatro columnas,
 * aquí a la escala del renglón.
 */
export function polizaCuadra(polizas: readonly Poliza[]): HallazgoPoliza[] {
  const hs: HallazgoPoliza[] = [];
  for (const p of polizas) {
    const debe = p.transacciones.reduce((a, t) => a.plus(t.debe), new Decimal(0));
    const haber = p.transacciones.reduce((a, t) => a.plus(t.haber), new Decimal(0));
    if (!debe.equals(haber)) {
      hs.push(
        hallazgo(
          'poliza-cuadra',
          'blocking',
          p.numUnIdenPol,
          `La póliza declara Debe ${debe.toFixed(DECIMALES_IMPORTE_ANEXO24)} y Haber ` +
            `${haber.toFixed(DECIMALES_IMPORTE_ANEXO24)}: una diferencia de ` +
            `${debe.minus(haber).toFixed(DECIMALES_IMPORTE_ANEXO24)} EN LAS CIFRAS DEL ARCHIVO. ` +
            `El mayor puede cuadrar y el archivo no: entre los cuatro decimales del libro y los dos ` +
            `del Anexo 24 hay un redondeo por renglón, y la autoridad suma lo que se le entregó.`
        )
      );
    }
  }
  return hs;
}

/** MNE-001-595 · what a typed bank entry is told: the command that gives it its trace. */
const entryTraceRemedy = (s: UntracedMoney): string =>
  s.entryTraceRecord !== undefined
    ? ` ${textIn({ key: 'anexo24.voucher.entry_trace_remedy', params: { command: s.entryTraceRecord } }, 'es')}`
    : '';

/**
 * LA PÓLIZA MUEVE DINERO Y NO DICE POR DÓNDE.
 *
 * El hallazgo nombra la póliza —eso es lo que se pidió— y dice el motivo
 * concreto, que no siempre es el mismo: a veces el pago existe y le falta la
 * cuenta destino, a veces el asiento de banco no viene de ningún pago
 * registrado (una conciliación, un ajuste) y entonces no hay de dónde sacar el
 * rastro sin inventárselo.
 */
export function polizaConDineroSinRastro(
  sinRastro: ContextoDePolizas['sinRastro'],
  untracedMoney: UntracedMoneyTreatment = 'block'
): HallazgoPoliza[] {
  return sinRastro.map((s) => {
    if (s.withoutRegisteredPayment === true && untracedMoney !== 'block') {
      return hallazgo(
        'poliza-con-dinero-sin-rastro',
        'warning',
        s.numUnIdenPol,
        `Mueve dinero y sale SIN nodo de pago: ${s.motivo}. El despacho contestó \`warn\` en ` +
          `anexo24_voucher_money_without_trace. El XSD pide Transferencia en todo traspaso entre ` +
          `cuentas propias; si ésta lo es, captúralo como pago y vuelve a generar.` +
          entryTraceRemedy(s)
      );
    }
    // A payee datum lives on the counterparty record and a bank code on the
    // bank account, so sending the reader to the payment would be a remedy
    // that fixes nothing: reversing it and paying again leaves two blocking
    // entries where there was one. A datum of the payment itself is completed
    // on it (MNE-001-568), never captured again. Where no command completes
    // the datum, the finding says so; with no cause at all it prescribes
    // nothing rather than a command that fixes nothing.
    const remedy =
      s.missingOnRecord !== undefined
        ? ` El dato falta en ${s.missingOnRecord}, no en el pago: corregir, reversar o volver a ` +
          `capturar el pago no lo arregla, y un pago nuevo a la misma contraparte saldría igual. ` +
          `Corrige ese registro y vuelve a generar.`
        : s.missingOnBankAccount !== undefined
          ? ` El dato falta en ${s.missingOnBankAccount}, no en el pago: ` +
            (s.bankAccountFlag !== undefined
              ? `captúralo (\`bank account edit <cuenta> ${s.bankAccountFlag}\`) y vuelve a generar.`
              : // MNE-001-502: with no c_Banco code there are two ways out, and
                // only a person takes the second: nothing infers the mark.
                `captura su clave (\`bank account edit <cuenta> --sat-bank-code <clave>\`) o, si su banco no ` +
                `reside en México, márcala (\`bank account edit <cuenta> --foreign-bank --reason <motivo>\`), ` +
                `y vuelve a generar.`)
          : s.completedBy !== undefined
            ? ` Complétalo en el pago ya registrado (\`${s.completedBy}\`) y vuelve a generar.`
            : s.noCommandFixes !== undefined
              ? ` Hoy ningún comando lo completa: ${s.noCommandFixes}.`
              : '';
    return hallazgo(
      'poliza-con-dinero-sin-rastro',
      'blocking',
      s.numUnIdenPol,
      `Mueve dinero y no lleva el nodo de pago que el Anexo 24 exige: ${s.motivo}. Sin ese nodo la ` +
        `autoridad no puede seguir el movimiento hasta el banco, que es exactamente para lo que ` +
        `pidió las pólizas.${remedy}${entryTraceRemedy(s)}` +
        (s.withoutRegisteredPayment === true
          ? ` Si ningún instrumento de pago lo movió (una comisión que el banco cargó), el ` +
            `tratamiento es de la política anexo24_voucher_money_without_trace.`
          : '')
    );
  });
}

/**
 * LA CLAVE DE BANCO CONTRA EL c_Banco.
 *
 * Tres desenlaces y sólo uno bloquea. `sin_catalogo` NUNCA bloquea y NUNCA
 * aprueba en silencio: es un aviso que dice que la comprobación no corrió y
 * por qué. La alternativa —dar por buena cualquier clave de tres caracteres
 * porque la tabla está vacía— es la que entrega un archivo con `999` donde
 * iba `012` y lo llama validado.
 */
export function bancoEnCatalogo(
  polizas: readonly Poliza[],
  bancos: CatalogoDeBancos
): HallazgoPoliza[] {
  const hs: HallazgoPoliza[] = [];
  let avisadoSinCatalogo = false;

  for (const p of polizas) {
    for (const t of p.transacciones) {
      for (const pago of t.pagos ?? []) {
        const offXsd = offListValuesOfPayment(pago).filter((v) => v.rule === 'c_Banco');
        for (const v of offXsd) {
          hs.push(
            hallazgo(
              'banco-en-catalogo',
              'blocking',
              p.numUnIdenPol,
              `${describeOffListValue(v)}: el esquema del SAT rechaza el archivo entero. ` +
                `Corrige la clave de banco de la cuenta o del pago de esta póliza.`
            )
          );
        }
        for (const [campo, clave, extAttribute, foreignName] of clavesDeBanco(pago)) {
          // Off the XSD's list is already reported above, and says more.
          if (offXsd.some((v) => v.attribute === campo)) continue;
          // MNE-001-401 (#532): 999 is «N/A» in c_Banco. With the name in the
          // `*Ext` it declares a foreign bank; alone it names no bank, and it
          // may stand where a national code belonged. The XSD lets it pass
          // (the `*Ext` is required only «cuando se cuente con la
          // información»), and no command corrects a captured value, so it
          // warns instead of blocking the month.
          if ((clave ?? '').trim() === FOREIGN_BANK_CODE && (foreignName ?? '').trim() === '') {
            hs.push(
              hallazgo(
                'banco-en-catalogo',
                'warning',
                p.numUnIdenPol,
                `${campo}="${FOREIGN_BANK_CODE}" sin ${extAttribute}: en el c_Banco la clave ` +
                  `${FOREIGN_BANK_CODE} es «N/A» y no nombra ningún banco. Si el banco es extranjero falta ` +
                  `su nombre; si es nacional, su clave. Revisa la clave de banco de la cuenta o del pago ` +
                  `de esta póliza.`
              )
            );
          }
          const estado = estadoDeBanco(clave, bancos);
          if (estado === 'fuera_de_catalogo') {
            hs.push(
              hallazgo(
                'banco-en-catalogo',
                'blocking',
                p.numUnIdenPol,
                `${campo}="${clave ?? ''}" no está en el c_Banco sembrado. Una clave de banco que la ` +
                  `autoridad no reconoce invalida el nodo de pago, y con él la póliza.`
              )
            );
          } else if (estado === 'sin_catalogo' && !avisadoSinCatalogo) {
            avisadoSinCatalogo = true;
            hs.push(
              hallazgo(
                'banco-en-catalogo',
                'warning',
                '',
                `Las claves de banco de este archivo se comprobaron contra la enumeración c_Banco del ` +
                  `XSD oficial, pero NO contra el c_Banco vigente: la tabla \`sat_bancos\` (migración ` +
                  `064) está vacía. Una clave dada de baja después del XSD pasaría; siembra el catálogo ` +
                  `para que esta comprobación afirme algo. Sobre la lista vigente no dice que las claves ` +
                  `sean correctas, dice que no se miraron.`
              )
            );
          }
        }
      }
    }
  }
  return hs;
}

/**
 * THE OTHER CLOSED LISTS: c_Moneda on every voucher and payment, c_MetPagos
 * on `OtrMetodoPago`, and the pattern of `CFD_CBB_Serie`. The SAT's schema
 * refuses the whole file for one of them, so each blocks and names its entry.
 * Bank codes are `banco-en-catalogo`'s, which also weighs `sat_bancos`.
 */
export function codeInOfficialList(entries: readonly Poliza[]): HallazgoPoliza[] {
  return entries.flatMap((p) =>
    p.transacciones.flatMap((t) =>
      [
        ...(t.comprobantes ?? []).flatMap((c) =>
          offListValuesOfVoucher(PREFIJO_POLIZAS, COMPROBANTES_DE_POLIZA, c)
        ),
        ...(t.pagos ?? []).flatMap(offListValuesOfPayment).filter((v) => v.rule !== 'c_Banco'),
      ].map((v) =>
        hallazgo(
          'code-in-official-list',
          'blocking',
          p.numUnIdenPol,
          `${describeOffListValue(v)}: el esquema del SAT rechaza el archivo entero. Corrige el ` +
            `dato de origen de esta póliza.`
        )
      )
    )
  );
}

/** Los campos de clave de banco NACIONAL de cada nodo de pago, con su nombre. */
/** Each c_Banco code of a payment node, with the `*Ext` attribute that names a foreign bank. */
function clavesDeBanco(p: NodoDePago): Array<[string, string | undefined, string, string | undefined]> {
  switch (p.clase) {
    case 'cheque':
      return [['BanEmisNal', p.banEmisNal, 'BanEmisExt', p.banEmisExt]];
    case 'transferencia':
      return [
        ['BancoOriNal', p.bancoOriNal, 'BancoOriExt', p.bancoOriExt],
        ['BancoDestNal', p.bancoDestNal, 'BancoDestExt', p.bancoDestExt],
      ];
    case 'otro':
      return [];
  }
}

/**
 * `--validate-uuids`: la forma del UUID del CFDI.
 *
 * Es una comprobación de FORMA y se dice así. Que el UUID exista en el espejo
 * de CFDI es otra cosa —más cara y más útil— y la hace el servicio, que tiene
 * base de datos; aquí sólo se caza el folio tecleado a mano y el campo que se
 * rellenó con el número de factura.
 */
export function uuidDeComprobante(
  polizas: readonly Poliza[],
  validar: boolean
): HallazgoPoliza[] {
  if (!validar) return [];
  const hs: HallazgoPoliza[] = [];
  for (const p of polizas) {
    for (const t of p.transacciones) {
      for (const c of t.comprobantes ?? []) {
        if (c.clase === 'nacional' && !UUID_RE.test(c.uuid)) {
          hs.push(
            hallazgo(
              'uuid-de-comprobante',
              'blocking',
              p.numUnIdenPol,
              `El comprobante nacional de la cuenta ${t.numCta} declara UUID_CFDI="${c.uuid}", que no ` +
                `tiene forma de folio fiscal. La autoridad cruza ese folio contra su propio registro: ` +
                `uno mal formado no encuentra nada y la deducción queda sin respaldo.`
            )
          );
        }
      }
    }
  }
  return hs;
}

/**
 * EL CFDI QUE EXISTE Y NO SE PUDO DECLARAR.
 *
 * AVISO Y NO BLOQUEO, y la razón es que la alternativa era peor de las dos
 * maneras. `CompNal/@RFC` tiene que pasar el patrón o el nodo es inválido, así
 * que un RFC malformado no puede viajar; hasta la verificación adversarial de
 * este tramo, lo que pasaba es que el constructor LANZABA y se llevaba por
 * delante el archivo del mes entero — sin dejar la lista de pólizas que es el
 * producto de este comando. Bloquear tampoco vale: el archivo SÍ se puede
 * entregar sin ese nodo (el esquema no exige comprobante en cada transacción),
 * y hasta hoy el caso hermano —contraparte SIN RFC— salía en silencio.
 *
 * Así que se emite, se dice cuál póliza perdió su comprobante y por qué, y
 * quien firma decide. Callarlo era lo único que no se podía hacer: un CFDI que
 * el archivo no declara es una deducción que la autoridad no ve respaldada.
 */
export function comprobanteSinRfcUsable(
  sinComprobante: ContextoDePolizas['sinComprobante']
): HallazgoPoliza[] {
  return sinComprobante.map((s) =>
    hallazgo(
      'comprobante-sin-rfc-usable',
      'warning',
      s.numUnIdenPol,
      `Esta póliza se emite SIN su nodo de comprobante: ${s.motivo} El archivo sale y la ` +
        `deducción queda en él sin el folio fiscal que la respalda, así que la autoridad no ` +
        `puede cruzarla.`
    )
  );
}

/**
 * `origin-cfdi-without-node` · MNE-001-896 (#608). RMF 2026 rule 2.8.1.5
 * section III: the vouchers carry the UUID of each CFDI behind the operation.
 * A voucher whose origin carries a CFDI that none of its nodes declares, and
 * that no other finding explains (the RFC check names the one left out for
 * its counterparty), is named with the UUIDs left out.
 *
 * A WARNING, like that sibling: the XSD accepts a voucher with no CompNal, so
 * the file is valid and goes out; what it lacks is the support the authority
 * cross-checks, and the accountant reads that before handing it over. It is
 * also the net under the service: an origin it learns to read and a node it
 * fails to hang show up here instead of leaving the file in silence.
 *
 * MNE-001-1284: a document the voucher settles that holds no UUID is named
 * too, by its number: there is no UUID to declare and none is made up.
 *
 * `declared` holds the UUIDs each voucher declares, so the auxiliary of
 * vouchers by CFDI, whose detail carries its nodes directly, is judged the
 * same way.
 */
export function originCfdiWithoutNode(
  declared: readonly VoucherCfdis[],
  origin: readonly VoucherCfdis[],
  explained: readonly DroppedCfdi[]
): HallazgoPoliza[] {
  const key = (voucher: string, uuid: string): string => `${voucher} ${uuid.toUpperCase()}`;
  const known = new Set([
    ...declared.flatMap((d) => d.uuids.map((uuid) => key(d.numUnIdenPol, uuid))),
    ...explained.flatMap((e) => (e.uuid !== undefined ? [key(e.numUnIdenPol, e.uuid)] : [])),
  ]);
  const named = (voucher: string, messageKey: KeyedText): HallazgoPoliza => ({
    ...hallazgo('origin-cfdi-without-node', 'warning', voucher, textIn(messageKey, 'en')), messageKey,
  });
  return origin.flatMap((o) => {
    const missing = o.uuids.filter((uuid) => !known.has(key(o.numUnIdenPol, uuid)));
    const withoutUuid = o.withoutUuid ?? [];
    return [
      ...(missing.length > 0
        ? [named(o.numUnIdenPol, { key: 'anexo24.voucher.origin_cfdi_without_node', params: { count: missing.length, uuids: missing.join(', ') } })]
        : []),
      ...(withoutUuid.length > 0
        ? [named(o.numUnIdenPol, { key: 'anexo24.voucher.settled_without_uuid', params: { count: withoutUuid.length, documents: withoutUuid.join(', ') } })]
        : []),
    ];
  });
}

/** The UUIDs of the CFDI nodes (CompNal) among `nodes`, for one voucher. */
export function nationalUuids(numUnIdenPol: string, nodes: readonly Comprobante[]): VoucherCfdis {
  return { numUnIdenPol, uuids: nodes.flatMap((c) => (c.clase === 'nacional' ? [c.uuid] : [])) };
}

/**
 * UN RENGLÓN CARGA O ABONA, NO LAS DOS NI NINGUNA.
 *
 * En el libro esto lo garantiza un CHECK (001:284). En el archivo no hay
 * CHECK: `Debe` y `Haber` son dos atributos y los dos admiten 0.00, así que un
 * renglón con las dos cifras en cero se serializa perfectamente y declara un
 * movimiento de nada. Se caza aquí porque el archivo es otro sitio que el
 * libro y ya se ha visto en este proyecto que las dos mitades se den la razón.
 */
export function renglonConUnSoloLado(polizas: readonly Poliza[]): HallazgoPoliza[] {
  const hs: HallazgoPoliza[] = [];
  for (const p of polizas) {
    for (const t of p.transacciones) {
      const debe = new Decimal(t.debe);
      const haber = new Decimal(t.haber);
      if (debe.isZero() && haber.isZero()) {
        hs.push(
          hallazgo(
            'renglon-con-un-solo-lado',
            'warning',
            p.numUnIdenPol,
            `El renglón de la cuenta ${t.numCta} declara Debe 0.00 y Haber 0.00: no mueve nada. ` +
              `Suele ser un importe de cuatro decimales que al redondear a dos se quedó en cero.`
          )
        );
      } else if (!debe.isZero() && !haber.isZero()) {
        hs.push(
          hallazgo(
            'renglon-con-un-solo-lado',
            'blocking',
            p.numUnIdenPol,
            `El renglón de la cuenta ${t.numCta} declara Debe ${t.debe} Y Haber ${t.haber} a la vez. ` +
              `Un renglón carga o abona; declarar los dos hace ambiguo el signo del movimiento.`
          )
        );
      }
    }
  }
  return hs;
}

/**
 * EL TEXTO QUE HUBO QUE LIMPIAR, DICHO EN VEZ DE CALLADO.
 *
 * El constructor RECHAZA un salto de línea dentro de un atributo, y con razón:
 * todo analizador conforme lo convierte en espacio al leer (XML 1.0 §3.3.3), y
 * el SAT recibiría un texto distinto del que se firmó. Un concepto de asiento
 * con un salto pegado desde Excel es un accidente frecuente y no una
 * intención, así que se limpia para que el archivo salga — y se DENUNCIA, que
 * es el criterio exacto de `CAT-DESC-NORMALIZADA` en el catálogo de F07b.
 */
export function textoNormalizado(
  normalizados: ContextoDePolizas['normalizados']
): HallazgoPoliza[] {
  return normalizados.map((n) =>
    hallazgo(
      'texto-normalizado',
      'warning',
      n.numUnIdenPol,
      `${n.campo} llevaba saltos de línea o espacios repetidos y se emite como «${n.texto}». Un ` +
        `analizador conforme habría convertido esos caracteres en un espacio al leer el atributo, ` +
        `así que el SAT nunca habría visto el texto original; se dice en vez de callarlo.`
    )
  );
}

/**
 * `xsd` · CONTRACT: the SAT's official XSD has the last word on the finished
 * bytes (#608, MNE-001-667). A rejection, or an xmllint that did not run, is
 * the one blocking finding of the whole file: the same verdict the chart and
 * the trial balance get. It never corrects or cuts a value.
 */
export function xsdFindings(
  xml: string,
  schema: Extract<OfficialSchema, 'journal' | 'accountAuxiliary' | 'voucherAuxiliary'>
): HallazgoPoliza[] {
  const refusal = officialXsdRefusal(xml, schema);
  if (refusal === null) return [];
  return [
    {
      ...hallazgo('xsd', 'blocking', '', refusal.message),
      ...(refusal.messageKey ? { messageKey: refusal.messageKey } : {}),
    },
  ];
}

/**
 * Runs the checks asked for, or all of them. None stops at the first finding.
 * Never `xsd`: that one judges bytes, and the generator runs `xsdFindings`.
 */
export function correrVerificaciones(
  ctx: ContextoDePolizas,
  checks: readonly PolizaCheckName[] = POLIZA_CHECK_NAMES
): HallazgoPoliza[] {
  const hs: HallazgoPoliza[] = [];
  if (checks.includes('poliza-cuadra')) hs.push(...polizaCuadra(ctx.polizas));
  if (checks.includes('poliza-con-dinero-sin-rastro')) {
    hs.push(...polizaConDineroSinRastro(ctx.sinRastro, ctx.untracedMoney));
  }
  if (checks.includes('banco-en-catalogo')) hs.push(...bancoEnCatalogo(ctx.polizas, ctx.bancos));
  if (checks.includes('code-in-official-list')) hs.push(...codeInOfficialList(ctx.polizas));
  if (checks.includes('uuid-de-comprobante')) {
    hs.push(...uuidDeComprobante(ctx.polizas, ctx.validarUuids));
  }
  if (checks.includes('comprobante-sin-rfc-usable')) {
    hs.push(...comprobanteSinRfcUsable(ctx.sinComprobante));
  }
  if (checks.includes('renglon-con-un-solo-lado')) hs.push(...renglonConUnSoloLado(ctx.polizas));
  if (checks.includes('texto-normalizado')) hs.push(...textoNormalizado(ctx.normalizados));
  if (checks.includes('origin-cfdi-without-node')) {
    const declared = ctx.polizas.map((p) =>
      nationalUuids(p.numUnIdenPol, p.transacciones.flatMap((t) => t.comprobantes ?? []))
    );
    hs.push(...originCfdiWithoutNode(declared, ctx.originCfdis ?? [], ctx.sinComprobante));
  }
  return hs;
}

export function contarHallazgos(hallazgos: readonly HallazgoPoliza[]): {
  blocking: number;
  warning: number;
} {
  return {
    blocking: hallazgos.filter((h) => h.severity === 'blocking').length,
    warning: hallazgos.filter((h) => h.severity === 'warning').length,
  };
}

/** Suma de control de las dos columnas, para quien imprime el archivo. */
export function totalesDePolizas(polizas: readonly Poliza[]): { debe: string; haber: string } {
  const sumar = (f: (t: Transaccion) => string): string =>
    polizas
      .flatMap((p) => p.transacciones)
      .reduce((a, t) => a.plus(f(t)), new Decimal(0))
      .toFixed(DECIMALES_IMPORTE_ANEXO24);
  return { debe: sumar((t) => t.debe), haber: sumar((t) => t.haber) };
}
