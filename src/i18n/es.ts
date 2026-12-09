import type { EN } from './en.js';

// ============================================================
// EL CATÁLOGO ESPAÑOL, Y LA PUERTA QUE LO OBLIGA (I6 · issue #148)
//
// `Record<keyof typeof EN, string>` NO ES DECORACIÓN DE TIPOS: es la puerta
// entera del tramo. Una clave que se añade en `en.ts` y se olvida aquí es un
// error de `tsc` —«Property 'x' is missing»— y una clave que sobra aquí
// también lo es, porque la comprobación de propiedades excedentes de un
// literal de objeto contra un tipo mapeado la rechaza. Las dos direcciones,
// sin una sola prueba de por medio y sin esperar a CI: el compilador que ya
// corre antes de cada commit.
//
// POR QUÉ ESTO Y NO UN JSON. Un catálogo en JSON obliga a una prueba que lo
// lea, y esa prueba corre después —y sólo si alguien la corre—. Un `Record`
// tipado falla en el editor, en la tecla siguiente. La sincronía deja de ser
// algo que se vigila y pasa a ser algo que no se puede escribir.
//
// LO QUE `tsc` NO VE, y por eso existe `tests/i18n/sync.spec.ts`: que los
// PARÁMETROS sean los mismos en los dos idiomas (un `{command}` traducido a
// `{comando}` compila igual de bien y sale vacío en pantalla), que las ramas de
// un `select` coincidan, que ninguna cadena esté vacía, que ninguna sea la
// inglesa copiada sin traducir, y que no quede ningún `__TRANSLATE__` dentro.
//
// EL ESPAÑOL DE AQUÍ ES EL QUE EL CLI YA IMPRIME, palabra por palabra, con su
// archivo y su renglón en `en.ts`. No es una traducción nueva: es la que hay,
// mudada a una clave.
// ============================================================

export const ES: Record<keyof typeof EN, string> = {
  // ==== error.* — mensajes de los errores de la API y los servicios (I9) ====
  'error.PERIOD_ALREADY_OPEN': '{period} ya está abierto.',

  'error.FX_REVALUATION_PERIOD_NOT_OPEN':
    '{period} es {type} y está en {status}: la revaluación corresponde a un mes regular abierto o con cierre suave, antes de su sello.',
  'error.FX_REVALUATION_NEXT_PERIOD_NOT_OPEN':
    'La revaluación de {period} se revierte el primer día del periodo siguiente, y ese periodo {status, select, missing {no existe} other {está en {status}}}. Ábrelo (en diciembre, abre antes el ejercicio siguiente) y vuelve a correrla: no se posteó nada.',
  'error.FX_REVALUATION_FUNCTIONAL_NOT_SUPPORTED':
    'La revaluación de cierre está hecha para entidades que llevan sus libros en pesos mexicanos (NIF B-15), y ésta los lleva en {currency}. Otras monedas funcionales, y ASC 830, son el issue 124: no se posteó nada.',
  'error.INVOICE_CHANGED': '{invoice} cambió bajo este cobro; no se escribió nada.',
  'error.BILL_CHANGED': '{bill} cambió mientras se aplicaba el pago; no se escribió nada.',
  'error.FX_REVALUATION_PLAN_CHANGED':
    'La revaluación de {period} cambió entre el plan que confirmaste (utilidad {expectedGain}, pérdida {expectedLoss}) y el posteo (utilidad {gain}, pérdida {loss}): algo se posteó o cambió un tipo entretanto. No se posteó nada; vuelve a correrla para ver el plan nuevo.',
  'error.FX_REVALUATION_MARKER_MISMATCH':
    'El registro de la revaluación de {period} no coincide con el mayor: el mayor tiene {ledger} pólizas de revaluación para él y el registro {marker}, o sus importes difieren. Volver a correrla podría postear la revaluación dos veces, así que no se posteó nada; hay que revisar el registro.',
  'error.FX_REVALUATION_KEY_LOCKED':
    '{policy} no puede cambiar ahora: {entity} revaluó {period}, que aún no tiene cierre definitivo, y los meses de su ejercicio que faltan por revaluar se medirían con el valor nuevo. Cambia cuando los meses revaluados estén sellados, o al inicio de un ejercicio: cuando el ejercicio siguiente esté abierto, sin revaluación todavía, y cada mes anterior esté revaluado o con cierre definitivo.',
  'error.FX_RATE_MISSING':
    'No hay tipo de cambio {from}→{to} de la fuente {source} para {date}. Captúralo con: mnemosine fx rate set {from}/{to} {date} TASA --source {source}, o descárgalo con: mnemosine fx rate download. No se toma otra fuente ni otra fecha en silencio: la fuente la eligió el panel de políticas, y es un criterio del despacho.',
  // ---- MNE-001-154 · the AccountingError of src/services/accounting; see en.ts ----
  'error.MISSING_ROLE_ACCOUNT.unmapped':
    'No hay cuenta mapeada al rol "{role}" en esta entidad. Siembra la contabilidad con: mnemosine init --section identity (o revisa qué falta con: mnemosine doctor)',
  'error.FX_RATE_CONFLICT':
    "{invoice} trae tipo de cambio {rate} y la fuente '{source}' de la política fuente_tipo_cambio publicó {published} para {date}. No elijo uno en silencio: corrige el tipo de la factura o la política antes de emitirla.",
  'error.INVOICE_ALREADY_POSTED': '{invoice} ya tiene póliza o no es de esta entidad: no se enlaza otra.',
  'error.FX_RATE_MISSING.document':
    '{bill} está en {currency} y los libros en {functional}, pero su exchange_rate es {rate, select, none {nulo} other {{rate}}} (el default de captura). Registra el tipo de cambio del documento antes de aprobarlo: sin él el pasivo se asentaría sin convertir y perdería su origen (NIF B-15).',
  'error.FX_AR_ON_ACCOUNT_NOT_WIRED':
    '{payment} deja {amount} {currency} a cuenta del cliente: un saldo a cuenta en otra moneda todavía no se aplica ni se desaplica convertido.',
  'error.WRITE_OFF_ACCOUNT_UNRESOLVED':
    'Hay un pago corto que condona saldo y nadie dijo a qué cuenta va. La decide la política `pago_corto_residual`; postear sin ella dejaría el asiento descuadrado.',
  'error.REASON_REQUIRED': 'Reabrir un periodo cerrado exige un motivo: queda en el rastro de auditoría.',
  'error.PERIOD_LOCKED':
    "{period} está 'locked': su información ya salió del sistema y no se reabre. La corrección va en el periodo abierto más próximo.",
  'error.PERIOD_NOT_CLOSED': "{period} está '{status}': esta operación es sólo para periodos cerrados.",
  'error.INVALID_STATUS': "Sólo se restaura a 'soft_close' o 'hard_close'; se pidió '{status}'.",
  'error.PERIOD_NOT_OPEN.restore': 'No se pudo restaurar el periodo {period}: ya no estaba abierto.',
  'error.YEAR_RESEAL_NOT_SWEPT':
    '{period} sella el ejercicio, y {count, plural, one {una póliza contabilizada} other {# pólizas contabilizadas}} después de su barrido {count, plural, one {movió} other {movieron}} ingresos o gastos: {entries}. Devolverlo aquí a cierre duro sellaría el ejercicio otra vez sin barrer{count, plural, one {la} other {las}}, así que {period} se queda abierto. Séllalo con el cierre duro, que barre lo que llegó tarde según la política cierre_recierre_de_periodo_reabierto: mnemosine close --period "{period}", y otra vez con --hard.',
  'error.TENANT_NO_RESUELTO.period': 'No se pudo determinar el inquilino de {entity}.',
  // MNE-001-645 (#594): `year carry-forward run`, the carry for a year that already exists.
  'error.CARRY_SOURCE_NOT_SEALED':
    "{previous} está '{status}': el ejercicio anterior a {year} no está sellado, así que todavía no hay nada que arrastrar. Su cierre duro arrastrará a {period}.",
  'error.CARRY_SOURCE_MISSING':
    'El ejercicio {year} es el primero de estos libros: no hay un periodo anterior a {period} del cual arrastrar. Un primer ejercicio abre con: mnemosine opening-balance import',
  'error.CARRY_TARGET_SEALED.locked':
    "{period} está 'locked': sus cifras ya salieron del sistema y sus saldos iniciales no se reescriben.",
  'error.CARRY_TARGET_SEALED.hard_close':
    "{period} está 'hard_close' y {count, plural, one {# de sus saldos iniciales difiere} other {# de sus saldos iniciales difieren}} de los saldos finales de {previous}. Un periodo cerrado no cambia sin reabrirse: mnemosine period reopen \"{period}\" --force --reason <texto>, corre esto otra vez, y luego ciérralo y séllalo (mnemosine close --period \"{period}\", y otra vez con --hard), que rehace el arrastre de los meses siguientes.",
  'error.IVA_ROLE_UNRESOLVED.no_line':
    'La taxonomía CFDI no define una línea de IVA para ({side}, {method}). Revisa CASES en src/services/xml-ingestion/cfdi-taxonomy.ts.',
  'error.MISSING_ROLE_ACCOUNT.no_semantic_layer':
    'La entidad {entity} no tiene sembrada la capa semántica, así que no se puede saber cuánto IVA tiene aparcado: el pago liberaría cero y el impuesto se quedaría ahí. Siémbrala con: npm run backfill:account-roles -- --tenant <uuid> --aplicar',
  'error.ALREADY_POSTED.preview': '{entry} ya está aplicada: no hay delta que previsualizar.',
  'error.ENTRY_VOID.preview': '{entry} está anulada y jamás se aplicará.',
  'error.ALREADY_POSTED.edit': '{entry} ya está aplicada: una póliza en el mayor es inmutable.',
  'error.ENTRY_VOID.edit': '{entry} está anulada.',
  'error.ENTRY_NOT_EDITABLE': '{entry} está en {status}: solo un borrador se edita.',
  'error.OPENING_DRAFT_LOCKED':
    '{entry} es la apertura cargada de la balanza: sus renglones y su fecha no se editan. Aplícala con `entry post`, o anúlala con `entry void` y vuelve a cargar la balanza.',
  'error.ENTITY_NOT_FOUND.functional_currency':
    'No existe la entidad {entity}: sin su moneda funcional no se puede convertir nada.',
  'error.FX_POLITICA_DESCONOCIDA.rate_source':
    'La política fuente_tipo_cambio vale "{value}" y este lector solo entiende {known}. Corrige la política en mnemosine pending.',
  'error.FX_RATE_MISSING.policy_source':
    "No hay tipo de cambio {from}→{to} de la fuente '{source}' para {date}. Captúralo con: mnemosine fx rate set {from}/{to} {date} <tasa> --source {source} — o descárgalo con: mnemosine fx rate download. No se toma otra fuente ni otra fecha en silencio: la política fuente_tipo_cambio ({policy}) es un criterio fiscal del despacho, no una preferencia de esta función.",
  'error.TENANT_NO_RESUELTO.close':
    'No se pudo determinar el inquilino de la entidad {entity}: el cierre no se registra sin rastro.',
  'error.CIERRE_YA_EMITIDO':
    'El periodo ya emitió su cierre ({entries}) y la política cierre_recierre_de_periodo_reabierto lo prohíbe volver a cerrar: corrígelo por reclasificación explícita, o cambia la política en mnemosine pending.',
  'error.RESULTADO_SIN_BARRER':
    'El cierre no dejó el ejercicio en cero: {count} cuenta(s) de resultados conservan saldo ({detail}). El cierre se revirtió entero y el periodo sigue abierto: un saldo que sobrevive al cierre siembra mal el ejercicio siguiente. Si el despacho prefiere que esto sólo avise, la política es severidad_resultado_sin_barrer.',
  'error.YEAR_MONTHS_NOT_SEALED':
    '{period} sella el ejercicio y {count, plural, one {otro de sus periodos no está} other {# de sus otros periodos no están}} en cierre duro: {periods}. Un periodo que no está en cierre duro todavía recibe pólizas, y ninguna que se contabilice después del sello se barrería. {count, plural, one {Ciérralo} other {Ciérralos, el más antiguo primero,}} en duro con mnemosine close --period <periodo> --hard, o declara que el despacho sella sobre ellos: mnemosine pending define year_seal_with_unsealed_months accept_unsealed.',
  'error.SOD_QUIEN_CREA_NO_POSTEA.apply':
    '{reference}: la política de segregación de funciones exige que quien aplica no sea quien lo preparó. Que otro usuario lo aplique, o ajusta la política segregacion_de_funciones en mnemosine pending.',
  'error.SOD_QUIEN_CREA_NO_POSTEA.post':
    '{entry}: la política de segregación de funciones exige que quien postea no sea quien creó el borrador. Que otro usuario corra entry post, o ajusta la política segregacion_de_funciones en mnemosine pending.',
  'error.TENANT_NO_RESUELTO.entry':
    'No se pudo determinar el inquilino de la entidad {entity}: el asiento no se escribe sin rastro de auditoría.',
  // part 2 (MNE-001-627); see en.ts
  'error.CREDIT_NOTE_ALREADY_POSTED': '{note} ya tiene póliza o no es de esta entidad: no se enlaza otra.',
  'error.FX_BANK_CURRENCY_MISMATCH':
    '{payment} está en {currency}, pero su cuenta bancaria se lleva en {bankCurrency}. El banco convirtió el dinero a su propio tipo de cambio, que este pago no trae: regístralo contra una cuenta bancaria en {currency}, o registra la conversión por separado.',
  // MNE-001-955; see en.ts
  'error.FX_BANK_CURRENCY_MISMATCH.refused':
    '{payment} está en {currency}, pero su cuenta bancaria se lleva en {bankCurrency}. El banco convirtió el dinero a su propio tipo de cambio, que este pago no trae, y el despacho contesta refuse a fx_payment_through_other_currency_account. No se registró nada. Regístralo contra una cuenta bancaria en {currency} o, para registrar lo que movió el banco, contesta `mnemosine pending define fx_payment_through_other_currency_account bank_amount` y da el importe con --bank-amount.',
  'error.FX_BANK_CURRENCY_MISMATCH.bank_amount_missing':
    '{payment} está en {currency} y su cuenta bancaria se lleva en {bankCurrency}. El despacho registra un pago así por lo que movió el banco (fx_payment_through_other_currency_account = bank_amount), y no se dio ninguno: indica con --bank-amount los {bankCurrency} que tomó o pagó el banco. No se registró nada.',
  'error.FX_BANK_CURRENCY_MISMATCH.third_currency':
    '{payment} está en {currency} y su cuenta bancaria se lleva en {bankCurrency}, que no es la moneda del pago ni la de los libros ({functional}). --bank-amount sólo toma el importe en {functional}: un importe en {bankCurrency} necesitaría un tipo de cambio propio. No se registró nada. Regístralo contra una cuenta bancaria en {currency} o en {functional}.',
  // MNE-001-1151; see en.ts
  'error.FX_BANK_CURRENCY_MISMATCH.trace':
    '{payment} está en {currency}, y su asiento movió el banco en {currency} al tipo del pago; «{account}» se lleva en {bankCurrency}. Ligarla no reescribe el asiento, así que el mayor guardaría {currency} en una cuenta en {bankCurrency}. No se escribió nada. Para registrar lo que movió el banco, revierte el pago con `mnemosine payment reverse {payment}` y regístralo de nuevo por «{account}» con `mnemosine payment create ... --bank-amount` (fx_payment_through_other_currency_account = bank_amount).',
  'error.FX_BANK_AMOUNT_NOT_APPLICABLE':
    '{payment}: se dio --bank-amount {amount}, pero {reason, select, functional {el pago está en la moneda en que se llevan los libros} same_currency {su cuenta bancaria se lleva en la misma moneda del pago} other {no nombra cuenta bancaria}}, así que no hay conversión del banco que registrar. No se registró nada; omite --bank-amount.',
  'error.PAYMENT_ALLOCATION_NOT_FOUND.no_live_allocation':
    '{payment}: ninguna aplicación vigente a la factura {invoice} espera su IVA liberado, así que no se puede registrar el monto que una desaplicación volvería a aparcar.',
  'error.PAYMENT_ALLOCATION_NOT_FOUND.release_not_recorded':
    '{payment}: {unreleased} aplicación(es) vigente(s) no liberaron IVA y {recorded} lo registraron, así que una desaplicación no podría distinguirlas de las filas que nunca lo guardaron.',
  'error.PAYMENT_ALREADY_POSTED.payment': '{payment} ya tiene póliza o no es de esta entidad: no se enlaza otra.',
  'error.ADVANCE_SPLIT_MISMATCH': '{payment}: la base del anticipo {base} más su IVA {iva} no suman los {remaining} que quedan a cuenta.',
  'error.PAYMENT_ALREADY_POSTED.transfer':
    '{transfer} ya tiene póliza o no es una transferencia de esta entidad: no se enlaza otra.',
  'error.PERIOD_NOT_FOUND': 'No se encontró el periodo fiscal',
  'error.UNKNOWN_CLOSING_STEP': 'Paso desconocido "{step}". Los pasos son: {steps}.',
  'error.MISSING_ROLE_ACCOUNT.no_account': '{entity} no tiene cuenta para el rol {role}.',
  'error.PERIOD_NOT_FUTURE':
    "{period} está '{status}', no 'future'. Sólo se abre un periodo futuro; reabrir un periodo cerrado es otra operación, que queda auditada.",
  'error.FX_POLITICA_DESCONOCIDA.policy':
    'La política {policy} vale "{value}" y este lector solo entiende {known}. Corrige la política en mnemosine pending.',
  'error.MISSING_ROLE_ACCOUNT.fx_revaluation': 'No hay cuenta mapeada al rol "{role}" en esta entidad.',
  'error.MISSING_ROLE_ACCOUNT.ieps':
    'No hay cuenta mapeada al rol "{role}" en esta entidad, y una factura aparcó IEPS que se causa con {event, select, collection {este cobro} unapply {esta desaplicación} other {{event}}} (LIEPS art. 10). Mapea la cuenta con: mnemosine account map set (o revisa con: mnemosine doctor)',
  'error.IVA_ROLE_UNRESOLVED.same_role':
    'La taxonomía CFDI manda el IVA de un PPD recibido a {role}: un pago no tendría de dónde liberarlo. Revisa CASES en src/services/xml-ingestion/cfdi-taxonomy.ts.',
  'error.ENTRY_NOT_FOUND.ref': 'No se encontró la póliza {entry}',
  'error.PERIOD_NOT_OPEN': 'El periodo no está abierto',
  'error.CANNOT_CLOSE_PERIOD': 'No se puede cerrar el periodo: {issues}',
  'error.PERIOD_NOT_SOFT_CLOSED': 'El periodo debe estar en soft_close antes del cierre definitivo',
  'error.PERIOD_CLOSED.no_open_period': 'No hay un periodo fiscal abierto para la fecha de la póliza',
  'error.VALIDATION_FAILED': 'La póliza no pasó la validación: {errors}',
  'error.ENTRY_NOT_FOUND': 'No se encontró la póliza',
  'error.ALREADY_POSTED.post': 'La póliza ya está aplicada',
  'error.ENTRY_VOID.post': 'No se puede aplicar una póliza anulada',
  'error.PERIOD_NOT_FOUND.posting': 'No se encontró el periodo fiscal al aplicar la póliza',
  'error.PERIOD_CLOSED.in_flight': "{period} está '{status}': se cerró mientras esta póliza estaba en curso; no se aplicó nada",
  'error.ENTRY_NOT_POSTED':
    "Sólo se revierte una póliza aplicada; {entry} está en '{status}' y nunca tocó el mayor — recházala o anúlala",
  'error.ALREADY_REVERSED': 'La póliza {entry} ya tiene reversión — revertirla otra vez corrompería los saldos',
  'error.ASSET_CARD_NOT_REFRESHED':
    'La póliza {entry} es de depreciación y su activo no está en esta entidad: la reversión no se aplicó',
  'error.ALREADY_VOID': 'La póliza ya está anulada',
  'error.POLICY_VALUE_UNKNOWN': '{policy} = "{value}" no es un valor que este sistema conozca ({known}); no se aplicó nada.',
  // ---- MNE-001-862 · a hand entry is stated at the minor unit of the functional currency; see en.ts ----
  'error.VALIDATION_ERROR.entry_line_minor_unit':
    'Renglón {line}: "{amount}" es más fino que la unidad mínima de {currency} ({decimals} decimales). El mayor registra {currency} a su unidad mínima: escribe el importe con no más decimales que ésos.',
  'error.DOCUMENT_FINER_THAN_MINOR_UNIT':
    '{document} declara {amount}, más fino que la unidad mínima de {currency} ({decimals} decimales), en su impuesto o en su total. No se contabilizó nada: un documento se cobra o se paga a su unidad mínima, así que corrige sus importes y contabilízalo de nuevo.',
  // ---- end of MNE-001-862 ----
  // ---- MNE-001-862 part 2g · the engine refuses a line finer than the minor unit of the functional currency, posting.ts (issue #1066) ----
  'error.LINE_FINER_THAN_MINOR_UNIT':
    'El renglón {line} de «{description}» declara {amount}, más fino que la unidad mínima de {currency} ({decimals} decimales). No se registró nada: el mayor lleva {currency} a su unidad mínima, así que quien preparó esta póliza debe declarar cada importe a esa unidad.',
  // ---- end of MNE-001-862 part 2g ----

  // ---- MNE-001-864 · a hand entry keeps its foreign origin; see en.ts ----
  'error.VALIDATION_ERROR.entry_line_origin_incomplete':
    'Renglón {line}: un renglón en otra moneda dice juntos su moneda, su importe en esa moneda y su tipo de cambio; falta {missing}. Da los tres, o ninguno si el renglón está en la moneda de los libros.',
  'error.VALIDATION_ERROR.entry_line_origin_currency':
    'Renglón {line}: "{currency}" no es una clave de moneda. Escribe las tres letras mayúsculas de ISO 4217, por ejemplo USD o EUR.',
  'error.VALIDATION_ERROR.entry_line_origin_functional':
    'Renglón {line}: {currency} es la moneda de los libros, así que el renglón no tiene origen en otra moneda. Quita la moneda, el importe de origen y el tipo de cambio.',
  'error.VALIDATION_ERROR.entry_line_origin_amount':
    'Renglón {line}: "{amount}" no es un importe en {currency}. Escribe un número positivo con {decimals} decimales como máximo y sin separador de miles.',
  'error.VALIDATION_ERROR.entry_line_origin_rate':
    'Renglón {line}: "{rate}" no es un tipo de cambio. Escribe un número positivo con 10 decimales como máximo, por ejemplo 18.50.',
  'error.VALIDATION_ERROR.entry_line_origin_mismatch':
    'Renglón {line}: {foreign} {currency} a {rate} son {expected} {functional}, con redondeo al alza desde la mitad a la unidad mínima, pero el renglón dice {stated}. El importe en libros es el importe de origen por su tipo de cambio: corrige uno de los tres.',
  'help.entry.line_keys.currency': 'clave ISO 4217 de la moneda en que fue la operación (USD); sólo en un renglón en otra moneda',
  'help.entry.line_keys.foreign_amount': 'importe en esa moneda; debit= o credit= sigue siendo el importe en libros',
  'help.entry.line_keys.exchange_rate': 'tipo de cambio de la fecha de la operación; importe de origen por tipo debe dar el importe en libros a la unidad mínima',
  // ---- end of MNE-001-864 ----

  // ---- MNE-001-863 · ledger subcent: the census of balances with a fraction of a cent and its adjusting draft; see en.ts ----
  'help.ledger.subcent.description': 'Saldos registrados con fracción de centavo: el censo y el borrador de ajuste',
  'help.ledger.subcent.list.description':
    'Cada cuenta cuyo saldo guarda una fracción de centavo, con la fracción y los meses cuya balanza redondeada no cuadra; sólo lee',
  'help.ledger.subcent.correct.description':
    'Deja UN borrador de ajuste, un renglón por cuenta, en el primer periodo que aún admite pólizas; lo aplica una persona con entry post',
  'help.ledger.subcent.list.footer':
    'Ejemplos:\n' +
    '  Cada cuenta cuyo saldo guarda una fracción de centavo, y los meses que ya no cuadran:\n' +
    '    mnemosine ledger subcent list\n' +
    '  El mismo censo para un script:\n' +
    '    mnemosine ledger subcent list --json',
  'help.ledger.subcent.correct.footer':
    'Ejemplos:\n' +
    '  Un borrador de ajuste por lo que el censo nombra; luego una persona lo revisa y lo aplica con entry post:\n' +
    '    mnemosine ledger subcent correct',
  'ledger.ledger.subcent.none': 'Ninguna cuenta guarda una fracción de centavo.',
  'ledger.ledger.subcent.found':
    '{count, plural, one {# cuenta guarda} other {# cuentas guardan}} una fracción de centavo. No se escribió nada: ledger subcent correct deja el borrador de ajuste.',
  'ledger.ledger.subcent.drafted':
    'Borrador {entry} con fecha {date} ({period}): {count, plural, one {# renglón} other {# renglones}}. No se aplicó nada: revísalo y aplícalo con entry post {entry}.',
  'ledger.ledger.subcent.draft_pending':
    'El ajuste de fracciones de centavo {entry} sigue en borrador: aplícalo con entry post {entry}, o anúlalo, antes de pedir otro.',
  'ledger.ledger.subcent.nothing_to_adjust': 'Ninguna cuenta guarda una fracción de centavo: no hay nada que ajustar.',
  'ledger.ledger.subcent.no_open_period':
    'Ningún periodo regular de {month} en adelante admite pólizas, así que el ajuste no tiene dónde quedar. No se escribió nada y no se reabrió ningún periodo: abre el periodo siguiente (period open) y pide el ajuste otra vez.',
  'ledger.ledger.subcent.entity_unknown': 'Esta entidad no es de este despacho: no se escribió nada.',
  // ---- end of MNE-001-863 ----
  // ---- MNE-001-330 · the first month of the fiscal year; see en.ts ----
  'error.FISCAL_YEAR_START_FIXED_BY_LAW':
    'El ejercicio de una entidad de {jurisdiction} empieza en el mes {fixed}, fijado por ley ({law}); no puede empezar en el mes {month}.',
  'error.FISCAL_YEAR_START_INVALID': 'El primer mes de un ejercicio es un número entero del 1 al 12; «{month}» no lo es.',
  // ---- end of MNE-001-330 ----
  // ---- MNE-001-331 · who may act before the SAT; see en.ts ----
  'error.VALIDATION_ERROR.sat_taxpayer.not_mexican':
    '«{name}» responde ante la autoridad fiscal de {jurisdiction} (país «{country}»), no ante el SAT. Lo que se pide ' +
    '—{document, select, catalogo {el catálogo de cuentas del Anexo 24} balanza {la balanza de comprobación del Anexo 24} ' +
    'polizas {las pólizas del Anexo 24} other {un CFDI}}— se presenta ante el SAT y se coteja contra el RFC de un contribuyente mexicano.',
  'error.VALIDATION_ERROR.sat_taxpayer.without_rfc':
    '«{name}» está identificada con {type} y no con RFC. Lo que se pide ' +
    '—{document, select, catalogo {el catálogo de cuentas del Anexo 24} balanza {la balanza de comprobación del Anexo 24} ' +
    'polizas {las pólizas del Anexo 24} other {un CFDI}}— se presenta ante el SAT y se coteja contra el RFC de un contribuyente mexicano.',
  'error.EXTERNAL_CREDENTIAL_UNUSABLE.entity_not_mexican':
    'La entidad responde ante la autoridad fiscal de {jurisdiction} (país «{country}»), no ante el SAT, así que no se le puede atar ninguna empresa de contabilidad externa (Contalink, que se ata por RFC)',
  'error.EXTERNAL_CREDENTIAL_UNUSABLE.entity_without_rfc': 'La entidad no tiene RFC, así que no se le puede atar ninguna empresa de contabilidad externa',
  // ---- end of MNE-001-331 ----
  // ---- MNE-001-480 part 1 · the refusals of src/services/payments; see en.ts ----
  'error.VALIDATION_ERROR.payment.destination_bank_both':
    'El pago declara banco destino nacional («{national}») y extranjero («{foreign}») a la vez. El Anexo 24 pide la CLAVE del catálogo para el nacional y el NOMBRE para el extranjero: declarar los dos afirma dos cosas incompatibles sobre el mismo movimiento, y el archivo las lleva tal cual a la autoridad.{foreignCode, select, yes { Un banco extranjero se da sólo con su nombre: la póliza le pone la clave {code} al escribirlo.} other {}}',
  'error.VALIDATION_ERROR.payment.destination_bank_length':
    'La clave de banco destino «{national}» tiene {length} caracteres y el c_Banco del SAT son {expected}. Un banco no se identifica por su nombre en este campo: si el banco es extranjero, dilo con el nombre en el campo de banco extranjero.',
  'error.VALIDATION_ERROR.payment.destination_bank_off_list':
    'La clave de banco destino «{national}» no está en el catálogo c_Banco del SAT (tres dígitos de la lista publicada). Si el banco es extranjero, dilo con su nombre en el campo de banco extranjero.',
  'error.VALIDATION_ERROR.payment.destination_account_missing':
    'Se indicó el banco destino y no la cuenta destino. En la póliza del Anexo 24 la cuenta destino es el dato obligatorio del nodo de transferencia y el banco el opcional: el banco solo no permite emitir el rastro y sí aparenta que el pago ya lo tiene.',
  'error.VALIDATION_ERROR.payment.cheque_on_other_method':
    'Se dio número de cheque («{cheque}») a un pago {side, select, cliente {cobrado} other {hecho}} por «{method}». El número de cheque identifica un cheque: sobre otro método la póliza del Anexo 24 declararía un cheque que no existe. Usa la referencia bancaria para el folio de una transferencia.',
  'error.VALIDATION_ERROR.payment.cheque_too_long':
    'El número de cheque «{cheque}» pasa de los 20 caracteres que admite el nodo Cheque de la póliza del Anexo 24.',
  'error.VALIDATION_ERROR.payment.payer_bank_on_vendor_payment':
    'El banco y la cuenta del pagador sólo se capturan en un cobro. En un pago a proveedor el origen es nuestra cuenta bancaria (`--bank`), y su clave c_Banco vive en esa cuenta.',
  'error.VALIDATION_ERROR.payment.payer_bank_method':
    'Se dio banco o cuenta del cliente a un cobro por «{method}». Sólo un cheque o una transferencia declaran de qué banco salió el dinero en la póliza del Anexo 24.',
  'error.VALIDATION_ERROR.payment.payer_bank_both':
    'El cobro declara banco del cliente nacional («{bank}») y extranjero («{foreign}») a la vez. Un banco extranjero se da sólo con su nombre: la póliza le pone la clave {code} al escribirlo.',
  'error.VALIDATION_ERROR.payment.payer_bank_off_list':
    'La clave de banco del cliente «{bank}» no está en el catálogo c_Banco del SAT (tres dígitos de la lista publicada). Si el banco es extranjero, dilo con su nombre en el campo de banco extranjero.',
  'error.VALIDATION_ERROR.payment.payer_account_without_bank':
    'Se indicó la cuenta del cliente y no su banco. El nodo de pago de la póliza exige el banco de origen: la cuenta sola no permite emitirlo y sí aparenta que el cobro ya tiene su rastro.',
  'error.VALIDATION_ERROR.payment.payer_trace_too_long':
    'La cuenta del cliente admite hasta 50 caracteres y el nombre de su banco extranjero hasta 150, los mismos límites del nodo de pago de la póliza.',
  'error.PAYMENT_STATE_UNSUPPORTED':
    "Un pago sólo puede registrarse como '{state}': mnemosine registra pagos que YA ocurrieron. El estado '{status}' pertenece a un programador de pagos que no existe, y un pago que no ha salido del banco no puede tocar el mayor.",
  'error.VALIDATION_ERROR.payment.no_application':
    'Un pago sin aplicar a ningún documento no libera saldo ni acredita IVA: indica a qué se aplica.',
  'error.VALIDATION_ERROR.payment.advance_without_party':
    'Un anticipo sin documento necesita el {side, select, cliente {cliente} other {proveedor}} explícito: sin documento no hay de dónde deducirlo.',
  'error.VALIDATION_ERROR.payment.document_repeated':
    'El documento {document} aparece dos veces en el mismo pago. Súmalas en una sola aplicación: repetirlo restaría su saldo dos veces.',
  'error.VALIDATION_ERROR.payment.customer_discount_is_credit_note':
    'Un descuento concedido a un cliente no es una línea del cobro: es una NOTA DE CRÉDITO, con su documento y su CFDI de egreso. Emítela con `mnemosine credit-note create --type descuento` y aplícala a la factura.',
  'error.VALIDATION_ERROR.payment.applications_exceed_amount':
    'Las aplicaciones suman {total} y el pago es de {amount}: no se puede aplicar más de lo que se pagó.',
  'error.VALIDATION_ERROR.payment.applications_mismatch':
    'Las aplicaciones suman {total} y el pago es de {amount}. Tienen que coincidir: lo que sobra quedaría cargado a la cuenta de control sin bajar de ningún auxiliar. Si el remanente es deliberado, dilo con onAccount (--on-account): quedará como anticipo {side, select, cliente {del cliente} other {a proveedores}}.',
  'error.VALIDATION_ERROR.payment.currency_mismatch':
    '{document} está en {documentCurrency} y el pago en {paymentCurrency}. Un importe en otra moneda se restaría crudo del saldo y se asentaría crudo, sin tipo de cambio.',
  'error.VALIDATION_ERROR.payment.document_rate_missing':
    '{document} está en {currency} pero su exchange_rate es {rate} (el default de captura): se asentó sin convertir. Corrige el documento antes de {settle, select, cobrarlo {cobrarlo} other {pagarlo}} — la diferencia cambiaria se mide contra la tasa a la que el documento nació (NIF B-15).',
  'error.VALIDATION_ERROR.payment.rate_not_positive': 'El tipo de cambio del pago ({rate}) tiene que ser mayor que cero.',
  'error.VALIDATION_ERROR.payment.bank_amount_not_positive':
    'El importe que movió el banco (--bank-amount) tiene que ser mayor que cero; «{amount}» no lo es. No se registró nada.',
  'error.VALIDATION_ERROR.payment.bank_account_inactive':
    'La cuenta bancaria "{account}" está inactiva: no registra movimientos nuevos. Elige una cuenta activa de `bank account list`.',
  'error.VALIDATION_ERROR.payment.advance_other_currency':
    'El anticipo viene en {currency} y esta entidad lleva sus libros en {functional}. No lo registro convertido porque la tasa y su fuente las decide el despacho en la política `fuente_tipo_cambio`, no yo; y no lo registro sin convertir porque asentaría una cifra de otra moneda como si fuera de ésta. Aplica el {side, select, cliente {cobro} other {pago}} a un documento en su moneda, o registra el anticipo en {functional}.',
  'error.VALIDATION_ERROR.payment.vendor_unresolved': 'No se pudo determinar el proveedor del pago.',
  'error.VALIDATION_ERROR.payment.customer_unresolved': 'No se pudo determinar el cliente del cobro.',
  'error.FX_AR_ON_ACCOUNT_NOT_WIRED.receipt':
    'El cobro en {currency} deja {amount} a cuenta del cliente. Un saldo a cuenta en otra moneda todavía no se puede aplicar ni desaplicar convertido, así que no lo registro: aplica el cobro completo a facturas en {currency}.',
  'error.VALIDATION_ERROR.payment.bill_not_payable':
    '{bill} está en "{status}" y sólo se puede pagar un gasto {payable}: su pasivo tiene que estar en el mayor primero.',
  'error.VALIDATION_ERROR.payment.bill_not_applicable': '{bill} está en "{status}" y sólo se puede aplicar a un gasto {payable}.',
  'error.VALIDATION_ERROR.payment.bill_other_vendor':
    '{bill} es del proveedor {vendor} y el pago se atribuye a {counterparty}: el pago quedaría en el auxiliar equivocado.',
  'error.VALIDATION_ERROR.payment.bill_exceeds_due':
    '{bill} debe {due} y se intentan extinguir {settled} ({cash} de efectivo + {discount} de descuento).',
  'error.VALIDATION_ERROR.payment.invoice_not_collectible':
    '{invoice} está en "{status}" y sólo se puede cobrar una factura {collectible}: su ingreso tiene que estar en el mayor primero.',
  'error.VALIDATION_ERROR.payment.invoice_not_applicable':
    '{invoice} está en "{status}" y sólo se puede aplicar a una factura {collectible}.',
  'error.VALIDATION_ERROR.payment.invoice_other_customer':
    '{invoice} es del cliente {customer} y el cobro se atribuye a {counterparty}: quedaría en el auxiliar equivocado.',
  'error.VALIDATION_ERROR.payment.invoices_of_several_customers':
    'El cobro no dice de qué cliente es y sus facturas son de más de uno: {documents}. Un cobro es de un solo cliente, así que su dinero quedaría en el auxiliar equivocado. Registra un cobro por cliente. No se registró nada.',
  'error.VALIDATION_ERROR.payment.bills_of_several_vendors':
    'El pago no dice de qué proveedor es y sus gastos son de más de uno: {documents}. Un pago es de un solo proveedor, así que su dinero quedaría en el auxiliar equivocado. Registra un pago por proveedor. No se registró nada.',
  'error.VALIDATION_ERROR.payment.invoice_exceeds_due': '{invoice} debe {due} y se intentan aplicar {applied}.',
  'error.VALIDATION_ERROR.payment.discount_over_terms':
    '{bill} concede {granted} de descuento por pronto pago ("{terms}") y se están tomando {taken}. La diferencia no es descuento: es pagar de menos. Si es deliberado, dilo con --mode residual --short-pay-reason.',
  'error.VALIDATION_ERROR.payment.not_completed':
    "{side, select, cliente {El cobro} other {El pago}} {payment} está en '{status}': sólo un {side, select, cliente {cobro} other {pago}} 'completed' admite este evento.",
  'error.VALIDATION_ERROR.payment.apply_which_invoices': 'Indica a qué factura(s) se aplica el saldo a cuenta.',
  'error.VALIDATION_ERROR.payment.apply_which_bills': 'Indica a qué gasto(s) se aplica el saldo a cuenta.',
  'error.VALIDATION_ERROR.payment.application_document_repeated':
    'El documento {document} aparece dos veces en la misma aplicación: súmalas en una.',
  'error.VALIDATION_ERROR.payment.on_account_short':
    '{side, select, cliente {El cobro} other {El pago}} {payment} tiene {left} sin aplicar y se intentan aplicar {total}: el saldo a cuenta no alcanza.',
  'error.VALIDATION_ERROR.payment.nothing_to_unapply':
    'El cobro {receipt} no tiene ninguna aplicación viva sobre {invoice}: no hay qué desaplicar.',
  'error.VALIDATION_ERROR.payment.reversal_fee_not_wired':
    'La comisión por devolución todavía no se puede registrar: necesita una cuenta con rol de comisiones bancarias en la capa semántica. Reversa el cobro sin --fee y registra la comisión como asiento manual mientras tanto.',
  'error.VALIDATION_ERROR.payment.short_pay_reason_required':
    'Cerrar un gasto pagando de menos borra un pasivo que sí se debía: di por qué con --short-pay-reason. Sin motivo escrito, el auditor sólo ve un saldo que desapareció.',
  'error.VALIDATION_ERROR.payment.short_pay_forbidden':
    'La política `pago_corto_residual` de este despacho está en "prohibir": ningún gasto se cierra pagando de menos. Pide al proveedor la nota de crédito y aplícala, o cambia la política con `mnemosine pending reopen pago_corto_residual` (si ya estaba definida) y luego `mnemosine pending define pago_corto_residual`.',
  // ---- MNE-001-862 part 2e · an amount of the customer side is stated at the minor unit of its currency; see en.ts ----
  'error.VALIDATION_ERROR.customer_amount_minor_unit':
    '{amount} es más fino que la unidad mínima de {currency} ({decimals} decimales). Un cobro, lo que aplica o retiene, un traspaso de saldo y una nota de crédito se escriben a la unidad mínima y no se redondean para que quepan: corrige el importe.',
  // ---- end of MNE-001-862 part 2e ----
  // ---- MNE-001-862 part 2d · an amount of the vendor side is stated at the minor unit of its currency; see en.ts ----
  'error.VALIDATION_ERROR.vendor_amount_minor_unit':
    '{amount} es más fino que la unidad mínima de {currency} ({decimals} decimales). Un pago a proveedor, lo que aplica y el descuento que toma se escriben a la unidad mínima y no se redondean para que quepan: corrige el importe.',
  // ---- end of MNE-001-862 part 2d ----
  // ---- MNE-001-1020 · a statement movement finer than the minor unit of its account's currency is refused at import; see en.ts ----
  'error.VALIDATION_ERROR.bank_movement_minor_unit':
    '{file}: el movimiento {row}{line, select, none {} other { (renglón {line})}}, del {date}, trae {amount}, más fino que la unidad mínima de {currency} ({decimals} decimales), la moneda de la cuenta «{account}». No se importó nada: los libros registran {currency} a su unidad mínima, así que ese movimiento nunca llegaría a ellos. Corrige el importe en el archivo, o pide de nuevo el estado al banco, e impórtalo otra vez.',
  'error.VALIDATION_ERROR.bank_movement_minor_unit.rest':
    'transactions[{index}] ({reference}) trae {amount}, más fino que la unidad mínima de {currency} ({decimals} decimales), la moneda de la cuenta «{account}». No se importó nada: los libros registran {currency} a su unidad mínima, así que ese movimiento nunca llegaría a ellos. Envía el importe a la unidad mínima.',
  // ---- end of MNE-001-1020 ----
  // ---- MNE-001-725 · I9 by folder, part 2: the refusals of the bank match in src/services/banking; see en.ts ----
  'error.VALIDATION_ERROR.bank_match.write_off_on_zero':
    'El grupo cuadra exacto (residual 0.0000): no hay nada que cancelar, así que --residual write-off sobra. Usa keep o quita la bandera.',
  'error.VALIDATION_ERROR.bank_match.residual_undeclared':
    'El grupo no cuadra y nadie declaró qué hacer con lo que sobra. Banco {bank} = Libros {books} + Ajustes {adjustments} deja una diferencia de {difference}. Declárala con --residual keep (queda viva como partida conciliatoria) o --residual write-off --write-off-account <cuenta> (se cancela contra esa cuenta), o corrige las partidas del grupo.',
  'error.VALIDATION_ERROR.bank_match.write_off_needs_account':
    'Un residual de {difference} que se cancela necesita cuenta: --residual write-off exige --write-off-account. Sin ella el dinero se quedaría sin destino y el descuadre reaparecería en la sesión.',
  'error.VALIDATION_ERROR.bank_match.write_off_account_with_keep':
    '--write-off-account sólo tiene sentido con --residual write-off: un residual que se conserva no se cancela contra ninguna cuenta.',
  'error.VALIDATION_ERROR.bank_match.repeated_id':
    '{side, select, bank {El movimiento de banco} other {La partida de libros}} {id} aparece dos veces en el grupo: su importe contaría doble y el grupo cuadraría afirmando el doble de lo que hay.',
  'error.RESOURCE_ALREADY_EXISTS.bank_match.item_sealed_by_other_group':
    'La partida {id} ya está sellada por el grupo de cotejo {group}. Desaplica ese cotejo antes de volver a cotejarla.',
  'error.VALIDATION_ERROR.bank_match.session_other_account':
    'La sesión {session} concilia otra cuenta bancaria: un cotejo no puede pertenecer a la conciliación de una cuenta distinta de la del movimiento.',
  'error.RESOURCE_ALREADY_EXISTS.bank_match.session_signed_add':
    "La sesión {session} está en '{status}': añadirle cotejos ahora reescribiría una aseveración ya firmada.",
  'error.VALIDATION_ERROR.bank_match.preview_needs_target': 'Previsualizar necesita una cuenta bancaria (--account) o un movimiento concreto.',
  'error.VALIDATION_ERROR.bank_match.apply_needs_transaction': 'Aplicar necesita al menos un movimiento: no hay nada que cotejar.',
  'error.VALIDATION_ERROR.bank_match.apply_one_account':
    'Todos los movimientos de un mismo `apply` tienen que ser de la misma cuenta bancaria: una sola transacción no puede ligarse a dos conciliaciones.',
  'error.VALIDATION_ERROR.bank_match.transaction_other_account_than_group':
    'El movimiento {id} es de otra cuenta bancaria que la del grupo ({account}): un cotejo no puede quedar colgado de una cuenta que no es la suya.',
  'error.VALIDATION_ERROR.bank_match.group_needs_bank': 'Un grupo de cotejo necesita al menos un movimiento de banco.',
  'error.VALIDATION_ERROR.bank_match.group_needs_books': 'Un grupo de cotejo necesita al menos una partida de libros.',
  'error.VALIDATION_ERROR.bank_match.transaction_other_account':
    'El movimiento {id} pertenece a otra cuenta bancaria: un grupo de cotejo no puede cruzar dos cuentas.',
  'error.RESOURCE_ALREADY_EXISTS.bank_match.period_closed':
    "El movimiento {id} cae en un periodo '{status, select, missing {inexistente} other {{status}}}': no se cotejan movimientos de un periodo cerrado con llave.",
  'error.RESOURCE_ALREADY_EXISTS.bank_match.transaction_already_matched':
    'El movimiento {id} ya tiene el cotejo vivo {match}: desaplícalo antes de meterlo en un grupo nuevo, o el mismo dinero quedaría cotejado dos veces.',
  'error.VALIDATION_ERROR.bank_match.item_entry_not_posted':
    "La partida {id} pertenece a un asiento en '{status}': sólo se coteja contra asientos contabilizados.",
  'error.VALIDATION_ERROR.bank_match.payment_not_on_account':
    'El pago {payment} está en {currency}, la cuenta {account} se lleva en {accountCurrency}, y su póliza no movió nada en esa cuenta. Un cotejo compara dinero en la moneda de la cuenta: coteja la línea con el pago de esta cuenta, o con la partida de su póliza.',
  'error.RESOURCE_ALREADY_EXISTS.bank_match.item_already_matched':
    'La partida {id} ya está cotejada: desaplica ese cotejo antes de incluirla en un grupo nuevo.',
  'error.VALIDATION_ERROR.bank_match.opposite_directions':
    'El grupo suma {bank} de banco contra {books} de libros: los dos lados apuntan en direcciones opuestas, así que el grupo cotejaría una entrada de dinero contra una salida.',
  'error.VALIDATION_ERROR.bank_match.orphan_transaction':
    'El movimiento {id} no recibe ninguna partida de libros: los ajustes y el residual lo absorben entero, así que quedaría marcado como cotejado sin nada que lo explique. Sácalo del grupo o dale una partida.',
  'error.VALIDATION_ERROR.bank_match.orphan_item':
    'La partida {id} no recibe ningún movimiento de banco: los ajustes y el residual la absorben entera, así que quedaría sellada sin cotejo que la explique. Sácala del grupo, o mete el movimiento de banco que la cubre.',
  'error.VALIDATION_ERROR.bank_match.unapply_reason_unknown':
    "Motivo de desaplicación desconocido: '{reason}'. Los admitidos son {known}. El motivo es un código y no prosa libre porque las causas tienen que poder contarse, no sólo leerse.",
  'error.RESOURCE_ALREADY_EXISTS.bank_match.already_unapplied':
    'El cotejo {match} ya se desaplicó: deshacer lo ya deshecho no es un acto, y su fila sigue en el expediente con su motivo.',
  'error.RESOURCE_ALREADY_EXISTS.bank_match.session_signed_unapply':
    "La sesión {session} está en '{status}': deshacer un cotejo suyo reescribiría una aseveración ya firmada. Corrígela con una sesión nueva, no borrando ésta.",
  'error.VALIDATION_ERROR.bank_book_item.partial_seal':
    'El sello de conciliación alcanzó {sealed} de {count} partida(s). Las que faltan ya estaban selladas, pertenecen a un asiento no contabilizado, o no son de la misma entidad que el grupo {group}. No se sella nada a medias: revisa la lista con `bank book-item list` y vuelve a armar el grupo.',
  'error.VALIDATION_ERROR.bank_book_item.partial_release':
    'Se liberaron {released} de {count} partida(s). Las que faltan no estaban selladas, o su sello lo puso algo que no es un grupo de cotejo bancario de esta entidad —la certificación de cuentas usa la misma columna— y no se levanta desde aquí.',
  // ---- MNE-001-340 · the OFX/QFX reader; see en.ts ----
  'error.VALIDATION_ERROR.bank_ofx.empty': 'El archivo está vacío: no hay estado de cuenta que leer.',
  'error.VALIDATION_ERROR.bank_ofx.not_ofx':
    'El archivo no es OFX: no tiene elemento <OFX>. Revisa --format, u omítelo y el formato se reconoce por el contenido.',
  'error.VALIDATION_ERROR.bank_ofx.malformed':
    'El archivo OFX está mal formado: la línea {line} cierra <{tag}>, que no está abierto. No se leyó nada.',
  'error.VALIDATION_ERROR.bank_ofx.truncated':
    'El archivo OFX está cortado: termina con <{tag}> todavía abierto. Un pedazo de estado de cuenta entraría con el saldo completo del banco y sólo parte de sus movimientos, así que no se leyó nada: descárgalo otra vez.',
  'error.VALIDATION_ERROR.bank_ofx.credit_card':
    'El archivo es un estado de tarjeta de crédito (<CCSTMTRS>) y esta cuenta es {type}: el estado de una tarjeta es una deuda y sólo entra a una cuenta de tipo credit-card, donde su saldo se lee como lo que se debe. No se importó nada.',
  'error.VALIDATION_ERROR.bank_ofx.no_statement':
    'El archivo es OFX pero no trae estado de cuenta bancaria (<STMTRS>){code, select, none {.} other {: el banco respondió con el estado {code}{message, select, none {} other { ({message})}}.}}',
  // MNE-001-1155 · the bank's correction (CORRECTACTION) of a movement already reconciled; see en.ts
  'error.RESOURCE_ALREADY_EXISTS.bank_ofx.correction_reconciled':
    'La línea {line} del archivo es {action, select, DELETE {la baja} other {el reemplazo}} que hace el banco del FITID {fitid}, ' +
    '{statement, select, none {ya en la cuenta} other {ya en el estado {statement}}}, y ' +
    '{reason, select, history {un cotejo, aunque deshecho, todavía apunta a ese movimiento: borrarlo borraría esa historia} ' +
    'other {ese movimiento está conciliado: una importación no reescribe un movimiento conciliado}}. No se importó nada del archivo. ' +
    '{reason, select, history {Aplica la corrección a mano.} other {Deshaz su cotejo y vuelve a importar el archivo.}}',
  // ---- MNE-001-824 · I9 by folder, part 2b, part 1: the checks of a bank account and bank transaction reclassify; see en.ts ----
  'error.VALIDATION_ERROR.bank_account.needs_entity':
    '{act, select, create {Dar de alta una cuenta bancaria} edit {Editar una cuenta bancaria} other {Fijar el mapeo contable de una cuenta bancaria}} necesita una entidad concreta: un alcance de inquilino no dice en cuál de sus entidades vive la cuenta.',
  'error.VALIDATION_ERROR.bank_account.clabe_length':
    'La CLABE son 18 dígitos (3 de banco, 3 de plaza, 11 de cuenta y 1 verificador); "{value}" tiene {length}.',
  'error.VALIDATION_ERROR.bank_account.clabe_check_digit':
    'La CLABE terminada en {last4} no pasa su dígito verificador: los 17 primeros exigen {expected} y trae {got}. Casi siempre son dos dígitos transpuestos al copiarla.',
  'error.VALIDATION_ERROR.bank_account.clabe_bank_000':
    'La CLABE empieza con 000, que no es clave de ninguna institución del catálogo de Banxico ni del c_Banco del SAT.',
  'error.VALIDATION_ERROR.bank_account.aba_length': 'El routing ABA son 9 dígitos; "{value}" tiene {length}.',
  'error.VALIDATION_ERROR.bank_account.aba_checksum': 'El routing {routing} no pasa su checksum ABA (ponderación 3,7,1 múltiplo de 10).',
  'error.VALIDATION_ERROR.bank_account.aba_zero': 'El routing 000000000 cumple el checksum por aritmética y no corresponde a ninguna institución.',
  'error.VALIDATION_ERROR.bank_account.type_unknown': '"{value}" no es un tipo de cuenta. Los cinco son: {known}.',
  'error.VALIDATION_ERROR.bank_account.currency_invalid': '"{value}" no es un código ISO de moneda de tres letras.',
  'error.VALIDATION_ERROR.bank_account.sat_bank_code_invalid': 'La clave de banco del SAT (c_Banco) son 3 dígitos; llegó "{value}".',
  'error.VALIDATION_ERROR.bank_account.field_empty':
    '{field, select, account_name {El nombre de la cuenta} other {El nombre del banco}} no puede ir vacío.',
  'error.VALIDATION_ERROR.bank_account.swift_invalid':
    '"{value}" no tiene forma de código SWIFT/BIC (8 u 11 caracteres: 4 de banco, 2 de país, 2 de plaza y 3 opcionales de sucursal).',
  'error.VALIDATION_ERROR.bank_account.iban_invalid':
    '"{value}" no tiene forma de IBAN (2 letras de país, 2 dígitos de control y hasta 30 alfanuméricos).',
  'error.VALIDATION_ERROR.bank_account.routings_differ':
    'El routing ACH y el de transferencia son distintos y la tabla sólo tiene una columna para los dos (`routing_number_encrypted`, migración 003): guardar uno perdería el otro sin avisar. Da de alta la cuenta con uno y abre la falta de columna como trabajo de F05b.',
  'error.VALIDATION_ERROR.bank_account.sat_bank_code_not_clabe':
    'La clave de banco declarada ({declared}) no es la que trae la CLABE ({clabe}). Son el mismo catálogo: una de las dos está mal.',
  'error.VALIDATION_ERROR.bank_transaction.type_unknown': '"{value}" no es un tipo de movimiento bancario. Los cinco son: {known}.',
  'error.VALIDATION_ERROR.bank_transaction.reclassify_sign':
    'El movimiento {id} es de {amount} y "{type}" exige un importe {sign, select, out {que SALGA de la cuenta (negativo)} other {que ENTRE a la cuenta (positivo)}}. Una devolución de comisión o una retención no cambian de signo por reclasificarlas.',
  'error.RESOURCE_ALREADY_EXISTS.bank_transaction.reclassify_matched':
    'El movimiento {id} está cotejado: algo en libros ya lo explica. Deshaz el cotejo con `bank match unapply` antes de cambiar qué es.',
  'error.RESOURCE_ALREADY_EXISTS.bank_transaction.reclassify_posted':
    'El movimiento {id} ya lo contabilizó la póliza {entry}. Revierte esa póliza antes de reclasificarlo.',
  'error.RESOURCE_ALREADY_EXISTS.bank_transaction.reclassify_race': 'El movimiento {id} cambió mientras se reclasificaba; vuelve a intentarlo.',
  // ---- end of MNE-001-824 ----
  // ---- MNE-001-825 · I9 by folder, part 2c, part 1: the reconciliation adjustments and the arithmetic; see en.ts ----
  'error.VALIDATION_ERROR.bank_adjustment.type_unknown': 'Tipo de ajuste desconocido "{value}". Los admitidos son: {known}.',
  'error.VALIDATION_ERROR.bank_adjustment.amount_unreadable': 'Importe ilegible para el ajuste: "{value}".',
  'error.VALIDATION_ERROR.bank_adjustment.amount_not_finite': 'Importe no finito para el ajuste: "{value}".',
  'error.VALIDATION_ERROR.bank_adjustment.amount_zero':
    'El importe de un ajuste de conciliación no puede ser cero: un asiento de cero no corrige ninguna diferencia y el motor no lo admitiría.',
  'error.VALIDATION_ERROR.bank_adjustment.sign_contradicts_type':
    'El ajuste "{type}" {direction, select, in {mete} other {saca}} dinero de la cuenta, así que su importe tiene que ser {direction, select, in {positivo} other {negativo}}; llegó {amount}. El signo NO se voltea aquí: si de verdad el movimiento va al revés, no es un "{type}" —probablemente sea "error"—.',
  'error.VALIDATION_ERROR.bank_adjustment.not_postable':
    'El ajuste "{type}" trae {amount}, que no cabe en un asiento de dos decimales: postearía {rounded} y la fila de la conciliación seguiría diciendo {amount}. No se redondea por su cuenta —las dos cifras acabarían contradiciéndose—: captura el importe con el que se va a contabilizar.',
  'error.VALIDATION_ERROR.bank_adjustment.role_missing.comision':
    'El ajuste "{type}" no tiene rol contable que resolver: falta sembrar "{role}". el rol `comision_bancaria` (6310) ya existe y `treasury-posting` lo consume, pero esta ruta de ajuste todavía no lo resuelve sola: hasta que ROL_DE_AJUSTE lo mapee, la cuenta se indica a mano. El vecino que hay que NO usar es `gasto` (6100), donde la comisión se mezcla con todo lo demás y deja de poder contarse. Indica la cuenta con la que quieres proponerlo.',
  'error.VALIDATION_ERROR.bank_adjustment.role_missing.interes':
    'El ajuste "{type}" no tiene rol contable que resolver: falta sembrar "{role}". el rol `producto_financiero` (4310) ya existe y `treasury-posting` lo consume, pero esta ruta de ajuste todavía no lo resuelve sola: hasta que ROL_DE_AJUSTE lo mapee, la cuenta se indica a mano. El vecino que hay que NO usar es `otros_ingresos` (4200), reservado a propósito al remanente de un pago corto. Indica la cuenta con la que quieres proponerlo.',
  'error.VALIDATION_ERROR.bank_adjustment.account_not_deducible':
    'El ajuste "{type}" no tiene una cuenta que se pueda deducir —depende de qué se registró mal—. Indica la cuenta.',
  'error.VALIDATION_ERROR.bank_adjustment.role_unmapped':
    'El ajuste "{type}" se apoya en el rol contable "{role}", que esta entidad no tiene mapeado. Apúntalo con `mnemosine account role set {role} <cuenta>` o indica la cuenta aquí.',
  'error.RESOURCE_ALREADY_EXISTS.bank_adjustment.session_not_open':
    'La sesión {session} está en estado "{status}": no admite ajustes nuevos. Sus cifras son el resumen congelado al cerrar, y un ajuste posterior las contradiría.',
  'error.VALIDATION_ERROR.bank_adjustment.bank_gl_foreign':
    'La cuenta bancaria "{account}" apunta a una cuenta de mayor que no pertenece a esta entidad. No se propone ningún asiento contra ella.',
  'error.VALIDATION_ERROR.bank_adjustment.counterparty_is_bank':
    'La contrapartida del ajuste no puede ser la propia cuenta de banco ({account}): el asiento se cargaría y se abonaría a sí mismo y no movería ningún saldo.',
  'error.VALIDATION_ERROR.bank_adjustment.context_other_entity':
    'El contexto recibido es de la entidad {context} y el ajuste es de {entity}. No se cruza: el borrador acabaría en los libros de otro.',
  'error.RESOURCE_ALREADY_EXISTS.bank_adjustment.row_not_recorded':
    'El borrador {draft} se creó pero el ajuste no pudo registrarse en la sesión {session}: {reason}. Recházalo en `mnemosine review` (opción [r]eject) para que no quede pendiente sin dueño.',
  'error.VALIDATION_ERROR.bank_reconciliation_math.amount_unreadable':
    'Importe ilegible en {item, select, none {} other {partida {item}.}}{field}: "{value}".',
  'error.VALIDATION_ERROR.bank_reconciliation_math.amount_not_finite':
    'Importe no finito en {item, select, none {} other {partida {item}.}}{field}: "{value}".',
  'error.VALIDATION_ERROR.bank_reconciliation_math.item_type_unknown':
    'Tipo de partida conciliatoria desconocido en partida {item}: "{value}". Los admitidos son: {known}.',
  // ---- end of MNE-001-825 ----
  // ---- MNE-001-856 · I9 by folder, part 2b, part 2: the GL mapping gate, the conflicts, edit, set and the warnings of a bank account; see en.ts ----
  'error.VALIDATION_ERROR.bank_account.gl_inactive':
    'La cuenta de mayor {code} está inactiva: una cuenta bancaria mapeada a ella no podría contabilizar nada.',
  'error.VALIDATION_ERROR.bank_account.gl_not_postable':
    '{code} {reason, select, header {es una cuenta de agrupación} other {no admite pólizas}}: el mapeo bancario tiene que apuntar a una cuenta de movimiento.',
  'error.VALIDATION_ERROR.bank_account.gl_wrong_class':
    'Una cuenta de tipo {type} es {expected, select, liability {un PASIVO} other {un ACTIVO}} y {code} está clasificada como {glType}. Con el tipo cruzado, el saldo se presenta con el signo invertido.',
  'error.VALIDATION_ERROR.bank_account.gl_currency':
    'La cuenta bancaria está en {currency} y la cuenta de mayor {code} en {glCurrency}. Un saldo de libros que suma dos monedas no se puede conciliar contra ningún extracto: usa una cuenta de mayor en {currency}, o da de alta la cuenta bancaria en {glCurrency}.',
  'error.RESOURCE_ALREADY_EXISTS.bank_account.ambiguous_ref':
    '"{ref}" nombra a {count} cuentas bancarias dentro de este alcance. Acota a una entidad o usa el identificador.',
  'error.RESOURCE_ALREADY_EXISTS.bank_account.name_taken':
    'Esta entidad ya tiene una cuenta bancaria llamada "{name}" ({id}). El nombre es con lo que se la nombra en la terminal: repetirlo deja a las dos sin manija.',
  'error.RESOURCE_ALREADY_EXISTS.bank_account.gl_taken':
    'La cuenta de mayor {code} ya está tomada por la cuenta bancaria "{name}" ({id}). El mapeo es 1:1: dos cuentas bancarias sobre el mismo mayor comparten saldo de libros y cada conciliación ve los movimientos de la otra.',
  'error.RESOURCE_ALREADY_EXISTS.bank_account.gl_taken_unseen':
    'La cuenta de mayor {code} ya está tomada por una cuenta bancaria que este alcance no alcanza a ver. El mapeo es 1:1.',
  'error.VALIDATION_ERROR.bank_account.gl_outside_entity':
    'La cuenta apunta a un mayor fuera de esta entidad: arregla el mapeo con `bank account set` antes de mover tipo o moneda.',
  'error.VALIDATION_ERROR.bank_account.sensitive_needs_reason':
    'Cambiar {fields} exige un motivo: es el dato con el que sale el dinero, y un cambio sin motivo en la bitácora es indistinguible de un desvío.',
  'error.VALIDATION_ERROR.bank_account.clabe_other_bank':
    'La CLABE nueva es del banco {bank} y la cuenta queda con la clave SAT {code}. Cambiar de banco es dar de alta otra cuenta, no editar ésta.',
  'error.VALIDATION_ERROR.bank_account.nothing_to_change':
    'No se pidió ningún cambio. Campos editables: nombre, banco, sucursal, SWIFT, IBAN, clave SAT, tipo, moneda, CLABE, número de cuenta, routing y la marca de banco extranjero.',
  'error.RESOURCE_ALREADY_EXISTS.bank_account.remap_has_history':
    '{code} ya tiene {lines} {lines, plural, one {línea contabilizada} other {líneas contabilizadas}} (saldo {balance}). Remapear dejaría ese saldo huérfano: sin cuenta bancaria que lo concilie y fuera del alcance de la nueva. Si de verdad es lo que quieres, repite con --force y un motivo.',
  'error.VALIDATION_ERROR.bank_account.forced_remap_needs_reason':
    'Forzar el remapeo de una cuenta con historia contabilizada exige un motivo.',
  'bank.account.warning.gl_outside_entity':
    'La cuenta de mayor mapeada no pertenece a esta entidad: el saldo de libros se lee como cero y la conciliación no tiene contra qué correr. Corrígelo con `bank account set`.',
  'bank.account.warning.gl_currency':
    'La cuenta está en {currency} y su cuenta de mayor {code} en {glCurrency}: el saldo de libros mezcla dos monedas.',
  'bank.account.warning.gl_class': 'Una cuenta de tipo {type} debería mapear a una cuenta de mayor {expected} y {code} es {glType}.',
  'bank.account.warning.single_signature':
    'Cambio de identificador aplicado con UNA sola firma. El catálogo exige una segunda aprobación de otro usuario y no existe todavía la tabla que la sostenga; queda el motivo y el actor en la bitácora.',
  'bank.account.warning.already_mapped': 'La cuenta ya estaba mapeada a {code}: no había nada que escribir.',
  'bank.account.warning.remapped_over_history':
    'Se remapeó sobre {lines} {lines, plural, one {línea contabilizada} other {líneas contabilizadas}} de {code} (saldo {balance}): ese saldo queda sin cuenta bancaria que lo concilie.',
  // ---- end of MNE-001-856 ----

  // ---- MNE-001-857 · I9 by folder, part 2c, part 2: the reconciling items; see en.ts ----
  'error.VALIDATION_ERROR.bank_reconciling_item.classify_amount_unreadable': 'Importe ilegible al clasificar la partida: "{value}".',
  'error.VALIDATION_ERROR.bank_reconciling_item.classify_amount_not_finite': 'Importe no finito al clasificar la partida: "{value}".',
  'error.VALIDATION_ERROR.bank_reconciling_item.type_unknown': 'Tipo de partida conciliatoria desconocido "{value}". Los admitidos son: {known}.',
  'error.RESOURCE_ALREADY_EXISTS.bank_reconciling_item.classify_session_not_open':
    'La sesión {session} está en estado "{status}"{closedAt, select, none {} other { y cerrada el {closedAt}}}: no admite partidas nuevas. Sus cifras son el resumen congelado al cerrar; para volver a clasificar hay que reabrirla.',
  'error.RESOURCE_ALREADY_EXISTS.bank_reconciling_item.session_not_open':
    'La sesión {session} está en estado "{status}"{closedAt, select, none {} other { y cerrada el {closedAt}}}: sus partidas ya no se tocan. Sus cifras son el resumen congelado al cerrar, y mover una partida después las contradiría sin que nadie haya reabierto nada.',
  'error.RESOURCE_ALREADY_EXISTS.bank_reconciling_item.already_resolved':
    'La partida {item} ya está resuelta: dejó de explicar una diferencia y reclasificarla cambiaría una historia cerrada.',
  'error.VALIDATION_ERROR.bank_reconciling_item.side_change_needs_amount':
    'Pasar la partida {item} de "{type}" (lado {side}) a "{newType}" (lado {newSide}) cambia a cuál de los dos saldos corrige, y su aportación de {amount} dejaría de significar lo mismo. Indica el importe nuevo, FIRMADO por su aportación al lado de {newSide}.',
  'error.VALIDATION_ERROR.bank_reconciling_item.reclassify_amount_unreadable': 'Importe ilegible al reclasificar: "{value}".',
  'error.VALIDATION_ERROR.bank_reconciling_item.reclassify_amount_zero':
    'El importe de una partida no puede ser cero ni ilegible; llegó "{value}". Una partida que aporta cero no explica ninguna diferencia: resuélvela en vez de dejarla en cero.',
  'error.RESOURCE_ALREADY_EXISTS.bank_reconciling_item.reclassify_race':
    'No se reclasificó la partida {item}: o su sesión ya no está en curso, o la partida se resolvió mientras tanto. Nada se cambió.',
  'error.VALIDATION_ERROR.bank_reconciling_item.expected_date_format': '`fechaEsperada` tiene que venir como YYYY-MM-DD; llegó "{value}".',
  'error.VALIDATION_ERROR.bank_reconciling_item.overdue_by_hand':
    '"vencido" no se marca a mano: lo decide la fecha esperada contra el día de hoy. Si la partida ya venció, ajusta su `fechaEsperada`; si sólo se persiguió, márcala "avisado".',
  'error.VALIDATION_ERROR.bank_reconciling_item.escalation_unknown': 'Escalamiento desconocido "{value}". Admitidos aquí: {known}.',
  'error.VALIDATION_ERROR.bank_reconciling_item.nothing_to_assign':
    'No se indicó nada que asignar: responsable, fechaEsperada, escalamiento o notas.',
  // ---- end of MNE-001-857 ----
  // ---- MNE-001-858 · I9 by folder, part 2c, part 3: the findings of the reconciliation arithmetic; see en.ts ----
  'bank.reconciliation.finding.balance_not_observed':
    'No hay variación que reportar porque falta {missing, select, bank {el del banco (no hay extracto atado a la sesión)} books {el de libros (no se consultó el mayor)} other {el del banco (no hay extracto atado a la sesión) y el de libros (no se consultó el mayor)}}. Un cero aquí significaría "nadie restó nada", que es lo contrario de un cuadre.',
  'bank.reconciliation.finding.variance_out_of_tolerance':
    'El saldo de banco ajustado ({bank}) y el de libros ajustado ({books}) difieren en {variance}{tolerance, select, none {.} other {, por encima de la tolerancia {tolerance}.}}',
  'bank.reconciliation.finding.item_unclassified':
    '{count} partida(s) conciliatoria(s) sin tipo. Mientras no se diga qué son, no se suman a ningún lado y la variación de arriba está incompleta.',
  'bank.reconciliation.finding.item_undated':
    '{count} partida(s) abierta(s) sin fecha esperada. Una partida sin fecha no se persigue: envejece hasta que alguien la note.',
  'bank.reconciliation.finding.bank_line_unexplained':
    '{count} movimiento(s) del extracto sin cotejo y sin partida que los explique. Qué hacer con ellos lo decide la política `linea_banco_sin_partida_al_cierre`.',
  // ---- end of MNE-001-858 ----
  // ---- MNE-001-727 · I9 by folder, part 4: the refusals of src/services/fiscal; see en.ts ----
  'error.POLICY_VALUE_UNKNOWN.fiscal_reader':
    'La política {policy} vale "{value}" y este lector sólo entiende {known}. Corrígela en mnemosine pending.',
  'error.VALIDATION_ERROR.iva_workpaper.prior_balance_amount':
    'El saldo a favor de periodos anteriores vale "{value}": debe ser un importe de cero o más.',
  'error.VALIDATION_ERROR.iva_workpaper.month': 'El mes {month} no existe: el IVA definitivo es mensual.',
  'error.VALIDATION_ERROR.iva_workpaper.entity_without_mexican_iva':
    'La entidad no causa IVA mexicano: no hay IVA definitivo que calcular.',
  'error.VALIDATION_ERROR.isr_workpaper.amount': '{field} vale "{value}": debe ser un importe de cero o más.',
  'error.VALIDATION_ERROR.isr_workpaper.month': 'El mes {month} no existe: el pago provisional es mensual.',
  'error.VALIDATION_ERROR.isr_workpaper.entity_without_mexican_books':
    'La entidad no lleva libros mexicanos: no hay ISR provisional que calcular.',
  'error.VALIDATION_ERROR.income_tax_input.payment_month': '{year}-{month} no es un mes de pago provisional.',
  'error.VALIDATION_ERROR.income_tax_input.kind': '"{kind}" no es un dato del ISR provisional: {known}.',
  'error.VALIDATION_ERROR.income_tax_input.year_not_integer': 'El ejercicio de la declaración fuente es un año entero.',
  'error.VALIDATION_ERROR.income_tax_input.value_format':
    '"{value}" no es una cifra no negativa con hasta cuatro decimales.',
  'error.VALIDATION_ERROR.income_tax_input.source_missing':
    'Falta la fuente: la declaración anual de la que se tomó la cifra.',
  'error.VALIDATION_ERROR.income_tax_input.filed_inside_year':
    'La declaración de {year} se presenta después de que termina el ejercicio: "{filedOn}" no puede ser su fecha.',
  'error.VALIDATION_ERROR.income_tax_input.update_month_required':
    'Las pérdidas pendientes dicen hasta qué mes del INPC están actualizadas (AAAA-MM, LISR art. 57).',
  'error.VALIDATION_ERROR.income_tax_input.update_month_only_for_losses':
    'Sólo las pérdidas pendientes llevan mes de actualización.',
  // ---- MNE-001-728 · I9 by folder, part 5: the refusals of src/services/xml-ingestion; see en.ts ----
  'error.PROVEEDOR_NUEVO_SIN_AUTORIZAR':
    'El CFDI lo emite "{name}" (RFC {rfc}), que no existe en el catálogo de proveedores de esta entidad. Contabilizarlo aquí daría de alta la contraparte con el nombre y el RFC que trae el XML —dato maestro escrito por un tercero, sin que ninguna persona lo apruebe— y acto seguido reconocería el pasivo en el mayor. Dos salidas: da de alta al proveedor tú, con `mnemosine vendor create --tax-id {rfc}`, y vuelve a ejecutar (el pre-registro lo encontrará por RFC); o repite la orden con --allow-new-vendor si aceptas crearlo tal como viene en el comprobante.',
  'error.AP_ACCOUNT_MISSING':
    'La entidad no tiene cuenta para el rol "cxp" (proveedores). Siembra la contabilidad con: mnemosine init --section identity',
  'error.MISSING_ROLE_ACCOUNT.seed_identity':
    'La entidad no tiene cuenta para el rol "{role}". Siembra la contabilidad con: mnemosine init --section identity',
  'error.REP_SIN_XML': 'No se conserva el XML del comprobante de pago.',
  'error.ENTITY_NOT_FOUND.pre_registration': 'La entidad del pre-registro no existe.',
  'error.REP_SIN_PAGOS': 'El comprobante es de tipo P pero no trae complemento de pagos: no hay nada que ligar.',
  'error.CFDI_REQUIERE_DECISION.not_a_party':
    'El comprobante es de {issuer} para {receiver} y la entidad es {entity}: no es parte de la operación. Revisa si se subió a la entidad equivocada.',
  'error.CFDI_REQUIERE_DECISION.missing_accounts':
    'La entidad no tiene cuenta para: {missing}. Siembra la contabilidad con: mnemosine init --section identity',
  'error.CFDI_REQUIERE_DECISION.unbalanced': 'El asiento propuesto no cuadra: cargos {debits} vs abonos {credits}.',
  'error.VALIDATION_ERROR.cfdi.direction': '--direction ilegible "{direction}": emitido, recibido o ajeno.',
  'error.RESOURCE_NOT_FOUND.classification_trail':
    'Clasificación with id {uuid} (el rastro existe para lo ingerido desde F02; lo anterior se clasificó y se tiró) not found',
  // ---- MNE-001-948 · why a payment receipt creates no payment; see en.ts ----
  'error.CFDI_REQUIERE_DECISION.rep_form_moves_no_bank':
    'Este nodo de pago {stated, select, yes {trae FormaDePagoP {form}} other {no trae FormaDePagoP}}. Sólo las formas 02, 03, 04 y 28 crean un pago contra el banco, y la 01 contra la caja: con cualquier otra no se movió dinero del banco, y un pago abonaría o cargaría el banco y liberaría un IVA que ningún pago efectivo ampara (LIVA arts. 1-B y 5 fr. III). No se creó pago ni póliza; el comprobante espera a una persona.',
  'error.CFDI_REQUIERE_DECISION.rep_cash_box':
    'Este nodo de pago se pagó en efectivo (FormaDePagoP 01) y la entidad {count, plural, =0 {no tiene ninguna cuenta de caja (petty-cash) activa} other {tiene # cuentas de caja (petty-cash) activas}}: un pago en efectivo sólo se crea cuando hay exactamente una, para que mueva la caja y no el banco. No se creó pago ni póliza. {count, plural, =0 {Da de alta la caja con `mnemosine bank account create --type petty-cash`} other {Regístralo a mano en su caja, con la fecha del pago, con `mnemosine {command} <caja>`}} y corre `mnemosine rep reconcile`.',
  'error.CFDI_REQUIERE_DECISION.rep_own_account':
    'La entidad tiene {count} cuentas bancarias activas y este nodo de pago {named, select, yes {nombra en {field} la cuenta ••••{last4}, que no identifica a una sola de ellas} other {no nombra ninguna en {field}}}: crear el pago movería la cuenta de banco por omisión, sea cual sea la que el dinero dejó o recibió. No se creó pago ni póliza. Regístralo a mano en su cuenta, con la fecha del pago, con `mnemosine {command} <cuenta>`, y corre `mnemosine rep reconcile`, que lo liga.',
  // ---- end of MNE-001-948 ----

  // ---- MNE-001-326 · a figure of the law with no row in force on the date of the fact (issue #123) ----
  'error.LEGAL_PARAMETER_NOT_IN_FORCE':
    'El parámetro legal {key} de {jurisdiction} no tiene cifra vigente al {date}, la fecha del hecho: {gap, select, never_loaded {nunca se cargó ninguna fila} not_yet_in_force {la fila cargada empieza después} repealed {está derogado y sin sustituto} other {su fila no guarda una cifra}}. No se supone ninguna cifra. Carga la ley con `{command}`; una fila cargada a mano se corrige con su fuente oficial. No se escribió nada.',
  // ---- end of MNE-001-326 ----

  // ---- MNE-001-328 · legal-parameter import: a row of the file, its source, and an overlap with the law loaded (issue #123) ----
  'error.VALIDATION_ERROR.legal_parameter.file_not_list': 'El archivo no es una lista: escribe un arreglo JSON de filas, cada una con jurisdiction, key, effective_from, value y unit. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.file_empty': 'El archivo no tiene filas: no hay nada que importar. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.row_not_object': 'La fila {row} del archivo no es un objeto con jurisdiction, key, effective_from, value y unit. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.unknown_field': 'La fila {row} del archivo trae el campo «{field}», que una fila de la ley no lleva: usa jurisdiction, key, effective_from, value, unit y source_note (la fuente es --source, una para todo el archivo). No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.jurisdiction': 'Fila {row}: la jurisdicción «{value}» no es MX ni US. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.key': 'Fila {row}: la clave «{value}» no es válida: usa palabras en minúsculas unidas por puntos, de 80 caracteres como máximo (por ejemplo vat.withholding.freight_rate). No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.effective_from': 'Fila {row}: effective_from «{value}» no es un día real: usa AAAA-MM-DD, el día en que la ley empieza a regir. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.value': 'Fila {row}: el valor {value} no es una cifra: escríbelo como texto de dígitos con punto opcional (por ejemplo "0.1600"), o null si la ley se derogó. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.unit': 'Fila {row}: la unidad «{value}» no es válida: una palabra de hasta 24 letras, dígitos o guiones bajos (rate, MXN, USD, UMA, days). No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.source_note': 'Fila {row}: source_note debe ser texto: el artículo y el decreto de donde sale la cifra. No se escribió nada.',
  'error.VALIDATION_ERROR.legal_parameter.source': '--source «{value}» no es una URL: da la dirección http(s) del texto oficial de donde salen las cifras (DOF, SAT, IRS, SSA…). No se escribió nada.',
  'error.LEGAL_PARAMETER_OVERLAP':
    'La fila {row} se traslapa con la ley: {jurisdiction} {key} desde {date} {overlap, select, same_date {ya tiene la cifra {loaded} en esa fecha, y el archivo trae otra} inside {cae dentro de la vigencia que corre desde {from} y que cerró la fila del {until}} other {repite la fecha de la fila {first} del mismo archivo}}. Una cifra de la ley se corrige desde su fuente, no se sobrescribe. No se escribió nada.',
  // ---- end of MNE-001-328 ----
  // ---- MNE-001-729 · I9 by folder, part 6: the messages of src/api/rest; see en.ts ----
  'error.FORBIDDEN.entity_header_repeated': 'x-entity-id viene repetida: la petición actúa sobre una sola entidad',
  'error.VALIDATION_ERROR.entity.several_named':
    'La petición nombra {count} entidades distintas ({named}). Cada ruta usa la fuente que le corresponde y la bitácora registra la de la cabecera, así que con dos no se puede saber sobre cuál se trabajó. Manda una sola.',
  'error.VALIDATION_ERROR.entity.named_source':
    '{source, select, header {la cabecera x-entity-id} route {la ruta (:entity_id)} body {el cuerpo} other {la cadena de consulta (?entity_id=)}}: {value}',
  'error.VALIDATION_ERROR.idempotency_key.repeated':
    'La petición trae {count} cabeceras {header}. Manda exactamente una: con dos, cuál manda decidiría en silencio si este acto se repite o no.',
  'error.VALIDATION_ERROR.idempotency_key.empty':
    'La cabecera {header} viene vacía. Quítala, o manda una llave: una llave vacía no deduplica nada y hace creer que sí.',
  'error.VALIDATION_ERROR.idempotency_key.too_long': 'La llave de idempotencia mide {length} caracteres y el máximo es {max}.',
  'error.VALIDATION_ERROR.idempotency_key.malformed':
    'La llave de idempotencia "{value}" trae caracteres que no se admiten. Usa letras, dígitos y _ . : @ + / = - (un UUID sirve). La coma y el espacio quedan fuera a propósito: es como llegan DOS cabeceras unidas por el servidor, y una llave así no es la que mandó nadie — el reintento no casaría y el acto se repetiría en silencio.',
  'error.VALIDATION_ERROR.idempotency_key.no_tenant':
    'No se puede honrar {header}: la petición no identifica un inquilino, y las llaves consumadas se guardan por inquilino.',
  'error.UNAUTHORIZED.no_tenant': 'El token no identifica un inquilino: la petición no puede acotarse y se rechaza.',
  'error.VALIDATION_ERROR.xml.batch_cap': 'xml_contents debe ser un arreglo de a lo más {max} documentos.',
  'error.FORBIDDEN.detail.issued_payment_receipt': 'Un comprobante de pago emitido registra cobros de clientes.',
  'api.invoices.send_note': 'La factura queda registrada como enviada; el sistema no transmite correo. El envío es del usuario.',
  'error.NOT_IMPLEMENTED.cfdi_cancellation':
    'mnemosine todavía no cancela CFDI ante el SAT. Cancela en el portal de tu PAC o en el del SAT, y después reversa el asiento con `mnemosine entry reverse <numero> --reason "CFDI cancelado, acuse <folio>"`. Cuando exista, la cancelación irá por pac-router con acuse archivado y reversa encadenada.',
  'api.blockchain.simulated_attestations':
    '{simulated} de {total} atestaciones de esta página son SIMULADAS: su txHash, su número de bloque y su enlace al explorador están fabricados y no corresponden a ninguna transacción. No sirven como prueba ante un tercero.',
  'api.blockchain.simulated_anchors':
    '{simulated} de {total} anclajes de esta página son SIMULADOS: su txid se fabricó localmente y no existe en Bitcoin. No los publiques como prueba ante un tercero ni compartas un enlace a un explorador con ellos.',
  'error.ATTESTATION_SIMULATED':
    '{what, select, entry_attestation {La atestación de ese asiento} period_commitment {El compromiso de ese periodo} bitcoin_anchor {Ese anclaje de Bitcoin} other {La prueba de anclaje de ese asiento}} existe, pero su anclaje es SIMULADO: ningún hash se escribió en ninguna cadena, así que no hay nada que un tercero pueda comprobar. Este endpoint se niega a presentarlo como prueba. Volverá a responder cuando exista un adaptador de cadena real.',
  'api.public_verification.bitcoin_simulated_step': '6. El anclaje de Bitcoin es SIMULADO: no hay OP_RETURN en la cadena que comprobar',
  // ---- MNE-001-730 ·I9 by folder, part 7: the refusals of src/services/payroll; see en.ts ----
  'error.VALIDATION_ERROR.payroll.policy.provision_cuotas_patronales':
    'La política provision_cuotas_patronales vale "{value}" y este motor sólo entiende {known}. No se elige uno por ti: de esa respuesta depende si las cuotas patronales se apuntan con cada corrida o una vez al mes, y aplicar la omisión como si fuera tu criterio deja el pasivo del mes repartido entre dos formas de contarlo. Corrígela con `mnemosine pending define provision_cuotas_patronales <{choices}>`.',
  'error.VALIDATION_ERROR.payroll.policy.isn_momento_de_causacion':
    'La política isn_momento_de_causacion vale "{value}" y este motor sólo entiende {known}. No se elige uno por ti: de esa respuesta depende a qué MES pertenece el ISN de una nómina que cruza el fin de mes, y con él su fecha límite: un pasivo apuntado un mes antes de lo decidido no se distingue de uno correcto hasta que llega el requerimiento. Corrígela con `mnemosine pending define isn_momento_de_causacion <{choices}>`.',
  'error.VALIDATION_ERROR.payroll.policy.isn_estado_que_causa':
    'La política isn_estado_que_causa vale "{value}" y este motor sólo entiende {known}. No se elige uno por ti: de esa respuesta depende a qué estado se le declara el ISN, y aplicar la omisión como si fuera tu criterio es cómo se le acaba debiendo a un estado durante años. Corrígela con `mnemosine pending define isn_estado_que_causa <{choices}>`.',
  'error.VALIDATION_ERROR.payroll.policy.us_federal_deposit_schedule':
    'La política us_federal_deposit_schedule vale "{value}" y este motor sólo entiende {known}. No se elige uno por ti: de esa respuesta depende si los impuestos de la forma 941 de un día de pago vencen en la semana o el 15 del mes siguiente, y un depósito fechado por el calendario equivocado llega tarde. Corrígela con `mnemosine pending define us_federal_deposit_schedule <{choices}>`.',
  'error.VALIDATION_ERROR.payroll.policy.us_supplemental_wage_method':
    'La política us_supplemental_wage_method vale "{value}" y este motor sólo entiende {known}. No se elige uno por ti: de esa respuesta depende cuánto impuesto federal retiene un bono o una comisión, y una cifra por el método equivocado es una que ven el trabajador y el IRS. Corrígela con `mnemosine pending define us_supplemental_wage_method <{choices}>`.',
  'error.VALIDATION_ERROR.payroll.date_unreadable':
    'Se esperaba una fecha \'YYYY-MM-DD\' y llegó "{date}": una fecha ilegible aquí produciría una fecha límite plausible y falsa.',
  'error.VALIDATION_ERROR.payroll.pay_run_not_found': 'No existe la corrida de nómina {payRunId} en este inquilino.',
  'error.VALIDATION_ERROR.payroll.pay_run_not_closed':
    'La corrida {payRunId} está en estado "{status}": el pasivo patronal se apunta cuando la corrida se cierra (approved o paid), no antes. Apuntarlo sobre números que todavía pueden cambiar deja un pasivo que no corresponde a ningún recibo.',
  'error.POLICY_VALUE_UNKNOWN.payroll_reader':
    'La política {policy} vale "{value}" y este lector sólo entiende {known}. Corrígela en mnemosine pending.',
  'error.VALIDATION_ERROR.payroll.termination_reason':
    'termination_reason inválido o ausente: se esperaba {known}. Decide si hay prima de antigüedad, que en un trabajador antiguo es la prestación más grande del finiquito, así que no tiene valor por omisión.',
  // ---- MNE-001-815 · I9 by folder, part 7b: the findings and notes of src/services/payroll; see en.ts ----
  'payroll.finding.isn_sin_estado_en_el_trabajador':
    '{count} recibo(s) del periodo {start} a {end} suman {base} sin estado que los cause: el ISN de esa base no se puede calcular ni declarar. Captura el estado de trabajo del trabajador, o cambia la política isn_estado_que_causa a domicilio_fiscal si tu criterio es declararlo todo en el domicilio de la entidad.',
  'payroll.finding.isn_sin_tasa_capturada.none':
    'No hay tasa de ISN capturada para {state} en el periodo {start} a {end} (causación {causation}). La base de {base} de {count} recibo(s) queda SIN calcular: no se declara cero, se declara que falta el dato. Captura la tasa con su fundamento en mx_isn_tasas_estatales.',
  'payroll.finding.isn_sin_tasa_capturada.not_in_force':
    '{state} tiene {count} vigencia(s) capturada(s) que tocan el periodo {start} a {end} o su causación, pero ninguna cubre la fecha de causación {causation}: la base de {base} queda sin calcular. Revisa vigencia_desde/vigencia_hasta.',
  'payroll.finding.isn_regimen_no_soportado':
    'La tasa de ISN de {state} vigente desde {since} está capturada como régimen «{regime}»{exempt, select, none {} other { (exime {exempt} al mes)}}, y este motor sólo sabe calcular tasa plana. La base de {base} del periodo {start} a {end} NO se calcula: aplicarle la tasa como si fuera plana daría un importe de la magnitud correcta y del valor equivocado.',
  'payroll.finding.isn_tasa_cambia_dentro_del_periodo':
    '{state} cambió de tasa dentro del periodo {start} a {end}: se aplicó la vigente al {causation} ({rate}, desde {since}) a la base completa, sin partirla por días.',
  'payroll.finding.recibos_de_otra_entidad_en_la_corrida':
    '{count} recibo(s) mexicanos de esta corrida son de trabajadores de OTRA entidad legal y no entran en el pasivo de {entityId}, que es la del calendario de la corrida. Su IMSS, INFONAVIT e ISN no quedan acumulados en ninguna parte.',
  'payroll.finding.imss_patronal_en_cero':
    'La corrida tiene {count} recibo(s) mexicanos y el IMSS patronal suma cero. Revisa el SBC de esos trabajadores: sin él no hay cuota que acumular y el costo laboral de la corrida queda corto.',
  'payroll.finding.pasivo_por_corrida_absorbido_por_el_mensual':
    '{count} renglón(es) de cuotas patronales que esta corrida había apuntado por su cuenta se retiraron: `provision_cuotas_patronales` dice ahora «mensual_al_cierre» y el renglón del mes ya los incluye. Dejarlos habría duplicado el IMSS patronal del mes.',
  'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez':
    'Hay {count} renglón(es) de cuotas patronales provisionados AL CIERRE DEL MES en los meses que toca esta corrida ({rows}), y esta corrida los está apuntando además POR CORRIDA porque `provision_cuotas_patronales` cambió a «por_corrida». Lo provisionado queda contado dos veces. El renglón mensual agrega varias corridas y este cierre no lo puede retirar sin llevarse el pasivo de las demás: resuélvelo a mano antes de declarar.',
  'payroll.finding.pasivo_mensual_y_por_corrida_a_la_vez.row': '{taxType} {amount} del mes que inicia el {monthStart}',
  'payroll.finding.share_in_already_settled_month':
    'La corrida cruza el cambio de mes: {days} día(s) cotizados, del {start} al {end}, caen en el mes que inicia el {monthStart}, que ya tiene {settled, select, rows {{closedRows} renglón(es) de IMSS/INFONAVIT patronal ya depositados} sua {su cédula de cotejo de cuotas ya generada} other {{closedRows} renglón(es) de IMSS/INFONAVIT patronal ya depositados y su cédula de cotejo de cuotas ya generada}}. Esa parte de las cuotas llega después de cerrado el mes: la cédula ya generada la cuenta de menos y, si el renglón del mes ya se depositó, no se reescribe. Presenta la complementaria de ese mes.',
  'payroll.finding.pasivo_reubicado_de_mes':
    '{count} renglón(es) de pasivo de esta corrida cambiaron de mes en este cierre y el apunte anterior se retiró: la respuesta de `isn_momento_de_causacion` mueve el ISN al mes del devengo o al del pago, y dejar los dos habría duplicado el impuesto. Revisa las fechas límite del mes que se vació y del que se llenó.',
  'payroll.finding.pasivo_ya_depositado_no_se_toca':
    '{count} renglón(es) de pasivo ya no están en \'pending\' —depositados, dispensados o marcados como tardíos— y NO se reescribieron: {rows}. Cambiarles el importe borraría la evidencia de lo que se pagó.',
  'payroll.finding.us_state_deposit_date_not_computed':
    '{count} renglón(es) de pasivo estatal de esta corrida NO llevan fecha de depósito: {jurisdictions}. Cada estado fija su propio calendario de depósito, su sitio oficial no se pudo abrir desde aquí, y una fecha de memoria parecería cierta. Revisa el calendario del estado antes de depositar.',
  'payroll.finding.us_deposit_date_moved':
    'Esta corrida movió la fecha de depósito de {count} renglón(es) anteriores todavía pendientes: {rows}. Un día de pago que lleva el periodo de depósito al umbral del día hábil siguiente, o un trimestre cuyo FUTA pasa del umbral de depósito, hace vencer con él los pasivos anteriores. Revisa los depósitos que tenías programados.',
  'payroll.finiquito.seniority_premium.not_owed':
    'no se devenga: la renuncia paga prima de antigüedad sólo con quince años cumplidos (LFT art. 162 fr. III)',
  'payroll.finiquito.seniority_premium.not_calculated':
    'SIN CALCULAR: faltó el salario mínimo de la zona, del que cuelga el tope del art. 486. Se deben {days} días de prima de antigüedad y NO están en este total',
  'payroll.finiquito.seniority_premium.calculated':
    '{days} días × {base} (LFT art. 162 fr. I, base topada por el 486 con un mínimo de {minimumWage})',
  // ---- MNE-001-822 · I9 by folder, part 7c: the SUA cross-check and the data gaps of src/services/payroll; see en.ts ----
  'payroll.sua.finding.no_liability':
    'el archivo declara {file} de {concept} y no hay ningún renglón de pasivo apuntado para {monthStart}..{monthEnd} contra el que cotejarlo: la cifra sale de un solo camino y nadie la confirma',
  'payroll.sua.finding.mismatch':
    '{concept}: el archivo declara {file} y el pasivo apuntado dice {ledger} (diferencia {difference}). Si un periodo cruza el cambio de mes y su pasivo se apuntó antes del reparto por días cotizados, ese renglón lo lleva entero en un solo mes: `npm run backfill:straddling-liabilities -- --tenant <id>` lo reparte',
  'error.PAYROLL_ACCOUNT_MAPPING_MISSING.subsidy_in_cash':
    'Missing payroll_account_mapping for bucket: {bucket}. La corrida entregó {amount} de subsidio al empleo en efectivo y la política subsidio_al_empleo_entregado_registro dice registrarlo como {value}.',
  'error.EMPLOYMENT_SUBSIDY_PERIOD_UNSUPPORTED':
    'No hay regla del subsidio al empleo para el periodo «{frequency}»: el decreto prorratea por días entre 30.4, y sólo la semana (7), la quincena (15) y el mes tienen tarifa del art. 96 con la que acreditarlo. Configura la nómina como semanal, quincenal o mensual.',
  'error.ISR_TARIFF_PERIOD_UNSUPPORTED':
    'No hay tarifa del art. 96 publicada para el periodo «{frequency}»: el Anexo 8 publica diaria, 7, 10 y 15 días y mensual, y no catorcenal. Antes se le aplicaba la MENSUAL a la base del periodo, que subretiene entre el 85 % y el 100 %. Configura la nómina como quincenal o mensual, o siembra la tarifa que corresponda con su fuente.',
  'error.TAX_PARAMETERS_YEAR_MISMATCH':
    'Se pidieron los parámetros de {jurisdiction} para el ejercicio {taxYear} con una fecha de otro año ({day}): el ejercicio y la fecha del acto tienen que ser el mismo, o el recálculo de un recibo viejo tomaría los parámetros de hoy.',
  'error.TAX_PARAMETERS_MISSING':
    'No hay parámetros fiscales de {jurisdiction} vigentes el {day} (ejercicio {taxYear}): siembra la fila en tax_parameters antes de calcular. Sin ella no se puede retener, y una cifra inventada sale en el recibo, en el CFDI y en la línea de captura.',
  'error.TAX_PARAMETER_MISSING':
    'Falta el parámetro fiscal «{parameter}» de {jurisdiction} para {taxYear}: sin él no se puede calcular la cuota. Antes se sustituía por un valor quemado y la cifra inventada salía en el recibo, en el CFDI de nómina y en la línea de captura.',
  'error.TAX_RATES_MISSING.block':
    'Falta el bloque de tasas «{block}» de MX para {taxYear}: sin él la cuota saldría en cero con los días cotizados correctos, que es un recibo creíble y falso.',
  'error.TAX_RATES_MISSING.rates':
    'Faltan tasas en «{block}» de MX para {taxYear}: {missing}. Una tasa ausente no es una tasa de cero.',
  // ---- MNE-001-976 (#91): the FIT follows Pub 15-T Worksheet 1A, part 1; see en.ts ----
  'error.FIT_W4_FIELD_INVALID':
    'El campo {field} del Form W-4 guarda {value}, que no es lo que el formulario lleva ahí. Un W-4 es un objeto JSON: form_year es el año impreso en el formulario, un entero desde 1900; filing_status (paso 1(c)) es single, married_jointly, head_of_household o married_separately; multiple_jobs_box (paso 2(c)) y exempt son true o false; dependents_amount, other_income, deductions y extra_withholding (pasos 3, 4(a), 4(b) y 4(c)) son importes en dólares desde 0, al centavo; allowances, un entero desde 0, sólo existe en un formulario de 2019 o anterior; effective_from es una fecha, AAAA-MM-DD. Corrige el W-4 del trabajador.',
  'error.FIT_W4_PRE_2020_FILING_STATUS':
    'Un Form W-4 de 2019 o anterior dice Single o Married en la línea 3, y la Pub 15-T manda no usar con él la tabla de cabeza de familia; el trabajador tiene {status}. Registra el estado de la línea 3 (single o married_jointly), o el formulario de 2020 o posterior que entregó el trabajador, con su form_year.',
  'error.FIT_W4_PRE_2020_FIELD':
    'Un Form W-4 de 2019 o anterior no tiene {field}: los pasos 2, 3, 4(a) y 4(b) existen desde el formulario de 2020. Quita el campo, o registra el formulario de 2020 o posterior que entregó el trabajador, con su form_year.',
  // ---- end of MNE-001-976 ----
  // ---- MNE-001-976 (#91): the W-4 validated when captured, edited with its effective date, and the exemption claim, part 2; see en.ts ----
  'error.FIT_W4_UNKNOWN_FIELD':
    'Un Form W-4 no tiene el campo {fields}. Sus campos son form_year, filing_status, multiple_jobs_box, dependents_amount, other_income, deductions, extra_withholding, allowances, exempt y effective_from; un campo que el formulario no tiene se rechaza, nunca se descarta. No se guardó nada.',
  'error.FIT_W4_EXEMPT_WITH_STEPS':
    'Un Form W-4 que reclama la exención de retención no puede llevar también {field}: el formulario manda llenar sólo los pasos 1(a), 1(b) y 5, y la Pub 15 permite al patrón tratar un formulario así como inválido. Pide al trabajador un formulario válido.',
  'error.FIT_W4_EXEMPT_NEEDS_YEAR':
    'Un Form W-4 que reclama la exención de retención debe decir su año (form_year): la exención vale sólo para el año impreso en el formulario, y la Pub 15 manda empezar a retener si no llega uno nuevo a más tardar el 15 de febrero del año siguiente.',
  'error.FIT_W4_NOT_YET_IN_EFFECT':
    'El Form W-4 registrado surte efecto el {effective}, y este recibo se paga el {payDate}: la Pub 15 manda no ajustar la retención de periodos de pago anteriores a la fecha de efecto de un formulario nuevo. Paga el {effective} o después, o vuelve a registrar el formulario vigente ese día con su effective_from (el rastro de auditoría guarda el que se reemplazó). No se calculó nada.',
  'help.employee.edit.option.w4':
    'archivo JSON con el Form W-4 que entregó el trabajador; reemplaza al registrado desde su effective_from (por omisión, hoy), y el rastro de auditoría guarda el anterior',
  'payroll.employee.edit.w4_not_json': '--w4 no es JSON válido: escribe el Form W-4 como un objeto JSON. No se guardó nada.',
  // ---- end of MNE-001-976 part 2 ----
  // ---- MNE-001-1122 (#91): POST /employees takes a US employee's SSN as `employee create` does; see en.ts ----
  'error.VALIDATION_ERROR.employee.ssn_required':
    'Un trabajador de Estados Unidos se da de alta con su número de Seguro Social en "ssn" (XXX-XX-XXXX), como dice su tarjeta; el servidor lo cifra y nunca lo devuelve. No se escribió nada.',
  'error.VALIDATION_ERROR.employee.ssn_malformed':
    'Un número de Seguro Social (SSN) son nueve dígitos escritos XXX-XX-XXXX (los guiones pueden omitirse), y el que se dio no lo es. El número no se repite aquí. No se escribió nada.',
  'error.VALIDATION_ERROR.employee.ssn_is_itin':
    'El número que se dio es un ITIN (empieza con 9 y sus dígitos cuarto y quinto van de 50 a 65, de 70 a 88, de 90 a 92 o de 94 a 99), no un número de Seguro Social: las instrucciones del Form W-2 mandan no aceptar un ITIN en lugar del SSN de un trabajador. El número no se repite aquí. No se escribió nada.',
  // ---- end of MNE-001-1122 ----
  // ---- MNE-001-983 (#1084): the EFW2 file is refused until it follows SSA Pub 42-007, part 1; see en.ts ----
  'error.EFW2_LAYOUT_NOT_VERIFIED':
    'El archivo EFW2 no se produce: su formato de registros no se ha verificado contra la Publicación 42-007 de la SSA (Specifications for Filing Forms W-2 Electronically), y el archivo simplificado que este sistema escribía no la sigue, así que la SSA podría rechazarlo. No se leyó ni se escribió nada, y no se leyó ningún SSN. Mientras el formato no se verifique, presenta las W-2 ante la SSA por tus propios medios.',
  // ---- end of MNE-001-983 ----
  // ---- MNE-001-925 (#1076): the INFONAVIT credit discount comes from the law, parts 1 and 2; see en.ts ----
  'error.INFONAVIT_CREDIT_IN_TIMES_NOT_COMPUTED':
    'La persona trabajadora {employee} tiene un crédito INFONAVIT de {value} veces el salario mínimo, que todavía no se puede calcular: el Instituto lo convierte con la UMI, y su valor no está cargado de una fuente oficial. Antes salía como salario mínimo × factor × días, unas treinta veces la mensualidad. Registra el crédito como cuota fija en pesos con el monto mensual que el Instituto señala para él.',
  'error.INFONAVIT_CREDIT_NEEDS_PERIOD':
    'Un crédito INFONAVIT necesita las fechas del periodo de pago: la cuota fija y el seguro de daños se pagan por bimestre (Ley del INFONAVIT art. 35), y sin las fechas no se conocen los días de su bimestre.',
  // ---- end of MNE-001-925 ----
  // ---- MNE-001-929 · the month's quota sheet says what it is; see en.ts ----
  'payroll.sua.sheet.first_line':
    'Cédula de cotejo de las cuotas del IMSS y del INFONAVIT de {period}: las cuotas de los recibos aprobados del mes, cotejadas contra el pasivo patronal. NO es el archivo de importación del SUA: el SUA no lo importa.',
  // ---- end of MNE-001-929 ----
  // ---- MNE-001-278 · the payroll CFDI's issuer and receiver from their own records; see en.ts ----
  'error.VALIDATION_ERROR.payroll.cfdi_parties_missing':
    'El recibo {id} no se timbró: su CFDI de nómina necesita datos que no están registrados, y en su lugar no se ' +
    'escriben ceros ni datos de relleno. Falta: {missing}. No se envió nada al PAC ni se escribió nada.',
  'payroll.cfdi.party.entity_tax_regime':
    'el régimen fiscal de {entity} (el RegimenFiscal del emisor), que se fija con `mnemosine entity edit {entity} --tax-regime <clave>`',
  'payroll.cfdi.party.entity_postal_code':
    'el código postal fiscal de {entity} (el LugarExpedicion), que se fija con `mnemosine entity edit {entity} --tax-postal-code <cp>`',
  'payroll.entity.imss_registration_missing':
    'el registro patronal del IMSS de {entity}, que se fija con `mnemosine entity edit {entity} --imss-registration <número>`',
  'payroll.cfdi.party.employee_postal_code':
    'el código postal del domicilio fiscal del empleado {employee}, el de su constancia de situación fiscal (el ' +
    'DomicilioFiscalReceptor), que se fija con `mnemosine employee edit {employee} --postal-code <cp>`',
  'payroll.cfdi.party.employee_postal_code_invalid':
    'el código postal del empleado {employee} es «{value}», que no son 5 dígitos (el DomicilioFiscalReceptor), ' +
    'que se corrige con `mnemosine employee edit {employee} --postal-code <cp>`',
  'error.VALIDATION_ERROR.entity.imss_registration_invalid':
    'El registro patronal del IMSS «{value}» no son 11 letras y dígitos (se quitan los espacios y los guiones). No se escribió nada.',
  'error.VALIDATION_ERROR.employee.postal_code_invalid':
    'El código postal «{value}» no son 5 dígitos. No se escribió nada.',
  // ---- end of MNE-001-278 ----
  // ---- MNE-001-928 · the payroll CFDI's receiver from the employee's own record; see en.ts ----
  'payroll.cfdi.party.employee_rfc':
    'el RFC del empleado {employee} (el Rfc del receptor, los 13 caracteres de una persona física)' +
    '{state, select, invalid {, registrado como «{value}»} other {}}, que se fija con `mnemosine employee edit {employee} --file <archivo>`, un objeto JSON con "rfc"',
  'payroll.cfdi.party.employee_curp':
    'la CURP del empleado {employee} (la Curp del receptor del complemento, 18 caracteres)' +
    '{state, select, invalid {, registrada como «{value}»} other {}}, que se fija con `mnemosine employee edit {employee} --file <archivo>`, un objeto JSON con "curp"',
  'payroll.cfdi.party.employee_nss':
    'el número de seguridad social del empleado {employee} (NumSeguridadSocial, 11 dígitos, que acompaña al registro ' +
    'patronal de un contrato 01 a 08){state, select, invalid {, registrado como «{value}»} other {}}, que se fija con ' +
    '`mnemosine employee edit {employee} --file <archivo>`, un objeto JSON con "nss"',
  'payroll.cfdi.party.employee_risk_class':
    'la clase de riesgo de trabajo del empleado {employee} (RiesgoPuesto, de 1 a 5 o 99, que acompaña al registro ' +
    'patronal de un contrato 01 a 08){state, select, invalid {, registrada como «{value}»} other {}}, que se fija con ' +
    '`mnemosine employee edit {employee} --risk-class <clase>`',
  'payroll.cfdi.party.employee_work_state':
    'el estado donde trabaja el empleado {employee} (ClaveEntFed, una clave del SAT como JAL o CMX)' +
    '{state, select, invalid {, registrado como «{value}»} other {}}, que se fija con `mnemosine employee edit {employee} --work-state <clave>`',
  'error.VALIDATION_ERROR.employee.fiscal_datum_invalid':
    '{field, select, rfc {El RFC «{value}» no son los 13 caracteres del RFC de una persona física} ' +
    'curp {La CURP «{value}» no es una CURP de 18 caracteres} ' +
    'nss {El número de seguridad social «{value}» no son 11 dígitos} ' +
    'riesgo_puesto {La clase de riesgo de trabajo «{value}» no es de 1 a 5 ni 99} ' +
    'sbc {El salario diario integrado «{value}» no es un importe mayor que cero con hasta cuatro decimales (sin separador de miles ni signo de moneda)} ' +
    'other {El estado de trabajo «{value}» no es la clave de un estado de México en el catálogo del SAT (JAL, CMX…)}}. No se escribió nada.',
  // ---- end of MNE-001-928 ----
  // ---- MNE-001-1029 · the payroll CFDI states SalarioDiarioIntegrado; see en.ts ----
  'payroll.cfdi.party.employee_sbc':
    'el salario diario integrado del empleado {employee} (SalarioDiarioIntegrado, el SBC con el que se calculan las cuotas del IMSS, ' +
    'que acompaña al registro patronal de un contrato 01 a 08){state, select, invalid {, registrado como «{value}»} other {}}, ' +
    'que se fija con `mnemosine employee edit {employee} --sbc <importe>`',
  // ---- end of MNE-001-1029 ----
  // ---- MNE-001-1052 · the run refuses a worker with the registration and no SBC; see en.ts ----
  'error.VALIDATION_ERROR.payroll.imss_base_missing':
    'La corrida {run} no se calculó: las cuotas del IMSS de un trabajador con registro patronal (un contrato 01 a 08, ' +
    'o ninguno registrado) se calculan sobre el salario diario integrado, y sin él saldrían en 0.00, debajo del ' +
    'límite inferior del salario mínimo del área (LSS art. 28). Falta: {missing}. No se escribió ningún recibo.',
  // ---- end of MNE-001-1052 ----
  // ---- MNE-001-927 · the work-risk premium of the employer registration; see en.ts ----
  'error.VALIDATION_ERROR.payroll.risk_premium_missing':
    'La corrida {run} no se calculó: no está registrada la prima de riesgo de trabajo del registro patronal {registration} ' +
    'de {entity} el {date}, y en su lugar no se cobra una prima media de clase (LSS arts. 72 a 74). Carga la prima vigente ' +
    'ese día con `mnemosine entity risk-premium add {entity} --kind <tipo> --since <fecha> --premium <porcentaje> --source <documento>`. ' +
    'No se escribió ningún recibo.',
  'error.VALIDATION_ERROR.payroll.risk_premium_registration_missing':
    'La prima de riesgo de trabajo de {entity} cuelga de su registro patronal del IMSS, que no está registrado. Falta: {missing}. ' +
    'No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.kind_invalid':
    'El tipo «{value}» no es uno de {kinds}. No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.source_missing':
    'La prima necesita --source: el documento del que sale (la determinación anual presentada, o la resolución del IMSS ' +
    'y su folio). No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.date_invalid':
    'La fecha «{value}» no es una fecha de calendario AAAA-MM-DD. No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.premium_or_class':
    'Una prima media lleva --class (I a V) y no --premium: su prima es la tabla del art. 73 de la LSS. Una determinación ' +
    'o una rectificación lleva --premium y no --class. El tipo dado es {kind}. No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.class_mean_window':
    'Una prima media necesita --until, el último día de un febrero igual o posterior a {from} (dado: {to}): dura hasta que ' +
    'rige la prima del primer año calendario completo (RACERF art. 32 fr. IV), o un año para la empresa que la conserva ' +
    '(LSS art. 72). No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.premium_invalid':
    'La prima «{value}» no es un porcentaje entre 0.5 y 15 con a lo más cinco decimales (LSS art. 74), como 1.50000. ' +
    'No se escribió nada.',
  'error.VALIDATION_ERROR.payroll.risk_premium.yearly_window':
    'Una prima {kind} rige del 1 de marzo al último día del febrero siguiente (RACERF art. 32 fr. III y VI): {from} no ' +
    'es un 1 de marzo, o --until no es ese último día. No se escribió nada.',
  // ---- end of MNE-001-927 ----
  // ---- MNE-001-726 · I9 by folder, part 3: the refusals of src/services/sat/diot; see en.ts ----
  'error.VALIDATION_ERROR.diot.entity_not_mexican':
    'La entidad {name} no es mexicana (país {country}). La DIOT es una obligación de la LIVA: no hay declaración informativa de operaciones con terceros que armar para una entidad que no causa IVA.',
  'error.VALIDATION_ERROR.diot.entity_without_rfc':
    'La entidad {name} no tiene RFC en el expediente y la DIOT se presenta a nombre de un contribuyente identificado.',
  'error.VALIDATION_ERROR.diot.month':
    'El mes de la DIOT es {month}. La declaración es mensual y no tiene mes 13: la balanza de cierre del Anexo 24 sí, ésta no.',
  'error.DIOT_FORMATO_NO_FUNDAMENTADO':
    'La DIOT de {period} se presenta con el layout del ejercicio 2024 y anteriores, que este repositorio no implementa: sólo está fundamentado el de 2025 en adelante ({url}, consultado el {consulted}). No se escribe con la forma nueva un periodo que la autoridad valida con la vieja.',
  'error.DIOT_NO_ENTREGABLE.no_third_parties':
    'La DIOT de {period} no tiene terceros que declarar: un archivo de lote vacío no es una declaración, y no se escribe.',
  'error.DIOT_NO_ENTREGABLE.sat_batch': 'La DIOT de {period} no cabe en el layout del SAT tal cual:\n  · {refusals}',
  'error.DIOT_NO_ENTREGABLE.sat_batch.operation':
    '{who}: tipo de tercero {partyType} con tipo de operación {operation}, que el layout 2025 no admite (§3.1: {allowed}).',
  'error.DIOT_NO_ENTREGABLE.sat_batch.country':
    '{who}: el país "{country}" no es una clave de tres letras del catálogo de países del layout (§5, p. ej. USA; ZZZ para otro). Corrige el país de residencia del proveedor.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.country_other':
    '{who}: país ZZZ (Otro) exige especificar la jurisdicción, y el expediente no la tiene.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.too_long':
    '{who}: la identificación fiscal pasa de 40 caracteres o el nombre de 300 (§3.1).',
  'error.DIOT_NO_ENTREGABLE.sat_batch.too_wide':
    '{who}: el importe {amount} no cabe en un campo numérico de {digits} posiciones.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.iva_without_acts':
    '{who}: tiene IVA de {iva} (campo {ivaField}) sin un valor de los actos mayor a cero en el campo {valueField}, y el layout sólo admite el IVA cuando lo hay (§3.3).',
  'error.DIOT_NO_ENTREGABLE.sat_batch.border_rate':
    '{who}: tiene actos a la tasa del 8 %, y el layout los separa en región fronteriza NORTE (campos 8 y 18) y SUR (10 y 20). El expediente no dice en cuál está el proveedor.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.unnamed_rates': '{who}: tiene importes a tasas que el layout no nombra ({rates}).',
  'error.DIOT_NO_ENTREGABLE.sat_batch.foreign_zero_rate':
    '{who}: tiene actos a tasa 0 % ({base}) de un proveedor extranjero. El campo 51 es para actos nacionales a tasa 0 %; lo de un extranjero va en el 53 (no objeto, sin establecimiento en México), en importación de servicios (IVA autodeterminado) o en el 49 (importación exenta), según la operación. Captúralo en el portal.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.negative_net':
    '{who}: el neto del mes es negativo ({fields}): lo que el mes deshizo o devolvió supera a lo que pagó. Gastos de un pago desaplicado o reversado en el mes: {anyUndone, select, no {ninguno} other {{undone}}}. El layout no admite importes negativos y declara las devoluciones, descuentos y bonificaciones en sus propios campos de §3.2, que este archivo todavía no llena; captúralo en el portal.',
  'error.DIOT_NO_ENTREGABLE.sat_batch.negative_net.field': 'campo {field}: {amount}',
  'error.DIOT_NO_ENTREGABLE.sat_batch.proportion':
    'La política diot_creditable_iva_proportion vale "{proportion}": la entidad aplica la proporción del art. 5 frac. V LIVA, que este sistema todavía no calcula. El IVA acreditable se reparte a mano en el portal.',
  // ---- MNE-001-830 · I9 by folder, part 3b: the findings of the DIOT; see en.ts ----
  'diot.rfc_reason.empty': 'no tiene RFC en el expediente',
  'diot.rfc_reason.generic_national': 'tiene el RFC genérico {rfc}, que es el del público en general y no identifica a nadie',
  'diot.rfc_reason.generic_foreign':
    'tiene el RFC genérico {rfc}, que es el de los residentes en el extranjero: la DIOT los identifica por su número de identificación fiscal, no por él',
  'diot.rfc_reason.malformed':
    'tiene "{rfc}" como RFC, que no tiene forma de RFC mexicano (12 caracteres persona moral o 13 persona física: 3 o 4 letras, AAMMDD y homoclave de 3)',
  'diot.rfc_reason.impossible_date': 'tiene "{rfc}" como RFC, cuya fecha ({date}) no existe',
  'diot.rfc_reason.valid': 'RFC con forma válida',
  'diot.finding.operation_type_not_allowed':
    'El proveedor {name} es tercero {partyType} y tiene capturado el tipo de operación {operation}, que el catálogo 2025 de la DIOT no admite para ese tipo de tercero (§3.1: {allowed}). Corrige el tipo de operación del proveedor.',
  'diot.finding.operation_type_undeclared':
    'El proveedor {name} no tiene tipo de operación declarado y la política pide no suponer ninguno. Es un dato del PROVEEDOR, no de la factura: se captura una vez y vale para todos los meses.',
  'diot.finding.policy_out_of_catalogue':
    'La política {policy} vale "{value}", que no es {allowed}. Se prefiere detenerse a inventar una equivalencia: el catálogo lo fija la autoridad.',
  'diot.finding.operation_type_by_default':
    'El proveedor {name} se declara con tipo de operación {operation} por omisión: no lo tiene capturado. Afínalo si su operación es otra de las que admite el catálogo (§3.1: {allowed}).',
  'diot.finding.foreign_incomplete':
    'El proveedor {name} se declara como tercero extranjero (05) y le falta: {missing}. El formato pide los tres, y una fila de tipo 05 incompleta la rechaza la autoridad al recibir el archivo, cuando el plazo ya corrió.',
  'diot.finding.foreign_incomplete.tax_id': 'número de identificación fiscal',
  'diot.finding.foreign_incomplete.country': 'país de residencia',
  'diot.finding.foreign_incomplete.nationality': 'nacionalidad',
  'diot.finding.global_with_rfc':
    'El proveedor {name} está marcado como tercero global (15) y tiene el RFC {rfc} en el expediente. El 15 declara operaciones sin contraparte identificable: se declara con el genérico {generic} y su RFC real no viaja. Revisa si el tipo de tercero es el correcto.',
  'diot.finding.no_rfc_declared_global':
    'El proveedor {name} {reason}, y por política se declara como tercero global (15) con el genérico {generic}. La declaración dirá que esas compras no tuvieron contraparte identificable, y la autoridad lo cruza contra lo que ese proveedor declaró por su lado.',
  'diot.finding.no_rfc':
    'El proveedor {name} {reason}. Sin RFC que lo identifique no se puede declarar como tercero nacional, y el tipo 15 es para el público en general, no un cajón para proveedores cuyo RFC nadie capturó.',
  'diot.finding.exempt_revenue_without_proportion':
    'El mayor registra {exemptRevenue} de ingresos exentos en el ejercicio (cuentas con agrupador {groupingCodes}), y la política diot_creditable_iva_proportion declara todo el IVA como de actividades exclusivamente gravadas. Con actividades exentas el IVA acreditable sigue la proporción del art. 5 frac. V LIVA: contesta la política con "block" y reparte el IVA en el portal.',
  'diot.finding.proportion_by_default':
    'Todo el IVA acreditable se declara como de actividades exclusivamente gravadas porque la política diot_creditable_iva_proportion no está contestada. Confírmala si la entidad no tiene actividades exentas.',
  'diot.finding.exempt_base_policy_out_of_catalogue':
    'La política diot_iva_exento_y_base vale "{value}", que no es {first}, {second} ni {third}.',
  'diot.finding.bill_without_lines':
    'El gasto {billNumber} no tiene renglones guardados, así que su IVA no se puede desglosar por tasa. La DIOT declara por tasa, no un total.',
  'diot.finding.vendor_of_another_entity': 'Los gastos {bills} apuntan al proveedor {vendorId}, que no pertenece a esta entidad.',
  'error.DIOT_NO_ENTREGABLE.blocking_findings': 'La DIOT de {period} tiene {count} problema(s) que impiden entregarla:\n  · {findings}',
  'error.DIOT_NO_ENTREGABLE.blocking_findings.item': '[{code}] {text}',
  // ---- MNE-001-731 · I9 by folder, part 8: the refusals of src/services/assets; see en.ts ----
  'error.VALIDATION_ERROR.asset.category_empty': '--category llegó vacía: el activo necesita su clase.',
  'error.VALIDATION_ERROR.asset.category_ambiguous':
    '"{text}" casa con {count} categorías ({matches}). Escribe el nombre completo o pasa su id: elegir la primera depreciaría contra las cuentas de otra clase durante toda la vida del activo.',
  'error.VALIDATION_ERROR.asset.category_unknown': 'No hay ninguna categoría llamada "{text}" en esta entidad. Las que hay: {known}.',
  'error.VALIDATION_ERROR.asset.book_unknown':
    '--book "{declared}" no existe: los dos libros son {first} y {second} (el contable de la NIF C-6 y el fiscal de la LISR).',
  'error.VALIDATION_ERROR.asset.book_contradicts_policy':
    '--book {requested} contradice al panel: `base_depreciacion` vale "{base}", así que el libro que llega al mayor es {book}{defined, select, yes {} other { (defecto declarado, nadie ha contestado)}}. Esta bandera declara sobre qué libro crees estar operando, no lo elige: cuál de las dos depreciaciones se postea es criterio del despacho y se contesta con `mnemosine pending reopen base_depreciacion` (si ya estaba definida) y luego `mnemosine pending define base_depreciacion`.',
  'error.VALIDATION_ERROR.asset.date_format': 'La fecha de {field} tiene que venir como "YYYY-MM-DD"; llegó "{value}".',
  'error.VALIDATION_ERROR.asset.life_not_positive_integer':
    'La vida útil en {field} tiene que ser un entero mayor que cero; llegó {value}.',
  'error.VALIDATION_ERROR.asset.life_missing':
    'Ni el alta ni la categoría dicen cuánto dura el activo. Indica `useful_life_years` o `useful_life_months`, o dale a la categoría su vida por omisión.',
  'error.VALIDATION_ERROR.asset.life_years_months_mismatch':
    'Los años y los meses de vida útil no casan: {months} meses caben en {derived} año(s) y se declararon {years}. Los años son el techo de los meses entre doce —40 meses son 4 años—; corrige uno de los dos u omite los años y se derivan.',
  'error.VALIDATION_ERROR.asset.amount_not_a_number': 'El importe de {field} no es un número: "{value}".',
  'error.VALIDATION_ERROR.asset.amount_not_finite': 'El importe de {field} no es finito: "{value}".',
  'error.VALIDATION_ERROR.asset.cost_not_positive': 'El costo de adquisición tiene que ser mayor que cero; llegó {cost}.',
  'error.VALIDATION_ERROR.asset.salvage_negative': 'El valor de salvamento no puede ser negativo; llegó {salvage}.',
  'error.VALIDATION_ERROR.asset.salvage_reaches_cost':
    'El valor de salvamento ({salvage}) no puede alcanzar ni superar el costo de adquisición ({cost}): la base depreciable sería cero o negativa y el activo no produciría un solo renglón de depreciación.',
  'error.VALIDATION_ERROR.asset.name_empty': 'El activo necesita nombre: `asset_name` llegó vacío.',
  'error.VALIDATION_ERROR.asset.category_inactive':
    'La categoría "{name}" está dada de baja: no admite altas nuevas. Reactívala o elige otra.',
  'error.VALIDATION_ERROR.asset.start_before_acquisition':
    'La depreciación no puede arrancar el {start}, antes de la adquisición ({acquired}). Si lo que buscas es la convención de mes completo, omite `depreciation_start_date` y el sistema la deriva del panel.',
  'error.VALIDATION_ERROR.asset.accounts_missing':
    'Faltan cuentas para el activo ({fields}) y la categoría "{name}" no las trae por omisión. Pásalas en el alta o complétale las cuentas a la categoría.',
  'error.VALIDATION_ERROR.asset.accounts_rejected':
    'Estas cuentas no están en el catálogo de esta entidad, o son de encabezado y no admiten movimientos: {fields}.',
  'error.RESOURCE_ALREADY_EXISTS.asset.number_taken': 'Ya hay un activo con el número "{number}" en esta entidad.',
  'error.VALIDATION_ERROR.depreciation.policy_base_unknown':
    'La política `base_depreciacion` vale "{value}", que no es ninguna de las dos bases posibles ({known}). Corrígela con `mnemosine pending reopen base_depreciacion` (si ya estaba definida) y luego `mnemosine pending define base_depreciacion` antes de correr la depreciación.',
  'error.VALIDATION_ERROR.depreciation.policy_convention_unknown':
    'La política `convencion_primer_mes` vale "{value}", que no es ninguna de las dos convenciones posibles ({known}). Corrígela con `mnemosine pending reopen convencion_primer_mes` (si ya estaba definida) y luego `mnemosine pending define convencion_primer_mes` antes de correr la depreciación.',
  'error.VALIDATION_ERROR.depreciation.tenant_unknown': 'No se pudo determinar el inquilino de la entidad {entityId}.',
  // ---- MNE-001-881 · units of production: refused at registration, skipped by the run; see en.ts ----
  'error.VALIDATION_ERROR.asset.units_of_production_unsupported':
    'El método de depreciación {book, select, tax {fiscal} other {contable}} todavía no puede ser units_of_production: nada captura la producción del periodo, así que la corrida mensual no podría calcular un solo renglón de este activo. Elige otro método (straight_line cuando no se indica ninguno). No se registró nada.',
  'assets.depreciation.skipped_units_of_production':
    '{asset} se omitió y no se contabilizó nada por él: se deprecia por unidades de producción, y la producción de {period} todavía no se puede capturar. Registra su cargo a mano (mnemosine entry create), o dale otro método (mnemosine asset edit --method); el cierre lo cuenta según `depreciacion_faltante_al_cierre`.',
  // ---- end of MNE-001-881 ----
  // ---- MNE-001-885 · the base the panel did not choose; see en.ts ----
  'assets.depreciation.unposted_written':
    '{count, plural, one {# renglón} other {# renglones}} del libro {book} escritos sin contabilizar: la base que el panel no eligió, guardada junto a la contabilizada. Nunca llega al mayor.',
  'assets.depreciation.unposted_failed':
    'No se escribió el libro {book} de {detail}. Nada de lo contabilizado depende de él.',
  // ---- end of MNE-001-885 ----
  // ---- MNE-001-880 · asset edit; see en.ts ----
  'error.VALIDATION_ERROR.asset.edit_has_posted_months':
    '{asset} no se puede editar: tiene depreciación contabilizada en {months, plural, one {# mes} other {# meses}} ({entries}{more, plural, =0 {} other { y # más}}), calculada con los valores que quieres cambiar. Reversa primero esas pólizas (mnemosine entry reverse <numero> --reason "..."): un mes reversado vuelve a deberse, y la siguiente corrida lo contabiliza con los valores corregidos. Para sacar el activo de los libros: mnemosine asset dispose. No se cambió nada.',
  'error.VALIDATION_ERROR.asset.edit_not_in_register':
    '{asset} está en estado {status}: un activo que ya salió del registro no se edita. No se cambió nada.',
  'error.VALIDATION_ERROR.asset.edit_no_change':
    'No cambia nada en {asset}: da al menos un valor distinto del que ya tiene (--cost, --salvage, --life-months, --method, --acquired, una cuenta...).',
  'assets.asset.edit_start_rederived':
    'El inicio de la depreciación pasó de {before} a {after}: sigue a la fecha de adquisición, según `convencion_primer_mes` del panel, salvo que se dé --in-service.',
  'help.asset.edit.description':
    'Corrige un activo que aún no tiene depreciación contabilizada: costo, desecho, vida, métodos, fechas y cuentas, con su fila de auditoría; no registra ninguna póliza',
  'help.asset.edit.argument.asset': 'el activo: su número en el registro, o su id',
  'help.asset.edit.option.salvage': 'valor de desecho al final de su vida útil',
  'help.asset.edit.option.acquired':
    'fecha de adquisición (AAAA-MM-DD); el inicio de la depreciación la sigue, según la convención del panel, salvo que se dé --in-service',
  'help.asset.edit.option.in_service': 'fecha en que empieza la depreciación (AAAA-MM-DD); nunca antes de la adquisición',
  'help.asset.edit.option.asset_account': 'cuenta del mayor en la que está el costo: su id',
  'help.asset.edit.option.accum_account': 'cuenta de depreciación acumulada: su id',
  'help.asset.edit.option.expense_account': 'cuenta de gasto por depreciación: su id',
  'help.asset.edit.footer':
    'Se niega en cuanto el activo tiene un mes de depreciación contabilizado: reversa esas pólizas, edita y vuelve a contabilizar esos meses. Nunca cambia un mes ya contabilizado.\n' +
    '\nEjemplos:\n' +
    '  Un costo tecleado con un cero de más; ver primero el cambio, sin escribir nada:\n' +
    '    mnemosine asset edit AF-2026-00007 --cost 489000.00 --reason "Costo mal tecleado; la factura dice 489,000.00" --dry-run\n' +
    '  Un activo dado de alta por unidades de producción, que la corrida mensual omite:\n' +
    '    mnemosine asset edit AF-2025-00003 --method straight_line --reason "Sin captura de producción; línea recta sobre su vida"',
  // ---- end of MNE-001-880 ----
  // ---- MNE-001-880, part 2 · asset retire; see en.ts ----
  'error.VALIDATION_ERROR.asset.retire_not_active':
    '{asset} está en estado {status}, no activo: no hay nada que retirar.{status, select, inactive { Para devolverlo al uso: mnemosine asset retire {asset} --undo --reason "...".} other {}} No se cambió nada.',
  'error.VALIDATION_ERROR.asset.retire_effective_future':
    'El retiro no puede surtir efecto el {effective}: hoy es {today} en la zona horaria de la entidad, y un activo retirado deja de depreciarse de inmediato. Corre este comando ese día. No se cambió nada.',
  'error.VALIDATION_ERROR.asset.retire_effective_before_service':
    '{asset} no se puede retirar con fecha {effective}: su depreciación empieza el {start}. Un activo que nunca estuvo en servicio se corrige con `asset edit`. No se cambió nada.',
  'error.VALIDATION_ERROR.asset.retire_undo_not_retired':
    '{asset} está en estado {status} y el último cambio de su estado no es un `asset retire`: no hay nada que deshacer. No se cambió nada.',
  'assets.asset.retire.effective_or_undo':
    'Di cuál: --effective <fecha> retira el activo, --undo devuelve al uso uno que fue retirado. No los dos, y no ninguno.',
  'assets.asset.retire.done':
    '{asset} queda retirado desde el {effective}: la corrida mensual ya no lo toma, y su ficha conserva lo contabilizado. Para devolverlo al uso: mnemosine asset retire {asset} --undo --reason "...".',
  'assets.asset.retire.standing':
    '{count, plural, one {# mes ya contabilizado} other {# meses ya contabilizados}} en esa fecha o después {count, plural, one {se queda} other {se quedan}} como {count, plural, one {está} other {están}}: {months}. Lo ya contabilizado no se cambia: reversa a mano lo que no debió contabilizarse (mnemosine entry reverse <numero> --reason "...").',
  'assets.asset.retire.undone':
    '{asset} vuelve al uso (estaba retirado desde el {effective}): la corrida mensual lo toma desde el siguiente mes que corra. No se contabilizó nada por los meses que se saltó.',
  'assets.asset.retire.unposted':
    '{count, plural, one {# mes no tiene} other {# meses no tienen}} depreciación de este activo: {months}. Ponerlos al día te toca a ti: corre cada uno (mnemosine depreciation post --period <mes>).',
  'help.asset.retire.description':
    'Retira un activo que ya no debe depreciarse: la corrida mensual deja de tomarlo; --undo lo devuelve al uso; no registra ninguna póliza',
  'help.asset.retire.option.effective':
    'el día en que deja de depreciarse (AAAA-MM-DD): no posterior a hoy ni anterior a su entrada en servicio; queda en la fila de auditoría',
  'help.asset.retire.option.undo': 'devuelve al uso un activo que este comando retiró; los meses que se saltó no se contabilizan',
  'help.asset.retire.footer':
    'Los meses ya contabilizados se quedan: un retiro nunca los cambia ni los reversa. Para sacarlo de los libros, desechado, perdido o vendido, usa `asset dispose`.\n' +
    '\nEjemplos:\n' +
    '  Un camión fuera de servicio desde el día 20; ver primero el efecto, sin escribir nada:\n' +
    '    mnemosine asset retire AF-2026-00007 --effective 2026-08-20 --reason "Motor desbielado; se conserva para refacciones" --dry-run\n' +
    '  De vuelta en servicio: la corrida lo toma otra vez, y los meses saltados se nombran, no se contabilizan:\n' +
    '    mnemosine asset retire AF-2026-00007 --undo --reason "Motor reconstruido"',
  // ---- end of MNE-001-880, part 2 ----
  // ---- MNE-001-879, part 1 · asset dispose: an asset leaves the books with no proceeds, as a draft; see en.ts ----
  'error.VALIDATION_ERROR.asset.dispose_already_disposed': '{asset} ya se dio de baja: está fuera de los libros. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_date_future':
    '{asset} no se puede dar de baja el {date}: hoy es {today} en la zona horaria de la entidad. Corre este comando ese día. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_date_before_acquisition':
    '{asset} no se puede dar de baja el {date}: se adquirió el {acquired}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_months_after':
    '{asset} está depreciado después del {through}, el último día que asset_disposal_month_depreciation permite antes de esta baja: {months}. Reversa primero esas pólizas (mnemosine entry reverse <número> --reason "..."), o fecha la baja después. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_month_unposted':
    'asset_disposal_month_depreciation dice que el mes de la baja se deprecia primero, y {asset} no tiene depreciación de {month}. Contabilízala primero (mnemosine depreciation post --period <mes>) y luego dalo de baja el {date}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_draft_open':
    'Una baja de {asset} ya espera en mnemosine review (borrador {draft}): apruébala o recházala primero. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_no_loss_account':
    'Ninguna cuenta tiene el rol {role}, a donde iría como pérdida el valor en libros de {asset}. Siémbralo con mnemosine account role seed. No se escribió nada.',
  'error.RESOURCE_ALREADY_EXISTS.asset.dispose_draft_stale':
    'La baja de {asset} ya no corresponde al activo: su depreciación acumulada ahora es {accumulated}, cambió su costo o su fecha, o ya se dio de baja. Rechaza este borrador y vuelve a correr asset dispose. No se contabilizó nada.',
  'assets.asset.dispose.done':
    'La baja de {asset} espera en mnemosine review (borrador {draft}): cancela {cost} de costo y {accumulated} de depreciación acumulada, depreciado hasta el {through}, y lleva {book_value} a pérdida. No se contabiliza nada, y el activo se sigue depreciando, hasta que una persona la apruebe.',
  'assets.asset.dispose.unposted':
    '{count, plural, one {# mes de su vida no tiene} other {# meses de su vida no tienen}} depreciación antes de la baja: {months}. La pérdida {count, plural, one {lo} other {los}} absorbe; contabilíza{count, plural, one {lo} other {los}} primero y vuelve a dar de baja si debe{count, plural, one {} other {n}} ser depreciación.',
  'help.asset.dispose.description':
    'Da de baja un activo, desechado, donado, perdido o vendido: deja en mnemosine review un borrador que cancela su costo y su depreciación acumulada y registra el resultado, pérdida sin importe, utilidad o pérdida en una venta',
  'help.asset.dispose.option.date': 'el día en que el activo salió (AAAA-MM-DD): no después de hoy, no antes de su adquisición; el borrador lleva esa fecha',
  'help.asset.dispose.footer':
    'No se contabiliza nada: el borrador espera en mnemosine review, y cuando una persona lo aprueba el activo queda dado de baja y la corrida mensual deja de tomarlo. Qué meses se deprecian antes lo decide la clave del panel asset_disposal_month_depreciation. `asset retire` sólo saca un activo de uso y lo deja en los libros; un activo retirado se puede dar de baja aquí; una baja aprobada se deshace con `asset restore`, también una venta. Una venta carga su importe, sin IVA, a la cuenta indicada, y lleva lo que excede o le falta al valor en libros a utilidad (utilidad_venta_activo) o a pérdida (perdida_baja_activo). Con --cfdi-uuid el precio y el IVA salen del CFDI que la entidad emitió por la venta: el borrador carga el total recibido, abona el IVA a iva_trasladado y toma el CFDI, así que cfdi post no lo registrará como una segunda venta. Con --proceeds el IVA no va en la póliza. La ganancia fiscal no va en ninguna.\n' +
    '\nEjemplos:\n' +
    '  Una camioneta perdida en un accidente; ve primero el borrador, sin escribir nada:\n' +
    '    mnemosine asset dispose AF-2026-00007 --date 2026-07-20 --reason "Pérdida total en un accidente; sin seguro" --dry-run\n' +
    '  Luego déjalo para revisión:\n' +
    '    mnemosine asset dispose AF-2026-00007 --date 2026-07-20 --reason "Pérdida total en un accidente; sin seguro"\n' +
    '  Una camioneta vendida en 400,000.00 antes de IVA, pagada a la cuenta de banco 1111:\n' +
    '    mnemosine asset dispose AF-2026-00007 --date 2026-07-20 --proceeds 400000.00 --proceeds-account 1111 --reason "Vendida a una agencia"\n' +
    '  La misma venta con el CFDI que la entidad emitió por ella, que trae su IVA:\n' +
    '    mnemosine asset dispose AF-2026-00007 --date 2026-07-20 --cfdi-uuid <uuid> --proceeds-account 1111 --reason "Vendida a una agencia"',
  'policy.asset_disposal_month_depreciation.question': 'Un activo se da de baja a mitad de un mes: ¿se deprecia antes ese mes?',
  'policy.asset_disposal_month_depreciation.impact':
    'Rige `asset dispose`; asset-dispose.ts la lee una vez por baja. El borrador cancela el costo y la depreciación acumulada de los renglones vivos, y lleva el resto, menos lo recibido en una venta, a pérdida o a utilidad. Con "through_previous_month" el activo se deprecia hasta el mes anterior a la baja: un mes ya contabilizado en el mes de la baja o después se rechaza nombrando su póliza. Con "through_disposal_month" el mes de la baja se contabiliza primero (depreciation post), y la pérdida baja un mes de depreciación.',
  'policy.asset_disposal_month_depreciation.rationale':
    'La NIF C-6 deprecia un activo desde que está disponible para su uso, como la lleva el manual de registro de este sistema, y convencion_primer_mes "mes_completo" carga ese primer mes entero. Dejar fuera el mes en que el activo sale es el espejo de esa convención: ningún mes se deprecia dos veces y nada se deprecia más allá del día en que se tuvo el activo, la opción conservadora de ADR-0006. En los dos casos el resultado de la baja es lo recibido menos el valor en libros (IAS 16, como la lleva el manual de IFRS de este sistema); depreciar antes el mes de la baja también se acepta.',
  'policy.asset_disposal_month_depreciation.why':
    'Cuando un activo sale a mitad de un mes, algunos despachos cargan ese mes como depreciación antes de darlo de baja; otros se detienen en el mes anterior. Lo que llega a resultados es lo mismo; el reparto entre depreciación y pérdida no.',
  'policy.asset_disposal_month_depreciation.what':
    'Con "through_previous_month" cancelo lo depreciado hasta el mes anterior a la baja. Con "through_disposal_month" pido que ese mes se contabilice primero y también lo cancelo.',
  'policy.asset_disposal_month_depreciation.if_skipped': 'Deprecio hasta el mes anterior a la baja.',
  'policy.asset_disposal_month_depreciation.option.through_previous_month': 'Hasta el mes anterior a la baja, el espejo de un primer mes entero',
  'policy.asset_disposal_month_depreciation.option.through_disposal_month': 'Hasta el mes de la baja, contabilizado antes',
  'error.ASSET_DISPOSAL_NOT_REVERSIBLE':
    'La póliza {entry} dio de baja el activo {asset}: reversarla o anularla sola devolvería el costo a los libros con el activo dado de baja y la corrida mensual saltándolo. Deshaz la baja con mnemosine asset restore {asset} --reason "...": reversa esta póliza y le devuelve al activo su estado en un solo paso. No se escribió nada.',
  // ---- end of MNE-001-879, part 1 ----
  // ---- MNE-001-879, part 2 · asset restore: an approved disposal is undone, the entry and the asset together; see en.ts ----
  'error.VALIDATION_ERROR.asset.restore_not_disposed':
    '{asset} está en estado {status}: no hay una baja aprobada que siga en pie, así que no hay nada que deshacer. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.restore_date':
    'La baja de {asset} no se puede deshacer el {date}: la reversa se fecha entre la baja, el {disposed}, y hoy, {today}, en la zona horaria de la entidad. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.restore_period_closed':
    'La baja de {asset} no se puede deshacer: {periods} está cerrado, y ahí se contabiliza la reversa o la corrida mensual tendría que volver a depreciar el activo. Reábrelo primero, o fecha el deshacer en un mes abierto. No se escribió nada.',
  'assets.asset.restore.question':
    '¿Deshacer la baja de {asset} en {entity}? La póliza {entry} se reversa el {date} y el activo vuelve al estado {status}.',
  'assets.asset.restore.done':
    'Se deshizo la baja de {asset}: la póliza {entry} queda reversada por {reversal} el {date}, su costo y su depreciación acumulada vuelven a los libros, y vuelve a estar en estado {status}.',
  'assets.asset.restore.owed':
    '{count, plural, one {# mes de su vida no tiene} other {# meses de su vida no tienen}} depreciación desde la baja: {months}. La corrida mensual {count, plural, one {lo} other {los}} vuelve a tomar: corre cada uno (mnemosine depreciation post --period <mes>).',
  'assets.asset.restore.key_unneeded':
    '--idempotency-key no hacía falta: un activo cuya baja se deshizo ya no está dado de baja, así que un reintento se rechaza y no escribe nada.',
  'help.asset.restore.description':
    'Deshace una baja aprobada: reversa su póliza y le devuelve al activo el estado que tenía, con su costo y su depreciación acumulada, en un solo paso',
  'help.asset.restore.option.date':
    'el día de la reversa (AAAA-MM-DD): no antes de la baja, no después de hoy; hoy si se omite',
  'help.asset.restore.footer':
    'La póliza de una baja aprobada no se reversa sola (entry reverse la rechaza): aquí el activo vuelve al estado que tenía antes de la baja y la póliza se reversa, juntos. Se nombran los meses de su vida desde la baja que no tienen depreciación; la corrida mensual los vuelve a tomar. Un mes cerrado entre ellos, o el de la reversa, se rechaza y se nombra.\n' +
    '\nEjemplos:\n' +
    '  Ve primero la reversa, sin escribir nada:\n' +
    '    mnemosine asset restore AF-2026-00007 --date 2026-07-10 --reason "La aseguradora pagó la reparación" --dry-run\n' +
    '  Luego deshazla:\n' +
    '    mnemosine asset restore AF-2026-00007 --date 2026-07-10 --reason "La aseguradora pagó la reparación"',
  // ---- end of MNE-001-879, part 2 ----
  // ---- MNE-001-879, part 3 · asset dispose --proceeds: the sale of an asset, with its gain or loss; see en.ts ----
  'error.VALIDATION_ERROR.asset.dispose_proceeds_invalid':
    'El importe de la venta de {asset} debe ser mayor que cero y al centavo; se recibió {proceeds}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_proceeds_account_invalid':
    'El importe de la venta de {asset} no se puede cargar a {account}: debe ser una cuenta de activo de detalle, activa, de esta entidad y que acepte pólizas manuales, un banco o una cuenta por cobrar, y no la cuenta del propio activo. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_proceeds_account_receivables':
    'El importe de la venta de {asset} no se puede cargar a {account}: es la cuenta de control de clientes, cuyo saldo debe casar con las facturas abiertas, y un renglón ahí sin factura detendría el cierre. Cárgalo al banco donde se cobró, o a otra cuenta por cobrar. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_no_gain_account':
    'Ninguna cuenta tiene el rol {role}, a donde iría la utilidad en la venta de {asset}. Siémbralo con mnemosine account role seed. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_proceeds_changed':
    'Los renglones aprobados de la venta de {asset} no cargan su importe, {proceeds}, a {account}: una corrección puede mover la utilidad o la pérdida, no lo recibido. Apruébala como se propuso, o recházala y vuelve a correr asset dispose. No se contabilizó nada.',
  'assets.asset.dispose.sold':
    'La venta de {asset} espera en mnemosine review (borrador {draft}): cancela {cost} de costo y {accumulated} de depreciación acumulada, depreciado hasta el {through}, carga los {proceeds} recibidos a {account}, {kind, select, gain {y lleva {result} a utilidad} loss {y lleva {result} a pérdida} other {sin utilidad ni pérdida}}. El IVA de la venta no va en ella. No se contabiliza nada, y el activo se sigue depreciando, hasta que una persona la apruebe.',
  'assets.asset.restore.sale':
    'Fue una venta: la reversa también deshace los {proceeds} cargados por ella y su utilidad o pérdida.',
  'help.asset.dispose.option.proceeds':
    'una venta: lo recibido por el activo, sin IVA, al centavo; va con --proceeds-account',
  'help.asset.dispose.option.proceeds_account':
    'el código de la cuenta a la que se carga el importe: el banco donde se cobró, o una cuenta por cobrar distinta de la de control de clientes',
  // ---- end of MNE-001-879, part 3 ----
  // ---- MNE-001-989 · MACRS by tax year, with the asset's class written; see en.ts ----
  'error.VALIDATION_ERROR.asset.macrs_class_missing':
    'La depreciación MACRS necesita la clase de recuperación del activo, y no hay ninguna escrita: nombra una de {classes} con --macrs-class (IRS Pub. 946, tabla A-1). No se supone ninguna clase, y no se escribió nada de este activo.',
  'error.VALIDATION_ERROR.asset.macrs_class_unknown':
    '"{value}" no es una clase MACRS de la IRS Pub. 946, tabla A-1. Las clases son {classes}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.macrs_class_without_macrs':
    'Se dio --macrs-class {value}, pero ningún método de depreciación del activo es macrs: la clase sólo significa algo para MACRS. Da --method macrs o --tax-method macrs con ella, o quítala. No se escribió nada.',
  'help.asset.create.option.macrs_class':
    'clase de recuperación MACRS, obligatoria cuando algún método es macrs: {classes} (IRS Pub. 946, tabla A-1)',
  // ---- end of MNE-001-989 ----
  // ---- MNE-001-990 · a United States entity is born with its asset classes; the LISR seed refuses; see en.ts ----
  'error.VALIDATION_ERROR.asset.category_seed_no_law':
    'El país de esta entidad ({country}) no tiene clases de activo aquí: sólo los libros mexicanos (arts. 34 y 35 de la LISR) y Estados Unidos (IRS Pub. 946, tabla B-1) las tienen, y no se siembra una clase de la ley de otro país. No se escribió nada.',
  'platform.entity.create.assets_macrs':
    '{count, plural, one {# clase de activo} other {# clases de activo}} con su clase MACRS (IRS Pub. 946, tabla B-1)',
  // ---- end of MNE-001-990 ----
  // ---- MNE-001-1028, part 1 · asset dispose --cfdi-uuid: the sale of an asset takes its price and VAT from its CFDI, once; see en.ts ----
  'error.VALIDATION_ERROR.asset.dispose_cfdi_with_proceeds':
    'La venta de {asset} toma su precio del CFDI {cfdi}: da --cfdi-uuid o --proceeds, no los dos. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_cfdi_not_issued':
    'El CFDI {cfdi} no es una factura de venta (Ingreso) emitida por esta entidad, así que no puede ser la venta de {asset}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_cfdi_not_open':
    'El CFDI {cfdi} no puede ser la venta de {asset}: {draft, select, none {su pre-registro está en {status}, ya contabilizado como factura de cliente o como la venta de un activo} other {el borrador {draft} ya lo toma; apruébalo o recházalo con: mnemosine review}}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_cfdi_unsupported':
    'El CFDI {cfdi} todavía no puede ser la venta de {asset}: {reason, select, ppd {es {detail}, y su IVA se causa sólo al cobrarse (LIVA art. 1o.-B); una baja no tiene factura cuyo cobro lo libere} currency {está en {detail}, no en la moneda de los libros, y aquí una venta no se convierte} other {su total, {detail}, no es su precio más su IVA: trae retenciones, IEPS o impuestos locales, que esta póliza no registra}}. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_no_vat_account':
    'Ninguna cuenta tiene el rol {role}, a donde iría el IVA de la venta de {asset}. Siémbralo con mnemosine account role seed. No se escribió nada.',
  'error.VALIDATION_ERROR.asset.dispose_vat_changed':
    'Los renglones aprobados de la venta de {asset} no abonan el IVA de su CFDI, {vat}, a {account}: una corrección puede mover la utilidad o la pérdida, no el IVA que trasladó el CFDI. Apruébala como se propuso, o recházala y vuelve a correr asset dispose. No se contabilizó nada.',
  'assets.asset.dispose.sold_cfdi':
    'La venta de {asset} con el CFDI {cfdi} espera en mnemosine review (borrador {draft}): cancela {cost} de costo y {accumulated} de depreciación acumulada, depreciado hasta el {through}, carga los {total} recibidos a {account}, abona sus {vat} de IVA a {vat_account}, {kind, select, gain {y lleva {result} a utilidad} loss {y lleva {result} a pérdida} other {sin utilidad ni pérdida}} sobre el precio de {proceeds}. El CFDI queda ligado al borrador, así que cfdi post no lo registrará como una segunda venta. No se contabiliza nada, y el activo se sigue depreciando, hasta que una persona la apruebe.',
  'assets.asset.restore.cfdi':
    'Su CFDI {cfdi} vuelve a estar abierto: lígalo a la siguiente baja con asset dispose --cfdi-uuid.',
  'help.asset.dispose.option.cfdi_uuid':
    'una venta con su CFDI: el UUID de la factura de venta que emitió esta entidad, de la que el borrador toma el precio y el IVA; va con --proceeds-account, en lugar de --proceeds',
  'review.draft.asset_sale_cfdi':
    'Aprobar no crea factura al cliente: el CFDI emitido {uuid} es la venta de un activo, y se cierra como esta venta · cliente {customer} ({rfc}) · método {method} · total {total}',
  // ---- end of MNE-001-1028, part 1 ----
  // ---- MNE-001-417 · la puerta a mano de un CFDI emitido; see en.ts ----
  'error.ISSUED_CFDI_NOT_SUPPORTED':
    'El CFDI {uuid} no se contabiliza en CxC{reason, select, applies_advance {} other { a mano}}: {reason, select, received {la entidad lo recibió; contabilízalo con: mnemosine bill inbox run {detail}} document_type {es un {detail}, no una factura de venta} currency {está en {detail}, y este camino no convierte monedas} advance {es un anticipo de cliente, un pasivo y no una venta} applies_advance {aplica un anticipo (TipoRelacion 07)} other {su caso es {detail}, no una venta PUE o PPD}}. No se posteó nada.',
  'error.ISSUED_CFDI_PPD_IEPS':
    'El CFDI {uuid} es una venta PPD que traslada IEPS ({ieps}): ese IEPS se causa al cobro (LIEPS art. 10) y espera en el rol {role} (2181), que no tiene cuenta en esta entidad. Añádela con: npm run backfill:account-roles -- --aplicar. No se posteó nada.',
  'error.ISSUED_CFDI_NOT_OPEN':
    'El CFDI {uuid} no está abierto: su pre-registro está en {status}{invoice, select, none {} other {, como la factura de cliente {invoice}}}. No se posteó nada.',
  'error.ISSUED_CFDI_DRAFT_IN_REVIEW':
    'El CFDI {uuid} tiene un borrador de IA en revisión o aprobado: apruébalo o recházalo con: mnemosine review. No se posteó nada.',
  'error.ISSUED_CFDI_HELD':
    'El CFDI {uuid} queda detenido y no se posteó nada: {reason}{commands, select, none {} other {. Contéstalo con: {commands}, y vuelve a correr el comando}}',
  'error.ISSUED_CFDI_SUBSTITUTES_INVOICE':
    'El CFDI {uuid} sustituye a un CFDI que sigue siendo la factura de cliente {invoice} ({status}): anula primero esa factura. No se posteó nada.',
  'error.ISSUED_CFDI_REVENUE_LINES_MISMATCH':
    'Los conceptos del CFDI {uuid} suman {lines} netos de sus descuentos, y su SubTotal − Descuento es {revenue}: el ingreso no se puede repartir por concepto. No se posteó nada.',
  'error.ISSUED_CFDI_REVENUE_ACCOUNT':
    'La cuenta {account} ({type}, saldo {balance}){line, select, none {} other {, codificada en el renglón {line},}} no puede recibir el ingreso del CFDI {uuid}: una venta abona una cuenta de ingresos activa y afectable, de saldo acreedor. No se posteó nada.',
  // ---- MNE-001-1016 · the approval of a draft bound to an issued CFDI in another currency is refused; see en.ts ----
  'error.ISSUED_CFDI_FOREIGN_CURRENCY':
    'El CFDI {uuid} es una venta en {currency} {stated, select, no {que no declara tipo de cambio (TipoCambio)} other {con tipo de cambio {rate}}}, y los libros se llevan en {functional}. Contabilizar sus cifras tal cual registraría importes en {currency} como si fueran {functional}, y contabilizar convertida una venta todavía no se construye (tarea pendiente): no se contabilizó nada, y el CFDI sigue abierto hasta entonces.',
  // ---- end of MNE-001-1016 ----
  // ---- MNE-001-152 · el 422 de validateBody y validateQuery, una clave por issue de Zod; see en.ts ----
  'error.VALIDATION_ERROR.body': 'Cuerpo de la petición inválido: {issues}',
  'error.VALIDATION_ERROR.query': 'Parámetro de consulta inválido: {name}: {issues}',
  'error.VALIDATION_ERROR.issue.required': 'Obligatorio',
  'error.VALIDATION_ERROR.issue.integer_received_float': 'Se esperaba un número entero y llegó uno con decimales',
  'error.VALIDATION_ERROR.issue.not_finite': 'El número debe ser finito',
  'error.VALIDATION_ERROR.issue.invalid_type': 'Se esperaba {expected} y llegó {received}',
  'error.VALIDATION_ERROR.issue.invalid_literal': 'Valor literal inválido: se esperaba {expected}',
  'error.VALIDATION_ERROR.issue.invalid_enum_value': "Valor no admitido. Se esperaba {expected} y llegó '{received}'",
  'error.VALIDATION_ERROR.issue.invalid_format':
    '{format, select, regex {Formato inválido} other {Formato {format} inválido}}',
  'error.VALIDATION_ERROR.issue.invalid_affix':
    'Entrada inválida: debe {affix, select, starts_with {empezar con} ends_with {terminar con} other {incluir}} "{value}"',
  'error.VALIDATION_ERROR.issue.too_small.array':
    'El arreglo debe tener {bound, select, exact {exactamente} inclusive {al menos} other {más de}} {minimum, plural, one {# elemento} other {# elementos}}',
  'error.VALIDATION_ERROR.issue.too_small.string':
    'La cadena debe tener {bound, select, exact {exactamente} inclusive {al menos} other {más de}} {minimum, plural, one {# carácter} other {# caracteres}}',
  'error.VALIDATION_ERROR.issue.too_small.number':
    'El número debe ser {bound, select, exact {exactamente igual a} inclusive {mayor o igual que} other {mayor que}} {minimum}',
  'error.VALIDATION_ERROR.issue.too_big.array':
    'El arreglo debe tener {bound, select, exact {exactamente} inclusive {como máximo} other {menos de}} {maximum, plural, one {# elemento} other {# elementos}}',
  'error.VALIDATION_ERROR.issue.too_big.string':
    'La cadena debe tener {bound, select, exact {exactamente} inclusive {como máximo} other {menos de}} {maximum, plural, one {# carácter} other {# caracteres}}',
  'error.VALIDATION_ERROR.issue.too_big.number':
    'El número debe ser {bound, select, exact {exactamente} inclusive {menor o igual que} other {menor que}} {maximum}',
  'error.VALIDATION_ERROR.issue.too_big.bigint':
    'El BigInt debe ser {bound, select, exact {exactamente} inclusive {menor o igual que} other {menor que}} {maximum}',
  'error.VALIDATION_ERROR.issue.not_multiple_of': 'El número debe ser múltiplo de {divisor}',
  'error.VALIDATION_ERROR.issue.unrecognized_keys': 'Claves que el objeto no admite: {keys}',
  'error.VALIDATION_ERROR.issue.invalid_input': 'Entrada inválida',
  // ---- MNE-001-588 · the messages the REST schemas set themselves, by key; see en.ts ----
  'error.VALIDATION_ERROR.schema.at_least_one_field': 'Debe enviarse al menos un campo',
  'error.VALIDATION_ERROR.schema.at_least_one_field_required': 'Hace falta al menos un campo',
  'error.VALIDATION_ERROR.schema.xml_content_required': 'Hace falta xml_content o el arreglo xml_contents',
  'error.VALIDATION_ERROR.schema.customer_name_required': 'Hace falta company_name o first_name',
  'error.VALIDATION_ERROR.schema.line_debit_or_credit': 'Cada renglón lleva debit_amount O credit_amount, no los dos',
  'error.VALIDATION_ERROR.schema.unknown_pac': 'Proveedor de PAC desconocido',
  'error.VALIDATION_ERROR.schema.matched_amount_positive': 'matched_amount debe ser un decimal positivo',
  'error.VALIDATION_ERROR.schema.matched_amount_scale':
    'matched_amount debe ser un decimal positivo con 4 decimales como máximo',
  'error.VALIDATION_ERROR.schema.ending_balance_per_bank_decimal':
    'ending_balance_per_bank debe ser un decimal con 4 decimales como máximo',
  'error.VALIDATION_ERROR.schema.invoice_min_lines': 'Hace falta al menos 1 renglón',
  'error.VALIDATION_ERROR.schema.entry_min_lines': 'Hacen falta al menos 2 renglones',
  'error.VALIDATION_ERROR.schema.void_reason_required': 'Para anular hace falta un motivo',
  'error.VALIDATION_ERROR.schema.date_format': 'AAAA-MM-DD',
  'error.VALIDATION_ERROR.cap.bank_transactions':
    'llegaron {received} movimientos y caben {maximum} por petición. Parte el extracto, o cárgalo con `mnemosine bank statement import`, que inserta por lotes.',
  'error.VALIDATION_ERROR.cap.bill_lines':
    'llegaron {received} renglones y caben {maximum} por petición. Parte el comprobante: con más renglones que eso lo que hay es una importación.',
  'error.VALIDATION_ERROR.cap.bill_payment_applications':
    'llegaron {received} aplicaciones y caben {maximum} por petición. Un pago contra más documentos que eso es una remesa: regístrala como varios pagos.',
  'error.VALIDATION_ERROR.cap.invoice_lines':
    'llegaron {received} renglones y caben {maximum} por petición. Parte la factura: un comprobante con más renglones que eso no lo timbra ningún PAC.',
  'error.VALIDATION_ERROR.cap.journal_entry_lines':
    'llegaron {received} renglones y caben {maximum} por petición. Una póliza más larga que eso es una importación: pártela, o usa `mnemosine entry import`.',
  'error.VALIDATION_ERROR.cap.pre_registration_ids':
    'llegaron {received} ids y caben {maximum} por petición. Parte el lote en varias peticiones.',
  'error.VALIDATION_ERROR.cap.xml_documents':
    'llegaron {received} documentos y caben {maximum} por petición. Parte el lote, o cárgalo con `mnemosine ingest`, que procesa por archivo.',
  // ---- MNE-001-150 · a path no route serves; see en.ts ----
  'error.ROUTE_NOT_FOUND': 'No hay ninguna ruta para {method} {path}.',
  // ==== fin de error.* ================================================

  // ==== policy.* — the policy panel, by key (I10 · #152); see en.ts ====
  'policy.non_mexican_entity_chart.question':
    '¿Qué catálogo de cuentas recibe una entidad que no lleva contabilidad mexicana?',
  'policy.non_mexican_entity_chart.impact':
    'Decide con qué nace una entidad extranjera. El catálogo de la casa la deja contabilizando desde el primer día; sin catálogo base se queda con las cuentas de rol de CFDI y los renglones de mapeo de nómina y nada más, y hasta que importe el suyo cada factura falla con MISSING_ROLE_ACCOUNT y la primera corrida de nómina también, porque los roles y los grupos que piden banco, clientes, proveedores o ingresos no tienen a qué cuenta apuntar.',
  'policy.non_mexican_entity_chart.rationale':
    'Una entidad que puede contabilizar el primer día es mejor que una que no puede. El andamiaje universal es partida doble, no algo mexicano, así que sirve en cualquier país; importar un catálogo después sigue funcionando y nunca sobrescribe lo que eligió el despacho.',
  'policy.non_mexican_entity_chart.why':
    'Tu subsidiaria extranjera puede empezar con el mismo catálogo que usan tus entidades mexicanas —sin las cuentas de IVA, ISR y retenciones, que nunca va a usar— o puede empezar sin ese catálogo porque piensas traer el que ya tiene desde otro sistema. Las dos son defendibles; cuál es la correcta depende de si esa entidad ya lleva su contabilidad en otro lado.',
  'policy.non_mexican_entity_chart.what':
    'Con el catálogo de la casa siembro las cuentas universales más una cuenta genérica de banco y de impuesto sobre ventas, así que facturas, cuentas por pagar y pagos se contabilizan de inmediato. Sin catálogo base me salto ESE catálogo y nada más: la entidad nace igual con las cuentas de rol de CFDI y los renglones de mapeo de nómina, así que «sin catálogo» no quiere decir una entidad vacía; cuenta con unas dieciséis cuentas. Lo que no recibe es todo lo que trae el catálogo base: banco, clientes, proveedores, ingresos. Cada factura falla con MISSING_ROLE_ACCOUNT hasta que llegue la importación, y también la primera corrida de nómina: el grupo cash_payroll es obligatorio y apunta a una cuenta de banco (1111 en México, 1115 en el catálogo neutro) que sólo crea el catálogo base, y por eso `entity create` avisa de ella por su nombre. `mnemosine doctor` lista los roles sin cuenta, para que sepas qué le falta todavía a la importación.',
  'policy.non_mexican_entity_chart.if_skipped':
    'Las entidades extranjeras reciben el catálogo de la casa. Si ibas a importar su catálogo real, tendrás unas cuantas cuentas sin uso que desactivar.',
  'policy.non_mexican_entity_chart.option.base_neutro':
    'El catálogo de la casa sin el estrato fiscal mexicano (en su lugar, banco e impuesto sobre ventas genéricos)',
  'policy.non_mexican_entity_chart.option.ninguno':
    'Sin catálogo base: la entidad importa el suyo (las cuentas de rol y de nómina se crean igual)',

  'policy.depreciation_basis.question':
    '¿Qué depreciación mueve el gasto que contabilizas: la vida útil contable o la tasa fiscal?',
  'policy.depreciation_basis.impact':
    'Gobierna `depreciation run`. Con «vida_util_nif» el gasto mensual sigue la vida útil que fijas para cada activo (NIF C-6). Con «tasa_lisr» sigue la tasa fiscal guardada en cada activo, como máximo la de su clase (arts. 34-35 LISR), aplicada al monto original de la inversión sin restar el valor de desecho (art. 31 LISR), que es lo que registran la mayoría de las pymes mexicanas para que la contabilidad y la deducción no se separen; «vida_util_nif» reparte el costo menos el valor de desecho. Sólo este calendario se contabiliza; cada corrida escribe además el renglón del mes de la otra base sin contabilizarlo (nunca llega al mayor), para poder compararlas. Un activo sin tasa fiscal guardada (dado de alta antes de que existieran las tasas) sigue corriendo con su vida útil, sobre el costo menos el valor de desecho, con cualquiera de las dos respuestas. Un activo que ya contabilizó renglones nunca cambia de base: si cambias esta respuesta, la corrida rechaza ese activo y dice por qué, en vez de depreciarlo con la otra base.',
  'policy.depreciation_basis.rationale':
    'Es lo que se supone que muestran los estados financieros, y es la columna que el motor ya usaba. Elegir la tasa fiscal es una simplificación legítima, pero hay que elegirla.',
  'policy.depreciation_basis.why':
    'Una máquina que esperas usar diez años se puede deducir más rápido o más despacio, según la regla que sigas. Las dos respuestas son defendibles y contabilizan importes distintos cada mes; por eso es criterio de tu despacho, no algo que yo pueda consultar.',
  'policy.depreciation_basis.what':
    'Calculo el gasto mensual con la base que elijas y anoto cuál usé en cada renglón del calendario, para que una corrida posterior pueda demostrar que conservó el mismo criterio. Si algún día cambias, los renglones ya contabilizados siguen diciendo lo que fueron.',
  'policy.depreciation_basis.if_skipped':
    'Uso la vida útil contable. Tu deducción puede entonces diferir del gasto registrado, lo cual es normal pero exige una conciliación al cierre del ejercicio.',
  'policy.depreciation_basis.option.vida_util_nif':
    'Contable: la vida útil que le asignaste al activo (NIF C-6)',
  'policy.depreciation_basis.option.tasa_lisr':
    'Fiscal: la tasa de la LISR guardada en el activo, como máximo la de su clase, para que libros y deducción coincidan',
  // ---- MNE-001-325 part 2c: the texts a United States entity reads for this key ----
  'policy.depreciation_basis.us.question':
    '¿Qué depreciación rige el gasto que se contabiliza: la vida útil contable o el método fiscal del activo (MACRS)?',
  'policy.depreciation_basis.us.impact':
    'Gobierna `depreciation run`. Con "vida_util_nif" el gasto mensual sigue la vida útil y el método contable que fijas en cada activo. Con "tasa_lisr" sigue el método fiscal guardado en el activo: un activo MACRS corre la tabla A-1 de la Pub. 946 del IRS por ejercicio fiscal, sobre todo su costo, con su clase escrita. Los valores conservan sus nombres guardados. Sólo este calendario se contabiliza; cada corrida escribe además el renglón del mes de la otra base sin contabilizarlo (nunca llega al mayor), para poder compararlas. Un activo que ya contabilizó renglones nunca cambia de base: si cambias esta respuesta, la corrida rechaza ese activo con la razón.',
  'policy.depreciation_basis.us.rationale':
    'Los estados financieros muestran la vida útil que estimas para cada activo; MACRS (Pub. 946 del IRS) es el calendario de la declaración, y los dos difieren. Contabilizar el calendario fiscal mantiene juntos libros y declaración, una simplificación legítima que hay que elegir, así que la vida contable es la omisión.',
  'policy.depreciation_basis.us.option.vida_util_nif':
    'Contable: la vida útil y el método contable que asignaste al activo',
  'policy.depreciation_basis.us.option.tasa_lisr':
    'Fiscal: el método fiscal del activo, MACRS por ejercicio con su clase escrita (Pub. 946 del IRS)',
  // ---- end of MNE-001-325 part 2c ----

  'policy.first_month_convention.question':
    'Un activo comprado a mediados de mes: ¿se deprecia el mes completo o sólo los días que se tuvo?',
  'policy.first_month_convention.impact':
    'Gobierna el primer y el último importe de cada activo. «mes_completo» carga el mes completo de la fecha de inicio de uso; «proporcional_dias» carga sólo los días que se tuvo y pasa el resto al último mes. A lo largo de la vida del activo el total es idéntico; lo que cambia es qué periodo lo carga y, por lo tanto, cada resultado mensual intermedio.',
  'policy.first_month_convention.rationale':
    'Es lo que cuenta la ley del impuesto sobre la renta, es más fácil de auditar y evita un importe parcial que nadie puede reproducir un año después sin conocer el día exacto de la compra.',
  'policy.first_month_convention.why':
    'Compras una máquina el día 20. Cargar el mes completo sobreestima un poco ese mes; cargar once días lo subestima y deja un remanente al final. Ninguna es incorrecta: tu despacho elige una y se queda con ella.',
  'policy.first_month_convention.what':
    'Aplico la convención que elijas al primer y al último mes de cada activo, y la anoto en el renglón del calendario para que el importe se pueda reproducir.',
  'policy.first_month_convention.if_skipped':
    'Cargo el mes completo, que coincide con cómo cuenta la ley fiscal y es la más fácil de defender de las dos.',
  'policy.first_month_convention.option.mes_completo':
    'Mes completo desde el mes en que empezó a usarse (la LISR cuenta meses completos)',
  'policy.first_month_convention.option.proporcional_dias':
    'En proporción a los días que se tuvo en el primer y el último mes',
  // ---- MNE-001-325 part 2c: the texts a United States entity reads for this key ----
  'policy.first_month_convention.us.impact':
    'Gobierna el primer y el último importe de cada activo con calendario contable. "mes_completo" carga el mes completo de la fecha de puesta en servicio; "proporcional_dias" carga sólo los días que se tuvo y pasa el resto al último mes. En la vida del activo el total es idéntico. Un activo MACRS no lee esta clave: la convención de medio año de la Pub. 946 del IRS es su propia regla del primer mes.',
  'policy.first_month_convention.us.rationale':
    'Ninguna regla de EE. UU. que pueda citar fija el primer mes de un calendario contable, y MACRS conserva su propia convención de medio año (Pub. 946 del IRS), que esta clave no cambia. El mes completo se reproduce sólo con el mes de puesta en servicio, sin el día exacto de compra, así que es la omisión.',
  'policy.first_month_convention.us.if_skipped':
    'Cargo el mes completo en los calendarios contables; un activo MACRS conserva su convención de medio año.',
  'policy.first_month_convention.us.option.mes_completo':
    'Mes completo desde el mes en que entró en servicio (MACRS conserva su convención de medio año)',
  'policy.first_month_convention.us.option.proporcional_dias':
    'En proporción a los días que se tuvo en el primer y el último mes (MACRS conserva su convención de medio año)',
  // ---- end of MNE-001-325 part 2c ----

  'policy.depreciation_missing_at_close.question':
    'Cerrar un mes con activos cuya depreciación nunca se corrió: ¿avisar o rechazar?',
  'policy.depreciation_missing_at_close.impact':
    'Gobierna el punto «Depreciación calculada y contabilizada» de la lista de verificación del cierre. Con «avisar» el mes cierra y la lista dice qué falta; con «bloquear» se rechaza el cierre hasta que se haga la corrida. Un mes cerrado sin depreciación sobreestima la utilidad y el activo, y el error se acumula porque el mes siguiente parte de un valor en libros equivocado.',
  'policy.depreciation_missing_at_close.rationale':
    'El mismo valor por omisión que las otras dos compuertas de cierre de este panel, y por la misma razón: un bloqueo duro sobre un control que apenas empieza a producir datos atoraría el primer cierre después de que salga esta función. Actívalo cuando la corrida ya sea parte de tu rutina.',
  'policy.depreciation_missing_at_close.why':
    'Olvidar la corrida de depreciación es la forma más fácil de cerrar un mes que se ve mejor de lo que fue y, a diferencia de casi cualquier error, no se corrige solo: el mes siguiente parte de un valor en libros demasiado alto.',
  'policy.depreciation_missing_at_close.what':
    'Cuento los activos vigentes sin depreciación contabilizada en el periodo y te aviso o rechazo el cierre, como elijas. En los dos casos la lista de verificación los nombra.',
  'policy.depreciation_missing_at_close.if_skipped':
    'Aviso pero dejo cerrar el mes, para que el primer mes después de que salga esta función no se atore.',
  'policy.depreciation_missing_at_close.option.avisar':
    'Avisar: el mes cierra y la lista de verificación nombra lo que falta',
  'policy.depreciation_missing_at_close.option.bloquear':
    'Rechazar: ningún mes cierra con depreciación pendiente',

  'policy.capitalization_threshold_mxn.question':
    '¿A partir de qué importe una partida se capitaliza como activo fijo en vez de ir a gasto?',
  'policy.capitalization_threshold_mxn.impact':
    'Determina cuándo el sistema pregunta «gasto o activo fijo» al cargar un CFDI. Un umbral bajo interrumpe seguido; uno alto capitaliza menos de lo que debería. También afecta la depreciación futura.',
  'policy.capitalization_threshold_mxn.rationale':
    'Es el umbral más común en la práctica mexicana. No es una regla legal: es política interna.',
  'policy.capitalization_threshold_mxn.why':
    'Cuando llega una factura de equipo tengo que decidir si es gasto de este mes o un activo que se deprecia a lo largo de años. Esa línea es política de tu empresa, no una regla del SAT: la ley fija tasas de depreciación, no el umbral para capitalizar.',
  'policy.capitalization_threshold_mxn.what':
    'Por encima de ese importe me detengo y te pregunto caso por caso en vez de decidir solo. Por debajo, lo registro como gasto sin interrumpirte.',
  'policy.capitalization_threshold_mxn.if_skipped':
    'Sigo preguntando a partir de 20,000 MXN, lo que puede interrumpirte más (o menos) de lo que quieres.',
  'policy.capitalization_threshold_mxn.option.5000':
    '5,000 MXN — conservador, capitaliza casi todo el equipo',
  'policy.capitalization_threshold_mxn.option.20000':
    '20,000 MXN — común en las pymes mexicanas',
  'policy.capitalization_threshold_mxn.option.50000':
    '50,000 MXN — sólo inversiones significativas',
  // ---- MNE-001-325 part 2a: the texts a United States entity reads for this key ----
  'policy.capitalization_threshold_mxn.us.rationale':
    'El de minimis safe harbor del Treas. Reg. 1.263(a)-1(f)(1)(ii)(D), elevado por la Notice 2015-82 del IRS para los ejercicios que empiezan el 1 de enero de 2016 o después: un contribuyente sin estados financieros aplicables (applicable financial statement) puede llevar a gasto hasta 2,500 USD por factura o artículo. El límite de 5,000 USD del (f)(1)(i)(D) exige estados financieros aplicables, que yo no puedo ver; por eso el límite menor es el valor por omisión.',
  'policy.capitalization_threshold_mxn.us.why':
    'Cuando llega una factura de equipo tengo que decidir si es gasto o un activo que se deprecia. La ley federal permite llevar a gasto las compras pequeñas con una elección anual de minimis: hasta 2,500 USD por factura, o 5,000 USD con estados financieros aplicables. Dónde pones tu línea es política tuya.',
  'policy.capitalization_threshold_mxn.us.if_skipped':
    'Sigo preguntando a partir de 2,500 USD, el límite de quien no tiene estados financieros aplicables.',
  'policy.capitalization_threshold_mxn.us.option.2500':
    '2,500 USD — el límite de minimis sin estados financieros aplicables',
  'policy.capitalization_threshold_mxn.us.option.5000':
    '5,000 USD — el límite de minimis con estados financieros aplicables',
  // ---- end of MNE-001-325 part 2a ----

  'policy.restaurant_meal_treatment.question':
    'Consumos en restaurantes (deducibles al 8.5%): ¿cómo se registran?',
  'policy.restaurant_meal_treatment.impact':
    'Define si el sistema divide cada consumo en dos renglones (deducible / no deducible) o manda todo a no deducible y el ajuste se hace en la declaración. Afecta la conciliación contable-fiscal.',
  'policy.restaurant_meal_treatment.rationale':
    'Mantiene los libros alineados con la deducción real sin trabajo extra al cierre.',
  'policy.restaurant_meal_treatment.why':
    'La ley del impuesto sobre la renta sólo te deja deducir el 8.5% de los consumos en restaurantes. El otro 91.5% es un gasto real pero no deducible, y mezclarlos complica la conciliación fiscal al cierre del ejercicio.',
  'policy.restaurant_meal_treatment.what':
    'Divido cada factura de restaurante en dos renglones —deducible y no deducible— o la mando completa a no deducible, lo que elijas.',
  'policy.restaurant_meal_treatment.if_skipped':
    'Divido 8.5/91.5, lo que mantiene los libros alineados pero añade un renglón a cada consumo.',
  'policy.restaurant_meal_treatment.option.split_85':
    'Dividir en la póliza 8.5% deducible / 91.5% no deducible',
  'policy.restaurant_meal_treatment.option.no_deducible':
    'Todo a no deducible; se ajusta en la declaración',

  'policy.ieps_treatment.question':
    '¿La empresa es contribuyente del IEPS y lo traslada?',
  'policy.ieps_treatment.impact':
    'Si no lo es, el IEPS que le trasladan forma parte del costo. Si lo es, es acreditable. Determina la cuenta de cada compra con IEPS (combustible, bebidas, tabaco).',
  'policy.ieps_treatment.rationale':
    'La mayoría de las empresas no son contribuyentes del IEPS (LIEPS art. 4).',
  'policy.ieps_treatment.why':
    'El IEPS sólo es acreditable si tu empresa es contribuyente de ese impuesto y lo traslada. Para todos los demás forma parte del costo de los bienes. Por la factura no puedo saber en qué caso estás.',
  'policy.ieps_treatment.what':
    'Decide la cuenta de cada compra que lleva IEPS: combustible, bebidas, tabaco.',
  'policy.ieps_treatment.if_skipped':
    'Lo trato como costo, lo que es correcto para la mayoría de las empresas pero subestima tu impuesto acreditable si eres contribuyente del IEPS.',
  'policy.ieps_treatment.option.costo':
    'No es contribuyente: el IEPS forma parte del costo',
  'policy.ieps_treatment.option.acreditable':
    'Es contribuyente: el IEPS es acreditable',

  'policy.fees_without_withholding.question':
    'Una persona física (régimen 612) le factura servicios profesionales a tu empresa y el CFDI no declara ISR retenido. ¿Qué pasa?',
  'policy.fees_without_withholding.impact':
    'Gobierna los CFDI recibidos de una persona física del régimen 612 cuyos conceptos son todos servicios profesionales (legales, consultoría, contabilidad, ingeniería, desarrollo de software, médicos): una compra de bienes, o un CFDI con algún concepto que no sea uno de esos servicios, nunca se toma por honorarios. «request_substitute_cfdi» deja el CFDI en espera en la bandeja, no escribe nada en el mayor y dice que se le pida al proveedor un CFDI sustituto con la retención. «withhold_by_law» calcula el 10 % de ISR y las dos terceras partes del IVA con legal_parameters y deja esa póliza en revisión. «record_as_issued» contabiliza el CFDI tal como viene, sin retención, y la lista de verificación del cierre lo muestra en honorarios sin retención.',
  'policy.fees_without_withholding.rationale':
    'Una persona moral que paga honorarios sin retener es responsable solidaria del impuesto (CFF 26-I) y el gasto puede no ser deducible (LISR 27-V). El CFDI es de un tercero: el remedio limpio es un sustituto del proveedor, y no se registra nada sobre una cifra que va a cambiar.',
  'policy.fees_without_withholding.why':
    'Cuando tu empresa le paga servicios profesionales a una persona física tiene que retener parte del ISR y del IVA. Si la factura no muestra la retención, o el proveedor se equivocó o el pago se va a hacer completo. Esperar una factura corregida, retener de todos modos o registrarla como vino es decisión de tu despacho.',
  'policy.fees_without_withholding.what':
    'Por omisión dejo la factura en espera y te digo que le pidas un sustituto al proveedor. Con «withhold_by_law» propongo la póliza con la retención que exige la ley y la dejo para que la revises. Con «record_as_issued» la contabilizo como vino y la listo en la lista de verificación del cierre.',
  'policy.fees_without_withholding.if_skipped':
    'Dejo esas facturas en espera hasta que llegue un CFDI sustituto con la retención: nada llega a tus libros.',
  'policy.fees_without_withholding.option.request_substitute_cfdi':
    'Dejarlo en espera y pedirle al proveedor un CFDI sustituto con la retención',
  'policy.fees_without_withholding.option.withhold_by_law':
    'Calcular la retención de ley y dejar la póliza en revisión',
  'policy.fees_without_withholding.option.record_as_issued':
    'Registrarlo como se emitió, con un aviso en la lista de verificación del cierre',

  'policy.withholding_mismatch.question':
    "¿Qué pasa cuando un CFDI recibido declara una retención (ISR o IVA) distinta de la que la ley le exige a tu empresa como retenedora?",
  'policy.withholding_mismatch.impact':
    "Gobierna los CFDI recibidos sobre los que una persona moral retiene por ley (honorarios o arrendamiento de una persona física, fletes, una persona física del RESICO) y cuya retención declarada difiere de la de ley más allá del redondeo; los honorarios del régimen 612 que no declaran ISR retenido siguen fees_without_withholding. «request_substitute_cfdi» deja el CFDI en espera en la bandeja, no escribe nada en el mayor y dice que se le pida al proveedor un CFDI sustituto. «withhold_by_law» propone la póliza con la retención de ley y la deja en revisión. «record_as_issued» contabiliza el CFDI con la retención que declara, y la lista de verificación del cierre lo muestra en honorarios sin retención.",
  'policy.withholding_mismatch.rationale':
    "Quien paga es responsable solidario del impuesto que debió retener (CFF 26-I) y el gasto sólo es deducible si la retención se hizo y se enteró (LISR 27-V). El CFDI es de un tercero: el remedio limpio es un sustituto del proveedor, y no se registra nada sobre una cifra que va a cambiar.",
  'policy.withholding_mismatch.why':
    "Cuando tu empresa retiene por ley, la factura tiene que mostrar la misma retención que exige la ley. Si muestra otra, o el proveedor se equivocó o el caso no es el que describe la ley. Esperar una factura corregida, aplicar de todos modos la retención de ley o registrarla como vino es decisión de tu despacho.",
  'policy.withholding_mismatch.what':
    "Por omisión dejo la factura en espera y te digo que le pidas un sustituto al proveedor. Con «withhold_by_law» propongo la póliza con la retención de ley y la dejo para que la revises. Con «record_as_issued» la contabilizo como vino y la listo en la lista de verificación del cierre.",
  'policy.withholding_mismatch.if_skipped':
    "Dejo esas facturas en espera y te pregunto por cada una: nada llega a tus libros hasta que llegue un sustituto o contestes.",
  'policy.withholding_mismatch.option.request_substitute_cfdi':
    "Dejarlo en espera y pedirle al proveedor un CFDI sustituto",
  'policy.withholding_mismatch.option.withhold_by_law':
    "Registrar la retención de ley y dejar la póliza en revisión",
  'policy.withholding_mismatch.option.record_as_issued':
    "Registrarlo como se declaró, con un aviso en la lista de verificación del cierre",

  'policy.inventory_method.question':
    '¿La empresa lleva inventarios perpetuos?',
  'policy.inventory_method.impact':
    'Si los lleva, las compras de mercancía van a inventario y el costo se reconoce al vender. Si no, van directo a costo. Cambia la póliza de cada compra de mercancía o materia prima.',
  'policy.inventory_method.rationale':
    'Mientras no se defina se pregunta caso por caso; el valor por omisión evita inventar inventarios.',
  'policy.inventory_method.why':
    'Si llevas inventarios perpetuos, una compra de mercancía va a inventario y el costo se reconoce cuando vendes. Si no, va directo a costo de ventas. La factura se ve idéntica en los dos casos.',
  'policy.inventory_method.what':
    'Cambia la póliza de cada compra de mercancía o materia prima.',
  'policy.inventory_method.if_skipped':
    'Te pregunto caso por caso en cada compra de mercancía, lo que es seguro pero repetitivo.',
  'policy.inventory_method.option.perpetuos':
    'Sí: compras a inventario, costo al vender',
  'policy.inventory_method.option.directo':
    'No: compras directo a costo de ventas',

  'policy.cfdi_from_closed_period.question':
    'Un CFDI de un periodo ya cerrado: ¿en qué periodo se registra?',
  'policy.cfdi_from_closed_period.impact':
    'Define si el sistema propone el periodo abierto actual o marca el documento para reabrir el periodo original. Afecta la comparabilidad de los estados financieros.',
  'policy.cfdi_from_closed_period.rationale':
    'Sin política definida, cada caso se escala en vez de suponerse.',
  'policy.cfdi_from_closed_period.why':
    'Una factura de diciembre que llega en febrero no tiene un lugar obvio: registrarla en el periodo cerrado rompe la comparabilidad, registrarla hoy distorsiona el mes en curso. Cada despacho lo resuelve distinto.',
  'policy.cfdi_from_closed_period.what':
    'Decide si propongo el periodo abierto actual, marco el documento para reabrir el original o te pregunto cada vez.',
  'policy.cfdi_from_closed_period.if_skipped':
    'Te pregunto cada vez, que es el valor por omisión más seguro pero el que más interrumpe.',
  'policy.cfdi_from_closed_period.option.periodo_actual':
    'Registrar en el periodo abierto actual',
  'policy.cfdi_from_closed_period.option.preguntar':
    'Preguntar caso por caso',
  'policy.cfdi_from_closed_period.option.reabrir':
    'Reabrir el periodo original (requiere autorización)',

  'policy.cfdi_reconciliation_tolerance.question':
    'Cuando un borrador aprobado se coteja contra su CFDI, ¿cuánta diferencia por cifra sigue contando como redondeo?',
  'policy.cfdi_reconciliation_tolerance.impact':
    'Aprobar el borrador de un CFDI recibido crea la cuenta por pagar, y la póliza aprobada tiene que coincidir con el XML cifra por cifra: total, IVA trasladado, cada retención y subtotal menos descuento. Una diferencia dentro de la tolerancia pasa; una mayor deshace la aprobación completa y nombra la cifra. La diferencia nunca se absorbe moviendo centavos a otra cuenta.',
  'policy.cfdi_reconciliation_tolerance.rationale':
    'El SAT acepta diferencias de redondeo en los impuestos por concepto (Anexo 20), y un centavo por cifra es lo que produce ese redondeo. Más de un centavo no es redondeo: es otro importe distinto del que ampara el CFDI (CFF 29 y 29-A; LIVA art. 5 fracc. II y III).',
  'policy.cfdi_reconciliation_tolerance.why':
    'Cuando apruebas la póliza de una factura de proveedor, la cotejo contra el XML. Necesito saber cuánto redondeo aceptas antes de rechazarla.',
  'policy.cfdi_reconciliation_tolerance.what':
    'Dentro de la tolerancia creo la cuenta por pagar y contabilizo la póliza. Fuera de ella rechazo la aprobación y te digo qué cifra no cuadra y por cuánto.',
  'policy.cfdi_reconciliation_tolerance.if_skipped':
    'Acepto un centavo por cifra.',
  'policy.cfdi_reconciliation_tolerance.option.0_01':
    'Un centavo por cifra — sólo redondeo verdadero',
  'policy.cfdi_reconciliation_tolerance.option.0':
    'Coincidencia exacta o nada',

  'policy.bill_lines_source.question':
    'Cuando un borrador aprobado crea la cuenta por pagar, ¿de dónde salen sus renglones?',
  'policy.bill_lines_source.impact':
    'El encabezado de la cuenta por pagar (subtotal, impuestos, total) siempre sale del CFDI. Esto decide los renglones: tu propia codificación en la póliza aprobada, o un renglón por concepto del CFDI. Los conceptos sólo toman cuenta cuando la póliza se divide uno a uno con ellos; si no, la aprobación se rechaza, nunca se prorratea.',
  'policy.bill_lines_source.rationale':
    'A qué cuentas va un gasto es una decisión interna de quien lo registra: varios conceptos pueden ir a una cuenta, o un concepto puede dividirse. La póliza aprobada ya guarda esa decisión, y la cuenta por pagar debe reflejarla en vez de imponer al mayor la redacción del proveedor.',
  'policy.bill_lines_source.why':
    'Algunos despachos quieren que la cuenta por pagar se lea como la factura del proveedor, concepto por concepto; otros quieren que siga cómo codificaron el gasto.',
  'policy.bill_lines_source.what':
    'Por omisión cada cargo no fiscal de la póliza que aprobaste se vuelve un renglón de la cuenta por pagar. Con «conceptos_cfdi» copio los conceptos y rechazo cuando tu póliza no se divide igual.',
  'policy.bill_lines_source.if_skipped':
    'Los renglones de la cuenta por pagar siguen la póliza que aprobaste.',
  'policy.bill_lines_source.option.poliza':
    'Un renglón por cada cargo no fiscal de la póliza aprobada, con su cuenta y su importe',
  'policy.bill_lines_source.option.conceptos_cfdi':
    'Un renglón por concepto del CFDI (descripción, cantidad, clave SAT); se rechaza si la póliza no se divide uno a uno',

  'policy.unknown_vendor_on_approval.question':
    'Cuando apruebas el borrador de un CFDI recibido cuyo emisor no está en el catálogo de proveedores, ¿qué pasa?',
  'policy.unknown_vendor_on_approval.impact':
    'Aprobar crea la cuenta por pagar, y una cuenta por pagar necesita un proveedor dado de alta. Darlo de alta crea una contraparte con el nombre y el RFC escritos dentro del XML de un tercero. O se rechaza la aprobación hasta que alguien dé de alta al proveedor, o `mnemosine review` te pregunta, y tu sí da de alta al proveedor, la cuenta por pagar y la póliza en una sola transacción.',
  'policy.unknown_vendor_on_approval.rationale':
    'Es la regla que ya sigue `bill inbox run`: no se crea ningún proveedor sin un acto explícito de una persona, y aprobar una póliza no es, por sí solo, aprobar datos maestros nuevos.',
  'policy.unknown_vendor_on_approval.why':
    'Algunos despachos dan de alta a propósito a cada proveedor antes de registrar nada; otros prefieren confirmar un proveedor nuevo mientras revisan su primera factura.',
  'policy.unknown_vendor_on_approval.what':
    'Por omisión rechazo la aprobación, no se contabiliza nada y te digo el comando que da de alta al proveedor. Con «preguntar», la revisión te pregunta, y sólo tu sí crea al proveedor.',
  'policy.unknown_vendor_on_approval.if_skipped':
    'Rechazo la aprobación hasta que el proveedor esté dado de alta.',
  'policy.unknown_vendor_on_approval.option.rechazar':
    'Rechazar la aprobación y nombrar el comando que da de alta al proveedor',
  'policy.unknown_vendor_on_approval.option.preguntar':
    'Preguntar en `mnemosine review` si se da de alta al proveedor; un no quiere decir rechazar',

  'policy.rep_payment_not_recorded.question':
    'Llega un complemento de pago (REP) y no hay un pago registrado que le corresponda: ¿qué pasa?',
  'policy.rep_payment_not_recorded.impact':
    'Decide si cargar un REP puede mover dinero por su cuenta. Crear el pago es lo que libera el IVA pendiente, porque la liberación cuelga de las aplicaciones del pago; pero también quiere decir que el sistema mueve el banco sin que una persona lo haya registrado.',
  'policy.rep_payment_not_recorded.rationale':
    'El REP es prueba documental de que el dinero ya se movió: trae la fecha y la forma de pago. Crear el pago lo hace pasar por la única puerta que además libera el IVA. Una tercera opción —contabilizar el efectivo directo, sin registro de pago— NO se ofrece a propósito: es lo que registra dos veces el movimiento del banco cuando el pago también se capturó a mano, y deja el IVA pendiente para siempre. No hay comportamiento anterior con el cual ser compatible, porque esta puerta nunca funcionó: un CFDI de tipo P moría con UNSUPPORTED_TYPE antes de llegar a contabilizarse.',
  'policy.rep_payment_not_recorded.why':
    'Cuando tu proveedor manda el complemento de una factura que pagaste, puedo tomarlo como el registro de ese pago o esperar a que alguien lo confirme. Los despachos que capturan los movimientos del banco a diario quieren confirmar; los que registran directo desde los CFDI quieren que lo tome.',
  'policy.rep_payment_not_recorded.what':
    'Con «crear_pago» registro el pago y lo aplico a las facturas que nombra el complemento, que es lo que me deja acreditar el IVA que estaba esperando, pero sólo cuando su forma de pago movió dinero: 02, 03, 04 o 28 contra el banco, 01 contra tu única caja. Con cualquier otra forma, o cuando tienes varias cuentas bancarias y el complemento no nombra cuál se movió, el complemento espera a una persona. Con «revision» archivo el complemento y te pregunto.',
  'policy.rep_payment_not_recorded.if_skipped':
    'Creo el pago. Si también capturas pagos a mano, dímelo; si no, podríamos terminar con el mismo pago dos veces.',
  'policy.rep_payment_not_recorded.option.crear_pago':
    'Crear el pago y aplicarlo a cada documento relacionado',
  'policy.rep_payment_not_recorded.option.revision':
    'Registrar el complemento y dejar el vínculo para que una persona lo confirme',

  'policy.rep_amount_tolerance.question':
    '¿Cuánta diferencia entre el complemento y el pago registrado sigue contando como redondeo?',
  'policy.rep_amount_tolerance.impact':
    'Se usa dos veces: para decidir si un pago capturado a mano es el mismo evento que el complemento, y para comparar el IVA que declara el complemento (ImpuestosDR) contra el prorrateo sobre la factura. Fuera de ella, el complemento va a revisión: casar un pago que no es el mismo acredita IVA por un importe distinto del que de verdad se pagó.',
  'policy.rep_amount_tolerance.rationale':
    'La comparación se hace por documento relacionado, no complemento contra pago, y el prorrateo del IVA ya liquida su remanente en la última parcialidad. Una diferencia mayor a un centavo no es redondeo: es otra parcialidad, otro tipo de cambio u otro pago.',
  'policy.rep_amount_tolerance.why':
    'Los complementos y tus propios registros rara vez difieren, pero cuando lo hacen importa si es un centavo de redondeo o un pago completamente distinto.',
  'policy.rep_amount_tolerance.what':
    'Dentro de la tolerancia los caso. Fuera de ella dejo el complemento para que lo revises.',
  'policy.rep_amount_tolerance.if_skipped':
    'Acepto un centavo.',
  'policy.rep_amount_tolerance.option.0_01':
    'Un centavo — sólo redondeo verdadero',
  'policy.rep_amount_tolerance.option.1_00':
    'Un peso',
  'policy.rep_amount_tolerance.option.0':
    'Coincidencia exacta o nada',

  'policy.rep_unknown_document.question':
    'El complemento nombra una factura que el sistema no tiene: ¿qué pasa con ese IVA?',
  'policy.rep_unknown_document.impact':
    'Sin la factura original no hay base para prorratear el IVA de esa parcialidad. Decide si el complemento espera en revisión hasta que una persona corre mnemosine rep reconcile, ya con su factura en el sistema, o si los documentos que conoce siguen como siempre y la parte y el IVA del desconocido nunca se registran desde este complemento.',
  'policy.rep_unknown_document.rationale':
    'Las descargas masivas del SAT llegan en desorden, así que un complemento que llega antes que su factura es normal, no excepcional. El IVA no se pierde: se queda pendiente, que es justo donde lo quiere el art. 5 fracc. III de la LIVA hasta que un documento lo ampare. Cuando el complemento SÍ trae ImpuestosDR, esa cifra se coteja contra el prorrateo sobre la factura original: si difieren más allá de la tolerancia, el complemento va a revisión en vez de liberar cualquiera de las dos cifras en silencio.',
  'policy.rep_unknown_document.why':
    'Los complementos suelen llegar antes que la factura a la que se refieren. Puedo dejar pendiente el traslado del impuesto hasta que aparezca la factura, o seguir sin él.',
  'policy.rep_unknown_document.what':
    'Por omisión dejo el complemento en revisión. Nada lo reintenta solo: cuando su factura ya está en el sistema, correr mnemosine rep reconcile lo liga.',
  'policy.rep_unknown_document.if_skipped':
    'Espero. No se pierde nada: el impuesto se queda donde estaba.',
  'policy.rep_unknown_document.option.esperar':
    'Esperar: todo el pago del complemento espera en revisión, con las facturas conocidas que paga, y no se traslada nada de su IVA',
  'policy.rep_unknown_document.option.postear_sin_iva':
    'Casar el efectivo y dejar el IVA sin trasladar, con un aviso',
  'policy.rep_unknown_document.option.preguntar':
    'Igual que «Esperar»: el complemento espera en revisión y no se pide importe de IVA. Se conserva para los despachos que ya la eligieron.',

  'policy.rep_voided_document.question':
    'Un pago de un complemento (REP) cubre una factura viva y otra que los libros anularon: ¿qué pasa?',
  'policy.rep_voided_document.impact':
    'Aplica a un complemento que la entidad emitió. Con «review» todo el pago espera a una persona, así que el IVA de la factura viva sigue como no cobrado hasta entonces. Con «post_live_documents» el pago se registra sólo por las facturas vivas y su IVA se libera; la parte de la factura anulada queda sin registrar, con un aviso guardado en el complemento.',
  'policy.rep_voided_document.rationale':
    'Un complemento se emite sólo cuando el dinero efectivamente se recibe (SAT, Guía de llenado del complemento para recepción de pagos, Apéndice 6, pregunta 11), así que uno que nombra una factura que los libros anularon los contradice, y sólo una persona puede decir cuál está mal; el ADR-0006 elige la opción que no registra sin revisión, como hace `rep_documento_desconocido` al esperar. Un despacho que contabiliza directo de los CFDI puede registrar los documentos vivos, cuyo IVA se causa cuando se cobra (LIVA arts. 1o.-B, 11 y 17).',
  'policy.rep_voided_document.why':
    'Cuando un movimiento de banco paga varias facturas y una de ellas está anulada o cancelada en los libros, o el complemento o los libros están mal. Unos despachos quieren aclararlo antes de registrar nada; otros quieren cobrar de una vez las facturas que sí siguen en pie.',
  'policy.rep_voided_document.what':
    'Por omisión mando todo el pago a revisión y nombro la factura anulada. Con «post_live_documents» cobro las facturas vivas, no aplico nada a la anulada y guardo un aviso que la nombra.',
  'policy.rep_voided_document.if_skipped':
    'Todo el pago va a revisión, nombrando la factura anulada.',
  'policy.rep_voided_document.option.review':
    'Revisión: detener todo el pago y nombrar la factura anulada',
  'policy.rep_voided_document.option.post_live_documents':
    'Registrar las facturas vivas y dejar la anulada sin registrar, con un aviso',

  'policy.rep_match_window_days.question':
    '¿Cuántos días de diferencia puede haber entre la fecha del complemento y la del pago registrado para que sigan siendo el mismo evento?',
  'policy.rep_match_window_days.impact':
    'Una ventana demasiado estrecha produce falsos negativos, y un falso negativo termina en un pago duplicado, que es justo el daño que el cotejo existe para evitar.',
  'policy.rep_match_window_days.rationale':
    'La fecha es una heurística de cotejo, no un hecho fiscal: lo que revisa el SAT son los importes y la cadena de parcialidades. Los pagos capturados a mano suelen llevar la fecha del estado de cuenta y no la fecha valor, y tres días cubren esa brecha sin abarcar dos parcialidades del mismo documento.',
  'policy.rep_match_window_days.why':
    'Tus registros y el complemento rara vez traen exactamente la misma fecha. ¿Qué tan separadas pueden estar antes de que deje de suponer que son el mismo pago?',
  'policy.rep_match_window_days.what':
    'Dentro de la ventana los considero el mismo evento y los vinculo en vez de crear un segundo pago.',
  'policy.rep_match_window_days.if_skipped':
    'Acepto tres días.',
  'policy.rep_match_window_days.option.0':
    'Exactamente el mismo día',
  'policy.rep_match_window_days.option.3':
    'Tres días naturales',
  'policy.rep_match_window_days.option.15':
    'Quince días, para captura mensual',

  'policy.prepaid_amortization_convention.question':
    'Un pago anticipado que empieza a mediados de mes: ¿el primer mes se devenga completo o sólo por los días que cubre?',
  'policy.prepaid_amortization_convention.impact':
    'Fija cada mes del calendario. Una póliza de seguro del 20 de marzo al 19 de marzo se devenga en 12 meses con una convención y en 13 con la otra, y el último mes del ejercicio cambia.',
  'policy.prepaid_amortization_convention.rationale':
    'Es lo que de verdad dice el postulado de devengación contable (NIF A-1, cap. 20) —el gasto pertenece al periodo que consumió el servicio— y es la única convención que mantiene el calendario atado a las fechas del contrato y no al calendario. Los despachos que prefieren meses completos por sencillez pueden decirlo aquí, pero el valor por omisión debe ser el correcto y no el fácil.',
  'policy.prepaid_amortization_convention.why':
    'Tu seguro empieza el día 20, no el 1. Por días se reparte en trece meses de calendario y por meses completos en doce, así que la elección cambia qué mes carga el gasto y qué muestra el último mes del año.',
  'policy.prepaid_amortization_convention.what':
    'Devengo los días que de verdad cubre cada mes.',
  'policy.prepaid_amortization_convention.if_skipped':
    'Devengo por días.',
  'policy.prepaid_amortization_convention.option.proporcional_dias':
    'Por días: el primer y el último mes sólo devengan los días cubiertos',
  'policy.prepaid_amortization_convention.option.meses_completos':
    'Meses completos: el mes inicial devenga completo y el último no',

  'policy.prepaid_amortization_missing_at_close.question':
    'Cerrar un mes con calendarios de pagos anticipados cuya amortización nunca se corrió: ¿avisar o rechazar?',
  'policy.prepaid_amortization_missing_at_close.impact':
    'Un calendario sin correr quiere decir que falta el gasto de ese mes y que el activo está sobreestimado por el mismo importe. Es exactamente la forma del defecto que este sistema ya corrigió para la depreciación. La misma respuesta rige los calendarios de ingreso diferido, cuyo mes sin correr deja el ingreso en el pasivo.',
  'policy.prepaid_amortization_missing_at_close.rationale':
    'Es la misma respuesta que el despacho ya tiene para la depreciación, y aquí la coherencia entre dos situaciones idénticas importa más que la elección misma: una lista de verificación en la que un devengo bloquea y el otro avisa no le enseña nada a nadie.',
  'policy.prepaid_amortization_missing_at_close.why':
    'Si un calendario nunca se corrió, al mes que estás cerrando le falta ese gasto y el pago anticipado está sobreestimado por el mismo importe; y lo firmarías de todos modos.',
  'policy.prepaid_amortization_missing_at_close.what':
    'Lo señalo en la lista de verificación del cierre y te dejo decidir.',
  'policy.prepaid_amortization_missing_at_close.if_skipped':
    'Aviso.',
  'policy.prepaid_amortization_missing_at_close.option.avisar':
    'Avisar: el punto de la lista de verificación se pone en rojo y el cierre sigue',
  'policy.prepaid_amortization_missing_at_close.option.bloquear':
    'Rechazar: el periodo no cierra hasta que se corra cada calendario',

  'policy.deferred_revenue_recognition_convention.question':
    'Ingreso cobrado por adelantado por un servicio que empieza a mitad de mes: ¿el primer mes se reconoce completo o sólo por los días que cubre?',
  'policy.deferred_revenue_recognition_convention.impact':
    'Fija cada mes de un calendario de ingreso diferido. Un contrato anual desde el 20 de marzo se reconoce en 13 meses por días y en 12 por meses completos, y el ingreso del ejercicio cambia.',
  'policy.deferred_revenue_recognition_convention.rationale':
    'El ingreso pertenece al periodo en que se presta el servicio (NIF D-1; NIIF 15 párr. 39). Por días, el primer y el último mes llevan sólo los días que cubre el contrato; por meses completos el primer mes se reconocería entero antes de prestarse, que es el lado menos prudente para un ingreso.',
  'policy.deferred_revenue_recognition_convention.why':
    'Tu contrato empieza el día 20, no el 1. Por días el ingreso se reparte en trece meses de calendario y por meses completos en doce, así que la elección cambia cuánto ingreso muestra el año.',
  'policy.deferred_revenue_recognition_convention.what':
    'Reconozco los días que cada mes cubre de verdad.',
  'policy.deferred_revenue_recognition_convention.if_skipped':
    'Reconozco por días.',
  'policy.deferred_revenue_recognition_convention.option.proporcional_dias':
    'Por días: el primer y el último mes reconocen sólo los días cubiertos',
  'policy.deferred_revenue_recognition_convention.option.meses_completos':
    'Meses completos: el mes de inicio se reconoce entero y el último no',

  'policy.prepaid_threshold_mxn.question':
    '¿Por encima de qué importe un gasto de varios periodos se difiere a pagos anticipados en vez de ir a gasto de una vez?',
  'policy.prepaid_threshold_mxn.impact':
    'Por debajo del umbral el importe completo pega en el mes en que se pagó; por encima, se crea un calendario y el gasto se reparte. `prepaid create` lee tu respuesta y se detiene por debajo de ella salvo que pases --force con un motivo. Al cargar, el clasificador de CFDI también compara contra tu respuesta: sólo ofrece diferir importes iguales o mayores (5,000 MXN hasta que respondas).',
  'policy.prepaid_threshold_mxn.rationale':
    'Importancia relativa (NIF A-4): una suscripción anual de 900 pesos partida en doce pólizas de 75 cuesta más en registro que la precisión que compra, y llena el calendario de renglones que nadie va a revisar. Cinco mil es el orden de magnitud en el que la división empieza a pagarse sola.',
  'policy.prepaid_threshold_mxn.why':
    'No toda suscripción anual vale la pena repartirla en doce meses; tú decides dónde está la línea.',
  'policy.prepaid_threshold_mxn.what':
    'Ofrezco diferir los gastos de varios periodos iguales o mayores a tu umbral (5,000 MXN por omisión) y mando a gasto el resto conforme llegan.',
  'policy.prepaid_threshold_mxn.if_skipped':
    'Uso 5,000 MXN.',
  'policy.prepaid_threshold_mxn.option.0':
    'Sin umbral: diferir todo gasto de varios periodos',
  'policy.prepaid_threshold_mxn.option.5000':
    '5,000 MXN',
  'policy.prepaid_threshold_mxn.option.20000':
    '20,000 MXN',
  // ---- MNE-001-325 part 2b: the texts a United States entity reads for this key ----
  'policy.prepaid_threshold_mxn.us.rationale':
    'La materialidad es criterio del despacho y no tengo una cifra oficial de EE. UU. para esta línea, así que no invento una: hasta que escribas la tuya en USD, te ofrezco diferir cada gasto de varios periodos y tú decides.',
  'policy.prepaid_threshold_mxn.us.impact':
    'Por debajo del umbral el importe completo va al mes en que se pagó; por encima, se crea un calendario y el gasto se reparte. `prepaid create` lee tu respuesta y se detiene por debajo de ella salvo que pases --force con un motivo. En la ingesta, el clasificador de CFDI ofrece el diferimiento en importes iguales o mayores, convirtiendo una línea en USD a la moneda del CFDI con el tipo de cambio de su día (en todo importe mientras no contestes).',
  'policy.prepaid_threshold_mxn.us.what':
    'Ofrezco diferir los gastos de varios periodos iguales o mayores a tu umbral (todos, mientras no contestes) y llevo a gasto el resto conforme llegan.',
  'policy.prepaid_threshold_mxn.us.if_skipped':
    'Ofrezco el diferimiento en cada gasto de varios periodos, sea cual sea su importe.',
  'policy.prepaid_threshold_mxn.us.option.0':
    'Aún sin umbral: ofrecer el diferimiento en cada gasto de varios periodos (escribe tu propia línea en USD)',
  // ---- end of MNE-001-325 part 2b ----

  'policy.benefit_accrual_wage_base.question':
    '¿Qué salario diario usa como base la provisión mensual de prestaciones?',
  'policy.benefit_accrual_wage_base.impact':
    'Fija el importe de cada devengo de aguinaldo, vacaciones y prima vacacional. El salario integrado es mayor que el nominal, así que la elección mueve la provisión —y la utilidad reportada— cada mes.',
  'policy.benefit_accrual_wage_base.rationale':
    'El salario nominal es la cifra que el despacho de verdad pactó y la que ya tiene la nómina. El SDI es una base de SEGURIDAD SOCIAL (LSS art. 27) hecha para calcular cuotas, y tomarlo prestado para un devengo de la NIF D-3 mete una convención fiscal en una cifra de información financiera. El despacho que lo quiera lo declara; el sistema no infla un pasivo por su cuenta.',
  'policy.benefit_accrual_wage_base.why':
    'El salario nominal y el integrado dan provisiones distintas, y las dos son defendibles. Sólo tu despacho sabe qué convención sigue.',
  'policy.benefit_accrual_wage_base.what':
    'Devengo las prestaciones sobre el salario diario nominal.',
  'policy.benefit_accrual_wage_base.if_skipped':
    'Uso el salario diario nominal.',
  'policy.benefit_accrual_wage_base.option.nominal':
    'Salario diario nominal — lo que dice el contrato',
  'policy.benefit_accrual_wage_base.option.integrado':
    'Salario diario integrado (SDI) — incluye las prestaciones que integra el art. 84 de la LFT',

  'policy.vacation_accrual_timing.question':
    '¿Cuándo se reconoce el pasivo de vacaciones?',
  'policy.vacation_accrual_timing.impact':
    'Decide si la provisión de vacaciones crece mes a mes o aparece completa en el aniversario laboral de cada empleado. El total anual es el mismo; la forma de once de los doce estados mensuales, no.',
  'policy.vacation_accrual_timing.rationale':
    'La NIF D-3 reconoce un beneficio a corto plazo conforme el empleado PRESTA el servicio, no cuando el derecho se vuelve exigible. Devengar en el aniversario concentra doce meses de costo en uno, que es justo la distorsión que la base de devengado existe para quitar. La alternativa sigue disponible porque el art. 76 de la LFT sí hace nacer el derecho en esa fecha, y algunos despachos informan con esa lectura.',
  'policy.vacation_accrual_timing.why':
    'La ley hace nacer el derecho en el aniversario; la norma contable lo reconoce conforme se gana. Las dos lecturas existen en la práctica.',
  'policy.vacation_accrual_timing.what':
    'Devengo las vacaciones en proporción al tiempo laborado, mes a mes.',
  'policy.vacation_accrual_timing.if_skipped':
    'Devengo en proporción.',
  'policy.vacation_accrual_timing.option.proporcional':
    'Mes a mes, en proporción al tiempo laborado',
  'policy.vacation_accrual_timing.option.aniversario':
    'Completo en el aniversario, cuando nace el derecho',

  'policy.monthly_ptu_accrual.question':
    '¿El despacho provisiona la PTU cada mes o sólo al cierre del ejercicio?',
  'policy.monthly_ptu_accrual.impact':
    'Una provisión mensual de PTU necesita una ESTIMACIÓN de la utilidad fiscal del año, que es un juicio. Provisionar sólo al cierre deja once meses sin el cargo y un duodécimo que lo lleva todo.',
  'policy.monthly_ptu_accrual.rationale':
    'Un devengo mensual de PTU descansa en la estimación de una cifra que no existirá hasta la declaración anual, y una provisión construida sobre una suposición es peor que una ausencia revelada: parece una medición. El despacho que tiene un pronóstico confiable la activa y se hace cargo de la estimación.',
  'policy.monthly_ptu_accrual.why':
    'La PTU es el 10 % de la utilidad fiscal (LFT art. 120) y esa utilidad no se conoce hasta que cierra el año. Estimarla cada mes es decisión de tu despacho, no mía.',
  'policy.monthly_ptu_accrual.what':
    'Registro la PTU al cierre del ejercicio, cuando ya se conoce la utilidad fiscal.',
  'policy.monthly_ptu_accrual.if_skipped':
    'La registro sólo al cierre del ejercicio.',
  'policy.monthly_ptu_accrual.option.no':
    'Sólo al cierre del ejercicio, cuando se conoce la utilidad fiscal',
  'policy.monthly_ptu_accrual.option.si':
    'Cada mes, sobre la utilidad fiscal estimada',

  'policy.aguinaldo_days_per_year.question':
    '¿Cuántos días de aguinaldo otorga el despacho por año de servicio?',
  'policy.aguinaldo_days_per_year.impact':
    'Lo leen dos cálculos. El finiquito (finiquito-calculator.ts) prorratea estos días por año sobre los días trabajados en el año de la baja. La provisión mensual de prestaciones (provisions-run.ts, `payroll accrue` y el cierre) devenga aguinaldo sobre ellos cada mes. Los dos comparan el valor contra el mínimo legal vigente a su fecha (LFT art. 87) y se niegan a calcular por debajo de él.',
  'policy.aguinaldo_days_per_year.rationale':
    'El art. 87 de la LFT fija quince días como piso, y un piso es la única cifra que el sistema puede suponer sin conocer el contrato. Lo que pase de ahí es una prestación que otorgó el patrón y debe declararse, nunca adivinarse.',
  'policy.aguinaldo_days_per_year.why':
    'La ley fija un mínimo de quince días; muchos despachos pagan más, y yo no puedo saber cuál es el tuyo.',
  'policy.aguinaldo_days_per_year.what':
    'Calculo el aguinaldo con los días por año que fijes, en proporción al tiempo laborado.',
  'policy.aguinaldo_days_per_year.if_skipped':
    'Uso el mínimo legal de quince días.',
  'policy.aguinaldo_days_per_year.option.15':
    '15 días — el mínimo legal (LFT art. 87)',
  'policy.aguinaldo_days_per_year.option.20':
    '20 días',
  'policy.aguinaldo_days_per_year.option.30':
    '30 días (un mes)',

  'policy.vacation_premium_pct.question':
    '¿Qué prima vacacional paga el despacho sobre los días de vacaciones ganados?',
  'policy.vacation_premium_pct.impact':
    'Se aplica igual al finiquito y a la provisión mensual de vacaciones.',
  'policy.vacation_premium_pct.rationale':
    'El mismo razonamiento que el aguinaldo: el art. 80 de la LFT fija el 25 % como piso, y el piso es la única cifra que es seguro suponer. Un despacho que paga más otorga una prestación, y una prestación se declara, no se infiere.',
  'policy.vacation_premium_pct.why':
    'La ley fija el 25 % como prima vacacional mínima; la tuya puede ser mayor.',
  'policy.vacation_premium_pct.what':
    'Aplico el 25 % sobre los días de vacaciones ganados.',
  'policy.vacation_premium_pct.if_skipped':
    'Uso el mínimo legal del 25 %.',
  'policy.vacation_premium_pct.option.0_25':
    '25 % — el mínimo legal (LFT art. 80)',
  'policy.vacation_premium_pct.option.0_50':
    '50 %',
  'policy.vacation_premium_pct.option.1_00':
    '100 %',

  'policy.usmo_isr_subsidy.question':
    'Para el ISR de la separación, ¿el ISR del último sueldo mensual ordinario (USMO) se toma bruto de tarifa, o neto del subsidio para el empleo?',
  'policy.usmo_isr_subsidy.impact':
    'El art. 96 LISR, en su párrafo de los pagos del art. 95, retiene el ISR de una prima de antigüedad o de una indemnización a una tasa: el ISR del último sueldo mensual ordinario entre ese sueldo. Lo lee el finiquito (finiquito-calculator.ts), cuyo ISR de la separación retiene la parte gravada a esa tasa. Neto del subsidio baja la tasa, así que se retiene menos.',
  'policy.usmo_isr_subsidy.rationale':
    'El art. 96 LISR, en su párrafo de los pagos del art. 95 (el antepenúltimo; el art. 172 RLISR descuenta de esos pagos la exención), divide «el impuesto correspondiente al último sueldo mensual ordinario» entre ese sueldo. El subsidio para el empleo es un crédito contra el ISR retenido, no impuesto causado, así que el impuesto que corresponde es el de la tarifa. Bruto es la lectura que eligió el dueño en MNE-001-373 (ADR-0006, decisión 1); neto del subsidio es la otra lectura, y retiene menos.',
  'policy.usmo_isr_subsidy.why':
    'La ley arma la tasa de la separación con el ISR del último sueldo mensual, y no dice si ese ISR resta el subsidio para el empleo. Lo decide tu despacho.',
  'policy.usmo_isr_subsidy.what':
    'Tomo el ISR del último sueldo mensual ordinario por la tarifa mensual, sin restar el subsidio, y el finiquito retiene la parte gravada de la separación a ese ISR entre el sueldo.',
  'policy.usmo_isr_subsidy.if_skipped':
    'Lo tomo bruto de tarifa, sin restar el subsidio.',
  'policy.usmo_isr_subsidy.option.gross_of_tariff':
    'El ISR del USMO por la tarifa mensual, sin restar el subsidio para el empleo',
  'policy.usmo_isr_subsidy.option.net_of_subsidy':
    'El ISR del USMO por la tarifa mensual, menos el subsidio para el empleo que tendría ese sueldo',

  'policy.usmo_days_per_month.question':
    '¿Cuántos días hacen el último sueldo mensual ordinario (USMO) de un finiquito: 30 o 30.4?',
  'policy.usmo_days_per_month.impact':
    'El USMO es el salario diario por estos días, y sobre él se arma el ISR de la separación del art. 96 LISR, en su párrafo de los pagos del art. 95. Lo lee el finiquito (finiquito-calculator.ts), que informa el USMO en su desglose, compara con él los pagos por separación y divide entre él. Con un salario diario de 300.00 el USMO es 9,000.00 a 30 días y 9,120.00 a 30.4.',
  'policy.usmo_days_per_month.rationale':
    'El art. 89 LFT divide un salario mensual entre treinta para obtener el salario diario, así que el sueldo mensual ordinario de un salario diario es ese salario × 30; el art. 96 LISR, en su párrafo de los pagos del art. 95, arma la tasa de la separación sobre ese sueldo. 30 es la lectura que eligió el dueño en MNE-001-373 (ADR-0006, decisión 1); 30.4 es la otra lectura, el mes con el que prorratean la tarifa mensual y el decreto del subsidio.',
  'policy.usmo_days_per_month.why':
    'La ley nombra el último sueldo mensual ordinario pero no dice cuántos días tiene un mes. Lo decide tu despacho.',
  'policy.usmo_days_per_month.what':
    'Calculo el USMO como salario diario × 30; el finiquito compara con él los pagos por separación y arma sobre él la tasa de retención.',
  'policy.usmo_days_per_month.if_skipped':
    'Uso 30 días.',
  'policy.usmo_days_per_month.option.30':
    'Salario diario × 30 (el art. 89 LFT divide un salario mensual entre treinta)',
  'policy.usmo_days_per_month.option.30_4':
    'Salario diario × 30.4 (el mes de la tarifa mensual)',

  'policy.separation_isr_usmo_comparison.question':
    'Para el ISR de la separación, ¿con qué se compara el último sueldo mensual ordinario (USMO) para elegir entre la tarifa mensual y la tasa del USMO: con el total pagado por la separación, o sólo con su parte gravada?',
  'policy.separation_isr_usmo_comparison.impact':
    'El art. 96 LISR, en su párrafo de los pagos del art. 95, retiene una prima de antigüedad o una indemnización al ISR del USMO entre el USMO, y aplica en su lugar la tarifa mensual cuando «los pagos» son inferiores al USMO. Lo lee el ISR de la separación del finiquito (separation-isr.ts). Cuando la parte gravada queda debajo del USMO y el total pagado no, comparar el total retiene a la tasa, más que la tarifa sobre la parte gravada sola.',
  'policy.separation_isr_usmo_comparison.rationale':
    'El art. 96 LISR aplica la tasa a «el ingreso total por este concepto» y pasa a la tarifa «Cuando los pagos por estos conceptos sean inferiores al último sueldo mensual ordinario»: la palabra es los pagos, así que el total pagado es la lectura literal, y, bruto de tarifa, nunca retiene de menos, porque la tasa media de la tarifa sube con el ingreso. Comparar sólo la parte gravada sigue al art. 172 RLISR, que descuenta del total del art. 95 la exención del art. 93 fr. XIII LISR, como arma el CFDI de nómina su IngresoAcumulable; es la otra práctica común. Es el valor conservador, por ADR-0006; lo retenido de más se acredita en el cálculo anual.',
  'policy.separation_isr_usmo_comparison.why':
    'La ley compara «los pagos» con el último sueldo mensual sin decir si cuenta su parte exenta. Comparar el total retiene más veces a la tasa del USMO; comparar sólo la parte gravada aplica más veces la tarifa mensual. Lo decide tu despacho.',
  'policy.separation_isr_usmo_comparison.what':
    'Comparo el total pagado por la separación con el USMO: debajo de él, la tarifa mensual sobre la parte gravada; si no, la tasa del USMO sobre la parte gravada.',
  'policy.separation_isr_usmo_comparison.if_skipped':
    'Comparo el total pagado.',
  'policy.separation_isr_usmo_comparison.option.total_payments':
    'El total pagado por la separación, con su parte exenta (los «pagos» literales del art. 96 LISR)',
  'policy.separation_isr_usmo_comparison.option.taxable_payments':
    'Sólo la parte gravada, después de la exención de 90 UMA (art. 172 RLISR)',

  'policy.cash_flow_method.question':
    '¿El estado de flujos de efectivo se presenta por el método indirecto o por el directo?',
  'policy.cash_flow_method.impact':
    'Decide la cara completa del estado. Antes de G1b el motor aceptaba un parámetro `method`, lo repetía en la respuesta y NUNCA cambiaba una cifra: cada llamada que pedía el método directo recibía el indirecto, rotulado como directo.',
  'policy.cash_flow_method.rationale':
    'La NIF B-2 permite los dos y la práctica mexicana presenta de forma abrumadora el indirecto: se deriva de los mismos saldos que ya tiene la balanza, mientras que el directo necesita que cada movimiento de efectivo se clasifique por concepto en el momento en que se registra. Ofrecer «directo» sobre datos que nunca se clasificaron para eso produciría un estado que se ve bien y no lo está.',
  'policy.cash_flow_method.why':
    'Los dos métodos presentan el mismo efectivo de forma distinta, y la presentación es una decisión del despacho, no un cálculo.',
  'policy.cash_flow_method.what':
    'Armo el estado por el método indirecto y lo rotulo así.',
  'policy.cash_flow_method.if_skipped':
    'Uso el método indirecto.',
  'policy.cash_flow_method.option.indirecto':
    'Indirecto: partir de la utilidad neta y ajustar por partidas que no son efectivo y por movimientos del capital de trabajo',
  'policy.cash_flow_method.option.directo':
    'Directo: cobros y pagos brutos por concepto (clientes, proveedores, empleados, impuestos)',

  'policy.cash_flow_cash_accounts.question':
    '¿Qué cuentas cuentan como «efectivo y equivalentes de efectivo» al cuadrar el estado de flujos de efectivo?',
  'policy.cash_flow_cash_accounts.impact':
    'El estado sólo quiere decir algo si su movimiento neto es igual al cambio real del efectivo, y para eso hay que saber qué cuentas SON efectivo. Antes de G1b la clasificación corría sobre nombres de cuenta comparados con ILIKE «%receivable%» y «%payable%» —en inglés, contra un catálogo de cuentas que este mismo producto siembra en español—, así que no casaba con nada y el capital de trabajo salía en cero.',
  'policy.cash_flow_cash_accounts.rationale':
    'El mapa de roles es la capa semántica que este sistema ya usa en todos lados para responder «qué cuenta es ésta»: sobrevive a renombres, traducciones y catálogos importados, que es justo lo que no hacen los nombres de cuenta. Comparar por nombre es como llegó aquí ese defecto.',
  'policy.cash_flow_cash_accounts.why':
    'Para cuadrar el estado de flujos de efectivo tengo que saber qué cuentas guardan el efectivo del que habla.',
  'policy.cash_flow_cash_accounts.what':
    'Tomo las cuentas mapeadas a los roles de banco y caja.',
  'policy.cash_flow_cash_accounts.if_skipped':
    'Uso el mapa de roles.',
  'policy.cash_flow_cash_accounts.option.rol':
    'Por rol: las cuentas que account_roles marca como banco y caja',
  'policy.cash_flow_cash_accounts.option.subtipo':
    'Por subtipo: cuentas de activo circulante marcadas expresamente como efectivo',
  'policy.cash_flow_cash_accounts.option.lista':
    'Una lista de códigos de cuenta que declara el despacho',

  'policy.cash_flow_mismatch.question':
    'Cuando el estado de flujos de efectivo no es igual al movimiento real del efectivo, ¿lo publico, nombro la diferencia o me niego?',
  'policy.cash_flow_mismatch.impact':
    'Un estado de flujos de efectivo que no cuadra con el efectivo es el único estado financiero cuyo error se puede probar desde fuera: cualquiera lo puede comparar contra el banco. Absorber el residuo en un renglón esconde justo lo que el lector habría detectado.',
  'policy.cash_flow_mismatch.rationale':
    'Negarse dejaría al despacho sin un estado que puede necesitar para un plazo de presentación, y el silencio es como se firma un estado equivocado. Nombrar el residuo mantiene el documento utilizable y pone la discrepancia donde la va a ver quien lo prepara, y el auditor.',
  'policy.cash_flow_mismatch.why':
    'El estado derivado y el movimiento real del efectivo pueden no coincidir. Es el único estado financiero que cualquiera puede revisar contra tu banco, así que si la diferencia se dice o se entierra lo decides tú, no yo.',
  'policy.cash_flow_mismatch.what':
    'Publico el estado y digo la diferencia contra el efectivo real, con su importe.',
  'policy.cash_flow_mismatch.if_skipped':
    'Lo publico y nombro la diferencia.',
  'policy.cash_flow_mismatch.option.avisar':
    'Publicarlo con la diferencia dicha y cuantificada',
  'policy.cash_flow_mismatch.option.bloquear':
    'Negarse a emitir el estado hasta que cuadre',
  'policy.cash_flow_mismatch.option.silencio':
    'Publicar el neto calculado sin contrastarlo',

  'policy.diot_default_operation_type.question':
    'Un proveedor nacional sin tipo de operación declarado: ¿con cuál lo reporta la DIOT?',
  'policy.diot_default_operation_type.impact':
    'La DIOT reporta a cada proveedor con un tipo de operación. Para un proveedor nacional el catálogo 2025 ofrece 02 enajenación de bienes, 03 servicios profesionales, 06 uso o goce temporal de bienes, 08 importación por transferencia virtual y 85 otros. Es por PROVEEDOR, no por factura, así que un valor por omisión equivocado está mal todos los meses hasta que alguien lo corrige. Los proveedores extranjeros tienen su propia clave, diot_default_operation_type_foreign.',
  'policy.diot_default_operation_type.rationale':
    'SAT, Instructivo para el armado del archivo de carga masiva DIOT (Enero 2025), §3.1: 85 «Otros» es la clave residual para un proveedor nacional cuya operación no es una de las específicas (02 bienes, 03 servicios profesionales, 06 uso de bienes, 08 importación por transferencia virtual). El mayor no sabe si un proveedor sin declarar vendió bienes o servicios, así que afirmar 02, 03 o 06 por omisión pondría una afirmación concreta a tu nombre; 85 sólo afirma que no se capturó una clave específica, y cada proveedor que la toma se lista para que se afinen los que importan. 08 no se ofrece como valor por omisión: exige un pedimento aduanal y no puede ser una respuesta general. Negarse bloquearía una declaración mensual por una clasificación que no cambia el impuesto.',
  'policy.diot_default_operation_type.why':
    'El formato clasifica a cada proveedor por el tipo de operación que tienes con él; los que llevan una clave específica me los tienes que decir.',
  'policy.diot_default_operation_type.what':
    'Reporto con 85 a los proveedores nacionales sin tipo declarado, y los listo para que afines los que importan.',
  'policy.diot_default_operation_type.if_skipped':
    'Uso 85 y te digo qué proveedores la tomaron.',
  'policy.diot_default_operation_type.option.85':
    'Otros (85) — la clave residual que da el catálogo',
  'policy.diot_default_operation_type.option.02':
    'Enajenación de bienes (02)',
  'policy.diot_default_operation_type.option.03':
    'Servicios profesionales (03)',
  'policy.diot_default_operation_type.option.06':
    'Uso o goce temporal de bienes (06)',
  'policy.diot_default_operation_type.option.bloquear':
    'Ninguno: negarse a armar la DIOT hasta que cada proveedor declare uno',

  'policy.diot_default_operation_type_foreign.question':
    'Un proveedor extranjero sin tipo de operación declarado: ¿con cuál lo reporta la DIOT?',
  'policy.diot_default_operation_type_foreign.impact':
    'Para un proveedor extranjero (tipo de tercero 05) el catálogo de la DIOT 2025 sólo acepta 02 enajenación de bienes, 03 servicios profesionales y 07 importación de bienes o servicios. 85 y 06 no se aceptan, así que el valor por omisión nacional no se puede reutilizar para ellos.',
  'policy.diot_default_operation_type_foreign.rationale':
    'SAT, Instructivo para el armado del archivo de carga masiva DIOT (Enero 2025), §3.1 limita a un proveedor extranjero a 02, 03 y 07. Según el art. 24 de la LIVA (frac. I–V), introducir bienes, o adquirir o usar en México intangibles o servicios que presta un no residente, es una IMPORTACIÓN, así que 07 es la clave que describe lo que hizo la entidad en el caso habitual, y coincide con las casillas de importación donde el archivo ya pone ese IVA. 02 y 03 siguen disponibles para un despacho cuyos proveedores extranjeros se describan mejor así; un proveedor distinto declara su propia clave.',
  'policy.diot_default_operation_type_foreign.why':
    'Los proveedores extranjeros no pueden usar la clave nacional «otros», y el archivo se rechaza si la llevan.',
  'policy.diot_default_operation_type_foreign.what':
    'Reporto con 07 a los proveedores extranjeros sin tipo declarado, y los listo.',
  'policy.diot_default_operation_type_foreign.if_skipped':
    'Uso 07 y te digo qué proveedores la tomaron.',
  'policy.diot_default_operation_type_foreign.option.07':
    'Importación de bienes o servicios (07)',
  'policy.diot_default_operation_type_foreign.option.03':
    'Servicios profesionales (03)',
  'policy.diot_default_operation_type_foreign.option.02':
    'Enajenación de bienes (02)',
  'policy.diot_default_operation_type_foreign.option.block':
    'Ninguno: negarse a armar la DIOT hasta que cada proveedor extranjero declare uno',

  'policy.diot_third_party_without_rfc.question':
    'Un proveedor con RFC faltante, inválido o genérico al armar la DIOT: ¿negarse o reportarlo como global?',
  'policy.diot_third_party_without_rfc.impact':
    'La DIOT identifica a cada proveedor nacional por su RFC. Hoy el sistema detecta un RFC VACÍO y nada más: ni uno mal formado ni el genérico XAXX010101000, que es precisamente el valor que convierte a un proveedor real en uno anónimo en la declaración.',
  'policy.diot_third_party_without_rfc.rationale':
    'El tipo 15 existe para las ventas genuinas al público en general, no como cajón para proveedores cuyo RFC nadie capturó. Usarlo así presenta una declaración que dice que esas operaciones no tuvieron una contraparte identificable, lo cual es una afirmación sobre tus libros y no una elección de formato; y es justo el tipo de cosa que la autoridad cruza contra las declaraciones de los propios proveedores.',
  'policy.diot_third_party_without_rfc.why':
    'Un proveedor sin RFC válido no se puede identificar en la declaración, y la alternativa a detenerse es declarar que esas compras no tuvieron una contraparte conocida.',
  'policy.diot_third_party_without_rfc.what':
    'Me niego a armar la DIOT y nombro a los proveedores cuyo RFC falta, está mal formado o es genérico.',
  'policy.diot_third_party_without_rfc.if_skipped':
    'Me niego y los nombro.',
  'policy.diot_third_party_without_rfc.option.bloquear':
    'Negarse a armarla y nombrar a los proveedores',
  'policy.diot_third_party_without_rfc.option.declarar_global':
    'Reportarlos con el tipo 15 (global, público en general)',

  'policy.diot_exempt_vat_and_base.question':
    '¿Cómo se reportan los actos exentos cuando el documento de origen no traía su base?',
  'policy.diot_exempt_vat_and_base.impact':
    'La DIOT declara el VALOR de los actos, no sólo el impuesto. Un renglón exento no trae importe de impuesto y, hasta ahora, el lector lo descartaba por completo: un nodo exento de CFDI 4.0 tiene TipoFactor="Exento" y no tiene Importe, así que se tiraba en silencio.',
  'policy.diot_exempt_vat_and_base.rationale':
    'La actividad exenta no es la ausencia de una operación: es una operación que la DIOT quiere contada, y subestimarla subestima el total que la autoridad concilia contra tu declaración de IVA. Derivarla del subtotal acierta tan seguido que es peligroso: se rompe en silencio en cualquier renglón que mezcle conceptos exentos y gravados. La base se captura al cargar: cada renglón de la cuenta por pagar guarda como valor de los actos la Base que su CFDI declaró en el traslado de IVA, así que exigirla es exigir algo que el documento ya dijo. Una Base que el CFDI omitió se queda desconocida —nunca se rellena a partir de un importe—, y lo mismo la base de cada renglón armado desde la póliza aprobada cuando algún concepto de ese CFDI la omitió; a las cuentas por pagar registradas antes de que existiera la captura también les falta.',
  'policy.diot_exempt_vat_and_base.why':
    'Las compras exentas cuentan igual en la declaración, y son aquellas cuyo importe el sistema tiraba sin decírselo a nadie.',
  'policy.diot_exempt_vat_and_base.what':
    'Me detengo y nombro los documentos cuya base exenta se desconoce, en vez de adivinarla.',
  'policy.diot_exempt_vat_and_base.if_skipped':
    'Exijo la base y nombro lo que falta.',
  'policy.diot_exempt_vat_and_base.option.exigir_base':
    'Exigir la base: negarse a reportar un periodo con renglones exentos cuyo valor se desconoce',
  'policy.diot_exempt_vat_and_base.option.derivar_del_subtotal':
    'Derivarla del subtotal del renglón',
  'policy.diot_exempt_vat_and_base.option.omitir_y_avisar':
    'Dejar fuera esos renglones y listarlos',

  'policy.diot_creditable_iva_proportion.question':
    '¿Esta entidad acredita su IVA con la proporción del art. 5 frac. V de la LIVA?',
  'policy.diot_creditable_iva_proportion.impact':
    'El formato de carga masiva de la DIOT 2025 divide el IVA acreditable de cada proveedor en dos casillas: el IVA ligado EXCLUSIVAMENTE a actividades gravadas y el IVA al que se aplicó una proporción porque la entidad también tiene actividades exentas o no objeto. El mayor acredita cada peso de IVA pagado; todavía no calcula esa proporción.',
  'policy.diot_creditable_iva_proportion.rationale':
    'El art. 5 frac. V de la LIVA sólo exige la proporción cuando el contribuyente también realiza actividades exentas o no objeto; un despacho cuyas actividades están todas gravadas acredita el IVA completo, y eso es justo lo que el mayor ya registra en iva_acreditable. Declararlo en la casilla de exclusivamente gravadas (instructivo DIOT del SAT, Enero 2025, §3.3) mantiene el archivo igual a los libros y a la declaración mensual de IVA. La DIOT rechaza este valor por omisión cuando el mayor muestra ingresos exentos en el ejercicio (cuentas mapeadas al agrupador 401.07–401.09), y una entidad que aplica la proporción debe responder «block»: las casillas proporcionales todavía no se calculan aquí, y un factor que nadie calculó no se declara.',
  'policy.diot_creditable_iva_proportion.why':
    'Sólo tú sabes si la entidad también tiene actividades exentas, y eso decide en qué casilla de la DIOT va su IVA acreditable.',
  'policy.diot_creditable_iva_proportion.what':
    'Declaro todo el IVA pagado como ligado exclusivamente a actividades gravadas, y me detengo si el mayor muestra ingresos exentos.',
  'policy.diot_creditable_iva_proportion.if_skipped':
    'Lo declaro como exclusivamente gravado y te lo recuerdo en cada DIOT; responde «block» si la entidad aplica la proporción.',
  'policy.diot_creditable_iva_proportion.option.taxed_only':
    'No: todas las actividades están gravadas, así que todo el IVA pagado va a la casilla de exclusivamente gravadas',
  'policy.diot_creditable_iva_proportion.option.block':
    'Sí: negarse a generar el archivo de carga masiva hasta que exista el tratamiento proporcional (captura en el portal)',

  'policy.efirma_sealing_e_accounting.question':
    '¿El sistema sella los archivos del Anexo 24 con tu e.firma, o los sellas tú?',
  'policy.efirma_sealing_e_accounting.impact':
    'Sellar quiere decir que este software carga y usa la llave privada del contribuyente. Los archivos que produce son una declaración ante la autoridad fiscal firmada a tu nombre.',
  'policy.efirma_sealing_e_accounting.rationale':
    'La e.firma es el contribuyente firmando, no el software. Producir el archivo y firmarlo son actos distintos y corresponden a manos distintas: este sistema arma el XML, te muestra lo que contiene y se detiene. La bóveda existe para las credenciales que el sistema de verdad necesita; la firma de una declaración no es una de ellas. Los despachos que decidan otra cosa pueden decirlo aquí, y entonces cada descifrado queda en bitácora; pero por omisión tu llave nunca entra a este proceso.',
  'policy.efirma_sealing_e_accounting.why':
    'Sellar un archivo del Anexo 24 quiere decir que este software usa tu llave privada para firmar una declaración a tu nombre. No es un detalle técnico que yo pueda suponer por ti: es tu firma.',
  'policy.efirma_sealing_e_accounting.what':
    'Armo el XML sin sellar y te lo entrego; el sellado y el envío son tuyos.',
  'policy.efirma_sealing_e_accounting.if_skipped':
    'Nunca sello: tu llave no entra a este proceso.',
  'policy.efirma_sealing_e_accounting.option.nunca_sellar_en_el_sistema':
    'Nunca: el sistema produce el XML sin sellar y tú lo sellas y lo envías',
  'policy.efirma_sealing_e_accounting.option.sellar_con_custodia':
    'Sellar aquí, con la llave guardada en la bóveda de credenciales y cada uso en bitácora',

  'policy.anexo24_account_without_grouping_code.question':
    'Generar el catálogo del Anexo 24 con cuentas sin código agrupador: ¿negarse o emitirlas?',
  'policy.anexo24_account_without_grouping_code.impact':
    'El nodo CtaCatalogo exige CodigoAgrupador en cada cuenta. Una cuenta sin él o se queda fuera del archivo —y la balanza hace referencia a una cuenta que el catálogo no declara— o entra vacía y el XSD la rechaza.',
  'policy.anexo24_account_without_grouping_code.rationale':
    'Emitir un catálogo incompleto es peor que no emitir ninguno: la balanza que se presenta después hace referencia a cuentas que el catálogo nunca declaró, y esa incongruencia es justo lo que la autoridad valida entre declaraciones. Detenerse cuesta una sesión de mapeo; presentar un catálogo que contradice la balanza cuesta un rechazo con el plazo ya vencido.',
  'policy.anexo24_account_without_grouping_code.why':
    'Cada cuenta del archivo necesita su código agrupador del SAT, y puedo detenerme y decirte cuáles faltan o entregarte un catálogo que no coincide con la balanza que vas a presentar después.',
  'policy.anexo24_account_without_grouping_code.what':
    'Me niego a generar y nombro las cuentas a las que les falta su código agrupador.',
  'policy.anexo24_account_without_grouping_code.if_skipped':
    'Me niego y las nombro.',
  'policy.anexo24_account_without_grouping_code.option.bloquear':
    'Negarse a generar hasta que cada cuenta lleve su código agrupador',
  'policy.anexo24_account_without_grouping_code.option.omitir_y_avisar':
    'Dejarlas fuera del archivo y listarlas',
  'policy.anexo24_voucher_money_without_trace.question':
    'Una póliza mueve dinero del banco sin un pago registrado detrás (una comisión, intereses, una nómina, un traspaso entre cuentas propias): ¿qué hacen las pólizas del Anexo 24?',
  'policy.anexo24_voucher_money_without_trace.impact':
    'Decide si `e-accounting voucher generate` entrega un mes con esos asientos. «block» rechaza el archivo (código 4) y nombra cada póliza hasta que se capture un pago con su rastro. «warn» lo entrega sin nodo de pago y nombra cada póliza. Ninguna toca el mayor. Declarar un nodo OtrMetodoPago no se ofrece: el XSD exige su Benef y su RFC, y sin un pago registrado el mayor no tiene ninguno de los dos, así que se inventarían.',
  'policy.anexo24_voucher_money_without_trace.rationale':
    'En PolizasPeriodo 1.3 (Anexo 24 de la RMF) los nodos Cheque, Transferencia y OtrMetodoPago son opcionales y cada uno «se convierte en requerido» cuando hay una salida o entrada de recursos por ese método; Transferencia también es requerido en toda transacción entre cuentas propias del contribuyente (la documentación del XSD de cada nodo). Sin un pago registrado el sistema no sabe cuál de esos casos es el asiento, y un archivo al que le falta un nodo requerido es contabilidad incompleta (CFF 28-IV). Por eso, por omisión, se rechaza y se nombra la póliza. Un despacho cuyos asientos sin rastro son cargos del banco que ningún instrumento movió puede contestar «warn».',
  'policy.anexo24_voucher_money_without_trace.why':
    'Las comisiones e intereses del banco mueven dinero que ningún cheque ni transferencia tuya movió. Si tu despacho presenta esas pólizas sin nodo de pago o captura antes un pago, es criterio tuyo.',
  'policy.anexo24_voucher_money_without_trace.what':
    'Aplico tu respuesta a cada póliza que mueve dinero del banco sin un pago registrado, y siempre nombro cada una.',
  'policy.anexo24_voucher_money_without_trace.if_skipped':
    'Rechazo el archivo y nombro cada póliza.',
  'policy.anexo24_voucher_money_without_trace.option.block':
    'Rechazar el archivo hasta que cada una tenga un pago registrado con su rastro',
  'policy.anexo24_voucher_money_without_trace.option.warn':
    'Entregar el archivo sin nodo de pago y listar las pólizas',

  'policy.chart_parent_child_coherence.question':
    '¿Una subcuenta puede estar en una sección de los estados distinta de la de su cuenta padre?',
  'policy.chart_parent_child_coherence.impact':
    'Hoy nada ata una cuenta hija a su padre, así que una cuenta de gasto puede colgar de un activo y todos los estados siguen sumando: el importe simplemente aparece en la sección equivocada de un documento que alguien firma. Medido sobre los 80 pares padre-hija que siembra este producto, exigir la MISMA CATEGORÍA fallaría once veces (1200 «Activo Fijo» es non_current_assets bajo 1000 «Activo», que es current_assets, y eso es contabilidad correcta); exigir la misma SECCIÓN se cumple en los 80. Por eso la igualdad no se ofrece: rechazaría el catálogo que el propio producto trae.',
  'policy.chart_parent_child_coherence.rationale':
    'Una cifra en la sección equivocada de un estado firmado no se detecta más adelante: el estado cuadra de cualquier modo. Negarse cuesta una cuenta corregida en el momento en que alguien ya está mirando el catálogo; dejarla pasar cuesta encontrarla en una declaración. Una cuenta sin fs_category en ninguno de los dos lados NO se juzga: la importación del SAT la deja vacía en los dos lados de cada arista que crea, y una regla que leyera la ausencia como falta detendría a un despacho que migra su propio catálogo.',
  'policy.chart_parent_child_coherence.why':
    'Tu catálogo ya tiene padres e hijas, y puedo mantener una subcuenta dentro de la sección de su padre o dejarte ponerla donde el catálogo la necesite.',
  'policy.chart_parent_child_coherence.what':
    'Rechazo una subcuenta cuya categoría cae en una sección distinta de la de su padre, y nombro a las dos.',
  'policy.chart_parent_child_coherence.if_skipped':
    'La rechazo y nombro los dos lados.',
  'policy.chart_parent_child_coherence.option.exigir_misma_seccion':
    'Rechazar la cuenta: una subcuenta se queda en la sección de su padre',
  'policy.chart_parent_child_coherence.option.advertir_misma_seccion':
    'Nombrarla y dejarla pasar',
  'policy.chart_parent_child_coherence.option.sin_regla':
    'Sin regla: el catálogo es asunto del despacho',

  'policy.anexo24_levels_to_report.question':
    '¿Qué niveles del catálogo entran en el catálogo del Anexo 24?',
  'policy.anexo24_levels_to_report.impact':
    'El archivo declara la jerarquía con SubCtaDe y Nivel. Presentar sólo los niveles superiores esconde el detalle que la autoridad usa para seguir una póliza; presentarlo todo expone un catálogo que puede traer cuentas analíticas internas.',
  'policy.anexo24_levels_to_report.rationale':
    'El catálogo es el mapa contra el que la autoridad lee la balanza y las pólizas, así que una cuenta que aparece en cualquiera de las dos tiene que aparecer aquí. Recortarlo crea referencias que el archivo no puede resolver, y la jerarquía es precisamente lo que SubCtaDe existe para llevar.',
  'policy.anexo24_levels_to_report.why':
    'El archivo tiene que declarar la jerarquía de tu catálogo, y qué tan hondo llega decide si una declaración posterior puede hacer referencia a una cuenta que este catálogo nunca mencionó.',
  'policy.anexo24_levels_to_report.what':
    'Incluyo el catálogo completo con su estructura de padres e hijas.',
  'policy.anexo24_levels_to_report.if_skipped':
    'Incluyo todas las cuentas con su jerarquía.',
  'policy.anexo24_levels_to_report.option.jerarquia_completa':
    'Todas las cuentas, con su padre y su nivel',
  'policy.anexo24_levels_to_report.option.hasta_nivel_2':
    'Sólo rubros y cuentas de primer nivel',
  'policy.anexo24_levels_to_report.option.las_que_se_mueven':
    'Sólo las cuentas con movimiento contabilizado, más sus padres',

  'policy.grouping_code_gate_scope.question':
    '¿Qué cuentas tienen que llevar código agrupador del SAT antes de poder presentar la contabilidad?',
  'policy.grouping_code_gate_scope.impact':
    'Decide a quién acusa la compuerta. Hoy filtra por account_level <= 2, lo que en un catálogo real reportó 43 faltantes, de los cuales 42 eran cuentas sin ningún movimiento, mientras que la única cuenta que SÍ se había movido sin código agrupador no se reportó. Falla en las dos direcciones.',
  'policy.grouping_code_gate_scope.rationale':
    'Lo que lee el SAT es la balanza y las pólizas, así que una cuenta que nunca se movió no puede agrupar mal nada. Acusar al catálogo completo entierra la única cuenta que importa bajo decenas que no importan, que es justo como una compuerta deja de leerse.',
  'policy.grouping_code_gate_scope.why':
    'Un catálogo de cuentas siempre tiene renglones a los que nadie contabiliza nunca. Avisarte de ellos es ruido, y el ruido es como un aviso deja de leerse; pero la cuenta que SÍ se movió y no tiene código agrupador es una declaración que no puedes presentar.',
  'policy.grouping_code_gate_scope.what':
    'Sólo señalo las cuentas que de verdad se movieron en el periodo que se presenta.',
  'policy.grouping_code_gate_scope.if_skipped':
    'Señalo las cuentas con movimiento.',
  'policy.grouping_code_gate_scope.option.cuentas_con_movimientos':
    'Sólo las cuentas con movimiento contabilizado en el periodo',
  'policy.grouping_code_gate_scope.option.todas_las_de_detalle':
    'Todas las cuentas de detalle, con o sin movimiento',
  'policy.grouping_code_gate_scope.option.todas':
    'Todas las cuentas del catálogo',

  'policy.grouping_code_missing_at_close.question':
    'Cerrar un mes con cuentas que se movieron y no tienen código agrupador del SAT: ¿avisar o rechazar?',
  'policy.grouping_code_missing_at_close.impact':
    'Sin código agrupador esas cuentas no pueden entrar en el catálogo del Anexo 24, así que la declaración de ese mes es imposible hasta que alguien las mapee.',
  'policy.grouping_code_missing_at_close.rationale':
    'El cierre es un acto contable y el código agrupador es un requisito de la declaración: bloquear los libros por un catálogo fiscal confunde dos obligaciones con plazos distintos. El aviso es lo que te da los días entre el cierre y la presentación para arreglarlo.',
  'policy.grouping_code_missing_at_close.why':
    'Cerrar el mes y presentarlo al SAT son dos plazos distintos, y una cuenta sin mapear sólo rompe el segundo; así que es razonable que quieras cerrar de todos modos y mapear antes de presentar.',
  'policy.grouping_code_missing_at_close.what':
    'Pongo el punto en rojo en la lista de verificación del cierre, con las cuentas, y dejo que el cierre siga.',
  'policy.grouping_code_missing_at_close.if_skipped':
    'Aviso y las nombro.',
  'policy.grouping_code_missing_at_close.option.avisar':
    'Avisar: el punto de la lista de verificación se pone en rojo y el cierre sigue',
  'policy.grouping_code_missing_at_close.option.bloquear':
    'Negarse a cerrar hasta que cada cuenta con movimiento esté mapeada',

  'policy.grouping_code_outside_catalog.question':
    'Un código agrupador que no está en el catálogo oficial del SAT de ese año: ¿aceptar o rechazar?',
  'policy.grouping_code_outside_catalog.impact':
    'La autoridad revisa el catálogo c_CodAgrup, así que un código válido en 2022 puede no serlo en 2026, y una declaración se valida contra el catálogo vigente en su ejercicio.',
  'policy.grouping_code_outside_catalog.rationale':
    'Un código agrupador inválido no falla aquí: falla en el SAT, después de que el archivo se selló con la e.firma y se envió, cuando el plazo ya corrió. Detectarlo al capturar cuesta un mensaje; detectarlo en la autoridad fiscal cuesta una declaración rechazada.',
  'policy.grouping_code_outside_catalog.why':
    'El SAT publica y revisa este catálogo, así que un código que era correcto hace dos años puede estar mal hoy; y el archivo sólo se rechaza después de que ya lo sellaste y lo enviaste.',
  'policy.grouping_code_outside_catalog.what':
    'Rechazo un código agrupador que no esté en el catálogo vigente de ese año, y digo cuál es.',
  'policy.grouping_code_outside_catalog.if_skipped':
    'Rechazo los códigos fuera del catálogo.',
  'policy.grouping_code_outside_catalog.option.rechazar':
    'Rechazar: el código tiene que existir en el catálogo vigente',
  'policy.grouping_code_outside_catalog.option.avisar':
    'Aceptarlo y avisar',

  'policy.anexo24_trial_balance_opening_balance.question':
    '¿De dónde sale el saldo inicial de la balanza de comprobación del Anexo 24?',
  'policy.anexo24_trial_balance_opening_balance.impact':
    'El SAT recalcula SaldoIni + Debe − Haber = SaldoFin sobre la balanza presentada. Hoy el saldo inicial sólo lo siembra el cierre DURO, así que una entidad que sólo hace cierres blandos presentaría ceros en todas las cuentas: una declaración sellada de que la empresa abrió el mes en nada.',
  'policy.anexo24_trial_balance_opening_balance.rationale':
    'El mayor ya tiene la respuesta y la capa de informes ya sabe cómo pedirla, así que derivarlo cuesta una consulta y es verdad sea cual sea el estado del periodo. Exigir un cierre duro haría depender una obligación de presentación de una ceremonia contable interna que la ley no menciona.',
  'policy.anexo24_trial_balance_opening_balance.why':
    'Tu saldo inicial sólo se guarda cuando un periodo se cierra en duro, y la declaración lo necesita cada mes; así que o lo tomo del mayor o me niego a armar la balanza.',
  'policy.anexo24_trial_balance_opening_balance.what':
    'Derivo el saldo inicial de todo lo contabilizado antes del periodo, sea cual sea su estado de cierre.',
  'policy.anexo24_trial_balance_opening_balance.if_skipped':
    'Lo derivo del mayor.',
  'policy.anexo24_trial_balance_opening_balance.option.derivar_del_mayor':
    'Derivarlo del mayor: sumar todo lo contabilizado antes de que empiece el periodo',
  'policy.anexo24_trial_balance_opening_balance.option.exigir_cierre_duro':
    'Exigir un cierre duro: negarse a armar la balanza sin un saldo inicial sembrado',

  'policy.opening_balance_load_mode.question':
    'Cuando se carga la balanza de apertura del Anexo 24, ¿se contabiliza o se deja como borrador?',
  'policy.opening_balance_load_mode.impact':
    'Contabilizar pone la apertura en el mayor en el mismo acto, después del --dry-run y el --yes. Un borrador la deja fuera del mayor hasta que alguien corre `entry post` sobre ella, para que una segunda persona la revise antes; sus renglones y su fecha no se pueden editar, porque mover la fecha dejaría que una segunda carga duplicara cada saldo.',
  'policy.opening_balance_load_mode.rationale':
    'La carga ya muestra el informe completo con --dry-run y pregunta antes de escribir, y la comprobación al centavo la compara después contra el origen. Un borrador añade un segundo paso que sólo se paga cuando otra persona revisa la apertura antes de aplicarla.',
  'policy.opening_balance_load_mode.why':
    'Algunos despachos quieren que una segunda persona mire la apertura migrada antes de que llegue al mayor; otros la cargan ellos mismos.',
  'policy.opening_balance_load_mode.what':
    'Contabilizo la apertura cuando se confirma la carga, o dejo un borrador bloqueado para `entry post`.',
  'policy.opening_balance_load_mode.if_skipped':
    'La contabilizo.',
  'policy.opening_balance_load_mode.option.contabilizar':
    'Contabilizarla: la apertura queda en el mayor en cuanto se confirma la carga',
  'policy.opening_balance_load_mode.option.borrador':
    'Dejar un borrador: `entry post` lo aplica después de una revisión',

  'policy.census_cfdi_types.question':
    '¿Qué tipos de CFDI del censo del SAT cuentan para la completitud al cierre?',
  'policy.census_cfdi_types.impact':
    'El censo del SAT lista todos los CFDI emitidos y recibidos: ingreso (I), egreso (E), pago (P), nómina (N) y traslado (T). Se guardan todos los tipos; esto decide cuáles reporta como faltantes la revisión de completitud cuando no están contabilizados. Añadir N compara la nómina que la entidad timbró con la que contabilizó.',
  'policy.census_cfdi_types.rationale':
    'Decisión del dueño del 2026-09-26 en la issue 312: la nómina y los traslados no salen como faltantes por omisión. I, E y P son los CFDI que soportan los asientos de ingresos, compras y su cobro o pago (CFF art. 29 y 29-A; LISR art. 27 fr. III; LIVA art. 5 fr. II). Un CFDI de nómina (N, LISR art. 99 fr. III) soporta un gasto que el módulo de nómina contabiliza en conjunto, no un asiento por recibo, y un CFDI de traslado (T) ampara mercancía en tránsito sin contraprestación, así que ninguno corresponde uno a uno con un documento contabilizado. Un despacho que también concilia su nómina timbrada elige N.',
  'policy.census_cfdi_types.why':
    'El SAT también lista recibos de nómina y documentos de traslado. Hay despachos que los cotejan con los libros y otros que no.',
  'policy.census_cfdi_types.what':
    'Cuento los CFDI de los tipos que elijas cuando te digo qué falta en los libros; los demás se quedan en el censo.',
  'policy.census_cfdi_types.if_skipped':
    'Cuento ingresos, egresos y pagos, y dejo fuera la nómina y los traslados.',
  'policy.census_cfdi_types.option.invoices_and_payments':
    'Ingreso, egreso y pago (I, E, P)',
  'policy.census_cfdi_types.option.plus_payroll':
    'También nómina (I, E, P, N)',
  'policy.census_cfdi_types.option.all_types':
    'Todos los tipos, traslados incluidos (I, E, P, N, T)',

  'policy.census_missing_at_close.question':
    'Al cierre falta en los libros un CFDI que el SAT lista: ¿qué dirección detiene el cierre?',
  'policy.census_missing_at_close.impact':
    'El censo del SAT se lee contra lo contabilizado. Un CFDI emitido sin contabilizar subestima el ingreso y el IVA a cargo; un CFDI recibido sin contabilizar subestima una deducción y el IVA acreditable. Esto decide si cada dirección detiene el cierre o sólo avisa.',
  'policy.census_missing_at_close.rationale':
    'Un CFDI emitido es un ingreso que la entidad ya timbró y que el SAT ya tiene: dejarlo sin contabilizar subestima la base del ISR y el IVA trasladado del mes (LISR art. 17; LIVA arts. 1-B y 17), y la contabilidad debe registrar todas las operaciones (CFF art. 28 fr. I). Un CFDI recibido sin contabilizar es un derecho aún no ejercido: la deducción y el IVA acreditable se pueden reclamar en un periodo posterior (LISR art. 27 fr. III; LIVA art. 5), así que sólo avisa. Un despacho que quiere los libros cuadrados con el SAT en ambas direcciones antes de cualquier cierre elige both_block.',
  'policy.census_missing_at_close.why':
    'Que falte un CFDI emitido y que falte uno recibido no cuesta lo mismo, y los despachos difieren en cuánto de eso aceptan al cierre.',
  'policy.census_missing_at_close.what':
    'Listo en el checklist del cierre lo que el SAT tiene y los libros no, y detengo el cierre sólo por las direcciones que elijas.',
  'policy.census_missing_at_close.if_skipped':
    'Un CFDI emitido faltante detiene el cierre y uno recibido faltante sólo avisa.',
  'policy.census_missing_at_close.option.issued_blocks':
    'Lo emitido detiene el cierre; lo recibido avisa',
  'policy.census_missing_at_close.option.both_block':
    'Ambas direcciones detienen el cierre',
  'policy.census_missing_at_close.option.both_warn':
    'Ambas direcciones sólo avisan',

  'policy.opening_payable_iva.question':
    'Cuando una factura de proveedor migrada no dice la tasa de IVA dentro de su saldo pendiente, ¿qué hace la carga de apertura?',
  'policy.opening_payable_iva.impact':
    'Una factura de proveedor migrada se vuelve una cuenta por pagar. Con su tasa de IVA, la cuenta por pagar lleva la base y el IVA pendiente de acreditar, así que pagarla pasa ese IVA a acreditable y la DIOT de ese mes lo declara por tasa. Sin la tasa, «require_rate» detiene la carga y nombra los documentos; «assume_zero_rate» los carga al 0 %: pagarlos no acredita IVA y la DIOT los declara como actos al 0 %. El IVA de los documentos también tiene que estar en la cuenta de IVA pendiente de la apertura.',
  'policy.opening_payable_iva.rationale':
    'Con el IVA en flujo de efectivo, el impuesto de una compra no pagada se vuelve acreditable cuando se paga (LIVA art. 1-B y art. 5 fr. III), y la DIOT reporta lo pagado por tasa (LIVA art. 32 fr. VIII). Suponer 0 % pierde el acreditamiento y declara actos a una tasa que no tuvieron; pedir la tasa cuesta una columna en el archivo.',
  'policy.opening_payable_iva.why':
    'El sistema anterior me da lo que se le sigue debiendo a cada proveedor, no siempre cuánto de eso es IVA. O espero a que me lo digas, o lo cargo como si no tuviera IVA.',
  'policy.opening_payable_iva.what':
    'Por omisión detengo la carga y listo los documentos de proveedor sin tasa. Con «assume_zero_rate» los cargo al 0 % y te digo cuáles.',
  'policy.opening_payable_iva.if_skipped':
    'Detengo la carga hasta que cada documento de proveedor diga su tasa de IVA.',
  'policy.opening_payable_iva.option.require_rate':
    'Detener la carga hasta que cada documento de proveedor diga su tasa de IVA',
  'policy.opening_payable_iva.option.assume_zero_rate':
    'Cargarlos al 0 % y avisar: no se acredita IVA cuando se paguen',

  // ---- MNE-001-946 (#1078): the twin of opening_payable_iva for the receivable documents ----
  'policy.opening_receivable_iva.question':
    'Cuando una factura de cliente migrada no dice la tasa de IVA dentro de su saldo pendiente, ¿qué hace la carga de apertura?',
  'policy.opening_receivable_iva.impact':
    'Una factura de cliente migrada se vuelve una factura por cobrar. Con su tasa de IVA, la factura lleva su base y el IVA no cobrado, en un renglón con esa tasa: el IVA que se causa al cobrarla y la tasa que lee el papel de trabajo mensual del IVA. Sin la tasa, «require_rate» detiene la carga y nombra los documentos; «assume_zero_rate» los carga al 0 %: no llevan IVA que causar y cuentan como actos al 0 %. El IVA de los documentos también tiene que estar en la cuenta de IVA trasladado no cobrado de la apertura.',
  'policy.opening_receivable_iva.rationale':
    'Con el IVA en flujo de efectivo, el impuesto de una venta a crédito se causa cuando se cobra (LIVA art. 1-B). Una factura cargada al 0 % no lleva IVA que causar, así que lo que el sistema anterior dejó como no cobrado nunca pasaría a IVA por pagar; pedir la tasa cuesta una columna en el archivo.',
  'policy.opening_receivable_iva.why':
    'El sistema anterior me da lo que cada cliente sigue debiendo, no siempre cuánto de eso es IVA. O espero a que me lo digas, o lo cargo como si no tuviera IVA.',
  'policy.opening_receivable_iva.what':
    'Por omisión detengo la carga y listo los documentos de cliente sin tasa. Con «assume_zero_rate» los cargo al 0 % y te digo cuáles.',
  'policy.opening_receivable_iva.if_skipped':
    'Detengo la carga hasta que cada documento de cliente diga su tasa de IVA.',
  'policy.opening_receivable_iva.option.require_rate':
    'Detener la carga hasta que cada documento de cliente diga su tasa de IVA',
  'policy.opening_receivable_iva.option.assume_zero_rate':
    'Cargarlos al 0 % y avisar: no llevan IVA que causar cuando se cobren',
  // ---- end of MNE-001-946 ----
  // ---- MNE-001-865 (#1078): the rate of an opening balance in another currency ----
  'policy.opening_fx_rate.question':
    'Cuando la apertura carga un saldo en otra moneda, ¿a qué tipo de cambio registra su origen?',
  'policy.opening_fx_rate.impact':
    'Un banco (u otra cuenta) que el sistema anterior llevaba en dólares entra a la apertura con sus pesos y, desde --foreign-balances, con sus dólares, para que la revaluación del cierre vea el saldo completo. Con "implied_by_book_value" el tipo es los pesos de la balanza entre los dólares, y la apertura es idéntica al centavo a la balanza que presentó el cliente. Con "closing_rate_at_cutoff" el tipo es el que closing_exchange_rate_source da para el día del corte, y un saldo cuyos pesos no sean dólares × ese tipo detiene la carga y dice la diferencia. Un documento abierto de clientes o proveedores en dólares de --subledger dice también sus dólares (currency y foreignAmount), y le aplica el mismo tipo.',
  'policy.opening_fx_rate.rationale':
    'La NIF B-15 revalúa una partida monetaria al tipo de cierre, así que la balanza del corte ya trae el saldo al tipo de ese cierre; la apertura lleva los libros del sistema anterior tal como se presentaron (CFF art. 28), y un tipo que sale de sus propios pesos los reproduce al centavo sin cuenta puente. Leer el tipo publicado es, en cambio, una revisión del origen, y detiene la carga cuando no cuadra.',
  'policy.opening_fx_rate.why':
    'La balanza anterior me da los pesos de una cuenta en dólares, y tu archivo me da sus dólares. O tomo el tipo que esas dos cifras implican, o las reviso contra el tipo publicado para el día del corte.',
  'policy.opening_fx_rate.what':
    'Por omisión registro el tipo que implican los pesos y los dólares, y la apertura es idéntica a la balanza. Con "closing_rate_at_cutoff" registro el tipo de cierre del día del corte, y me detengo si los pesos no son dólares × ese tipo.',
  'policy.opening_fx_rate.if_skipped':
    'Registro el tipo que implican los pesos y los dólares de cada saldo.',
  'policy.opening_fx_rate.option.implied_by_book_value':
    'El tipo que implican los pesos y el importe en la otra moneda: la apertura es idéntica a la balanza al centavo',
  'policy.opening_fx_rate.option.closing_rate_at_cutoff':
    'El tipo de cierre publicado del día del corte: un saldo que no cuadre con él detiene la carga',
  // ---- end of MNE-001-865 ----

  'policy.received_line_without_account.question':
    'Cuando un renglón de un CFDI de proveedor llega a contabilizarse sin cuenta de gasto, ¿qué hago con él?',
  'policy.received_line_without_account.impact':
    'Un renglón recibido se contabiliza en su propia cuenta, luego en la que se dio para todo el documento, luego en una sugerencia que no sea cuenta de control. Esto gobierna el renglón que no tiene ninguna de las tres cuando el CFDI se contabiliza desde la bandeja (`bill inbox run`). Con «refuse» no se contabiliza nada: el CFDI se queda en la bandeja y dice qué renglón no tiene cuenta, hasta que alguien lo codifique. Con «role_generic_account» el renglón va a la cuenta que tu catálogo le da al rol de gasto con el que se clasificó el CFDI (gastos generales en una compra ordinaria), y la cuenta por pagar se contabiliza sin que nadie haya elegido la cuenta; cuando la clasificación no tiene un solo rol de gasto con cuenta, se rechaza igual y dice por qué.',
  'policy.received_line_without_account.rationale':
    'Una deducción tiene que estar debidamente registrada en contabilidad (LISR art. 27 fr. IV): un gasto registrado en una cuenta genérica que nadie eligió queda registrado, pero no como lo que es. Rechazar es la opción conservadora del ADR-0006, decisión 1: nada se contabiliza sin revisión, y codificar el renglón cuesta un comando.',
  'policy.received_line_without_account.why':
    'A veces un CFDI de proveedor llega a contabilizarse con un renglón al que nadie le puso cuenta y sin nada en su historia que sugiera una. O espero a que lo codifiques, o lo registro en la cuenta genérica de gastos para no detener la cuenta por pagar.',
  'policy.received_line_without_account.what':
    'Por omisión dejo el CFDI en la bandeja y te digo qué renglón no tiene cuenta. Con «role_generic_account» contabilizo ese renglón en la cuenta del rol de gasto con el que clasifiqué el CFDI.',
  'policy.received_line_without_account.if_skipped':
    'No contabilizo nada hasta que cada renglón tenga cuenta.',
  'policy.received_line_without_account.option.refuse':
    'No contabilizar nada hasta que alguien le ponga cuenta al renglón',
  'policy.received_line_without_account.option.role_generic_account':
    'Contabilizar el renglón en la cuenta genérica de su rol de gasto',

  'policy.vat_overcredit_correction_period.question':
    'Pagos que pasaron de la 1135 a la 1130 el IEPS de un CFDI como si fuera IVA: ¿en qué periodo va la corrección?',
  'policy.vat_overcredit_correction_period.impact':
    'Hasta MNE-001-488, un CFDI de proveedor con IEPS guardaba en la cabecera de su factura el IVA más el IEPS, y cada pago acreditaba como IVA su parte de esa suma. `npm run correct:vat-overcredit` lista cada factura, pago y mes, y con `--apply` contabiliza DR 1135 / CR 1130 por el exceso. Esta clave decide la fecha de esa póliza. Con «ask» no se contabiliza nada y cada factura se nombra con las dos opciones. Con «current_period» va una póliza por factura con fecha de hoy, en el periodo abierto. Con «payment_month» va una póliza por factura y mes, en el mes de cada pago; un mes cerrado sólo se reabre si la corrida dice `--reopen`, y uno bloqueado nunca. En los dos casos la declaración complementaria de cada mes (CFF art. 32) la presenta una persona, con las cifras que da el censo.',
  'policy.vat_overcredit_correction_period.rationale':
    'El IVA se acredita en el mes en que se paga (LIVA art. 5 fr. III), así que el exceso es un error de esos meses: la NIF B-1 lo corrige de forma retrospectiva y el CFF art. 32 con una complementaria, mientras que los despachos que no reabren sus libros lo registran en el periodo actual. La norma deja margen, así que la opción por omisión es la conservadora del ADR-0006, decisión 1: no se contabiliza nada ni se reabre un mes cerrado hasta que una persona elija.',
  'policy.vat_overcredit_correction_period.why':
    'Los pagos de CFDI de proveedor con IEPS acreditaron parte del IEPS como IVA antes de que la cabecera de la factura guardara sólo el IVA. La corrección puede fecharse en el mes de cada pago, reabriéndolo si está cerrado, o en el periodo abierto de hoy.',
  'policy.vat_overcredit_correction_period.what':
    'Por omisión no contabilizo nada y nombro cada factura con las dos opciones. Con «current_period» contabilizo una corrección por factura hoy; con «payment_month», una por factura y mes, en ese mes.',
  'policy.vat_overcredit_correction_period.if_skipped':
    'No contabilizo ninguna corrección hasta que elijas.',
  'policy.vat_overcredit_correction_period.option.ask':
    'No contabilizar nada hasta que alguien elija',
  'policy.vat_overcredit_correction_period.option.current_period':
    'Una corrección por factura, con fecha de hoy en el periodo abierto',
  'policy.vat_overcredit_correction_period.option.payment_month':
    'Una corrección por factura y mes, en el mes de cada pago',

  'policy.discount_vat_correction_period.question':
    'Descuentos por pronto pago registrados antes de la migración 341, cuyo IVA se quedó en la 1135: ¿en qué periodo va la corrección?',
  'policy.discount_vat_correction_period.impact':
    'Antes de la migración 341, un descuento por pronto pago iba completo a la 5200 y su parte del IVA de la factura se quedaba en la 1135, sin ser nunca acreditable. `npm run correct:discount-vat` lista cada factura, pago y mes, y con `--apply` contabiliza DR 5200 / CR 1135 por esa parte. Esta clave decide la fecha de esa póliza. Con «ask» no se contabiliza nada y cada factura se nombra con las dos opciones. Con «current_period» va una póliza por factura y pago con fecha de hoy, en el periodo abierto. Con «payment_month» va una póliza por factura, pago y mes, con la fecha en que se registró el descuento; un mes cerrado sólo se reabre si la corrida dice `--reopen`, y uno bloqueado nunca. El IVA declarado no cambia; las deducciones de ISR del mes en que va la póliza suben por esa parte.',
  'policy.discount_vat_correction_period.rationale':
    'Un descuento baja el precio y su IVA (LIVA art. 7), así que su parte no es acreditable ni es costo: la 5200 la guarda de más y el costo de la compra, que es deducción (LISR art. 27), queda corto en el mes del descuento. La NIF B-1 corrige ese error de forma retrospectiva, mientras que los errores inmateriales y los despachos que no reabren sus libros lo registran en el periodo actual. La norma deja margen, así que la opción por omisión es la conservadora del ADR-0006, decisión 1: no se contabiliza nada ni se reabre un mes cerrado hasta que una persona elija.',
  'policy.discount_vat_correction_period.why':
    'Los descuentos tomados al pagar a un proveedor, antes de la migración 341, dejaron su IVA en la 1135 y lo contaron como menor costo. La corrección puede fecharse en el mes de cada descuento, reabriéndolo si está cerrado, o en el periodo abierto de hoy.',
  'policy.discount_vat_correction_period.what':
    'Por omisión no contabilizo nada y nombro cada factura con las dos opciones. Con «current_period» contabilizo una corrección por factura y pago hoy; con «payment_month», una por factura, pago y mes, en ese mes.',
  'policy.discount_vat_correction_period.if_skipped':
    'No contabilizo ninguna corrección hasta que elijas.',
  'policy.discount_vat_correction_period.option.ask':
    'No contabilizar nada hasta que alguien elija',
  'policy.discount_vat_correction_period.option.current_period':
    'Una corrección por factura y pago, con fecha de hoy en el periodo abierto',
  'policy.discount_vat_correction_period.option.payment_month':
    'Una corrección por factura y pago, en el mes en que se registró el descuento',

  'policy.closing_entries_in_reports.question':
    'Cuando un informe abarca la fecha en que se cerró el ejercicio, ¿sus pólizas de cierre cuentan como actividad?',
  'policy.closing_entries_in_reports.impact':
    'La póliza de cierre lleva fecha del FINAL del periodo que cierra, dentro del rango que consulta el estado de resultados. Contarla deja el año en cero: una empresa con 10,000 de ventas imprime «Utilidad neta 0.0000». Excluirla del estado y conservarla en la balanza es la única combinación en la que los dos documentos son verdad a la vez.',
  'policy.closing_entries_in_reports.rationale':
    'El estado de resultados responde «qué ganó el negocio», y la póliza de cierre no es ganancia: es el acto de guardar la ganancia. La balanza responde «qué dicen los libros», y ahí la póliza SÍ es parte de los libros; esconderla rompería el amarre con el mayor general contra el que se revisa el Anexo 24.',
  'policy.closing_entries_in_reports.why':
    'La póliza que cierra tu ejercicio cae dentro del rango que piden tus informes de fin de año, así que tengo que saber si la cuento.',
  'policy.closing_entries_in_reports.what':
    'Dejo las pólizas de cierre fuera del estado de resultados y las conservo en la balanza.',
  'policy.closing_entries_in_reports.if_skipped':
    'Las excluyo del estado y las incluyo en la balanza.',
  'policy.closing_entries_in_reports.option.estado_sin_cierre_balanza_con_cierre':
    'El estado de resultados las excluye; la balanza las incluye y lo dice',
  'policy.closing_entries_in_reports.option.excluir_siempre':
    'Ningún informe las cuenta nunca',
  'policy.closing_entries_in_reports.option.incluir_siempre_y_advertir':
    'Todos los informes las cuentan y avisan que el rango contiene un cierre',

  'policy.year_result_destination.question':
    'En el cierre del ejercicio, ¿a dónde va el resultado: directo a «Resultado de Ejercicios Anteriores», o antes a «Resultado del Ejercicio»?',
  'policy.year_result_destination.impact':
    'Decide si el balance general todavía puede mostrar lo que ganó ESTE año después del cierre. Barrerlo directo a 3200 lo mezcla con todos los años anteriores el día del cierre, antes de que los accionistas hayan aprobado nada.',
  'policy.year_result_destination.rationale':
    'La práctica mexicana mantiene aparte el resultado del ejercicio hasta que la asamblea resuelve qué hacer con él (dividendos, reserva legal, capitalización): el art. 19 de la LGSM prohíbe repartir utilidades mientras no se absorban las pérdidas, y ese argumento necesita que el año siga siendo identificable. La cuenta 3300 ya existe en el catálogo sembrado y nada escribe en ella.',
  'policy.year_result_destination.why':
    'Después de cerrar diciembre, tu balance general o sigue mostrando lo que ganó este año o lo suma al total acumulado. Es una decisión de presentación, y es tuya.',
  'policy.year_result_destination.what':
    'Cierro el ejercicio en 3300 y dejo el traspaso a 3200 como un acto aparte y auditado.',
  'policy.year_result_destination.if_skipped':
    'Uso la ruta de dos pasos por «Resultado del Ejercicio».',
  'policy.year_result_destination.option.dos_pasos_hasta_asamblea':
    'Cerrar a «Resultado del Ejercicio» (3300); una reclasificación posterior y auditada lo pasa a «Resultado de Ejercicios Anteriores» (3200)',
  'policy.year_result_destination.option.directo_a_acumulados':
    'Cerrar directo a «Resultado de Ejercicios Anteriores» (3200)',
  // ---- MNE-001-324: the texts a United States entity reads for this key ----
  'policy.year_result_destination.us.rationale':
    'Una entidad de Estados Unidos cierra la utilidad neta directo a «Resultado de Ejercicios Anteriores» (3200): su balance no lleva un renglón aparte para el resultado del año, y la regla mexicana que lo mantiene separado hasta la asamblea no la rige. La cuenta 3300 se queda en el catálogo, en cero.',
  'policy.year_result_destination.us.what':
    'Cierro el ejercicio directo en «Resultado de Ejercicios Anteriores» (3200).',
  'policy.year_result_destination.us.if_skipped':
    'Cierro el ejercicio directo en «Resultado de Ejercicios Anteriores» (3200).',
  // ---- end of MNE-001-324 ----

  'policy.reclose_of_reopened_period.question':
    'Si un periodo de fin de año que ya emitió su póliza de cierre se reabre y se vuelve a cerrar, ¿qué pasa con la primera?',
  'policy.reclose_of_reopened_period.impact':
    'Hoy el segundo cierre emite un segundo juego COMPLETO de pólizas de cierre y nada quita el primero: «Resultado de Ejercicios Anteriores» (3200) recibe el resultado dos veces. `period reopen` hizo que esto se pudiera alcanzar desde la terminal, así que la respuesta dejó de ser hipotética.',
  'policy.reclose_of_reopened_period.rationale':
    'Es la única opción que deja los libros diciendo una sola verdad y muestra cómo llegaron ahí: la NIF B-1 corrige por reversión, nunca por edición, y la reversión es la evidencia de que el primer cierre se deshizo a propósito. «Incremental» dependería de que el primer cierre estuviera bien, que es precisamente lo que una reapertura pone en duda.',
  'policy.reclose_of_reopened_period.why':
    'Reabrir un ejercicio cerrado quiere decir que su póliza de cierre ya está en los libros, y volver a cerrar escribirá una segunda. Necesito saber si deshago la primera o la dejo como está.',
  'policy.reclose_of_reopened_period.what':
    'Revierto la póliza de cierre anterior con su motivo registrado, y luego cierro otra vez desde cero.',
  'policy.reclose_of_reopened_period.if_skipped':
    'Revierto y vuelvo a emitir.',
  'policy.reclose_of_reopened_period.option.reversar_y_reemitir':
    'Revertir la póliza de cierre anterior (folio propio, motivo auditado) y emitir otra vez el cierre completo',
  'policy.reclose_of_reopened_period.option.incremental':
    'Dejar en pie el primer cierre; el nuevo sólo barre lo que quedó',
  'policy.reclose_of_reopened_period.option.prohibir':
    'Negarse: un periodo cuyo cierre ya se emitió se corrige con una reclasificación explícita, no cerrando otra vez',

  'policy.unswept_pl_accounts_severity.question':
    'Si el cierre del ejercicio termina y alguna cuenta de ingresos o gastos todavía tiene saldo, ¿es un aviso o una falla?',
  'policy.unswept_pl_accounts_severity.impact':
    'Un cierre que deja cuentas sin barrer no cerró el ejercicio, y el mismo defecto que esta revisión existe para atrapar —el abs() que duplicaba las devoluciones en vez de barrerlas— produjo exactamente eso: cuentas con el doble de su saldo mientras la póliza misma cuadraba y todos los demás indicadores salían en verde.',
  'policy.unswept_pl_accounts_severity.rationale':
    'El cierre es lo que vuelve definitivo el ejercicio; un cierre que funcionó a medias deja el año siguiente sembrado con saldos iniciales equivocados, y para cuando alguien lo nota los estados ya están firmados. Detenerse tiene remedio; un saldo inicial equivocado arrastrado hacia adelante, no.',
  'policy.unswept_pl_accounts_severity.why':
    'Cuando el cierre no puede barrer una cuenta a cero, o se detiene y te lo dice o termina y espera que leas el aviso.',
  'policy.unswept_pl_accounts_severity.what':
    'Deshago el cierre y nombro las cuentas que no se barrieron.',
  'policy.unswept_pl_accounts_severity.if_skipped':
    'Me niego a completar un cierre que deja resultados sin barrer.',
  'policy.unswept_pl_accounts_severity.option.bloquear_cierre':
    'Fallar: el cierre duro se deshace y el periodo sigue abierto',
  'policy.unswept_pl_accounts_severity.option.avisar':
    'Avisar: el cierre se completa y el residuo se reporta con su remedio',
  'policy.unswept_pl_accounts_severity.option.tolerancia':
    'Aceptar hasta la tolerancia de cierre de la entidad y fallar por encima de ella',

  'policy.year_seal_with_unsealed_months.question':
    '¿Se puede sellar un ejercicio mientras otro de sus periodos no está en cierre duro?',
  'policy.year_seal_with_unsealed_months.impact':
    'Gobierna el cierre duro del último periodo de un ejercicio (el periodo 13, o diciembre en un ejercicio que conservó doce periodos), el acto que barre los ingresos y los gastos al capital con lo que esté contabilizado en ese momento. Con «require_hard_close» ese sello se niega mientras otro periodo del ejercicio esté en cierre suave, abierto o futuro, y la negativa nombra cada uno; el cierre suave del último periodo no se detiene. Con «accept_unsealed» el ejercicio se sella sobre ellos, y el checklist del cierre avisa y los nombra (casilla year-months-sealed). Un periodo que no está en cierre duro todavía recibe pólizas, y ninguna que se le contabilice después del sello se barre.',
  'policy.year_seal_with_unsealed_months.rationale':
    'El sello barre el resultado con lo que esté contabilizado en ese momento, y un periodo que no está en cierre duro todavía recibe pólizas: un ingreso o un gasto que se le contabilice después queda fuera del resultado ya barrido, cuando los costos y los gastos pertenecen al periodo de los ingresos que generan (NIF A-1, capítulo 20). La NIF B-1 corrige un error de un ejercicio ya cerrado con una póliza de ajuste en el periodo actual contra resultados de ejercicios anteriores, sin reabrirlo, lo que supone que un ejercicio cerrado ya no recibe pólizas. Ningún párrafo de las normas que este sistema trae regula el orden entre los cierres mensuales y el anual, así que para eso no se cita ninguno: el valor por omisión es la opción conservadora del ADR-0006, decisión 1, la que no barre un ejercicio que todavía puede cambiar.',
  'policy.year_seal_with_unsealed_months.why':
    'Unos despachos dejan sus meses en cierre suave para que todavía quepan ajustes tardíos y sellan todo al final del ejercicio; otros cierran en duro cada mes primero. El cierre anual barre el resultado el día en que se sella, así que necesito saber si espera a los meses.',
  'policy.year_seal_with_unsealed_months.what':
    'Por omisión me niego a sellar el último periodo del ejercicio mientras otro periodo de ese ejercicio no esté en cierre duro, y nombro cada uno. Con «accept_unsealed» lo sello, y el checklist avisa cuáles quedaron sin sello.',
  'policy.year_seal_with_unsealed_months.if_skipped':
    'Me niego al sello anual hasta que todos los demás periodos del ejercicio estén en cierre duro.',
  'policy.year_seal_with_unsealed_months.option.require_hard_close':
    'Negar el sello anual hasta que todos los demás periodos del ejercicio estén en cierre duro',
  'policy.year_seal_with_unsealed_months.option.accept_unsealed':
    'Sellar el ejercicio sobre ellos: el checklist avisa y los nombra',

  'policy.exchange_rate_source.question':
    'Cuando necesito un tipo de cambio para una fecha, ¿qué fuente publicada uso?',
  'policy.exchange_rate_source.impact':
    'Cada conversión de moneda extranjera lee el tipo de esta fuente para la fecha de la operación. Si esa fuente no tiene tipo para esa fecha, la conversión SE DETIENE y lo dice: nunca toma prestado en silencio un tipo de otra fuente, porque eso sería elegir el criterio fiscal por ti.',
  'policy.exchange_rate_source.rationale':
    'En México el tipo con efectos legales es el que publica el Diario Oficial (art. 20 CFF): el IVA acreditable de un pago en moneda extranjera se convierte al tipo del DOF, y el FIX es otra cifra para el mismo día. Un sistema mexicano que pone primero los libros usa por omisión la fuente contra la que lo va a medir el SAT; los despachos con razones de tesorería para preferir el FIX pueden decirlo aquí.',
  'policy.exchange_rate_source.why':
    'El DOF y el FIX del mismo día son cifras distintas, y cuál usan tus libros es un criterio, no una preferencia.',
  'policy.exchange_rate_source.what':
    'Convierto con el tipo de la fuente elegida para la fecha de la operación, y me detengo si falta.',
  'policy.exchange_rate_source.if_skipped':
    'Uso el tipo del DOF.',
  'policy.exchange_rate_source.option.dof':
    'DOF (Diario Oficial; el tipo fiscal según el art. 20 CFF)',
  'policy.exchange_rate_source.option.fix_banxico':
    'FIX de Banxico (el tipo de referencia, publicado como banco_mexico)',
  'policy.exchange_rate_source.option.manual':
    'Tipos que fijo a mano con `fx rate set`',
  // ---- MNE-001-325 part 2c: the texts a United States entity reads for this key ----
  'policy.exchange_rate_source.us.rationale':
    'El IRS no nombra una sola fuente: pide usar el tipo vigente cuando se recibe, paga o devenga la partida y, si hay más de uno, el que refleje mejor el ingreso. Qué fuente es tu criterio, así que mientras no elijas una convierto sólo con los tipos que una persona fijó a mano, y me detengo cuando el día no tiene uno.',
  'policy.exchange_rate_source.us.why':
    'Varios publicadores imprimen un tipo distinto para el mismo día, y el IRS pide el que refleje mejor tu ingreso. Cuál usan tus libros es tu criterio, no algo que yo pueda consultar.',
  'policy.exchange_rate_source.us.if_skipped':
    'Uso sólo los tipos que una persona fijó a mano con `fx rate set --source manual`, y me detengo cuando el día no tiene uno.',
  'policy.exchange_rate_source.us.option.manual':
    'Tipos que una persona fija a mano con `fx rate set`, del banco o el publicador que uses',
  'policy.exchange_rate_source.us.option.fed':
    'Reserva Federal (guardado como fed), una fuente de gobierno que el IRS lista; se fija con `fx rate set --source fed`',
  // ---- end of MNE-001-325 part 2c ----

  'policy.closing_exchange_rate_source.question':
    'Al cierre, ¿con qué tipo publicado se revalúan los saldos vivos en moneda extranjera?',
  'policy.closing_exchange_rate_source.impact':
    'closing fx revalue revalúa las cuentas por cobrar, por pagar y los bancos en moneda extranjera al tipo de esta fuente para el último día natural del periodo, ese día exacto. Si la fuente no publicó tipo para ese día, la corrida se detiene y lo dice: nunca toma el día hábil anterior ni otra fuente.',
  'policy.closing_exchange_rate_source.rationale':
    'La NIF B-15 revalúa las partidas monetarias al tipo de cierre, y la diferencia realizada de un pago posterior se mide con la fuente de las operaciones: cerrar con la misma fuente deja en la misma escala las mitades no realizada y realizada de una misma diferencia. Para un despacho mexicano esa fuente es por omisión el DOF, el tipo al que el art. 20 CFF da efectos y con el que se mide la ganancia o pérdida cambiaria del art. 8 LISR.',
  'policy.closing_exchange_rate_source.why':
    'El DOF y el FIX del mismo día son números distintos, y la revaluación postea la brecha entre el tipo en libros y éste.',
  'policy.closing_exchange_rate_source.what':
    'Revalúo al tipo de la fuente elegida para el último día del periodo, y me detengo si falta.',
  'policy.closing_exchange_rate_source.if_skipped':
    'Uso la misma fuente que las operaciones: el DOF, salvo que la hayas cambiado.',
  'policy.closing_exchange_rate_source.option.operations_source':
    'La misma fuente que las operaciones (fuente_tipo_cambio; el DOF salvo que se cambie)',
  'policy.closing_exchange_rate_source.option.dof':
    'DOF (Diario Oficial; el tipo fiscal del art. 20 CFF), usen lo que usen las operaciones',
  'policy.closing_exchange_rate_source.option.fix_banxico':
    'FIX de Banxico (publicado como banco_mexico)',

  'policy.fx_revaluation_reversal.question':
    '¿La revaluación de cierre de los saldos en moneda extranjera se revierte el día 1 del periodo siguiente?',
  'policy.fx_revaluation_reversal.impact':
    'closing fx revalue postea la diferencia cambiaria no realizada el último día del periodo y su espejo el día 1 del siguiente, que tiene que existir y estar abierto. El saldo vuelve a su tipo histórico, contra el que se mide la diferencia realizada de un pago o cobro posterior.',
  'policy.fx_revaluation_reversal.rationale':
    'La NIF B-15 revalúa las partidas monetarias al tipo de cierre para el balance. Los pagos y cobros miden la diferencia realizada contra el tipo histórico del documento (ar-ap-posting.ts), así que la revaluación se revierte el día 1: si no, la misma diferencia se reconocería dos veces, no realizada al cierre y otra vez al pagarse. Conservar la revaluación (sin reversión) no se ofrece hasta que los pagos lean el tipo en libros.',
  'policy.fx_revaluation_reversal.why':
    'Revertir o conservar la revaluación son legítimos bajo la NIF B-15; cuál es el correcto depende de cómo miden los pagos la diferencia realizada.',
  'policy.fx_revaluation_reversal.what':
    'Posteo el espejo de la revaluación el día 1 del periodo siguiente.',
  'policy.fx_revaluation_reversal.if_skipped':
    'La revierto el día 1 del periodo siguiente.',
  'policy.fx_revaluation_reversal.option.reverse_on_day_one':
    'Revertirla el día 1 del periodo siguiente',

  'policy.fx_conversion_cent_difference.question':
    'Un documento en moneda extranjera se convierte renglón por renglón y sus renglones no suman su total convertido por un centavo: ¿a dónde va ese centavo?',
  'policy.fx_conversion_cent_difference.impact':
    'Gobierna la póliza de una factura o un gasto en moneda extranjera; ar-ap-posting.ts la lee sólo cuando hay un centavo. Cada renglón, el impuesto y el total se convierten al tipo de cambio del documento y se redondean al centavo, y la cuenta por cobrar o por pagar es siempre el total, con su importe en la moneda del documento. Con "exchange_difference_line" el centavo es un renglón más en la cuenta de utilidad o pérdida cambiaria, así que ningún renglón ni impuesto cambia. Con "largest_line" el centavo es un renglón más en la cuenta del renglón más grande del documento, y nada llega a las cuentas de diferencia cambiaria. El ajuste de fracciones de centavo (subcent-census.ts, ledger subcent correct) también la lee, una vez, cuando las fracciones que saca del mayor dejan centavos enteros: en la cuenta de utilidad o pérdida cambiaria, o en la cuenta de la fracción más grande.',
  'policy.fx_conversion_cent_difference.rationale':
    'La NIF B-15, como la trae el manual contable de este sistema, reconoce una operación en moneda extranjera al tipo de cambio de su fecha y revalúa las cuentas por cobrar y por pagar al cierre, así que la cuenta de control debe guardar el total del documento en su moneda. El centavo es una diferencia de la conversión, no ingreso, gasto ni impuesto: en su propio renglón se ve y cada otra cifra es la del documento a su tipo de cambio, la opción conservadora del ADR-0006. Llevarlo al renglón más grande también es práctica aceptada y deja las cuentas de diferencia cambiaria para las diferencias de tipo de cambio.',
  'policy.fx_conversion_cent_difference.why':
    'Las dos son práctica aceptada: algunos despachos muestran el redondeo de una conversión como diferencia cambiaria, otros lo absorben en el renglón más grande.',
  'policy.fx_conversion_cent_difference.what':
    'Con "exchange_difference_line" registro el centavo en la cuenta de utilidad o pérdida cambiaria. Con "largest_line" lo registro en la cuenta del renglón más grande del documento.',
  'policy.fx_conversion_cent_difference.if_skipped':
    'Registro el centavo en la cuenta de utilidad o pérdida cambiaria.',
  'policy.fx_conversion_cent_difference.option.exchange_difference_line':
    'Un renglón en la cuenta de utilidad o pérdida cambiaria',
  'policy.fx_conversion_cent_difference.option.largest_line':
    'Un renglón en la cuenta del renglón más grande del documento',

  'policy.fx_payment_through_other_currency_account.question':
    'Un pago o un cobro en moneda extranjera pasa por una cuenta bancaria que se lleva en otra moneda, y el banco lo convirtió a su propio tipo de cambio: ¿se registra, y por qué cifra?',
  'policy.fx_payment_through_other_currency_account.impact':
    'Gobierna `payment create` de un gasto y `receipt record` de una factura de cliente en moneda extranjera, cuando el dinero pasa por una cuenta bancaria que se lleva en otra moneda; ar-ap-posting.ts la lee sólo cuando la cuenta bancaria se lleva en una moneda distinta de la del pago. Con "refuse" no se registra nada y el mensaje dice por qué. Con "bank_amount" la persona indica con --bank-amount lo que tomó o abonó el banco, en la moneda en que se llevan los libros: el renglón del banco es ese importe, sin importe en la moneda extranjera, así que la revaluación del cierre no revalúa esa cuenta; cada gasto o factura se salda a su propio tipo de cambio, y la diferencia es utilidad o pérdida cambiaria realizada. Una cuenta que se lleva en una tercera moneda se rechaza con las dos respuestas. Ligar después una cuenta así con `payment trace record --bank` se sigue rechazando.',
  'policy.fx_payment_through_other_currency_account.rationale':
    'La NIF B-15, como la trae el manual contable de este sistema, hace de la diferencia entre el tipo histórico de un documento y el tipo al que se paga o se cobra una diferencia cambiaria realizada. Cuando el dinero pasa por una cuenta en otra moneda, ese tipo es el del banco, y sólo lo conoce quien tiene el estado de cuenta. Rechazar no registra nada a una cifra que el despacho no dio: la opción conservadora del ADR-0006, y lo que el sistema hacía antes de esta clave.',
  'policy.fx_payment_through_other_currency_account.why':
    'Los despachos difieren: unos pagan los gastos y cobran las facturas en moneda extranjera sólo por una cuenta en esa moneda, otros usan su cuenta en pesos y registran lo que cobró o abonó el banco. Mientras no elijas, rechazo un pago o un cobro así, como antes de esta clave.',
  'policy.fx_payment_through_other_currency_account.what':
    'Con "refuse" rechazo el pago o el cobro y nombro la cuenta. Con "bank_amount" registro el importe que tomó o abonó el banco, y la diferencia realizada contra el tipo de cambio de cada documento.',
  'policy.fx_payment_through_other_currency_account.if_skipped':
    'Rechazo un pago o un cobro en moneda extranjera que pasa por una cuenta bancaria que se lleva en otra moneda.',
  'policy.fx_payment_through_other_currency_account.option.refuse':
    'Rechazarlo: el dinero pasa por una cuenta en su propia moneda',
  'policy.fx_payment_through_other_currency_account.option.bank_amount':
    'Registrar lo que tomó o abonó el banco, indicado con --bank-amount; la diferencia es diferencia cambiaria realizada',

  'policy.received_cfdi_exchange_rate.question':
    'Llega el CFDI de un proveedor en una moneda distinta de aquella en que se llevan los libros: ¿a qué tipo de cambio se registra?',
  'policy.received_cfdi_exchange_rate.impact':
    'Gobierna todo CFDI recibido en otra moneda que se vuelve un gasto: `bill inbox run`, las rutas REST que procesan la bandeja, una regla del despacho en modo automático y la aprobación de un borrador; pre-registration-service.ts la lee una vez por cada CFDI así. Con «hold» ninguno se contabiliza: el CFDI espera en la bandeja nombrando su moneda y su tipo de cambio. Con «document_rate» la póliza y el gasto toman el TipoCambio del propio CFDI; un CFDI que no declara ninguno, o declara 1, espera. Con «published_rate» toman el tipo que la fuente de fuente_tipo_cambio publicó para la fecha del CFDI; sin tipo para ese día el CFDI espera y nombra `mnemosine fx rate set`. Cada renglón de la póliza conserva su importe en la moneda del CFDI y el tipo de cambio, y el pago realiza la diferencia con el tipo de su propio día.',
  'policy.received_cfdi_exchange_rate.rationale':
    'La NIF B-15, como la lleva el manual contable de este sistema, reconoce una operación en moneda extranjera al tipo de cambio de su fecha. Qué cifra representa ese tipo, la que el proveedor escribió en el CFDI o la publicada, es una elección de práctica aceptada, y el tipo del CFDI es la cifra del proveedor. Esperar no contabiliza nada a un tipo de cambio que el despacho no eligió: la opción conservadora del ADR-0006.',
  'policy.received_cfdi_exchange_rate.why':
    'Los despachos difieren: unos registran el CFDI de un proveedor al tipo de cambio que el proveedor le escribió, otros al tipo publicado de su día. Mientras no elijas, no contabilizo ninguno: antes de esta clave un CFDI así entraba al mayor con sus dólares leídos como pesos.',
  'policy.received_cfdi_exchange_rate.what':
    'Con «hold» dejo el CFDI en la bandeja. Con «document_rate» lo convierto al tipo de cambio que el CFDI declara. Con «published_rate» lo convierto al tipo publicado de su fecha, y espero cuando no hay.',
  'policy.received_cfdi_exchange_rate.if_skipped':
    'Dejo en espera todo CFDI de proveedor en otra moneda: ninguno se contabiliza.',
  'policy.received_cfdi_exchange_rate.option.hold':
    'Esperar: no contabilizar ninguno hasta que el despacho elija un tipo de cambio',
  'policy.received_cfdi_exchange_rate.option.document_rate':
    'El TipoCambio del propio CFDI',
  'policy.received_cfdi_exchange_rate.option.published_rate':
    'El tipo publicado de fuente_tipo_cambio para la fecha del CFDI',

  'policy.rep_foreign_currency.question':
    'Un complemento en una moneda distinta de la funcional: ¿registrarlo o dejarlo en revisión?',
  'policy.rep_foreign_currency.impact':
    'Decide si un REP en moneda extranjera crea su pago. Cuando lo hace, pasa por el mismo motor de pagos que un pago tecleado a mano (pagos a proveedores desde R4, cobranza desde MNE-001-082): cada documento se extingue al tipo con el que nació, el efectivo se convierte al tipo del día del pago según `fuente_tipo_cambio`, el IVA se causa a ese mismo tipo y la diferencia se contabiliza en las cuentas de utilidad o pérdida cambiaria. No se lee el TipoCambioP del propio REP; se lee la fuente del despacho.',
  'policy.rep_foreign_currency.rationale':
    'La NIF B-15 quiere la diferencia realizada en el periodo en que el pago liquida el documento, y para el IVA el importe causado o acreditable es el efectivamente pagado convertido al tipo de la fecha del pago (LIVA arts. 1-B, 5-III y 11; art. 20 CFF). El motor de pagos ya registra las dos cosas, así que registrar es sólido; el valor por omisión sigue deteniéndose en revisión porque un REP que el despacho no tecleó se crea sin cuenta de banco y con un tipo que nadie miró, y una persona debería ver los primeros antes de que se contabilicen. No hay una opción que case al tipo del documento y no reconozca diferencia: dejaría el IVA al tipo equivocado y escondería un resultado realizado que exige la B-15.',
  'policy.rep_foreign_currency.why':
    'Un pago en dólares liquida documentos registrados a otro tipo: la diferencia es dinero real y cae en las cuentas de utilidad o pérdida cambiaria.',
  'policy.rep_foreign_currency.what':
    'Dejo el complemento sin casar y te aviso, o lo registro con su diferencia realizada si así lo dices.',
  'policy.rep_foreign_currency.if_skipped':
    'No caso complementos en moneda extranjera, y lo digo cada vez.',
  'policy.rep_foreign_currency.option.no_casar':
    'No casar: dejarlo en revisión con un aviso de varias monedas',
  'policy.rep_foreign_currency.option.payment_day_rate':
    'Registrarlo por el motor de pagos, realizando la diferencia cambiaria al tipo del día del pago',

  'policy.efirma_max_daily_accesses.question':
    '¿Cuántos descifrados de la e.firma al día son normales?',
  'policy.efirma_max_daily_accesses.impact':
    'Es el límite que dispara la negación y la señal de acceso anómalo. Demasiado alto = la señal pierde valor; demasiado bajo = interrumpe sincronizaciones legítimas. Debe salir de la cadencia real de descarga.',
  'policy.efirma_max_daily_accesses.rationale':
    'Uno por hora: holgado para cualquier cadencia razonable, pero pone un tope al abuso.',
  'policy.efirma_max_daily_accesses.why':
    'Tu e.firma se descifra cada vez que me autentico ante el SAT. Un límite convierte un patrón de acceso anormal en una señal visible, pero sólo si refleja tu cadencia real de sincronización.',
  'policy.efirma_max_daily_accesses.what':
    'Por encima de ese número de descifrados en 24 horas niego el acceso y lo registro como anomalía.',
  'policy.efirma_max_daily_accesses.if_skipped':
    'Permito 24 al día (uno por hora), lo que es holgado: un abuso tendría que ser grande antes de que se dispare la señal.',
  'policy.efirma_max_daily_accesses.option.4':
    '4 — sincronizar cada 6 horas',
  'policy.efirma_max_daily_accesses.option.24':
    '24 — uno por hora',
  'policy.efirma_max_daily_accesses.option.96':
    '96 — cada 15 minutos',

  'policy.efirma_anomaly_action.question':
    'Cuando se detecta un patrón anómalo de acceso a la e.firma, ¿bloquear o sólo alertar?',
  'policy.efirma_anomaly_action.impact':
    'Bloquear protege pero puede tumbar la sincronización de un cliente por un falso positivo. Alertar no interrumpe pero exige a alguien vigilando. Define si necesitas guardia.',
  'policy.efirma_anomaly_action.rationale':
    'El límite diario ya niega el exceso; bloquear la credencial completa sin alguien de guardia que lo atienda dejaría al cliente sin servicio hasta que alguien se diera cuenta.',
  'policy.efirma_anomaly_action.why':
    'Cuando el patrón de acceso se ve mal puedo bloquear la credencial o sólo alertar. Bloquear protege pero un falso positivo tumba tu sincronización; alertar nunca interrumpe pero necesita a alguien vigilando.',
  'policy.efirma_anomaly_action.what':
    'Decide qué pasa en el momento en que se detecta una anomalía.',
  'policy.efirma_anomaly_action.if_skipped':
    'Sólo alerto. Si nadie vigila las alertas, un acceso anormal podría seguir sin que nadie lo note.',
  'policy.efirma_anomaly_action.option.bloquear':
    'Bloquear la credencial y notificar',
  'policy.efirma_anomaly_action.option.alertar':
    'Sólo alertar y dejar que siga',
  'policy.efirma_anomaly_action.option.bloquear_fuera_horario':
    'Bloquear sólo fuera del horario definido',

  'policy.ingest_auto_post.question':
    '¿Está activada la contabilización automática al cargar CFDI?',
  'policy.ingest_auto_post.impact':
    'Con la contabilización automática apagada, todo se queda en borrador para revisión. Encendida, el sistema contabiliza sin intervención cuando se cumplen los umbrales de confianza, importe y proveedor conocido.',
  'policy.ingest_auto_post.rationale':
    'Mejor medir durante varias semanas qué tan seguido acertaría antes de dejar que mueva dinero por su cuenta.',
  'policy.ingest_auto_post.why':
    'Puedo clasificar una factura y contabilizarla sin preguntar, o dejarla siempre en borrador para que la apruebes. Encenderla ahorra trabajo; dejarla apagada quiere decir que nada llega a tus libros sin revisión.',
  'policy.ingest_auto_post.what':
    'Apagada, cada factura clasificada por la IA espera tu aprobación en `mnemosine review`. Encendida, las facturas que cumplen los umbrales de confianza, importe y proveedor conocido se contabilizan solas.',
  'policy.ingest_auto_post.if_skipped':
    'Se queda apagada: todo pasa por tu revisión, que es la forma segura de empezar.',
  'policy.ingest_auto_post.option.off':
    'Apagada: todo va a revisión humana',
  'policy.ingest_auto_post.option.shadow':
    'Sombra: correr todas las compuertas, registrar el veredicto y no contabilizar NADA — construye el historial',
  'policy.ingest_auto_post.option.on':
    'Encendida con los umbrales configurados',

  'policy.ingest_auto_post_max_amount.question':
    '¿Cuál es el importe máximo que la IA puede contabilizar sin revisión humana?',
  'policy.ingest_auto_post_max_amount.impact':
    'Tope duro de la contabilización automática. Por encima de este importe siempre pasa por revisión.',
  'policy.ingest_auto_post_max_amount.rationale':
    'Acota la exposición mientras se construye un historial.',
  'policy.ingest_auto_post_max_amount.why':
    'Aun con la contabilización automática encendida, hay un importe por encima del cual seguramente quieres revisar tú antes de que toque los libros.',
  'policy.ingest_auto_post_max_amount.what':
    'Es un tope duro: por encima de ese importe una factura siempre va a revisión, sin importar qué tan segura sea la clasificación.',
  'policy.ingest_auto_post_max_amount.if_skipped':
    'El tope se queda en 10,000 MXN.',
  'policy.ingest_auto_post_max_amount.option.5000':
    '5,000 MXN — sólo gastos menores',
  'policy.ingest_auto_post_max_amount.option.10000':
    '10,000 MXN',
  'policy.ingest_auto_post_max_amount.option.50000':
    '50,000 MXN',
  // ---- MNE-001-325 part 2b: the texts a United States entity reads for this key ----
  'policy.ingest_auto_post_max_amount.us.rationale':
    'No tengo una cifra oficial de EE. UU. de cuánto puede contabilizarse sin una persona, así que no invento una: hasta que escribas tu tope en USD, cada factura pasa a revisión, que es la opción conservadora.',
  'policy.ingest_auto_post_max_amount.us.if_skipped':
    'El tope se queda en 0 USD: cada factura pasa a revisión.',
  'policy.ingest_auto_post_max_amount.us.option.0':
    '0 USD — cada factura pasa a revisión hasta que escribas tu tope en USD',
  // ---- end of MNE-001-325 part 2b ----

  'policy.rep_missing_received.question':
    'Al cierre, un pago a proveedor de una factura PPD todavía no tiene REP, aunque su IVA ya se acreditó. ¿Bloquear el cierre, sólo avisar o no vigilarlo al cierre?',
  'policy.rep_missing_received.impact':
    'Con «bloquear», el cierre blando se niega mientras algún pago del periodo no tenga su REP; con «avisar» cierra y la lista de verificación registra el acreditamiento sin soporte; con «no_vigilar» el cierre ignora el lado del proveedor y rep missing list es el único lugar que lo muestra.',
  'policy.rep_missing_received.rationale':
    'El IVA de una factura PPD es acreditable cuando se paga (LIVA art. 5 fr. III), y el proveedor debe emitir el REP que ampara ese acreditamiento (CFF art. 29, RMF 2.7.1.35). Un proveedor atrasado no debería congelar tu cierre, pero un acreditamiento sin su complemento es una exposición ante una auditoría, así que el cierre lo mantiene visible; rep missing list nombra a los responsables.',
  'policy.rep_missing_received.why':
    'El REP es lo que ampara el acreditamiento del IVA de una PPD. Algunos despachos se niegan a cerrar un mes cuyos acreditamientos de IVA todavía no tienen su REP; otros cierran y persiguen al proveedor; otros lo siguen fuera del cierre.',
  'policy.rep_missing_received.what':
    'Decide si getPeriodCloseStatus cuenta los REP faltantes de proveedores como un problema que bloquea, como un aviso o no los cuenta.',
  'policy.rep_missing_received.if_skipped':
    'Avisa: el cierre sigue y la lista de verificación muestra los REP pendientes.',
  'policy.rep_missing_received.option.avisar':
    'Avisar: el cierre sigue, el REP faltante sigue visible en la lista de verificación',
  'policy.rep_missing_received.option.bloquear':
    'Bloquear: no hay cierre hasta que cada pago tenga su REP',
  'policy.rep_missing_received.option.no_vigilar':
    'No vigilar al cierre: el acreditamiento ya está registrado; los REP se persiguen desde rep missing list',

  'policy.rep_missing_issued.question':
    'Al cierre, un cobro a cliente no tiene un REP emitido por nosotros. ¿Bloquear el cierre o sólo avisar?',
  'policy.rep_missing_issued.impact':
    'El REP de una factura PPD cobrada es NUESTRA obligación, con un plazo del SAT. «bloquear» se niega a cerrar mientras algún cobro no tenga su REP; «avisar» cierra y lo registra.',
  'policy.rep_missing_issued.rationale':
    'Avisar mantiene el cierre utilizable desde el primer día; cambia a bloquear cuando la emisión de REP (rep stamp) exista en el sistema y la obligación se pueda cumplir desde aquí.',
  'policy.rep_missing_issued.why':
    'A diferencia del caso del proveedor, este REP lo emitimos nosotros y el plazo del SAT es nuestro. Si eso bloquea tu cierre es política del despacho.',
  'policy.rep_missing_issued.what':
    'Decide si getPeriodCloseStatus cuenta nuestros REP no emitidos como un problema que bloquea o como un aviso.',
  'policy.rep_missing_issued.if_skipped':
    'Avisa: el cierre sigue y la lista de verificación muestra la obligación.',
  'policy.rep_missing_issued.option.bloquear':
    'Bloquear: nuestra propia obligación de REP debe cumplirse antes de cerrar',
  'policy.rep_missing_issued.option.avisar':
    'Avisar: el cierre sigue, la obligación se queda en la lista de verificación',

  'policy.segregation_of_duties.question':
    '¿La persona que hizo el trabajo también puede darle el visto bueno?',
  'policy.segregation_of_duties.impact':
    'Control de cuatro ojos, sobre DOS actos que hacen la misma pregunta. En la vía manual: con «exigir», entry post rechaza que quien hizo el borrador contabilice su propia póliza. En la vía del banco: rechaza que quien cerró una sesión de conciliación también la apruebe. Con «alertar» los dos pasan y el renglón de auditoría registra la coincidencia; apagado quiere decir que no hay revisión. Una clave y no dos a propósito: es una sola decisión sobre las manos del despacho, y dos claves para ella acabarían separándose.',
  'policy.segregation_of_duties.rationale':
    'Un despacho de una sola persona no puede separar funciones; exigirlo por omisión congelaría cada contabilización. Actívalo cuando haya al menos dos usuarios.',
  'policy.segregation_of_duties.why':
    'La segregación de funciones es el control clásico contra que una sola persona invente y aplique una póliza. Si tu despacho puede permitírsela depende de cuántas manos tiene.',
  'policy.segregation_of_duties.what':
    'Con «exigir», `entry post` se niega cuando quien contabiliza creó el borrador, y `bank reconciliation approve` se niega cuando quien aprueba es quien cerró la sesión (los flujos del sistema quedan exentos: se rastrean por su origen). Con «alertar», los dos pasan y dejan el hecho en la bitácora de auditoría.',
  'policy.segregation_of_duties.if_skipped':
    'Se queda apagado: no hay revisión de separación, que es el único valor por omisión viable para un inquilino de un solo usuario; un despacho de una sola persona que tuviera que encontrar a un segundo firmante nunca cerraría un mes.',
  'policy.segregation_of_duties.option.off':
    'Apagado: cualquiera puede contabilizar lo que preparó (despacho de una sola persona)',
  'policy.segregation_of_duties.option.alertar':
    'Avisar: la contabilización pasa y la bitácora de auditoría registra la coincidencia',
  'policy.segregation_of_duties.option.exigir':
    'Exigir: quien contabiliza debe ser un usuario distinto de quien preparó el borrador',

  'policy.reconciliation_tolerance.question':
    '¿Una conciliación bancaria tiene que llegar exactamente a cero, o se puede arrastrar un residuo pequeño?',
  'policy.reconciliation_tolerance.impact':
    'Gobierna `bank reconciliation close`. Con «cero_exacto» la sesión sólo llega a `balanced` cuando los dos lados coinciden al centavo, y la lista de verificación del cierre se puede leer como prueba de que el efectivo se verificó. Con una tolerancia, lo que quede por debajo se arrastra como una partida en conciliación con nombre en vez de bloquear: se cierra más rápido, y el residuo hay que perseguirlo después o envejece.',
  'policy.reconciliation_tolerance.rationale':
    'La lista de verificación del cierre lee una sesión cuadrada como evidencia de que el saldo del efectivo se verificó. Una tolerancia hace esa evidencia más débil de lo que parece, así que hay que pedirla, nunca suponerla.',
  'policy.reconciliation_tolerance.why':
    'Una conciliación bancaria que «casi» cuadra es el escondite más viejo para un error: el residuo es pequeño cada mes y nunca es la misma cosa pequeña. Si tu despacho cierra en cero exacto es una política real: algunos lo hacen, otros arrastran una tolerancia y la persiguen.',
  'policy.reconciliation_tolerance.what':
    'Con «cero_exacto» me niego a cerrar una sesión cuyos dos lados difieren por un centavo, y te digo qué falta explicar. Con una tolerancia la cierro y dejo el residuo como partida en conciliación con responsable y fecha, para que no envejezca en silencio.',
  'policy.reconciliation_tolerance.if_skipped':
    'Exijo cero exacto. Nada se rompe; algunos meses tendrás que perseguir un centavo antes de que cierre.',
  'policy.reconciliation_tolerance.option.cero_exacto':
    'Cero exacto: nada cierra hasta que los dos lados coinciden al centavo',
  'policy.reconciliation_tolerance.option.tolerancia_con_residual':
    'Permitir un residuo por debajo de la tolerancia, arrastrado como partida con nombre',

  'policy.unexplained_bank_line_at_close.question':
    'Al cierre, ¿qué pasa con un renglón del banco que no tiene una póliza que lo explique?',
  'policy.unexplained_bank_line_at_close.impact':
    'Gobierna `bank reconciliation close` cuando el estado de cuenta muestra un movimiento que los libros nunca registraron y que nadie ha clasificado. «partida_conciliatoria» lo arrastra como una partida con nombre, responsable y fecha; «bloquear_cierre» se niega a cerrar hasta que una persona diga qué es; «suspenso» lo estaciona en una cuenta de suspenso, que es una práctica real y también el lugar clásico al que una diferencia va a morir.',
  'policy.unexplained_bank_line_at_close.rationale':
    'Mantiene el movimiento visible y perseguible sin detener el cierre. Bloquear es más estricto pero atora el mes por un solo renglón desconocido; el suspenso lo esconde detrás de un saldo.',
  'policy.unexplained_bank_line_at_close.why':
    'Tarde o temprano el banco muestra un movimiento que tus libros nunca registraron y que nadie reconoce. Qué haces con él el día del cierre es una elección entre detener el mes, arrastrarlo a la vista o estacionarlo; y la tercera es como desaparecen las diferencias.',
  'policy.unexplained_bank_line_at_close.what':
    'Por omisión lo arrastro como partida en conciliación, así que aparece en `bank reconciling-item list` con su antigüedad hasta que alguien lo resuelva. Si eliges «suspenso» lo seguiré nombrando cada mes que se quede ahí: una cuenta de suspenso no es un lugar para dejar de buscar.',
  'policy.unexplained_bank_line_at_close.if_skipped':
    'Lo arrastro a la vista como partida en conciliación, que es la opción que lo mantiene visible.',
  'policy.unexplained_bank_line_at_close.option.partida_conciliatoria':
    'Arrastrarlo como partida en conciliación, con responsable y fecha esperada',
  'policy.unexplained_bank_line_at_close.option.bloquear_cierre':
    'Negarse a cerrar hasta que alguien lo clasifique',
  'policy.unexplained_bank_line_at_close.option.suspenso':
    'Contabilizarlo en una cuenta de suspenso y depurarlo después',

  'policy.bank_statement_overlap.question':
    'Cuando un estado de cuenta nuevo repite movimientos ya importados de otro, ¿qué pasa?',
  'policy.bank_statement_overlap.impact':
    'Gobierna `bank statement import`. Compara cada renglón del archivo nuevo, por su huella de contenido y contando repeticiones, contra los renglones de los OTROS estados de cuenta de la misma cuenta. «block» rechaza el archivo completo y nombra cada renglón repetido y el estado de cuenta en el que ya está; «mark» importa el archivo y anota en cada renglón repetido con qué estado de cuenta se traslapa, visible en `bank statement show --lines`; «warn» importa el archivo y sólo nombra los renglones repetidos en la salida de la importación. Con «mark» y «warn» los movimientos repetidos SÍ están dos veces en los libros hasta que alguien quite uno. Dos renglones idénticos dentro del mismo archivo nunca se tocan con esto: el banco cobró dos veces.',
  'policy.bank_statement_overlap.rationale':
    'Es la única opción en la que nada entra dos veces a los libros sin que una persona lo decida. Un trimestral sobre un mensual se detecta antes de duplicar enero; el costo es que quien opera tiene que recortar el archivo o cambiar esta respuesta.',
  'policy.bank_statement_overlap.why':
    'Los bancos reemiten estados de cuenta y mandan archivos trimestrales que contienen los mensuales. El mismo archivo dos veces ya lo rechazo; dos archivos distintos que comparten movimientos no los puedo distinguir de dos movimientos reales sin que tú decidas qué tan cuidadoso ser.',
  'policy.bank_statement_overlap.what':
    'Por omisión rechazo un estado de cuenta que repite movimientos de otro y te digo qué renglones y dónde están ya. Si eliges «mark» lo importo y dejo una marca en cada renglón repetido; con «warn» lo importo y sólo te aviso.',
  'policy.bank_statement_overlap.if_skipped':
    'Rechazo el estado de cuenta que se traslapa, que es la opción que nunca cuenta un movimiento dos veces.',
  'policy.bank_statement_overlap.option.block':
    'Rechazar el archivo y nombrar los renglones que ya están importados',
  'policy.bank_statement_overlap.option.mark':
    'Importarlo y marcar cada renglón repetido con el estado de cuenta con el que se traslapa',
  'policy.bank_statement_overlap.option.warn':
    'Importarlo y sólo avisar qué renglones ya estaban importados',

  'policy.match_confidence_threshold.question':
    '¿Qué tan seguro tiene que estar el motor de cotejo antes de emparejar un renglón del banco por su cuenta?',
  'policy.match_confidence_threshold.impact':
    'Gobierna `bank match run`. Más bajo quiere decir menos renglones para una persona y más parejas equivocadas que deshacer; más alto quiere decir que el motor te pasa más trabajo pero casi nunca adivina. Un cotejo equivocado no es silencioso —`bank match unapply` lo deshace y deja el motivo—, pero cuesta la revisión que pretendía ahorrar.',
  'policy.match_confidence_threshold.rationale':
    'Es lo que el motor ya usaba antes de que se le preguntara a nadie. Se nombra aquí para que deje de ser un accidente del código.',
  'policy.match_confidence_threshold.why':
    'Cada renglón del banco tiene que terminar emparejado con algo de tus libros. Puedo hacerlo por ti cuando el importe y la fecha coinciden, pero «qué tan cerca es suficientemente cerca» es un juicio sobre tu propia tolerancia a deshacer mis errores, no un dato que yo pueda consultar.',
  'policy.match_confidence_threshold.what':
    'Por encima de este número emparejo el renglón y registro qué tan seguro estaba. Por debajo te lo dejo con mi mejor candidato y el motivo por el que no alcanzó. La sola similitud de la descripción NUNCA empareja nada, con ningún umbral.',
  'policy.match_confidence_threshold.if_skipped':
    'Uso 0.85, que empareja cuando importe y fecha coinciden de cerca y te deja el resto.',
  'policy.match_confidence_threshold.option.0_75':
    'Holgado: empareja más por su cuenta; espera deshacer algunos',
  'policy.match_confidence_threshold.option.0_85':
    'Equilibrado: sólo empareja cuando importe y fecha coinciden de cerca',
  'policy.match_confidence_threshold.option.0_95':
    'Estricto: el motor casi no decide nada solo',

  'policy.match_max_auto_amount.question':
    '¿Por encima de qué importe una persona tiene que confirmar un cotejo, por seguro que esté el motor?',
  'policy.match_max_auto_amount.impact':
    'Una segunda compuerta de `bank match run`, independiente de la confianza: por encima de este importe el renglón se le deja a una persona aun con 0.99. Se combina con el piso inquebrantable por Math.min, así que siempre gana el más estricto de los dos y ningún valor de aquí lo puede subir.',
  'policy.match_max_auto_amount.rationale':
    'Se alinea con FLOOR_MAX_AUTO_POST para que haya una sola cifra sobre la cual razonar, no dos. Es un techo para el motor, nunca un permiso: el piso lo sigue acotando.',
  'policy.match_max_auto_amount.why':
    'La confianza mide qué tanto se parecen dos registros, no cuánto cuesta equivocarse. Una transferencia grande que se ve exactamente como una factura sigue siendo la que querrías ver con tus propios ojos.',
  'policy.match_max_auto_amount.what':
    'Por encima de este importe me detengo y te muestro el candidato en vez de emparejarlo, sin importar qué tan seguro esté. Por debajo, decide el umbral de confianza.',
  'policy.match_max_auto_amount.if_skipped':
    'Me detengo en 50,000 MXN, el mismo techo que gobierna la contabilización automática.',
  'policy.match_max_auto_amount.option.10000':
    '10,000 MXN — una persona ve cada movimiento importante',
  'policy.match_max_auto_amount.option.50000':
    '50,000 MXN — el mismo techo que usa el piso de contabilización automática',
  'policy.match_max_auto_amount.option.0':
    'Sin compuerta de importe: decide sólo la confianza',
  // ---- MNE-001-325 part 2b: the texts a United States entity reads for this key ----
  'policy.match_max_auto_amount.us.rationale':
    'No tengo una cifra oficial de EE. UU. de cuánto puedo conciliar sin una persona, así que no invento una: hasta que escribas tu techo en USD, una persona confirma cada cotejo.',
  'policy.match_max_auto_amount.us.if_skipped':
    'Una persona confirma cada cotejo hasta que escribas un techo en USD.',
  'policy.match_max_auto_amount.us.option.preguntar':
    'Preguntar: una persona confirma cada cotejo hasta que escribas un techo en USD',
  'policy.match_max_auto_amount.us.option.0':
    'Sin compuerta de importe: decide sólo la confianza',
  // ---- end of MNE-001-325 part 2b ----

  'policy.short_payment_residual.question':
    'Cuando una cuenta por pagar se cierra pagando menos de lo que se debía, ¿a dónde va el faltante?',
  'policy.short_payment_residual.impact':
    'Gobierna `payment apply --mode residual`. Con «descuento_compras» el faltante cae en 5200 (contracosto), la misma cuenta que un descuento por pronto pago, así que el costo de la compra baja. Con «otros_ingresos» es en cambio un ingreso del periodo y el costo no se toca. Con «prohibir» el modo se rechaza de plano y la cuenta por pagar sigue abierta hasta que el proveedor emita una nota de crédito.',
  'policy.short_payment_residual.rationale':
    'Mantiene un pago corto y un descuento por pronto pago en la misma cuenta, que es lo que económicamente son: menos pagado por la misma compra. También evita inflar los ingresos con algo que nunca fue una venta.',
  'policy.short_payment_residual.why':
    'A veces una cuenta por pagar se liquida por menos de su saldo —un flete en disputa, unos pesos de redondeo, una deducción pactada— y el resto nunca se va a pagar. Ese resto tiene que dejar de ser un pasivo, y a dónde lo mandes cambia tu costo de ventas y tus ingresos. Es un criterio de tu despacho, no una regla del SAT.',
  'policy.short_payment_residual.what':
    'Cuando cierras corta una cuenta por pagar con `payment apply --mode residual --short-pay-reason "..."`, contabilizo el faltante en la cuenta que elijas aquí y escribo tu motivo en la póliza, para que el auditor lea por qué desapareció el pasivo. Si eliges «prohibir», me niego a la operación y te digo que le pidas una nota de crédito al proveedor.',
  'policy.short_payment_residual.if_skipped':
    'Los faltantes van a descuentos sobre compras (5200). Nada se rompe, pero si tu criterio es tratarlos como ingreso, el costo de ventas quedará subestimado hasta que lo digas.',
  'policy.short_payment_residual.option.descuento_compras':
    'Contracosto (5200): reduce lo que costó la compra, como un descuento',
  'policy.short_payment_residual.option.otros_ingresos':
    'Otros ingresos: el costo se queda y el faltante es una ganancia del periodo',
  'policy.short_payment_residual.option.prohibir':
    'Negarse: ninguna cuenta por pagar cierra corta; exigir la nota de crédito del proveedor',

  'policy.received_credit_note_cost.question': 'Cuando un proveedor manda una nota de crédito de un gasto, ¿qué cuenta recibe el costo que baja?',
  'policy.received_credit_note_cost.impact': 'Gobierna la póliza de una nota de crédito recibida que se contabiliza desde la bandeja (`bill inbox run`). Con «bill_accounts» el costo regresa a las cuentas de gasto que el gasto cargó, en proporción a sus renglones. Con «purchase_returns» va a devoluciones y descuentos sobre compras (5200), haya cargado lo que haya cargado el gasto. El pasivo y el IVA se mueven igual en los dos casos.',
  'policy.received_credit_note_cost.rationale': 'Reversa lo que el gasto registró, así que nada se mueve entre el costo de ventas y los gastos de operación, dos categorías que el catálogo lleva por separado. En el catálogo sembrado la 5200 pertenece al costo de ventas, y la cuenta a la que va un gasto por omisión (6100), a los gastos de operación: un gasto de operación bajado por la 5200 subestimaría un costo de ventas del que nunca fue parte. La razón es el catálogo; no se cita ningún párrafo de una norma contable para sostenerla.',
  'policy.received_credit_note_cost.why': 'Una nota de crédito baja lo que costó una compra. Unos despachos lo quieren en la misma cuenta del gasto; otros llevan las devoluciones y descuentos en su propia cuenta para ver cuánto regresan los proveedores.',
  'policy.received_credit_note_cost.what': 'Cuando contabilizas desde la bandeja la nota de crédito de un proveedor, cargo proveedores por su total, saco su IVA de donde está el IVA de su gasto y abono el costo a la cuenta que elijas aquí.',
  'policy.received_credit_note_cost.if_skipped': 'El costo regresa a las cuentas de gasto del gasto.',
  'policy.received_credit_note_cost.option.bill_accounts': 'Las cuentas que el gasto cargó: la nota reversa lo que se registró',
  'policy.received_credit_note_cost.option.purchase_returns': 'Devoluciones y descuentos sobre compras (5200): lo que regresan los proveedores se ve aparte',

  'policy.employment_subsidy_paid_treatment.question':
    'El subsidio para el empleo sobre el ISR que se le entregó en efectivo al trabajador (la regla anterior al 1 de mayo de 2024): ¿es una cuenta por cobrar al fisco o un gasto del despacho?',
  'policy.employment_subsidy_paid_treatment.impact':
    'Decide si el efectivo que entregas regresa como acreditamiento contra el ISR retenido a otros trabajadores, o cae en gasto de nómina y nunca regresa.',
  'policy.employment_subsidy_paid_treatment.rationale':
    'Es lo que permite la ley y lo que de verdad es el dinero: el patrón adelanta efectivo que la autoridad le devuelve vía acreditamiento. Mandarlo a gasto es decidir renunciar a ese acreditamiento, lo que algunos despachos hacen a propósito cuando los importes son pequeños y el papeleo no vale la pena; pero debe ser una decisión, no la consecuencia de un valor por omisión.',
  'policy.employment_subsidy_paid_treatment.why':
    'Hasta el 30 de abril de 2024, cuando el subsidio era mayor que el ISR del periodo el patrón debía entregarle la diferencia en efectivo al trabajador. Ese dinero salió del despacho y sólo regresa si lo acreditas, así que dónde lo registras cambia tu gasto de nómina y lo que le debes al SAT. Un recibo pagado desde el 1 de mayo de 2024 no entrega nada (decreto DOF 01-05-2024): eso es ley, y esta decisión no le aplica. Sí aplica a un recibo que ya se calculó con ese efectivo.',
  'policy.employment_subsidy_paid_treatment.what':
    'En un recibo que entregó efectivo, contabilizo ese efectivo en la cuenta que nombra esta política; con «cuenta_por_cobrar_fisco» además lo compenso contra el ISR retenido que reporta la declaración mensual. En un recibo pagado desde el 1 de mayo de 2024 la retención de ISR es cero, no se entrega nada y no contabilizo nada por el excedente, diga lo que diga esta política.',
  'policy.employment_subsidy_paid_treatment.if_skipped':
    'Va a una cuenta por cobrar a la autoridad. Nada se rompe; si tu criterio es absorberlo, el gasto de nómina quedará subestimado hasta que lo digas.',
  'policy.employment_subsidy_paid_treatment.option.cuenta_por_cobrar_fisco':
    'Una cuenta por cobrar: se acredita contra el ISR retenido a otros trabajadores',
  'policy.employment_subsidy_paid_treatment.option.gasto_del_patron':
    'Un gasto: el despacho lo absorbe y no lo acredita',

  'policy.employment_subsidy_rounding.question':
    '¿Cómo redondeas el subsidio para el empleo de un periodo de pago menor a un mes: una vez, sobre el importe del periodo, o primero sobre el importe diario?',
  'policy.employment_subsidy_rounding.impact':
    'Mueve unos centavos el subsidio de una semana o una quincena, y con él el ISR retenido, el efectivo entregado al trabajador y el CFDI de nómina. En 2026 sólo cambia enero: la quincena es de 264.58 con un redondeo y de 264.60 redondeando primero el importe diario.',
  'policy.employment_subsidy_rounding.rationale':
    'Un solo redondeo, hacia arriba en el medio, sobre el resultado es la lectura que sigue el decreto al pie de la letra —un porcentaje de la UMA mensual, dividido entre 30.4 y multiplicado por los días— sin meter una cifra intermedia que el decreto nunca nombra. De febrero a diciembre de 2026 da 535.65 al mes, 264.30 a la quincena y 123.34 a la semana. El 536.22 del considerando del decreto no es una opción: ningún redondeo de la UMA vigente lo produce.',
  'policy.employment_subsidy_rounding.why':
    'El decreto fija el porcentaje de la UMA y dice dividir entre 30.4 y multiplicar por los días, pero no dónde redondear. El software de nómina y los despachos lo hacen de las dos formas, y la diferencia llega al trabajador y al SAT.',
  'policy.employment_subsidy_rounding.what':
    'Cada corrida de nómina mexicana calcula el subsidio mensual al centavo y deriva el del periodo de ese importe mensual redondeado, de la forma que elijas aquí. La nota del recibo nombra el redondeo usado.',
  'policy.employment_subsidy_rounding.if_skipped':
    'Redondeo una vez, sobre el importe del periodo. De febrero a diciembre las dos opciones dan las mismas cifras.',
  'policy.employment_subsidy_rounding.option.producto_al_centavo':
    'Una vez: el importe mensual al centavo, luego mensual × días / 30.4 al centavo',
  'policy.employment_subsidy_rounding.option.diario_al_centavo':
    'Primero el importe diario: mensual / 30.4 al centavo, luego × los días del periodo',

  'policy.employment_subsidy_separate_run.question':
    'Cuando un trabajador recibe un segundo recibo en el mismo periodo de pago (un aguinaldo pagado en su propia corrida, por ejemplo), ¿cuánto subsidio al empleo lleva?',
  'policy.employment_subsidy_separate_run.impact':
    'Decide el subsidio, el ISR retenido, el efectivo que se entrega al trabajador y el CFDI de nómina de cada recibo del periodo. En cualquier caso el periodo nunca recibe el subsidio dos veces; con el recálculo sigue al ingreso de todo el periodo, y con "ninguno" se queda en el recibo ordinario.',
  'policy.employment_subsidy_separate_run.rationale':
    'El decreto que rige el subsidio (DOF 31-12-2025) otorga un importe por periodo a quien no gana más de un tope mensual, así que el importe y el tope se miden sobre el ingreso del periodo, no de cada recibo. Recalcular sobre el ingreso combinado aplica ese tope a todo el periodo, y un recibo posterior acredita sólo lo que los anteriores no. Cuando el ingreso combinado rebasa el tope, el subsidio que ya causó un recibo anterior no procedía: el recibo posterior no acredita nada más, pero ese subsidio no se recupera, así que entonces el resultado difiere de pagar el aguinaldo junto con el sueldo, que no daría subsidio alguno.',
  'policy.employment_subsidy_separate_run.why':
    'El decreto mide el subsidio y su tope de ingreso por periodo de pago, no por recibo, y pagar el aguinaldo en su propia corrida es común. Sin una regla el segundo recibo del periodo volvía a recibir el subsidio y entregaba en efectivo al trabajador la parte que excedía su ISR.',
  'policy.employment_subsidy_separate_run.what':
    'Antes de acreditar el subsidio en un recibo, leo los otros recibos calculados, aprobados o pagados del mismo trabajador y periodo. Con "recompute_on_combined_income" calculo el subsidio sobre su ingreso más el de éste y acredito la diferencia, nunca menos de cero. Con "none_on_separate_paycheck" un recibo de una corrida que no es la ordinaria, o uno que sólo paga aguinaldo, no lleva ninguno, y el recibo ordinario conserva el suyo sin importar cuál se calculó primero.',
  'policy.employment_subsidy_separate_run.if_skipped':
    'Recalculo sobre el ingreso combinado del periodo y acredito sólo la diferencia.',
  'policy.employment_subsidy_separate_run.option.recompute_on_combined_income':
    'Recalcularlo una sola vez sobre el ingreso de ambos recibos, y acreditar en el segundo sólo la diferencia',
  'policy.employment_subsidy_separate_run.option.none_on_separate_paycheck':
    'Ninguno en el recibo aparte: una corrida que no es la ordinaria, o un recibo que sólo paga aguinaldo, no lleva subsidio; el recibo ordinario conserva el suyo',

  'policy.separate_payment_isr.question':
    'Cuando un trabajador recibe un segundo recibo en el mismo periodo de pago (un aguinaldo pagado en su propia corrida, por ejemplo), ¿sobre qué base se le retiene el ISR?',
  'policy.separate_payment_isr.impact':
    'Decide el ISR retenido, el neto y el CFDI de nómina de un recibo que comparte su periodo de pago con otro recibo del trabajador, o que es él mismo un recibo aparte (una corrida que no es la ordinaria, o un recibo que sólo paga aguinaldo). Lo lee separate-payment-isr.ts. Con "period_accumulated_base" la tarifa del periodo se aplica a la base del ISR de los recibos del periodo juntos, y el recibo retiene eso menos el ISR que los otros ya causaron, nunca menos de cero, sin importar cuál se calculó primero. Con "own_paycheck_base" cada recibo se grava sobre su propia base. "regulation_optional_procedure" se niega: el recibo aparte no se calcula hasta que el texto del procedimiento esté en este sistema.',
  'policy.separate_payment_isr.rationale':
    'La tarifa del art. 96 de la LISR es la que se publica para el periodo de pago, y se aplica al ingreso de ese periodo. Su tasa marginal sube con el ingreso, así que la tarifa sobre el ingreso del periodo junto nunca retiene menos que las tarifas de cada recibo por separado: es la opción conservadora del ADR-0006, decisión 1. El procedimiento opcional del Reglamento para pagos extraordinarios (art. 174 del RLISR) no se compara, porque este sistema no tiene su texto.',
  'policy.separate_payment_isr.why':
    'Pagar el aguinaldo en su propia corrida es común, y su ISR se puede calcular sobre el ingreso de todo el periodo, con el procedimiento opcional del Reglamento o sobre ese recibo solo: cada uno da una retención distinta. Gravado sobre su propia base, un aguinaldo de 10,000.00 pagado aparte de una quincena de 10,000.00 retiene 541.53; sobre la base del periodo, 1,384.28.',
  'policy.separate_payment_isr.what':
    'Antes de calcular el ISR de un recibo, leo los otros recibos calculados, aprobados o pagados del mismo trabajador y periodo. Con "period_accumulated_base" aplico la tarifa del periodo a su base del ISR más la de éste, y el recibo retiene la diferencia con el ISR que ellos causaron, nunca menos de cero. Con "own_paycheck_base" la aplico sólo a la base de este recibo. Con "regulation_optional_procedure" me niego a calcular el recibo aparte y digo por qué. El recibo guarda el tratamiento y las cifras en su detalle de cálculo.',
  'policy.separate_payment_isr.if_skipped':
    'Aplico la tarifa del periodo a la base acumulada del periodo, y el recibo retiene sólo la diferencia.',
  'policy.separate_payment_isr.option.period_accumulated_base':
    'Sobre la base acumulada del periodo: la tarifa sobre todos los recibos del periodo juntos, menos el ISR que causaron los otros',
  'policy.separate_payment_isr.option.regulation_optional_procedure':
    'El procedimiento opcional del Reglamento para pagos extraordinarios (art. 174 del RLISR): no disponible hasta que su texto esté en este sistema',
  'policy.separate_payment_isr.option.own_paycheck_base':
    'Sobre el recibo solo: cada recibo gravado sobre su propia base, como lo hacía el motor',

  'policy.imss_old_age_band_edge.question':
    'Cuando el SBC de un trabajador queda apenas arriba del límite superior de un tramo de la cuota patronal de cesantía en edad avanzada y vejez, ¿qué tramo paga?',
  'policy.imss_old_age_band_edge.impact':
    'Decide la tasa de la cuota patronal de cesantía en edad avanzada y vejez de un SBC que cae entre dos tramos de la LSS art. 168 fr. II a), y con ella el recibo, la póliza de nómina, el pasivo patronal y la cédula de cotejo de cuotas. En marzo de 2026 un SBC de 352.00 (3.0006 UMA) paga 6.361 % con "above_upper_edge" (335.86 por quincena) y 6.026 % con "truncated_to_hundredths" (318.17); uno de 316.00 (1.003 salarios mínimos) paga 6.026 % (285.63) o 3.150 % (149.31).',
  'policy.imss_old_age_band_edge.rationale':
    'La LSS art. 168 fr. II a) cobra todo SBC pero escribe sus tramos a dos decimales sin regla de redondeo; leer «1.51» como «más de 1.50» conserva cada límite superior como está escrito y nunca calcula menos de lo que la tabla puede exigir.',
  'policy.imss_old_age_band_edge.why':
    'La tabla escribe sus límites a dos decimales («3.00 UMA» y luego «3.01 UMA») y no da regla de redondeo, así que la ley no dice qué tramo paga un SBC de 3.0006 UMA. Si el programa con el que determinas tus cuotas trunca, elige esa opción para que ambos den la misma cifra.',
  'policy.imss_old_age_band_edge.what':
    'Por cada día cotizado ubico el SBC, topado a 25 UMA, con la UMA y el salario mínimo general vigentes ese día, y cobro la tasa de ese tramo y año de la tabla con fechas. La nota del cálculo nombra el tramo, la tasa y la regla usada.',
  'policy.imss_old_age_band_edge.if_skipped':
    'Un SBC arriba de un límite superior paga el tramo siguiente.',
  'policy.imss_old_age_band_edge.option.above_upper_edge':
    'Un SBC arriba del límite superior de un tramo, por cualquier monto, paga el tramo siguiente',
  'policy.imss_old_age_band_edge.option.truncated_to_hundredths':
    'SBC ÷ salario mínimo y SBC ÷ UMA se cortan a dos decimales y luego se ubican en la tabla',

  'policy.imss_old_age_minimum_wage_area.question':
    '¿Con qué salario mínimo se mide el tramo «1.00 SM» de la cuota patronal de cesantía en edad avanzada y vejez: el del área de tu registro patronal, o el de la zona general para todo trabajador?',
  'policy.imss_old_age_minimum_wage_area.impact':
    'Decide qué SBC paga la tasa más baja de la cuota patronal de cesantía en edad avanzada y vejez (LSS art. 168 fr. II a). En marzo de 2026, para una entidad registrada en la frontera norte, un SBC de 400.00 paga 3.150 % con "employer_registration_area" (189.00 por quincena, bajo su mínimo de 440.87) y 6.361 % con "general_zone" (381.66, medido con 315.04).',
  'policy.imss_old_age_minimum_wage_area.rationale':
    'Un salario mínimo general rige para los trabajadores de su propia área (LFT art. 92), y el IMSS determina las cuotas de cada registro patronal (LSS arts. 28 y 39), así que el tramo se mide con el mínimo del área del registro. Una entidad que no ha declarado su zona se mide con el mínimo general, y la nota del cálculo lo dice.',
  'policy.imss_old_age_minimum_wage_area.why':
    'La tabla nombra su primer tramo en salarios mínimos, y México tiene dos mínimos generales: el de la zona general y el de la Zona Libre de la Frontera Norte. Si el programa con el que determinas tus cuotas usa el mínimo de la zona general para todo registro, elige esa opción para que ambos den la misma cifra.',
  'policy.imss_old_age_minimum_wage_area.what':
    'Por cada día cotizado tomo el salario mínimo general del área que esta política nombra, vigente ese día, y ubico el SBC en el tramo de la tabla con fechas. La nota del cálculo nombra el mínimo, su área y si la entidad la declaró.',
  'policy.imss_old_age_minimum_wage_area.if_skipped':
    'Uso el mínimo del área del registro patronal, que es la zona declarada de la entidad, o el mínimo general mientras no haya una declarada.',
  'policy.imss_old_age_minimum_wage_area.option.employer_registration_area':
    'El mínimo general del área del registro patronal (la zona declarada de la entidad)',
  'policy.imss_old_age_minimum_wage_area.option.general_zone':
    'El mínimo de la zona general para todo trabajador, sea cual sea el área del registro',

  'policy.filing_rounding_to_pesos.question':
    'En el papel de trabajo fiscal del mes, ¿qué cifras ajustas a pesos: cada renglón que capturas o sólo el importe a pagar?',
  'policy.filing_rounding_to_pesos.impact':
    'Puede mover el IVA a pagar uno o dos pesos: ajustar cada renglón y sumar pesos no es lo mismo que sumar centavos y ajustar el resultado.',
  'policy.filing_rounding_to_pesos.rationale':
    'El art. 20 del CFF ajusta a pesos las cantidades de una declaración (de 1 a 50 centavos a la unidad anterior, de 51 a 99 a la siguiente), después de redondear al centavo los cuatro decimales del mayor. Ajustar cada renglón antes de sumarlo deja en pesos cada cifra capturada, como la ley pide de cada cantidad. Premisa sin verificar: que el formulario vigente de IVA en Declaraciones y Pagos capture cada renglón en pesos; si captura sólo las bases y calcula él el impuesto, ninguna de las dos opciones lo modela.',
  'policy.filing_rounding_to_pesos.why':
    'El art. 20 del CFF dice que las cantidades de una declaración se ajustan a pesos, pero no en qué paso del cálculo. Los despachos lo hacen de las dos maneras, y el IVA a pagar que declaran puede diferir uno o dos pesos.',
  'policy.filing_rounding_to_pesos.what':
    'El papel de trabajo muestra siempre dos columnas, los centavos rastreables al mayor y los pesos a capturar, y obtiene el IVA a pagar o a favor como elijas aquí.',
  'policy.filing_rounding_to_pesos.if_skipped':
    'Ajusto cada renglón a pesos antes de sumarlo.',
  'policy.filing_rounding_to_pesos.option.cada_renglon':
    'Cada renglón: cada cifra capturada se ajusta a pesos y el cálculo sigue en pesos enteros',
  'policy.filing_rounding_to_pesos.option.solo_el_pago':
    'Sólo el pago: el cálculo corre en centavos y sólo el resultado se ajusta a pesos',
  'policy.iva_creditable_proration.question':
    'Cuando la entidad cobra actos exentos o no objeto junto a gravados, ¿qué proporción acredita el IVA que pagó: la del mes o la del año anterior?',
  'policy.iva_creditable_proration.impact':
    'Mueve el IVA acreditable de cada mes con actividades mixtas, y con él el IVA a pagar. "monthly" divide los actos gravados cobrados en el mes entre todos los actos cobrados en él; "annual" usa esa proporción sobre el año de calendario anterior. En los dos casos la proporción multiplica todo el IVA pagado del mes.',
  'policy.iva_creditable_proration.rationale':
    'El art. 5 fr. V inc. c de la LIVA (inc. d num. 3 para inversiones) acredita el IVA de lo que sirve a actos gravados y exentos en la proporción que los actos gravados representan en el total de actos del mes: es la regla de la ley, y sigue a la actividad de la entidad conforme cambia. El art. 5-B, vigente desde su última reforma (DOF 12-11-2021), permite aplicar en su lugar la proporción del año de calendario anterior y obliga a mantener la opción sesenta meses, así que es una elección que se toma a propósito, no un valor por omisión. El mayor no dice qué gasto sirve sólo a actos gravados (inc. a, acreditable completo) o sólo a exentos (inc. b, no acreditable), así que la proporción del mes se aplica a todo el IVA pagado: sobrestima el acreditable de un gasto sólo de exentos y subestima el de uno sólo de gravados, y el papel de trabajo lo avisa siempre. Premisa sin verificar: la proporción se usa como cociente exacto; si el formulario de Declaraciones y Pagos la captura con un número fijo de decimales, el acreditable puede diferir en centavos.',
  'policy.iva_creditable_proration.why':
    'La ley da las dos proporciones y la elección es del contribuyente. La anual suaviza los meses, y una vez elegida se mantiene sesenta meses.',
  'policy.iva_creditable_proration.what':
    'El papel de trabajo mensual del IVA acredita todo el IVA pagado en el mes por la proporción que elijas aquí, muestra la proporción y sus actos, y resta sólo la parte acreditable. Con "annual", un año anterior sin ningún acto cobrado, o uno que el mayor no tiene desde enero, detiene el papel de trabajo en vez de suponer una proporción. No hago cumplir el candado de sesenta meses del art. 5-B: cambiar esta respuesta queda bajo tu responsabilidad.',
  'policy.iva_creditable_proration.if_skipped':
    'Uso la proporción del mes.',
  'policy.iva_creditable_proration.option.monthly':
    'La proporción del mes, sobre todo el IVA pagado (art. 5 fr. V inc. c LIVA)',
  'policy.iva_creditable_proration.option.annual':
    'La proporción del año de calendario anterior, sobre todo el IVA pagado (art. 5-B LIVA)',
  'policy.provisional_isr_sales_returns.question':
    'En el ISR provisional, ¿las devoluciones, descuentos y bonificaciones sobre ventas disminuyen los ingresos nominales, o se dejan a la declaración anual como deducción?',
  'policy.provisional_isr_sales_returns.impact':
    'Mueve los ingresos nominales de cada pago provisional de ISR por las devoluciones del ejercicio, y la utilidad estimada por ese importe por el coeficiente.',
  'policy.provisional_isr_sales_returns.rationale':
    'El art. 14 fr. I de la LISR toma como ingresos nominales los ingresos acumulables, menos sólo el ajuste anual por inflación acumulable, y el art. 25 fr. I hace de las devoluciones, descuentos y bonificaciones del ejercicio una deducción, no un ingreso menor. El coeficiente de la declaración anual divide la utilidad fiscal entre esos ingresos nominales brutos, así que una base mensual armada igual es aquella contra la que se midió el coeficiente. Premisa sin verificar: que la declaración anual de la que sale el coeficiente declaró las devoluciones como deducción; un despacho cuya declaración las restó al ingreso elige la otra opción.',
  'policy.provisional_isr_sales_returns.why':
    'La ley llama deducción a las devoluciones, pero los despachos que las restan al ingreso en la anual también las restan cada mes. El coeficiente y los ingresos nominales del mes tienen que armarse igual.',
  'policy.provisional_isr_sales_returns.what':
    'El papel de trabajo lista aparte de los ingresos nominales las cuentas de ingreso con el rol de devoluciones sobre ventas, y las suma o no según elijas aquí.',
  'policy.provisional_isr_sales_returns.if_skipped':
    'Dejo las devoluciones fuera de los ingresos nominales, como deducción de la declaración anual.',
  'policy.provisional_isr_sales_returns.option.deduction':
    'Deducción: los ingresos nominales son brutos y las devoluciones esperan a la declaración anual',
  'policy.provisional_isr_sales_returns.option.net_of_income':
    'Netas del ingreso: las devoluciones del ejercicio se restan de los ingresos nominales',
  'policy.overtime_isr_exemption.question':
    '¿Aplicas a las horas extra que pagas la exención de ISR del art. 93 fr. I de la LISR?',
  'policy.overtime_isr_exemption.impact':
    'Mueve el ISR retenido en cada recibo con horas extra, y la parte exenta que declara el CFDI de nómina. "exempt_by_law" exenta el 50 % de las horas dobles dentro del límite semanal de la LFT, hasta 5 UMA diarias de la fecha de pago por cada semana del periodo; las horas triples van como una percepción aparte y gravan completas. "taxed_in_full" grava todas las horas extra.',
  'policy.overtime_isr_exemption.rationale':
    'El art. 93 fr. I de la LISR exenta el 50 % del tiempo extraordinario dentro del límite de la ley laboral (art. 66 de la LFT, fechado por la reforma del DOF 01-05-2026), hasta 5 veces el salario mínimo (la UMA desde el DOF 27-01-2016) por cada semana de servicios. Retener sobre la mitad exenta le retiene de más al trabajador cada periodo. Gravarlas completas es para un despacho que no puede acreditar que las horas se trabajaron, donde el SAT rechazaría la exención.',
  'policy.overtime_isr_exemption.why':
    'La ley exenta una parte de las horas extra, pero sólo de las que de verdad se trabajaron y se registraron. Un despacho con control de asistencia aplica la exención; uno sin él puede preferir retener sobre todas.',
  'policy.overtime_isr_exemption.what':
    'Con "exempt_by_law" separo cada renglón de horas extra en su parte exenta y su parte gravada y calculo el ISR sobre la gravada. Cada renglón de horas extra debe traer sus `hours`: un renglón sin ellas, o unas horas que, sumadas a los demás renglones y corridas del mismo periodo, pasan el límite semanal de la LFT, detienen la corrida antes de escribir ningún recibo. Con "taxed_in_full" el renglón entero grava y no hacen falta las horas.',
  'policy.overtime_isr_exemption.if_skipped':
    'Aplico la exención de la ley.',
  'policy.overtime_isr_exemption.option.exempt_by_law':
    'Exentarlas como dice el art. 93 fr. I de la LISR: la mitad, hasta 5 UMA por semana',
  'policy.overtime_isr_exemption.option.taxed_in_full':
    'Gravar todas las horas extra, sin exención',

  'policy.overtime_exempt_weeks.question':
    '¿Cuántas semanas de servicios cuenta un periodo de pago para el tope de horas extra del art. 93 fr. I de la LISR (5 UMA por semana)?',
  'policy.overtime_exempt_weeks.impact':
    'Mueve la parte exenta de las horas extra de cada periodo que no es un número entero de semanas, y el límite de horas de la LFT de ese periodo: una quincena recibe 5 × 15/7 UMA (1 256.89 desde febrero de 2026) con "calendar_days_over_seven", y 5 × 2 UMA (1 173.10) con "whole_weeks_of_period". Una nómina semanal recibe 5 UMA en ambos casos.',
  'policy.overtime_exempt_weeks.rationale':
    'La fracción I topa la exención "por cada semana de servicios" y ni la LISR, ni su reglamento, ni la RMF dicen cómo las cuenta un periodo que no es un número entero de semanas. Días / 7 escala el tope semanal a los días del periodo, como la tarifa del ISR de cada periodo se escala a sus días (Anexo 8 de la RMF: tarifas semanal, decenal, quincenal y mensual). Semanas completas es la lectura más estricta del texto y nunca exenta una fracción de semana: retiene más. Confirma este valor por omisión.',
  'policy.overtime_exempt_weeks.why':
    'La ley topa las horas extra por semana, pero la mayoría de las nóminas pagan por quincena o por mes, y hay dos formas honestas de contar las semanas que contienen.',
  'policy.overtime_exempt_weeks.what':
    'Multiplico el tope de 5 UMA y las horas semanales de la LFT por las semanas que da esta respuesta: los días del periodo / 7, o las semanas completas que contiene.',
  'policy.overtime_exempt_weeks.if_skipped':
    'Cuento los días del periodo / 7.',
  'policy.overtime_exempt_weeks.option.calendar_days_over_seven':
    'Los días de calendario del periodo / 7: una quincena son 15/7 semanas',
  'policy.overtime_exempt_weeks.option.whole_weeks_of_period':
    'Sólo las semanas completas del periodo: una quincena son 2 semanas, un mes 4',

  'policy.isn_taxing_state.question':
    'Para el impuesto sobre nómina (ISN), ¿a qué estado pertenece un trabajador: al estado donde se presta el trabajo, o al del domicilio fiscal del despacho?',
  'policy.isn_taxing_state.impact':
    'Decide en qué estado declaras y a qué tasa: las tasas van de cerca del 1% al 4% y cada estado fiscaliza lo suyo.',
  'policy.isn_taxing_state.rationale':
    'El ISN es un impuesto estatal sobre la nómina pagada por trabajo prestado dentro de ese estado, así que el estado donde se trabaja es el que lo puede exigir. Un despacho cuyos trabajadores están todos en el domicilio fiscal obtiene la misma respuesta de las dos formas; uno con gente en varios estados no, y declarar todo en el estado de la oficina matriz es como un despacho acaba debiéndole a otro estado durante años sin saberlo.',
  'policy.isn_taxing_state.why':
    'Las plantillas remotas y en varios estados hacen de esto una bifurcación real, y no es una regla que el sistema pueda resolver: depende de dónde están tus establecimientos y de lo que dice de ellos la ley de cada estado.',
  'policy.isn_taxing_state.what':
    'Agrupo cada corrida de nómina por el estado al que apunta esta política, busco la tasa de ese estado para el periodo y devengo un pasivo de ISN por estado. Si un estado no tiene tasa capturada, digo qué estado y qué periodo en vez de calcular cero.',
  'policy.isn_taxing_state.if_skipped':
    'Uso el estado donde trabaja el empleado. Si tus establecimientos están todos en un estado, esto no cambia nada.',
  'policy.isn_taxing_state.option.centro_de_trabajo':
    'Donde se presta el trabajo (el estado donde trabaja el empleado)',
  'policy.isn_taxing_state.option.domicilio_fiscal':
    'El estado del domicilio fiscal del despacho, para cada trabajador',

  'policy.isn_recognition_basis.question':
    '¿Devengas el ISN cuando se gana la nómina, o cuando se paga?',
  'policy.isn_recognition_basis.impact':
    'Mueve el gasto entre meses cada vez que un periodo de pago cruza un fin de mes.',
  'policy.isn_recognition_basis.rationale':
    'El gasto de nómina sobre el que va montado está devengado, y separar el impuesto de su base pone los dos en meses distintos sin razón. Los despachos con criterio de flujo de efectivo para los impuestos estatales pueden decirlo aquí.',
  'policy.isn_recognition_basis.why':
    'Un periodo de pago que empieza en un mes y termina en el siguiente tiene que caer en algún lado, y las dos respuestas dan resultados mensuales distintos.',
  'policy.isn_recognition_basis.what':
    'Fecho el pasivo de ISN con el criterio que elijas aquí, y el vencimiento con el calendario del estado en cualquier caso.',
  'policy.isn_recognition_basis.if_skipped':
    'Se devenga con la nómina que lo causó.',
  'policy.isn_recognition_basis.option.devengo':
    'Cuando se gana, con la nómina a la que pertenece',
  'policy.isn_recognition_basis.option.pago':
    'Cuando se paga, con el efectivo que sale',

  'policy.employer_contribution_accrual.question':
    '¿Devengas las cuotas patronales del IMSS y del INFONAVIT con cada corrida de nómina, o una vez al mes cuando se pagan?',
  'policy.employer_contribution_accrual.impact':
    'Decide si una nómina de mediados de mes muestra su costo patronal de inmediato o sólo al fin de mes.',
  'policy.employer_contribution_accrual.rationale':
    'La cuota patronal es un costo del mismo trabajo que paga la nómina, y devengarla con su corrida mantiene completo el costo de un periodo sin esperar al fin de mes. Los despachos que concilian contra el SUA renglón por renglón suelen preferir el devengo mensual, y ése es un criterio real, no un error.',
  'policy.employer_contribution_accrual.why':
    'El IMSS y el INFONAVIT se pagan mensual y bimestralmente, no por corrida de nómina, así que hay una elección genuina entre empatar el costo y empatar el pago.',
  'policy.employer_contribution_accrual.what':
    'Escribo un renglón de pasivo patronal por corrida de nómina o uno por mes según esto, y la cédula de cotejo de cuotas del mes lee el que hayas elegido.',
  'policy.employer_contribution_accrual.if_skipped':
    'Se devengan con cada corrida de nómina.',
  'policy.employer_contribution_accrual.option.por_corrida':
    'Con cada corrida de nómina, junto a la nómina que la causó',
  'policy.employer_contribution_accrual.option.mensual_al_cierre':
    'Una vez al mes, igual que como de verdad se pagan',

  // ---- MNE-001-878 (#111): a benefit paid in a pay run consumes its provision ----
  'policy.benefit_payment_against_provision.question':
    'Cuando una corrida de nómina paga aguinaldo, días de vacaciones o prima vacacional, ¿el pago cancela la provisión que devengó el cierre, o es gasto al pagarse?',
  'policy.benefit_payment_against_provision.impact':
    'Decide qué carga la póliza de `pay-run post` por los renglones de percepción de tipo aguinaldo, pto o vacaciones (días de vacaciones) y prima_vacacional; lo lee benefit-payment.ts cuando una corrida paga alguno. Con "consume_provision" cada uno se carga a su provisión (las cuentas de los roles provision_aguinaldo, provision_vacaciones y provision_prima_vacacional: 2202, 2203 y 2204 en el catálogo sembrado) hasta lo que la provisión tiene, sólo el excedente es gasto de sueldos, en un renglón propio que el devengo de ese mes descuenta (`payroll accrue`), y lo que no se paga se queda en la provisión. Con "expense_on_payment" todo el bruto es gasto de sueldos: es para el despacho que no devenga estas prestaciones, y la póliza se rechaza mientras la provisión de una prestación que la corrida paga tenga saldo. Los días de vacaciones pagados dentro del renglón de sueldo no se ven: hay que desglosarlos como pto o vacaciones. Las pólizas ya posteadas no cambian.',
  'policy.benefit_payment_against_provision.rationale':
    'Según la NIF D-3, un beneficio a corto plazo se lleva a gasto conforme el trabajador lo gana, contra un pasivo, y pagarlo cancela ese pasivo. El despacho que devenga en el cierre y además lleva el pago a gasto cuenta la prestación dos veces y conserva un pasivo que ya no debe; consumir primero la provisión evita las dos cosas, y es la opción conservadora del ADR-0006. El despacho que no devenga no tiene provisión que consumir, y las dos respuestas le dan la misma póliza.',
  'policy.benefit_payment_against_provision.why':
    'El cierre mensual devenga estas prestaciones a gasto (`payroll accrue`). Cuando una corrida las paga no puedo saber por mi cuenta si tu despacho lleva ese devengo: unos devengan cada mes, otros llevan la prestación a gasto en el mes en que se paga.',
  'policy.benefit_payment_against_provision.what':
    'Con "consume_provision" cargo cada prestación pagada a su provisión, hasta lo que tiene al fin del mes de la fecha de pago menos lo que tomarán los borradores de nómina en espera de revisión, y el resto a gasto de sueldos en un renglón propio, que el devengo de ese mes descuenta. Con "expense_on_payment" cargo todo el bruto a gasto de sueldos, y rechazo la póliza mientras la provisión de una prestación que la corrida paga tenga saldo.',
  'policy.benefit_payment_against_provision.if_skipped':
    'El pago consume primero la provisión, y sólo el excedente es gasto.',
  'policy.benefit_payment_against_provision.option.consume_provision':
    'Contra la provisión: el pago cancela lo que devengó el cierre, y sólo el excedente es gasto',
  'policy.benefit_payment_against_provision.option.expense_on_payment':
    'Gasto al pagarse: sólo para el despacho que no devenga estas prestaciones',
  'payroll.benefit_payment.expensed_while_accrued':
    'La política {key} dice que una prestación es gasto al pagarse, y esta corrida paga una cuya provisión (cuenta {account}) tiene {balance} devengados: llevar el pago a gasto contaría la prestación dos veces. No se escribió nada. Contesta {key} con consume_provision en mnemosine pending, o primero revierte el devengo si el despacho no devenga.',
  'payroll.accrue.skip_paid_over_provision':
    'las corridas de nómina del mes ya llevaron a gasto su devengo',
  'payroll.accrue.paid_over_provision':
    '{benefit}: las corridas de nómina del mes pagaron {excess} que sus pólizas no cargaron a su provisión; {subtracted} se descuentan de este devengo{hasLeft, select, yes {, y {left} no: este devengo no tiene más de dónde descontar, o la provisión todavía tiene un saldo que esas corridas no consumieron} other {}}.',
  'payroll.accrue.pay_runs_in_review':
    '{count, plural, one {# corrida de nómina del mes paga} other {# corridas de nómina del mes pagan}} una prestación devengada y su póliza sigue como borrador en revisión ({runs}): lo que {count, plural, one {paga} other {pagan}} por encima de una provisión no se descuenta de este devengo. Resuelve primero el borrador en mnemosine review, o revierte este devengo y córrelo de nuevo después.',
  'policy.benefit_payment_correction_period.question':
    'La corrección de las prestaciones que una corrida pagó a sueldos cuando su provisión las tenía: ¿en qué periodo se fecha su póliza?',
  'policy.benefit_payment_correction_period.impact':
    'Fecha el borrador que `npm run correct:benefit-payments` escribe para `mnemosine review`; lo lee benefit-payment-correction.ts en cada solicitud. El borrador carga cada provisión y abona sueldos por lo que nombra el censo de esos pagos, y sólo por pagos de un ejercicio todavía abierto: un pago de un ejercicio cerrado se deja fuera y se nombra. Con "current_period" el borrador se fecha hoy: los meses de los pagos conservan las cifras que reportaron. Con "last_payment_month" se fecha el último día del mes del pago más reciente que corrige. Con cualquiera de las dos respuestas la fecha debe caer en un periodo abierto: si no, la solicitud se rechaza y no se escribe nada; no se reabre ningún periodo.',
  'policy.benefit_payment_correction_period.rationale':
    'Un error del ejercicio en curso se corrige en ese ejercicio, contra los rubros originales, y nada se edita ni se reabre (NIF B-1, como la lleva el registro de asientos de este sistema). Fechar la corrección hoy no cambia ningún mes ya reportado o cerrado, y es la opción conservadora del ADR-0006. El despacho que no ha reportado los meses afectados puede preferir la póliza junto a los pagos que corrige.',
  'policy.benefit_payment_correction_period.why':
    'La corrección mueve gasto entre meses del mismo ejercicio, y no puedo saber qué meses ya reportó tu despacho.',
  'policy.benefit_payment_correction_period.what':
    'Con "current_period" fecho el borrador hoy. Con "last_payment_month" lo fecho el último día del mes del pago más reciente que corrige. Si ese día no está en un periodo abierto, me niego y no escribo nada.',
  'policy.benefit_payment_correction_period.if_skipped':
    'El borrador se fecha hoy, en el periodo abierto.',
  'policy.benefit_payment_correction_period.option.current_period':
    'Hoy, en el periodo abierto: no cambia ningún mes ya reportado',
  'policy.benefit_payment_correction_period.option.last_payment_month':
    'El último día del mes del pago más reciente que se corrige, si ese mes está abierto',
  'payroll.benefit_correction.draft_pending':
    'Ya hay una corrección de prestaciones pagadas a sueldos en espera de revisión para esta entidad: el borrador {draft}. Apruébalo o recházalo en mnemosine review; un segundo borrador corregiría dos veces los mismos pagos. No se escribió nada.',
  'payroll.benefit_correction.nothing_left':
    'No queda nada por corregir: el censo no nombra ningún pago de un ejercicio abierto que haya ido a sueldos cuando su provisión lo tenía{hasPosted, select, yes {; la corrección vigente es la póliza {entry}} other {}}{closedYears, plural, =0 {} one {. El censo nombra # pago de un ejercicio cerrado que aquí no se propone: su corrección va contra resultados de ejercicios anteriores} other {. El censo nombra # pagos de ejercicios cerrados que aquí no se proponen: su corrección va contra resultados de ejercicios anteriores}}. No se escribió nada.',
  'payroll.benefit_correction.period_not_open':
    'La política {key} vale {value}, que fecha la corrección el {date}, y ese día no está en un periodo abierto (periodo {period}, estado {status}). No se escribió nada: aquí nunca se escribe en un periodo cerrado ni se reabre ninguno. Contesta {key} con otra opción en mnemosine pending, o abre primero el periodo.',
  'payroll.benefit_correction.reason_required':
    'Una corrección necesita su motivo: di por qué se pide (--reason). No se escribió nada.',
  'payroll.benefit_correction.entity_unknown':
    'La entidad no existe en este inquilino. No se escribió nada.',
  // ---- end of MNE-001-878 ----
  // ---- MNE-001-923 (#1076): who only earns the minimum wage suffers no ISR withholding ----
  'policy.minimum_wage_isr_exemption.question':
    'Cuando un trabajador que gana el salario mínimo de su área recibe además otra percepción gravada en el periodo de pago, ¿se retiene ISR sobre toda la base o sólo sobre el excedente del salario mínimo?',
  'policy.minimum_wage_isr_exemption.impact':
    'Decide el ISR retenido, el neto y el CFDI de nómina de un trabajador cuyo salario diario contractual no pasa del salario mínimo de su zona, en un periodo de pago cuya base de ISR excede el salario mínimo del periodo (el mínimo diario por los días del periodo). La lee minimum-wage-worker.ts, sólo en ese caso. Con "only_minimum_wage_paid" la tarifa se aplica a toda la base de ISR, como a cualquier otro trabajador. Con "minimum_wage_part_never_taxed" la tarifa se aplica a la base menos el salario mínimo del periodo. Cuando la base no excede el salario mínimo del periodo no se retiene ISR con ninguna de las dos respuestas (LISR art. 96, primer párrafo) y esta clave no se lee. Los recibos ya calculados no cambian.',
  'policy.minimum_wage_isr_exemption.rationale':
    'El primer párrafo del art. 96 de la LISR libera de la retención a las personas que en el mes únicamente perciban un salario mínimo general de su área. Quien percibe además otra cosa gravada ya no percibe únicamente el salario mínimo, así que la letra del párrafo no lo alcanza y la tarifa del mismo artículo se aplica a todo su ingreso. De las dos lecturas es la que sólo puede retener de más, la opción conservadora del ADR-0006, decisión 1; y el mismo párrafo da a la retención el carácter de pago provisional a cuenta del impuesto anual.',
  'policy.minimum_wage_isr_exemption.why':
    'El párrafo dice a quién se libera (a quien sólo gana el salario mínimo) y calla sobre el trabajador que gana el salario mínimo más un bono, una comisión o una prima gravados. Unos despachos retienen sobre todo; otros sostienen que el salario mínimo nunca soporta retención y gravan sólo lo que lo excede. En 2026, una quincena de 4,725.60 en la zona general más un bono gravado de 1,100.00 retiene 456.73 sobre toda la base y 51.68 sobre el excedente.',
  'policy.minimum_wage_isr_exemption.what':
    'A un trabajador cuyo salario diario contractual (sueldo anual / 365) no pasa del salario mínimo de su zona en la fecha de pago, le comparo la base de ISR de sus recibos del periodo de pago con el salario mínimo del periodo: el mínimo diario por los días naturales del periodo, nunca menos que los días de la tarifa (7, 15, o 30.4 en un mes). Si no lo excede, no se retiene ISR y el recibo lo dice. Si lo excede, con "only_minimum_wage_paid" aplico la tarifa a toda la base, y con "minimum_wage_part_never_taxed" al excedente. El recibo guarda la medida y el tratamiento en el detalle de su cálculo.',
  'policy.minimum_wage_isr_exemption.if_skipped':
    'Ante otra percepción gravada se retiene sobre toda la base.',
  'policy.minimum_wage_isr_exemption.option.only_minimum_wage_paid':
    'Sólo se libera a quien recibe el salario mínimo y nada más gravado: ante otra percepción gravada, la tarifa sobre toda la base',
  'policy.minimum_wage_isr_exemption.option.minimum_wage_part_never_taxed':
    'El salario mínimo nunca se grava: ante otra percepción gravada, la tarifa sólo sobre el excedente',
  'payslip.minimum_wage_isr.not_withheld':
    'No se retiene ISR: el trabajador sólo gana el salario mínimo del área (zona {zone}), artículo 96, primer párrafo, de la LISR. Base de ISR del periodo {taxable}; salario mínimo del periodo {minimum} ({days} días a {daily}).',
  'payslip.minimum_wage_isr.tariff_on_whole_base':
    'Se retiene ISR sobre toda la base: el trabajador gana el salario mínimo del área (zona {zone}) y otra percepción gravada (artículo 96, primer párrafo, de la LISR; clave del panel minimum_wage_isr_exemption = {policy}). Base de ISR del periodo {taxable}; salario mínimo del periodo {minimum} ({days} días a {daily}).',
  'payslip.minimum_wage_isr.tariff_on_excess':
    'Se retiene ISR sólo sobre el excedente del salario mínimo del área (zona {zone}): artículo 96, primer párrafo, de la LISR; clave del panel minimum_wage_isr_exemption = {policy}. Base de ISR del periodo {taxable}; salario mínimo del periodo {minimum} ({days} días a {daily}).',
  // ---- end of MNE-001-923 ----

  'policy.archived_accounts_in_reports.question':
    'Una vez archivada una cuenta, ¿conserva su renglón en una balanza donde no tiene nada que mostrar?',
  'policy.archived_accounts_in_reports.impact':
    'Sólo afecta a una cuenta archivada que NUNCA recibió un renglón contabilizado antes de la fecha de corte: una línea del catálogo que se abrió y se retiró sin usarse nunca. En cuanto una cuenta archivada tiene cualquier historial contabilizado, se muestra en todos los informes y ningún valor de aquí la puede esconder: eso es lo que impidió que un estado de resultados firmado cambiara cuando se ordenó el catálogo, y es conservador a propósito; la regla se inclina por mostrar, porque la falla que existe para evitar es dinero que desaparece de un estado firmado. Lo que esto decide es si la línea retirada que nunca se usó conserva su renglón en cero, mes tras mes.',
  'policy.archived_accounts_in_reports.rationale':
    'Es PARA lo que sirve archivar —el despacho retiró la línea para dejar de verla— y es lo que ya hacían los informes, así que ninguna balanza gana renglones que nunca tuvo. Conservarla es un criterio real para un despacho que concilia el Anexo 24 contra un catálogo fijo y quiere el mismo juego de renglones cada periodo; ninguna de las dos respuestas mueve una cifra, que es justo por lo que es una preferencia y no una corrección.',
  'policy.archived_accounts_in_reports.why':
    'Retirar una línea de tu catálogo al cierre del ejercicio es rutina. Lo que no es obvio es si esa línea debe desaparecer de la balanza del año siguiente o quedarse ahí en cero, y las dos son contabilidad defendible.',
  'policy.archived_accounts_in_reports.what':
    'En la balanza siempre incluyo una cuenta archivada que el mayor respalda hasta la fecha de corte del informe —CUALQUIER renglón contabilizado hasta ella, no sólo movimiento en el rango—, así que ninguna cifra desaparece nunca. Con «retirar» dejo fuera las cuentas archivadas que nunca recibieron uno; con «mantener» las conservo, en cero, junto a las cuentas vigentes sin uso que la balanza ya lista. El estado de resultados, el balance general y el mayor no leen esta política en absoluto: ya muestran exactamente las cuentas que llevan algo en el periodo.',
  'policy.archived_accounts_in_reports.if_skipped':
    'Una cuenta archivada que nunca se usó sale de la balanza. Toda cuenta archivada con historial contabilizado se queda, siempre.',
  'policy.archived_accounts_in_reports.option.retirar_cuando_no_tiene_nada':
    'Quitarla: una línea archivada que nunca se usó sale de la balanza',
  'policy.archived_accounts_in_reports.option.mantener_en_la_balanza':
    'Conservarla en cero, como cualquier cuenta sin uso, para que el juego de renglones coincida con el catálogo cada mes',

  'policy.cash_flow_unclassified.question':
    'Cuando una cuenta se movió pero no pertenece a ninguna sección del estado de flujos de efectivo, ¿publico el estado nombrándola o me niego hasta que tenga una?',
  'policy.cash_flow_unclassified.impact':
    'Esta NO es la misma pregunta que la de un estado que no cuadra con el efectivo. Dos cuentas sin clasificar cuyos importes se cancelan dejan el neto cuadrando perfecto contra el banco mientras operación, inversión y financiamiento están cada uno mal por la parte que les tocaba. El residuo es invisible desde fuera: nadie lo puede detectar comparando contra el estado de cuenta del banco.',
  'policy.cash_flow_unclassified.rationale':
    'Negarse dejaría al despacho sin un estado que puede necesitar para un plazo de presentación, y el remedio —darle a la cuenta un fs_category— es una edición del catálogo que quien prepara el estado puede no poder hacer en ese momento. Nombrar las cuentas mantiene el documento utilizable y pone el hueco donde lo ve quien lo prepara.',
  'policy.cash_flow_unclassified.why':
    'Si un estado con una cuenta sin clasificar se puede publicar lo decides tú. Lo único que no voy a hacer es quedarme callado: una cuenta que se movió y no cayó en ninguna sección es un subtotal que está mal sin que el total lo muestre.',
  'policy.cash_flow_unclassified.what':
    'Publico el estado y nombro cada cuenta que se movió sin sección.',
  'policy.cash_flow_unclassified.if_skipped':
    'Lo publico y las nombro.',
  'policy.cash_flow_unclassified.option.avisar':
    'Publicarlo, nombrando cada cuenta que no cayó en ninguna sección',
  'policy.cash_flow_unclassified.option.bloquear':
    'Negarse a emitirlo hasta que cada cuenta que se movió tenga una sección',

  'policy.withholding_accounts_layout.question':
    '¿En qué cuentas se acumulan el ISR y el IVA que esta entidad les retiene a sus proveedores?',
  'policy.withholding_accounts_layout.impact':
    'Decide dónde se registran las retenciones de honorarios y arrendamiento hasta que el día 17 se pagan. El ISR de nómina se queda en 2140 en cualquier esquema. Una cuenta por impuesto da los dos renglones del pago mensual y de la DIOT sin partir un saldo. Tres cuentas siguen el código agrupador del SAT (216.03 arrendamiento, 216.04 servicios profesionales, 216.10 IVA); el ISR retenido sobre algo que no sea arrendamiento, incluido el 1.25 % del RESICO (LISR 113-J) sobre bienes, servicios o fletes, se registra como servicios profesionales; el arrendamiento de inmuebles de un RESICO se registra como arrendamiento. Con una cuenta por impuesto, 2141 junta el ISR de arrendamiento y de honorarios, así que su código agrupador en la balanza del Anexo 24 (CFF 28-IV) sólo puede ser uno de los dos. Una sola cuenta necesita el papel de trabajo para separar el ISR del IVA, y la aprobación de un borrador sólo puede revisar su suma.',
  'policy.withholding_accounts_layout.rationale':
    'El retenedor paga el ISR (LISR 106, 116) y el IVA (LIVA 1-A, 5-D) que retuvo con la declaración mensual que vence el día 17, como impuestos separados, y la DIOT reporta el IVA retenido por proveedor (LIVA 32-VIII): un saldo por impuesto es lo que leen las dos sin partir nada. Es con lo que se siembran las entidades.',
  'policy.withholding_accounts_layout.why':
    'Algunos despachos llevan una sola cuenta de retenciones, otros una por impuesto, otros siguen el código agrupador del SAT renglón por renglón.',
  'policy.withholding_accounts_layout.what':
    'Apunto los dos roles de retención a las cuentas del esquema, creo las que falten y registro ahí cada retención.',
  'policy.withholding_accounts_layout.if_skipped':
    'Llevo una cuenta por impuesto: 2141 para el ISR, 2142 para el IVA.',
  'policy.withholding_accounts_layout.option.per_tax':
    'Una cuenta por impuesto: 2141 ISR retenido, 2142 IVA retenido',
  'policy.withholding_accounts_layout.option.single':
    'Una cuenta para los dos: 2143 ISR e IVA retenidos',
  'policy.withholding_accounts_layout.option.by_concept':
    'Tres cuentas: 2144 ISR por arrendamiento (216.03), 2145 ISR por servicios profesionales (216.04), 2142 IVA (216.10)',

  'policy.withholding_accounts_existing.question':
    'Cuando los roles de retención de una entidad existente no siguen el esquema, ¿qué hago?',
  'policy.withholding_accounts_existing.impact':
    'Gobierna las entidades sembradas antes de que existiera el esquema (los dos roles en 2140, con el ISR de nómina) o cuyo esquema cambió. «warn» las nombra en doctor y en la lista de verificación del cierre, sin bloquear, con el comando que las arregla: `account role sync`, que tiene --dry-run. «repoint» lo corre cuando se fija esta clave o el esquema, y avisa de lo que no pudo mover. «keep» no hace ninguna de las dos. El comando crea las cuentas que faltan y reapunta los roles, con auditoría; no contabiliza nada y deja los saldos pasados donde están. Un mapeo que alguien fijó a mano nunca se sobrescribe.',
  'policy.withholding_accounts_existing.rationale':
    'Reapuntar cambia dónde caen las retenciones del mes siguiente, y el saldo que ya está en 2140 se queda ahí hasta que alguien lo reclasifique con una póliza. La contabilidad debe permitir rastrear cada operación hasta su cuenta (CFF 28, RCFF 33): un cambio que una persona revisó con --dry-run es uno que el despacho puede explicarle a un auditor; un cambio que nadie miró, no.',
  'policy.withholding_accounts_existing.why':
    'Mover los roles de una empresa que ya está contabilizando cambia sus libros a partir de la siguiente póliza.',
  'policy.withholding_accounts_existing.what':
    'Aviso y nombro `account role sync`; con «repoint» lo corro yo mismo cuando se fija el esquema.',
  'policy.withholding_accounts_existing.if_skipped':
    'Aviso, y no cambio nada.',
  'policy.withholding_accounts_existing.option.warn':
    'Avisar en doctor y en la lista de verificación del cierre, nombrando el comando',
  'policy.withholding_accounts_existing.option.repoint':
    'Reapuntarlos, con auditoría, cuando se fija el esquema',
  'policy.withholding_accounts_existing.option.keep':
    'Dejarlos como están, sin aviso',

  'policy.cheque_advance_before_cashing.question':
    'Un anticipo recibido con cheque se aplica a una factura antes de que el banco cobre el cheque, donde cancelaría IVA todavía no causado: ¿qué hago?',
  'policy.cheque_advance_before_cashing.impact':
    'Gobierna `receipt apply` de un cheque sin cobro registrado cuyo efectivo lleva el IVA de su anticipo, a una factura PPD o a una PUE de otro tratamiento. Con "refuse" no se escribe nada, y el mensaje nombra `bank check reconcile --receipt`, después del cual la aplicación pasa. Con "defer_to_cashing" una aplicación a una factura PPD se postea ya sin renglón de IVA, y el cobro compensa ese IVA contra la parte que la factura libera ese día; una PUE de otro tratamiento no libera ninguna, así que se sigue negando. Una factura PUE del mismo tratamiento del cobro se aplica en cualquier caso.',
  'policy.cheque_advance_before_cashing.rationale':
    'LIVA art. 1-B, segundo párrafo: un precio pagado con cheque se cobra, y su IVA se causa, el día en que el banco cobra el cheque. Aplicar su anticipo antes cancelaría en el mayor un IVA que nadie ha causado todavía, y el mes leería menos IVA que el papel. Negarlo no postea nada sin revisión, la opción conservadora de ADR-0006.',
  'policy.cheque_advance_before_cashing.why':
    'Algunos despachos aplican el cheque de un cliente a su factura el día que llega, antes de que el banco lo cobre. Eso funciona si el IVA del anticipo se compensa el día del cobro; negarlo mantiene cada mes exacto hasta entonces.',
  'policy.cheque_advance_before_cashing.what':
    'Con "refuse" niego la aplicación y nombro el comando del cobro. Con "defer_to_cashing" la aplico a una factura PPD sin renglón de IVA y compenso su IVA cuando se registra el cobro; una PUE de otro tratamiento la sigo negando.',
  'policy.cheque_advance_before_cashing.if_skipped': 'Niego la aplicación hasta que se registre el cobro.',
  'policy.cheque_advance_before_cashing.option.refuse': 'Negarla hasta que se registre el cobro',
  'policy.cheque_advance_before_cashing.option.defer_to_cashing':
    'Aplicarla ya a una factura PPD y compensar su IVA el día del cobro',

  'policy.plain_receipt_unapply_iva.question':
    'Un cobro sin tratamiento de anticipo se desaplica de una factura PPD: ¿el IVA que causó su cobro se queda causado, o vuelve a no cobrado?',
  'policy.plain_receipt_unapply_iva.impact':
    'Gobierna `receipt unapply` de un cobro sin tratamiento de anticipo sobre una factura PPD cuyo cobro liberó su IVA. Con "keep_caused" el IVA se queda en 2120 y el efectivo vuelve a 2150 por su base, llevando ese IVA, así que aplicarlo otra vez lo netea en lugar de causarlo dos veces. Con "repark_same_month" cada aplicación cuyo IVA se liberó en el mes calendario del desaplicar vuelve a 2125, con el IEPS que movió; una liberada en un mes anterior se queda causada, y también un cheque que el banco no ha cobrado. El papel de trabajo del IVA lo deja causado con cualquiera de las dos respuestas, y su cotejo nombra el re-aparcado.',
  'policy.plain_receipt_unapply_iva.rationale':
    'LIVA art. 1-B, primer párrafo: un precio se cobra cuando se recibe, aun como anticipo, y desaplicar no devuelve dinero. LIVA art. 7: sólo una devolución, descuento o bonificación documentada regresa el IVA. Dejarlo causado nunca baja un mes sin una devolución, la opción conservadora de ADR-0006. Re-aparcar en un mes posterior bajaría un mes ya declarado, lo que pide una declaración complementaria (CFF art. 32), así que ninguna respuesta lo hace.',
  'policy.plain_receipt_unapply_iva.why':
    'Algunos despachos tratan un desaplicar del mismo mes como la corrección de un error, y quieren que el IVA de la factura vuelva a no cobrado hasta que el efectivo se aplique otra vez. Dejarlo causado sigue la ley y se netea cuando el efectivo se aplica de nuevo.',
  'policy.plain_receipt_unapply_iva.what':
    'Con "keep_caused" dejo el IVA en 2120 y guardo en la aplicación lo que dejó causado. Con "repark_same_month" regreso a 2125 el IVA de cada aplicación liberada en el mes del desaplicar, dejo causado el resto, y el ensayo dice por qué.',
  'policy.plain_receipt_unapply_iva.if_skipped': 'Dejo el IVA causado.',
  'policy.plain_receipt_unapply_iva.option.keep_caused': 'Dejar el IVA causado y llevarlo en el efectivo que vuelve a cuenta',
  'policy.plain_receipt_unapply_iva.option.repark_same_month':
    'Re-aparcarlo cuando el desaplicar es del mes en que se liberó el IVA',

  'policy.note_reversal_after_cashing_iva.question':
    'Una nota de crédito emitida mientras esperaba el cheque de un cliente se reversa después de que el banco lo cobró: ¿en qué mes cuenta el papel del IVA el IVA que la nota ya no restituye?',
  'policy.note_reversal_after_cashing_iva.impact':
    'Gobierna el papel de trabajo del IVA después de `entry reverse` o `entry void` de esa nota. Con cualquiera de las dos respuestas el mayor postea DR 2150 / CR 2120 por ese IVA, con la fecha de la reversa, o con la del cobro cuando la reversa lleva una fecha anterior. Con "reversal_month" el papel lo cuenta en el mes de esa póliza, así que cada mes cuadra con el mayor y ningún mes ya declarado se mueve. Con "cashing_month" el papel lee la nota como nunca emitida y lo cuenta en el mes del cobro; el cotejo nombra la complementaria que ese mes necesita y la corrección en el mes de la reversa.',
  'policy.note_reversal_after_cashing_iva.rationale':
    'LIVA art. 1-B y la decisión (A) sobre el efectivo a cuenta: el efectivo que cubría la nota se le debía al cliente, no era contraprestación, y la cancelación es el acto que lo vuelve contraprestación guardada a cuenta. El mayor fecha esa corrección con la reversa (NIF B-1), y contarla ahí no cambia ningún mes ya declarado ni baja ninguno, la opción conservadora de ADR-0006. Leer el CFDI cancelado como nunca emitido (CFF art. 29-A) también se acepta, y pide una complementaria del mes del cobro (CFF art. 32).',
  'policy.note_reversal_after_cashing_iva.why':
    'Algunos despachos tratan una nota de crédito cancelada como si nunca hubiera existido y corrigen el mes que afectó; otros reconocen la cancelación en el mes en que ocurre. El mayor queda igual de cualquier modo.',
  'policy.note_reversal_after_cashing_iva.what':
    'Con "reversal_month" cuento ese IVA en el mes de la corrección de la reversa. Con "cashing_month" lo cuento en el mes del cobro y nombro, en el cotejo, la complementaria y la corrección.',
  'policy.note_reversal_after_cashing_iva.if_skipped': 'Lo cuento en el mes de la reversa.',
  'policy.note_reversal_after_cashing_iva.option.reversal_month': 'Contarlo en el mes de la reversa, como el mayor',
  'policy.note_reversal_after_cashing_iva.option.cashing_month':
    'Contarlo en el mes del cobro, como si la nota nunca se hubiera emitido',

  'policy.vendor_undo_iva_month.question':
    'Un pago a proveedor que liberó el IVA de un gasto se desaplica o se reversa en un mes posterior: ¿en qué mes sacan ese IVA la DIOT y el papel de trabajo del IVA?',
  'policy.vendor_undo_iva_month.impact':
    'Gobierna la DIOT y el papel de trabajo del IVA después de `payment unapply` o `payment reverse` de un pago a proveedor aplicado en un mes anterior; hechos.ts la lee una vez por cada mes que cualquiera de los dos arma. Con cualquiera de las dos respuestas el mayor abona el IVA acreditable (1130) el día del deshacer. Con "undo_month" los papeles lo sacan en el mes del deshacer, así que el mes en que contó conserva lo que declaró y cada mes cuadra con el mayor. Con "payment_month" los papeles leen la aplicación como si nunca hubiera existido: el mes en que contó deja de contarla y necesita una complementaria, y el mes del deshacer no saca nada; el aviso DIOT-PAYMENT-UNDONE lo dice en los dos meses, y el cotejo nombra la causa en los dos. Un deshacer fechado en el mes de la aplicación se netea ahí con cualquiera de las dos respuestas.',
  'policy.vendor_undo_iva_month.rationale':
    'El mayor saca el IVA de la 1130 el día del deshacer, y el IVA acreditable es el impuesto efectivamente pagado sobre un gasto (LIVA art. 5 fr. III, como lo trae el manual de CFDI de este sistema; el texto de la LIVA no está en este sistema): después del deshacer los libros dicen que el gasto se debe otra vez. Contar el deshacer en su propio mes no cambia ningún mes ya declarado y deja cada mes amarrado al mayor, la opción conservadora de ADR-0006. Cuando la aplicación nunca debió existir, también se acepta corregir con una complementaria el mes en que contó (CFF art. 32).',
  'policy.vendor_undo_iva_month.why':
    'Una reversa de pago a proveedor no guarda su causa, así que no distingo una transferencia que regresó de una aplicación que nunca debió existir. Algunos despachos sacan el deshacer en su propio mes, como el mayor; otros corrigen el mes en que contó el pago.',
  'policy.vendor_undo_iva_month.what':
    'Con "undo_month" saco el IVA deshecho en el mes del deshacer. Con "payment_month" no lo cuento en ningún mes, y nombro, en el aviso y en el cotejo de los dos meses, la complementaria que necesita el mes del pago.',
  'policy.vendor_undo_iva_month.if_skipped': 'Lo saco en el mes del deshacer.',
  'policy.vendor_undo_iva_month.option.undo_month': 'Sacarlo en el mes del deshacer, como el mayor',
  'policy.vendor_undo_iva_month.option.payment_month': 'No contarlo en ningún mes, y corregir el mes del pago',

  'policy.withheld_vat_credit_month.question':
    'La factura de un proveedor trae IVA que la entidad retiene y entera (LIVA art. 1o.-A): ¿en qué mes acredita el papel de trabajo del IVA ese IVA retenido?',
  'policy.withheld_vat_credit_month.impact':
    'Gobierna el IVA acreditable del papel de trabajo del IVA para una factura cuyo CFDI retiene IVA; withheld-vat-credit.ts la lee una vez por cada mes que el papel arma. Con "after_remittance" el mes del pago acredita sólo el IVA pagado al proveedor, y la parte retenida se acredita en el papel del mes siguiente, y en ningún otro, cuando una persona declara ahí su entero (`--withheld-vat-remitted`, el mes en que se retuvo y el acuse de la declaración que lo enteró); sin esa declaración no se acredita en ningún mes, y ese papel lo nombra. Con "payment_month" todo el IVA de la factura se acredita en el mes de su pago, como antes de esta clave. Con cualquiera de las dos respuestas el mayor carga el IVA acreditable (1130) al pagar, así que con "after_remittance" el amarre nombra la diferencia en los dos meses. La DIOT no lee esta clave.',
  'policy.withheld_vat_credit_month.rationale':
    'LIVA art. 5o. fr. IV, como la trae el manual de cuentas por pagar de este sistema del texto oficial: el IVA retenido y enterado puede acreditarse en la declaración mensual siguiente a aquella en la que se enteró la retención. Esperar al entero nunca acredita antes de lo que la ley permite, la opción conservadora del ADR-0006. Acreditarlo con el pago es lo que este sistema hacía antes de la clave, y queda para el despacho que así lo decida.',
  'policy.withheld_vat_credit_month.why':
    'La ley acredita el IVA retenido sólo después de enterarlo, y yo no guardo registro de ese entero: una persona lo declara con su acuse. Antes de esta clave lo acreditaba con el pago.',
  'policy.withheld_vat_credit_month.what':
    'Con "after_remittance" dejo el IVA retenido fuera del mes del pago y lo acredito en el papel del mes siguiente, cuando declares ahí su entero. Con "payment_month" acredito todo el IVA de la factura en el mes de su pago.',
  'policy.withheld_vat_credit_month.if_skipped':
    'Lo acredito sólo en el papel del mes siguiente, cuando ahí se declara su entero.',
  'policy.withheld_vat_credit_month.option.after_remittance': 'Acreditarlo en la declaración siguiente a la que lo enteró',
  'policy.withheld_vat_credit_month.option.payment_month': 'Acreditarlo con el resto del IVA de la factura, en el mes de su pago',

  'policy.us_federal_deposit_schedule.question': '¿La entidad deposita este año los impuestos de su forma 941 con calendario mensual o bisemanal?',
  'policy.us_federal_deposit_schedule.impact':
    'Gobierna la fecha de depósito del renglón 941_federal que una corrida de EE. UU. aprobada apunta en employer_tax_liabilities; us-employer-liability.ts la lee una vez por cada corrida aprobada con recibos de EE. UU. Con "semiweekly" los impuestos de un día de pago en miércoles, jueves o viernes vencen el miércoles siguiente, y los de un día de pago de sábado a martes, el viernes siguiente. Con "monthly" los impuestos de todos los días de pago de un mes vencen el 15 del mes siguiente. Con cualquiera de las dos, 100,000 dólares acumulados en un día de un periodo de depósito vencen el día hábil siguiente, y un depositante mensual que los alcanza se trata como bisemanal hasta el fin del año siguiente. El FUTA y los impuestos estatales no leen esta clave.',
  'policy.us_federal_deposit_schedule.rationale':
    'Publicación 15 del IRS, sección 11, como la cita payroll.md de este sistema: el calendario se decide antes de cada año por los impuestos de la forma 941 del periodo de referencia (lookback), del 1 de julio al 30 de junio: mensual con 50,000 dólares o menos y bisemanal con más. Este sistema todavía no calcula el periodo de referencia, y la fecha bisemanal nunca es posterior a la mensual para el mismo día de pago, así que un depósito hecho en ella nunca llega tarde: la opción conservadora del ADR-0006. Un despacho cuyo periodo de referencia sumó 50,000 dólares o menos, o un patrón nuevo en su primer año, contesta "monthly".',
  'policy.us_federal_deposit_schedule.why':
    'Que los impuestos de un día de pago venzan en días o el 15 del mes siguiente depende de lo que la entidad declaró en su periodo de referencia, que todavía no calculo.',
  'policy.us_federal_deposit_schedule.what':
    'Con "semiweekly" fecho el depósito de la 941 de cada día de pago el miércoles o el viernes siguiente. Con "monthly" lo fecho el 15 del mes siguiente.',
  'policy.us_federal_deposit_schedule.if_skipped': 'Lo fecho como depositante bisemanal, la fecha más temprana.',
  'policy.us_federal_deposit_schedule.option.semiweekly': 'Bisemanal: más de 50,000 dólares de impuestos de la forma 941 en el periodo de referencia',
  'policy.us_federal_deposit_schedule.option.monthly': 'Mensual: 50,000 dólares o menos en el periodo de referencia',
  'policy.us_supplemental_wage_method.question': '¿Cómo retiene la entidad el impuesto federal sobre los salarios suplementarios, como un bono o una comisión?',
  'policy.us_supplemental_wage_method.impact':
    'Gobierna el impuesto federal de un recibo de EE. UU. con salarios suplementarios: un renglón marcado is_supplemental, o cualquier renglón de una corrida de bono; supplemental-wages.ts la lee una vez por cada corrida con un recibo así. Con "flat_rate" los salarios suplementarios retienen la tasa fija opcional de la Publicación 15 del IRS, sección 7 (22 % en 2024, 2025 y 2026), y el sueldo ordinario del mismo recibo, por la hoja 1A. Con "aggregate" se suman al sueldo ordinario pagado con ellos o, pagados aparte, al último sueldo ordinario y a los suplementarios pagados desde entonces; el impuesto se calcula sobre el total y se resta lo que esos pagos ya retuvieron. Con cualquiera de las dos, se usa la suma cuando al trabajador no se le retuvo impuesto de su sueldo ordinario este año ni el anterior, y lo que pase de 1,000,000 de dólares de salarios suplementarios del año calendario retiene la tasa obligatoria (37 %). El impuesto estatal no lee esta clave.',
  'policy.us_supplemental_wage_method.rationale':
    'Publicación 15 del IRS, sección 7, como la cita payroll.md de este sistema: un pago suplementario identificado aparte puede retener una tasa fija de 22 % («no se permite otro porcentaje») o sumarse al sueldo ordinario (método 1b), y sólo por el método 1b cuando no se retuvo impuesto del sueldo ordinario en el año calendario en curso ni en el anterior. Este sistema revisa esa condición por sí mismo y aplica el método 1b donde la ley lo exige, así que "flat_rate" sólo se usa donde la Publicación 15 lo permite. Entre los dos, la tasa fija no retiene menos en el caso común: la suma calcula el impuesto como si el bono se pagara cada periodo, así que para un trabajador cuyo sueldo y bono no pasan del tramo de 22 % retiene menos (un soltero con 2,000.00 catorcenales en 2026: un bono de 5,000.00 retiene 1,100.00 con la tasa fija contra 1,090.54 sumado, y uno de 1,000.00, 220.00 contra 164.23). Es la opción conservadora del ADR-0006. Un despacho cuyos trabajadores ganan por encima del tramo de 24 %, donde la suma retiene más, contesta "aggregate".',
  'policy.us_supplemental_wage_method.why':
    'La Publicación 15 deja al patrón elegir cómo retener sobre un bono pagado aparte, y los dos métodos retienen importes distintos.',
  'policy.us_supplemental_wage_method.what':
    'Con "flat_rate" el recibo retiene el 22 % de los salarios suplementarios. Con "aggregate" los sumo al sueldo ordinario, calculo el impuesto sobre el total y resto lo ya retenido.',
  'policy.us_supplemental_wage_method.if_skipped': 'El recibo retiene el 22 % fijo, o por la suma donde la ley lo exige.',
  'policy.us_supplemental_wage_method.option.flat_rate': 'Tasa fija opcional: 22 % de los salarios suplementarios (Publicación 15, sección 7, método 1a)',
  'policy.us_supplemental_wage_method.option.aggregate': 'Suma: se agregan al sueldo ordinario, menos el impuesto ya retenido (método 1b)',

  'policy.cash_over_limit_outside_ingestion.question':
    'Cuando una factura se liquida en efectivo por encima del límite de la LISR fuera de la ingesta de CFDI, ¿qué hago?',
  'policy.cash_over_limit_outside_ingestion.impact':
    'Gobierna `bill approve` (para una factura cuyo CFDI dice FormaPago 01) y `payment create --method cash`. Con "signal" la operación devuelve un hallazgo de deducibilidad en riesgo y no cambia nada. Con "draft_reclassification" además propone, como borrador que una persona aprueba, pasar el gasto y el IVA de la factura a la cuenta no deducible. Con "ignore" no dice nada. Una factura que creó la ingesta nunca se vuelve a juzgar: su respuesta a `efectivo_no_deducible` prevalece.',
  'policy.cash_over_limit_outside_ingestion.rationale':
    'La LISR art. 27 fr. III niega la deducción de lo pagado en efectivo por encima del límite, y la LIVA art. 5 fr. I niega con ella el acreditamiento del IVA; pero la ley atiende a cómo se pagó de verdad, y una factura sola no lo prueba (el método del CFDI puede ser el equivocado, la misma excepción que ofrece la ingesta). Los libros conservan lo asentado (NIF A-1, representación fiel) y se avisa a una persona, con las cifras, antes de presentar la declaración.',
  'policy.cash_over_limit_outside_ingestion.why':
    'El efectivo por encima del límite vuelve no deducible el gasto, pero sólo si de verdad se pagó en efectivo. Algunos despachos quieren un borrador listo, otros sólo el aviso.',
  'policy.cash_over_limit_outside_ingestion.what':
    'Comparo el efectivo con el límite vigente en la fecha del pago y lo informo; con "draft_reclassification" dejo un borrador en la cola de revisión.',
  'policy.cash_over_limit_outside_ingestion.if_skipped': 'Lo señalo y no cambio nada.',
  'policy.cash_over_limit_outside_ingestion.option.signal': 'Señalarlo y no cambiar nada: decide una persona',
  'policy.cash_over_limit_outside_ingestion.option.draft_reclassification':
    'Señalarlo y proponer la reclasificación a no deducible como borrador',
  'policy.cash_over_limit_outside_ingestion.option.ignore': 'No decir nada',

  // MNE-001-345 · el texto del hallazgo de efectivo sobre el límite (LISR art. 27 fr. III).
  'cash_limit.finding.at_approve':
    '{bill}: el CFDI declara pago en efectivo por {amount} MXN (con fecha {date}), por encima del límite de {limit} de la LISR art. 27 fr. III: la deducción y el acreditamiento del IVA (LIVA art. 5 fr. I) están en riesgo si de verdad se pagó en efectivo. No se reclasificó nada.',
  'cash_limit.finding.at_payment':
    '{bill}: {amount} MXN pagados en efectivo el {date} superan el límite de {limit} de la LISR art. 27 fr. III: la deducción y el acreditamiento del IVA (LIVA art. 5 fr. I) están en riesgo. No se reclasificó nada.',
  'cash_limit.finding.unavailable':
    '{bill}: pagado en efectivo el {date}, pero ninguna vigencia del límite de la LISR art. 27 fr. III cubre esa fecha, así que no se pudo juzgar. Siembra el parámetro legal y revísalo.',
  'cash_limit.finding.draft_proposed': 'Se dejó un borrador de reclasificación en la cola de revisión ({count}).',
  'cash_limit.finding.draft_failed': 'No se pudo proponer el borrador de reclasificación: {reason}.',

  // ---- MNE-001-1053 · the LISR art. 27 fr. III cash limit measured in MXN outside the ingestion (issue #123) ----
  'cash_limit.finding.at_approve_converted':
    '{bill}: el CFDI declara pago en efectivo por {original} {currency}, {amount} MXN a {rate} (el tipo con que se contabiliza la factura), con fecha {date}, por encima del límite de {limit} de la LISR art. 27 fr. III: la deducción y el acreditamiento del IVA (LIVA art. 5 fr. I) están en riesgo si de verdad se pagó en efectivo. No se reclasificó nada.',
  'cash_limit.finding.at_payment_converted':
    '{bill}: {original} {currency} pagados en efectivo el {date}, {amount} MXN a {rate} (el tipo con que se contabiliza el pago), superan el límite de {limit} de la LISR art. 27 fr. III: la deducción y el acreditamiento del IVA (LIVA art. 5 fr. I) están en riesgo. No se reclasificó nada.',
  'cash_limit.finding.no_peso_rate':
    '{bill}: {amount} {currency} en efectivo con fecha {date}, pero no se conoce un tipo de cambio de {currency} a MXN para ese importe (los libros se llevan en {functional}), así que no se pudo medir contra el límite de la LISR art. 27 fr. III, que está en pesos. Revísalo.',
  // ---- end of MNE-001-1053 ----

  'policy.time_zone.question':
    '¿En qué zona horaria cae el «hoy» de estos libros?',
  'policy.time_zone.impact':
    'Cada fecha que el sistema llena por su cuenta —una nota de crédito creada sin --date, por ejemplo— es el día de calendario en esta zona en ese momento. A las 20:00 en la Ciudad de México ya es el día siguiente en UTC; una fecha tomada de UTC deja el documento en el día siguiente y, el último día de un mes, en el periodo y la serie de folios siguientes.',
  'policy.time_zone.rationale':
    'La mayoría de los libros mexicanos llevan la hora del centro, que no tiene horario de verano desde 2022. Se acepta cualquier zona IANA; una que el entorno de ejecución no conoce se rechaza, porque una zona mal escrita caería si no en algún otro reloj sin decirlo.',
  'policy.time_zone.why':
    'El reloj del servidor corre en UTC. Si el día con el que se fecha un documento es el de la Ciudad de México, el de Tijuana o el de Cancún es un hecho de tus libros que no puedo adivinar.',
  'policy.time_zone.what':
    'Tomo el día de calendario en esta zona cada vez que no me dan una fecha.',
  'policy.time_zone.if_skipped':
    'Uso el día de la Ciudad de México.',
  'policy.time_zone.option.america_mexico_city':
    'Centro de México (UTC−6 todo el año)',
  'policy.time_zone.option.america_tijuana':
    'Baja California (sigue el horario de verano de EE. UU.)',
  'policy.time_zone.option.america_cancun':
    'Quintana Roo (UTC−5 todo el año)',
  'policy.time_zone.option.america_hermosillo':
    'Sonora (UTC−7 todo el año)',
  // ==== end of policy.* ===============================================
  // ==== pending.* and policy_preview.* — the `pending` screen by key (I10 · #152, MNE-001-091) ====
  'pending.board.empty':
    'Nada pendiente. Estás al corriente.',
  'pending.board.work':
    '{count, plural, one {# cosa por resolver} other {# cosas por resolver}}',
  'pending.board.warnings_only':
    'sólo avisos',
  'pending.board.draft':
    '{count, plural, one {# borrador espera} other {# borradores esperan}} tu aprobación',
  'pending.board.question':
    '{count, plural, one {# pregunta sin responder} other {# preguntas sin responder}} de la IA',
  'pending.board.outbox':
    '{count, plural, one {# escritura en cola} other {# escrituras en cola}} hacia {providers}',
  'pending.board.credential_expired':
    '{kind, select, efirma {tu e.firma YA VENCIÓ: renuévala} other {tu CSD YA VENCIÓ: renuévalo}} en el SAT',
  'pending.board.credential_expires':
    'tu {label} vence en {days, plural, one {# día} other {# días}}',
  'pending.board.period_close':
    '{count, plural, one {# periodo terminado sigue} other {# periodos terminados siguen}} sin cerrar',
  'pending.board.minimum_wage_zone':
    'la zona de salario mínimo no está declarada: {count, plural, one {# trabajador se calcula} other {# trabajadores se calculan}} con el mínimo general',
  'pending.board.period_example':
    '{period} (terminó el {date})',
  'pending.policies.none':
    'No hay definiciones pendientes.',
  'pending.policies.operating_with':
    ' — operando con: {value}',
  'pending.policies.no_default':
    ' — sin valor por omisión',
  'pending.policies.heading':
    'Por definir ({count})',
  'pending.policies.heading_note':
    ' — mientras tanto se opera con los valores por omisión',
  'pending.policies.define_hint':
    '→  mnemosine pending define <clave> <valor>',
  'pending.policies.label.impact':
    'impacto',
  'pending.policies.label.why':
    'por qué lo pregunto',
  'pending.policies.label.what':
    'qué hago con tu respuesta',
  'pending.policies.label.if_skipped':
    'si lo omites',
  'pending.policies.label.in_your_data':
    'en tus datos:',
  'pending.policies.label.why_default':
    'por qué ese valor por omisión',
  'pending.policies.already_defined':
    'Ya definidas',
  'pending.policies.dismissed_value':
    '(descartada)',
  'pending.define.not_found':
    'No hay una decisión pendiente con la clave "{key}". Consulta las abiertas con: mnemosine pending',
  'pending.define.input_hint':
    '(número, valor libre, o vacío para cancelar)',
  'pending.define.cancelled':
    'Cancelado; sigue pendiente.',
  'pending.define.ambiguous':
    '"{typed}" es a la vez la opción {typed} ({byPosition}) y el valor {byValue}. Escribe p para la opción {typed}, v para el valor {byValue}, o déjalo vacío para cancelar.',
  'pending.define.done':
    '✔ {key} = {value}',
  'pending.define.remaining':
    '{count, plural, one {# definición sigue pendiente} other {# definiciones siguen pendientes}}.',
  'pending.dismiss.done':
    '✘ {key} descartada.',
  'pending.reopen.done':
    '↻ {key} vuelve a estar pendiente.',
  // ---- MNE-001-324 part 2: a pending writer acts on the tenant answer of one jurisdiction ----
  'pending.jurisdiction.invalid':
    '--jurisdiction acepta MX o US, y "{value}" no es ninguna de las dos.',
  'pending.jurisdiction.other_entity':
    '--jurisdiction {code} contesta por las entidades de {code}, y {entity} es de {fiscal}: nombra una de {code} con --entity, o quita --jurisdiction.',
  'pending.jurisdiction.scope':
    '  Es la respuesta del despacho para {code}: la lee toda entidad de {code} que no tenga respuesta propia.',
  // ---- end of MNE-001-324 part 2 ----
  // ---- MNE-001-325: a key that does not apply, and pending explain ----
  'pending.jurisdiction.not_applicable':
    '"{key}" no aplica a las entidades de {code}: ahí no se pregunta. No se escribió nada.',
  'pending.explain.not_found':
    'No hay ninguna política con la clave "{key}". Lístalas con: mnemosine pending --all',
  'pending.explain.heading':
    '{key} · {scope}',
  'pending.explain.scope.entity':
    'entidad {entity}, jurisdicción fiscal {code}',
  'pending.explain.scope.jurisdiction':
    'la respuesta del despacho para {code}',
  'pending.explain.link.entity':
    'Entidad',
  'pending.explain.link.tenant_jurisdiction':
    'Despacho × {code}',
  'pending.explain.link.tenant':
    'Despacho, toda jurisdicción',
  'pending.explain.link.jurisdiction_default':
    'Valor por omisión de {code}',
  'pending.explain.link.universal_default':
    'Valor por omisión universal',
  'pending.explain.state.out_of_scope':
    'no está en este alcance',
  'pending.explain.state.absent':
    'sin fila',
  'pending.explain.state.pending':
    'fila pendiente, sin respuesta',
  'pending.explain.state.dismissed':
    'fila descartada, sin respuesta',
  'pending.explain.state.resolved':
    'contestada: {value}',
  'pending.explain.state.declared':
    'declarado: {value}',
  'pending.explain.state.none':
    'no declara ninguno',
  'pending.explain.value':
    'Valor en uso: {value} (eslabón {n}).',
  'pending.explain.why.entity':
    'El despacho contestó esta clave para esta entidad, el eslabón más específico.',
  'pending.explain.why.tenant_jurisdiction':
    'El despacho contestó esta clave para toda entidad de {code}, y este alcance no tiene una fila propia delante.',
  'pending.explain.why.tenant':
    'El despacho contestó esta clave para todo el despacho, y ningún eslabón más específico tiene una fila delante.',
  'pending.explain.why.jurisdiction_default':
    'Ninguna respuesta del despacho rige este alcance, y el catálogo declara un valor por omisión para {code}.',
  'pending.explain.why.universal_default':
    'Ninguna respuesta del despacho rige este alcance, y {code} no declara un valor por omisión propio: contesta el universal.',
  'pending.explain.shadowed':
    'La fila de «{by}» va primero y no tiene respuesta, así que la respuesta de «{answer}», debajo, no cuenta. Para cambiarlo, define o reabre la clave en ese alcance.',
  'pending.explain.not_applicable':
    'Esta clave no aplica a las entidades de {code}: ahí no se siembra, no se lista ni se pregunta, y un lector que aún la consulte recibe el valor de arriba.',
  // ---- end of MNE-001-325 ----
  'policy_preview.threshold.intro':
    'De {count, plural, one {tu # factura recibida} other {tus # facturas recibidas}}:',
  'policy_preview.threshold.line':
    '  · con {threshold} → te preguntaría {asked, plural, one {# vez} other {# veces}} ({pct})',
  'policy_preview.auto_post.intro':
    'De {total, plural, one {el # borrador} other {los # borradores}} que he propuesto hasta ahora:',
  'policy_preview.auto_post.counts':
    '  · aprobaste {approved} y rechazaste {rejected}',
  'policy_preview.auto_post.rejected':
    '  · una tasa de rechazo mayor que cero es motivo para mantenerlo apagado hasta que se asiente',
  'policy_preview.auto_post.track_record':
    '  · aún sin rechazos: un historial que respalda encenderlo',
  'policy_preview.auto_post.too_few':
    '  · todavía son muy pocos para saber cuántas veces acertaría',
  'policy_preview.auto_post.shadow_some':
    '  · sombra: {verdicts, plural, one {# veredicto} other {# veredictos}} en {days, plural, one {# día} other {# días}}, {decided, plural, one {# decidido} other {# decididos}} por una persona, acuerdo {agreement} (encender "on" exige al menos {minDays} días, {minDecided} decididos y {minAgreement} de acuerdo)',
  'policy_preview.auto_post.shadow_none':
    '  · aún sin historial de sombra: responde "shadow" primero; "on" exige esa evidencia',
  'policy_preview.amounts.intro':
    'Tus facturas recibidas, por importe:',
  'policy_preview.amounts.half':
    '  · la mitad está por debajo de {amount}',
  'policy_preview.amounts.nine_of_ten':
    '  · 9 de cada 10 están por debajo de {amount}',
  'policy_preview.amounts.largest':
    '  · la mayor fue de {amount}',
  'policy_preview.amounts.cap':
    '  · un tope de {cap} cubriría el {pct} de ellas',
  'policy_preview.inventory.some':
    'Veo {count, plural, one {# movimiento contabilizado} other {# movimientos contabilizados}} en cuentas de inventario: parece que los llevas.',
  'policy_preview.inventory.none':
    'Aún no veo movimientos en cuentas de inventario.',
  'policy_preview.restaurants.none':
    'Aún no hay facturas de restaurantes en tu historial.',
  'policy_preview.restaurants.intro':
    '{count, plural, one {# factura de restaurante} other {# facturas de restaurantes}} por {total}:',
  'policy_preview.restaurants.deductible':
    '  · deducible ({rate}): {amount}',
  'policy_preview.restaurants.non_deductible':
    '  · no deducible: {amount}',
  'policy_preview.efirma.none':
    'Aún no hay accesos a la e.firma registrados.',
  'policy_preview.efirma.summary':
    '{count, plural, one {# acceso cuenta} other {# accesos cuentan}} para el tope en {days, plural, one {# día} other {# días}} (~{perDay} por día).',
  'policy_preview.closed_period.some':
    '{count, plural, one {# factura de tu historial cae} other {# facturas de tu historial caen}} en periodos ya cerrados.',
  'policy_preview.closed_period.none':
    'Hasta ahora no hay facturas de periodos cerrados.',
  // ==== end of pending.* and policy_preview.* ====================================

  // --- El kernel: confirmación y salida --------------------------------
  confirm_answer_not_understood:
    'no entendí «{answer}»: responde y/s para sí, n para no',

  confirm_yes_no_suffix: '[s/N]',
  confirm_yes_no_suffix_default_yes: '[S/n]',

  no_changes_ledger_untouched: 'Sin cambios: el mayor no se tocó.',

  no_changes_no_terminal:
    'Sin cambios: no hay terminal donde confirmar. Añade -y para que `{command}` corra ' +
    'sin preguntar, o --dry-run para ver el efecto completo sin escribir nada.',

  // --- Los ensayos, que dicen qué se deshizo ---------------------------
  dry_run_rolled_back: 'Ensayo: se escribió de verdad y se deshizo.',

  dry_run_no_asset_created: 'Ensayo: la transacción se deshizo. No se creó ningún activo.',

  dry_run_ledger_untouched: 'Ensayo: el mayor no se tocó y no se escribió ningún renglón.',

  // --- Los tres `(s)` que el plural propio viene a jubilar -------------
  cfdi_cancelled_by_issuer:
    '{count, plural, one {# CFDI cancelado} other {# CFDI cancelados}} por el emisor: ' +
    'revisa su efecto contable con cfdi list --json',

  diot_checks_passed:
    'sin hallazgos: la DIOT pasa ' +
    '{count, plural, one {la # verificación pedida} other {las # verificaciones pedidas}}.',

  diot_findings_summary:
    '{blocking, plural, one {# bloqueante} other {# bloqueantes}}, ' +
    '{warnings, plural, one {# aviso} other {# avisos}}. ' +
    'Un bloqueante impide capturar la declaración.',

  // --- El único `select` de la siembra ---------------------------------
  prepaid_row_skipped:
    '{reason, select, ' +
    'coverage_not_started {la cobertura todavía no empieza} ' +
    'coverage_ended {la cobertura ya terminó} ' +
    'zero_month_row {el renglón del mes es cero} ' +
    'no_balance_left {no queda saldo por devengar} ' +
    'other {no hay nada que devengar este mes}}',

  // --- Prosa de listado ------------------------------------------------
  prepaid_no_live_schedule: 'No hay ningún calendario vivo en esta entidad.',

  prepaid_no_schedule_covers_date: 'Ningún calendario cubre el {date}. Con -a se listan todos.',

  bank_run_hit_cap:
    'La corrida llegó a su tope: quedan movimientos sin evaluar. Vuelve a correrla.',
  // ====================================================================
  // I7 · EL CROMO DEL CLI, EL KERNEL Y LAS HOJAS DE `mnemosine.ts`
  //
  // EL ESPAÑOL DE UN TÍTULO DE COMMANDER NO ES UNA TRADUCCIÓN LIBRE. `Uso:`,
  // `Opciones:` y `Comandos:` son las palabras con las que un contador mexicano
  // ya lee cualquier binario traducido; inventar sinónimos aquí obligaría a
  // aprender dos vocabularios para la misma pantalla.
  //
  // LO QUE NO SE TRADUCE, y está decidido: los NOMBRES de las banderas
  // (`--dry-run`, `--entity`) y de los comandos. La R8 del catálogo dice que
  // el nombre canónico sigue en inglés con alias español; lo que se traduce es
  // el TEXTO que los explica. Por eso `--dry-run` aparece igual en las dos
  // columnas y `compute and show the full effect` no.
  // ====================================================================

  // --- El cromo que Commander maqueta solo -----------------------------
  'cli.chrome.usage': 'Uso:',
  'cli.chrome.arguments': 'Argumentos:',
  'cli.chrome.options': 'Opciones:',
  'cli.chrome.global_options': 'Opciones globales:',
  'cli.chrome.commands': 'Comandos:',
  'cli.chrome.help_description': 'muestra la ayuda del comando',
  'cli.chrome.version_description': 'imprime el número de versión',

  // --- Los errores que Commander escribe por `outputError` -------------
  'cli.error.unknown_command': 'error: no existe el comando «{name}»',
  'cli.error.unknown_option': 'error: no existe la opción «{flag}»',
  'cli.error.missing_argument': 'error: falta el argumento obligatorio «{name}»',
  'cli.error.option_missing_argument': 'error: a la opción «{flags}» le falta su valor',
  'cli.error.missing_mandatory_option': 'error: falta la opción obligatoria «{flags}»',
  'cli.error.did_you_mean': '(¿Querías decir {suggestion}?)',
  'cli.error.did_you_mean_one_of': '(¿Querías decir alguno de {suggestions}?)',

  // --- The machine error of a leaf asked for JSON (MNE-001-698) ---------
  'cli.error.internal':
    'El comando falló por un error interno (de la base de datos, la red o el sistema); ' +
    'sus detalles no forman parte de un error de máquina.',
  'cli.error.internal_remedy': 'Corre el mismo comando sin --json para leer los detalles.',

  // --- El diccionario de banderas (`src/cli/kernel/flags.ts`) ----------
  'cli.flag.entity': 'entidad legal sobre la que operar (por omisión, la activa)',
  'cli.flag.tenant_scope': 'inquilino (despacho) al que se acota lo que se lee y se escribe',
  'cli.flag.user': 'usuario que actúa, para la atribución y los permisos',
  'cli.flag.format': 'formato de salida',
  'cli.flag.json': 'atajo de --format json',
  'cli.flag.output': 'escribe en un archivo en vez de en la salida estándar',
  'cli.flag.fields':
    'columnas separadas por comas; sin valor, lista las disponibles',
  'cli.flag.quiet': 'sólo identificadores, uno por renglón, para encadenar por tubería',
  'cli.flag.limit': 'máximo de renglones a devolver',
  'cli.flag.offset': 'salta estos renglones',
  'cli.flag.status': 'filtra por estado del ciclo de vida (se puede repetir)',
  'cli.flag.all': 'sin límite por omisión; incluye lo archivado y lo cerrado',
  'cli.flag.period':
    'selector de periodo: 2026-07, 2026-Q3, FY2026, last-month, 2026-01..2026-06',
  'cli.flag.since': 'límite inferior inclusivo (AAAA-MM-DD)',
  'cli.flag.until': 'límite superior inclusivo (AAAA-MM-DD)',
  'cli.flag.as_of': 'fecha de valuación o de saldo (AAAA-MM-DD)',
  'cli.flag.date_basis': 'a qué fecha se aplican los filtros',
  'cli.flag.strict': 'trata los avisos como bloqueantes (salida 4)',
  'cli.flag.force':
    'pasa por encima de una validación bloqueante (periodo cerrado, fecha de bloqueo, ' +
    'duplicado); exige --reason',
  'cli.flag.note': 'anotación libre que se guarda con el registro',

  'cli.flag.error_not_whole_number':
    '{name} tiene que ser un entero no negativo; llegó "{value}".',
  'cli.flag.error_not_port': '{name} tiene que ser un puerto entre 0 y 65535; llegó "{value}".',
  'cli.flag.error_not_origin':
    '{name} tiene que ser sólo un origen —esquema, anfitrión y puerto, sin ruta—; llegó "{value}".',
  'cli.flag.error_empty': '{name} no puede ir vacía.',
  'cli.flag.error_not_date': '{name} tiene que ser una fecha AAAA-MM-DD; llegó "{value}".',

  // --- Las banderas que inyecta la declaración de riesgo (risk.ts) -----
  'cli.flag.dry_run':
    'calcula y muestra el efecto completo; no escribe nada ni llama a nada externo',
  'cli.flag.yes': 'omite la confirmación',
  'cli.flag.idempotency_key':
    'llave de deduplicación del cliente, guardada al tener éxito: un reintento con la misma ' +
    'llave y la misma carga devuelve el resultado registrado',
  'cli.flag.idempotency_key_unhonored':
    'este comando TODAVÍA NO la honra: un reintento vuelve a escribir en vez de devolver el ' +
    'resultado registrado',
  'cli.flag.idempotency_key_unneeded':
    'no hace falta: este comando ya deduplica por el estado que escribe; se acepta y se ignora',
  'cli.flag.live': 'realiza el efecto externo de verdad (por omisión se usa el entorno de pruebas)',
  'cli.flag.reason': 'justificación que queda en el rastro de auditoría (obligatoria)',

  // --- La compuerta de mutación (`src/cli/kernel/risk.ts`) -------------
  'cli.risk.key_not_honored':
    '«{command}» acepta --idempotency-key porque su clase de riesgo la exige, pero TODAVÍA NO ' +
    'LA HONRA: {reason}. La llave «{key}» no deduplicaría nada: un reintento volvería a ' +
    'escribir. Vuelve a ejecutar SIN la llave y comprueba antes el estado del dominio que este ' +
    'comando toca (el documento, el saldo o el asiento), o repite con --dry-run para ver qué haría.',
  'cli.risk.undeclared':
    '«{command}» pide una compuerta de mutación sin haber declarado su riesgo. Toda hoja que ' +
    'muta declara con `declareRisk` junto a su registro; sin declaración no hay confirmación, ' +
    'ni marcha seca, ni rastro de auditoría que decir.',
  'cli.risk.force_needs_reason':
    '--force pasa por encima de una regla de seguridad, así que exige --reason "<por qué>". ' +
    'El motivo queda escrito en el rastro de auditoría.',
  'cli.risk.undo_needs_reason':
    '«{command}» deshace o revoca algo, así que exige --reason "<por qué>".',
  'cli.risk.gate_flags_not_honored':
    '"{command}" acepta {flags} pero su manejador todavía no las honra: ejecutaría de verdad ' +
    'mientras la bandera promete lo contrario. Se rechaza en vez de fingir. (La bandera existe ' +
    'porque la clase de riesgo la exige; el cableado del manejador es trabajo de CLI-F2.)',

  // --- La entidad activa (`src/cli/kernel/entity-context.ts`) ----------
  'cli.entity.database_unreachable':
    'No se pudo llegar a la base al resolver la entidad activa ({entity}): {detail}',
  'cli.entity.database_unreachable_remedy':
    'mnemosine doctor   (y revisa DATABASE_URL en .env)',
  'cli.entity.pinned_unresolved': 'La entidad fijada ({entity}) no se pudo resolver: {detail}',
  'cli.entity.pinned_unresolved_remedy':
    'mnemosine entity use <id|nombre>   (o `mnemosine entity unset` para soltarla)',
  'cli.entity.pin_was_kept': 'La entidad fijada se conservó.',
  'cli.entity.must_be_named':
    'Este comando cambia datos, así que no va a adivinar la entidad. Nómbrala con ' +
    '--entity <id|nombre> o fija una con `mnemosine entity use`.',

  // --- El renderizador (`src/cli/kernel/output.ts`) --------------------
  'cli.output.unknown_format': 'No existe el --format "{value}". Usa uno de: {formats}.',
  'cli.output.unknown_fields': 'Campos que no existen: {unknown}. Disponibles: {available}.',

  // --- La salida (`src/cli/kernel/exit.ts`) ----------------------------
  'cli.exit.aborted': 'Cancelado.',

  // --- La raíz y sus dos banderas globales -----------------------------
  'help.root.description':
    'Asistente contable con IA — conversa con tu contabilidad desde la terminal',
  'cli.flag.tenant_root':
    'Inquilino sobre el que operar. Precedencia: esta bandera > MNEMOSINE_TENANT > ' +
    'mnemosine.config.json. Acota TODA consulta por RLS',
  'cli.flag.locale':
    'Idioma y convenciones de lo que se IMPRIME ({locales}). Precedencia: esta bandera > ' +
    '{envVar} ({envAlias} es su alias permanente) > ~/.mnemosine/config.json > ' +
    './mnemosine.config.json > lo que diga el inquilino > {fallback}. No cambia nada de lo que ' +
    'se entrega a una autoridad',

  // --- Las hojas que `src/cli/mnemosine.ts` registra por su cuenta ------
  'help.entities.description':
    'Lista las entidades legales activas (en desuso: usa `mnemosine entity list`)',
  'help.providers.description':
    'Lista los proveedores de modelos configurados (los de fábrica + mnemosine.config.json)',
  'help.ask.description': 'Hace una sola pregunta y sale',
  'help.chat.description': 'Abre una sesión de conversación (es el comando por omisión)',
  'help.sessions.description':
    'Lista las sesiones de conversación recientes (retoma una con: mnemosine chat --resume <id>)',
  'help.drafts.description': 'Lista los borradores de póliza que creó la IA',
  'help.review.description':
    'Revisa los borradores pendientes: aprobar (crea la póliza y la contabiliza), corregir y ' +
    'aprobar, o rechazar — un rechazo puede sembrar el criterio para la próxima vez',
  'review.draft.bill_to_be_born':
    'Aprobar crea la factura del proveedor del CFDI {uuid} · emisor {issuer} ({rfc}) · método {method} · total {total}',
  'review.draft.invoice_to_be_born':
    'Aprobar crea la factura al cliente del CFDI emitido {uuid} · cliente {customer} ({rfc}) · método {method} · total {total}',
  'review.vendor.register_prompt': '¿Dar de alta al proveedor {name} (RFC {rfc})?',
  'review.vendor.not_registered':
    'No se dio de alta al proveedor: no se contabilizó nada y el borrador sigue pendiente.',
  'help.ingest.argument.files':
    'Rutas a los XML de CFDI; con --kind zip o metadata, los ZIP o archivos de metadatos descargados del SAT',
  'help.ingest.option.kind':
    'Qué son los archivos: xml (CFDI uno por uno), zip (paquete del SAT con XML: carga el censo e ingiere ' +
    'cada XML) o metadata (archivo de metadatos del SAT separado por `~`, suelto o en ZIP: sólo carga el censo)',
  // MNE-001-143 (#440): `src/cli/sat-download-commands.ts`, la descarga masiva de CFDI del SAT.
  'help.sat.download.option.entity': 'Entidad legal',
  'help.sat.download.option.user': 'Quién actúa (por omisión: el único usuario activo)',
  'help.sat.download.option.json': 'Salida legible por máquina',
  'help.sat.download.option.format': 'Formato de salida: table o json',
  'help.sat.download.argument.id': 'Solicitud de descarga: su id local o el id que le dio el SAT',
  'help.sat.download.create.description':
    'Pide al SAT los CFDI de un periodo (se niega antes de llamar si el tope de por vida de XML está agotado)',
  'help.sat.download.create.option.since': 'Primer día, AAAA-MM-DD',
  'help.sat.download.create.option.until': 'Último día, AAAA-MM-DD',
  'help.sat.download.create.option.direction': 'issued (emitidos) o received (recibidos)',
  'help.sat.download.create.option.kind':
    'metadata o xml (xml gasta una de las 2 solicitudes de por vida del periodo)',
  'help.sat.download.check.description':
    'Pregunta al SAT el estado de una solicitud y lo guarda junto con los ids de sus paquetes (el 5004 es éxito con cero filas)',
  'help.sat.download.check.option.wait': 'Seguir preguntando hasta que la solicitud deje de estar abierta',
  'help.sat.download.check.option.timeout': 'Dejar de esperar tras estos segundos',
  'help.sat.download.check.option.strict': 'Salir con error salvo que la solicitud haya terminado con paquetes',
  'help.sat.download.status.description':
    'Último estado conocido de una solicitud, leído del espejo local (no llama al SAT)',
  'help.sat.download.list.description': 'Las solicitudes de descarga de la entidad con su estado, número de CFDI y paquetes',
  'help.sat.download.list.option.status': 'Sólo este estado',
  'help.sat.download.list.option.since': 'Sólo solicitudes cuyo periodo termina en este día o después, AAAA-MM-DD',
  'help.sat.download.list.option.limit': 'Cuántas mostrar',
  'help.sat.package.description': 'Paquetes de una solicitud de descarga terminada',
  'help.sat.package.download.description':
    'Baja los paquetes de una solicitud terminada, archiva cada ZIP por bytes y con --import los carga',
  'help.sat.package.download.option.output': 'Escribe además cada ZIP en este directorio',
  'help.sat.package.download.option.package': 'Sólo este paquete de la solicitud',
  'help.sat.package.download.option.import':
    'Carga el censo y pasa los XML por la ingesta de siempre (import_source sat_download)',
  'help.sat.quota.description': 'El tope de por vida del SAT para solicitudes de XML idénticas',
  'help.sat.quota.show.description':
    'Qué periodos tienen agotadas sus 2 solicitudes de XML de por vida y a cuáles les quedan (lee el contador local)',
  'help.sat.quota.show.option.since': 'Periodos que terminan en este día o después, AAAA-MM-DD',
  'help.sat.quota.show.option.until': 'Periodos que empiezan en este día o antes, AAAA-MM-DD',
  // MNE-001-143 (#440): the runtime messages of `src/cli/sat-download-commands.ts`, by key.
  'sat.dl.bad_day':
    '{flag} debe ser un día, AAAA-MM-DD (se recibió "{value}")',
  'sat.dl.bad_format':
    '--format debe ser table o json (se recibió "{value}")',
  'sat.dl.bad_positive':
    '{flag} debe ser un entero mayor que 0 (se recibió "{value}")',
  'sat.dl.bad_direction':
    '--direction debe ser issued o received (se recibió "{value}")',
  'sat.dl.bad_kind':
    '--kind debe ser metadata o xml (se recibió "{value}")',
  'sat.dl.since_after_until':
    '--since debe ser anterior a --until',
  'sat.dl.request_not_found':
    'La solicitud de descarga {id} no existe para esta entidad',
  'sat.dl.describe':
    '{id} · {direction} {kind} del {from} al {to} · {status}{count}{packages}{error}',
  'sat.dl.describe.count':
    ' · {n} comprobante(s)',
  'sat.dl.describe.packages':
    ' · {archived}/{total} paquete(s) archivado(s)',
  'sat.dl.create.plan':
    '{direction} {kind} {start}..{end} para {entity} ({rfc})',
  'sat.dl.create.plan_left':
    ' · solicitudes XML de por vida que quedan para este periodo según el contador propio de esta entidad: {n} (el SAT cuenta por RFC y parámetros: otra entidad u otro despacho pudo gastarlas)',
  'sat.dl.create.would':
    'Se pediría al SAT {plan}',
  'sat.dl.create.not_sent':
    'No se envió: {plan}',
  'sat.dl.create.spent':
    'El tope de por vida de este periodo está agotado: una corrida real se niega antes de llamar al SAT.',
  'sat.dl.create.dry_note':
    '(simulacro: no se escribió nada y no se llamó al SAT)',
  'sat.dl.create.live_note':
    'Pedir al SAT usa la e.firma y es opt-in: vuelve a correr con --live.',
  'sat.dl.create.confirm':
    'Esto gasta una de las {limit} solicitudes XML de por vida del periodo ({plan}). Escribe "yes": ',
  'sat.dl.create.cancelled':
    'Cancelado. No se pidió nada.',
  'sat.dl.create.done':
    '{repeat}{mark} solicitud {id} · {status}{error}',
  'sat.dl.create.repeat':
    'Ya se pidió con esta llave: ',
  'sat.dl.create.follow':
    'Síguela con: mnemosine sat download check {id} --live',
  'sat.dl.check.would':
    'Se preguntaría al SAT por {request}',
  'sat.dl.check.not_asked':
    'No se preguntó al SAT por {request}',
  'sat.dl.check.dry_note':
    '(simulacro: no se llamó al SAT)',
  'sat.dl.check.live_note':
    'Preguntar al SAT usa la e.firma: vuelve a correr con --live.',
  'sat.dl.check.rate_limit':
    'Se detuvo tras {polls} consulta(s): se alcanzó el tope diario de accesos a la e.firma (quedan 0 en esta ventana de 24 h). Cada consulta usa uno y bajar los paquetes también necesita: espera a que se libere la ventana y corre check --live otra vez (los paquetes caducan 72 h después de estar listos).',
  'sat.dl.check.budget':
    'Se detuvo tras {polls} consulta(s) para reservar accesos de la e.firma para bajar los paquetes. Vuelve a correr check --live más tarde.',
  'sat.dl.check.timeout':
    'Se dejó de esperar tras {polls} consulta(s); la solicitud sigue abierta. Vuelve a correr check --live más tarde.',
  'sat.dl.list.empty':
    'No hay solicitudes de descarga.',
  'sat.dl.quota.empty':
    'No hay solicitudes XML contadas. Las de metadata no tienen tope.',
  'sat.dl.quota.spent':
    '✘ agotado (irrecuperable)',
  'sat.dl.quota.left':
    '· quedan {n}',
  'sat.dl.quota.line':
    '{state} · {direction} {from}..{to} · {made}/{limit} usadas',
  'sat.dl.package.no_data':
    'El SAT respondió que esta solicitud no tiene datos: no hay nada que bajar.',
  'sat.dl.package.rejected':
    'El SAT rechazó esta solicitud: no hay paquetes. Corrige los parámetros y pide de nuevo.',
  'sat.dl.package.expired':
    'Esta solicitud caducó en el SAT (los paquetes duran 72 h): pídela de nuevo.',
  'sat.dl.package.open':
    'La solicitud {id} está {status}: aún no tiene paquetes. Corre: mnemosine sat download check {id} --live',
  'sat.dl.package.failed':
    'La solicitud {id} está {status}: no tiene paquetes; revisa su estado con `sat download status`.',
  'sat.dl.package.no_such':
    'La solicitud {id} no tiene el paquete {package}',
  'sat.dl.package.would':
    '{lead} {missing} de {total} paquete(s); {kept} ya archivado(s){import}.',
  'sat.dl.package.would_lead':
    'Se bajarían',
  'sat.dl.package.not_lead':
    'No se bajaron:',
  'sat.dl.package.then_import':
    '; luego se cargarían con la ingesta',
  'sat.dl.package.dry_note':
    '(simulacro: no se llamó al SAT y no se escribió nada)',
  'sat.dl.package.live_note':
    'Bajar usa la e.firma y es opt-in: vuelve a correr con --live. Los paquetes caducan en el SAT 72 h después de estar listos.',
  'sat.dl.package.archived':
    '✔ {id} · {bytes} bytes · huella sha256 {sha} · {where}',
  'sat.dl.package.where_archive':
    'ya estaba archivado',
  'sat.dl.package.where_new':
    'archivado',
  'sat.dl.package.output_written':
    '  se escribió {file}',
  'sat.dl.package.output_same':
    '  {file} ya tiene estos bytes',
  'sat.dl.package.output_differs':
    '{file} ya existe con otros bytes: no se sobrescribió',
  'sat.dl.ingest.line':
    '  ingesta: {counts}',
  'sat.dl.ingest.nothing':
    'nada',
  'sat.dl.ingest.to_code':
    '{n} quedaron en la bandeja para codificar (sin proveedor de modelo, o requieren una decisión)',
  // MNE-001-096 (#312): `src/cli/ingest-census.ts`, el censo del SAT que carga `ingest --kind zip|metadata`.
  'ingest.census.bad_kind': 'se esperaba uno de {valid}',
  'ingest.census.flag_not_for_metadata':
    '{flags}: no aplica a --kind metadata, que sólo carga el censo y no ingiere nada',
  'ingest.census.no_rfc': 'La entidad no tiene RFC: el censo no puede distinguir emitidos de recibidos.',
  'ingest.census.not_zip': '{file} no es un archivo ZIP.',
  'ingest.census.bad_zip': '{file}: no se puede leer el ZIP ({detail}).',
  'ingest.census.not_metadata': '{file}: no es un archivo de metadatos del SAT (falta(n) la(s) columna(s) {columns}).',
  'ingest.census.invalid.field_count': '{found} campos, el encabezado tiene {expected}',
  'ingest.census.invalid.status': 'Estatus «{value}» no es ni 1 ni 0',
  'ingest.census.invalid.field': '{field} inválido',
  'ingest.census.invalid.xml': 'no es un CFDI legible ({detail})',
  'ingest.census.title': 'Censo del SAT ({kind})',
  'ingest.census.summary': '{total} CFDI ({issued} emitidos, {received} recibidos)',
  'ingest.census.by_month': 'por mes: {months}',
  'ingest.census.completeness':
    '{counted} cuentan para la completitud según {key} ({types}); {others} de otros tipos quedan en el censo',
  'ingest.census.counts': '{foreign} no son de esta entidad · {invalid} inválidos',
  'ingest.census.more_invalid': '… y {count} más',
  'ingest.census.loaded': 'Censo cargado de {file}: {inserted} nuevos, {refreshed} ya conocidos.',
  'ingest.census.dry_run': '(dry-run: el censo se leyó, no se cargó.)',
  // MNE-001-144 (#441): las cancelaciones del SAT en el censo llegan al espejo y a la factura;
  // MNE-001-431 (#643): y a la factura de proveedor.
  'ingest.census.marks':
    'Cancelados por el SAT: {mirror, plural, one {# CFDI marcado} other {# CFDI marcados}} en el espejo, ' +
    '{invoices, plural, one {# factura marcada como cancelada} other {# facturas marcadas como canceladas}}, ' +
    '{bills, plural, one {# factura de proveedor marcada} other {# facturas de proveedor marcadas}}.',
  'ingest.census.cancelled_booked':
    '{document} ({date}) lleva el CFDI {uuid}, que el SAT reporta cancelado. No se revirtió nada: ' +
    'su estado, su póliza y su saldo se quedan hasta que el contador decida.',
  'ingest.census.document.invoice': 'Factura {number}',
  'ingest.census.document.credit_note': 'Nota de crédito {number}',
  'ingest.census.document.bill': 'Factura de proveedor {number}',
  'help.ingest.description':
    'Ingesta por lote de CFDI (XML): reglas → clasificación por IA → borradores (o alta ' +
    'automática según los umbrales)',
  'help.lang.description':
    'Muestra o fija tu idioma: el del CLI y el de las respuestas del agente (los alias en español ' +
    'funcionan siempre)',
  'help.onboard.description':
    'Importa la contabilidad de un cliente desde un sistema externo (catálogo de cuentas + ' +
    'saldos iniciales)',
  'help.outbox.description':
    'Operaciones encoladas para sistemas contables externos: listar, revisar y ejecutar',
  'help.outbox.list.description': 'Lista las operaciones externas encoladas (por omisión, las pendientes)',
  'help.outbox.run.description':
    'Ejecuta las operaciones encoladas contra el sistema externo del cliente (el efecto real ' +
    'exige --live)',
  'help.question.description':
    'Las preguntas pendientes del agente: listar, responder (queda como precedente) o descartar',
  'help.question.list.description': 'Lista las preguntas del agente (por omisión, las pendientes)',
  'help.question.answer.description':
    'Responde una pregunta (la respuesta queda como precedente), o atiende la cola de pendientes',
  'help.login.description': 'Inicia sesión con tu proveedor de identidad (OIDC)',
  'help.logout.description': 'Borra la credencial guardada en esta máquina',
  'help.whoami.description': 'Muestra la credencial activa y hasta cuándo sirve',
  'help.subscription.description':
    'Suscripciones a eventos salientes: a quién avisamos y qué no se pudo entregar',

  // --- W0 · `src/cli/web-command.ts`, the web gateway's operator entry ---
  'help.web.description': 'El tablero en el navegador: un gateway de sólo lectura delante de la API',
  'help.web.start.description':
    'Arranca el gateway web, que guarda la sesión del navegador y reenvía lecturas a /v1; corre hasta ' +
    'Ctrl+C (en producción se usa node dist/gateway/main.js)',
  'help.web.start.port': 'Puerto en el que escucha (por omisión: GATEWAY_PORT, si no 8080)',
  'help.web.start.host': 'Dirección en la que escucha (por omisión: GATEWAY_HOST, si no 127.0.0.1)',
  'help.web.start.api_url': 'Origen de la API a la que reenvía (por omisión: GATEWAY_API_URL)',
  'help.web.start.public_origin':
    'Origen que abre el navegador, y bajo el que contesta el gateway (por omisión: GATEWAY_PUBLIC_ORIGIN)',
  'web.start.listening': 'Abre {origin} en el navegador. Ctrl+C detiene el gateway.',

  // ==== I7 · EL PILOTO: `src/cli/bank-command.ts` (issue #149) =====
  // --- Los analizadores de bandera: uso (2), no validación (4) ---------
  'receipt.withholding.unreadable':
    'No entiendo la retención "{spec}": escribe "isr:1000" o "iva:1066.67", y con varias facturas antepón el folio ("INV-2026-00042:isr:1000").',
  'receipt.withholding.which_invoice':
    'Con varias facturas, la retención "{spec}" tiene que decir de cuál es ("INV-2026-00042:{spec}").',
  'receipt.withholding.not_applied':
    'La retención "{spec}" nombra {invoice}, que no está entre las --invoice de esta aplicación.',
  'receipt.withholding.negative': 'Una retención no puede ser negativa ({amount}).',
  'receipt.withholding.cash_required':
    'El efectivo aplicado a {invoice} debe ser mayor que cero (llegó {amount}): una retención viaja con una aplicación de efectivo, nunca se aplica sola.',
  'receipt.withholding.exceeds_due':
    '{invoice} debe {due} y se intentan aplicar {settled} ({cash} cobrado + {withheld} retenido).',
  'receipt.withholding.vat_cap': '{invoice} traslada {cap} de IVA: el cliente no puede retener más que eso.',
  'receipt.withholding.isr_cap': '{invoice} tiene un subtotal de {cap}: el ISR retenido no puede pasar de ahí.',
  'receipt.withholding.booked_at_issuance':
    '{invoice} ya registró la retención del cliente ({amount}) al emitirse: su cuenta por cobrar es el neto que paga el cliente. Aplica sólo el efectivo; --withholding es para facturas cuya cuenta por cobrar se registró en bruto.',
  // MNE-001-572 (#789): el anticipo de un cheque retenido no se aplica contra IVA que nadie ha causado.
  'receipt.apply.cheque_advance_not_cashed':
    'El cobro {receipt} es un cheque que el banco no ha cobrado, y aplicarlo a {invoice} cancelaría {iva} del IVA de su anticipo, que no se causa hasta el cobro (LIVA art. 1-B, segundo párrafo). Registra primero el cobro con `mnemosine bank check reconcile --receipt {receipt}` y luego aplícalo; esto lo gobierna la clave del panel {key}. No se escribió nada.',
  'receipt.apply.cheque_advance_deferral_ppd_only':
    'La clave del panel {key} dice defer_to_cashing, que compensa el IVA del anticipo contra la parte que una factura PPD libera el día del cobro. {invoice} es una factura PUE de otro tratamiento que el cobro {receipt}: no libera ninguna parte, y aplicarla ya cancelaría {iva} de IVA que nadie ha causado (LIVA art. 1-B, segundo párrafo). Registra primero el cobro con `mnemosine bank check reconcile --receipt {receipt}` y luego aplícalo. No se escribió nada.',
  'receipt.unapply.iva_at_cashing':
    'Los {iva} de IVA que este efectivo lleva de vuelta a cuenta se causan el día en que el banco cobra el cheque (LIVA art. 1-B, segundo párrafo): registrar ese cobro con bank check reconcile --receipt los postea.',
  // MNE-001-574 (#792): desaplicar un cobro sin tratamiento deja causado el IVA de su cobro.
  'receipt.unapply.iva_kept': 'IVA que se queda causado {iva} (LIVA art. 1-B)',
  // MNE-001-585 (#792): con repark_same_month una aplicación liberada en un mes anterior deja su IVA causado.
  'receipt.unapply.iva_kept_later_month':
    'IVA que se queda causado {iva} (LIVA art. 1-B): {key} re-aparca sólo en el mes en que se liberó el IVA, y se liberó antes de {month}, en un mes que puede estar ya declarado',
  'receipt.apply.other_customer':
    '{invoice} es del cliente {invoiceCustomer} y el cobro {receipt} es del cliente {receiptCustomer}: el saldo a cuenta sólo salda facturas de su propio cliente. Registra el cobro a nombre de {invoiceCustomer}, o aplica {receipt} a una factura de {receiptCustomer}.',
  // MNE-001-460 (#623): una aplicación y una desaplicación llevan fecha.
  'receipt.apply.date_future':
    'El cobro {receipt} no se puede aplicar el {date}: es posterior a hoy ({today}) en la zona horaria de la entidad. No se aplicó nada.',
  'receipt.unapply.date_future':
    'El cobro {receipt} no se puede desaplicar el {date}: es posterior a hoy ({today}) en la zona horaria de la entidad. No se desaplicó nada.',
  'receipt.apply.date_before_last_event':
    'El último asiento del cobro {receipt} es del {since}: una aplicación fechada el {date} aplicaría su efectivo antes de que eso ocurriera. Féchala el {since} o después. No se aplicó nada.',
  // MNE-001-779: `since` cannot see a cashing that posted no entry, the cash being still on account.
  'receipt.apply.date_before_cashing':
    'El banco cobró el cheque del cobro {receipt} el {cashedOn}: una aplicación fechada el {date} aplicaría su efectivo, y causaría el IVA que cobra, antes de que el cheque se pagara. Féchala el {cashedOn} o después. No se aplicó nada.',
  'receipt.unapply.date_before_last_event':
    'El último asiento del cobro {receipt} es del {since}: una desaplicación fechada el {date} lo desharía antes de que ocurriera. Féchala el {since} o después. No se desaplicó nada.',
  'receipt.apply.date_before_invoice':
    '{invoice} es del {invoiceDate}: el efectivo aplicado el {date} la saldaría antes de que existiera la venta. Fecha la aplicación el {invoiceDate} o después. No se aplicó nada.',
  'credit_note.advance.exceeds_invoiced_advance':
    'La nota de crédito {note} aplica un anticipo de {requested}, y el cliente {customer} tiene {available} en facturas de anticipo sin aplicar. No se posteó nada. El saldo a cuenta se aplica con `receipt apply`; un anticipo registrado con una póliza se aplica con una póliza.',
  // MNE-001-489 (#692): why a received credit note waits for a person.
  'credit_note.received.refusal.not_received': 'El CFDI {note} es de {issuer} para {receiver}: la entidad no es su receptor. Sólo una nota de crédito que un proveedor le emitió a la entidad se contabiliza contra un gasto.',
  'credit_note.received.refusal.not_credit_note': 'El CFDI {note} es tipo {type} con TipoRelacion {relation}. Sólo un tipo E con TipoRelacion 01 (nota de crédito) o 03 (devolución) se contabiliza contra un gasto.',
  'credit_note.received.refusal.note_foreign_currency': 'La nota de crédito {note} está en {currency}. Una nota de crédito recibida se contabiliza sólo cuando ella y su gasto están en la moneda de la entidad; ésta espera a una persona.',
  'credit_note.received.refusal.other_taxes': 'La nota de crédito {note} trae un impuesto distinto del IVA trasladado (IEPS, un impuesto local o una retención). Espera a una persona.',
  'credit_note.received.refusal.related_bills': 'La nota de crédito {note} tiene que nombrar exactamente un gasto de esta entidad entre sus CFDI relacionados, y nombra {count}.',
  'credit_note.received.refusal.bill_foreign_currency': 'El gasto {bill} está en {currency}. La nota de crédito {note} se contabiliza sólo cuando ella y su gasto están en la moneda de la entidad; espera a una persona.',
  'credit_note.received.refusal.other_vendor': 'La nota de crédito {note} la emitió {issuer}, y el gasto {bill} es del proveedor {vendor}. Una nota de crédito sólo baja un gasto de su propio emisor.',
  'credit_note.received.refusal.bill_not_payable': 'El gasto {bill} está en "{status}". La nota de crédito {note} se contabiliza sólo contra un gasto en {payable}.',
  'credit_note.received.refusal.release_not_recorded': 'Un pago aplicado al gasto {bill} no guardó el IVA que liberó, así que no se puede saber cuánto IVA pendiente le queda al gasto. La nota de crédito {note} espera a una persona.',
  'credit_note.received.refusal.exceeds_balance': 'La nota de crédito {note} es por {total} y el gasto {bill} debe {due}. Una nota de crédito mayor que el saldo de su gasto no se contabiliza.',
  'credit_note.received.refusal.vat_out_of_proportion': 'La nota de crédito {note} trae {vat} de IVA, y en la proporción del gasto {bill} traería {expected}. Un gasto con más de una tasa de IVA no dice qué parte baja la nota; espera a una persona.',
  'credit_note.received.refusal.capitalised_line': 'El gasto {bill} tiene un renglón en una cuenta con el rol {role}. La nota de crédito {note} bajaría un activo y no un gasto; espera a una persona.',
  'credit_note.received.closed_period': 'La nota de crédito {note} tiene fecha {date}, en un periodo que está cerrado. Espera a que se conteste la política del periodo cerrado: mnemosine pending define cfdi_periodo_cerrado periodo_actual',
  'payment.apply.other_vendor':
    '{bill} es del proveedor {billVendor} y el pago {payment} es del proveedor {paymentVendor}: el saldo a cuenta sólo salda gastos de su propio proveedor. Registra el pago a nombre de {billVendor}, o aplica {payment} a un gasto de {paymentVendor}.',
  // MNE-001-678 (#787): a vendor application is dated.
  'payment.apply.date_future':
    'El pago {payment} no se puede aplicar el {date}: es posterior a hoy ({today}) en la zona horaria de la entidad. No se aplicó nada.',
  'payment.apply.date_before_last_event':
    'El último asiento del pago {payment} es del {since}: una aplicación fechada el {date} aplicaría su efectivo antes de que eso ocurriera. Féchala el {since} o después. No se aplicó nada.',
  // MNE-001-746: `since` cannot see a cashing that posted no entry, the cash being still on account.
  'payment.apply.date_before_cashing':
    'El banco cobró el cheque del pago {payment} el {cashedOn}: una aplicación fechada el {date} aplicaría su efectivo, y acreditaría el IVA que paga, antes de que el cheque se pagara. Féchala el {cashedOn} o después. No se aplicó nada.',
  'payment.apply.date_before_bill':
    '{bill} es del {billDate}: el efectivo aplicado el {date} lo saldaría antes de que existiera el gasto. Fecha la aplicación el {billDate} o después. No se aplicó nada.',
  'payment.apply.date_period_closed':
    'El pago {payment} no se puede aplicar el {date}: ese día no tiene un periodo fiscal abierto (está en cierre duro, bloqueado o nunca se abrió). Fecha la aplicación en un periodo abierto. No se aplicó nada.',
  // MNE-001-458 (#623): a customer advance recorded with its IVA treatment.
  'receipt.advance.treatment_unknown':
    'No conozco el tratamiento de IVA "{value}" para un anticipo: declara uno de {allowed}.',
  // MNE-001-462 (#623): the excess of a collection left on account is an advance.
  'receipt.advance.tax_rate_needs_on_account':
    'Con una factura, --tax-rate declara el tratamiento del excedente que un cobro deja a cuenta, así que va con --on-account. Sin él el efectivo sólo liquida la factura. No se registró nada.',
  'receipt.advance.nothing_on_account':
    'Se declaró un tratamiento para el efectivo que este cobro de {amount} deja a cuenta, y no deja nada: lo aplica todo a facturas. Quita --tax-rate, o registra el importe que excede lo que deben. No se registró nada.',
  'receipt.excess.from': 'tasa de {invoices}',
  'receipt.excess.from_highest': 'tasa de {invoices}: lleva varias y se supone la más alta; --tax-rate declara otra',
  'receipt.excess.from_exempt': 'tasa de {invoices}: ninguno de sus tratamientos lleva IVA y se supone exento; --tax-rate declara otro',
  'receipt.advance.not_mexican_books':
    'Esta entidad no lleva libros mexicanos, así que un anticipo no lleva tratamiento de IVA: regístralo sin él y el importe completo va a su cuenta de anticipos de clientes.',
  'receipt.advance.cheque_held':
    'Recibido con cheque, su IVA de {iva} se causa el día en que el banco lo cobra (LIVA art. 1-B, segundo párrafo): hasta entonces el importe completo espera en anticipos de clientes, y registrar el cobro con bank check reconcile --receipt pasa el IVA al IVA trasladado ese día.',
  // MNE-001-421 (#623): the advance from the terminal.
  'receipt.advance.needs_customer':
    'Indica la factura que este dinero liquida, o el cliente que lo pagó con --customer: sin factura se registra como anticipo.',
  'receipt.advance.rate_required':
    'Un anticipo sin factura causa su IVA al cobrarse (LIVA art. 1-B), y la tasa de una venta que aún no ocurre es un dato que tú declaras, nunca un valor por omisión: agrega --tax-rate 16, 8, 0, exempt o not-subject. No se registró nada.',
  'receipt.advance.figures': 'base {base}, IVA {iva}, tasa {rate}',
  'receipt.advance.label': 'Anticipo',
  'receipt.cheque.cashed_label': 'Cheque cobrado',
  'receipt.cheque.cashed': '{date} · movimiento bancario {transaction}',
  'receipt.cheque.not_cashed': 'sin registrar todavía (`bank check reconcile --receipt`)',
  'receipt.advance.confirm':
    '¿Registrar {amount} recibidos de {customer} como anticipo sin factura{figures} en {entity}? Esto postea en el mayor.',
  // MNE-001-509 (#701): a reversed receipt says what happened to the money.
  'receipt.reverse.cause_unknown':
    'La causa «{value}» de una reversa no se conoce: declara not_collected (el dinero nunca fue tuyo) o taken_back (llegó y te lo quitaron). No se escribió nada.',
  'receipt.reverse.warning.card_not_collected':
    'Este cobro se pagó con tarjeta, y una tarjeta se paga cuando se acepta (LIVA art. 1-B): not_collected dice que el dinero nunca fue tuyo. Si llegó y el banco te lo quitó, como en un contracargo, la causa es taken_back.',
  'receipt.reverse.warning.cause_not_stated':
    'No se declaró causa, y sólo un cheque tiene una por omisión: el IVA de este cobro se queda en el mes en que se cobró hasta que se declare una causa (not_collected o taken_back) con `cobro causa registrar`.',
  'receipt.reverse.cause.stated': 'causa {cause}',
  'receipt.reverse.cause.defaulted':
    'causa not_collected, tomada por omisión: un cheque se paga el día que el banco lo cobra',
  'receipt.reverse.cause.none': 'sin causa declarada',
  // MNE-001-511 (#701): the cause of a receipt reversed with none, stated afterwards.
  'receipt.cause.not_reversed':
    'El cobro {number} está en «{status}»: la causa sólo se declara para un cobro reversado. No se escribió nada.',
  'receipt.cause.balance_transfer':
    'El cobro {number} es un traspaso de crédito de un cliente: no movió dinero, así que su reversa no tiene causa que declarar. No se escribió nada.',
  'receipt.cause.none_for_transfer': 'ninguna: un traspaso de crédito de un cliente no movió dinero',
  'receipt.cause.already_stated':
    'El cobro {number} ya tiene su causa, {cause}, declarada el {stated_at}: una causa declarada no se sobrescribe. No se escribió nada.',
  'receipt.cause.reason_required':
    'Declarar la causa de una reversa exige --reason "<por qué>": queda escrito en el rastro de auditoría.',
  'receipt.cause.would_state': 'Declararía la causa {cause} para la reversa de {number}',
  'receipt.cause.confirm':
    '¿Declarar {cause} como la causa de la reversa de {number}? Se escribe una sola vez y no se puede corregir; no postea nada en el mayor.',
  'receipt.cause.stated': '{number}: causa {cause}, declarada el {stated_at}; no se posteó nada',
  // MNE-001-605 (#809): the live allocation a reversed receipt still has, closed by a person.
  'receipt.allocation.close.not_reversed':
    'El cobro {number} está en «{status}»: así sólo se cierra la aplicación viva de un cobro reversado, porque sólo la reversa ya reabrió su factura. No se escribió nada.',
  'receipt.allocation.close.nothing_live':
    'El cobro {number} no tiene ninguna aplicación viva sobre {invoice}: no hay qué cerrar. No se escribió nada.',
  'receipt.allocation.close.after_reversal':
    'La aplicación viva de {number} sobre {invoice} se escribió después de reversar el cobro, así que la reversa nunca reabrió la factura por ella: cerrarla sola dejaría la factura corta. Repórtala. No se escribió nada.',
  'receipt.allocation.close.would_close':
    'Cerraría {count} aplicación(es) viva(s) de {number} sobre {invoice}, {amount}, con la fecha de la reversa ({closed_at}); no postea nada ni toca la factura',
  'receipt.allocation.close.confirm':
    '¿Cerrar {count} aplicación(es) viva(s) del cobro reversado {number} sobre {invoice} ({amount})? La reversa ya reabrió la factura y reflejó sus pólizas; esto sólo cierra la fila, con la fecha de la reversa, y no postea nada. No se puede deshacer.',
  'receipt.allocation.close.closed':
    '{number}: {count} aplicación(es) sobre {invoice} cerrada(s) ({amount}), con la fecha de la reversa ({closed_at}); no se posteó nada',
  'receipt.allocation.close.dry_run': 'Ensayo: el cierre sí corrió y se deshizo; no se escribió nada.',
  'receipt.allocation.close.key_unneeded': 'un reintento no encuentra ninguna aplicación viva sobre esa factura y se rechaza',
  // MNE-001-498 (#695): el saldo a cuenta de un cliente, traspasado a otro cliente.
  'receipt.transfer.reason_required':
    'Traspasar el crédito de un cliente exige --reason "<el acuerdo>": queda escrito en el rastro de auditoría y en el traspaso. No se escribió nada.',
  'receipt.transfer.amount_invalid':
    'El importe «{amount}» de un traspaso tiene que ser mayor que cero, con 4 decimales a lo más. No se escribió nada.',
  'receipt.transfer.not_mexican_books':
    'Esta entidad no lleva libros mexicanos: el traspaso de crédito de un cliente está hecho para ellos (su IVA se causa cuando el crédito salda una factura, LIVA art. 1o.-B). No se escribió nada.',
  'receipt.transfer.not_completed':
    'El cobro {receipt} está en «{status}»: sólo un cobro completado tiene saldo a cuenta que traspasar. No se escribió nada.',
  'receipt.transfer.not_functional_currency':
    'El cobro {receipt} está en {currency}: sólo se traspasa saldo a cuenta en {functional}, porque el traspaso mueve su importe en anticipos de clientes tal como está. No se escribió nada.',
  'receipt.transfer.source_is_transfer':
    'El cobro {receipt} ya es un traspaso de crédito de un cliente: no se pasa a un tercer cliente. Para corregirlo, revérsalo con `mnemosine receipt reverse {receipt} --reason "<por qué>"` y traspasa desde el cobro original. No se escribió nada.',
  'receipt.transfer.kept_caused':
    'El saldo a cuenta de {receipt} volvió de una desaplicación que mantuvo causado su IVA o su IEPS: ese impuesto se lee de las aplicaciones de este mismo cobro y no puede seguir al crédito hacia otro cliente. Aplícalo mejor a facturas de este cliente. No se escribió nada.',
  'receipt.transfer.cheque_not_cashed':
    'El cobro {receipt} es un cheque que el banco no ha cobrado: no está cobrado hasta que se cobra (LIVA art. 1-B), y una devolución tendría que deshacer un crédito con el que el otro cliente ya cuenta. Registra primero el cobro con `mnemosine bank check reconcile --receipt {receipt}`. No se escribió nada.',
  'receipt.transfer.same_customer':
    'El cobro {receipt} ya es de {customer}: un traspaso mueve el saldo a cuenta a otro cliente. No se escribió nada.',
  'receipt.transfer.exceeds_on_account':
    'El cobro {receipt} tiene {onAccount} a cuenta y se traspasarían {amount}: el saldo a cuenta no alcanza. No se escribió nada.',
  'receipt.transfer.date_future':
    'El cobro {receipt} no se puede traspasar el {date}: es posterior a hoy ({today}) en la zona horaria de la entidad. No se escribió nada.',
  'receipt.transfer.date_before_last_event':
    'El último asiento del cobro {receipt} es del {since}: un traspaso fechado el {date} cedería su efectivo antes de que eso ocurriera. Féchalo el {since} o después. No se escribió nada.',
  // MNE-001-779: the bound of an application holds for a transfer, which takes a check only once cashed.
  'receipt.transfer.date_before_cashing':
    'El banco cobró el cheque del cobro {receipt} el {cashedOn}: un traspaso fechado el {date} cedería su efectivo antes de que el cheque se pagara. Féchalo el {cashedOn} o después. No se escribió nada.',
  'receipt.reverse.has_transfer':
    'Parte del saldo a cuenta de {receipt} se traspasó a otro cliente ({transfers}): reversar el cobro dejaría ese crédito sin dinero detrás. Reversa primero el traspaso con `mnemosine receipt reverse <traspaso> --reason "<por qué>"`. No se escribió nada.',
  'receipt.reverse.transfer_applied':
    'El traspaso {receipt} está aplicado a {invoices}: reversarlo quitaría un crédito que ya las saldó. Desaplícalo primero. No se escribió nada.',
  'receipt.reverse.transfer_carries_caused':
    'El saldo a cuenta del traspaso {receipt} volvió de una desaplicación que mantuvo causado su IVA o su IEPS: reversarlo devolvería al cobro original el efectivo sin ese impuesto. Aplícalo de nuevo a facturas del cliente. No se escribió nada.',
  'receipt.reverse.transfer_cause':
    'El traspaso {receipt} no movió dinero, así que su reversa no tiene causa: córrela sin --cause. No se escribió nada.',
  'receipt.transfer.carries': 'Lleva un anticipo de base {base} e IVA {iva}, causado cuando se cobró el origen',
  'receipt.transfer.would_transfer': 'Traspasaría {amount} de {source} de {from} a {to} el {date}',
  'receipt.transfer.on_account': '{party} a cuenta: {before} → {after}',
  'receipt.transfer.confirm':
    '¿Traspasar {amount} del saldo a cuenta de {source} de {from} a {to} el {date} en {entity}? Esto postea en el mayor.',
  'receipt.transfer.recorded': '{number}: {amount} de {source} traspasados de {from} a {to} el {date} · asiento {entry}',
  // MNE-001-568 (#612): el rastro de un pago registrado, completado con su evidencia.
  'payment.trace.nothing_given':
    'Di qué completar: --check-number, --to-account, --to-bank, --to-foreign-bank o --bank. No se escribió nada.',
  'payment.trace.reason_required':
    'Completar el rastro de un pago exige --reason "<por qué>", con la evidencia de la que sale: queda escrito en el rastro de auditoría.',
  'payment.trace.too_long':
    '{flag} admite hasta {max} caracteres en el nodo de pago del archivo de pólizas del SAT, y se dieron {length}. No se escribió nada.',
  'payment.trace.not_completable':
    'El pago {number} está en «{status}»: sólo un pago completado o reversado tiene un asiento posteado cuya póliza declara su rastro. No se escribió nada.',
  'payment.trace.already_captured':
    'El pago {number} ya tiene {stored} en {flag}: sólo se completa un campo vacío, y corregir un valor capturado no es este comando. No se escribió nada.',
  'payment.trace.race': '{number} cambió mientras se completaba su rastro; no se escribió nada.',
  // MNE-001-571 (#612): el aviso al capturar es el hallazgo del generador para esa póliza.
  'payment.capture.untraced_voucher':
    'Cuando el SAT pida las pólizas del periodo, `mnemosine e-accounting voucher generate` nombrará la póliza {entry} de {number}:',
  // MNE-001-401 (#532): 999 is "N/A" in c_Banco; alone it names no bank.
  'payment.capture.foreign_code_without_name':
    '--to-bank 999 es «N/A» en el catálogo c_Banco del SAT y no nombra ningún banco. Si el banco es extranjero, da su nombre con --to-foreign-bank (la póliza le pone el 999); si es nacional, su propia clave. La póliza llevará un aviso.',
  // MNE-001-570 (#612): el rastro de un cobro registrado.
  'receipt.trace.nothing_given':
    'Di qué completar: --check-number, --payer-bank, --payer-account, --payer-foreign-bank o --bank. No se escribió nada.',
  // MNE-001-594 (#695): un traspaso de crédito de un cliente no movió dinero, así que no tiene rastro.
  'receipt.trace.balance_transfer':
    '{number} es un traspaso de crédito de un cliente desde {source}: no se movió dinero, así que no tiene cheque, banco del cliente ni cuenta bancaria que completar, y ninguna póliza los declara. El rastro va en {source}, el cobro que recibió el dinero. No se escribió nada.',
  // MNE-001-569 (#612): la cuenta bancaria que se liga después tiene que ser la que movió el asiento.
  'payment.trace.bank_no_entry':
    'El pago {number} no tiene asiento posteado: no hay renglón del mayor contra el cual cotejar una cuenta bancaria. No se escribió nada.',
  'payment.trace.bank_not_in_entry':
    'El asiento {entry} del pago {number} movió {moved}; «{account}» postea a {candidate}. Ligarla haría que la póliza declarara un banco que el mayor no movió. No se escribió nada.',
  'payment.trace.would_complete': 'Completaría {number}: {fields}',
  'payment.trace.confirm':
    '¿Completar {fields} en {number}? Sólo se llenan campos vacíos, y no se postea nada en el mayor.',
  'payment.trace.completed': '{number}: {fields} completado; no se posteó nada',
  'payment.trace.unchanged': '{number}: {fields} ya tenía ese valor; no se escribió nada para eso',
  'payment.trace.period_not_open':
    'El periodo {period} está en {status}: no cambia ninguna cifra del mayor; un archivo de pólizas generado ahora declarará este dato.',
  'payment.trace.archived_files':
    '{count, plural, one {# archivo de pólizas} other {# archivos de pólizas}} de {period} se archivaron antes de este complemento: se quedan como están, y uno generado ahora será distinto de ellos.',
  'receipt.advance.cfdi_owed':
    'no se debe: un anticipo se documenta con el CFDI de anticipo que emite el cliente (Anexo 20, Apéndice 6), no con un REP',
  'receipt.advance.invoice_already_booked':
    '{customer} tiene abierta {invoices}, y su propia póliza ya abonó anticipos de clientes: un CFDI de anticipo en libros. El dinero de ese anticipo se registra contra ella (receipt record {invoice}), no como un anticipo nuevo. Sigue sólo si éste es otro anticipo.',
  // MNE-001-422 / MNE-001-461 (#623): an advance applied to its sale's invoice cancels the IVA it caused.
  'receipt.advance.iva_cancelled': 'IVA del anticipo cancelado {iva}',
  'receipt.advance.iva_restored': 'IVA del anticipo devuelto {iva}',
  // MNE-001-573 (#789): a PUE invoice of a month before its cheque advance was cashed.
  'receipt.advance.iva_before_cashing':
    'El IVA del anticipo de {iva} cancelado en {invoice} se causa el {cashed}, el día en que el banco cobró el cheque (LIVA art. 1-B, segundo párrafo), y {invoice}, una PUE, ya lo causó en {month}: el IVA trasladado de ese mes lleva lo que correspondía al día del cobro, y esta aplicación cancela el del anticipo en su propio mes. Revisa la declaración de {month}.',
  'receipt.advance.iva_caused_twice':
    'El IVA del anticipo, {iva}, que se cancela en {invoice} también se causó en {month} por esa factura, una PUE emitida el día del anticipo o antes (LIVA art. 1-B): el IVA trasladado de ese mes lo llevó dos veces, y esta aplicación lo cancela en su propio mes. Revisa la declaración de {month}.',
  'bank.parse.date_invalid': '{flag} debe ser una fecha real en formato YYYY-MM-DD; llegó "{value}".',
  'bank.parse.amount_invalid': '{flag} debe ser un importe decimal; llegó "{value}".',
  'bank.parse.rate_invalid': '{flag} debe ser una tasa decimal; llegó "{value}".',
  'bank.parse.rate_out_of_range':
    '{flag} va entre 0 y 1, no en porcentaje: 0.16 para el 16%, 0.0125 para el 1.25%, 0 para ' +
    'ninguna. Llegó "{value}".',
  'bank.parse.account_type_unknown':
    '--type "{value}" no es un tipo de cuenta. Los cinco son: {types}.',
  'bank.parse.account_status_unknown':
    '--status {values} no existe para una cuenta bancaria: sólo active y archived.',
  'bank.parse.transaction_status_unknown':
    '-s {values} no existe para un movimiento bancario: sólo matched y unmatched. El resto de su ' +
    'estado —de qué estado de cuenta vino, qué lo explica— se lee con `bank transaction show`.',
  'bank.parse.unmatched_contradicts_status':
    '--unmatched y `-s matched` piden lo contrario. --unmatched es el atajo de `-s unmatched`: ' +
    'pasa uno de los dos.',
  'bank.parse.direction_unknown':
    '--direction "{value}" no existe: in es dinero que entra (importe positivo) y out el que sale.',
  'bank.parse.id_list_empty': '{flag} llegó vacía: nombra al menos un identificador.',
  'bank.parse.id_list_invalid':
    '{flag} {values} no es un identificador: se esperan uuid separados por comas, como los que ' +
    'imprime `bank transaction list -q`.',
  'bank.parse.uuid_invalid': '{flag} "{value}" no es un identificador: se espera un uuid.',
  'bank.parse.matchable_type_unknown':
    '"{value}" no es un tipo cotejable. Los cinco son: {types}. Escribe <tipo>:<id>, o sólo <id> ' +
    'para una partida de póliza.',
  'bank.parse.book_item_uuid_missing':
    '--book-item "{value}" no trae un identificador válido después del tipo.',
  'bank.parse.residual_unknown':
    '--residual "{value}" no existe. keep deja el residual vivo como partida conciliatoria; ' +
    'write-off lo cancela contra la cuenta que diga --write-off-account.',
  'bank.parse.unapply_reason_required':
    '--reason es obligatorio y es un CÓDIGO, no prosa: {codes}. Una taxonomía cerrada es lo que ' +
    'permite preguntar cuántos cotejos se deshicieron por documento cancelado este trimestre; un ' +
    'campo libre contesta eso con un grep.',
  'bank.parse.item_type_unknown':
    '--type "{value}" no es un tipo de partida conciliatoria. Los seis son: {types}.',
  'bank.parse.adjustment_type_unknown':
    '--type "{value}" no es un tipo de ajuste de conciliación. Los cinco son: {types}.',
  'bank.parse.run_step_unknown':
    '--stop-at "{value}" no es un paso del pase guiado. Los cinco, en orden: {steps}. Ninguno ' +
    'llega a `approve` ni a `post`.',
  'bank.parse.session_status_one_only':
    '-s admite un estado a la vez en esta hoja (llegaron {count}): {statuses}. Sin la bandera ' +
    'salen los cuatro.',
  'bank.parse.session_status_unknown':
    '-s "{value}" no es un estado de sesión de conciliación. Los cuatro son: {statuses}.',
  'bank.parse.item_status_unknown':
    '-s {values} no existe para una partida conciliatoria: sólo open y resolved. Una partida ' +
    'resuelta dejó de explicar una diferencia y por eso no sale por omisión.',
  'bank.query.unclosed_quote': 'La consulta "{query}" abre una comilla y no la cierra.',
  'bank.query.term_unknown':
    'La consulta no conoce el término "{term}:". Los que hay son {terms}, y una palabra sin ' +
    'prefijo busca en la descripción. El resto se acota con banderas (--account, --since, ' +
    '--until, --direction, --type).',
  'bank.query.term_without_value': 'El término "{term}" no trae valor: escribe {key}:<valor>.',
  'bank.query.amount_invalid':
    '"amt:{value}" no es un importe. La forma es amt:250, amt:>1000, amt:<=99.99 o amt:-250 ' +
    '(con signo compara el importe tal cual; sin signo, la magnitud).',
  'bank.query.narrows_nothing':
    'La consulta "{query}" no acota nada. Nombra al menos un término ({terms}), o quítala para ' +
    'listar todo.',

  // --- Lo que comparten todas las hojas de la familia -------------------
  'bank.list.hit_limit':
    'Se {count, plural, one {listó # fila} other {listaron # filas}}, que es el tope de --limit: ' +
    'puede haber más. Sube --limit, o usa --all en `{command}`.',
  'bank.offset.unsupported':
    '--offset no está implementado en esta familia: la consulta ordena y acota con --limit, sin ' +
    'cursor estable. {alternative}',
  'bank.offset.narrow_accounts': 'Acota con [query], --type o --currency, o pide todo con --all.',
  'bank.offset.narrow_statements': 'Acota con --account, --since o --until.',
  'bank.offset.narrow_sessions': 'Acota con --account, --period o -s, o pide todo con --all.',
  'bank.confirm.taken_as_no': '{reason}; lo tomo como no.',
  'bank.aborted.no_changes': 'Sin cambios.',
  'bank.idempotency.hit':
    'Idempotency hit: la llave "{key}" ya consumó este acto — {what}. Nada se ejecutó otra vez; ' +
    'esto es el resultado grabado.',

  // --- bank account -----------------------------------------------------
  'bank.account.create.dry_run':
    'Ensayo: el alta se ejecutó de verdad —índice único incluido— y se deshizo. Nada quedó escrito.',
  'bank.account.show.liability': 'PASIVO',
  'bank.account.show.label.account_number': 'Número de cuenta',
  'bank.account.show.label.routing': 'Ruteo ABA',
  'bank.account.show.label.sat_bank_key': 'Clave de banco SAT',
  'bank.account.show.label.gl_account': 'Cuenta de mayor',
  'bank.account.show.label.book_balance': 'Saldo en libros',
  'bank.account.show.label.bank_balance': 'Saldo del banco',
  'bank.account.show.label.difference': 'Diferencia',
  'bank.account.show.label.last_reconciled': 'Última conciliación',
  'bank.account.show.label.status': 'Estado',
  'bank.account.show.routing_on_file': 'en archivo (cifrado)',
  'bank.account.show.gl_unmapped': 'sin mapear',
  'bank.account.show.bank_balance_never_synced': 'nunca sincronizado',
  'bank.account.show.never_reconciled': 'nunca',
  'bank.account.show.status_active': 'activa',
  'bank.account.show.status_archived': 'archivada',
  'bank.account.show.label.foreign_bank': 'Banco extranjero',
  'bank.account.show.foreign_bank_marked': 'sin residencia en México',
  'bank.account.foreign_bank.reason_required':
    '--foreign-bank y --no-foreign-bank exigen --reason "<por qué>": la marca dice si el banco reside en ' +
    'México, y el archivo de pólizas lo declara. El motivo se guarda en la bitácora, que es append-only.',
  'bank.account.foreign_bank.keeps_sat_bank_code':
    'Una cuenta de banco extranjero no tiene clave c_Banco del SAT, y esta edición la deja con {code}. ' +
    'Bórrala en la misma edición con --sat-bank-code "", o quita la marca con --no-foreign-bank --reason "<por qué>".',
  'bank.account.foreign_bank.keeps_clabe':
    'Una cuenta de banco extranjero no tiene CLABE, que sólo emite un banco residente en México, y esta ' +
    'edición la deja con una. Bórrala en la misma edición con --clabe "" --reason "<por qué>", o quita la ' +
    'marca con --no-foreign-bank --reason "<por qué>".',
  'bank.account.create.foreign_bank.sat_bank_code':
    'Una cuenta de banco extranjero no tiene clave c_Banco del SAT, y ésta se daría de alta con {code}. ' +
    'Quita --sat-bank-code, o dala de alta sin --foreign-bank si su banco reside en México.',
  'bank.account.create.foreign_bank.clabe':
    'Una cuenta de banco extranjero no tiene CLABE, que sólo emite un banco residente en México. ' +
    'Quita --clabe y da su --account-number, o dala de alta sin --foreign-bank si su banco reside en México.',
  'bank.account.create.no_sat_bank_code':
    'La cuenta queda sin clave c_Banco del SAT: el archivo de pólizas la exige para el origen y el destino de un pago. ' +
    'Captúrala con `bank account edit <cuenta> --sat-bank-code <clave>` o, si su banco no reside en México, ' +
    'márcala con `bank account edit <cuenta> --foreign-bank --reason "<por qué>"`.',
  'bank.account.foreign_bank.name_too_long':
    'El nombre del banco tiene {length} caracteres y el archivo de pólizas declara un banco extranjero en un ' +
    'atributo que admite {max}: cada uno de sus pagos deja fuera su nodo de la póliza, que se nombra, y el nombre nunca se recorta. ' +
    'Acórtalo con `bank account edit <cuenta> --bank "<nombre de hasta {max} caracteres>"`.',
  'bank.account.edit.nothing_to_change':
    'Nada que cambiar. Pasa --name, --bank, --branch, --type, --currency, --clabe, ' +
    '--account-number, --routing-ach, --routing-wire, --sat-bank-code, --swift, --iban, ' +
    '--foreign-bank o --no-foreign-bank.',
  'bank.account.edit.reason_required':
    '{fields} cambia uno de los identificadores por los que sale el dinero ({sensitive}): exige ' +
    '--reason "<por qué>". El motivo se guarda en la bitácora, que es append-only.',
  'bank.account.edit.confirm': 'Vas a cambiar {fields} de "{account}". ¿Continuar?',
  'bank.account.edit.nothing_changed': 'Nada cambió: los valores ya eran esos.',
  'bank.account.edit.fields_changed': '{count, plural, one {# campo} other {# campos}}',
  'bank.account.edit.dry_run': 'Ensayo: el UPDATE corrió de verdad y se deshizo.',
  'bank.account.set.already_mapped':
    '{account} ya estaba mapeada a {gl}: nada que escribir.',
  'bank.account.set.forced':
    'FORZADO sobre {count, plural, one {# línea contabilizada} other {# líneas contabilizadas}}',

  // --- bank statement ----------------------------------------------------
  'bank.dir.unreadable': 'No se pudo leer --dir {dir}: {error}',
  'bank.dir.no_files': '--dir {dir} no tiene archivos que importar.',
  'bank.import.no_file': 'Qué archivo. Pásalo como argumento o apunta a un directorio con --dir.',
  'bank.import.counts':
    '{added, plural, one {# nueva} other {# nuevas}}, ' +
    '{duplicated, plural, one {# ya estaba} other {# ya estaban}}',
  'bank.import.nothing_new':
    'No se guardó nada nuevo: {count, plural, one {el único movimiento del archivo ya está} other {los # movimientos del archivo ya están}} ' +
    'en {account} por su id nativo del banco' +
    '{held, select, none {} other {, en {statements}}}' +
    '{loose, plural, =0 {} one { (# entró sin estado de cuenta)} other { (# entraron sin estado de cuenta)}}. ' +
    'No se creó ningún estado de cuenta: trabaja con lo que ya está.',
  'bank.import.findings':
    '{file}: {count, plural, one {# hallazgo} other {# hallazgos}} de integridad. Están en ' +
    'staging igual — es `bank statement check` quien sale 4.',
  'bank.import.dry_run': 'Ensayo: se parseó, se verificó y la escritura se deshizo.',
  'bank.import.staging_note':
    'Staging bancario: nada de esto está en el mayor hasta que se cotee y se concilie.',
  // MNE-001-340 · what the OFX/QFX reader ignored, guessed or could not use; see en.ts
  'bank.ofx.several_statements':
    'El archivo trae {count} estados de cuenta (<STMTRS>); se leyó el primero y se ignoraron los demás. Sepáralos en archivos distintos para importarlos todos.',
  'bank.ofx.line_skipped': 'Línea {line}: se omitió el movimiento, su {field} no se puede leer: «{value}».',
  'bank.ofx.missing_fitid':
    'Línea {line}: el movimiento no trae FITID, así que una descarga nueva no lo reconoce por el id del banco; sólo se distingue por su contenido.',
  'bank.ofx.repeated_fitid':
    'El FITID {fitid} aparece {count} veces en el archivo: no es único, así que esos movimientos entran sin él y sólo se distinguen por su contenido.',
  'bank.ofx.correction':
    'Línea {line}: el banco marca este movimiento como corrección ({action} de {target}); entró como una línea más: revísalo a mano.',
  'bank.ofx.correction_applied':
    'Línea {line}: el banco {action, select, DELETE {borró} other {reemplazó}} el FITID {fitid}' +
    '{where, select, file { de este mismo archivo: {action, select, DELETE {no entró ninguno de los dos movimientos} other {sólo entró el movimiento corregido}}} ' +
    'other {, ya en {statement, select, none {la cuenta} other {el estado {statement}}}: ' +
    '{action, select, DELETE {ese movimiento se quitó} other {ese movimiento queda como lo corrigió el banco}}, ' +
    'y la cadena de saldos de su estado puede dejar de cerrar: revísala con `bank statement check`}}.',
  'bank.ofx.correction_target_missing':
    'Línea {line}: el banco {action, select, DELETE {borra} other {reemplaza}} el FITID {fitid}, que no está en este archivo ni en la cuenta: ' +
    '{action, select, DELETE {no se borró nada y la corrección no entró} other {entró como un movimiento propio: revísalo a mano}}.',
  'bank.ofx.no_ledger_balance':
    'El archivo no trae un saldo contable legible (<LEDGERBAL>): el saldo final se deriva de las líneas, o se afirma con --closing-balance.',
  'bank.ofx.balance_date':
    'El saldo contable es al {asOf} y el estado termina el {end}: la cadena de saldos puede no cerrar.',
  'bank.statement.list.status_not_applicable':
    '-s/--status no aplica a un estado de cuenta: no tiene estado de ciclo de vida. Su veredicto ' +
    'se calcula al leerlo (columna `chain`), y quien lo juzga es `bank statement check`, que sale 4.',
  'bank.statement.list.broken_chains':
    '{count, plural, one {# estado} other {# estados}} con la cadena de saldos rota. ' +
    '`bank statement check` dice cuál prueba falló y sale 4.',
  'bank.statement.show.line_count_mismatch':
    'El documento trae {document, plural, one {# línea} other {# líneas}} y la base le atribuye ' +
    '{stored}: las que faltan se dedujeron contra un estado anterior y conservan el statement_id ' +
    'de aquél.',
  'bank.statement.show.lines_omitted':
    '{count, plural, one {# línea más no se listó} other {# líneas más no se listaron}}. Sube --limit.',
  'bank.statement.check.skipped':
    '{count, plural, one {# estado más cumplía} other {# estados más cumplían}} el filtro y no ' +
    'se verificaron: la corrida tiene tope. Acota con --account o con --since.',

  // --- bank transaction · book-item · match -------------------------------
  'bank.transaction.show.no_extractors':
    'Sin extractores todavía ({fields}): lo que el banco escribió está en --raw. Los poblará ' +
    '`bank transaction apply`.',
  'bank.book_item.oldest_unseen':
    'La más antigua lleva {days, plural, one {# día} other {# días}} sin aparecer en el banco ' +
    '({entry}). Un cheque expedido y no cobrado vive aquí y nunca en el extracto.',
  'bank.match.preview.needs_target':
    'Previsualizar necesita saber sobre qué: pasa el id de un movimiento, o --account para ' +
    'recorrer los no cotejados de una cuenta.',
  'bank.match.preview.no_proposal': 'sin propuesta',
  'bank.match.preview.candidate': 'confianza {confidence} · regla {rule}',
  'bank.match.preview.label.amount': 'importe',
  'bank.match.preview.label.date': 'fecha',
  'bank.match.preview.label.description': 'descripción',
  'bank.match.preview.label.period': 'periodo',
  'bank.match.preview.label.verdict': 'veredicto',
  'bank.match.preview.amount_signal':
    '{bank} vs {candidate} · diferencia {difference} · exacto {exact} · misma dirección {sameDirection}',
  'bank.match.preview.date_signal':
    '{days, plural, one {# día} other {# días}} · dentro de ventana {withinWindow}',
  'bank.match.preview.description_signal': 'similitud {similarity}',
  'bank.match.preview.soft_signal': '(señal blanda: nunca aplica sola)',
  'bank.match.preview.would_apply': '`run` lo aplicaría',
  'bank.match.preview.not_applied': 'no se aplica',
  'bank.match.preview.summary':
    '{count, plural, one {movimiento} other {movimientos}} · {applicable} que `bank match run` aplicaría.',
  'bank.match.preview.hit_top':
    'Se previsualizaron {count}, que es el tope de --top: puede haber más.',
  'bank.match.applied': '{count, plural, one {# aplicado} other {# aplicados}}',
  'bank.match.run.tally':
    '· {already, plural, one {# ya lo estaba} other {# ya lo estaban}} · ' +
    '{skipped, plural, one {# omitido} other {# omitidos}} · ' +
    '{evaluated, plural, one {# evaluado} other {# evaluados}}',
  'bank.match.apply.tally':
    '· {already, plural, one {# ya lo estaba} other {# ya lo estaban}} · ' +
    '{skipped, plural, one {# omitido} other {# omitidos}}',
  'bank.match.apply.stdin_empty':
    'La entrada estándar no trajo ningún id. `bank match preview -q` los escupe uno por línea.',
  'bank.match.apply.no_transactions':
    'Qué movimientos. Pásalos como argumento, o encadena `bank match preview -q | mnemosine bank ' +
    'match apply --stdin`.',
  'bank.match.apply.confirm':
    'Vas a aplicar el cotejo que el motor propone para ' +
    '{count, plural, one {# movimiento} other {# movimientos}}. ¿Continuar?',
  'bank.match.apply.no_terminal':
    'Sin cambios: no hay terminal donde confirmar (la entrada estándar es la tubería). Añade -y ' +
    'para aplicar sin preguntar.',
  'bank.match.create.write_off_declared':
    'El residual de {amount} queda DECLARADO como cancelado contra la cuenta, pero no se ' +
    'contabiliza: no hay póliza detrás todavía. Regístrala a mano o espera a F05c.',
  'bank.match.create.dry_run': 'Ensayo: el grupo se escribió de verdad y se deshizo.',
  'bank.match.unapply.confirm':
    'Vas a desaplicar el cotejo {match} y todos los de su grupo (la igualdad ' +
    'Σbanco = Σlibros + Σajustes no sobrevive a que le quiten una pata). ¿Continuar?',
  'bank.match.unapply.closed':
    '{count, plural, one {# cotejo clausurado} other {# cotejos clausurados}}',
  'bank.match.unapply.released':
    '· {transactions, plural, one {# movimiento} other {# movimientos}} y ' +
    '{items, plural, one {# partida} other {# partidas}} de vuelta al flujo · motivo {reason}',
  'bank.match.unapply.group': 'grupo {group}',
  'bank.match.unapply.closure_note':
    'Clausura, no borrado: la fila se queda en el expediente con su motivo, porque el auditor ' +
    'pregunta por qué se deshizo y una fila borrada no contesta.',
  'bank.match.unapply.dry_run': 'Ensayo: se clausuró de verdad y se deshizo.',

  // --- bank reconciliation: la aritmética de dos lados ---------------------
  'bank.reconciliation.not_observed': 'sin observar',
  'bank.reconciliation.side.bank': 'BANCO',
  'bank.reconciliation.side.books': 'LIBROS',
  'bank.reconciliation.label.statement_balance': 'saldo del extracto',
  'bank.reconciliation.label.book_balance': 'saldo de libros',
  'bank.reconciliation.label.adjusted': '= ajustado',
  'bank.reconciliation.label.variance': 'VARIACIÓN',
  'bank.reconciliation.variance_not_computed': 'NO CALCULADA',
  'bank.reconciliation.variance_missing_side':
    'No es cero: es que falta un lado. Un cero aquí significaría «nadie restó nada».',
  'bank.reconciliation.tolerance_line': 'tolerancia {tolerance} · política {policy}',
  'bank.reconciliation.counters.items_label': 'partidas',
  'bank.reconciliation.counters.items':
    '{total} · {unclassified} sin clasificar · {undated} sin fechar · ' +
    '{resolved, plural, one {# resuelta} other {# resueltas}}',
  'bank.reconciliation.counters.statement_label': 'extracto',
  'bank.reconciliation.counters.unexplained':
    '{count, plural, one {# movimiento} other {# movimientos}} sin cotejo y sin partida ({amount})',
  'bank.reconciliation.frozen.title': 'RESUMEN CONGELADO',
  'bank.reconciliation.frozen.caption': '(la aseveración, no la respuesta)',
  'bank.reconciliation.frozen.never_computed':
    'nadie ha hecho la aritmética de esta sesión: la fila guarda variance {variance} por DEFAULT',
  'bank.reconciliation.frozen.line':
    'variance {variance} · libros {books} · cheques {checks} · depósitos {deposits} · ' +
    'cargos {charges} · abonos {credits} · otros {other}',
  'bank.reconciliation.frozen.computed_on': 'calculada el {date}',
  'bank.reconciliation.frozen.drifted':
    'la aritmética viva dice {live} y la sesión afirmó {frozen}: algo cambió debajo desde que se cerró.',
  'bank.reconciliation.ready_to_close': 'lista para `bank reconciliation close`.',
  'bank.reconciliation.whats_missing': 'LO QUE FALTA',
  'bank.reconciliation.session_label': 'sesión {session}',
  'bank.reconciliation.run.file_flags_without_file':
    '--format y --profile describen el archivo de --file, y no hay archivo. Pasa --file, o ' +
    'quítalas para tomar el extracto que ya esté importado.',
  'bank.reconciliation.run.dry_run':
    'Ensayo: los pasos que escriben se ejecutaron de verdad y se deshicieron.',
  'bank.reconciliation.open.summary':
    'saldo inicial {opening} · cierre de banco {closingBank} {currency} · extracto {statement}',
  'bank.reconciliation.open.continues': 'continúa {session}',
  'bank.reconciliation.open.baseline': 'parte de la línea base {balance} al {date}',
  'bank.reconciliation.open.baseline_date_without_baseline':
    '--baseline-date es la fecha de --baseline, y no hay --baseline. Pasa el saldo conciliado con --baseline, o quita --baseline-date.',
  'bank.reconciliation.open.no_arithmetic_yet':
    'La sesión nace sin aritmética (`arithmetic_computed_at` NULL): `bank reconciliation status` ' +
    'la calcula viva y `close` la firma. Nada de esto toca el mayor.',
  'bank.reconciliation.open.dry_run':
    'Ensayo: la sesión se abrió de verdad —continuidad incluida— y se deshizo.',
  'bank.reconciliation.list.variance_blank':
    '{count, plural, one {# sesión} other {# sesiones}} con la variación en blanco: nadie ha ' +
    'hecho su aritmética. La columna de la fila vale 0 por DEFAULT y por eso no se imprime.',
  'bank.reconciliation.status.needs_target':
    'Di qué sesión: `bank reconciliation status <session>`, o --account para la que esté en curso ' +
    'en esa cuenta.',
  'bank.reconciliation.status.two_ways':
    'El identificador y --account dicen lo mismo de dos maneras: da uno de los dos. Con --account ' +
    'se lee la sesión EN CURSO de esa cuenta.',
  'bank.reconciliation.status.statement_line':
    'extracto {statement} · declarado por el banco {declared} · saldo inicial {opening}',
  'bank.reconciliation.status.no_statement':
    'sin extracto atado: el saldo del banco NO se puede observar',
  'bank.reconciliation.status.items_title': 'PARTIDAS',
  'bank.reconciliation.items.age_at_statement_end':
    '(antigüedad al {date}, fecha final del estado de la sesión; --json da también la de hoy)',
  'bank.reconciliation.items.age_today': '(antigüedad a hoy)',
  'bank.reconciliation.status.adjustments_title': 'AJUSTES',
  'bank.reconciliation.status.adjustments_caption': '(borradores: nada se contabilizó solo)',

  // --- bank reconciling-item · adjustment · close · approve ----------------
  'bank.item.list.ageing':
    'La más antigua lleva {days, plural, one {# día} other {# días}}. ' +
    '{overdue, plural, one {# vencida} other {# vencidas}} y {undated} sin fecha esperada: una ' +
    'partida sin fecha no se persigue, envejece.',
  'bank.item.assign.expected_contradiction':
    '`--expected` y `--clear-expected` piden lo contrario: o se fija una fecha o se quita.',
  'bank.item.assign.nothing_to_assign':
    'No hay nada que asignar: indica al menos --owner, --expected, --clear-expected, --escalation o --note.',
  'bank.item.assign.escalation_unknown': '--escalation admite {values}; llegó "{value}".',
  'bank.adjustment.create.summary':
    '· {type} · {amount} · contrapartida {account} · banco {bankAccount} · borrador {draft}',
  'bank.adjustment.create.draft_note':
    'Es un BORRADOR: espera a `mnemosine review`. `journal_entry_id` queda NULL hasta que ' +
    '`bank reconciliation post` (F05d) lo contabilice detrás de una firma.',
  'bank.reconciliation.close.refused':
    'La sesión {session} no cierra: variación {variance}, ' +
    '{unclassified, plural, one {# partida sin clasificar} other {# partidas sin clasificar}} y ' +
    '{undated} sin fechar.',
  'bank.reconciliation.close.variance_missing_side': 'NO CALCULADA (no es cero: falta un lado)',
  'bank.reconciliation.close.what_balanced_would_claim':
    'Marcarla "balanced" con esto abierto le diría al tablero de cierre que el efectivo de esta ' +
    'cuenta está verificado contra el banco.',
  'bank.reconciliation.close.confirm':
    'Vas a firmar que la cuenta {account} cuadra con el banco al {until} (variación {variance}). ' +
    '`period-close` lo leerá como la evidencia de que el efectivo se verificó. ¿Continuar?',
  'bank.reconciliation.close.no_terminal':
    'Sin cambios: no hay terminal donde confirmar. Añade -y para cerrar sin preguntar.',
  'bank.reconciliation.close.summary':
    '· {status} · variación {variance} · banco ajustado {bankAdjusted} = libros ajustado {booksAdjusted}',
  'bank.reconciliation.close.frozen_summary':
    'resumen congelado: libros {books} · cheques {checks} · depósitos {deposits} · ' +
    'cargos {charges} · abonos {credits} · otros {other}',
  'bank.reconciliation.close.arithmetic_stamp':
    'Aritmética calculada el {date}. Balanceada NO es aprobada ni contabilizada: `approve` exige ' +
    'que el aprobador no sea el preparador, y `post` es lo que mueve el mayor.',
  'bank.reconciliation.close.dry_run': 'Ensayo: se cerró de verdad y se deshizo.',
  'bank.reconciliation.approve.title': 'LO QUE SE VA A FIRMAR',
  'bank.reconciliation.approve.label.session': 'sesión',
  'bank.reconciliation.approve.label.account': 'cuenta',
  'bank.reconciliation.approve.label.statement': 'extracto',
  'bank.reconciliation.approve.label.variance': 'variación',
  'bank.reconciliation.approve.label.members': 'miembros',
  'bank.reconciliation.approve.label.segregation': 'segregación',
  'bank.reconciliation.approve.no_statement': 'ninguno atado a la sesión',
  'bank.reconciliation.approve.variance_value': '{live} (congelada al cerrar: {frozen})',
  'bank.reconciliation.approve.members_value':
    '{items, plural, one {# partida} other {# partidas}} · ' +
    '{matches, plural, one {# cotejo} other {# cotejos}} · ' +
    '{adjustments, plural, one {# ajuste} other {# ajustes}}',
  'bank.reconciliation.approve.segregation_value': 'preparó {preparer} · política {policy}',
  'bank.reconciliation.approve.nobody_recorded': 'nadie registrado',
  'bank.reconciliation.approve.policy_default': '(por omisión)',
  'bank.reconciliation.approve.confirm':
    'Vas a FIRMAR la sesión {session} con la instantánea {hash}… ' +
    '({items, plural, one {# partida} other {# partidas}}, ' +
    '{adjustments, plural, one {# ajuste} other {# ajustes}}, variación {variance}). Volver a ' +
    'aprobarla se rechaza; retirar la firma pide `bank reconciliation reopen` y un motivo. ' +
    '¿Continuar?',
  'bank.reconciliation.approve.already_signed': 'sesión {session} ya firmada',
  'bank.reconciliation.approve.summary': '· {status} · firmada por {by} el {on}',
  'bank.reconciliation.approve.not_posted_yet':
    'Aprobada NO es contabilizada: el mayor lo mueve `bank reconciliation post`, que postea los ' +
    'ajustes que esta firma acaba de congelar.',
  'bank.reconciliation.approve.dry_run':
    'Ensayo: se firmó de verdad y se deshizo. El hash es el que quedaría.',

  'bank.reconciliation.reopen.title': 'LO QUE SE VA A REABRIR',
  'bank.reconciliation.reopen.transition': 'sesión {session} · {from} → {to} · {previous} → in_progress',
  'bank.reconciliation.reopen.reversal':
    'asiento {entry} revertido por {reversal} (nunca borrado); su ajuste vuelve a ser un borrador pendiente',
  'bank.reconciliation.reopen.withdrawn':
    'firma que se retira: {by} el {on} (la bitácora la conserva con su instantánea)',
  'bank.reconciliation.reopen.confirm':
    'Vas a REABRIR la sesión {session} y retirar su firma {hash}…' +
    '{reversals, plural, =0 {} one { Revierte # asiento contabilizado.} other { Revierte # asientos contabilizados.}} ' +
    '¿Continuar?',
  'bank.reconciliation.reopen.already_reopened': 'sesión {session} ya reabierta',
  'bank.reconciliation.reopen.summary': '· {status} · firma retirada',
  'bank.reconciliation.reopen.next':
    'Corrige lo que estaba mal y vuelve a correr `bank reconciliation close` y `approve` sobre el mismo rango.',
  'bank.reconciliation.reopen.dry_run': 'Ensayo: se reabrió de verdad y se deshizo.',

  // --- bank reconciliation post · generate --------------------------------
  'bank.reconciliation.post.already_posted': 'La sesión ya está contabilizada',
  'bank.reconciliation.post.already_posted_detail':
    '{count, plural, one {# asiento} other {# asientos}} en el libro y nada que postear.',
  'bank.reconciliation.post.already_posted_short': 'sesión {session} ya contabilizada',
  'bank.reconciliation.post.entries_title': 'ASIENTOS QUE SE VAN A CREAR',
  'bank.reconciliation.post.no_entries': 'ninguno: la sesión no tiene ajustes que contabilizar',
  'bank.reconciliation.post.adopted': 'adoptado',
  'bank.reconciliation.post.new': 'nuevo',
  'bank.reconciliation.post.entry_ref': '· póliza {entry} · borrador {draft}',
  'bank.reconciliation.post.counterpart_note':
    'contrapartida de cada uno: la que fijó `bank adjustment create` en su borrador',
  'bank.reconciliation.post.sealed_title': 'Y LO QUE SE SELLA',
  'bank.reconciliation.post.sealed_lines':
    '{count, plural, one {línea de libros} other {líneas de libros}} contra la cuenta de mayor del banco',
  'bank.reconciliation.post.sealed_matches':
    '{count, plural, one {cotejo} other {cotejos}} contra el movimiento del extracto que las explica',
  'bank.reconciliation.post.sealed_items':
    '{count, plural, one {partida conciliatoria} other {partidas conciliatorias}} que el ajuste deja sin objeto',
  'bank.reconciliation.post.confirm_noop':
    'La sesión {session} ya está contabilizada y no se va a postear nada. ¿Continuar de todos modos?',
  'bank.reconciliation.post.confirm':
    'Vas a CONTABILIZAR {entries, plural, one {# asiento nuevo} other {# asientos nuevos}} en el ' +
    'mayor de la sesión {session} y sellar {lines, plural, one {# línea} other {# líneas}} de ' +
    'libros. El mayor es inmutable: esto sólo se corrige por reversa. ¿Continuar?',
  'bank.reconciliation.post.summary':
    '· {status} · {posted, plural, one {# posteado} other {# posteados}} · ' +
    '{adopted, plural, one {# adoptado} other {# adoptados}} · ' +
    '{lines, plural, one {# línea sellada} other {# líneas selladas}} · ' +
    '{matches, plural, one {# cotejo} other {# cotejos}} · ' +
    '{items, plural, one {# partida resuelta} other {# partidas resueltas}}',
  'bank.reconciliation.post.seal_note':
    'El sello dice «este renglón ya está explicado por el banco», no «esta sesión terminó»: los ' +
    'cheques en circulación y los depósitos en tránsito siguen abiertos para el cotejo del mes que viene.',
  'bank.reconciliation.post.dry_run':
    'Ensayo: se contabilizó de verdad y se deshizo. No hay póliza en el libro.',
  'bank.reconciliation.generate.no_pdf_or_xlsx':
    '--format {format} no existe todavía: el proyecto no tiene dependencia de PDF ni de XLSX y no ' +
    'se le añade una para fingir un documento que acabaría en un expediente. Lo que hay: --format ' +
    'json (el estado entero, con las dos columnas y el resumen congelado), --format md|csv|tsv ' +
    '(el estado en renglones) y la salida de texto por omisión, que es la que se imprime y se archiva.',
  'bank.reconciliation.generate.title': 'ESTADO DE CONCILIACIÓN BANCARIA',
  'bank.reconciliation.generate.items_title': 'PARTIDAS CONCILIATORIAS',
  'bank.reconciliation.generate.drafts_caption': '(borradores)',
  'bank.reconciliation.generate.prepared_by': 'preparó',
  'bank.reconciliation.generate.approved_by': 'aprobó',
  'bank.reconciliation.generate.not_closed': 'sin cerrar',
  'bank.reconciliation.generate.not_approved': 'sin aprobar',

  // --- bank fee · interest · check ------------------------------------------
  'bank.skipped.title': 'OMITIDAS',
  'bank.entry_ref': '{description} · póliza {entry}',
  'bank.entry_number': 'póliza {entry}',
  'bank.no_description': 'sin descripción',
  'bank.entry_dry_run': '(ensayo)',
  'bank.posting.dry_run': 'Ensayo: se contabilizó de verdad y se deshizo; los ids salen en null.',
  'bank.fee.post.title': 'COMISIONES',
  'bank.fee.post.nothing_to_post': 'ningún cargo que contabilizar',
  'bank.fee.post.totals': 'totales: cargo {charge} · gasto {expense} · IVA {vat}',
  'bank.fee.post.confirm':
    'Vas a CONTABILIZAR {count, plural, one {# comisión} other {# comisiones}} del {from} al {to} ' +
    'en la cuenta {account}, por {total} (IVA {vat}; pasan a IVA acreditable {released}). El ' +
    'mayor es inmutable: esto sólo se corrige por reversa. ¿Continuar?',
  'bank.fee.post.fees': '{count, plural, one {# comisión} other {# comisiones}}',
  'bank.fee.post.summary':
    '· {posted, plural, one {# contabilizada} other {# contabilizadas}} · ' +
    '{skipped, plural, one {# omitida} other {# omitidas}} · cargo {charge} · IVA {vat}',
  'bank.fee.post.vat_release_ref': 'IVA de la comisión a acreditable · póliza {entry}',
  'bank.fee.post.vat_released_note':
    'El IVA de las comisiones ({vat}) pasó de pendiente de acreditar a IVA acreditable en el mes ' +
    'del cargo. Conserva el CFDI del banco: sin él no procede el acreditamiento.',
  'bank.interest.post.title': 'INTERESES',
  'bank.interest.post.withholding': 'retención {rate}',
  'bank.interest.post.nothing_to_post': 'ningún abono que contabilizar',
  'bank.interest.post.totals': 'totales: bruto {gross} · retenido {withheld} · neto {net}',
  'bank.interest.post.confirm':
    'Vas a CONTABILIZAR {count, plural, one {# abono de interés} other {# abonos de interés}} del ' +
    '{from} al {to} en la cuenta {account}: {gross} de ingreso bruto y {withheld} de ISR retenido ' +
    'a favor. El mayor es inmutable: esto sólo se corrige por reversa. ¿Continuar?',
  'bank.interest.post.credits':
    '{count, plural, one {# abono de interés} other {# abonos de interés}}',
  'bank.interest.post.summary':
    '· {posted, plural, one {# contabilizado} other {# contabilizados}} · ' +
    '{skipped, plural, one {# omitido} other {# omitidos}} · bruto {gross} · retenido {withheld}',
  'bank.interest.post.withholding_note':
    'El ISR retenido queda como pago provisional A FAVOR, no como gasto: es lo que se acredita ' +
    'contra el impuesto del ejercicio.',
  'bank.check.reconcile.title': 'EL MES EN QUE CAE EL ASIENTO',
  'bank.check.reconcile.label.check': 'cheque',
  'bank.check.reconcile.label.cleared_on': 'cobrado el',
  'bank.check.reconcile.check_value': '{check} · pago {payment}',
  'bank.check.reconcile.no_number': 'sin folio',
  'bank.check.reconcile.dated_by_bank':
    '(lo fecha el banco: movimiento {transaction}, {amount})',
  'bank.check.reconcile.label.entry_date': 'asiento del',
  'bank.check.reconcile.entry_after_cashing':
    '(ese día se aplicó a sus gastos, después del cobro: el IVA se acredita el más tardío de los dos días)',
  'bank.check.reconcile.no_open_period': 'sin periodo abierto en esa fecha',
  'bank.check.reconcile.no_period': 'sin periodo',
  'bank.check.reconcile.why':
    'por qué: bajo la LIVA el pago con cheque se entiende efectuado el día del COBRO y no el de ' +
    'la firma, así que el IVA de este pago se acredita en ese mes.',
  'bank.check.reconcile.entry_title': 'ASIENTO',
  'bank.check.reconcile.no_vat': 'ninguno: no hay IVA que reclasificar',
  'bank.check.reconcile.total': 'total reclasificado {amount}',
  'bank.check.reconcile.confirm':
    'Vas a registrar que el banco cobró el cheque {check} el {date} y a reclasificar {amount} de ' +
    'IVA en el periodo {period}. El mayor es inmutable: esto sólo se corrige por reversa. ¿Continuar?',
  'bank.check.reconcile.already_cleared': 'cheque cobrado el {date}',
  'bank.check.reconcile.changed_meanwhile':
    'El pago {payment} («{status}») cambió mientras se registraba el cobro de su cheque, o no es un pago completado. No se escribió nada.',
  'bank.check.reconcile.several_release_days':
    'El banco cobró el cheque del pago {payment} el {cashedOn}, y el IVA de sus aplicaciones se acredita el más tardío entre ese día y el de cada aplicación: {days}. Un cobro postea un asiento con una sola fecha, así que no se escribió nada. Desaplica las aplicaciones fechadas después del {first}, registra el cobro y vuelve a aplicarlas.',
  'bank.check.reconcile.summary':
    '· cobrado el {date} · periodo {period} · IVA reclasificado {amount}',
  'bank.check.reconcile.dry_run': 'Ensayo: se registró el cobro de verdad y se deshizo.',
  'bank.check.cashing.refused.not_a_cheque':
    'El cobro {receipt} se pagó por «{method}», no con cheque: sólo un cheque se cobra en un día posterior.',
  'bank.check.cashing.refused.not_completed':
    'El cobro {receipt} está en «{status}»: el cobro del cheque sólo se registra sobre un cobro completado.',
  'bank.check.cashing.refused.already_cashed':
    'El cheque del cobro {receipt} ya consta cobrado el {date} con el movimiento {transaction}. Un cheque se cobra una vez.',
  'bank.check.cashing.refused.credit_used':
    'El movimiento {transaction} ya es el cobro del cheque del cobro {holder}, así que no puede pagar el cobro {receipt}.',
  'bank.check.cashing.refused.other_account':
    'El movimiento {transaction} es de otra cuenta bancaria que el cobro {receipt}. Si el cheque se depositó ahí, corrige el cobro.',
  'bank.check.cashing.refused.currency_differs':
    'El movimiento {transaction} está en {creditCurrency} y el cobro {receipt} en {currency}. Aquí no se convierte.',
  'bank.check.cashing.refused.amount_differs':
    'El movimiento {transaction} es de {creditAmount} y el cobro {receipt} necesita un abono de exactamente {amount}.',
  'bank.check.cashing.refused.credit_before_receipt':
    'El movimiento {transaction} es del {date} y el cobro {receipt} del {receiptDate}: un cheque no se cobra antes de recibirse.',
  'bank.check.cashing.refused.period_closed':
    'El cobro del cheque del cobro {receipt} es del {date}, y ningún periodo abierto contiene esa fecha. Su IVA pertenece a ese mes y no se contabiliza con otra fecha: reabre antes el periodo.',
  'bank.check.cashing.refused.entry_period_closed':
    'El banco cobró el cheque del cobro {receipt} el {cashedOn}, y sus facturas aplicadas el {date} causan su IVA ese día, el más tardío de los dos, y ningún periodo abierto lo contiene. Ese IVA no se contabiliza con otra fecha: reabre antes el periodo. No se escribió nada.',
  'bank.check.cashing.note.already_released':
    'Sin asiento: el cobro ya había liberado este IVA en su propia fecha.',
  'bank.check.cashing.note.nothing_to_release':
    'Sin asiento: este cobro no tiene IVA pendiente de cobro.',
  'bank.check.cashing.note.foreign_currency':
    'Sin asiento: un cheque en moneda extranjera libera su IVA en la fecha del cobro.',
  'bank.check.cashing.refused.transaction_needed':
    'El cobro {receipt} no dice a qué cuenta bancaria entró, así que no hay dónde buscar su abono. Nombra el movimiento bancario con `--transaction`.',
  'bank.check.cashing.refused.no_credit':
    'No hay ningún abono sin usar de {amount} a partir del {date} en la cuenta bancaria del cobro {receipt}. O el banco todavía no cobra el cheque, o lo abonó por otro importe: nombra el movimiento bancario con `--transaction`.',
  'bank.check.cashing.refused.several_credits':
    'Varios abonos de {amount} podrían ser el cheque del cobro {receipt}: {candidates}. No se elige ninguno, porque el equivocado fecha su IVA en el mes equivocado. Nombra el bueno con `--transaction`.',
  'bank.check.cashing.refused.as_of_differs':
    'El movimiento bancario {transaction} es del {date}, no del {asOf}, la fecha afirmada con `--as-of` para el cobro {receipt}. El cobro del cheque lo fecha el banco: revisa que ése sea el abono que pagó el cheque.',
  'bank.check.cashing.refused.several_need_transaction':
    'Los cobros {receipt} los cobra juntos un solo abono del banco: nómbralo con `--transaction`. No se busca por su suma, que puede coincidir con el depósito de otro día.',
  'bank.check.cashing.refused.sum_differs':
    'El movimiento {transaction} es de {creditAmount} y los cobros {receipt} suman {amount}: un abono cobra varios cheques sólo cuando es exactamente su suma.',
  'bank.check.cashing.refused.credit_matched':
    'El movimiento {transaction} está ligado por el cotejo vivo {match} a {type} {matched}, que no es ninguno de los cobros {receipt} ni un renglón de banco de sus pólizas: el abono pagó otra cosa. Si ese cotejo está mal, deshazlo con `bank match unapply {match}`.',
  'bank.check.cashing.check_value': '{check} · cobro {payment}',
  'bank.check.cashing.entry_after_cashing':
    '(ese día se aplicó a sus facturas, después del cobro: su IVA se causa el más tardío de los dos días)',
  'bank.check.cashing.why':
    'por qué: bajo la LIVA el precio pagado con cheque se entiende cobrado el día en que el banco lo COBRA y no ' +
    'el día en que se recibe, así que el IVA de este cobro se causa en ese mes.',
  'bank.check.reconcile.one_of':
    'Nombra exactamente un cheque: el pago a proveedor <id>, o un cobro de cliente con --receipt <ref>.',
  'bank.transaction.show.unmatched': 'sin cotejar',
  'bank.match.create.summary':
    '· banco {bank} = libros {books} + ajustes {adjustments} · residual {residual} ({mode}) · ' +
    '{matches, plural, one {# cotejo} other {# cotejos}} · ' +
    '{sealed, plural, one {# partida sellada} other {# partidas selladas}}',
  // ==== fin del piloto bank (I7) ====================================
  // ==== I8 · the CLI leaves by key, one block per family (MNE-001-217, issue #262) ====
  // Same blocks, same order as en.ts.
  // ==== I8.1 · CLI leaves by key, family report (issue #263) ====

  'report.cashflow.gross_unavailable':
    'El estado en términos BRUTOS (NIF B-2 §40 / ASC 230-10-45-7) no se puede construir con estos datos, y no se devuelve el neto rotulado como bruto. Lo bruto exige cobros y pagos separados, y eso es un dato de la OPERACIÓN, no de la cuenta: el motor publica un neto por cuenta, y partirlo en su cargo y su abono no da flujos —la baja de un activo abona a valor en libros mientras el efectivo cobrado es otro importe—. La salida por omisión ya muestra cada cuenta de cada sección, que es el detalle que estos libros sí sostienen. Vuelve a correr sin --gross.',
  'report.cashflow_reconcile.derived_concept': 'Estado de flujos, neto (método {method})',
  'report.cashflow_reconcile.ledger_concept': 'Caja y bancos, variación en el mayor',
  'report.cashflow_reconcile.residue_concept': 'Residuo (derivado − real)',
  'report.cashflow_reconcile.cash_accounts':
    'Efectivo: {accounts} ({defaulted, select, yes {criterio «{criterion}», por omisión} other {criterio «{criterion}»}}) · {opening} → {closing}',
  'report.cashflow_reconcile.ties':
    'Amarra: el estado de flujos equivale al movimiento real de efectivo.',
  'report.cashflow_reconcile.suspects':
    '{count, plural, one {# sospechoso} other {# sospechosos}} — es una LISTA DE SOSPECHOSOS, no un veredicto: son movimientos de efectivo que ninguna sección del estado parece reclamar, o que puede estar contando dos veces. Verifícalos antes de tocar nada.',
  'report.cashflow_reconcile.coverage':
    'Explican {explained} del residuo {amount}; quedan {unexplained} que no explica ninguno.',
  'report.cashflow_reconcile.no_suspects':
    'Sin sospechosos que ofrecer: todo movimiento de efectivo del periodo cae en una sección del estado, así que el residuo está en CÓMO se suman, no en qué se omitió.',
  // ==== end of I8.1 ====

  // ==== I8.2 · CLI leaves by key, root family (issue #264) ====

  'root.ingest.auto_post_ignored':
    'Aviso: el auto-posteo pedido por bandera o por mnemosine.config.json se IGNORA: el panel del despacho no lo autoriza.',
  'root.ingest.auto_post_turn_on':
    'Encender es del panel (`mnemosine pending`), y exige la evidencia de sombra. Apagar sí puede ser local.',
  'root.lang.unsupported': 'Idioma no admitido «{language}». Opciones: {options}, o {languages}',
  'root.setup.run_now': '¿Configurar ahora?',
  // ==== end of I8.2 ====

  // ==== I8.3 · CLI leaves by key, family ar (issue #265) ====

  'ar.customer.show.book_value': 'Valor en libros',
  'ar.receipt.invoice_missing':
    'Indica la factura o las facturas: --invoice "INV-2026-00042:2500" (repetible), o --invoice <ref> --amount <n>.',
  'ar.receipt.invoice_without_amount':
    'La factura «{spec}» no trae importe. Con varias facturas cada una lo lleva pegado («folio:importe»); con una sola puede ir en --amount.',
  'ar.receipt.idempotency_hit':
    '↩ Reintento idempotente: la llave «{key}» ya consumó este cobro ({number}). Nada se escribió otra vez; esto es el resultado grabado.',
  'ar.receipt.no_rep': 'sin REP — obligación fiscal propia con plazo del SAT',
  'ar.receipt.retry_reallocates':
    'un reintento vuelve a repartir el saldo a cuenta y postea otro asiento',
  'ar.receipt.retry_unapplies': 'un reintento vuelve a desaplicar y postea otro espejo',
  'ar.receipt.retry_reverses': 'un reintento vuelve a postear los espejos de la reversa',
  'ar.invoice.retry_reissues': 'un reintento vuelve a emitir y postea el ingreso otra vez',
  'ar.invoice.retry_void_mirror': 'un reintento vuelve a postear el espejo de la anulación',
  'ar.invoice.delete_by_state':
    'el borrado sólo es irrepetible por estado del borrador, no por llave',
  'ar.credit_note.retry_reissues': 'un reintento vuelve a emitir la nota y postea otro asiento',
  // ==== end of I8.3 ====

  // An invoice that holds a CFDI is not stamped again (MNE-001-763, #696).
  'ar.invoice.cfdi.already_stamped':
    'La factura {id} no se timbró otra vez: ya tiene un CFDI, folio {uuid} ({status}), timbrado el ' +
    '{stamped_at}. Un segundo timbre sería un segundo CFDI ante el SAT por la misma venta. No se envió nada al ' +
    'PAC ni se escribió nada.',
  'ar.invoice.cfdi.stamp_in_progress':
    'Este intento no timbró la factura {id}: otro timbrado de la misma factura, u otro cambio sobre ella, sigue ' +
    'en curso y este intento dejó de esperar. No envió nada al PAC ni escribió nada. Lee la factura antes de ' +
    'pedirlo de nuevo: si el otro timbrado terminó, la factura ya lleva su folio.',
  'ar.invoice.cfdi.stamped_not_recorded':
    'La factura {id} SÍ se timbró: el PAC ({provider}) respondió con el folio {uuid}, y el folio no se pudo ' +
    'escribir en la factura. No la timbres otra vez. Guarda este folio: la factura no lo lleva, y es lo que ' +
    'pide una cancelación.',

  // ==== I8.4 · CLI leaves by key, family payroll (issue #266) ====

  'payroll.accrue.period_required':
    'Falta --period. El devengo de prestaciones es de un mes concreto y no se adivina del reloj: correr «el periodo actual» un día 1 a las 00:05 devengaría el mes que acaba de empezar, y el asiento no se puede borrar después (mnemosine period list enumera los periodos de la entidad).',
  'payroll.accrue.skip_already_accrued': 'ya tiene renglón vigente de este mes',
  'payroll.accrue.skip_zero_month': 'su devengo del mes es cero',
  'payroll.accrue.summary':
    '{period} ({start}..{end}) · asiento con fecha {entryDate} · {accruing, plural, one {# trabajador devenga} other {# trabajadores devengan}}, {skipped, plural, one {# se omite} other {# se omiten}} · aguinaldo {aguinaldo} · vacaciones {vacation} · prima {premium} · total {total}',
  'payroll.accrue.criteria':
    'base {baseDefaulted, select, yes {{base} (defecto)} other {{base}}} · vacaciones {vacationDefaulted, select, yes {{vacation} (defecto)} other {{vacation}}} · aguinaldo {days, plural, one {# día} other {# días}} · prima {premium}',
  'payroll.accrue.default_criteria_warning':
    'Rige al menos un defecto declarado y no una elección del despacho: entre `nominal` e `integrado` hay un 20 % de diferencia en el importe de cada mes. Se contesta con `mnemosine pending define provision_base_salarial` / `devengo_vacaciones`.',
  'payroll.accrue.entry_heading':
    'El asiento único de la corrida, {lines, plural, one {# línea} other {# líneas}}:',
  'payroll.accrue.key_entry_reversed':
    'La llave «{key}» grabó el asiento {entry}, que después se reversó. Devolver ese resultado diría que el mes está devengado cuando no lo está. Vuelve a correr con una llave nueva —es otra corrida, no un reintento— o sin --idempotency-key.',
  'payroll.accrue.idempotency_hit':
    'Llave de idempotencia ya consumada: se devuelve el resultado grabado y no se volvió a devengar.',
  'payroll.accrue.nothing_to_accrue':
    'Nada que devengar en {period}: el mayor no se tocó y no se escribió ningún renglón de cédula.',
  'payroll.accrue.dry_run':
    'Ensayo: el mayor no se tocó y no se escribió ningún renglón de cédula.',
  'payroll.accrue.confirm':
    '¿Devengar {amount} MXN de {count, plural, one {# trabajador} other {# trabajadores}} en {period}? El mayor no admite deshacer.',
  'payroll.accrue.aborted': 'Sin cambios: el mayor no se tocó.',
  'payroll.accrue.aborted_no_terminal':
    'Sin cambios: no hay terminal donde confirmar. Añade -y para devengar sin preguntar, o --dry-run para ver la cédula completa sin escribir nada.',
  'payroll.accrue.preview_count_mismatch':
    'La vista previa enseñaba {previewed, plural, one {# trabajador} other {# trabajadores}} y la corrida devengó {processed}. Algo cambió entre mirar y postear: revisa la cédula antes de dar el mes por cerrado.',
  'payroll.accrue.preview_total_mismatch':
    'La vista previa sumaba {previewed} y la corrida devengó {posted}.',
  'payroll.accrue.done':
    '{count, plural, one {# trabajador devengado} other {# trabajadores devengados}} en {period} {hasEntry, select, yes {por {total} · asiento {entry}} other {por {total}}}.',
  'payroll.isn_rate_set.state': 'estado',
  'payroll.isn_rate_set.rate': 'tasa',
  'payroll.isn_rate_set.regime': 'régimen',
  'payroll.isn_rate_set.monthly_exemption': 'exención mensual',
  'payroll.isn_rate_set.in_force': 'vigencia',
  'payroll.isn_rate_set.legal_basis': 'fundamento',
  'payroll.isn_rate_set.table': 'tabla',
  'payroll.isn_rate_set.criterion': 'criterio',
  'payroll.isn_rate_set.reaches': 'alcanza',
  'payroll.isn_rate_set.open_ended': '(sin cierre: sigue vigente)',
  'payroll.isn_rate_set.table_note': '(catálogo, sin tenant_id: la ley es la misma)',
  'payroll.isn.policy_default': '{value} (por omisión, nadie la contestó)',
  // ==== end of I8.4 ====

  // ==== I8.5 · CLI leaves by key, family assets-inventory (issue #267) ====

  'assets.depreciation.by_unknown':
    '--by «{value}» no existe. Las cuatro dimensiones son: {dimensions} (asset es el detalle activo por activo; class y account son el resumen por clase y por destino del gasto que pide el catálogo).',
  'assets.depreciation.period_required':
    'Falta --period. La depreciación es de un mes concreto y no se adivina del reloj: correr «el periodo actual» un día 1 a las 00:05 depreciaría el mes que acaba de empezar.',
  'assets.depreciation.no_class': '(sin clase)',
  'assets.depreciation.header':
    '{period} ({start}..{end}) · libro {book} · asientos con fecha {entryDate} · huella {fingerprint}',
  'assets.depreciation.criteria':
    'base {baseDefaulted, select, yes {{base} (defecto)} other {{base}}} · convención {conventionDefaulted, select, yes {{convention} (defecto)} other {{convention}}} · {entering, plural, one {# activo entra} other {# activos entran}}, {skipped, plural, one {# se omite} other {# se omiten}}, total {total}',
  'assets.depreciation.default_criteria_warning':
    'Rige al menos un defecto declarado y no una elección del despacho. Se contesta con `mnemosine pending define base_depreciacion` / `convencion_primer_mes`.',
  'assets.depreciation.skipped_heading': 'Omitidos ({count}):',
  'assets.depreciation.missing_rows_warning':
    '{pending, plural, one {# activo se queda} other {# activos se quedan}} sin renglón de {period} y el mes debería reconocerlo. La política `depreciacion_faltante_al_cierre` vale {defaulted, select, yes {«{policy}» (defecto declarado)} other {«{policy}»}}.',
  'assets.depreciation.run_blocked':
    '{pending, plural, one {# activo} other {# activos}} sin renglón de {period}. {cause, select, strict {--strict convierte el aviso en bloqueo.} other {La política `depreciacion_faltante_al_cierre` está en «bloquear».}} `depreciation post` se negará a contabilizar hasta que se resuelvan.',
  'assets.depreciation.nothing_this_book': 'Nada que contabilizar en este periodo con este libro.',
  'assets.depreciation.plan_changed':
    'El plan aprobado en {file} ya no corresponde a lo que la corrida haría hoy, así que no se contabiliza nada: {differences}. Vuelve a correr `depreciation run`, revisa el plan nuevo y contabiliza contra ése.',
  'assets.depreciation.post_blocked':
    'No se contabiliza: {pending, plural, one {# activo se queda} other {# activos se quedan}} sin renglón de {period} y la política `depreciacion_faltante_al_cierre` está en «bloquear». Resuélvelos (captura la producción del periodo, corrige la ficha) o cambia la política con {hint}.',
  'assets.depreciation.nothing_to_post': 'Nada que contabilizar en {period}: el mayor no se tocó.',
  'assets.depreciation.entries_note':
    '{count, plural, one {# póliza de dos líneas} other {# pólizas de dos líneas}}, una por activo, no una sola de la corrida. Reversar esta corrida {count, plural, one {es # reversa} other {son # reversas}}.',
  'assets.depreciation.confirm':
    '¿Contabilizar {total} en {count, plural, one {# póliza} other {# pólizas}} del libro {book} de {period}? El mayor no admite deshacer.',
  'assets.depreciation.idempotency_hit':
    'Llave de idempotencia ya consumada: se devuelve el resultado grabado y no se volvió a contabilizar.',
  'assets.depreciation.plan_count_mismatch':
    'El plan enseñaba {planned, plural, one {# póliza} other {# pólizas}} y la corrida hizo {processed}. El plan y el motor no coincidieron: revisa los errores antes de dar el mes por cerrado.',
  'assets.depreciation.done':
    '{count, plural, one {# póliza contabilizada} other {# pólizas contabilizadas}} en {period} (libro {book}).',
  'assets.asset.amount_invalid':
    '{flag} debe ser un importe decimal sin signo; llegó «{value}». El punto separa los decimales y la coma se ignora: 1,250,000.50 y 1250000.50 son lo mismo.',
  'assets.asset.method_unknown': '{flag} «{value}» no existe. Los seis métodos son: {methods}.',
  'assets.asset.capitalized_unknown':
    '--capitalized «{value}» no se entiende: es yes cuando el costo YA está cargado a la cuenta de activo en el mayor (el CFDI que se capitalizó), y no cuando el alta sólo registra el bien y el asiento está pendiente. No tiene valor por omisión: suponerlo duplica el activo o lo deja fuera del mayor.',
  'assets.asset.create_missing':
    'Faltan {missing}. Un activo sin clase, sin costo, sin fecha de adquisición o sin decir dónde está ya su costo no es una ficha incompleta: es una ficha que no se puede depreciar ni cuadrar contra el mayor.',
  'assets.asset.source_entry_contradiction':
    '--source-entry nombra el asiento donde YA está el costo, así que no se puede pasar junto a `--capitalized no`, que afirma lo contrario. Decide cuál de las dos es cierta.',

  // ==== end of I8.5 ====

  // ==== I8.6 · CLI leaves by key, family platform (issue #268) ====

  'platform.backup.no_manifest': '(sin manifiesto)',
  'platform.backup.schema_of': 'esquema {schema}',
  'platform.backup.manifest_line': 'manifiesto: {file}',
  'platform.backup.create.not_scoped':
    '`backup create` vuelca la instalación ENTERA con pg_dump, que no filtra filas: acotarlo a un inquilino o a una entidad es imposible por construcción, y hasta hoy la bandera se aceptaba y se ignoraba en silencio.\nPara el archivo de UN despacho: `mnemosine backup export --tenant <id>` (con `--entity <id|nombre>` para una sola sociedad).\nPara la recuperación ante desastre de la instalación completa: `backup create` sin banderas.',
  'platform.backup.create.unredacted':
    'Contiene los datos SIN REDACTAR de {tenants, plural, one {# inquilino} other {# inquilinos}}: es la instalación entera, no un despacho.',
  'platform.backup.create.one_tenant_hint': 'Para el archivo de uno solo: `mnemosine backup export --tenant <id>`.',
  'platform.backup.create.no_crypto': 'Y NO incluye el material criptográfico:',
  'platform.backup.create.crypto_detail':
    'la llave del vault y ENCRYPTION_KEY viven fuera de la base. Sin ellas, al restaurar las credenciales fiscales y los datos bancarios quedan ilegibles. Respáldalas aparte.',
  'platform.backup.create.untested_hint':
    'Y un respaldo no probado no es un respaldo: `mnemosine backup verify <archivo> --restore`.',
  'platform.backup.export.tenant_required':
    'No hay inquilino que exportar. Nómbralo con `--tenant <uuid>` o fija MNEMOSINE_TENANT.\nUn archivo que no dice de quién es no se puede custodiar, así que esto no se adivina.',
  'platform.backup.export.entity_of': '{entity} (entidad de {tenant})',
  'platform.backup.export.size':
    '({mb} MB · {rows, plural, one {# fila} other {# filas}} · {tables, plural, one {# tabla} other {# tablas}})',
  'platform.backup.export.scope_line': 'alcance: {scope} — {owner}',
  'platform.backup.export.read_as': 'leído como {role}, sujeto a RLS, en una sola instantánea REPEATABLE READ',
  'platform.backup.export.not_a_backup': 'Esto es una EXPORTACIÓN, no un respaldo: no hay camino de vuelta probado.',
  'platform.backup.export.disaster_hint': 'Para recuperación ante desastre: `mnemosine backup create` + `backup restore`.',
  'platform.backup.export.out_of_scope':
    '{count, plural, one {# tabla acotada queda} other {# tablas acotadas quedan}} fuera de este alcance; el manifiesto las nombra una por una.',
  'platform.backup.export.unredacted':
    'Lleva datos sin redactar del despacho, RFC de terceros incluidos: trátalo como tal.',
  'platform.backup.list.no_status':
    '`backup list` no tiene estado que filtrar: un respaldo es un archivo, no un documento con ciclo.',
  'platform.backup.list.not_scoped':
    '`backup list` inventaría un DIRECTORIO, y todavía no filtra por alcance: la bandera se aceptaba y se ignoraba.\nLa columna «alcance» de la salida ya dice de quién es cada archivo — inquilino, entidad o instalación completa —, así que por ahora el filtro se hace leyéndola.',
  'platform.backup.list.scope_installation':
    'instalación ({tenants, plural, one {# inquilino} other {# inquilinos}})',
  'platform.backup.list.scope_installation_unknown': 'instalación (inquilinos desconocidos)',
  'platform.backup.list.intact_yes': 'sí',
  'platform.backup.list.never_verified': 'nunca',
  'platform.backup.list.verified_on': '{date} ({findings, plural, one {# hallazgo} other {# hallazgos}})',
  'platform.backup.list.export_not_verified': 'n/a (exportación, no restaurable)',
  'platform.backup.verify.not_found': 'No se encontró el respaldo {file}',
  'platform.backup.verify.hash_ok': 'hash y manifiesto cuadran',
  'platform.backup.verify.hash_mismatch': 'el hash NO cuadra con el manifiesto',
  'platform.backup.verify.not_proof': 'Esto NO prueba que el respaldo restaure.',
  'platform.backup.verify.repeat_with_restore': 'Un respaldo no probado no es un respaldo: repite con --restore.',
  'platform.backup.verify.restored': 'restauró en una base de usar y tirar',
  'platform.backup.verify.not_restored': 'NO restauró',
  'platform.backup.verify.counts':
    '{entities, plural, one {# entidad revisada} other {# entidades revisadas}} · {findings, plural, one {# hallazgo} other {# hallazgos}}',
  'platform.backup.restore.retry_restores': 'un reintento vuelve a restaurar sobre lo ya restaurado',
  'platform.backup.restore.would_restore': 'Restauraría {file} en una base NUEVA «{database}»',
  'platform.backup.restore.nothing_written': 'No se escribe nada, y ninguna base existente se toca jamás.',
  'platform.backup.restore.confirm': '¿Crear la base «{database}» y restaurar {file} en ella?',
  'platform.backup.restore.no_terminal':
    '{question} — no hay terminal donde preguntar. Vuelve a correrlo con --yes cuando estés seguro.',
  'platform.backup.restore.done': 'restaurado en la base {database}',
  'platform.backup.restore.previous_intact':
    'La base anterior sigue intacta: apuntar la aplicación a la nueva es un acto aparte.',
  'platform.backup.restore.check_first': 'Compruébala antes: mnemosine backup verify {file} --restore',


  'platform.audit.user_not_found':
    'Usuario «{email}» en este inquilino. El rastro no se filtró: un correo que no existe devolvería cero filas y se leería como que esa persona no hizo nada.',
  'platform.audit.list.limit_invalid': '--limit debe ser un entero positivo; llegó «{value}».',
  'platform.audit.list.action_unknown':
    'Acción desconocida «{action}». El vocabulario lo fija el CHECK de audit_log (migración 001): {actions}.',
  'platform.audit.list.actor_agent_unsupported':
    'El rastro no distingue todavía al agente: `audit_log` no tiene columna de actor y cada fila se atribuye a un `user_id` humano. Filtrar por «{actor}» devolvería cero filas, que se leería como que el agente no hizo nada. Falta la columna `actor` (y `agent_session_id`) y que el puente del agente la escriba; hasta entonces, `--actor human` o sin bandera es todo lo que hay.',
  'platform.audit.list.actor_invalid': '--actor sólo admite «human», «agent» o «agent:<session>»; llegó «{actor}».',
  'platform.audit.list.object_unknown':
    'Familia de objeto desconocida «{object}». Conocidas: {families}. Para un valor exacto de la columna usa --entity-type.',
  'platform.audit.list.object_type_disjoint':
    '--object «{object}» y --entity-type «{type}» no se cruzan: la familia no contiene ese tipo. Da una de las dos.',
  'platform.audit.list.user_removed': '(usuario dado de baja)',
  'platform.audit.list.no_rows':
    'Sin filas. El rastro es del INQUILINO: `audit_log` no tiene columna de entidad legal, así que --entity sólo eligió a qué inquilino mirar.',
  'platform.audit.show.when': 'cuándo',
  'platform.audit.show.who': 'quién',
  'platform.audit.show.why': 'por qué',
  'platform.audit.show.user_unknown': '(usuario desconocido: la bitácora es de sólo agregar y sobrevive al alta)',
  'platform.audit.show.no_reason': '(sin razón registrada)',
  'platform.audit.show.no_values': 'sin valores: la fila registra el acto, no el antes y el después',
  'platform.ai.stats.header':
    'ai stats · {entity} · {drafts, plural, one {# borrador} other {# borradores}}, {decided, plural, one {# decidido} other {# decididos}}',
  'platform.ai.stats.human_intervention':
    'intervención humana {rate} ({human} aprobados + {rejected} rechazados de {decided} decididos; {policy} por política, {auto} auto-posteados)',
  'platform.ai.stats.ingest':
    'ingesta: {runs, plural, one {# corrida} other {# corridas}}, {drafts, plural, one {# borrador} other {# borradores}}{priced, select, yes {, ~${perDraft} USD por borrador (total ${total})} other {, costo no estimable (modelo sin precio)}}',
  'platform.ai.stats.latency':
    'latencia del modelo: {average} ms promedio, {p95} ms p95 ({calls, plural, one {# llamada medida} other {# llamadas medidas}})',
  'platform.ai.stats.events':
    'eventos: {suspicions, plural, one {# sospecha de inyección} other {# sospechas de inyección}}, {nudges, plural, one {# nudge de grounding} other {# nudges de grounding}}, {failovers, plural, one {# failover} other {# failovers}}',
  'platform.ai.stats.shadow':
    'sombra: {verdicts, plural, one {# veredicto} other {# veredictos}} en {days, plural, one {# día} other {# días}}, {decided, plural, one {# decidido} other {# decididos}} por humano, acuerdo {agreement} (encender «on» exige ≥{minDays} días, ≥{minDecided} decididos y ≥{minAgreement})',
  'platform.jobs.run_due.retry_reruns': 'un reintento vuelve a ejecutar los trabajos vencidos',

  // MNE-001-453 (#646): qué trabajos vencidos corre `jobs run-due` con la credencial de su operador.
  'platform.jobs.run_due.all_first_line':
    'jobs.run_due vale "all": este tic corre con tu credencial todos los trabajos vencidos de la entidad, también los que crearon otras personas.',
  'platform.jobs.run_due.skipped': '  no adoptado, no corrió: {name}  {id} · adóptalo con: mnemosine jobs adopt {id}',
  'platform.jobs.run_due.no_adopted_due': 'Ningún trabajo adoptado está vencido.',
  'platform.jobs.run_due.hint.header':
    '{count, plural, one {Este tic corrió con tu credencial # trabajo que no has adoptado:} other {Este tic corrió con tu credencial # trabajos que no has adoptado:}}',
  'platform.jobs.run_due.hint.choose':
    'Pon jobs.run_due en ~/.mnemosine/config.json: "adopted" corre sólo los trabajos que adoptaste (mnemosine jobs adopt <id>), y "all" corre todos los vencidos sin este aviso.',
  'platform.jobs.run_due.project_key_ignored':
    '{file} define jobs.run_due, que ahí no se lee: con qué credencial corre un tic lo elige cada operador, en ~/.mnemosine/config.json.',
  'platform.jobs.run_due.adoptions_unreadable': '{error} Este tic corre todos los trabajos vencidos, como sin jobs.run_due.',
  'platform.jobs.adopt.done':
    'Trabajo "{name}" adoptado. Con jobs.run_due en "adopted", jobs run-due lo corre con tu credencial. Quedó en {file}.',
  'platform.jobs.adopt.already': 'El trabajo "{name}" ya estaba adoptado ({file}).',
  'platform.jobs.adopt.not_found': 'El trabajo {id} no existe en esta entidad; no se adoptó nada.',
  'platform.jobs.adopt.id_xor_list': 'Da el id de un trabajo para adoptarlo, o --list para ver los que adoptaste.',
  'platform.jobs.adopt.list.header': 'Trabajos que adoptaste en esta entidad ({file}):',
  'platform.jobs.adopt.list.none': 'No has adoptado ningún trabajo de esta entidad. Adopta uno con: mnemosine jobs adopt <id>',
  'platform.jobs.adopt.list.gone': '(ya no es un trabajo de esta entidad)',
  'platform.jobs.adopt.list.scope':
    'jobs.run_due en {file}: {scope, select, adopted {"adopted", así que jobs run-due corre sólo éstos} all {"all", así que jobs run-due corre todos los vencidos} other {sin definir, así que jobs run-due corre todos los vencidos y nombra los que no has adoptado}}',
  'platform.jobs.unadopt.done': 'El trabajo {id} ya no está adoptado ({file}).',
  'platform.jobs.unadopt.not_adopted': 'El trabajo {id} no estaba adoptado; no cambió nada.',
  'platform.jobs.create.adopted': '  Adoptado para ti: con jobs.run_due en "adopted", tu tic lo corre.',
  'platform.jobs.create.adopt_failed':
    'El trabajo se creó, pero no se pudo adoptar para ti ({error}). Adóptalo con: mnemosine jobs adopt {id}',
  'platform.jobs.list.none': 'No hay trabajos configurados. Crea uno con `mnemosine jobs create`.',
  'platform.jobs.list.column.name': 'NOMBRE',
  'platform.jobs.list.column.kind': 'TIPO',
  'platform.jobs.list.column.schedule': 'CALENDARIO',
  'platform.jobs.list.column.enabled': 'ACTIVO',
  'platform.jobs.list.column.fails': 'FALLOS',
  'platform.jobs.list.column.next_run': 'PRÓXIMA CORRIDA',
  'platform.jobs.list.enabled': '{enabled, select, yes {sí} other {no}}',
  'platform.jobs.history.none': 'Todavía no hay corridas registradas.',
  'platform.jobs.history.column.started': 'INICIO',
  'platform.jobs.history.column.job': 'TRABAJO',
  'platform.jobs.history.column.status': 'ESTADO',
  'platform.jobs.history.column.drafts': 'BORRADORES',
  'platform.jobs.history.column.detail': 'DETALLE',
  'platform.jobs.create.done': 'Trabajo creado: {id}',
  'platform.jobs.create.summary': '{name} ({kind}) · calendario {schedule} · próxima corrida {next}',
  'platform.jobs.create.wire_tick': 'Conecta el tic: programa `mnemosine jobs run-due` en cron/launchd.',
  'platform.jobs.enable.done': 'Trabajo "{name}" habilitado · próxima corrida {next}',
  'platform.jobs.disable.done': 'Trabajo "{name}" deshabilitado.',
  'platform.jobs.run_due.key_not_applied':
    '--idempotency-key no aplica al tic: cada trabajo vencido se reclama de forma atómica, y deduplicar tics saltaría en silencio corridas legítimas.',
  'platform.jobs.run_due.none': 'Ningún trabajo está vencido.',
  'platform.jobs.run_due.would_run': 'correría: {name}  {kind}  {next}',
  'platform.jobs.run_due.next_run': 'próxima corrida {date}',
  'platform.jobs.run_due.dry_run_summary':
    '(--dry-run: {count, plural, one {# trabajo vencido} other {# trabajos vencidos}}; no se reclamó ni corrió nada)',
  'platform.jobs.run_due.sandbox':
    'sandbox: los trabajos corren sin las lecturas externas (external_pull / external_diff_trial_balance). Un cron de conciliación necesita la superficie completa: programa `mnemosine jobs run-due --live`.',
  'platform.jobs.run_due.outcome_drafts': 'borradores: {count}',
  'platform.jobs.run_due.auto_disabled':
    'El trabajo "{name}" llegó a su límite de fallos y se deshabilitó solo. Vuelve a habilitarlo con: mnemosine jobs enable {id}',
  'platform.jobs.run_due.record_failed': 'La corrida de "{name}" no se pudo registrar en el historial: {error}',
  'platform.jobs.run_due.drafts_created':
    '{count, plural, one {# borrador creado: se revisa} other {# borradores creados: se revisan}} con `mnemosine review`.',
  'help.jobs.adopt.description':
    'Adopta un trabajo: con jobs.run_due en "adopted" en ~/.mnemosine/config.json, jobs run-due corre sólo los trabajos que adoptaste',
  'help.jobs.adopt.argument.job_id': 'Id del trabajo (se omite con --list)',
  'help.jobs.adopt.option.list': 'Lista los trabajos que adoptaste en esta entidad, y el valor de jobs.run_due',
  'help.jobs.unadopt.description': 'Deja de adoptar un trabajo: con jobs.run_due en "adopted", jobs run-due ya no lo corre',
  'help.jobs.unadopt.argument.job_id': 'Id del trabajo',

  // ==== end of I8.6 ====

  // ==== I8.7 · CLI leaves by key, family fiscal-mx (issue #269) ====

  'fiscal_mx.e_accounting.unsealed.headline': 'ESTE ARCHIVO NO VA SELLADO Y NO SE PRESENTÓ NADA ANTE EL SAT.',
  'fiscal_mx.e_accounting.unsealed.two_hands':
    'Construir el archivo y firmarlo son actos distintos y de manos distintas.',
  'fiscal_mx.e_accounting.unsealed.step_review':
    'Revisa el XML: es el documento que vas a declarar, y una vez sellado ya no se toca.',
  'fiscal_mx.e_accounting.unsealed.step_seal':
    'Séllalo con la e.firma del contribuyente: fuera de este sistema o, si el despacho declaró sellar_con_custodia, con la hoja seal de esta familia. Nadie te va a pedir la e.firma por chat.',
  'fiscal_mx.e_accounting.unsealed.step_upload':
    'Comprímelo y transmítelo tú por el Buzón Tributario (Contabilidad electrónica).',
  'fiscal_mx.e_accounting.unsealed.step_acknowledgements':
    'Guarda el acuse de recepción y, después, el de aceptación o rechazo: es la única prueba de que se presentó.',
  'fiscal_mx.e_accounting.catalog.period_missing':
    'El catálogo de cuentas se presenta por mes: indica --period YYYY-MM (por ejemplo --period 2026-02). Sin él no hay Mes ni Anio que declarar en la cabecera.',
  'fiscal_mx.e_accounting.catalog.period_not_month':
    '--period «{value}» no es un mes. El CtaCatalogo declara UN mes de UN ejercicio, así que aquí sólo vale la forma YYYY-MM (2026-02). Un trimestre, un ejercicio o un rango no tienen dónde ponerse en el archivo.',
  'fiscal_mx.e_accounting.catalog.month_out_of_range':
    '--period «{value}»: el mes ha de ir de 01 a 12. El 13 es de la balanza de cierre (`balance generate --closing`), no del catálogo de cuentas.',
  'fiscal_mx.e_accounting.catalog.summary':
    'RFC {rfc} · {accounts, plural, one {# cuenta} other {# cuentas}} · {bytes, plural, one {# byte} other {# bytes}}',
  'fiscal_mx.e_accounting.catalog.policies': 'niveles {levels} · sin agrupador {ungrouped} · sellado {sealing}',
  'fiscal_mx.e_accounting.catalog.omitted': '{count, plural, one {# cuenta fuera} other {# cuentas fuera}} del archivo',
  'fiscal_mx.e_accounting.catalog.not_deliverable':
    'No se generó ningún archivo entregable. {reason, select, ungrouped {{count, plural, one {# cuenta del alcance no tiene código agrupador} other {# cuentas del alcance no tienen código agrupador}} y la política `{policy}` está en \'{value}\'. {count, plural, one {Asígnalo} other {Asígnalos}}, o cambia la política con {hint}.} other {Resuelve los hallazgos bloqueantes de arriba y vuelve a generar.}}',
  'fiscal_mx.e_accounting.balance.type_unknown':
    '--type «{value}» no existe: N es la balanza normal y C la complementaria. La de cierre no es un tipo, es --closing (va con Mes 13).',
  'fiscal_mx.e_accounting.balance.check_unknown':
    '{count, plural, one {Verificación desconocida} other {Verificaciones desconocidas}}: {unknown}. Las disponibles son: {available}.',
  'fiscal_mx.e_accounting.balance.check_empty':
    '--check no nombró ninguna verificación. Las disponibles son: {available}.',
  'fiscal_mx.e_accounting.balance.title': 'Balanza {month}/{year}',
  'fiscal_mx.e_accounting.balance.header':
    'RFC {rfc} · {closing, select, yes {TipoEnvio {type} · cierre (Mes 13)} other {TipoEnvio {type}}} · {period} {from} → {to} · {accounts, plural, one {# cuenta} other {# cuentas}}',
  'fiscal_mx.e_accounting.balance.header_policies':
    'niveles {levels} · sellado {sealing} · SaldoIni del {origin}, {firm, select, yes {firme} other {TODAVÍA PUEDE CAMBIAR (el periodo anterior sigue abierto)}}',
  'fiscal_mx.e_accounting.balance.suggested_file':
    'archivo sugerido {file} · {bytes, plural, one {# byte} other {# bytes}}',
  'fiscal_mx.e_accounting.balance.seal_hint': 'Revísalo y séllalo con {command}.',
  'fiscal_mx.e_accounting.balance.check_envelope':
    '{rfc} · balanza {month}/{year} · {period} · {accounts, plural, one {# cuenta} other {# cuentas}} · verificaciones: {checks}',
  'fiscal_mx.e_accounting.balance.check_catalog': 'catálogo de cotejo: {found, select, yes {{source}} other {ninguno}}',
  'fiscal_mx.e_accounting.balance.checks_run': 'verificaciones: {checks}',
  'fiscal_mx.e_accounting.balance.check_clean':
    'sin hallazgos: la balanza pasa {count, plural, one {la # verificación pedida} other {las # verificaciones pedidas}}.',
  'fiscal_mx.e_accounting.balance.check_summary':
    '{blocking, plural, one {# bloqueante} other {# bloqueantes}}, {warning, plural, one {# aviso} other {# avisos}}. Un bloqueante impide generar el archivo.',
  'fiscal_mx.e_accounting.output.overwrite_question':
    '{target} ya existe. Si ese archivo ya está sellado, sobrescribirlo lo deja sin sello. ¿Lo reemplazo?',
  'fiscal_mx.e_accounting.output.kept':
    'No se escribió nada: {target} se conserva tal cual. Usa otra ruta, o --yes si de verdad quieres reemplazarlo.',

  'fiscal_mx.diot.unfiled.headline': 'ESTA DIOT NO SE PRESENTÓ Y ESTE ARCHIVO NO ES LA DECLARACIÓN.',
  'fiscal_mx.diot.unfiled.two_hands':
    'Armar la declaración y presentarla son actos distintos y de manos distintas.',
  'fiscal_mx.diot.unfiled.step_tie_out':
    'Coteja el papel de trabajo contra el movimiento del mes de la cuenta de IVA acreditable: si no cuadra al centavo, no captures — «casi cuadra» es un requerimiento dentro de un año.',
  'fiscal_mx.diot.unfiled.step_capture':
    'Captura o carga la declaración TÚ en el portal del SAT. Este binario no entra al portal, no carga la e.firma y no presenta nada.',
  'fiscal_mx.diot.unfiled.step_acknowledgement':
    'Guarda el acuse con su número de operación: es la única prueba de que se presentó.',
  'fiscal_mx.diot.unfiled.step_record':
    'Registra el acuse en el expediente del mes. Ese registro TODAVÍA NO tiene comando (`diot record` no está construido).',
  'fiscal_mx.diot.period.missing':
    'La DIOT se declara por mes: indica --period YYYY-MM (por ejemplo --period 2026-02). Sin él no hay periodo que declarar.',
  'fiscal_mx.diot.period.not_month':
    '--period «{value}» no es un mes. La DIOT es mensual (LIVA art. 32 fr. VIII), así que aquí sólo vale la forma YYYY-MM (2026-02). Un trimestre o un ejercicio no se declaran.',
  'fiscal_mx.diot.period.month_out_of_range':
    '--period «{value}»: el mes ha de ir de 01 a 12. El mes 13 es de la balanza de cierre del Anexo 24 (`e-accounting balance generate --closing`); una declaración informativa no tiene mes 13.',
  'fiscal_mx.diot.check.paid_event':
    'el suceso que la DIOT declara existe en el mayor y no libera más IVA del que hay aparcado',
  'fiscal_mx.diot.check.rate_breakdown':
    'cada gasto se reparte por tasa (16/8/0/exento) y la suma reproduce el IVA de la cabecera',
  'fiscal_mx.diot.check.exempt_base':
    'los actos exentos declaran su base, que es lo que la DIOT informa aunque no haya impuesto',
  'fiscal_mx.diot.check.third_party_identified':
    'cada tercero llega con RFC usable, o con identificación fiscal, país y nacionalidad si es extranjero',
  'fiscal_mx.diot.check.operation_type':
    'cada tercero trae un tipo de operación capturado que el catálogo 2025 admite para su tipo de tercero, no supuesto',
  'fiscal_mx.diot.check.creditable_iva_proportion':
    'todo el IVA se declara como vinculado exclusivamente a actividades gravadas sólo si el mayor no tiene ingresos exentos en el ejercicio',
  'fiscal_mx.diot.check.catalog_policy': 'las políticas de la DIOT valen algo que su propio catálogo admite',
  'fiscal_mx.diot.check.envelope':
    '{rfc} · DIOT {month}/{year} · {parties, plural, one {# tercero} other {# terceros}} · IVA acreditable pagado {amount} · verificaciones: {checks}',
  'fiscal_mx.diot.check.clean':
    'sin hallazgos: la DIOT pasa {count, plural, one {la # verificación pedida} other {las # verificaciones pedidas}}.',
  'fiscal_mx.diot.check.summary':
    '{blocking, plural, one {# bloqueante} other {# bloqueantes}}, {warning, plural, one {# aviso} other {# avisos}}. Un bloqueante impide capturar la declaración.',
  'fiscal_mx.diot.header.summary':
    'RFC {rfc} — {name} · {from} → {to} · {parties, plural, one {# tercero} other {# terceros}} · {documents, plural, one {# documento} other {# documentos}}',
  'fiscal_mx.diot.header.basis': 'base: operaciones PAGADAS (LIVA art. 5 frac. III), no devengadas',
  'fiscal_mx.diot.header.by_default': '(omisión)',
  'fiscal_mx.diot.totals.rate_8': '8 % (frontera)',
  'fiscal_mx.diot.totals.exempt': 'exento',
  'fiscal_mx.diot.totals.other': 'otras ({label})',
  'fiscal_mx.diot.totals.creditable_paid': 'IVA acreditable pagado en el mes',
  'fiscal_mx.diot.totals.withheld': 'IVA retenido a terceros',
  'fiscal_mx.diot.totals.tie_out':
    'Cotéjalo contra el movimiento del mes de la cuenta de IVA acreditable: si no cuadra al centavo, no captures.',
  'fiscal_mx.diot.generate.not_capturable':
    '{count, plural, one {# hallazgo impide} other {# hallazgos impiden}} capturar esta DIOT tal cual. {count, plural, one {Arréglalo} other {Arréglalos}} y vuelve a armarla; `diot check --check` lista las verificaciones por nombre para atacarlas de una en una.',
  'fiscal_mx.diot.export.layout_unknown':
    '--layout «{value}» no existe. Los layouts son: {layouts} (working-paper es la conciliación por tercero que se coteja antes de capturar; sat es el archivo de lote de la autoridad).',
  'fiscal_mx.diot.export.meanwhile':
    '{message}\n\nMientras tanto: `{command}` produce la conciliación por tercero para capturar en el portal.',
  'fiscal_mx.diot.export.working_paper':
    'Layout «{layout}»: esto es un PAPEL DE TRABAJO. No se sube al portal del SAT.',
  'fiscal_mx.diot.export.written':
    'layout {layout} · {bytes, plural, one {# byte} other {# bytes}} · destino {target}',
  'fiscal_mx.diot.export.written_not_capturable':
    'El archivo se escribió, pero {count, plural, one {# hallazgo impide} other {# hallazgos impiden}} capturar la declaración tal cual.',
  'fiscal_mx.diot.export.exists':
    '{target} ya existe y no se sobrescribe sin pedirlo: usa otra ruta, o --yes. Un papel de trabajo revisado y anotado a mano no se reemplaza en silencio.',

  'fiscal_mx.cfdi.show.lines': '{count, plural, one {# concepto:} other {# conceptos:}}',
  'fiscal_mx.cfdi.status.not_in_mirror': 'CFDI {uuid} no está en el espejo de esta entidad.',
  'fiscal_mx.cfdi.status.never_checked': 'Nunca consultado: corre con --refresh para preguntarle al SAT ahora.',
  'fiscal_mx.cfdi.sync.pending':
    '{count, plural, one {# CFDI} other {# CFDI}} por consultar al SAT{mode, select, dry_run { (dry-run: nada se consultó)} other {. Corre con --live para {count, plural, one {consultarlo} other {consultarlos}} de verdad.}}',
  'fiscal_mx.cfdi.sync.done':
    '{checked, plural, one {# consultado} other {# consultados}}: {valid, plural, one {# vigente} other {# vigentes}}, {cancelled, plural, one {# cancelado} other {# cancelados}}, {not_found, plural, one {# no encontrado} other {# no encontrados}}, {errors, plural, one {# error} other {# errores}}',
  'fiscal_mx.cfdi.sync.cancelled_warning':
    '{count, plural, one {# CFDI cancelado} other {# CFDI cancelados}} por el emisor: revisa su efecto contable con cfdi list --json',
  'fiscal_mx.cfdi.explain.header': '{uuid} · tipo {type} · {direction} · caso {case} · {status}',
  'fiscal_mx.cfdi.explain.entry': 'asiento {entry}',
  'fiscal_mx.cfdi.explain.no_decisions':
    'Sin decisiones pendientes: el caso se resolvió solo con las políticas del panel.',
  'fiscal_mx.rep.missing.issued':
    '{count, plural, one {# cobro} other {# cobros}} sin REP emitido: obligación fiscal propia con plazo del SAT.',
  'fiscal_mx.rep.missing.received':
    '{count, plural, one {# pago} other {# pagos}} sin REP del proveedor: falta el comprobante que respalda el acreditamiento del IVA de {count, plural, one {ese pago} other {esos pagos}}.',
  'fiscal_mx.rep.missing.unknown_method':
    '{count, plural, one {# con método de pago desconocido (el CFDI no está en el espejo): el mayor lo trató como {method}; se lista} other {# con método de pago desconocido (el CFDI no está en el espejo): el mayor los trató como {method}; se listan}} con la duda dicha — un PUE no exige REP.',
  'fiscal_mx.rep.missing.min_amount_unreadable': '--min-amount ilegible: "{value}".',
  'fiscal_mx.rep.reconcile.would_retry':
    '{count, plural, one {# REP aparcado se reintentaría} other {# REP aparcados se reintentarían}} (dry-run: nada se tocó).',
  'fiscal_mx.rep.reconcile.done':
    '{retried, plural, one {# reintentado} other {# reintentados}}: {linked, plural, one {# ligado} other {# ligados}}, {parked, plural, one {# sigue aparcado} other {# siguen aparcados}}, {errors, plural, one {# error} other {# errores}}',

  'fiscal_mx.sat.cred.file_missing': 'El archivo {label} no existe: {file}',
  'fiscal_mx.sat.cred.file_exposed':
    'AVISO: otros usuarios del sistema pueden leer {file} (modo {mode}). Considera: chmod 600 {file}',
  'fiscal_mx.sat.cred.key_unneeded_note': '--idempotency-key no aplica aquí: {reason}.',
  'fiscal_mx.sat.cred.add.key_unneeded':
    'la custodia la guardan el consentimiento tecleado y el estado de la credencial',
  'fiscal_mx.sat.cred.add.certificate_read': 'Certificado leído',
  'fiscal_mx.sat.cred.add.certificate':
    '  tipo: {type}\n  RFC: {rfc}\n  serie: {serial}\n  vigencia: {from} → {to}\n  entidad destino: {entity} ({taxId})',
  'fiscal_mx.sat.cred.add.csd': 'Es un CSD (sello digital), no una e.firma. La descarga masiva del SAT lo rechaza.',
  'fiscal_mx.sat.cred.add.rfc_mismatch':
    'El RFC del certificado ({rfc}) no coincide con la entidad "{entity}" ({taxId}).',
  'fiscal_mx.sat.cred.add.pick_entity': 'Usa --entity para elegir la entidad correcta.',
  'fiscal_mx.sat.cred.add.expired': 'El certificado venció el {date}. Renuévalo en el SAT.',
  'fiscal_mx.sat.cred.add.dry_run':
    '(dry-run: certificado válido para esta entidad. La corrida real pide la contraseña de la llave, verifica el par y guarda el material en la bóveda. No se guardó nada.)',
  'fiscal_mx.sat.cred.add.validation_passed': 'Validación aprobada.',
  'fiscal_mx.sat.cred.add.live_needed':
    'Guardar la e.firma en la bóveda es el efecto externo real y hay que pedirlo: vuelve a correr con --live para que se te pida la contraseña y se complete el depósito.',
  'fiscal_mx.sat.cred.add.password_prompt': 'Contraseña de la llave privada (no se muestra)',
  'fiscal_mx.sat.cred.add.bad_pair': 'La llave no corresponde al certificado, o la contraseña es incorrecta.',
  'fiscal_mx.sat.cred.add.pair_verified': 'Par de llaves verificado localmente.',
  'fiscal_mx.sat.cred.add.consent_prompt':
    '¿Autorizas guardar esta e.firma? escribe "accept" para continuar (--yes no se salta esto)',
  'fiscal_mx.sat.cred.add.cancelled': 'Cancelado. No se guardó nada.',
  'fiscal_mx.sat.cred.add.registered': 'e.firma registrada para {entity}',
  'fiscal_mx.sat.cred.add.custody': 'custodia: {backend}',
  'fiscal_mx.sat.cred.add.unattended':
    'uso desatendido: {unattended, select, yes {permitido} other {prohibido}} · límite: {limit}/24h',
  'fiscal_mx.sat.cred.add.audit_hint': 'auditoría: {command}',
  'fiscal_mx.sat.cred.status.none': 'No hay credenciales registradas. Agrega una con: {command}',
  'fiscal_mx.sat.cred.status.expired': '(vencida)',
  'fiscal_mx.sat.cred.status.expires_soon':
    '(vence en {days, plural, one {# día} other {# días}} — renuévala en el SAT)',
  'fiscal_mx.sat.cred.status.expires_in': '(vence en {days, plural, one {# día} other {# días}})',
  'fiscal_mx.sat.cred.status.custody': 'serie {serial} · custodia {backend}',
  'fiscal_mx.sat.cred.status.usage':
    'desatendido: {unattended, select, yes {sí} other {no}} · límite {limit}/24h · último uso: {last}',
  'fiscal_mx.sat.cred.status.never_used': 'nunca',
  'fiscal_mx.sat.cred.status.vault': 'Bóveda: {health, select, ok {OK} other {ERROR}} — {detail}',
  'fiscal_mx.sat.cred.audit.none': 'No hay accesos registrados.',
  'fiscal_mx.sat.cred.audit.title': 'Accesos a la credencial de {entity}',
  'fiscal_mx.sat.cred.audit.mode': '{mode, select, unattended {desatendido} other {con operador}}',
  'fiscal_mx.sat.cred.revoke.key_unneeded': 'una segunda revocación se rechaza porque ya no queda credencial activa',
  'fiscal_mx.sat.cred.revoke.nothing_active':
    'No hay credencial activa que revocar; la corrida real también se negaría.',
  'fiscal_mx.sat.cred.revoke.would_revoke': 'Revocaría',
  'fiscal_mx.sat.cred.revoke.would':
    '{verb} la {type} de {entity} (serie {serial}) y destruiría criptográficamente su material en la bóveda {custody}',
  'fiscal_mx.sat.cred.revoke.custody': '(custodia: {backend})',
  'fiscal_mx.sat.cred.revoke.dry_run': '(dry-run: no se revocó ni se destruyó nada)',
  'fiscal_mx.sat.cred.revoke.about_to': 'Estás por borrar de la custodia la e.firma de {entity}.',
  'fiscal_mx.sat.cred.revoke.irreversible': 'El borrado es criptográfico e irreversible; habrá que volver a cargarla.',
  'fiscal_mx.sat.cred.revoke.confirm_prompt': 'Escribe el RFC de la entidad para confirmar',
  'fiscal_mx.sat.cred.revoke.cancelled': 'Cancelado.',
  'fiscal_mx.sat.cred.revoke.done': 'Credencial revocada y material borrado de la bóveda.',
  'fiscal_mx.sat.download.check.key_unneeded':
    'preguntar otra vez el estado no hace daño y registra el estado más reciente',
  'fiscal_mx.sat.download.package.key_unneeded':
    'un paquete ya archivado no se vuelve a descargar, y cada CFDI se deduplica por su UUID',
  'fiscal_mx.cfdi.sync.retry_reconsults': 'un reintento vuelve a consultar al SAT y reescribe el caché',
  'fiscal_mx.cfdi.post.key_unneeded':
    'un CFDI da una sola factura: una repetición encuentra su prerregistro cerrado, o una factura con su UUID, y se rechaza',

  // ==== end of I8.7 ====

  // ==== I8.8 · CLI leaves by key, family ap (issue #270) ====
  'ap.prepaid.flag.date_invalid': '{flag} debe ser una fecha real en formato YYYY-MM-DD; llegó "{value}".',
  'ap.prepaid.flag.amount_invalid':
    '{flag} debe ser un importe decimal sin signo; llegó "{value}". El punto separa los decimales y la coma se ignora: 1,250,000.50 y 1250000.50 son lo mismo.',
  'ap.prepaid.run.period_missing':
    'Falta --period. La amortización es de un mes concreto y no se adivina del reloj: correr «el periodo actual» un día 1 a las 00:05 devengaría el mes que acaba de empezar.',
  'ap.prepaid.create.origin_missing':
    'Falta --origin. Los tres orígenes son: {origins} — el CFDI que se clasificó como anticipado (exige --source-entry), el saldo que ya estaba en la 1160 sin calendario, y el pago que se contabilizó a mano. No tiene valor por omisión: suponerlo deja el rastro apuntando a un asiento que no es.',
  'ap.prepaid.create.origin_unknown': '--origin "{value}" no existe. Los tres son: {origins}.',
  'ap.prepaid.create.convention_unknown':
    '--convention "{value}" no existe: las dos convenciones son {days} y {months} (los días que cada mes cubre, o el mes entero).',
  'ap.prepaid.create.convention_contradicts_panel':
    '--convention {requested} contradice al panel: `amortizacion_anticipados_convencion` vale "{panel}"{source, select, answered {} other { (defecto declarado, nadie ha contestado)}}, y es lo que se congela en el calendario. Esta bandera declara con qué convención crees estar dando de alta, no la elige: se cambia con {hint}.',
  'ap.prepaid.create.flags_missing':
    '{count, plural, one {Falta {flags}} other {Faltan {flags}}}. Un calendario sin importe, sin ventana de cobertura o sin decir de dónde salió el cargo no es una ficha incompleta: es una ficha que no se puede devengar ni cuadrar contra la cuenta.',
  'ap.prepaid.create.cfdi_needs_source_entry':
    '`--origin cfdi` exige `--source-entry <id>`: si el calendario nace de una factura ya contabilizada, el asiento que cargó la cuenta se conoce, y no anotarlo es perderlo para siempre.',
  'ap.prepaid.skip.unknown_convention': 'convención guardada desconocida ("{convention}")',
  'ap.prepaid.skip.not_started': 'la cobertura todavía no empieza',
  'ap.prepaid.skip.ended': 'la cobertura ya terminó',
  'ap.prepaid.skip.zero_row': 'el renglón del mes es cero',
  'ap.prepaid.skip.nothing_left': 'no queda saldo por devengar',
  'ap.prepaid.gap.warning':
    '{amount} {currency} posteados en la cuenta de pagos anticipados que ningún calendario va a devengar, en {count, plural, one {# asiento} other {# asientos}}. Ese gasto no llegará nunca al resultado. Cada asiento se adopta con `mnemosine prepaid create --origin saldo_preexistente --source-entry <id> --start <fecha> --end <fecha>`, con la ventana de cobertura que diga el documento — no se adivina: vive en la póliza, no en el CFDI.',
  'ap.prepaid.criteria.header':
    'convención {convention}{convention_source, select, answered {} other { (defecto)}} · umbral {threshold} {currency}{threshold_source, select, answered {} other { (defecto)}}',
  'ap.prepaid.criteria.default_rules':
    'Rige al menos un defecto declarado y no una elección del despacho. Se contesta con `mnemosine pending define amortizacion_anticipados_convencion` / `umbral_anticipado_mxn`.',
  'ap.prepaid.create.below_threshold':
    '{amount} queda por debajo del umbral de {threshold} {currency} (`umbral_anticipado_mxn`): el alta real se detendría por materialidad (NIF A-4). Con --force y --reason se da de alta igual y el motivo queda escrito en la fila.',
  'ap.prepaid.create.dry_run_done':
    'Ensayo: no se escribió ninguna fila. {count, plural, one {# renglón} other {# renglones}} por {amount} {currency}, convención {convention}.',
  'ap.prepaid.create.dry_run_no_backing':
    'El ensayo NO comprueba el respaldo en la cuenta —cuánto saldo posteado queda sin calendario—: esa guarda vive dentro del alta y necesita el mayor. El alta real puede rechazar por ese motivo.',
  'ap.prepaid.create.done':
    'Calendario de {count, plural, one {# renglón} other {# renglones}} dado de alta. El mayor no se tocó: el cargo ya estaba. Se devenga con `mnemosine prepaid run --period <mes>`.',
  'ap.prepaid.list.none_alive': 'No hay ningún calendario vivo en esta entidad.',
  'ap.prepaid.list.none_on_date': 'Ningún calendario cubre el {date}. Con -a se listan todos.',
  'ap.prepaid.show.unknown_convention':
    'El calendario "{description}" guarda la convención "{convention}", que no es ninguna de las declaradas ({conventions}). Ningún importe se puede calcular con ella.',
  'ap.prepaid.show.summary':
    '{description} · {total} {currency} · {convention} · origen {origin} · devengado {accrued}, queda {remaining}',
  'ap.prepaid.show.rows_are_schedule':
    'Los renglones son el calendario que la corrida seguirá, no lo ya posteado: lo posteado es el devengado de la línea anterior.',
  'ap.prepaid.show.not_found':
    'No hay ningún calendario vivo que case con "{ref}" en esta entidad. `mnemosine prepaid list -a` los enumera todos.',
  'ap.prepaid.show.ambiguous':
    '"{ref}" casa con {count} calendarios vivos: {candidates}. Nombra el id, o un trozo de descripción que sólo case con uno.',
  'ap.prepaid.run.header':
    '{period} ({from}..{to}) · asientos con fecha {date} · {entering, plural, one {# calendario entra} other {# calendarios entran}}, {skipped} se omiten, {already} ya tienen renglón de este mes · total {total}',
  'ap.prepaid.run.nothing': 'Nada que devengar en {period}: el mayor no se tocó.',
  'ap.prepaid.run.skipped_line': 'omitido {description}: {reason}',
  'ap.prepaid.run.capped':
    '{description}: el renglón teórico es {theoretical} y se topa en {amount} contra lo que queda por devengar.',
  'ap.prepaid.run.entries_note':
    '{count, plural, one {# asiento de ajuste de dos líneas} other {# asientos de ajuste de dos líneas}}, uno por calendario — no uno de la corrida. Reversar esta corrida {count, plural, one {es # reversa} other {son # reversas}}.',
  'ap.prepaid.run.dry_run_done': 'Ensayo: el mayor no se tocó y no se escribió ningún renglón.',
  'ap.prepaid.run.confirm':
    '¿Devengar {total} {currency} en {count, plural, one {# asiento} other {# asientos}} de {period}? El mayor no admite deshacer.',
  'ap.prepaid.run.aborted': 'Sin cambios: el mayor no se tocó.',
  'ap.prepaid.run.aborted_no_tty':
    'Sin cambios: no hay terminal donde confirmar. Añade -y para devengar sin preguntar, o --dry-run para ver los asientos completos sin escribir nada.',
  'ap.prepaid.run.count_mismatch':
    'La vista previa enseñaba {previewed, plural, one {# asiento} other {# asientos}} y la corrida hizo {processed}. La previa y el motor no coincidieron: revisa los errores antes de dar el mes por cerrado.',
  'ap.prepaid.run.total_mismatch': 'La vista previa sumaba {previewed} y la corrida devengó {accrued}.',
  'ap.prepaid.run.done':
    '{count, plural, one {# asiento de devengo contabilizado} other {# asientos de devengo contabilizados}} en {period} por {total}.',

  // MNE-001-228 part 1: ap reconcile, vendor and payment. Part 2 (bill) appends below.
  'ap.reconcile.date_invalid': '{flag} debe ser una fecha real en formato YYYY-MM-DD; llegó "{value}".',
  'ap.reconcile.title': 'Conciliación de CxP',
  'ap.reconcile.header': '· control {code} {name} · al {date}',
  'ap.reconcile.row.subledger': 'Subdiario (facturas abiertas)',
  'ap.reconcile.row.foreign': 'de lo cual {currency} {foreign}',
  'ap.reconcile.row.fx_revaluation': 'de lo cual revaluación cambiaria',
  'ap.reconcile.row.ledger': 'Cuenta de control (mayor)',
  'ap.reconcile.row.difference': 'Diferencia',
  'ap.reconcile.row.explained': 'Explicado por partidas',
  'ap.reconcile.row.unexplained': 'Sin explicar',
  'ap.reconcile.balanced': 'Cuadra.',
  'ap.reconcile.unbalanced':
    'Diferencia {difference} — {owner, select, none {{explained} nombrados, {unexplained} sin dueño.} other {cada peso de ella está nombrado abajo.}}',
  'ap.reconcile.items_title': 'Partidas conciliatorias',
  'ap.reconcile.items_note':
    'importe = lo que esta partida suma a (subdiario − mayor); las nombradas suman Explicado, y con la fila del residuo, Diferencia.',
  'ap.reconcile.items_rounding':
    'Los importes se redondean por partida; la columna puede diferir de Explicado por centavos.',
  'ap.reconcile.why_title': 'Por qué está cada partida',
  'ap.reconcile.no_manual_entries': 'Tampoco hay asientos manuales en la cuenta de control.',
  'ap.reconcile.capped':
    '{count, plural, one {# partida más existe y no se enumeró} other {# partidas más existen y no se enumeraron}}: el listado tiene tope por sonda. Los totales (explicado, sin explicar) sí las incluyen.',
  'ap.vendor.show.include_unknown':
    'No se puede incluir "{part}". Este comando puede incluir: {parts}. "compliance" necesita las tablas vendor_tax_profiles y vendor_compliance_checks, y "bank" la ruta de descifrado auditada — ninguna existe todavía.',
  'ap.vendor.show.disappeared': 'El proveedor {ref} desapareció mientras se leía.',
  'ap.vendor.create.no_default_tax_id_type':
    'Esta entidad está constituida en "{country}", que no tiene un tipo de identificador fiscal por omisión. Di cuál con --tax-id-type {types}.',
  'ap.vendor.create.tax_id_type_unknown': '--tax-id-type "{value}" no existe. Usa uno de: {types}.',
  'ap.vendor.create.tax_id_type_alone': 'Llegó --tax-id-type sin --tax-id.',
  'ap.vendor.create.terms_not_understood':
    'Las condiciones de pago "{terms}" no se entendieron, así que nunca podría calcularse un vencimiento con ellas. Usa "Net 30", "2/10 Net 30" o "Due on receipt".',
  'ap.vendor.create.tax_id_accepted': 'Identificador fiscal {taxId} aceptado bajo: {rule}.',
  'ap.vendor.create.no_tax_id':
    'No hay identificador fiscal registrado. Un CFDI recibido no podrá casarse con este proveedor y no podrá aparecer en una DIOT ni en un 1099.',
  'ap.vendor.edit.nothing_to_change':
    'Nada que cambiar. Pasa --name, --contact, --email, --phone o --notes. Las condiciones de pago son `vendor terms set`; los datos bancarios no se editan desde aquí.',
  'ap.vendor.edit.done': '{number} actualizado ({fields})',
  'ap.vendor.terms.nothing_to_set': 'Nada que fijar. Pasa --terms, --currency, o los dos.',
  'ap.vendor.terms.read_as':
    'Leído como: {net, select, none {sin plazo neto} other {vence {days, plural, one {# día} other {# días}} después de la fecha de la factura}}{discount, select, none {} other {, {pct}% de descuento si se paga dentro de {discountDays, plural, one {# día} other {# días}}}}.',
  'ap.payment.confirm.no_terminal':
    '{question} — no hay terminal donde preguntar. Vuelve a correrlo con --yes cuando estés seguro, o con --dry-run para ver antes el efecto.',
  'ap.payment.dry_run': 'Ensayo: no se escribió nada.',
  'ap.payment.bank_account': 'Cuenta bancaria: {name}',
  'ap.payment.entry': 'asiento {entry}',
  'ap.payment.create.not_payable':
    'La factura {bill} está en "{status}". {reason, select, paid {Ya está liquidada.} unapproved {Apruébala primero: el pasivo tiene que estar en el mayor antes de poder pagarse.} other {Sólo se pagan facturas {payable}.}}',
  'ap.payment.create.confirm':
    '¿Registrar el pago de {amount} {currency} a {bill} ({before} → {after}){bank, select, none {} other { desde {bankName}}} en {entity}? Esto contabiliza en el mayor.',
  'ap.payment.create.idempotency_hit':
    '↩ Idempotency hit: la llave "{key}" ya consumó este acto ({number}). Nada se escribió otra vez; esto es el resultado grabado.',
  'ap.payment.create.idempotency_race':
    '↩ Idempotency hit: la llave "{key}" ya consumó este pago ({number}). Nada se escribió otra vez; esto es el resultado grabado.',
  'ap.payment.create.would_record': 'Registraría {before} → {after} en {bill}',
  'ap.payment.apply.bill_missing':
    'Indica a qué gasto se aplica: --bill <ref> --amount <importe>. Repítelos para repartir entre varios.',
  'ap.payment.apply.pairs_mismatch':
    'Hay {bills} --bill y {amounts} --amount: van emparejados por posición, así que tienen que ser tantos como aquéllos.',
  'ap.payment.apply.discounts_excess': 'Hay {discounts} --discount para {bills} --bill: sobra alguno.',
  'ap.payment.apply.mode_invalid': '--mode admite "partial" o "residual"; llegó "{mode}".',
  'ap.payment.apply.retry_reapplies': 'un reintento vuelve a repartir el pago y postea otro asiento',
  'ap.payment.apply.not_applicable': 'La factura {bill} está en "{status}"; sólo se aplican pagos a facturas {payable}.',
  'ap.payment.apply.confirm':
    '¿Aplicar {count, plural, one {# documento} other {# documentos}} de {payment} el {date} en {entity}{writeOff, select, none {} other {, CONDONANDO {amount}, que dejará de deberse}}? Esto contabiliza en el mayor.',
  'ap.payment.apply.would': 'Aplicaría {payment}',
  'ap.payment.apply.on_account': 'a cuenta {before} → {after} · {date}',
  'ap.payment.apply.discount_outside_terms': 'Descuento tomado fuera de las condiciones en {bills}',
  'ap.payment.apply.discount_outside_terms_why': 'es una deducción negociada, no un pronto pago pactado.',
  'ap.payment.apply.written_off': '{amount} dejó de deberse (pago corto)',
  'ap.payment.apply.write_off_default':
    'Esa cuenta es el DEFECTO declarado, nadie la ha decidido todavía: `mnemosine pending --verbose` la muestra y `mnemosine pending define pago_corto_residual` la decide.',
  'ap.payment.apply.iva_not_credited':
    '{amount} de IVA salió de la {account} SIN acreditarse: era el impuesto de la parte que no se pagó, y bajo flujo de efectivo no se acredita lo no pagado.',
  'ap.payment.unapply.confirm':
    '¿Desaplicar {amount} de {payment} en {bill} el {date} ({before} → {after})? El efectivo vuelve a quedar a cuenta.',
  'ap.payment.unapply.idempotency_hit': '↩ Idempotency hit: la llave "{key}" ya desaplicó esto; nada se escribió otra vez.',
  'ap.payment.unapply.result': '{mode, select, dry_run {Desaplicaría {payment}} other {{payment} desaplicado}} de {bill}',
  'ap.payment.unapply.detail': '{before} → {after} · a cuenta {onAccount}',
  'ap.payment.reverse.confirm':
    '¿Reversar {payment} el {date}? {entries, plural, one {# asiento del mayor recibe su espejo} other {# asientos del mayor reciben su espejo}} y {bills, plural, one {# factura se vuelve a deber} other {# facturas se vuelven a deber}}.',
  'ap.payment.reverse.idempotency_hit': '↩ Idempotency hit: la llave "{key}" ya reversó esto; nada se escribió otra vez.',
  'ap.payment.reverse.result': '{mode, select, dry_run {Reversaría {payment}} other {{payment} reversado}}',
  'ap.payment.reverse.detail': 'el {date} · {entries}',
  // MNE-001-614: bill (the last ap leaf).
  'ap.bill.date_invalid': '{flag} debe ser una fecha AAAA-MM-DD; llegó "{value}".',
  'ap.bill.line_number_invalid': '--line debe ser un número de línea; llegó "{line}".',
  'ap.bill.dry_run': 'Ensayo: no se escribió nada.',
  'ap.bill.list.as_of_unsupported':
    '--as-of pregunta qué estaba abierto en una fecha, que es una pregunta de antigüedad que este comando no puede contestar (necesita la historia de pagos cruzada por factura). Usa --until para la fecha del documento.',
  'ap.bill.list.date_basis_invalid':
    '--date-basis {basis} no está definido para una factura: una factura tiene fecha de documento y, una vez aprobada, fecha de contabilización. Usa document o posting.',
  'ap.bill.show.disappeared': 'La factura {ref} desapareció mientras se leía.',
  'ap.bill.show.lines_title': 'Líneas',
  'ap.bill.show.journal_title': 'Póliza',
  'ap.bill.show.no_cfdi': 'Ninguno: esta factura no se capturó desde un XML.',
  'ap.bill.create.vendor_missing': '¿Qué proveedor? Pásalo como argumento o con --vendor.',
  'ap.bill.create.lines_missing': 'Una factura necesita al menos una línea: --line "account=5100;qty=1;price=1000;tax-amount=160".',
  'ap.bill.create.line_without_account': 'Cada línea necesita account=<código>: una línea sin cuenta no se puede contabilizar.',
  'ap.bill.create.line_without_price': 'La línea "account={account}" no trae price=<importe>.',
  'ap.bill.create.no_due_date':
    'No hay fecha de vencimiento, y "{terms}" no implica ninguna. Pasa --due-date, o fija con `vendor terms set` unas condiciones de las que se pueda calcular.',
  'ap.bill.create.legacy_tax_key':
    'tax= es el MONTO del IVA de la línea, no la tasa; usa tax-amount= para que quede explícito. tax= deja de aceptarse en la versión {version}.',
  'ap.bill.create.done': '· {subtotal} + {tax} IVA = {total} {currency} · vence {due}',
  'ap.bill.create.draft_note': 'Estado draft: nada está en el mayor hasta `bill approve`.',
  'ap.bill.create.file_unreadable': 'No se puede leer --from-file "{path}".',
  'ap.bill.create.file_not_json': '--from-file "{path}" no es JSON válido: {message}',
  'ap.bill.create.file_not_object': '--from-file "{path}" debe contener un objeto JSON con un arreglo "lines".',
  'ap.bill.line.set.done': '{bill} línea {line} recodificada',
  'ap.bill.approve.not_approvable':
    'La factura {bill} está en "{status}", no en {approvable}. {reason, select, posted {Ya está en el mayor; reversarla es `bill reverse`, que todavía no tiene backend.} other {Sólo se aprueba una factura que todavía se está trabajando.}}',
  'ap.bill.approve.statuses': '{list} o {last}',
  'ap.bill.approve.confirm': '¿Contabilizar {bill} ({total} {currency}) en el mayor de {entity}? Esto no se deshace.',
  'ap.bill.approve.no_terminal':
    'Esto contabiliza en el mayor y no hay terminal donde confirmar. Re-ejecuta con --yes cuando lo tengas decidido, o con --dry-run para ver el asiento.',
  'ap.bill.approve.done':
    '{bill} aprobada{posted, select, entry { · asiento {entry} contabilizado el {date}} other { · sin asiento: ya estaba contabilizada}}',
  'ap.bill.approve.key_not_needed':
    'No hacía falta --idempotency-key: la aprobación ya es idempotente por el estado de la factura y su journal_entry_id.',
  'ap.bill.approve.no_entry': '{bill} no produce asiento (ya estaba contabilizada, o su total es cero).',
  'ap.bill.approve.entry_title': 'Asiento {entry} · {date}',
  'ap.bill.approve.period_closed':
    '{bill} no se puede contabilizar: {message}. Su fecha cae en un periodo cerrado o bloqueado. Reabre el periodo, o contabilízala en uno abierto cuando exista `bill edit` para mover la fecha.',
  'ap.bill.approve.missing_role': '{bill} no se puede contabilizar: {message}',
  'ap.bill.inbox.id_invalid': '"{id}" no es el id de un pre-registro (uuid). Sácalo de `bill inbox list`.',
  'ap.bill.inbox.value_unknown': '{flag} "{value}" no existe. Los valores posibles son: {values}.',
  'ap.bill.inbox.unnamed_issuer': 'emisor sin nombre',
  'ap.bill.inbox.no_rfc': 'sin RFC',
  'ap.bill.inbox.list.new_vendors':
    '{count} de {total} traen un proveedor que NO está en el catálogo (marcados «{mark}»).',
  'ap.bill.inbox.list.new_vendors_note':
    '  Contabilizarlos daría de alta la contraparte con el nombre y el RFC del XML.\n  `bill inbox run` los rechaza salvo que lleve --allow-new-vendor; la otra salida\n  es darlos de alta a mano con `vendor create`.',
  'ap.bill.inbox.edit.cost_center_needs_line': '--cost-center codifica una línea: pasa también --line <n>.',
  'ap.bill.inbox.edit.cost_center_invalid': '--cost-center debe ser el id de un centro de costo (uuid); llegó "{value}".',
  'ap.bill.inbox.edit.nothing_to_code': 'Nada que codificar: pasa --account, o --line con --account o --cost-center.',
  'ap.bill.inbox.edit.done': '{ref} {target, select, default {cuenta por omisión fijada} other {línea {line} codificada}}',
  'ap.bill.inbox.edit.uncoded':
    '· {count, plural, one {# línea sigue sin cuenta} other {# líneas siguen sin cuenta}}',
  'ap.bill.inbox.edit.post_with': 'Contabilízalo con `mnemosine bill inbox run {id}`.',
  'ap.bill.inbox.run.reason_missing': '--action reject descarta un documento: exige --reason "<por qué>".',
  'ap.bill.inbox.run.batch_missing': '--action set-batch necesita --batch <id o número de lote>.',
  'ap.bill.inbox.run.action_unknown': '--action "{value}" no existe. Usa una de: {actions}.',
  'ap.bill.inbox.run.id_and_bulk': 'Pasa un id, o --bulk con --query. Los dos a la vez no significan nada.',
  'ap.bill.inbox.run.nothing_selected': '¿Sobre qué? Pasa el id de un pre-registro, o --bulk con --query "status=ready".',
  'ap.bill.inbox.run.bulk_without_query':
    '--bulk sin --query actuaría sobre TODA la bandeja. Nombra la selección: --query "status=ready,mode=manual" (claves: {keys}).',
  'ap.bill.inbox.run.query_unparsable':
    'No se entiende --query "{spec}". Cada parte es clave=valor separada por comas: --query "status=ready,mode=manual". Claves: {keys}.',
  'ap.bill.inbox.run.query_keys_unknown':
    '{count, plural, one {Clave} other {Claves}} que --query no conoce: {unknown}. Claves: {keys}.',
  'ap.bill.inbox.run.requires_approval_invalid': 'requires-approval sólo admite true o false; llegó "{value}".',
  'ap.bill.inbox.run.query_narrows_nothing': '--query "{spec}" no acota nada. Nombra al menos un criterio.',
  'ap.bill.inbox.run.batch_not_found': 'No hay un lote de proceso "{ref}" en esta entidad.',
  'ap.bill.inbox.run.not_in_inbox': 'El pre-registro {id} no está en la bandeja de {entity}.',
  'ap.bill.inbox.run.over_cap':
    'La selección pasa de {cap} pre-registros. Un lote más grande que eso no es una orden que alguien haya revisado: acota con --query (status, mode, since, until, vendor).',
  'ap.bill.inbox.run.query_selects_none': 'La consulta "{query}" no selecciona ningún pre-registro. Nada que hacer.',
  'ap.bill.inbox.run.waiting':
    '  {count, plural, one {Hay # pre-registro} other {Hay # pre-registros}} esperando una decisión humana, que esta consulta no alcanza.',
  'ap.bill.inbox.run.waiting_note':
    '  Se ven con `bill inbox list --status draft`, y ahí están los que se pararon\n  por traer proveedor nuevo: repítelos con --query "status=draft".',
  'ap.bill.inbox.run.summary':
    '{action}: {count, plural, one {# pre-registro} other {# pre-registros}}{totals}',
  'ap.bill.inbox.run.already_posted':
    '  {count, plural, one {# ya está contabilizado y se saltará.} other {# ya están contabilizados y se saltarán.}}',
  'ap.bill.inbox.run.new_vendors':
    '  {count, plural, one {# crearía un PROVEEDOR NUEVO} other {# crearían un PROVEEDOR NUEVO}}: {vendors}',
  'ap.bill.inbox.run.new_vendor_allowed':
    '  --allow-new-vendor está puesto: se darán de alta con el nombre y el RFC del XML.',
  'ap.bill.inbox.run.new_vendor_refused':
    '  Sin --allow-new-vendor se rechazan uno a uno, con el motivo, y el resto sigue.',
  'ap.bill.inbox.run.confirm':
    '{kind, select, process {¿Contabilizar {count, plural, one {# pre-registro} other {# pre-registros}} en los libros de {entity}? Cada uno nace como factura POSTEADA con su póliza. Esto no se deshace.} other {¿Aplicar "{action}" a {count, plural, one {# pre-registro} other {# pre-registros}} de {entity}?}}',
  'ap.bill.inbox.run.no_terminal':
    'No hay terminal donde confirmar. Re-ejecuta con --yes cuando lo tengas decidido, o con --dry-run para ver lo que haría.',
  'ap.bill.inbox.run.idempotency_hit':
    '↩ Idempotency hit: la llave "{key}" ya completó este acto — {ok}/{total} {action}\n  No se ejecutó nada otra vez; éste es el resultado registrado.',
  'ap.bill.inbox.run.done': '{action}: {ok} de {total}',
  'ap.bill.inbox.run.skipped': ' · {count} ya {count, plural, one {estaba} other {estaban}}',
  'ap.bill.inbox.run.failed': ' · {count} sin hacer',
  'ap.bill.inbox.run.detail.already_posted': 'ya estaba contabilizado',
  'ap.bill.inbox.run.detail.bill': 'factura {bill}',
  'ap.bill.inbox.run.detail.entry': 'póliza {entry}',
  'ap.bill.inbox.run.detail.payment': 'pago {payment}',
  'ap.bill.inbox.run.detail.posted': 'contabilizado',
  'ap.bill.inbox.run.detail.approved': 'aprobado',
  'ap.bill.inbox.run.detail.rejected': 'rechazado',
  'ap.bill.inbox.run.detail.scheduled': 'programado en el lote {batch}',
  'ap.bill.inbox.run.vanished': 'desapareció de la bandeja mientras se procesaba',
  'ap.bill.inbox.run.not_a_bill':
    'es un pre-registro de tipo "{type}", no una factura de proveedor ni su nota de crédito. `bill inbox run` sólo contabiliza gastos y las notas que los bajan; un complemento de pago emitido registraría COBROS DE CLIENTES, que no es lo que este comando dice hacer.',
  'ap.bill.inbox.run.type_unknown': 'desconocido',
  'ap.bill.inbox.run.needs_approval':
    'requiere aprobación previa y está en "{state}". Apruébalo primero: `bill inbox run <id> --action approve`.',
  'ap.bill.inbox.run.not_pending': 'no estaba pendiente de aprobación (o no requiere aprobación, o ya se rechazó)',
  'ap.bill.inbox.run.not_rejectable':
    'ya está contabilizado o ya estaba rechazado: lo contabilizado no se rechaza, se reversa',
  'ap.bill.inbox.run.not_schedulable': 'está completado o rechazado: ya no se programa',

  // ==== end of I8.8 ====
  // ==== MNE-001-906 · bill inbox answer: a person answers a held CFDI, per document; see en.ts ====
  'help.bill.inbox.answer.description':
    'Contesta, para un CFDI detenido, una decisión que su corrida espera; `bill inbox run` lo contabiliza después',
  'help.bill.inbox.answer.argument.id': 'un pre-registro, por su id',
  'help.bill.inbox.answer.argument.decision': 'la decisión que detiene al CFDI, como la nombra su negativa',
  'help.bill.inbox.answer.argument.value': 'una de las opciones que ofrece la decisión; las listan la negativa y `cfdi explain`',
  'help.bill.inbox.answer.footer':
    'Ejemplos:\n' +
    '  Detenido por «Requires a decision: efectivo_no_deducible»: la forma de pago en efectivo de este CFDI está mal. `bill inbox run` lo contabiliza después:\n' +
    '    mnemosine bill inbox answer 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 efectivo_no_deducible gasto\n' +
    '  Una compra arriba del umbral de capitalización que es gasto del periodo. `cfdi explain` muestra las opciones y la respuesta:\n' +
    '    mnemosine bill inbox answer 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 gasto_vs_activo gasto',
  'ap.bill.inbox.answer.done': '{ref} {decision} = {answer}: contestada sólo para este CFDI.',
  'error.CFDI_ANSWER_NOT_OPEN':
    'El pre-registro {id} está "{status}" o ya tiene su factura: una decisión se contesta mientras el CFDI espera en la bandeja (draft, ready o error, sin factura y sin póliza). No se escribió nada.',
  'error.CFDI_ANSWER_INVALID.not_asked':
    'El CFDI del pre-registro {id} no está detenido por la decisión "{decision}". {held, select, none {Ninguna corrida lo ha detenido por una decisión que se conteste aquí: córrelo primero con `mnemosine bill inbox run {id}`} other {Lo detienen: {held}}}. No se escribió nada.',
  'error.CFDI_ANSWER_INVALID.not_per_document':
    'La decisión "{decision}" no se contesta para un solo CFDI: sus opciones no dicen a dónde iría el CFDI, así que una respuesta sólo lo soltaría. La decide el despacho en el panel (`mnemosine pending`) o se rechaza el CFDI (`mnemosine bill inbox run <id> --action reject --reason <texto>`). No se escribió nada.',
  'error.CFDI_ANSWER_INVALID.unknown_option':
    '"{value}" no es una opción de "{decision}" para este CFDI. Las opciones son: {options}. No se escribió nada.',
  'error.CFDI_REQUIERE_DECISION.answer_per_document':
    '{reason}. Contesta sólo para este CFDI con `mnemosine bill inbox answer {id} <decision> <value>` ({options}) y córrelo de nuevo.',
  'error.CFDI_REQUIERE_DECISION.answer_not_followed':
    'La respuesta {decision} = {answer} queda guardada y el CFDI sigue detenido: la póliza que se le propone no tiene renglón en el rol {role}, que es el que la respuesta nombra, así que contabilizarla la ignoraría. No se contabilizó nada.',
  'error.CFDI_REQUIERE_DECISION.answer_entry_not_built':
    'La respuesta {decision} = {answer} queda guardada y el CFDI sigue detenido: la póliza que lleva su importe a la cuenta {account}, la del rol {role}, todavía no se construye (tarea pendiente), y sus renglones están codificados a otras cuentas. Codifica cada renglón a la {account} con `mnemosine bill inbox edit {id} --line <n> --account {account}` y córrelo de nuevo. No se contabilizó nada.',
  'diot.finding.vat_not_creditable':
    'Gasto {billNumber}: {iva} de IVA pagado este mes no son acreditables. Su póliza llevó el IVA al gasto no deducible junto con el gasto (LIVA art. 5o. fr. I), así que el mes acredita 0.00 por él, como el mayor. La DIOT declara el valor de sus actos sin IVA acreditable; las casillas de IVA no acreditable todavía no se llenan (tarea pendiente), así que el archivo no declara los {iva}.',
  // ==== end of MNE-001-906 ====
  // ==== MNE-001-908 · a restaurant meal split by LISR art. 28 fr. XX; see en.ts ====
  'diot.finding.vat_partly_not_creditable':
    'Gasto {billNumber}: {iva} de IVA pagado este mes no son acreditables. Su póliza partió el consumo por la LISR art. 28 fr. XX y sólo aparcó el IVA de la parte deducible (LIVA art. 5o. fr. I), así que el mes acredita {credited} por él, como el mayor; el resto fue al gasto no deducible. Las casillas de IVA no acreditable de la DIOT todavía no se llenan (tarea pendiente), así que el archivo no declara los {iva}.',
  // ==== end of MNE-001-908 ====
  // ---- MNE-001-1054 · a split meal paid in parts before MNE-001-1031; see en.ts ----
  'ap.split_meal_correction.draft_pending':
    'Ya espera revisión una corrección del IVA que los consumos partidos acreditaron dos veces en esta entidad: el borrador {draft}. Apruébalo o recházalo en mnemosine review; un segundo corregiría dos veces los mismos pagos. No se escribió nada.',
  'ap.split_meal_correction.nothing_left':
    'No queda nada por corregir: el censo no nombra ningún consumo partido cuyos pagos hayan acreditado su IVA dos veces{hasPosted, select, yes { (la corrección vigente: {entries})} other {}}{named, plural, =0 {} one {; # consumo se nombra con la razón por la que aquí no se corrige} other {; # consumos se nombran con la razón por la que aquí no se corrigen}}. No se escribió nada.',
  'ap.split_meal_correction.over_corrected':
    'Las correcciones vigentes ({entries}) devolvieron {corrected} a la 1135 y el censo encuentra {excess} acreditado dos veces: se deshizo un pago después de ellas. Revérsalas (entry reverse) y vuelve a correr esto. No se escribió nada.',
  'ap.split_meal_correction.month_unreadable':
    'El mes "{value}" no es un mes: dalo como AAAA-MM (--month). No se escribió nada.',
  'ap.split_meal_correction.month_before_excess':
    'La corrección no puede fecharse en {month}: los pagos que corrige acreditaron IVA dos veces hasta {last}. Nombra {last} o un mes posterior. No se escribió nada.',
  'ap.split_meal_correction.period_not_open':
    'La corrección quedaría fechada el {date}, y ese día no está en un periodo abierto (periodo {period}, estado {status}). No se escribió nada: esto nunca escribe en un periodo cerrado ni reabre ninguno. Nombra otro mes, o abre antes el periodo.',
  'ap.split_meal_correction.reason_required':
    'Una corrección necesita su razón: di por qué se pide (--reason). No se escribió nada.',
  'ap.split_meal_correction.entity_unknown':
    'La entidad no existe en este inquilino. No se escribió nada.',
  // ---- end of MNE-001-1054 ----
  // ---- MNE-001-894 · a received CFDI in a currency other than the entity's: held, or converted; see en.ts ----
  'error.CFDI_REQUIERE_DECISION.received_foreign_currency':
    'Este CFDI recibido viene en {currency} {stated, select, no {y no declara tipo de cambio (TipoCambio),} other {con tipo de cambio {rate}}} y los libros se llevan en {functional}. Contabilizar sus cifras tal cual registraría importes en {currency} como si fueran {functional}, así que no se contabilizó ni se escribió nada: espera en la bandeja. El despacho elige a qué tipo de cambio se registra un CFDI así con `mnemosine pending define received_cfdi_exchange_rate document_rate` (el TipoCambio del propio CFDI) o `published_rate` (el tipo de fuente_tipo_cambio para la fecha del CFDI); mientras la respuesta sea `hold`, la de omisión, ninguno se contabiliza.',
  'error.CFDI_REQUIERE_DECISION.received_rate_not_stated':
    'El despacho registra un CFDI recibido en otra moneda al tipo de cambio del propio CFDI (received_cfdi_exchange_rate = document_rate), y éste, en {currency}, {stated, select, no {no declara tipo de cambio (TipoCambio)} other {declara un tipo de cambio de {rate}}}: no hay tipo con el cual convertirlo a {functional}. No se contabilizó ni se escribió nada. Pide al proveedor un CFDI que declare su tipo de cambio, o rechaza éste con `mnemosine bill inbox run <id> --action reject --reason <texto>`.',
  'error.CFDI_REQUIERE_DECISION.received_foreign_paid_draft':
    'La póliza aprobada paga el CFDI {uuid} desde el banco, y el CFDI viene en {currency}: un pago mueve el banco al tipo de cambio de su propio día, que el CFDI no declara. No se contabilizó nada. Corrige el borrador para que abone al proveedor, y registra el pago con `mnemosine payment create`, que lo convierte al tipo de cambio del pago.',
  // ---- end of MNE-001-894 ----
  // ---- MNE-001-999 · a received invoice that substitutes a live bill (TipoRelacion 04) or applies an advance (07) is held; see en.ts ----
  'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill':
    'El CFDI recibido {uuid} sustituye (TipoRelacion 04) al CFDI {substituted}, que es el gasto {bill}, todavía vigente en los libros: contabilizarlo registraría dos veces la misma compra. No se contabilizó ni se escribió nada: espera en la bandeja. Anula el gasto que sustituye con `mnemosine bill void {bill} --reason <texto>` y corre este CFDI de nuevo; si el gasto debe quedarse, rechaza este CFDI con `mnemosine bill inbox run <id> --action reject --reason <texto>`.',
  'error.CFDI_REQUIERE_DECISION.received_applies_advance':
    'El CFDI recibido {uuid} aplica un anticipo (TipoRelacion 07) del CFDI {advances}: contabilizarlo entero registraría otra vez lo que el anticipo ya pagó, y dejaría el anticipo sin aplicar. No se contabilizó ni se escribió nada: espera en la bandeja. La aplicación de un anticipo a proveedor todavía no se construye (tarea pendiente): mientras tanto, este CFDI espera aquí.',
  // ---- end of MNE-001-999 ----
  // ---- MNE-001-1027 · a received invoice that a later one substitutes (TipoRelacion 04) is held while unposted; see en.ts ----
  'error.CFDI_REQUIERE_DECISION.received_substituted_by':
    'El CFDI recibido {uuid} fue sustituido (TipoRelacion 04) por el CFDI {substitute}, del mismo proveedor: la compra es la del CFDI que lo sustituye, y contabilizar también éste la registraría dos veces. No se contabilizó ni se escribió nada: espera en la bandeja. Un CFDI sustituido queda cancelado ante el SAT; recházalo con `mnemosine bill inbox run {id} --action reject --reason <texto>`. Si el que no debe quedarse es el que lo sustituye, recházalo a él y corre este CFDI de nuevo.',
  // ---- end of MNE-001-1027 ----
  // ---- MNE-001-1032 · a substituted CFDI is held along a chain A ← B ← C (TipoRelacion 04) and on the issued side; see en.ts ----
  'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill_through':
    'El CFDI recibido {uuid} sustituye (TipoRelacion 04), a través del CFDI {through}, al CFDI {substituted}, que es el gasto {bill}, todavía vigente en los libros: cada uno sustituye al anterior, así que contabilizar este CFDI registraría dos veces la misma compra. No se contabilizó ni se escribió nada: espera en la bandeja. Anula ese gasto con `mnemosine bill void {bill} --reason <texto>` y corre este CFDI de nuevo; si el gasto debe quedarse, rechaza este CFDI con `mnemosine bill inbox run <id> --action reject --reason <texto>`.',
  'error.CFDI_REQUIERE_DECISION.received_substituted_through':
    'El CFDI recibido {uuid} fue sustituido (TipoRelacion 04) por el CFDI {through}, que una persona rechazó, y ése por el CFDI {substitute}, del mismo proveedor: la compra es la del último, y contabilizar también éste la registraría dos veces. No se contabilizó ni se escribió nada: espera en la bandeja. Recházalo con `mnemosine bill inbox run {id} --action reject --reason <texto>`; si el CFDI {substitute} tampoco debe quedarse, recházalo y corre este CFDI de nuevo.',
  'error.ISSUED_CFDI_SUBSTITUTES_INVOICE.through':
    'El CFDI {uuid} sustituye (TipoRelacion 04), a través del CFDI {through}, al CFDI {substituted}, que sigue siendo la factura de cliente {invoice} ({status}): anula primero esa factura. No se posteó nada.',
  'error.CFDI_REQUIERE_DECISION.issued_substituted_by':
    'El CFDI {uuid} fue sustituido (TipoRelacion 04) por el CFDI {substitute}{through, select, none {} other {, a través del CFDI {through}, que una persona rechazó}}, emitido también por esta entidad: la venta es la del CFDI que lo sustituye, y contabilizar éste la registraría dos veces. No se contabilizó nada. Un CFDI sustituido queda cancelado ante el SAT; recházalo con `mnemosine bill inbox run {id} --action reject --reason <texto>`. Si el que no debe quedarse es el que lo sustituye, recházalo a él y vuelve a contabilizar este CFDI.',
  // ---- end of MNE-001-1032 ----

  // ==== I8.9 · CLI leaves by key, family ledger (issue #271) ====
  // MNE-001-229: batch.
  'ledger.batch.title': 'LOTE {id}',
  'ledger.batch.receipt_title': 'lote {id}',
  'ledger.batch.row': 'fila {row}',
  'ledger.batch.idempotency_hit':
    '↩ Idempotency hit: la llave "{key}" ya consumó este acto — {what}. Nada se ejecutó otra vez; esto es el resultado grabado.',
  'ledger.batch.status.one_at_a_time':
    'Un estado a la vez: el flujo del lote es corto (staged → checked → posted) y un filtro múltiple no responde ninguna pregunta que dos corridas no respondan mejor.',
  'ledger.batch.status.unknown':
    '--status "{value}" no existe en el flujo del lote. Los estados reales (045): {statuses}. El vocabulario pending|running|completed|failed|cancelled no corresponde a esta tabla.',
  'ledger.batch.check.categories_unknown':
    '--check no reconoce: {unknown}. Las categorías cerradas son {categories}. La batería completa corre siempre; el filtro sólo acota el informe.',
  'ledger.batch.list.flag_unsupported':
    '{flag} no aplica a los lotes: un lote se filtra por cuándo se preparó, con --since (created_at >= fecha). No hay rango superior ni base de fecha que elegir.',
  'ledger.batch.list.offset_unsupported':
    '--offset no está implementado en esta familia: la consulta ordena por created_at y acota con --limit, sin cursor estable. Acota con --since o sube --limit.',
  'ledger.batch.list.capped':
    '{count, plural, one {Se listó # lote} other {Se listaron # lotes}}, que es el tope de --limit: puede haber más. Sube --limit o acota con --since.',
  'ledger.batch.show.file_label': 'archivo',
  'ledger.batch.show.rows_label': 'filas',
  'ledger.batch.show.prepared_label': 'preparado',
  'ledger.batch.show.unnamed': '(sin nombre)',
  'ledger.batch.show.rows':
    '{total} total · {invalid, plural, one {# inválida} other {# inválidas}} · {posted, plural, one {# póliza} other {# pólizas}} en el mayor',
  'ledger.batch.show.prepared': '{date} por {user}',
  'ledger.batch.show.rows_title': 'FILAS',
  'ledger.batch.show.empty': 'el lote está vacío',
  'ledger.batch.show.no_parse_errors': 'ninguna fila con error de parseo',
  'ledger.batch.show.errors_by_category': 'errores de parseo por categoría:',
  'ledger.batch.check.rows_checked': '· {count, plural, one {# fila verificada} other {# filas verificadas}}',
  'ledger.batch.check.strict': ' · estricto',
  'ledger.batch.check.narrowed': ' · informe acotado a {categories}',
  'ledger.batch.check.nothing_to_show': 'ningún hallazgo que enseñar',
  'ledger.batch.check.all_valid':
    "{count, plural, one {# fila válida} other {# filas válidas}}: el lote queda '{status}'.",
  'ledger.batch.check.some_invalid':
    "{invalid, plural, one {# inválida} other {# inválidas}} y {valid, plural, one {# válida} other {# válidas}}: el lote se queda '{status}'. Corrige el archivo y reimporta, o aplica lo válido con `batch post --partial`.",
  'ledger.batch.check.hidden_blocking':
    '{count, plural, one {# hallazgo bloqueante quedó} other {# hallazgos bloqueantes quedaron}} fuera del informe por --check; el código de salida los cuenta igual.',
  'ledger.batch.post.preview': '· {count, plural, one {# póliza} other {# pólizas}} · Debe {total}{already}',
  'ledger.batch.post.already': ' · {count, plural, one {# ya estaba} other {# ya estaban}}',
  'ledger.batch.post.left_staged':
    '{count, plural, one {# fila queda en staging:} other {# filas quedan en staging:}}',
  'ledger.batch.post.confirm':
    'Vas a CONTABILIZAR {count, plural, one {# póliza} other {# pólizas}} del lote {id} por {total} (Debe){left}. El mayor es inmutable: esto sólo se corrige por reversa. ¿Continuar?',
  'ledger.batch.post.confirm_left': ', dejando {count, plural, one {# fila} other {# filas}} en staging',
  'ledger.batch.post.recorded': '{count, plural, one {# póliza} other {# pólizas}} del lote {id}',
  'ledger.batch.post.receipt':
    "→ '{status}' · {posted, plural, one {# contabilizada} other {# contabilizadas}} · {already, plural, one {# ya estaba} other {# ya estaban}} · {staged} en staging · Debe {total}",
  'ledger.batch.post.dry_run':
    'Ensayo: se contabilizó de verdad y se deshizo; los folios mostrados no quedaron reservados.',
  'ledger.batch.reverse.preview': '· {count, plural, one {# espejo} other {# espejos}}{dated}',
  'ledger.batch.reverse.dated': ' con fecha {date}',
  'ledger.batch.reverse.confirm':
    'Vas a REVERSAR el lote {id}: {count, plural, one {# espejo posteado} other {# espejos posteados}}, uno por póliza, en una sola transacción. Cada póliza admite UNA reversa (041). ¿Continuar?',
  'ledger.batch.reverse.recorded': '{count, plural, one {# espejo} other {# espejos}} del lote {id}',
  'ledger.batch.reverse.receipt':
    "· {count, plural, one {# espejo} other {# espejos}} · el lote sigue '{status}': la verdad de la reversa vive en reversed_by_entry_id de cada póliza",
  'ledger.batch.reverse.dry_run': 'Ensayo: los espejos se crearon de verdad y se deshicieron; nada quedó escrito.',
  // MNE-001-229: account.
  'ledger.account.dry_run_note': ' (dry-run: nada se escribió)',
  'ledger.account.type_unknown': '--type "{value}" no existe. Usa uno de: {types}.',
  'ledger.account.normal_balance_unknown': '--normal-balance "{value}" no existe. Usa debit o credit.',
  'ledger.account.show.disappeared': 'La cuenta {code} desapareció mientras se leía.',
  'ledger.account.edit.nothing_to_change': 'Nada que cambiar. Pasa --name, --description, --subtype o --fs-category.',
  'ledger.account.edit.done': '{code} actualizada.',
  'ledger.account.archive.would_archive': '{code} se archivaría. Saldo de por vida: {balance}.',
  'ledger.account.archive.would_keep_history': ' Tiene historia posteada, que quedaría intacta.',
  'ledger.account.archive.done': '{code} archivada. Motivo: {reason}',
  'ledger.account.archive.forced': ' (con saldo vivo {balance}, forzado)',
  'ledger.account.archive.history_intact': ' La historia posteada queda intacta.',
  'ledger.account.set.would_set': '{code} fijaría: {flags}',
  'ledger.account.set.pair_unreadable': 'Par ilegible "{pair}": se espera clave=valor.',
  'ledger.account.set.key_unknown': 'Clave desconocida "{key}". Válidas: {keys}.',
  'ledger.account.set.value_unreadable': 'Valor ilegible "{value}" para {key}: usa true o false.',
  'ledger.account.balance.open_period_note':
    'Nota: beginning_balance solo se siembra en el cierre duro; en periodos abiertos lee la actividad, no el acumulado.',
  'ledger.account.role.set.would_point': 'El rol {role}{qualifier} apuntaría a {code} {name}',
  'ledger.account.role.seed.done':
    '{roles, plural, one {# rol mapeado} other {# roles mapeados}}, {accounts, plural, one {# cuenta base creada} other {# cuentas base creadas}}',
  'ledger.account.role.seed.unmapped': ' — sin mapear: {roles}',
  'ledger.account.role.sync.not_mexican': 'Esta entidad no lleva libros mexicanos: no tiene roles de retención.',
  'ledger.account.role.sync.nothing': 'Nada que cambiar.',
  'ledger.account.role.sync.done': 'aplicado y auditado; no se contabilizó ninguna póliza.',
  'ledger.account.map.year_invalid': '--year tiene que ser un ejercicio de cuatro dígitos; llegó "{value}".',
  'ledger.account.map.set.dry_run':
    '{code}: {scheme} {clear, select, yes {se limpiaría} other {sería {value}{name}}} (dry-run)',
  'ledger.account.map.import.no_pairs': 'El archivo {file} no trae pares código,valor legibles.',
  'ledger.account.map.import.done':
    '{applied}/{total} mapeos {mode, select, dry_run {aplicables} other {aplicados}} ({scheme})',
  'ledger.account.map.import.repeated': ' [repetido: resultado de la primera corrida]',
  'ledger.account.map.import.no_account': '  · {code}: no existe en el catálogo',
  'ledger.account.map.import.empty_value': '  · {code}: valor vacío, omitido',
  'ledger.account.map.check.available': 'Verificaciones disponibles: {checks}',
  'ledger.account.map.check.unknown': 'Verificación desconocida: {unknown}. Disponibles: {checks}.',
  'ledger.account.map.check.level_retired':
    '--level ya no aplica: la compuerta medía por nivel de cuenta y ése era el defecto (43 huecos sobre una entidad real, 42 de ellos cuentas sin un solo movimiento, y la cuenta movida sin agrupador fuera de la lista por estar en nivel 3). Hoy la población la fija la política agrupador_alcance_de_la_compuerta; se cambia con {hint}.',
  'ledger.account.map.check.scope':
    'alcance "{scope}", {chosen, select, panel {elegido en el panel} other {por omisión}}',
  'ledger.account.map.check.empty': '0 cuentas en el {scope}: no se comprobó nada',
  'ledger.account.map.check.complete':
    '✔ cobertura completa: {count, plural, one {# cuenta} other {# cuentas}} con {scheme} ({scope})',
  'ledger.account.map.check.gaps':
    '{gaps} de {count, plural, one {# cuenta} other {# cuentas}} sin {scheme} ({scope}): el XML de catálogo saldría incompleto',
  'ledger.account.restore.done': '{code} vuelve a estar activa.',
  // MNE-001-230: fx.
  'ledger.fx.list.status_unsupported':
    '--status no aplica aquí: un tipo de cambio publicado no tiene estado de ciclo de vida. Filtra con --pair, --source, --rate-type, --since o --until.',
  'ledger.fx.list.policy':
    'La política fuente_tipo_cambio de este despacho es "{value}"{source, select, none {, que este lector no mapea a ninguna fuente.} other { → source \'{source}\' (columna policy: ✓).}}',
  'ledger.fx.list.no_entity': 'Sin entidad activa resoluble: no se pudo señalar la fuente que la política del despacho usa.',
  'ledger.fx.show.not_found':
    'No hay tipo {from}/{to} ({type}) resoluble para {date}: ni directo, ni inverso, ni cruzado por USD. Captúralo con fx rate set.',
  'ledger.fx.show.derived': ', derivado del inverso o cruzado',
  'ledger.fx.show.inverse': 'inverso {pair} = {rate}',
  'ledger.fx.show.inverse_derived': ' (derivado)',
  'ledger.fx.show.carried':
    '⚠ arrastrado de {date}: no hay tipo del día pedido. Si necesitas el del día, captúralo con fx rate set.',
  'ledger.fx.set.source_required':
    '--source es obligatoria: di quién publicó el tipo ({sources}). DOF y FIX del mismo día son números distintos y conviven desde la migración 057.',
  'ledger.fx.set.would_set': 'Fijaría {pair} {date} = {rate}',
  'ledger.fx.set.until': ', hasta {date}',
  'ledger.fx.set.done': 'fijado como {rate}',
  'ledger.fx.publisher.dof':
    'Diario Oficial de la Federación (el fiscal del art. 20 CFF; para una operación rige el publicado el día hábil anterior)',
  'ledger.fx.publisher.banxico_fix': 'Banxico FIX vía SIE (requiere token del API SIE)',
  'ledger.fx.publisher.fed': 'Reserva Federal, H.10',
  'ledger.fx.publisher.ecb': 'Banco Central Europeo, tipos de referencia',
  'ledger.fx.download.retry_calls_again': 'un reintento vuelve a llamar al proveedor de tipos de cambio',
  'ledger.fx.download.source_required': '--source es obligatoria: {sources}.',
  'ledger.fx.download.source_unknown': '--source "{value}" desconocida. Usa una de: {sources}.',
  'ledger.fx.download.range_twice': '--as-of y --since/--until son dos maneras de decir el rango; usa una.',
  'ledger.fx.download.no_connector':
    'No existe todavía el conector de descarga: este proyecto no habla HTTP con terceros sin una credencial gobernada, y {why, select, sie {el SIE de Banxico exige un token que ningún almacén de credenciales del sistema gobierna aún} other {no hay cliente declarado para esa fuente}}. Fabricar el tipo sería el mismo pecado que el cerrojo antisimulación de los PAC impide. Hoy los caminos honestos son: fx rate set <par> <fecha> <tasa> --source {source} con el valor publicado, o fx rate import (fase 2) desde un archivo.',
  'ledger.fx.download.would_download': 'Descargaría de {publisher}',
  'ledger.fx.download.dates': 'fechas: {range}',
  'ledger.fx.download.today': '(hoy)',
  'ledger.fx.download.target':
    "destino: exchange_rates con source='{source}' (la 057 deja convivir DOF y FIX del mismo día)",
  'ledger.fx.download.will_fail': '⚠ ejecutar fallará: {reason}',
  // MNE-001-230: ledger.
  'ledger.ledger.check.passes': '✔ el mayor pasa {checks}',
  'ledger.ledger.check.blocking_checks': 'las verificaciones bloqueantes',
  'ledger.ledger.check.findings':
    '{blocking, plural, one {# hallazgo bloqueante} other {# hallazgos bloqueantes}}, {warning, plural, one {# advertencia} other {# advertencias}}',
  'ledger.ledger.stale_draft.days_unreadable': '--days ilegible: "{value}".',
  'ledger.ledger.stale_draft.found':
    '{count, plural, one {# borrador} other {# borradores}} con más de {days, plural, one {# día} other {# días}}. Se aplican con entry post, o se retiran.',
  'ledger.ledger.auxiliary.heading': '{code} {name} · {period} ({status}) · inicial {beginning}{unreliable}',
  'ledger.ledger.auxiliary.no_carry': "sin arrastre: {period} está '{status}'",
  'ledger.ledger.auxiliary.no_previous': 'sin periodo anterior: no hay acumulado que arrastrar',
  'ledger.ledger.auxiliary.totals': 'cargos {debits} · abonos {credits} · final {ending}',
  'ledger.ledger.auxiliary.drift': ' (calculado {computed}: hay deriva — corre ledger check)',
  'ledger.ledger.balance.dim_unavailable':
    '--dim aún no está disponible: las dimensiones no tienen maestro todavía (familia dimension).',
  // MNE-001-230: entry, its Spanish strings.
  'ledger.entry.preview.heading': '{number} ({status}) · {period} · delta por cuenta si se aplicara:',
  'ledger.entry.preview.no_period': 'sin periodo',
  'ledger.entry.edit.done': '{number} editada (sigue en borrador; se aplica con entry post).',
  'ledger.entry.export.done':
    '{count, plural, one {# línea exportada} other {# líneas exportadas}}. XLSX aún no: usa --format csv y ábrelo en la hoja de cálculo.',
  'ledger.entry.import.dry_run':
    '{valid, plural, one {# póliza legible} other {# pólizas legibles}}, {invalid} con error (dry-run: nada se preparó)',
  'ledger.entry.import.done':
    'lote {id}: {valid, plural, one {# póliza preparada} other {# pólizas preparadas}}, {invalid} con error',
  'ledger.entry.import.repeated': ' [repetido: lote de la primera corrida]',
  'ledger.entry.import.not_in_ledger':
    'El lote NO tocó el mayor: se valida y aplica con la familia batch (check/post); mientras, es inspeccionable por batch_id.',
  // MNE-001-626: entry, its English without a key.
  'ledger.entry.line.no_account': 'La línea "{spec}" no tiene account=<código>.',
  'ledger.entry.line.one_side':
    'La línea "{spec}" necesita exactamente uno de debit=<importe> o credit=<importe> (cargo=/abono=).',
  'ledger.entry.idempotency_hit':
    '↩ Idempotency hit: la llave "{key}" ya consumó este acto — {what}\n  Nada se ejecutó otra vez; esto es el resultado grabado.',
  'ledger.entry.list.as_of_unsupported': '`entry list` filtra un RANGO de fechas: usa --since y --until, no --as-of.',
  'ledger.entry.list.date_basis_unavailable':
    '--date-basis {value} no está disponible: journal_entries guarda una sola fecha (entry_date, la fecha contable). Sólo se admite --date-basis posting.',
  'ledger.entry.show.reference': 'referencia: {reference}',
  'ledger.entry.show.reverses': 'reversa a: {number}',
  'ledger.entry.show.reversed_by': 'reversada por: {number} (esta póliza está anulada)',
  'ledger.entry.show.totals': 'totales: {debits} cargos / {credits} abonos',
  'ledger.entry.lines_or_file': 'Pasa banderas --line o un documento --file, no ambos.',
  'ledger.entry.create.nothing_to_record':
    'Nada que registrar. Da las líneas con --line "account=<código>;debit=<importe>" (repítela), o un documento JSON con --file.',
  'ledger.entry.create.drafted': '{number} creada como borrador',
  'ledger.entry.create.drafted_detail':
    '({count, plural, one {# línea} other {# líneas}}, {debits} / {credits})',
  'ledger.entry.create.not_posted': 'Nada se movió en el mayor. Contabilízala con: mnemosine entry post {number}',
  'ledger.entry.verdict.would_draft': 'Crearía el borrador',
  'ledger.entry.verdict.checked': 'Verificada',
  'ledger.entry.verdict.would_post': 'Contabilizaría',
  'ledger.entry.verdict.cannot_post': 'No se puede contabilizar',
  'ledger.entry.verdict.new_entry': '(póliza nueva)',
  'ledger.entry.verdict.context': '{date} · {period} ({status}) · {count, plural, one {# línea} other {# líneas}}',
  'ledger.entry.verdict.all_rules_pass': 'Pasan las siete reglas.',
  'ledger.entry.verdict.no_blocking': 'Sin errores bloqueantes.',
  'ledger.entry.check.nothing_to_check': 'Nada que verificar: pasa --entry <número> o --file <ruta>.',
  'ledger.entry.check.one_at_a_time': 'Verifica una cosa a la vez: --entry o --file, no ambos.',
  'ledger.entry.post.already_posted':
    '{number} ya está contabilizada ({date}). Corrígela con `entry reverse`, que deja rastro de auditoría.',
  'ledger.entry.post.void': '{number} está anulada y nunca podrá contabilizarse.',
  'ledger.entry.post.invalid': '{number} no pasa la validación, así que no se contabilizó.',
  'ledger.entry.post.question': '¿Contabilizar {number} ({total}) en el mayor? Esto no se puede deshacer.',
  'ledger.entry.post.recorded': '{number} contabilizada {amounts}',
  'ledger.entry.reverse.not_posted':
    "{number} está '{status}' y nunca tocó el mayor, así que no hay nada que reflejar. Usa `entry void` sobre un borrador.",
  'ledger.entry.reverse.already_reversed': '{number} ya tiene una reversa. Un segundo espejo duplicaría la corrección.',
  'ledger.entry.reverse.would_mirror': 'Crearía el espejo de {number}',
  'ledger.entry.reverse.would_mirror_detail': 'con fecha {date}, contabilizado de inmediato',
  'ledger.entry.reverse.stays_posted': '{number} sigue contabilizada y sin cambios; las dos quedan ligadas.',
  'ledger.entry.reverse.question': '¿Reversar {number} ({total})? El espejo se contabiliza de inmediato.',
  'ledger.entry.reverse.recorded': '{number} contabilizada como reversa de {original}',
  'ledger.entry.reverse.linked': '{number} queda sin cambios y ahora ligada a su espejo.',
  'ledger.entry.void.already_void': '{number} ya está anulada.',
  'ledger.entry.void.already_reversed': '{number} ya quedó anulada por su reversa. Una segunda duplicaría la corrección.',
  'ledger.entry.void.effect_posted':
    '{number} está contabilizada, así que NO cambiará de estado: se crea y se contabiliza una póliza espejo ligada, que es como se anula una póliza contabilizada sin que la balanza de comprobación discrepe de los saldos.',
  'ledger.entry.void.effect_draft':
    "{number} está '{status}' y nunca llegó al mayor, así que se marca anulada. Su número se conserva y nunca se reutiliza.",
  'ledger.entry.void.would_void': 'Anularía {number}',
  'ledger.entry.void.question': '¿Anular {number} ({total})?',
  'ledger.entry.void.recorded': '{number} anulada {state}',
  'ledger.entry.void.state': "(ahora '{status}')",
  // MNE-001-230: period and year.
  'ledger.period.active_entity': '→ {entity} (entidad activa; nombra otra con --entity)',
  'ledger.period.remedy.close_again': 'Vuelve a cerrarlo con: {close}',
  'ledger.period.remedy.seal': '  y luego séllalo, que rehace su arrastre: {close} --hard',
  'ledger.period.status_unknown': '--status "{value}" desconocido. Usa uno de: {statuses}.',
  'ledger.period.year_invalid': '--year "{value}" no es un año de cuatro dígitos.',
  'ledger.period.show.overdue': ' · vencido',
  'ledger.period.show.position': 'periodo {number} del ejercicio {year} · {type}',
  'ledger.period.show.soft_closed': 'cierre suave el {date}',
  'ledger.period.show.by': ' por {email}',
  'ledger.period.show.hard_closed': 'cierre duro el {date}',
  'ledger.period.show.entries': 'Pólizas',
  'ledger.period.show.entries_total': '({count} en total)',
  'ledger.period.show.none': 'ninguna',
  'ledger.period.show.checklist': 'Lista de verificación guardada al cerrar',
  'ledger.period.open.would_open': 'Abriría {period}',
  'ledger.period.open.done': '{period} está abierto',
  'ledger.period.reopen.locked':
    "{period} está 'locked': su información ya salió del sistema y no se reabre — ni con --force. La corrección va en el periodo abierto más próximo.",
  'ledger.period.reopen.not_closed': "{period} está '{status}': reabrir es sólo para periodos cerrados.",
  'ledger.period.reopen.hard_close':
    '{period} está en hard_close: sus asientos de cierre y el arrastre de saldos quedan en pie al reabrir (el mayor no se toca). Si de verdad quieres reabrirlo, repite con --force --reason "<por qué>".',
  'ledger.period.reopen.would_reopen': 'Reabriría {period}',
  'ledger.period.reopen.dry_run':
    '(dry-run: nada se escribió; la reapertura quedaría en el rastro de auditoría)',
  'ledger.period.reopen.question': '¿Reabrir {period} ({status} → open)?',
  'ledger.period.reopen.cancelled': 'Cancelado.',
  'ledger.period.reopen.idempotency_hit':
    '↩ Idempotency hit: la llave "{key}" ya reabrió {period} (estaba {previous}). Nada se ejecutó otra vez.',
  'ledger.period.reopen.done': '{period} está abierto otra vez',
  'ledger.period.reopen.done_detail': '(estaba {previous}, por {email}; motivo registrado)',
  'ledger.period.reopen.stale':
    'Los estados financieros o declaraciones derivados de este periodo quedaron desactualizados: regéneralos después de volver a cerrarlo.',
  'ledger.period.year.status_unknown': "--status \"{value}\" desconocido. Un ejercicio está 'open' o 'closed'.",
  'ledger.period.year.one_status': "Un ejercicio está 'open' o 'closed': pasa un --status, o ninguno.",
  'ledger.period.year.not_a_year': '"{value}" no es un año de cuatro dígitos.',
  'ledger.period.year.title': 'Ejercicio {year}',
  'ledger.period.year.calendar': ' · año calendario',
  'ledger.period.year.exists':
    'El ejercicio {year} ya existe para {entity} con {count, plural, one {# periodo} other {# periodos}}. No se crearía nada.',
  'ledger.period.year.would_create': 'Crearía el ejercicio {year}',
  'ledger.period.year.would_create_detail':
    'con 12 periodos mensuales desde el mes en que empieza el ejercicio de la entidad, y el periodo de ajuste de fin de ejercicio (13); los meses ya pasados y el corriente abiertos, el resto future',
  'ledger.period.year.created': 'Ejercicio {year} creado',
  'ledger.period.year.created_detail': 'con 12 periodos mensuales y el periodo de ajuste de fin de ejercicio (13)',
  'ledger.period.year.carried':
    '  Saldos iniciales arrastrados desde {period}: {count, plural, one {# cuenta} other {# cuentas}}',
  'ledger.period.year.would_carry':
    '  Arrastraría saldos iniciales desde {period}: {count, plural, one {# cuenta} other {# cuentas}}',
  'ledger.period.year.open_hint': '  Abre un mes futuro con: mnemosine period open <nombre>',
  /** `year carry-forward run` (MNE-001-645, #594). `period` arrives in bold in `corrected`. */
  'ledger.period.year.carry.corrected':
    'Saldos iniciales de {period} corregidos desde {source}: {count, plural, one {# cuenta} other {# cuentas}}',
  'ledger.period.year.carry.corrected_detail':
    '  No se creó ni se editó ninguna póliza; la corrección queda en el rastro de auditoría, por {email}.',
  'ledger.period.year.carry.would_correct':
    'Corregiría los saldos iniciales de {period} desde {source}: {count, plural, one {# cuenta} other {# cuentas}}',
  'ledger.period.year.carry.dry_run': '  Ensayo: el arrastre sí corrió y se deshizo; no se escribió nada.',
  'ledger.period.year.carry.unchanged':
    'Los saldos iniciales de {period} ya son los saldos finales de {source}: no hay nada que corregir y no se escribió nada.',
  // ==== end of I8.9 ====
  // ==== I8b · run-time strings by key, family init, part 1 (MNE-001-479, issue #150) ====
  'init.badge.ok': 'configurada',
  'init.badge.partial': 'incompleta',
  'init.badge.missing': 'pendiente',
  'init.secret.skipped': '(se omitió: no hay terminal interactiva)',
  'init.status.title': 'Estado de la configuración',
  'init.status.optional': '(opcional)',
  'init.wizard.unknown_section': 'Sección desconocida: "{section}". Opciones: {options}',
  'init.wizard.rescue_intro':
    'Vamos a dejarte listo. Enter acepta el valor entre paréntesis; Ctrl+C hace una pausa — tu avance no se pierde porque el estado vive en el sistema, no en un archivo.',
  'init.wizard.title': 'Configuración de Mnemosine',
  'init.wizard.interactive': 'Sólo pregunto lo que falta. Enter acepta el valor entre paréntesis.',
  'init.wizard.non_interactive': 'Modo no interactivo: uso los valores por omisión y las banderas.',
  'init.wizard.already_configured': 'Ya está configurada; sigo.',
  'init.wizard.configure_now': '¿La configuro ahora?',
  'init.wizard.skipped': 'Omitida. Aparecerá como pendiente en init --status.',
  'init.wizard.final_verification': 'Verificación final',
  'init.wizard.unresolved': 'Quedan puntos sin resolver. Vuelve a correr: {command}',
  'init.wizard.start_chat': '¿Empezamos a conversar ahora?',
  'init.wizard.seed_with_data': 'Salúdame y hazme un chequeo rápido de la salud de mis libros.',
  'init.wizard.seed_fresh': 'Salúdame y dime qué puedes hacer cuando cargue mi contabilidad.',
  'init.wizard.opening_chat':
    'Abriré el chat y enviaré tu primer mensaje: "{seed}". (El agente lee tus datos reales — puede tardar unos segundos.)',
  'init.wizard.open_chat_with': 'Abre el chat con: {command}',
  'init.wizard.ready': 'Listo. Prueba:',
  'init.wizard.try.chat': 'conversa con tu contabilidad',
  'init.wizard.try.review': 'aprueba o rechaza los borradores pendientes',
  'init.wizard.try.status': 'cómo van las cosas',
  'init.wizard.try.pending': 'lo que necesita tu atención',
  'init.wizard.try.doctor': 'la salud del sistema',
  'init.infra.title': 'Infraestructura (base de datos, migraciones, cifrado)',
  'init.infra.env_tightened': '{path} tenía el modo {mode}; se ajustó a 600 (guarda secretos)',
  'init.infra.no_env': 'No hay .env.',
  'init.infra.here': 'Aquí:',
  'init.infra.user_dir': 'Usuario:',
  'init.infra.create_here': '¿Lo creo aquí (Sí) o en el directorio del usuario (No)?',
  'init.infra.env_location': 'Ubicación del .env: {path}',
  'init.infra.chosen_without_asking': '(sin terminal: se eligió sin preguntar)',
  'init.infra.created_from_example': 'Se creó {path} a partir de .env.example',
  'init.infra.created_empty': 'Se creó un {path} vacío',
  'init.infra.key_generated':
    'Se generó una ENCRYPTION_KEY propia de 256 bits (la anterior era la llave de ejemplo)',
  'init.infra.database_url': 'DATABASE_URL (Enter para conservar la actual):',
  'init.infra.database_url_saved': 'Se guardó DATABASE_URL. Vuelve a lanzar el comando para reconectar.',
  'init.infra.start_postgres': 'Arranca PostgreSQL y vuelve a correr: docker compose up -d postgres',
  'init.infra.apply_migrations': '¿Aplico las migraciones ahora?',
  'init.infra.migrations_applied': 'Migraciones aplicadas',
  'init.infra.failed': 'Falló: {message}',
  'init.infra.run_manually': 'Córrelas a mano: {command}',
  'init.infra.fix': 'Arreglo: {fix}',
  'init.infra.rls.no_tenant': 'todavía no hay inquilino fijado (lo fija la sección de identidad)',
  'init.infra.rls.unscoped': 'app.current_tenant vale "{applied}" en vez de "{tenant}": las consultas correrían sin alcance',
  'init.infra.rls.unscoped_fix':
    'Revisa MNEMOSINE_TENANT en .env; el módulo de conexión debe aplicar el inquilino en cada consulta',
  'init.infra.rls.scoped':
    'inquilino {tenant} acotado · {count, plural, one {# entidad visible} other {# entidades visibles}}',
  'init.infra.rls.select_failed': 'falló el SELECT acotado: {message}',
  'init.infra.rls.select_failed_fix': '{command} (puede faltar la tabla legal_entities o sus políticas de RLS)',
  'init.policies.title': 'Políticas contables',
  'init.policies.no_entity': 'Todavía no hay una entidad resuelta; las políticas se configuran cuando la entidad exista.',
  'init.policies.all_defined': 'Todas las políticas ya están definidas.',
  'init.policies.intro_count':
    '{count, plural, one {Hay # decisión que no puedo tomar por mi cuenta.} other {Hay # decisiones que no puedo tomar por mi cuenta.}}',
  'init.policies.intro_firm': 'Dependen del criterio de tu despacho, no de una regla que yo pueda consultar.',
  'init.policies.intro_skip':
    'Puedes saltarte cualquiera: cada una tiene un valor por omisión que funciona. Lo que dejes abierto se ve en `{command}`.',
  'init.policies.non_interactive':
    'Modo no interactivo: dejo {count, plural, one {# política en su valor por omisión} other {# políticas en su valor por omisión}}.',
  'init.policies.none': '(ninguno)',
  'init.policies.stopping': 'Me detengo aquí. Las demás se quedan en su valor por omisión.',
  'init.policies.defined': 'Definidas: {answered} de {total}.',
  'init.policies.still_open': '{left, plural, one {# sigue abierta} other {# siguen abiertas}} — mira `{command}`.',
  'init.policies.nothing_open': 'No queda nada abierto.',
  'init.policies.why_i_ask': 'Por qué lo pregunto:',
  'init.policies.what_i_do': 'Qué hago:',
  'init.policies.in_your_data': 'En tus datos:',
  'init.policies.current_default': '← valor por omisión actual',
  'init.policies.enter_keeps': 'Enter = conservar el valor por omisión ({value})   ·   q = dejar de preguntar',
  'init.policies.left_open': 'Queda abierta: {text}',
  'init.policies.could_not_save': 'No se pudo guardar: {message}',
  'init.policies.check.not_seeded': 'Todavía no está sembrado; corre `{init}` o `{pending}`',
  'init.policies.check.summary': '{count, plural, one {# política} other {# políticas}}, {pending} todavía en su valor por omisión',
  'init.policies.check.high_impact': '{keys} siguen en su valor por omisión — cambian cómo se registran las facturas',
  'init.policies.check.could_not_read': 'No se pudo leer: {message}',
  // ==== end of I8b · init, part 1 ====
  // ==== I8b · run-time strings by key, family init, part 2 (MNE-001-798, issue #150) ====
  'init.identity.title': 'Identidad fiscal (inquilino, entidad legal, ejercicio fiscal)',
  'init.identity.check.no_open_periods': 'no hay periodos abiertos: no se puede contabilizar ninguna póliza',
  'init.identity.check.periods_available': '{count, plural, one {# periodo disponible} other {# periodos disponibles}}',
  'init.identity.existing': '{count, plural, one {Ya hay # entidad:} other {Ya hay # entidades:}}',
  'init.identity.add_another': '¿Agrego otra entidad?',
  'init.identity.name_prompt': 'Nombre de la entidad legal:',
  'init.identity.country_prompt': 'País [{choices}] ({default}):',
  'init.identity.no_name': 'Sin un nombre no puedo crear la entidad; la sección queda incompleta.',
  'init.identity.no_tax_id': 'Sin {label} no puedo crear la entidad; la sección queda incompleta.',
  'init.identity.created': 'Se creó la entidad "{name}" ({taxId}, {country}, {currency})',
  'init.identity.tenant_pinned': 'Inquilino fijado en {path} (aislamiento RLS activo)',
  'init.identity.chart_seeded':
    'Se sembró el catálogo de cuentas ({count, plural, one {# cuenta} other {# cuentas}})',
  'init.identity.chart_kept': 'El catálogo de cuentas ya existía — se conserva tal cual',
  'init.identity.control_accounts': 'Se añadieron cuentas de control ({count})',
  'init.identity.roles_mapped': 'Se asignaron los roles de cuenta ({count})',
  'init.identity.roles_unmapped':
    '{count, plural, one {# rol sin cuenta en este catálogo:} other {# roles sin cuenta en este catálogo:}}',
  'init.identity.expected_code': '{role} → código esperado {code}',
  'init.identity.map_with': 'Asígnalos con: {command}',
  'init.identity.year_created':
    'Se creó el ejercicio fiscal {year} con 12 periodos mensuales y el periodo de ajuste de cierre (13)',
  'init.identity.year_empty':
    'El ejercicio fiscal {year} existe pero no tiene periodos — no se puede contabilizar nada. Borra la fila vacía de fiscal_years y vuelve a correr, o crea otro ejercicio con `{command}`.',
  'init.identity.year_has':
    'El ejercicio fiscal {year} ya tiene {count, plural, one {# periodo} other {# periodos}}',
  'init.users.title': 'Usuarios y roles',
  'init.users.check.none': 'no hay ningún usuario activo: review/outbox/questions no pueden atribuir',
  'init.users.check.no_owner':
    '{count, plural, one {# usuario, pero ninguno con el rol owner} other {# usuarios, pero ninguno con el rol owner}}',
  'init.users.check.summary': '{count, plural, one {# activo} other {# activos}}, {owners} con el rol owner',
  'init.users.check.multiple': 'con varios usuarios, review/questions exigen {flag}',
  'init.users.current': 'Usuarios actuales:',
  'init.users.no_role': 'sin rol',
  'init.users.add_another': '¿Agrego otro usuario?',
  'init.users.email_prompt': 'Correo del usuario:',
  'init.users.invalid_email': 'Correo no válido; la sección queda incompleta.',
  'init.users.roles': 'Roles disponibles:',
  'init.users.role_prompt': 'Rol [1-{count}] (1):',
  'init.users.password_prompt': 'Contraseña (mínimo {min} caracteres):',
  'init.users.section_incomplete': 'La sección queda incompleta.',
  'init.users.without_terminal': 'Sin terminal: {command}',
  'init.users.created': 'Se creó el usuario {email} con el rol {role}',
  'init.users.tenant_missing': 'El inquilino {tenant} no existe; la sección queda incompleta (ver: {command}).',
  'init.users.no_tenant': 'Configura primero la sección de identidad (no hay inquilino).',
  'init.users.many_tenants': 'Esta instalación tiene más de un inquilino: nombra el despacho con {flag}.',
  'init.users.choosing_for_you': 'Elegir por ti podría darle a este acceso los libros de otro despacho:',
  'init.ai.title': 'Proveedor de IA',
  'init.ai.verifying': 'El proveedor "{profile}" ya está configurado; lo verifico en vivo…',
  'init.ai.verified': 'Verificado: responde a un chat mínimo (la configuración no se tocó)',
  'init.ai.repair':
    'Reparación: elige un proveedor que sí responda (la configuración actual se conserva hasta que uno se verifique).',
  'init.ai.available': 'Proveedores disponibles:',
  'init.ai.which_default': '¿Cuál uso por omisión? ({suggested}):',
  'init.ai.unknown': '"{profile}" no existe. Dejo la configuración como está.',
  'init.ai.get_credential': 'Consigue la credencial en: {url}',
  'init.ai.key_prompt': '{variable} (Enter para omitir):',
  'init.ai.key_saved': 'Se guardó {variable} en {path}',
  'init.ai.no_credential': 'Sin una credencial, {profile} todavía no se puede usar.',
  'init.ai.ollama_models': 'Modelos instalados en Ollama:',
  'init.ai.model_prompt': 'Modelo (1):',
  'init.ai.try_another': '¿Pruebo otro proveedor?',
  'init.ai.nothing_persisted': 'No se guardó nada: se conserva la configuración anterior (si la había).',
  'init.ai.responds': 'Responde a un chat mínimo',
  'init.ai.default_saved': 'Proveedor por omisión: {profile}',
  'init.ai.env_wins': 'MNEMOSINE_PROVIDER={value} manda sobre el default_provider que se acaba de guardar.',
  'init.ai.env_wins_empty': 'Vacíala (en tu .env o en tu shell) para usar {profile} por omisión.',
  'init.ai.too_many': 'Demasiados intentos fallidos; no se guardó nada.',
  'init.ai.env_location': 'Ubicación del .env: {path} (el tuyo; nunca el ./.env de la carpeta)',
  'init.ai.removed_empty': 'Se quitó el {variable}= vacío de {path}, que ocultaría tu llave',
  'init.ai.local_wins': '{variable} en {path} manda en {cwd}: esa llave sirve a todos los que corren mnemosine aquí.',
  'init.ai.tools_ok': 'Admite llamadas a herramientas (las herramientas contables funcionan)',
  'init.ai.tools_missing': 'NO admite llamadas a herramientas: sirve para conversar, no para operar',
  'init.ai.tools_missing_fix': 'Marca tools:false en su perfil, o elige otro proveedor.',
  'init.ai.no_response': 'Sin respuesta: {detail}',
  'init.ai.cause.auth': 'Causa: se rechazó la credencial (no válida, vencida o sin permisos).',
  'init.ai.fresh_key': 'Consigue una nueva en: {url}',
  'init.ai.cause.connection': 'Causa: no se pudo llegar al servicio. Revisa base_url, tu red,',
  'init.ai.cause.connection_more': 'y que el servicio esté corriendo (en los locales: ollama serve, hermes gateway…).',
  'init.ai.cause.other': 'Causa: el proveedor respondió con un error inesperado (ver el detalle arriba).',
  'init.ai.project_readers': 'todos los que corren mnemosine en {cwd} leen {path}.',
  'init.ai.save_there': '¿Guardo tu elección ahí (No: en {path})?',
  'init.ai.still_decides': '{path} sigue mandando en {cwd}; tu archivo aplica en otros lados.',
  'init.ai.not_copied':
    '"{profile}" sólo está definido en {source}; no se copia a {target}, así que no se guardó nada.',
  'init.ai.saved_to': 'Se guardó en {path}',
  'init.ai.window': '{profile} declara una ventana de contexto de {tokens} tokens para {declared}, no para {model}.',
  'init.ai.window_fix': 'Si la tuya es distinta, fija compaction.threshold_tokens en el archivo de configuración.',
  // ==== end of I8b · init, part 2 ====
  // ==== I8b · run-time strings by key, family init, part 3 (MNE-001-799, issue #150) ====
  'init.import.title': 'Trae tu contabilidad',
  'init.import.no_entity': 'Todavía no hay una entidad resuelta; la importación va después de que exista la entidad.',
  'init.import.why': 'Por qué pregunto: mnemosine sirve más cuando ve tu contabilidad real.',
  'init.import.what': 'Qué hago: todo llega como borradores por revisar — nada se contabiliza sin ti.',
  'init.import.how': '¿Cómo quieres empezar?',
  'init.import.door.api': 'Importar de otro sistema contable por API (hoy, {product})',
  'init.import.door.xml': 'Ingerir archivos XML de CFDI desde una carpeta',
  'init.import.door.fresh': 'Empezar desde cero — puedes importar cuando quieras',
  'init.import.non_interactive':
    'Modo no interactivo: se empieza desde cero. Puedes importar cuando quieras: {command}',
  'init.import.choice_prompt': 'Opción [{choices}] ({default}):',
  'init.import.fresh': 'Se empieza desde cero. Puedes importar cuando quieras: {command}',
  'init.import.system_prompt': 'Sistema externo ({default}):',
  'init.import.cutoff_prompt': 'Fecha de corte, saldos al AAAA-MM-DD:',
  'init.import.cutoff_invalid': 'El corte debe ser AAAA-MM-DD. No se importó nada — vuelve a correr cuando estés listo:',
  'init.import.reading': 'Leyendo la balanza de comprobación remota…',
  'init.import.plan_failed': 'No pude planear la importación: {message}',
  'init.import.plan_failed_more': 'No se creó nada. Control completo de la importación: {command}',
  'init.import.plan_accounts': 'Cuentas remotas: {remote} · ya existen: {existing} · por crear: {create}',
  'init.import.plan_opening':
    'Saldo inicial: {count, plural, one {# línea} other {# líneas}} · cargos {debits} · abonos {credits}',
  'init.import.nothing': 'Nada que importar: la balanza de comprobación remota no tiene saldos.',
  'init.import.unbalanced': 'La balanza de comprobación remota no cuadra (diferencia {imbalance}).',
  'init.import.balancing_prompt': 'Código de la cuenta de cuadre ({default}):',
  'init.import.confirm':
    '{count, plural, one {¿Creo # cuenta y el saldo inicial como borrador?} other {¿Creo # cuentas y el saldo inicial como borrador?}}',
  'init.import.cancelled': 'Cancelado. No se creó nada. Puedes importar cuando quieras: {command}',
  'init.import.accounts_created': '{count, plural, one {Se creó # cuenta.} other {Se crearon # cuentas.}}',
  'init.import.opening_draft': 'Saldo inicial en el borrador {draftId} (ref {reference}).',
  'init.import.review': 'Revisa los borradores: {command}',
  'init.import.failed': 'Falló la importación: {message}',
  'init.import.retry_full': 'Reintenta con control completo: {command}',
  'init.import.key.resume': 'La sección queda incompleta. Vuelve a correr para registrarla: {command}',
  'init.import.key.none': '{entity} todavía no tiene una clave de {provider} que sirva.',
  'init.import.key.same_rfc': 'Cada entidad lee y escribe sólo con la clave de su propia empresa (el mismo RFC).',
  'init.import.key.where': 'En {provider}: abre la empresa con RFC {rfc} → {menu}.',
  'init.import.key.prompt': 'Clave de API de {provider} para el RFC {rfc} (Enter para omitir):',
  'init.import.key.attest': '¿Esta clave abre la empresa de {provider} con RFC {rfc}, y ninguna otra?',
  'init.import.key.not_attested': 'No se registró: una clave de otra empresa escribiría en sus libros.',
  'init.import.key.failed': 'No pude registrar la clave: {message}',
  'init.import.key.registered': 'Clave de {provider} registrada para el RFC {rfc} (guardada en la bóveda).',
  'init.import.xml.prompt': 'Carpeta con archivos XML de CFDI:',
  'init.import.xml.no_folder': 'No diste una carpeta. Puedes ingerir cuando quieras: {command}',
  'init.import.xml.unreadable': 'No pude leer la carpeta: {message}',
  'init.import.xml.anytime': 'Puedes ingerir cuando quieras: {command}',
  'init.import.xml.none': 'No encontré archivos *.xml ahí. Puedes ingerir cuando quieras: {command}',
  'init.import.xml.capped':
    'Encontré {count} archivos; tomo los primeros {cap} en esta primera corrida para que la revisión siga siendo manejable. Ingiere el resto con: {command}',
  'init.import.xml.found': '{count, plural, one {Encontré # archivo.} other {Encontré # archivos.}}',
  'init.import.xml.done':
    'Listo: {rules} por reglas, {drafts, plural, one {# borrador} other {# borradores}}, {blocked, plural, one {# bloqueado} other {# bloqueados}}, {duplicates, plural, one {# duplicado} other {# duplicados}}, {errors} con errores.',
  'init.import.xml.failed': 'Falló la ingesta: {message}',
  'init.import.xml.retry': 'Reintenta cuando quieras: {command}',
  'init.import.check.data':
    '{entries, plural, one {# póliza} other {# pólizas}}, {xmls, plural, one {# CFDI ingerido} other {# CFDI ingeridos}}',
  'init.import.check.no_data': 'Todavía no hay datos contables',
  'init.import.check.no_data_fix': 'Importa con `{onboard}` o ingiere CFDI con `{ingest}`',
  'init.import.check.drafts':
    '{count, plural, one {# borrador de saldo inicial en espera de aprobación} other {# borradores de saldo inicial en espera de aprobación}}',
  'init.import.check.drafts_fix': 'Apruébalo o recházalo con `{command}`',
  'init.first_run.no_env': 'no hay archivo .env (nunca se configuró)',
  'init.first_run.no_database_url': '{variable} no está definida (agrégala a tu .env)',
  'init.first_run.database_unreachable': 'sin conexión con la base de datos: {message}',
  'init.first_run.timed_out': 'se agotó el tiempo de espera tras {ms} ms',
  'init.first_run.no_entities': 'no hay entidades legales registradas',
  'init.first_run.no_provider': 'el proveedor de IA no está configurado',
  'init.first_run.provider_missing': 'el proveedor {name} no existe',
  'init.first_run.check_failed': 'falló la revisión de la configuración: {message}',
  'provider.list.default': '← por omisión',
  'provider.list.tools': 'herramientas',
  'provider.list.no_tools': 'sin herramientas',
  'provider.list.config': 'Configuración: {source}',
  'provider.list.builtin':
    'Se usan los perfiles integrados. Personalízalos con mnemosine.config.json (o ~/.mnemosine/config.json) y elige el predeterminado con "default_provider", MNEMOSINE_PROVIDER o --provider.',
  'provider.tick.no_config': 'proveedor: la configuración no carga ({command} dice por qué)',
  'provider.tick.missing': 'el proveedor {name} no existe ({command} dice más)',
  'provider.tick.line': 'proveedor {name} · {credential} · la credencial del usuario que corre esta pasada',
  // ==== end of I8b · init, part 3 ====
  // ==== I8b · run-time strings by key, family root, part 1 (MNE-001-800, issue #150) ====
  'root.provider.anthropic_auth': 'Error de autenticación con la API de Anthropic.',
  'root.provider.rejected': 'El proveedor rechazó la credencial (401).',
  'root.provider.rejected_remedy': 'Revisa la variable de entorno que nombra api_key_env en el perfil (mnemosine providers).',
  'root.provider.unreachable': 'No se pudo conectar con el endpoint del proveedor.',
  'root.provider.unreachable_remedy': 'Si es un modelo local (ollama, hermes-agent), revisa que el servidor esté corriendo.',
  'root.provider.api_error': 'Error de la API del proveedor ({status}): {message}',
  'root.ask.heading': '❓ El agente pregunta:',
  'root.ask.hint': '(número de opción o texto libre; vacío = dejarla pendiente para `mnemosine questions`)',
  'root.ask.prompt': 'respuesta>',
  'root.ask.left_pending': 'Quedó pendiente: no se registró nada como precedente.',
  'root.broken.heading': 'Algo necesita atención antes de poder conversar:',
  'root.rescue.welcome': 'Bienvenido. Mnemosine es un contador con IA que mantiene tu contabilidad auditable: él propone, tú apruebas.',
  'root.tenant.flags_disagree': '--tenant dice {root} y -t dice {leaf}. Elige uno: son la misma bandera y dos inquilinos distintos.',
  'root.tenant.from_config': 'la clave `tenant` de mnemosine.config.json',
  'root.tenant.not_uuid': 'El inquilino debe ser un UUID; {source} trae "{tenant}".',
  'root.tenant.not_uuid_remedy': 'mnemosine entity list --tenant <uuid>   (el id que imprimió `mnemosine init`)',
  'root.tenant.flag_over_env': 'inquilino {tenant} (--tenant); se ignora MNEMOSINE_TENANT={ignored}',
  'root.tenant.in_use': 'inquilino {tenant} ({origin})',
  'root.tenant.no_context': 'sin contexto de inquilino: toda consulta acotada por RLS devolverá cero filas',
  'root.tunnel_established': 'Túnel SSH establecido',
  'root.tenant.missing': 'No hay ningún inquilino con id {tenant}. Nada sería visible bajo él, y un informe vacío no es lo mismo que una contabilidad vacía.',
  'root.tenant.missing_remedy': 'revisa el id que imprimió `mnemosine init`, o MNEMOSINE_TENANT en .env',
  'root.tenant.inherited_from': 'viene de {source}',
  'root.tenant.inactive': 'El inquilino {tenant} existe pero no está activo. Sus datos siguen donde están; reactívalo antes de operar sobre él.',
  'root.entities.renamed': '`mnemosine entities` ahora es `mnemosine entity list`; el nombre anterior sigue funcionando.',
  'root.entities.none_active': 'No hay entidades activas en este inquilino.',
  'root.entities.none_visible': 'No hay entidades visibles. Si la base aplica aislamiento por inquilino, indica uno con --tenant <uuid> o MNEMOSINE_TENANT.',
  'banner.tagline': 'Tu contabilidad, recordada.',
  'banner.hint': 'chat: sólo escribe · /help para los comandos · mnemosine status para una revisión',
  'banner.label.entity': 'entidad',
  'banner.label.provider': 'proveedor',
  'banner.label.language': 'idioma',
  'banner.label.pending': 'pendiente',
  'banner.pending.drafts': '{count, plural, one {# borrador} other {# borradores}}',
  'banner.pending.questions': '{count, plural, one {# duda} other {# dudas}}',
  'banner.pending.writes': '{count, plural, one {# escritura en cola} other {# escrituras en cola}}',
  'web.start.flag_against': '{flag} {value} frente a {origin}',
  'web.start.origin_mismatch': 'el navegador llega al gateway en {origin}, donde esta corrida no escucha ({problems}). Pasa --public-origin con la dirección que abre el navegador, define GATEWAY_PUBLIC_ORIGIN o quita la bandera.',
  'web.start.refuses': 'el gateway web se niega a arrancar:\n  - {problems}',
  'payment.trace.dry_run': 'Ensayo: no se escribió nada.',
  // ==== end of I8b · root, part 1 ====
  // ==== I8b · run-time strings by key, family root, part 2 (MNE-001-859, issue #150) ====
  'root.chat.transcript_off': '(transcripción desactivada: {reason})',
  'root.chat.not_configured': 'Sin configurar. Corre: mnemosine init',
  'root.chat.setup_anytime': 'Puedes configurar cuando quieras: mnemosine init',
  'root.chat.commands': 'Comandos: /exit  /new (reiniciar)  /provider [nombre] (cambiar de modelo)  /help',
  'root.chat.session_missing': 'La sesión {id} no existe en esta entidad.',
  'root.chat.no_previous': 'No hay una sesión anterior para esta entidad; se empieza una nueva.',
  'root.chat.resuming': 'Se reanuda la sesión {id}',
  'root.chat.last_active': '{title} · última actividad {when}',
  'root.chat.you': 'tú>',
  'root.chat.ai': 'IA>',
  'root.chat.reminder': '(sólo un recordatorio: el modelo empieza con un contexto en blanco)',
  'root.chat.interrupted': 'Interrumpido.',
  'root.chat.seed': 'Se envía tu primer mensaje: "{message}"',
  'root.chat.restarted': 'Conversación reiniciada.',
  'root.chat.current_provider': 'Actual: {label}. Disponibles: {profiles} (predeterminado: {default})',
  'root.chat.compacted':
    'Compactado: se {dropped, plural, one {resumió # mensaje antiguo} other {resumieron # mensajes antiguos}} (~{dropTokens} tokens); se conservaron ~{keepTokens} tokens intactos.',
  'root.chat.nothing_to_compact': 'No hay nada que compactar.',
  'root.chat.help': 'Pregunta sobre tu contabilidad en lenguaje natural. Ejemplos:\n' +
    '  ¿Cómo va la balanza de comprobación?\n' +
    '  ¿Qué clientes me deben y desde cuándo?\n' +
    '  registra la renta de agosto: 10,000 desde bancos\n' +
    '  /provider hermes   ← cambia de modelo a media sesión\n' +
    '  /pending [-v]      ← decisiones de política por definir\n' +
    '  /compact           ← resume los turnos antiguos para liberar contexto\n' +
    '  mnemosine usage · status · jobs   ← más herramientas fuera del chat',
  'root.chat.goodbye': 'Hasta luego.',
  'root.chat.resume_hint': 'Reanuda esta conversación:  mnemosine --continue',
  'root.sessions.none': 'No hay sesiones registradas para esta entidad.',
  'root.sessions.untitled': '(sin título)',
  'root.sessions.meta': '({when} · {provider} · {model} · {count, plural, one {# mensaje} other {# mensajes}})',
  'root.drafts.none': 'No hay borradores.',
  'root.drafts.none_with_status': 'No hay borradores con estado {status}.',
  'root.drafts.meta': '({lines, plural, one {# línea} other {# líneas}} · confianza {confidence} · {status} · {id})',
  'root.review.card.heading': 'Borrador {index}/{total}',
  'root.review.card.date': 'fecha:',
  'root.review.card.confidence': 'confianza de la IA:',
  'root.review.card.description': 'descripción:',
  'root.review.card.reference': 'referencia:',
  'root.review.card.reasoning': 'razonamiento:',
  'root.review.column.account': 'cuenta',
  'root.review.column.description': 'descripción',
  'root.review.column.debit': 'cargo',
  'root.review.column.credit': 'abono',
  'root.review.menu': '[a]probar y contabilizar  [e]ditar y aprobar  [r]echazar  ENTER siguiente  [q] salir',
  'root.review.menu_yes': '«{said}» es un sí, y ésta no es una pregunta de sí o no: en español se lee como «sí» y en inglés como «skip» (saltar), resultados opuestos. Teclea `a` para aprobar Y CONTABILIZAR, o pulsa ENTER para pasar al siguiente sin tocar este borrador.',
  'root.review.menu_unclear': 'No entendí «{said}»; las teclas están arriba.',
  'root.review.editor.no_amount': 'sin importe',
  'root.review.editor.which_line': '¿Qué línea corriges? (1-{count}, «d» descripción, ENTER termina)',
  'root.review.editor.new_description': 'Descripción nueva (ENTER conserva «{current}»)',
  'root.review.editor.gave_up': 'Sigo sin entender; se sale del editor con lo corregido hasta ahora.',
  'root.review.editor.unclear': 'No entendí «{said}»: un número de línea 1-{count}, «d» o ENTER.',
  'root.review.editor.account': 'Código de cuenta de la línea {n} (ENTER conserva «{current}»)',
  'root.review.editor.amount': 'Importe de {side} de la línea {n} (ENTER conserva {current})',
  'root.review.editor.not_positive': '«{said}» no es un importe positivo; la línea {n} conserva lo que tenía.',
  'root.review.seed.offer': 'Precedente que esto podría sembrar, para que la IA deje de repetirlo:',
  'root.review.seed.when': 'cuando: {rule}',
  'root.review.seed.then': 'entonces: {criterion}',
  'root.review.seed.ask': '¿Lo siembro como criterio firme, atribuido a ti?',
  'root.review.seed.declined': 'No se sembró: el rechazo se mantiene y no se enseñó nada.',
  'root.review.seed.done': 'Criterio sembrado por {email}; revísalo con: mnemosine memory',
  'root.review.seed.failed': 'El rechazo se mantiene; el criterio no se sembró.',
  // ==== end of I8b · root, part 2 ====
  // ==== I8b · run-time strings by key, family root, part 3 (MNE-001-801, issue #150) ====
  'root.review.none_pending': 'No hay borradores pendientes de revisión.',
  'root.review.dry_run':
    '(ensayo: {count, plural, one {# borrador pendiente} other {# borradores pendientes}}; no se aprobó ni se rechazó nada)',
  'root.review.idempotency_ignored':
    '--idempotency-key no aplica a la cola interactiva: cada aprobación queda atada al contenido exacto que se revisó (hash), y el estado del borrador niega una repetición.',
  'root.review.header': '{entity} · {count, plural, one {# pendiente} other {# pendientes}} · revisor: {email}',
  'root.review.unclear_next': 'No se hizo nada con este borrador; se pasa al siguiente.',
  'root.review.skipped': 'Se saltó: el borrador sigue pendiente.',
  'root.review.edit.unchanged': 'No cambió nada: se contabilizaría tal como lo propuso el modelo.',
  'root.review.edit.diff': 'Modelo → tú:',
  'root.review.edit.approve': '¿Apruebo y contabilizo ESTA versión?',
  'root.review.edit.not_approved': 'No se aprobó: la corrección se descarta y el borrador sigue pendiente.',
  'root.review.posted': 'Asiento {entry} creado y contabilizado.',
  'root.review.invalid': 'El borrador ya no pasa la validación (puede que el catálogo de cuentas haya cambiado):',
  'root.review.invalid_stays': 'Sigue pendiente; recházalo si ya no aplica.',
  'root.review.reject.reason': 'Motivo del rechazo:',
  'root.review.reject.done': 'Borrador rechazado.',
  'root.review.reject.failed': 'El borrador se queda como está; se sigue con el siguiente.',
  'root.review.done':
    'Listo: {approved, plural, one {# aprobado} other {# aprobados}} ({corrected, plural, one {# corregido} other {# corregidos}} antes), {rejected, plural, one {# rechazado} other {# rechazados}}, {seeded, plural, one {# criterio sembrado} other {# criterios sembrados}}.',
  'root.ingest.files': '{count, plural, one {# archivo} other {# archivos}}',
  'root.ingest.dry_run':
    '(ensayo: no se escribió nada ni se llamó a nada externo. Las reglas del despacho, la clasificación de la IA y el plan del asiento se deciden en la corrida real.)',
  'root.ingest.idempotency_ignored': '--idempotency-key no aplica al lote: cada CFDI se deduplica por su propio UUID/hash.',
  'root.ingest.warning': 'Aviso: {warning}',
  'root.ingest.deterministic_only': 'Sólo corre la capa determinista.',
  'root.ingest.no_provider': 'sin proveedor de modelo',
  'root.ingest.auto_post': 'auto-posteo ≥{minConfidence} hasta {maxAmount}',
  'root.ingest.no_auto_post': 'sin auto-posteo (todo a borrador)',
  'root.ingest.summary_label': 'Resumen:',
  'root.ingest.summary':
    '{autoPosted, plural, one {# auto-posteado} other {# auto-posteados}}, {rules} por reglas, {drafts, plural, one {# borrador} other {# borradores}}, {blocked, plural, one {# bloqueado} other {# bloqueados}}, {duplicates, plural, one {# duplicado} other {# duplicados}}, {errors} con errores',
  'root.ingest.review_hint': 'Revisa los borradores con: mnemosine review',
  'root.ingest.questions_hint': 'Contesta las preguntas con: mnemosine questions',
  // ==== end of I8b · root, part 3 ====
  // ==== I8b · run-time strings by key, family root, part 4 (MNE-001-1149, issue #150) ====
  'root.onboard.cutoff_format': '--cutoff debe ser YYYY-MM-DD',
  'root.onboard.header': '{entity} ← {provider} · corte {cutoff}',
  'root.onboard.reading': 'Leyendo la balanza de comprobación remota…',
  'root.onboard.low_confidence': 'tipo inferido con poca confianza',
  'root.onboard.more': '… y {count} más',
  'root.onboard.unbalanced': 'La balanza de comprobación remota no cuadra (diferencia {imbalance}): hace falta --balance-account (sugerida: 3200)',
  'root.onboard.dry_run': '(ensayo: no se creó nada)',
  'root.onboard.confirm_post':
    '{count, plural, one {¿Creo # cuenta y el saldo inicial Y LO CONTABILIZO?} other {¿Creo # cuentas y el saldo inicial Y LO CONTABILIZO?}}',
  'root.onboard.no_terminal':
    '{question} — no hay terminal donde preguntar. Vuelve a correr con --yes cuando estés seguro, o con --dry-run para ver primero el plan.',
  'root.onboard.cancelled': 'Cancelado.',
  'root.onboard.idempotency_hit':
    'Llave repetida: la llave «{key}» ya corrió esta importación — {count, plural, one {# cuenta} other {# cuentas}}, {entry}. No se volvió a ejecutar nada.',
  'root.onboard.posted': 'Saldo inicial contabilizado: {entry} (ref {reference})',
  'root.onboard.verifying': 'Verificando contra el sistema externo…',
  'root.onboard.verified': 'Verificación: {count, plural, one {# cuenta coincide} other {# cuentas coinciden}} con {provider}; sin diferencias.',
  'root.onboard.differences':
    'Verificación: {differences, plural, one {# diferencia} other {# diferencias}}, {remoteOnly} sólo en el remoto — revísalas con external_diff_trial_balance en el chat.',
  'root.onboard.draft': 'Saldo inicial en el borrador {draftId} — apruébalo con: mnemosine review',
  'root.outbox.card.title': 'Operación {index}/{total}',
  'root.outbox.card.target': 'destino:',
  'root.outbox.card.operation': 'operación:',
  'root.outbox.card.reasoning': 'razonamiento de la IA:',
  'root.outbox.card.payload': 'contenido:',
  'root.outbox.unknown_status': '--status desconocido: «{status}». Usa uno de: {statuses}.',
  'root.outbox.idempotency_ignored':
    '--idempotency-key no aplica aquí: cada operación se toma de forma atómica y queda atada al contenido exacto que se revisó (hash); su estado niega una repetición.',
  'root.outbox.stale':
    "AVISO: atascada en 'executing' — una corrida anterior murió a media ejecución; la escritura externa pudo o no haber llegado. Verifica en {provider} antes de resolverla.",
  'root.outbox.none_pending': 'No hay operaciones externas pendientes.',
  'root.outbox.not_pending': 'No están pendientes (o no existen) en la bandeja de esta entidad: {ids}. Mira la cola con: mnemosine outbox list',
  'root.outbox.dry_run_ids':
    '(ensayo: {count, plural, one {se ejecutaría # operación} other {se ejecutarían # operaciones}}; no se llamó a nada)',
  'root.outbox.live_required':
    'outbox run ejecuta contra el sistema externo REAL del cliente y no existe un endpoint de pruebas: el efecto real se pide a propósito. Vuelve a correr con --live (y --yes en guiones), o usa --dry-run para ver qué se ejecutaría.',
  'root.outbox.confirm': '¿Ejecuto en el sistema externo?',
  'root.outbox.no_terminal': '{question} — no hay terminal donde preguntar. Vuelve a correr con --yes cuando estés seguro.',
  'root.outbox.skipped': 'Se saltó.',
  'root.outbox.executed': 'Ejecutada. Respuesta: {response}',
  'root.outbox.credential_failed':
    'No se envió nada; la operación volvió a pendiente. Registra la llave de la entidad (mnemosine init --section import) y vuelve a correrla; se sigue.',
  'root.outbox.left_as_is.scripted': 'La operación se queda como está (revisa outbox list --status failed); se sigue.',
  'root.outbox.done.scripted':
    'Listo: {executed, plural, one {# ejecutada} other {# ejecutadas}}, {failed, plural, one {# fallida} other {# fallidas}}.',
  'root.outbox.dry_run_queue': '(ensayo: no se ejecutó ni se cambió nada)',
  'root.outbox.header': '{entity} · {count, plural, one {# pendiente} other {# pendientes}} · ejecuta: {email}',
  'root.outbox.warning': 'AVISO: ejecutar ESCRIBE en el sistema externo (Contalink, etc.).',
  'root.outbox.live_disabled':
    'Sin --live, [e] ejecutar está desactivado (no existe un endpoint de pruebas; el efecto real se pide a propósito). Aún puedes rechazar y saltar; vuelve a correr con --live para ejecutar.',
  'root.outbox.stale_menu': '[f] marcar fallida (la escritura pudo llegar)  [p] devolver a pendiente (la escritura NO llegó)  [s] saltar',
  'root.outbox.marked_failed': 'Marcada como fallida. Verifica en el sistema externo si la escritura llegó.',
  'root.outbox.returned': 'Volvió a la cola de pendientes (vuelve a correr outbox run para revisarla otra vez).',
  'root.outbox.left_as_is.stale': 'La operación se queda como está; la cola sigue.',
  'root.outbox.menu': '[e] ejecutar en el sistema externo  [r] rechazar  [s] saltar  [q] salir',
  'root.outbox.not_live': 'No se ejecutó: vuelve a correr con --live para llegar al sistema externo real.',
  'root.outbox.rejected': 'Rechazada.',
  'root.outbox.left_as_is.queue': 'La operación se queda como está (revisa list_external_ops/failed); la cola sigue.',
  'root.outbox.done.queue':
    'Listo: {executed, plural, one {# ejecutada} other {# ejecutadas}}, {rejected, plural, one {# rechazada} other {# rechazadas}}.',
  'root.outbox.done.queue_failed':
    'Listo: {executed, plural, one {# ejecutada} other {# ejecutadas}}, {rejected, plural, one {# rechazada} other {# rechazadas}}, {failed, plural, one {# fallida} other {# fallidas}}.',
  // ==== end of I8b · root, part 4 ====
  // ==== I8b · run-time strings by key, family ar, part 1 (MNE-001-802, issue #150) ====
  'ar.confirm.aborted': 'Cancelado — {reason}.',
  'ar.invoice.line.legacy_tax_key': 'En una línea de factura, tax= es la TASA en porcentaje; escribe tax-rate= para que no se lea como un importe. tax= deja de funcionar en {version}.',
  'ar.invoice.line.no_price': 'La línea "{spec}" no trae price=<importe>.',
  'ar.invoice.due_before_date': '--due-date {due} cae antes de la fecha de la factura {date}.',
  'ar.invoice.amount_due_on': '({amount} {currency}, vence {date})',
  'ar.invoice.dry_run': 'No se escribió nada.',
  'ar.invoice.file.unreadable': 'No se puede leer {path} como JSON: {message}',
  'ar.invoice.file.not_array': '{path} debe contener un arreglo JSON de objetos de línea.',
  'ar.invoice.file.line_not_object': '{path} contiene una línea que no es un objeto.',
  'ar.invoice.list.date_basis_value': '--date-basis value no está disponible en una factura: la fecha valor es del dinero que la liquida, no del documento. Usa --date-basis document o posting.',
  'ar.invoice.list.period_or_range': 'Usa --period o --since/--until, no los dos.',
  'ar.invoice.show.disappeared': 'La factura {ref} desapareció mientras se leía.',
  'ar.invoice.show.invoice_date': 'Fecha de factura',
  'ar.invoice.show.due_date': 'Vencimiento',
  'ar.invoice.show.tax': 'Impuestos',
  'ar.invoice.show.paid': 'Cobrado',
  'ar.invoice.show.due': 'Por cobrar',
  'ar.invoice.show.po': 'Orden de compra',
  'ar.invoice.show.memo': 'Nota',
  'ar.invoice.show.ledger_entry': 'Póliza',
  'ar.invoice.show.not_posted': 'sin contabilizar — corre `{command}`',
  'ar.invoice.show.not_stamped': 'sin timbrar — es un documento local',
  'ar.invoice.show.lines': 'Líneas',
  'ar.invoice.show.cash_applied': 'Cobros aplicados',
  'ar.invoice.create.customer_archived': '{number} está archivado. Restáuralo con `{command}` antes de facturarle.',
  'ar.invoice.create.lines_missing': 'Una factura necesita al menos una línea: pasa --line "account=<código>;qty=<n>;price=<importe>;tax-rate=<%>" (repetible) o --from-file <ruta>.',
  'ar.invoice.create.terms_unreadable': 'No se puede calcular un vencimiento con las condiciones de este cliente ("{terms}"). Pasa --due-date <AAAA-MM-DD>.',
  'ar.invoice.create.not_revenue': 'Nota: {code} {name} es de tipo "{type}", no de ingresos.',
  'ar.invoice.create.drafted': '{number} quedó en borrador para {customer}',
  'ar.invoice.create.not_posted': 'No se contabilizó ni se timbró nada. Contabilízala con `{command}`.',
  'ar.invoice.issue.already_issued': '{number} ya se emitió y está en el mayor. Corrígela con `{command}`, que revierte la póliza y deja el rastro.',
  'ar.invoice.issue.never': '{number} está en {status} y nunca podrá emitirse.',
  'ar.invoice.issue.zero_total': '{number} suma {total}. Una factura sin importe no contabiliza nada; agrégale líneas con `{command}` o anúlala.',
  'ar.invoice.issue.confirm': '¿Contabilizar {number} ({amount} {currency}) en el mayor? Esto no se deshace.',
  'ar.invoice.issue.would_post': 'Se contabilizaría {number}',
  'ar.invoice.issue.as_entry': 'como {entry}',
  'ar.invoice.issue.no_entry': 'sin póliza',
  'ar.invoice.issue.issued': '{number} emitida como {entry}',
  'ar.invoice.issue.dry_run_note': 'No se escribió nada. Vuelve a correrlo sin --dry-run para contabilizarla.',
  'ar.invoice.issue.posted_note': 'El documento está contabilizado, sin timbrar y sin entregar.',
  'ar.invoice.void.paid': '{number} está pagada. Desaplica primero el cobro, o emite una nota de crédito.',
  'ar.invoice.void.confirm': '¿Anular {number} ({amount} {currency}){reverse, select, yes { y revertir su póliza} other {}}?',
  'ar.invoice.void.would_void': 'Se anularía {number}',
  'ar.invoice.void.voided': '{number} anulada',
  'ar.invoice.void.would_reverse': 'y se revertiría su póliza.',
  'ar.invoice.void.reversed': 'y su póliza quedó revertida.',
  'ar.invoice.void.never_posted': '(nunca había llegado al mayor).',
  'ar.invoice.edit.not_draft': '{number} está en "{status}". Sólo un borrador se puede editar: corrige una factura emitida con `{command}` o con una nota de crédito.',
  'ar.invoice.edit.edited': '{number} editada',
  'ar.invoice.edit.still_draft': 'Sigue en borrador: nada contabilizado, nada timbrado.',
  'ar.invoice.delete.not_draft': '{number} está en "{status}". Sólo un borrador se puede eliminar; una factura emitida se anula, y eso deja el rastro de la reversa.',
  'ar.invoice.delete.would_delete': 'Se eliminaría {number}',
  'ar.invoice.delete.would_delete_detail': '({amount} {currency}, borrador). El folio quedaría como un hueco documentado.',
  'ar.invoice.delete.confirm': '¿Eliminar el borrador {number} ({amount} {currency})? El documento se borra; sólo el rastro de auditoría conserva sus cifras.',
  'ar.invoice.delete.deleted': '{number} eliminada',
  'ar.invoice.delete.gap_note': 'el folio queda como un hueco que `{command}` reportará como explicado.',
  'ar.invoice.series.list.no_status': '`{command}` no tiene estado de ciclo de vida por el cual filtrar: una serie de folios es un contador, no un documento.',
  'ar.invoice.series.check.year_invalid': '--year debe ser un año de cuatro dígitos; llegó "{value}".',
  'ar.invoice.series.check.usage': '{used, plural, one {# usado} other {# usados}}, contador en {counter}',
  'ar.invoice.series.check.no_gaps': 'Sin huecos: la serie es continua.',
  'ar.invoice.series.check.unexplained': '{count, plural, one {# hueco SIN rastro} other {# huecos SIN rastro}}: una transacción que se revirtió a media emisión, o algo peor. Cada folio necesita una explicación que un auditor acepte.',
  'ar.invoice.series.check.all_explained': 'Cada hueco tiene su rastro de auditoría (borradores eliminados con motivo).',
  'ar.reconcile.title': 'Conciliación de CxC',
  'ar.reconcile.header': 'cuenta de control {code} {name}',
  'ar.reconcile.row.control_balance': 'Saldo de la cuenta de control',
  'ar.reconcile.row.open_invoices': 'Facturas abiertas',
  'ar.reconcile.row.unapplied_credit_notes': 'Notas de crédito sin aplicar',
  'ar.reconcile.row.fx_revaluation': 'Revaluación cambiaria (NIF B-15)',
  'ar.reconcile.row.subledger_net': 'Neto del auxiliar',
  'ar.reconcile.delta': 'Diferencia {delta} — el auxiliar y el mayor cuentan historias distintas.',
  'ar.reconcile.manual_entries': 'Asientos manuales que tocan la cuenta de control',
  'ar.reconcile.manual_note': 'Un asiento manual en una cuenta de control es la causa clásica de una diferencia que nadie encuentra.',
  'ar.check.title': 'Controles de CxC',
  'ar.check.blocking': '{count, plural, one {# bloqueante} other {# bloqueantes}}',
  'ar.check.warnings': '{count, plural, one {# advertencia} other {# advertencias}}',
  'ar.check.no_warnings': '0 advertencias',
  // ==== end of I8b · ar, part 1 ====
  // ==== I8b · run-time strings by key, family ar, part 2 (MNE-001-803, issue #150) ====
  'ar.receipt.record.not_collectable': '{number} está en "{status}". {reason, select, paid {Ya está liquidada.} draft {Emítela primero: una factura tiene que estar en el mayor antes de aplicarle un cobro.} other {Sólo se cobran facturas en {collectable}.}}',
  'ar.receipt.record.confirm': '¿Registrar {amount} {currency} cobrados en {invoice}{balances}{left, select, none {} other {, con {leftAmount} a cuenta}}{advance}{bank, select, none {} other {, en {bankName}}}, en {entity}? Esto contabiliza en el mayor.',
  'ar.receipt.record.would_record_advance': 'Registraría un anticipo a cuenta',
  'ar.receipt.on_account': '{amount} a cuenta',
  'ar.receipt.show.date': 'Fecha',
  'ar.receipt.show.amount': 'Importe',
  'ar.receipt.show.method': 'Forma de pago',
  'ar.receipt.show.reference': 'Referencia',
  'ar.receipt.show.on_account': 'A cuenta',
  'ar.receipt.show.reversed': 'Reversado',
  'ar.receipt.show.reversal_cause': 'Causa de la reversa',
  'ar.receipt.show.cause_not_stated': 'sin declarar',
  'ar.receipt.show.cause_stated': 'Causa declarada',
  'ar.receipt.show.applications': 'Aplicaciones',
  'ar.receipt.list.status_filter': 'Filtra los cobros con --unapplied o --needs-rep: la columna de estado sigue al dinero, no a un flujo de trabajo.',
  'ar.receipt.apply.confirm': '¿Aplicar {documents} de {payment} (a cuenta {before} → {after}) el {date} en {entity}? Esto contabiliza en el mayor.',
  'ar.receipt.apply.would': 'Aplicaría',
  'ar.receipt.apply.applied': '{payment} aplicado',
  'ar.receipt.withheld': 'retenido {parts}',
  'ar.receipt.withheld.vat': 'IVA',
  'ar.receipt.unapply.would': 'Desaplicaría {amount} de {invoice}',
  'ar.receipt.unapply.would_detail': '({before} → {after}, de vuelta a cuenta{withheld}{advance}) el {date}',
  'ar.receipt.unapply.reparked': 'IVA reaparcado {iva}{estimate, select, yes { (estimación prorrateada)} other {}}',
  'ar.receipt.unapply.confirm': '¿Desaplicar {amount} de {payment} de {invoice} ({before} → {after}{withheld}{advance}) el {date}? El dinero queda a cuenta; la factura se reabre.{kept}',
  'ar.receipt.unapply.done': '{payment} desaplicado de {invoice}',
  'ar.receipt.reverse.would': 'Reversaría {payment}',
  'ar.receipt.reverse.would_detail': '{entries, plural, one {# asiento reflejado} other {# asientos reflejados}}, {invoices, plural, one {# factura reabierta} other {# facturas reabiertas}}',
  'ar.receipt.reverse.confirm': '¿Reversar {payment} ({amount} {currency}; {cause})? {entries, plural, one {# asiento del mayor recibe su espejo} other {# asientos del mayor reciben su espejo}} y {invoices, plural, one {# factura se reabre} other {# facturas se reabren}}.',
  'ar.receipt.reverse.done': '{payment} reversado',
  'ar.receipt.reverse.reopened': '{count, plural, one {# factura reabierta} other {# facturas reabiertas}}',
  'ar.receipt.cause.key_unneeded': 'una causa se escribe una sola vez: un reintento encuentra el cobro con su causa y se rechaza',
  'ar.receipt.trace.key_unneeded': 'sólo se llenan los campos vacíos: un reintento los encuentra llenos y los reporta sin cambio',
  'ar.credit_note.create.target_missing': 'Una nota de crédito necesita su destino: --invoice <ref> (lo recomendado: la liga fiscal decide el IVA) o --customer <ref> para una nota suelta.',
  'ar.credit_note.create.drafted': '{number} quedó en borrador',
  'ar.credit_note.create.drafted_detail': '({type}, {amount} {currency}{target, select, invoice {, acredita {invoice}} customer {, {customer}} other {}})',
  'ar.credit_note.create.not_posted': 'No se contabilizó nada. Contabilízala con `{issue}` y luego `{apply}`.',
  'ar.credit_note.show.type': 'Tipo',
  'ar.credit_note.show.credits_invoice': 'Acredita la factura',
  'ar.credit_note.show.relates_to': 'Relacionada con el CFDI',
  'ar.credit_note.show.applied': 'Aplicado',
  'ar.credit_note.show.available': 'Disponible',
  'ar.credit_note.show.reason': 'Motivo',
  'ar.credit_note.issue.not_draft': '{number} está en "{status}"{posted, select, yes { y ya está en el mayor.} other { y ya no puede emitirse.}}',
  'ar.credit_note.issue.confirm': '¿Contabilizar {number} ({amount} {currency} contra la cuenta por cobrar) en el mayor? Esto no se deshace.',
  'ar.credit_note.issue.nothing_written': 'no se escribió nada.',
  'ar.credit_note.issue.now_credit': 'la nota ya es saldo a favor del cliente; aplícala con `{command}`.',
  'ar.credit_note.apply.invoice_missing': 'Di a qué factura o facturas: --invoice "INV-2026-00042:2500" (repetible), o --invoice <ref> --amount <n>. Una nota emitida sin nada aplicado YA ES el saldo a favor del cliente — para eso no hace falta ningún comando.',
  'ar.credit_note.apply.no_amount': 'La factura "{spec}" no trae importe. Con varias facturas cada una lleva el suyo ("folio:importe"); con una sola puede ir en --amount.',
  'ar.credit_note.apply.available': 'disponible {before} → {after}',
  'ar.credit_note.apply.confirm': '¿Aplicar {number} a {documents} en {entity}?',
  'ar.credit_note.apply.applied': '{number} aplicada',
  'ar.credit_note.apply.applied_detail': 'disponible {available} · nota {status}',
  'ar.customer.list.balance_not_number': '--balance-gt tiene que ser un número; llegó "{value}".',
  'ar.customer.list.status_unknown': '--status "{value}" desconocido. El estado de ciclo de vida de un cliente es su estado de crédito: {statuses}.',
  'ar.customer.show.point_in_time': '`{command}` es una ficha a una fecha: usa --as-of para la fecha de referencia. Para un rango de fechas, usa `{range}`.',
  'ar.customer.show.date_basis': '--date-basis no aplica al saldo de un cliente: se arma con la fecha del documento de lo facturado y la fecha de pago de lo cobrado, las dos a la vez.',
  'ar.customer.show.disappeared': 'El cliente {ref} desapareció mientras se leía.',
  'ar.customer.show.archived': '[archivado]',
  'ar.customer.show.tax_id': 'Identificación fiscal',
  'ar.customer.show.email': 'Correo',
  'ar.customer.show.phone': 'Teléfono',
  'ar.customer.show.terms': 'Condiciones',
  'ar.customer.show.currency': 'Moneda',
  'ar.customer.show.credit_status': 'Estado de crédito',
  'ar.customer.show.credit_limit': 'Límite de crédito',
  'ar.customer.show.amount_due': 'Saldo por cobrar',
  'ar.customer.show.past_due': 'Vencido',
  'ar.customer.show.oldest_due': 'Vencimiento más antiguo',
  'ar.customer.show.as_of': 'Al',
  'ar.customer.show.open_documents': 'Documentos abiertos',
  'ar.customer.show.recent_payments': 'Cobros recientes',
  'ar.customer.create.name_missing': 'Un cliente necesita un nombre: pasa --name "ACME SA" o --first-name.',
  'ar.customer.create.currency_invalid': '--currency tiene que ser un código de 3 letras; llegó "{value}".',
  'ar.customer.edit.nothing_to_change': 'Nada que cambiar. Pasa --name, --first-name, --last-name, --email, --phone, --terms o --notes.',
  'ar.customer.edit.updated': '{number} actualizado',
  'ar.customer.archive.archived': '{number} archivado.',
  'ar.customer.archive.open_documents': '{count, plural, one {Queda # documento abierto} other {Quedan # documentos abiertos}} por {balance} en los libros.',
  'ar.customer.restore.active': '{number} vuelve a estar activo.',
  'ar.customer.tax.regime': 'Régimen',
  'ar.customer.tax.postal_code': 'Código postal',
  'ar.customer.tax.complete': 'Completo: el timbrado tiene contra qué cotejarse en el padrón del SAT.',
  'ar.customer.tax.missing': 'Falta {missing}: un CFDI para este cliente sería rechazado.',
  'ar.customer.tax.updated': 'perfil fiscal de {number} actualizado',
  'ar.customer.tax.updated_complete': 'completo',
  'ar.customer.tax.still_missing': 'todavía falta {missing}',
  'ar.customer.tax.list_no_status': '`{command}` no tiene filtro de ciclo de vida: usa --missing.',
  // ==== end of I8b · ar, part 2 ====
  // ==== I8b · run-time strings by key, family payroll (MNE-001-804, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Commands, panel keys, rates, amounts and dates are parameters.
  'payroll.isn.state_missing': 'Nombra el estado: el ISN es un impuesto estatal y una tasa sin estado no es de nadie. Usa la clave c_Estado del SAT tal como está escrita en tus trabajadores (por ejemplo JAL, o JA).',
  'payroll.isn.state_invalid': '"{value}" no es una clave de estado. Tiene que tener 2 o 3 letras —la clave c_Estado del SAT— y coincidir, carácter por carácter, con lo guardado en el trabajador (employees.work_state) o en la entidad (legal_entities.state_province). El motor las compara en mayúsculas y sin espacios, y nada más.',
  'payroll.isn.rate_missing': 'La tasa es obligatoria: dala como fracción (0.03) o como porcentaje (3%).',
  'payroll.isn.rate_invalid': '"{value}" no es una tasa. Escríbela como fracción (0.03) o como porcentaje (3%). El ISN no tiene tasas negativas.',
  'payroll.isn.rate_too_precise': '{rate} tiene más de {decimals} decimales y la columna guarda {decimals}. Redondearla aquí guardaría una tasa que nadie tecleó; redondéala tú a la cifra publicada y captura ésa.',
  'payroll.isn.rate_above_ceiling': '{rate} rebasa el tope de {ceiling} que impone la tabla (migración 067). El impuesto estatal sobre nóminas ronda del 1% al 4%. Si quisiste decir tres por ciento, escribe 0.03 o 3%: un 3 a secas es trescientos por ciento.',
  'payroll.isn.date_not_real': '{name} "{value}" no es una fecha que exista.',
  'payroll.isn.regime_unknown': '--regime "{value}" desconocido. La tabla sólo conoce: {regimes} (la migración 067 los pone en un CHECK).',
  'payroll.isn.legal_basis_missing': '--legal-basis es obligatorio: una tasa sin la ley que la sostiene no se puede auditar. Cita la ley de hacienda del estado y su artículo, y el periódico oficial que publicó la cifra vigente; por ejemplo: "Ley de Hacienda del Estado de Jalisco art. 41, reforma publicada en el Periodico Oficial 2025-12-15".',
  'payroll.isn.legal_basis_too_short': '--legal-basis "{value}" es demasiado corto para ser una cita. Nombra la ley y el artículo: dentro de dos años la pregunta no será cuánto se pagó, sino de dónde salió la tasa.',
  'payroll.isn.exemption_missing': '--regime con_exencion exige --exemption <importe>: un régimen que exenta tiene que decir cuánto exenta, o el motor no lo distingue de una tasa plana.',
  'payroll.isn.exemption_invalid': '--exemption "{value}" no es un importe. Escríbelo como decimal, 8000.00.',
  'payroll.isn.exemption_not_allowed': '--exemption sólo va con --regime con_exencion; éste es "{regime}". El CHECK de la migración 067 rechaza la pareja, y la rechaza porque una exención que nadie aplica es una exención que el lector cree aplicada.',
  'payroll.isn.period_not_month': '--period "{value}" no es un mes. Los pasivos patronales se enteran por mes, así que aquí va AAAA-MM (2026-07).',
  'payroll.isn.period_month_range': '--period "{value}": el mes va de 01 a 12.',
  'payroll.isn.open_end': '(abierta)',
  'payroll.isn_rate_set.reaches_count': '{count, plural, one {# trabajador lleva} other {# trabajadores llevan}} "{state}"',
  'payroll.isn_rate_set.nobody': 'NADIE',
  'payroll.isn_rate_set.reaches_nobody': 'NADIE: ningún trabajador vivo de esta entidad lleva "{state}" en {source}',
  'payroll.isn_rate_set.keys_in_use': 'claves que sí se usan: {keys}',
  'payroll.isn_rate_set.blank_key': '(vacía)',
  'payroll.isn_rate_set.key_too_long': 'employees.work_state es VARCHAR(2) y esta clave tiene 3 letras: nunca puede coincidir. Captura la clave de 2 letras que llevan tus trabajadores, o corrige a los trabajadores.',
  'payroll.isn_rate_set.overlap': 'SOLAPE',
  'payroll.isn_rate_set.overlap_detail': '{state} {from} -> {to} a {rate}: el disparador trg_isn_sin_solape va a rechazar esta escritura.',
  'payroll.isn_rate_set.heading': 'Por capturar una tasa de ISN',
  'payroll.isn_rate_set.regime_not_computed': 'NOTA: el motor sólo calcula tasa_plana. Capturada como "{regime}", se negará a calcular y lo dirá, que es justo lo que se busca: no aplicará la tasa como si el régimen fuera plano.',
  'payroll.isn_rate_set.effective_from_missing': '--effective-from es obligatorio: una tasa sin vigencia no es una tasa, es un recuerdo. Los congresos estatales las mueven por decreto, y calcular la nómina de marzo con la tasa de diciembre da un número verosímil y equivocado.',
  'payroll.isn_rate_set.superseded_before': '--superseded-on {to} no es posterior a --effective-from {from}. Una vigencia que termina antes de empezar no es una vigencia (el CHECK isn_vigencia_coherente de la migración 067 también la rechaza).',
  'payroll.isn_rate_set.dry_run': 'Ensayo: no se escribió nada.',
  'payroll.isn_rate_set.overlap_refused': '{state} ya tiene {count, plural, one {# vigencia que se solapa} other {# vigencias que se solapan}} con {from}{to, select, none { en adelante} other {..{to}}}: {clashes}. Dos vigencias solapadas hacen que el ISN del mes dependa de cuál se lea primero. Cierra la anterior con --superseded-on y vuelve a capturar ésta.',
  'payroll.isn_rate_set.clash': '{from}->{to} a {rate}',
  'payroll.isn_rate_set.confirm': '¿Capturar {state} a {rate} desde {from}? Toda corrida de nómina MX de ese estado a partir de esa fecha la multiplicará, para TODOS los despachos de esta instalación: la tabla de tasas de ISN es ley pública, no dato del inquilino, y no lleva tenant_id. Tu id de usuario es el único rastro de quién la capturó.',
  'payroll.isn_rate_set.aborted': 'No se capturó nada.',
  'payroll.isn_rate_set.aborted_no_terminal': 'No se capturó nada: no hay terminal donde confirmar. Agrega -y para capturar sin preguntar, o --dry-run para ver qué se escribiría.',
  'payroll.isn_rate_set.captured': 'Capturada. {state} calcula ahora a {rate} desde {from}{to, select, none { en adelante} other { hasta {to}}}. No se acumuló nada: el pasivo se escribe cuando cierra una corrida de nómina.',
  'payroll.isn_rate_set.duplicate': '{state} ya tiene una tasa capturada con vigencia desde {from}. Una tasa no se edita a ciegas: mírala primero con `{command}` y, si tiene que cambiar, ciérrala con --superseded-on y captura la nueva.',
  'payroll.isn_rate_set.db_refused': 'La base rechazó la escritura: {message}. Dos vigencias solapadas hacen que el ISN del mes dependa de cuál lea primero el motor, así que el disparador lo impide. Cierra la anterior con --superseded-on y vuelve a capturar ésta.',
  'payroll.isn_rate_list.none_captured': 'No hay ninguna tasa de ISN capturada. La tabla nace vacía a propósito (migración 067): treinta y dos estados recordados de memoria son treinta y dos números inventados, así que el motor se niega a calcular en vez de reportar un cero que parece un resultado.',
  'payroll.isn_rate_list.none_in_force': 'Nada rige el {date}{state, select, none {} other { para {state}}}, aunque {count, plural, one {hay # vigencia capturada} other {hay # vigencias capturadas}}. Usa -a para verlas.',
  'payroll.isn_rate_list.capture_hint': 'Captura una con: {command}',
  'payroll.isn_calculate.run_required': '--run <payRunId> es obligatorio: el ISN se calcula con los recibos de una corrida de nómina, porque ahí están las remuneraciones y los estados.',
  'payroll.isn_calculate.run_not_found': 'No hay corrida de nómina {id} en esta entidad. Una corrida de otra entidad no se ve aquí a propósito: el ISN de una corrida es de la entidad cuyo calendario la produjo.',
  'payroll.isn_calculate.heading': 'ISN — corrida de nómina {id}',
  'payroll.isn_calculate.window': '{start} -> {end} ({status}) · fecha de causación {date}',
  'payroll.isn_calculate.defaults_unanswered': 'Al menos un criterio es un DEFECTO declarado y no una decisión del despacho. Contéstalos con `{stateCommand}` / `{momentCommand}`.',
  'payroll.isn_calculate.total': 'ISN calculado: {amount} MXN en {count, plural, one {# estado} other {# estados}}',
  'payroll.isn_calculate.findings': '{blocking, plural, one {# bloqueante} other {# bloqueantes}}, {warnings, plural, one {# aviso} other {# avisos}}. Un hallazgo bloqueante quiere decir que una base NO se calculó: es un hueco en el número de arriba, no un cero.',
  'payroll.isn_calculate.not_accrued': 'Aquí no se acumuló nada. El pasivo se escribe cuando la corrida cierra.',
  'payroll.tax_deposit.status_unknown': '--status desconocido: {values}. La tabla sólo tiene: {statuses} (migración 008).',
  'payroll.tax_deposit.status_empty': '--status no nombró nada. Disponibles: {statuses}.',
  'payroll.tax_deposit.none': 'No hay nada acumulado que coincida. `employer_tax_liabilities` se escribe cuando una corrida de nómina CIERRA (aprobada o pagada), no cuando se calcula: una lista vacía casi siempre quiere decir que todavía no se ha cerrado ninguna corrida en esta ventana, no que no se deba nada.',
  'payroll.tax_deposit.summary': '{shown} de {total, plural, one {# renglón} other {# renglones}} · {amount} MXN a la vista · estado {statuses}{scope, select, all { · todas las entidades} other {}}',
  'payroll.tax_deposit.overdue': '{count, plural, one {# renglón ya pasó su fecha límite y sigue abierto} other {# renglones ya pasaron su fecha límite y siguen abiertos}}. El impuesto patronal vencido causa recargos y actualización por ley; la fecha es la fecha.',
  'payroll.tax_deposit.due_date_rule': 'Aquí las fechas límite siguen la regla general (el día 17 del mes siguiente) y NO se recorren al día hábil: el artículo 12 del CFF necesita un calendario de días inhábiles que este sistema no tiene, y varios estados publican su propio calendario de ISN. Revisa el calendario del estado antes de fiarte de una fecha de ISN.',
  'payroll.tax_deposit.not_computed': '{count} renglón(es) no tienen fecha de depósito: {jurisdictions}. Un estado de EE. UU. fija su propio calendario de depósito y este sistema todavía no lo calcula; se listan con --until cualquiera que sea la fecha, para que ninguno quede fuera.',
  'payroll.employee.create.file_missing': 'Falta --file: los identificadores se leen de un archivo, nunca de banderas.',
  'payroll.employee.create.file_not_json': '--file no es JSON válido.',
  'payroll.employee.create.file_not_object': '--file tiene que traer UN empleado como objeto JSON; la carga masiva es `{command}`.',
  'payroll.employee.create.file_scoped': '--file no puede fijar {fields}: la entidad es la que se nombra con -e/--entity.',
  'payroll.employee.create.file_unknown_fields': '--file trae campos desconocidos: {fields}.',
  'payroll.employee.create.missing': 'Falta {fields}.',
  'payroll.employee.create.country_invalid': 'country_code "{value}": usa MX o US.',
  'payroll.employee.create.hire_date_invalid': 'hire_date "{value}": usa AAAA-MM-DD.',
  'payroll.employee.create.rehearsal': 'Ensayo: la transacción se deshizo. No se guardó ningún empleado.',
  'payroll.employee.list.status_unknown': '--status {values}: usa uno de {states}.',
  'payroll.employee.list.status_one': '--status toma un estado a la vez; usa -a/--all para todos.',
  'payroll.employee.list.none': 'Ningún empleado coincide en esta entidad.',
  'payroll.garnishment.not_whole_number': '{name} tiene que ser un número entero de 0 o más; llegó "{value}".',
  'payroll.garnishment.record.missing': 'Falta {flags}. Una orden sin tipo no se puede calcular, una sin autoridad emisora no se puede rastrear hasta el juzgado que la dictó, y `start_date` es NOT NULL.',
  'payroll.garnishment.record.rehearsal': 'Ensayo: la transacción se deshizo. No se registró ninguna orden.',
  'payroll.garnishment.record.cascade': 'este trabajador tiene ahora {count} órdenes vivas. El día de pago las toma en esta secuencia (sus topes combinados se cotejaron contra el ingreso disponible antes de registrar):',
  'payroll.garnishment.record.cascade_row': '{type} · rango {rank} · prioridad {priority} · {amountType} {amountValue}',
  'payroll.garnishment.list.status_unknown': '--status {values}: una orden está activa o archivada. Usa -a/--all para las dos.',
  'payroll.garnishment.list.none': 'Ninguna orden de embargo coincide. Aquí no se está reteniendo nada.',
  'payroll.garnishment.archive.stays_on_file': 'La orden sigue en el expediente. Lo que se detuvo es la retención: el motor lee is_active y nada más.',
  'payrun.type_unknown': 'se esperaba uno de {types}',
  // ==== end of I8b · payroll ====
  // ==== I8b · run-time strings by key, family report (MNE-001-807, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Commands, policy keys and values, flags, periods, dates and amounts are parameters.
  'report.period.calendar_fallback': '"{period}" no coincide con un solo periodo fiscal; se usa el rango de calendario {start} → {end}.',
  'report.period.required': '{command} necesita un periodo: pasa --period (2026-07, 2026-Q3, FY2026) o --since y --until juntos. Un estado de flujos de efectivo es un movimiento entre dos fechas.',
  'report.status_not_applicable': '--status no aplica a "{command}": informa saldos contabilizados, no un estado del ciclo de vida.',
  'report.scope.cumulative': 'acumulado al {date}',
  'report.scope.period': 'periodo {name}',
  'report.scope.open_range': '{start, select, none {inicio} other {{start}}} → {end, select, none {hoy} other {{end}}}',
  'report.scope.full_history': 'todo lo contabilizado',
  'report.scope.account': 'cuenta {code}',
  'report.scope.as_of': 'al {date}',
  'report.title.trial_balance': 'Balanza de comprobación',
  'report.title.balance_sheet': 'Balance general',
  'report.title.income_statement': 'Estado de resultados',
  'report.title.general_ledger': 'Libro mayor',
  'report.title.aged_receivables': 'Antigüedad de saldos por cobrar',
  'report.title.aged_payables': 'Antigüedad de saldos por pagar',
  'report.title.views': 'Vistas de informes',
  'report.trial_balance.level_invalid': '--level tiene que ser un número entero de 1 o más; llegó "{value}".',
  'report.trial_balance.sat_mismatch': 'SaldoIni + Debe - Haber no da SaldoFin en {count, plural, one {# cuenta} other {# cuentas}}: {accounts}',
  'report.trial_balance.footing': 'Cargos {debits}   Abonos {credits}   ({count, plural, one {# cuenta} other {# cuentas}})',
  'report.trial_balance.balanced': '{footing}   cuadra',
  'report.trial_balance.out_of_balance': '{footing}   DESCUADRADA por {difference}',
  'report.balance_sheet.unbalanced': 'El balance general no cuadra: activo {assets} contra pasivo más capital {total}, una diferencia de {difference}. El propio mayor es inconsistente a esta fecha; corre `mnemosine entry check` y concilia los auxiliares antes de confiar en cualquier estado.',
  'report.income_statement.period_required': 'Un estado de resultados cubre un periodo. Pasa --period <expr>, o --since y --until juntos.',
  'report.general_ledger.page_totals': 'Cargos de la página {debits}   abonos de la página {credits}   ({shown} de {total, plural, one {# movimiento} other {# movimientos}})',
  'report.aging.as_of_due_dates_only': '--as-of {date} sólo envejece los vencimientos. Los importes son los saldos abiertos de hoy, no los saldos como estaban en esa fecha.',
  'report.view.scope': 'totales de cada vista contra el mayor vivo',
  'report.view.stale': 'Al menos una vista ya no coincide con el mayor. El disparador de refresco sólo se activa cuando un asiento queda contabilizado, así que las migraciones y las cargas masivas dejan atrás a las vistas. Reconstrúyelas con `mnemosine report view sync`.',
  'report.view.fresh': 'Todas las vistas de informes coinciden con el mayor.',
  'report.view.synced': 'Vistas de informes reconstruidas para todas las entidades de esta instalación.',
  'report.cashflow.method_unknown': '--method tiene que ser uno de: indirect, direct (indirecto, directo); llegó "{value}". El método no es cosmético: decide cómo se construye el estado.',
  'report.cashflow.method_label': 'método: {method} ({source, select, flag {--method} other {política `{policy}`}} · {value})',
  'report.cashflow.row.non_cash_total': 'Total de partidas que no son efectivo',
  'report.cashflow.row.working_capital_total': 'Total del cambio en el capital de trabajo',
  'report.cashflow.row.operating_total': 'Flujo neto de actividades de operación',
  'report.cashflow.row.investing_total': 'Flujo neto de actividades de inversión',
  'report.cashflow.row.financing_total': 'Flujo neto de actividades de financiamiento',
  'report.cashflow.row.net_change': 'Cambio neto en el efectivo',
  'report.cashflow.row.unclassified_total': 'Total sin clasificar (fuera de toda sección, y fuera del neto de arriba)',
  'report.cashflow.row.cash_opening': 'Efectivo y equivalentes, saldo inicial',
  'report.cashflow.row.cash_movement': 'Efectivo y equivalentes, movimiento en el mayor',
  'report.cashflow.row.cash_closing': 'Efectivo y equivalentes, saldo final',
  'report.cashflow.row.residue': 'Residuo (neto del estado − movimiento en el mayor)',
  'report.cashflow.heading': 'Estado de flujos de efectivo · {entity} · {currency} · {scope}',
  'report.cashflow.cash_accounts': 'Efectivo y equivalentes: {accounts} (criterio «{criterion}»)',
  'report.cashflow.non_cash': '{count, plural, one {# operación de inversión o financiamiento que no movió efectivo, excluida del estado y revelada aquí} other {# operaciones de inversión o financiamiento que no movieron efectivo, excluidas del estado y reveladas aquí}}: {transactions}',
  'report.cashflow.ties_unclassified': 'El neto del estado amarra con el efectivo ({net}), pero no está clasificado: {note} Los subtotales de arriba no se sostienen; el neto sí.',
  'report.cashflow.ties': 'Amarra: el neto del estado es igual al movimiento del efectivo y equivalentes en el mayor.',
  'report.cashflow.untied': 'El estado no amarra con el efectivo: declara un neto de {net} y el efectivo y equivalentes se movieron {movement} en el mayor. Residuo de {residue}, impreso arriba y sin absorberse en ningún renglón. Corre `mnemosine cashflow reconcile --show-candidates`.',
  'report.cashflow.untied_blocking': '{sentence} La política `{policy}` es «{value}»: el estado no se sostiene.',
  'report.cashflow.untied_silent': '{sentence} La política `{policy}` es «{value}»: se informa como nota, no como hallazgo.',
  'report.cashflow_reconcile.heading': 'Conciliación del flujo de efectivo · {entity} · {currency} · {scope}',
  // ==== end of I8b · report ====
  // ==== I8b · run-time strings by key, family close (MNE-001-805, issue #150) ====
  'closing.check.none_selected': '(no se seleccionó ninguna verificación)',
  'closing.check.unknown_codes': '{count, plural, one {Código de verificación desconocido} other {Códigos de verificación desconocidos}}: {codes}. Disponibles: {available}.',
  'closing.check.ai_drafts': '{count, plural, one {# borrador de IA fechado dentro del periodo bloquea este cierre} other {# borradores de IA fechados dentro del periodo bloquean este cierre}} ({command})',
  'closing.check.ai_questions': '{count, plural, one {# pregunta de IA sin responder} other {# preguntas de IA sin responder}} ({command})',
  'closing.check.ai_outbox': '{count, plural, one {# escritura externa en cola} other {# escrituras externas en cola}} ({command})',
  'closing.readiness.blocking': 'Bloqueos:',
  'closing.readiness.warnings': 'Avisos:',
  'closing.preview.can_enter': 'El periodo puede entrar a cierre.',
  'closing.preview.cannot_enter': 'El periodo todavía no puede entrar a cierre: resuelve los bloqueos de arriba.',
  'closing.explain.fix_with': 'se corrige con:',
  'closing.explain.clean': 'nada que explicar: la verificación está limpia en este periodo',
  'closing.period.none': 'ninguno',
  'closing.period.not_found': 'Ningún periodo coincide con "{ref}". Cerrables: {available}.',
  'closing.period.nothing_to_conduct': '{period} ya está en {status}: no queda nada que conducir. Séllalo con {command}.',
  'closing.period.not_closable': '{period} está en {status}: sólo se cierran periodos abiertos o con cierre suave. Cerrables: {available}.',
  'closing.period.none_to_preview': 'No hay periodos abiertos: nada que previsualizar ni verificar.',
  'closing.period.none_to_conduct': 'No hay periodos abiertos: nada que conducir.',
  'closing.period.none_to_seal': 'Todavía no hay un periodo cerrado que sellar. Nombra el periodo para sellar uno abierto a propósito, p. ej. {example}.',
  'closing.confirm.taken_as_no': '{reason}; lo tomo como no.',
  'closing.run.key_unneeded':
    'los motores nunca contabilizan dos veces el mismo mes y un candado consultivo impide que dos conductores corran el mismo periodo: volver a correrlo, con --resume cuando hay una corrida abierta, no duplica nada',
  'closing.run.step_unknown': 'Paso "{step}" desconocido. Los pasos son: {steps}.',
  'closing.run.open_run': 'Este periodo ya tiene una corrida de cierre abierta ({run}). Continúala con --resume, o mírala antes con --dry-run.',
  'closing.run.nothing_to_resume': 'Nada que reanudar: este periodo no tiene una corrida de cierre abierta. Córrelo sin --resume para empezar una.',
  'closing.run.confirm':
    '¿Conducir el cierre de {period}? Cuatro de sus pasos contabilizan en el mayor, que no admite deshacer, y el último hace el cierre duro del periodo.',
  'closing.run.aborted': 'No se hizo nada: el mayor no se tocó.',
  'closing.run.aborted_no_tty':
    'No se hizo nada: no hay terminal donde confirmar. Agrega -y para conducir sin preguntar, o --dry-run para ver lo pendiente sin escribir.',
  'closing.run.prior_attempt': '(también lo registró un intento anterior de esta corrida)',
  'closing.run.how_fresh': 'córrelo sin --dry-run',
  'closing.run.how_resume': 'córrelo con --resume',
  'closing.run.how_wait': 'espera a que se detenga el conductor que actúa sobre su corrida, y luego córrelo con --resume',
  'closing.run.line.completed': 'El cierre quedó conducido. Sella el expediente con {command}.',
  'closing.run.line.stopped_seal': 'Detenido antes del sello, como se pidió: el periodo tiene cierre suave. Séllalo con {seal}.',
  'closing.run.line.stopped': 'Detenido antes de {step}, como se pidió. El periodo sigue abierto; continúa con --resume.',
  'closing.run.line.blocked': 'Bloqueado en {step}. Resuelve los bloqueos y luego continúa con --resume.',
  'closing.run.line.failed_seal': 'Falló en el sello: el periodo tiene cierre suave. Corrige la causa y luego séllalo con {seal}.',
  'closing.run.line.failed': 'Falló en {step}. Corrige la causa y luego continúa con --resume.',
  'closing.run.line.previewed_stop': 'No se escribió nada. Una corrida de verdad se detendría antes de {step}; para conducir, {how}.',
  'closing.run.line.previewed_block': 'No se escribió nada. La lista de verificación bloquearía en {step}: resuélvela y luego {how}.',
  'closing.run.line.previewed': 'No se escribió nada. Para conducir, {how}.',
  'closing.pack.verify_with': 'compruébalo con: {command}',
  'closing.pack.verify.cannot_read': 'No se puede leer {file}.',
  'closing.pack.verify.wrong_entity': 'Este expediente es de "{dossier}" y la entidad activa es "{active}". Nombra la correcta con --entity.',
  'closing.pack.verify.as_of': '{entity} · al {date}',
  'closing.pack.verify.seal': 'el archivo concuerda con su sello',
  'closing.pack.verify.issued': 'estos libros emitieron un expediente con este sello',
  'closing.pack.verify.figures': 'las cifras se reproducen contra los libros',
  'closing.pack.verify.warning': 'aviso:',
  'closing.pack.verify.identity_changed':
    'un nombre cambió desde el sellado — la entidad, el periodo o el nombre de una cuenta (renglones marcados identity); ninguna cifra se movió por eso',
  'closing.pack.verify.envelope_differs': 'el sobre (quién, cuándo, qué corrida) no es el que se registró al emitirlo',
  'closing.pack.verify.row.issued': 'emitido por estos libros',
  'closing.pack.verify.row.not_issued': 'no emitido',
  'closing.pack.verify.row.as_registered': 'como se registró',
  'closing.pack.verify.row.differs': 'difiere',
  'closing.fx.revalue.key_unneeded':
    'fx_revaluation_runs resta lo que contabilizaron las corridas anteriores del periodo: volver a correrlo contabiliza sólo lo que se movió desde entonces, o nada',
  'close.none_open': 'No hay periodos abiertos: nada que cerrar.',
  'close.ready': 'Listo para cerrar.',
  'close.not_ready': 'Todavía no se puede cerrar: resuelve los bloqueos de arriba.',
  'close.kind.hard': 'cierre DURO (irreversible)',
  'close.kind.soft': 'cierre suave (reversible)',
  'close.confirm.proceed': '¿Proceder con el {kind}?',
  'close.confirm.proceed_as': '¿Proceder con el {mode, select, hard {cierre DURO (irreversible)} other {cierre suave (reversible)}}?',
  'close.confirm.type_name': 'Un cierre duro no se deshace. Escribe el nombre del periodo ({period}) para confirmar:',
  'close.confirm.mismatch': 'Eso no coincide con {period}: no se cerró nada.',
  'close.dry_run.would': '{mode, select, hard {Haría el cierre duro de} other {Haría el cierre suave de}} {period}.',
  'close.dry_run.nothing': '(ensayo: no se escribió nada)',
  'close.idempotency_hit': 'Llave ya usada: la llave "{key}" ya cerró {period} (ahora {status}). No se volvió a ejecutar nada.',
  'close.done': '{period} queda en {status} (por {email})',
  'close.soft_reversible': 'El cierre suave es reversible. Para sellarlo: {command}',
  'close.carry.into': 'Saldos iniciales arrastrados a: {periods}',
  'close.carry.locked': '{period} está bloqueado: sus saldos iniciales NO se reescribieron.',
  'close.carry.locked_detail': 'Él y los periodos que le siguen todavía abren con las cifras viejas; registra la corrección en un periodo abierto.',
  // ==== end of I8b · close ====
  // ==== I8b · run-time strings by key, family platform, part 1 (MNE-001-808, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Commands, flags, variables, option values, ids and amounts are parameters.
  'platform.memory.title': 'Memoria del despacho',
  'platform.memory.empty': 'Todavía no hay precedentes.',
  'platform.memory.empty_hint': 'Se crean al contestar preguntas (mnemosine questions) o directamente:',
  'platform.memory.retired_mark': '[retirado]',
  'platform.memory.stats': '{active, plural, one {# activo} other {# activos}} · {retired, plural, one {# retirado} other {# retirados}} · {taught, plural, one {# enseñado directamente} other {# enseñados directamente}}',
  'platform.memory.conflicts.title': 'Precedentes en conflicto',
  'platform.memory.conflicts.none_active': 'Todavía no hay precedentes activos: nada puede contradecir nada.',
  'platform.memory.conflicts.none': 'Ninguno: {scanned, plural, one {el único precedente activo no tiene con cuál contradecirse} other {los # precedentes activos no se contradicen entre sí}}.',
  'platform.memory.conflicts.via': '{scope, select, topic {tema} other {misma pregunta}}',
  'platform.memory.conflicts.retire_hint': '→ mnemosine memory retire {id} --reason "perdió frente a un precedente en conflicto"',
  'platform.memory.conflicts.summary': '{decisions, plural, one {# decisión con criterios que se contradicen} other {# decisiones con criterios que se contradicen}}, de {scanned, plural, one {# precedente activo} other {# precedentes activos}}.',
  'platform.memory.conflicts.ai_applies_one': 'La IA los lee todos de la misma memoria: aplicará uno y no dirá cuál.',
  'platform.memory.conflicts.you_decide': 'Nadie más que tú decide cuál se queda: retira los otros, o corrige éste',
  'platform.memory.conflicts.correct_hint': '(mnemosine memory correct <id> "<la respuesta que vale>").',
  'platform.memory.conflicts.warning': '{decisions, plural, one {# decisión tiene precedentes que se contradicen} other {# decisiones tienen precedentes que se contradicen}}; la IA aplica uno sin decir cuál.',
  'platform.memory.digest.hidden': '{hidden} de {active, plural, one {# precedente activo} other {# precedentes activos}} {hidden, plural, one {queda fuera del resumen de la sesión (lleva {visible}, máximo {max}): la IA sólo lo ve si lo busca} other {quedan fuera del resumen de la sesión (lleva {visible}, máximo {max}): la IA sólo los ve si los busca}}.',
  'platform.memory.digest.retire_hint': 'Retira lo que ya no aplica para que quepa lo que sí: mnemosine memory retire <id> --reason "<por qué>"',
  'platform.memory.topics': 'Temas más frecuentes:',
  'platform.memory.taught': 'Criterio guardado. La IA lo usará desde ahora.',
  'platform.memory.corrected': 'Precedente corregido: {answer}',
  'platform.memory.retired': 'Precedente retirado. La IA ya no lo verá.',
  'platform.memory.restored': 'Precedente reactivado.',
  'platform.entity.source.flag': 'nombrada en la línea de comandos',
  'platform.entity.source.env': 'tomada de MNEMOSINE_ENTITY',
  'platform.entity.source.stored': 'fijada con `mnemosine entity use`',
  'platform.entity.source.only': 'la única entidad activa',
  'platform.entity.zone_undeclared': '{zone} (sin declarar)',
  'platform.entity.use.active': 'Entidad activa: {name}',
  'platform.entity.use.stored_in': 'guardada en {file}',
  'platform.entity.none_selected': 'No hay entidad seleccionada. Fija una con `mnemosine entity use <id|name>`, pasa --entity o define MNEMOSINE_ENTITY.',
  'platform.entity.create.country_unknown': '--country "{country}" desconocido. Se admiten: {supported}.',
  'platform.entity.create.chart_unknown': '--chart "{chart}" desconocido. Usa auto, siempre o nunca.',
  'platform.label.entity': 'entidad',
  'platform.label.tenant': 'despacho',
  'platform.label.chart': 'catálogo',
  'platform.label.assets': 'activos',
  'platform.label.next': 'sigue',
  'platform.entity.create.chart': '{seeded, plural, one {# cuenta sembrada} other {# cuentas sembradas}}, {roles, plural, one {# cuenta de rol} other {# cuentas de rol}}, {buckets, plural, one {# grupo de nómina} other {# grupos de nómina}}',
  'platform.entity.create.assets': '{count, plural, one {# clase de activo} other {# clases de activo}} con su tasa del art. 34/35 de la LISR',
  'platform.entity.create.bucket_unmappable': 'el grupo de nómina {bucket} necesita la cuenta {code}, que este catálogo no tiene: asígnala antes de la primera corrida de nómina',
  'platform.entity.create.system_attributed': 'atribuida a la cuenta de sistema del despacho (no había usuario en sesión)',
  'platform.entity.create.pin_hint': 'fíjala con: mnemosine entity use {taxId}',
  'platform.entity.edit.profile_updated': 'Perfil fiscal de {name} actualizado',
  'platform.entity.edit.profile_detail': '(régimen {regime}, código postal {postalCode})',
  'platform.entity.edit.zone_updated': 'Zona de salario mínimo de {name}: {zone}',
  'platform.entity.archive.pin_cleared': 'era la entidad fijada; se quitó la fijación',
  'platform.entity.unset.done': 'Se quitó la fijación de {name}.',
  'platform.entity.unset.none': 'No había entidad fijada.',
  'platform.archived': 'Se archivó {name}.',
  'platform.lifecycle.status_unknown': '--status {unknown}: {kind, select, user {un usuario} other {un despacho}} sólo puede estar {first} o {second}.',
  'platform.user.password.two_sources': '--password-stdin y {variable} están definidos a la vez; usa uno.',
  'platform.user.password.stdin_is_terminal': '--password-stdin espera una tubería; en una terminal, córrelo sin esa opción y la contraseña se pide oculta.',
  'platform.user.password.prompt': 'Contraseña:',
  'platform.user.password.cancelled': 'Cancelado; no se creó nada.',
  'platform.user.password.missing': 'Sin contraseña: pásala por una tubería con --password-stdin o define {variable}. Nunca se acepta como argumento, donde ps la mostraría.',
  'platform.user.create.email_required': '--email es obligatorio.',
  'platform.user.create.role_required': '--role es obligatorio: un acceso nunca recibe un rol por omisión.',
  // ==== end of I8b · platform, part 1 ====
  // ==== I8b · run-time strings by key, family platform, usage, webhooks, sweep and compact (MNE-001-809, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Commands, flags, option values, paths, ids and counts are parameters.
  'platform.usage.since_capped': 'Valor de --since "{value}" no válido: las ventanas relativas llegan hasta {max}d.',
  'platform.usage.since_out_of_range': 'Valor de --since "{value}" no válido: la fecha que resulta está fuera de rango.',
  'platform.usage.since_invalid': 'Valor de --since "{value}" no válido. Usa Nd (p. ej. 7d, 30d) o AAAA-MM-DD.',
  'platform.usage.by_invalid': 'Valor de --by "{value}" no válido. Usa uno de: {choices}.',
  'platform.usage.title': 'Uso por {groupBy} (los costos son estimaciones locales, no facturación)',
  'platform.usage.prices_as_of': 'tabla de precios al {date}: los proveedores cambian precios sin aviso',
  'platform.usage.empty': 'No hay uso registrado para esta entidad en la ventana elegida.',
  'platform.usage.column.turns': 'TURNOS',
  'platform.usage.column.input': 'ENTRADA',
  'platform.usage.column.output': 'SALIDA',
  'platform.usage.column.cache_read': 'CACHÉ LEC',
  'platform.usage.column.cache_write': 'CACHÉ ESC',
  'platform.usage.column.cost': 'USD EST.',
  'platform.usage.unpriced': 'sin precio',
  'platform.usage.unpriced_turns': '{count, plural, one {# turno} other {# turnos}} en modelos que no están en la tabla local de precios: se cuentan los tokens y el costo queda fuera del total.',
  'platform.limit_invalid': '--limit "{limit}" no válido: usa un número positivo.',
  'platform.webhooks.source_invalid': '--source "{value}" no válido. Usa uno de: {kinds}.',
  'platform.webhooks.created': 'Token de webhook "{name}" creado ({source}).',
  'platform.label.endpoint': 'Destino:',
  'platform.label.header': 'Encabezado:',
  'platform.webhooks.save_token': 'GUARDA EL TOKEN AHORA. Se muestra sólo esta vez: la base de datos guarda sólo su hash y no se puede recuperar. Si se pierde, desactiva este token y crea uno nuevo.',
  'platform.webhooks.none': 'No hay tokens de webhook. Crea uno con `mnemosine webhooks create <name>`.',
  'platform.webhooks.column.name': 'NOMBRE',
  'platform.webhooks.column.source': 'ORIGEN',
  'platform.webhooks.column.state': 'ESTADO',
  'platform.webhooks.column.last_used': 'ÚLTIMO USO',
  'platform.webhooks.column.received': 'RECIBIDA',
  'platform.webhooks.column.status': 'ESTADO',
  'platform.webhooks.column.drafts': 'BORRADORES',
  'platform.webhooks.column.document': 'DOCUMENTO',
  'platform.webhooks.state': '{enabled, select, true {activo} other {inactivo}}',
  'platform.webhooks.never': 'nunca',
  'platform.webhooks.disabled': 'Token de webhook "{name}" desactivado.',
  'platform.webhooks.not_found': 'No hay en esta entidad un token de webhook activo llamado "{name}".',
  'platform.webhooks.no_deliveries': 'No hay entregas de webhook registradas para esta entidad.',
  'platform.webhooks.suspicious': '[contenido sospechoso]',
  'platform.sweep.scope_required': 'El barrido necesita un alcance: pasa --tenant <uuid> (o define MNEMOSINE_TENANT) para barrer un despacho, o --all-tenants para barrer todos los despachos activos. No barre todo por omisión: cruzar todos los despachos es una decisión, no un valor de respaldo.',
  'platform.sweep.sandbox': 'sandbox: no se envió nada. Un webhook no tiene destino de pruebas: la URL es la del cliente. Agrega --live para reintentar de verdad.',
  'platform.sweep.key_ignored': '--idempotency-key no aplica al barrido: cada entrega ya lleva su propia llave estable (X-Webhook-ID), y deduplicar pasadas enteras saltaría entregas vencidas.',
  'platform.sweep.verdict': '{mode, select, census {Se barrería} other {Se barrió}}',
  'platform.sweep.summary': 'despachos {tenants} · vencidas {due} · entregadas {delivered} · reintentables {retryable} · muertas {dead} · congeladas {frozen}',
  'platform.sweep.frozen': '{count, plural, one {# entrega vencida pertenece a una suscripción DESACTIVADA y se dejó intacta: ni se reintentó ni se mató} other {# entregas vencidas pertenecen a suscripciones DESACTIVADAS y se dejaron intactas: ni se reintentaron ni se mataron}}.',
  'platform.sweep.dead': '{count, plural, one {# entrega agotó sus intentos y ahora está MUERTA: no se volverá a reintentar. Su id está en las líneas de arriba; la CLI todavía no tiene un verbo para listarla o reenviarla} other {# entregas agotaron sus intentos y ahora están MUERTAS: no se volverán a reintentar. Sus ids están en las líneas de arriba; la CLI todavía no tiene un verbo para listarlas o reenviarlas}}, la API sí: `GET /v1/webhooks/<subscriptionId>/deliveries?status=failed` y `POST /v1/webhooks/deliveries/<deliveryId>/retry`.',
  'platform.compact.title': 'Ensayo de compactación (estimación sin conexión, ~4 caracteres/token)',
  'platform.compact.session': 'sesión        {id}',
  'platform.compact.transcript': 'transcripción {messages, plural, one {# mensaje} other {# mensajes}}, ~{tokens} tokens',
  'platform.compact.keep_tail': 'cola reciente ~{tokens} tokens (intactos)',
  'platform.compact.nothing': 'Nada que compactar: la transcripción cabe en el presupuesto de la cola reciente.',
  'platform.compact.would': 'Un /compact real haría esto:',
  'platform.compact.summarize': 'resumiría {count, plural, one {# mensaje antiguo} other {# mensajes antiguos}} (~{tokens} tokens)',
  'platform.compact.keep': 'conservaría {count, plural, one {# mensaje reciente} other {# mensajes recientes}} (~{tokens} tokens)',
  'platform.compact.dry_run_only': 'Sólo ensayo: la compactación reescribe la vista en curso del MODELO, así que corre dentro del chat (/compact). La transcripción de Postgres nunca se modifica.',
  'platform.compact.session_not_found': 'No se encontró la sesión en esta entidad.',
  'platform.compact.no_sessions': 'Esta entidad todavía no tiene sesiones.',
  // ==== end of I8b · platform, usage, webhooks, sweep and compact ====
  // ==== I8b · run-time strings by key, family platform, part 2 (MNE-001-843, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Modes, scopes, flags and amounts are parameters.
  'platform.skills.scan.missing': 'falta el reporte del escaneo o está mal formado: trátalo como señalado',
  'platform.skills.scan.clean': 'escaneo de confianza: limpio',
  'platform.skills.scan.threats': 'escaneo de confianza: {count, plural, one {# amenaza} other {# amenazas}}; aprobar exige --accept-risk',
  'platform.skills.scan.threat_line': '[{kind}] línea {line}:',
  'platform.skills.title': 'Habilidades',
  'platform.skills.none_visible': 'Ninguna habilidad es visible para esta entidad.',
  'platform.skills.mark.invalid': '[inválida]',
  'platform.skills.mark.gated': '[restringida]',
  'platform.skills.drafts_pending': '{count, plural, one {# cambio preparado espera revisión} other {# cambios preparados esperan revisión}}: mnemosine skills drafts',
  'platform.skills.drafts.none': 'Ningún borrador de habilidad espera revisión.',
  'platform.skills.drafts.not_a_terminal': '{count, plural, one {# borrador de habilidad espera} other {# borradores de habilidad esperan}} revisión, pero stdin no es una terminal.',
  'platform.skills.drafts.run_in_terminal': 'Córrelo en una terminal para aprobar o rechazar uno por uno, o usa --json para la salida de máquina.',
  'platform.skills.drafts.approved': 'Aprobado y escrito: skills/{name}',
  'platform.skills.drafts.rejected': 'Rechazado.',
  'platform.skills.drafts.skipped': 'Omitido; sigue pendiente.',
  'platform.approvals.option_invalid': '--{flag} "{value}" no es válido; se espera uno de: {choices}',
  'platform.approvals.pattern_empty': 'El patrón está vacío; indica al menos uno de --kind, --max-amount, --provider, --operation',
  'platform.approvals.none': 'No hay políticas de aprobación.',
  'platform.approvals.list.by': 'por {user}',
  'platform.approvals.list.last_used': 'último uso {date}',
  'platform.approvals.granted': 'Política de aprobación concedida: {id} ({scope}, {mode})',
  'platform.approvals.pattern': 'patrón: {pattern}',
  'platform.approvals.always_warning': "Aviso: una política 'always' sigue activa hasta que se revoca. Lo que puede autorizar tiene un tope de {cap} que fija el piso (FLOOR_MAX_AUTO_POST = {floor}); nada puede subir ese límite.",
  'platform.approvals.revoked': 'Política de aprobación {id} revocada.',
  // ==== end of I8b · platform, part 2 ====
  // ==== I8b · run-time strings by key, family platform, status and prompt-size (MNE-001-855, issue #150) ====
  // Same keys, same order as en.ts; the plurals are ICU. Flags, variables, providers, models and counts are parameters.
  'platform.status.section.configuration': 'Configuración',
  'platform.status.section.database': 'Base de datos',
  'platform.status.section.providers': 'Proveedores',
  'platform.status.label.config_file': 'archivo de configuración',
  'platform.status.label.provider': 'proveedor',
  'platform.status.label.model': 'modelo',
  'platform.status.label.language': 'idioma',
  'platform.status.label.auto_post': 'registro automático',
  'platform.status.label.connection': 'conexión',
  'platform.status.label.rls': 'alcance RLS del despacho',
  'platform.status.no_config': '(ninguno: valores integrados)',
  'platform.status.thresholds': '{on, select, true {sí} other {no}}  confianza mínima {confidence}  monto máximo {max}',
  'platform.status.floor_cap': '(tope del piso {cap})',
  'platform.status.mark': '{ok, select, true {ok} other {FALLA}}',
  'platform.status.rls_state': '{active, select, true {activo} other {inactivo}}',
  'platform.status.probe.skipped': 'prueba omitida ({reason})',
  'platform.status.probe.ok': 'prueba ok {ms}ms',
  'platform.status.probe.failed': 'prueba FALLÓ [{category}] {detail}',
  'platform.status.probe.none': 'sin probar',
  'platform.status.redacted': 'Salida depurada: sin llaves, tokens ni rutas del directorio personal. Se puede compartir en tickets de soporte.',
  'platform.status.detail.reachable': 'accesible',
  'platform.status.detail.key_cmd_failed': 'api_key_cmd no produjo una credencial',
  'platform.status.detail.no_tenant': 'sin contexto de despacho (define --tenant o MNEMOSINE_TENANT para acotar por RLS)',
  'platform.status.detail.db_unreachable': 'omitido: base de datos inaccesible',
  'platform.prompt_size.title': 'Presupuesto del prompt (estimación sin conexión, ~4 caracteres/token)',
  'platform.prompt_size.system_blocks': 'Bloques del sistema',
  'platform.prompt_size.section.role': 'instrucciones del rol (estables)',
  'platform.prompt_size.section.docs': 'índice de documentos (estable)',
  'platform.prompt_size.section.chart': 'catálogo de cuentas (estable)',
  'platform.prompt_size.section.volatile': 'bloque volátil (entidad + fecha)',
  'platform.prompt_size.cached': '[en caché]',
  'platform.prompt_size.uncached': '[sin caché]',
  'platform.prompt_size.tools_title': 'Esquemas de herramientas ({shown} más grandes de {count}, de mayor a menor)',
  'platform.prompt_size.more_tools': '… {count, plural, one {# herramienta más} other {# herramientas más}}',
  'platform.prompt_size.all_tools': 'todas las herramientas ({count})',
  'platform.prompt_size.cached_prefix': 'en caché (herramientas + estable)',
  'platform.prompt_size.uncached_total': 'sin caché (volátil)',
  // ==== end of I8b · platform, status and prompt-size ====
  // ==== I8b · run-time strings by key, kernel line-spec (MNE-001-806, issue #150) ====
  'cli.line.pair_unreadable':
    'No se puede leer la línea "{spec}". Cada parte es clave=valor, y las partes van separadas por ";": --line "account=5100;qty=2;price=350.00;description=Text".',
  'cli.line.key_twice': 'La línea "{label}" da "{key}" dos veces (como "{first}" y como "{second}").',
  'cli.line.unknown_keys':
    '{count, plural, one {Clave desconocida} other {Claves desconocidas}} en --line: {unknown}. Claves conocidas: {known}.',
  'cli.line.same_field': 'La línea "{label}" da un mismo campo dos veces: "{first}" y "{second}" son la misma clave. Escribe sólo una.',
  'cli.line.legacy_comma':
    'Separar los pares de --line con "," está en desuso; sepáralos con ";" (account=5100;qty=1;price=1000;tax-amount=160). Las comas dejan de funcionar en {version}.',
  'cli.line.keys_heading': 'Claves que acepta --line (pares clave=valor separados por ";"; "_" y "-" son lo mismo):',
  // ==== end of I8b · line-spec ====
  // ==== W1 · the browser board (issue #117) ========================
  // Same keys, same order as en.ts. The Spanish is what the board shows by
  // default (src/gateway/app/messages.ts falls back to es).
  'web.app.title': 'Tablero del despacho',
  'web.app.skip_to_content': 'Saltar al contenido',
  'web.app.not_found': 'Esa pantalla no existe.',
  'web.session.sign_in': 'Iniciar sesión',
  'web.session.sign_out': 'Cerrar sesión',
  'web.session.sign_out_failed': 'No se confirmó el cierre de sesión: tu sesión puede seguir abierta. Inténtalo de nuevo.',
  'web.session.signed_out': 'No has iniciado sesión, o tu sesión terminó.',
  'web.session.no_access':
    'Tu cuenta no puede leer esto: le faltan los permisos accounts:read y journal_entries:read.',
  'web.session.signin_failed':
    'El inicio de sesión no terminó y no se guardó ninguna sesión. Inténtalo de nuevo.',
  'web.portfolio.title': 'Cartera del despacho',
  'web.portfolio.caption':
    'Entidades que puedes leer, su periodo en curso y el trabajo que espera a una persona',
  'web.portfolio.column.entity': 'Entidad',
  'web.portfolio.column.current_period': 'Periodo en curso',
  'web.portfolio.column.ended_open_periods': 'Periodos vencidos aún abiertos',
  'web.portfolio.column.pending_drafts': 'Borradores por revisar',
  'web.portfolio.column.pending_questions': 'Preguntas pendientes',
  'web.portfolio.no_calendar': 'sin calendario',
  'web.portfolio.inactive': 'inactiva',
  'web.portfolio.empty': 'Tu token no concede ninguna entidad que se pueda leer aquí.',
  'web.portfolio.not_evaluated': 'La preparación para el cierre no se evalúa en esta pantalla.',
  'web.portfolio.as_of': 'Fecha del servidor {date}',
  'web.portfolio.fetched': 'Leído a las {time}, hace {minutes} min',
  'web.portfolio.stale': 'La actualización de las {time} falló: estas cifras son de la última lectura buena.',
  'web.portfolio.omitted': 'Ids de entidad de tu token que no dieron fila: {count}',
  'web.portfolio.refresh': 'Actualizar',
  'web.portfolio.loading': 'Leyendo la cartera…',
  'web.portfolio.legend.title': 'Qué dicen los colores',
  'web.portfolio.legend.info': 'Azul: el periodo en curso está abierto o en cierre blando.',
  'web.portfolio.legend.balanced': 'Verde: el periodo en curso tiene cierre definitivo o está bloqueado.',
  'web.portfolio.legend.pending': 'Ámbar: hay trabajo esperando a una persona.',
  'web.portfolio.legend.neutral': 'Sin color: nada en espera, o todavía sin calendario.',
  'web.period_status.future': 'futuro',
  'web.period_status.open': 'abierto',
  'web.period_status.soft_close': 'cierre blando',
  'web.period_status.hard_close': 'cierre definitivo',
  'web.period_status.locked': 'bloqueado',
  'web.entity.back': 'Volver a la cartera',
  'web.entity.loading': 'Leyendo la entidad…',
  'web.entity.not_granted': 'Tu token no concede esta entidad: sus listas no se pueden leer aquí.',
  'web.entity.drafts': 'Borradores por revisar',
  'web.entity.drafts_limit': 'La API lista como mucho los 100 borradores más recientes.',
  'web.entity.questions': 'Preguntas pendientes',
  'web.entity.periods': 'Periodos fiscales',
  'web.entity.none': 'Ninguno.',
  'web.entity.column.date': 'Fecha',
  'web.entity.column.description': 'Descripción',
  'web.entity.column.confidence': 'Confianza',
  'web.entity.column.question': 'Pregunta',
  'web.entity.column.topic': 'Tema',
  'web.entity.column.period': 'Periodo',
  'web.entity.column.status': 'Estado',
  'web.entity.column.start': 'Inicio',
  'web.entity.column.end': 'Fin',
  'web.entity.verify': 'Las mismas listas en la terminal:',
  'web.error.upstream_unavailable': 'La API no responde en este momento.',
  'web.error.session_expired': 'Tu sesión terminó. Vuelve a iniciar sesión.',
  'web.error.unexpected': 'No se pudo leer la respuesta.',
  // ==== MNE-001-018 · the Anexo 24 migration leaves ====================
  'migration.file_unreadable': 'No se pudo leer el archivo «{file}».',
  'migration.subledger_not_array': '--subledger espera un arreglo JSON de documentos abiertos.',
  'migration.chart.confirm': '¿Crear {count} cuenta(s) en {entity}?',
  'migration.opening.confirm':
    '¿Postear la apertura del ejercicio {year} al {date} (Debe {debit} · Haber {credit})? ' +
    'El mayor no admite deshacer.',
  'migration.opening.confirm_draft':
    '¿Dejar en BORRADOR la apertura del ejercicio {year} al {date} (Debe {debit} · Haber {credit})? ' +
    'No entra al mayor hasta que la apliques con `entry post`.',
  'migration.check.as_of': 'Al {date} · {comparison}',
  // ---- MNE-001-419 (#621): what --chart refuses ----
  'migration.chart_option.other_rfc':
    'El catálogo de --chart es del RFC {fileRfc} y la entidad es {entityRfc}. No se usa: el catálogo de otro ' +
    'contribuyente no puede decir qué cuentas de esta entidad son de orden.',
  'migration.chart_option.not_importable':
    'El catálogo de --chart es uno que chart import no tomaría, así que no puede decir qué cuentas son de ' +
    'orden: {findings}. Corrige el archivo en el origen y vuelve a exportarlo.',
  'migration.chart_option.hierarchy_cycle':
    'La jerarquía del catálogo de --chart se muerde la cola: {rows}. chart import rechaza este archivo y la ' +
    'apertura también: corrige el SubCtaDe en el origen.',
  'migration.check.memorandum_inside_account':
    'El origen cuelga dinero de cuentas de orden (8xx) dentro de una cuenta del mayor, así que el saldo que esa ' +
    'cuenta declara incluye dinero que queda fuera del balance: {detail}. Cada cuenta va seguida de sus filas de ' +
    'orden, con el saldo que el origen declara, y de su neto, con el cargo en positivo. No se cotejó nada: una ' +
    'apertura que lleve ese dinero saldría igual al peso con dinero de cuentas de orden dentro del balance. ' +
    'Corrige la jerarquía en el catálogo de origen (SubCtaDe) y vuelve a exportar los dos archivos; ver {doctrine}.',
  // ---- MNE-001-456 (#621): the load leaves the memorandum accounts out ----
  'migration.opening.memorandum_excluded':
    '«{account}» es cuenta de orden (8xx), por su agrupador o porque cuelga de una, y el origen le declara ' +
    '{amount}. No recibe renglón en el asiento de apertura y queda fuera del mayor: guarda este saldo con los ' +
    'papeles de trabajo de la migración; ver {doctrine}.',
  'migration.opening.memorandum_in_ledger':
    '«{account}» es cuenta de orden (8xx), por su agrupador o porque cuelga de una, y ya existe en esta ' +
    'entidad como {type}. No recibe renglón en el asiento de apertura (el origen le declara {amount}), pero ' +
    'según la doctrina ({doctrine}) no debería estar en el mayor: revísala a mano.',
  'migration.opening.memorandum_inside_account':
    'El saldo que declara «{account}» incluye dinero de cuentas de orden (8xx) que cuelga dentro de ella y no ' +
    'suma cero ahí: {rows}, neto {net} con el cargo en positivo. No se carga nada: postear ese saldo metería ' +
    'dinero de cuentas de orden al balance, y postear menos haría fallar opening-balance check. Corrige la ' +
    'jerarquía en el catálogo de origen (SubCtaDe) y vuelve a exportar los dos archivos; ver {doctrine}.',
  'migration.opening.memorandum_document':
    'El documento «{document}» cuelga de «{account}», que es cuenta de orden (8xx) y no recibe renglón en el ' +
    'asiento de apertura. Una cuenta de orden no tiene detrás una cuenta por cobrar ni por pagar: quita el ' +
    'documento del archivo de --subledger, o corrige la cuenta en el origen; ver {doctrine}.',
  'migration.opening.unknown_account_chart_hint':
    'Si es cuenta de orden (8xx), pasa el catálogo de la misma migración con --chart <file>: la carga la deja ' +
    'fuera del asiento y la nombra ({doctrine}).',
  'migration.opening.memorandum_excluded_header':
    'Cuentas de orden fuera del asiento, con el saldo que declara el origen ({doctrine}):',
  // ---- MNE-001-946 (#1078): the IVA inside an open receivable of the opening ----
  'migration.opening.receivable_rate_invalid':
    '«{document}» trae ivaRate «{rate}». Se espera la TasaOCuota del CFDI (0.16, 0.08, 0) o «exento».',
  'migration.opening.receivable_rate_missing':
    '«{document}» de {counterparty} no dice su tasa de IVA (ivaRate). El IVA de una venta no cobrada se causa al ' +
    'cobrarla (LIVA art. 1-B): sin la tasa, la factura no lleva IVA que causar y lo que la apertura trae como no ' +
    'cobrado se quedaría ahí. Agrega ivaRate (0.16, 0.08, 0 o «exento»), o decide otra cosa en la política ' +
    'opening_receivable_iva.',
  'migration.opening.receivable_rate_assumed':
    '{count} documento(s) de clientes sin ivaRate entran a tasa 0 % (opening_receivable_iva = assume_zero_rate): ' +
    'no llevan IVA que causar al cobrarlos: {documents}.',
  'migration.opening.receivable_iva_no_role':
    'Las facturas de clientes traen {tax} de IVA no cobrado y ninguna cuenta tiene el rol «{role}». Cada cobro ' +
    'liberaría IVA que el mayor nunca aparcó. Apunta el rol a la cuenta de IVA trasladado no cobrado de la ' +
    'balanza (mnemosine account role set {role} <cuenta>). Un documento cuyo IVA ya había causado el sistema ' +
    'anterior dice "ivaPending": false: conserva su tasa, y no se aparca ni se libera nada por él.',
  'migration.opening.receivable_iva_not_parked':
    'Las facturas de clientes traen {tax} de IVA no cobrado y la apertura sólo pone {parked} en «{account}», la ' +
    'cuenta con el rol «{role}». Cada cobro liberaría IVA que el mayor nunca aparcó. Apunta el rol a la cuenta ' +
    'de IVA trasladado no cobrado de la balanza (mnemosine account role set {role} <cuenta>). Un documento ' +
    'cuyo IVA ya había causado el sistema anterior dice "ivaPending": false: conserva su tasa, y no se aparca ' +
    'ni se libera nada por él.',
  'migration.opening.receivable_iva_settled':
    '{count} documento(s) de clientes dicen "ivaPending": false, {tax} de IVA que el sistema anterior ya había ' +
    'causado: conservan su tasa, la apertura no aparca ese IVA, y cobrarlos no causa nada: {documents}.',
  // ---- end of MNE-001-946 ----
  // ---- MNE-001-865 (#1078): the origin of a balance in another currency, --foreign-balances ----
  'migration.foreign_balances_not_array':
    '--foreign-balances espera un arreglo JSON: un objeto por cuenta, con account, currency y foreignAmount.',
  'migration.opening.fx_origin_header': 'Saldos en otra moneda, con su origen (moneda × tipo = pesos):',
  'migration.opening.fx_twice': '"{account}" viene dos veces en --foreign-balances. Un saldo tiene un solo origen: corrige el archivo.',
  'migration.opening.fx_control_account':
    '"{account}" es una cuenta de control de clientes o de proveedores: su origen va en cada uno de sus ' +
    'documentos abiertos (--subledger), no en la cuenta.',
  'migration.opening.fx_no_balance':
    '--foreign-balances da un origen para "{account}", y la balanza no le da a esa cuenta saldo propio: no la ' +
    'declara, o su importe entero está en sus subcuentas. El origen va en la cuenta que lleva el saldo.',
  'migration.opening.fx_currency':
    '"{account}" dice que su saldo está en "{currency}". Se espera un código ISO 4217 distinto de la moneda ' +
    'funcional ({functional}), como USD o EUR: un saldo en {functional} no lleva origen.',
  'migration.opening.fx_amount':
    '"{account}" trae foreignAmount "{amount}". Se espera un importe positivo de {currency} con {decimals} ' +
    'decimales a lo más: el saldo en esa moneda, sea cual sea la naturaleza de la cuenta.',
  'migration.opening.fx_rate':
    'Ningún tipo de diez decimales convierte {foreign} {currency} en los {book} que trae "{account}", al ' +
    'centavo. Revisa el importe en la otra moneda contra el origen.',
  'migration.opening.fx_not_at_closing_rate':
    '"{account}" trae {book} por {foreign} {currency}, y al tipo del día del corte ({rate}, {source}, {date}) ' +
    'son {expected}: {gap} de diferencia. Con opening_fx_rate = closing_rate_at_cutoff el origen debió revaluar ' +
    'ese saldo en su cierre (NIF B-15). Revalúalo en el origen y vuelve a exportar la balanza, o responde ' +
    'implied_by_book_value para cargarlo al tipo que implican sus propias cifras. No se postea nada para cubrir ' +
    'la diferencia.',
  'migration.opening.fx_document_without_amount':
    '"{document}" está en {currency} y sólo dice sus {book} en la moneda funcional. Agrega su saldo en ' +
    '{currency} (foreignAmount), positivo: la factura nace en {currency}, y la revaluación del cierre necesita ' +
    'ese importe para verla.',
  'help.opening_balance.import.option.foreign_balances':
    'archivo JSON con los saldos en otra moneda, uno por cuenta: account, currency y foreignAmount; el tipo de ' +
    'cambio sigue la política opening_fx_rate',
  // ---- end of MNE-001-865 ----
  // ==== MNE-001-093 · help by key, pilot family `period` (issue #314) ====
  'help.period.description': 'Periodos contables: cuáles existen, en qué estado está cada uno y cómo abrir uno futuro',
  'help.period.list.description': 'Lista todos los periodos con su estado, sus fechas y la marca de vencido',
  'help.period.list.option.year': 'sólo los periodos de este ejercicio fiscal',
  'help.period.show.description':
    'Muestra un periodo: su estado, quién lo cerró, la lista de verificación con que se cerró y sus pólizas',
  'help.period.show.argument.name': 'nombre del periodo, AAAA-MM o id',
  'help.period.open.description': 'Abre un periodo futuro para poder capturar operaciones en él',
  'help.period.open.argument.name': 'nombre del periodo, AAAA-MM o id',
  'help.period.open.option.reason': 'por qué se abre; queda en el rastro de auditoría',
  'help.period.reopen.description':
    'Reabre un periodo cerrado para que una corrección se registre en el mes al que pertenece',
  'help.period.reopen.argument.name': 'nombre del periodo, AAAA-MM o id',
  // ==== MNE-001-093 · help by key, the families merged from main (issue #314) ====
  'help.tenant.description': 'Crea y lista los despachos (inquilinos) de esta instalación',
  'help.tenant.list.description': 'Lista los despachos de esta instalación, incluidos los archivados',
  'help.tenant.create.description': 'Crea el inquilino de un despacho nuevo, con su usuario de sistema',
  'help.tenant.create.argument.name': 'nombre del despacho',
  'help.tenant.create.option.subdomain': 'identificador único del despacho (si se omite, se deriva del nombre)',
  'help.tenant.create.option.json': 'salida en JSON',
  'help.user.description': 'Da de alta, lista y archiva los usuarios de un despacho, sin terminal',
  'help.user.list.description': 'Lista los usuarios del despacho, incluidos los archivados',
  'help.user.create.description': 'Da de alta un usuario con un rol del catálogo; la contraseña llega por stdin, por el entorno o por una pregunta oculta',
  'help.user.create.option.email': 'correo con el que el usuario entra',
  'help.user.create.option.role': 'rol de src/auth/roles.ts (owner, admin, controller, contador, revisor, auditor, viewer) o su alias',
  'help.user.create.option.password_stdin': 'lee la contraseña de stdin (nunca como argumento)',
  'help.user.create.option.json': 'salida en JSON',
  'help.user.archive.description': 'Archiva un usuario: ya no puede entrar, y nada de lo que hizo se borra',
  'help.user.archive.argument.email': 'correo del usuario que se archiva',
  'cli.rls_bypass.notice': 'Aviso: el rol «{role}» ignora row level security ({reason}); en esta sesión el aislamiento entre despachos depende sólo del código. Conecta como mnemosine_app (scripts/provision-roles.sql).',
  'help.account.role.sync.description': 'Apunta los roles de retención a las cuentas que elige withholding_accounts_layout y crea las que falten',
  'help.account.role.sync.option.dry_run': 'muestra el plan, sin escribir nada',
  // MNE-001-421 (#623): `receipt record` with no invoice records a customer advance.
  'help.receipt.record.description':
    'Registra dinero cobrado: contra una factura, liberando el IVA que retenía, o sin factura como anticipo de cliente',
  'help.receipt.record.argument.invoice':
    'folio o id de la factura; sin ella el dinero es un anticipo, y --customer dice quién lo pagó',
  'help.receipt.record.option.customer':
    'el cliente que pagó (número, nombre o id); obligatorio sin factura, y con ella debe ser el de la factura',
  'help.receipt.record.option.tax_rate':
    'tratamiento de IVA de un anticipo: 16, 8, 0, exempt (exento) o not-subject (no-objeto); sin factura es obligatorio, y con una declara el del excedente que deja --on-account; el IVA se causa al cobro',
  'help.receipt.record.option.on_account':
    'permite que el importe exceda el saldo de la factura: el excedente queda a cuenta como anticipo y causa su IVA al cobro (LIVA art. 1-B), a la tasa de --tax-rate o a la de la propia factura',
  // #611: the payer's side of the Anexo 24 payment node.
  'help.receipt.record.option.check_number':
    'número del cheque del cliente (con --method check); el XML de pólizas lo declara en el nodo Cheque',
  'help.receipt.record.option.payer_bank':
    'clave c_Banco (3 dígitos) del banco del que pagó el cliente; se valida contra la lista del SAT',
  'help.receipt.record.option.payer_account':
    'cuenta de la que pagó el cliente (en un cheque, la cuenta contra la que se giró); exige --payer-bank o --payer-foreign-bank',
  'help.receipt.record.option.payer_foreign_bank':
    'nombre completo del banco del cliente cuando es extranjero, en lugar de --payer-bank',
  // MNE-001-422 (#623): the leaf says which procedure of Apéndice 6 it covers.
  'help.receipt.apply.description':
    'Aplica el saldo a cuenta de un cobro a facturas: libera el IVA de las PPD, y un anticipo cancela el IVA que causó en vez de causarlo otra vez. Cubre el procedimiento A del Anexo 20, Apéndice 6 (la venta facturada completa); con el procedimiento B el anticipo pasa a ingresos por póliza',
  'help.receipt.apply.option.withholding':
    'lo que retuvo el cliente, que salda la factura junto con el efectivo: "isr:1000" o "iva:1066.67" (repetible); con varias facturas, "INV-2026-00042:isr:1000"',
  'help.receipt.apply.option.date':
    'día de la aplicación (AAAA-MM-DD), que fecha su asiento, la aplicación y el último cobro de la factura; por omisión, hoy en la zona horaria de la entidad',
  'help.receipt.unapply.option.date':
    'día de la desaplicación (AAAA-MM-DD), que fecha su asiento y la aplicación cerrada; por omisión, hoy en la zona horaria de la entidad',
  // MNE-001-509 (#701): the reversal states what happened to the money.
  'help.receipt.reverse.description':
    'Reversa un cobro cuyo dinero no se quedó, diciendo por qué: espeja cada asiento, reabre facturas y vuelve a aparcar el IVA',
  'help.receipt.reverse.option.cause':
    'qué pasó con el dinero: not_collected (nunca fue tuyo) o taken_back (llegó y te lo quitaron, como en un contracargo); sin ella, un cheque toma not_collected y cualquier otro método queda sin causa',
  // MNE-001-511 (#701): the cause of a reversal, stated afterwards.
  'help.receipt.cause.description': 'La causa de un cobro reversado: qué pasó con su dinero',
  'help.receipt.cause.record.description':
    'Declara la causa de un cobro que se reversó sin ella: se escribe una vez, queda auditada y no postea nada',
  'help.receipt.cause.record.argument.ref': 'número de cobro o id',
  'help.receipt.cause.record.option.cause':
    'qué pasó con el dinero: not_collected (nunca fue tuyo) o taken_back (llegó y te lo quitaron, como en un contracargo)',
  'help.receipt.cause.record.option.json': 'salida JSON',
  // MNE-001-605 (#809): the live allocation of a reversed receipt, closed by a person.
  'help.receipt.allocation.description': 'Las aplicaciones de un cobro a sus facturas',
  'help.receipt.allocation.close.description':
    'Cierra la aplicación viva que un cobro reversado aún tiene sobre una factura (ar check: orphan-application): con la fecha de la reversa, auditada, sin postear nada',
  'help.receipt.allocation.close.argument.ref': 'número de cobro o id del cobro reversado',
  'help.receipt.allocation.close.option.invoice': 'número o id de la factura que salda la aplicación viva',
  'help.receipt.allocation.close.option.reason': 'por qué se cierra: queda escrito en el rastro de auditoría',
  'help.receipt.allocation.close.option.json': 'salida JSON',
  'help.receipt.allocation.close.examples':
    '\nEjemplos:\n' +
    '  ar check nombró PMT-2026-00042 (reversed) → INV-2026-00051 116.00 en orphan-application; ver qué se cerraría:\n' +
    '    mnemosine receipt allocation close PMT-2026-00042 --invoice INV-2026-00051 --reason "Quedó viva tras su reversa" --dry-run\n' +
    '  Cerrarla; la reversa ya reabrió la factura, así que no postea nada:\n' +
    '    mnemosine receipt allocation close PMT-2026-00042 --invoice INV-2026-00051 --reason "Quedó viva tras su reversa"\n',
  // MNE-001-568 (#612): el rastro de un pago registrado, completado después.
  'help.payment.trace.description': 'El rastro de un pago registrado: su cheque, y la cuenta y el banco a donde fue el dinero',
  'help.payment.trace.record.description':
    'Completa los campos vacíos del rastro de un pago registrado con su evidencia: sólo campos vacíos, auditado, no postea nada',
  'help.payment.trace.record.argument.payment': 'número o id del pago',
  'help.payment.trace.record.option.check_number': 'número de cheque; sólo para un pago hecho con cheque',
  'help.payment.trace.record.option.to_account': 'cuenta que recibió el dinero (CtaDest de la póliza del SAT)',
  'help.payment.trace.record.option.to_bank': 'clave del banco destino en el catálogo c_Banco del SAT (3 dígitos)',
  'help.payment.trace.record.option.to_foreign_bank': 'nombre del banco destino cuando es extranjero',
  'help.payment.trace.record.option.bank': 'cuenta bancaria (nombre o id) de la que salió el pago; sólo una que postea a la cuenta del mayor que movió su asiento',
  'help.payment.trace.record.option.json': 'salida JSON',
  // MNE-001-570 (#612): el rastro de un cobro registrado, completado después.
  'help.receipt.trace.description': 'El rastro de un cobro registrado: el banco y la cuenta del cliente, su cheque y nuestra cuenta bancaria',
  'help.receipt.trace.record.description':
    'Completa los campos vacíos del rastro de un cobro registrado con su evidencia: sólo campos vacíos, auditado, no postea nada',
  'help.receipt.trace.record.argument.receipt': 'número o id del cobro',
  'help.receipt.trace.record.option.check_number': 'número de cheque; sólo para un cobro con cheque del cliente',
  'help.receipt.trace.record.option.payer_bank': 'clave c_Banco (3 dígitos) del banco del que pagó el cliente, o que emitió su cheque',
  'help.receipt.trace.record.option.payer_account': 'cuenta de la que pagó el cliente, o contra la que se giró su cheque',
  'help.receipt.trace.record.option.payer_foreign_bank': 'nombre del banco del cliente cuando es extranjero',
  'help.receipt.trace.record.option.bank': 'cuenta bancaria (nombre o id) a la que entró el dinero; sólo una que postea a la cuenta del mayor que movió su asiento',
  'help.receipt.trace.record.option.json': 'salida JSON',
  // MNE-001-498 (#695): el traspaso del saldo a cuenta de un cliente.
  'help.receipt.transfer.description': 'Un traspaso del saldo a cuenta de un cliente a otro cliente',
  'help.receipt.transfer.record.description':
    'Traspasa el saldo a cuenta de un cliente a otro cliente, según lo acordado: auditado, postea cargo y abono a anticipos de clientes, sin banco, ingreso ni IVA',
  'help.receipt.transfer.record.argument.ref': 'número o id del cobro cuyo saldo a cuenta se traspasa',
  'help.receipt.transfer.record.option.customer': 'el cliente que recibe el crédito (número, nombre o id)',
  'help.receipt.transfer.record.option.amount': 'importe a traspasar, a lo más el saldo a cuenta del cobro',
  'help.receipt.transfer.record.option.date':
    'el día acordado del traspaso (AAAA-MM-DD), que fecha su asiento; por omisión hoy en la zona horaria de la entidad',
  'help.receipt.transfer.record.option.json': 'salida JSON',
  'help.sat.download.description': 'Descarga masiva de CFDI del SAT, y el censo contra lo contabilizado',
  'help.sat.download.reconcile.description':
    'Lee el censo del SAT de un mes contra lo contabilizado: lo que falta traer, lo que se trajo y no se contabilizó, lo que el SAT canceló y los libros aún llevan, y lo que los libros llevan y el SAT no lista. Lee el censo que cargó `ingest --kind zip|metadata`; no sale al SAT. Sale con 4 cuando el mes no puede darse por completo',
  'help.sat.download.reconcile.option.period': 'mes a conciliar, como AAAA-MM',
  'sat.reconcile.bad_period': 'El periodo debe ser un mes como AAAA-MM, y "{value}" no lo es.',
  'sat.reconcile.summary':
    '{period}: {matched} cuadran · {fetch} por traer · {post} por contabilizar · {cancelled} cancelados en el SAT pero contabilizados · {surplus} contabilizados que no están en el censo ({cancelledUnbooked} cancelados y nunca contabilizados: no son faltante).',
  'sat.reconcile.not_loaded':
    'Ningún censo de CFDI {direction} cubre este mes: no está cargado, que no es lo mismo que no haber nada {direction}. Cárgalo con `ingest --kind metadata`.',
  'help.closing.fx.description': 'La moneda extranjera en el cierre',
  'help.closing.fx.revalue.description':
    'Revalúa las cuentas por cobrar, por pagar y los bancos en moneda extranjera al tipo de cierre, y lo revierte el día 1 del periodo siguiente. Va después del cierre suave; una corrida posterior postea sólo lo que se movió desde entonces',
  'help.closing.fx.revalue.argument.period': 'periodo a revaluar: 2026-08, su id o parte de su nombre',

  'closing.fx.revalue.already_run':
    '{period} ya se revaluó (corrida {sequence}) y nada se ha movido desde entonces; no se posteó nada otra vez.',
  'closing.fx.revalue.summary':
    '{period} a {rates} · utilidad {gain} · pérdida {loss} · se revierte el {reversalDate}',
  'closing.fx.revalue.no_foreign_balance': 'sin saldos en moneda extranjera',
  'closing.fx.revalue.supplement':
    'Corrida complementaria {sequence}: la diferencia es sólo lo que se movió desde las corridas anteriores de este periodo.',
  'closing.fx.revalue.dry_run': 'Marcha seca: el mayor no se tocó.',
  'closing.fx.revalue.nothing': 'Nada que revaluar: el mayor no se tocó.',
  'closing.fx.revalue.confirm':
    '¿Posteo la revaluación de {period} (utilidad {gain}, pérdida {loss}) y su espejo el {reversalDate}? El mayor no admite deshacer.',
  'closing.fx.revalue.aborted': 'No se posteó nada.',
  'closing.fx.revalue.aborted_no_tty':
    'No se posteó nada: no hay terminal donde confirmar. Añade -y, o --dry-run para verlo antes.',
  'closing.fx.revalue.posted': '✔ {entry} el {closingDate}, revertida por {reversal} el {reversalDate}.',
  'help.bill.rule.description':
    'Reglas de procesamiento del despacho: con qué se clasifica un CFDI recibido sin que intervenga el modelo',
  'help.bill.rule.create.description':
    'Crea una regla de procesamiento (condiciones → acciones) que aplicará la próxima ingesta',
  'help.bill.rule.create.option.name': 'nombre de la regla; aparece en el rastro de cada CFDI que decide',
  'help.bill.rule.create.option.when': 'repetible; deben cumplirse todas: "<campo> <operador> <valor>"',
  'help.bill.rule.create.option.then': 'repetible: "<acción>=<valor>", p. ej. set_account=6100',
  'help.bill.rule.create.option.type': 'tipo de regla: {types}',
  'help.bill.rule.create.option.priority':
    'la de menor número se evalúa primero; una coincidencia posterior prevalece sobre una anterior',
  'help.bill.rule.create.option.description': 'por qué el despacho conserva esta regla',
  'help.bill.rule.create.option.dry_run': 'valida y muestra la regla; no escribe nada',
  'help.bill.rule.create.option.json': 'salida en JSON',
  'help.bill.rule.list.description':
    'Lista las reglas de procesamiento en orden de evaluación, con cuántas veces se aplicó cada una',
  'help.bill.rule.list.option.type': 'sólo este tipo de regla: {types}',
  'help.pay_run.description':
    'Corridas de nómina de un periodo de pago: crear, calcular de bruto a neto, aprobar y contabilizar la póliza',
  'help.pay_run.create.description':
    'Crea una corrida en borrador sobre un periodo de pago; el ejercicio fiscal se toma del periodo, ' +
    'y un periodo lleva una sola corrida ordinaria (tipo regular)',
  'help.pay_run.create.option.period': 'periodo de pago de la entidad activa (su id)',
  'help.pay_run.create.option.type': 'tipo de corrida: {types}',
  'help.pay_run.calculate.description':
    'Calcula de bruto a neto a cada empleado del archivo de insumos y totaliza la corrida; ' +
    'una corrida sin aprobar se puede volver a calcular, y sus recibos se rehacen',
  'help.pay_run.calculate.argument.id': 'corrida de nómina por calcular',
  'help.pay_run.calculate.option.file': 'JSON con los insumos de los empleados: un arreglo, o {shape}',
  'help.pay_run.approve.description':
    'Aprueba una corrida calculada: sella sus totales y registra el pasivo patronal; es irreversible',
  'help.pay_run.approve.argument.id': 'corrida calculada por aprobar',
  'help.pay_run.post.description':
    'Arma la póliza de nómina de una corrida aprobada y la deja en borrador para `mnemosine review`; ' +
    'con --post la contabiliza de inmediato',
  'help.pay_run.post.argument.id': 'corrida aprobada cuya póliza se arma',
  'help.pay_run.post.option.post':
    'contabiliza la póliza en el mayor de inmediato, en lugar de dejarla en borrador para revisión',
  'help.pay_schedule.description':
    'Calendarios de nómina de la entidad: la frecuencia y las fechas que siguen sus periodos de pago',
  'help.pay_schedule.create.description':
    'Crea un calendario de nómina con su frecuencia, el inicio del primer periodo y la regla del día de pago',
  'help.pay_schedule.create.option.name': 'nombre del calendario, como lo conoce el contador',
  'help.pay_schedule.create.option.frequency': 'cada cuánto paga: {frequencies}',
  'help.pay_schedule.create.option.country': 'país de la nómina del calendario',
  'help.pay_schedule.create.option.first_start': 'primer día del primer periodo (AAAA-MM-DD)',
  'help.pay_schedule.create.option.pay_day_offset': 'días después del fin de cada periodo en que se paga (0 por omisión)',
  'help.pay_schedule.list.description': 'Lista los calendarios de nómina de la entidad con su frecuencia y sus empleados',
  'help.pay_schedule.list.option.all': 'incluye los calendarios inactivos',
  'help.pay_period.description': 'Periodos de nómina de la entidad: crear los siguientes de un calendario y listarlos',
  'help.pay_period.create.description':
    'Crea los siguientes periodos de un calendario, después del último; un periodo que ya existe no se vuelve a escribir',
  'help.pay_period.create.option.schedule': 'calendario de nómina de la entidad (su id)',
  'help.pay_period.create.option.count': 'cuántos periodos crear, de 1 a {max}',
  'help.pay_period.list.description': 'Lista los periodos de nómina de la entidad con estatus, fecha de pago y ejercicio',
  'help.pay_period.list.option.status': 'sólo los periodos en este estatus: {states}',
  'help.pay_period.list.option.year': 'sólo los periodos de este ejercicio (el año de la fecha de pago)',
  'help.payslip.description': 'Recibos de una corrida: listarlos y ver uno con sus renglones',
  'help.payslip.list.description':
    'Lista los recibos de una corrida con bruto, neto y estatus de timbre; sin identificadores fiscales',
  'help.payslip.list.option.run': 'corrida cuyos recibos se listan (obligatoria)',
  'help.payslip.show.description':
    'Muestra un recibo: los totales de bruto a neto y cada percepción, deducción e impuesto',
  'help.payslip.show.argument.id': 'id del recibo (de `payslip list --run`)',
  'help.payslip.show.option.redacted': 'oculta por completo RFC, CURP y NSS, para una pantalla compartida',
  'help.imss.description': 'Obligaciones del patrón ante el IMSS: la cédula mensual de cotejo de cuotas',
  'help.imss.sua.description':
    'La cédula de cotejo de las cuotas del IMSS y del INFONAVIT de un mes contra el pasivo patronal. No se importa al SUA',
  'help.imss.sua.export.description':
    'Arma la cédula de cotejo de las cuotas del IMSS y del INFONAVIT de un mes con los recibos aprobados, cotejada contra el pasivo patronal. No se importa al SUA: su layout oficial de importación aún no está en este sistema',
  'help.imss.sua.export.option.period': 'mes de la cédula (AAAA-MM); la cédula es mensual',
  'help.imss.sua.export.option.output': 'escribe la cédula de cotejo en esta ruta (sin ella, el archivo sale por stdout)',
  'help.imss.sua.export.option.yes': 'sobrescribe el archivo de -o si ya existe',
  'help.imss.sua.export.option.dry_run': 'arma y coteja el archivo sin escribirlo ni registrar la declaración',
  // ==== MNE-001-092 · help by key, the close and control families (issue #314) ====
  'help.close.description': 'Cierre de mes: revisa lo que falta y cierra el periodo',
  'help.close.option.period':
    'Periodo a cerrar: 2026-08, su id o una parte inequívoca de su nombre (por omisión, el abierto más antiguo)',
  'help.close.option.list': 'Lista los periodos que se pueden cerrar y termina',
  'help.close.option.check': 'Sólo revisa si está listo; nunca cierra',
  'help.close.option.hard': 'Cierre definitivo (irreversible) en vez de cierre blando',
  'help.close.option.reason': 'por qué se cierra ahora; queda en la bitácora de auditoría',
  'help.close.option.json': 'salida JSON para scripts',
  'help.closing.description': 'El cierre como proceso: conducirlo, leerlo y entregar el expediente que lo prueba',
  'help.closing.preview.description':
    'Gemelo de sólo lectura del inicio del cierre: dice si el periodo puede entrar a cierre y qué falta',
  'help.closing.preview.argument.period':
    'periodo abierto: 2026-07, su id o parte de su nombre (por omisión, el abierto más antiguo)',
  'help.closing.check.description':
    'Corre el catálogo de verificaciones del cierre, o sólo las nombradas; --check sin valor lista los nombres',
  'help.closing.check.option.check': 'códigos de verificación separados por comas; sin valor, imprime los disponibles',
  'help.closing.check.option.period':
    'periodo a verificar: 2026-07, su id o parte de su nombre (por omisión, el abierto más antiguo)',
  'help.closing.explain.description':
    'Imprime los renglones que fallan en una verificación (ids, importes, fechas) y el comando exacto que lo corrige',
  'help.closing.explain.argument.code': 'código de verificación, uno de: {codes}',
  'help.closing.explain.option.limit': 'máximo de renglones con falla a imprimir',
  'help.closing.explain.option.period':
    'periodo a explicar: 2026-07, su id o parte de su nombre (por omisión, el abierto más antiguo)',
  'help.closing.run.description':
    'Conduce el cierre: provisiona, amortiza, deprecia, revalúa los saldos en moneda extranjera, verifica la lista de cierre, hace el cierre blando y el definitivo, en ese orden',
  'help.closing.run.argument.period':
    'periodo abierto: 2026-07, su id o parte de su nombre (por omisión, el abierto más antiguo)',
  'help.closing.run.option.stop_at': 'se detiene ANTES de este paso: {steps}',
  'help.closing.run.option.resume':
    'continúa la corrida abierta de este periodo; cada paso vuelve a correr y sólo contabiliza lo que falta',
  'help.closing.pack.description':
    'El expediente de un cierre: generarlo y comprobar que sus cifras se siguen reproduciendo',
  'help.closing.pack.generate.description':
    'Sella las cifras del periodo en un expediente que un tercero puede volver a correr',
  'help.closing.pack.generate.argument.period':
    'nombre del periodo, AAAA-MM o id, en cualquier estado (por omisión, el cerrado más reciente)',
  'help.closing.pack.generate.option.output':
    'escribe el expediente en esta ruta (closing_packs guarda su propia copia)',
  'help.closing.pack.verify.description':
    'Vuelve a correr un expediente contra los libros: si se emitió aquí, si sus cifras se reproducen y qué se movió exactamente',
  'help.closing.pack.verify.argument.file': 'el expediente a comprobar',
  'help.year.description': 'Ejercicios fiscales: el calendario en el que una entidad lleva sus libros',
  'help.year.list.description': 'Lista los ejercicios fiscales de la entidad con su estado y el avance de su cierre',
  'help.year.show.description': 'Muestra un ejercicio fiscal con cada uno de sus periodos y su estado',
  'help.year.show.argument.year': 'año de cuatro dígitos, p. ej. 2026',
  'help.year.create.description':
    'Crea un ejercicio fiscal: sus doce periodos mensuales y el periodo de ajustes de cierre (13)',
  'help.year.create.argument.year': 'año de cuatro dígitos, p. ej. 2027; un ejercicio que no empieza en enero se nombra por el año en que termina',
  'help.year.create.option.dry_run': 'muestra el calendario que se crearía y los saldos iniciales que arrastraría; no escribe nada',
  'help.year.create.option.json': 'salida JSON',
  // MNE-001-645 (#594): the carry for a year that was created without opening balances.
  'help.year.carry_forward.description': 'El arrastre de saldos hacia un ejercicio fiscal',
  'help.year.carry_forward.run.description':
    'Arrastra los saldos finales del ejercicio sellado anterior al primer periodo de un ejercicio fiscal que se creó sin ellos; una segunda corrida no cambia nada',
  'help.year.carry_forward.run.argument.year': 'el ejercicio fiscal que recibe los saldos iniciales, p. ej. 2028',
  'help.year.carry_forward.run.option.dry_run':
    'corre el arrastre y lo deshace: muestra cada saldo inicial que corregiría; no escribe nada',
  'help.year.carry_forward.run.option.json': 'salida JSON',
  'help.year.carry_forward.run.examples':
    '\nEjemplos:\n' +
    '  2027 se selló antes de que existiera 2028, y January 2028 abre en ceros; ver qué se corregiría:\n' +
    '    mnemosine year carry-forward run 2028 --dry-run\n' +
    '  Corregirlo. No se crea ni se edita ninguna póliza, y correrlo otra vez no cambia nada:\n' +
    '    mnemosine year carry-forward run 2028\n',
  'help.chart.description': 'Catálogo de cuentas: traer el catálogo de un despacho',
  'help.chart.import.description':
    'Importa un XML CatalogoCuentas del Anexo 24, conservando los códigos y la jerarquía del despacho',
  'help.chart.import.option.partial': 'escribe aunque queden renglones fuera (por omisión: todo o nada)',
  'help.chart.import.option.reason': 'por qué se importa el catálogo; va a la bitácora de auditoría',
  'help.opening_balance.description':
    'Saldos iniciales migrados de la balanza de comprobación del Anexo 24 del sistema anterior',
  'help.opening_balance.import.description':
    'Contabiliza la póliza de apertura desde un XML BalanzaComprobacion del Anexo 24, el día siguiente a su corte -- irreversible',
  'help.opening_balance.import.option.subledger':
    'arreglo JSON con los documentos abiertos de las cuentas de control de clientes y proveedores',
  'help.opening_balance.import.option.chart':
    'el XML CatalogoCuentas de la misma migración: sus cuentas de orden (8xx) quedan fuera del asiento, ' +
    'nombradas con el saldo del origen',
  'help.opening_balance.import.option.reason': 'por qué se carga la apertura; va a la bitácora de auditoría',
  'help.opening_balance.check.description':
    'Compara la balanza de origen contra el mayor en el día de apertura, al peso; sale con 4 si difieren',
  'help.opening_balance.check.option.chart':
    'el XML CatalogoCuentas de la misma migración: sus cuentas de orden (8xx) quedan fuera del cuadre, ' +
    'nombradas con el saldo del origen',
  'help.ar.description':
    'Controles de cuentas por cobrar: concilia el auxiliar contra la cuenta de control y corre diagnósticos por nombre',
  'help.ar.reconcile.description':
    'Auxiliar (facturas abiertas − notas de crédito sin aplicar) contra la cuenta de control de cxc, nombrando las pólizas manuales',
  'help.ar.reconcile.option.strict': 'sale con 4 ante cualquier diferencia, por corta que sea la lista de sospechosos',
  'ar.check.cross_party_application.found':
    'el dinero de un cliente salda la factura de otro: revísalo; no se bloquea nada',
  'ar.check.cross_party_application.none': 'ninguna',
  'ar.check.orphan_application.found':
    'la aplicación de un cobro muerto sigue contando como cobrada, así que el siguiente cobro de su factura no libera su IVA. ' +
    'En un cobro reversado la reversa ya reabrió la factura y reflejó sus pólizas, así que sólo falta cerrar la fila: ' +
    'ciérrala con `receipt allocation close <cobro> --invoice <factura> --reason "<por qué>"`, que no postea nada, ' +
    'antes de volver a cobrar esa factura. En un cobro anulado o fallido, repórtala',
  'ar.check.orphan_application.none': 'ninguna',
  'ledger.check.year_sweep.found':
    'posteada en {period} el {posted}, después de que {sealed} barrió el ejercicio el {sealed_at}: {accounts} ya no cuadran con ese barrido. Cierra {sealed} otra vez (period reopen y después close dos veces), o reversa la póliza',
  'help.ar.check.description':
    'Diagnósticos de cuentas por cobrar por nombre; `--check` sin valor los lista, `--check a,b` elige',
  'help.ar.check.option.check': 'diagnósticos a correr, separados por comas; --check sin valor lista la batería',
  'help.ar.check.option.strict': 'sale con 4 también ante avisos, no sólo ante hallazgos bloqueantes',
  'help.ap.description':
    'Controles de cuentas por pagar: concilia el auxiliar de proveedores contra la cuenta de control y corre las verificaciones por nombre',
  'help.ap.reconcile.description':
    'Auxiliar de proveedores (facturas abiertas) contra la cuenta de control de cxp, nombrando las partidas en conciliación',
  'help.ap.reconcile.option.as_of': 'fecha de corte de los dos lados de la conciliación (AAAA-MM-DD; por omisión, hoy)',
  'help.ap.reconcile.option.explain': 'explica en prosa cada partida en conciliación, no sólo la tabla',
  'help.ap.check.description':
    'Verificaciones de cuentas por pagar por nombre; `--check` sin valor las lista, `--check a,b` elige',
  'help.ap.check.option.check': 'verificaciones a correr, separadas por comas; --check sin valor lista la batería',
  'ap.check.title': 'Verificaciones de CxP',
  'ap.check.cancelled_cfdi_open.found':
    'facturas de proveedor abiertas cuyo CFDI recibido el SAT reporta cancelado: detén el pago hasta que el proveedor mande el CFDI que lo sustituye; ' +
    'qué significa para la deducción y el IVA lo decide el contador, y no se revirtió nada',
  'ap.check.cancelled_cfdi_open.none': 'ninguna',
  'ap.check.bill_line': '{bill} · {vendor} · {uuid} · debe {amount} {currency} · marcada el {noted}',
  'ap.check.cancelled_cfdi_paid.found':
    'facturas de proveedor pagadas cuyo CFDI recibido el SAT reporta cancelado: su deducción y su IVA acreditable descansan en un CFDI que ya no vale; ' +
    'pide al proveedor el CFDI que lo sustituye; si hay que corregir lo ya declarado lo decide el contador, y no se revirtió nada',
  'ap.check.cancelled_cfdi_paid.none': 'ninguna',
  'ap.check.paid_bill_line': '{bill} · {vendor} · {uuid} · pagó {amount} {currency} · marcada el {noted}',
  'ap.check.summary':
    '{blocking, plural, one {# bloqueante} other {# bloqueantes}} · {warnings, plural, one {# aviso} other {# avisos}}',
  'help.cashflow.description':
    'Estado de flujos de efectivo (NIF B-2 / ASC 230): armarlo y cuadrarlo contra el efectivo real',
  'help.cashflow.generate.description':
    'Arma el estado de flujos de efectivo de un periodo, con su cuadre contra el efectivo real',
  'help.cashflow.generate.option.method':
    'método con el que se arma el estado (por omisión, la política `flujo_efectivo_metodo`)',
  'help.cashflow.generate.option.gross':
    'presenta cobros y pagos brutos en vez de netos (NIF B-2 §40 / ASC 230-10-45-7); se rechaza con su razón — estos libros no lo sostienen',
  'help.cashflow.reconcile.description':
    'Concilia el estado de flujos de efectivo derivado contra el movimiento real de efectivo y equivalentes, e imprime el residuo en vez de absorberlo',
  'help.cashflow.reconcile.option.show_candidates':
    'lista los renglones de póliza que más probablemente explican el residuo (sospechosos, no un veredicto)',
  'help.depreciation.description': 'La corrida mensual de depreciación: calcularla, revisarla y luego contabilizarla',
  'help.depreciation.run.description':
    'Calcula la corrida del periodo y la muestra activo por activo — no escribe ni contabiliza nada',
  'help.depreciation.run.option.period': 'periodo a calcular: 2026-08 o cualquier parte inequívoca de su nombre',
  'help.depreciation.run.option.book': 'el libro de depreciación que crees estar corriendo; se contrasta con el panel',
  'help.depreciation.run.option.by': 'detalle o resumen: {dimensions} (asset es el detalle por activo)',
  'help.depreciation.post.description':
    'Contabiliza la corrida del periodo en el mayor — una póliza por activo, irreversible',
  'help.depreciation.post.option.period': 'periodo a contabilizar: 2026-08 o cualquier parte inequívoca de su nombre',
  'help.depreciation.post.option.book':
    'el libro de depreciación que crees estar contabilizando; se contrasta con el panel',
  'help.depreciation.post.option.file':
    'el plan aprobado (JSON de `depreciation run --format json`); se niega si las cifras cambiaron',
  'help.filing.description': 'Declaraciones de la entidad: los papeles de trabajo que las respaldan, y el registro de las presentadas',
  'help.filing.workpaper.description': 'El papel de trabajo auditable del mes, renglón por renglón',
  'help.filing.workpaper.generate.description':
    'Genera el papel de trabajo del mes: IVA e ISR provisional, centavos y pesos, con las pólizas de cada renglón',
  'help.filing.workpaper.generate.option.period': 'mes a calcular (la declaración es mensual)',
  'help.filing.workpaper.generate.option.form': 'qué cálculo incluir',
  'help.filing.workpaper.generate.option.ptu_paid': 'PTU pagada en el ejercicio (ISR), la captura una persona',
  'help.filing.workpaper.generate.option.prior_provisional':
    'ISR provisional ya pagado en el ejercicio (ISR), lo captura una persona',
  'help.filing.workpaper.generate.option.prior_balance':
    'saldo a favor de periodos anteriores (IVA) en lugar del que dan las declaraciones registradas con `filing record`; pide --prior-balance-reason',
  'help.filing.workpaper.generate.option.prior_balance_reason': 'por qué se sobrescribe el saldo a favor; se muestra en su renglón',
  'help.filing.workpaper.generate.footer':
    'Esto calcula el papel. NO presenta nada: una persona lo revisa y declara en el portal del SAT.\n' +
    '\nEjemplos:\n' +
    '  El IVA y el ISR del mes con sus dos columnas y las pólizas de cada renglón:\n' +
    '    mnemosine filing workpaper generate --period 2026-05\n' +
    '  Sólo el IVA, el papel completo (con las pólizas) como JSON en un archivo:\n' +
    '    mnemosine filing workpaper generate --period 2026-05 --form iva --json -o papel-2026-05.json\n' +
    '  El ISR con la PTU pagada en el ejercicio y los pagos provisionales ya hechos:\n' +
    '    mnemosine filing workpaper generate --period 2026-05 --form isr --ptu-paid 24000 --prior-provisional 15000.40\n' +
    '  El IVA con un saldo a favor que da una persona en lugar del que dan las declaraciones presentadas:\n' +
    '    mnemosine filing workpaper generate --period 2026-05 --form iva --prior-balance 3000 --prior-balance-reason "declaración anterior al sistema"\n' +
    '  El IVA de mayo acreditando lo retenido a proveedores en abril, enterado con la declaración de ese acuse:\n' +
    '    mnemosine filing workpaper generate --period 2026-05 --form iva --withheld-vat-remitted 2026-04:100200300',
  'filing.workpaper.period_invalid': '--period "{value}" no es un mes: usa AAAA-MM (por ejemplo 2026-05).',
  'filing.workpaper.form_invalid': '--form "{value}" no se conoce: usa iva, isr o all.',
  'filing.workpaper.label_blocks': 'BLOQUEA',
  'filing.workpaper.label_warning': 'aviso',
  'filing.workpaper.not_a_filing': 'Este papel no es una declaración: no se envió nada al SAT.',
  'filing.workpaper.more_entries': '+{count} más',
  'filing.workpaper.prior_balance_override_incomplete':
    'Sobrescribir el saldo a favor de periodos anteriores pide el importe y su motivo, los dos (--prior-balance y --prior-balance-reason).',
  // ==== MNE-001-909 · the IVA withheld to a vendor is credited after its remittance (issue #1075) ====
  'help.filing.workpaper.generate.option.withheld_vat_remitted':
    'IVA retenido a proveedores en el mes anterior, que esta declaración acredita (IVA): ese mes y el acuse de la declaración que lo enteró',
  'filing.workpaper.withheld_vat.remittance_invalid':
    '--withheld-vat-remitted "{value}" no es un entero: da el mes en que se retuvo el IVA y el acuse de la declaración que lo enteró, como AAAA-MM:acuse, con un solo acuse para el mes.',
  'filing.workpaper.withheld_vat.remittance_other_month':
    'El IVA retenido en {period} se acredita en el papel de {belongs} y en ningún otro: se entera con la declaración de {period} (LIVA art. 1o.-A) y se acredita en la declaración mensual que le sigue (art. 5o. fr. IV). El papel de {month} sólo recibe --withheld-vat-remitted {before}:<acuse>.',
  'filing.workpaper.withheld_vat.remittance_not_asked':
    'Con withheld_vat_credit_month = payment_month el papel acredita el IVA retenido en el mes de su pago y no recibe enteros: quita --withheld-vat-remitted, o contesta after_remittance en el panel.',
  'filing.workpaper.withheld_vat.finding_awaiting':
    'Los pagos de este mes traen {amount} de IVA retenido a proveedores ({bills}). El papel lo deja fuera del IVA acreditable: se entera con la declaración de este mes (LIVA art. 1o.-A) y se acredita en la siguiente (art. 5o. fr. IV; withheld_vat_credit_month = after_remittance). Acredítalo en el papel de {next}, y en ningún otro, con --withheld-vat-remitted {period}:<acuse>.',
  'filing.workpaper.withheld_vat.finding_not_credited':
    '{amount} de IVA retenido a proveedores en {period} ({bills}) no se acredita: no se declaró su entero. Se acredita en este papel, el de {month}, y en ningún otro (LIVA art. 5o. fr. IV): una vez enterado, genera este papel otra vez con --withheld-vat-remitted {period}:<acuse>. Si la declaración de {month} ya se presentó, el acreditamiento va en una complementaria de {month} (CFF art. 32).',
  'filing.workpaper.withheld_vat.finding_credited':
    '{amount} de IVA retenido a proveedores en {period} ({bills}) se acredita en este papel, declarado como enterado con el acuse {acknowledgement} (LIVA art. 5o. fr. IV). El acuse se imprime como se escribió: el sistema no lo comprobó, ni el importe enterado, así que compara {amount} con lo que se pagó.',
  'filing.workpaper.withheld_vat.finding_nothing_withheld':
    'Ningún IVA retenido a proveedores cuenta en {period}: --withheld-vat-remitted {period}:{acknowledgement} no acredita nada.',
  // ==== end of MNE-001-909 ====
  // ==== MNE-001-577 · filing record (issue #308, part 3/3) ====
  'help.filing.record.description':
    'Registra una declaración mensual de IVA ya presentada en el portal del SAT: su acuse, lo que quedó a cargo o a favor, su pago y los saldos que acreditó',
  'help.filing.record.option.form': 'qué declaración es: {forms} (el IVA mensual)',
  'help.filing.record.option.period': 'mes que cubre la declaración',
  'help.filing.record.option.filed_on': 'día en que se presentó (AAAA-MM-DD), después de que termina su mes',
  'help.filing.record.option.acuse': 'número de operación del acuse: así nombra el registro a esta declaración',
  'help.filing.record.option.capture_line': 'línea de captura del pago, cuando la declaración tiene algo que pagar',
  'help.filing.record.option.payable': 'importe a cargo que dejó la declaración, hasta dos decimales (0 para una declaración en ceros)',
  'help.filing.record.option.in_favor': 'saldo a favor que dejó la declaración, hasta dos decimales; nunca junto con --payable',
  'help.filing.record.option.paid': 'lo que se pagó con la línea de captura; va con --paid-on',
  'help.filing.record.option.paid_on': 'día en que se pagó (AAAA-MM-DD), el de la presentación o después; va con --paid',
  'help.filing.record.option.credit':
    'un saldo a favor anterior que esta declaración acreditó (LIVA art. 6), como el acuse de la declaración que lo dejó y el importe; repítela por cada uno',
  'help.filing.record.footer':
    'Esto registra una declaración que una persona ya presentó. No envía nada al SAT, y una declaración registrada nunca se edita: cada declaración presentada es un renglón nuevo.\n' +
    'Una complementaria se registra con `mnemosine filing correct`.\n' +
    '\nEjemplos:\n' +
    '  Ver el renglón que dejaría la declaración de julio, con su saldo a favor, sin escribir nada:\n' +
    '    mnemosine filing record --form iva --period 2026-07 --filed-on 2026-08-14 --acuse OP-0701 --in-favor 5000.00 --dry-run\n' +
    '  Agosto: 8,000.00 de IVA menos 3,000.00 acreditados de julio, 5,000.00 a cargo pagados al día siguiente:\n' +
    '    mnemosine filing record --form iva --period 2026-08 --filed-on 2026-09-15 --acuse OP-0801 --capture-line LC-0801 --payable 5000.00 --paid 5000.00 --paid-on 2026-09-16 --credit OP-0701:3000.00 --json',
  'filing.record.form_invalid': '--form "{value}" no es una declaración que este comando registre: usa {forms}. El ISR provisional todavía no se registra. No se escribió nada.',
  'filing.record.period_invalid': '--period "{value}" no es un mes: usa AAAA-MM (por ejemplo 2026-08). No se escribió nada.',
  'filing.record.date_invalid': '{flag} "{value}" no es un día real: usa AAAA-MM-DD (por ejemplo 2026-09-15). No se escribió nada.',
  'filing.record.acuse_required': 'Falta --acuse: el número de operación del acuse es como el registro nombra a una declaración. No se escribió nada.',
  'filing.record.capture_line_blank': '--capture-line está en blanco: dala, o déjala fuera cuando la declaración no tiene nada que pagar. No se escribió nada.',
  'filing.record.result_required': 'Di qué dejó la declaración: --payable <importe> o --in-favor <importe> (--payable 0 para una declaración en ceros). No se escribió nada.',
  'filing.record.result_both': 'Una declaración deja un importe a cargo o un saldo a favor, nunca los dos: da --payable o --in-favor, no ambos. No se escribió nada.',
  'filing.record.amount_invalid': '{flag} "{value}" no es un importe: usa cero o más, con a lo más dos decimales y sin separador de miles (por ejemplo 5000.00). No se escribió nada.',
  'filing.record.payment_incomplete': 'Falta {missing}: un pago dice lo que se pagó (--paid) y el día (--paid-on). No se escribió nada.',
  'filing.record.credit_invalid': '--credit "{value}" no es válido: usa <acuse>:<importe>, el acuse de la declaración anterior y el importe acreditado (por ejemplo OP-0701:3000.00). No se escribió nada.',
  'filing.record.filed_on_in_future': '--filed-on {value} es posterior a hoy ({today}): sólo se registra una declaración ya presentada. No se escribió nada.',
  'filing.record.paid_on_in_future': '--paid-on {value} es posterior a hoy ({today}): sólo se registra un pago ya hecho. No se escribió nada.',
  'filing.record.dry_run': 'Simulación: la declaración es válida y se deshizo; no se escribió nada.',
  'filing.record.recorded': 'Registrada: {acuse} es la declaración vigente de {period}. No se envió nada al SAT.',
  // ==== MNE-001-629 · filing correct (issue #308) ====
  'help.filing.correct.description':
    'Registra una declaración complementaria mensual de IVA ya presentada en el portal del SAT, ligada a la declaración que sustituye; las dos se conservan',
  'help.filing.correct.option.replaces': 'acuse de la declaración vigente que ésta sustituye: la última presentada de ese mes',
  'help.filing.correct.footer':
    'Esto registra una complementaria que una persona ya presentó (CFF art. 32). No envía nada al SAT.\n' +
    'La declaración que sustituye se queda en el registro. Desde ahora el mes se lee de la complementaria, y los papeles de trabajo posteriores toman de ella su saldo a favor.\n' +
    'Una complementaria vuelve a decir todas las cifras: repite cada --credit de la declaración que sustituye, o ésta no acredita nada. --paid es lo que se pagó con la línea de captura de esta declaración.\n' +
    'Se niega cuando deja menos saldo a favor del que meses posteriores ya acreditaron: corrige primero esas declaraciones.\n' +
    '\nEjemplos:\n' +
    '  Ver el renglón que dejaría la complementaria de julio, con 4,200.00 a favor donde se declararon 5,000.00, sin escribir nada:\n' +
    '    mnemosine filing correct --form iva --period 2026-07 --replaces OP-0701 --filed-on 2026-09-10 --acuse OP-0702 --in-favor 4200.00 --dry-run\n' +
    '  Corregir agosto: 8,500.00 de IVA menos los mismos 3,000.00 acreditados de julio, 5,500.00 a cargo, y los 500.00 de diferencia pagados ese día:\n' +
    '    mnemosine filing correct --form iva --period 2026-08 --replaces OP-0801 --filed-on 2026-10-02 --acuse OP-0802 --capture-line LC-0802 --payable 5500.00 --paid 500.00 --paid-on 2026-10-02 --credit OP-0701:3000.00 --json',
  'filing.correct.replaces_required': 'Falta --replaces: da el acuse de la declaración vigente que esta complementaria sustituye. La primera declaración de un mes se registra con `mnemosine filing record`. No se escribió nada.',
  'filing.correct.recorded': 'Registrada: {acuse} sustituye a {replaced} y es la declaración vigente de {period}. Las dos se conservan. No se envió nada al SAT.',
  // ==== MNE-001-980 · filing prepare: the Form 941 line by line (issue #1084) ====
  'help.filing.prepare.description':
    'Prepara una declaración patronal de EE. UU. renglón por renglón con las corridas aprobadas, y la guarda como la única de su trimestre o su año hasta que se presente',
  'help.filing.prepare.option.form': 'qué declaración: {forms} (941 la trimestral federal del patrón, 940 la anual del FUTA)',
  'help.filing.prepare.option.quarter': 'trimestre que cubre la forma 941, en la forma YYYY-QN (por ejemplo 2026-Q3)',
  'help.filing.prepare.footer':
    'Los renglones 1 a 15 de la forma 941 salen de lo que retuvieron las corridas aprobadas y pagadas del trimestre, con las tasas de la ley vigentes el último día del trimestre. El renglón 13 suma los depósitos registrados del trimestre.\n' +
    'El renglón 16 marca la casilla 1 cuando el renglón 12, o el renglón 12 de la 941 del trimestre anterior registrada aquí como presentada, es menor de 2,500 dólares y no hubo depósito de día siguiente en el trimestre; si no, la casilla 2, depositante mensual, con renglones 16 por mes (YYYY-MM) y del trimestre, o la casilla 3, depositante bisemanal, con el Schedule B: renglones B por cada día en que se pagaron salarios y del trimestre. El calendario es el de la clave del panel us_federal_deposit_schedule, bisemanal después de un depósito de día siguiente. El total es el renglón 12.\n' +
    'Pedirla otra vez actualiza la misma declaración. Una 941 ya presentada nunca se reescribe: corregirla es una forma 941-X, que aquí no se prepara.\n' +
    'Los renglones 3 a 8 de la forma 940 cuentan los pagos de las corridas aprobadas y pagadas del año calendario, lo exento de FUTA y sólo los primeros 7,000 dólares de salario de cada trabajador; los renglones 12 a 17 los siguen, y el 13 suma los depósitos de FUTA registrados del año. La parte 1, el renglón 11 y el Schedule A siguen el estado en que cada recibo pagó el impuesto estatal de desempleo y las tasas oficiales de reducción de crédito del año; los renglones 9 y 10 todavía no se preparan. Una 940 ya presentada nunca se reescribe.\n' +
    'No se envía nada al IRS.\n' +
    '\nEjemplos:\n' +
    '  Preparar la 941 del tercer trimestre de 2026:\n' +
    '    mnemosine filing prepare --form 941 --quarter 2026-Q3\n' +
    '  Lo mismo, con cada renglón y cada hallazgo en JSON:\n' +
    '    mnemosine filing prepare --form 941 --quarter 2026-Q3 --json\n' +
    '  Preparar la 940 de 2026:\n' +
    '    mnemosine filing prepare --form 940 --year 2026',
  'filing.prepare.form_invalid': '--form "{value}" no es una declaración que este comando prepare: usa {forms}. No se escribió nada.',
  'filing.prepare.quarter_invalid': '--quarter "{value}" no es un trimestre: usa YYYY-QN, por ejemplo 2026-Q3. No se escribió nada.',
  'filing.prepare.saved':
    'Forma 941 de {period} {action, select, created {preparada} other {actualizada}}: declaración {id}, lista. No está presentada: no se envió nada al IRS.',
  'payroll.form_941.already_filed':
    'La forma 941 de {period} ya está en estado {status} (declaración {id}) y no se reescribe. Corregir una declaración presentada es una forma 941-X, que este sistema no prepara.',
  'payroll.finding.form_941_employer_share_rounding':
    'Las corridas apuntaron {booked} de seguro social y Medicare patronal; la forma calcula {form} sobre los salarios del trimestre (renglón 5e menos la parte del trabajador). La diferencia de {difference} viene de redondear cada recibo: depositar lo que apuntaron las corridas la deja en el renglón 14 o 15.',
  // ==== end of MNE-001-980 ====
  // ==== MNE-001-981 · filing prepare: the Form 940 lines 3 to 8 (issue #1084) ====
  'help.filing.prepare.option.year': 'año calendario que cubre la forma 940, en la forma YYYY (por ejemplo 2026)',
  'filing.prepare.year_invalid': '--year "{value}" no es un año: la forma 940 cubre un año calendario, dalo como YYYY, por ejemplo 2026. No se escribió nada.',
  'filing.prepare.quarter_not_for_940': '--quarter no aplica a la forma 940, que cubre un año calendario: usa --year YYYY. No se escribió nada.',
  'filing.prepare.year_not_for_941': '--year no aplica a la forma 941, que cubre un trimestre: usa --quarter YYYY-QN. No se escribió nada.',
  'filing.prepare.saved_940':
    'Forma 940 de {year} {action, select, created {preparada} other {actualizada}}: declaración {id}, lista. No está presentada: no se envió nada al IRS.',
  'payroll.form_940.already_filed':
    'La forma 940 de {year} ya está en estado {status} (declaración {id}) y no se reescribe. Corregir una declaración presentada es una forma 940 enmendada (casilla a marcada, cada importe como debió ser), que este sistema no prepara.',
  'payroll.finding.form_940_futa_booked_differs':
    'Las corridas de {year} apuntaron {booked} de FUTA; el renglón 12 dice {form}: el renglón 8, la primera base salarial de cada trabajador a la tasa después del crédito máximo, más el renglón 11, la reducción de crédito. La diferencia de {difference} viene de redondear cada recibo, de una corrida que contó la base de otra manera o de una reducción de crédito que las corridas no reconocieron (la clave del panel us_futa_credit_reduction_accrual en "at_year_end", o una tasa publicada después de la corrida): apunta la diferencia y deposita lo que dice el renglón 12.',
  // ==== end of MNE-001-981 ====
  // ==== MNE-001-980 part 2 · Form 941 line 16 and Schedule B (issue #1084) ====
  'payroll.finding.form_941_prior_quarter_not_filed':
    'El renglón 16 de la forma 941 de {period} no toma en cuenta el trimestre anterior: aquí no hay una 941 de {prior} registrada como presentada. Si el renglón 12 de esa declaración fue menor de {threshold} y no hubo depósito de día siguiente en este trimestre, las instrucciones ponen este trimestre en la casilla 1, sin registro del pasivo salvo que el renglón 12 sea de 100,000 dólares o más.',
  // ==== end of MNE-001-980 part 2 ====
  // ==== MNE-001-981 part 2 · Form 940 line 11, Schedule A and the credit reduction accrual (issue #1084) ====
  'payroll.finding.form_940_lines_9_and_10_not_prepared':
    'Los renglones 9 y 10 de la forma 940 de {year} (salarios excluidos del impuesto estatal de desempleo, o impuesto estatal de desempleo pagado tarde) NO se preparan: este sistema no registra ninguno de los dos. Revísalos antes de presentar; si aplica el renglón 9, el renglón 11 debe ser cero.',
  'payroll.finding.form_940_wages_without_state':
    '{amount} de los salarios sujetos a FUTA de {year} se pagaron sin estado: no se cobró impuesto estatal de desempleo y el trabajador no tiene estado de trabajo. Están en el renglón 7 y en ningún renglón del Schedule A, así que el renglón 11 los deja fuera. Registra el estado de trabajo y vuelve a calcular esas corridas.',
  'error.VALIDATION_ERROR.payroll.policy.us_futa_credit_reduction_accrual':
    'La política us_futa_credit_reduction_accrual vale "{value}" y este motor sólo entiende {known}. No se elige una por ti: de esa respuesta depende si una corrida en un estado con reducción de crédito apunta ya el FUTA mayor o lo deja para el cierre del año. Corrígela con `mnemosine pending define us_futa_credit_reduction_accrual <{choices}>`.',
  'policy.us_futa_credit_reduction_accrual.question':
    '¿Cuándo apunta una corrida la reducción del crédito del FUTA de un estado que debe préstamos federales?',
  'policy.us_futa_credit_reduction_accrual.impact':
    'Gobierna el FUTA que cobra un recibo de Estados Unidos en un estado con reducción de crédito; futa-credit-reduction.ts la lee una vez por cada corrida con un recibo de Estados Unidos con estado de trabajo. Con "each_run_at_last_known_rate" cada recibo cobra la tasa después del crédito máximo más la reducción de crédito del estado de trabajo en legal_parameters a la fecha de pago, la última conocida, y el pasivo del FUTA y su póliza la llevan. Con "at_year_end" cada recibo cobra sólo la tasa después del crédito máximo, y la forma 940 nombra la reducción que falta apuntar. El renglón 11 y el Schedule A de la forma 940 usan siempre la tasa oficial del año.',
  'policy.us_futa_credit_reduction_accrual.rationale':
    'El IRC §3302(c)(2) reduce el crédito del FUTA del patrón que paga salarios en un estado con saldo de préstamos federales, y el Schedule A (Form 940) de cada año imprime la tasa, que el Departamento del Trabajo fija en noviembre. Apuntarla con cada corrida a la última tasa conocida reconoce antes el pasivo mayor, la opción conservadora del ADR-0006; las instrucciones de la Form 940 permiten depositar ese pasivo adicional durante el año, aunque vence con el cuarto trimestre. El despacho que la apunta cuando se publica la tasa del año contesta "at_year_end".',
  'policy.us_futa_credit_reduction_accrual.why':
    'La tasa de reducción de crédito del año se publica en noviembre, después de casi todas las corridas del año: si cada corrida la apunta a la última tasa conocida o el cierre del año la apunta toda es decisión del despacho.',
  'policy.us_futa_credit_reduction_accrual.what':
    'Con "each_run_at_last_known_rate" sumo al FUTA de cada recibo la última reducción de crédito conocida del estado de trabajo. Con "at_year_end" cobro sólo la tasa después del crédito máximo, y la forma 940 nombra lo que falta apuntar.',
  'policy.us_futa_credit_reduction_accrual.if_skipped': 'La sumo al FUTA de cada recibo a la última tasa conocida, el pasivo mayor primero.',
  'policy.us_futa_credit_reduction_accrual.option.each_run_at_last_known_rate': 'Con cada corrida, a la última tasa conocida del estado de trabajo',
  'policy.us_futa_credit_reduction_accrual.option.at_year_end': 'Al cierre del año, cuando se publica la tasa del año',
  // ==== end of MNE-001-981 part 2 ====
  // ==== MNE-001-641 · one W-2 per employee and year (issue #591) ====
  'payroll.w2.already_filed':
    'El W-2 de {employee} de {year} ya está en estado {status} (declaración {id}) y no se reescribe. Corregir un W-2 presentado es una forma W-2c, que este sistema no prepara.',
  // ==== end of MNE-001-641 ====
  // ==== MNE-001-982 · w2 prepare: boxes 12, 13 and 15 to 20 of the W-2 (issue #1084) ====
  'help.w2.description': 'El W-2 de cada trabajador de EE. UU.: la constancia anual de sueldos e impuestos, preparada aquí y presentada por una persona',
  'help.w2.prepare.description':
    'Prepara el W-2 de un trabajador de un año casilla por casilla con las corridas aprobadas, y lo guarda como el único W-2 de ese trabajador y año hasta que se presenta',
  'help.w2.prepare.option.employee': 'el trabajador: su id o el número de empleado del recibo',
  'help.w2.prepare.option.year': 'año calendario que cubre el W-2, como AAAA (por ejemplo 2026)',
  'help.w2.prepare.footer':
    'Las casillas 1 a 6 salen de las corridas de EE. UU. aprobadas y pagadas del año, la 3 con el tope de salarios del Seguro Social del año. La casilla 12 lleva el código D para lo diferido al 401(k), W para lo que el patrón y el trabajador antes de impuestos aportaron a la HSA, AA para lo aportado al Roth 401(k) y DD para el costo total de la cobertura médica, la parte del patrón y la del trabajador. La casilla 13 marca empleado estatutario según el expediente del trabajador y plan de retiro cuando hubo una aportación al 401(k) en el año. Las casillas 15 a 17 sólo aparecen para un estado de trabajo que grava los sueldos, y las 18 a 20 sólo cuando se retuvo impuesto local.\n' +
    'La casilla a imprime el SSN enmascarado, como XXX-XX y sus últimos cuatro dígitos, también en --json. Pedirlo otra vez actualiza el mismo W-2. Un W-2 ya presentado nunca se reescribe: corregirlo es una forma W-2c, que aquí no se prepara. No se envía nada a la SSA.\n' +
    '\nEjemplos:\n' +
    '  Preparar el W-2 de 2026 del trabajador con número E-0042:\n' +
    '    mnemosine w2 preparar --employee E-0042 --year 2026\n' +
    '  Lo mismo, con todas las casillas en JSON:\n' +
    '    mnemosine w2 preparar --employee E-0042 --year 2026 --json',
  'w2.prepare.employee_required': 'Falta --employee: da el id del trabajador o el número de empleado del recibo. No se escribió nada.',
  'w2.prepare.year_invalid': '--year "{value}" no es un año: el W-2 cubre un año calendario, dalo como AAAA, por ejemplo 2026. No se escribió nada.',
  'w2.prepare.saved':
    'W-2 de {employee} de {year} {action, select, created {preparado} other {actualizado}}: declaración {id}, lista. No está presentado: no se envió nada a la SSA.',
  'w2.prepare.box_13.statutory_employee': 'empleado estatutario',
  'w2.prepare.box_13.retirement_plan': 'plan de retiro',
  'w2.prepare.box_13.third_party_sick_pay': 'pago por enfermedad de terceros',
  // ==== end of MNE-001-982 ====
  // ==== MNE-001-982 part 2 · the W-3 names the worker without a W-2; w2 reconcile (issue #1084) ====
  'payroll.w3.missing_w2':
    'El W-3 de {year} no se prepara: {count, plural, one {# trabajador pagado en una corrida aprobada no tiene} other {# trabajadores pagados en corridas aprobadas no tienen}} W-2: {workers}{more, plural, =0 {} other { y # más}}. Prepara antes cada W-2 (`mnemosine w2 preparar --employee <número> --year {year}`); el W-3 debe ser el total de todos los W-2. No se escribió nada.',
  'help.w2.reconcile.description':
    'Concilia el W-3 de un año, el total de sus W-2, contra las cuatro formas 941 preparadas de ese año, renglón por renglón; sólo lee',
  'help.w2.reconcile.option.year': 'año calendario a conciliar, como AAAA (por ejemplo 2026)',
  'help.w2.reconcile.footer':
    'Cada renglón pone una casilla del W-3 junto a las cuatro formas 941 del año e imprime la diferencia: la casilla 1 contra la línea 2, la 2 contra la línea 3, la 3 contra la 5a, la 5 contra la 5c, la 7 contra la 5b, y las casillas 4 y 6 juntas contra la parte del trabajador de las líneas 5a a 5d más la línea 7. Las formas 941 son las preparadas con `filing prepare --form 941`; un trimestre sin ella se nombra. El W-3 se niega, nombrando al trabajador, mientras un trabajador pagado en una corrida aprobada del año no tenga W-2. Sale con 4 cuando algún renglón no cuadra o falta un trimestre. No se escribe nada.\n' +
    '\nEjemplos:\n' +
    '  Conciliar el W-3 de 2026 con las cuatro formas 941 de 2026:\n' +
    '    mnemosine w2 conciliar --year 2026\n' +
    '  Lo mismo, en JSON:\n' +
    '    mnemosine w2 conciliar --year 2026 --json',
  'w2.reconcile.year_invalid': '--year "{value}" no es un año: da el año calendario como AAAA, por ejemplo 2026. No se leyó nada.',
  'w2.reconcile.item.wages': 'sueldos, propinas y otras compensaciones',
  'w2.reconcile.item.fit': 'impuesto federal sobre la renta retenido',
  'w2.reconcile.item.ss_wages': 'sueldos del Seguro Social',
  'w2.reconcile.item.medicare_wages': 'sueldos y propinas de Medicare',
  'w2.reconcile.item.ss_tips': 'propinas del Seguro Social',
  'w2.reconcile.item.withheld': 'Seguro Social y Medicare retenidos',
  'w2.reconcile.foots': 'El W-3 de {year} cuadra con sus cuatro formas 941, renglón por renglón.',
  'w2.reconcile.does_not_foot':
    'El W-3 de {year} no cuadra con sus formas 941 en {count, plural, one {# renglón} other {# renglones}}: averigua por qué antes de presentarlo, y guarda la conciliación.',
  'w2.reconcile.missing_quarters':
    'No hay forma 941 preparada para {quarters} de {year}: prepárala con `mnemosine filing prepare --form 941 --quarter {year}-QN`.',
  // ==== end of MNE-001-982 part 2 ====
  // ==== MNE-001-457 · annual figure record (issue #622) ====
  'help.annual.description': 'El ejercicio fiscal de la entidad: las cifras que se toman de su declaración anual presentada, y su ISR propuesto al cierre',
  'help.annual.figure.description': 'Cifras de una declaración anual presentada que los pagos provisionales necesitan',
  'help.annual.figure.record.description': 'Registra una cifra de una declaración anual presentada, con esa declaración como fuente y quién la capturó',
  'help.annual.figure.record.option.kind': 'qué cifra es: {kinds}',
  'help.annual.figure.record.option.value': 'la cifra como la dice la declaración: cero o más, hasta cuatro decimales',
  'help.annual.figure.record.option.year': 'ejercicio de la declaración anual',
  'help.annual.figure.record.option.filed_on': 'día en que se presentó la declaración, o su complementaria (AAAA-MM-DD)',
  'help.annual.figure.record.option.source': 'cómo identificas esa declaración: su número de operación',
  'help.annual.figure.record.option.updated_through': 'sólo pérdidas fiscales pendientes: el mes del INPC al que ya están actualizadas (AAAA-MM, LISR art. 57)',
  'help.annual.figure.record.footer':
    'Esto registra lo que dice una declaración presentada. No presenta nada, y la última captura de una declaración es la vigente.\n' +
    'Una declaración que no dio coeficiente no se captura: el papel usa entonces la última declaración capturada dentro de cinco años (LISR art. 14 fr. I).\n' +
    '\nEjemplos:\n' +
    '  Ver el renglón que dejaría el coeficiente de utilidad de la declaración de 2025, sin escribir nada:\n' +
    '    mnemosine annual figure record --kind profit_coefficient --value 0.0875 --year 2025 --filed-on 2026-03-20 --source "operación 000111" --dry-run\n' +
    '  Su complementaria, presentada después: una captura nueva que queda vigente, y la anterior se conserva:\n' +
    '    mnemosine annual figure record --kind profit_coefficient --value 0.0900 --year 2025 --filed-on 2026-05-02 --source "operación 000222" --json\n' +
    '  Las pérdidas fiscales pendientes de esa declaración, actualizadas a diciembre de 2025; cero también se captura:\n' +
    '    mnemosine annual figure record --kind pending_tax_losses --value 30000.00 --updated-through 2025-12 --year 2025 --filed-on 2026-03-20 --source "operación 000111"',
  'annual.figure.kind_invalid': '--kind "{value}" no es una cifra que este comando registre: usa {kinds}. No se escribió nada.',
  'annual.figure.value_invalid': '--value "{value}" no es válido: usa cero o más, con hasta quince dígitos antes del punto y cuatro decimales (por ejemplo 0.0875). No se escribió nada.',
  'annual.figure.year_invalid': '--year "{value}" no es válido: usa los cuatro dígitos del ejercicio de la declaración, de {min} a {max}. No se escribió nada.',
  'annual.figure.filed_on_invalid': '--filed-on "{value}" no es un día real: usa AAAA-MM-DD (por ejemplo 2026-03-20). No se escribió nada.',
  'annual.figure.source_required': 'Falta --source: di de qué declaración se tomó la cifra (su número de operación). No se escribió nada.',
  'annual.figure.filed_on_not_after_year': '--filed-on {value} no puede ser la fecha de presentación de la declaración de {year}: la anual se presenta después de que termina su ejercicio. No se escribió nada.',
  'annual.figure.filed_on_in_future': '--filed-on {value} es posterior a hoy ({today}): sólo se registra una declaración ya presentada. No se escribió nada.',
  'annual.figure.updated_through_required': 'Falta --updated-through: las pérdidas fiscales pendientes dicen a qué mes del INPC están actualizadas (AAAA-MM, por ejemplo 2025-12). No se escribió nada.',
  'annual.figure.updated_through_not_allowed': '--updated-through no va con --kind {kind}: sólo las pérdidas fiscales pendientes llevan mes de actualización. No se escribió nada.',
  'annual.figure.updated_through_invalid': '--updated-through "{value}" no es un mes: usa AAAA-MM (por ejemplo 2025-12). No se escribió nada.',
  'annual.figure.updated_through_after_target': '--updated-through {value} es posterior a {target}: las pérdidas de la declaración de {year} las aplican los pagos del ejercicio siguiente, que las actualizan a lo más a ese junio (LISR art. 57). No se escribió nada.',
  'annual.figure.dry_run': 'Simulación: la captura es válida; no se escribió nada.',
  'annual.figure.next': 'Sigue: `mnemosine filing workpaper generate --period <AAAA-MM> --form isr`.',
  // ==== MNE-001-298 · ptu close (issue #111) ====
  'help.ptu.description': 'La participación de los trabajadores en las utilidades (PTU, LFT art. 117-131)',
  'help.ptu.close.description': 'Propone la PTU del ejercicio como póliza borrador en el periodo 13, desde las tres cifras del art. 9 LISR con su fuente',
  'help.ptu.close.option.year': 'ejercicio cuya PTU se propone (AAAA)',
  'help.ptu.close.option.accumulable_income': 'ingresos acumulables del ejercicio, con el ajuste anual por inflación (LISR art. 9)',
  'help.ptu.close.option.authorized_deductions': 'deducciones autorizadas del ejercicio, ya sin la parte no deducible de los pagos exentos',
  'help.ptu.close.option.non_deductible_exempt_pay': 'la parte no deducible de los pagos exentos (LISR art. 28 fr. XXX), que la base de la PTU resta',
  'help.ptu.close.option.source': 'de dónde salen las tres cifras: el cálculo o la declaración anual que las contiene',
  'help.ptu.close.footer':
    'La base son los ingresos acumulables menos las deducciones autorizadas menos lo no deducible de los pagos exentos; no se restan la PTU pagada ni las pérdidas pendientes (LISR art. 9).\n' +
    'El borrador registra la PTU menos lo que el ejercicio ya abonó a la provisión de PTU, y no postea nada: revísalo y corre `mnemosine entry post`.\n' +
    '\nEjemplos:\n' +
    '  Ver la PTU de 2026 sin escribir nada:\n' +
    '    mnemosine ptu close --year 2026 --accumulable-income 5000000 --authorized-deductions 3800000 --non-deductible-exempt-pay 94000 --source "cálculo anual 2026" --dry-run',
  'ptu.close.year_invalid': '--year "{value}" no es válido: usa los cuatro dígitos del ejercicio, de {min} a {max}. No se escribió nada.',
  'ptu.close.figure_invalid': '{flag} "{value}" no es válido: usa cero o más, con hasta quince dígitos antes del punto y cuatro decimales. No se escribió nada.',
  'ptu.close.source_required': 'Falta --source: di de dónde salen las tres cifras. No se escribió nada.',
  'ptu.close.dry_run': 'Ensayo: ésta es la póliza que dejaría la PTU; no se escribió nada.',
  'ptu.close.proposed': 'Póliza borrador {entry} en el periodo 13. No se posteó nada: revísala y después `mnemosine entry post {entry}`.',
  'ptu.close.exists': 'La PTU de {year} con estas cifras ya es la póliza {entry} ({status}). No se escribió nada.',
  'ptu.close.nothing_to_propose': 'El ejercicio ya provisionó exactamente esta PTU: no hay nada que proponer. No se escribió nada.',
  'ptu.finding.regime_undeclared': 'La entidad no declara su régimen fiscal: la base de la PTU asume el régimen general (601, LISR art. 9).',
  'ptu.finding.first_year': 'La entidad no tiene periodos antes de {year}: si es su primer año de funcionamiento, no reparte PTU por él (LFT art. 126 fr. I).',
  'error.VALIDATION_ERROR.ptu.regime': 'La entidad tributa en el régimen {regime}: la base de la PTU del art. 9 LISR es la del régimen general (601). No se escribió nada.',
  'error.VALIDATION_ERROR.ptu.no_adjustment_period': 'El ejercicio {year} no tiene abierto el periodo de ajustes de cierre (13) donde va el borrador. No se escribió nada.',
  'error.VALIDATION_ERROR.ptu.roles_missing': 'No hay cuenta mapeada a {roles} en esta entidad, así que la PTU no tiene dónde registrarse. Agrégala con: npm run backfill:account-roles -- --aplicar, o mapéala con `mnemosine account role set`. No se escribió nada.',
  'error.VALIDATION_ERROR.ptu.other_figures_draft': 'La PTU de {year} ya es el borrador {entry}, con otras cifras. Anúlalo (`mnemosine entry void {entry}`) y vuelve a correr esto. No se escribió nada.',
  'error.VALIDATION_ERROR.ptu.other_figures_posted': 'La PTU de {year} ya está posteada como {entry}, con otras cifras. Revérsala (`mnemosine entry reverse {entry}`) y vuelve a correr esto. No se escribió nada.',
  // ==== MNE-001-300 · annual income-tax close (issue #111) ====
  'help.annual.income_tax.description': 'El impuesto sobre la renta del ejercicio (LISR art. 9, NIF D-4)',
  'help.annual.income_tax.close.description': 'Propone el ISR causado del ejercicio como borrador para revisión, desde el resultado fiscal con su fuente',
  'help.annual.income_tax.close.option.year': 'ejercicio cuyo ISR se propone (AAAA)',
  'help.annual.income_tax.close.option.taxable_result': 'resultado fiscal del ejercicio (LISR art. 9); cero cuando el ejercicio termina en pérdida fiscal',
  'help.annual.income_tax.close.option.provisional_payments': 'pagos provisionales del ejercicio ya efectuados, cero si no hubo',
  'help.annual.income_tax.close.option.source': 'de dónde salen las cifras: el cálculo o la declaración anual que las contiene',
  'help.annual.income_tax.close.footer':
    'El ISR causado es el resultado fiscal por la tasa vigente al 31 de diciembre (LISR art. 9). El borrador lo registra menos lo que el ejercicio ya cargó al gasto por ISR, contra el ISR por pagar.\n' +
    'No se postea nada: una persona aprueba el borrador en `mnemosine review`, y su póliza queda en el periodo de ajustes de cierre (13).\n' +
    'El ISR diferido de las diferencias temporales (NIF D-4) todavía no se propone.\n' +
    '\nEjemplos:\n' +
    '  Ver el ISR de 2026 sin escribir nada:\n' +
    '    mnemosine annual income-tax close --year 2026 --taxable-result 710000 --provisional-payments 150000 --source "cálculo anual 2026" --dry-run',
  'annual.income_tax.year_invalid': '--year "{value}" no es válido: usa los cuatro dígitos del ejercicio, de {min} a {max}. No se escribió nada.',
  'annual.income_tax.figure_invalid': '{flag} "{value}" no es válido: usa cero o más, con hasta quince dígitos antes del punto y cuatro decimales. No se escribió nada.',
  'annual.income_tax.source_required': 'Falta --source: di de dónde salen las cifras. No se escribió nada.',
  'annual.income_tax.dry_run': 'Ensayo: éste es el borrador que dejaría el ISR; no se escribió nada.',
  'annual.income_tax.proposed': 'El borrador {draft} espera en `mnemosine review`. No se posteó nada: una persona lo revisa y lo aprueba ahí.',
  'annual.income_tax.exists': 'El ISR de {year} con estas cifras ya es el borrador {draft}, que espera en `mnemosine review`. No se escribió nada.',
  'annual.income_tax.nothing_to_propose': 'El ejercicio ya cargó exactamente este ISR: no hay nada que proponer. No se escribió nada.',
  'annual.income_tax.finding.regime_undeclared': 'La entidad no declara su régimen fiscal: el ISR asume el régimen general (601, LISR art. 9).',
  'annual.income_tax.finding.payable_differs': 'Con este borrador posteado, la {account} quedaría en {held}, y el ISR causado menos los pagos provisionales es {expected}: los pagos, o una retención acreditada contra el impuesto, están en otra cuenta, y una persona los compensa.',
  'annual.income_tax.finding.deferred_not_included': 'Este borrador lleva sólo el ISR causado: el ISR diferido de las diferencias temporales (NIF D-4) todavía no se propone.',
  'error.VALIDATION_ERROR.income_tax_provision.regime': 'La entidad tributa en el régimen {regime}: el ISR del art. 9 LISR es el del régimen general (601). No se escribió nada.',
  'error.VALIDATION_ERROR.income_tax_provision.no_adjustment_period': 'El ejercicio {year} no tiene abierto el periodo de ajustes de cierre (13) donde va el ISR. No se escribió nada.',
  'error.VALIDATION_ERROR.income_tax_provision.roles_missing': 'No hay cuenta mapeada a {roles} en esta entidad, así que el ISR no tiene dónde registrarse. Agrégala con: npm run backfill:account-roles -- --aplicar, o mapéala con `mnemosine account role set`. No se escribió nada.',
  'error.VALIDATION_ERROR.income_tax_provision.rate_unavailable': 'La tasa del ISR de personas morales ({key}) no está vigente al {date} ({gap}): nunca se supone. No se escribió nada.',
  'error.VALIDATION_ERROR.income_tax_provision.other_figures_pending': 'El ISR de {year} ya espera revisión como el borrador {draft}, con otras cifras. Recházalo en `mnemosine review` y vuelve a correr esto. No se escribió nada.',
  // ==== end of MNE-001-300 ====
  // ==== MNE-001-328 · legal-parameter list and import (issue #123) ====
  'help.legal_parameter.description': 'Las cifras de la ley, cada una con la fecha en que empieza a regir y su fuente oficial',
  'help.legal_parameter.list.description': 'Lista las cifras de la ley con su vigencia y su fuente',
  'help.legal_parameter.list.option.jurisdiction': 'sólo esta jurisdicción: MX o US',
  'help.legal_parameter.list.option.key': 'sólo esta clave, o una familia de claves (income_tax lista todas las income_tax.*)',
  'help.legal_parameter.list.option.as_of': 'sólo la cifra de cada clave vigente ese día (AAAA-MM-DD)',
  'help.legal_parameter.list.footer':
    'Una cifra rige desde su effective_from hasta el día anterior a la siguiente fila de su clave; effective_until queda vacío mientras ninguna fila posterior la sustituya.\n' +
    '\nEjemplos:\n' +
    '  Las cifras mexicanas vigentes hoy:\n' +
    '    mnemosine legal-parameter list --jurisdiction MX --as-of 2026-12-01\n' +
    '  Toda la historia del tope salarial del Seguro Social, en JSON:\n' +
    '    mnemosine legal-parameter list --jurisdiction US --key ss.wage_base --json',
  'help.legal_parameter.import.description': 'Carga cifras de la ley desde un archivo JSON, con la fuente oficial de donde salen',
  'help.legal_parameter.import.argument.file': 'archivo JSON: un arreglo de filas con jurisdiction, key, effective_from, value, unit y una source_note opcional',
  'help.legal_parameter.import.option.source': 'URL del texto oficial del que sale cada fila del archivo (DOF, SAT, IRS, SSA…); obligatoria',
  'help.legal_parameter.import.footer':
    'Cada fila es una vigencia nueva: rige desde effective_from hasta que otra fila posterior de su clave la sustituya. value es texto ("0.1600") o null si la ley se derogó.\n' +
    'Una fila que ya está cargada se omite. Una fila con otra cifra en una fecha cargada, o entre dos filas cargadas de su clave, es un traslape: se rechaza el archivo entero y no se escribe nada.\n' +
    'Cada fila: jurisdiction (MX o US), key, effective_from (AAAA-MM-DD), value, unit (rate, MXN, USD, UMA, days…) y, si se quiere, source_note con el artículo y el decreto.\n' +
    '\nEjemplos:\n' +
    '  Revisa un archivo sin escribir nada:\n' +
    '    mnemosine legal-parameter import law-2027.json --source https://www.dof.gob.mx/nota_detalle.php?codigo=0000000 --dry-run\n' +
    '  Cárgalo:\n' +
    '    mnemosine legal-parameter import law-2027.json --source https://www.dof.gob.mx/nota_detalle.php?codigo=0000000',
  'legal_parameter.list.jurisdiction_invalid': '--jurisdiction «{value}» no es válida: usa MX o US.',
  'legal_parameter.list.as_of_invalid': '--as-of «{value}» no es un día real: usa AAAA-MM-DD (por ejemplo 2026-12-01).',
  'legal_parameter.list.empty': 'Ninguna cifra de la ley coincide. Carga una con `mnemosine legal-parameter import <archivo.json> --source <URL>`.',
  'legal_parameter.import.source_required': 'Falta --source: da la URL del texto oficial de donde salen las cifras. Una cifra de la ley no entra sin su fuente. No se escribió nada.',
  'legal_parameter.import.file_unreadable': 'No se puede leer el archivo {file}: revisa la ruta. No se escribió nada.',
  'legal_parameter.import.file_not_json': 'El archivo {file} no es JSON: escribe un arreglo de filas. No se escribió nada.',
  'legal_parameter.import.dry_run':
    'Ensayo: {inserted, plural, one {se cargaría # fila} other {se cargarían # filas}} y {loaded, plural, one {# ya está cargada} other {# ya están cargadas}}, con la fuente {source}; no se escribió nada.',
  'legal_parameter.import.done':
    '{inserted, plural, one {# fila cargada} other {# filas cargadas}}, {loaded} ya cargadas, con la fuente {source}. Míralas con `mnemosine legal-parameter list`.',
  // ==== end of MNE-001-328 ====
  'income_tax_input.year_out_of_range': 'El ejercicio de la declaración fuente va de {min} a {max}: {year} queda fuera.',
  'income_tax_input.filed_on_not_a_day': '"{value}" no es un día real (AAAA-MM-DD): no puede ser la fecha de presentación de la declaración.',
  'income_tax_input.value_too_large': '"{value}" no cabe: una cifra tiene a lo más quince dígitos antes del punto.',
  'filed_return.obligation_not_written': 'Por ahora sólo se registra la declaración mensual del IVA: "{value}" no lo es. No se escribió nada.',
  'filed_return.obligation_invalid': '"{value}" no es una obligación del registro de declaraciones presentadas: usa {obligations}.',
  'filed_return.period_invalid': '"{value}" no es un mes: usa AAAA-MM (por ejemplo 2026-08).',
  'filed_return.filed_on_not_a_day': 'La fecha de presentación "{value}" no es un día real: usa AAAA-MM-DD (por ejemplo 2026-09-15). No se escribió nada.',
  'filed_return.filed_before_period_ends': 'La declaración de {period} se presenta cuando termina su mes, el {earliest} o después: {value} no puede ser su fecha de presentación. No se escribió nada.',
  'filed_return.paid_on_not_a_day': 'La fecha de pago "{value}" no es un día real: usa AAAA-MM-DD (por ejemplo 2026-09-16). No se escribió nada.',
  'filed_return.paid_before_filed': 'El pago del {paidOn} es anterior a la presentación del {filedOn}: una declaración se paga con la línea de captura que da su presentación, ese día o después. No se escribió nada.',
  'filed_return.payment_incomplete': 'Un pago dice cuánto se pagó y qué día, las dos cosas. No se escribió nada.',
  'filed_return.payable_and_in_favor': 'Una declaración deja un importe a cargo o un saldo a favor, nunca los dos: {payable} a cargo y {inFavor} a favor. No se escribió nada.',
  'filed_return.amount_invalid': '"{value}" no es un importe de una declaración: usa cero o más, con a lo más dos decimales y diecisiete dígitos antes del punto (por ejemplo 5000.00). No se escribió nada.',
  'filed_return.credit_amount_not_positive': 'Un saldo acreditado es mayor que cero: quita el acreditamiento de nada. No se escribió nada.',
  'filed_return.acknowledgement_required': 'Falta el número de operación del acuse: es como el registro nombra una declaración. No se escribió nada.',
  'filed_return.capture_line_blank': 'La línea de captura está en blanco: dala, u omítela cuando la declaración no tiene nada que pagar. No se escribió nada.',
  'filed_return.credit_repeated': 'El saldo de la declaración {acknowledgement} se acredita dos veces en esta declaración: pon los dos importes en un solo acreditamiento. No se escribió nada.',
  'filed_return.credit_source_unknown': 'No hay registrada una declaración con número de operación {acknowledgement} para esta entidad y este impuesto: registra primero esa declaración y después la que acredita su saldo. No se escribió nada.',
  'filed_return.credit_source_not_earlier': 'La declaración {acknowledgement} es de {sourcePeriod}: una declaración de {period} acredita sólo saldos de meses anteriores (LIVA art. 6). No se escribió nada.',
  'filed_return.credit_source_no_balance': 'La declaración {acknowledgement} no dejó saldo a favor: no hay nada de ella que acreditar. No se escribió nada.',
  'filed_return.credit_above_available': 'A la declaración {acknowledgement} ({sourcePeriod}) le quedan {available} de su saldo a favor por acreditar, después de lo que acreditaron las declaraciones vigentes de otros meses, lo compensado y cualquier solicitud de devolución: no se pueden acreditar {requested} de ella (LIVA art. 6). No se escribió nada.',
  'filed_return.amended_below_used': 'La complementaria deja {balance} a favor en {period}, pero ya se usaron {used} de ese saldo: {credited} acreditados por las declaraciones vigentes {returns} y {compensated} compensados. Corrige primero esas declaraciones y luego registra esta (LIVA art. 6, CFF art. 32). No se escribió nada.',
  'filed_return.replaced_unknown': 'No hay registrada una declaración con número de operación {acknowledgement} para esta entidad y este impuesto: una complementaria reemplaza una ya registrada. No se escribió nada.',
  'filed_return.replaced_other_period': 'La declaración {acknowledgement} es de {replacedPeriod}: una complementaria de {period} reemplaza una declaración del mismo mes. No se escribió nada.',
  'filed_return.amended_before_replaced': 'La complementaria se presenta el {filedOn}, antes de que se presentara el {replacedFiledOn} la declaración {acknowledgement} que reemplaza: una complementaria va después (CFF art. 32). No se escribió nada.',
  'filed_return.acknowledgement_taken': 'El número de operación {acknowledgement} ya está registrado para esta entidad: cada acuse es una declaración. No se escribió nada.',
  'iva_reclass.month_invalid': 'El mes va como AAAA-MM, p. ej. 2026-03; llegó «{value}». No se leyó ni se escribió nada.',
  'iva_reclass.month_filed': 'La declaración de IVA de {month} de esta entidad está guardada como presentada (acuse {acknowledgement}): su IVA no se reclasifica. Ese mes sólo cambia con una complementaria (CFF art. 32). No se escribió nada.',
  'filed_return.original_exists': 'La declaración de {period} de este impuesto ya está registrada: otra declaración de ese mes es una complementaria, que nombra la vigente que reemplaza. No se escribió nada.',
  'filed_return.already_replaced': 'La declaración {acknowledgement} ya la reemplazó otra complementaria: una complementaria reemplaza la vigente de {period}, la última presentada. No se escribió nada.',
  'help.diot.description':
    'DIOT de México: armar el mes a partir de operaciones pagadas, verificarlo y exportar el papel de trabajo',
  'help.diot.generate.description':
    'Arma la DIOT del mes a partir de operaciones pagadas, desglosada por tercero y por tasa',
  'help.diot.generate.option.period': 'mes a declarar (la DIOT es mensual; no hay mes 13)',
  'help.diot.check.description':
    'Corre por nombre las invariantes de la DIOT: el hecho del pago, el desglose por tasa, la base exenta, el tercero y su tipo de operación',
  'help.diot.check.option.period': 'mes a verificar (la DIOT es mensual; no hay mes 13)',
  'help.diot.check.option.check': 'nombres de verificación separados por comas; sin valor, imprime los disponibles',
  // MNE-001-668 (#618): what `diot check` does not check, and the command that computes it.
  'help.diot.check.footer':
    'Lo que esto NO verifica, y dónde se hace:\n' +
    'el cruce que corre el propio SAT, el total de la DIOT contra la declaración de IVA del\n' +
    'mismo mes. El IVA del mes lo calcula\n' +
    '`mnemosine filing workpaper generate --form iva --period <AAAA-MM>`: su lado acreditable\n' +
    'lee los mismos hechos pagados de los que se arma esta DIOT, y amarra cada lado al\n' +
    'movimiento del mes de su cuenta. Lo que SÍ queda probado aquí: la DIOT se arma de los\n' +
    'dos eventos del mayor que mueven el IVA acreditable, así que su total es el movimiento\n' +
    'de esa cuenta por construcción.',
  'help.diot.export.description':
    'Emite el archivo de la DIOT, estable byte a byte para comparar: el papel de trabajo o el archivo de carga masiva del SAT',
  'help.diot.export.option.period': 'mes a exportar (la DIOT es mensual; no hay mes 13)',
  'help.diot.export.option.layout':
    'formato del archivo: working-paper es la conciliación por tercero; sat es el archivo de carga masiva de la autoridad',
  'help.diot.export.option.yes': 'omite la confirmación de sobrescritura cuando -o nombra un archivo existente',
  'help.diot.export.option.output':
    'escribe el archivo exportado en esta ruta (sin ella, va a la salida estándar para poder compararlo)',
  // ==== MNE-001-234 · help by key, account and ledger (issue #314) ====
  'help.account.description': 'Catálogo de cuentas: consultar, dar de alta y retirar cuentas',
  'help.account.list.description': 'Lista las cuentas, filtradas por tipo, estado, cuenta padre o texto libre',
  'help.account.list.argument.search': 'texto que se busca en el código o en el nombre de la cuenta',
  'help.account.list.option.type': 'tipo de cuenta: {types}',
  'help.entity.option.minimum_wage_zone': '{zones}: área de salario mínimo del lugar de trabajo, que topa la prima de antigüedad (LFT art. 486)',
  'help.account.list.option.parent': 'sólo las subcuentas de la cuenta con este código',
  'help.account.list.option.inactive': 'muestra las cuentas inactivas en lugar de las activas',
  'help.account.show.description':
    'Muestra una cuenta con su cuenta padre, sus banderas de gobierno y su actividad de por vida',
  'help.account.show.argument.code': 'código o id de la cuenta',
  'help.account.show.option.no_balance': 'omite la consulta de la actividad de por vida',
  'help.account.create.description': 'Da de alta una cuenta',
  'help.account.create.argument.code': 'código de la cuenta, único dentro de la entidad',
  'help.account.create.argument.name': 'nombre de la cuenta',
  'help.account.create.option.type': 'tipo de cuenta: {types}',
  'help.account.create.option.normal_balance':
    'naturaleza de la cuenta: debit (deudora) o credit (acreedora); por omisión, la que corresponde al tipo',
  'help.account.create.option.parent': 'código de la cuenta padre',
  'help.account.create.option.currency': 'restringe la cuenta a una sola moneda (3 letras)',
  'help.account.create.option.subtype': 'subtipo de la cuenta',
  'help.account.create.option.fs_category': 'categoría de estado financiero',
  'help.account.create.option.description': 'descripción',
  'help.account.create.option.header': 'una cuenta agrupadora: no acepta pólizas manuales',
  'help.account.create.option.json': 'salida en JSON',
  'help.account.create.examples':
    '\nEjemplos:\n' +
    '  {comment} Una cuenta de gasto nueva que cuelga de Gastos de Administracion (6100).\n' +
    '  {expense}\n' +
    '  {comment} Un nodo de agrupación: --header quiere decir que no acepta pólizas manuales.\n' +
    '  {header}\n',
  'help.account.edit.description':
    'Cambia el nombre, la descripción, el subtipo o la categoría de estado financiero de una cuenta',
  'help.account.edit.argument.code': 'código o id de la cuenta',
  'help.account.edit.option.name': 'nuevo nombre',
  'help.account.edit.option.description': 'nueva descripción',
  'help.account.edit.option.subtype': 'nuevo subtipo',
  'help.account.edit.option.fs_category': 'nueva categoría de estado financiero',
  'help.account.archive.description':
    'Retira una cuenta del uso activo (nunca la borra; exige saldo cero salvo con --force)',
  'help.account.archive.argument.code': 'código o id de la cuenta',
  'help.account.archive.option.dry_run': 'corre las verificaciones e informa, sin escribir nada',
  'help.account.set.description':
    'Fija las banderas de gobierno de una cuenta (quién puede contabilizar en ella, y cómo)',
  'help.account.set.argument.code': 'código o id de la cuenta',
  'help.account.set.argument.pairs': 'clave=valor: allow-manual, header, control-account, require-subsidiary, currency',
  'help.account.set.option.dry_run': 'valida e informa, sin escribir nada',
  'help.account.set.option.reason': 'por qué cambian estas banderas; queda en el rastro de auditoría',
  'help.account.balance.description': 'Saldos de una cuenta, descompuestos por periodo fiscal',
  'help.account.balance.show.description':
    'Saldo inicial, cargos, abonos y saldo final por periodo, con el estado del periodo',
  'help.account.balance.show.argument.code': 'código o id de la cuenta',
  'help.account.balance.show.option.period': 'sólo este periodo: 2026-07, su id o una parte de su nombre',
  'help.account.balance.show.option.as_of': 'sólo el periodo que contiene esta fecha (AAAA-MM-DD)',
  'help.account.role.description':
    'Roles semánticos de cuentas (cxc, banco, iva_acreditable…) que lee la contabilización automática',
  'help.account.role.list.description':
    'Cada rol y la cuenta a la que apunta, con la variante por omisión y las variantes con calificador',
  'help.account.role.list.option.role': 'sólo este rol',
  'help.account.role.list.option.qualifier': 'sólo esta variante con calificador',
  'help.account.role.set.description': 'Reapunta un rol a otra cuenta, o crea una variante con calificador',
  'help.account.role.set.argument.role': 'uno de: {roles}… (ver role list)',
  'help.account.role.set.argument.code': 'código de la cuenta a la que debe apuntar el rol',
  'help.account.role.set.option.qualifier': 'variante por contexto (NULL = el mapeo por omisión)',
  'help.account.role.set.option.note': 'por qué el rol apunta aquí',
  'help.account.role.set.option.dry_run': 'valida e informa, sin escribir nada',
  'help.account.role.seed.description':
    'Crea las cuentas base que falten y mapea cada rol sin asignar (nunca pisa una decisión manual)',
  'help.account.map.description':
    'Mapeos estatutarios por cuenta: código agrupador del SAT (Anexo 24), línea fiscal de EE. UU., NIIF',
  'help.account.map.set.description': 'Asocia la cuenta a un valor de un esquema estatutario',
  'help.account.map.set.argument.code': 'código o id de la cuenta',
  'help.account.map.set.option.scheme': 'esquema: {schemes}',
  'help.account.map.set.option.value': 'el código en ese esquema; un valor vacío borra el mapeo',
  'help.account.map.set.option.year': 'ejercicio cuyo catálogo del SAT valida el código (por omisión, el de hoy)',
  'help.account.map.set.option.dry_run': 'valida e informa, sin escribir nada',
  'help.account.map.list.description': 'Todas las cuentas activas con sus mapeos estatutarios',
  'help.account.map.list.option.scheme': 'muestra sólo la columna de este esquema',
  'help.account.map.import.description':
    'Carga masiva de un esquema estatutario desde CSV — la tarea de alta más pesada de un despacho mexicano',
  'help.account.map.import.argument.file': 'CSV: código,valor (una cuenta por línea; separador coma o punto y coma)',
  'help.account.map.import.option.scheme': 'esquema: {schemes}',
  'help.account.map.import.option.dry_run': 'lee y resuelve todo; no escribe nada',
  'help.account.map.import.option.idempotency_key':
    'llave para reintentar sin riesgo: la misma llave con el mismo archivo devuelve el primer resultado',
  'help.account.map.check.description':
    'Compuerta de cobertura previa al XML de catálogo del Anexo 24: qué cuentas todavía no tienen mapeo',
  'help.account.map.check.option.check':
    'verificaciones a correr, por nombre (disponible: coverage; un valor vacío las lista)',
  'help.account.map.check.option.scheme': 'esquema a verificar',
  'help.account.map.check.option.level': 'retirada: la compuerta ya no mide por nivel de cuenta',
  'help.account.restore.description': 'Vuelve a poner en servicio una cuenta retirada',
  'help.account.restore.argument.code': 'código o id de la cuenta',
  'help.account.restore.option.reason':
    'por qué la cuenta vuelve a estar en servicio; queda en el rastro de auditoría',
  'help.ledger.description': 'El mayor en sí: verificaciones de integridad, borradores viejos, auxiliares y saldos',
  'help.ledger.check.description':
    'Verificaciones del mayor por nombre; sin bandera corre las bloqueantes y sale con 4 si hay hallazgos',
  'help.ledger.check.option.check':
    'verificaciones a correr, separadas por comas (disponibles: {checks}; un valor vacío las lista)',
  'help.ledger.check.option.account': 'acota la verificación `balance` a una sola cuenta',
  'help.ledger.check.option.period':
    'acota la verificación `balance` a un periodo fiscal: 2026-07, su id o una parte de su nombre',
  'help.ledger.stale_draft.description': 'Pólizas en borrador que llevan demasiado tiempo sin contabilizarse',
  'help.ledger.stale_draft.list.description':
    'Borradores con más de N días — el bloqueo número uno de toda lista de verificación del cierre',
  'help.ledger.stale_draft.list.option.days': 'antigüedad mínima en días',
  'help.ledger.stale_draft.list.option.period':
    'sólo los borradores fechados en este periodo fiscal: 2026-07, su id o una parte de su nombre',
  'help.ledger.auxiliary.description':
    'Auxiliar de cuenta: saldo inicial, movimientos y saldo final — la forma XC del SAT',
  'help.ledger.auxiliary.show.description': 'Una cuenta, un periodo: saldo inicial → cada movimiento → saldo final',
  'help.ledger.auxiliary.show.option.account': 'código de la cuenta',
  'help.ledger.auxiliary.show.option.period': 'periodo fiscal: 2026-07, su id o una parte inequívoca de su nombre',
  'help.ledger.balance.description': 'El saldo de una cuenta, descompuesto por periodo, con el estado del periodo',
  'help.ledger.balance.show.description': 'Saldo inicial, cargos, abonos y saldo final de una cuenta, por periodo',
  'help.ledger.balance.show.option.account': 'código o id de la cuenta',
  'help.ledger.balance.show.option.as_of': 'sólo el periodo que contiene esta fecha (AAAA-MM-DD)',
  'help.ledger.balance.show.option.period': 'sólo este periodo: 2026-07, su id o una parte de su nombre',
  'help.ledger.balance.show.option.dim':
    'desglose por dimensión (no disponible: la familia dimension todavía no existe)',
  // ==== MNE-001-241 · help by key, employee, garnishment, isn and payroll (issue #314) ====
  'help.employee.description':
    'El padrón de nómina: dar de alta a un empleado, ver un expediente, listar el padrón, corregir un código postal',
  'help.employee.create.description':
    'Da de alta a un empleado desde un archivo JSON, con sus identificadores fiscales',
  'help.employee.create.option.file': 'objeto JSON con el expediente del empleado (obligatorio)',
  'help.employee.create.option.country': 'el país cuya nómina aplica; prevalece sobre el archivo',
  'help.employee.create.option.hire_date': 'fecha de ingreso (AAAA-MM-DD); prevalece sobre el archivo',
  'help.employee.create.option.pay_schedule': 'un calendario de pago de esta entidad; prevalece sobre el archivo',
  'help.employee.create.option.dry_run': 'ejecuta la escritura real y la revierte: no se guarda nada',
  'help.employee.show.description':
    'Muestra el expediente de un empleado con los identificadores fiscales enmascarados',
  'help.employee.show.argument.employee': 'número de empleado o id',
  'help.employee.show.option.redacted':
    'oculta por completo identificadores, correo y teléfono, para una pantalla compartida',
  'help.employee.list.description':
    'Lista los empleados de la entidad, los activos por omisión, sin identificadores fiscales',
  'help.employee.list.option.country': 'sólo los empleados de este país',
  'help.garnishment.description':
    'Embargos de salario por orden judicial: registrar una orden, ver la cascada, detenerla',
  'help.garnishment.record.description':
    'Registra una orden judicial ya dictada, con su fundamento, su autoridad y sus topes',
  'help.garnishment.record.argument.employee': 'número de empleado o id contra el que va la orden',
  'help.garnishment.record.option.type': 'el tipo de orden, en el vocabulario que guarda la columna',
  'help.garnishment.record.option.amount': 'un importe fijo por periodo',
  'help.garnishment.record.option.percent_disposable':
    'un porcentaje del ingreso DISPONIBLE (bruto menos los impuestos del empleado)',
  'help.garnishment.record.option.percent_gross':
    'un porcentaje del salario BRUTO: dinero distinto del de --percent-disposable',
  'help.garnishment.record.option.priority': 'desempate DENTRO de un rango legal; no decide el rango',
  'help.garnishment.record.option.case':
    'el número de expediente judicial, único por trabajador mientras la orden está viva',
  'help.garnishment.record.option.court': 'la autoridad que dictó la orden (obligatorio)',
  'help.garnishment.record.option.payee': 'a quién se le entrega lo retenido',
  'help.garnishment.record.option.start':
    'la fecha que lleva la orden (AAAA-MM-DD); la retención empieza cuando está ACTIVA',
  'help.garnishment.record.option.exempt_amount':
    'importe exento de la IRS Pub 1494; obligatorio en un embargo fiscal, nada más lo lee',
  'help.garnishment.record.option.supports_second_family':
    '¿este trabajador mantiene a otra familia? decide un tope CCPA de 50 % o 60 %; sin valor por omisión',
  'help.garnishment.record.option.arrears_12wk':
    '¿los adeudos tienen más de doce semanas? suma cinco puntos al tope; sin valor por omisión',
  'help.garnishment.record.option.dry_run':
    'ejecuta el camino real y lo deshace: muestra la orden y la cascada a la que se sumaría',
  'help.garnishment.list.description':
    'Lista las órdenes en la secuencia en que se toma el dinero: rango legal, luego prioridad, luego fecha',
  'help.garnishment.list.argument.employee': 'acota a un trabajador, por número de empleado o id',
  'help.garnishment.list.option.type': 'sólo las órdenes de este tipo',
  'help.garnishment.archive.description':
    'Detiene la retención apagando is_active, y conserva la orden y su historia',
  'help.garnishment.archive.argument.id': 'el id de la orden, como lo imprime `garnishment list`',
  'help.garnishment.archive.option.as_of':
    'la fecha en que cesó la orden (AAAA-MM-DD), que se anota en end_date junto con la suspensión',
  'help.isn.description':
    'Impuesto estatal sobre nóminas: captura las tasas estatales con su fundamento y ve lo que debe una corrida de nómina',
  'help.isn.rate.description': 'Tasas estatales del ISN, por estado y por vigencia',
  'help.isn.rate.set.description': 'Captura una tasa estatal con su vigencia y la ley que la sustenta',
  'help.isn.rate.set.argument.state': 'clave c_Estado del SAT, como está escrita en tus trabajadores (JAL, NLE)',
  'help.isn.rate.set.argument.rate': 'la tasa, como fracción (0.03) o como porcentaje (3%)',
  'help.isn.rate.set.option.effective_from': 'primer día en que aplica esta tasa (AAAA-MM-DD)',
  'help.isn.rate.set.option.superseded_on':
    'día en que entra la siguiente tasa y ésta deja de aplicar (AAAA-MM-DD); omítela mientras sea la vigente',
  'help.isn.rate.set.option.legal_basis': 'la ley y el artículo de donde sale la tasa (obligatorio)',
  'help.isn.rate.set.option.regime': 'cómo lo cobra el estado; el motor sólo calcula tasa_plana',
  'help.isn.rate.set.option.exemption': 'importe mensual exento; sólo con --regime con_exencion',
  'help.isn.rate.set.option.dry_run': 'muestra exactamente lo que se escribiría y a quién alcanza; no escribe nada',
  'help.isn.rate.set.option.yes': 'omite la confirmación',
  'help.isn.rate.list.description': 'Las tasas estatales capturadas, con la vigente en una fecha dada marcada',
  'help.isn.rate.list.option.limit': 'máximo de renglones a devolver',
  'help.isn.rate.list.option.offset': 'salta estos renglones',
  'help.isn.rate.list.option.all': 'todas las vigencias capturadas alguna vez, no sólo la que está en vigor',
  'help.isn.rate.list.option.state': 'sólo este estado (clave c_Estado del SAT)',
  'help.isn.rate.list.option.as_of': 'qué tasa estaba vigente en esta fecha (AAAA-MM-DD; por omisión, hoy)',
  'help.isn.calculate.description':
    'El ISN de una corrida de nómina, un renglón por estado, nombrando cada tasa que falta en lugar de calcular cero',
  'help.isn.calculate.option.run': 'la corrida de nómina a calcular (obligatoria)',
  'help.isn.calculate.option.state': 'acota los renglones a un estado; los hallazgos nunca se ocultan',
  'help.payroll.description': 'Contabilidad de la nómina: el pasivo por prestaciones que nace el día trabajado',
  'help.payroll.accrue.description':
    'Registra el devengo mensual de prestaciones -- aguinaldo, vacaciones y prima vacacional, un asiento de ajuste, irreversible',
  'help.payroll.accrue.option.period': 'periodo a devengar: 2026-03, o cualquier parte inequívoca de su nombre',
  // ---- MNE-001-278 · the writers of the payroll CFDI's party data; see en.ts ----
  'help.employee.edit.description':
    'Corrige lo que el CFDI de nómina declara de un empleado: código postal fiscal, clase de riesgo, estado, salario diario integrado, RFC, CURP, NSS; o registra el nuevo Form W-4 de un empleado de EE. UU.',
  'help.employee.edit.argument.employee': 'número de empleado o id',
  'help.employee.edit.option.postal_code': 'código postal del domicilio fiscal, el de la constancia de situación fiscal (5 dígitos)',
  'help.employee.edit.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.employee.edit.footer':
    'Ejemplos:\n' +
    '  El código postal de la constancia de situación fiscal del empleado:\n' +
    '    mnemosine employee edit E-0042 --postal-code 76028 --reason "Constancia de situación fiscal de noviembre"\n' +
    '  La clase de riesgo y el estado donde trabaja el empleado:\n' +
    '    mnemosine employee edit E-0042 --risk-class 2 --work-state QUE\n' +
    '  RFC, CURP y NSS desde un archivo, un objeto JSON con "rfc", "curp" y "nss", para que nunca queden en el historial:\n' +
    '    mnemosine employee edit E-0042 --file ana-ids.json\n' +
    '  El nuevo Form W-4 de un empleado de EE. UU., un objeto JSON con sus campos, como "form_year" y "filing_status":\n' +
    '    mnemosine employee edit US-0007 --w4 w4-2026.json --reason "W-4 nuevo entregado el 1 de agosto"',
  'help.entity.edit.option.imss_registration': 'registro patronal del IMSS, 11 caracteres; lo declara el CFDI de nómina',
  'platform.entity.edit.imss_registration_updated': 'Registro patronal del IMSS de {name}: {registration}',
  // ---- end of MNE-001-278 ----
  // ---- MNE-001-928 · employee edit sets the payroll CFDI's receiver data; see en.ts ----
  'help.employee.edit.option.file': 'objeto JSON con "rfc", "curp" y/o "nss": los identificadores nunca van en la línea de comandos',
  'help.employee.edit.option.risk_class': 'clase de riesgo de trabajo, de 1 a 5 (99 si no aplica)',
  'help.employee.edit.option.work_state': 'clave del SAT del estado donde trabaja el empleado: JAL, CMX, NLE…',
  'payroll.employee.edit.nothing_to_set':
    'Nada que fijar: pasa --postal-code, --risk-class, --work-state, --sbc o --file (RFC, CURP, NSS), o --w4 (el Form W-4).',
  // ---- end of MNE-001-928 ----
  // ---- MNE-001-1029 · employee edit --sbc; see en.ts ----
  'help.employee.edit.option.sbc':
    'salario diario integrado (SBC), como 524.66: la base de las cuotas del IMSS y el SalarioDiarioIntegrado del CFDI de nómina',
  // ---- end of MNE-001-1029 ----
  // ---- MNE-001-927 · entity risk-premium add | list; see en.ts ----
  'help.entity.risk_premium.description': 'La prima de riesgo de trabajo del registro patronal del IMSS de la entidad, con su vigencia',
  'help.entity.risk_premium.argument.id_or_name': 'id de la entidad, RFC o un fragmento del nombre',
  'help.entity.risk_premium.add.description':
    'Carga una prima de riesgo de trabajo del registro: la paga cada día cotizado de su vigencia',
  'help.entity.risk_premium.add.option.kind': 'qué prima es: {kinds}',
  'help.entity.risk_premium.add.option.since': 'primer día de vigencia (AAAA-MM-DD); un 1 de marzo para una determinación o una rectificación',
  'help.entity.risk_premium.add.option.premium': 'la prima en porcentaje, hasta cinco decimales (1.50000); no para una prima media',
  'help.entity.risk_premium.add.option.class': 'la clase de una prima media, I a V; su prima es la tabla del art. 73 de la LSS',
  'help.entity.risk_premium.add.option.until': 'último día de vigencia, un último día de febrero; obligatorio para una prima media',
  'help.entity.risk_premium.add.option.source':
    'el documento del que sale: la determinación presentada, o la resolución del IMSS y su folio',
  'help.entity.risk_premium.add.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.entity.risk_premium.add.option.json': 'salida JSON',
  'help.entity.risk_premium.add.footer':
    'Ejemplos:\n' +
    '  La prima de la determinación anual presentada en febrero de 2026, vigente de marzo de 2026 a febrero de 2027:\n' +
    '    mnemosine entity risk-premium add EKU9003173C9 --kind annual_determination --premium 1.50000 --since 2026-03-01 --source "Determinación anual, febrero de 2026"\n' +
    '  La prima media de un registro nuevo, hasta el febrero posterior a su primer año calendario completo:\n' +
    '    mnemosine entity risk-premium add EKU9003173C9 --kind class_mean --class II --since 2026-11-10 --until 2028-02-29 --source "Aviso de inscripción patronal"',
  'help.entity.risk_premium.list.description':
    'Lista las primas de riesgo de trabajo cargadas para el registro de la entidad, la vigencia más reciente primero',
  'help.entity.risk_premium.list.footer':
    'Ejemplos:\n' +
    '  Las primas de la empresa y la vigencia de cada una, en JSON:\n' +
    '    mnemosine entity risk-premium list EKU9003173C9 --json',
  'platform.entity.risk_premium.added': '{name}: prima de riesgo de trabajo {premium} % del registro {registration} ({kind}), vigente del {from} al {to}',
  'platform.entity.risk_premium.none': 'No hay prima de riesgo de trabajo cargada para {name}.',
  // ---- end of MNE-001-927 ----
  // ==== MNE-001-231 · help by key, bank account, statement and transaction (issue #314) ====
  'help.bank.description': 'Cuentas bancarias y estados de cuenta: los datos maestros y los estados importados',
  'help.bank.account.description':
    'Las cuentas bancarias como datos maestros: identificadores, moneda y el mapeo 1:1 a la cuenta de mayor',
  'help.bank.account.create.description':
    'Da de alta una cuenta bancaria y valida el dígito verificador de la CLABE, la suma de control del ruteo ' +
    'ABA, la moneda contra la cuenta de mayor y el mapeo 1:1',
  'help.bank.account.create.argument.name': 'nombre con el que se conoce esta cuenta en los libros',
  'help.bank.account.create.option.bank': 'nombre de la institución',
  'help.bank.account.create.option.gl_account':
    'cuenta de mayor a la que se mapea esta cuenta bancaria, 1:1 (código o id)',
  'help.bank.account.create.option.currency': 'código ISO de 3 letras; debe ser la moneda de la cuenta de mayor',
  'help.bank.account.create.option.type':
    'tipo de cuenta; credit-card es un PASIVO y se mapea a una cuenta de mayor de pasivo',
  'help.bank.account.create.option.clabe': 'CLABE; se guarda cifrada y sólo se muestran sus últimos 4 dígitos',
  'help.bank.account.create.option.account_number': 'número de cuenta; se guarda cifrado',
  'help.bank.account.create.option.routing_ach': 'número de ruteo ABA para ACH',
  'help.bank.account.create.option.routing_wire': 'número de ruteo ABA para transferencias (wire)',
  'help.bank.account.create.option.sat_bank_code': 'clave c_Banco del SAT; si se omite, se deriva de la CLABE',
  'help.bank.account.create.option.branch': 'sucursal',
  'help.bank.account.create.option.swift': 'código SWIFT/BIC',
  'help.bank.account.create.option.iban': 'código IBAN',
  'help.bank.account.create.option.foreign_bank':
    'el banco no reside en México: las pólizas declaran la clave c_Banco 999 y el nombre del banco; exige --reason, ' +
    'y ni --sat-bank-code ni --clabe',
  'help.bank.account.create.option.reason':
    'justificación que queda en el rastro de auditoría; obligatoria con --foreign-bank',
  'help.bank.account.create.option.dry_run': 'corre todas las validaciones y la inserción, y luego lo deshace todo',
  'help.bank.account.create.option.json': 'salida en JSON',
  'help.bank.account.list.description':
    'Lista las cuentas con su moneda, tipo, cuenta de mayor, saldo en libros y la última conciliación aprobada',
  'help.bank.account.list.argument.query': 'texto que se busca en el nombre de la cuenta o en el del banco',
  'help.bank.account.list.option.type': 'sólo las cuentas de este tipo',
  'help.bank.account.list.option.currency': 'sólo las cuentas en esta moneda',
  'help.bank.account.list.option.all_entities':
    'todas las entidades del inquilino, para una vista de conjunto del despacho; el alcance sigue acotado dentro del SQL',
  'help.bank.account.show.description':
    'Muestra una cuenta: identificadores enmascarados, clave de banco del SAT, saldo en libros contra saldo del ' +
    'banco y el ancla de la conciliación',
  'help.bank.account.show.argument.account': 'nombre o id de la cuenta',
  'help.bank.account.show.option.redacted':
    'oculta incluso los últimos 4 dígitos de los identificadores, para una pantalla compartida',
  'help.bank.account.edit.description': 'Cambia los datos maestros y registra el antes y el después campo por campo',
  'help.bank.account.edit.argument.account': 'nombre o id de la cuenta',
  'help.bank.account.edit.option.name': 'nuevo nombre de la cuenta',
  'help.bank.account.edit.option.bank': 'nuevo nombre de la institución',
  'help.bank.account.edit.option.branch': 'sucursal; un valor vacío la borra',
  'help.bank.account.edit.option.type': 'tipo de cuenta',
  'help.bank.account.edit.option.currency': 'moneda; se vuelve a verificar contra la cuenta de mayor',
  'help.bank.account.edit.option.clabe': 'CLABE; exige --reason. Un valor vacío la borra',
  'help.bank.account.edit.option.account_number': 'número de cuenta; exige --reason. Un valor vacío lo borra',
  'help.bank.account.edit.option.routing_ach': 'ruteo ABA para ACH; exige --reason. Un valor vacío lo borra',
  'help.bank.account.edit.option.routing_wire':
    'ruteo ABA para transferencias (wire); exige --reason. Un valor vacío lo borra',
  'help.bank.account.edit.option.sat_bank_code': 'clave c_Banco del SAT; un valor vacío la borra',
  'help.bank.account.edit.option.swift': 'código SWIFT/BIC; un valor vacío lo borra',
  'help.bank.account.edit.option.iban': 'código IBAN; un valor vacío lo borra',
  'help.bank.account.edit.option.foreign_bank':
    'el banco no reside en México: las pólizas declaran la clave c_Banco 999 y el nombre del banco; exige --reason',
  'help.bank.account.edit.option.no_foreign_bank': 'quita la marca de banco extranjero; exige --reason',
  'help.bank.account.edit.option.reason':
    'justificación que queda en el rastro de auditoría; obligatoria para los identificadores y la marca de banco extranjero',
  'help.bank.account.edit.option.dry_run': 'aplica el cambio y lo deshace, mostrando lo que cambiaría',
  'help.bank.account.edit.option.json': 'salida en JSON',
  'help.bank.account.set.description':
    'Escribe el mapeo 1:1 a la cuenta de mayor y rechaza el cambio si la cuenta anterior tiene pólizas contabilizadas',
  'help.bank.account.set.argument.account': 'nombre o id de la cuenta',
  'help.bank.account.set.option.gl_account': 'cuenta de mayor a la que se mapea (código o id)',
  'help.bank.account.set.option.reason': 'justificación que queda en el rastro de auditoría; la exige --force',
  'help.bank.account.set.option.dry_run': 'aplica el nuevo mapeo y lo deshace',
  'help.bank.account.set.option.json': 'salida en JSON',
  'help.bank.statement.description':
    'Los estados de cuenta como documentos: importarlos, revisarlos y verificar su integridad',
  'help.bank.statement.import.description':
    'Lee, normaliza y deja en el staging bancario un estado de cuenta, deduplicando por id nativo o por hash del ' +
    'contenido; no contabiliza NADA en el mayor',
  'help.bank.statement.import.argument.file':
    'archivos de estados de cuenta; combínalos con --dir para tomar una carpeta entera',
  'help.bank.statement.import.option.account':
    'cuenta bancaria a la que pertenecen estos estados de cuenta (nombre o id)',
  'help.bank.statement.import.option.format':
    'formato del ARCHIVO (no de la salida; para eso está --json); si se omite, se detecta por el contenido',
  'help.bank.statement.import.option.profile': 'perfil de columnas CSV con el que se lee el archivo',
  'help.bank.statement.import.option.dir': 'importa también todos los archivos de esta carpeta',
  'help.bank.statement.import.option.closing_balance':
    'saldo final que afirmas, para un formato que no lo trae (un CSV); se rechaza si el archivo dice otro',
  'help.bank.statement.import.option.dry_run':
    'lee el archivo, corre las siete verificaciones y deshace la escritura',
  'help.bank.statement.import.option.json': 'salida en JSON',
  'help.bank.statement.list.description':
    'Lista los estados de cuenta importados por cuenta y periodo, con saldo inicial y final, número de líneas y ' +
    'la cadena de saldos',
  'help.bank.statement.list.option.account': 'sólo esta cuenta bancaria (nombre o id)',
  'help.bank.statement.list.option.since':
    'estados de cuenta cuyo periodo TERMINA en esta fecha o después (AAAA-MM-DD)',
  'help.bank.statement.list.option.until':
    'estados de cuenta cuyo periodo EMPIEZA en esta fecha o antes (AAAA-MM-DD)',
  'help.bank.statement.show.description':
    'Muestra un estado de cuenta: número de secuencia electrónica, rango de fechas, hash del archivo original y ' +
    'el perfil aplicado',
  'help.bank.statement.show.argument.id': 'id del estado de cuenta',
  'help.bank.statement.show.option.lines': 'incluye las líneas del estado de cuenta',
  'help.bank.statement.show.option.limit': 'máximo de líneas a listar con --lines (por omisión, 500)',
  'help.bank.statement.check.description':
    'Corre las siete verificaciones de integridad y SALE CON 4 nombrando la que falló',
  'help.bank.statement.check.argument.id': 'un estado de cuenta; sin él, el más reciente de cada cuenta',
  'help.bank.statement.check.option.check':
    'verificaciones a correr, separadas por comas; --check sin valor las lista ({checks})',
  'help.bank.statement.check.option.all':
    'todos los estados de cuenta de la entidad, no sólo el más reciente de cada cuenta',
  'help.bank.statement.check.option.account': 'todos los estados de cuenta de esta cuenta bancaria (nombre o id)',
  'help.bank.statement.check.option.since':
    'sólo los estados de cuenta cuyo periodo termina en esta fecha o después (AAAA-MM-DD)',
  'help.bank.transaction.description':
    'Movimientos bancarios: lo que el banco dice que pasó, antes de que nadie lo explique',
  'help.bank.transaction.list.description':
    'Lista los movimientos bancarios filtrados por cuenta, rango de fechas, dirección, importe, texto, tipo y ' +
    'estado de cotejo',
  'help.bank.transaction.list.argument.query':
    'términos al estilo de hledger: desc:<texto>, amt:[>|<|>=|<=]<importe>; una palabra sin prefijo equivale a desc:',
  'help.bank.transaction.list.option.account': 'sólo esta cuenta bancaria (nombre o id)',
  'help.bank.transaction.list.option.since': 'movimientos en esta fecha o después (AAAA-MM-DD)',
  'help.bank.transaction.list.option.until': 'movimientos en esta fecha o antes (AAAA-MM-DD)',
  'help.bank.transaction.list.option.unmatched': 'sólo los movimientos sin cotejo vigente; atajo de -s unmatched',
  'help.bank.transaction.list.option.direction': 'dinero que entra (importe positivo) o que sale (importe negativo)',
  'help.bank.transaction.list.option.type': 'tipo de movimiento tal como lo clasificó el banco (no su dirección)',
  'help.bank.transaction.show.description':
    'Muestra un movimiento: la línea normalizada, el estado de cuenta del que vino y los cotejos vigentes que lo ' +
    'explican',
  'help.bank.transaction.show.argument.id': 'id del movimiento',
  'help.bank.transaction.show.option.raw':
    'incluye raw_data tal como lo publicó el banco; puede mostrar la contraparte sin enmascarar',
  'help.bank.transaction.reclassify.description':
    'Corrige qué tipo de línea es un movimiento bancario (comisión, interés, cargo, abono, ajuste); se rechaza si ' +
    'el signo no concuerda, si la línea está cotejada o si una póliza de tesorería ya la contabilizó',
  'help.bank.transaction.reclassify.argument.id': 'id del movimiento',
  'help.bank.transaction.reclassify.option.type': 'lo que la línea es en realidad',
  'help.bank.transaction.reclassify.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.bank.transaction.reclassify.option.dry_run': 'corre todas las verificaciones y no escribe nada',
  'help.bank.transaction.reclassify.option.json': 'salida en JSON',
  // ==== MNE-001-232 · help by key, bank match, fee, interest, check and book-item (issue #314) ====
  'help.bank.book_item.description':
    'El otro lado: las líneas de póliza contabilizadas contra la cuenta de mayor del banco, todavía sin sellar',
  'help.bank.book_item.list.description':
    'Lista las líneas de póliza contabilizadas contra la cuenta de mayor del banco que siguen sin sellar, ' +
    'primero la más antigua, con su antigüedad',
  'help.bank.book_item.list.argument.account':
    'cuenta bancaria a cuya cuenta de mayor se contabilizaron las pólizas (nombre o id)',
  'help.bank.book_item.list.option.since': 'pólizas fechadas en este día o después (AAAA-MM-DD)',
  'help.bank.book_item.list.option.until': 'pólizas fechadas en este día o antes (AAAA-MM-DD)',
  'help.bank.book_item.list.option.over_days':
    'sólo lo que lleva MÁS de este número de días sin aparecer en el banco',
  'help.bank.match.description': 'El cotejo de un movimiento bancario contra lo que los libros ya dicen de él',
  'help.bank.match.preview.description':
    'Muestra lo que el motor propondría, con el puntaje desglosado en sus señales y el veredicto de cada ' +
    'compuerta, SIN aplicar nada',
  'help.bank.match.preview.argument.tx_id': 'un movimiento; sin él, todos los no cotejados de --account',
  'help.bank.match.preview.option.account': 'cuenta bancaria a recorrer cuando no se da el id de un movimiento',
  'help.bank.match.preview.option.since': 'movimientos en esta fecha o después (AAAA-MM-DD)',
  'help.bank.match.preview.option.until': 'movimientos en esta fecha o antes (AAAA-MM-DD)',
  'help.bank.match.preview.option.top': 'máximo de MOVIMIENTOS a previsualizar (no de candidatos por movimiento)',
  'help.bank.match.preview.option.min_confidence':
    'sube la confianza del motor que una propuesta necesita para que `run` la aplique (0..1); ' +
    'nunca por debajo del panel (cotejo_umbral_confianza)',
  'help.bank.match.preview.option.max_amount':
    'baja el techo de un cotejo automático; el panel (cotejo_monto_maximo_auto) y el piso inquebrantable ' +
    'siguen ganando',
  'help.bank.match.preview.option.rules_only':
    'una propuesta fuera de la ventana de fechas cuenta como no aplicable',
  'help.bank.match.run.description':
    'Corre el motor sobre una cuenta y un periodo, y aplica SÓLO lo que supera el umbral de confianza, ' +
    'respeta el piso de importe, cae en un periodo abierto y trae una señal dura de importe exacto',
  'help.bank.match.run.option.account': 'cuenta bancaria a recorrer (nombre o id)',
  'help.bank.match.run.option.since': 'movimientos en esta fecha o después (AAAA-MM-DD)',
  'help.bank.match.run.option.until': 'movimientos en esta fecha o antes (AAAA-MM-DD)',
  'help.bank.match.run.option.min_confidence':
    'sube la confianza del motor que una propuesta necesita para aplicarse (0..1); ' +
    'nunca por debajo del panel (cotejo_umbral_confianza)',
  'help.bank.match.run.option.max_amount':
    'baja el techo de un cotejo automático; el panel (cotejo_monto_maximo_auto) y el piso inquebrantable ' +
    'siguen ganando',
  'help.bank.match.run.option.rules_only': 'rechaza una propuesta fuera de la ventana de fechas',
  'help.bank.match.run.option.top': 'máximo de movimientos a evaluar en esta corrida',
  'help.bank.match.run.option.session': 'sesión de conciliación a la que pertenecen estos cotejos',
  'help.bank.match.run.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.match.run.option.json': 'salida en JSON',
  'help.bank.match.apply.description':
    'Aplica la propuesta del motor para los movimientos nombrados en UNA sola transacción, de forma ' +
    'idempotente y ligada a la sesión',
  'help.bank.match.apply.argument.id': 'ids de movimientos bancarios; o pásalos por --stdin',
  'help.bank.match.apply.option.stdin': 'lee los ids de la entrada estándar, separados por espacios en blanco',
  'help.bank.match.apply.option.session': 'sesión de conciliación a la que pertenecen estos cotejos',
  'help.bank.match.apply.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.match.apply.option.yes': 'omite la confirmación agrupada',
  'help.bank.match.apply.option.json': 'salida en JSON',
  'help.bank.match.create.description':
    'Construye un grupo de cotejo explícito de N movimientos bancarios contra M partidas de libros más ' +
    'ajustes, y exige Σbanco = Σlibros + Σajustes',
  'help.bank.match.create.option.account': 'cuenta bancaria a la que pertenece todo el grupo (nombre o id)',
  'help.bank.match.create.option.transaction': 'ids de movimientos bancarios separados por comas: el lado del banco',
  'help.bank.match.create.option.book_item':
    'el lado de libros, separado por comas: <id> para una línea de póliza, o <tipo>:<id> ({types})',
  'help.bank.match.create.option.adjust':
    'ajuste declarado (comisión bancaria, diferencia cambiaria); se puede repetir',
  'help.bank.match.create.option.residual': 'qué pasa con lo que sobra: dejarlo vivo, o cancelarlo contra una cuenta',
  'help.bank.match.create.option.write_off_account': 'cuenta de mayor contra la que se cancela el residual',
  'help.bank.match.create.option.session': 'sesión de conciliación a la que pertenece este grupo',
  'help.bank.match.create.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.match.create.option.json': 'salida en JSON',
  'help.bank.match.unapply.description':
    'Deshace un cotejo con un motivo tipificado y libera el sello de la partida de libros; se rehúsa si la ' +
    'sesión ya está aprobada o contabilizada, y no toca ninguna póliza contabilizada',
  'help.bank.match.unapply.argument.match_id': 'el cotejo a deshacer; todo su grupo se va con él',
  'help.bank.match.unapply.option.reason': 'motivo tipificado, obligatorio: {codes}',
  'help.bank.match.unapply.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.match.unapply.option.yes': 'omite la confirmación',
  'help.bank.match.unapply.option.json': 'salida en JSON',
  'help.bank.fee.description':
    'Las comisiones bancarias como acto contable: el cargo como gasto y su IVA pasado a acreditable en el mes ' +
    'del cargo',
  'help.bank.fee.post.description':
    'Contabiliza las comisiones bancarias del periodo a partir del estado de cuenta, una póliza por cargo, y ' +
    'pasa su IVA de pendiente de acreditar a acreditable',
  'help.bank.fee.post.argument.account': 'cuenta bancaria cuyas comisiones se contabilizan (nombre o id)',
  'help.bank.fee.post.option.period': 'mes cuyas comisiones se contabilizan',
  'help.bank.fee.post.option.iva_rate':
    'tasa de IVA que el cargo ya trae DENTRO, como fracción (0.16 para el 16%); 0 para una comisión exenta. ' +
    'Sin valor por omisión: uno aquí sería una decisión fiscal que nadie toma y nadie ve',
  'help.bank.fee.post.option.max_amount':
    'por encima de esta magnitud el cargo se omite y se le deja a una persona; es una compuerta de ' +
    'confianza, no una validación',
  'help.bank.fee.post.option.json': 'salida en JSON',
  'help.bank.interest.description':
    'Los intereses ganados sobre saldos bancarios: el ingreso por su importe BRUTO y el impuesto que retuvo ' +
    'el banco como pago provisional a favor de la entidad',
  'help.bank.interest.post.description':
    'Contabiliza los intereses del periodo como ingreso y el ISR que retuvo el banco como pago provisional ' +
    'a favor de la entidad, nunca como gasto',
  'help.bank.interest.post.argument.account': 'cuenta bancaria cuyos intereses se contabilizan (nombre o id)',
  'help.bank.interest.post.option.period': 'mes cuyos intereses se contabilizan',
  'help.bank.interest.post.option.rate':
    'tasa de RETENCIÓN de ISR que aplicó el banco, como fracción (0.0125 para el 1.25%); 0 si no retuvo ' +
    'nada. NO es la tasa de interés: el interés es el que dice el estado de cuenta',
  'help.bank.interest.post.option.json': 'salida en JSON',
  'help.bank.check.description':
    'Los cheques en papel como hecho fiscal: cuándo el banco pagó de verdad un cheque, que bajo la LIVA es ' +
    'cuando el pago se entiende efectuado',
  'help.bank.check.reconcile.description':
    'Prueba el cheque contra el movimiento bancario que lo cobró y contabiliza su IVA EN EL MES DEL COBRO: de ' +
    'pendiente de acreditar a acreditable en un pago a proveedor, de no cobrado a trasladado en un cobro de cliente',
  'help.bank.check.reconcile.argument.id': 'pago a proveedor hecho con cheque; se omite con --receipt',
  'help.bank.check.reconcile.option.receipt':
    'cobro de cliente pagado con cheque, por folio (PMT-2026-00042) o id, en lugar de <id>; sin ' +
    '--transaction el abono de su importe se busca en su cuenta bancaria desde su fecha. Se repite para ' +
    'un depósito de varios cheques: un solo abono de exactamente su suma, nombrado con --transaction',
  'help.bank.check.reconcile.option.transaction':
    'el movimiento bancario que lo pagó, nombrado a mano; obligatorio cuando coinciden varios cargos',
  'help.bank.check.reconcile.option.as_of':
    'la fecha de cobro que afirmas (AAAA-MM-DD); se CONTRASTA contra el movimiento, nunca se impone — el ' +
    'cobro lo fecha el banco',
  'help.bank.check.reconcile.option.json': 'salida en JSON',
  // ==== MNE-001-233 · help by key, bank reconciliation, reconciling-item and adjustment (issue #314) ====
  'help.bank.reconciliation.description':
    'La sesión de conciliación: la aritmética de dos lados que hace que `balanced` signifique algo',
  'help.bank.reconciliation.run.description':
    'Pase guiado del mes sobre una cuenta: estado de cuenta, motor de cotejo, sesión y partidas ' +
    'conciliatorias; SIEMPRE se detiene antes de `approve` y `post`, e imprime lo que falta',
  'help.bank.reconciliation.run.argument.account': 'cuenta bancaria a conciliar (nombre o id)',
  'help.bank.reconciliation.run.option.period': 'periodo a conciliar; o pasa --since y --until juntas',
  'help.bank.reconciliation.run.option.since': 'primer día del periodo (AAAA-MM-DD)',
  'help.bank.reconciliation.run.option.until': 'último día del periodo (AAAA-MM-DD)',
  'help.bank.reconciliation.run.option.file':
    'estado de cuenta a importar primero; sin él, se usa el que ya está importado para el periodo',
  'help.bank.reconciliation.run.option.format':
    'formato del ARCHIVO de --file (no de la salida; para eso está --json), como en `bank statement import`',
  'help.bank.reconciliation.run.option.profile': 'perfil de columnas CSV con el que se lee --file',
  'help.bank.reconciliation.run.option.min_confidence':
    'sube la confianza del motor que una propuesta necesita para aplicarse (0..1); ' +
    'nunca por debajo del panel (cotejo_umbral_confianza)',
  'help.bank.reconciliation.run.option.max_amount':
    'baja el techo de un cotejo automático; el panel (cotejo_monto_maximo_auto) y el piso inquebrantable ' +
    'siguen ganando',
  'help.bank.reconciliation.run.option.stop_at':
    'se detiene después de este paso; nunca pasa de `estado`, y nunca llega a `approve` ni a `post`',
  'help.bank.reconciliation.run.option.resume':
    'continúa la sesión ya abierta de este periodo en vez de rehusarse',
  'help.bank.reconciliation.run.option.dry_run': 'recorre el camino real y luego lo deshace',
  'help.bank.reconciliation.run.option.json': 'salida en JSON',
  'help.bank.reconciliation.open.description':
    'Abre la sesión del periodo aseverando que el saldo inicial es igual al cierre de la sesión anterior y ' +
    'rechazando los huecos y los traslapes de fechas',
  'help.bank.reconciliation.open.argument.account': 'cuenta bancaria sobre la que se abre la sesión (nombre o id)',
  'help.bank.reconciliation.open.option.period': 'periodo de la sesión; o pasa --since y --until juntas',
  'help.bank.reconciliation.open.option.since': 'primer día del periodo (AAAA-MM-DD)',
  'help.bank.reconciliation.open.option.until': 'último día del periodo (AAAA-MM-DD)',
  'help.bank.reconciliation.open.option.closing_balance':
    'saldo final que afirmas; se COMPARA contra el estado de cuenta, nunca lo sustituye',
  'help.bank.reconciliation.open.option.statement':
    'el estado de cuenta al que se ata la sesión, cuando el periodo tiene más de uno',
  'help.bank.reconciliation.open.option.baseline':
    'sólo en la primera sesión: el saldo conciliado del que parte la cuenta; se rechaza si no coincide ' +
    'con los libros a la fecha de --baseline-date',
  'help.bank.reconciliation.open.option.baseline_date':
    'fecha de --baseline (AAAA-MM-DD); por omisión, el día anterior al periodo',
  'help.bank.reconciliation.open.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.reconciliation.open.option.json': 'salida en JSON',
  'help.bank.reconciliation.list.description':
    'Lista las sesiones por cuenta, estado y periodo, con la variación CONGELADA y cuántas partidas siguen ' +
    'abiertas',
  'help.bank.reconciliation.list.option.account': 'sólo las sesiones de esta cuenta bancaria (nombre o id)',
  'help.bank.reconciliation.list.option.period': 'sesiones que se traslapan con este periodo',
  'help.bank.reconciliation.list.option.since': 'sesiones que terminan en esta fecha o después (AAAA-MM-DD)',
  'help.bank.reconciliation.list.option.until': 'sesiones que empiezan en esta fecha o antes (AAAA-MM-DD)',
  'help.bank.reconciliation.list.option.all_entities':
    'todas las entidades del inquilino, para una vista de conjunto del despacho; el alcance sigue acotado dentro del SQL',
  'help.bank.reconciliation.status.description':
    'Recalcula la variación EN VIVO e imprime el desglose de los dos lados: saldo del banco, sus partidas una ' +
    'por una, ajustado; saldo de libros, sus partidas, ajustado; y la diferencia',
  'help.bank.reconciliation.status.argument.session': 'id de la sesión; sin él, la que está en curso en --account',
  'help.bank.reconciliation.status.option.account': 'cuenta bancaria cuya sesión en curso se lee (nombre o id)',
  'help.bank.reconciliation.status.option.tolerance':
    'residuo que el cierre puede absorber; sólo vale donde la política de tolerancia admite uno',
  'help.bank.reconciliation.close.description':
    'Recalcula la aritmética completa y pasa la sesión a `balanced` SÓLO si la variación es exactamente cero ' +
    '(o queda dentro de la tolerancia de la política) y toda partida está clasificada y fechada',
  'help.bank.reconciliation.close.argument.session': 'sesión a cerrar',
  'help.bank.reconciliation.close.option.tolerance':
    'residuo que este cierre puede absorber; se rechaza si la política de tolerancia no admite uno',
  'help.bank.reconciliation.close.option.dry_run': 'lo hace todo y luego lo deshace',
  'help.bank.reconciliation.close.option.yes': 'omite la confirmación',
  'help.bank.reconciliation.close.option.json': 'salida en JSON',
  'help.bank.reconciliation.approve.description':
    'Firma la sesión exigiendo que el aprobador no sea el preparador, y congela una instantánea inmutable con ' +
    'un hash de sus miembros y de sus saldos',
  'help.bank.reconciliation.approve.argument.session': 'sesión cuadrada a firmar',
  'help.bank.reconciliation.approve.option.reason':
    'por qué se firma; queda en la sesión y en el rastro de auditoría',
  'help.bank.reconciliation.approve.option.json': 'salida en JSON',
  'help.bank.reconciliation.reopen.description':
    'Reabre una sesión aprobada o contabilizada y la regresa a in_progress, retira su firma (el rastro de ' +
    'auditoría la conserva) y revierte los asientos que contabilizó un `post`; se rechaza si la cubre un ' +
    'periodo fiscal cerrado',
  'help.bank.reconciliation.reopen.argument.session': 'sesión aprobada o contabilizada a reabrir',
  'help.bank.reconciliation.reopen.option.json': 'salida en JSON',
  'help.bank.reconciliation.post.description':
    'Contabiliza los asientos de ajuste aprobados y sella como conciliadas las líneas de libros de la sesión, ' +
    'bloqueando su edición, su cancelación y su cambio de fecha',
  'help.bank.reconciliation.post.argument.session': 'sesión aprobada a contabilizar',
  'help.bank.reconciliation.post.option.json': 'salida en JSON',
  'help.bank.reconciliation.generate.description':
    'Genera el estado de conciliación bancaria de dos lados para el expediente de auditoría: json para el ' +
    'documento entero, md/csv/tsv para el estado en renglones, texto plano para imprimir',
  'help.bank.reconciliation.generate.argument.session': 'sesión de la que se escribe el estado de conciliación',
  'help.bank.reconciling_item.description':
    'Las partidas conciliatorias como renglones: lo que explica la diferencia, con antigüedad, responsable, ' +
    'fecha esperada y escalamiento',
  'help.bank.reconciling_item.list.description':
    'Lista las partidas conciliatorias tipificadas de una sesión —cheques en circulación, depósitos en ' +
    'tránsito, cargos del banco, errores— con antigüedad, responsable, fecha esperada de liquidación y ' +
    'escalamiento',
  'help.bank.reconciling_item.list.argument.session': 'id de la sesión de conciliación',
  'help.bank.reconciling_item.list.option.type': 'sólo las partidas de este tipo: {types}',
  'help.bank.reconciling_item.list.option.over_days': 'sólo lo que lleva MÁS de este número de días desde su fecha',
  'help.bank.reconciling_item.assign.description':
    'Asigna a una partida conciliatoria un responsable, una fecha esperada de liquidación y notas',
  'help.bank.reconciling_item.assign.argument.session': 'id de la sesión de conciliación',
  'help.bank.reconciling_item.assign.argument.item': 'id de la partida conciliatoria',
  'help.bank.reconciling_item.assign.option.owner': 'quién persigue esta partida',
  'help.bank.reconciling_item.assign.option.expected': 'fecha esperada de liquidación (AAAA-MM-DD)',
  'help.bank.reconciling_item.assign.option.clear_expected': 'quita la fecha esperada en vez de fijar una',
  'help.bank.reconciling_item.assign.option.escalation': 'estado de escalamiento: {values}',
  'help.bank.reconciling_item.assign.option.note': 'nota que se guarda con la partida',
  'help.bank.reconciling_item.assign.option.json': 'salida en JSON',
  'help.bank.reconciling_item.correct.description':
    'Dice qué era de verdad una partida conciliatoria, cuando la propuesta automática se equivocó',
  'help.bank.reconciling_item.correct.argument.session': 'id de la sesión de conciliación',
  'help.bank.reconciling_item.correct.argument.item': 'id de la partida conciliatoria',
  'help.bank.reconciling_item.correct.option.type': 'lo que es en realidad: {types}',
  'help.bank.reconciling_item.correct.option.amount':
    'su nueva aportación a la conciliación; obligatoria cuando el tipo cambia de lado',
  'help.bank.reconciling_item.correct.option.json': 'salida en JSON',
  'help.bank.adjustment.description':
    'Las comisiones, el IVA, los intereses y las retenciones que una conciliación descubre, creados como ' +
    'BORRADORES',
  'help.bank.adjustment.create.description':
    'Crea la comisión, el IVA, los intereses, la retención de ISR o la corrección de un error que se encontró ' +
    'en la sesión COMO BORRADOR en espera de `mnemosine review`; nunca contabiliza nada por su cuenta',
  'help.bank.adjustment.create.argument.session': 'sesión de conciliación a la que pertenece el ajuste',
  'help.bank.adjustment.create.option.type': 'qué es el ajuste',
  'help.bank.adjustment.create.option.amount':
    'CON SIGNO según su efecto en la cuenta bancaria: negativo es lo que sale de la cuenta, positivo lo que ' +
    'entra',
  'help.bank.adjustment.create.option.gl_account':
    'cuenta de mayor de la contrapartida; obligatoria para los tipos cuyo rol contable todavía no está ' +
    'sembrado ({types})',
  'help.bank.adjustment.create.option.item': 'la partida conciliatoria que este ajuste explica',
  'help.bank.adjustment.create.option.json': 'salida en JSON',
  // ==== MNE-001-236 · help by key, invoice and customer (issue #314) ====
  'help.invoice.description':
    'Facturas de clientes: capturarlas en borrador, revisarlas, emitirlas al mayor y anularlas (aquí nunca se timbran)',
  'help.invoice.list.description': 'Lista facturas por cliente, estado, periodo o días de atraso',
  'help.invoice.list.argument.search': 'texto que se busca en el folio de la factura o en el nombre del cliente',
  'help.invoice.list.option.customer': 'sólo este cliente (número, nombre o id)',
  'help.invoice.list.option.overdue_days': 'sólo las facturas abiertas con al menos este número de días de atraso',
  'help.invoice.show.description': 'Muestra una factura con sus líneas, el efectivo aplicado y su póliza',
  'help.invoice.show.argument.ref': 'folio de la factura (INV-2026-00042) o id',
  'help.invoice.create.description':
    'Crea una factura en BORRADOR desde cero: un documento local, ni contabilizado ni timbrado',
  'help.invoice.create.option.customer': 'número, nombre o id del cliente',
  'help.invoice.create.option.line':
    'una línea: "account=4100;qty=2;price=1500;tax-rate=16;description=…". tax-rate= es una TASA en % ' +
    '(16 quiere decir 16%), no un importe. La lista de claves está abajo',
  'help.invoice.create.option.from_file': 'arreglo JSON de líneas en vez de repetir --line',
  'help.invoice.create.option.date': 'fecha de la factura (AAAA-MM-DD); por omisión, hoy',
  'help.invoice.create.option.due_date':
    'fecha de vencimiento; por omisión, la que resulta de las condiciones de pago del cliente',
  'help.invoice.create.option.currency': 'moneda de facturación; por omisión, la del cliente',
  'help.invoice.create.option.terms': 'condiciones de pago que se imprimen en el documento',
  'help.invoice.create.option.memo': 'observaciones',
  'help.invoice.create.option.po_number': 'la orden de compra del cliente contra la que se factura',
  'help.invoice.create.option.json': 'salida en JSON',
  'help.invoice.issue.description':
    'Emite una factura: contabiliza cargo a cuentas por cobrar / abono a ingresos / abono a IVA trasladado. ' +
    'No la timbra ni la entrega',
  'help.invoice.issue.argument.ref': 'folio de la factura o id',
  'help.invoice.issue.option.json': 'salida en JSON',
  'help.invoice.void.description':
    'Anula una factura local y revierte su póliza; se niega si está timbrada o cobrada',
  'help.invoice.void.argument.ref': 'folio de la factura o id',
  'help.invoice.void.option.json': 'salida en JSON',
  'help.invoice.edit.description':
    'Edita una factura en BORRADOR: fechas, observaciones o sus líneas (las emitidas se anulan o se corrigen ' +
    'con una nota de crédito, nunca se editan)',
  'help.invoice.edit.argument.ref': 'folio de la factura o id',
  'help.invoice.edit.option.line':
    'REEMPLAZA todas las líneas: "account=4100;qty=2;price=1500;tax-rate=16;…" (se puede repetir). ' +
    'La lista de claves está en invoice create --help',
  'help.invoice.edit.option.from_file': 'arreglo JSON de líneas en vez de repetir --line',
  'help.invoice.edit.option.date': 'nueva fecha de la factura (AAAA-MM-DD)',
  'help.invoice.edit.option.due_date': 'nueva fecha de vencimiento',
  'help.invoice.edit.option.memo': 'nuevas observaciones',
  'help.invoice.edit.option.po_number': 'nueva referencia de la orden de compra',
  'help.invoice.edit.option.json': 'salida en JSON',
  'help.invoice.delete.description':
    'Elimina un BORRADOR que nunca tocó el mayor; su folio queda como un hueco documentado',
  'help.invoice.delete.argument.ref': 'folio de la factura o id',
  'help.invoice.delete.option.json': 'salida en JSON',
  'help.invoice.series.description':
    'Series de folios: los contadores de los que esta entidad toma el folio de cada documento',
  'help.invoice.series.list.description': 'Lista los contadores de folios, el último folio emitido y el siguiente',
  'help.invoice.series.check.description':
    'Reporta los huecos de la serie de folios de las facturas; un hueco con rastro de auditoría está explicado, ' +
    'uno sin él es un hallazgo',
  'help.invoice.series.check.option.year': 'sólo este ejercicio fiscal de la serie',
  'help.invoice.series.check.option.strict': 'sale con 4 aunque todos los huecos estén explicados',
  'help.customer.description': 'Clientes: el archivo maestro de cuentas por cobrar, con el saldo que debe cada uno',
  'help.customer.list.description':
    'Lista los clientes con sus condiciones de pago, su estado de crédito y el saldo que deben',
  'help.customer.list.argument.query': 'texto que se busca en el nombre o en el número del cliente',
  'help.customer.list.option.overdue': 'sólo los clientes con algo vencido',
  'help.customer.list.option.balance_gt':
    'sólo los clientes cuyo saldo a valor en libros, en la moneda funcional, pase de este importe (un documento en otra moneda pesa al tipo de cambio con que se registró)',
  'help.customer.list.option.inactive': 'muestra los clientes archivados en vez de los activos',
  'help.customer.show.description':
    'Muestra un cliente: perfil, identificador fiscal, crédito, saldo y documentos abiertos',
  'help.customer.show.argument.ref': 'número, nombre o id del cliente',
  'help.customer.create.description':
    'Da de alta un cliente con su identificador fiscal, sus condiciones de pago y su moneda',
  'help.customer.create.option.name': 'razón social',
  'help.customer.create.option.first_name': 'nombre de pila, para una persona física',
  'help.customer.create.option.last_name': 'apellidos, para una persona física',
  'help.customer.create.option.tax_id': 'RFC (MX), EIN (EE. UU.) o número de IVA (VAT)',
  'help.customer.create.option.tax_id_type': 'uno de: {types}; se infiere del país de la entidad',
  'help.customer.create.option.email': 'correo del contacto de facturación',
  'help.customer.create.option.phone': 'teléfono de contacto',
  'help.customer.create.option.terms': 'condiciones de pago, p. ej. "Net 30"',
  'help.customer.create.option.currency': 'moneda de facturación (3 letras)',
  'help.customer.create.option.json': 'salida en JSON',
  'help.customer.edit.description':
    'Cambia los datos comerciales y de contacto; nunca el perfil fiscal ni los datos de crédito',
  'help.customer.edit.argument.ref': 'número, nombre o id del cliente',
  'help.customer.edit.option.name': 'nueva razón social',
  'help.customer.edit.option.first_name': 'nuevo nombre de pila',
  'help.customer.edit.option.last_name': 'nuevos apellidos',
  'help.customer.edit.option.email': 'nuevo correo de facturación',
  'help.customer.edit.option.phone': 'nuevo teléfono',
  'help.customer.edit.option.terms': 'nuevas condiciones de pago',
  'help.customer.edit.option.notes': 'notas libres que se guardan con el cliente',
  'help.customer.edit.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.customer.archive.description': 'Desactiva un cliente; se rechaza mientras siga debiendo algo',
  'help.customer.archive.argument.ref': 'número, nombre o id del cliente',
  'help.customer.restore.description': 'Reactiva un cliente archivado',
  'help.customer.restore.argument.ref': 'número, nombre o id del cliente',
  'help.customer.restore.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.customer.tax.description':
    'El perfil fiscal contra el que se timbra el CFDI 4.0: RFC, régimen fiscal, código postal y UsoCFDI',
  'help.customer.tax.show.description':
    'Muestra el perfil fiscal y lo que falta para poder timbrarle un CFDI a este cliente',
  'help.customer.tax.show.argument.ref': 'número, nombre o id del cliente',
  'help.customer.tax.set.description':
    'Fija el RFC, el régimen fiscal, el código postal o el UsoCFDI y los valida contra los catálogos del SAT ' +
    'antes de escribir',
  'help.customer.tax.set.argument.ref': 'número, nombre o id del cliente',
  'help.customer.tax.set.option.rfc': 'el RFC (se valida su forma: {shape})',
  'help.customer.tax.set.option.tax_regime': 'código de c_RegimenFiscal: 601, 612, 626…',
  'help.customer.tax.set.option.postal_code': 'código postal del domicilio fiscal (5 dígitos)',
  'help.customer.tax.set.option.uso_cfdi': 'c_UsoCFDI por omisión: G01, G03, P01…',
  'help.customer.tax.set.option.reason': 'justificación que queda en el rastro de auditoría; obligatoria con --rfc',
  'help.customer.tax.set.option.json': 'salida en JSON',
  'help.customer.tax.list.description':
    'El control previo a facturar: clientes cuyo perfil fiscal está incompleto o mal formado',
  'help.customer.tax.list.option.missing': 'sólo los clientes a los que hoy NO se les podría timbrar un CFDI',
  // ==== MNE-001-237 · help by key, receipt, credit-note and rep (issue #314) ====
  'help.receipt.description':
    'Cobros a clientes: registrar el dinero, aplicar el saldo a cuenta, desaplicar y reversar cheques devueltos',
  'help.receipt.record.option.amount': 'importe, en la moneda del documento',
  'help.receipt.record.option.date': 'fecha valor (AAAA-MM-DD); por omisión, hoy',
  'help.receipt.record.option.method': 'forma de pago, una de: cash, check, ach, wire, spei, credit_card, other',
  'help.receipt.record.option.bank':
    'nombre o id de la cuenta bancaria; sin ella se usa la cuenta del rol `banco` de la entidad',
  'help.receipt.record.option.bank_amount':
    'lo que abonó el banco, en la moneda de la cuenta bancaria, cuando no es la del cobro: la diferencia contra el tipo de la factura es fluctuación cambiaria realizada (fx_payment_through_other_currency_account = bank_amount)',
  'help.receipt.record.option.reference': 'referencia bancaria o número de transferencia',
  'help.receipt.record.option.json': 'salida en JSON',
  'help.receipt.show.description':
    'Muestra un cobro: sus aplicaciones (vigentes e historial), el estado de su REP y su póliza',
  'help.receipt.show.argument.ref': 'número del cobro (PMT-2026-00042) o id',
  'help.receipt.list.description': 'Lista cobros por cliente, fecha, estado de aplicación o REP faltante',
  'help.receipt.list.option.customer': 'sólo este cliente (número, nombre o id)',
  'help.receipt.list.option.unapplied': 'sólo los cobros con un remanente a cuenta',
  'help.receipt.list.option.needs_rep': 'sólo los cobros completados sin un REP ligado',
  'help.receipt.apply.argument.ref': 'número o id del cobro',
  'help.receipt.apply.option.invoice':
    'factura con importe: "INV-2026-00042:2500" (repetible), o sólo el folio junto con --amount',
  'help.receipt.apply.option.amount': 'importe para una sola --invoice que no trae importe',
  'help.receipt.apply.option.json': 'salida en JSON',
  'help.receipt.unapply.description':
    'Desaplica un cobro de una factura como un evento NUEVO: la reabre y devuelve el dinero al saldo a cuenta',
  'help.receipt.unapply.argument.ref': 'número o id del cobro',
  'help.receipt.unapply.option.invoice': 'la factura de la que se desaplica',
  'help.receipt.unapply.option.reason': 'por qué: queda en el rastro de auditoría y en la descripción de la póliza',
  'help.receipt.unapply.option.json': 'salida en JSON',
  'help.receipt.reverse.argument.ref': 'número o id del cobro',
  'help.receipt.reverse.option.fee':
    'comisión bancaria cobrada por la devolución (aún no se admite: necesita una cuenta con el rol de comisiones)',
  'help.receipt.reverse.option.json': 'salida en JSON',
  'help.credit_note.description':
    'Notas de crédito: devoluciones, descuentos y correcciones contra la cuenta por cobrar (aquí nunca se timbran)',
  'help.credit_note.create.description':
    'Crea una nota de crédito en BORRADOR, ligada a su factura (vínculo fiscal) o suelta con un cliente explícito',
  'help.credit_note.create.option.type': 'uno de: {types}',
  'help.credit_note.create.option.amount': 'subtotal del crédito, antes de impuestos',
  'help.credit_note.create.option.tax': 'parte de impuesto (IVA) del crédito',
  'help.credit_note.create.option.invoice':
    'la factura que acredita esta nota (recomendado: de ella depende el lado del IVA)',
  'help.credit_note.create.option.customer': 'el cliente, cuando no hay factura ligada',
  'help.credit_note.create.option.relates_to': 'UUID del CFDI original, cuando la factura no está en el sistema',
  'help.credit_note.create.option.date':
    'fecha del crédito (AAAA-MM-DD); por omisión, hoy en la zona de la política zona_horaria',
  'help.credit_note.create.option.memo': 'observaciones',
  'help.credit_note.create.option.json': 'salida en JSON',
  'help.credit_note.show.description':
    'Muestra una nota de crédito con sus aplicaciones, su saldo disponible y su póliza',
  'help.credit_note.show.argument.ref': 'número de la nota de crédito (CN-2026-00042) o id',
  'help.credit_note.list.description': 'Lista notas de crédito por cliente, tipo, estado o saldo sin aplicar',
  'help.credit_note.list.option.customer': 'sólo este cliente (número, nombre o id)',
  'help.credit_note.list.option.type': 'sólo este tipo: {types}',
  'help.credit_note.list.option.open':
    'sólo las notas emitidas con saldo por aplicar (el crédito vigente del cliente)',
  'help.credit_note.issue.description':
    'Emite la nota: postea cargo a devoluciones + cargo al IVA / abono a clientes. No timbra',
  'help.credit_note.issue.argument.ref': 'número o id de la nota de crédito',
  'help.credit_note.issue.option.json': 'salida en JSON',
  'help.credit_note.apply.description':
    'Aplica una nota emitida a facturas; lo que no se aplica queda como crédito del cliente',
  'help.credit_note.apply.argument.ref': 'número o id de la nota de crédito',
  'help.credit_note.apply.option.invoice':
    'factura con importe: "INV-2026-00042:2500" (repetible), o sólo el folio junto con --amount',
  'help.credit_note.apply.option.amount': 'importe para una sola --invoice que no trae importe',
  'help.credit_note.apply.option.dry_run': 'recorre el camino real y lo revierte al final',
  'help.credit_note.apply.option.json': 'salida en JSON',
  'help.rep.description': 'Complementos de pago (REP): a qué le falta uno, y los aparcados por reintentar',
  'help.rep.missing.description': 'Pagos y cobros cuyo REP no ha llegado o no se ha emitido',
  'help.rep.missing.list.description':
    'received: facturas PPD de proveedor pagadas sin el REP del proveedor (el REP sostiene el acreditamiento del IVA); issued: nuestros cobros sin REP',
  'help.rep.missing.list.option.direction': 'received (por omisión) o issued',
  'help.rep.missing.list.option.min_amount': 'sólo los pagos de este importe o más',
  'help.rep.reconcile.description':
    'Reintenta los REP aparcados (needs_review): se puede repetir sin riesgo, y los nodos ya resueltos se saltan',
  'help.rep.reconcile.option.limit': 'máximo de REP aparcados que se reintentan',
  'help.rep.reconcile.option.dry_run': 'lista lo que se reintentaría, sin reintentar nada',
  // ==== MNE-001-238 · help by key, bill and vendor (issue #314) ====
  'help.bill.description': 'Facturas de proveedor: capturar, codificar, revisar y aprobar lo que debemos',
  'help.bill.list.description':
    'Lista las facturas de proveedor filtradas por proveedor, estado, fecha del documento, fecha contable ' +
    'o fecha de vencimiento',
  'help.bill.list.argument.search':
    'texto que se busca en el número propio, en el folio del proveedor o en el nombre del proveedor',
  'help.bill.list.option.vendor': 'sólo este proveedor (número, nombre o id)',
  'help.bill.list.option.due_before': 'sólo las facturas que vencen en esta fecha o antes (AAAA-MM-DD)',
  'help.bill.list.option.open':
    'sólo las facturas con saldo por pagar (excluye las pagadas, las anuladas y las canceladas)',
  'help.bill.show.description':
    'Muestra una factura de proveedor con sus líneas, su póliza y el CFDI del que proviene',
  'help.bill.show.argument.bill': 'número propio, folio del proveedor o id',
  'help.bill.show.option.no_lines': 'sólo el encabezado',
  'help.bill.show.option.journal': 'incluye la póliza que generó la aprobación',
  'help.bill.show.option.cfdi': 'incluye el CFDI del que proviene la factura, cuando proviene de uno',
  'help.bill.create.description': 'Captura una factura de proveedor con sus líneas y su codificación contable',
  'help.bill.create.argument.vendor': 'número, nombre o id del proveedor',
  'help.bill.create.option.vendor': 'número, nombre o id del proveedor (lo mismo que el argumento posicional)',
  'help.bill.create.option.vendor_invoice_number': 'el número o folio que el propio proveedor le dio a su factura',
  'help.bill.create.option.bill_date': 'fecha del documento (AAAA-MM-DD); por omisión, hoy',
  'help.bill.create.option.due_date':
    'fecha de vencimiento (AAAA-MM-DD); por omisión, la que resulta de las condiciones de pago del proveedor',
  'help.bill.create.option.line':
    'una línea, se puede repetir: "account=5100;qty=1;price=1000;tax-amount=160". La lista de claves está abajo',
  'help.bill.create.option.currency': 'código ISO de 3 letras; por omisión, la moneda del proveedor',
  'help.bill.create.option.terms':
    'condiciones de pago que se registran en la factura; por omisión, las del proveedor',
  'help.bill.create.option.description': 'a qué corresponde esta factura',
  'help.bill.create.option.from_file': 'lee la factura de un archivo JSON en lugar de teclearla: {shape}',
  'help.bill.create.option.json': 'salida en JSON',
  'help.bill.line.description': 'Codificación de las líneas',
  'help.bill.line.set.description': 'Recodifica una línea de una factura que todavía no está aprobada',
  'help.bill.line.set.argument.bill': 'número propio, folio del proveedor o id',
  'help.bill.line.set.option.line': 'número de la línea que se cambia',
  'help.bill.line.set.option.account': 'cuenta de gasto, por código',
  'help.bill.line.set.option.cost_center': 'id del centro de costo',
  'help.bill.line.set.option.project': 'id del proyecto',
  'help.bill.line.set.option.description': 'descripción de la línea',
  'help.bill.approve.description':
    'Aprueba una factura de proveedor y reconoce el pasivo en el mayor (cargo a gasto e IVA / abono a ' +
    'cuentas por pagar)',
  'help.bill.approve.argument.bill': 'número propio, folio del proveedor o id',
  'help.bill.approve.option.json': 'salida en JSON',
  'help.bill.inbox.description':
    'Bandeja de CFDI recibidos: pre-registros que esperan convertirse en facturas de proveedor',
  'help.bill.inbox.list.description': 'La cola de CFDI: qué llegó, de quién es y qué lo detiene',
  'help.bill.inbox.list.option.processing_mode': 'cómo debe procesarse: {modes}',
  'help.bill.inbox.list.option.requires_approval': 'sólo los que esperan una aprobación previa',
  'help.bill.inbox.list.option.vendor': 'sólo este proveedor (número, nombre o id)',
  'help.bill.inbox.edit.description':
    'Codifica a mano un pre-registro: la cuenta (y el centro de costo) de una línea, o su cuenta por omisión',
  'help.bill.inbox.edit.argument.id': 'un pre-registro, por su id',
  'help.bill.inbox.edit.option.line':
    'número de la línea que se codifica; sin él, --account es la cuenta por omisión de toda línea que no tenga una',
  'help.bill.inbox.edit.option.account':
    'cuenta de gasto, por código o id; para un CFDI que emitió esta entidad, la cuenta de ingresos',
  'help.bill.inbox.edit.option.cost_center': 'id del centro de costo de la línea de --line',
  'help.bill.inbox.run.description':
    'Convierte pre-registros en facturas de proveedor, o los aprueba, rechaza y programa en masa',
  'help.bill.inbox.run.argument.id': 'un pre-registro, por su id',
  'help.bill.inbox.run.option.action': 'qué hacer con la selección',
  'help.bill.inbox.run.option.bulk': 'actúa sobre todo lo que selecciona --query, en vez de un solo id',
  'help.bill.inbox.run.option.query': 'selección para --bulk, en pares clave=valor separados por comas: {keys}',
  'help.bill.inbox.run.option.batch':
    'lote de procesamiento en el que se programa; obligatorio con --action set-batch',
  'help.bill.inbox.run.option.allow_new_vendor':
    'autoriza dar de alta como proveedor al emisor del CFDI cuando no está en el catálogo; sin esta bandera, ' +
    'esos CFDI se rechazan',
  'help.bill.inbox.run.option.reason': 'por qué se rechaza; obligatorio con --action reject',
  'help.bill.inbox.run.option.note': 'anotación que se guarda con la aprobación',
  'help.bill.inbox.run.option.dry_run': 'calcula y muestra el efecto completo; no escribe nada',
  'help.bill.inbox.run.option.json': 'salida en JSON',
  // ---- MNE-001-947 · bill void: its refusals, its panel key and its leaf (issue #1079) ----
  /** The refusals of `voidBill`. `applications` and `corrections` count what still stands on the bill. */
  'bill.void.settled':
    '{bill} no se debe entero: {applications, plural, =0 {ninguna aplicación de pago} one {# aplicación de pago} other {# aplicaciones de pago}} y {corrections, plural, =0 {ninguna corrección de IVA acreditado de más} one {# corrección de IVA acreditado de más} other {# correcciones de IVA acreditado de más}} siguen vivas sobre él. Deshaz primero cada aplicación con `payment unapply <pago> --bill {bill} --reason "<por qué>"`; una corrección se deshace revirtiendo su póliza. No se escribió nada.',
  /** `notes`: the UUID of each received credit note whose entry stands. */
  'bill.void.credit_note':
    '{bill} fue bajado por una nota de crédito recibida que sigue viva ({notes}). Deshacer una nota de crédito recibida todavía no está construido, así que este gasto no se puede anular. No se escribió nada.',
  'bill.void.not_voidable': '{bill} está en {status}: lo que se puede anular es un borrador, o un gasto aprobado que se debe entero. No se escribió nada.',
  'bill.void.opening':
    '{bill} entró con el saldo de apertura y comparte su póliza: anularlo revertiría toda la apertura. Revierte la apertura y cárgala otra vez sin este documento. No se escribió nada.',
  'bill.void.closed_period':
    'La póliza de {bill} tiene fecha {date}, en un periodo que no está abierto, y bill_void_mirror_date dice que su espejo lleva esa fecha. Contesta la política del periodo cerrado para fecharlo hoy (`mnemosine pending define cfdi_periodo_cerrado periodo_actual`), o reabre el periodo. No se escribió nada.',
  'bill.void.race': '{bill} cambió mientras se anulaba; no se escribió nada.',
  'policy.bill_void_mirror_date.question': 'Se anula un gasto de proveedor ya aprobado: ¿qué fecha lleva el espejo de su póliza?',
  'policy.bill_void_mirror_date.impact':
    'Gobierna `bill void`; bill-service.ts la lee una vez por cada anulación. Con cualquiera de las dos respuestas el espejo regresa cada renglón de la póliza del gasto: el gasto, el pasivo y el IVA aparcado en la 1135. Con "void_date" el espejo lleva la fecha del día de la anulación en la zona horaria de la entidad, como fecha el suyo `invoice void`, así que no se mueve ningún mes ya cerrado o declarado. Con "bill_date" el espejo lleva la fecha de la póliza del gasto, así que el mes del gasto se lee como si el gasto nunca hubiera existido; cuando ningún periodo abierto contiene ese día decide la clave cfdi_periodo_cerrado, y sólo su respuesta "periodo_actual" fecha el espejo el día de la anulación: con cualquier otra respuesta la anulación se niega y no se escribe nada.',
  'policy.bill_void_mirror_date.rationale':
    'Una póliza posteada se corrige con una reversa y nunca se edita (NIF B-1, como la traen la migración 041 y el manual de contabilidad de este sistema), y la reversa es un acto del día en que se hace. Fechar el espejo ese día no cambia ningún mes ya cerrado o declarado, la opción conservadora de ADR-0006. Un CFDI se puede cancelar hasta el mes en que se debe presentar la declaración anual de su ejercicio (CFF art. 29-A, como lo cita el manual de cuentas por pagar de este sistema), así que una cancelación puede llegar después de declarado el mes del gasto. También se acepta leer el CFDI cancelado como nunca emitido y fechar el espejo con el gasto; en un mes ya declarado eso pide una complementaria (CFF art. 32).',
  'policy.bill_void_mirror_date.why':
    'Cuando un proveedor cancela un CFDI que ya aprobaste, algunos despachos sacan el gasto el día en que se enteran; otros lo sacan del mes en que se registró y corrigen ese mes. La póliza es la misma en los dos casos.',
  'policy.bill_void_mirror_date.what':
    'Con "void_date" fecho el espejo el día en que anulas el gasto. Con "bill_date" lo fecho el día de la póliza del gasto, y cuando ese periodo no está abierto sigo cfdi_periodo_cerrado.',
  'policy.bill_void_mirror_date.if_skipped': 'Fecho el espejo el día de la anulación.',
  'policy.bill_void_mirror_date.option.void_date': 'El día de la anulación, como `invoice void`',
  'policy.bill_void_mirror_date.option.bill_date': 'El día de la póliza del gasto, como si el gasto nunca hubiera existido',
  /** `bill void`: the question, the receipt and the notice. `mirror` says what the ledger gets; `by`, what dated a posted mirror. */
  'ap.bill.void.confirm':
    '¿Anular {bill} ({total} {currency}) de {entity}? {mirror, select, posted {El espejo de su póliza se postea con fecha {date}.} by_hand {Su póliza ya tiene el espejo {entry}: no se postea ninguno.} other {Nunca llegó al mayor: no se postea nada.}} Esto no se deshace.',
  'ap.bill.void.no_terminal':
    'Esto anula un gasto y no hay terminal donde confirmar. Re-ejecuta con --yes cuando lo tengas decidido, o con --dry-run para ver el espejo.',
  'ap.bill.void.result':
    '{mode, select, dry_run {Se anularía {bill}} other {{bill} anulado}} · {mirror, select, posted {espejo {entry} con fecha {date} por {by, select, void_date {bill_void_mirror_date = void_date} bill_date {bill_void_mirror_date = bill_date} other {bill_void_mirror_date = bill_date y cfdi_periodo_cerrado = periodo_actual, porque su periodo no está abierto}}} by_hand {su póliza ya tenía el espejo {entry} del {date}; no se posteó ninguno} other {nunca había llegado al mayor}}',
  'ap.bill.void.key_not_needed': 'No hacía falta --idempotency-key: un gasto que ya está anulado no se anula otra vez.',
  'help.bill.void.description':
    'Anula un gasto: un borrador sólo pasa a anulado; uno aprobado que se debe entero recibe además el espejo de su póliza. Se niega con un pago o una nota de crédito aplicados',
  'help.bill.void.argument.bill': 'número propio, folio del proveedor o id',
  'help.bill.void.option.json': 'salida en JSON',
  'help.bill.void.footer':
    'Un borrador nunca llegó al mayor: sólo pasa a anulado. Un gasto aprobado que se debe entero recibe además el espejo de su póliza, con la fecha que decide la clave del panel bill_void_mirror_date.\n' +
    'Se niega con un pago aplicado (deshazlo primero con `payment unapply`), con una nota de crédito recibida aplicada y con un gasto que entró con el saldo de apertura. No cancela nada ante el SAT.\n' +
    '\nEjemplos:\n' +
    '  El proveedor canceló el CFDI: ver el espejo que se postearía, sin escribir nada:\n' +
    '    mnemosine bill void BILL-2026-00007 --reason "CFDI cancelado por el proveedor" --dry-run\n' +
    '  Anularlo: el espejo, el gasto anulado con saldo cero y su registro de auditoría:\n' +
    '    mnemosine bill void BILL-2026-00007 --reason "CFDI cancelado por el proveedor"',
  // ---- end of MNE-001-947 ----
  'help.vendor.description':
    'Catálogo de proveedores: a quién le debemos, en qué condiciones de pago y con qué identificador fiscal',
  'help.vendor.list.description':
    'Lista los proveedores, filtrados por estado, por la bandera 1099 o por la falta de identificador fiscal',
  'help.vendor.list.argument.search': 'texto que se busca en la razón social o en el número del proveedor',
  'help.vendor.list.option.inactive': 'muestra los proveedores archivados en vez de los activos',
  'help.vendor.list.option.is_1099': 'sólo los proveedores marcados para una declaración informativa de EE. UU.',
  'help.vendor.list.option.no_tax_id':
    'sólo los proveedores sin identificador fiscal registrado (los que bloquean la DIOT y el 1099)',
  'help.vendor.show.description': 'Muestra un proveedor: identidad, condiciones de pago, moneda y banderas',
  'help.vendor.show.argument.vendor': 'número, nombre o id del proveedor',
  'help.vendor.show.option.include': 'secciones adicionales, separadas por comas: {parts}',
  'help.vendor.create.description':
    'Da de alta un proveedor con su identificador fiscal, sus condiciones de pago, su moneda y su cuenta de ' +
    'gasto por omisión',
  'help.vendor.create.argument.name': 'razón social',
  'help.vendor.create.option.tax_id': 'RFC (México), EIN (EE. UU.) o número de IVA (VAT)',
  'help.vendor.create.option.tax_id_type': '{types} (por omisión, según el país de la entidad)',
  'help.vendor.create.option.contact': 'persona de contacto',
  'help.vendor.create.option.email': 'correo de contacto',
  'help.vendor.create.option.phone': 'teléfono de contacto',
  'help.vendor.create.option.terms': 'condiciones de pago: "Net 30", "2/10 Net 30", "Due on receipt"',
  'help.vendor.create.option.currency': 'código ISO de 3 letras (por omisión, la moneda funcional de la entidad)',
  'help.vendor.create.option.default_account': 'cuenta de gasto por omisión, por código',
  'help.vendor.create.option.is_1099': 'marca al proveedor para una declaración informativa de EE. UU.',
  'help.vendor.create.option.json': 'salida en JSON',
  'help.vendor.edit.description':
    'Cambia los datos no bancarios ni fiscales de un proveedor, y deja un registro de auditoría',
  'help.vendor.edit.argument.vendor': 'número, nombre o id del proveedor',
  'help.vendor.edit.option.name': 'nueva razón social',
  'help.vendor.edit.option.contact': 'nueva persona de contacto',
  'help.vendor.edit.option.email': 'nuevo correo',
  'help.vendor.edit.option.phone': 'nuevo teléfono',
  'help.vendor.edit.option.notes': 'reemplaza las notas',
  'help.vendor.edit.option.reason': 'por qué se hizo el cambio; queda en el rastro de auditoría',
  'help.vendor.terms.description': 'Condiciones de pago',
  'help.vendor.terms.set.description':
    'Fija las condiciones de pago y la moneda de liquidación, validadas para que se pueda calcular una fecha ' +
    'de vencimiento',
  'help.vendor.terms.set.argument.vendor': 'número, nombre o id del proveedor',
  'help.vendor.terms.set.option.terms': 'condiciones de pago: "Net 30", "2/10 Net 30", "Due on receipt"',
  'help.vendor.terms.set.option.currency': 'código ISO de 3 letras',
  'help.vendor.terms.set.option.reason': 'por qué se hizo el cambio; queda en el rastro de auditoría',
  // ==== MNE-001-665 · customer tax set --rfc requires a reason and validates as the vendor side (issue #607) ====
  'error.VALIDATION_ERROR.customer.tax_id_reason_required':
    'Cambiar el RFC de un cliente requiere un motivo (--reason): queda en el rastro de auditoría junto con el valor anterior y el nuevo. No se escribió nada.',
  'error.RESOURCE_ALREADY_EXISTS.customer.tax_id_taken':
    'El RFC {taxId} ya es del cliente {number} {name} de esta entidad. Dos clientes con un mismo RFC son un contribuyente dado de alta dos veces: corrige el registro que corresponde. No se escribió nada.',
  // ==== MNE-001-664 · the tax id of a vendor is corrected (issue #607) ====
  'error.VALIDATION_ERROR.vendor.tax_id_reason_required':
    'Corregir el identificador fiscal de un proveedor requiere un motivo: queda en el rastro de auditoría junto con el valor anterior y el nuevo. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.tax_id_unchanged':
    'El proveedor {number} ya tiene el identificador fiscal {taxId} con ese tipo: no hay nada que corregir. No se escribió nada.',
  'error.RESOURCE_ALREADY_EXISTS.vendor.tax_id_taken':
    'El identificador fiscal {taxId} ya es del proveedor {number} de esta entidad. Dos proveedores con un mismo identificador son un contribuyente dado de alta dos veces: corrige el registro que corresponde. No se escribió nada.',
  // Part 2: the leaf `vendor tax set`, its help, its footer and its receipt.
  'help.vendor.tax.description': 'El identificador fiscal con el que se identifica a un proveedor',
  'help.vendor.tax.set.description':
    'Corrige el identificador fiscal de un proveedor, con el motivo y un registro de auditoría que guarda el valor anterior y el nuevo; no se reescribe ningún documento contabilizado',
  'help.vendor.tax.set.argument.vendor': 'número, nombre o id del proveedor',
  'help.vendor.tax.set.option.tax_id': 'el RFC (México), EIN (EE. UU.) o número de IVA (VAT) correcto; su forma se valida antes de escribir nada (obligatorio)',
  'help.vendor.tax.set.option.tax_id_type': '{types} (por omisión, el tipo que ya tiene el proveedor y, si no tiene, según el país de la entidad)',
  'help.vendor.tax.set.option.json': 'salida en JSON',
  'help.vendor.tax.set.footer':
    'Cambia un renglón del catálogo de proveedores y escribe su registro de auditoría: el identificador anterior, el nuevo, quién y por qué.\n' +
    'No se reescribe ninguna factura, pago ni póliza. La DIOT y el archivo de pólizas del Anexo 24 leen el identificador al generarse, así que genéralos de nuevo después de corregirlo.\n' +
    'Se rechaza cuando el identificador está mal formado o cuando ya lo tiene otro proveedor de la entidad.\n' +
    '\nEjemplos:\n' +
    '  Un proveedor dado de alta sin RFC, que la DIOT reporta como DIOT-SIN-RFC:\n' +
    '    mnemosine vendor tax set "Papeleria del Centro" --tax-id PCE180412TF4 --reason "Constancia de situación fiscal de julio"\n' +
    '  Un proveedor estadounidense de una entidad mexicana, diciendo qué regla aplica, en JSON:\n' +
    '    mnemosine vendor tax set "Northwind Supplies LLC" --tax-id 47-1234567 --tax-id-type ein --reason "W-9 recibido" --json',
  'ap.vendor.tax.set.done':
    '{vendor}: el identificador fiscal es ahora {taxId} ({type}); {had, select, none {no tenía ninguno} other {era {previous}}}.',
  'ap.vendor.tax.set.posted':
    'Este proveedor tiene {bills, plural, one {# factura contabilizada} other {# facturas contabilizadas}} y {payments, plural, one {# pago contabilizado} other {# pagos contabilizados}}: ninguno se reescribió. Lo que se genere de ahora en adelante (la DIOT, el archivo de pólizas del Anexo 24) lee el identificador nuevo; un archivo ya generado conserva el que tenía cuando se generó.',
  // ==== end of MNE-001-664 ====
  // ==== MNE-001-991 · the Form W-9 of a vendor and an individual's TIN (issue #124) ====
  'error.VALIDATION_ERROR.vendor.w9_tin_type_unknown':
    'Un formulario W-9 da un SSN, un ITIN o un EIN; "{value}" no es ninguno. Se aceptan: {types}. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.w9_tin_malformed':
    'El {type} no tiene nueve dígitos en el formato del IRS (XXX-XX-XXXX para un SSN o ITIN, XX-XXXXXXX para un EIN). El número no se repite aquí. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.w9_classification_unknown':
    '"{value}" no es una clasificación fiscal federal de la línea 3a del W-9. Se aceptan: {classes}. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.w9_exempt_payee_code':
    'El código de beneficiario exento de la línea 4 del W-9 es un número entero del 1 al 13; {value} no lo es. Déjalo vacío si el beneficiario no anotó ninguno. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.w9_received_on':
    'La fecha en que se recibió el W-9 debe ser una fecha real en AAAA-MM-DD, no posterior a hoy ({today}); "{value}" no lo es. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.w9_entity_not_us':
    'El formulario W-9 lo recaba un pagador de Estados Unidos, y esta entidad se rige por la ley de {jurisdiction}. No se escribió nada.',
  // ==== end of MNE-001-991 ====
  // ==== MNE-001-991 part 2 · vendor w9 record, vendor 1099 generate|list|mark-filed (issue #124) ====
  'help.vendor.w9.description': 'El formulario W-9 que un beneficiario de EE. UU. entrega a quien le paga',
  'help.vendor.w9.record.description':
    'Registra el W-9 de un proveedor de una entidad de EE. UU.: el TIN según su tipo, la fecha de recepción, la clasificación de la línea 3a y el código de exención de la línea 4; un SSN o ITIN se guarda cifrado',
  'help.vendor.w9.record.argument.vendor': 'número, nombre o id del proveedor',
  'help.vendor.w9.record.option.tin_type': '{types}, como lo escribió el beneficiario en la Parte I (obligatorio)',
  'help.vendor.w9.record.option.received_on': 'el día en que se recibió el W-9, AAAA-MM-DD, no posterior a hoy (obligatorio)',
  'help.vendor.w9.record.option.classification': 'clasificación fiscal federal de la línea 3a: {classes} (obligatorio)',
  'help.vendor.w9.record.option.exempt_payee_code': 'código de beneficiario exento de la línea 4, del 1 al 13; omítelo si el beneficiario no anotó ninguno',
  'help.vendor.w9.record.option.reason': 'por qué se registra; queda en la bitácora de auditoría (opcional)',
  'help.vendor.w9.record.option.json': 'salida en JSON',
  'help.vendor.w9.record.footer':
    'No hay opción para el TIN: se lee de una tubería o, en una terminal, de una pregunta que no muestra lo que se teclea. Nunca se imprime; sólo se ven sus últimos cuatro dígitos.\n' +
    'Un W-9 nuevo reemplaza al anterior; el renglón de auditoría guarda ambos por sus últimos cuatro dígitos. Se rechaza el proveedor de una entidad que no se rige por la ley de EE. UU.\n' +
    '\nEjemplos:\n' +
    '  Una contratista independiente que dio su SSN, tecleado en la pregunta oculta:\n' +
    '    mnemosine vendor w9 record "Contractor D" --tin-type ssn --received-on 2026-11-02 --classification individual_sole_proprietor\n' +
    '  Desde un script, el TIN por tubería desde una variable, nunca en la línea de comandos:\n' +
    '    printf \'%s\' "$TIN" | mnemosine vendor w9 record VND-0004 --tin-type ein --received-on 2026-01-10 --classification llc_p --json',
  'help.vendor.form_1099.description': 'La forma 1099-NEC de un pagador de EE. UU.: genera el año, lo lista y lo marca presentado',
  'help.vendor.form_1099.generate.description':
    'Calcula la casilla 1a de cada proveedor 1099 pagado en o por encima del umbral vigente y guarda una forma por proveedor; una forma ya presentada nunca se reescribe',
  'help.vendor.form_1099.generate.option.year': 'el año calendario pagado, AAAA, no posterior al actual (obligatorio)',
  'help.vendor.form_1099.generate.footer':
    'La casilla 1a suma los pagos completados en USD del año por fecha de pago; los pagos con tarjeta quedan fuera (forma 1099-K). Una forma queda lista cuando el proveedor tiene un TIN válido, y en borrador cuando no tiene ninguno (con la exposición de retención de respaldo) o tiene uno que no es un TIN de EE. UU.\n' +
    'Generar de nuevo actualiza borradores y formas listas, retira las de proveedores que ya no califican y muestra la forma presentada cuyo total cambió. No se envía nada al IRS.\n' +
    '\nEjemplos:\n' +
    '  Las formas de 2026:\n' +
    '    mnemosine vendor 1099 generate --year 2026 --entity "Synthetic Works Inc"\n' +
    '  Lo mismo, con lo bloqueado, lo retirado y lo que quedó fuera, en JSON:\n' +
    '    mnemosine vendor 1099 generate --year 2026 --json',
  'help.vendor.form_1099.list.description': 'Lista las formas 1099-NEC de un año: la casilla 1a, el TIN enmascarado, el estado y cuándo se presentó cada una',
  'help.vendor.form_1099.list.option.year': 'el año calendario, AAAA (obligatorio)',
  'help.vendor.form_1099.list.footer':
    'Cada TIN muestra sólo sus últimos cuatro dígitos. Un borrador no tiene TIN válido; registra el W-9 y genera de nuevo.\n' +
    '\nEjemplos:\n' +
    '  Las formas de 2026:\n' +
    '    mnemosine vendor 1099 list --year 2026\n' +
    '  Las diez primeras, en JSON:\n' +
    '    mnemosine vendor 1099 list --year 2026 --limit 10 --json',
  'help.vendor.form_1099.mark_filed.description':
    'Registra que una persona presentó ante el IRS la 1099-NEC lista de un proveedor, o de todos los que estén listos: la fecha y el número de acuse; no se transmite nada',
  'help.vendor.form_1099.mark_filed.argument.vendor': 'número, nombre o id del proveedor; omítelo con --all-ready',
  'help.vendor.form_1099.mark_filed.option.all_ready': 'todas las formas listas del año; los borradores se quedan como están',
  'help.vendor.form_1099.mark_filed.option.year': 'el año calendario de las formas, AAAA (obligatorio)',
  'help.vendor.form_1099.mark_filed.option.filed_on': 'el día en que se presentó, AAAA-MM-DD: después de que termina el año y no posterior a hoy (obligatorio)',
  'help.vendor.form_1099.mark_filed.option.receipt_id': 'el número de acuse (receipt id) que dio IRIS o FIRE; omítelo para una forma en papel',
  'help.vendor.form_1099.mark_filed.option.reason': 'una nota para la bitácora de auditoría (opcional)',
  'help.vendor.form_1099.mark_filed.option.json': 'salida en JSON',
  'help.vendor.form_1099.mark_filed.footer':
    'Sólo se marca una forma lista: un borrador no tiene TIN válido. Una forma presentada no se vuelve a generar; si después un pago cambia su total, generate muestra la diferencia para preparar una forma corregida.\n' +
    '\nEjemplos:\n' +
    '  Un proveedor, presentado por IRIS:\n' +
    '    mnemosine vendor 1099 mark-filed "Contractor D" --year 2026 --filed-on 2027-01-20 --receipt-id 1099-SYN-0001\n' +
    '  Todas las formas listas del año, presentadas en papel:\n' +
    '    mnemosine vendor 1099 mark-filed --all-ready --year 2026 --filed-on 2027-01-28 --reason "Enviadas por correo al IRS"',
  'ap.vendor.form_1099.year_not_a_year': '--year recibe un año de cuatro dígitos; "{value}" no lo es.',
  'ap.vendor.w9.record.tin_terminal':
    'El TIN se lee de una tubería o de una pregunta que no muestra lo tecleado, y esta terminal no tiene pregunta. Pásalo por tubería: printf \'%s\' "$TIN" | mnemosine vendor w9 record …',
  'ap.vendor.w9.record.tin_prompt': 'TIN (no se muestra al teclear):',
  'ap.vendor.w9.record.tin_cancelled': 'No se capturó ningún TIN. No se escribió nada.',
  'ap.vendor.w9.record.exempt_code_not_a_number': '--exempt-payee-code recibe un número entero del 1 al 13; "{value}" no lo es.',
  'ap.vendor.w9.record.done': '{vendor}: W-9 del {date} registrado, {type} {tin}, clasificación {classification}.',
  'ap.vendor.form_1099.generate.summary':
    '1099-NEC {year}, umbral USD {threshold}: {ready, plural, one {# forma lista} other {# formas listas}} y {draft, plural, one {# borrador} other {# borradores}} por revisar.',
  'ap.vendor.form_1099.generate.locked_changed':
    '{count, plural, one {# forma ya presentada difiere} other {# formas ya presentadas difieren}} de lo pagado: corresponde una forma corregida (--json muestra ambos totales).',
  'ap.vendor.form_1099.generate.withdrawn':
    '{count, plural, one {Se retiró # forma: su proveedor ya no llega} other {Se retiraron # formas: sus proveedores ya no llegan}} al umbral.',
  'ap.vendor.form_1099.generate.excluded':
    '{count, plural, one {# pago en otra moneda quedó} other {# pagos en otras monedas quedaron}} fuera de la casilla 1a (--json los lista).',
  'ap.vendor.form_1099.mark_filed.one_or_all': 'Nombra un proveedor o usa --all-ready, no ambos ni ninguno.',
  'ap.vendor.form_1099.mark_filed.done':
    '{count, plural, one {# forma 1099-NEC} other {# formas 1099-NEC}} de {year} marcadas como presentadas el {date}.',
  'ap.vendor.form_1099.mark_filed.left_draft':
    '{count, plural, one {# borrador de {year} se quedó} other {# borradores de {year} se quedaron}} como estaban: registra el W-9 y genera de nuevo.',
  'error.VALIDATION_ERROR.vendor.form_1099_entity_not_us':
    'La forma 1099-NEC es una declaración informativa de Estados Unidos, y esta entidad se rige por la ley de {jurisdiction}. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.form_1099_year':
    'El año fiscal debe ser un año entero no posterior al actual ({current}); "{value}" no lo es. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.form_1099_filed_on':
    'Una 1099-NEC de {year} se presenta después de que termina ese año y no después de hoy ({today}); "{value}" no es una fecha así. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.form_1099_receipt_id':
    'El número de acuse admite a lo más 100 caracteres; éste tiene {length}. No se escribió nada.',
  'error.RESOURCE_NOT_FOUND.vendor.form_1099_none':
    'Este proveedor no tiene forma 1099-NEC de {year}: genera primero el año, o al proveedor no se le pagó el umbral.',
  'error.VALIDATION_ERROR.vendor.form_1099_not_ready':
    'La 1099-NEC de {year} de este proveedor es un borrador: no tiene TIN válido. Registra su W-9 y genera de nuevo. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.form_1099_already_filed':
    'La 1099-NEC de {year} de este proveedor ya está en estado {status}. No se escribió nada.',
  'error.VALIDATION_ERROR.vendor.form_1099_nothing_ready':
    'No hay ninguna forma 1099-NEC lista de {year}: genera el año y registra el W-9 de cada borrador. No se escribió nada.',
  // ==== end of MNE-001-991 part 2 ====
  // ==== MNE-001-239 · help by key, payment, prepaid and tax-deposit (issue #314) ====
  'help.payment.description':
    'Pagos a proveedores: registra el dinero que ya salió del banco y liquida la factura que paga',
  'help.payment.create.description':
    'Registra un pago hecho contra una factura de proveedor y reconoce el IVA que tenía pendiente',
  'help.payment.create.argument.bill': 'número propio, folio del proveedor o id',
  'help.payment.create.option.amount': 'importe, en la moneda del documento',
  'help.payment.create.option.date': 'fecha valor (AAAA-MM-DD); por omisión, hoy',
  'help.payment.create.option.method': 'forma de pago, una de: cash, check, ach, wire, spei, credit_card, other',
  'help.payment.create.option.bank':
    'nombre o id de la cuenta bancaria; sin ella se usa la cuenta con el rol `banco` de la entidad',
  'help.payment.create.option.json': 'salida en JSON',
  'help.payment.create.option.check_number': 'número de cheque; sólo vale con --method check',
  'help.payment.create.option.to_account': 'cuenta que recibió el dinero (CtaDest de la póliza del SAT)',
  'help.payment.create.option.to_bank': 'clave del banco destino en el catálogo c_Banco del SAT (3 dígitos)',
  'help.payment.create.option.to_foreign_bank': 'nombre del banco destino cuando es extranjero',
  'help.payment.create.option.discount': 'descuento por pronto pago que se tomó',
  'help.payment.create.option.memo': 'nota que se guarda con el pago',
  'help.payment.create.option.bank_amount':
    'lo que tomó el banco, en la moneda de la cuenta bancaria, cuando no es la del pago: la diferencia contra el tipo del gasto es fluctuación cambiaria realizada (fx_payment_through_other_currency_account = bank_amount)',
  'help.payment.apply.description':
    'Aplica un pago ya registrado a facturas concretas: en parcialidad, con descuento o con pago corto',
  'help.payment.apply.argument.payment': 'número o id del pago cuyo saldo a cuenta se va a aplicar',
  'help.payment.apply.option.bill':
    'factura a la que se aplica; se repite, y cada una se empareja en orden con un --amount',
  'help.payment.apply.option.amount': 'importe que se aplica a la factura de la misma posición',
  'help.payment.apply.option.discount': 'descuento por pronto pago de la factura de la misma posición',
  'help.payment.apply.option.mode': 'partial (deja abierto el resto) o residual (la cierra pagando de menos)',
  'help.payment.apply.option.short_pay_reason':
    'por qué se da de baja el saldo que no se pagó; obligatorio con --mode residual',
  'help.payment.apply.option.date':
    'día de la aplicación (AAAA-MM-DD), que fecha su asiento, la aplicación y el último pago del gasto; por omisión, hoy en la zona horaria de la entidad',
  'help.payment.apply.option.json': 'salida en JSON',
  'help.payment.unapply.description':
    'Desaplica un pago de una factura como un evento NUEVO y fechado: la factura vuelve a deberse y el ' +
    'dinero vuelve a quedar a cuenta',
  'help.payment.unapply.argument.payment': 'número o id del pago',
  'help.payment.unapply.option.bill': 'la factura de la que se desaplica',
  'help.payment.unapply.option.reason': 'por qué: queda en el rastro de auditoría',
  'help.payment.unapply.option.date':
    'fecha de la desaplicación, para el renglón cerrado y su póliza (AAAA-MM-DD); por omisión, hoy en la zona horaria de la entidad',
  'help.payment.unapply.option.json': 'salida en JSON',
  'help.payment.reverse.description':
    'Reversa un pago que regresó: cada póliza que contabilizó recibe su espejo fechado, y sus facturas ' +
    'vuelven a deberse',
  'help.payment.reverse.argument.payment': 'número o id del pago',
  'help.payment.reverse.option.reason': 'por qué: queda en el rastro de auditoría',
  'help.payment.reverse.option.date':
    'fecha de la reversión, para sus espejos y los renglones cerrados (AAAA-MM-DD); por omisión, hoy',
  'help.payment.reverse.option.json': 'salida en JSON',
  // MNE-001-299 · the deferred-revenue family (NIF D-1).
  'help.deferred_revenue.description':
    'Ingreso cobrado por adelantado: el calendario que convierte el pasivo de contrato (2158) en ingreso, mes a mes',
  'help.deferred_revenue.create.description':
    'Adopta un abono que ya está en el pasivo de contrato y registra su calendario de reconocimiento; no postea nada',
  'help.deferred_revenue.create.argument.description': 'qué cubre el contrato, como se leerá en los asientos',
  'help.deferred_revenue.create.option.amount': 'importe a reconocer, sin IVA, en decimal',
  'help.deferred_revenue.create.option.start': 'primer día en que se presta el servicio (AAAA-MM-DD)',
  'help.deferred_revenue.create.option.end': 'último día en que se presta el servicio, inclusive (AAAA-MM-DD)',
  'help.deferred_revenue.create.option.origin': 'de dónde salió el abono que ya está en el pasivo — sin valor por omisión',
  'help.deferred_revenue.create.option.source_entry': 'el asiento que abonó el pasivo; obligatorio con --origin cfdi',
  'help.deferred_revenue.create.option.reference': 'el documento al que apunta: contrato, pedido, número de factura',
  'help.deferred_revenue.create.option.dry_run': 'muestra el calendario que se registraría; no escribe nada',
  'help.deferred_revenue.run.description': 'Reconoce el mes — un asiento de ajuste por calendario, irreversible',
  'help.deferred_revenue.run.option.period': 'periodo a reconocer: 2026-08, o cualquier parte inequívoca de su nombre',
  'help.deferred_revenue.create.footer':
    'Ejemplos:\n' +
    '  Un contrato anual de soporte ya abonado a la 2158; aquí no se postea nada. Primero lo que registraría:\n' +
    '    mnemosine deferred-revenue create "Soporte anual 2026-2027" --amount 120000.00 --start 2026-03-20 --end 2027-03-19 --origin manual --dry-run\n' +
    '  Después el calendario:\n' +
    '    mnemosine deferred-revenue create "Soporte anual 2026-2027" --amount 120000.00 --start 2026-03-20 --end 2027-03-19 --origin manual',
  'help.deferred_revenue.run.footer':
    'Ejemplos:\n' +
    '  Primero el ensayo: los calendarios que deben el mes, sin postear nada:\n' +
    '    mnemosine deferred-revenue run --period 2026-04 --dry-run\n' +
    '  Después el mes:\n' +
    '    mnemosine deferred-revenue run --period 2026-04 --yes',
  'help.prepaid.description': 'Pagos anticipados: el calendario que los saca de la 1160, mes a mes',
  'help.prepaid.create.description':
    'Registra el calendario de amortización de un cargo que ya está en pagos anticipados; no contabiliza nada',
  'help.prepaid.create.argument.description': 'qué cubre el pago anticipado, tal como se leerá en las pólizas',
  'help.prepaid.create.option.amount': 'importe por amortizar, en decimal',
  'help.prepaid.create.option.start': 'primer día de la cobertura (AAAA-MM-DD)',
  'help.prepaid.create.option.end': 'último día de la cobertura, incluido (AAAA-MM-DD)',
  'help.prepaid.create.option.origin': 'de dónde vino el cargo que ya está en la cuenta; no tiene valor por omisión',
  'help.prepaid.create.option.source_entry': 'la póliza que cargó la cuenta; obligatoria con --origin cfdi',
  'help.prepaid.create.option.cfdi_uuid': 'el CFDI con el que llegó este pago anticipado, para el rastro',
  'help.prepaid.create.option.vendor': 'nombre del proveedor que se guarda en el calendario',
  'help.prepaid.create.option.reference':
    'el documento al que remite: número de póliza de seguro, contrato, pedido',
  'help.prepaid.create.option.convention':
    'la convención que crees estar registrando ({conventions}); se contrasta con el panel',
  'help.prepaid.create.option.prepaid_account':
    'cuenta de pagos anticipados donde está el cargo (por omisión, la del rol `gasto_anticipado`)',
  'help.prepaid.create.option.expense_account':
    'cuenta a la que la amortización cargará cada mes (por omisión, la del rol `gasto`)',
  'help.prepaid.create.option.reason': 'por qué se rebasa el umbral; obligatorio con --force',
  'help.prepaid.create.option.dry_run': 'muestra el calendario que se registraría; no escribe nada',
  'help.prepaid.list.description':
    'Calendarios vivos con su saldo por amortizar y cuántos periodos les quedan',
  'help.prepaid.list.option.limit': 'máximo de renglones a devolver',
  'help.prepaid.list.option.offset': 'salta estos renglones',
  'help.prepaid.list.option.all':
    'todos los calendarios vivos, incluidos los que aún no empiezan y los que ya terminaron',
  'help.prepaid.list.option.as_of':
    'sólo los calendarios cuya cobertura está abierta en esta fecha (AAAA-MM-DD; por omisión, hoy)',
  'help.prepaid.show.description': 'Un calendario con su tabla periodo por periodo',
  'help.prepaid.show.argument.id_or_description':
    'el calendario: su id, o lo suficiente de su descripción para que no sea ambiguo',
  'help.prepaid.run.description':
    'Contabiliza la amortización del mes: una póliza de ajuste por calendario, irreversible',
  'help.prepaid.run.option.period': 'periodo a amortizar: 2026-08 o cualquier parte inequívoca de su nombre',
  'help.tax_deposit.description': 'Pasivos patronales por impuestos: qué se debe, a quién y para cuándo',
  'help.tax_deposit.list.description':
    'Pasivos patronales acumulados con su fecha de vencimiento y su estado, primero los que vencen antes',
  'help.tax_deposit.list.option.status': 'filtra por estado del pasivo ({states}); se puede repetir',
  'help.tax_deposit.list.option.all':
    'incluye lo que ya está saldado: también los renglones depositados y dispensados',
  'help.tax_deposit.list.option.period': 'sólo los pasivos cuyo periodo toca este mes',
  'help.tax_deposit.list.option.until': 'sólo lo que vence en esta fecha o antes (AAAA-MM-DD), y todo renglón sin fecha límite',
  'help.tax_deposit.list.option.all_entities': 'todas las entidades del inquilino, no sólo la activa',
  // ==== MNE-001-979 part 2 · tax-deposit record (issue #1084) ====
  'help.tax_deposit.record.description':
    'Registra que un renglón de impuesto patronal de EE. UU. se depositó: lo marca depositado con su referencia y su día, y contabiliza el cargo a su pasivo de nómina y el abono al banco de nómina',
  'help.tax_deposit.record.argument.id': 'el id del renglón de pasivo, como lo muestra `tax-deposit list`',
  'help.tax_deposit.record.option.reference': 'el número de rastreo de la transferencia o el folio del estado, hasta 100 caracteres (obligatoria)',
  'help.tax_deposit.record.option.date': 'el día en que se hizo el depósito, AAAA-MM-DD: no antes del día de pago ni después de hoy (obligatoria)',
  'help.tax_deposit.record.footer':
    'La póliza carga el pasivo que abonó la corrida (FIT y FICA en el renglón de la 941, FUTA, SUTA, o impuesto estatal y local) y abona el banco de cash_payroll, el día del depósito. Las líneas 13 de la forma 941 y de la 940 cuentan el renglón en cuanto queda depositado. Se niega un renglón ya depositado, y también uno mexicano.\n' +
    '\nEjemplos:\n' +
    '  El depósito de la 941 de un día de pago, hecho por EFTPS el 5 de agosto:\n' +
    '    mnemosine tax-deposit record 5f1c8e3a-0000-4000-8000-000000000979 --reference 270805-SYN-0001 --date 2026-08-05\n' +
    '  Ver antes la póliza, sin escribir nada:\n' +
    '    mnemosine tax-deposit record 5f1c8e3a-0000-4000-8000-000000000979 --reference 270805-SYN-0001 --date 2026-08-05 --dry-run',
  'payroll.tax_deposit.record.key_unneeded':
    'un renglón se deposita una sola vez: registrarlo de nuevo se niega, así que un reintento no puede contabilizar dos veces',
  'payroll.tax_deposit.record.id_invalid': '"{value}" no es el id de un renglón de pasivo. Cópialo de `mnemosine tax-deposit list`.',
  'payroll.tax_deposit.record.reference_missing':
    '--reference es el rastro del depósito (el número de rastreo de la transferencia o el folio del estado) y es obligatoria: un depósito sin rastro no se puede amarrar al banco ni al aviso del IRS.',
  'payroll.tax_deposit.record.reference_too_long': '--reference admite hasta {max} caracteres; ésta tiene {length}.',
  'payroll.tax_deposit.record.summary': '{taxType} {jurisdiction} del día de pago {payDate}: {amount} depositado el {date}, referencia {reference}.',
  'payroll.tax_deposit.record.confirm': '¿Registrar el depósito de {amount} de {taxType} {jurisdiction} el {date} y contabilizar su póliza?',
  'payroll.tax_deposit.record.aborted': 'No se registró nada.',
  'payroll.tax_deposit.record.aborted_no_terminal':
    'No se registró nada: no hay terminal donde confirmar. Agrega -y para registrar sin preguntar, o --dry-run para ver la póliza.',
  'payroll.tax_deposit.record.dry_run': 'Ensayo: no se escribió nada.',
  'payroll.tax_deposit.record.recorded': 'Registrado: el renglón quedó depositado y la póliza {entry} está contabilizada.',
  'error.RESOURCE_NOT_FOUND.tax_deposit.liability':
    'Esta entidad no tiene el renglón de pasivo {id}. Un renglón de otra entidad no se ve desde aquí; lístalos con `mnemosine tax-deposit list --all`.',
  'error.RESOURCE_ALREADY_EXISTS.tax_deposit.already_deposited':
    'Este renglón ya está depositado (el {date}, referencia {reference}). Un depósito se registra una vez; si ése estaba mal, reversa su póliza. No se escribió nada.',
  'error.VALIDATION_ERROR.tax_deposit.waived': 'El renglón {taxType} {jurisdiction} está dispensado: no se debe nada en él. No se escribió nada.',
  'error.VALIDATION_ERROR.tax_deposit.not_us':
    'El renglón {taxType} {jurisdiction} no es un impuesto de Estados Unidos: esta hoja registra sólo depósitos de EE. UU. No se escribió nada.',
  'error.VALIDATION_ERROR.tax_deposit.before_pay_date':
    'Un depósito del {date} es anterior al día de pago {payDate} cuyo impuesto paga. No se escribió nada.',
  'error.VALIDATION_ERROR.tax_deposit.in_future':
    'Un depósito del {date} es posterior a hoy ({today}): registra un depósito cuando ya se hizo. No se escribió nada.',
  'error.PAYROLL_ACCOUNT_MAPPING_MISSING.tax_deposit':
    'El mapeo de nómina de esta entidad no tiene cuenta para {bucket}, que el depósito de {taxType} necesita. Mapéala como lo hace la corrida (payroll_account_mapping). No se escribió nada.',
  // ==== end of MNE-001-979 part 2 ====
  // ==== MNE-001-240 · help by key, cfdi, e-accounting and sat (issue #314) ====
  'help.cfdi.description':
    'El espejo de CFDI: listar, inspeccionar, estatus en el SAT, el rastro del clasificador y contabilizar un CFDI emitido',
  'help.cfdi.list.description': 'El espejo, filtrado por dirección, tipo, estatus y fecha',
  'help.cfdi.list.option.direction': 'emitido, recibido o ajeno (se deriva contra el RFC de la entidad)',
  'help.cfdi.list.option.type': 'filtra por document_type, por ejemplo cfdi_ingreso, cfdi_egreso o cfdi_pago',
  'help.cfdi.show.description':
    'Un CFDI: encabezado, conceptos, impuestos y estatus en el SAT; --format xml imprime los bytes exactos',
  'help.cfdi.show.argument.uuid': 'UUID del CFDI (timbre fiscal)',
  'help.cfdi.status.description':
    'Estatus del espejo en el SAT (ConsultaCFDIService público; no interviene la e.firma)',
  'help.cfdi.status.show.description': 'Estado, EsCancelable y EstatusCancelacion según la última respuesta del SAT',
  'help.cfdi.status.show.argument.uuid': 'UUID del CFDI',
  'help.cfdi.status.show.option.refresh': 'pregunta al SAT ahora y actualiza la caché sat_* del documento',
  'help.cfdi.status.sync.description':
    'Vuelve a revisar todo el espejo contra el SAT: primero lo desactualizado o nunca consultado',
  'help.cfdi.status.sync.option.limit': 'máximo de CFDI a consultar en esta corrida',
  'help.cfdi.status.sync.option.stale_hours': 'horas tras las que una consulta queda desactualizada',
  'help.cfdi.explain.description':
    'POR QUÉ se registró como se registró: caso, hechos y decisiones que dejó el clasificador',
  'help.cfdi.explain.argument.uuid': 'UUID del CFDI',
  'help.e_accounting.description': 'Contabilidad electrónica (Anexo 24): arma el XML que espera el SAT y lo verifica',
  'help.e_accounting.catalog.description': 'El catálogo de cuentas como lo pide el SAT: CtaCatalogo 1.3',
  'help.e_accounting.catalog.generate.description':
    'Genera y archiva el XML CtaCatalogo 1.3 (NumCta, Desc, SubCtaDe, Nivel, Natur, CodAgrup) con su hash',
  'help.e_accounting.catalog.generate.option.output':
    'escribe el XML de CtaCatalogo en esta ruta (el almacén de artefactos guarda su propia copia)',
  'help.e_accounting.catalog.generate.option.period': 'mes que declara el catálogo (Mes y Anio de su encabezado)',
  'help.e_accounting.catalog.generate.option.dry_run':
    'lo construye y muestra el veredicto; no archiva nada ni escribe archivo',
  'help.e_accounting.catalog.generate.option.yes':
    'no pregunta antes de sobrescribir cuando -o nombra un archivo que ya existe',
  'help.e_accounting.balance.description':
    'La balanza de comprobación que espera el SAT: BCE 1.3, normal, complementaria o de cierre',
  'help.e_accounting.balance.generate.description':
    'Genera y archiva el XML de la balanza de comprobación del periodo (SaldoIni, Debe, Haber, SaldoFin) con su hash',
  'help.e_accounting.balance.generate.option.output':
    'escribe el XML de la Balanza en esta ruta (el almacén de artefactos guarda su propia copia)',
  'help.e_accounting.balance.generate.option.period':
    'periodo a declarar: 2026-02, su nombre o el id del periodo fiscal',
  'help.e_accounting.balance.generate.option.type': 'tipo de envío: N normal, C complementaria (pide --modified)',
  'help.e_accounting.balance.generate.option.closing':
    'la balanza de cierre, presentada como mes 13, no como otro diciembre',
  'help.e_accounting.balance.generate.option.modified':
    'fecha en que se modificó la balanza que se complementa (FechaModBal); obligatoria con --type C',
  'help.e_accounting.balance.generate.option.dry_run':
    'lo construye y muestra el veredicto; no archiva nada ni escribe archivo',
  'help.e_accounting.balance.generate.option.yes':
    'no pregunta antes de sobrescribir cuando -o nombra un archivo que ya existe',
  'help.e_accounting.balance.check.description':
    'Corre las invariantes que vuelve a correr el SAT: SaldoIni + Debe − Haber = SaldoFin según la Natur, cada cuenta en el catálogo, ' +
    'y el XSD del SAT sobre el archivo que balance generate construiría',
  'help.e_accounting.balance.check.option.period': 'periodo a verificar: 2026-02, su nombre o el id del periodo fiscal',
  'help.e_accounting.balance.check.option.closing': 'verifica la balanza de cierre (mes 13) en lugar de la de un mes',
  'help.e_accounting.balance.check.option.check':
    'nombres de verificaciones separados por comas; sin valor, imprime los disponibles',
  'help.sat.description': 'Servicios del SAT (credenciales de e.firma y la descarga masiva de CFDI)',
  'help.sat.cred.description': 'Credenciales fiscales (e.firma)',
  'help.sat.cred.add.description':
    'Registra la e.firma de una entidad (valida en local; guardarla en la bóveda pide --live)',
  'help.sat.cred.add.option.cer': 'Certificado .cer del SAT (DER)',
  'help.sat.cred.add.option.key': 'Llave privada .key del SAT (DER)',
  'help.sat.cred.add.option.entity': 'Entidad legal',
  'help.sat.cred.add.option.user': 'Quién otorga el consentimiento',
  'help.sat.cred.add.option.no_unattended': 'Prohíbe el uso sin un operador presente',
  'help.sat.cred.add.option.max_diario': 'Límite de accesos por 24 h',
  'help.sat.cred.status.description': 'Muestra las credenciales de la entidad y su vigencia',
  'help.sat.cred.status.option.entity': 'Entidad legal',
  'help.sat.cred.audit.description': 'Historial de accesos a la credencial (quién la usó, cuándo y para qué)',
  'help.sat.cred.audit.option.entity': 'Entidad legal',
  'help.sat.cred.audit.option.limit': 'Cuántos eventos mostrar',
  'help.sat.cred.revoke.description': 'Revoca la credencial y borra el material de la bóveda (irreversible)',
  'help.sat.cred.revoke.option.entity': 'Entidad legal',
  'help.sat.cred.revoke.option.user': 'Quién revoca',
  // ==== MNE-001-427 · help by key, report and asset (issue #314) ====
  'help.report.description': 'Estados financieros, balanza de comprobación, mayor general y antigüedad de saldos',
  'help.report.trial_balance.description': 'Balanza de comprobación',
  'help.report.trial_balance.show.description': 'Cargos, abonos y saldo final por cuenta, con las sumas iguales',
  'help.report.trial_balance.show.option.level': 'acumula hasta este nivel de cuenta como máximo (por omisión: todos los niveles)',
  'help.report.trial_balance.show.option.exclude_zero': 'omite las cuentas cuyo saldo final es exactamente cero',
  'help.report.balance_sheet.description': 'Balance general',
  'help.report.balance_sheet.show.description': 'Activo, pasivo y capital a una fecha de corte, con su signo natural',
  'help.report.income_statement.description': 'Estado de resultados',
  'help.report.income_statement.show.description': 'Ingresos, gastos y utilidad neta de un periodo',
  'help.report.general_ledger.description': 'Detalle del mayor general',
  'help.report.general_ledger.show.description': 'Los movimientos contabilizados renglón por renglón, filtrables por cuenta y fecha',
  'help.report.general_ledger.show.option.account': 'sólo una cuenta (código o id)',
  'help.report.aged_receivable.description': 'Antigüedad de saldos de clientes',
  'help.report.aged_receivable.show.description': 'Las facturas de clientes abiertas por tramo de antigüedad, con el saldo por cobrar',
  'help.report.aged_payable.description': 'Antigüedad de saldos de proveedores',
  'help.report.aged_payable.show.description': 'Las facturas de proveedores abiertas por tramo de antigüedad, con el saldo por pagar',
  'help.report.view.description': 'Las vistas materializadas de los informes (mv_trial_balance, mv_account_balance_summary)',
  'help.report.view.show.description': 'Si cada vista de informes sigue cuadrando con el mayor, y por cuánto difiere',
  'help.report.view.sync.description': 'Reconstruye desde el mayor las vistas materializadas de los informes (para todo el despacho)',
  'help.report.view.sync.option.view': 'qué vistas reconstruir (por omisión, todas: {views})',
  'help.report.view.sync.option.no_concurrently':
    'reconstruye con un bloqueo exclusivo; sólo hace falta para una vista que nunca se ha poblado',
  'help.asset.description': 'Registro de activos fijos: el libro de lo que la empresa posee y deprecia',
  'help.asset.create.description':
    'Da de alta un activo fijo con su clase, fechas, costo y cuentas; no registra ninguna póliza',
  'help.asset.create.argument.name': 'cómo se llama el activo en el registro',
  'help.asset.create.option.category': 'clase de activo: su id, o lo bastante de su nombre para no ser ambiguo',
  'help.asset.create.option.cost': 'monto original de la inversión (MOI), en decimal',
  'help.asset.create.option.acquired': 'fecha de adquisición (AAAA-MM-DD)',
  'help.asset.create.option.in_service':
    'fecha en que empieza la depreciación (AAAA-MM-DD); por omisión sale de la convención del primer mes del panel',
  'help.asset.create.option.book': 'el libro de depreciación en el que crees estar trabajando; se coteja contra el panel',
  'help.asset.create.option.capitalized':
    'si el costo YA está cargado a la cuenta de activo en el mayor; no tiene valor por omisión',
  'help.asset.create.option.source_entry': 'la póliza en la que ya está el costo, cuando se conoce',
  'help.asset.create.option.salvage': 'valor de desecho al final de su vida útil (por omisión 0)',
  'help.asset.create.option.life_years': 'vida útil en años',
  'help.asset.create.option.life_months': 'vida útil en meses; los años son los meses entre doce, redondeados hacia arriba',
  'help.asset.create.option.method': 'método de depreciación CONTABLE: {methods}',
  'help.asset.create.option.tax_method': 'método de depreciación FISCAL: {methods}',
  'help.asset.create.option.asset_account': 'cuenta del mayor en la que está el costo (por omisión, la de la clase)',
  'help.asset.create.option.accum_account': 'cuenta de depreciación acumulada (por omisión, la de la clase)',
  'help.asset.create.option.expense_account': 'cuenta de gasto por depreciación (por omisión, la de la clase)',
  'help.asset.create.option.number': 'número de activo; si se omite, sale de la serie de la entidad',
  'help.asset.create.option.description': 'qué es el activo',
  'help.asset.create.option.vendor': 'proveedor al que se le compró',
  'help.asset.create.option.serial': 'número de serie, para que el registro encuentre el bien físico',
  'help.asset.create.option.location': 'dónde está',
  'help.asset.create.option.dry_run': 'recorre el camino real y lo deshace: muestra el activo que se daría de alta',
  'help.asset.category.description': 'Clases de activo: vida útil, tasa de la LISR y las tres cuentas por omisión',
  'help.asset.category.seed.description':
    'Crea las clases de activo que falten según la ley de la entidad: tasas máximas de los arts. 34 y 35 de la LISR para libros mexicanos, clases MACRS de la tabla B-1 de la IRS Pub. 946 para una entidad de Estados Unidos',
  // ==== MNE-001-242 · help by key, approvals, memory, pending, skills, ingest and question (issue #314) ====
  'help.approvals.description':
    'Políticas de aprobación graduadas para las escrituras en espera (once / session / always)',
  'help.approvals.list.description': 'Lista las políticas de aprobación de la entidad',
  'help.approvals.list.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.approvals.list.option.tenant': 'Inquilino (despacho)',
  'help.approvals.list.option.scope': 'Filtra por alcance ({scopes})',
  'help.approvals.list.option.all': 'Incluye las políticas revocadas',
  'help.approvals.list.option.json': 'salida en JSON',
  'help.approvals.grant.description':
    'Otorga una política de aprobación por patrón (coincidencia conservadora; el piso siempre gana)',
  'help.approvals.grant.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.approvals.grant.option.tenant': 'Inquilino (despacho)',
  'help.approvals.grant.option.scope': 'Alcance de la política ({scopes})',
  'help.approvals.grant.option.mode': 'Modo de la política ({modes})',
  'help.approvals.grant.option.kind':
    'Campo de coincidencia: tipo de candidato. En un borrador es el campo "kind" (o "entry_type") ' +
    'de su contenido y, si falta, "journal_entry"; tipos en uso hoy: journal_entry (por omisión), payroll',
  'help.approvals.grant.option.max_amount': 'Campo de coincidencia: monto máximo autorizado (cadena numérica)',
  'help.approvals.grant.option.provider': 'Campo de coincidencia: proveedor externo (p. ej., contalink)',
  'help.approvals.grant.option.operation': 'Campo de coincidencia: operación externa (p. ej., create_policy)',
  'help.approvals.grant.option.session': 'Id de la sesión que otorga (obligatorio con --mode session)',
  'help.approvals.grant.option.user':
    'Usuario que otorga (obligatorio cuando el inquilino tiene varios usuarios activos)',
  'help.approvals.revoke.description': 'Revoca una política de aprobación activa',
  'help.approvals.revoke.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.approvals.revoke.option.tenant': 'Inquilino (despacho)',
  'help.memory.description': 'Precedentes del despacho: lo que la IA aprendió y tú controlas',
  'help.memory.option.entity': 'Entidad legal',
  'help.memory.option.tenant': 'Inquilino (despacho)',
  'help.memory.option.search': 'Filtra por texto',
  'help.memory.option.all': 'Incluye los retirados',
  'help.memory.option.conflicts': 'Sólo los precedentes que se contradicen entre sí, y cómo resolverlos',
  'help.memory.option.json': 'salida en JSON',
  'help.memory.teach.description': 'Siembra un criterio del despacho sin esperar a que la IA pregunte',
  'help.memory.teach.argument.rule': 'La situación, p. ej., "facturas de Telmex"',
  'help.memory.teach.argument.criterion': 'Qué hacer, p. ej., "van a 6130 Servicios"',
  'help.memory.teach.option.user': 'Quién lo enseña',
  'help.memory.teach.option.topic': 'Tema para agrupar los precedentes',
  'help.memory.correct.description':
    'Cambia la respuesta de un precedente (la anterior se queda en el historial)',
  'help.memory.correct.argument.id': 'Id del precedente',
  'help.memory.correct.argument.answer': 'La respuesta correcta',
  'help.memory.correct.option.user': 'Quién corrige',
  'help.memory.retire.description': 'La IA deja de usar este precedente (no se borra: el historial se queda)',
  'help.memory.retire.argument.id': 'Id del precedente',
  'help.memory.retire.option.user': 'Quién lo retira',
  'help.memory.retire.option.reason': 'Por qué ya no aplica (queda en el historial del precedente)',
  'help.memory.restore.description': 'Reactiva un precedente retirado',
  'help.memory.restore.argument.id': 'Id del precedente',
  'help.pending.description': 'Lo que te toca: trabajo por resolver y decisiones de política por definir',
  'help.pending.option.entity': 'Entidad legal',
  'help.pending.option.verbose':
    'Explica cada decisión: por qué pregunto, qué hago, qué cuesta omitirla y qué dicen tus propios datos',
  'help.pending.option.all': 'Incluye las definiciones ya resueltas y descartadas',
  'help.pending.define.description': 'Define una decisión pendiente (el valor surte efecto de inmediato)',
  'help.pending.define.argument.key': 'Clave de la decisión (ver: mnemosine pending)',
  'help.pending.define.argument.value': 'Valor elegido; si se omite, se pregunta de forma interactiva',
  'help.pending.define.option.entity': 'Entidad legal',
  'help.pending.define.option.user': 'Quién la define',
  'help.pending.define.option.note': 'Nota o justificación',
  'help.pending.dismiss.description': 'Marca una definición como no aplicable (sale de la agenda)',
  'help.pending.dismiss.option.entity': 'Entidad legal',
  'help.pending.dismiss.option.user': 'Quién la descarta',
  'help.pending.dismiss.option.note': 'Por qué no aplica',
  'help.pending.reopen.description': 'Reabre una definición ya resuelta (la política cambió)',
  'help.pending.reopen.option.entity': 'Entidad legal',
  // ---- MNE-001-324 part 2: --jurisdiction on the pending writers ----
  'help.pending.define.option.jurisdiction':
    'Contesta por toda entidad de esta jurisdicción fiscal (MX o US) que no tenga respuesta propia; --entity debe ser una de ellas',
  'help.pending.dismiss.option.jurisdiction':
    'Descarta la respuesta del despacho para esta jurisdicción fiscal (MX o US); --entity debe ser una de sus entidades',
  'help.pending.reopen.option.jurisdiction':
    'Reabre la respuesta del despacho para esta jurisdicción fiscal (MX o US); --entity debe ser una de sus entidades',
  // ---- end of MNE-001-324 part 2 ----
  // ---- MNE-001-325: pending --jurisdiction and pending explain ----
  'help.pending.option.jurisdiction':
    'Lista las respuestas del despacho para esta jurisdicción fiscal (MX o US), sólo las claves que ahí aplican; --entity debe ser una de sus entidades',
  'help.pending.explain.description':
    'Explica de dónde sale el valor de una decisión: los cinco eslabones, qué guarda cada uno y cuál contesta',
  'help.pending.explain.argument.key': 'Clave de la decisión (ver: mnemosine pending --all)',
  'help.pending.explain.option.entity': 'Entidad legal',
  'help.pending.explain.option.jurisdiction':
    'Explica la respuesta del despacho para esta jurisdicción fiscal (MX o US); --entity debe ser una de sus entidades',
  'help.pending.define.footer':
    'Ejemplos:\n' +
    '  Contestar una clave para una entidad:\n' +
    '    mnemosine pending define zona_horaria America/Mexico_City --entity "Acme SA"\n' +
    '  Contestarla para toda entidad de Estados Unidos del despacho que no tenga respuesta propia:\n' +
    '    mnemosine pending define destino_del_resultado_del_ejercicio directo_a_acumulados --jurisdiction US --entity "Delaware Inc"',
  'help.pending.dismiss.footer':
    'Ejemplos:\n' +
    '  Una pregunta que no aplica a una entidad:\n' +
    '    mnemosine pending dismiss lleva_inventarios --entity "Acme SA" --note "Sólo servicios"',
  'help.pending.reopen.footer':
    'Ejemplos:\n' +
    '  La política cambió: volver a preguntar la clave para una entidad:\n' +
    '    mnemosine pending reopen zona_horaria --entity "Acme SA"',
  'help.pending.explain.footer':
    'Ejemplos:\n' +
    '  De dónde sale el valor de una clave, para una entidad:\n' +
    '    mnemosine pending explain destino_del_resultado_del_ejercicio --entity "Delaware Inc"\n' +
    '  La misma clave, para la respuesta del despacho en Estados Unidos:\n' +
    '    mnemosine pending explain destino_del_resultado_del_ejercicio --jurisdiction US --entity "Delaware Inc"\n' +
    '  Los cinco eslabones en JSON, para un guion:\n' +
    '    mnemosine pending explain zona_horaria --json',
  // ---- end of MNE-001-325 ----
  'help.skills.description': 'Habilidades del despacho: listar, revisar los cambios en espera y ver su contenido',
  'help.skills.list.description': 'Las habilidades visibles y cuántos cambios en espera aguardan revisión',
  'help.skills.list.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.skills.list.option.tenant': 'Inquilino (despacho)',
  'help.skills.list.option.json': 'salida en JSON',
  'help.skills.drafts.description':
    'Revisa los cambios de habilidades en espera: diff e informe del escáner de confianza; aprueba o rechaza',
  'help.skills.drafts.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.skills.drafts.option.tenant': 'Inquilino (despacho)',
  'help.skills.drafts.option.user': 'Quién revisa',
  'help.skills.drafts.option.accept_risk':
    'Permite aprobar los borradores que el escáner de confianza marcó (queda en el rastro de auditoría)',
  'help.skills.drafts.option.override_drift':
    'Aprueba aunque el archivo de la habilidad se haya apartado de la base del diff del borrador ' +
    '(queda en el rastro de auditoría)',
  'help.skills.drafts.option.json': 'Lista en JSON los borradores pendientes (sin revisión interactiva)',
  'help.skills.view.description': 'Imprime el SKILL.md de una habilidad',
  'help.skills.view.argument.name': 'Nombre de la habilidad',
  'help.ingest.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.ingest.option.provider': 'Proveedor del modelo (ver: mnemosine providers)',
  'help.ingest.option.model': 'Sustituye el modelo del perfil',
  'help.ingest.option.user': 'Usuario al que se atribuye la ingesta (por omisión: el único usuario activo)',
  'help.ingest.option.auto_post':
    'Activa la contabilización automática por umbrales (por omisión, todo se queda en borrador)',
  'help.ingest.option.no_auto_post':
    'Desactiva la contabilización automática aunque la configuración la tenga encendida',
  'help.ingest.option.min_confidence': 'Confianza mínima para contabilizar en automático (0-1)',
  'help.ingest.option.max_amount': 'Monto máximo que se puede contabilizar en automático',
  'help.ingest.option.retry':
    'Reprocesa los CFDI ya registrados cuyo procesamiento falló, en vez de reportarlos como duplicados',
  'help.question.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.question.option.user': 'Quién responde (por omisión: el único usuario activo del inquilino)',
  'help.question.option.list': 'Sólo lista, sin responder (obsoleta: usa `question list`)',
  'help.question.answer.argument.id':
    'id de la pregunta; omítelo para atender de forma interactiva la cola de pendientes',
  'help.question.answer.argument.answer': 'el texto de la respuesta, o el número de una opción (requiere <id>)',
  'help.question.answer.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.question.answer.option.user': 'Quién responde (por omisión: el único usuario activo del inquilino)',
  // ==== MNE-001-235 · help by key, entry (issue #314) ====
  'help.entry.description': 'Pólizas: redactar, consultar, validar, contabilizar, reversar y anular',
  'help.entry.list.description': 'Busca pólizas por texto, cuenta, fecha, importe, estado, tipo u origen',
  'help.entry.list.argument.search': 'texto a buscar en la descripción o en la referencia',
  'help.entry.list.option.type': 'tipo de póliza (se puede repetir)',
  'help.entry.list.option.source': 'auxiliar de origen: invoice, bill, payroll, manual…',
  'help.entry.list.option.account': 'sólo pólizas con una línea en esta cuenta',
  'help.entry.list.option.min_amount': 'total mínimo de cargos',
  'help.entry.list.option.max_amount': 'total máximo de cargos',
  'help.entry.show.description': 'Muestra una póliza con sus líneas, totales, periodo y la reversa ligada',
  'help.entry.show.argument.number': 'número de póliza (JE-2026-00042) o id',
  'help.entry.show.option.no_lines': 'sólo el encabezado, sin las líneas',
  'help.entry.create.description':
    'Crea una póliza — SIEMPRE como borrador; contabilizarla es un paso humano aparte',
  'help.entry.create.option.line':
    'una línea: "account=6120;debit=45000.00;description=…"; se repite por cada línea. ' +
    'La lista de claves está abajo',
  'help.entry.create.option.file': 'documento JSON con fecha, tipo, descripción y líneas',
  'help.entry.create.option.date': 'fecha de la póliza (AAAA-MM-DD); por omisión, hoy',
  'help.entry.create.option.type': 'tipo de póliza: {types} (por omisión: standard)',
  'help.entry.create.option.description': 'qué registra la póliza',
  'help.entry.create.option.reference': 'referencia externa (documento, folio, memo)',
  'help.entry.create.option.dry_run': 'valida y muestra la póliza que quedaría como borrador; no escribe nada',
  'help.entry.create.option.json': 'salida en JSON',
  'help.entry.check.description':
    'Corre las siete reglas de validación de las NIF sobre una póliza o un documento; no escribe nada',
  'help.entry.check.option.entry': 'una póliza que ya existe, por número o id',
  'help.entry.check.option.file': 'un documento JSON de una póliza que todavía no existe',
  'help.entry.line.description': 'Líneas del mayor: del saldo de una cuenta a las pólizas que lo forman',
  'help.entry.line.list.description':
    'Líneas contabilizadas de una cuenta, cada una con la póliza a la que pertenece',
  'help.entry.line.list.argument.code': 'código de cuenta',
  'help.entry.preview.description':
    'El cambio exacto que esta póliza haría en account_balances, sin tocar nada',
  'help.entry.preview.argument.number': 'número o id de la póliza',
  'help.entry.edit.description':
    'Edita una póliza en BORRADOR: descripción, referencia, nota, fecha o reemplazo de todas las líneas',
  'help.entry.edit.argument.number': 'número o id de la póliza',
  'help.entry.edit.option.description': 'nueva descripción',
  'help.entry.edit.option.reference': 'nueva referencia externa',
  'help.entry.edit.option.note': 'nueva nota',
  'help.entry.edit.option.date': 'nueva fecha de la póliza (AAAA-MM-DD)',
  'help.entry.edit.option.line':
    'REEMPLAZA todas las líneas: "account=6120;debit=45000.00;description=…" ' +
    '(la lista de claves está en entry create --help)',
  'help.entry.edit.option.file':
    'documento JSON cuya fecha, descripción, referencia y líneas reemplazan las del borrador',
  'help.entry.export.description':
    'Pólizas CON sus líneas, en plano, para auditoría o migración — sin tope de páginas',
  'help.entry.import.description':
    'Prepara un archivo de pólizas en un lote (devuelve un batch_id); NUNCA toca el mayor',
  'help.entry.import.argument.file': 'archivo de pólizas que se va a preparar',
  'help.entry.import.option.layout': 'formato del archivo: {layouts} (contpaqi/aspel/iif/sat-polizas: aún sin parser)',
  'help.entry.import.option.dry_run': 'lee el archivo e informa; no prepara nada',
  'help.entry.import.option.idempotency_key':
    'llave para reintentar sin riesgo: la misma llave con el mismo archivo devuelve el primer lote',
  'help.entry.post.description':
    'Contabiliza UNA póliza en el mayor: valida las siete reglas y luego mueve los saldos',
  'help.entry.post.argument.number': 'número o id de la póliza',
  'help.entry.post.option.json': 'salida en JSON',
  'help.entry.reverse.description':
    'Crea la póliza espejo, contabilizada y ligada a la original (NIF B-1: se corrige por reversa)',
  'help.entry.reverse.argument.number': 'la póliza CONTABILIZADA que se reversa',
  'help.entry.reverse.option.date': 'fecha de la póliza espejo (AAAA-MM-DD); por omisión, hoy',
  'help.entry.void.description':
    'Anula una póliza: un borrador queda anulado y una contabilizada recibe su espejo ligado',
  'help.entry.void.argument.number': 'número o id de la póliza',

  // ==== MNE-001-426 · help by key, batch and fx (issue #314) ====
  //
  // Same keys and order as en.ts. The categories of `batch check --check`
  // arrive in {categories} as the user types them, untranslated (I23).
  'help.batch.description':
    'Lotes de pólizas en preparación: listar, inspeccionar, verificar, contabilizar en una transacción y ' +
    'reversar como una unidad',
  'help.batch.list.description':
    'Lista los lotes con su estado, conteo de filas, pólizas contabilizadas y hash del contenido',
  'help.batch.list.option.kind': 'clase de lote (disponibles: {kinds})',
  'help.batch.show.description':
    'Un lote completo: las filas con sus pólizas generadas, los errores de lectura guardados por categoría y el ' +
    'hash del archivo',
  'help.batch.show.argument.id': 'id del lote',
  'help.batch.show.option.errors_only': 'sólo las filas que el analizador rechazó',
  'help.batch.check.description':
    'Corre las validaciones de contabilización sobre cada fila e informa cada hallazgo; sale con 4 si alguno ' +
    'bloquea',
  'help.batch.check.argument.id': 'id del lote',
  'help.batch.check.option.check':
    'categorías de hallazgo a mostrar, separadas por comas (disponibles: {categories}); la batería completa ' +
    'corre siempre',
  'help.batch.post.description':
    'Contabiliza el lote entero en una transacción; --partial aplica las filas válidas y deja las demás en ' +
    'preparación',
  'help.batch.post.argument.id': 'id del lote',
  'help.batch.post.option.partial':
    'aplica las filas válidas y deja las inválidas en preparación (acepta un lote sin verificar)',
  'help.batch.post.option.json': 'salida en JSON',
  'help.batch.reverse.description':
    'Refleja cada póliza que contabilizó el lote, como una unidad y en una transacción: un error de importación ' +
    'es del lote, no de una póliza',
  'help.batch.reverse.argument.id': 'id del lote',
  'help.batch.reverse.option.as_of': 'fecha de cada póliza espejo (AAAA-MM-DD); por omisión, hoy',
  'help.batch.reverse.option.json': 'salida en JSON',
  'help.fx.description': 'Tipos de cambio: el origen del que se convierte todo importe en moneda extranjera',
  'help.fx.rate.description': 'Tipos de cambio publicados, por par, fecha, clase y fuente',
  'help.fx.rate.list.description': 'Lista los tipos de cambio guardados, por par, fecha, clase y fuente',
  'help.fx.rate.list.option.pair': 'par de monedas, p. ej. USD/MXN',
  'help.fx.rate.list.option.since': 'límite inferior inclusivo (AAAA-MM-DD)',
  'help.fx.rate.list.option.until': 'límite superior inclusivo (AAAA-MM-DD)',
  'help.fx.rate.list.option.rate_type': 'sólo los tipos de cambio de esta clase',
  'help.fx.rate.list.option.source': 'sólo los tipos de cambio de esta fuente',
  'help.fx.rate.show.description':
    'Resuelve el tipo de cambio aplicable: directo, luego inverso, luego cruzado a través del USD',
  'help.fx.rate.show.argument.pair': 'par de monedas, p. ej. USD/MXN',
  'help.fx.rate.show.argument.date': 'fecha a la que aplica el tipo de cambio (AAAA-MM-DD)',
  'help.fx.rate.show.option.rate_type': 'clase de tipo de cambio a resolver',
  'help.fx.rate.show.option.source': 'resuelve sólo con lo que publicó esta fuente',
  'help.fx.rate.set.description': 'Registra un tipo de cambio, con la fuente que lo publicó',
  'help.fx.rate.set.argument.pair': 'par de monedas, p. ej. USD/MXN',
  'help.fx.rate.set.argument.date': 'fecha desde la que rige (AAAA-MM-DD)',
  'help.fx.rate.set.argument.rate': 'el tipo de cambio, hasta 10 decimales',
  'help.fx.rate.set.option.source': 'quién publicó el tipo de cambio (obligatoria)',
  'help.fx.rate.set.option.rate_type': 'clase de tipo de cambio',
  'help.fx.rate.set.option.until': 'último día en que el tipo de cambio sigue vigente (AAAA-MM-DD)',
  'help.fx.rate.set.option.dry_run': 'muestra lo que se registraría, sin escribir',
  'help.fx.rate.download.description':
    'Descarga el tipo de cambio del DOF o el FIX de Banxico, guardado por fuente (el mismo día difieren)',
  'help.fx.rate.download.option.source': 'de qué fuente descargar (obligatoria)',
  'help.fx.rate.download.option.as_of': 'una sola fecha a descargar (AAAA-MM-DD)',
  'help.fx.rate.download.option.since': 'límite inferior inclusivo (AAAA-MM-DD)',
  'help.fx.rate.download.option.until': 'límite superior inclusivo (AAAA-MM-DD)',
  // ==== MNE-001-243 · help by key, entity, init, onboard, lang, login, ask, chat, compact, drafts, review, sessions, prompt-size, ai, doctor and usage (issue #314) ====
  'help.entity.description': 'Elige y consulta la entidad legal sobre la que operan los comandos',
  'help.entity.list.description': 'Lista las entidades legales activas',
  'help.entity.show.description':
    'Muestra una entidad; sin argumento, la que usarían los comandos, y por qué',
  'help.entity.show.argument.id_or_name': 'entidad que se describe; omítela para la activa',
  'help.entity.use.description': 'Fija la entidad sobre la que operan los comandos que siguen',
  'help.entity.use.argument.id_or_name': 'id de la entidad, su RFC o una parte del nombre',
  'help.entity.create.description':
    'Crea una entidad legal con su catálogo de cuentas, sus roles y el mapeo de la nómina',
  'help.entity.create.argument.name': 'razón social de la empresa',
  'help.entity.create.option.tax_id': 'RFC (México) o EIN (EE. UU.)',
  'help.entity.create.option.country': 'MX o USA',
  'help.entity.create.option.currency': 'moneda funcional (por omisión, la del país)',
  'help.entity.create.option.chart': 'auto | siempre | nunca: si se siembra el catálogo base',
  'help.entity.create.option.tax_regime': 'clave de c_RegimenFiscal: 601, 612, 626…',
  'help.entity.create.option.tax_postal_code': 'código postal del domicilio fiscal (5 dígitos)',
  'help.entity.create.option.json': 'salida en JSON',
  'help.entity.edit.description':
    'Fija el régimen fiscal, el código postal fiscal, el registro patronal del IMSS o la zona de salario mínimo de una entidad',
  'help.entity.edit.argument.id_or_name': 'id de la entidad, su RFC o una parte del nombre',
  'help.entity.edit.option.tax_regime': 'clave de c_RegimenFiscal: 601, 612, 626…',
  'help.entity.edit.option.tax_postal_code': 'código postal del domicilio fiscal (5 dígitos)',
  'help.entity.edit.option.reason': 'justificación que queda en el rastro de auditoría',
  'help.entity.edit.option.json': 'salida en JSON',
  'help.entity.archive.description': 'Archiva una entidad (nunca la borra: su contabilidad tiene que sobrevivir)',
  'help.entity.archive.argument.id_or_name': 'entidad que se archiva',
  'help.entity.unset.description': 'Quita la entidad fijada; los comandos vuelven a pedir --entity',
  'help.init.description':
    'Configuración guiada: infraestructura, entidad, usuarios, proveedor de IA y tu contabilidad',
  'help.init.option.status': 'Sólo muestra el estado; no configura nada',
  'help.init.option.section': 'Configura una sola sección (language|infra|identity|users|ai|policies|import)',
  'help.init.option.yes': 'No interactivo: usa los valores por omisión y las banderas, sin preguntar nada',
  'help.init.option.tenant': 'Inquilino (despacho)',
  'help.init.option.entity': 'Nombre de la entidad legal que se crea',
  'help.init.option.rfc': 'RFC/EIN de la entidad',
  'help.init.option.country': 'MX o USA',
  'help.init.option.currency': 'Moneda funcional',
  'help.init.option.provider': 'Proveedor de IA por omisión',
  'help.init.option.model': 'Modelo del proveedor',
  'help.init.option.user': 'Correo del usuario que se crea',
  'help.onboard.option.provider': 'Sistema externo, p. ej., contalink',
  'help.onboard.option.cutoff': 'Fecha de corte: los saldos iniciales se toman a esta fecha',
  'help.onboard.option.from':
    'Inicio del periodo de la balanza remota (por omisión: el 1 de enero del año del corte)',
  'help.onboard.option.entity': 'Entidad legal de destino (id, RFC o parte del nombre)',
  'help.onboard.option.user': 'Quién la corre (por omisión: el único usuario activo del inquilino)',
  'help.onboard.option.balance_account':
    'Cuenta de cuadre si la balanza remota no suma cero (p. ej., 3200)',
  'help.onboard.option.post':
    'Contabiliza el saldo inicial de inmediato (por omisión, se queda en borrador para mnemosine review)',
  'help.onboard.option.dry_run': 'Sólo muestra el plan, sin ejecutar nada',
  'help.login.option.device': 'Usa el flujo con código de dispositivo (SSH, servidor sin navegador)',
  'help.ask.argument.question': 'La pregunta para el asistente',
  'help.ask.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.ask.option.provider': 'Proveedor del modelo (ver: mnemosine providers)',
  'help.ask.option.model': 'Sustituye el modelo del perfil',
  'help.chat.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.chat.option.provider': 'Proveedor del modelo (ver: mnemosine providers)',
  'help.chat.option.model': 'Sustituye el modelo del perfil',
  'help.chat.option.continue':
    'Retoma la última sesión de esta terminal y entidad (continúa la transcripción; el contexto ' +
    'del modelo empieza de cero)',
  'help.chat.option.resume': 'Retoma una sesión por su id (ver: mnemosine sessions)',
  'help.chat.option.no_banner': 'Omite el banner de inicio (también: MNEMOSINE_NO_BANNER=1)',
  'help.compact.description':
    'Informe de compactación, sin aplicarla, de la transcripción de una sesión (sin llamadas a la API)',
  'help.compact.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.compact.option.tenant': 'Inquilino (despacho)',
  'help.compact.option.session': 'Id de la sesión (por omisión: la más reciente)',
  'help.compact.option.keep': 'Cola reciente que se conserva intacta, en tokens',
  'help.compact.option.json': 'salida en JSON',
  'help.drafts.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.drafts.option.status': 'Estado: pending_review | approved | rejected',
  'help.review.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.review.option.user': 'Correo de quien revisa (por omisión: el primer usuario activo del inquilino)',
  'help.sessions.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.sessions.option.limit': 'Número máximo de sesiones que se muestran',
  'help.prompt_size.description':
    'Desglose, sin conexión, del prompt de sistema y los esquemas de herramientas (sin llamadas a la API)',
  'help.prompt_size.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.prompt_size.option.tenant': 'Inquilino (despacho)',
  'help.prompt_size.option.json': 'salida en JSON',
  'help.ai.description': 'Métricas y calibración del agente contable',
  'help.ai.stats.description':
    'Aprobación por tramo de confianza, desfase entre confianza y realidad, costo y eventos',
  'help.doctor.description':
    'Diagnostica la salud del sistema: base de datos, migraciones, proveedor, credenciales, aislamiento',
  'help.doctor.option.json': 'salida en JSON para scripts',
  'help.usage.description': 'Consumo de tokens y costo estimado según el registro local (sin llamadas a la API)',
  'help.usage.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.usage.option.tenant': 'Inquilino (despacho)',
  'help.usage.option.since': 'Ventana: Nd (p. ej., 7d, 30d) o AAAA-MM-DD',
  'help.usage.option.by': 'Agrupa por: {choices}',
  'help.usage.option.json': 'salida en JSON',
  // ---- MNE-001-330 · entity create --fiscal-year-start; see en.ts ----
  'help.entity.create.option.fiscal_year_start':
    'primer mes del ejercicio, del 1 al 12 (por omisión 1); una entidad mexicana empieza en enero (CFF art. 11)',
  // ---- end of MNE-001-330 ----
  // ==== MNE-001-244 · help by key, jobs, webhooks and outbox (issue #314) ====
  'help.jobs.description':
    'Tareas programadas y guardadas del agente (todo lo que producen son borradores para revisar, nunca escrituras directas)',
  'help.jobs.list.description': 'Lista los trabajos programados de esta entidad',
  'help.jobs.list.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.list.option.tenant': 'Inquilino (despacho)',
  'help.jobs.create.description': 'Crea un trabajo programado',
  'help.jobs.create.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.create.option.tenant': 'Inquilino (despacho)',
  'help.jobs.create.option.name': 'Nombre del trabajo (único por entidad)',
  'help.jobs.create.option.kind': 'Tipo de trabajo: {kinds}',
  'help.jobs.create.option.schedule': 'Expresión cron de 5 campos, p. ej., "0 2 * * *" (cada noche a las 02:00)',
  'help.jobs.create.option.max_failures': 'Se desactiva solo tras N fallas seguidas (por omisión, 3)',
  'help.jobs.create.option.user': 'Quién crea el trabajo (auditoría)',
  'help.jobs.enable.description': 'Activa un trabajo (reinicia su contador de fallas y recalcula la siguiente corrida)',
  'help.jobs.enable.argument.job_id': 'Id del trabajo',
  'help.jobs.enable.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.enable.option.tenant': 'Inquilino (despacho)',
  'help.jobs.disable.description': 'Desactiva un trabajo (sigue configurado; las corridas se detienen)',
  'help.jobs.disable.argument.job_id': 'Id del trabajo',
  'help.jobs.disable.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.disable.option.tenant': 'Inquilino (despacho)',
  'help.jobs.run_due.description':
    'Punto de entrada del tick: reclama y corre cada trabajo vencido (llámalo desde cron/launchd; --live habilita las lecturas externas)',
  'help.jobs.run_due.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.run_due.option.tenant': 'Inquilino (despacho)',
  'help.jobs.history.description': 'Bitácora de corridas (las más recientes primero)',
  'help.jobs.history.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.jobs.history.option.tenant': 'Inquilino (despacho)',
  'help.jobs.history.option.job': 'Sólo este trabajo',
  'help.jobs.history.option.limit': 'Filas que se muestran (por omisión, 20)',
  'help.webhooks.description': 'Tokens de webhook entrantes: credenciales dedicadas que despiertan a un agente lector restringido',
  'help.webhooks.create.description': 'Crea un token de webhook (el token en claro se muestra UNA vez y nunca se guarda)',
  'help.webhooks.create.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.webhooks.create.option.tenant': 'Inquilino (despacho)',
  'help.webhooks.create.option.source': 'Tipo de origen: {kinds}',
  'help.webhooks.list.description': 'Lista los tokens de webhook (nombres y uso, nunca el valor de los tokens)',
  'help.webhooks.list.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.webhooks.list.option.tenant': 'Inquilino (despacho)',
  'help.webhooks.list.option.json': 'salida en JSON',
  'help.webhooks.disable.description': 'Desactiva un token de webhook (las entregas con él empiezan a fallar con 401)',
  'help.webhooks.disable.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.webhooks.disable.option.tenant': 'Inquilino (despacho)',
  'help.webhooks.deliveries.description': 'Entregas entrantes recientes: estado, borradores creados y señales de sospecha',
  'help.webhooks.deliveries.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.webhooks.deliveries.option.tenant': 'Inquilino (despacho)',
  'help.webhooks.deliveries.option.limit': 'Filas que se muestran (1-200)',
  'help.webhooks.deliveries.option.json': 'salida en JSON',
  'help.outbox.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.outbox.option.user': 'Quién ejecuta (por omisión: el único usuario activo del inquilino)',
  'help.outbox.option.list': 'Sólo lista, sin ejecutar (obsoleto: usa `outbox list`)',
  'help.outbox.run.argument.id': 'ids de las operaciones que se ejecutan; omítelos para revisar toda la cola de forma interactiva',
  'help.outbox.run.option.entity': 'Entidad legal (id, RFC o parte del nombre)',
  'help.outbox.run.option.user': 'Quién ejecuta (por omisión: el único usuario activo del inquilino)',
  // ==== MNE-001-428 · help by key, audit, backup, status, subscription and completion (issue #314) ====
  'help.audit.description': 'Lee la bitácora de auditoría: quién cambió qué, cuándo y desde qué valor',
  'help.audit.list.description': 'Bitácora de los cambios: quién, cuándo, qué objeto y qué campos cambiaron',
  'help.audit.list.option.user': 'sólo los registros que escribió este usuario (correo); este comando no atribuye nada',
  'help.audit.list.option.since': 'límite inferior inclusivo de la fecha y hora del registro (AAAA-MM-DD)',
  'help.audit.list.option.until': 'límite superior inclusivo de la fecha y hora del registro (AAAA-MM-DD)',
  'help.audit.list.option.actor': 'human | agent | agent:<sesión> (ver la nota sobre --actor agent)',
  'help.audit.list.option.action': 'una de: {actions}',
  'help.audit.list.option.object': 'familia de objetos: {families}; sin valor, las lista',
  'help.audit.list.option.entity_type': 'valor exacto de audit_log.entity_type, cuando la familia no basta',
  'help.audit.show.description': 'Un registro de auditoría completo: el valor anterior, el posterior y el motivo',
  'help.audit.show.option.user': 'sólo los registros que escribió este usuario (correo); este comando no atribuye nada',
  'help.audit.show.argument.id': 'id del renglón de audit_log (la columna id de `audit list`)',
  'help.backup.description':
    'Respaldos lógicos de toda la instalación (create, list, verify ensayando la restauración, restore) y exportaciones lógicas por inquilino (export)',
  'help.backup.create.description':
    'Hace un volcado lógico de TODA la instalación, con su manifiesto de versión del esquema',
  'help.backup.create.option.tenant':
    'AQUÍ NO: este volcado no se acota. El archivo de un solo inquilino es `mnemosine backup export --tenant <id>`',
  'help.backup.create.option.entity':
    'AQUÍ NO: el archivo de una sola entidad es `mnemosine backup export --entity <idOrName>`',
  'help.backup.create.option.target': 'directorio donde se escribe (por omisión: {dir})',
  'help.backup.create.option.json': 'salida en JSON',
  'help.backup.export.description':
    'EXPORTACIÓN lógica de UN inquilino (o de una entidad): consistente, acotada por la propia RLS de la base de datos y con manifiesto. NO es un respaldo restaurable',
  'help.backup.export.option.tenant': 'inquilino (despacho) que se exporta (por omisión, --tenant / MNEMOSINE_TENANT)',
  'help.backup.export.option.entity': 'la acota además a una entidad legal de ese inquilino',
  'help.backup.export.option.target': 'directorio donde se escribe (por omisión: {dir})',
  'help.backup.export.option.json': 'salida en JSON',
  'help.backup.list.description':
    'Lista los respaldos y las exportaciones conocidos con su fecha, alcance, tamaño, versión del esquema y si su hash todavía coincide',
  'help.backup.list.option.target': 'directorio que se lee (por omisión: {dir})',
  'help.backup.verify.description':
    'Comprueba un respaldo contra su manifiesto; con --restore, ensaya la restauración y corre las comprobaciones del mayor',
  'help.backup.verify.argument.file': 'archivo de respaldo que se comprueba',
  'help.backup.verify.option.restore':
    'lo RESTAURA en una base de datos desechable y corre las comprobaciones del mayor (la única prueba real)',
  'help.backup.verify.option.strict': 'sale con 4 también ante avisos',
  'help.backup.restore.description': 'Restaura un respaldo en una base de datos NUEVA; nunca sobre una existente',
  'help.backup.restore.argument.file': 'archivo de respaldo que se restaura',
  'help.backup.restore.option.target': 'nombre de la base de datos NUEVA que se crea y en la que se restaura',
  'help.backup.restore.option.json': 'salida en JSON',
  'help.status.description':
    'Foto del estado: configuración, sondeo en vivo de los proveedores, base de datos y RLS (sin secretos, se puede compartir)',
  'help.status.option.all': 'Sondea todos los perfiles configurados, no sólo la cadena de failover activa',
  'help.status.option.tenant': 'Inquilino (despacho), para comprobar que la RLS está activa',
  'help.status.option.json': 'salida en JSON (la misma estructura sin secretos, para tickets de soporte)',
  'help.status.option.strict':
    'Sale también con 1 cuando el sondeo de algún proveedor falla o se omite (por omisión, el comando sólo falla si no alcanza la base de datos)',
  'help.subscription.delivery.description': 'Bitácora de las entregas salientes y sus reintentos',
  'help.subscription.delivery.sweep.description':
    'Reintenta cada entrega saliente cuya hora de reintento ya pasó, con espera exponencial; las que agotan sus intentos se declaran muertas y se reportan (llámalo desde cron)',
  'help.subscription.delivery.sweep.option.tenant': 'Inquilino (despacho) que se barre (por omisión, MNEMOSINE_TENANT)',
  'help.subscription.delivery.sweep.option.all_tenants':
    'Barre todos los inquilinos activos, cada uno en su propio contexto de inquilino',
  'help.subscription.delivery.sweep.option.limit': 'Máximo de entregas por inquilino en esta pasada',
  'help.subscription.delivery.sweep.option.json': 'salida en JSON',
  'help.completion.description': 'Imprime en la salida estándar un script de autocompletado para el shell (bash, zsh)',
  'help.completion.argument.shell': 'Shell para el que se genera: {list} o {last}',
  // ==== I11 · report labels (issue #153) ============================
  //
  // The names of the sections and of the twelve `fs_category` values are NOT
  // the firm's own criterion but a standard: the entity's accounting framework
  // fixes them, not the reader's language. They are translated here; they do
  // NOT go to the configuration panel.
  'report.section.assets': 'Activo',
  'report.section.liabilities': 'Pasivo',
  'report.section.equity': 'Capital contable',
  'report.section.revenue': 'Ingresos',
  'report.section.expenses': 'Gastos',
  // Both words, always. The label does not depend on the sign.
  'report.section.result_of_the_period': 'Utilidad (pérdida) del ejercicio',
  'report.category.current_assets': 'Activo circulante',
  'report.category.non_current_assets': 'Activo no circulante',
  'report.category.current_liabilities': 'Pasivo a corto plazo',
  'report.category.long_term_liabilities': 'Pasivo a largo plazo',
  'report.category.equity': 'Capital contribuido',
  'report.category.earned_capital': 'Reservas y resultados acumulados',
  'report.category.ori': 'Otros resultados integrales',
  'report.category.revenue': 'Ingresos',
  'report.category.cogs': 'Costo de ventas',
  'report.category.operating_expenses': 'Gastos de operación',
  'report.category.other_income': 'Otros ingresos',
  'report.category.other_expenses': 'Otros gastos',
  'report.category.tax': 'Impuestos',
  'report.category.other': 'Otros',
  'report.group.earned_capital': 'Capital ganado',
  'report.total_of': 'Total de {name}',
  'report.total_liabilities_and_equity': 'Suma del pasivo y el capital contable',
  'report.net_income': 'Utilidad neta',
  'report.balance_check': 'Activo {assets} = Pasivo + Capital {total}',
  'report.income_summary': 'Ingresos {revenue}   Gastos {expenses}   Utilidad neta {net}',

  // ==== MNE-001-647 · the totals of an aged listing, per currency (#596) ====
  'report.aging.total.receivable':
    'Total por cobrar {amount} {currency} en {count, plural, one {# factura abierta} other {# facturas abiertas}}',
  'report.aging.total.payable':
    'Total por pagar {amount} {currency} en {count, plural, one {# factura de proveedor abierta} other {# facturas de proveedor abiertas}}',
  'report.aging.total_foreign.receivable':
    'Total por cobrar {amount} {currency} en {count, plural, one {# factura abierta} other {# facturas abiertas}}; valor en libros {book} {functional}',
  'report.aging.total_foreign.payable':
    'Total por pagar {amount} {currency} en {count, plural, one {# factura de proveedor abierta} other {# facturas de proveedor abiertas}}; valor en libros {book} {functional}',
  'report.aging.book_value.receivable':
    'Valor en libros de {count, plural, one {la factura abierta} other {las # facturas abiertas}}: {book} {functional}',
  'report.aging.book_value.payable':
    'Valor en libros de {count, plural, one {la factura de proveedor abierta} other {las # facturas de proveedor abiertas}}: {book} {functional}',

  // ==== I11 · doctor by key (MNE-001-475, issue #153) ====
  'doctor.check.permission_conflicts': 'Segregación de funciones (permisos)',
  'doctor.summary.title': 'Revisión de salud de Mnemosine',
  'doctor.summary.fail': 'Hay fallas que impiden operar. Resuélvelas en el orden en que aparecen.',
  'doctor.summary.warn': 'Opera con avisos.',
  'doctor.summary.ok': 'Todo en orden.',
  'doctor.cli_consistency.new_violations': '{count, plural, one {# violación nueva} other {# violaciones nuevas}} — {sample}',
  'doctor.cli_consistency.new_violations_fix':
    'La superficie del CLI se mantiene coherente porque cada verbo sale de una lista cerrada y cada bandera del diccionario único. ' +
    'Corrige el comando, o —si el cambio es deliberado— amplía el vocabulario en src/cli/kernel/vocabulary.ts. ' +
    'La línea base de src/cli/kernel/audit.ts NO se amplía.',
  'doctor.cli_consistency.stale':
    '{count, plural, one {# entrada de la línea base ya no se viola: bórrala} other {# entradas de la línea base ya no se violan: bórralas}}',
  'doctor.cli_consistency.inherited':
    'sin violaciones nuevas; {count, plural, one {queda # heredada} other {quedan # heredadas}} en la línea base{stale}',
  'doctor.cli_consistency.clean': 'la superficie cumple todas las reglas{stale}',
  'doctor.cli_consistency.inherited_fix':
    'Las heredadas son deuda conocida y congelada: nueve son decisiones de nombre, tres exigen retirar una forma corta ya publicada, ' +
    'y ocho piden que cuatro listados se puedan paginar.',
  'doctor.ledger_integrity.ok': 'account_balances = Σ líneas posteadas, y todo posteado tiene su rastro',
  'doctor.ledger_integrity.drift':
    '{count}{capped, select, yes {+} other {}} (cuenta, periodo) donde account_balances ≠ Σ líneas posteadas — todo reporte encima hereda la diferencia',
  'doctor.ledger_integrity.untraced':
    "{count, plural, one {# asiento posteado} other {# asientos posteados}} sin fila 'post' en audit_log — hechos sin autor",
  'doctor.ledger_integrity.fix':
    'La deriva de saldos se investiga ANTES de recalcular: desde la 041 una línea posteada no se edita, ' +
    'así que una diferencia nueva apunta al camino de escritura de account_balances, no a las líneas.',
  'doctor.permission_conflicts.ok': 'ningún usuario activo acumula permisos en conflicto',
  'doctor.permission_conflicts.fix':
    'Reparte los permisos en conflicto entre usuarios distintos, o acepta el riesgo a sabiendas ' +
    '(en un despacho unipersonal es inevitable; el maker-checker por póliza vive en el panel: segregacion_de_funciones).',
  'doctor.guarantee_triggers.unsealed':
    '{loose} de {total, plural, one {# garantía} other {# garantías}} sin sellar{off, plural, =0 {} one { (# APAGADA)} other { (# APAGADAS)}}: {list}',
  'doctor.guarantee_triggers.fix': 'ALTER TABLE <tabla> ENABLE ALWAYS TRIGGER <disparador>  — y averigua QUIÉN lo apagó y por qué',
  'doctor.guarantee_triggers.ok':
    '{count, plural, one {# garantía en ENABLE ALWAYS: ni session_replication_role la calla} other {# garantías en ENABLE ALWAYS: ni session_replication_role las calla}}',
  'doctor.bank_statements.unnamed_file': '(sin nombre)',
  'doctor.bank_statements.scope':
    '{tenants, plural, one {# inquilino revisado} other {# inquilinos revisados}}{blind, plural, =0 {} other {, # sin poder mirarse}}',
  'doctor.bank_statements.unrepaired': 'esta base registró la 051 antes de su corrección',
  'doctor.bank_statements.unique_index': 'el índice de contenido es ÚNICO y se traga movimientos legítimamente idénticos',
  'doctor.bank_statements.blind_trigger': 'el disparador no vigila content_hash, así que la huella se puede forjar a mano',
  'doctor.bank_statements.already_missing':
    'ya {lines, plural, one {falta # línea} other {faltan # líneas}} en {statements, plural, one {# extracto} other {# extractos}}: {detail}',
  'doctor.bank_statements.unrepaired_fix':
    'npm run migrate  — aplica la 072; las líneas ya perdidas hay que reimportarlas a mano, el remedio devuelve la capacidad, no el dato',
  'doctor.bank_statements.short':
    '{lines, plural, one {# línea declarada y no presente} other {# líneas declaradas y no presentes}} en {statements, plural, one {# extracto} other {# extractos}} ({scope}): {detail}',
  'doctor.bank_statements.short_fix':
    'compara antes de tocar nada: si esas líneas están en la cuenta bajo OTRO extracto de periodo traslapado, la base está sana y ' +
    'esto es el hueco declarado de la 051. Sólo si no aparecen en ninguna parte hubo pérdida, y entonces se reimporta el archivo con ' +
    'la cuenta a la vista de un humano — nunca soltando la fila de bank_statements, que es evidencia',
  'doctor.bank_statements.blind':
    'el catálogo está reparado, pero {scope}: sin poder leer sus extractos no puedo decir que estén completos',
  'doctor.bank_statements.blind_fix': 'revisa que el rol de la aplicación pueda consultar bank_statements con contexto de inquilino',
  'doctor.bank_statements.ok':
    'el índice de contenido no es único, el disparador impone la huella, y ningún extracto tiene menos líneas de las que declaró ({scope})',
  'doctor.auditor_role.missing':
    'mnemosine_auditor no existe: dar acceso a un auditor externo hoy exige prestarle credenciales de ESCRITURA sobre los libros',
  'doctor.auditor_role.missing_fix':
    'psql "$SUPERUSER_URL" -f scripts/rol-auditor.sql  (no cabe en una migración: el migrador no tiene CREATEROLE, y es a propósito)',
  'doctor.auditor_role.bypasses_rls': 'IGNORA LA RLS (BYPASSRLS): ve los libros de TODOS los inquilinos',
  'doctor.auditor_role.superuser': 'es SUPERUSUARIO',
  'doctor.auditor_role.creates_roles': 'puede crear roles',
  'doctor.auditor_role.writes': 'tiene ESCRITURA sobre {grants}',
  'doctor.auditor_role.grave_fix':
    'psql "$SUPERUSER_URL" -f scripts/rol-auditor.sql  — el guion reafirma NOBYPASSRLS y revoca; averigua además QUIÉN se lo concedió',
  'doctor.auditor_role.login':
    'mnemosine_auditor tiene LOGIN: está pensado como paquete de privilegios que se concede a cuentas NOMINALES (una por auditor), no como cuenta compartida',
  'doctor.auditor_role.login_fix':
    'ALTER ROLE mnemosine_auditor NOLOGIN;  y emite una cuenta por persona: CREATE ROLE <auditor> LOGIN IN ROLE mnemosine_auditor',
  'doctor.auditor_role.matviews':
    'mnemosine_auditor lee {count, plural, one {# vista materializada} other {# vistas materializadas}} ({views}): ' +
    'no las filtra la RLS y las construye un rol con BYPASSRLS, así que contienen los libros de TODOS los inquilinos',
  'doctor.auditor_role.matviews_fix': "psql \"$SUPERUSER_URL\" -f scripts/rol-auditor.sql  — su bloque 4 revoca toda relkind = 'm'",
  'doctor.auditor_role.coverage_unmeasured':
    'mnemosine_auditor existe y está bien acotado, pero no se pudo medir su cobertura de tablas',
  'doctor.auditor_role.coverage_unmeasured_fix':
    'psql "$SUPERUSER_URL" -f scripts/rol-auditor.sql  (su bloque de verificación imprime los dos conteos)',
  'doctor.auditor_role.ungranted':
    'mnemosine_auditor sólo lee {readable} de las {total} tablas aisladas: ' +
    '{missing, plural, one {# tabla nació} other {# tablas nacieron}} después del último GRANT',
  'doctor.auditor_role.ungranted_fix':
    'psql "$SUPERUSER_URL" -f scripts/rol-auditor.sql  (vuelve a conceder y fija los privilegios por defecto de lo que venga)',
  'doctor.auditor_role.global_tables':
    'además {count, plural, one {# sin inquilino, que debe ser sólo referencia global} other {# sin inquilino, que deben ser sólo referencia global}} ({tables})',
  'doctor.auditor_role.ok': 'sólo lectura sobre {count} tablas aisladas, NOLOGIN y sujeto a la RLS{note}',
  // ==== end of I11 · doctor by key ====
  // ---- MNE-001-328 · doctor fails on a key of the law with a reader and no figure today (issue #123) ----
  'doctor.legal_parameters.no_entity': 'ninguna entidad activa: no hay clave de la ley que revisar',
  'doctor.legal_parameters.ok':
    '{count, plural, one {# clave con lector tiene} other {# claves con lector tienen}} cifra vigente al {date} ({jurisdictions})',
  'doctor.legal_parameters.gap':
    '{jurisdiction} {key} ({gap, select, never_loaded {nunca se cargó} not_yet_in_force {su primera fila empieza el {first}} repealed {derogada desde el {since}} other {su fila vigente no guarda una cifra}})',
  'doctor.legal_parameters.missing':
    '{count, plural, one {# clave con lector no tiene} other {# claves con lector no tienen}} cifra vigente al {date}: {list}{more, plural, =0 {} other { y # más}} — lo que las lee se niega o deja la cifra sin calcular',
  'doctor.legal_parameters.fix':
    'mnemosine legal-parameter import <archivo.json> --source <URL oficial>  (cada fila con su fecha de entrada; lo cargado se ve con mnemosine legal-parameter list)',
  // ---- end of MNE-001-328 ----
  // ==== el periodo de prueba alojado de NVIDIA (MNE-001-448, #644 P8) ====
  'providers.trial.terms.what':
    '{profile} usa el catálogo de API alojado de NVIDIA ({host}), una prueba para desarrollo y evaluación.',
  'providers.trial.terms.records':
    'Los términos de servicio de la prueba de la API de NVIDIA le permiten registrar lo que envías y lo que vuelve, y piden no enviar datos personales: nunca le envíes la contabilidad ni los documentos de un cliente.',
  'providers.trial.terms.limits':
    'Sus endpoints pueden retirarse sin aviso. Para trabajo de clientes elige otro proveedor, o NVIDIA NIM en tu propio servidor.',
  'providers.trial.accept_default': '¿Guardar {profile} como tu proveedor por omisión con estos términos?',
  'providers.trial.not_saved': 'Términos no aceptados: {profile} no se guardó como proveedor por omisión.',
  'providers.trial.accept_session': '¿Usar {profile} en esta sesión con estos términos?',
  'providers.trial.refused.unattended':
    '{profile} está en la prueba alojada de NVIDIA ({host}), que registra lo que recibe: ingest, jobs run-due y la importación de init nunca abren una sesión ahí. Elige otro proveedor para ellos.',
  'providers.trial.refused.no_terminal':
    '{profile} está en la prueba alojada de NVIDIA ({host}), cuyos términos piden un sí en una terminal, y aquí no hay ninguna. Córrelo en una terminal o elige otro proveedor.',
  'providers.trial.refused.declined': 'Términos no aceptados: no se abrió ninguna sesión con {profile}.',
  'providers.trial.refused.not_accepted':
    '{profile} está en la prueba alojada de NVIDIA ({host}), y sus términos no se aceptaron en esta sesión. Inicia mnemosine chat --provider {profile} en una terminal para leerlos y aceptarlos.',
  // --- pay-run · corrida (MNE-001-068) -----------------------------------
  'payrun.file_invalid': 'El archivo de insumos {path} no se puede usar: {detail}. No se calculó nada.',
  'payrun.file_duplicate_employee':
    'El empleado {employee} aparece dos veces en {path}: una corrida lleva un recibo por empleado. No se calculó nada.',
  'payrun.create.period_required':
    'Falta --period: una corrida es de un periodo de pago de la entidad, y no se adivina del reloj.',
  'payrun.create.next': 'Sigue: `mnemosine pay-run calculate {id} --file <insumos.json>`.',
  // A period holds one regular run (MNE-001-659, #601).
  'payrun.create.regular_run_exists':
    'El periodo de pago {period} ya tiene una corrida ordinaria, {run}, en estado {status}: un periodo lleva ' +
    'una sola corrida ordinaria (tipo regular). No se creó ninguna corrida. Esa corrida se vuelve a calcular ' +
    'mientras no esté aprobada; un pago aparte del ordinario (un aguinaldo, un finiquito, un pago fuera de ' +
    'ciclo) va en una corrida de ese tipo (bonus, final, off_cycle).',
  'payrun.calculate.file_required':
    'Falta --file: los insumos del periodo (percepciones y deducciones) vienen de un archivo JSON.',
  'payrun.calculate.next': 'Sigue: `mnemosine pay-run approve {id} --dry-run` para ver lo que escribe aprobar.',
  'payrun.calculate.paycheck_left_the_system':
    'La corrida {id} no se puede volver a calcular: {count, plural, one {# de sus recibos ya tiene} ' +
    'other {# de sus recibos ya tienen}} un CFDI de nómina o un lote de depósito, y volver a calcular ' +
    'reemplaza todos los recibos de la corrida. No se cambió nada.',
  'payrun.calculate.changed_meanwhile': 'La corrida {id} cambió mientras se calculaba. No se escribió nada.',
  // A yearly parameter whose new row is not loaded by the pay date (MNE-001-636, #953).
  'payrun.calculate.stale_parameter':
    '{parameter}: en la fecha de pago {pay_date} sigue vigente {value}, desde el {since}. Su valor nuevo ' +
    'debía regir desde el {due} y no está cargado, así que la corrida se calcula con {value}; no se cambió ' +
    'ningún importe. Carga el valor nuevo de su publicación en el DOF y vuelve a calcular la corrida.',
  'payroll.parameter.minimum_wage_general': 'Salario mínimo general',
  'payroll.parameter.minimum_wage_border': 'Salario mínimo de la Zona Libre de la Frontera Norte',
  'payroll.parameter.uma_daily': 'UMA diaria',
  'payroll.parameter.uma_monthly': 'UMA mensual',
  'payrun.approve.confirm':
    'Vas a APROBAR la corrida {id} ({employees, plural, one {# empleado} other {# empleados}}, ' +
    'neto {net}) y a escribir su pasivo patronal. La aprobación no se deshace. ¿Continuar?',
  'payrun.approve.aborted': 'Sin cambios: la corrida no se aprobó.',
  'payrun.approve.done': 'Corrida {id} aprobada · {status}',
  'payrun.approve.repeated': 'La corrida {id} ya se aprobó con esta llave: se muestra el resultado grabado · {status}',
  'payrun.approve.dry_run': 'Ensayo: la corrida {id} se aprobó y se deshizo; sigue en {status}.',
  // --- pay-schedule (MNE-001-403, #587) · pay-period (MNE-001-404, #613) --
  'paycalendar.value_invalid': '{flag} {value} no es válido: usa uno de {allowed}. No se escribió nada.',
  'paycalendar.number_invalid': '{flag} {value} no es válido: usa un número entero de {min} a {max}.',
  'paycalendar.schedule.name_required': 'Falta --name: un calendario de nómina necesita un nombre que el contador reconozca.',
  'paycalendar.schedule.name_too_long': '--name pasa de {max} caracteres: acórtalo. No se escribió nada.',
  'paycalendar.schedule.first_start_invalid':
    '--first-start {value} no es una fecha (AAAA-MM-DD): es el primer día del primer periodo. No se escribió nada.',
  'paycalendar.schedule.dry_run': 'Ensayo: el calendario es válido; no se escribió nada.',
  'paycalendar.schedule.next': 'Siguiente: `mnemosine pay-period create --schedule {id} --count <n> --dry-run`.',
  'paycalendar.schedule.empty': 'No hay calendarios de nómina en esta entidad.',
  'paycalendar.period.schedule_required': 'Falta --schedule: los periodos pertenecen a un calendario de nómina de la entidad.',
  'paycalendar.period.count_required': 'Falta --count: cuántos periodos crear, de 1 a {max}.',
  'paycalendar.period.dry_run':
    'Ensayo: se crearían {count, plural, one {# periodo} other {# periodos}}; no se escribió nada.',
  'paycalendar.period.done':
    '{count, plural, =0 {No se creó ningún periodo: ya existían.} one {Se creó # periodo.} other {Se crearon # periodos.}}',
  'paycalendar.period.empty': 'No hay periodos de nómina en esta entidad.',

  // MNE-001-299 · deferred-revenue create and run.
  'deferred_revenue.create.flags_missing':
    'Falta {flags}. Un calendario sin importe, sin ventana de servicio o sin decir de dónde salió el abono no se puede reconocer ni cuadrar contra el pasivo.',
  'deferred_revenue.create.cfdi_needs_source_entry':
    '--origin cfdi necesita --source-entry: el asiento del CFDI emitido que abonó el pasivo se conoce, y no anotarlo es perderlo.',
  'deferred_revenue.create.dry_run_done':
    'Ensayo: {count} mes(es) de {amount}, cortados {convention}. El alta real comprueba antes que el pasivo de contrato tenga un abono sin calendario que lo respalde.',
  'deferred_revenue.create.done':
    'Calendario registrado: {count} mes(es), que reconoce deferred-revenue run o closing run.',
  'deferred_revenue.run.key_unneeded':
    'No hace falta: el motor postea un renglón por calendario y periodo, así que repetir el mismo mes no postea nada.',
  'deferred_revenue.run.nothing': 'Ningún calendario de ingreso diferido debe {period}.',
  'deferred_revenue.run.dry_run_done': 'Ensayo: se reconocerían {count} calendario(s) en {period}; no se posteó nada.',
  'deferred_revenue.run.confirm': '¿Postear {count} asiento(s) de reconocimiento de {period}?',
  'deferred_revenue.run.aborted': 'No se posteó nada.',
  'deferred_revenue.run.done': '{count} calendario(s) reconocidos en {period}: {total} al ingreso.',
  'prepaid.run.key_replayed':
    'Llave de idempotencia ya consumada: se devuelve el resultado grabado y no se volvió a devengar.',
  'prepaid.run.key_reversed':
    'La llave "{key}" grabó asientos que después se reversaron ({entries}). Devolver ese resultado ' +
    'diría que {period} está devengado cuando no lo está. Vuelve a correr con una llave nueva ' +
    '(es otra corrida, no un reintento) o sin --idempotency-key.',
  'prepaid.run.key_partial':
    'La llave "{key}" grabó una corrida de {period} que falló en {failed} anticipo(s), y {pending} ' +
    'anticipo(s) siguen sin devengar en {period}. Devolver ese resultado repetiría la falla sin ' +
    'volver a intentarlo. Vuelve a correr con una llave nueva (es otra corrida, no un reintento) o ' +
    'sin --idempotency-key; ahí se imprimen los errores.',
  'prepaid.run.key_busy':
    'Otra corrida con la llave "{key}" sigue trabajando. Espera a que termine y reintenta con la ' +
    'misma llave: el reintento devuelve su resultado grabado.',
  'payrun.post.confirm':
    'Vas a CONTABILIZAR la póliza de la corrida {id} (cargos {debits} = abonos {credits}) ' +
    'sin pasar por la revisión. Una póliza contabilizada sólo se deshace con una reversa. ¿Continuar?',
  'payrun.post.aborted': 'Sin cambios: la póliza no se contabilizó.',
  'payrun.post.dry_run': 'Ensayo: la póliza de la corrida {id} cuadra (cargos {debits} = abonos {credits}); no se escribió nada.',
  'payrun.post.drafted': 'La póliza de la corrida {id} quedó como borrador {draft}: apruébala con `mnemosine review`.',
  'payrun.post.posted': 'Póliza de la corrida {id} contabilizada como {number}.',
  'payrun.post.repeated': 'La póliza de la corrida {id} ya se escribió con esta llave: se muestra el resultado grabado.',
  // Nothing leaves for a run nobody approved (MNE-001-720, #601).
  'payrun.cfdi.run_not_approved':
    'El recibo {id} no se timbró: su corrida {run} está en estado {status}, y el CFDI de nómina sólo se emite ' +
    'para una corrida aprobada o pagada. No se envió nada al PAC ni se escribió nada.',
  'payrun.deposit_file.run_not_approved':
    'No se generó el archivo de depósito de la corrida {id}: está en estado {status}, y el archivo de depósito ' +
    'sólo se genera para una corrida aprobada o pagada. No se escribió nada.',
  // A paycheck that holds a payroll CFDI is not stamped again (MNE-001-736, #601).
  'payrun.cfdi.already_stamped':
    'El recibo {id} no se timbró otra vez: ya tiene un CFDI de nómina, folio {uuid} ({status}), timbrado el ' +
    '{stamped_at}. Un segundo timbre sería un segundo CFDI ante el SAT por el mismo pago. No se envió nada al ' +
    'PAC ni se escribió nada.',
  'payrun.cfdi.stamp_in_progress':
    'Este intento no timbró el recibo {id}: otro timbrado del mismo recibo, u otro cambio sobre él, sigue en ' +
    'curso y este intento dejó de esperar. No envió nada al PAC ni escribió nada. Lee el recibo antes de ' +
    'pedirlo de nuevo: si el otro timbrado terminó, el recibo ya lleva su folio.',
  'payrun.cfdi.stamped_not_recorded':
    'El recibo {id} SÍ se timbró: el PAC ({provider}) respondió con el folio {uuid}, y el folio no se pudo ' +
    'escribir en el recibo. No lo timbres otra vez. Guarda este folio: el recibo no lo lleva, y es lo que ' +
    'pide una cancelación.',
  // The law row of the employment subsidy's excess over the ISR (#600).
  'payroll.separate_payment_isr.regulation_procedure_not_in_corpus':
    'La política {key} dice que el ISR de este recibo aparte se retenga con el procedimiento opcional del Reglamento (art. 174 del RLISR), y este sistema no tiene el texto de ese procedimiento, así que no lo calcula de memoria. No se calculó nada. Contesta {key} con otra opción en mnemosine pending, o primero agrega el texto al corpus normativo.',
  'payroll.employment_subsidy.excess_rule_unknown':
    'El parámetro legal {key} vigente en la fecha de pago {payDate} vale {value} (fila en vigor desde {effectiveFrom}) ' +
    'y sólo 0 o 1 es una regla: con 1 el subsidio que excede al ISR se entrega al trabajador en efectivo, con 0 no se ' +
    'entrega nada. Corrige la fila contra su fuente oficial; ningún recibo se calcula con una parte adivinada.',

  // --- e-accounting voucher|subledger generate (MNE-001-054, #328) --------
  'help.e_accounting.voucher.description': 'Las pólizas del periodo que el SAT pide a requerimiento: PolizasPeriodo 1.3',
  'help.e_accounting.voucher.generate.description':
    'Genera y archiva el XML de pólizas del periodo con el nodo de evidencia de cada renglón (CompNal, Cheque, Transferencia, OtrMetodoPago) y su hash',
  'help.e_accounting.voucher.option.closing':
    'las pólizas del mes 13, donde caen los ajustes de cierre del ejercicio; con él, --period nombra el ejercicio (2026)',
  'help.e_accounting.voucher.option.validate_uuids': 'comprueba además la forma de cada UUID de CFDI que declaran las pólizas',
  'help.e_accounting.subledger.description': 'Los auxiliares que el SAT pide a requerimiento: de folios o de cuentas',
  'help.e_accounting.subledger.generate.description':
    'Genera y archiva el auxiliar de folios (AuxiliarFolios 1.3) o el de cuenta y subcuenta (AuxiliarCtas 1.3) con su hash',
  'help.e_accounting.subledger.option.closing':
    'el auxiliar del mes 13, donde caen los ajustes de cierre del ejercicio; con él, --period nombra el ejercicio (2026)',
  'help.e_accounting.subledger.option.kind': 'qué auxiliar: folios (de folios) o accounts (de cuenta y subcuenta); sin valor por omisión',
  'help.e_accounting.request.option.period':
    'periodo a declarar: 2026-02, su nombre o el id del periodo fiscal; con --closing, el ejercicio (2026)',
  'help.e_accounting.request.option.request_type':
    'el requerimiento al que responde el archivo (TipoSolicitud): AF acto de fiscalización, FC fiscalización compulsa, DE devolución, CO compensación; sin valor por omisión',
  'help.e_accounting.request.option.order_number': 'número de orden (NumOrden), obligatorio con AF y FC: ABC1234567/26',
  'help.e_accounting.request.option.procedure_number': 'número de trámite (NumTramite), obligatorio con DE y CO: DE202600000009',
  'help.e_accounting.request.option.dry_run': 'lo construye y muestra el veredicto; no archiva nada ni escribe archivo',
  'help.e_accounting.request.option.output': 'escribe el XML en esta ruta (el almacén de artefactos guarda su propia copia)',
  'help.e_accounting.request.option.yes': 'no pregunta antes de sobrescribir cuando -o nombra un archivo que ya existe',
  'e_accounting.request.type_missing':
    'Indica a qué requerimiento responde el archivo con --request-type ({types}). Las pólizas y los auxiliares se entregan a requerimiento, nunca de oficio, y el archivo dice a cuál responde: no hay valor por omisión.',
  'e_accounting.period.missing':
    'Indica el mes: --period YYYY-MM (o su nombre o id), o --closing para el mes 13 del ejercicio.',
  'e_accounting.subledger.kind_missing':
    'Indica qué auxiliar con --kind: folios (de folios) o accounts (de cuenta y subcuenta). No hay valor por omisión: entregar el equivocado es no contestar el requerimiento.',
  'e_accounting.subledger.kind_unknown': '--kind «{value}» no existe: usa folios o accounts.',
  'e_accounting.target.dry_run': '(ensayo: no se escribió nada)',
  'e_accounting.target.not_written': '(no se escribió: el archivo está bloqueado)',
  'e_accounting.request.type_unknown':
    'TipoSolicitud «{value}» no existe. El Anexo 24 admite {types}: AF acto de fiscalización, FC fiscalización compulsa, DE devolución, CO compensación. No hay valor por omisión.',
  'e_accounting.request.order_missing':
    'TipoSolicitud {type} exige --order-number (NumOrden): el número de la orden de la revisión que pidió este archivo.',
  'e_accounting.request.order_not_filing':
    'TipoSolicitud {type} lleva --order-number, no --procedure-number: los dos dirían que el archivo responde a la vez a una revisión y a una devolución o compensación.',
  'e_accounting.request.filing_missing':
    'TipoSolicitud {type} exige --procedure-number (NumTramite): el número del trámite de devolución o compensación al que este archivo da soporte.',
  'e_accounting.request.filing_not_order': 'TipoSolicitud {type} lleva --procedure-number, no --order-number.',
  'e_accounting.request.order_shape':
    'NumOrden «{value}» no tiene el formato del SAT: tres letras, siete dígitos, una diagonal y dos dígitos (ABC1234567/26). Con otro valor el esquema rechaza el archivo entero.',
  'e_accounting.request.filing_shape':
    'NumTramite «{value}» no tiene el formato del SAT: dos letras y doce dígitos (DE202600000009). Con otro valor el esquema rechaza el archivo entero.',
  'e_accounting.target.store': '(almacén de artefactos)',
  'e_accounting.target.label': 'destino {target}',
  'e_accounting.sealing.declared':
    'El despacho tiene declarado «{policy}» en efirma_sellado_contabilidad_electronica, y este comando no sella: el archivo sale sin Sello, noCertificado ni Certificado.',
  'e_accounting.dry_run.done': '--dry-run: no se archivó nada y no se escribió ningún archivo.',
  'e_accounting.archive.already_there':
    'Estos mismos bytes ya estaban archivados: no se creó una versión nueva. El generador es determinista.',
  'e_accounting.voucher.title': 'Pólizas {month}/{year}',
  'e_accounting.voucher.summary':
    '{vouchers, plural, one {# póliza} other {# pólizas}}, {traced} con rastro de pago · cargos {debit} · abonos {credit}',
  'e_accounting.voucher.blocked':
    'No se generó ningún archivo entregable: {blocking, plural, one {# hallazgo bloqueante} other {# hallazgos bloqueantes}} arriba, cada uno con su número de póliza o, para `xsd`, la línea del archivo. Corrígelos y vuelve a generar.',
  'e_accounting.subledger.title_folios': 'Auxiliar de folios {month}/{year}',
  'e_accounting.subledger.title_accounts': 'Auxiliar de cuentas {month}/{year}',
  'e_accounting.subledger.summary':
    '{vouchers, plural, one {# póliza} other {# pólizas}} · {lines, plural, one {# renglón} other {# renglones}}',

  'payslip.run_required': 'Falta --run: nombra la corrida cuyos recibos quieres (`pay-run create` imprimió su id).',
  'imss.sua.period_invalid': '--period "{period}": usa el mes como AAAA-MM, por ejemplo 2026-07.',
  'imss.sua.exists': '{path} ya existe y no se sobrescribe sin pedirlo: usa otra ruta, o --yes.',
  'imss.sua.tty':
    'La cédula de cotejo de cuotas lleva el NSS, RFC y CURP de toda la plantilla y no se imprime en una terminal: nombra un archivo con -o, o redirige stdout.',
  'imss.sua.mismatch':
    'La cédula de cotejo de cuotas no cuadra con el pasivo patronal ya apuntado, así que no se entrega: {findings}',
  'imss.sua.finding.no_liability':
    'el archivo declara {file} de {concept} y no hay pasivo patronal apuntado en el mes contra el que cotejarlo: la cifra sale de un solo camino',
  'imss.sua.finding.mismatch': '{concept}: el archivo declara {file} y el pasivo apuntado dice {ledger}',
  'imss.sua.dry_run': 'Simulación: la cédula de cotejo de cuotas de {count} empleado(s) se armó y se cotejó; no se escribió archivo ni se registró nada.',
  'payslip.status_invalid': '--status {status}: usa uno de {states}.',
  'imss.sua.not_filed':
    'Cédula de cotejo de cuotas de {count} empleado(s) armada y registrada como declaración en borrador. No se envió nada, y este archivo no se importa al SUA: sirve para cotejar las cuotas del mes contra el pasivo patronal.',
  // --- e-accounting catalog|balance seal · sellar (EFIRMA-4, #442) --------
  'anexo24.seal.refused_by_policy':
    'No se sella: la política {policy} está en "{value}" y el sistema sólo sella con la e.firma ' +
    'bajo "{optIn}". No se descifró nada y la bitácora de accesos no tiene fila por esto.',
  'anexo24.seal.done':
    'Sellado con la e.firma (certificado {certificate}): Sello, noCertificado y Certificado puestos, ' +
    'y el archivo valida contra el XSD del SAT.',
  'anexo24.seal.nothing_filed':
    'NO SE PRESENTÓ NADA ANTE EL SAT. El SAT no tiene servicio web para recibir este archivo: ' +
    'cárgalo tú en el portal del SAT (Contabilidad electrónica) y guarda el acuse de recepción.',
  'help.e_accounting.catalog.seal.description':
    'Sella con la e.firma de la entidad el CtaCatalogo archivado de un mes (sólo con sellar_con_custodia); no presenta nada',
  'help.e_accounting.balance.seal.description':
    'Sella con la e.firma de la entidad la balanza archivada de un periodo (sólo con sellar_con_custodia); no presenta nada',
  'help.e_accounting.seal.option.period': 'mes del archivo archivado: YYYY-MM (el ejercicio con --closing)',
  'help.e_accounting.catalog.seal.option.period': 'mes del catálogo archivado: YYYY-MM',
  'help.e_accounting.balance.check.option.type': 'tipo de envío a verificar: N normal, C complementaria (pide --modified)',
  'help.e_accounting.balance.check.option.modified': 'FechaModBal de la balanza complementaria; obligatoria con --type C',
  'anexo24.seal.not_archived':
    'No hay {document} archivado sin sellar de {period}: genéralo primero, revísalo y después séllalo.',
  'anexo24.seal.rfc_mismatch':
    'La e.firma es de {certificateRfc} y el documento declara {documentRfc}: no se sella.',
  'anexo24.seal.not_sat_serial':
    'El número de serie {serial} no es un número de certificado del SAT (20 dígitos): no puede ir en noCertificado.',
  'anexo24.seal.separator_in_attribute':
    'No se sella: {element} (cuenta {account}) tiene "|" en {attribute} ("{value}"). El Anexo 24 prohíbe "|" en ' +
    'cualquier atributo porque separa los campos de la cadena original. Corrige el valor y vuelve a generar.',
  'anexo24.seal.source_invalid':
    'No se sella: el archivo archivado no valida contra el XSD del SAT ({errors}). No se descifró nada.',
  'anexo24.xsd.rejected':
    'El XSD del SAT ({schema}) no acepta este archivo, así que no es entregable: {errors}' +
    '{more, plural, =0 {} one {; y # línea más} other {; y # líneas más}}',
  'anexo24.xsd.not_validated':
    'Este archivo no se validó contra el XSD del SAT ({schema}) porque xmllint no corrió ({cause}), así que no ' +
    'es entregable. Instala libxml2-utils (apt, apk) o libxml2 (Homebrew), compruébalo con `mnemosine doctor` ' +
    'y vuelve a generar.',
  // --- balance check · the xsd check (MNE-001-774, #608) -----------------
  'anexo24.xsd.not_built':
    'No se construyó ningún archivo que comprobar contra el XSD del SAT ({schema}), así que `balance generate` ' +
    'también lo rechaza: {cause}',
  // --- end of MNE-001-774 ---
  // --- e-accounting balance · the builder's own rules (MNE-001-775, #608) ---
  'anexo24.balance.rfc':
    'El RFC de la entidad «{rfc}» no es uno que el XSD del SAT (BalanzaComprobacion_1_3.xsd) acepte: 3 o 4 ' +
    'letras, la fecha como AAMMDD (el primer dígito del mes 0-1, el del día 0-3) y una homoclave de 3. La ' +
    'balanza del Anexo 24 la presenta un contribuyente mexicano; una entidad identificada con EIN u otro número ' +
    'no puede presentarla.',
  'anexo24.balance.month':
    'Mes «{month}» no es válido: el Anexo 24 admite 01..12, y 13 para la balanza de cierre.',
  'anexo24.balance.year': 'Anio {year} está fuera del rango que el esquema admite ({min}..{max}).',
  'anexo24.balance.amended_without_date':
    'Una balanza complementaria (TipoEnvio C) necesita FechaModBal, la fecha de la modificación: sin ella la ' +
    'autoridad no sabe qué presentación se está corrigiendo.',
  'anexo24.balance.normal_with_date':
    'FechaModBal sólo va en una balanza complementaria; ésta es normal (TipoEnvio N). Presentar una normal con ' +
    'fecha de modificación declara dos cosas que se contradicen.',
  'anexo24.balance.modified_date':
    'FechaModBal «{date}» no es una fecha que el XSD del SAT acepte: un día real, AAAA-MM-DD, del 2015-01-01 en ' +
    'adelante.',
  'anexo24.balance.no_accounts':
    'La balanza {month}/{year} no tiene ninguna cuenta que declarar. Un archivo sin nodos Ctas afirma ante la ' +
    'autoridad que en ese periodo no hubo contabilidad.',
  'anexo24.balance.account_number_length':
    'La cuenta «{account}» tiene un NumCta de {length, plural, one {# carácter} other {# caracteres}}; el XSD ' +
    'del SAT admite de 1 a 100 y rechaza el archivo entero.',
  'anexo24.balance.repeated_account':
    'NumCta repetido en la balanza: {accounts}. Dos nodos Ctas con el mismo número declaran dos saldos para una ' +
    'sola cuenta, y la autoridad se queda con uno de los dos.',
  'anexo24.balance.amount_out_of_range':
    'La cuenta {account} declara {column} {amount}, fuera de lo que el XSD del SAT admite para un importe ' +
    '(t_Importe: mayor que -9999999999999999999999.99 y hasta 9999999999999999999999.99): rechaza el archivo ' +
    'entero.',
  // --- end of MNE-001-775 ---
  // --- e-accounting voucher|subledger generate · the official XSD (MNE-001-667, #608) ---
  'e_accounting.subledger.blocked':
    'No se generó ningún archivo entregable: {blocking, plural, one {# hallazgo bloqueante} other {# hallazgos bloqueantes}} arriba. Corrige lo que señalan y vuelve a generar.',
  // --- end of MNE-001-667 ---
  'help.e_accounting.seal.option.type': 'tipo de envío de la balanza archivada: N normal, C complementaria',
  'help.e_accounting.seal.option.closing': 'la balanza de cierre, archivada como mes 13',
  'help.e_accounting.seal.option.output': 'escribe además el XML sellado en esta ruta',

  // ==== MNE-001-418 · help by key, cfdi post (issue #620) ====
  'help.cfdi.post.description':
    'Contabiliza en CxC un CFDI que emitió esta entidad: la factura de cliente con su UUID y su póliza',
  'help.cfdi.post.argument.uuid': 'UUID de un CFDI que emitió esta entidad, como lo imprime cfdi list',
  'help.cfdi.post.option.account': 'cuenta de ingresos, por código o id, de cada concepto sin cuenta propia',
  'help.cfdi.post.option.json': 'un renglón: número de factura, estado, saldo por cobrar, número de póliza y dry_run',
  'cfdi.lookup.same_uuid_twice':
    'El CFDI {uuid} está guardado {count} veces en esta entidad, con UUID que sólo difieren en mayúsculas y minúsculas: {stored}. ' +
    'Son un solo folio fiscal, así que no se escogió ninguno. Mientras no quede sólo uno, este CFDI no se puede leer por su UUID.',
  'cfdi.post.bad_uuid':
    '"{uuid}" no es el UUID de un CFDI. Lista los CFDI emitidos por contabilizar con: mnemosine cfdi list --direction emitido --type cfdi_ingreso --status pending',
  'cfdi.post.confirm':
    '¿Contabilizar en CxC el CFDI {uuid} ({rfc}, {total} {currency}, MetodoPago {method, select, none {ausente} other {{method}}})? No se puede deshacer.',
  'cfdi.post.no_terminal':
    '{question} No hay terminal donde preguntar: córrelo de nuevo con --yes cuando estés seguro, o con --dry-run para ver antes el efecto.',
  'cfdi.post.would_post': 'Se contabilizaría el CFDI {uuid} como {invoice} para {rfc} · póliza {entry}',
  'cfdi.post.posted': 'CFDI {uuid} contabilizado como {invoice} para {rfc} · póliza {entry} · {due} por cobrar',
  // MNE-001-431 (#643): `cfdi status sync` y `cfdi status show --refresh` informan las facturas de proveedor que marcaron.
  'cfdi.status.bills_marked':
    '{count, plural, one {# factura de proveedor que lleva un CFDI que el SAT reporta cancelado recibió la marca} ' +
    'other {# facturas de proveedor que llevan un CFDI que el SAT reporta cancelado recibieron la marca}}. ' +
    'No se revirtió nada: su estado, su póliza y su saldo se quedan hasta que el contador decida.',
  'cfdi.post.nothing_written':
    'No se escribió nada. Para codificar antes un concepto: mnemosine bill inbox edit {id} --line <n> --account <code>',
  'cfdi.post.previous_account':
    'El renglón {line} tenía {code} {name} mientras este CFDI estaba guardado como factura de proveedor: sólo es referencia, no se contabiliza.',
  'cfdi.post.next':
    '{method, select, PPD {Su IVA queda como no cobrado (2125 en el catálogo sembrado) hasta que llegue su complemento de pago (REP).{parked, select, yes { Hay complementos de pago aparcados: mnemosine rep reconcile liga el que pague esta factura.} other {}}} other {Registra su cobro con: mnemosine receipt record {invoice}}}',
  'ingest.issued_left_to_code':
    'Queda por contabilizar a mano ({reason}): lo emitió esta entidad, así que es una venta. Contabilízalo en CxC con `mnemosine cfdi post {uuid}`; `mnemosine cfdi list --direction emitido --type cfdi_ingreso --status pending` lista los que esperan',
  'ingest.received_credit_note_to_inbox':
    'Nota de crédito recibida: el modelo no la redacta. Contabilízala contra su factura con `mnemosine bill inbox run <id>`; `mnemosine bill inbox list` la muestra, y el motivo si tiene que esperar',
  'ingest.preview.route.received_credit_note':
    'nota de crédito recibida: reglas del despacho y luego la bandeja; sin borrador de la IA. La contabiliza una regla que exija este tipo de documento o, si no, `mnemosine bill inbox run`',
  'ingest.summary.issued_to_post':
    '{count} de ellos los emitió esta entidad: contabiliza cada uno en CxC con `mnemosine cfdi post <uuid>`; lístalos con `mnemosine cfdi list --direction emitido --type cfdi_ingreso --status pending`.',
  // ==== MNE-001-486 (#683): a description nobody reads does not post unread ====
  'ingest.auto_post.where_entry': 'la descripción del asiento',
  'ingest.auto_post.where_line': 'la descripción del renglón {line}',
  'ingest.auto_post.no_letter':
    '{where} no tiene letras: llegaría al Concepto de la póliza del XML del Anexo 24 sin nada que leer; queda para revisión',
  'ingest.auto_post.not_spanish':
    '{where} no se lee como español, y en libros mexicanos se vuelve el Concepto de la póliza del XML del Anexo 24, que se lleva en español (RCFF art. 33-B-XI); queda para revisión',
  'ingest.auto_post.draft_unreadable': 'no se pudo leer el borrador guardado para revisar sus descripciones; queda para revisión',
  'bill.inbox.edit.issued_post_with': 'Lo emitió esta entidad: contabilízalo en CxC con `mnemosine cfdi post {uuid}`.',
  'bill.inbox.run.issued_not_a_bill':
    'es un CFDI que emitió esta entidad, una venta y no una factura de proveedor: contabilízalo en CxC con `mnemosine cfdi post {uuid}`',
  // ==== MNE-001-444 (#644): the readiness answer of a provider's credential ====
  'provider.credential.env': '{variable} definida',
  'provider.credential.helper': 'api_key_cmd',
  'provider.credential.helper_in': 'api_key_cmd en {file}',
  'provider.credential.helper_in_shared':
    'api_key_cmd en {file}, un archivo de proyecto que comparte todo el que corre mnemosine en esa carpeta',
  'provider.credential.local': 'local, sin credencial',
  'provider.credential.none': 'sin credencial configurada',
  'provider.credential.missing': 'falta {variable}',
  'provider.credential.missing_at': 'falta {variable} (se obtiene en {where})',
  'provider.credential.refused': '{variable} no es una credencial de proveedor',
  'provider.credential.folder_key':
    '{label}; {file} la define, así que esa llave le sirve a todo el que corre mnemosine en esa carpeta',
  'provider.credential.folder_empty': '{label}; el {variable}= vacío de {file} tapa ~/.mnemosine/.env',
  'provider.credential.anthropic.api_key': 'ANTHROPIC_API_KEY definida, que lee el SDK de Anthropic',
  'provider.credential.anthropic.auth_token': 'ANTHROPIC_AUTH_TOKEN definida, un token bearer que envía el SDK de Anthropic',
  'provider.credential.anthropic.custom_header': 'una línea {header} en ANTHROPIC_CUSTOM_HEADERS',
  'provider.credential.anthropic.profile': 'sesión iniciada: perfil de Anthropic {profile} en {file}',
  'provider.credential.anthropic.federation':
    'federación de identidad de cargas de trabajo (ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID y un token de identidad)',
  'provider.credential.hint.missing':
    'El proveedor {name} no tiene credencial: define {variable} en tu shell o en ~/.mnemosine/.env.',
  'provider.credential.hint.missing_at':
    'El proveedor {name} no tiene credencial: define {variable} en tu shell o en ~/.mnemosine/.env (se obtiene en {where}).',
  'provider.credential.hint.anthropic_alternative': 'O inicia sesión con `ant auth login`, o define ANTHROPIC_AUTH_TOKEN.',
  'provider.credential.hint.helper_alternative': 'O dale al perfil un api_key_cmd en ~/.mnemosine/config.json.',
  'provider.credential.hint.refused':
    'El proveedor {name} nombra {variable} en api_key_env, y no es una credencial de proveedor: nombra una variable propia que guarde la llave.',
  'provider.credential.hint.keyless':
    'El proveedor {name} no tiene credencial configurada: dale un api_key_env o un api_key_cmd. Si su endpoint no pide llave, abre el chat con --provider {name}.',
  'provider.credential.hint.init': 'Para configurarlo: mnemosine init --section ai',
  'provider.credential.anthropic_rejected': 'Define ANTHROPIC_API_KEY en tu shell o en ~/.mnemosine/.env, o corre `ant auth login`.',
  'provider.switch.kept': 'La sesión sigue en {current}.',
  'provider.switch.done': 'Proveedor cambiado a {label} ({credential}). Conversación nueva.',
  // ==== end of MNE-001-444 ====
  // ==== MNE-001-452 (#645): what a shared project file may run ====
  'provider.credential.unapproved':
    'api_key_cmd en {file}, un archivo de proyecto compartido, sin aprobar aquí: no corre hasta que lo apruebes',
  'provider.credential.unbindable':
    'api_key_cmd en {file}, un archivo de proyecto compartido, en una forma que no se puede aprobar: no corre hasta que se reescriba',
  'provider.credential.hint.unbindable':
    'El proveedor {name} corre un api_key_cmd de {file}, un archivo de proyecto compartido, en una forma que no se puede aprobar: pide a quien lo mantiene que apunte providers.{name}.api_key_cmd a un script dentro del proyecto, corrido directo o con sh/bash/node/python, o a un comando fuera de él.',
  'provider.credential.unapproved_never':
    'api_key_cmd en {file}, un archivo de proyecto compartido: "project_helpers" es "never" en ~/.mnemosine/config.json, así que no corre',
  'provider.credential.unapproved_pair':
    '{variable} definida, pero {file}, un archivo de proyecto compartido, la manda a {host}, donde su proveedor no la recibe: sin aprobar aquí',
  'provider.credential.unchecked_host': 'un host que no pudo comprobar',
  'provider.credential.folder_routing':
    '{label}; {file} define {variables}, que le sirven a todo el que corre mnemosine en esa carpeta',
  'provider.credential.hint.unapproved_pair':
    'El proveedor {name} de {file}, un archivo de proyecto compartido, mandaría {variable} a {host}: si confías ese host con ella, corre `mnemosine providers approve {name}`.',
  'provider.credential.hint.unapproved':
    'El proveedor {name} corre un api_key_cmd de {file}, un archivo de proyecto compartido, que no has aprobado: lee providers.{name}.api_key_cmd ahí y, si confías en él, corre `mnemosine providers approve {name}`.',
  'provider.credential.hint.unapproved_never':
    'El proveedor {name} corre un api_key_cmd de {file}, un archivo de proyecto compartido, y "project_helpers" es "never" en ~/.mnemosine/config.json: define el perfil en tu propio archivo.',
  'help.providers.approve.description':
    'Aprueba, sólo para ti, lo que corre o envía un perfil del mnemosine.config.json de esta carpeta (como direnv allow)',
  'help.providers.approve.argument.profile': 'el perfil, como lo nombra el archivo de proyecto',
  'help.providers.approve.footer':
    'Ejemplos:\n' +
    '  Lee primero providers.vault.api_key_cmd en ./mnemosine.config.json; luego apruébalo para ti:\n' +
    '    mnemosine providers approve vault',
  'provider.approve.builtin': '{name} es un perfil de fábrica: no hay nada que aprobar.',
  'provider.approve.own_file': '{name} viene de tu propio {file}: no hay nada que aprobar.',
  'provider.approve.nothing':
    '{name} en {file} no corre ningún api_key_cmd ni manda una llave a otro host: no hay nada que aprobar.',
  'provider.approve.pair': 'Aprobado para ti: providers.{name} en {file} puede mandar {variable} a {host}. Otro host pide otra aprobación.',
  'provider.approve.helper':
    'Aprobado para ti: el api_key_cmd de providers.{name} en {file}, para {host}. Un comando o un host distinto pide otra aprobación.',
  'provider.approve.helper_scope':
    'Corre en esta carpeta, con el ./.env de la carpeta en su entorno. Un script de este proyecto que nombre queda aprobado por su contenido; un comando que se encuentra por PATH o npx, sólo por su nombre.',
  'provider.approve.never': '"project_helpers" es "never" en ~/.mnemosine/config.json, así que sigue sin correr.',
  // ==== end of MNE-001-452 ====
  // ==== MNE-001-447 (#644): a failover walk skips a link with no credential ====
  'provider.failover.unconfigured':
    'el proveedor {from} no tiene aquí una credencial que sirva, así que se saltó (`mnemosine status` dice por qué); se prueba {to}',
  // ==== end of MNE-001-447 ====
  // ==== MNE-001-470 · the first run and init offer the other language (issue #653) ====
  'cli.lang.offer': 'Para usar Mnemosine en español: mnemosine idioma es',
  'cli.lang.step.title': 'Idioma',
  'cli.lang.step.prompt': '¿Qué idioma?',
  // ==== end of MNE-001-470 ====
  // ==== MNE-001-469 · lang names the rung that decided, and lang --unset (issue #653) ====
  'help.lang.argument.language':
    'el idioma que se fija: {choices}; sin él, muestra el idioma en efecto y qué lo decidió',
  'help.lang.option.unset':
    'quita el idioma guardado en ~/.mnemosine/config.json, para que decida de nuevo la siguiente fuente',
  'cli.lang.examples':
    '\nEjemplos:\n' +
    '  Qué idioma usan ahora el CLI y el agente, y qué lo decidió:\n' +
    '    mnemosine lang\n' +
    '  Usar español en los dos; queda guardado en ~/.mnemosine/config.json:\n' +
    '    mnemosine lang es\n' +
    '  Quitar esa elección, para que decida de nuevo la siguiente fuente:\n' +
    '    mnemosine lang --unset\n',
  'cli.lang.name.es': 'español',
  'cli.lang.name.en': 'inglés',
  'cli.lang.in_effect': 'Idioma: {language} ({locale}), el del CLI y el del agente. Lo decide {rung}.',
  'cli.lang.rung.flag': 'la bandera {flag} de esta ejecución',
  'cli.lang.rung.env': '{variable}={value} en el entorno',
  'cli.lang.rung.user_config': 'tu propia elección, guardada en {file}',
  'cli.lang.rung.project_config': 'el {file} de esta carpeta',
  'cli.lang.rung.legacy_config': 'la clave antigua «language» en {file}',
  'cli.lang.rung.entity': 'el idioma de la entidad {entity}',
  'cli.lang.rung.default': 'el valor por omisión del sistema: nada más eligió uno',
  'cli.lang.change_hint': 'Cámbialo con: mnemosine lang {choices} (o con la variable de entorno {variable})',
  'cli.lang.unset_hint': 'Quita tu elección guardada con: mnemosine lang --unset',
  'cli.lang.set': 'Idioma fijado en {language} ({locale}) para el CLI y el agente, en {file}',
  'cli.lang.quarantined': 'Tu {file} anterior no se pudo leer y se reemplazó; hay una copia en {copy}',
  'cli.lang.takes_effect': 'Surte efecto desde el siguiente comando.',
  'cli.lang.shadowed_env': '{variable}={value} está puesta y tiene prioridad: quítala para que este cambio se aplique.',
  'cli.lang.shadowed': 'Todavía no se aplica: {rung} tiene prioridad; cámbialo para que esto se aplique.',
  'cli.lang.unset.done': 'Se quitó tu elección de idioma ({keys}) de {file}.',
  'cli.lang.unset.nothing': 'No hay elección de idioma guardada en {file}; no hay nada que quitar.',
  'cli.lang.unset_with_language': '--unset no lleva idioma: quita tu elección guardada (llegó «{language}»).',
};
