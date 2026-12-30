# RUNBOOK — Accounting (mnemosyne)

> **Estado honesto:** no hay un despliegue de producción declarado (`catalog-info.yaml`: `lifecycle: experimental`). Hoy mnemosyne se instala en el equipo del despacho y se opera con el CLI. Este runbook cubre esa operación. Lo que un despliegue compartido añadiría —alertas, on-call, canary, ventana de congelamiento— queda marcado **pendiente** y se llena con #333.

## Contactos

| Rol | Quién |
|---|---|
| Owner y CODEOWNER | @vic2099 |
| Revisión independiente de PRs | Witness (`witness-vic[bot]`) |
| On-call | **pendiente**: no hay rotación mientras no haya despliegue compartido |

## Diagnóstico

| Síntoma | Primer paso | Dónde seguir |
|---|---|---|
| Algo no arranca o no conecta | `mnemosyne doctor` | `docs/wiki/Solucion-de-problemas.md` |
| La API no responde | `GET /health` y `GET /ready` | `docs/wiki/Puesta-en-marcha.md` |
| Un inquilino ve datos de otro | **Incidente de seguridad**: detener la instalación y avisar al owner. No se depura en caliente | `docs/wiki/Aislamiento-multi-inquilino.md` |
| El agente propone algo raro | Nada se postea sin aprobación: rechazar el borrador y reportar con el id del draft | `docs/wiki/El-agente-y-sus-limites.md` |

## Respaldo y restauración

- `mnemosyne backup create`, `mnemosyne backup verify --restore` y `mnemosyne backup restore`.
- **Quien pierde la llave de los respaldos pierde sus respaldos.** Cada archivo de `backup create` y de `backup export` va cifrado, sólo lo abre la llave de `BACKUP_KEY_FILE`, y no hay otra entrada. Sin esa llave no se hace ningún respaldo, tampoco el que corre solo.
- El volcado no lleva la bóveda: su carpeta se copia aparte, y su llave también (ver «Secretos»).
- CI ensaya la restauración en cada corrida (job «Ensayo de restauración»). Un respaldo que nunca se restauró no cuenta como respaldo.
- `backup restore` crea la base nueva con la codificación y el orden del texto de la base respaldada, y **no la deja lista para usarse**: al terminar imprime, en orden, lo que falta (roles y permisos, dueño, `.env`, `npm run migrate`, `doctor`) con sus comandos. Con `--json` van en `nextSteps`.
- **Una restauración a medias es una falla**, en `backup restore` y en `backup verify --restore`: el código de salida no es cero, no hay ✔ y el manifiesto la anota como fallida. Lo que queda depende de cómo terminó:
  - `pg_restore` no llegó al final (lo mataron, se cortó el archivo o la conexión): la base nueva se elimina. Vuelve a intentarlo.
  - Llegó al final, pero con errores o con menos tablas, políticas de aislamiento, llaves primarias y foráneas, restricciones CHECK o disparadores de los que lleva el respaldo: el error dice qué falta y la base nueva se conserva, sólo para copiar lo que sí salió. No apuntes el programa a ella.
- El manifiesto dice cuántos objetos lleva el respaldo (`contents`). Uno anterior no lo dice: se compara con lo que el propio archivo lista, y la salida nombra lo que no se pudo comparar.
- Con el rol de respaldos de la guía es normal un aviso de `pg_restore` sobre una extensión que instaló el administrador (`pg_stat_statements`, por ejemplo). No es una falla.
- Un respaldo hecho antes de que se cifraran no lleva sello, y nada muestra que esté como se hizo: `backup restore` y `backup verify --restore` lo rechazan, y se restaura con `--allow-unsealed`, con un aviso antes de empezar. Úsalo sólo con un archivo cuyo origen conozcas. `backup list` dice en la columna `encryption` cuál es cuál.

### La llave de los respaldos

Es un archivo propio, distinto del de la bóveda (`VAULT_KEY_FILE`): perder o filtrar uno no toca lo que cierra el otro. En Windows se niega, como la de la bóveda.

- **Crearla, una sola vez**, con el usuario que hace los respaldos:
  1. Una carpeta sólo de ese usuario (`mkdir -m 700 …`). No puede ser la de los respaldos, contenerla ni estar dentro de ella.
  2. `mnemosyne vault key create --output <archivo>`, y su ruta absoluta en `BACKUP_KEY_FILE`. El trabajo de cada noche lee el mismo `.env`.
  3. Dos copias fuera de este equipo y aparte de los respaldos.
  4. `mnemosyne backup create` y `mnemosyne backup verify <archivo> --restore`.
- **Restaurar en otro equipo:** pon ahí una copia de la llave, en una carpeta propia y con `chmod 600`, y su ruta en `BACKUP_KEY_FILE`. El manifiesto dice en `encryption.keyId` qué llave es, y el error también si pusiste otra.
- **Cambiarla**, si pudo quedar expuesta: crea otra y apunta `BACKUP_KEY_FILE` a ella. Los respaldos anteriores se siguen abriendo sólo con la anterior: consérvala mientras los conserves, y para abrir uno ponla en esa corrida (`BACKUP_KEY_FILE=<anterior> mnemosyne backup restore …`).
- **Una exportación** (`backup export`) no se restaura. Se abre con `mnemosyne backup decrypt <archivo> --output <ruta>`, que deja una copia sin cifrar con permisos 600: bórrala al terminar. Para entregarla a otra persona, entrega esa copia por un medio seguro, nunca la llave.

## Actualizar a una versión nueva

[`Production-upgrade.es.md`](wiki/Production-upgrade.es.md) ([inglés](wiki/Production-upgrade.md)) dice el orden: respaldo restaurado de prueba, todo detenido, tag, build, `npm run migrate` y `doctor` en verde. Dice también qué queda en la base si una migración falla a medias, y cómo volver a la versión anterior con el respaldo.

**Una copia anterior del programa no trabaja sobre una base ya actualizada** (MNE-001-1391). Si la base tiene aplicada una migración con un número mayor que el de la última que trae esa copia:

- **En la terminal**, un comando que usa la base termina con código 5 antes de leer nada del despacho. Siguen sirviendo `doctor`, que lo marca como falla, los respaldos (`backup create`, `verify`, `list` y `restore`), la ayuda y lo que no usa la base.
- **La API** no arranca: termina con código 1 antes de escuchar, y su log dice `newer_database` con el número de migraciones y la última.
- **`npm run migrate`** termina en rojo antes de aplicar un archivo y antes de volver a poner las políticas de aislamiento de esa copia, que no conocen las tablas nuevas.

El mensaje dice cuántas migraciones son, la última y las dos salidas: actualizar esa copia, o volver al respaldo de antes. Se pregunta una vez, al empezar: lo que ya estaba corriendo no se detiene solo, así que detén todo antes de migrar. Una copia anterior a la 1.0.0 no sabe preguntarlo: después de actualizar, no abras ninguna.

Una copia que no puede leer sus propias migraciones (un build que las perdió, una carpeta sin permiso) no puede compararse con la base, así que también se detiene, en la terminal, en la API y en `npm run migrate`, y el mensaje nombra la carpeta. Si lo que no contesta es la base, la terminal y la API siguen como siempre, y `npm run migrate` termina en rojo sin tocar las políticas.

**Una instalación de prueba anterior al nombre Mnemosyne no se actualiza: se crea de nuevo** (MNE-001-1459, 30 dic 2026). Cambiaron los roles de la base, el usuario de sistema, la carpeta `~/.mnemosyne`, las variables `MNEMOSYNE_*`, el archivo `mnemosyne.config.json` y las marcas de los archivos sellados, los respaldos, los paquetes de cierre y la bóveda, y el programa no reconoce la grafía anterior. Crea una base nueva, corre `scripts/provision-roles.sql` y `npm run migrate`, y empieza con `mnemosyne init`. Lo anterior no se borra: se abre con la versión que lo hizo. Si actualizas una copia del repositorio que ya usabas, saca antes de ella la carpeta oculta de su bóveda y su archivo de configuración: `.gitignore` ya no los nombra con la grafía anterior y `git add` los tomaría.

## Liberar una versión

**Una sola regla para el número:** la versión es la SemVer de `package.json`, `mnemosyne --version` imprime ese número, y la etiqueta es el mismo número con una `v` delante (MNE-001-966).

| Cuándo | Versión | Etiqueta |
|---|---|---|
| Candidato, mientras la rama `release` se estabiliza | `1.0.0-rc.N`: `1.0.0-rc.1`, `1.0.0-rc.2`, … | `v1.0.0-rc.N`, sobre `release` |
| Versión, al fusionarse `release` a `main` | `1.0.0` | `v1.0.0`, sobre `main` |

- **Quién cambia el número, y en qué PR:** el coordinador, en un PR propio contra `develop`, antes de la promoción que lo lleva; `release` y `main` sólo reciben promociones (ADR-0008). Ese PR no trae nada más: `npm version 1.0.0-rc.1 --no-git-tag-version` cambia `package.json` y `package-lock.json`, y `npm run openapi` regenera `docs/openapi.json`, que también lleva el número.
- **Quién pone la etiqueta:** el owner, después de fusionar la promoción (#1080). Antes de empujarla, sobre el commit etiquetado: `npx vitest run tests/supply/package-version.spec.ts`, que falla si la etiqueta y `package.json` no dicen lo mismo. La CI no lo ve: sus clones no traen etiquetas.
- **La evidencia del candidato:** `npm run release:evidence -- <commit> --build`, con ese commit en el árbol de trabajo y sin cambios, imprime lo que se comprobó sobre él (MNE-001-973). Va al cuerpo del PR de `release` a `main` y a las notas de la versión. Lo que falta o falla se lee así, y lo que sólo puede comprobar el owner queda en su lista, sin marcar. `--build` borra y reconstruye `dist/`.
- **No se publica en npm:** `private: true` en `package.json` lo impide. Si el owner quiere publicarlo, lo dice en #1080.

### La lista de cada corte

Se sigue entera y en orden, una vez por versión ([ADR-0008](adr/0008-develop-release-branches.md)). **El coordinador** congela, comprueba el candidato y abre los dos PR, con esta lista en el cuerpo de cada uno. **El owner** dictamina, fusiona los dos, pone la etiqueta y publica. Los comandos usan `VERSION` y `SHA`, del paso 2: en otra terminal, se ponen otra vez.

**1. Antes de congelar (coordinador).** Por PR contra `develop`, como cualquier cambio:

- `package.json` ya dice el número de la versión.
- Las notas de la versión y su gemela existen en `docs/releases/`, y su tabla de tareas Must abiertas es la de «Open Must tasks» de la evidencia, sin lo que el candidato ya trae.
- `docs/HISTORY.md` tiene la fila de cada PR fusionado, y el backlog, su estado.

**2. Congelar (coordinador).** El PR sale de la rama `develop`, así que **nada se fusiona a `develop` hasta que cierre el paso 5**: lo que entrara antes viajaría en la versión sin haberse comprobado. El candidato es un commit, no una rama:

```bash
VERSION=1.0.0
git fetch origin --tags
SHA=$(git rev-parse origin/develop)
git show "$SHA:package.json" | grep '"version"'
gh api "repos/sedecim-com/Accounting/commits/$SHA/check-runs?per_page=100" --jq '.check_runs[] | "\(.conclusion // .status) \(.name)"' | sort
git rev-list --count "origin/main..$SHA"
```

La versión es la de `VERSION`, y todo dice `success`, salvo `Commit subjects` y `Branch flow`, que sólo corren en un PR. Uno en `cancelled` o `in_progress` no cuenta como verde. La última línea dice cuántos commits lleva la versión.

**3. Comprobar el candidato (coordinador).** En un árbol de trabajo aparte, con su `npm ci` y el `.env` de las pruebas; sin base de datos, el tablero no se puede evaluar:

```bash
git worktree add --detach "../candidato-$VERSION" "$SHA"
cd "../candidato-$VERSION"
npm run -s release:evidence -- "$SHA" --build > "../evidencia-$VERSION.md"
npx vitest run tests/supply/package-version.spec.ts tests/docs/release-notes.spec.ts
npx tsx scripts/historial-estado.ts --check
npx tsx scripts/language/commit-subjects.ts --range "origin/release..$SHA"
npm audit --omit=dev
```

- **La evidencia** termina en 0 si nada falta ni falla, y en 1 si algo falta o falla. Lo que quede abierto se dice en el PR; que se libere así lo decide el owner.
- **Los asuntos:** en el PR hacia `release`, el check `Commit subjects` juzga todo lo que `develop` trae, y puede salir en rojo por un asunto que ya está ahí. La historia no se reescribe, y ese check no está entre los requeridos: los asuntos que nombre se copian al PR.
- **`npm audit`** da cero, o cada excepción queda escrita en la issue de la liberación, con su motivo.

**4. La pasada de seguridad y el dictamen (MNE-001-975).** Sin esto no hay etiqueta:

- **El coordinador** corre la revisión de seguridad sobre lo que cambió desde la versión anterior; en la 1.0, `git diff 711ad88f.."$SHA"`. Lo que encuentre va por el canal privado de [`SECURITY.md`](../SECURITY.md), nunca a una issue pública ni al cuerpo de un PR.
- **El owner** deja en #1080 un dictamen por cada issue reservada, sólo con su número: **hecha en esta versión**, o **aceptada para después**, con su motivo. En la 1.0 son #96, #185, #589, #590, #591, #593, #598, #599, #674, #675 y el paso operativo de #370.
- **El owner** confirma la protección de push de secretos y la regla de las ramas. Así se leen:

```bash
gh api repos/sedecim-com/Accounting --jq '.security_and_analysis.secret_scanning_push_protection.status'
gh api repos/sedecim-com/Accounting/rules/branches/main --jq '.[] | select(.type == "pull_request") | .parameters.allowed_merge_methods'
```

La primera dice `enabled`. La segunda debe decir sólo `merge`, en `main` y en `release`: es un ajuste del owner, y mientras diga otra cosa, el botón de los pasos 5 y 6 se elige a mano.

**5. De `develop` a `release`.** El coordinador abre [el PR](https://github.com/sedecim-com/Accounting/compare/release...develop), con esta lista y la evidencia en el cuerpo. Con los checks requeridos en verde, **el owner lo fusiona con «Create a merge commit»**, nunca con squash ni con rebase: sólo así la etiqueta queda sobre la historia de `develop`. Después:

```bash
git fetch origin
git rev-list --count "origin/release..$SHA"
git diff --stat "$SHA" origin/release
```

La cuenta es 0 y el `diff` no imprime nada. Desde aquí `develop` vuelve a recibir PR.

**6. De `release` a `main`.** Igual, con [el segundo PR](https://github.com/sedecim-com/Accounting/compare/main...release): lo abre el coordinador, y el owner lo fusiona con commit de fusión. Se comprueba con las mismas tres líneas, con `origin/main` en lugar de `origin/release`.

**7. La etiqueta (owner).** Sobre `main`, en un clon sin cambios y con su `npm ci`. Se comprueba antes de empujarla:

```bash
VERSION=1.0.0
git fetch origin
git switch --detach origin/main
git tag -a "v$VERSION" -m "mnemosyne $VERSION"
npx vitest run tests/supply/package-version.spec.ts
git push origin "v$VERSION"
```

Si la prueba falla, la etiqueta no se empuja: `git tag -d "v$VERSION"`, y se corrige el número por el camino del paso 1.

**8. El release de GitHub (owner).** Su cuerpo son las notas y, debajo, la evidencia del paso 3, que está en el PR:

```bash
{ cat "docs/releases/$VERSION.md"; echo; cat "../evidencia-$VERSION.md"; } > "../release-$VERSION.md"
gh release create "v$VERSION" --verify-tag --title "mnemosyne $VERSION" --notes-file "../release-$VERSION.md"
```

**9. Comprobación final (coordinador).**

```bash
git fetch origin --tags
git tag --list 'v*'
git rev-parse "v$VERSION^{commit}" origin/main
git rev-list --count "origin/main..$SHA"
gh api "repos/sedecim-com/Accounting/releases/tags/v$VERSION" --jq '.html_url'
gh api "repos/sedecim-com/Accounting/actions/workflows/release-sbom.yml/runs?per_page=1" --jq '.workflow_runs[] | "\(.head_branch) \(.conclusion)"'
```

La lista trae `v1.0.0`; las dos líneas de `rev-parse` son el mismo commit; la cuenta es 0; el release tiene su página; y el inventario de dependencias de esa etiqueta terminó en `success`. Además, el paso 2 de [`Production-install.es.md`](wiki/Production-install.es.md), seguido en una carpeta vacía con esa etiqueta, imprime la versión.

**10. Después del corte (coordinador).** Un PR contra `develop`:

- En `docs/HISTORY.md`, una fila para cada uno de los dos PR de promoción, y en el backlog, hechas las tareas del corte.
- **Sólo en el primer corte**, los renglones que dicen que todavía no lo hubo: en este documento, «hasta el primer corte no hay tag anterior al que volver» (sección «Rollback»); en el ADR-0008, «Este ADR se revisa en el primer corte de `release`» y «Hasta que el owner las active, `develop` y `release` **no están protegidas**». El de [`docs/SCOPE.md`](SCOPE.md), «todavía no hay un primer corte» (sección «Operación»), lo aprueba el owner, porque ese documento está firmado. Al cambiarlos se borra también este punto.

**Lo que esta lista no decide:** un arreglo que no puede esperar a la siguiente versión sigue la sección de `hotfix/*` del ADR-0008, y el despliegue en la plataforma es #372.

## Rollback

- **Código:** revertir el PR y reinstalar. Cada fusión de `release` a `main` deja un tag (ADR-0008); hasta el primer corte no hay tag anterior al que volver (#338). Si el PR traía una migración ya aplicada, su archivo se queda en el árbol: sin él, si era la última, el programa ve una base más nueva que él y se niega a trabajar.
- **Volver a la versión anterior con la base ya migrada:** con el código solo no se puede, porque esa versión se niega («Actualizar a una versión nueva»). Se restaura el respaldo de antes, como dice «Volver» en [`Production-upgrade.es.md`](wiki/Production-upgrade.es.md). En Cloud Run, una instancia de la revisión anterior termina antes de escuchar, así que no atiende ninguna petición, y su log dice por qué (`newer_database`).
- **Esquema:** una migración nueva que deshace; una migración aplicada nunca se edita (`AGENTS.md`, «Límites»).
- **Datos contables:** no se borran. Un asiento equivocado se corrige con otro asiento; el mayor es inmutable por diseño.

## Apagar al agente

El agente nunca escribe el mayor ni sistemas externos, así que apagarlo no pierde datos. Todo lo pendiente queda en las colas `ai_drafts` y `ai_external_ops`.

- **En una instalación:** quitar cada credencial del proveedor de modelo que el agente puede usar. El trabajo sigue por el camino manual (#319): sin credencial, `ingest` corre sólo la capa determinista y deja el resto en la bandeja. Las fuentes, una por una, y cómo apagar cada una:
  - **La variable del perfil** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, … la que nombra su `api_key_env`): borrarla o vaciarla donde viva, sea tu shell, el `./.env` de la carpeta o `~/.mnemosyne/.env`. Recuerda que `./.env` gana sobre `~/.mnemosyne/.env`, y que una llave en `./.env` le sirve a todo el que corre mnemosyne en esa carpeta.
  - **`api_key_cmd`** del perfil, en `~/.mnemosyne/config.json` o en el `mnemosyne.config.json` de la carpeta: quitar la clave, o el perfil. El de un archivo de proyecto sólo corre si lo aprobaste (MNE-001-452): borrar `~/.mnemosyne/project-approvals.json` retira todas tus aprobaciones, y `"project_helpers": "never"` en tu `~/.mnemosyne/config.json` no corre ninguno. Un helper aprobado corre en la carpeta del proyecto, con el `./.env` de esa carpeta en su entorno; un script del proyecto que nombre queda aprobado por su contenido, y un comando que se encuentra por PATH o npx, sólo por su nombre. Un `api_key_cmd` de proyecto se acepta sólo en tres formas, con `env NOMBRE=valor` opcional delante: un script del proyecto corrido directo (`./tools/key.sh`), `sh`, `bash`, `node`, `python`, `python3`, `ruby` o `perl` seguido de inmediato por un script del proyecto (`sh tools/key.sh`), o un comando de fuera del proyecto que no carga nada de él (`gcloud auth print-access-token`). Cualquier otra forma (comillas, `$`, `;`, `npm run`, `make`, `npx`, `python3 -m` o `python3.12 -m`, un argumento o un valor de `env` que apunta al proyecto, `env PATH=…`) se rechaza y no se puede aprobar. Un script que carga otros archivos del proyecto queda aprobado sólo por su propio contenido.
  - Para un perfil `anthropic`, además, lo que el SDK de Anthropic lee por su cuenta (el espejo es de `@anthropic-ai/sdk` 1.23.0):
    - `ANTHROPIC_API_KEY`, aunque el perfil nombre otra variable;
    - `ANTHROPIC_AUTH_TOKEN`: borrarla;
    - una línea `x-api-key` o `Authorization` en `ANTHROPIC_CUSTOM_HEADERS`: quitar esa línea, o la variable;
    - la sesión de `ant auth login`: el perfil activo (el de `ANTHROPIC_PROFILE`, si no el de `active_config`, si no `default`) es `configs/<perfil>.json` bajo `ANTHROPIC_CONFIG_DIR`, si no `$XDG_CONFIG_HOME/anthropic`, si no `~/.config/anthropic` (en Windows, `%APPDATA%\Anthropic`). Para cerrarla, borrar ese archivo y `credentials/<perfil>.json`. El SDK rechaza `active_config` y `configs/<perfil>.json` si otro usuario los puede escribir o si son de otro usuario que no es root, y entonces `doctor` y `providers` dicen que falta la credencial aunque los archivos sigan ahí: para volver a usar la sesión, `chmod go-w` sobre el archivo (o `chown`, si es de otro); para cerrarla, borrarlos igual. En Windows no se revisa ni el dueño ni el permiso;
    - la federación de identidad de cargas de trabajo: borrar `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN` y `ANTHROPIC_IDENTITY_TOKEN_FILE`; con una sola de las tres entradas fuera ya no cuenta.
  - **Un perfil por omisión que no pide llave** (`ollama`, un `base_url` de loopback, un NIM propio): cambiar `default_provider` (o `MNEMOSYNE_PROVIDER`) a uno sin credencial, o detener el servidor local.
  - Después, `mnemosyne doctor` y `mnemosyne providers` nombran cualquier fuente que quede: la respuesta es la misma en los dos, y ninguno corre un helper ni imprime una llave.
- **Kill switch de los agentes que desarrollan el repo:** **pendiente** (#332).

## Secretos

- Nunca en el repo ni en el chat (invariante 7). Si uno aparece en el historial se considera comprometido: **primero se rota, después se limpia**.
- Las credenciales fiscales viven en la bóveda (`src/services/vault/`), cifradas. `VAULT_BACKEND` elige cuál: en producción, `local-file` (este equipo) o `aws-secrets-manager`. Sin ninguna no se guarda ni se usa una e.firma, y `mnemosyne doctor` lo marca como falla (`vault-backend-usable`).
- La llave de Contalink es de cada entidad (#357, ADR-0004): vive en la bóveda y `external_system_credentials` guarda sólo la referencia, el RFC y el estado. Se registra con `mnemosyne init --section import` (opción 1), que la pide con eco oculto. El RFC lo **declara quien registra la llave**: debe ser el de la entidad y se vuelve a comparar con el RFC vigente de la entidad en cada uso, pero nada consulta a Contalink qué compañía abre esa llave. `CONTALINK_API_KEY` se retiró y ya no se lee (`mnemosyne doctor` avisa si sigue en `.env`): un despliegue que la tenía deja de leer y escribir en Contalink hasta registrar la llave de cada entidad. Sin llave, o con la de otro RFC, la operación aprobada vuelve a `pending` con el motivo, no sale ninguna llamada y el CLI termina con el código de bloqueo.

### La bóveda local (`local-file`)

Cada secreto es un archivo cifrado (AES-256-GCM, modo 600) en `VAULT_DIR`, y la llave es otro archivo, `VAULT_KEY_FILE`, fuera de esa carpeta. Protege contra quien copie la carpeta, la base o un respaldo, y contra otro usuario del equipo. No protege contra root ni contra quien ya corre programas como el usuario de Mnemosyne, ni contra el robo de un equipo con el disco sin cifrar. En Windows se niega: ahí no se pueden comprobar los permisos.

- **Ponerla en marcha**, con el usuario que corre Mnemosyne:
  1. Crea una carpeta para la llave, sólo de ese usuario (`mkdir -m 700 …`). No puede ser `VAULT_DIR`, contenerla ni estar dentro de ella.
  2. `mnemosyne vault key create --output <archivo>` crea la llave e imprime su id, nunca la llave. Guarda dos copias fuera de línea, nunca junto a los respaldos: la llave y la carpeta juntas abren todo.
  3. Pon `VAULT_BACKEND=local-file`, `VAULT_DIR` y `VAULT_KEY_FILE`, las dos en ruta absoluta, y corre `mnemosyne doctor`: dice el backend y el id de la llave.
- **Respaldar:** `mnemosyne backup create` no lleva nada de la bóveda. Su manifiesto dice en `vault` el backend y el id de la llave (`keyId`) del entorno en que corrió: córrelo con las mismas variables que la API. Si no pudo leer la llave, respalda igual, `keyId` queda en `null` y `keyRefused` dice por qué. Con cada respaldo, copia tú la carpeta `VAULT_DIR`; está cifrada.
- **Restaurar:** pon la copia de `VAULT_DIR` de la misma fecha que el volcado, y en `VAULT_KEY_FILE` la llave cuyo id dice el manifiesto. Después, `mnemosyne doctor` cuenta las credenciales activas cuyo archivo falta, es de otra versión o está con otra llave, y nombra las tres primeras de cada caso: ésas se vuelven a cargar.
- **Rotar**, cuando la llave pudo quedar expuesta o se va quien la tenía, no por calendario:
  1. Detén la API y los trabajos. Crea la llave nueva con `vault key create`.
  2. `mnemosyne vault key rotate --new-key-file <archivo>`. Si se interrumpe, repite el mismo comando, con `VAULT_KEY_FILE` todavía en la anterior: termina lo que falta.
  3. Pon `VAULT_KEY_FILE` en la nueva, arranca, corre `doctor` y haz un respaldo nuevo con su copia de la carpeta.
  4. La rotación no toca las copias viejas de la carpeta: siguen abriendo con la llave anterior. Para que dejen de abrir, destruye esa llave y sus copias. Si conservas una copia vieja para restaurarla, conserva también su llave.
- **Revocar** (`mnemosyne sat cred revoke`) borra el archivo del secreto. Una copia de la carpeta hecha antes sigue abriendo con la llave de entonces: si la copia pudo salir de tus manos, rota la llave y destruye la anterior.
- **Si se pierde la llave no hay recuperación.** Los libros quedan intactos. Crea otra llave, apunta `VAULT_KEY_FILE` a ella y vuelve a cargar cada credencial: la e.firma con `mnemosyne sat cred add`, la llave de Contalink con `mnemosyne init --section import`.
- **Cambiar de `VAULT_BACKEND` no mueve los secretos.** `doctor` cuenta las credenciales que siguen guardadas en otro backend y nombra las tres primeras. Al volver a cargar una, queda en el nuevo.

## Dónde vive el `.env`

El CLI, la API y los guiones cargan `./.env` y, después, `~/.mnemosyne/.env` (`src/config/env-file.ts`); **`./.env` gana** si ambos definen la variable. El `./.env` se toma en dos casos (MNE-001-975):

- **La carpeta es la de la instalación**: el checkout o el paquete donde vive el programa que corre, por su ruta real. No hay nada que hacer. Es el caso de `~/mnemosyne` con su `.env`, de la CI, de un worktree y de la imagen de Docker.
- **Aprobaste ese archivo**, con `mnemosyne config approve` corrido en la carpeta, como `direnv allow` con un `.envrc`. Muestra la ruta y los nombres de las variables, nunca un valor, y pregunta. La aprobación es sólo tuya y para ese contenido: si el archivo cambia, vuelve a pedirla.

En cualquier otra carpeta el `./.env` no da nada: un renglón en stderr nombra el archivo y el comando, y el programa sigue con tu shell y tu `~/.mnemosyne/.env`. Para un servicio o un trabajo programado que corre en otra carpeta, lee el archivo y corre ahí una vez `mnemosyne config approve --yes`, con la cuenta que lo corre; o pasa los ajustes al `~/.mnemosyne/.env` de esa cuenta. Las aprobaciones se guardan como un hash en `~/.mnemosyne/project-approvals.json`, junto con las de `mnemosyne providers approve`: borrar ese archivo las retira todas.

`mnemosyne init` (cualquier sección que escriba: infraestructura, identidad o IA) usa el que ya se tome; si no hay ninguno, pregunta (por omisión `./.env` en el checkout de la instalación, `~/.mnemosyne/.env` en cualquier otra carpeta), y sin terminal aplica esa misma regla y dice cuál eligió. El `./.env` que init crea queda aprobado, y uno aprobado lo sigue estando después de que init lo edita. Uno sin aprobar no lo lee ni lo escribe: usa `~/.mnemosyne/.env`. El archivo queda en modo 600 y `~/.mnemosyne/` en 700, aunque ya existieran más abiertos.

La llave de un proveedor que tecleas en `mnemosyne init --section ai` es tuya y va siempre a `~/.mnemosyne/.env`, aunque exista `./.env`: una llave en `./.env` le sirve a todo el que corre mnemosyne en esa carpeta. Si un `./.env` que se toma define esa variable vacía (como la trae `.env.example`), init borra esa línea, porque taparía tu llave; si la define con valor, la deja y te avisa que en esa carpeta gana.

## El orden del texto de la base

La base de un despliegue ordena el texto con **`en_US.utf8`** de glibc, el orden de la CI, o con su sustituto ICU **`en-US-u-ka-shifted-kv-symbol`** donde el sistema no trae ese locale. El sustituto da el mismo orden, salvo entre dos textos con las mismas letras y cifras que difieren en sus signos (MNE-001-786; la medición está en `src/database/ci-collation.ts`).

El orden queda fijo al crear la base. `docs/wiki/Production-install.md` la crea con `en_US.UTF-8`, y `docker/docker-compose.yml`, con el sustituto, sólo cuando el volumen está vacío. `mnemosyne backup restore` conserva el de la base respaldada; si el servidor no lo tiene, lo dice al terminar. Corre `doctor` después de restaurar.

`mnemosyne doctor` avisa en «Orden del texto» cuando la base ordena de otro modo. Es un aviso, no una falla, y no cambia nada: lo que puede variar es el orden de las listas por nombre, código o folio. Para igualarla, con la aplicación y sus trabajos programados detenidos, y como administrador de Postgres:

```bash
pg_dump --format=custom --file=mnemosyne.dump mnemosyne
psql -d postgres -c "CREATE DATABASE mnemosyne_nueva TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US-u-ka-shifted-kv-symbol'"
pg_restore --exit-on-error --dbname=mnemosyne_nueva mnemosyne.dump
```

Después apunta a `mnemosyne_nueva` cada URL de base del `.env` y corre `mnemosyne doctor`. La base anterior queda intacta: bórrala cuando la nueva esté comprobada, y con ella el volcado, que trae los datos de todos los inquilinos.

## Corregir una cifra de ley

Las cifras de ley son de toda la instalación: `legal_parameters`, `inpc_serie` y `mx_isn_tasas_estatales`, que un despacho agrega con `legal-parameter import`, `inpc import` e `isn rate set`, y las tarifas y parámetros de nómina, `tax_tables` y `tax_parameters`, que sólo cargan las migraciones. El programa agrega cifras con su fecha y no cambia ni borra ninguna (MNE-001-655). Una cifra mal capturada la corrige a mano **quien administra la instalación**, así:

1. **Comprueba la cifra en su fuente oficial** (DOF, INEGI, el periódico oficial del estado) y guarda la liga. Sin fuente no se corrige.
2. **Respalda:** `mnemosyne backup create`.
3. **Entra como `mnemosyne_owner`:** `psql "$MIGRATION_DATABASE_URL"`. El rol del programa, `mnemosyne_app`, no tiene ese permiso.
4. **Cambia una sola fila, en una transacción**, nombrando su llave completa y la cifra equivocada. Si `UPDATE` no contesta `UPDATE 1`, escribe `ROLLBACK;` y revisa la llave. Por ejemplo, un INPC:

   ```sql
   BEGIN;
   SELECT * FROM inpc_serie WHERE anio = 2026 AND mes = 3 AND base = '2018-Jul2=100';
   UPDATE inpc_serie SET valor = 143.201 WHERE anio = 2026 AND mes = 3 AND base = '2018-Jul2=100' AND valor = 134.201;
   COMMIT;
   ```

   | Tabla | Llave de la fila | Lo que se corrige |
   |---|---|---|
   | `inpc_serie` | `anio`, `mes`, `base` | `valor`, `publicado_el` |
   | `legal_parameters` | `jurisdiction`, `key`, `effective_from` | `value`, y con ella `source_url` y `source_note` |
   | `mx_isn_tasas_estatales` | `estado`, `vigencia_desde` | `tasa`, `vigencia_hasta`, y con ella `fundamento` |

5. **Anota** quién corrigió, qué día, la cifra anterior, la nueva y la liga de la fuente, junto con lo que imprimió `psql`: estas tablas no llevan bitácora.
6. **Avisa a cada despacho de la instalación.** Lo ya calculado con la cifra anterior no cambia solo: el papel de trabajo o la corrida en borrador se vuelve a calcular, y lo que ya está en el mayor se corrige con otro asiento.

- **Una tasa del ISN que se capturó sin fecha de término** se cierra con el mismo procedimiento antes de capturar la siguiente: `UPDATE mx_isn_tasas_estatales SET vigencia_hasta = '2027-01-01' WHERE estado = 'JAL' AND vigencia_desde = '2026-01-01' AND vigencia_hasta IS NULL;`. La fecha es el primer día de la tasa nueva.
- **`tax_tables` y `tax_parameters`** no se corrigen a mano: la corrección es una migración de una versión nueva. Abre una issue con la fuente.
- **Si `npm run migrate` se detiene en la 417** porque `tax_tables` tiene un tramo más de una vez, el mensaje dice cuáles. Lee esas filas, comprueba cuál es la de la ley, borra las demás por su `id` (`DELETE FROM tax_tables WHERE id = '…';`, una por una, en una transacción) y vuelve a correr `npm run migrate`.
- **Si `npm run migrate` se detiene en la 429** porque `legal_parameters` ya tiene, en cualquier día de 2027, otra cifra u otra unidad del subsidio para el empleo, el mensaje dice la llave, la fecha, el motivo y qué dice el decreto del DOF del 28 de diciembre de 2026; lo que la fila tiene escrito no lo repite: léela con el `SELECT` del paso 4. No cargó nada. Comprueba la cifra en el decreto, corrige esa fila con los pasos de arriba (`value`, `unit`, `source_url` y `source_note`) y vuelve a correr `npm run migrate`. Si la fila es de un decreto posterior y su cifra es la correcta, **no la borres**: después de la 429 ya no se podría volver a cargar, porque su fecha coincide con una de las que carga o cae entre ellas. Deja la actualización detenida, sigue con la versión que tenías y abre una issue con la liga del decreto: hace falta una migración que lo contemple. No calcules nómina de 2027 con la versión nueva hasta que `npm run migrate` termine y `mnemosyne legal-parameter list` muestre la vigencia correcta. Una corrida de 2027 que ya se calculó con la cifra anterior se vuelve a calcular si no está aprobada.

## Un CFDI guardado dos veces

El UUID de un CFDI nombra el mismo documento en mayúsculas y en minúsculas, y cada entidad guarda uno solo. Antes de la 1.0 se comparaba letra por letra, así que una base puede tener el mismo CFDI dos veces, una con cada escritura. En ese caso `npm run migrate` se detiene en la 420, nombra cada uno y no cambia nada. **Quien administra la instalación** los ve así, antes o después de que se detenga; sólo lee:

```bash
sudo -u postgres psql -X -d mnemosyne < scripts/cfdi-case-pairs.sql
```

Sale un renglón por cada fila, y los del mismo CFDI van juntos. `produced` dice qué salió de cada una: una factura de proveedor, una póliza, un pago o un cobro.

1. **Respalda:** `mnemosyne backup create`.
2. **Decide cuál se queda.** Si sólo una produjo algo, ésa. Si las dos produjeron, el gasto o el pago está dos veces en los libros: la contadora decide cuál vale y deshace la otra **con el programa**, para que quede su reversa: `mnemosyne bill void`, `mnemosyne payment reverse` o `mnemosyne receipt reverse`. Mientras `npm run migrate` no termine, no subas ningún CFDI.
3. **Quita la fila que sobra** con `sudo -u postgres psql -X -d mnemosyne`, una por una. En lugar de los ids de ejemplo van los de la lista. Si algo no sale como dice el comentario, escribe `ROLLBACK;` y revisa.

   Un CFDI repetido en `xml_documents`. Se va también lo que el clasificador anotó de la fila que sobra:

```sql
\set se_queda '00000000-0000-0000-0000-000000000001'
\set sobra '00000000-0000-0000-0000-000000000002'
BEGIN;
UPDATE journal_entry_supports s SET xml_document_id = :'se_queda'
 WHERE s.xml_document_id = :'sobra'
   AND NOT EXISTS (SELECT 1 FROM journal_entry_supports k
                    WHERE k.journal_entry_id = s.journal_entry_id AND k.xml_document_id = :'se_queda');
DELETE FROM journal_entry_supports WHERE xml_document_id = :'sobra';
UPDATE pre_registrations SET status = 'duplicate', xml_document_id = NULL, updated_at = NOW()
 WHERE xml_document_id = :'sobra';
DELETE FROM cfdi_classifications c USING xml_documents x
 WHERE x.id = :'sobra' AND c.entity_id = x.entity_id AND c.cfdi_uuid = x.cfdi_uuid;
-- DELETE 1: la que se queda es el mismo CFDI, de la misma entidad.
DELETE FROM xml_documents x USING xml_documents k
 WHERE x.id = :'sobra' AND k.id = :'se_queda' AND k.id <> x.id
   AND k.entity_id = x.entity_id AND lower(k.cfdi_uuid) = lower(x.cfdi_uuid);
COMMIT;
```

   Una fila que sólo se repite en `cfdi_classifications`. Se queda la que tiene póliza en `produced`:

```sql
\set sobra '00000000-0000-0000-0000-000000000002'
BEGIN;
-- DELETE 1
DELETE FROM cfdi_classifications WHERE id = :'sobra' AND journal_entry_id IS NULL;
COMMIT;
```

   Un pago en `vendor_payments`, o un cobro en `customer_payments`, con el complemento de pago de otro. La fila no se borra: el que ya deshiciste en el paso 2 deja de nombrar el complemento:

```sql
\set sobra '00000000-0000-0000-0000-000000000002'
BEGIN;
-- UPDATE 1
UPDATE vendor_payments SET cfdi_uuid = NULL, cfdi_pago_indice = NULL
 WHERE id = :'sobra' AND status IN ('reversed', 'void');
COMMIT;
```

4. **Vuelve a correr la lista.** Sin renglones, `npm run migrate` ya no se detiene.
5. **Anota** qué fila se quitó, qué día, quién lo decidió y lo que imprimió `psql`.

## Trabajos programados

`mnemosyne jobs run-due`, el tic que corre cron o launchd, gasta la credencial de modelo de **quien lo corre** (#646). Qué trabajos vencidos de la entidad corre lo elige cada operador en su propio `~/.mnemosyne/config.json`, con `"jobs": { "run_due": "adopted" }` o `"all"`:

- **`adopted`**: sólo los que ese operador adoptó. Cada vencido que salta sale con su id y `mnemosyne jobs adopt <id>`; queda vencido para quien sí lo adoptó.
- **`all`**: todos, como antes; la primera línea dice que corre con su credencial trabajos que crearon otras personas.
- **Sin definir**: igual que `all`, sin cambiar ningún horario, y stderr nombra los trabajos que corrió sin que su operador los adoptara. Elegir cualquiera de los dos valores calla el aviso.

La adopción vive en `~/.mnemosyne/adopted-jobs.json` (0600), por usuario del sistema: dos personas que comparten una cuenta del sistema comparten la lista, como ya comparten la credencial. `jobs create` adopta el trabajo para quien lo crea; `jobs adopt --list` muestra las adoptadas y `jobs unadopt <id>` quita una. Nada de esto va a la base ni a un archivo de proyecto, y la clave en un `mnemosyne.config.json` de proyecto no se lee (el tic lo avisa). Un `adopted-jobs.json` que no se lee detiene el tic con `adopted` y sólo avisa sin definir o con `all`.

## Identidad con Cognito

Con `AUTH_OIDC_PROVIDER=cognito`, la API acepta los access tokens del user pool (#369):

- `AUTH_OIDC_ISSUER` es el issuer del pool, `https://cognito-idp.<región>.amazonaws.com/<id del pool>`, y `AUTH_OIDC_CLIENT_ID` lista, separadas por comas, las app clients cuyos tokens se aceptan. `AUTH_OIDC_AUDIENCE` no se lee: esos tokens no traen `aud`.
- Un token pasa si verifican su firma, su issuer y su vigencia, `token_use` es `access` y su `client_id` está en la lista. Un ID token, otra app client u otro issuer reciben 401.
- `cognito:groups` llega a la identidad igual que `groups`, y es informativo: los permisos salen de `users`, no del IdP.
- El access token de Cognito no trae correo. Quien no tiene su identidad vinculada en `identities` no se puede dar de alta con él (401), salvo que el pool agregue `email` al access token con un disparador de pre-generación de tokens. Con el correo en el token, vincularse a un usuario que ya existe exige `email_verified` (o `AUTH_OIDC_TRUSTED_EMAIL_ISSUER`), y la atribución desde la terminal lo exige siempre. El mapeo de identidad y tenant es #371.
- `AUTH_OIDC_PROVIDER` es también la llave de `identities`: cambiarla en un despliegue que ya tiene usuarios desata sus vínculos.
- El gateway web no arranca con `cognito`: verifica `aud`, y la GUI está fuera del MVP.

## Renovación semestral del corpus normativo

Las NIF y NIIF que consulta el agente (`src/ai/docs/ifrs-registry.json`) y las leyes que aplica el sistema comparten un solo corte: el `verified_at` del registro (#133, respuesta 2 del 2026-11-15). La prueba de frescura de `tests/ai/niif-registry.spec.ts` corre en cada CI y se pone en rojo, en todo PR y en `develop`, cuando el corte pasa de N meses (`FRESHNESS_MAX_MONTHS` en `docs/PROCESS.md`). Ésa es la alarma: no hay tarea programada (respuesta 1).

- **Con `verified_at` 2026-09-06 y N = 6, la prueba se pone en rojo el 2027-04-06 (UTC).** El 2027-03-06 el corpus cumple justo seis meses y todavía pasa. Renueva antes del 2027-04-06 y, después, cada seis meses. `tests/scripts/corpus-renewal.spec.ts` exige que esta sección diga el `verified_at` vigente y su fecha: al subir el corte, cámbialos aquí.
- **Primero, el informe:** `npx tsx scripts/corpus-renewal.ts` imprime la edad del corte, la fecha en que la prueba se pone en rojo, las fichas `confidence: medium` y cada fila de la semilla de parámetros legales con su `sourceUrl`. Con `--http`, donde la red lo permita, añade el código HTTP de cada fuente del registro y de la semilla; una fuente que no contesta se anota y el resto sigue. Detrás de un proxy, córrelo con `NODE_USE_ENV_PROXY=1` (Node 22.21 o posterior), o `fetch` no lo usa. Es de sólo lectura: no escribe nada ni abre issues.

**NIF y NIIF**

1. Revisa `sources_of_truth` y cada liga de las fichas contra su página vigente. Un 200 no basta: dos páginas del CINIF contestan 200 con una pantalla de registro. Cuenta lo que dice la fuente abierta.
2. Corrige en la misma pasada lo que cambió: la ficha del registro y el `niif-*.md` o `nif-*.md` que la desarrolla; relee las fichas `confidence: medium`. Una norma cambiada que no se pueda corregir en esta pasada abre su issue, una por norma, con la plantilla `.github/ISSUE_TEMPLATE/ticket.md`.
3. Regenera el índice con `npx tsx scripts/build-niif-indice.ts` y corre `npm test`: no basta `tests/ai/niif-registry.spec.ts`, porque otras pruebas leen los manuales y `tests/accounting/nif-citations.spec.ts` fija líneas exactas de `nif-marco.md` y `nif-validaciones.md`.

**Leyes**, en la misma pasada y sin `verified_at` propio

4. Cada fila de la semilla de parámetros legales (`src/services/jurisdiction/legal-parameters-seed.ts`) contra su `sourceUrl` y su `sourceNote`: el valor y la fecha de entrada en vigor siguen siendo los de la fuente. Busca también si ya salió un valor posterior: una nota fechada del DOF no cambia, y el valor nuevo sale en otra (la UMA, cada enero; los salarios mínimos, cada diciembre; el subsidio para el empleo, por decreto). La consulta toma la última fila en vigor, así que la que falta deja regir la anterior sin aviso. Un valor nuevo cuenta como ley cambiada (paso 7).
5. Las tablas de nómina (`tax_tables`, `tax_parameters`) y las filas de `legal_parameters` que siembran las migraciones, que lista `rg -l "(INSERT INTO|UPDATE) (legal_parameters|tax_tables|tax_parameters)" src/database/migrations`, y las que el motor de nómina trae escritas en su código (la tabla de vacaciones de la LFT, el tope de 25 UMA del salario base de cotización), que lista `rg -l -w "LFT|LSS|LISR" src/services/payroll`. Como en el paso 4, cada una contra su fuente, y buscando si ya salió una tabla o un valor posterior.
6. Los manuales del agente que citan ley. Los lista `rg -l -w "LISR|LIVA|LIEPS|CFF|LFT|LSS|RMF|DOF" src/ai/docs`.
7. Cada ley cambiada abre su issue, una por ley, con la misma plantilla. La renovación no toca la semilla ni las migraciones: el cambio lo hace el PR de esa issue.

**Cerrar la renovación**

8. `verified_at` sube sólo cuando se revisaron las dos cosas, NIF y leyes; subirlo sin revisar es la mentira que la prueba existe para evitar (`docs/PROCESS.md`). El PR que lo sube dice qué fuentes de ley revisó (filas de la semilla, tablas de nómina y manuales), qué issues abrió y qué contestó `--http`. Al subirlo, cambia en esta sección el `verified_at` y sus fechas (el script imprime la nueva), regenera el índice otra vez (`npx tsx scripts/build-niif-indice.ts`: su pie lleva `verified_at`) y corre `scripts/verify.sh` antes de abrir el PR.

## Pendiente para un despliegue compartido

Alertas sobre los SLO que declara `docs/SCOPE.md` («Operación»), on-call, canary con rollback automático, y ventana de congelamiento en el cierre de mes de los despachos: #333.
