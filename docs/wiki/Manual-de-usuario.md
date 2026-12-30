# Manual de usuario

Esta es la puerta del manual. Las otras dos páginas son recorridos completos: [[Manual-Primer-cliente]] lleva de la nada al primer asiento contabilizado, y [[Manual-El-dia-a-dia]] cubre el trabajo de todos los días. Esta página existe para que sepas cuál de las dos abrir, y para explicarte las cuatro cosas que hay que entender **antes** de teclear nada.

Si lo que buscas es instalar el sistema —Node, PostgreSQL, el `.env`, las migraciones—, eso no está aquí: está en [[Puesta-en-marcha]]. Este manual empieza cuando `mnemosine doctor` ya te contesta.

---

## Para quién es

Para el contador. Da por hecho que sabes contabilidad y fiscal mexicano: qué es una póliza, qué es un cargo y qué un abono, qué es la balanza de comprobación, qué diferencia hay entre PUE y PPD y por qué el IVA de una factura PPD no se acredita hasta que se paga. Nada de eso se explica aquí.

Lo que **no** da por hecho es que sepas de terminales. No hace falta saber git, ni programar, ni entender qué es una variable de entorno. Los comandos de este manual se copian y se pegan.

Lo que sí necesitas antes de empezar:

- Una terminal abierta en la carpeta donde está instalado mnemosine.
- Que alguien haya hecho ya la instalación de [[Puesta-en-marcha]]: base de datos arriba, migraciones corridas, `.env` escrito.

Compruébalo con una sola línea:

```bash
npm run mnemosine -- doctor
```

Si ninguna comprobación sale en rojo, estás listo. Si alguna sale en rojo, `doctor` te dice exactamente qué hacer y en qué orden; ese comando es el mejor del sistema y vale la pena aprendérselo. Volveremos a él cada vez que algo falle.

---

## Cómo se teclea un comando

mnemosine **no se instala como un comando del sistema**. Si escribes `mnemosine doctor` a secas, la terminal te va a contestar `command not found`. Esto importa, porque los propios mensajes del programa te van a decir cosas como «Run: `mnemosine init`» o «→ `mnemosine doctor`», y no se pueden teclear tal cual.

La forma real de invocarlo es siempre ésta:

```bash
npm run mnemosine -- <lo que diga el manual>
```

El `--` es obligatorio. Sin él, `npm` se queda con las banderas en vez de pasárselas al programa. Ejemplo completo, para que quede fijo:

```bash
npm run mnemosine -- report trial-balance show --period 2026-08
```

**Regla de lectura para todo el manual:** cuando veas escrito `mnemosine algo`, tecleas `npm run mnemosine -- algo`. En los bloques de código ya está puesto de la forma correcta; puedes copiarlos sin pensar.

---

## Las cuatro convenciones

### 1. Inquilino y entidad no son lo mismo

Son los dos niveles del sistema y se confunden con facilidad porque en español a los dos les diríamos «cliente».

**El inquilino (*tenant*)** es el despacho. Es quien tiene la instalación. Si eres un contador independiente, el inquilino eres tú. Casi nunca lo vas a nombrar: se toma de la configuración.

**La entidad** es cada empresa a la que le llevas los libros: una razón social, con su RFC, su catálogo de cuentas, su ejercicio fiscal y su mayor. Un despacho con cuarenta clientes tiene cuarenta entidades dentro del mismo inquilino, y los libros de una jamás se mezclan con los de otra: el aislamiento está en la base de datos, no en el programa ([[Aislamiento-multi-inquilino]]).

Casi todo comando trabaja sobre **una** entidad. Por eso lo primero que se hace en una sesión de trabajo es fijar cuál:

```bash
npm run mnemosine -- entity use ACO850101AB1
```

A partir de ahí, todos los comandos operan sobre esa empresa hasta que la cambies. Para saber sobre cuál estás parado —y, lo que es mejor, **por qué**:

```bash
npm run mnemosine -- entity show
```

Te dice el nombre de la entidad y de dónde salió la selección: si la fijaste tú con `entity use`, si viene de una bandera, o si es la única activa. Es la primera cosa que hay que mirar cuando un número no cuadra: puede que estés en los libros del cliente equivocado.

Y hay una tercera palabra que **no** significa ninguna de las dos: `mnemosine customer` (alias `cliente`) es el maestro de clientes de la entidad activa, es decir, los clientes de tu cliente, los de cuentas por cobrar. `mnemosine cliente listar` no lista las empresas del despacho.

### 2. Los comandos tienen alias en español

Casi todo comando se puede teclear en español y funciona igual:

```bash
npm run mnemosine -- poliza contabilizar P-0042
npm run mnemosine -- reporte balanza ver --period 2026-08
npm run mnemosine -- factura-proveedor aprobar F-1234
```

El vocabulario contable de los alias es el correcto: `balanza`, `mayor`, `auxiliar`, `resultados`, `póliza` (escrito `poliza`, sin acento), `ejercicio`, `contabilizar`, `antiguedad-cobrar`. Quien los escribió sabe contabilidad mexicana.

Dicho eso, hay que ser claro sobre tres límites, porque encontrarlos a ciegas cuesta media mañana:

- **No todo alias es de primer nivel.** Una palabra que el programa no reconoce se rechaza, con sugerencias:

  ```
  error: no existe el comando «balanza»
  (¿Querías decir e-accounting balanza o report balanza?)
  ```

  `balanza` sí existe, pero vive dentro de la familia de reportes (`report balanza show`), no suelta en la raíz.

- **No todas las familias tienen alias completos.** Casi todos los subcomandos de `approvals`, `jobs` y `skills` se teclean en inglés.

- **Los encabezados de las tablas están en inglés.** La ayuda y los mensajes salen en español, salvo algunos que aún no están traducidos. La balanza sale con columnas `account_code`, `debit_total`, `credit_total`, `final_balance` sobre nombres de cuenta en español. La equivalencia de términos está en [[Glosario]].

Una consecuencia práctica: si vas a entregarle la balanza a un cliente, la vas a tener que renombrar las columnas en Excel. Exporta a CSV (ver [[Manual-El-dia-a-dia]]) y hazlo ahí, no a mano en la terminal.

### 3. La IA propone y tú dispones

Éste es el principio del que cuelga todo el diseño, y conviene entenderlo antes de usar el sistema, no después.

El agente **no puede escribir en el mayor**. Nunca. Cuando ingestas los CFDI del mes, la IA no contabiliza: crea **borradores** (`ai_drafts`), que son propuestas de póliza con su razonamiento y su nivel de confianza. Un borrador no mueve un solo saldo. Se convierte en póliza contabilizada únicamente cuando una persona lo aprueba, y la aprobación queda amarrada al contenido exacto que esa persona vio en pantalla: si el borrador cambia entre que lo lees y que lo apruebas, la aprobación se cancela sola.

Lo mismo pasa con todo lo que sale al mundo exterior —timbrar, enviar, pagar—: se encola y espera a un humano.

Esto tiene una consecuencia que hay que decir sin rodeos: **revisar es tu trabajo, no un trámite.** El sistema está construido sobre la idea de que alguien mira cada propuesta. Si apruebas en automático, el diseño entero deja de protegerte. Por eso [[Manual-El-dia-a-dia]] le dedica su sección más larga a la revisión, y por eso vale la pena leerla completa antes de la primera ingesta de verdad.

Los límites del agente y por qué viven en código y no en configuración están explicados en [[El-agente-y-sus-limites]].

### 4. Cuando el sistema te pregunta, contesta `s` o `n`

Todo acto que toca el mayor te pide confirmación antes de hacerlo. La pregunta se ve así:

```
¿Contabilizar P-0042 (18,500.00) en el mayor? Esto no se puede deshacer. [s/N]
```

Dice el folio, dice el importe, y avisa que no se deshace. Está bien hecho. Pero hay que memorizar dos cosas:

**Para decir que sí, escribe `s`, `si`, `sí`, `y` o `yes`.** Valen igual en todos los comandos. La excepción es la cola de `review`, que no es una pregunta de sí o no: ahí se aprueba con `a`.

**Para decir que no, escribe `n` o Enter.** Si escribes otra cosa —`salir`, por ejemplo—, el comando dice que no te entendió y vuelve a preguntar una vez; si tampoco entiende la segunda, cancela sin tocar nada.

Y si prefieres ver el efecto antes de decidir, casi todos esos comandos aceptan `--dry-run`, que calcula y muestra lo que pasaría sin escribir nada.

---

## El mapa de tareas

### Quiero dar de alta un cliente nuevo

**[[Manual-Primer-cliente]]** — de la nada al primer asiento contabilizado: crear la entidad con su RFC, abrir el ejercicio y los periodos, revisar el catálogo de cuentas, mapear el agrupador del SAT, capturar los saldos iniciales y comprobar que todo quedó bien antes de empezar a operar.

### Quiero contabilizar mis CFDI del mes

**[[Manual-El-dia-a-dia]] → «Recibir los CFDI y contabilizarlos»** — cómo se ingestan los XML, qué hace cada una de las tres capas (reglas, IA, umbrales) y qué esperar de la corrida.

### Quiero revisar lo que propuso la IA

**[[Manual-El-dia-a-dia]] → «Revisar los borradores»** — la sección más importante del manual. Qué ves en pantalla, qué hace cada tecla, qué mirar antes de aprobar y cuáles son las trampas de la cola de revisión.

### Quiero capturar una factura que no llegó por CFDI

**[[Manual-El-dia-a-dia]] → «Capturar a mano»** — facturas de proveedor, facturas de cliente y pólizas manuales. Cuidado especial ahí: el IVA es una tasa en las facturas de cliente (`tax-rate=16`) y un monto en las de proveedor (`tax-amount=160`).

### Quiero facturar y cobrar

**[[Manual-El-dia-a-dia]] → «Facturar a un cliente» y «Registrar cobros y pagos»**. Con una advertencia que hay que leer antes: **mnemosine no timbra**. `mnemosine invoice issue` (alias `emitir`) contabiliza la factura en el mayor —cargo a clientes, abono a ingresos y al IVA— pero no la manda al PAC ni genera el CFDI. El timbrado se sigue haciendo en el portal de tu PAC, a mano. El alias español `emitir` es engañoso justamente por esto.

### Quiero saber cómo va el mes

**[[Manual-El-dia-a-dia]] → «Consultar cómo va el mes»** — balanza, auxiliar de una cuenta, saldo por periodo, pólizas del mes, borradores que llevan mucho sin resolverse, y la lista de lo que le falta al periodo para poder cerrarse.

### Quiero entregarle sus estados al cliente

**[[Manual-El-dia-a-dia]] → «Consultar cómo va el mes»**, apartado de exportación. Los reportes salen a CSV, TSV, JSON o Markdown con `--format` y `-o`, y el balance general y el estado de resultados se comparan con otro periodo con `--compare`. Lo que **no** hay hoy: PDF, Excel, ni un comando que arme el paquete completo. Es un comando por reporte, y el formato final se le da en Excel.

### Algo falló y no entiendo el mensaje

Una sola línea, siempre la misma:

```bash
npm run mnemosine -- doctor
```

Cuando la base de datos no responde, los demás comandos muestran el error de PostgreSQL y te mandan aquí:

```
No se pudo llegar a la base al resolver la entidad activa (1ddac7ab-1f0d-42a2-8e21-6387fd1789bb): connect ECONNREFUSED 127.0.0.1:5432
  → mnemosine doctor   (y revisa DATABASE_URL en .env)
La entidad fijada se conservó.
```

El problema no es la empresa que tienes fijada: es la conexión. Cuando veas cualquier mensaje que mencione `role`, `connection`, `postgres` o `timeout`, corre `doctor` y sigue lo que diga.

El catálogo de fallos frecuentes y su remedio está en [[Solucion-de-problemas]].

---

## Lo que hoy no se puede hacer desde la terminal

Un manual que promete un paso que no existe es peor que no tener manual. Ésta es la lista completa de lo que un despacho espera y hoy **no** está, con lo que se usa en su lugar. Cada una está explicada en su sitio dentro de las otras dos páginas.

| Lo que buscas | Estado hoy | Con qué se sustituye |
|---|---|---|
| Descarga masiva de CFDI probada contra el SAT real | `mnemosine sat download` existe y sólo se ha probado contra un simulador | Pedir un periodo corto y compararlo con el portal; o bajar el ZIP del portal e ingerirlo con `ingest --kind zip` |
| Timbrar un CFDI | No existe | Timbrar en el portal del PAC. `invoice issue` sólo contabiliza |
| Cancelar un CFDI ante el SAT | No existe | Cancelar en el PAC, después `cfdi status show <uuid> --refresh` e `invoice void <folio> --reason "CFDI cancelado, acuse ..."` |
| Emitir el REP (complemento de pago) | No existe | Emitirlo en el PAC. `rep missing list` sí te dice cuáles faltan |
| Presentar el Anexo 24 o la DIOT | `e-accounting` y `diot` los arman; no los envían. El catálogo y la balanza se sellan aquí sólo si el despacho lo decide en el panel | Presentar en el Buzón Tributario o el portal del SAT |
| Migrar desde CONTPAQi o Aspel con `onboard` | Sólo hay adaptador de Contalink | `opening-balance import` con la balanza XML del Anexo 24 que exporta el sistema anterior, o los saldos a mano como póliza |
| Programar pagos | No existe, y el sistema lo dice: no habla con ningún banco | `payment create` registra dinero que **ya salió**, no lo manda |
| Estados financieros en PDF o Excel | No existe | `--format csv -o archivo.csv` y darles formato en Excel |

**El cierre duro de fin de ejercicio necesita sus cuentas puente.** Si el catálogo de la entidad no tiene las cuentas 3900 y 3200 marcadas como cuentas de sistema —cosa que pasa cuando el catálogo se importó de otro sistema en vez de sembrarse—, `close --hard` de diciembre no puede barrer el resultado. Por omisión se detiene, revierte el cierre y nombra las cuentas de resultados que quedaron con saldo; qué tan estricto es lo fija la política `severidad_resultado_sin_barrer` del panel. Verifica esas dos cuentas antes de cerrar el ejercicio y te ahorras el rechazo.

---

## Qué leer ahora

- Si es tu primer cliente en el sistema: **[[Manual-Primer-cliente]]**.
- Si la empresa ya está dada de alta y quieres trabajar el mes: **[[Manual-El-dia-a-dia]]**.
- Si quieres el catálogo completo de lo que se puede teclear: [[Catalogo-de-comandos]].
- Si te encontraste un término que no reconoces: [[Glosario]].
