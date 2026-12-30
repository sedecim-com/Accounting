# Cobrar y pagar

Esta página cubre los dos ciclos que llenan el día de un despacho: lo que se le factura y se le cobra a un cliente, y lo que se le captura, aprueba y paga a un proveedor. En medio de los dos está el REP, que en México no es papeleo: es la pieza que decide en qué mes se acredita el IVA.

Cada paso trae el comando exacto, verificado contra su propia ayuda. Los pasos que **hoy no se pueden dar desde aquí** van marcados con ❌ y traen el sustituto.

El binario no se instala como comando global. Todo lo que aquí aparece como `mnemosine <algo>` se teclea así:

```bash
npm run mnemosine -- <comando>
```

El `--` es obligatorio: sin él, npm se queda las banderas. Ver [[Puesta-en-marcha]].

---

## Tres cosas antes de la primera factura

**1. Fija la entidad.** Casi todo lo que sigue opera sobre la entidad activa. Si el despacho lleva varios clientes, los comandos que escriben se niegan a adivinar.

```bash
mnemosine entity use ACO850101AB1
```

```bash
mnemosine entity show
```

`entity show` dice además **por qué** está seleccionada esa entidad: si la nombraste en la línea de comandos, si viene de `MNEMOSINE_ENTITY`, si la fijaste con `entity use`, o si es la única activa. Es la comprobación de treinta segundos que evita capturar el mes de un cliente en los libros de otro.

**2. Que exista un periodo abierto.** Ningún asiento se contabiliza sin él, y el error que da cuando falta no te dice qué hacer: «No hay un periodo fiscal abierto para la fecha de la póliza» ([`posting.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/accounting/posting.ts), función `createJournalEntry`). El remedio:

```bash
mnemosine year create 2026
```

```bash
mnemosine period list
```

`year create` crea el ejercicio, sus doce periodos y el 13, el de ajustes. El mes en curso y los ya vencidos nacen `open`; los futuros nacen `future` y se abren a propósito con `mnemosine period open 2026-09`.

Un detalle que ahorra un rato de desconcierto: los periodos se **acuñan con nombre en inglés** —`August 2026`, no `agosto 2026`— porque el nombre se guarda, no se traduce al mostrarlo ([`fiscal-calendar-service.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/accounting/fiscal-calendar-service.ts), línea 505). `period show 2026-08` y `close --period 2026-08` aceptan la forma `YYYY-MM` (ver [[Manual-El-cierre-de-mes]]).

**3. Que los roles semánticos apunten a alguna cuenta.** El posteo automático no conoce códigos de cuenta: conoce *roles* (`cxc`, `cxp`, `banco`, `ingreso`, `gasto`, `iva_acreditable`, `iva_pendiente_acreditar`, `iva_trasladado`, `iva_trasladado_no_cobrado`). Esa indirección es la que permite que el mismo motor sirva para el catálogo del despacho y para el catálogo propio de un cliente importado.

```bash
mnemosine account role list
```

```bash
mnemosine account role seed
```

`seed` crea las cuentas base que falten y mapea los roles sin mapear; nunca pisa una decisión manual. Si un rol se queda sin cuenta, el primer posteo que lo necesite falla con `MISSING_ROLE_ACCOUNT` y el nombre del rol que falta. Para repuntar uno a mano:

```bash
mnemosine account role set banco 1111
```

---

## Aviso de sintaxis: `--line` y el IVA

Los tres comandos que reciben renglones usan **una sola forma**: `clave=valor` separados por punto y coma `;` (#327). `cargo`/`abono` valen lo mismo que `debit`/`credit`, y `tax_rate` lo mismo que `tax-rate`. Lo que cambia es la clave del IVA, y por eso tiene nombre propio en cada comando:

| Comando | Clave del IVA | Es |
|---|---|---|
| `invoice create` | `tax-rate=16`, o `vat=16`, `vat=8`, `vat=0`, `vat=exento`, `vat=no_objeto` | una **tasa** en por ciento (16 %), o el régimen del renglón |
| `bill create` | `tax-amount=160` | un **monto** en pesos ($160.00) |
| `entry create` | no existe | el IVA es un renglón más |

Lo que ya se escribía sigue valiendo hasta la versión 2.0.0, con un aviso: la coma de `bill` y el `tax=` a secas (tasa en `invoice`, monto en `bill`). `invoice` rechaza las claves que no conoce, nombrando la lista.

Escribir `tax=16` en una factura de proveedor de $1,000 registra **16 pesos** de IVA acreditable en vez de 160. La factura cuadra a 1,016, el pago de 1,160 no casa, y el faltante aparece hasta la declaración. Cuando dudes, corre el comando con `--dry-run` y lee el total antes de aprobar.

---

## El ciclo del cliente

### 1. Dar de alta al cliente

```bash
mnemosine customer create \
  --name "Comercializadora del Norte SA de CV" \
  --tax-id CNO120315QX8 --tax-id-type rfc \
  --terms "Net 30" --currency MXN
```

El cliente se da de alta con `--name`; el proveedor, más abajo, con un argumento posicional. Es una asimetría real del binario, no una errata de esta página.

`--tax-id-type` se infiere del país de la entidad, así que en una entidad mexicana puedes omitirlo. El RFC sí se valida con un patrón que acepta `Ñ` y `&`, los dos caracteres legales que rompen las validaciones ingenuas.

Para dar de alta muchos de una vez, `customer import --file clientes.csv` los toma de un CSV, todos o ninguno; corre antes `--dry-run`, que nombra el renglón y la columna de lo que no se puede cargar.

Para ver la cartera:

```bash
mnemosine customer list --overdue
```

```bash
mnemosine customer show "Comercializadora del Norte"
```

### 2. Capturar la factura

```bash
mnemosine invoice create \
  --customer "Comercializadora del Norte" \
  --date 2026-08-31 --terms "Net 30" --payment-method PPD \
  --line "account=4100;qty=1;price=10000;tax-rate=16;description=Servicios de agosto"
```

En una entidad mexicana la factura dice su método de pago, porque de él depende el mes en que se causa su IVA:

| Si el cliente… | Escribe |
|---|---|
| la paga completa a más tardar el último día del mes en que la emites | `--payment-method PUE` |
| la paga después, o en parcialidades | `--payment-method PPD` |

Sin él, la factura no se crea. Los días de crédito no lo dicen por ti: una venta a 20 días puede ser cualquiera de las dos. Si escribes PUE y la factura vence después de que acaba su mes, se crea con un aviso que cita la regla 2.7.1.39 de la RMF 2026: una PUE que no se cobra a tiempo se cancela y se emite otra como PPD. Mientras sea borrador, lo cambias con `invoice edit <factura> --payment-method PPD`.

También cada renglón dice su IVA, porque un cero no distingue una venta al 0 % de una exenta ni de una no objeto, y la ley las trata distinto:

| Si la venta… | Escribe en el renglón |
|---|---|
| lleva el 16 % | `tax-rate=16` o `vat=16` |
| lleva el 8 % de la región fronteriza | `tax-rate=8` o `vat=8`; la entidad tiene que haber declarado su región con `entity edit --border-region` |
| va al 0 % (exportación, alimentos, medicinas) | `vat=0` |
| está exenta (venta o renta de casa habitación) | `vat=exento` |
| no es objeto del impuesto | `vat=no_objeto` |

Un renglón que no dice nada, o una tasa que no está vigente en la fecha de la factura, se niega: el mensaje dice cuáles puedes usar ese día.

Una factura capturada antes de que el sistema lo pidiera puede tener renglones sin IVA que no dicen cuál de las tres cosas son. El papel de IVA los cuenta al 0 %. En un mes que acredita el IVA de los gastos en una proporción, el papel se detiene y nombra esas facturas; en los demás meses sólo avisa. Dilo así, con la factura ya emitida:

```bash
mnemosine invoice line set INV-2026-00043 --line 1 --vat exento --reason "Renta de casa habitación"
```

Vale `0`, `exento` o `no_objeto`. No cambia los importes ni la póliza, y queda en la bitácora con tu motivo. Si ya presentaste ese mes, la declaración se queda como está: `obligation list` te dice la diferencia con los libros, y tú decides si procede una complementaria.

Punto y coma entre las claves. `tax-rate=16` es la tasa. Si omites `--due-date`, se deriva de los términos del cliente; si los términos no son de una forma que el sistema sepa leer, exige la fecha explícita en vez de inventarla.

Lo que sale es un **borrador local**: no toca el mayor y no es un CFDI. El folio se toma del contador de la entidad; los contadores vigentes se ven con:

```bash
mnemosine invoice series list
```

Si apuntas un renglón a una cuenta que no es de ingreso, el comando lo captura igual pero te avisa por pantalla con el tipo real de la cuenta. Es un aviso, no un bloqueo.

### 3. Revisarla antes de contabilizar

```bash
mnemosine invoice show F-2026-0088
```

### 4. Contabilizarla

```bash
mnemosine invoice issue F-2026-0088
```

Esto sí toca el mayor: cargo a cuentas por cobrar, abono a ingresos por renglón, y abono al rol de IVA que corresponda. La factura pasa a estado `sent`, que es el estado desde el que se puede cobrar.

**Aquí es donde el IVA mexicano decide.** El rol de IVA no es siempre el mismo:

- **PUE** (pago en una sola exhibición): el IVA se causa al emitir → rol `iva_trasladado`, la 2120 del catálogo sembrado.
- **PPD** (pago en parcialidades o diferido): al emitir **no** se causa → rol `iva_trasladado_no_cobrado`, la 2125, y se mueve a la 2120 cuando entra el dinero.

¿De dónde sale el PUE/PPD de una factura? De la primera de estas fuentes que exista ([`iva-cash-basis.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/accounting/iva-cash-basis.ts), función `decideMetodoPago`):

1. **El método que la propia factura dice**, el de `--payment-method`. Lo tienen todas las que captures desde ahora, e `invoice show` lo enseña.
2. El `MetodoPago` del CFDI timbrado detrás, cuando lo hay.
3. El literal `PUE` o `PPD` escrito dentro de `--terms` o `--memo`.
4. Si nada dijo: el valor conservador, que del lado emitido es **PUE**.

Las tres últimas sólo cuentan en una factura capturada antes de que el sistema pidiera el método. Ahí el token tiene que ir suelto: `PPD-2026-04` no cuenta como PPD, y `Entrega en Cholula, Pue.` no cuenta como PUE. Si el texto nombra los dos, no cuenta ninguno y gana el valor conservador. Cuando el valor se supuso, el asiento lo dice en su propia descripción: `· MetodoPago missing: PUE assumed`. Búscalo en `entry show` cuando algo no cuadre.

### 5. ❌ Timbrar el CFDI

**No se puede desde aquí.** La familia lo declara en su propia ayuda: *«Facturas de clientes: capturarlas en borrador, revisarlas, emitirlas al mayor y anularlas (aquí nunca se timbran)»*, y `invoice issue` remata: *«No la timbra ni la entrega»*.

Cuidado con el alias en español: el comando completo es `mnemosine factura emitir`, y en México «emitir una factura» es exactamente el acto de timbrarla ante el PAC. Este comando **no timbra**. Contabiliza.

**Sustituto:** timbra en el portal de tu PAC con los mismos datos —mismo folio, misma fecha, mismo importe— y guarda el UUID. Si el folio o el importe difieren de lo que quedó en el mayor, la conciliación del mes siguiente no va a cerrar.

### 6. Registrar el cobro

```bash
mnemosine receipt record F-2026-0088 \
  --amount 11600 --date 2026-09-15 --method spei \
  --reference "SPEI 4471129"
```

Esto registra que el dinero **ya entró**: mnemosine no cobra, no habla con ningún banco. `--method` es obligatorio y dice cómo se movió el dinero: `cash`, `check`, `ach`, `wire`, `spei`, `credit_card`, `debit_card`, `stripe`, `paypal` u `other`. No tiene valor por omisión, porque un cheque mueve su IVA hasta que el banco lo cobra (LIVA art. 1o.-B). Si lo omites en una terminal te lo pregunta sin marcar ninguna respuesta; con `--json` o sin terminal se niega y los lista.

El cobro hace dos cosas a la vez, en la misma póliza:

1. Carga bancos y abona cuentas por cobrar, y baja el saldo de la factura.
2. **Traspasa el IVA** de la 2125 a la 2120, en proporción a lo cobrado.

El prorrateo se calcula como la diferencia entre dos acumulados, no importe por importe, para que los abonos parciales no se desvíen por redondeo y el último libere exactamente el remanente: cuando el documento queda saldado, la razón es exactamente 1 y no queda un centavo varado en la 2125.

Una factura se puede cobrar mientras esté en `sent`, `viewed`, `partially_paid` u `overdue`. Un borrador no: primero hay que contabilizarlo.

Sobre `--bank`: pide el nombre o el id de una cuenta bancaria dada de alta con `bank account create`; `bank account list -q` imprime los ids. Sin ella se usa la única cuenta bancaria activa, y el pago la guarda; en efectivo, la única caja (`petty-cash`), y un pago con nuestra tarjeta, la única cuenta de tarjeta. Con varias se niega y las nombra, y tampoco supone una cuenta en otra moneda que los pesos del pago. Una entidad sin ninguna cuenta activa que corresponda al banco sigue en la cuenta contable del rol `banco`, con un aviso. Una cuenta sin cuenta contable de la entidad se niega y el mensaje da el comando que la liga (`bank account set --gl-account`). Ver [[Manual-Bancos-y-conciliacion]].

### 7. ❌ Emitir el REP

**No se puede desde aquí.** El complemento de pago de una factura PPD cobrada es una **obligación fiscal propia, con plazo**. La familia `rep` lo dice: emitir y corregir REP dependen del PAC y siguen fuera.

**Sustituto:** emítelo en el portal del PAC. Y lleva la cuenta de los que faltan:

```bash
mnemosine rep missing list --direction issued
```

Ojo con el idioma de esta bandera: aquí los valores son ingleses (`issued`, `received`), mientras que en `cfdi list --direction` son españoles (`emitido`, `recibido`, `ajeno`). Son dos banderas distintas con el mismo nombre.

---

## La nota de crédito

La nota de crédito **a tu cliente** tiene su familia, `credit-note`. La que **te llega de un proveedor** por CFDI entra por la bandeja y baja el gasto que nombra. Conviene decir con precisión hasta dónde llega cada mitad.

**En la ingesta.** Un CFDI tipo `E` se guarda en el espejo como `cfdi_egreso` y se pre-registra como `credit_note`. Cuando una persona lo contabiliza con `bill inbox run`, `processToAccounting` ([`pre-registration-service.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/pre-registration-service.ts)) se lo pasa a `postReceivedCreditNote` ([`received-credit-note-posting.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/received-credit-note-posting.ts)), que baja el saldo del gasto que la nota nombra y saca su IVA de donde esté el de ese gasto, en una póliza propia. Si la nota nombra varios gastos tuyos, se reparte como diga la clave del panel `received_credit_note_spread` (MNE-001-898): por omisión (`hold`) espera en la bandeja nombrando sus gastos, porque el CFDI no dice cuánto le toca a cada uno; con `pro_rata_by_total` cada gasto toma una parte en proporción a su total, y con `oldest_first` el más antiguo toma todo lo que debe primero. Cada parte va en su propia póliza y su IVA sale de donde esté el de su gasto: una nota de 232.00 sobre dos gastos PPD de 1,160.00 sin pagar, a prorrata, baja cada uno 116.00 y saca 16.00 de 1135 por cada uno. Si la nota no encaja con sus gastos (viene en otra moneda, es de otro proveedor, no nombra ninguno, nombra varios y alguno ya está pagado, o devuelve más de lo que el gasto debe y se le pagó), nada se contabiliza y la nota espera en la bandeja con su motivo.

**Sobre un gasto ya pagado** no hay saldo que bajar: lo que la nota devuelve queda **a tu favor** con ese proveedor (MNE-001-898). Una nota de 100.00 + 16.00 sobre un gasto de 1,160.00 pagado entero carga 1150 por 116.00 y abona 1130 por 16.00 y el gasto por 100.00, y el comando te dice el número del saldo, `VCR-2026-00001`. Mientras no lo uses, `report aged-payable show` lo lista junto a lo que debes, sin restarlo. Para pagar con él otro gasto del mismo proveedor:

```bash
mnemosine payment apply VCR-2026-00001 --bill BILL-2026-00011 --amount 116.00
```

Ese día se acredita también el IVA de la parte del otro gasto que quedó pagada (LIVA art. 1o.-B). Si te equivocaste de gasto, `payment unapply` lo regresa; si la nota se canceló, `vendor-credit unapply <uuid-de-la-nota> --bill <gasto>` la deshace junto con su saldo. Y si el proveedor te **devuelve el dinero** en lugar de descontártelo de otro gasto, registra el depósito que ya entró (MNE-001-1251):

```bash
mnemosine vendor-credit refund record VCR-2026-00001 --amount 50.00 --date 2026-10-05
```

Carga el banco y abona 1150 por 50.00, y al saldo le quedan 66.00. No toca el IVA: en devoluciones de bienes y descuentos el acreditable baja en el mes de la devolución o del descuento (LIVA art. 7o., tercer párrafo), y la nota ya lo bajó. Si lo que te regresan es un anticipo o un depósito, ese párrafo nombra el mes en que lo recibes, y aquí el mes lo decidió la nota cuando se contabilizó: revísalo si no es el mismo.

El importe tiene que haber estado libre ese día y todos los siguientes; si no, el comando dice desde qué día lo está. `payment show VCR-2026-00001` lista las devoluciones del saldo. Si registraste una por error, deshazla con `entry reverse <póliza> --date <día de la devolución>`: el saldo queda libre desde el día del espejo, que no puede ser anterior al de la devolución. Tres límites: mientras la devolución siga vigente, la nota no se puede deshacer; el espejo no se reversa, la devolución se registra de nuevo con el comando que da el rechazo, que ya trae su importe y su cuenta; y el espejo no lleva rastro de pago, así que `e-accounting voucher generate` detiene las pólizas de su mes mientras la política `anexo24_voucher_money_without_trace` esté en `block`, igual que con el espejo de `payment reverse`.

Si el pago del gasto fue con un cheque que el banco no ha cobrado, la nota espera: registra primero el cobro con `bank check reconcile`.

**La nota que tú emitiste fuera del sistema** llega igual, como tipo `E`, y la registras con `cfdi post <uuid>` (MNE-001-897): si su relación es 01 o 03 y nombra una sola factura tuya, del mismo cliente, ya contabilizada y en la moneda de tus libros, el comando crea la nota de crédito del cliente con el UUID del CFDI y la emite, como harían `credit-note create --invoice` y `credit-note issue`. El IVA sale de donde esté el de la factura: de 2125 si es PPD y no se ha cobrado, de 2120 si ya se causó. Una nota de 100.00 + 16.00 sobre una factura PPD de 1,000.00 + 160.00 sin cobrar queda en 4400 100.00 y 2125 16.00 al cargo, y 1120 116.00 al abono. La nota queda emitida y sin aplicar: la aplicas con `credit-note apply`. Cualquier otro caso (otra moneda, relación 07, ninguna factura o varias, otro cliente, más que la factura, un IVA fuera de proporción) se niega diciendo por qué y no escribe nada.

Para encontrarlos:

```bash
mnemosine cfdi list --type cfdi_egreso --since 2026-08-01 --until 2026-08-31
```

**`cfdi list --period` no filtra nada, así que aquí va con fechas.** El comando declara la bandera —se la da el juego de banderas de tiempo— pero su acción nunca la lee (la llamada a `listCfdis` recibe `since` y `until`, jamás `period`). Un CFDI de agosto sale igual con `--period 2026-01` y con `--period no-existe-este-periodo`, y sale con 0: no avisa de que no filtró. `--since`/`--until` sí funcionan.

**En la captura.** Hay dos caminos, y cuál te toca depende de si la factura original ya se timbró o ya se cobró.

### Camino A — la factura no se timbró ni tiene dinero aplicado

```bash
mnemosine invoice void F-2026-0088 --reason "Cancelada a solicitud del cliente"
```

`invoice void` anula el documento local y **reversa su asiento**. Se niega en dos casos, y el mensaje es explícito:

- Si lleva un CFDI que no consta como cancelado: *«Cancela el CFDI ante el SAT, con la aceptación del receptor y su motivo […], registra la cancelación con `cfdi status sync` y después anula la factura»*.
- Si tiene cobros aplicados: *«Desaplica el cobro antes de anular la factura.»*

### Camino B — la factura ya se timbró, o ya tiene cobros

❌ **La cancelación ante el SAT no existe aquí.** Cancela en el portal del PAC o del SAT, guarda el acuse, registra la cancelación y después anula la factura, que reversa su asiento (NIF B-1). Si tiene cobros, desaplícalos primero con `receipt unapply`. `entry reverse` no acepta el asiento de una factura:

```bash
mnemosine cfdi status sync --live
mnemosine invoice void F-2026-0088 --reason "CFDI cancelado ante el SAT, acuse 8f3a..."
```

Si lo que hay es una nota de crédito parcial —una devolución, un descuento posterior— no hay nada que reversar entero, y la ruta es `credit-note`. Nace como borrador, se emite y después se aplica:

```bash
mnemosine credit-note create --type devolucion --invoice F-2026-0088 \
  --amount 2000.00 --tax 320.00 --memo "Devolución de servicios, NC-0012"
mnemosine credit-note issue CN-2026-00007 --dry-run
mnemosine credit-note issue CN-2026-00007
mnemosine credit-note apply CN-2026-00007 --invoice "F-2026-0088:2320.00"
```

Los tipos son `devolucion`, `descuento`, `correccion` y `anticipo`. `issue` contabiliza —cargo a devoluciones y al IVA, abono a clientes— y **no timbra**: el CFDI de egreso se timbra en el PAC, como la factura. Lígala con `--invoice` siempre que la factura esté en el sistema: la liga es la que decide el IVA. Si la factura era PPD y no se ha cobrado, la nota revierte el IVA aparcado y no el trasladado. Si la factura no está en el sistema, usa `--customer` con `--relates-to <uuid del CFDI original>`.

`apply` baja el saldo de la factura, así que la antigüedad de saldos y el mayor dicen lo mismo. Lleva la fecha de hoy, o la de `--date`, que no puede ser anterior a la nota ni a la factura, ni caer en un mes cerrado. Lo que no apliques queda como saldo a favor del cliente, y `customer show` lo resta de lo que te debe desde el día en que emitiste la nota, en su propio renglón («Notas de crédito por aplicar»):

```bash
mnemosine credit-note list --open
```

Si la factura ya estaba cobrada, la nota es dinero que le debes al cliente. Cuando se lo devuelvas, registra el reembolso con el día en que salió el dinero; o aplica la nota a otra factura PUE suya:

```bash
mnemosine credit-note refund record CN-2026-00007 --date 2026-09-15 --dry-run
mnemosine credit-note refund record CN-2026-00007 --date 2026-09-15
```

Contabiliza cargo a clientes y abono al banco, y no mueve dinero: la transferencia la haces tú. Sin `--amount` es todo lo que le queda a la nota. Si te equivocaste, reversa esa póliza con `entry reverse`; `credit-note show` dice cuál es.

**De ese día depende el IVA** (RLIVA art. 24). Lo que la nota baja de una factura que todavía te debían se resta en el mes de la nota. Lo que ya te habían pagado se resta en el mes en que lo devuelves o lo aplicas a otra factura, no en el que emites la nota: mientras tanto el papel de IVA lo nombra como «IVA por restituir». La póliza de la nota no cambia, así que el papel también dice que la cuenta 2120 se movió en otro mes y por qué nota.

**Las notas de un mes se restan hasta el valor de sus ventas gravadas**, tasa por tasa, y lo que sobra pasa a los meses siguientes hasta agotarse (RLIVA art. 24). Con 10,000.00 de ventas al 16 % y notas por 15,000.00, el mes causa 0.00 y quedan 5,000.00 de base y 800.00 de IVA para el siguiente. El papel de IVA dice cuánto queda y de qué mes viene, y empieza por el más antiguo, porque el artículo no señala un orden.

Si la aplicaste a la factura equivocada, o la nota no procedía, deshaz la aplicación con su motivo:

```bash
mnemosine credit-note unapply CN-2026-00007 --invoice F-2026-0088 --reason "Se aplicó a la factura equivocada" --dry-run
mnemosine credit-note unapply CN-2026-00007 --invoice F-2026-0088 --reason "Se aplicó a la factura equivocada"
```

La factura vuelve a deber ese importe y la nota vuelve a tenerlo por aplicar. No se contabiliza ninguna póliza, porque `apply` tampoco contabilizó. La aplicación no se borra: queda cerrada, con quién la deshizo, qué día y por qué, y `credit-note show` la lista. Lleva la fecha de hoy, o la de `--date`, que no puede caer antes de la aplicación ni en un mes cerrado.

Una nota que no procedía se anula con su motivo, mientras no esté aplicada a una factura ni tenga un reembolso vigente:

```bash
mnemosine credit-note void CN-2026-00007 --reason "La nota era de otro cliente" --dry-run
mnemosine credit-note void CN-2026-00007 --reason "La nota era de otro cliente"
```

`void` reversa su póliza con su IVA, vuelve a sacar las unidades que regresó y la deja anulada, así que `ar reconcile` deja de contarla. El espejo lleva la fecha de hoy, o la de `--date`. Si la nota lleva CFDI, cancélalo antes ante el SAT y regístralo con `cfdi status sync`: anularla aquí no lo cancela. `entry reverse` ya no acepta la póliza de una nota; si alguien la reversó antes, `void` cierra la nota sin postear una segunda reversa.

---

## El ciclo del proveedor

### 1. Dar de alta al proveedor

```bash
mnemosine vendor create "Papelería del Centro SA de CV" \
  --tax-id PCE010101AB1 --terms "Net 30" \
  --currency MXN --default-account 5100
```

Aquí el nombre va como argumento posicional, no como `--name`.

Muchos de una vez entran con `vendor import --file proveedores.csv`, todos o ninguno; un archivo con una columna de banco, cuenta o CLABE se niega entero.

Y hay una bandera que vale su peso en el mes de la DIOT:

```bash
mnemosine vendor list --no-tax-id
```

Saca los proveedores sin RFC en el expediente, que son exactamente los que van a bloquear la declaración informativa.

### 2. Capturar la factura del proveedor

```bash
mnemosine bill create "Papelería del Centro" \
  --vendor-invoice-number A-1234 \
  --bill-date 2026-08-10 \
  --terms "Net 30 PPD" \
  --line "account=5100;qty=1;price=1000;tax-amount=160;description=Papelería de agosto"
```

Punto y coma como separador, y `tax-amount=160` es el **monto** del IVA, no la tasa. Las claves que acepta el renglón son `account`, `qty`, `quantity`, `price`, `unit-price`, `tax-amount`, `tax` (en desuso), `description`, `cost-center`, `project`, `vat`, `iva-credit`, `item` y `landed`; cualquier otra la rechaza nombrando la lista completa.

El `PPD` dentro de `--terms` es, otra vez, la única forma de declarar el método de pago en una captura manual. Aquí importa menos que del lado del cliente: PUE o PPD, el IVA de un gasto se aparca en la 1135 y se acredita cuando registras el pago. El valor conservador del lado **recibido** es **PPD**, y de él depende que `rep missing list` espere un REP: si la factura era PUE, dilo.

Una factura en otra moneda guarda su tipo de cambio al capturarse y dice de dónde sale:

```bash
mnemosine bill create "Nube Sintética" --bill-date 2026-07-15 --currency USD \
  --exchange-rate 18.60 \
  --line "account=6100;price=1000.00;vat=no_objeto"
```

Sin `--exchange-rate` toma el que la fuente de `fuente_tipo_cambio` publicó para la fecha de la factura. Si tampoco hay uno publicado, la captura se niega y nombra `mnemosine fx rate download`. Mientras la factura no esté aprobada, `mnemosine bill edit <factura> --exchange-rate 18.70` lo cambia, y `--exchange-rate` sin cifra vuelve al publicado. La que viene de un CFDI sigue la clave `received_cfdi_exchange_rate`.

### 3. Recodificar antes de aprobar

```bash
mnemosine bill line set A-1234 --line 1 --account 5110
```

Sólo funciona mientras la factura no esté aprobada. Después no se edita: se anula con `bill void <factura> --reason "..."`, que contabiliza la póliza espejo, y se captura de nuevo. `bill void` se niega si la factura ya tiene pagos aplicados (se desaplican primero), si la bajó una nota de crédito recibida (se deshace primero con `vendor-credit unapply <uuid-de-la-nota> --bill <factura> --reason "..."`) o si entró con los saldos de apertura.

### 4. Aprobar: reconocer el pasivo

```bash
mnemosine bill show A-1234 --no-lines
```

```bash
mnemosine bill approve A-1234 --dry-run
```

```bash
mnemosine bill approve A-1234
```

Aprobar es lo que lleva el gasto al mayor: cargo al gasto, cargo al IVA, abono a proveedores. El IVA va al rol `iva_pendiente_acreditar` (la 1135), sea **PPD** o **PUE**: el pago es lo que lo pasa a `iva_acreditable` (la 1130).

Corre siempre el `--dry-run` primero. Es la última oportunidad de ver el total antes de que el pasivo quede en los libros, y es donde se descubre un `tax-amount=16` que debía ser `tax-amount=160`.

### 5. Pagar

```bash
mnemosine payment create A-1234 \
  --amount 1160 --date 2026-09-09 --method spei
```

Registra que el dinero **ya salió**. `--method` es obligatorio, con la misma regla que en el cobro (`stripe` y `paypal` sólo existen al cobrar). Igual que del lado del cobro, hace dos cosas en la misma póliza: mueve el efectivo y **traspasa el IVA** de la 1135 a la 1130 en proporción a lo pagado.

Una factura sólo se paga si su pasivo está en el mayor. Si intentas pagar un borrador, el mensaje lo dice completo: *«A-1234 está en "draft" y sólo se puede pagar un gasto approved, posted, partially_paid: su pasivo tiene que estar en el mayor primero.»*

**Un pago por factura.** El comando aplica el importe a **un solo documento**. Una transferencia que liquida tres facturas se captura como tres `payment create`, y produce tres números de pago. Tenlo presente al conciliar: en el estado de cuenta hay un movimiento y en el sistema hay tres.

**Si el comando se corta a media escritura, no lo repitas a ciegas.** Comprueba primero:

```bash
mnemosine bill show A-1234 --no-lines
```

Si el saldo ya bajó, el pago se registró y repetirlo lo duplicaría. La bandera `--idempotency-key` existe para esto, pero sólo protege si la usaste desde el principio.

### 6. El REP del proveedor

Si la factura era PPD, el pago que acabas de registrar ya pasó su IVA de la 1135 a la 1130. Lo que falta es el REP del proveedor, el comprobante que respalda ese acreditamiento. Cuando llegue, entra por la ingesta como cualquier otro CFDI:

```bash
mnemosine ingest ./cfdis/rep-septiembre/*.xml
```

Y para saber qué falta:

```bash
mnemosine rep missing list --direction received --min-amount 5000
```

---

## El REP: cuándo hace falta y qué pasa si no llega

La regla en una línea: **el REP sólo hace falta cuando el comprobante es PPD**, y hace falta en los dos sentidos.

| | Quién lo emite | Qué desbloquea | Qué pasa si no llega |
|---|---|---|---|
| **Recibido** | El proveedor | El respaldo del IVA que el pago ya pasó de la 1135 a la 1130 | Ese acreditamiento queda sin comprobante |
| **Emitido** | Tú | Cumplir una obligación propia con plazo del SAT | Incumplimiento tuyo, con multa |

Un REP **nunca escribe su propio asiento**, y esa decisión está tomada a propósito ([`rep-linkage.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/xml-ingestion/rep-linkage.ts), la función `ligarPagoREP` y la nota que abre el archivo). Si lo hiciera y el pago también se capturó por la puerta de pagos, el banco quedaría abonado dos veces y el IVA se traspasaría dos veces; y lo segundo es peor porque el tope de lo aparcado absorbe el exceso sin avisar, así que la póliza cuadra y la declaración sale mal. Lo que hace el REP al llegar es **ligarse** al pago que documenta, y si ese pago no existe, crearlo por la puerta de pagos, que ya libera el IVA por su cuenta.

Ese pago sólo se crea cuando **la forma de pago del complemento movió dinero**: `02`, `03`, `04` o `28` contra el banco, y `01` contra la caja, si la entidad tiene exactamente una cuenta `petty-cash` activa. Con cualquier otra forma (`17` compensación, `12` dación en pago, `15` condonación) o sin forma, el REP queda en `revision` con su motivo y sin póliza: no se movió dinero del banco, así que no hay pago efectivo que libere el IVA (LIVA arts. 1-B y 5 fr. III). Con forma `01` y ninguna caja, o varias, también espera: da de alta la caja (`bank account create --type petty-cash`) o registra el pago a mano en la suya con `payment create --bank` (un cobro, con `receipt record --bank`), con la fecha del pago, y corre `rep reconcile`, que lo liga sin contabilizar nada más.

Si la entidad tiene más de una cuenta bancaria activa, sin contar cajas ni tarjetas de crédito, el pago de las formas de banco toma la cuenta propia que el REP nombra (`CtaOrdenante` si es recibido, `CtaBeneficiario` si es emitido, por su CLABE, número o IBAN completos). Si no nombra ninguna, o la que nombra no es una de las tuyas, espera: registra el pago a mano en su cuenta con `payment create --bank` (un cobro, con `receipt record --bank`), con la fecha del pago, y corre `rep reconcile`, que lo liga sin contabilizar nada más.

Con una sola cuenta bancaria activa, el pago la nombra, y la póliza del Anexo 24 sale con nuestro banco sin completarla a mano. El asiento es el de siempre, contra la cuenta contable del rol `banco`. Si esa cuenta bancaria contabiliza en otra cuenta contable, está en otra moneda, o el REP emitido dice otra en `CtaBeneficiario`, el pago nace sin nombrarla y el REP guarda un aviso con el motivo.

Un REP también espera, sin póliza y sin liberar IVA, cuando sus datos no se sostienen:

- **No dice una `FechaPago` legible.** No se toma la fecha del CFDI, que puede emitirse hasta el quinto día del mes siguiente (RMF 2.7.1.32): el IVA va en el mes del pago. El emisor sustituye el complemento.
- **Es recibido y su `CtaOrdenante` no es tu única cuenta bancaria activa.** La LISR art. 27 fr. III pide pagar «desde cuentas abiertas a nombre del contribuyente». El motivo enseña los últimos cuatro dígitos. Si es tu cuenta y le falta el número, captúralo con `bank account edit`; si es otra tuya, registra el pago a mano con `payment create --bank`; y corre `rep reconcile`. Si el REP no dice la cuenta, sigue. También sigue si dice el número de una tarjeta (forma `28`, o `03` con 16 dígitos) o de un celular (`03` con 10): el catálogo `c_FormaPago` los admite ahí y no dicen de qué cuenta salió el dinero, así que el pago nace sin nombrar la nuestra y con un aviso.
- **Es recibido y la factura que paga está anulada, tiene su CFDI cancelado en el SAT, o hay dos vivas con su UUID.** El motivo las nombra.
- **Su dinero ya está registrado a cuenta.** Hay un cobro (o un pago) del mismo tercero, sin REP, dentro de `rep_ventana_dias`, que conserva a cuenta al menos ese importe. Crear otro movería el banco dos veces. El motivo nombra todos los que podrían ser. Si es el mismo dinero, aplícalo con `receipt apply` (o `payment apply`) y la fecha del pago; si es otro, regístralo a mano. Después corre `rep reconcile`, que liga el aplicado.

Lo que se ligó antes de estas reglas no se deshace. Para verlo, sin escribir nada:

```bash
mnemosine ap check --check rep-linked-in-doubt
```

La compensación misma aún carece de documento propio en mnemosine: su REP espera.

El resultado de esa ligadura es uno de cuatro: `ya_ligado`, `casado`, `creado` o `revision`. Los que caen en `revision` quedan aparcados, esperando una decisión humana, y se reintentan cuando cambia lo que les faltaba:

```bash
mnemosine rep reconcile --dry-run
```

```bash
mnemosine rep reconcile
```

Es seguro repetirlo: los que ya se resolvieron se saltan.

Seis criterios del despacho gobiernan ese casado, y viven en el panel de decisiones. Se ven con `mnemosine pending -v` y se fijan con `pending define`:

| Clave | Qué decide | Valor por omisión |
|---|---|---|
| `rep_pago_no_registrado` | Si el REP crea el pago o lo deja para revisión | `crear_pago` |
| `rep_tolerancia_importe` | Cuánta diferencia sigue siendo redondeo | `0.01` |
| `rep_ventana_dias` | Cuántos días de separación siguen siendo el mismo evento | `3` |
| `rep_documento_desconocido` | Qué hacer con el IVA de una factura que no tenemos | `esperar` |
| `rep_voided_document` | Qué hacer cuando un pago de un REP, emitido o recibido, cubre una factura viva y otra anulada (o, si es recibida, con su CFDI cancelado en el SAT) | `review` |
| `rep_moneda_extranjera` | Qué hacer con la diferencia cambiaria | `no_casar` |

```bash
mnemosine pending define rep_ventana_dias 15 -n "Capturamos por lote mensual"
```

Otras dos claves —`rep_faltante_recibido` y `rep_faltante_emitido`— deciden si un REP faltante **bloquea el cierre** o sólo avisa. Se explican en [[Manual-El-cierre-de-mes]], que es donde se pagan.

---

## Las compuertas de confirmación

Todo acto que toque el mayor pregunta antes, y el aviso dice el importe y la irreversibilidad: «¿Contabilizar P-0042 (18,500.00) en el mayor? Esto no se puede deshacer.»

**Responde `s` o `y`.** En todos los comandos valen `s`, `si`, `sí`, `y` y `yes`. Si escribes otra cosa, el comando dice que no te entendió y vuelve a preguntar una vez; si tampoco entiende la segunda, cancela sin tocar nada.

Sin terminal (dentro de un `cron`, por ejemplo) el comando no asume tu consentimiento: se niega y te dice que vuelvas a correrlo con `--yes` o con `--dry-run`. Eso es lo correcto, y significa que un guion desatendido tiene que llevar `--yes` explícito.

---

## Lo que hoy no se puede hacer desde aquí

| Paso | Estado | Sustituto |
|---|---|---|
| Descargar los CFDI con garantía de que funciona contra el SAT real | ⚠️ `mnemosine sat download` existe y sólo se ha probado contra un simulador | Pedir un periodo corto y compararlo con el portal; o bajar el ZIP del portal e ingerirlo con `ingest --kind zip` |
| Timbrar una factura de cliente | ❌ No existe | Timbrar en el portal del PAC con los mismos datos |
| Cancelar un CFDI ante el SAT | ❌ No existe | Cancelar en el PAC, después `cfdi status sync --live` e `invoice void --reason` con el acuse |
| Emitir el REP de un cobro | ❌ No existe | Emitirlo en el PAC; llevar la cuenta con `rep missing list --direction issued` |
| Corregir una factura de proveedor ya aprobada | ❌ No se edita. Se anula con `bill void` mientras se deba entera; si la bajó una nota de crédito recibida, primero se deshace la nota | `vendor-credit unapply <uuid-de-la-nota> --bill <factura> --reason "..."` si hace falta, luego `bill void <factura> --reason "..."` y volver a capturar |
| Programar un pago | ❌ No existe, y el sistema lo dice: no tiene programador de pagos ni conexión con ningún banco | Pagar en el banco y registrar el hecho con `payment create` |
| Declarar PUE/PPD con una bandera | ❌ No hay `--metodo-pago` | Escribir el literal `PUE` o `PPD` dentro de `--terms` |

---

## Ver también

- [[Manual-Bancos-y-conciliacion]] — cómo se concilia contra el banco el efectivo que estos comandos mueven.
- [[Manual-El-cierre-de-mes]] — la lista de verificación, el barrido del IVA de los REP y los dos cierres.
- [[Fiscal-mexicano]] — el porqué de la base de flujo, la taxonomía del CFDI y los límites del timbrado.
- [[Glosario]] — póliza, auxiliar, balanza, REP y el resto del vocabulario, con el comando de cada uno.
