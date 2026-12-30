# Puesta en marcha

Esta página instala mnemosine desde cero y termina con un asiento real posteado al mayor. Es deliberadamente más larga que el arranque rápido del [README](https://github.com/sedecim-com/Accounting/blob/main/README.md): aquí se explica qué hace cada paso y qué se rompe si se salta.

Si ya lo tienes corriendo y algo falla, vete a [[Solucion-de-problemas]]. Para instalar una versión en el equipo de un despacho, en modo de producción, sigue [[Production-install.es]].

---

## Antes de empezar

**Node ≥ 22.12.** No es una recomendación: el campo `engines` del [`package.json`](https://github.com/sedecim-com/Accounting/blob/main/package.json) lo exige, y `npm ci` se queja.

**PostgreSQL 15.** Es la versión contra la que corre todo: la CI levanta `postgres:15` y el `docker-compose.yml` usa `postgres:15-alpine`. Nada del esquema exige 15 en particular, pero es lo único probado.

**`psql` en el PATH.** Hace falta una vez, para provisionar los roles. Ese paso no lo puede hacer la aplicación (ver más abajo por qué).

**`openssl`.** Para generar la llave de cifrado. Cualquier fuente de 32 bytes aleatorios sirve; `openssl rand -hex 32` es la que la propia guía del `.env` sugiere.

**Redis: opcional.** Es caché y limitador de peticiones de la API REST. Si no está, [`src/services/cache/redis.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/services/cache/redis.ts) atrapa el fallo de conexión, imprime `Redis not available, caching disabled` y sigue sin caché. El CLI no lo necesita en ningún camino.

El binario **no se instala como comando global**. Todo lo que en esta página aparece como `mnemosine <algo>` se invoca así:

```bash
npm run mnemosine -- <comando>
```

El `--` es obligatorio: sin él, npm se queda las banderas en vez de pasárselas al programa.

---

## Clonar e instalar

```bash
git clone https://github.com/sedecim-com/Accounting.git
```

```bash
cd Accounting && npm ci
```

`npm ci` y no `npm install`: respeta el `package-lock.json` al pie de la letra y borra `node_modules` antes de empezar. Una instalación que resuelve versiones por su cuenta es una instalación distinta de la que pasó la CI.

---

## El archivo `.env`

```bash
cp .env.example .env
```

El [`.env.example`](https://github.com/sedecim-com/Accounting/blob/main/.env.example) lleva sus propias notas en español; esta sección las amplía. El archivo real **nunca se versiona**, y el asistente de `init` lo escribe con permisos `600` porque carga secretos.

### `NODE_ENV`

`development` mientras trabajas en tu máquina. Es lo que decide si el proceso tolera los secretos de desarrollo; ver abajo.

### `PORT`, `API_VERSION`, `APP_NAME`

Sólo los usa el servidor REST (`npm start`). El CLI los ignora. `APP_NAME=mnemosine` es cosmético: si la variable falta, el código cae a `accounting-core`, que es el nombre del paquete.

### `DATABASE_URL`

La cadena de conexión de la **aplicación**. Va como el rol `mnemosine_app`: sólo DML, no posee nada, sujeto a RLS. Sin contexto de inquilino no ve una sola fila, y eso es correcto.

En una instalación de desarrollo sin roles provisionados puedes apuntarla a tu superusuario y todo «funcionará» — con la trampa de que RLS no filtrará nada y una política ausente jamás se notará. `doctor` te lo dirá con todas sus letras en la comprobación «Aislamiento por inquilino».

### `DATABASE_POOL_MIN` / `DATABASE_POOL_MAX`

Tamaño del pool. El `.env.example` sugiere `2` y `10`; si las dejas vacías el código usa `5` y `20`.

### `MIGRATION_DATABASE_URL`

La cadena del **operador**: el rol `mnemosine_owner`, dueño del esquema, el único que hace DDL. La usa exclusivamente `npm run migrate`. Si está vacía, cae a `DATABASE_URL`, que es lo habitual en desarrollo y lo incorrecto en cualquier otro sitio.

### `REDIS_URL`

Opcional. Vacía significa `redis://localhost:6379`, y si ahí no hay nadie, no pasa nada (ver arriba).

### `JWT_SECRET`, `JWT_ACCESS_EXPIRATION`, `JWT_REFRESH_EXPIRATION`

`JWT_SECRET` verifica los tokens locales de la API REST; en producción necesita al menos 32 caracteres. `JWT_ACCESS_EXPIRATION` es la edad máxima de uno de esos tokens, contada desde su `iat` y escrita con su unidad; `JWT_REFRESH_EXPIRATION` no la lee nadie todavía. Las dos expiraciones tienen un detalle que conviene saber: el `.env.example` trae `15m` y `7d`, pero si **borras** esas líneas el código no se queda sin valor, cae a `1h` y `30d`. Vacío no es lo mismo que ausente en tu cabeza, pero para `process.env` sí lo es: ambos casos caen al valor por omisión del código.

### `ENCRYPTION_KEY`

64 caracteres hexadecimales — 32 bytes:

```bash
openssl rand -hex 32
```

Cifra las cuentas bancarias, las CLABE y el material de la e.firma y los CSD.

### Por qué `JWT_SECRET` y `ENCRYPTION_KEY` pueden ir vacías en desarrollo

Porque el código tiene valores por omisión para las dos, y en desarrollo son exactamente lo que quieres: nada que generar, nada que compartir entre quienes trabajan en el proyecto, la suite de pruebas corriendo sin ceremonia.

Y ése es justamente el peligro. Un valor por omisión de desarrollo que sobrevive a producción no es un secreto débil: es un secreto **publicado**. `dev-secret-change-me` está en este repositorio, así que cualquiera con una copia puede fabricar un token de acceso para cualquier inquilino y cualquier rol. Y una llave de cifrado de 32 bytes de ceros significa que las cuentas bancarias y las credenciales fiscales están guardadas en algo que parece texto cifrado y no lo es.

Por eso [`src/config/index.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/config/index.ts) **lanza y se niega a arrancar** con `NODE_ENV=production` mientras cualquiera de los dos siga puesto. Tres decisiones dentro de ese cerrojo merecen explicación:

1. **No es una advertencia.** Una advertencia en una bitácora que nadie lee es precisamente cómo esta clase de defecto llega a producción.
2. **Reconoce más de un secreto.** La lista `PUBLISHED_JWT_SECRETS` incluye el valor por omisión del código *y* el que `docker/docker-compose.yml` le pasa al contenedor, que es otra cadena distinta e igualmente legible por cualquiera con un clon. Una puerta que sólo conociera el primero dejaría arrancar un compose volteado a producción y se declararía comprobada.
3. **Se dispara al importar el módulo, no al levantar el servidor.** Así cubre también al CLI y al corredor de migraciones: un operador que corre `mnemosine` contra producción sin `ENCRYPTION_KEY` está escribiendo las mismas filas desprotegidas que escribiría la API.

### Por qué `ENCRYPTION_KEY` hay que fijarla ANTES de la primera escritura

Es cifrado simétrico: los datos escritos con una llave sólo se leen con esa llave. Cambiarla después vuelve **ilegible** todo lo ya cifrado — las cuentas bancarias de los proveedores, las CLABE, el material de la e.firma. No hay rotación automática ni recifrado en la puesta en marcha, así que el momento barato de decidirla es antes de que exista la primera fila; después ya no es un cambio de configuración, es una migración de datos que nadie escribió.

Si arrancaste con la llave de ejemplo, `doctor` no lo tolera: «ENCRYPTION_KEY es la llave de EJEMPLO (ceros)» sale como `fail`, no como advertencia.

### `MNEMOSINE_TENANT`

El inquilino por omisión del CLI. Tiene su sección propia más abajo.

### `TEST_ADMIN_DATABASE_URL`

Sólo para `npm run test:integration`, que crea y destruye una base efímera por corrida y por tanto necesita un rol con `CREATE DATABASE`. `mnemosine_owner` **no** lo tiene, a propósito. Detalles en [[Pruebas-y-CI]].

### Las demás variables

`.env.example` lista más, cada una con su nota. Entre otras: `DATABASE_SSL_MODE` y `DATABASE_SSL_CA` (TLS; sin valor explícito se infiere `disable` en local y `verify-full` fuera), `DATABASE_SSH_HOST` y compañía (túnel SSH hacia una base autoalojada, para no exponer el 5432 a internet), `DATABASE_PROVIDER`, `AUTH_OIDC_*` (identidad externa), `PAC_*`, `SAT_STATUS_MODE`, `RATE_LIMIT_*`, y la bandera de apagado que menciona [[Home]]: `PUBLIC_VERIFICATION_ENABLED`. (Hubo una segunda, `GRAPHQL_ENABLED`, que ya no enciende nada: la superficie se retiró en T14b.)

---

## Los dos roles de base

No es una formalidad de despliegue: es la pieza sin la cual el aislamiento entre clientes no significa nada.

**`mnemosine_app`** es la aplicación. Hace `SELECT`, `INSERT`, `UPDATE`, `DELETE` y nada más: sin DDL, sin `TRUNCATE`, sin `REFERENCES`, sin `CREATE` en el esquema. No posee ninguna tabla.

**`mnemosine_owner`** es el operador. Posee el esquema, corre las migraciones, entra por túnel, y es también el break-glass.

Son dos por dos razones que se cumplen a la vez:

- Ambos se crean `NOSUPERUSER` y **`NOBYPASSRLS`**. Ésa es la línea que hace que las políticas signifiquen algo: un rol que ignora RLS convierte cada política en decoración.
- Las tablas tienen que **pertenecer** al operador. `FORCE ROW LEVEL SECURITY` necesita a quién forzar; si las tablas siguen siendo de `postgres`, la RLS nunca se evalúa. El guion de provisión reasigna la propiedad por eso.

Hay además dos roles `NOLOGIN` que nadie usa para conectarse y que existen para problemas concretos: `mnemosine_verifier` (se asume con `SET LOCAL ROLE` dentro de la transacción de una consulta pública) y `mnemosine_refresher` (dueño de las vistas materializadas, porque un `REFRESH` corre la consulta definitoria como el dueño de la vista y un dueño sujeto a RLS reconstruiría la vista global con los lentes del inquilino que traiga la sesión — o vacía). El porqué completo está en [[Aislamiento-multi-inquilino]].

### Por qué los roles NO van en una migración

Porque son objetos de **nivel clúster**, no de esquema, y crearlos exige superusuario. El corredor de migraciones conecta como `mnemosine_owner`, que se crea `NOCREATEROLE` a propósito: literalmente no puede. Meterlos en la cadena de migraciones obligaría a correr las migraciones como superusuario, que es exactamente lo que este diseño evita.

Por eso viven aparte, en [`scripts/provision-roles.sql`](https://github.com/sedecim-com/Accounting/blob/main/scripts/provision-roles.sql), y se corren una vez a mano:

```bash
psql "$SUPERUSER_URL" -v app_pw="$MNEMOSINE_APP_PASSWORD" -v owner_pw="$MNEMOSINE_OWNER_PASSWORD" -f scripts/provision-roles.sql
```

El guion es idempotente y está pensado para reejecutarse: sirve tanto sobre un clúster recién creado, antes de la primera migración, como sobre una base ya migrada. Termina imprimiendo una tabla de verificación con `es_superusuario`, `ignora_rls` y `puede_entrar` para los tres roles con nombre — léela, es el punto entero del paso.

Un detalle que el propio archivo documenta como cicatriz: el `GRANT ... ON ALL TABLES` dice **todas** y lo dice en serio, así que reprovisionar sobre una base migrada le devolvía a la aplicación `UPDATE` y `DELETE` sobre `audit_log` y sobre la bitácora de accesos a la e.firma, deshaciendo en silencio lo que dos migraciones habían revocado. Hoy un bloque posterior vuelve a revocar esas dos tablas de sólo agregar, y un criterio de `plan:status` compara esa lista contra la de `rls-policies.sql` y falla si divergen.

**Orden correcto:** provisionar roles → migrar. Al revés, el bucle de `GRANT` de `rls-policies.sql` no encuentra a quién otorgar y sale sin hacer nada. Si ya migraste con otro rol, corre el guion después: pasa a `mnemosine_owner` las tablas, las vistas y las funciones, y la siguiente migración ya puede cambiarlas.

---

## Crear la base y migrar

```bash
createdb mnemosine
```

```bash
npm run migrate
```

Qué hace [`src/database/migrate.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/database/migrate.ts), en orden:

1. Abre un pool **propio** (`max: 1`) con `MIGRATION_DATABASE_URL`. No importa el pool de `connection.ts` a propósito: ése lleva el contexto de inquilino y el rol sin DDL.
2. Crea `public.migrations` si no existe.
3. Comprueba que ningún número de tres dígitos esté repetido. Hay cuatro duplicados históricos tolerados —`012`, `014`, `015`, `018`— que ya están aplicados en bases desplegadas y renumerarlos rompería instalaciones. Cualquier duplicado **nuevo** aborta la corrida y el mensaje te dice cuál es el siguiente número libre.
4. Aplica cada `.sql` pendiente. El `.sql` y su renglón en `public.migrations` van dentro de **una sola transacción**: antes eran dos, y un fallo entre ambas dejaba la migración aplicada y sin registrar, de modo que la siguiente corrida la re-ejecutaba —lo que revienta en cualquier migración no idempotente y, peor, vuelve a correr los rellenos de datos.
5. En el `finally` —siempre, incluso si una migración falló a mitad— reaplica [`src/database/rls-policies.sql`](https://github.com/sedecim-com/Accounting/blob/main/src/database/rls-policies.sql). Este paso estaba dentro del `try` y un fallo se lo saltaba: las migraciones que sí se habían aplicado quedaban con sus tablas creadas y sin política. Ésa es la fuga silenciosa que el bloque existe para impedir.
6. Si nada falló, y antes de soltar el candado que impide dos corridas a la vez, carga los códigos agrupadores del Anexo 24 que falten en `sat_codigos_agrupadores`. No cambia ni borra los que ya están, y no toca el código al que alguien le puso fecha de término, sea cual sea el día en que empieza su renglón. La lista es una para toda la instalación y cada empresa la consulta con su propio día, así que el día del servidor no cuenta: la carga toma como hoy el primer día que corre todavía en algún lugar (UTC-12), y `doctor` dice que están todos sólo si están vigentes en todos los días que corren en ese momento, hasta UTC+14; el mensaje dice cuáles son. Para el que venció y el SAT conserva, imprime `npm run --silent migrate -- --back-in-force <código>=<primer día>/<último día> --database=<nombre>@<identificador del servidor>`: agrega un renglón con esos días (`..` si no tiene término), sin aplicar migraciones, y se niega si la base no es la que nombra o si esos días ya no son los mismos. Cópiala con su `--silent`: sin él, npm repite en pantalla todo lo que se le escribió, aunque el migrador lo rechace. Con él, npm tampoco dice nada si la corres fuera de la carpeta del programa: si no ves ningún mensaje, no se hizo nada. El identificador lo lee cualquier rol, salvo que alguien le haya quitado ese permiso; entonces `doctor` no da la orden y dice qué permiso falta. Cualquier otro argumento que el migrador no conozca lo detiene antes de empezar.
7. Sale con código 1 si algo falló, aunque el endurecimiento haya corrido.

Esta página no dice cuántas migraciones ni cuántas tablas hay: la cifra caduca con la siguiente migración. Se pregunta al árbol y a la base:

```bash
ls src/database/migrations/*.sql | wc -l          # migraciones en el árbol
npm run mnemosine -- doctor                        # la partida «Migraciones» dice cuántas están aplicadas y cuáles faltan
psql "$MIGRATION_DATABASE_URL" -Atc \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'"
```

La numeración, los rangos y los duplicados están en [[Base-de-datos-y-migraciones]].

---

## Sembrar datos de demostración

```bash
npm run seed
```

Crea un inquilino `Demo Company`, un usuario `admin@demo.com`, una organización, una entidad legal `Demo Corp MX` (RFC genérico `XAXX010101000`, MXN, norma `mx_nif`), el ejercicio fiscal 2026 con sus doce periodos —los tres primeros abiertos, el resto en `future`—, un catálogo de cuentas mexicano, un cliente, un proveedor y una cuenta bancaria.

Al terminar imprime un recuadro con el **Tenant ID**, el **Entity ID** y el **User ID**. Ahí es de donde sale el UUID que va en `MNEMOSINE_TENANT`; anótalo antes de limpiar la terminal.

**Una trampa que vale la pena conocer.** `seed` escribe a través del módulo de conexión normal, es decir con `DATABASE_URL`, y lo primero que hace es insertar la fila del inquilino. Si ya provisionaste los roles, esa cadena apunta a `mnemosine_app`, que está sujeto a RLS y todavía no tiene contexto de inquilino al que acogerse. La CI resuelve esto de la forma explícita: en el job de aislamiento corre `npm run seed` con `DATABASE_URL` sobreescrito a la cadena de migración ([`.github/workflows/ci.yml`](https://github.com/sedecim-com/Accounting/blob/main/.github/workflows/ci.yml)). Haz lo mismo en local si ya separaste los roles:

```bash
DATABASE_URL="$MIGRATION_DATABASE_URL" npm run seed
```

---

## `MNEMOSINE_TENANT`, y qué hacer sin ella

Con RLS activa, cada comando necesita saber **sobre qué inquilino** trabaja. La precedencia es: bandera `-T, --tenant <uuid>` primero, variable `MNEMOSINE_TENANT` después, y clave `tenant` de `mnemosine.config.json` al final.

La bandera vale igual **antes** del comando (`-T <uuid> entity list`) que **después** (`entity list --tenant <uuid>`, o `-t <uuid>`): son la misma bandera y ganan las tres al entorno. Hasta el tramo T3 no era así —la forma larga se quedaba en la raíz, cada hoja volvía a fijar el inquilino desde `MNEMOSINE_TENANT` y lo pisaba— y pedir el despacho B devolvía, en silencio y con código 0, la balanza del A.

El inquilino se fija en un gancho `preAction` de commander, es decir **antes** de que corra el comando. Eso es deliberado: si se fijara dentro de cada acción, la propia resolución de entidades ocurriría sin lentes y `entities` vería las entidades de todos los clientes.

Pega el UUID en el `.env`:

```bash
MNEMOSINE_TENANT=<el Tenant ID que imprimió el seed>
```

**Si no la pones**, no revienta nada: los comandos corren sin contexto y las consultas no ven filas. La pista aparece donde más se nota — `entity list` responde «No hay entidades visibles. Si la base aplica aislamiento por inquilino, indica uno con --tenant <uuid> o MNEMOSINE_TENANT.» — y `status` reporta «sin contexto de despacho». Para una corrida suelta contra otro cliente, la bandera basta:

```bash
npm run mnemosine -- -T <uuid> entity list
```

Unos pocos comandos no exigen base de datos: `lang`, `providers`, y `doctor`, que te dice si falta.

---

## El camino asistido, si lo prefieres

```bash
npm run mnemosine -- init
```

Es un asistente en siete secciones, en un orden que no es arbitrario: cada una supone resueltas las anteriores. Sin base de datos no hay entidad; sin entidad no hay usuarios a quién atribuir; sin proveedor no hay agente; las políticas necesitan que la entidad exista para poder previsualizar su efecto sobre datos reales; y la importación va al final porque necesita entidad **y** proveedor, y es el puente de la instalación al trabajo de verdad.

- `language` — el idioma del CLI y del agente.
- `infra` — `.env`, conexión, migraciones, llave de cifrado. Reutiliza las mismas comprobaciones de `doctor`, más una prueba de humo de RLS: entra al inquilino fijado y corre un `SELECT` con alcance, de modo que la cadena entera (variable → `set_config` dentro de la transacción → política) se ejercita de verdad en vez de suponerse.
- `identity` — la entidad legal, y escribe `MNEMOSINE_TENANT` en el `.env`.
- `users` — los usuarios y sus roles.
- `ai` — el proveedor de modelo (ver [[Proveedores-de-modelo]]).
- `policies` — las decisiones contables del panel.
- `import` — traer la contabilidad de un sistema externo.

Admite `--status` para sólo ver el estado, `--section <id>` para una sola, y `-y` para no preguntar nada. El asistente **no guarda un archivo de estado**: el estado es el sistema, y se vuelve a derivar en cada invocación. Por eso invocar `mnemosine` a secas en una máquina virgen ofrece el asistente en vez de fallar.

---

## El primer ciclo real de trabajo

Cuatro comandos. Es todo el lazo: la IA propone, tú dispones, y el mayor cambia.

### 1. Ingesta

```bash
npm run mnemosine -- ingest facturas/*.xml
```

Toma CFDI en XML y los pasa por tres capas: reglas del despacho, clasificación con el modelo, y plan de asiento. El XML lo escribió un tercero, así que entra envuelto como **no confiable**: es dato, jamás instrucción.

El comando está declarado `irreversible` en el núcleo del CLI, lo que le añade `--dry-run`, `--yes` e `--idempotency-key` y **se lo niega al agente**. Con `--dry-run` corre sólo la capa determinista sin escribir nada, sin llamar al validador del SAT y sin llamar al modelo, y dice qué no calculó.

Por omisión **todo queda en borrador**. El auto-posteo se decide por precedencia —bandera > archivo del operador > política del panel > omisión— y `--no-auto-post` gana siempre. Aun encendido, `FLOOR_MAX_AUTO_POST` (50 000 en la moneda funcional de la entidad) recorta cualquier tope configurado por encima: un asiento más grande espera a un humano, diga lo que diga la configuración.

### 2. Ver lo que propuso

```bash
npm run mnemosine -- draft list
```

Lista los que esperan revisión, con su estado, fecha, descripción, número de renglones, total y confianza. Con `-s pending_review | approved | rejected` se elige el estado, y `draft show <id>` enseña uno completo.

### 3. Aprobar o rechazar

```bash
npm run mnemosine -- review
```

La cola interactiva. **Aprobar postea de verdad**: crea `journal_entries` y `journal_entry_lines` posteados. También está declarado `irreversible` y negado al agente. El borrador aprobado no toma un atajo hacia la base: entra por `createJournalEntry`, con todas las validaciones del motor, incluida la de que el periodo esté abierto —una regla que se revalida bajo el candado de fila, no sólo antes—.

`--dry-run` te muestra la cola completa sin abrir el prompt: lo que verías, sin poder aprobar nada.

### 4. Ver el efecto

```bash
npm run mnemosine -- report trial-balance show
```

Cargos, abonos y saldo final por cuenta, con su suma. Acepta acotar por periodo (`--as-of`, `--since`/`--until`), resumir a un nivel de cuenta (`--level`) y omitir saldos en cero (`--exclude-zero`). Nota que `report trial-balance` a secas es un menú, no un comando: la hoja es `show`.

La superficie completa está en [[Catalogo-de-comandos]] y, exacta y generada del propio binario, en [`src/ai/docs/cli-reference.md`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/docs/cli-reference.md).

---

## Cómo saber que quedó bien

```bash
npm run mnemosine -- doctor
```

Diseñado para responder «¿por qué no funciona?» sin leer código: cada comprobación dice qué está mal **y el comando que lo arregla**, nunca sólo el síntoma. Sale con código 1 únicamente si hay `fail` — un `warn` no debe romper una tubería de CI —, y admite `--json` para consumirlo desde un guion.

Lo principal de lo que revisa. Si la base no responde, sólo evalúa lo que no la necesita: sin base, las demás comprobaciones no significan nada.

| Comprobación | Qué responde |
|---|---|
| «Base de datos» | Si hay conexión, y con qué versión. |
| «Migraciones» | Cuántas aplicadas, y cuáles faltan por aplicar. |
| «Entidades legales» | Cuántas entidades activas hay. Cero es lo que ves antes del `seed` o del `init`. |
| «Roles de cuenta» | Si el catálogo tiene mapeados los roles de cuenta que el motor necesita — incluidas las **cuatro** de IVA: acreditable, pendiente de acreditar, trasladado y trasladado no cobrado. México acredita el IVA al pago, así que sin las cuatro el mayor no puede expresar el tratamiento que exige la ley. |
| «Mapeo contable de la nómina» | Si la nómina puede postear. Es `fail` sólo si la entidad tiene empleados activos: una entidad sin empleados no está mal configurada por no tener mapeo. |
| «Mapeo de claves de producto del SAT» | Calidad, no bloqueo: sin mapeo de `ClaveProdServ` cada CFDI recibido cae a la conjetura por patrón histórico. |
| «Impuestos patronales (EE. UU.)» | `fail` si hay empleados activos en EE. UU. y la tabla está vacía: las formas 940 y 941 la suman y con cero filas declaran cero impuesto patronal. |
| «Capacidad huérfana» | Tablas con lector y sin escritor, y exportaciones sin consumidor. Nunca es `fail`: lee sólo el código y desde el código no se puede saber si esta instalación usa esa capacidad. |
| «Transporte de la conexión» | TLS y túnel: si vas cifrado y si de verdad estás verificando el certificado. |
| «Coherencia del CLI» | Si el árbol del binario sigue casando con lo declarado. |
| «Aislamiento por inquilino» | **La importante.** No pregunta si RLS está activa, sino si además **significa algo**: si el rol con el que estás conectado es superusuario o tiene `BYPASSRLS`, reporta que la ignora y te dice que conectes como `mnemosine_app`. La diferencia entre creer que hay aislamiento y tenerlo. |
| «Integridad del mayor» | Si el mayor cuadra. |
| «Segregación de funciones (permisos)» | Permisos que, juntos, dejan a una persona ser quien propone y quien aprueba. |
| «Periodos reabiertos» | Periodos que se reabrieron y siguen abiertos. |
| «Trabajo pendiente» | Qué hay en cola esperando a un humano. |
| «Credenciales fiscales» | Vigencia de la e.firma y los CSD. |
| «Proveedor del modelo» | Qué perfil resuelve y con qué modelo. |
| «Llave de cifrado» | Si es tuya, si falta (`warn`) o si es la de ejemplo o mide mal (`fail`). |

Una instalación sana termina en «Todo en orden.» o en «Opera con avisos.». La de demostración sale con dos fallos esperados: los roles de cuenta, que siembra `mnemosine account role seed`, y el proveedor de modelo mientras no lo configures; sin él se puede trabajar a mano.

Y para saber en qué estado está el **proyecto**, no tu instalación, pregúntaselo a los dos medidores: `npm run plan:status` y `npm run catalogo:estado`. Cómo leerlos, en [[El-tablero-y-los-criterios]].
