# El IVA mexicano no se traduce: se implementa

Un sistema contable genérico registra el impuesto cuando emite la factura. En México eso está mal la mitad de las veces, y la mitad equivocada es la cara: la LIVA causa y acredita el impuesto **cuando el dinero se mueve**, no cuando el comprobante se emite. Esa sola regla obliga a cuentas de control propias, a un clasificador que lea el `MetodoPago` antes de decidir, y a un módulo que libere el impuesto cuando llega el comprobante de pago. Es la razón de que el motor sea propio y no una capa de traducción sobre uno importado.

Esta página explica cómo está construido eso por dentro. El «qué es esto y cómo arranco» vive en el [README](https://github.com/sedecim-com/Accounting/blob/main/README.md); aquí se explica el porqué.

## Antes de las virtudes: tres huecos que hay que conocer

Este proyecto presume de rojos honestos, y esta página traiciona su propósito si los esconde detrás de la maquinaria que sí funciona.

**1. La descarga masiva del SAT existe, y nunca ha hablado con el SAT real.** Está probada contra un simulador que corre dentro de las pruebas, con llaves sintéticas. `mnemosine sat download` pide (`create`), pregunta por la solicitud (`check`) y dice en qué van las anteriores (`status`, `list`); `sat package download` baja los ZIP y, con `--import`, los pasa por la ingesta de siempre. Sin `--live` ningún comando llama al SAT. La primera descarga que haga tu despacho será la primera de todas: pide un periodo corto y compáralo con lo que muestra el portal.

`sat download sync` es el ciclo para cron. Trae sólo **metadatos**: la lista de los CFDI emitidos y recibidos, sin XML. Marca los que el SAT canceló, y un documento ya contabilizado cuyo CFDI se canceló lo nombra para que lo vea una persona; no lo reversa. Sin nadie presente necesita una aprobación previa por entidad ([[Seguridad-y-credenciales]]).

`sat download reconcile --period 2026-08` coteja la lista del SAT de un mes contra lo contabilizado y sale con código 4 si el mes no se puede dar por completo. Ésa es la forma de sostener que no falta ningún CFDI; sin la lista del SAT cargada, el despacho sólo sabe de los comprobantes que alguien le entregó.

La descarga con e.firma y el sello del catálogo y la balanza del Anexo 24 bajo `sellar_con_custodia` entraron al MVP el 2026-09-28 por decisión del dueño (#312, MNE-001-140). Lo que el SAT sólo ofrece en su portal —presentar la contabilidad electrónica, la DIOT y las declaraciones; el buzón tributario, la opinión 32-D y la constancia— se queda manual.

**2. El timbrado real depende de contratar un PAC, y de cuatro adaptadores sólo uno no es simulado.** `finkok`, `sw_sapien` y `edicom` declaran `simulado = true`: fabrican el UUID y el sello con `crypto.randomBytes` y devuelven éxito. El único que declara `simulado = false` es `sovos_reachcore` (RC Timbre 6.0), y no fabrica nada: si no puede hablar con el proveedor, o si la respuesta no trae UUID, lanza.

Lo que impide el daño es un cerrojo de dos capas en [`simulacion.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/integrations/mexico/pac/simulacion.ts): un adaptador simulado no puede timbrar salvo que `CFDI_PERMITIR_SIMULACION=true` **y** el entorno no sea producción; y cuando sí se permite, el folio se persiste con `cfdi_status='failed'` más una nota, jamás como `'stamped'`. El vocabulario de la columna no tiene un valor para «simulado» a propósito: añadirlo haría creer que es un estado fiscal legítimo.

**3. No hay sellado propio del CFDI.** El adaptador de Sovos se eligió justamente porque recibe el XML **ya sellado** por nosotros y sólo agrega el timbre, de modo que el `.key` nunca sale de la bóveda — las otras dos pilas del mismo proveedor exigen entregarle el CSD, y por eso sus nombres de método viven en una lista `METODOS_PROHIBIDOS` en el código y no sólo en el expediente. Pero el módulo que calcula la cadena original del CFDI y firma con el CSD **no está escrito**. El XML que arma hoy `POST /v1/invoices/:id/cfdi/stamp` es el comprobante completo, revisado contra el esquema del SAT, pero sin `Sello`. La emisión de CFDI de venta no es funcionalidad terminada: está prevista para la 1.1.

Con eso dicho, lo que sí está construido.

## Del XML a los hechos: el CFDI entra como dato hostil

El analizador ([`cfdi-parser.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-parser.ts)) acepta CFDI 4.0 y 3.3 y rechaza cualquier otra versión por nombre. Dos detalles que costaron encontrarse:

- `fast-xml-parser` con `parseAttributeValue` convierte `Version="4.0"` en el número `4`; la normalización lo devuelve a `"4.0"` antes de comparar.
- `CfdiRelacionados` es **hermano** de `Comprobante`, no vive dentro de `<cfdi:Complemento>`. Buscarlo entre los complementos no lo encuentra nunca, y sin el `TipoRelacion` un egreso que aplica un anticipo (07) es indistinguible de una devolución (03). Son dos asientos completamente distintos.

De ahí sale un objeto de **hechos** ([`cfdi-facts.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-facts.ts)): dirección (`emitido` / `recibido` / `ajeno`, comparando contra el RFC de la entidad), método de pago, IVA trasladado al 16 y al 8, importe exento —que no es lo mismo que tasa cero y por eso se cuenta aparte—, IEPS, retenciones de ISR e IVA, impuestos locales, complementos, documentos relacionados y si el comprobante es un anticipo (clave `84111506`).

Los [catálogos del SAT](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/sat-catalogs.ts) —régimen fiscal, uso de CFDI, forma de pago, motivos de cancelación— son tablas de códigos y **no una lista blanca de validación**: el SAT los publica y los revisa, así que un código que falte aquí es un código que no hemos copiado, no un código que el SAT rechace. Las tasas de IVA viven como cadenas decimales (`'0.160000'`), no como números de JavaScript: una tasa es un factor de un cálculo de dinero, y `0.16` en punto flotante es exactamente cómo se pierde un centavo en un traslado.

Antes de que el modelo vea una sola letra, el texto de terceros se envuelve. La descripción de un concepto, el nombre del emisor y cualquier campo que venga en el XML pasan por `scanImportedText` —frases de inyección en inglés y en español, Unicode invisible, URLs de exfiltración con `curl`/`wget`, delimitadores de marcador incrustados— y viajan sanitizados entre `<<<UNTRUSTED_CFDI_DATA>>>` y su cierre. Los `<<<` y `>>>` que traiga el propio texto se sustituyen por comillas angulares parecidas, de modo que un campo del CFDI no pueda cerrar el bloque que lo contiene. La factura de un tercero es entrada de un atacante potencial; se trata como tal. Ver [`untrusted.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/untrusted.ts) y [`ingest-service.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/ingest-service.ts), y [[Seguridad-y-credenciales]].

## La taxonomía: una matriz declarativa, no un `if` gigante

[`cfdi-taxonomy.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-taxonomy.ts) es la fuente única del tratamiento contable de un comprobante. Cada caso declara los tipos y direcciones a los que aplica, una condición opcional, las líneas del asiento con **roles abstractos** en vez de cuentas, las decisiones que hay que resolver antes de postear y una prioridad: gana el más específico.

Los roles (`gasto`, `cxp`, `iva_acreditable`, `iva_pendiente_acreditar`, `banco`…) se resuelven a cuentas concretas por entidad, en la tabla `account_roles`. Ésa es la indirección que permite que la misma taxonomía sirva para el catálogo del despacho y para el del cliente importado. La siembra de referencia mapea `iva_acreditable → 1130`, `iva_pendiente_acreditar → 1135`, `iva_trasladado → 2120`, `iva_trasladado_no_cobrado → 2125`; en una entidad con catálogo propio los códigos son otros y el rol sigue siendo el mismo.

Un `posting: null` es una decisión explícita, no una omisión: un traslado (tipo T) no genera asiento porque no hay transacción económica, y un CFDI `ajeno` —donde ni el emisor ni el receptor son la entidad— no se registra porque probablemente se cargó en la entidad equivocada.

Hay una advertencia importante que el propio archivo lleva escrita: los casos `pago_recibido` y `pago_emitido` **no son la ruta de posteo en producción**. Existen como descripción del hecho económico. Un REP se contabiliza por la puerta de pagos, por las razones que se explican más abajo; postear esas dos líneas *además* del pago abonaría el banco dos veces.

## Del veredicto al asiento

El clasificador ([`cfdi-classifier.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-classifier.ts)) une hechos, caso y decisiones y devuelve un veredicto: `ready`, `needs_input`, `no_posting` o `blocked`. No escribe nada; quien lo llama decide.

Antes de proponer nada comprueba que el comprobante cuadre consigo mismo: subtotal − descuento + traslados − retenciones contra el total, con tolerancia de cinco centavos. Si no cuadra, se detiene ahí con el motivo — es señal de que hay un complemento de impuestos sin leer, y un asiento nacido de un CFDI descuadrado tampoco va a cuadrar.

El [plan de posteo](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-posting-plan.ts) es la costura entre dos cosas que ya sabían hacer su trabajo: el clasificador decide la **estructura fiscal** (qué caso es, si el IVA va a acreditable o a pendiente, qué retenciones hay), y el mapeo por renglón decide **a qué cuenta de gasto** va cada concepto. La línea de gasto se «abre» en los renglones del documento sólo si la suma coincide dentro de un centavo y todos los renglones tienen cuenta; si no, se usa la cuenta genérica del rol y queda constancia del aviso. Preferimos una cuenta genérica correcta a un desglose que descuadra.

La razón de que esta costura exista es un error real: el clasificador declarativo estaba completo y probado, y **no lo llamaba nadie**. La ruta viva de ingesta armaba el asiento a mano y mandaba todo el IVA a la 1130, sin mirar el método de pago. Cada factura a crédito adelantaba así un acreditamiento que todavía no existía.

Para ver el rastro de un comprobante ya registrado:

```bash
mnemosine cfdi explain <uuid>
```

## El estatus ante el SAT: apagado significa apagado

`ConsultaCFDIService` es un servicio **público y anónimo** del SAT: no usa la e.firma, no pasa por la bóveda de credenciales y no consume cupo. Tampoco depende de la descarga masiva: el cliente real existe ([`cfdi-status.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/sat/cfdi-status.ts)). El sobre SOAP se arma a mano: una dependencia de cliente SOAP entera para una operación de un solo parámetro es superficie sin renta.

El stub anterior respondía «Vigente» **siempre** en sandbox. Un CFDI cancelado por el emisor se clasificaba como vigente y el asiento se planeaba encima. Hoy, `SAT_STATUS_MODE=off` devuelve un resultado que dice que está apagado, nunca un vigente falso.

```bash
mnemosine cfdi status sync --live
```

## El IVA sobre base de flujo: LIVA art. 1-B y art. 5 fr. III

Aquí está la diferencia entre un sistema contable mexicano y uno traducido.

Al emitir, el `MetodoPago` del CFDI es el hecho que decide:

- **PUE** (pago en una sola exhibición): el impuesto se causa al emitir el comprobante.
- **PPD** (pago en parcialidades o diferido): al emitir **no** se causa. Se estaciona en `2125 IVA Trasladado No Cobrado` y se mueve a `2120` cuando llega el cobro.

Al recibir, PUE o PPD, el IVA se estaciona en `1135 IVA Pendiente de Acreditar` y se mueve a `1130` cuando se paga (MNE-001-492): sólo es acreditable efectivamente pagado (LIVA art. 5 fr. III), y la PUE es una etiqueta del emisor, no prueba del pago (regla 2.7.1.39 de la RMF).

Qué rol recibe el impuesto **no se decide** en el módulo de flujo: se lee de la taxonomía, que ya modela los cuatro casos. [`iva-cash-basis.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/accounting/iva-cash-basis.ts) sólo le hace la pregunta y hace la aritmética.

### Una factura PPD de 10 000 + IVA, en sus dos momentos

Gasto recibido, PPD, subtotal 10 000.00, IVA al 16 % = 1 600.00, total 11 600.00. Caso `ingreso_recibido_ppd`.

**Momento 1 — llega el CFDI.** El dinero no se ha movido.

| Cuenta | Rol | Cargo | Abono |
|---|---|---:|---:|
| 6100 Gastos | `gasto` | 10 000.00 | |
| 1135 IVA Pendiente de Acreditar | `iva_pendiente_acreditar` | 1 600.00 | |
| 2110 Proveedores | `cxp` | | 11 600.00 |

Dos cosas que no son obvias. Primera: se abona a **proveedores**, no a bancos, incluso cuando la factura ya se pagó; el desembolso aparece al conciliar el estado de cuenta, y abonar el banco aquí duplicaría la salida cuando llegue el movimiento bancario. Segunda: esos 1 600.00 **no son acreditables todavía**. Mandarlos a la 1130 infla el acreditamiento del mes y es exactamente el hallazgo que la autoridad escribe.

**Momento 2 — se paga la factura completa y llega el REP.**

| Cuenta | Rol | Cargo | Abono |
|---|---|---:|---:|
| 2110 Proveedores | `cxp` | 11 600.00 | |
| 1111 Bancos | `banco` | | 11 600.00 |
| 1130 IVA Acreditable | `iva_acreditable` | 1 600.00 | |
| 1135 IVA Pendiente de Acreditar | `iva_pendiente_acreditar` | | 1 600.00 |

Las cuatro líneas van en **un solo asiento**, el del pago. La alternativa obvia —un asiento separado de reclasificación— es la equivocada: el movimiento de efectivo y el impuesto que dispara son un mismo hecho, y sólo un asiento por pago sobrevive intacto a una reversión. Cancelar el pago con dos asientos desharía el efectivo y dejaría el impuesto movido.

Los dos pares están en lados opuestos del balance, así que se vacían con asientos opuestos: la 2125 es pasivo y se vacía con **cargo**; la 1135 es activo y se vacía con **abono**. Invertirlo cuadra igual de bien y deja las dos cuentas al revés, que es por qué está escrito con todas sus letras en [`ar-ap-posting.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/accounting/ar-ap-posting.ts).

La misma factura en **PUE** sigue el mismo camino: su IVA espera el pago en la 1135 (MNE-001-492).

### Pagos parciales: objetivos acumulados, no redondeos por pago

Si de esos 11 600.00 se pagan primero 5 800.00, el impuesto liberado no se calcula sobre esa parcialidad aislada sino como la **diferencia entre dos objetivos acumulados**: `objetivo(5 800) = 1 600 × 5 800 / 11 600 = 800.0000`, menos `objetivo(0) = 0`. El segundo pago libera `objetivo(11 600) − objetivo(5 800) = 1 600 − 800 = 800.0000`. Cuando el documento queda totalmente aplicado la razón es exactamente 1, el objetivo es el IVA íntegro y **no queda nada varado** en la 1135. Con redondeo por parcialidad, sí quedaría. El dinero viaja a cuatro decimales por esta ruta, como en toda la base.

### El tope: no se libera lo que nunca se aparcó

`ivaStillParked` lee el mayor —no una bandera— y devuelve cuánto impuesto tiene realmente aparcado ese documento. Es el techo de lo que un pago puede liberar, y existe porque la liberación tiene que componer con la historia: toda factura registrada antes de que existiera el IVA en flujo mandó su impuesto directo a la cuenta efectiva y no aparcó nada. Liberar contra una así abonaría dos veces la cuenta y dejaría la pendiente en negativo, que es la señal de que una declaración mensual está a punto de salir mal.

Un tope de cero significa dos cosas muy distintas —que el documento no aparcó nada, o que la entidad no tiene sembrada la capa semántica y la consulta por rol no encuentra cuenta— y el código las distingue: en el segundo caso lanza `MISSING_ROLE_ACCOUNT` con el comando de siembra, en vez de liberar cero en silencio.

El histórico mal acreditado se corrige con una **reclasificación**, no con una reversión: los importes eran correctos y la cuenta no. Se mueve el saldo de la 1130 a la 1135 con asiento propio, fechado en el periodo del hecho —reclasificar un IVA de marzo no es un movimiento de agosto—, marcado con `source_type='iva_reclass'` para que correrlo dos veces no duplique nada.

```bash
npm run reclass:iva-ppd
```

### Cuando el documento no dice nada

Si ningún hecho declara el método de pago, se aplica el criterio que **no puede subestimar el impuesto**: lo emitido se trata como PUE (el IVA trasladado se reconoce ya; reconocerlo tarde difiere el entero, que es el error caro) y lo recibido como PPD (el IVA acreditable espera; acreditarlo ya lo adelanta sobre una factura que quizá nunca se pague). Ambas elecciones se autocorrigen cuando el efectivo se mueve.

La lectura del método desde texto libre está deliberadamente apretada: `PUE` o `PPD` sólo cuentan como declaración cuando van solos. `"Entrega en Cholula, Pue."` es el estado de Puebla y `"Ref PPD-2026-04"` es un folio; ambos casan con un `\b` ingenuo y el primero es el caro, porque acreditaría el IVA al recibir sin aviso alguno. Si el texto nombra los dos códigos, tampoco hay respuesta: dos respuestas no son una respuesta.

## El REP: la ligadura primero, el impuesto es su consecuencia

Un CFDI tipo P documenta que un dinero se movió y contra qué facturas se aplicó. La tentación es que su ingesta postee el asiento directamente. Eso produce dos daños.

El primero se ve: si el pago también se capturó por la puerta de pagos, el banco queda abonado dos veces. El segundo no se ve, y es peor: si además se liberan las líneas de IVA, el impuesto se traspasa dos veces, pero el tope de `ivaStillParked` recorta el exceso **sin avisar**, así que la póliza cuadra y la declaración mensual sale mal. Un número equivocado que cuadra no lo encuentra nadie.

Por eso [`rep-linkage.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/rep-linkage.ts) nunca escribe un asiento. Resuelve a qué pago corresponde el comprobante y, si ese pago no existe, lo crea **por la puerta de pagos** — que ya libera el IVA, porque la reclasificación no lee el pago sino las filas de aplicación. El traspaso sale gratis, en la misma póliza y sin una sola línea de impuesto escrita ahí.

El camino, en orden:

1. **Idempotencia primero.** La llave es `(entidad, uuid, índice del nodo de pago)`: un REP puede documentar varios movimientos de banco y cada uno es una fila de pago. La impone además un índice único parcial en la migración 036; la consulta previa evita el error, no lo sustituye.
2. **Moneda.** Si el pago viene en moneda distinta de la funcional, por omisión el comprobante queda para revisión. Con la política `rep_moneda_extranjera` en `payment_day_rate`, se registra por el motor de pagos: cada documento se extingue al tipo con el que nació, el efectivo y el IVA causado o acreditable se convierten al tipo del día del pago de la fuente `fuente_tipo_cambio` (art. 20 CFF), y la diferencia realizada va a utilidad o pérdida cambiaria (NIF B-15). El `TipoCambioP` del comprobante no se lee, y el aviso lo dice.
3. **Documentos relacionados.** Los UUID se resuelven a documentos del sistema. Las facturas emitidas llevan su UUID en la propia tabla; los gastos no, y el puente es el pre-registro que los creó. Una factura anulada, o recibida con su CFDI cancelado en el SAT, no se paga: el nodo espera y la nombra, y si dos vivas llevan el mismo UUID nombra las dos. Si falta alguno, por omisión el impuesto se queda aparcado —que es donde la ley lo quiere hasta que haya documento que lo ampare—.
4. **Cotejo del IVA declarado.** `ImpuestosDR` es la cifra del SAT para esa parcialidad; el prorrateo sobre el documento es la nuestra. Si divergen más que la tolerancia, se detiene con **las dos cifras nombradas** en vez de elegir una en silencio: puede ser otra parcialidad, un documento corregido o un error del emisor.
5. **Búsqueda del pago existente.** La fecha es la `FechaPago` del nodo; si no trae una legible, el nodo espera, y nunca se usa la del CFDI (RMF 2.7.1.32). Mismo tercero, importe dentro de tolerancia, fecha dentro de ventana, sin comprobante ya ligado — **y aplicado a alguno de los documentos que el REP relaciona**. Los tres primeros criterios no bastan: dos pagos iguales al mismo proveedor en la misma semana (una renta quincenal, una iguala) se cruzarían, y el gasto equivocado quedaría «con comprobante» mientras el del REP se queda sin pago y con su IVA aparcado. La aplicación es lo que dice de qué hecho económico es el dinero.
   Un pago aplicado a esos documentos por el importe del REP también casa, aunque el pago sea mayor. Y si ninguno está aplicado pero hay uno del mismo tercero que conserva a cuenta ese importe, el nodo espera y lo nombra: crear otro movería el banco dos veces (CFF art. 29-A fr. VII b). No se liga solo.
6. **Casar es anotar, no volver a postear.** El asiento del pago ya existe y ya liberó su IVA.
7. **Crear, sólo si el dinero se movió.** Sin pago capturado y con `rep_pago_no_registrado` en `crear_pago`, el pago se crea sólo con forma `02`, `03`, `04` o `28` (contra el banco) o `01` (contra la única cuenta `petty-cash` activa). Cualquier otra forma, la `17` de una compensación entre ellas, deja el nodo en revisión con su motivo y sin póliza: el IVA sigue al pago efectivo (LIVA arts. 1-B y 5 fr. III). Con una sola cuenta bancaria activa, el pago la nombra si contabiliza en la cuenta del rol `banco` y en la moneda del documento; si no, nace sin nombrarla y con un aviso. Con más de una, el pago toma la cuenta propia que el comprobante nombra (`CtaOrdenante` recibido, `CtaBeneficiario` emitido) o espera; con una sola, un REP recibido cuyo `CtaOrdenante` no es esa cuenta también espera (LISR art. 27 fr. III), salvo que diga el número de una tarjeta o de un celular, que no dice ninguna cuenta. El motivo nombra `payment create --bank` o `receipt record --bank`. Un cobro por cheque o transferencia que crea un REP emitido guarda además el banco y la cuenta de su pagador: del banco nacional, por la CLABE de `CtaOrdenante`; del extranjero (`RfcEmisorCtaOrd` = `XEXX010101000`), por el nombre de `NomBancoOrdExt`. Si el REP nombra al banco sólo por su RFC no se guarda nada, porque no hay tabla pública que lleve ese RFC a `c_Banco`, y la póliza nombra `receipt trace record`.

Hay un detalle que se descubrió reproduciendo el fallo: el importe con el que se **busca** tiene que ser el mismo con el que se **crearía**. La primera versión buscaba por el `Monto` del nodo y creaba por la suma resuelta; cuando divergían, el pago capturado a mano no se encontraba y se creaba el duplicado que el módulo existe para impedir.

Y otro que sólo se vio porque faltaba una prueba: la resolución del lado emitido consultaba `balance_due`, columna que no existe —la tabla se creó con `amount_due`—, así que **todo** REP emitido moría con un error de Postgres. La suite sólo cubría el lado de proveedores. Una rama sin prueba no está casi lista: está sin ejecutar.

### Los aparcados y los faltantes

Durante mucho tiempo el propio código lo decía: «nada lo reintenta solo». Ya no.

```bash
mnemosine rep reconcile
```

Reintenta los REP que quedaron en `needs_review` porque la ligadura pidió decisión humana. Es idempotente de punta a punta: los nodos ya resueltos los salta el índice único, y un REP que vuelve a pedir decisión se queda aparcado con su motivo fresco.

El checklist de faltantes va por dirección, porque son dos obligaciones distintas:

```bash
mnemosine rep missing list --direction received
```

- **`received`**: facturas PPD ya pagadas cuyo comprobante del proveedor no ha llegado. El pago ya pasó su IVA a la 1130; el REP es lo que respalda ese acreditamiento.
- **`issued`**: cobros nuestros sin REP emitido. Es obligación fiscal propia, con plazo.

La regla es una sola, en `rep-expected.ts`, y la comparten la casilla del cierre, `closing explain rep-missing` y esta lista: pagos `completed`, con una aplicación viva a un documento que el mayor trata como PPD (el mismo `decideMetodoPago`: el método que dice la propia factura, luego el espejo, luego el token PUE/PPD de `terms` o `memo`, luego el valor conservador), y del lado emitido sólo facturas con `cfdi_status = stamped`. Un cobro de factura timbrada sin método conocido lo trató el mayor como PUE, así que la casilla no lo cuenta; aun así el cierre lo avisa y esta lista lo muestra **marcado `desconocido`**: listar la duda dicha es mejor que esconder un REP exigible.

### El espejo es por entidad

`xml_documents.cfdi_uuid` nació con unicidad **global** —ni siquiera por inquilino—, y eso rompía el caso más normal de un despacho: cuando las dos partes de la operación son clientes suyos, el mismo XML debe entrar dos veces, el emisor como `emitido` y el receptor como `recibido`. La migración 046 cambió la llave a `(entity_id, cfdi_uuid)`, y de paso llevó a la base la unicidad de `xml_hash`, que hasta entonces sólo vivía en código y por tanto era una carrera. Ver [[Base-de-datos-y-migraciones]] y [[Aislamiento-multi-inquilino]].

## Deducibilidad LISR: el clasificador pregunta, el panel responde

Hay escenarios donde el **mismo XML** admite varios registros válidos según información que no está en el documento. El sistema no elige solo: pregunta con opciones concretas, y cada respuesta se guarda como precedente. Están declarados en [`cfdi-decisions.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/cfdi-decisions.ts), cada uno con su fundamento:

| Decisión | Fundamento | Severidad |
|---|---|---|
| `efectivo_no_deducible` — pago en efectivo por encima del límite | LISR 27 fr. III; LIVA 5 fr. I | bloqueante |
| `combustible_efectivo` — combustible en efectivo, sin importar el monto (clase 1510, y gas LP y gas natural 15111510, 15111511 y 15111512); si no es combustible para vehículos, aplica el límite general | LISR 27 fr. III, segundo párrafo; LIVA 5 fr. I | bloqueante |
| `consumo_restaurante` — sólo el 8.5 % es deducible (clave de restaurante de la clase 9010) | LISR 28 fr. XX | consultiva |
| `food_service_kind` — banquete, cáterin o cafetería (901016xx, 901017xx), o una comida que sólo nombra la descripción: no se parte sin respuesta | LISR 28 fr. XX y XXI | bloqueante |
| `scrap_use` — si una compra de chatarra u otro desperdicio (111916, 111917 y 111416) es insumo de la industria o se compró para venderla: entonces se retiene todo su IVA. Sólo se pregunta cuando el CFDI no declara esa retención | LIVA 1o.-A fr. II b); RMF 4.1.2 | bloqueante |
| `gasto_vs_activo` — capitalizar o mandar a resultados | LISR 31-38 (el umbral es política de la empresa, no regla del SAT) | bloqueante |
| `anticipo_o_gasto` — anticipo o gasto ya devengado | Guía de llenado del Anexo 20, apéndice 6 | bloqueante |
| `ieps_acreditable` — acreditable o parte del costo | LIEPS art. 4 | consultiva |
| `por_cuenta_terceros` — de quién es el gasto | RMF 2.7.1.13 | bloqueante |
| `cfdi_cancelado` — el SAT lo reporta cancelado | CFF 29-A | bloqueante |
| `periodo_cerrado` — el CFDI cae en periodo cerrado | NIF B-1 / política de cierre | bloqueante |
| `gasto_vs_anticipado` — gasto que cubre varios periodos | NIF A-2 | consultiva |
| `proveedor_nuevo` — dar de alta al emisor | control interno | bloqueante |

Una decisión `blocking` impide postear; una `advisory` deja postear con su valor por omisión pero conviene confirmarla.

Un bar (clave 90101502) no es una decisión: «En ningún caso los consumos en bares serán deducibles» (LISR 28 fr. XX), así que el CFDI entero, con su IVA, va al gasto no deducible (revisión de decisiones #1507).

Los umbrales no están cableados: los resuelve el **panel de políticas** ([`pending-catalog.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/policy/pending-catalog.ts)) y se inyectan en el clasificador. Que esa inyección existiera y nadie la usara era un fallo real: el despacho contestaba `umbral_capitalizacion_mxn` y no cambiaba nada. Hoy `lleva_inventarios` gobierna incluso qué **opciones** se ofrecen: sólo con el valor literal `perpetuos` aparece la opción de inventario, para que un despacho a costo directo no acabe con compras capitalizadas por un clic distraído.

```bash
mnemosine pending
```

Una bifurcación de criterio contable no se pregunta al usuario en el momento ni se elige en el código: se añade al panel. Ver [[El-tablero-y-los-criterios]] y [[El-agente-y-sus-limites]].

## El agrupador SAT y la contabilidad electrónica

El Anexo 24 exige que cada cuenta del catálogo declare su **código agrupador**. Es la tarea de alta más pesada de un despacho mexicano, y las columnas para guardarla existían en `accounts` desde la primera migración, tipadas y **siempre nulas**: ninguna ruta las escribía. Hoy sí:

```bash
mnemosine account map set 1130 --scheme sat-agrupador --value 118
```

```bash
mnemosine account map check --scheme sat-agrupador
```

`map check` es la compuerta de cobertura previa al XML de catálogo: lista las cuentas activas que aún no tienen valor en el esquema. El código se valida contra el `c_CodAgrup` del ejercicio (`--year`) cuando ese catálogo está sembrado; si no lo está, se guarda y el comando avisa que quedó sin validar. Los esquemas sin columna (`fs-line`, `cash-flow`, `consolidation`) se rechazan igual: fingir que se guardó un mapeo es peor que decir que aún no se puede.

La otra pieza es el **auxiliar**, con la forma que pide el XML XC: por cuenta y periodo, el saldo inicial, cada movimiento y el final.

```bash
mnemosine ledger auxiliary show --account 1130 --period March
```

El saldo inicial es la suma de todo lo posteado antes del periodo, la misma cifra que da la balanza, aunque el mes anterior siga abierto. Mientras ese mes no esté en cierre duro, el comando avisa que el inicial todavía puede cambiar, porque una póliza posteada ahí lo mueve. Si el cierre arrastró otra cifra, se muestra la del mayor y el comando dice la diferencia.

**Lo que hoy se puede generar sin PAC**: la balanza de comprobación, el mayor, el auxiliar con la forma del XC, el estado de cobertura del agrupador, y los XML del Anexo 24: el catálogo, la balanza, las pólizas y los auxiliares, con la familia `e-accounting`. **Lo que no**: el envío al buzón tributario, que lo haces tú.

## Nómina, DIOT y lo que falta nombrar

- **Nómina.** Existe el generador de CFDI tipo N con complemento Nómina 1.2, que arma el XML y lo manda al enrutador de PAC — sujeto al mismo cerrojo antisimulación que todo lo demás. La taxonomía registra el asiento base (sueldos, ISR retenido, neto por pagar); el desglose fino —IMSS del trabajador, préstamos, subsidio, incapacidades— lo maneja el módulo de nómina.
- **DIOT.** `diot generate` la arma, `diot check` la revisa y `diot export --layout sat` saca el archivo de carga masiva (ejercicios 2025 en adelante). Presentarla en el portal es tuyo. La lista de bloqueadores: `mnemosine vendor list --no-tax-id` enumera los proveedores sin RFC en el expediente, que son los que impiden armar la declaración.
- **CFDI de retenciones (tipo R).** El esquema es `retenciones:Retenciones`, no `cfdi:Comprobante`: el analizador actual lo rechazaría. Necesita su propio analizador. La taxonomía ya declara su tratamiento contable, a la espera.
- **Los números de la ley.** El límite de 2 000 pesos en efectivo (LISR 27-III), el 8.5 % de restaurantes (LISR 28-XX), las tasas del IVA, la UMA y el salario mínimo viven en una tabla con vigencia: `mnemosine legal-parameter list` los muestra. Por qué eso no es una política del despacho, en [[Jurisdicciones]].
- **Activo fijo.** Cuando una decisión capitaliza un desembolso, el importe llega a la cuenta de activo pero el activo **no se da de alta solo**: regístralo con `asset create`, y su depreciación entra en la corrida del mes. El aviso viaja con el documento para que la falta se vea en la revisión y no al cierre del ejercicio.

## Los números no se copian: se preguntan

Dos marcadores, cero copias.

```bash
npm run plan:status
```

Decide qué paquetes están en verde evaluando criterios ejecutables, no una tabla escrita a mano.

```bash
npm run catalogo:estado
```

Decide cuántas filas del catálogo de comandos son hoy invocables. La tabla anterior estaba escrita a mano, duró cuarenta y dos commits y decía «~30 comandos» cuando el binario ya respondía más de cien.

---

Relacionado: [[Jurisdicciones]] · [[Motores-contables]] · [[Arquitectura]] · [[Base-de-datos-y-migraciones]] · [[Catalogo-de-comandos]] · [[El-tablero-y-los-criterios]] · [[Seguridad-y-credenciales]] · [[Glosario]] · [[Hoja-de-ruta]]
