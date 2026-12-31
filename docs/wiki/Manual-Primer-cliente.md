# Manual: dar de alta el primer cliente

Esta página va de la nada al primer asiento contabilizado. Al terminarla vas a tener una empresa dada de alta con su RFC, su ejercicio fiscal abierto, su catálogo de cuentas revisado, sus saldos iniciales en el mayor y una póliza contabilizada de verdad.

Antes de empezar conviene haber leído las convenciones de [[Manual-de-usuario]]: sobre todo la diferencia entre inquilino y entidad, y qué se contesta a las confirmaciones.

**Recuerda cómo se teclea.** Donde el manual dice `mnemosine algo`, tú escribes:

```bash
npm run mnemosine -- algo
```

Los bloques de código de esta página ya vienen en la forma correcta.

**Cuánto se tarda.** Los pasos 1 a 4 son media hora. El paso 5 —el agrupador del SAT— es el trabajo pesado del alta y depende de cuántas cuentas tenga el catálogo del cliente; con un CSV preparado son minutos, sin él son horas. Los pasos 6 en adelante son otra media hora.

---

## Paso 0 · Comprobar que el sistema responde

**Qué quieres lograr.** Saber que la base de datos está arriba y el agente configurado, antes de invertir tiempo en capturar datos.

```bash
npm run mnemosine -- doctor
```

**Qué vas a ver.** Una lista de comprobaciones con su estado. Cuando algo falla, trae el remedio pegado:

```
Revisión de salud de Mnemosine

  ✘ Base de datos           sin conexión: role "postgres" does not exist
      → Revisa DATABASE_URL en .env y que PostgreSQL esté corriendo (docker compose up -d postgres)
  ✘ Proveedor del modelo    anthropic necesita ANTHROPIC_API_KEY y no está definida
      → Define ANTHROPIC_API_KEY en tu shell o en ~/.mnemosine/.env (se obtiene en https://platform.claude.com/settings/keys), o usa --provider ollama
  ⚠ Llave de cifrado        ENCRYPTION_KEY no está definida (se usa el valor por omisión del código)
      → openssl rand -hex 32  → ENCRYPTION_KEY en .env

  Hay fallas que impiden operar. Resuélvelas en el orden en que aparecen.
```

**Qué hacer si sale distinto.** Resuélvelo en el orden que dice, empezando por la base de datos: sin conexión no funciona absolutamente nada. La instalación completa está en [[Puesta-en-marcha]]; los fallos frecuentes, en [[Solucion-de-problemas]].

No sigas al paso 1 hasta que la línea `Base de datos` esté en verde. Todo lo que viene escribe en la base.

---

## Paso 1 · Crear la entidad

**Qué quieres lograr.** Dar de alta la razón social con su RFC. Este comando además siembra el catálogo de cuentas base, mapea los roles semánticos de cuentas y prepara el mapeo de nómina.

```bash
npm run mnemosine -- entity create "Aceros del Centro SA de CV" \
  --tax-id ACO850101AB1 \
  --country MX \
  --currency MXN \
  --chart auto
```

**Sobre `--chart`.** Acepta tres valores: `auto` (siembra el catálogo base si la entidad no tiene ninguno), `siempre` y `nunca`. Usa `auto` salvo que vayas a importar el catálogo completo del sistema anterior; en ese caso, `nunca`.

**Sobre el RFC.** Se acepta el de persona moral (12 caracteres) y el de persona física (13), con `Ñ` y `&`, que son los dos caracteres legales que rompen las validaciones mal hechas. Si el RFC te lo rechaza, revisa que no traiga espacios ni guiones.

**Sobre el idioma.** Cada entidad tiene el suyo: el que da a sus usuarios que no eligieron uno. Si no dices nada es el de su jurisdicción, español para una mexicana e inglés para una estadounidense. Para fijar otro, agrega `--language en-US` (o `es-MX`) aquí, o cámbialo después con `entity edit <entidad> --language <idioma>`; `--language auto` vuelve al de su jurisdicción. Lo que va al SAT sale siempre en español. `entity show` te dice cuál tiene y si alguien lo configuró. La terminal y el agente lo siguen mientras no elijas uno con `mnemosine lang`: ver [[Manual-Trabajar-con-el-agente]].

**Qué vas a ver.** Una confirmación con el nombre y el RFC de la entidad creada, las cuentas base sembradas, y una línea sugiriendo el siguiente paso:

```
  fíjala con: mnemosine entity use ACO850101AB1
```

**Qué hacer si sale distinto.** Si el error habla de un RFC duplicado, la entidad ya existe: sáltate al paso 2 y fíjala. Si menciona `role` o `connection`, es la base de datos, no tu comando; vuelve al paso 0.

**Lo que este comando NO hace, y es lo que más tropieza a la gente:** no crea el ejercicio fiscal. Si intentas contabilizar algo ahora mismo, vas a recibir «No hay un periodo fiscal abierto para la fecha de la póliza». Sigue al paso 3.

---

## Paso 2 · Fijar la entidad activa

**Qué quieres lograr.** Que los comandos siguientes trabajen sobre esta empresa sin tener que nombrarla cada vez. Si hay más de una dada de alta, `onboard`, `pending`, `ingest`, `drafts`, `review` y los comandos `sat` todavía no leen la entidad fijada: pásales `-e ACO850101AB1`.

```bash
npm run mnemosine -- entity use ACO850101AB1
```

Acepta el RFC, el identificador interno o un fragmento del nombre. Comprueba que quedó:

```bash
npm run mnemosine -- entity show
```

**Qué vas a ver.** Los datos de la entidad y, lo más útil, **de dónde salió la selección**: si la fijaste tú, si viene de una bandera de línea de comandos o de una variable de entorno, o si es la única entidad activa. Vale la pena acostumbrarse a correrlo al empezar el día.

**Qué hacer si sale distinto.** Si te dice que no se pudo llegar a la base al resolver la entidad activa, **no es un problema de selección**: es la conexión. Corre `doctor`, como dice el propio mensaje; la entidad fijada se conserva.

Para trabajar sobre otra empresa sin cambiar la fijada, todos los comandos aceptan `-e`:

```bash
npm run mnemosine -- report trial-balance show -e OTRO910202XY3 --period 2026-08
```

---

## Paso 3 · Abrir el ejercicio y los periodos

**Qué quieres lograr.** Que exista el calendario contable. Sin un periodo abierto que cubra la fecha de la póliza, no se puede contabilizar nada; y el mensaje de error que vas a recibir en algunos caminos no menciona este paso.

```bash
npm run mnemosine -- year create 2026
```

Crea el ejercicio, sus doce periodos mensuales y el de ajustes de cierre (el 13) de un golpe. Si la sociedad se constituyó durante el ejercicio, dilo antes con `mnemosine entity edit <entidad> --incorporated-on 2026-05-15` (o al darla de alta): el ejercicio empieza ese día y los meses anteriores no se crean (LGSM art. 8o.-A, CFF art. 11). Si quieres ver el calendario antes de escribirlo:

```bash
npm run mnemosine -- year create 2026 --dry-run
```

Revisa cómo quedaron:

```bash
npm run mnemosine -- period list
```

**Qué vas a ver.** Los trece periodos con su nombre, sus fechas y su estado.

Una advertencia de vocabulario: **los nombres de periodo se graban en inglés** —«January 2026», «February 2026»— porque se acuñan al crearlos y no se traducen al mostrarlos. Vas a verlos así en los reportes y en el alcance de cada consulta. No es configurable hoy.

Si necesitas capturar en un mes que todavía no está abierto:

```bash
npm run mnemosine -- period open 2026-09 --reason "captura anticipada de septiembre"
```

`period open` sólo abre periodos **futuros**; no reabre uno cerrado. Para eso está `period reopen`, que exige `--reason` y deja en la bitácora quién, por qué y el estado anterior; un cierre duro pide además `--force`, y un periodo bloqueado no se reabre nunca. Los detalles están en [[Manual-El-cierre-de-mes]].

**Qué hacer si sale distinto.** Si `year create` te dice que el ejercicio ya existe, corre `period list` y sigue. Si un comando posterior te contesta «No hay un periodo fiscal abierto para la fecha de la póliza», es este paso el que faltó.

---

## Paso 4 · Revisar el catálogo y los roles de cuenta

**Qué quieres lograr.** Que el catálogo tenga las cuentas que este cliente necesita, y —esto es lo que casi nadie sabe que existe— que los **roles semánticos** apunten a las cuentas correctas. Los roles son lo que lee el posteo automático: cuando aprueban una factura de proveedor, el sistema no adivina en qué cuenta va el IVA acreditable, lo busca por su rol.

Primero mira lo que sembró el alta:

```bash
npm run mnemosine -- account list --type expense
```

```bash
npm run mnemosine -- account role list
```

**Qué vas a ver.** En el segundo, cada rol (`banco`, `cxc`, `cxp`, `iva_acreditable`, `iva_trasladado`, `activo_fijo`, `anticipo_clientes`, `anticipo_proveedores`…) y la cuenta a la que apunta. Los que aparezcan sin cuenta son los que hay que resolver.

Para crear de un golpe las cuentas base que falten y mapear cada rol sin asignar:

```bash
npm run mnemosine -- account role seed
```

Ese comando **nunca pisa una decisión manual**: si ya mapeaste un rol a mano, lo respeta. Es seguro correrlo más de una vez.

Para apuntar un rol a la cuenta que este despacho usa:

```bash
npm run mnemosine -- account role set banco 1111 --note "chequera BBVA del cliente"
```

Y si necesitas una variante por contexto —por ejemplo, IVA acreditable al 16 % en una cuenta distinta del IVA al 8 %:

```bash
npm run mnemosine -- account role set iva_acreditable 1190 --qualifier tasa16
```

Para añadir cuentas propias del cliente:

```bash
npm run mnemosine -- account create 5110 "Papelería y artículos de oficina" \
  --type expense --normal-balance debit --parent 5100
```

Los tipos válidos son `asset`, `liability`, `equity`, `revenue`, `expense`, `contra_asset`, `contra_liability` y `contra_equity`. Si el tipo ya implica el saldo normal, puedes omitir `--normal-balance`. Con `--header` creas una cuenta de agrupación que no acepta movimientos.

**Qué hacer si sale distinto.** Si `account create` se queja de la cuenta padre, créala primero o quita `--parent`. Si `account role set` te dice que el rol no existe, corre `account role list` para ver la lista exacta: los nombres de rol están en español (`banco`, `cxc`, `cxp`) y no admiten sinónimos.

**Antes de seguir**, verifica que existan las cuentas **3900** (resumen de ingresos y gastos, cuenta puente del cierre) y **3200** (resultado de ejercicios anteriores) marcadas como cuentas de sistema. Si el catálogo se sembró con `--chart auto` ya están. Si lo importaste de otro sistema, puede que no, y en diciembre el cierre duro no va a poder barrer el resultado: por omisión se detiene y lo revierte, nombrando las cuentas que quedaron con saldo (la política `severidad_resultado_sin_barrer` fija qué tan estricto es). Se previene ahora, no en diciembre.

---

## Paso 5 · El agrupador del SAT (Anexo 24)

**Qué quieres lograr.** Asociar cada cuenta del catálogo con su código agrupador del SAT. Es el trabajo más pesado del alta de un cliente mexicano, y el mapeo es el que después alimenta el XML del catálogo y de la balanza que arma `e-accounting` (ver [[Manual-El-cierre-de-mes]]).

El formato del archivo es un CSV de dos columnas —código de cuenta y valor del agrupador—, una cuenta por línea, con coma o punto y coma como separador:

```
1100,101.01
1120,102.01
5100,601.01
```

Primero en seco, que no escribe nada:

```bash
npm run mnemosine -- account map import ./agrupador.csv --scheme sat-agrupador --dry-run
```

Si la vista previa cuadra, de verdad:

```bash
npm run mnemosine -- account map import ./agrupador.csv --scheme sat-agrupador
```

Revisa el resultado y mide la cobertura:

```bash
npm run mnemosine -- account map list --scheme sat-agrupador
```

```bash
npm run mnemosine -- account map check --scheme sat-agrupador --strict
```

**Qué vas a ver.** `account map check` es una compuerta de cobertura: lista las cuentas que todavía no tienen agrupador, dentro del alcance que fija la política `agrupador_alcance_de_la_compuerta` —por omisión, las cuentas con movimientos en el periodo—. Ya no mide por nivel de cuenta: `--level` se rechaza con código 2 y el mensaje te dice cómo cambiar la política. Con `--strict`, si encuentra algo, el comando termina con código de salida 4 —o sea, «encontré hallazgos», no «fallé»—, que es lo que permite meterlo en una automatización.

También puedes mapear una cuenta suelta:

```bash
npm run mnemosine -- account map set 5110 --scheme sat-agrupador --value 601.01
```

**Qué hacer si sale distinto.** Si la importación se queja de que el archivo no trae pares legibles, revisa que no tenga encabezado y que el separador sea coma o punto y coma. Si una cuenta del CSV no existe en el catálogo, resuélvela primero con `account create`: el mapeo no crea cuentas.

---

## Paso 6 · Los saldos iniciales

**Qué quieres lograr.** Meter en el mayor los saldos con los que el cliente llega, a la fecha de corte.

Hay cuatro caminos. Léelos antes de elegir.

### Camino A · Importar del sistema anterior (sólo Contalink)

```bash
npm run mnemosine -- onboard -p contalink \
  --cutoff 2025-12-31 \
  --from 2025-01-01 \
  --balance-account 3200 \
  --dry-run
```

Si el plan se ve bien, quita `--dry-run`. `--balance-account` es la cuenta donde se cuadra la diferencia si la balanza remota no suma cero; 3200 es la elección habitual.

**El saldo inicial llega como borrador**, no contabilizado: hay que aprobarlo con `mnemosine review` (ver [[Manual-El-dia-a-dia]]). Si quieres que se contabilice de inmediato, añade `--post`.

**Límite importante:** el único adaptador de `onboard` es `contalink`; no lo hay de CONTPAQi ni de Aspel, que son de donde viene la mayoría de los clientes de un despacho mexicano. Si el cliente viene de ahí, usa el camino D: esos sistemas exportan el catálogo y la balanza en los XML del Anexo 24, y eso es lo que lee `opening-balance import`. Y si escribes un proveedor que no existe, el error que vas a recibir puede ser un error de base de datos, no un «ese proveedor no existe»: la validación del nombre ocurre después de conectar.

### Camino B · Capturar los saldos como una póliza (el camino que siempre funciona)

Es una póliza normal, con tantos renglones como cuentas con saldo tenga el cliente. El formato de cada renglón es:

```
<cuenta>:<debit|credit>:<importe>[:descripción]
```

Cada renglón es `clave=valor` separado por **punto y coma**, como en `invoice` y `bill`. El lado se escribe `cargo=`/`abono=` o `debit=`/`credit=`: son la misma clave. El atajo posicional `1111:debit:250000.00:texto` se sigue aceptando.

```bash
npm run mnemosine -- entry create \
  --date 2025-12-31 \
  --type standard \
  --description "Saldos iniciales al 31/12/2025" \
  --line "account=1111;cargo=250000.00;description=Bancos" \
  --line "account=1120;cargo=480000.00;description=Clientes" \
  --line "account=2110;abono=310000.00;description=Proveedores" \
  --line "account=3200;abono=420000.00;description=Resultado de ejercicios anteriores"
```

Si son muchos renglones, `entry create` también acepta `--file <ruta>` con un documento JSON que lleva fecha, tipo, descripción y renglones.

Un detalle práctico: el importe se escribe con punto decimal y **sin separador de miles**. `12000.00`, no `12,000.00`.

### Camino C · Migrar el histórico completo, en dos tiempos

```bash
npm run mnemosine -- entry import polizas-2025.csv --layout csv
```

`entry import` **deja el lote escenificado sin tocar el mayor** y te devuelve su `batch_id`. Lo aplica la familia `batch`: se revisa, se valida, se ve el efecto y se contabiliza en una sola transacción —todos los renglones o ninguno—:

```bash
npm run mnemosine -- batch list --status staged
npm run mnemosine -- batch show <batch_id> --errors-only
npm run mnemosine -- batch check <batch_id>
npm run mnemosine -- batch post <batch_id> --dry-run
npm run mnemosine -- batch post <batch_id>
```

`batch post` se niega con un lote que no pasó `batch check`; `--partial` aplica los renglones válidos y deja los demás escenificados. Si el archivo venía mal, `batch reverse <batch_id> --reason "..."` refleja todas sus pólizas como una unidad. Los layouts de CONTPAQi, Aspel, IIF y pólizas del SAT están anunciados en la ayuda pero todavía sin lector: los formatos que sí lee son `csv` y `ndjson`.

También lee lo que escribe `entry export`, y conserva la referencia y el tipo de cada póliza (el estado no: un lote siempre se revisa y se aplica). El CSV admite saltos de línea dentro de una celda entre comillas y el punto y coma como separador. Un renglón con celdas de menos se niega con su número. Un tipo que sólo escribe el motor (`auto_invoice`, `payroll`, `closing`…) también se niega: si traes un histórico así, cambia esa columna a `standard`, `adjusting` o `correction` antes de cargarlo.

### Camino D · Desde los XML del Anexo 24 del sistema anterior (CONTPAQi, Aspel y cualquier otro)

Todo sistema contable mexicano exporta el catálogo (`CatalogoCuentas`) y la balanza (`BalanzaComprobacion`) que se le presentan al SAT. Con esos dos archivos, primero el catálogo, con los códigos y la jerarquía del despacho:

```bash
npm run mnemosine -- chart import ./migracion/catalogo.xml --dry-run
npm run mnemosine -- chart import ./migracion/catalogo.xml --yes
```

Y después la balanza del cierre anterior, que se contabiliza como la póliza de apertura **el día del corte, como saldo final del ejercicio anterior** (MNE-001-1216). La carga da de alta ese ejercicio cuando falta, y nace sellado: sus periodos en cierre duro, sin otro asiento que la apertura, y su saldo final arrastrado al primer mes. Así la balanza del Anexo 24 de enero declara como SaldoIni lo que el cliente presentó en diciembre, y como Debe y Haber sólo lo de enero. Si ese ejercicio ya tiene asientos de este sistema, la carga se niega (`APE-EJERCICIO-ANTERIOR-CON-MOVIMIENTOS`). Para cargarla otra vez, reabre antes diciembre con `period reopen` y anula la apertura anterior con su espejo al día del corte; sin eso se niega con `APE-EJERCICIO-ANTERIOR-SELLADO`. Una apertura cargada antes de este cambio sigue el primer día del ejercicio y no se toca. **Es irreversible**, así que siempre en seco primero; `--subledger` trae los documentos abiertos de clientes y proveedores, para que CxC y CxP nazcan documento a documento:

```bash
npm run mnemosine -- opening-balance import ./migracion/balanza-2025-12.xml --subledger ./migracion/documentos-abiertos.json --chart ./migracion/catalogo.xml --dry-run
npm run mnemosine -- opening-balance import ./migracion/balanza-2025-12.xml --subledger ./migracion/documentos-abiertos.json --chart ./migracion/catalogo.xml --yes
npm run mnemosine -- opening-balance check ./migracion/balanza-2025-12.xml --chart ./migracion/catalogo.xml
```

**El archivo de documentos abiertos** (`--subledger`) es un JSON: una lista con un objeto por documento que seguía abierto al corte, de clientes y de proveedores juntos. Cada objeto lleva:

| Campo | Obligatorio | Qué es |
|---|---|---|
| `cuenta` | sí | El `NumCta` de la cuenta de control tal como lo declara la balanza: `105-001`, `201-001`. |
| `documento` | sí | El folio de la factura: `A-123` de un cliente, `F-77` de un proveedor. |
| `contraparte` | sí | El nombre del cliente o del proveedor. |
| `fecha` | sí | Fecha del documento, `AAAA-MM-DD`. |
| `vencimiento` | no | `AAAA-MM-DD`. Sin él la carga avisa: la antigüedad de saldos no lo podrá clasificar. |
| `importe` | sí | El saldo **pendiente** (no el importe original), en la naturaleza de la cuenta y como texto: `"9000.00"`. |
| `rfc` | no | RFC de la contraparte. Con él se encuentra al cliente o proveedor que ya exista; sin él, se busca por nombre exacto y, si no hay, se da de alta. |
| `uuid` | no | UUID del CFDI que respalda el documento. |
| `currency` | no | Moneda ISO 4217. Si se omite, la funcional de la entidad; otra moneda pide además `foreignAmount` (ver «Documentos en otra moneda»). |
| `ivaRate` | clientes y proveedores | La tasa de IVA dentro del saldo pendiente, como la `TasaOCuota` del CFDI: `"0.16"`, `"0.08"`, `"0"` o `"exento"`. **De un proveedor:** con ella el gasto guarda su base y su IVA pendiente de acreditar: al pagarlo, el IVA pasa a acreditable y la DIOT de ese mes lo declara por tasa. Sin ella decide la política `opening_payable_iva`: por omisión la carga se detiene (`require_rate`, LIVA art. 5 fr. III); con `assume_zero_rate` entra al 0 % y avisa. **De un cliente:** con ella la factura guarda su base, su IVA no cobrado y un renglón con esa tasa (LIVA art. 1-B: ese IVA se causa al cobrarla). Sin ella decide la política `opening_receivable_iva`, con las mismas dos respuestas y la misma por omisión: la carga se detiene y nombra los documentos (`APE-CXC-SIN-TASA`). |
| `ivaPending` | no | `false` (sin comillas) cuando el sistema anterior **ya había causado** el IVA de esa factura de cliente, o **ya había acreditado** el de esa factura de proveedor: no está en la cuenta de IVA pendiente de la balanza (trasladado no cobrado, o pendiente de acreditar). El documento conserva su tasa verdadera en `ivaRate`, la carga no exige ese IVA en la cuenta, avisa cuáles documentos lo dicen y por cuánto (`APE-CXC-IVA-YA-CAUSADO` de clientes, `APE-CXP-IVA-YA-ACREDITADO` de proveedores), y cobrarlo o pagarlo no vuelve a causarlo ni a acreditarlo. No escribas `"ivaRate": "0"` para ese caso. Si se omite, el IVA se toma como pendiente. |

```json
[
  { "cuenta": "105-001", "documento": "A-123", "contraparte": "Aceros del Norte SA", "rfc": "AND010101AB1",
    "fecha": "2025-11-02", "vencimiento": "2025-12-02", "importe": "4000.00", "ivaRate": "0.16" },
  { "cuenta": "201-001", "documento": "F-77", "contraparte": "Papelera del Centro",
    "fecha": "2025-12-01", "vencimiento": "2026-01-15", "importe": "9000.00", "ivaRate": "0.16" }
]
```

Con la apertura contabilizada, cada documento de clientes entra como factura por cobrar y cada documento de proveedores como factura de proveedor aprobada, ligadas a la póliza de apertura: el saldo no se cuenta dos veces, y se cobran y se pagan igual que las que nazcan aquí. Antes de cargar, apunta los roles `cxc` y `cxp` a las cuentas de control migradas, y `iva_pendiente_acreditar` a la cuenta de la balanza donde vive el IVA de las compras no pagadas (el IVA que traen los documentos tiene que estar ahí, o la carga se detiene con `APE-CXP-IVA-SIN-SALDO`). Lo mismo del lado de clientes: apunta `iva_trasladado_no_cobrado` a la cuenta de la balanza donde vive el IVA de las ventas no cobradas, o la carga se detiene con `APE-CXC-IVA-SIN-SALDO` y dice cuánto traen los documentos y cuánto trae la cuenta. Al cobrar una factura migrada, su IVA pasa de no cobrado a causado en la misma póliza del cobro, en proporción a lo cobrado, y sale en el papel del IVA del mes del cobro, igual que una factura PPD hecha aquí. De clientes, sólo la cuenta del rol `cxc` entra como facturas: los documentos de otra cuenta por cobrar (por ejemplo `107` Deudores diversos junto a `105` Clientes) quedan como renglones de la apertura, documento a documento, la carga lo avisa y los nombra (`APE-CXC-FUERA-DEL-ROL`), y `ar reconcile` concilia sólo la cuenta del rol; si la cuenta del rol no trae ningún documento y otra sí, la carga se detiene y te dice cuál (`APE-CXC-OTRA-CUENTA`). De proveedores, sólo la cuenta del rol `cxp` entra como gastos: los documentos de otra cuenta de pasivo (por ejemplo `205` Acreedores diversos junto a `201` Proveedores) quedan como renglones de la apertura, la carga lo avisa (`APE-CXP-FUERA-DEL-ROL`), y `ap reconcile` concilia sólo la cuenta del rol.

Si la política `apertura_modo_de_carga` dice `borrador`, la apertura queda en borrador y sus documentos todavía no entran: una factura colgada de una póliza sin contabilizar se podría cobrar o pagar antes de que su saldo esté en el mayor. La carga los revisa igual (lo que detiene una apertura contabilizada detiene también el borrador), los guarda con la póliza y lo avisa (`APE-CXC-BORRADOR`, `APE-CXP-BORRADOR`). Cuando alguien la aplica con `entry post`, las facturas de clientes y de proveedores se crean en ese mismo acto, ligadas a la apertura, y desde ahí se cobran, se pagan y liberan su IVA igual que si la apertura se hubiera contabilizado al cargarla. Si en vez de aplicarla anulas el borrador, no se crea ninguna.

```bash
npm run mnemosine -- account role set cxc 105-001
npm run mnemosine -- account role set cxp 201-001
npm run mnemosine -- account role set iva_pendiente_acreditar 119-001
npm run mnemosine -- account role set iva_trasladado_no_cobrado 209-001
```

Un RFC genérico (`XAXX010101000`, `XEXX010101000`) no identifica a nadie: esos proveedores y clientes se distinguen por nombre exacto. Si anulas la apertura y la vuelves a cargar (por ejemplo, con el nombre de un proveedor corregido), los gastos sin pagar de la apertura anulada que el archivo nuevo ya no trae se anulan en el mismo acto (`APE-CXP-ANULA-HUERFANAS`), y lo mismo las facturas de clientes sin cobrar que ya no trae (`APE-CXC-ANULA-HUERFANAS`): no quedan abiertas en la antigüedad de saldos ni en `ar reconcile`.

**Si no cuadra, no carga.** Los documentos de cada cuenta de control tienen que sumar, al peso, lo que la balanza declara para ella. Si no, la carga se detiene sin escribir nada y dice la diferencia por cuenta («suman 13000.00 y la balanza declara 14000.00 para esa cuenta: faltan 1000.00»). No se postea ningún ajuste para hacerlo cuadrar: la diferencia se corrige en el origen. También se detiene si un documento viene con saldo contrario (un anticipo, una nota de crédito: nétalo en el origen), en otra moneda sin sus dólares (ver «Documentos en otra moneda»), o si la factura (por folio del mismo proveedor, o por UUID) ya está registrada aquí. Después de cargar, `ar reconcile` y `ap reconcile` dan diferencia 0.

**Saldos en otra moneda.** La balanza sólo trae pesos. Si el cliente tiene una cuenta de bancos en dólares (u otro saldo en otra moneda), dale a la carga sus dólares con `--foreign-balances`: así la apertura guarda el origen y la revaluación del cierre ve el saldo completo, no sólo lo que entró después del corte. Ejemplo: un banco con USD 10,000.00 en libros a 185,000.00, un depósito de USD 1,000.00 a 18.80 en enero y el cierre de enero a 19.00 revalúa 11,000.00 × 19.00 − 203,800.00 = 5,200.00 de utilidad cambiaria; sin el origen, sólo 200.00.

```json
[ { "account": "102-002", "currency": "USD", "foreignAmount": "10000.00" } ]
```

```bash
npm run mnemosine -- opening-balance import ./migracion/balanza-2025-12.xml --foreign-balances ./migracion/dolares.json --dry-run
```

`foreignAmount` es el saldo en esa moneda, positivo, del lado que tenga la cuenta. El tipo de cambio lo decide la política `opening_fx_rate`: por omisión (`implied_by_book_value`) es pesos ÷ dólares (185,000.00 ÷ 10,000.00 = 18.5), y la apertura queda idéntica a la balanza; con `closing_rate_at_cutoff` es el tipo de cierre del día del corte (el de `closing_exchange_rate_source`), y si los pesos no son dólares × ese tipo la carga se detiene y dice la diferencia (`APE-FX-NOT-AT-CLOSING-RATE`): el origen no revaluó en su cierre. También se detiene si la cuenta no lleva saldo propio en la balanza, viene dos veces, es de clientes o de proveedores (su origen va en sus documentos) o está en pesos.

**Documentos en otra moneda.** Una factura de cliente o de proveedor que sigue abierta en dólares va en `--subledger` con sus pesos (`importe`, lo que dice la balanza) y, además, su moneda y sus dólares:

```json
{ "cuenta": "105-001", "documento": "C-1", "contraparte": "Northwind Traders LLC", "fecha": "2025-11-20",
  "importe": "172345.00", "currency": "USD", "foreignAmount": "10000.00", "ivaRate": "0" }
```

La factura nace en dólares, por USD 10,000.00, al tipo que decide la misma política `opening_fx_rate` (aquí 172,345.00 ÷ 10,000.00 = 17.2345); su renglón de la apertura guarda el origen, `ar reconcile` y `ap reconcile` dan 0, y la revaluación del cierre la ve: con enero a 17.50, el cliente gana 2,655.00 y el proveedor pierde 2,655.00. Su IVA también va en dólares, y la cuenta de IVA pendiente de la balanza tiene que traerlo en pesos a ese tipo. Al cobrarla o pagarla, el documento se cancela al tipo con el que nació y la diferencia contra el tipo del día es cambiaria realizada: cobrar la factura de USD 10,000.00 a 17.50 deposita 175,000.00, baja 172,345.00 de clientes y lleva 2,655.00 a utilidad cambiaria (4320); pagar el gasto igual a 17.50 lleva 2,655.00 a pérdida cambiaria (6320), y las dos conciliaciones quedan en 0. Un documento en dólares sin `foreignAmount` detiene la carga (`APE-FX-AMOUNT`).

Cuando la balanza trae filas 8xx (cuentas de orden), la carga necesita `--chart` con el catálogo de la misma migración: las deja fuera del asiento y nombra cada una con el saldo del origen. Sin `--chart` se niega con `APE-CUENTA-DESCONOCIDA` en cada una de esas filas. `opening-balance check` coteja la balanza de origen contra el mayor al día de la apertura, cuenta por cuenta, y sale con 4 si algo no cuadra al peso. Con `--chart` y el catálogo de la misma migración deja fuera del cuadre las cuentas de orden (8xx: CUFIN, CUCA, UFIN), y nombra cada una con el saldo que declara el origen: guarda esa salida con los papeles de la migración. Si el día siguiente al corte de la balanza no es el primer día de un ejercicio dado de alta (Paso 3), la carga se niega y te dice qué archivo hace falta.

### Después de la balanza: los activos fijos

La balanza trae el saldo de las cuentas de activo fijo, no los activos. Cárgalos de un CSV antes de depreciar el primer mes:

```csv
nombre,clase,fecha_de_adquisicion,costo,vida_util_meses,depreciacion_acumulada,numero
Torno CNC,Maquinaria y Equipo,2025-01-01,"120,000.00",120,"24,000.00",MAQ-01
```

```bash
npm run mnemosine -- asset import --file ./migracion/activos.csv --dry-run
npm run mnemosine -- asset import --file ./migracion/activos.csv --yes
```

Las compras ya están en la balanza, así que no se escribe ninguna póliza, y los meses que trae la depreciación acumulada no se deprecian otra vez: el torno del ejemplo llega con 24 meses al 31 de diciembre de 2026, y enero de 2027 contabiliza 1,000.00.

**El registro tiene que cuadrar con la balanza de apertura, cuenta por cuenta y al centavo.** Si la balanza trae 26,000.00 de depreciación acumulada y los activos suman 24,000.00, el ensayo nombra la cuenta y los 2,000.00 de diferencia, y no se carga nada. Por eso un archivo trae **todos** los activos, de todas las clases, terrenos incluidos. La balanza tiene que estar contabilizada, no en borrador.

La fecha de adquisición es obligatoria: la deducción fiscal se actualiza por el INPC desde ese mes. Entran todos o ninguno, y cargar el archivo otra vez no duplica ninguno: el número distingue a un activo de otro, y sin él, el nombre, la fecha, el costo y la serie. Si tienes dos sillas iguales de la misma factura, dale a cada una su número. El archivo queda guardado con la carga, igual que la balanza. Un activo comprado después de la fecha de la balanza no va aquí: se da de alta con `asset create`.

**Qué hacer con un activo ya depreciado por completo.** Cárgalo también, porque su costo está en la balanza. La corrida no le carga nada, pero la partida de depreciación del cierre lo sigue contando entre los activos sin depreciar. Si ya no se usa, sácalo de uso con `asset retire`.

**Recomendación:** si el cliente viene de CONTPAQi o Aspel, el camino D; si no, el B sigue siendo el más corto. El C es para cuando el histórico tiene que vivir aquí.

---

## Paso 7 · Contabilizar el primer asiento

**Qué quieres lograr.** Cerrar el ciclo: validar la póliza, ver su efecto y meterla al mayor. Éste es el momento en que la empresa deja de ser una ficha y pasa a tener libros.

La póliza del paso 6 quedó en **borrador**. Crear y contabilizar son dos actos separados a propósito.

Primero, busca su folio:

```bash
npm run mnemosine -- entry list --status draft
```

Valida las siete reglas NIF sin escribir nada:

```bash
npm run mnemosine -- entry check --entry P-2026-0001 --strict
```

Mira el efecto exacto sobre los saldos, todavía sin tocar nada:

```bash
npm run mnemosine -- entry preview P-2026-0001
```

Y contabiliza:

```bash
npm run mnemosine -- entry post P-2026-0001
```

**Qué vas a ver.** Una pregunta con el folio y el importe:

```
¿Contabilizar P-2026-0001 (730,000.00) en el mayor? Esto no se puede deshacer. [s/N]
```

Contesta **`s`** (`si`, `sí`, `y` y `yes` valen igual). Si contestas otra cosa, el comando dice que no te entendió y vuelve a preguntar una vez.

Si prefieres verlo primero sin comprometerte, `entry post` acepta `--dry-run`, que calcula el efecto completo y no escribe.

Comprueba el resultado:

```bash
npm run mnemosine -- entry show P-2026-0001
```

**Qué hacer si sale distinto.**

- *«no pasa la validación»*: `entry check` te dice qué regla falló. Lo más común es que no cuadre la partida doble, o que una cuenta sea de agrupación y no acepte movimientos.
- *«No hay un periodo fiscal abierto ...»*: te faltó el paso 3, o la fecha de la póliza cae en un mes cerrado.
- *«ya está contabilizada»*: ya estaba contabilizada. El mensaje te va a proponer `entry reverse`, que es lo correcto: en este sistema una póliza contabilizada no se edita ni se borra, se corrige con su espejo (NIF B-1).
- *Se canceló*: contestaste que no, o algo que no era un sí.

---

## Paso 8 · Los maestros de clientes y proveedores

**Qué quieres lograr.** Tener dados de alta a los proveedores y clientes con los que vas a operar. No es obligatorio para contabilizar, pero sí para capturar facturas.

```bash
npm run mnemosine -- vendor create "Papelería del Centro SA de CV" \
  --tax-id PCE010101AB1 --tax-id-type rfc \
  --terms "Net 30" --currency MXN --default-account 5100
```

```bash
npm run mnemosine -- customer create \
  --name "Comercializadora del Norte SA de CV" \
  --tax-id CNO120315QX8 --tax-id-type rfc \
  --terms "Net 30" --currency MXN
```

**Fíjate en la asimetría**, porque cuesta un intento fallido: el nombre del **proveedor** va como argumento suelto, y el del **cliente** va en la bandera `--name`. Son la misma idea escrita de dos formas distintas.

**Si son muchos**, cárgalos de un CSV. El primer renglón nombra las columnas (`nombre`, `rfc`, `correo`, `telefono`, `condiciones`, `moneda`) y cada uno de los siguientes es un registro:

```bash
npm run mnemosine -- customer import --file ./clientes.csv --dry-run
npm run mnemosine -- customer import --file ./clientes.csv --yes
npm run mnemosine -- vendor import --file ./proveedores.csv --dry-run
npm run mnemosine -- vendor import --file ./proveedores.csv --yes
```

El ensayo nombra el renglón y la columna de cada dato que no se puede cargar. Entran todos o ninguno, y cargar el archivo otra vez no los duplica: el RFC distingue a uno de otro, y sin él, o con uno genérico, el nombre. En Excel, guárdalo como «CSV UTF-8». El régimen, el código postal y el uso del CFDI del cliente no van en el archivo: se capturan con `customer tax set`.

El de proveedores admite además `cuenta_de_gasto` y las columnas de la DIOT (`tipo_de_tercero`, `tipo_de_operacion`, `id_fiscal_extranjero`, `pais`), con las mismas reglas de `vendor create`. **Si trae una columna de banco, cuenta o CLABE se niega entero**: esos datos se capturan proveedor por proveedor, porque una lista que viaja por correo es el lugar más fácil para cambiar a dónde va el dinero.

**El archivo queda guardado** tal como lo leyó el sistema, en la misma carga que da de alta los registros y una sola vez. Ningún comando lo imprime todavía; sale en `backup export`. Lleva los nombres, los RFC, los correos y los teléfonos que tú pusiste, se guarda legible y no se puede borrar: deja fuera lo que no haga falta. Un ensayo, una carga negada o una que no agrega a nadie no guardan nada. De lo que se cargó antes de que existiera esta función sólo quedó la huella SHA-256 del archivo en la bitácora.

**Qué hacer si sale distinto.** Corrige en el archivo los renglones que nombra el ensayo y vuelve a cargarlo. En la práctica conviene dar de alta sólo los recurrentes y dejar que la ingesta de CFDI vaya revelando el resto.

Una consulta que agradecerás en la primera DIOT:

```bash
npm run mnemosine -- vendor list --no-tax-id
```

Lista los proveedores sin RFC en el expediente, que son exactamente los que bloquean la declaración.

---

## Paso 9 · El panel de criterios contables

**Qué quieres lograr.** Definir las decisiones de criterio que no son regla de ley sino política del despacho: a partir de qué monto se capitaliza un activo en vez de mandarlo a gasto, cómo se registran los consumos en restaurantes, si la empresa lleva inventarios perpetuos, si es contribuyente de IEPS. El agente las consulta cada vez que clasifica.

```bash
npm run mnemosine -- pending -v
```

**Qué vas a ver.** Las decisiones abiertas con su clave, el valor con el que el sistema está operando por omisión, y —con `-v`— el impacto, las opciones y por qué ese valor es el predeterminado. Las preguntas salen en el idioma de tu terminal.

Para fijar una:

```bash
npm run mnemosine -- pending define umbral_capitalizacion_mxn 50000 \
  -n "criterio del despacho: activos por debajo de 50 mil van a gasto"
```

Hay que teclear la clave completa, tal como aparece en el panel; no hay selector numérico. Si te equivocas al copiarla, el error te va a decir que no existe una decisión con esa clave y te va a mandar de vuelta a `mnemosine pending`.

Las otras dos operaciones del panel:

```bash
npm run mnemosine -- pending dismiss <clave>      # no aplica a esta empresa
npm run mnemosine -- pending reopen <clave>       # cambió la política
```

**Qué hacer si sale distinto.** Si no entiendes una pregunta, déjala como está: el valor por omisión es el conservador y está razonado. Lo peligroso no es dejarla abierta, es definirla mal. Y si la contestas mal, `pending reopen` la devuelve a la agenda.

---

## Paso 10 · Las credenciales fiscales (opcional, y con una advertencia)

Se puede registrar la e.firma de la entidad:

```bash
npm run mnemosine -- sat cred add --cer ./fiel.cer --key ./fiel.key --live
```

```bash
npm run mnemosine -- sat cred status
```

La ceremonia está bien hecha: la contraseña se pide sin eco, hay un texto de consentimiento explícito, el material se guarda cifrado, cada acceso queda en bitácora (`sat cred audit`) y la revocación es irreversible.

Hoy la e.firma sirve para dos cosas: pedirle al SAT los CFDI y su lista (`sat download`, y `sat download sync` para cron, que trae sólo la lista) y sellar el catálogo y la balanza del Anexo 24 (`e-accounting catalog seal` y `balance seal`), si el despacho eligió `sellar_con_custodia`.

**La advertencia:** ninguna de las dos se ha probado contra el SAT real; la descarga, sólo contra un simulador. Si registras la e.firma para bajar los CFDI del mes, pide primero un periodo corto y compáralo con lo que muestra el portal.

Lo que sí funciona sin e.firma es la consulta del estatus de un CFDI ante el SAT, que usa el servicio público (`mnemosine cfdi status sync --live`).

---

## Paso 11 · Comprobar que quedó bien

**Qué quieres lograr.** Salir del alta con la certeza de que la empresa está lista para operar, en vez de descubrirlo el día 12 del mes.

Cuatro comandos, en este orden:

```bash
npm run mnemosine -- entity show
```
Que la entidad activa sea la correcta y el RFC esté bien escrito.

```bash
npm run mnemosine -- period list
```
Que existan los trece periodos y que al menos uno esté abierto.

```bash
npm run mnemosine -- ledger check
```
Corre las comprobaciones de integridad del mayor: cuadre, rastro de auditoría y continuidad. Si encuentra algo, termina con código 4; si no pudo mirar —porque no hay conexión, por ejemplo—, termina con otro código. Esa distinción es deliberada y es la que evita que una automatización cante victoria sin haber revisado nada.

```bash
npm run mnemosine -- report trial-balance show --period 2025-12
```
Que la balanza de saldos iniciales cuadre y diga lo que el cliente te entregó.

**Qué hacer si sale distinto.** Si la balanza no cuadra, la póliza de saldos iniciales tiene un renglón mal. Si ya está contabilizada, no la edites: revérsala y captura la buena.

```bash
npm run mnemosine -- entry reverse P-2026-0001 --reason "saldo inicial de clientes mal capturado"
```

`--reason` es obligatorio y queda en la bitácora. La reversa crea el asiento espejo, contabilizado y ligado al original; los dos quedan visibles, que es como debe ser.

---

## La lista de verificación del alta

Para tenerla a la mano:

1. `doctor` en verde.
2. `entity create` con el RFC correcto.
3. `entity use` y `entity show`.
4. `year create` y al menos un periodo abierto.
5. `account role list` sin roles huérfanos; cuentas 3900 y 3200 presentes.
6. `account map check --strict` sin hallazgos, o con los que aceptas.
7. Saldos iniciales contabilizados y balanza cuadrada.
8. Proveedores y clientes recurrentes dados de alta.
9. `pending -v` revisado.
10. `ledger check` limpio.

Cuando los diez estén, la empresa está lista. El siguiente paso es el trabajo del mes: **[[Manual-El-dia-a-dia]]**.
