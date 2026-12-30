# Reportes y entregables

Lo que un despacho le entrega a su cliente cada mes: la balanza, los estados financieros, los auxiliares de las cuentas que le interesan, la antigüedad de saldos y —cuando toca— los archivos para el SAT. Esta página dice **exactamente** qué sale hoy desde la terminal, en qué formato, y qué todavía no sale, para que nadie prometa un entregable que no existe.

> Si al teclear `mnemosine` tu terminal responde «command not found», todo lo de esta página se escribe `npm run mnemosine -- <comando>`, con los dos guiones. Ver [[Puesta-en-marcha]].

---

## El resumen, primero

| Entregable | Comando | Hoy |
|---|---|---|
| Balanza de comprobación | `report trial-balance show` | Sí |
| Balance general | `report balance-sheet show` | Sí |
| Estado de resultados | `report income-statement show` | Sí |
| Mayor (movimientos posteados) | `report general-ledger show` | Sí |
| Auxiliar de una cuenta (forma XC) | `ledger auxiliary show` | Sí |
| Saldos de una cuenta por periodo | `ledger balance show` · `account balance show` | Sí |
| Antigüedad de cuentas por cobrar | `report aged-receivable show` | Sí |
| Antigüedad de cuentas por pagar | `report aged-payable show` | Sí |
| Tarjeta de un artículo | `inventory card show` | Sí, si la entidad lleva artículos |
| Valuación del inventario a una fecha | `inventory valuation show` | Sí, si la entidad lleva artículos |
| Costo de ventas por artículo y periodo | `inventory cost-of-sales show` | Sí, si la entidad lleva artículos |
| Pólizas con sus renglones, planas | `entry export` | Sí |
| Espejo de CFDI y el XML original | `cfdi list` · `cfdi show --format xml` | Sí |
| Estado de flujos de efectivo (NIF B-2) | `cashflow generate` · `cashflow reconcile` | Sí |
| Catálogo y balanza del Anexo 24 en XML | `e-accounting catalog generate` · `e-accounting balance generate` | Sí, sin sellar |
| Pólizas y auxiliares del Anexo 24 en XML | `e-accounting voucher generate` · `e-accounting subledger generate` | Sí, sin sellar |
| DIOT | `diot generate` · `diot check` · `diot export` | Sí, papel de trabajo y archivo de carga masiva |
| Expediente sellado del cierre | `closing pack generate` · `closing pack verify` | Sí (JSON) |
| Cambios en el capital contable (NIF B-4) | `statement equity show` | Sí |
| Comparativo contra el periodo anterior | `--compare` en el balance general y el estado de resultados | Sí, sólo en esos dos |
| PDF o XLSX | — | **No** (CSV a Excel) |

Los formatos de salida de todos los que sí salen son los mismos seis: `table`, `json`, `ndjson`, `csv`, `tsv`, `md`.

---

## Antes de sacar nada

Tres comprobaciones que cuestan segundos y evitan entregar un estado financiero equivocado.

```bash
mnemosine entity use <RFC del cliente>     # trabaja en los libros correctos
mnemosine entity show                      # y confirma cuáles son, y por qué
```

`entity show` dice además **de dónde salió** esa selección: si la nombraste en la línea, si viene de una variable de entorno, si la fijaste con `entity use`, o si es la única entidad activa. Trabajar en la contabilidad equivocada es el error más caro de un despacho, y esta línea lo previene.

```bash
mnemosine ledger check --period 2026-08
```

Corre las verificaciones de integridad del mayor. **Sale con código 4 si encuentra algo**, y ese 4 significa «encontré problemas», no «no pude mirar»: si la base no responde, sale con otro código. La diferencia importa cuando esto vive en un guion.

```bash
mnemosine report view show
```

Hay dos vistas materializadas de apoyo —balanza y resumen de saldos— que se refrescan cuando una póliza pasa a posteada. Una migración o una carga masiva las deja atrás. `view show` dice si cada una sigue de acuerdo con el mayor y por cuánto; si no, se reconstruyen:

```bash
mnemosine report view sync
```

Esa reconstrucción es de toda la instalación, no de una entidad, y toma candados: no la corras a media captura de otro compañero.

---

## La balanza de comprobación

```bash
mnemosine report trial-balance show --period 2026-08
```

Columnas: código de cuenta, nombre, tipo, saldo inicial, cargos del periodo, abonos del periodo, cambio neto y saldo final.

**El selector de periodo** es el mismo en todos los reportes y acepta más de lo que parece:

```text
--period 2026-08          un mes
--period 2026-Q3          un trimestre
--period FY2026           el ejercicio
--period 2026             el ejercicio, también
--period 2026-01..2026-06 un rango
```

El mes anterior se pide por su nombre o por su `YYYY-MM`: no hay expresiones relativas.

Cuando la expresión casa con un periodo fiscal exacto, el reporte usa **ese periodo por su identificador**, que es la lectura estricta. Cuando no casa con ninguno, te lo dice y usa el rango de calendario. Es un aviso, no un error, y conviene leerlo.

Alternativas: `--as-of 2026-08-31` da el **acumulado** hasta esa fecha en vez de la actividad del periodo, y `--since`/`--until` un rango libre. Y `--date-basis document|posting|value` decide sobre qué fecha se filtra; por omisión es la de posteo.

Dos banderas que un contador usa todos los meses:

```bash
mnemosine report trial-balance show --period 2026-08 --level 4 --exclude-zero
```

`--level` acumula hasta ese nivel de cuenta —la balanza a cuarto nivel es lo que se entrega, no la de renglón por renglón—, y `--exclude-zero` omite las cuentas cuyo saldo final es exactamente cero.

**Dos propiedades que hay que conocer del pie de la balanza:**

- Los totales se calculan sobre **todas** las cuentas de la balanza, no sobre la página que ves. Poner `--limit 50`, `--level 4` o `--exclude-zero` cambia lo que lees, nunca lo que la balanza dice: un cliente al que se le vendió y pagó todo no sale con `--exclude-zero`, y su cargo y su abono sí están en el total.
- El pie —`Cargos … Abonos … (N cuentas)` y la palabra `cuadra`, o el aviso de descuadre con la diferencia exacta— **no sale con los datos**, sale por el canal de avisos. Es deliberado: una fila de totales colada dentro de un CSV es una mina para quien lo importa a Excel. Cuando exportas, el archivo trae sólo cuentas. Con `--json` los totales van junto a los renglones, en `totals`: `total_debits`, `total_credits` e `is_balanced`.

**Si la balanza no cuadra, el comando falla**, con código 4, igual que el balance general. Imprime los renglones y después dice por cuánto. La diferencia se mide exacta: un centavo ya es descuadre, porque cada póliza cuadra antes de postearse y no hay redondeo que perdonar.

Si la página se cortó, también te lo dice, con cuántas de cuántas filas viste y los tres remedios: subir `--limit`, paginar con `--offset`, o pedir `--all`.

---

## El balance general

```bash
mnemosine report balance-sheet show --as-of 2026-08-31
```

Activo, pasivo y capital a una fecha de corte, en signo natural. Los **subtotales viajan dentro de los datos**, no sólo en la pantalla: cada renglón trae una columna `line` que dice si es `account`, `subtotal` o `total`, además de la sección y la categoría. Eso significa que el CSV que exportas ya trae el estado armado con sus sumas, no una lista de cuentas que alguien tenga que subtotalizar en Excel.

Y una decisión que conviene conocer: **si el balance no cuadra, el comando falla**, con código 4 y un mensaje que dice por cuánto y qué hacer (`entry check` y conciliar los auxiliares). No advierte y sigue. Un balance que no cuadra no es una advertencia, es un defecto del mayor a esa fecha, y entregarlo sería peor que no entregar nada. El resultado del ejercicio en curso ya está dentro del capital, así que el estado cuadra esté cerrado o no el año.

Sin `--as-of` ni `--period`, el corte es hoy en la zona horaria de la entidad, y el encabezado dice la fecha.

---

## El estado de resultados

```bash
mnemosine report income-statement show --period 2026-08
```

Ingresos, gastos y utilidad del periodo, con la misma estructura de secciones y totales dentro de los datos.

Un estado de resultados cubre un periodo, así que **el comando exige uno**: sin `--period` —o sin `--since` y `--until` juntos— se niega en vez de inventar un rango que se vería autoritario. Es la respuesta correcta.

---

## El mayor

```bash
mnemosine report general-ledger show --period 2026-08
mnemosine report general-ledger show --account 1120 --period 2026-08
```

Movimiento por movimiento: fecha, número de póliza, cuenta, nombre, número de renglón, cargo, abono y descripción. Si le pasas una cuenta que no existe, falla diciéndolo en vez de devolverte un mayor vacío.

**Es el único reporte con tope por omisión: 100 renglones.** El mayor no está acotado por naturaleza, y volcar cuarenta mil movimientos a la terminal no ayuda a nadie. El pie te dice cuántos de cuántos viste. Para el archivo completo, `--all` o un `--limit` alto, y siempre con `-o`.

Con `--as-of` el significado es el mismo que en la balanza: todo lo posteado hasta esa fecha, sin límite inferior.

---

## El auxiliar de una cuenta

```bash
mnemosine ledger auxiliary show --account 1120 --period 2026-08
```

Saldo inicial, cada movimiento, saldo final: **la forma XC que pide el SAT**. Las dos banderas son obligatorias, y el periodo acepta `2026-08`, el uuid o un fragmento inequívoco del nombre guardado —que se acuña en inglés—, igual que `account balance show --period` y `close --period` (#327). Las familias de `--period` están en [[Manual-El-cierre-de-mes]].

El encabezado trae la cuenta, el periodo, **el estatus del periodo** y el saldo inicial. Y aquí hay una advertencia que este comando da y que casi ningún sistema da: si el periodo anterior no tiene cierre duro, el saldo inicial se marca como *actividad, no acumulado*. Es la diferencia entre un auxiliar que se puede entregar y uno que hay que explicar.

Al pie: cargos, abonos y saldo final. Si el saldo final guardado no coincide con el calculado a partir de los movimientos, lo dice y manda a `ledger check`. Ese aviso nunca hay que ignorarlo.

Para el saldo de una cuenta descompuesto por periodo, con el estatus de cada uno:

```bash
mnemosine ledger balance show --account 1120
mnemosine account balance show 1120 --period 2026-08
```

(`--dim`, el desglose por dimensión, está declarado pero todavía no existe: el comando te lo dice en lugar de ignorar la bandera.)

---

## Antigüedad de saldos

```bash
mnemosine report aged-receivable show
mnemosine report aged-payable show
```

Facturas abiertas por cubeta de antigüedad, ordenadas por lo más vencido, con el saldo que sigue debiéndose. Las cubetas son `current`, `1-30`, `31-60`, `61-90` y `90+` días de vencido, y el pie da el total abierto y cuántos documentos son.

**Con `--as-of` de una fecha pasada**, el reporte da lo que cada documento debía al terminar ese día, y envejece los vencimientos contra esa fecha. Sin fecha, da los saldos abiertos de hoy, el día de la zona horaria de la entidad (`zona_horaria` en el panel), y el encabezado dice cuál es. El corte del mes se puede sacar después del cierre.

---

## Exportar

Todos los reportes comparten el mismo contrato de salida.

```bash
--format table|json|ndjson|csv|tsv|md
--json                 atajo de --format json
-o, --output <ruta>    escribe a un archivo en vez de a la pantalla
--fields <a,b,c>       elige columnas; sin valor, lista las disponibles
-q, --quiet            sólo identificadores, uno por renglón, para encadenar
```

```bash
mnemosine report trial-balance show --period 2026-08 --format csv -o balanza-2026-08.csv
mnemosine report trial-balance show --fields          # ¿qué columnas hay?
mnemosine report income-statement show --period 2026-08 --format md -o resultados.md
```

Y las pólizas completas, con sus renglones, sin tope de página, para auditoría o migración:

```bash
mnemosine entry export --period 2026-08 --format csv -o polizas-2026-08.csv
```

**Cinco cosas que hay que saber del archivo que sale:**

1. **El dinero es texto, nunca número de punto flotante.** Es deliberado: un viaje de ida y vuelta por flotante es como una balanza deja de cuadrar por un centavo que nadie encuentra. Al abrir el CSV en Excel, formatea la columna como número.
2. **Los encabezados son nombres técnicos en inglés** (`account_code`, `debit_total`, `final_balance`). Es una brecha conocida —está en [[Auditorias]]— y hoy la salida es la que es. Con `--fields` eliges y ordenas columnas; los nombres hay que renombrarlos al armar el entregable.
3. **Las fechas salen en formato ISO** (`2026-08-31`), no `dd/mm/aaaa`.
4. **Los importes salen sin separador de miles y con cuatro decimales.** Correcto para importar, incómodo para leer en pantalla.
5. **Los avisos no ensucian el archivo.** El encabezado, el pie de totales, la advertencia de truncamiento y los descuadres salen por el canal de avisos; el archivo trae sólo datos. Y si el comando falla, el archivo no queda escrito a medias.

No hay salida a PDF ni a XLSX. El camino real es CSV y darle formato una vez en una plantilla de Excel.

---

## Los archivos del SAT

Aquí es donde hay que ser más preciso, porque es donde más fácil se promete de más.

### Lo que sí hay

**El agrupador del Anexo 24**, que es el trabajo pesado del alta de un cliente:

```bash
mnemosine account map import ./agrupador.csv --scheme sat-agrupador --dry-run
mnemosine account map import ./agrupador.csv --scheme sat-agrupador
mnemosine account map list --scheme sat-agrupador
mnemosine account map check --scheme sat-agrupador --strict
```

El archivo es `code,valor`, una cuenta por renglón, con coma o punto y coma. `map check` es la **compuerta de cobertura**: dice qué cuentas siguen sin mapear dentro del alcance que fija la política `agrupador_alcance_de_la_compuerta` —por omisión, las que se movieron en el periodo—, y con `--strict` sale con código 4 si falta alguna. `--level` ya no existe como recorte: el comando lo rechaza con código 2.

**El espejo de CFDI:**

```bash
mnemosine cfdi list --direction recibido --since 2026-08-01 --until 2026-08-31
mnemosine cfdi show <uuid>
mnemosine cfdi show <uuid> --format xml     # los bytes exactos del comprobante
mnemosine cfdi explain <uuid>               # por qué se registró así
mnemosine cfdi status sync --live           # revalida el estatus ante el SAT
```

**`cfdi list --period` no filtra nada, así que aquí va con fechas.** El comando declara la bandera —se la da el juego de banderas de tiempo— pero su acción nunca la lee (la llamada a `listCfdis` recibe `since` y `until`, jamás `period`). Un CFDI de agosto sale igual con `--period 2026-01` y con `--period no-existe-este-periodo`, y sale con 0: no avisa de que no filtró. `--since`/`--until` sí funcionan.

El `--format xml` es el que entregas cuando alguien pide el comprobante original: son los bytes tal como llegaron, no una reconstrucción.

**Los complementos de pago:**

```bash
mnemosine rep missing list --direction received
mnemosine rep missing list --direction issued
mnemosine rep reconcile
```

**La lista de bloqueadores de la DIOT** —proveedores sin RFC capturado, que no pueden aparecer en la declaración—:

```bash
mnemosine vendor list --no-tax-id
```

**La contabilidad electrónica (Anexo 24)** —catálogo y balanza—. El XML sale **sin sello**. Sellarlo aquí, con `e-accounting catalog seal` y `e-accounting balance seal`, exige que la política `efirma_sellado_contabilidad_electronica` esté en `sellar_con_custodia` y la e.firma guardada; enviarlo por el Buzón Tributario es un acto tuyo, fuera del sistema.

```bash
mnemosine e-accounting catalog generate --period 2026-08 --dry-run
mnemosine e-accounting catalog generate --period 2026-08 -o catalogo-2026-08.xml --yes
mnemosine e-accounting balance check --period 2026-08
mnemosine e-accounting balance generate --period 2026-08 --dry-run
mnemosine e-accounting balance generate --period 2026-08 -o AAA010101AAA202608BN.zip --yes
```

Si la ruta de `-o` termina en `.zip`, el sistema escribe el ZIP que se sube al Buzón Tributario, con el XML dentro, y el recibo dice en `sat_zip_name` el nombre que pide el SAT: RFC, año, mes y la clave del archivo (CT catálogo, BN o BC balanza normal o complementaria, PL pólizas, XC y XF auxiliares), según la pregunta 5 de las preguntas frecuentes de contabilidad electrónica del SAT. Si el ZIP lleva otro nombre, se escribe igual y el sistema avisa cuál espera el SAT.

La balanza complementaria es `--type C --modified <fecha>`, y la de cierre del ejercicio, `--period 2026 --closing` (mes 13, no diciembre otra vez).

**La DIOT**, armada desde lo efectivamente pagado, por tercero y por tasa:

```bash
mnemosine diot generate --period 2026-08
mnemosine diot check --period 2026-08 --strict
mnemosine diot export --period 2026-08 -o diot-2026-08.txt
```

`diot export` saca el papel de trabajo por tercero; con `--layout sat`, el archivo de carga masiva del SAT (ejercicios 2025 en adelante). La DIOT la captura o la sube una persona en el portal.

**Las pólizas y los auxiliares del Anexo 24**, que el SAT pide por requerimiento o trámite, salen con `e-accounting voucher generate` y `e-accounting subledger generate`: el tipo de solicitud va en `--request-type`, y su número en `--order-number` o `--procedure-number`.

### Lo que no hay

- **Una descarga masiva probada contra el SAT real.** `mnemosine sat download` existe y sólo se ha probado contra un simulador. Antes de decirle a un cliente que sus CFDI están completos, corre `mnemosine sat download reconcile --period 2026-08`, que coteja la lista del SAT del mes contra lo contabilizado y sale con código 4 si algo falta, y compara esa lista con el portal. Ver [[Fiscal-mexicano]].

---

## El paquete del mes

No existe un comando que arme los CSV del paquete. Existe la secuencia, y se deja escrita para copiarla. Lo que sí existe es el **expediente sellado** del cierre, `closing pack generate`: un JSON con las cifras del periodo que un tercero vuelve a correr contra los libros con `closing pack verify`; acompaña al paquete, no lo sustituye.

```bash
mnemosine entity use ACO850101AB1
mkdir -p entregables/2026-08

# 1. Que el mayor esté sano y las vistas al día
mnemosine ledger check --period 2026-08
mnemosine report view show

# 2. Los estados
mnemosine report trial-balance show --period 2026-08 --level 4 --exclude-zero \
  --format csv -o entregables/2026-08/balanza.csv
mnemosine report balance-sheet show --as-of 2026-08-31 \
  --format csv -o entregables/2026-08/balance.csv
mnemosine report income-statement show --period 2026-08 \
  --format csv -o entregables/2026-08/resultados.csv

# 3. La cartera, a la fecha del corte
mnemosine report aged-receivable show --as-of 2026-08-31 \
  --format csv -o entregables/2026-08/antiguedad-cobrar.csv
mnemosine report aged-payable show --as-of 2026-08-31 \
  --format csv -o entregables/2026-08/antiguedad-pagar.csv

# 4. El soporte
mnemosine entry export --period 2026-08 \
  --format csv -o entregables/2026-08/polizas.csv
mnemosine ledger auxiliary show --account 1111 --period 2026-08 --all \
  --format csv -o entregables/2026-08/auxiliar-bancos.csv
```

Una nota sobre el orden: el paquete se arma **después** de cerrar el periodo, no antes. Si alguien postea una póliza más tarde, el CSV que ya mandaste deja de corresponder al mayor. Ver [[Manual-El-cierre-de-mes]].

Si el despacho lleva varios clientes, la lista de entidades se puede encadenar:

```bash
mnemosine entity list -q
```

Devuelve un identificador por renglón, listo para un bucle. El tablero del navegador (`mnemosine web start`) muestra los pendientes de todos los clientes a la vez; cada reporte es de una entidad por invocación.

---

## Inventarios y costo de ventas

Para la entidad que lleva sus inventarios por artículo (`lleva_inventarios = perpetuos` y al menos un artículo dado de alta). El motor hace esto con lo que ya capturas:

- La línea de un gasto que nombra un artículo le da **entrada** a lo que costó, sin el IVA acreditable. Un flete posterior se suma a la entrada que nombra.
- La línea de una factura que nombra un artículo postea, al emitirse, su **costo de ventas** junto al ingreso, por promedio ponderado, PEPS o el lote que se vendió. Se puede vender sin existencia: la compra que llega después corrige ese costo.
- La nota de crédito que devuelve unidades y la factura anulada **regresan** las unidades y su costo.
- Un documento con fecha anterior cambia lo que debió costar lo ya vendido. La póliza original no se toca: la diferencia se postea aparte, dentro del mes de la venta si está abierto, o queda como **borrador** en el primer mes abierto si está cerrado.
- El conteo físico y el valor neto de realización dejan un borrador, y una persona lo aprueba.

Tres reportes leen esos movimientos, tal como se postearon:

```bash
mnemosine inventory card show <artículo> --since 2026-03-01 --until 2026-03-31
mnemosine inventory valuation show --as-of 2026-03-31
mnemosine inventory cost-of-sales show --period 2026-03
```

**La tarjeta** lista cada movimiento con su documento, su póliza, su costo y la existencia que dejó. Un recosteo se imprime justo **bajo el movimiento que corrige**, aunque su fecha sea otra, y cuenta desde su propia fecha: por eso su saldo es el que tenían los libros ese día y no el del renglón de arriba.

**La valuación** da, artículo por artículo, unidades, costo, estimación (1149) y neto al final de un día, y compara los totales con el mayor. Sirve para cualquier fecha pasada, no sólo para hoy.

**El costo de ventas** separa por artículo y periodo lo vendido, lo devuelto, lo anulado y lo recosteado. Es lo que el motor posteó a la 5100. Esa cuenta puede traer más: ahí van también, por omisión, los faltantes de conteo y las bajas a valor neto, y lo que alguien haya registrado a mano.

Un mes cerrado no cambia por lo que se aprueba después: la corrección sale en el mes de su póliza. Un recosteo que espera como borrador no está en ninguno de los tres, y `inventory reconcile` lo nombra. Antes de entregar, corre los dos:

```bash
mnemosine inventory reconcile --as-of 2026-03-31
mnemosine review
```

**Los límites, dichos en voz alta:**

- La apertura de un artículo es **un solo lote**, aunque la mercancía venga de varias compras.
- Un flete que llega como CFDI a la bandeja no puede decir a qué entrada pertenece (`landed=`): sólo puede decirlo un gasto capturado con `bill create` o `bill line set`.
- El gasto de una mercancía no se anula mientras un flete siga sobre su entrada. Se anula antes el del flete.
- Una baja a valor neto de realización es por todo el artículo; no nombra un lote.
- No hay almacenes: la existencia es una sola por artículo.
- Una factura con unidades ya devueltas no se anula hasta anular la nota de crédito con `mnemosine credit-note void`, que reversa su póliza, vuelve a sacar las unidades y la saca de cuentas por cobrar. Una nota ya aplicada a una factura no se anula hasta deshacer su aplicación con `mnemosine credit-note unapply`.

Si la entidad no lleva artículos, los tres salen vacíos. Su inventario se ajusta una vez al año a un total contado, y ese ajuste no sale de estos comandos.

---

## Lo que todavía no sale

Dicho aquí para que nadie lo prometa:

- **Comparativos fuera del balance general y del estado de resultados.** En los demás, agosto contra julio son dos corridas y la comparación se hace fuera.
- **PDF y XLSX.** El camino es CSV más plantilla.
- **Un comando que arme los CSV del paquete.** Por ahora es la secuencia de arriba.

El estado real de cada hueco no se lee de aquí: se pregunta al código con `npm run plan:status`, y la evidencia de cada uno está en [[Auditorias]].

---

## Para seguir

- [[Manual-El-cierre-de-mes]] — qué tiene que estar hecho antes de que estos reportes sean entregables.
- [[Manual-El-dia-a-dia]] — la captura y el posteo que alimentan todo esto.
- [[Manual-Cobrar-y-pagar]] — de dónde salen las antigüedades de saldos.
- [[Fiscal-mexicano]] — CFDI, REP, IVA en base a flujo y el estado del timbrado.
- [[Catalogo-de-comandos]] — la superficie completa, medida contra el binario.
- [[Hoja-de-ruta]] — en qué orden se van a cerrar los huecos de esta página.
