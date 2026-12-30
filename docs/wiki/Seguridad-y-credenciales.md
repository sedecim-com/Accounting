# La llave que firma por otro, y el respaldo que hay que hacer completo

Este sistema custodia la e.firma de contribuyentes reales. Es la misma llave que
firma declaraciones ante el SAT: quien la tiene puede actuar en nombre de una
persona, y la responsabilidad ante la autoridad es de esa persona y no se puede
delegar. Esta página explica cómo está custodiada, qué queda registrado y qué
**no** está resuelto.

---

## Antes que nada: un respaldo tiene tres partes

El libro mayor es físicamente inmutable desde la migración 041 y las dos
bitácoras críticas son de sólo agregar. Eso es bueno para la integridad y tiene
una consecuencia incómoda que hay que decir en voz alta:

> **Un error de datos en el mayor no se puede reparar a mano.** La salida es
> restaurar de un respaldo.

`mnemosine backup create` vuelca la base, `mnemosine backup verify <archivo>
--restore` lo prueba restaurándolo y `mnemosine backup restore` lo pone en una
base nueva. Nadie lo corre por ti: programarlo es de quien opera. Y el volcado es
sólo la primera parte:

1. **La base**, con `mnemosine backup create`. El archivo va cifrado.
2. **La carpeta de la bóveda** (`VAULT_DIR`, si usas `local-file`), copiada con
   cada respaldo. Está cifrada.
3. **Las llaves**, aparte de las otras dos: la de los respaldos
   (`BACKUP_KEY_FILE`), el archivo de llave de la bóveda y `ENCRYPTION_KEY`, que
   cifra los datos bancarios.

**Quien pierde la llave de los respaldos pierde sus respaldos**: no hay otra
entrada, y sin ella `backup create` se niega. Es un archivo propio, no el de la
bóveda. Cómo se crea, se guarda y se cambia está en
[`docs/RUNBOOK.md`](https://github.com/sedecim-com/Accounting/blob/main/docs/RUNBOOK.md),
«La llave de los respaldos».

El manifiesto que acompaña al volcado dice qué llave lo abre, y qué backend de
bóveda y qué llave hacen falta para restaurar, por su id. No lleva nada de la bóveda. El volcado es un
punto en el tiempo: el archivado continuo de PostgreSQL (WAL) sigue siendo de tu
infraestructura.

El resto de esta página describe garantías que sí están implementadas.

---

## La bóveda: un solo punto de descifrado

El material de la e.firma —certificado, llave privada y contraseña— **no vive en
Postgres**. La tabla `fiscal_credentials` (migración 014) guarda únicamente la
referencia a la bóveda y los metadatos que permiten operar sin descifrar: RFC,
número de serie, vigencia, tipo. La frase que encabeza esa migración es
comprobable: *un volcado de esta base no contiene la e.firma de nadie*.

La abstracción de bóveda
([`src/services/vault/`](https://github.com/sedecim-com/Accounting/blob/main/src/services/vault/types.ts))
tiene tres implementaciones, y `VAULT_BACKEND` elige una:

- **`local-file`** — la de producción sin nube. Un archivo por secreto,
  AES-256-GCM y permisos 600, en `VAULT_DIR`. La llave es otro archivo,
  `VAULT_KEY_FILE`, que crea el operador con `mnemosine vault key create`: el
  sistema nunca la crea solo.
- **`aws-secrets-manager`** — el material vive en AWS; la base guarda el ARN.
- **`local-dev`** — sólo para desarrollo: AES-256-GCM con la llave junto a los
  datos, en un directorio ignorado por git. **Se niega a construirse con
  `NODE_ENV=production`**, y la fábrica también: sin `VAULT_BACKEND` configurado
  en producción, lanza en vez de caer al respaldo local.

`local-file` se niega si el archivo de llave falta, no es una llave, es de otro
usuario o lo pueden leer otros, y si su carpeta es la de los datos, la contiene o
está dentro de ella. Lo comprueba en cada uso, no sólo al arrancar. En Windows se
niega siempre, porque ahí no se pueden comprobar los permisos. Un archivo de
secreto renombrado, alterado, o uno viejo puesto de vuelta tampoco abre.

Contra qué protege, y contra qué no:

- **Sí:** una copia de la carpeta, de la base o de un respaldo; otro usuario del
  equipo; una fila copiada de un inquilino a otro.
- **No:** root, o un programa que corra como el usuario de Mnemosine; ni el robo
  de un equipo con el disco sin cifrar.

Dos consecuencias que hay que conocer antes de elegirla:

- **Una llave perdida no se recupera.** Los libros quedan intactos y cada
  credencial se vuelve a cargar. Por eso se guardan dos copias de la llave fuera
  de línea, nunca junto a los respaldos.
- **Una revocación borra el archivo, no las copias.** Una copia de la carpeta
  hecha antes sigue abriendo con la llave de entonces. Sólo deja de abrir cuando
  se rota la llave (`mnemosine vault key rotate`) y se destruye la anterior: la
  rotación cifra de nuevo la carpeta en uso y no toca las copias.

`mnemosine doctor` dice qué backend rige, con qué llave, y qué credenciales
activas no encuentra. Cómo se pone en marcha, se respalda, se restaura y se rota
está en
[`docs/RUNBOOK.md`](https://github.com/sedecim-com/Accounting/blob/main/docs/RUNBOOK.md),
«Secretos».

El contexto (`tenantId`, `entityId`, `kind`) viaja con cada operación y el
backend **rechaza** una lectura cuya referencia no corresponda a ese contexto.
Copiar una fila de un inquilino a otro no da acceso al secreto del vecino: eso es
`SecretContextMismatchError`, y su mensaje dice literalmente que se sospecha
manipulación de datos.

Detalle que suele omitirse: la interfaz recibe y devuelve `Buffer`, no `string`.
Una cadena de JavaScript es inmutable y no se puede borrar de memoria. La función
`zeroize` rellena el búfer con ceros y se llama siempre en `finally`.

### `withCredential` es la única puerta

[`src/services/fiscal-credentials/service.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/fiscal-credentials/service.ts)
expone **una sola** función que descifra:

```ts
withCredential(entityId, tenantId, opts, async (material, row) => { /* ... */ });
```

Descifra, corre la función, escribe en la bitácora y borra el material de memoria
—incluida la contraseña, que se reasigna a cadena vacía—. Escribe **siempre**:
éxito, negación o error. No hay camino para usar la credencial sin dejar rastro,
y eso es una prioridad declarada en
[SECURITY.md](https://github.com/sedecim-com/Accounting/blob/main/SECURITY.md):
cualquier lectura del material fuera de `withCredential` es una vulnerabilidad,
no un detalle de estilo.

Antes de descifrar comprueba, en este orden: que exista credencial activa, que no
esté vencida (y si lo está, marca la fila como `expired`), que el uso desatendido
esté permitido cuando no hay humano presente **y que una persona lo haya aprobado**,
y el techo de accesos diarios.

La aprobación (#441, MNE-001-429) es un renglón de
`fiscal_credential_unattended_grants`: la da un `owner` o un `admin`, una vez o
siempre, para una entidad, la e.firma guardada en ese momento y una sola operación,
pedirle al SAT la lista de sus CFDI. «Una vez» vence a las 72 horas y «siempre» a
los 12 meses; las dos terminan al retirarlas y al vencer, revocar o volver a guardar
la e.firma. La base no deja reescribirla ni borrarla. Sin aprobación vigente no se
lee la bóveda, y el token del SAT que quedó en memoria tampoco se entrega.

Se da con `mnemosine sat unattended approve --once` o `--always`: una persona en
una terminal lee qué cubre y teclea el RFC. `--yes`, una tubería, el planificador o el
agente no pueden darla. Se retira con `mnemosine sat unattended withdraw
--reason …`. `sat cred status` dice cuál está vigente y `sat cred audit` la lista
completa, con quién la dio y si alguien comprobó su identidad.

La usa `mnemosine sat download sync`, el comando para cron. Quién corre se decide
sin preguntarle a nadie: es de una persona sólo si hay una sesión verificada **y** una
terminal; toda otra corrida es del `scheduler`, y así queda en la bitácora, marcada
como desatendida. No tiene `--user`: un correo declarado no sustituye a la aprobación.
Para esa corrida rigen tres puertas más, en este orden:

- la e.firma guardada con `sat cred add --no-unattended` no corre sin nadie presente,
  y ninguna aprobación lo cambia: hay que volver a guardarla sin la bandera;
- la aprobación vigente: sin ella la entidad se salta, sin leer la bóveda ni llamar
  al SAT, y las demás siguen;
- el techo de accesos diarios, que sin nadie presente niega siempre. Cada token, solicitud,
  verificación y descarga firma, y cada una es un acceso; la tercera puerta es la que
  detiene un cron que da vueltas. Lo que quedó a medias lo sigue la próxima corrida.

El comando pide **sólo metadatos**, y el motor lo repite por su cuenta: sin nadie
presente rehúsa pedir, verificar o bajar XML.

Ese techo es el **más estricto** entre el de la credencial y el del panel de
políticas, combinados con `Math.min`. Es la única dirección en la que se combinan
topes en esta casa: nunca `Math.max`. Al tocarlo decide la política
`efirma_accion_anomalia`, y **sólo** el literal `alertar` deja continuar; un
valor desconocido, o uno cuya ventana horaria todavía no está implementada,
**niega**. Sin nadie presente, al tope se niega siempre: no hay quien lea el aviso.
El lado seguro de una credencial es el candado. Sobre el panel de
políticas, [[Fiscal-mexicano]].

### Registrar una credencial

El alta valida **localmente, antes de transmitir**: que el certificado sea una
e.firma y no un CSD (el servicio de descarga masiva del SAT rechaza el CSD), que
la llave privada corresponda al certificado y la contraseña sea correcta, que la
vigencia cubra hoy, y que **el RFC del certificado sea el de la entidad** — para
que nadie suba la e.firma equivocada a la sociedad equivocada.

El consentimiento se guarda con versión, fecha y quién lo dio. Su texto
([`CONSENT_TEXT`](https://github.com/sedecim-com/Accounting/blob/main/src/services/fiscal-credentials/service.ts))
dice lo incómodo sin adornos: que la e.firma tiene la misma validez legal que una
firma autógrafa, que quien la tenga podría firmar declaraciones, que el SAT no
ofrece una credencial de alcance más estrecho para esto, y que existe la
alternativa de correr la descarga en infraestructura propia.

**Para qué se usará la e.firma.** El dueño decidió el 2026-09-28 (#312,
MNE-001-140) que, dentro del MVP, el sistema la usa para dos cosas: autenticarse
con el SAT y descargar los CFDI y sus metadatos (#439, #440, #441), y sellar el
catálogo y la balanza del Anexo 24 cuando el despacho declara
`sellar_con_custodia` (#442). Presentar ante el SAT sigue siendo manual, en el
portal. Los dos usos están construidos: la descarga con `mnemosine sat download` y
su ciclo para cron, `sat download sync`; el sello, con `mnemosine e-accounting seal`.
Falta probarlos contra el SAT real. El texto de consentimiento ya lo dice: la versión `2026-09-1` (#313,
MNE-001-076) nombra los dos usos, ata el sellado a `sellar_con_custodia` y dice
que la presentación queda manual. Quien aceptó la versión `2026-08-1`, que
prometía «We will not sign», conserva esa versión en su renglón: no se reescribe.
Cada uso pasa por `withCredential`, con su fila en la bitácora y bajo el tope
diario y la política de anomalías.

---

## La regla que no se negocia: la e.firma no se pide por chat

El agente no tiene —ni puede tener— una herramienta que reciba llaves. Su
documento de identidad y acceso
([`src/ai/docs/identity-access.md`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/docs/identity-access.md))
se lo dice en una línea: nunca pedirle a la persona que pegue llaves o
contraseñas en el chat; señalarle `mnemosine sat cred add`, que pregunta de forma
segura.

«De forma segura» significa, en
[`src/cli/sat-commands.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/cli/sat-commands.ts):

- La contraseña se pide con **eco apagado**: no queda en pantalla ni en el
  historial del intérprete de comandos.
- El RFC se valida **antes** de pedir la contraseña. Nadie debería teclear la
  frase de paso de su e.firma para enterarse después de que subió el certificado
  equivocado.
- El depósito real exige `--live`. Sin la bandera, el comando valida y se
  detiene: guardar la e.firma en la bóveda es el efecto externo, y es *opt-in*.
- Hay que escribir la palabra `accept`. **`--yes` no salta ese paso**, y está
  dicho en el propio texto de la pregunta.

El límite general del agente —propone, la persona dispone— está en
[[El-agente-y-sus-limites]].

---

## Bitácoras de sólo agregar: dos capas, y qué pasó cuando faltó una

Dos tablas son de **sólo `INSERT`**:

- **`audit_log`** — quién hizo qué (migración 033).
- **`fiscal_credential_access_log`** — quién descifró la e.firma, cuándo y para
  qué (migración 035).

El cierre es de dos capas, y hacen falta las dos:

1. **Privilegios.** `REVOKE UPDATE, DELETE, TRUNCATE` a `mnemosine_app` y a
   `PUBLIC`. Es la barrera barata: Postgres la aplica antes de ejecutar nada.
2. **Disparador.** El dueño del esquema y el superusuario **ignoran los
   privilegios de tabla**, así que la primera capa no los detiene. El disparador
   sí: se dispara para todos por igual, incluido `mnemosine_owner` corriendo
   migraciones. Y como `TRUNCATE` no dispara *triggers* de fila, cada tabla lleva
   además el suyo a nivel de sentencia.

No hay puerta de escape. Un renglón escrito por error se corrige con otro renglón
que lo diga — igual que un asiento equivocado se corrige por reversión y no por
edición (NIF B-1).

### Qué pasó cuando faltó una capa

La migración 014 **creía** haber cerrado la bitácora de credenciales. Su
comentario lo afirmaba con todas las letras: que la aplicación sólo tenía
`INSERT` y `SELECT`, y que ni el código ni un atacante con la conexión de la
aplicación podían borrar el historial.

Era falso desde el primer día, por dos razones independientes:

1. Su único `REVOKE` era `FROM PUBLIC`. Quitarle un privilegio a `PUBLIC` **no
   toca** el `GRANT` explícito que se le hace a `mnemosine_app`, que es
   exactamente el actor del que hablaba el comentario.
2. `rls-policies.sql` se aplica **después** de todas las migraciones, y su lista
   `append_only` sólo contenía `audit_log`. El `GRANT` general le devolvía
   `UPDATE` y `DELETE` en la misma corrida de `npm run migrate` que acababa de
   revocarlos.

Y peor que en `audit_log`: allí, cuando fallan los privilegios, queda el
disparador. Esta tabla no tenía ninguno, así que la capa que fallaba era la única
capa.

Hay un tercer sitio que también las devolvía:
`scripts/provision-roles.sql` concede `SELECT, INSERT, UPDATE, DELETE ON ALL
TABLES`, y lo dice en serio — reprovisionar sobre una base ya migrada deshacía en
silencio lo que las migraciones 033 y 035 acababan de revocar.

### Por eso la lista vive reflejada, y un criterio obliga a que coincida

Hoy el arreglo es que **tres listas tienen que decir lo mismo**:

- las tablas con disparador de sólo agregar, leídas de las migraciones;
- el array `append_only` de
  [`rls-policies.sql`](https://github.com/sedecim-com/Accounting/blob/main/src/database/rls-policies.sql);
- el mismo array en
  [`provision-roles.sql`](https://github.com/sedecim-com/Accounting/blob/main/scripts/provision-roles.sql).

Y el criterio **E0.3** de
[`src/plan/criterios.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/plan/criterios.ts)
las cruza y falla si divergen: una tabla con disparador que falte de cualquiera
de los dos arrays pierde la capa barata en silencio; un nombre en un array sin
disparador que lo respalde es una protección que sólo existe en la lista.

Ese criterio es un buen ejemplo de instrumento afilado a golpes. Tres cosas que
aprendió por las malas:

- **Existe un criterio anterior que da verde con un archivo que sólo revoca.** Su
  regla es «`audit_log` y (`REVOKE` o disparador)», y la migración 014 hacía
  exactamente eso. Un criterio calcado habría declarado protegida una bitácora
  que cualquiera podía reescribir. E0.3 exige la capa que aguanta: el disparador.
- **El SQL se lee sin comentarios, y con el comentario de SQL.** La versión
  anterior quitaba `/* */` y `//` —los de TypeScript— y dejaba pasar `--`, de
  modo que **comentar la tabla dentro del array bastaba** para que el criterio
  siguiera en verde mientras Postgres la dejaba fuera. Se comprobó ejecutándolo.
- **«Hay disparador» y «el disparador rechaza» son cosas distintas.** Uno cuyo
  cuerpo hiciera `RETURN NEW` satisfaría lo primero sin proteger nada. Se exige
  que la función levante excepción **y que rechace siempre**.

Para comprobar el estado hoy, no leas un número escrito aquí:

```bash
npm run plan:status
```

Las pruebas contra Postgres real están en
[`audit-append-only.int.spec.ts`](https://github.com/sedecim-com/Accounting/blob/main/tests/integration/audit-append-only.int.spec.ts)
y
[`fiscal-credential-log-append-only.int.spec.ts`](https://github.com/sedecim-com/Accounting/blob/main/tests/integration/fiscal-credential-log-append-only.int.spec.ts).

Qué se registra y cómo se consulta: [[Auditorias]].

---

## El mayor inviolable, y por qué la lista blanca va por resta

La migración 041 cerró el hueco que quedaba: la bitácora tenía dos capas, y el
libro mayor —lo que la bitácora existe para proteger— seguía siendo físicamente
reescribible. Ningún disparador impedía un `UPDATE` que cambiara cuenta o monto
de una línea posteada manteniendo el par balanceado (ningún `CHECK` lo ve, y
desalinea `account_balances` sin rastro), ni un `DELETE` del asiento entero.

El patrón **no** es el de sólo agregar: un asiento posteado sí admite escritura
en una lista corta de metadatos, cada uno con su escritor legítimo identificado
por un censo del código:

| Columna | Quién la escribe |
| --- | --- |
| `reversed_by_entry_id` | la reversa, al ligar el espejo |
| `notes` | la anulación, al anexar su constancia |
| `entry_hash`, `blockchain_attestation_id`, `commitment` | la atestación, después de postear |

Todo lo demás —montos, cuentas, fechas, estado, referencia— es el hecho contable,
y un hecho posteado se corrige por reversa, jamás por edición.

La parte interesante es **cómo** se compara. No es una lista de columnas
prohibidas, sino una **resta de JSONB** sobre las permitidas:

```sql
IF OLD.status = 'posted'
   AND (to_jsonb(NEW) - permitidas) IS DISTINCT FROM (to_jsonb(OLD) - permitidas) THEN
  RAISE EXCEPTION ...
```

La elección importa: con una lista de prohibidas, **una columna que alguien añada
mañana nace expuesta** y nadie se entera hasta que se usa. Con la resta, nace
protegida por omisión, y para dejarla escribible hay que decirlo explícitamente
en la lista blanca — un acto que viaja en el diff y que alguien puede discutir en
la revisión.

Dos consecuencias más de esa migración:

- **No hay `REVOKE` ahí**, a propósito. El `GRANT` general de `rls-policies.sql` y
  el reprovisionado lo devolverían en silencio: es la lección exacta que parió a
  E0.3. El disparador es la capa que aguanta, incluso ante el dueño del esquema.
- **Las funciones tienen caminos con `RETURN NEW`**, y eso tiene consecuencia
  para el instrumento: E0.3 distingue «bitácora de sólo agregar» (rechaza
  siempre, sin `RETURN NEW`) de esta clase **condicional**, así que el mayor no
  entra a los arrays `append_only` — que le revocarían el `UPDATE` que el posteo
  mismo necesita.

`TRUNCATE` se bloquea aparte y sin condición, sobre las dos tablas: no existe un
`TRUNCATE` legítimo del libro. Si es una base de pruebas, bórrala entera y vuelve
a migrar.

La prueba vive en
[`tests/integration/mayor-inviolable.int.spec.ts`](https://github.com/sedecim-com/Accounting/blob/main/tests/integration/mayor-inviolable.int.spec.ts).

---

## La consecuencia que nadie quiere escribir

Junta las tres piezas anteriores y sale esto:

- El mayor posteado no admite `UPDATE` ni `DELETE` sobre el hecho contable.
- Las dos bitácoras no admiten `UPDATE`, `DELETE` ni `TRUNCATE`.
- Ninguna de las dos protecciones tiene puerta de escape, y las dos alcanzan al
  dueño del esquema.

Por tanto: **si entran datos malos, no se pueden borrar**. Se corrigen por
reversa mientras el error sea contable —un asiento equivocado se revierte y se
vuelve a hacer, que es lo correcto y lo que pide NIF B-1—. Pero un error que la
reversa no arregla (una carga masiva contra la entidad equivocada, una migración
que escribió basura) sólo tiene una salida real: **restaurar a un punto anterior
en el tiempo**.

Eso vuelve al primer apartado de esta página: sin un respaldo anterior al error
no hay a dónde volver, y tomarlo es responsabilidad de quien opera. Si estás
decidiendo si poner datos reales aquí, éste es el párrafo que importa.

---

## Los secretos de desarrollo están en el repositorio a propósito

Y el arranque **se niega** a correr con ellos:

```
Refusing to start with NODE_ENV=production and development secrets:
```

[`src/config/index.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/config/index.ts)
lanza en tiempo de **importación**, no al levantar el servidor, para que también
alcance a la terminal y al ejecutor de migraciones: un operador corriendo
`mnemosine` contra producción sin `ENCRYPTION_KEY` escribe las mismas filas
desprotegidas que escribiría el API.

El razonamiento vale la pena. Un valor por omisión de desarrollo que sobrevive a
producción no es un secreto **débil**: es un secreto **publicado**. Está en el
repositorio, y cualquiera con una copia puede acuñar un token de acceso para
cualquier inquilino y cualquier rol; y una llave de cifrado de 32 bytes de ceros
significa que las cuentas bancarias, las CLABE y las credenciales guardadas están
en algo que parece texto cifrado y no lo es.

Dos afinaciones que este guardián tiene y que se olvidan fácil:

- La lista de secretos quemados incluye **el que pasa `docker-compose.yml`**
  (`dev-secret-change-in-production`), no sólo el que usa el código por omisión.
  Un archivo de composición al que alguien le cambie el `NODE_ENV` arrancaría con
  un secreto publicado y se reportaría a sí mismo como revisado. La regla es
  **añadir a esa lista, nunca quitar**: un secreto que estuvo en el repositorio
  está quemado aunque ya no sea el valor por omisión.
- No es una advertencia. Una advertencia en una bitácora que nadie lee es
  precisamente cómo esta clase de defecto llega a producción.

Lo que sí está en el repositorio y **no** hace falta reportar está enumerado en
SECURITY.md: los certificados autofirmados de `tests/fixtures/certs/`
(`CN=DEMO CORP MX`), los RFC genéricos publicados por el SAT, y el propio
`dev-secret-change-me`. Lo que sí sería un hallazgo es un camino que los acepte en
producción.

Y una comprobación mecánica que evita el accidente clásico: el criterio **E0.0**
le pregunta a **git** —no al texto del `.gitignore`— si versionaría `.env`,
`.env.local`, `.env.old` y compañía, y además exige que `.env.example` **sí** sea
versionable, para que la excepción siga siendo excepción y el próximo arreglo no
sea aflojar el patrón.

---

## El resto de la postura, en corto

**Roles de base de datos y aislamiento.** El proceso conecta como un rol sujeto a
RLS, y el arranque falla cerrado si no lo es. Todo eso está en
[[Aislamiento-multi-inquilino]], que también explica por qué cruzar la frontera
de entidad devuelve 404 y nunca 403.

**Autenticación.** Verificación dual: el token propio (HS256, firmado con el
secreto de la instancia) y los de un proveedor OIDC (RS256/ES256 contra su JWKS).
La decisión sale del algoritmo del encabezado, no de la configuración, para que el
camino local y el del IdP coexistan. El primer inicio de sesión de una persona
nueva crea su usuario **con cero entidades accesibles**: la API contesta que no
tiene acceso hasta que un administrador se las conceda, y eso es diseño, no falla.

**A qué empresas llega cada persona.** Un permiso dice qué puede hacer alguien; su
lista de entidades dice sobre cuáles. Toda persona nace con la lista vacía, también
el dueño, y crear una entidad no se la da a nadie. La concede una persona activa con
`users:manage` (los roles `owner` y `admin` lo tienen), a otra o a sí misma:

```bash
mnemosine user access add ana@example.com "Aceros del Centro" --reason "lleva sus libros" --user yo@example.com
mnemosine user access add ana@example.com --all-entities --reason "socia del despacho" --user yo@example.com
mnemosine user access remove ana@example.com "Aceros del Centro" --reason "cambió de cliente" --user yo@example.com
```

`--user` dice quién concede el acceso; lo contesta también la sesión con el
proveedor de identidad, o ser el único usuario activo. La bitácora guarda quién, a
quién, cuáles, por qué, y la lista antes y después; `--dry-run` enseña el cambio sin
escribirlo. `--all-entities` da las entidades activas de hoy; una archivada se
concede sólo por su id exacto.

Quitarla rige desde la siguiente petición a la API, aunque el token ya estuviera
emitido, y desde la siguiente orden que pida ese acceso: el destino del IVA de una
cuenta o de un renglón, las prestaciones propias de un trabajador y la aprobación
del uso desatendido de la e.firma. A quien deba dejar
de actuar en el despacho se le archiva con `mnemosine user archive`.

Quitar el acceso no termina una aprobación del uso desatendido de la e.firma que esa
persona ya haya dado: sigue vigente hasta que vence o alguien la retira. `mnemosine
sat cred status` dice si hay una vigente, y esto la retira:

```bash
mnemosine sat unattended withdraw -e "Aceros del Centro" --reason "cambió de cliente" --user yo@example.com
```

`mnemosine user show <correo>` enseña el rol, los permisos y las entidades de
alguien. Con el proveedor de identidad, la primera de la lista es la que usa la API
cuando una petición no nombra ninguna, y el comando avisa si un cambio la mueve.
`mnemosine user list` cuenta esas mismas. El agente no puede correrlos.

Si otra herramienta guardó el id de una entidad con otra grafía (en mayúsculas, entre
llaves o sin guiones), es la misma entidad para la API, para `user show` y para
quitarla. Sólo la aprobación del uso desatendido de la e.firma compara el texto del
id: si la rechaza a un dueño o a un administrador que ya tiene la entidad, concédesela
de nuevo con `user access add`. El comando guarda el id canónico en lugar de las otras
grafías, lo dice y lo deja en la bitácora; si ya estaba, no cambia nada.

Otra herramienta también puede haber guardado la lista de entidades, el rol o los
permisos como un texto con la lista dentro. La API los lee ahí. No los leen el destino
del IVA, las prestaciones propias de un trabajador ni la aprobación del uso desatendido
de la e.firma, que rechazan. `mnemosine user show` lo dice, con la orden que lo cambia:

- **Las entidades.** `user access add` las guarda como lista sólo si nombra todas las que
  el texto tiene; si falta una, no escribe nada y dice cuál, porque guardarla le abriría
  esas comprobaciones sin que nadie lo pidiera. `user access remove` quita la que se nombra
  y deja el resto como estaba.
- **El rol y los permisos.** Conceder una entidad no los toca. Se guardan como listas, sin
  añadir nada, con `user access add <correo> --stored-rights --reason "<texto>"`, que pide
  `users:manage` y deja su renglón en la bitácora.
- **Lo que no es una lista** (un objeto, un número, un texto cualquiera). Las entidades se
  vacían con `user access remove <correo> --all-entities` y se conceden de nuevo. El rol y
  los permisos los escribe otra vez `mnemosine init --section users`, con el mismo correo:
  busca al usuario sin distinguir mayúsculas y cambia el que ya existe, sin pedir contraseña.
- **Un rol guardado como texto que contiene `system`.** Ese nombre es de la cuenta interna
  del despacho, que los comandos no enseñan: `--stored-rights` lo rechaza sin escribir, para
  que la persona no quede activa y fuera de `user list`, `user show` y `user archive`. Se le
  escribe un rol del catálogo con `mnemosine init --section users`, o se archiva.

**A quién se vincula un primer inicio de sesión.** La identidad se guarda por
proveedor y sujeto, y quien ya está vinculado entra por ahí aunque su correo
cambie. La primera vez, si en el despacho ya existe un usuario con ese correo, la
identidad se vincula a él sólo si se cumplen dos cosas; si no, no se escribe nada:

- **El correo está verificado.** Lo dice el proveedor con `email_verified`. Sin
  eso la API contesta 403 y explica qué hacer: verificar el correo en el proveedor
  y volver a entrar.
- **El usuario está activo.** Uno desactivado recibe 401, igual que si ya
  estuviera vinculado.

Hay proveedores que no envían `email_verified`; Microsoft Entra ID no lo hace por
omisión. No hay un comando para vincular una identidad a mano: quien administra la
instalación declara que confía en los correos de ese proveedor con
`AUTH_OIDC_TRUSTED_EMAIL_ISSUER`, que lleva su issuer, el mismo valor que
`AUTH_OIDC_ISSUER`. Está vacío por omisión. Úsalo sólo si nadie más que los
administradores del proveedor puede fijar el correo de una cuenta. Un
`email_verified` que llega en falso se rechaza aunque el issuer esté declarado.

**El token local.** Un token firmado con `JWT_SECRET` tiene que traer `iat` y `exp`,
no tener más edad que `JWT_ACCESS_EXPIRATION` (una hora por omisión) y nombrar a un
usuario que exista en su inquilino y esté activo. De las entidades que trae valen
sólo las que ese usuario tiene concedidas en ese momento. Una petición que no nombra
entidad trabaja sobre la primera del token: si el usuario ya no la tiene, la API
contesta 403 y no pasa a otra. También contesta 403 si no queda ninguna, o si el
token no nombra ninguna. Si la persona ya tiene la entidad y la API la niega, revisa
las que nombra el token: conceder el acceso otra vez no lo cambia. Ningún comando los emite: son para un script propio de la
instalación. Con `AUTH_LOCAL_TOKENS=false` la API no acepta ninguno y sólo entran
los del proveedor.

**Desactivar a alguien cierra su acceso en la siguiente petición.** `user archive`
apaga al usuario, y la API lo consulta en cada petición por los dos caminos. El
navegador entra por el gateway, que usa la misma API. La tabla `sessions` guarda una
fila por petición con token del proveedor y nada la lee: hoy no se puede cerrar una
sola sesión sin desactivar al usuario.

## Sesión de navegador (W0)

El tablero no guarda tokens en el navegador. El gateway (`src/gateway/`) cambia
el código de autorización por tokens **en su proceso**, los guarda en memoria y
le entrega al navegador sólo una cookie `__Host-` opaca: `HttpOnly`, `Secure`,
`SameSite=Strict`, sin `Domain`. El token nunca toca JavaScript del cliente.

- **Lo que el navegador puede pedir**: GET y HEAD bajo `/v1`, y nada más; todo
  otro método sale 405 antes de mirar la sesión.
- **Contra CSRF**: cabecera propia obligatoria, `Sec-Fetch-Site: same-origin`
  cuando viene, y `Origin` exacto en lo que escribe (que hoy es sólo la salida).
- **Contra rebinding**: cualquier `Host` distinto del origen público sale 421;
  se exceptúa `GET /healthz`, para que una sonda pueda llamar a la IP del pod.
- **Contra XSS**: CSP sin `unsafe-*`, con `require-trusted-types-for 'script'`,
  y una vista que sólo escribe texto.
- **Límites**: sesión inactiva 30 min, vida máxima 8 h, y un tope por cuenta
  además del global. Las sesiones viven en memoria: un reinicio saca a todos, y
  el gateway corre en **una** instancia. No hay secreto de sesión que configurar.
- **Lo que el gateway no es**: no firma tokens, no habla con la base y no agrega
  nada. Seis criterios ejecutables lo sostienen (`E2.1`), y el registro de la
  auditoría está en [docs/auditorias/W0.md](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/W0.md).

**Credenciales del CLI.** Llavero del sistema primero; archivo con permisos 0600
como último recurso — el patrón de `gh`
([`src/auth/token-store.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/auth/token-store.ts)).
Nunca en archivos de configuración.

**Llaves de proveedores de modelo.** El perfil sólo nombra la **variable de
entorno** (`api_key_env`), jamás la credencial. También admite un comando que
imprime la credencial (`api_key_cmd`, el patrón de git/kubectl/aws), útil para
gestores de secretos. Detalles en [[Proveedores-de-modelo]].

**Cifrado en reposo de datos no-bóveda.** AES-256-GCM para cuentas bancarias,
CLABE y similares, con la llave de `ENCRYPTION_KEY`. Cambiarla después vuelve
ilegible lo ya escrito, así que se fija antes de la primera escritura. De un
empleado se cifran el SSN y la cuenta bancaria. Su RFC, su CURP, su NSS y su
sueldo se guardan legibles, protegidos por el aislamiento y los permisos; cifrar
los tres identificadores es de la 1.1. El detalle está en
[«Retención y cifrado» del alcance](https://github.com/sedecim-com/Accounting/blob/main/docs/SCOPE.md).

**Limitador de tasa.** Hay uno **antes** de autenticar, con cubeta propia por IP:
sin él, verificar una firma JWT —trabajo de CPU— era gratis para quien no tiene
credenciales, y bastaba con inundar el endpoint con tokens basura. También cubre
`/public/v1`, que sirve sin credenciales. Sin Redis, degrada a un conteo en
memoria: es un freno **por proceso** —varias instancias multiplican la cuota y un
reinicio la olvida—, así que Redis sigue siendo lo correcto en producción, pero
un freno imperfecto vence a ninguno.

**Escrituras del agente.** No hay ninguna directa. Todo pasa por `ai_drafts` /
`ai_external_ops` y lo aprueba una persona; los topes de
[`src/ai/floor.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/floor.ts)
sólo se combinan con `Math.min`, nunca `Math.max`. Un camino que postee sin esa
aprobación, o que levante ese piso, es una vulnerabilidad y no un detalle de
diseño. Ver [[El-agente-y-sus-limites]].

---

## Cómo reportar una vulnerabilidad

**No abras un issue y no mandes un PR con el arreglo.** Un diff público **es** la
divulgación: publica el camino de ataque antes de que exista la corrección, y en
un repositorio público las bitácoras de CI también son legibles por cualquiera.

Usa el canal privado de GitHub:

```
Security → Report a vulnerability
https://github.com/sedecim-com/Accounting/security/advisories/new
```

Es privado entre quien reporta y quien mantiene el repositorio hasta que haya
arreglo. El compromiso es acusar recibo en **72 horas**; si en ese plazo no hubo
respuesta, insiste por el mismo canal antes de considerar cualquier divulgación.

El orden de prioridad —por lo que cuesta reparar el daño una vez hecho—, qué está
fuera de alcance y la postura de divulgación coordinada están en
[SECURITY.md](https://github.com/sedecim-com/Accounting/blob/main/SECURITY.md).
En resumen, arriba de la lista: fuga entre inquilinos, custodia de credenciales
fiscales, escrituras de la IA sin revisión humana, integridad contable, y
autenticación y autorización.

---

## Para seguir

- [[Aislamiento-multi-inquilino]] — los roles de clúster, las políticas y las dos
  fronteras.
- [[Auditorias]] — qué queda registrado y cómo se lee.
- [[Base-de-datos-y-migraciones]] — las migraciones 033, 035 y 041, en contexto.
- [[El-tablero-y-los-criterios]] — el criterio E0.3 y por qué un criterio mal
  escrito es peor que ninguno.
- [[Puesta-en-marcha]] — qué variables hay que fijar antes de la primera
  escritura.
