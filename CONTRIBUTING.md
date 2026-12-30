# Cómo contribuir

Mnemosyne está en etapa de pruebas (`lifecycle: experimental`). Sólo se trabaja
con datos y credenciales sintéticos: usa `tests/fixtures/` o generadores
sintéticos. Hay que endurecer la política de fusión antes de usar datos o
credenciales reales, aunque el catálogo todavía diga `experimental`.

Lee también [SECURITY.md](SECURITY.md). Si lo que encontraste es una
vulnerabilidad, **no abras un PR con el arreglo**: repórtala en privado
primero, porque un diff público es la divulgación.

## Levantar el proyecto

Node 22.12 o superior (`engines` lo exige: vitest 5 no soporta menos) y
Postgres 15 para la suite de integración.

`xmllint` (de libxml2: `libxml2-utils` en Debian y Ubuntu, `libxml2` en
Homebrew). La suite unitaria valida el XML del Anexo 24 contra el XSD oficial
del SAT, que vive en `src/services/sat/anexo24/xsd/`. Sin `xmllint` esas
pruebas fallan; no se saltan. También es requisito EN EJECUCIÓN: `catalog seal`
y `balance seal` validan contra el XSD antes de descifrar la e.firma y otra vez
después de sellar, y sin `xmllint` se niegan. Desde #608 también lo es para
GENERAR: `catalog generate`, `balance generate`, `voucher generate` y
`subledger generate` pasan su archivo por el XSD, y sin `xmllint` no dan nada
por entregable. `mnemosyne doctor` dice si está. La
imagen de `docker/Dockerfile` lo instala (`libxml2-utils` en Alpine); cualquier
otro despliegue debe hacerlo.

```bash
scripts/setup.sh
```

Instala las dependencias y escribe un `.env` de desarrollo, pero sólo si no
tienes uno. También deja Postgres, la base, los roles y las migraciones listos
para `scripts/verify.sh`, integración incluida. Es idempotente: una segunda
corrida no cambia nada. El devcontainer (`.devcontainer/`) lo corre solo. El
detalle está en `docs/MVP.md` §7.

## Las puertas, en el orden en que fallan más barato

```bash
npm run typecheck          # tsc --noEmit sobre src/
npm run typecheck:tests    # tsc -p tsconfig.test.json --noEmit
npm test                   # vitest run (unitarias)
npm run plan:status        # el estado del plan no se escribe: se pregunta
```

`scripts/verify.sh` corre además la puerta `build` (`scripts/smoke-dist.sh`):
construye `dist` en limpio y arranca el binario que instala un despacho contra
una base propia, que crea y borra. Ningún otro paso ejecuta lo construido: todo
lo demás corre el fuente con `tsx`. Si añades a `src/` un archivo que no es
TypeScript y el programa lo lee, esa puerta falla hasta que `build:api` lo
copie a `dist`.

El estado de un paquete de trabajo **nunca se afirma a mano en prosa**. Se
consulta con `npm run plan:status`, que lo deriva de criterios comprobables. La
CI corre además `npm run plan:status -- --exigir=...` sobre la lista de
paquetes ya cerrados: es un trinquete, no un informe. Ese comando se pone rojo
si algo que estaba cerrado retrocede.

`npm run lint` ya es una puerta con dientes: ESLint 10 en configuración plana y
**con información de tipos** (`eslint.config.mjs`) sobre `src/`, `tests/` y
`scripts/`, con su propio trabajo en la CI. Los errores rompen la compilación;
las advertencias llevan trinquete —el `--max-warnings` que `package.json`
declara en el guion `lint`, congelado en lo medido— así que sólo pueden bajar.
**El número vive ahí y en ningún otro sitio**: llegó a estar escrito en tres
documentos con tres cifras distintas (1 239 aquí, 1 067 en la configuración,
1 117 el que de verdad corría), y un trinquete que dice tres números no es un
trinquete. Un PR que suba ese número sale rojo aunque
no haya escrito un solo error.

### Cobertura

`npm test` no basta para la CI: el job de unitarias corre también
`npx vitest run --coverage`, con umbrales por archivo sobre el motor contable
declarados en `vitest.config.ts`. No exigen trabajo nuevo; impiden la regresión.
Si tu cambio baja la cobertura de un archivo cubierto, la CI lo dirá.

### Integración (necesita Postgres)

```bash
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/mnemosyne_test
export MIGRATION_DATABASE_URL="$DATABASE_URL"
# Un rol con permiso de CREATE DATABASE: el global-setup crea y destruye una
# base efímera por corrida. Sin esta variable la suite se niega a arrancar.
export TEST_ADMIN_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres

npm run migrate
npm run test:integration
```

Corre en serie a propósito: varias pruebas cuentan filas sobre una base
compartida.

### Aislamiento por inquilino

La CI tiene un job aparte porque **corriendo como superusuario la RLS no filtra
nada**: una política ausente jamás se detectaría. La aplicación conecta como el
rol `mnemosyne_app`. Si tocas RLS, alcances o migraciones, reproduce ese job
localmente:

```bash
psql "$SUPERUSER_URL" -v app_pw=... -v owner_pw=... -f scripts/provision-roles.sql
npm run migrate      # con MIGRATION_DATABASE_URL: las migraciones sí necesitan al dueño
npm run seed
bash scripts/verify-isolation.sh
```

## Flujo de trabajo

1. Haz fork y crea una rama con nombre propio (`fase-0-1-cli-y-cimientos`,
   `aud-7-bitacora`, no `patch-1`).
2. Un PR por idea. Un PR que arregla tres cosas no se puede revisar ni revertir.
3. PR contra `develop`: el flujo es `feature → develop → release → main`
   (`docs/adr/0008-develop-release-branches.md`). El ruleset `branch rules`
   (`id: 8202428`) protege `develop`, `release`, `main`, `dev`, `uat`, `beta` y
   temporalmente `claude/next-1-1`: PR obligatorio, `require_code_owner_review:
   true`, `dismiss_stale_reviews_on_push: true`, resolución de hilos
   obligatoria, y ni borrado ni `push --force`. Únicamente `OrganizationAdmin`
   tiene exención de bypass (ningún bot —ni `sedecim-wright[bot]` ni
   `sedecim-warden[bot]`— tiene bypass). En la etapa de pruebas, A2 es el valor
   por omisión. Fuera de las seis rutas de [`.github/CODEOWNERS`](.github/CODEOWNERS),
   GitHub puede cerrar el PR con auto-merge tras los nueve checks de CI y
   **`warden/review`** en verde para el HEAD exacto, incluso en D3 o D4.
   Sólo si el diff toca una de esas rutas, `warden` marca `FUSION-HUMANA` y el PR
   exige `APPROVE` de `@vic2099` para ese HEAD y fusión manual por él, sin auto-merge,
   una vez que CI y `warden/review` estén en verde. La autorización para
   implementar y los invariantes siguen vigentes
   ([«Quién revisa»](docs/ROUTING.md#quién-revisa)).
4. La CI y la revisión independiente deben estar en verde: los **9 checks
   requeridos de CI** (**Tipos**, **Pruebas unitarias**, **Integración contra
   Postgres**, **Aislamiento por inquilino**, **Estado del plan**, **Lint**,
   **Commit subjects**, **Branch flow** y **Ensayo de restauración**) más el
   status check requerido **`warden/review`** emitido por `sedecim-warden[bot]`
   (App `6425894`, `docs/PROCESS.md` §3). Un rojo se arregla, no se explica en
   un comentario.
5. Si el cambio cierra un paquete del plan, añádelo a la lista `--exigir` de
   `.github/workflows/ci.yml` **en el mismo commit que lo cierra**. Si reabre
   uno, quítalo de la lista ahí mismo y di por qué en el cuerpo: la reapertura
   viaja en el diff, a la vista.

## Mensajes de commit

**En inglés.** El asunto lleva el código del tramo cuando exista, dos puntos, y
una línea que dice **qué cambió** — no qué archivos tocaste:

```
I7: the kernel renders help by key, and the pilot stops loading loose Spanish
W1: the firm portfolio reads only the token's entities
AUD-1: four silences, which are worse than an error
TEN-12: the sibling company's employee could be paid from the wrong ledger
```

El cuerpo explica **por qué**: qué era falso antes, qué lo hacía pasar
desapercibido, y qué lo delata ahora. Un cuerpo que parafrasea el diff no sirve
para nada; dentro de un año el diff sigue ahí y el motivo no.

Nada de emoji. Nada de `feat:` ni `chore:` — ni ningún otro prefijo de
*conventional commits* en minúscula. `CI:` en mayúscula sí, que es un código de
tramo de la casa y no lo mismo.

Lo que se **cita** —un identificador, un valor, un nombre de archivo— va entre
comillas o acentos graves y no cuenta como español:
`I23: rename account_roles 'contador' to 'accountant'`. El asunto tiene que
llevar al menos dos palabras propias fuera de lo que cita.

La CI lo comprueba con el job **Commit subjects**, que corre
`scripts/language/commit-subjects.ts` sobre los commits que trae el PR y sobre
su título —el título es lo que el *squash* escribe en `main` cuando el PR trae
más de un commit—. **Rige desde `2026-09-17T00:00:00Z`**, la fecha que declara
ese guion y que no se mueve: se juzga por la **fecha de autor**, así que lo
anterior no se juzga y **no se reescribe**, que un mensaje de commit es
registro. No hay *hook* de git a propósito: un `git commit -n` lo salta, y una
puerta que se puede saltar enseña que la regla es opcional.

## Los invariantes de la casa

Estos no se negocian en un PR. Si tu cambio necesita romper uno, el PR es esa
conversación — no el rodeo.

**1. La IA nunca escribe el mayor ni sistemas externos por su cuenta.**
Propone en dos tiempos: `ai_drafts` para los asientos, `ai_external_ops` para
todo lo que sale al mundo (timbrar, enviar, pagar). Una persona aprueba, y la
aprobación es un registro con integridad, no una bandera. Ninguna herramienta
nueva del agente puede saltarse esa cola.

**2. Los límites de `src/ai/floor.ts` sólo se combinan con `Math.min`.**
El suelo se impone **en el código, en el punto de llamada** — nunca en el
prompt, nunca en configuración. Ningún fichero de umbrales, política guardada,
bandera de la CLI ni regla futura de «aprobar siempre» puede subirlo. Si ves un
`Math.max` cerca de un límite, es un bug de seguridad.

**3. Todo `UPDATE` va guardado.**
Predicado de estado en el `WHERE` (`... AND status = 'pendiente'`), alcance de
entidad en la misma consulta, y comprobación de `rowCount` después. Un `UPDATE`
que actualiza cero filas y no se queja es la forma más limpia de perder dinero
en silencio.

**4. Toda consulta lleva alcance.**
`entity_id` (y el `tenant_id` que le corresponde) va **dentro del SQL**, no en
un filtro posterior en TypeScript. Usa los ayudantes de
`src/database/scope.ts`. Cruzar la frontera devuelve 404, siempre: un 403
confirma que el recurso existe.

**5. Lo que escribió un tercero se envuelve como no confiable.**
El contenido de un CFDI, de un documento subido o de una habilidad importada va
entre marcadores `UNTRUSTED`, saneado para que ese mismo texto no pueda abrir
ni cerrar el bloque. Es dato, jamás instrucción.

**6. Una bifurcación de criterio contable no se elige: se declara.**
Si tu cambio implica decidir entre dos tratamientos contables legítimos, no
elijas uno en el código ni preguntes en el chat. Se añade al panel de decisiones
configurables, con su porqué.

**7. Ninguna credencial real entra al repositorio ni al chat.**
Ni una e.firma, ni un CSD, ni su contraseña, ni en una prueba, ni «temporalmente».
Los fixtures de `tests/fixtures/certs/` son autofirmados y sintéticos, y así
siguen.

## Documentación

Los comentarios y la documentación **nacen en inglés**, y explican el
**porqué**. El qué ya lo dice el código; si no lo dice, arregla el código.

Ésa es la regla desde el epic [#141](https://github.com/sedecim-com/Accounting/issues/141),
y tiene tres capas que no se mezclan:

- **La capa de la máquina es inglesa**: identificadores, nombres de archivo,
  comentarios, **mensajes de commit**, claves, códigos de error. Lo nuevo nace
  inglés; lo que ya está escrito en español entra a una línea base por archivo
  que **sólo encoge**.
- **La capa del usuario habla el idioma del usuario**, y el español va primero:
  la ayuda del CLI, los mensajes, el panel. Se traduce **por clave**, nunca
  reescribiendo la prosa en el sitio donde se emite.
- **Lo que es dato no se toca**: los informes ya fechados, los artefactos que
  van a una autoridad y los valores ya persistidos en la base de un despacho.

Lo que decide de qué capa es algo no es dónde vive, sino **quién lo lee**: si
lo lee la máquina —o quien mantiene la máquina— va en inglés; si lo lee el
contador, va en su idioma.

## Licencia de lo que aportas

El proyecto se distribuye bajo la **Licencia Apache 2.0** (ver [LICENSE](LICENSE)).

No hace falta firmar un CLA. La propia licencia lo resuelve en su sección 5: lo
que envías como contribución a este repositorio queda bajo esos mismos términos,
salvo que declares lo contrario de forma explícita. Conservas tu autoría y tus
derechos; concedes los permisos —incluida la patente— que la licencia describe.

Si aportas código del que no eres titular, dilo en el PR e incluye su aviso de
licencia. Apache 2.0 exige preservar los avisos de terceros: el archivo
[NOTICE](NOTICE) es donde viven.
