# Trabajar con el agente

Esta es la parte del producto que no tiene equivalente en CONTPAQi ni en Aspel: hay un modelo de lenguaje leyendo tu contabilidad, que propone pólizas y hace preguntas cuando no sabe. Esta página enseña a trabajar con él: cómo preguntarle, cómo entender lo que propone, cómo revisar sin firmar a ciegas, cómo corregirlo para que no repita el error, y cómo saber cuánto te está costando.

La frase que gobierna todo lo demás: **el agente propone y una persona dispone.** No es una política que alguien pueda cambiar desde un menú. El modelo no tiene ninguna herramienta que escriba en el mayor, ni que timbre, ni que mueva dinero. Lo que hace es dejar propuestas en una bandeja. El mecanismo por el que eso se garantiza está en [[El-agente-y-sus-limites]]; aquí sólo lo vas a usar.

> Si al teclear `mnemosine` tu terminal responde «command not found», todo lo de esta página se escribe `npm run mnemosine -- <comando>`, con los dos guiones. Ver [[Puesta-en-marcha]].

---

## Antes de nada: el idioma

Los nombres de comando tienen alias en español —`revisar`, `borradores`, `pendientes`, `memoria`, `duda`— y funcionan siempre. El idioma en que te hablan **el CLI y el agente** es uno solo, y `mnemosine lang` (o `idioma`) te dice cuál es y qué lo decidió:

```bash
mnemosine lang
```

```text
Idioma: español (es-MX), el del CLI y el del agente. Lo decide el idioma de la entidad Comercializadora Sintética SA.
Cámbialo con: mnemosine lang es|en|es-MX|en-US (o con la variable de entorno MNEMOSINE_LANG)
Quita tu elección guardada con: mnemosine lang --unset
```

Si no has elegido ninguno, el CLI y el agente siguen el idioma de la entidad con la que trabajas: el que alguien le configuró o, si nadie lo hizo, el de su jurisdicción (español para una mexicana, inglés para una estadounidense). El agente usa el de la entidad de su sesión; la ayuda, el de la entidad fijada con `entity use` o el de la única que haya; y un comando con `--entity`, el de esa entidad. Cuando `entity use` cambia el idioma de los siguientes comandos, te lo dice. Sin entidad, el valor por omisión es `es`.

Para leer siempre en el mismo idioma, elígelo: `mnemosine lang en` guarda tu elección en `~/.mnemosine/config.json`, y desde el siguiente comando la ayuda, los mensajes que ya tienen traducción y las respuestas del agente salen en ese idioma; `mnemosine lang --unset` la quita y deja decidir a lo siguiente (el `mnemosine.config.json` de la carpeta, el idioma de la entidad o el valor por omisión). Una parte de los mensajes todavía sale en inglés: es una brecha conocida y está registrada en [[Auditorias]].

---

## Preguntarle: `ask` y `chat`

Dos formas, misma capacidad.

**Una pregunta suelta, sin abrir sesión:**

```bash
mnemosine ask "¿cómo va la balanza de agosto?"
mnemosine ask "¿qué clientes me deben y desde cuándo?"
```

**Una conversación:**

```bash
mnemosine chat
```

`chat` es además el comando por omisión: `mnemosine` a secas abre la conversación. Dentro de ella hay seis órdenes que empiezan con diagonal:

| Orden | Qué hace |
|---|---|
| `/help`, `/ayuda` | Ejemplos de qué preguntar |
| `/pending [-v]` | El panel de decisiones sin salir del chat |
| `/compact` | Resume los turnos viejos para liberar contexto |
| `/provider <nombre>` | Cambia de modelo a media sesión (arranca conversación nueva) |
| `/new`, `/nueva` | Reinicia la conversación |
| `/exit`, `/salir` | Sale |

El agente lee tu contabilidad de verdad: catálogo, pólizas, mayor, balanza, estados financieros, antigüedad de saldos, terceros, documentación normativa. Lo que **no** puede es escribir. Cuando le pides «registra la renta de agosto», lo que hace es dejar un borrador en la bandeja: la póliza no existe hasta que tú la apruebas.

**Las sesiones se guardan y se pueden retomar:**

```bash
mnemosine sessions
mnemosine chat --resume <id>
mnemosine chat --continue
```

**Al retomarla, el modelo recuerda lo que se habló.** Ves los últimos intercambios en pantalla y, con tu primer mensaje, el modelo recibe los turnos anteriores de esa sesión: los más recientes que quepan. Tres cosas que conviene saber:

- **El primer mensaje cuesta más**, porque paga toda la historia que entra; si es larga, el modelo la resume antes de contestar. Para empezar de cero, abre `mnemosine chat` sin la bandera, o escribe `/new` antes de tu primer mensaje.
- **Una cifra de otro día no es una cifra de hoy.** El modelo sabe de cuándo es la conversación y tiene la instrucción de leer el dato otra vez antes de usarlo.
- **La historia va al proveedor con el que retomas**, aunque la conversación haya sido con otro. Si la tuviste con un modelo local y retomas con `--provider openai`, OpenAI la recibe. Antes de que escribas, una línea te dice con quién se tuvo y a quién va: puedes salir, o escribir `/new`, y no se envía ni la puede buscar ningún proveedor de ese chat. Si el proveedor o su dirección cambian después de esa línea, tu mensaje no se envía y otra línea te dice a dónde iría ahora: envíalo otra vez para seguir ahí. También la ves si el perfil se llama igual pero ahora apunta a otro servidor o a otro modelo. Si ese proveedor falla y contesta el siguiente de su cadena de respaldo, ése no la recibe ni puede buscarla, salvo que haya contestado él todos los turnos; el chat lo avisa y contesta sólo tu pregunta.

Un criterio que deba valer en todas las sesiones, y no sólo en ésta, se siembra como precedente, que es la sección de más abajo.

---

## De dónde salen los borradores: la ingesta

La mayoría del trabajo del agente no nace de una conversación sino de un lote de CFDI:

```bash
mnemosine ingest ./cfdis/*.xml --dry-run
mnemosine ingest ./cfdis/*.xml
```

Corre en tres capas, en ese orden:

1. **Reglas deterministas** — deduplicación, amarre con el proveedor, motor de reglas. Si una regla cubre el documento, gana y el modelo ni se entera.
2. **Clasificación del modelo** — para lo que las reglas no cubrieron. Produce un borrador con su confianza y su razonamiento.
3. **Umbrales de auto-posteo** — apagados por omisión. Ver la escalera de autonomía, más abajo.

La marcha seca es honesta sobre su propio alcance: dice que sólo corrió la capa determinista, y que las reglas del despacho, la clasificación y el plan de la póliza se deciden en la corrida de verdad. Sirve para ver cuántos archivos hay, cuáles ya estaban y cuáles son nuevos; no para ver el asiento que se va a proponer.

Una advertencia de forma: sin `--kind`, `ingest` espera rutas a archivos XML sueltos. Un `.zip` recién bajado del portal del SAT se expande primero, o se pasa entero con `--kind zip`.

---

## Revisar bien

El día a día del agente pasa por dos comandos.

### Ver la cola

```bash
mnemosine draft list                      # lo que espera revisión
mnemosine draft list -s rejected
mnemosine draft list --all --json         # todos, para un script
mnemosine draft show <id>                 # uno completo
```

Cada renglón de `draft list` trae identificador, estatus, fecha, descripción, número de renglones, **total**, confianza y el UUID del CFDI. No ordena ni filtra por importe: para atacar primero los grandes, pide `--json` y ordénalos fuera. `drafts` sigue funcionando como antes, sin importe y sin salida de máquina.

`draft show <id>` enseña un borrador completo: la misma ficha que `review`, más el modelo que lo propuso y el **hash de lo que se aprobaría**. Con `--json` salen los renglones, el razonamiento, el modelo, el UUID del CFDI y el hash. El identificador de un borrador de otra entidad responde «no encontrado», igual que uno que no existe.

El razonamiento y los textos del CFDI los escribió un modelo o un tercero. Las dos hojas los imprimen sin secuencias de control: un salto de línea sale como un espacio y cualquier otro carácter de control como `�`.

Meses después, la pregunta es otra: por qué está esta póliza en los libros. Se contesta con lo que quedó guardado, sin volver a preguntar al modelo:

```bash
mnemosine entry explain JE-2026-00042     # desde la póliza
mnemosine draft explain <id>              # desde el borrador
```

Si la póliza nació de un borrador, sale el UUID del CFDI, el borrador, el modelo, su razonamiento, quién lo revisó y cuándo, si lo corrigió y el hash aprobado. Si se capturó a mano, lo dice. En los dos casos nombra a quien la creó y a quien la contabilizó según la bitácora. Lo que escribieron el modelo o un tercero sale entre los marcadores `<<<UNTRUSTED_CFDI_DATA>>>` y `<<<END_UNTRUSTED_CFDI_DATA>>>`: es su texto, no un hecho verificado.

También sale qué había leído el agente cuando lo propuso: los precedentes, por su identificador, y las claves del panel de políticas. Lo anota el programa con lo que sus herramientas le devolvieron en ese turno, no el modelo, y ya no se puede cambiar. Hay tres respuestas que no son lo mismo:

- **«nada»**: en ese turno ninguna herramienta le devolvió un precedente ni una clave;
- **«no se guardó»**: el borrador es anterior a este registro;
- **«no aplica»**: lo calculó un motor del sistema, no un modelo.

Lo que el agente trae de turnos anteriores de la conversación, y el resumen de precedentes con el que empieza cada sesión, no entran en la lista.

### Trabajar la cola

```bash
mnemosine review
```

Recorre uno por uno los borradores pendientes. De cada uno ves: identificador, fecha, **confianza de la IA**, descripción, referencia (serie, folio y UUID del CFDI cuando viene de una ingesta), el **razonamiento** del modelo, y la póliza completa renglón por renglón con cargos, abonos y su suma al pie.

Al final de cada borrador, estas teclas:

```text
[a]probar y contabilizar  [e]ditar y aprobar  [r]echazar  ENTER siguiente  [q] salir
```

Cuatro cosas que hay que saber antes de tocarlas:

- **`a` aprueba Y postea.** No hay un paso intermedio: la póliza se crea y entra al mayor en el mismo acto. Deshacerla después es `entry reverse` —o `bill void`, si el borrador venía de un CFDI recibido—, que deja el espejo y su rastro; no hay borrado.
- **`s` no aprueba.** Aquí `s`, `sí` y `y` no valen: el sistema te lo explica y vuelve a preguntar. Enter pasa al siguiente sin tocar el borrador. Si no viste el mensaje «Asiento … creado y contabilizado.», no aprobaste.
- **`r` pide el motivo.** Escríbelo bien: queda guardado y es lo que vas a leer dentro de tres meses cuando alguien pregunte por qué ese CFDI no está en el mayor. Después te ofrece sembrarlo como precedente.
- **Apruebas lo que viste, no una fila.** El sistema calcula la huella del contenido que se te mostró y la vuelve a comprobar al aprobar. Si el borrador cambió entremedias, la aprobación se aborta en vez de postear algo distinto de lo que juzgaste.

### Aprobar o rechazar por id

Lo mismo que hace el menú, para quien ya leyó el borrador o lo hace desde un script:

```bash
mnemosine draft show <id>                                    # léelo; al pie va su hash
mnemosine draft approve <id> --hash <hash> --yes             # lo contabiliza
mnemosine draft reject <id> --reason "Va en julio"           # lo rechaza, con su motivo
mnemosine draft approve --query "vendor=RENTAS SA confidence>=0.9" --dry-run   # sólo lista
```

- **El hash es tu sí a lo que leíste.** `draft approve` lo exige: uno por id, en el mismo orden. Si el borrador cambió después de que lo viste, sale con código 6 y no contabiliza nada; vuelve a leerlo con `draft show`.
- **Aprobar contabiliza**, con las mismas comprobaciones y a nombre de la misma persona que en `review`: tu sesión, o el correo de `--user`. Aprobar dos veces deja una sola póliza.
- **Con varios ids** se comprueban todos antes de contabilizar el primero. Si uno falla al contabilizarse, los anteriores quedan contabilizados, el comando los imprime y dice en cuál se detuvo.
- **`--query` sólo lista** los pendientes que coinciden, con su total y su hash: `vendor=` (nombre o RFC del emisor), `confidence` y `amount`, con `=`, `>=` o `<=`. No lleva ids, ni `--hash`, ni `--yes`.
- **Dos clases de borrador se quedan en `review`** y aquí se niegan con código 11: los que propone un motor del sistema (cierre, nómina, bajas de activo, conciliación) y el que daría de alta a un proveedor, porque ese sí se contesta en el menú.
- **El agente no puede** correr ninguno de los dos.

Por la API es lo mismo: `GET /v1/ai/drafts` da el `hash` de cada borrador, y `POST /v1/ai/drafts/:id/approve` lo acepta en el cuerpo. Con él, un borrador que cambió responde 409 y no contabiliza nada, y uno mal escrito responde 422. En esta versión es opcional: sin él no se compara nada.

### Lo que revisa la aprobación

Si el catálogo de cuentas cambió desde que se creó el borrador y ya no valida, `review` te lo dice con la lista de errores y lo deja pendiente en vez de tirarlo.

**Un borrador que viene de un CFDI recibido crea la factura del proveedor al aprobarlo** (#318). La ingesta liga el borrador al pre-registro de ese CFDI —lo hace el sistema, no el modelo— y `review` te muestra el UUID, el emisor, el método de pago y el total de la factura que va a nacer. Al aprobar, en una sola transacción, nacen la factura (`bills`, con su `cfdi_uuid` y su saldo), la póliza —con la factura como origen, igual que la de `bill inbox run`— y el pre-registro queda en `completed`, así que la bandeja ya no lo vuelve a contabilizar. La huella que apruebas incluye también el CFDI. La aprobación revisa el CFDI y tu póliza, una cosa tras otra. Si alguna falla, se revierte entera, el borrador sigue pendiente y el mensaje nombra la primera que falló; corregida ésa, puede aparecer la siguiente. Éstos son los motivos, en el orden en que se revisan:

- **el CFDI ya no está abierto**: ya se convirtió en factura (por la bandeja o por otro borrador del mismo CFDI), se rechazó en la bandeja, o no es una factura recibida. También pasa si cambia mientras apruebas. No hay nada que aprobar: recházalo con `r` en `mnemosine review`. Si lo que estuvo mal fue rechazar el CFDI en la bandeja, devuélvelo primero con `mnemosine bill inbox restore <id> --reason "..."` (abajo, el detalle);
- **sustituye a un gasto vivo**: el CFDI trae relación `04` con otro cuyo gasto sigue en los libros, directamente o a través de otros CFDI de la cadena. Anula ese gasto con `mnemosine bill void <gasto> --reason "..."` y vuelve a aprobar (abajo, el detalle);
- **otro lo sustituyó**: ya llegó del mismo proveedor una factura con relación `04` que lo nombra. Recházalo en la bandeja con `mnemosine bill inbox run <id> --action reject --reason "..."` (abajo, el detalle);
- **aplica un anticipo**: el CFDI trae relación `07`. Aplicar un anticipo a proveedor todavía no tiene puerta, así que espera;
- **viene en otra moneda y el despacho no ha elegido el tipo de cambio**: `received_cfdi_exchange_rate` está en `hold`, que es la respuesta por omisión. Se contesta con `mnemosine pending define received_cfdi_exchange_rate document_rate` o `published_rate` (abajo, el detalle);
- **el despacho eligió `document_rate` y el CFDI no declara TipoCambio, o declara 1**: no hay tipo con qué convertirlo. Pide al proveedor un CFDI que lo declare, o recházalo en la bandeja;
- **el despacho eligió `published_rate` y no hay tipo publicado para la fecha del CFDI**: captúralo con `mnemosine fx rate set` o descárgalo, y vuelve a aprobar;
- **el panel guarda una respuesta que el sistema no conoce** en `lineas_factura_desde` o en `proveedor_desconocido_al_aprobar`: el mensaje nombra la clave y las respuestas válidas; contéstala con `mnemosine pending define <clave>`;
- **la póliza no cuadra con el XML** en el total (abono a proveedores, o a bancos si es PUE pagado), el IVA trasladado, las retenciones o el subtotal menos descuento: el mensaje dice qué cifra y por cuánto. En libros mexicanos, donde el IVA se acredita al pagarse, se cuenta en `iva_pendiente_acreditar`, o en `iva_acreditable` si la póliza paga un PUE desde el banco. La tolerancia por cifra es `cfdi_tolerancia_cuadre` (un centavo por omisión); la diferencia nunca se mueve a otra cuenta. Corrige el borrador;
- **con `lineas_factura_desde = conceptos_cfdi`, tu póliza no reparte uno a uno con los conceptos del CFDI**: tantos cargos que no son impuesto como conceptos, y cada concepto, neto de su descuento, igual a un cargo distinto. Nada se prorratea: corrige el borrador o contesta `poliza`, la respuesta por omisión, con la que los renglones de la factura son esos cargos;
- **viene en otra moneda y tu póliza lo paga desde el banco**: el pago tiene el tipo de cambio de su propio día. Corrige el borrador para que abone al proveedor y registra el pago con `payment create`;
- **lo emitió la propia entidad**: es una venta, nunca un gasto. Recházalo con `r` en `mnemosine review`;
- **el emisor no está en tu catálogo de proveedores**: dalo de alta con `mnemosine vendor create '<razón social>' --tax-id <RFC>` y vuelve a aprobar. Si tu despacho respondió `preguntar` en `proveedor_desconocido_al_aprobar`, `review` te pregunta «¿Dar de alta al proveedor X (RFC Y)? [s/N]»: con «s» nacen el proveedor, la factura y la póliza en la misma transacción; con «N» o sin terminal, se rechaza igual. Las aprobaciones sin persona (auto-posteo, políticas de aprobación, REST) nunca preguntan: rechazan.

Además, como cualquier borrador, pasa por la huella y el catálogo de cuentas que se explican arriba, y sólo se contabiliza en un periodo abierto.

**Si el CFDI viene en otra moneda** (MNE-001-894), la aprobación pregunta primero a la clave `received_cfdi_exchange_rate` del panel, igual que `bill inbox run`, las rutas REST de la bandeja y una regla en modo automático. Con `hold`, que es la respuesta por omisión, nada se contabiliza: la aprobación se revierte, el borrador sigue pendiente y el mensaje dice la moneda del CFDI, su tipo de cambio y cómo elige el despacho, con `mnemosine pending define received_cfdi_exchange_rate document_rate` (el TipoCambio del propio CFDI) o `published_rate` (el que publicó la fuente de `fuente_tipo_cambio` para la fecha del CFDI; si ese día no tiene tipo publicado, el CFDI espera y el mensaje nombra `mnemosine fx rate set`). Con cualquiera de las dos, el borrador se escribe y se aprueba **con las cifras del CFDI en su moneda** y abonando al proveedor: 1,000.00 + 160.00 = 1,160.00 USD. Al contabilizar, cada renglón se convierte —a 18.50 son 18,500.00 de gasto, 2,960.00 de IVA y 21,460.00 al proveedor— y guarda su importe en dólares y el tipo de cambio; la factura queda en USD con ese tipo. Un borrador que paga ese CFDI desde el banco se rechaza: el pago tiene el tipo de cambio de su propio día, así que se registra con `payment create`, que lo convierte y manda la diferencia a utilidad o pérdida cambiaria.

**Si el CFDI sustituye a otro o aplica un anticipo** (MNE-001-999), la aprobación también se detiene, igual que `bill inbox run`, las rutas REST de la bandeja y una regla en modo automático. Una factura recibida con relación `04` cuyo CFDI sustituido sigue como gasto vivo en los libros sería la misma compra dos veces: con un gasto de 1,160.00 ya registrado, quedarían 2,320.00 por pagar. El mensaje nombra los dos CFDI y el gasto; se anula con `mnemosine bill void <gasto> --reason "..."` y se aprueba de nuevo. Si el CFDI sustituido nunca entró a los libros, o su gasto ya está anulado, se contabiliza normal. Una factura con relación `07` aplica un anticipo ya pagado y espera en la bandeja: aplicar un anticipo a proveedor todavía no tiene puerta.

**Si el CFDI fue sustituido por otro** (MNE-001-1027), también se detiene mientras siga en la bandeja sin contabilizar: cuando ya llegó del mismo proveedor una factura con relación `04` que lo nombra, la compra es la del sustituto, contabilizado o no, y el original queda cancelado ante el SAT. Con las dos de 1,160.00 en la bandeja, antes quedaban 2,320.00 por pagar; ahora el original espera y el mensaje nombra el UUID que lo sustituye. Se rechaza con `mnemosine bill inbox run <id> --action reject --reason "..."`. Si el que sobra es el sustituto, se rechaza ése y el original se corre de nuevo.

**Si anulas un gasto que entró por la bandeja** (MNE-001-1011), su CFDI deja de verse `completed`: vuelve a la bandeja en `draft` y `needs_review`, con un motivo que nombra el gasto anulado, y queda una fila de auditoría con el motivo de la anulación. Ninguna puerta lo contabiliza otra vez por su cuenta: ni el mismo XML subido de nuevo, ni `--retry`, ni un lote, ni las rutas REST. Si se anuló por error, una persona lo vuelve a procesar por su id y con su motivo, `mnemosine bill inbox run <id> --reason "..."`: nace un gasto nuevo con su póliza, una sola vez, y otra fila de auditoría nombra el gasto anulado, el nuevo y el motivo. `bill inbox run --bulk` lo salta. Si el SAT reporta el CFDI cancelado, no se vuelve a ofrecer: al anular queda `rejected`, y volver a procesarlo se niega.

**Si rechazaste un CFDI por error** (MNE-001-1249), una persona lo devuelve a la bandeja con `mnemosine bill inbox restore <id> --reason "..."`; los rechazados se ven con `mnemosine bill inbox list --status rejected`. Queda otra vez por decidir, en `draft` y `needs_review`: nada se contabiliza, y ningún lote programado ni regla automática lo toma. Si pedía aprobación, la pide de nuevo, aunque ya se la hubieran dado antes de rechazarlo. Sus notas conservan el rechazo, y la bitácora guarda quién lo devolvió, por qué y cómo estaba. Se niega si el SAT lo reporta cancelado, si ya está en los libros o si no está rechazado, así que hacerlo dos veces no hace nada. El agente no puede usarla.

### Lo que conviene mirar antes de aprobar

La pantalla de revisión no trae el CFDI al lado —eso está pendiente—, así que para un borrador que no te cuadre, la referencia trae el UUID y con él, en otra terminal:

```bash
mnemosine cfdi show <uuid>
mnemosine cfdi explain <uuid>
```

`cfdi explain` es la mejor herramienta del producto para esto: reconstruye **por qué** el documento se registró como se registró —el caso, los hechos y las decisiones que el clasificador dejó anotadas—. Es material de papel de trabajo: es lo que enseñas cuando alguien pregunta por qué una cuenta quedó donde quedó.

Y para una póliza ya posteada, las siete reglas NIF sin escribir nada:

```bash
mnemosine entry check --entry <numero>
```

### Sobre las compuertas de confirmación

Cuando salgas de `review` y trabajes con `entry post`, `invoice issue`, `payment create` o `bill approve`, vas a ver un `[s/N]`. **Ahí valen `s`, `si`, `sí`, `y` y `yes`.** Con `n` o Enter se cancela. Si escribes otra cosa, el comando dice que no te entendió y vuelve a preguntar una vez.

---

## Corregirlo y enseñarle

Aquí está la parte que más cambia la relación con el agente, y la que menos se descubre sola.

**Rechazar un borrador, por sí solo, no le enseña nada.** El motivo que escribes se guarda junto al borrador y ahí se queda, salvo que aceptes sembrarlo como precedente cuando `review` te lo ofrece. El modelo *puede* ir a leerlo si en una conversación decide consultar los rechazados, pero eso es una lectura opcional, no un ciclo de aprendizaje. Si rechazas catorce facturas del mismo proveedor por la misma razón, el mes que viene te va a proponer lo mismo catorce veces.

Lo que sí entra al conocimiento permanente del agente son los **precedentes**. Se siembran a mano:

```bash
mnemosine memory teach "facturas de Telmex" "van a 6130 Servicios, no a 6110"
mnemosine memory teach "consumos en restaurante" "8.5% deducible; el resto a gastos no deducibles" --topic gastos
```

Y se administran:

```bash
mnemosine memory                       # los precedentes vigentes del despacho
mnemosine memory --search restaurante
mnemosine memory correct <id> "<respuesta nueva>"   # la anterior queda en el historial
mnemosine memory retire <id>                        # deja de usarse; no se borra
mnemosine memory restore <id>
```

Los precedentes vigentes se inyectan en el contexto de **todas** las sesiones futuras, automáticamente. Por eso son controlables: se corrigen, se retiran y se restauran, y cada cambio deja historial. Es la única palanca de aprendizaje real que tienes hoy, y por eso la regla práctica es corta: **cada vez que rechaces un borrador por un criterio que se va a repetir, siembra el criterio con `memory teach` en el mismo momento.** Son dos comandos en lugar de uno, y es la diferencia entre corregir una vez y corregir cada mes.

---

## Contestar sus preguntas

Cuando el agente no sabe, la respuesta correcta es que pregunte, no que adivine. Esas preguntas se acumulan:

```bash
mnemosine question list
mnemosine question answer            # recorre la cola pendiente, una por una
mnemosine question answer <id> "<respuesta>"
mnemosine question answer <id> 2     # cuando la pregunta trae opciones numeradas
```

**Cada respuesta se guarda como precedente.** Eso es lo que la distingue de contestar por chat: contestar en el chat resuelve el turno; contestar una pregunta resuelve el criterio, y el criterio viaja a todas las sesiones siguientes y se ve en `mnemosine memory`.

`question list` sí tiene el contrato de salida completo (`--format`, `-o`, `--fields`, `-q`), así que la cola de preguntas sí se puede volcar a CSV o a JSON para repartirla en el despacho.

---

## El panel de decisiones: `pending`

Hay bifurcaciones que el sistema no puede resolver por su cuenta porque no son técnicas sino de criterio del despacho: desde qué monto se capitaliza un activo, qué se hace con un CFDI de un periodo ya cerrado, cuánta diferencia entre un REP y el pago registrado sigue siendo redondeo. Todas viven en un solo lugar:

```bash
mnemosine pending          # trabajo por resolver + decisiones por definir
mnemosine pending -v       # con impacto, opciones y por qué esa omisión
mnemosine pending -a       # incluidas las ya resueltas y las descartadas
```

La propiedad importante: **el sistema nunca se bloquea por falta de definición.** Mientras nadie conteste, se opera con la omisión declarada y la pregunta queda visible con la leyenda «operando con: <valor>». No hay pantallas que se atoren esperando una política.

Definir, descartar y reabrir:

```bash
mnemosine pending define umbral_capitalizacion_mxn 15000 -n "acuerdo con el cliente, junta de marzo"
mnemosine pending define politica_restaurantes        # sin valor: pregunta y muestra las opciones
mnemosine pending dismiss tratamiento_ieps            # no aplica a este despacho
mnemosine pending reopen rep_tolerancia_importe       # la política cambió
```

La nota (`-n`) no es decorativa: es lo que explica, meses después, por qué el umbral es el que es.

**Un truco que vale la pena conocer.** El panel de `pending -v` te da impacto, opciones, por qué se pregunta, qué hace el sistema con cada respuesta, qué pasa si la dejas abierta y, donde la hay, una **vista previa contra tus propios datos** («con un umbral de 20,000 te habría interrumpido 8 veces el año pasado; con 50,000, dos»). El asistente recorre lo mismo pregunta por pregunta:

```bash
mnemosine init --section policies
```

El día del alta esa vista previa sale vacía, porque todavía no hay historia que mirar. **Vuelve a correrla a los dos o tres meses**, cuando ya ingeriste un par de cierres: ahí es cuando de verdad sirve, y ahí es cuando las decisiones que tomaste a ciegas el primer día se pueden revisar con datos.

---

## La escalera de autonomía: apagado, sombra, encendido

La decisión `ingest_auto_post` es la que responde a «¿puede este sistema contabilizar una factura sin que yo la vea?». Tiene tres peldaños, y el de en medio es el que hace que la pregunta tenga respuesta seria.

| Valor | Qué pasa |
|---|---|
| `off` (omisión) | Todo queda en borrador. Nada llega al mayor sin que alguien apruebe. |
| `shadow` (sombra) | Las compuertas corren **completas**, el veredicto se anota, y **nada se postea**. |
| `on` | Postea solo cuando la confianza, el importe y el proveedor pasan los umbrales. |

### Qué es la sombra, en términos de despacho

La sombra es un **período de prueba con expediente**. Por cada CFDI que entra, el sistema decide, en silencio, si lo habría contabilizado solo y con qué umbrales; anota esa opinión; y después deja que tú decidas como siempre. Al cabo de unas semanas tienes lo único que permite responder la pregunta con honestidad: **la lista de veces en que la máquina y la persona coincidieron, y las veces en que no.**

No es una simulación aparte. El modo real y el modo sombra usan el mismo evaluador, precisamente para que la sombra no acabe midiendo un clasificador que no existe. Y la opinión se escribe una sola vez por documento, con los umbrales que estaban vigentes ese día: un veredicto sin sus supuestos no se puede auditar seis meses después.

Encenderla:

```bash
mnemosine pending define ingest_auto_post shadow -n "medimos un trimestre antes de decidir"
```

### Por qué encender no es un interruptor

Contestar `on` no basta con teclearlo. El sistema comprueba la evidencia acumulada y **rechaza la respuesta** si no llega. El piso está en código y dice cuánto falta:

- al menos **7 días distintos** con veredictos,
- al menos **10 veredictos** que una persona haya decidido después,
- al menos **90 % de acuerdo** entre lo que la sombra habría hecho y lo que la persona hizo.

Son piso, no configuración: un despacho puede medir más tiempo, nunca menos. Y el acuerdo se mide contra el **juicio humano**: lo que se aprobó por umbral o por política no cuenta en el denominador, porque comparar la máquina contra sí misma no prueba nada.

Hay un segundo piso, de importe: aunque el despacho configure un tope más alto, **ningún asiento por encima de 50,000 en la moneda funcional se postea sin humano**. La configuración se combina con el piso tomando siempre el menor de los dos.

### Ver la evidencia antes de decidir

```bash
mnemosine ai stats
```

Su última línea, en cuanto hay veredictos, es la evidencia que `on` exige: los veredictos de la sombra, sus días y el acuerdo, junto a los pisos. La tabla es otra lectura, y no abre la compuerta: la aprobación **de una persona** por **bucket de confianza** y el **delta** entre lo que el modelo creyó y lo que la persona confirmó. Lo que contabilizó el umbral, lo que aprobó una política y lo que rechazó el sistema salen aparte y no entran a la tasa. Un delta positivo grande significa que el modelo se cree más de lo que acierta, y es la señal de no encender todavía. También trae cuánto de la cola sigue pasando por un humano, el costo de la ingesta y el costo por borrador, la duración de las llamadas, y el conteo de eventos —documentos marcados como sospechosos, correcciones de fundamentación, cambios de proveedor por fallo—.

Admite el contrato de salida completo, así que se puede archivar:

```bash
mnemosine ai stats --format csv -o evidencia/2026-08-calibracion.csv
```

### Cuando ya está encendido

Encender el auto-posteo y subir su tope son del **panel**. El archivo del operador y la bandera de la corrida sólo pueden pedir **más cuidado**: apagarlo, bajar el tope (también cuando el panel no se ha contestado y rige la omisión de 10,000 pesos) o subir la confianza mínima por encima de 0.95. Si piden menos cuidado, no cuentan, y `ingest` avisa qué pidieron y qué rige.

```bash
mnemosine ingest ./cfdis/*.xml --auto-post --min-confidence 0.97 --max-amount 8000
mnemosine ingest ./cfdis/*.xml --no-auto-post     # apaga el auto-posteo para esta corrida
```

Y cada póliza que llegó al mayor sin humano lo dice en sus notas de revisión, con la **fuente** del umbral que la dejó pasar. «Lo encendió la política del despacho» y «lo encendió un archivo local de esta máquina» son responsabilidades distintas, y meses después la diferencia importa.

El modo sombra, en cambio, sólo lo enciende el panel: no hay bandera ni archivo que lo active. Medir es una decisión del despacho, no un ajuste de corrida.

---

## Cuánto cuesta

El agente consume tokens y los tokens se pagan. Hay dos miradas.

```bash
mnemosine usage
mnemosine usage --since 30d --by day
mnemosine usage --by model
mnemosine usage --by session
```

Sale del registro local: no hace llamadas a la API. El propio comando lo etiqueta como **estimación local, no facturación**, y arrastra la fecha de la tabla de precios con la que calculó; los modelos cuyo precio no conoce salen marcados en vez de descartarse en silencio. Los importes son en dólares.

Y un tope, si lo quieres, en la sección `budget` de `mnemosine.config.json` (`daily_usd`, `monthly_usd`, `on_exceed`). Se aplica en el punto donde nace toda sesión, así que lo heredan el chat, la ingesta, los trabajos programados y el asistente sin código propio. Dos detalles que conviene conocer: en una corrida **desatendida** el comportamiento por omisión al excederse es **bloquear** —en una corrida sin nadie mirando, «sólo avisa» significa que no hay tope—, y si el gasto no se puede consultar, en modo aviso se abre diciéndolo y en modo bloqueo la sesión no arranca. Un tope que no puede medirse no finge que midió.

Lo que **no** hay hoy: el resumen que imprime `ingest` al terminar no incluye el costo de la corrida, aunque el número se calculó y se guardó. Para verlo hay que ir a `usage` o a `ai stats`.

---

## Lo que el agente no hace hoy

Esta lista existe para que no la descubras en un cierre.

- **No conduce el cierre de mes.** Sabe qué periodo toca y qué le falta —incluidas las colas de la IA: borradores esperando revisión, que bloquean el cierre por cualquier puerta, preguntas sin contestar, operaciones encoladas— y te lo puede decir. Pero `mnemosine close` está declarado irreversible y por construcción no puede ser una herramienta suya. El cierre lo teclea una persona. Ver [[Manual-El-cierre-de-mes]].
- **No aprende de tus rechazos.** Ya está dicho arriba: el ciclo de aprendizaje pasa por `question answer` y `memory teach` (o por el precedente que `review` te ofrece sembrar), no por el motivo del rechazo.
- **No recuerda una sesión en otra.** `--continue` y `--resume` le devuelven los turnos de esa sesión, no los de las demás: ésas las busca cuando las necesita.
- **Nadie aprueba en lote lo que no leyó.** `review` es una cola primero-en-entrar, completa y sin filtro. `draft approve` acepta varios ids, pero pide el hash de cada uno: con 200 borradores siguen siendo 200 lecturas.
- **La pantalla de revisión no trae el comprobante al lado.** Hay que copiar el UUID y consultarlo aparte.
- **`draft list` no filtra ni ordena por importe.** Enseña el total y lo da en JSON; el orden por materialidad lo pones tú fuera.
- **No timbra, no cancela ante el SAT, no presenta declaraciones y no mueve dinero.** Nada de eso es una herramienta suya, ni puede serlo.

Cada uno de estos huecos está registrado con su evidencia en [[Auditorias]] y priorizado en [[Hoja-de-ruta]].

---

## Una rutina que funciona

**Cada día que llegan comprobantes**

```bash
mnemosine entity use <RFC del cliente>
mnemosine ingest ./cfdis/*.xml
mnemosine question answer      # primero las preguntas: sus respuestas son criterio
mnemosine review               # después la cola de borradores
```

Contestar antes de revisar no es capricho: la respuesta se vuelve precedente y mejora lo que el agente proponga en las siguientes corridas.

**Cada semana**

```bash
mnemosine pending              # qué hay por resolver y qué decisiones siguen abiertas
mnemosine memory               # ¿los precedentes vigentes siguen siendo el criterio del despacho?
mnemosine usage --since 7d
```

**Cada mes, antes de cerrar**

```bash
mnemosine draft list                  # que la cola quede en cero
mnemosine ledger stale-draft list --days 7
mnemosine ai stats                    # la evidencia, si estás midiendo en sombra
```

---

## Para seguir

- [[Manual-El-dia-a-dia]] — la captura y el posteo manual, que es lo que rodea a todo esto.
- [[Manual-El-cierre-de-mes]] — el cierre, que el agente prepara y una persona firma.
- [[Manual-Reportes-y-entregables]] — lo que sale hacia el cliente.
- [[El-agente-y-sus-limites]] — el mecanismo: las dos bandejas, el suelo inamovible, cómo se mide el clasificador.
- [[Proveedores-de-modelo]] — qué modelo responde y dónde vive la llave.
- [[El-tablero-y-los-criterios]] — cómo se verifica cada afirmación de esta página.
