# SD-004 — La terminal contra otra máquina

Estado: en revisión; queda aprobado cuando el dueño fusiona el pull request que lo trae, junto con su PRD ([PRD-004](../prd/PRD-004-terminal-remota.md) §9) · Versión: 1.0 · Owner: @vic2099

El PRD dice qué se pide y por qué; este documento dice cómo se construye. Las cifras y los nombres del código se leyeron en el commit `36218a34`. Son una foto y no se recalculan.

«La pasarela» son aquí las rutas `/v1/cli` de este repositorio (S2). «El hijo» es el proceso que corre un comando (S6). Cada elección lleva un número, de S1 a S17, y las tareas la citan por él. Las reglas con letra, de (a) a (g), están dentro de la elección que dice el índice.

| Elección | Qué fija | Dónde |
|---|---|---|
| S1 | Una ruta por comando, generada del registro | §2 |
| S2 | Tres pasarelas, tres nombres | §1 |
| S3 | La petición: argumentos, opciones y archivos | §2 |
| S4 | La respuesta: lo que el comando dijo y cómo terminó | §2 |
| S5 | El estado HTTP de cada código de salida | §2 |
| S6 | La ejecución: un proceso hijo, y lo que aísla | §4 |
| S7 | Los límites de tiempo, de tamaño y de corridas a la vez | §5 |
| S8 | Quién es la persona | §6 |
| S9 | Qué permiso pide cada comando | §6 |
| S10 | Para qué entidad corre | §6 |
| S11 | Los comandos que se quedan | §6 |
| S12 | La llave que impide repetir un acto | §5 |
| S13 | La confirmación, en la máquina de la persona, y la respuesta que se pierde | §4 |
| S14 | El rastro | §7 |
| S15 | El despliegue | §8 |
| S16 | Los datos: ninguna migración en la primera entrega | §3 |
| S17 | La aprobación de una persona, que el servidor comprueba | §6 |
| (a) | Negación por omisión, dos veces | S9 |
| (b) | Lo que la petición puede nombrar | S3 |
| (c) | Cómo sabe el hijo quién es la persona | S8 |
| (d) | El token viaja sólo en la cabecera `Authorization` | S8 |
| (e) | Qué contiene el entorno del hijo | S6 |
| (f) | Las mismas máscaras y las mismas negativas al enseñar un dato | S4 |
| (g) | Qué pasa con una escritura que el límite de tiempo detiene | S7 |

## 1. Límite del repositorio

La primera entrega vive entera en este repositorio. Ningún otro de Sedecim cambia con ella ni la llama. En la tabla, «nuevo» es lo que todavía no existe.

| Pieza | Responsabilidad | Dónde vive | Por qué ahí | Tareas |
|---|---|---|---|---|
| C1 | El mapa de permisos: qué pide cada comando, y si lo aprueba una persona | `command-permissions.ts`, nuevo, en `src/cli/kernel/` | Un solo archivo, junto a las otras declaraciones de los comandos: el dueño lo lee entero, y un cambio de acceso es un renglón de su diff | MNE-001-704, 705 |
| C2 | Las rutas, el sobre y el contrato publicado | La carpeta nueva `cli-gateway/`, en `src/api/rest/`; `src/api/rest/montajes.ts` y `src/api/rest/openapi.ts` | Es la API de este repositorio: la misma autenticación, el mismo sobre y el mismo contrato | MNE-001-703, 710 |
| C3 | El ejecutor: arranca al hijo, le pone límites y recoge lo que dijo y lo que escogió (S13) | La carpeta `cli-gateway/` de C2; y donde cada cosa ya se escoge hoy: `src/services/policy/today.ts`, `src/ai/close-service.ts`, `src/cli/closing-command.ts`, `src/cli/bill-command.ts`, `src/services/payments/own-bank-account.ts`, `src/services/integrations/accounting/entity-credentials.ts` y, con el permiso del dueño, `src/services/fiscal-credentials/service.ts` | Sólo lo usan esas rutas; una segunda copia de lo que se escoge se apartaría de la primera | MNE-001-706 |
| C4 | Quién firma, y el renglón de bitácora de cada corrida | `gateway-run.ts`, nuevo, en `src/auth/`; `src/auth/sujeto-activo.ts`, `src/ai/draft-service.ts`, `src/services/audit/audit-log.ts`, `src/cli/audit-command.ts` y `src/cli/entity-command.ts`; y para la entidad archivada (S10), `src/ai/context.ts` y `src/services/entity/entity-service.ts` | La regla de la firma ya vive ahí; una segunda copia se apartaría de ella | MNE-001-288, 707 |
| C5 | Los archivos de una corrida, en el servidor | La carpeta `cli-gateway/` de C2 | Nacen y se borran con la corrida | MNE-001-708 |
| C6 | La llave de cada escritura, de quién es, y cuánto tiempo se guarda lo que imprimió | `src/api/rest/middleware/idempotencia.ts`, `src/services/idempotency/idempotency-store.ts`, `src/api/rest/risk.ts` y `src/index.ts` | Es la llave que `/v1` ya tiene, extendida a las rutas generadas | MNE-001-709 |
| C7 | El perfil remoto de la terminal: con qué servidor habla, qué manda y qué imprime | La carpeta nueva `remote/`, en `src/cli/` | Es parte del mismo programa: la persona no instala nada más | MNE-001-711, 712 |
| C8 | Los archivos, la confirmación y la pregunta por una respuesta perdida, en la máquina de la persona | La carpeta `remote/` de C7 | Sólo la terminal ve los archivos y la pantalla de la persona | MNE-001-713 |
| C9 | El diagnóstico cuando hay un servidor nombrado | `src/cli/doctor-command.ts`, `src/cli/status-command.ts` y `src/cli/mnemosine.ts` | Son los comandos que ya lo dan | MNE-001-714 |
| C10 | La conformidad de las lecturas y el censo de paridad | `tests/`, y `rest-cli-parity.json`, nuevo, en `docs/` | Comparan las dos puertas y no son de ninguna | MNE-001-718, 719 |
| C11 | El interruptor y el despliegue | `src/index.ts`, `src/config/index.ts`, `.env.example` y `docs/RUNBOOK.md` | Donde el servidor arranca y se configura | MNE-001-706 |
| C12 | Las corridas largas (1.2) | La carpeta `cli-gateway/` de C2 y una migración nueva | Es el mismo contrato, para lo que no cabe en una petición | MNE-001-715, 716 |
| C13 | La aprobación de una persona: la ofrece con el ensayo, comprueba la entrada nueva y la gasta (S17) | La carpeta `cli-gateway/` de C2 y la `remote/` de C7; `src/auth/oidc.ts` y `src/auth/login-flows.ts` | La entrada en el navegador y la comprobación del token ya viven en `src/auth/` | Una tarea nueva, que el plan todavía no tiene |

Fuera de este repositorio quedan el proveedor de identidad del despacho y el proxy que pone HTTPS delante, que instala el despacho; y en la 1.2, el gateway de Sedecim y el Cognito de la plataforma ([ADR-0007](../adr/0007-platform-identity.md)).

### S2 · Tres pasarelas, tres nombres

Tres piezas se llaman «gateway», y en el código, los documentos y los mensajes cada una tiene su nombre:

- **El servidor del tablero** (*web gateway*, `src/gateway/`). Sirve el tablero web y sólo reenvía `GET` y `HEAD` a la API. No es la puerta de la terminal: un comando es un `POST`.
- **La pasarela de la terminal**, o «la pasarela» (*command gateway*, `/v1/cli`). Es lo que construye este diseño. Su carpeta se llama `cli-gateway` para que no se confunda con la del tablero.
- **El gateway de Sedecim** (*Sedecim's gateway*). Es el nginx de la plataforma, vive en otro repositorio e identifica a la persona en el clúster. La primera entrega no lo usa.

## 2. Contratos

### S1 · Una ruta por comando

`POST /v1/cli/<comando>`, con las palabras del comando separadas por diagonales: `entry post` es `POST /v1/cli/entry/post`. La tiene cada comando que corre el servidor, que no es una conversación ni de larga duración, y que tiene su permiso (S9): 351 de los 398.

- **Se generan al arrancar el servidor**, de `docs/command-manifest.json`, que es el registro de comandos. El servidor no carga el programa de la terminal para esto, y nadie escribe una ruta a mano: un comando nuevo gana la suya con sus declaraciones.
- **Cada ruta hereda y publica lo de su comando:** la clase de riesgo, lo que escribe, el permiso, el alcance de su llave, si la aprueba una persona (S17) y si está abierta a un agente. Lo están 168 de las 351: las 155 lecturas y las 13 escrituras que el registro declara de sólo borrador.
- **Un alias no tiene ruta.** La terminal manda siempre el nombre del comando.
- **`GET /v1/cli`** contesta quién es la persona para ese servidor, su despacho, las entidades que alcanza (`id`, nombre y RFC), sus permisos y la versión del servidor. Sólo pide un token válido. La terminal lo usa para `whoami` y para cambiar por su `id` el nombre o el RFC de una entidad.

La épica (#952) descartó una sola ruta con el comando en el cuerpo: con una por comando, cada una tiene su clase, su permiso y el alcance de su llave, y el contrato publicado los dice.

### S3 · La petición

`mnemosine entry import ./enero/asientos.csv --yes`, a distancia, es `POST /v1/cli/entry/import` con este cuerpo:

```json
{
  "args": ["asientos.csv"],
  "options": { "yes": true },
  "files": [
    { "parameter": "file", "name": "asientos.csv", "content": "ZmVjaGE7Y3VlbnRhCg==" }
  ]
}
```

- **`args`** son los argumentos, en el orden de la línea de comandos.
- **`options`** son las opciones, con el nombre que les da el manifiesto y como se teclearon: `true` para una bandera, texto para un valor y lista de textos para un valor repetido. `false` pide la forma `--no-` de la opción. Lo que no se tecleó no viaja, y el comando pone su valor de siempre.
- **`files`** trae cada archivo: a qué parámetro pertenece, su nombre y sus bytes en base64.
- **`resolved`** va sólo en el acto que sigue a una pregunta. Es lo que la corrida que se enseñó dijo haber escogido (S4), y el comando lo compara antes de escribir (S13). Si falta no se compara nada, como con `--yes`. En los actos de S17 no cuenta: vale lo que el servidor recordó del ensayo.

Lo que no es del comando va en cabeceras:

| Cabecera | Qué lleva | Si falta |
|---|---|---|
| `Authorization` | El token de la persona (S8) | 401 |
| `x-entity-id` | El `id` de la entidad (S10) | Vale la única que la persona alcanza. Si son varias, 400, salvo en los comandos que no trabajan con una |
| `Idempotency-Key` | La llave de una escritura (S12) | Corre sin llave. La terminal manda siempre una |
| `Idempotency-Replay-Only` | Pregunta por la respuesta de esa llave, sin correr el acto (S12, regla 9) | Es un envío como cualquiera |
| `Approval-Proof` | La prueba de que la persona aprobó ese acto (S17) | 403 en los actos que la piden |
| `Accept-Language` | El idioma que la persona eligió | El comando habla el de la entidad de la petición y, sin entidad, el español de México, como en la terminal |
| `X-Request-Id` | Un UUID que identifica la petición hasta la bitácora (MNE-001-288) | El servidor pone uno. También cambia el que no sea un UUID, y la respuesta dice cuál puso |

El cuerpo entero no pasa de los 10 MB que la API ya acepta. Un texto no pasa de 100,000 bytes, los textos juntos no pasan de 1 MB y ninguno lleva el carácter NUL (S7).

El servidor revisa la forma: que los argumentos no falten ni sobren, que cada opción exista y que su valor sea del tipo que toca. Los valores permitidos de una opción los revisa el comando, con sus palabras y su código 2, igual de cerca que de lejos.

**(b) Lo que la petición puede nombrar.** Las opciones se leen contra la declaración del propio comando:

- **Una opción que el comando no declara** se rechaza con un 422 que la nombra.
- **Las que eligen despacho, entidad, llave, configuración o servidor** (`tenant`, `entity`, `idempotencyKey`, `config` y `remote`) se rechazan igual, aunque el comando las declare: el despacho lo fija la autenticación (S8), y la entidad y la llave tienen su cabecera.
- **Las que dicen quién es la persona** se rechazan con un 403, sin escribir nada, aunque nombren a la misma persona. `as`, siempre. `user`, en todos menos `audit list` y `audit show`, donde sólo elige de quién son los renglones que se ven. El hijo las vuelve a rechazar donde firma.
- **Donde va un archivo va un nombre, nunca una ruta.** Para uno que se lee, el de un archivo que viene en `files`; para uno que se escribe, el nombre con el que vuelve. Un valor que no nombra ningún archivo adjunto es un 422 que explica que el servidor no lee rutas. Un archivo adjunto que nadie nombra también es un 422.
- **Un nombre es sólo la última parte de la ruta:** sin `/` ni `\`, sin caracteres de control, sin punto ni guion al principio, de hasta 120 caracteres y 255 bytes. Así no hay ruta absoluta ni `..`. No hay dos iguales en una petición; se comparan sin distinguir mayúsculas y con el Unicode normalizado, porque hay discos que no los distinguen. Un archivo vacío sí vale.
- **Todo se queda en la carpeta de la petición** (S6): lo que entra, en `in/`, y lo que el comando escribe, en `out/`. De ahí sólo vuelven archivos de verdad: un enlace no se sigue ni se devuelve.

**Lo que una petición no lleva.** Un hijo no tiene teclado, así que nada que se conteste a medio comando puede viajar, salvo un sí o un no (S13). Tampoco viaja una opción que hace escribir o salir a una lectura, ni la que pide aplicar un lote a medias. Estos nueve casos se rechazan con un 422 que dice el remedio, antes de arrancar nada:

| Lo que no viaja | Qué se hace en su lugar |
|---|---|
| `bank statement import --dir` | Nombrar los archivos: el argumento acepta varios |
| `bank match apply --stdin` | Dar los identificadores como argumentos |
| `sat download check --wait` | Preguntar otra vez más tarde. Esperar es de la 1.2 |
| `vendor create --tax-id-type` con `ssn` o `itin` | Darlo de alta en la máquina del servidor: el comando pide el número en la pantalla, como `vendor w9 record` |
| `pending define` sin el valor | Escribirlo: `pending define <clave> <valor>`. `pending explain` enseña las opciones |
| `question answer` sin el identificador o sin la respuesta | Escribir los dos. `question list` enseña las preguntas |
| `outbox run` sin identificadores, salvo con `--dry-run` | Escribirlos. `outbox list` los enseña |
| `cfdi status show --refresh` | Sin la opción enseña lo último que contestó el SAT, con su fecha. Para preguntarle otra vez por ese UUID, `cfdi status show <uuid> --refresh` en la máquina del servidor. `cfdi status sync --live` no la sustituye: es un barrido, y puede no llegar a él |
| `batch post --partial` | Corregir las filas inválidas, o quitarlas del archivo, e importar otra vez: así el lote se revisa y se aplica entero. O aplicarlo a medias en la máquina del servidor |

**`cfdi status show` es una lectura; con `--refresh` ya no lo es.** Llama al SAT, cambia su espejo en `xml_documents` y, si contesta «Cancelado», marca la factura y la compra. El registro declara la clase del comando entero, así que sin este renglón entraría como lectura: con sólo `bills:read`, sin aprobación, sin llave y sin renglón en la bitácora. Es la única de las 155 con una opción así. Se rechaza para todos, también para quien tiene todos los permisos y con un sí, y no llega al SAT ni cambia una fila. La suite de conformidad (C10) cuida que no aparezca otra: corre cada lectura con cada una de sus opciones, y la pone en rojo una llamada hacia afuera o una fila cambiada.

**`cfdi status sync --live` es un barrido de toda la entidad, no la consulta de un UUID.** Pregunta sólo por los CFDI que nunca se han consultado o cuya última consulta tiene más de 24 horas (`--stale-hours`): primero los que nunca se han consultado, después los más viejos, y 100 en cada corrida (`--limit`). Así, uno consultado hace una hora queda fuera, y uno de hace 25 horas va detrás de todos los que nunca se han consultado y puede no entrar. Es además un acto externo: pide `settings:manage`, y no el `bills:read` de la lectura, con su ensayo, su aprobación (S17) y su llave.

**Se siguieron las 155, con todas sus opciones, hasta las funciones que llaman**, en el commit `a8e72caa`: ninguna otra cambia una fila ni llama a un servicio de fuera. Lo que sí hacen es esto, y no cuenta como un cambio en los datos:

- escriben el archivo de `-o`, que queda en `out/`, y pueden anotar el idioma de la entidad en el `HOME` de la petición, que se borra con ella;
- `sat cred status` pregunta a la bóveda si contesta. Con la bóveda en AWS la pregunta sale de la máquina, pero no lee ningún secreto, y la bóveda es de la instalación, como la base. La de desarrollo, que no vale en producción, crea su llave si no la tiene.

**La bitácora también cuenta.** Un renglón que sólo anotara que alguien miró no cambiaría un dato del despacho, pero hoy ninguna lectura lo deja. Por eso la suite no la aparta: un renglón nuevo la pone en rojo, y si algún día una lectura debe dejar uno, se nombra aquí. Así se ve también una lectura que en realidad escribe, como `batch check` (S9).

**`batch post --partial` aplica una parte del lote, y aquí un acto entra completo o no entra (S13).** Con una fila válida y otra inválida, el ensayo propone la válida y termina con 4; el acto, en la terminal, la postea y también termina con 4. Ese código no dice qué quedó escrito, así que no sirve para aprobar (S17). La opción se rechaza siempre: también en el ensayo, con un sí y aunque todas las filas sean válidas, porque entonces no hace falta. No se postea nada y el lote sigue como estaba. El contraste es un lote revisado con dos filas válidas, sin `--partial`: su ensayo termina con 0, se aprueba, y las dos pólizas se postean una sola vez.

### S4 · La respuesta

Una corrida que ocurrió contesta con `data`, haya terminado como haya terminado:

```json
{
  "data": {
    "schema": "mnemosine.run/1",
    "exit_code": 0,
    "stdout": "…",
    "stderr": "",
    "files": [{ "name": "diot.txt", "size": 13, "sha256": "…", "content": "…" }],
    "result": null,
    "resolved": { "entity": "…", "date": "2026-11-30" },
    "approval": null,
    "truncated": false
  },
  "meta": { "request_id": "…", "timestamp": "…", "version": "v1" }
}
```

- **`exit_code`** es siempre un entero: el del comando, o 130 si la corrida no terminó por sí misma.
- **`stdout` y `stderr`** son lo que el comando escribió, sin tocar.
- **`files`** es lo que quedó en `out/`, con sus bytes en base64 y el nombre que se pidió. Sólo `sat package download` escribe una carpeta, y los suyos llevan dos partes: la carpeta y el archivo.
- **`result`** es la salida estándar cuando es un solo documento JSON; si no, `null`.
- **`resolved`** es lo que el comando escogió y nadie tecleó: la entidad (`entity`), la credencial (`credential`, una huella de su identificador), la cuenta bancaria (`account`), el día (`date`), el periodo (`period`) y los documentos (`documents`, una huella de sus identificadores). En los 75 actos de S17 trae además `content`, una huella de lo que el acto escribiría o mandaría, sin los identificadores provisionales de lo que todavía no existe (S13). Trae la entidad siempre que la corrida tiene una, y lo demás, sólo si lo escogió.
- **`approval`** viene en el ensayo de un acto que aprueba una persona: el número que se aprueba (`nonce`) y hasta cuándo vale (`expires_at`). En lo demás es `null`, y también en un ensayo que no terminó con 0 o que no cupo entero (S17).
- **`truncated`** es `true` cuando lo que volvía pasó de 20 MB. El texto se corta ahí. Un archivo nunca se corta: el que no cabe viene sin `content`. La terminal lo dice, y sale con 1 si el código era 0. Lo decide el servidor, que cuenta los bytes: un ensayo con `truncated` no se puede aprobar (S17).

**Una negativa del propio servidor** trae `errors[]` y no trae `data`. Así distingue la terminal un 409 del comando de uno de la llave.

Lo que se imprime a distancia se aparta de la terminal en cuatro cosas y ninguna más: no lleva color; el orden entre la salida y los errores se pierde, porque vienen por separado; un mensaje que nombra un archivo dice su nombre y no la ruta que se tecleó; y `entity list` no marca la entidad fijada con `entity use`, que es de cada máquina, y `entity show` dice siempre que la entidad se nombró, porque así se la pasa el servidor (S10).

La terminal no confía en los nombres que vuelven: revisa cada parte con la misma regla (b) y sólo escribe en la ruta que la persona tecleó, o dentro de ella cuando es una carpeta.

**(f) Las mismas máscaras y las mismas negativas.** Lo que un comando enmascara sale enmascarado: la pasarela no cambia la salida. Y lo que un comando se niega a enseñar en una pantalla tampoco lo enseña aquí. El servidor no puede saber si quien llama imprime la respuesta, así que en una corrida de la pasarela el comando se porta como delante de una pantalla. Hoy hay un caso, `imss sua export`: sin `-o` y sin `--dry-run` se niega con sus propias palabras. El NSS, el RFC y la CURP de sus renglones viajan sólo dentro del archivo, y los bytes de un archivo no se guardan bajo la llave (S12). La terminal lo rechaza también, antes de mandar nada.

### S5 · El estado HTTP de cada código

| Código | Estado | Qué dice |
|---|---|---|
| 0 | 200 | Terminó bien |
| 1 | 500 | Falló, sin un código más preciso |
| 2 | 400 | Está mal pedido |
| 3 | 404 | Lo que se nombró no existe |
| 4 | 422 | No cumple una regla, o una revisión encontró algo |
| 5 | 423 | El estado de las cosas no lo permite; por ejemplo, un periodo cerrado |
| 6 | 409 | Hay un conflicto |
| 7 | 403 | La persona no tiene permiso |
| 8 | 502 | Falló un servicio de fuera |
| 9 | 424 | Un servicio de fuera dijo que no |
| 10 | 400 | Faltó una confirmación |
| 11 | 409 | Espera a una persona: quedó una pregunta o un borrador por revisar |
| 130 | 500 | No terminó por sí misma |

Los códigos del 2 al 9 salen de `EXIT_TO_STATUS` (`src/cli/kernel/index.ts`, MNE-001-702); los otros cinco son de la pasarela. Una corrida que detuvo el límite de tiempo contesta 504 con `data`, y una para la que no hubo lugar, 503 sin `data` (S7).

El 11 no es un 202. Un estado de éxito diría que quedó hecho lo que todavía espera a una persona, y el 202 es el de una corrida larga, que se consulta después (S16): ésta ya terminó.

Cuando la respuesta no trae `data`, la terminal saca su código de la tabla inversa, `STATUS_TO_EXIT`. Tres estados que esa tabla no tiene los lee ella: 413 es 4, y 412 y 429 son 8. Cualquier otro sale con 1.

### Lo que cambia y lo que se consume

Todo es *expand*: nada publicado se renombra ni se retira, así que no hay un paso *migrate* ni un *contract*.

| Contrato que cambia | Cómo | Versión |
|---|---|---|
| `docs/command-manifest.json` | Cada comando gana `writes`, `permissions` y `approval`; la raíz, `--remote`; `audit list`, el filtro por petición (S14); y cinco comandos, `--dry-run` (S17). `batch check` pasa de lectura a escritura y deja de estar abierto a un agente (S9) | El esquema sigue en 1: se añaden campos y ninguno cambia de forma |
| `docs/openapi.json` | De 191 a 543 operaciones: las 351 rutas y `GET /v1/cli`. Se publican aunque la pasarela esté apagada, y la descripción lo dice | Sigue en `v1` |
| La llave en `/v1` | En las rutas generadas cubre también las escrituras que se deshacen (S12), y se puede preguntar por una respuesta sin correr nada (S13) | Las rutas escritas a mano no cambian |
| La terminal | `--remote`, `MNEMOSINE_REMOTE` y la llave `remote` de la configuración de la persona; con un servidor nombrado, `--idempotency-key` en toda escritura (S12) | Sin ellas todo sigue igual |
| `catalog-info.yaml` | Un renglón `# CONTRACT` por cada cambio de MNE-001-709 y 710 | — |

| Contrato que se consume | Para qué |
|---|---|
| El proveedor OIDC del despacho | Comprobar el token (S8) y la entrada nueva con la que se aprueba un acto (S17) |
| `docs/command-manifest.json` y `EXIT_TO_STATUS` | Generar las rutas y traducir los códigos |
| `idempotency_keys` y `audit_log` | La llave y el rastro (S16) |
| El SAT y los demás servicios de fuera | Los llama el hijo, igual que la terminal |

## 3. Modelo de datos y migraciones

### S16 · Los datos

**La primera entrega no trae migración ni tabla.** Usa dos tablas como están:

- **`idempotency_keys`** (migración 039) guarda la respuesta de cada llave. Está aislada por despacho y tiene una fila por despacho, alcance y llave. El alcance es el método y la dirección de la ruta: el más largo mide 44 de los 80 caracteres que caben. Lo que una corrida imprimió se guarda 30 días. Después, el servidor lo cambia por su código de salida y el identificador de su petición; lo hace al arrancar y una vez al día, sólo en las filas de `/v1/cli` y también con la pasarela apagada. La fila se queda, y con ella la llave.
- **`audit_log`**, que sólo admite añadir, gana dos tipos de renglón, `cli_run` y `cli_approval` (S14). Su lista de acciones es cerrada, y usan `create` y `approve`, que ya están en ella.

Las llaves de las corridas en curso y las aprobaciones pendientes viven en la memoria del servidor, que es uno solo, y los archivos, en la carpeta de la petición: nada de eso sobrevive al servidor.

**Las corridas largas sí traen una tabla (1.2, MNE-001-715).** Será propia, en una migración nueva que el dueño aprueba en ese pull request. Cada fila es de su despacho, con el mismo aislamiento en la base que las demás, y de la persona que pidió la corrida. La petición se acepta con un 202 y un número. `GET /v1/cli/runs/:id` da el estado y, al terminar, el mismo sobre de S4 (MNE-001-716). Una corrida se puede cancelar. La de otro despacho o de otra persona contesta que no existe.

No se guardan en la memoria, porque un reinicio las perdería y en el clúster hay más de un servidor. Tampoco en `idempotency_keys`, porque ahí se graba cómo terminó una corrida, y una larga cambia antes de estado. Cuánto tiempo se guarda un resultado y cuántas corridas caben a la vez lo fija el plan de MNE-001-715.

## 4. Flujos

### S6 · La ejecución: un proceso hijo

El servidor corre cada comando como un proceso hijo: el programa ya compilado (`dist/cli/mnemosine.js`), que es el mismo de la terminal y contesta lo mismo.

- **Nada de la petición va en la línea del hijo.** Cualquier usuario de la máquina puede listar esa línea, y ahí irían un RFC, un correo o un sueldo, como los de `customer create`. Es siempre la misma, `node dist/cli/mnemosine.js`, sea cual sea el comando. Lo que se tecleó llega por un canal privado: un descriptor abierto que sólo tienen el servidor y el hijo, que lo lee una vez y lo cierra antes de hacer nada. No se escribe en el disco ni en el registro. Si un comando arranca otro programa, tampoco le pasa esos valores en su línea.
- **Lo que llega es una lista de palabras, nunca una línea de shell.** Van las palabras del comando; cada opción como `--opcion=valor`, una vez por valor, y una bandera, sola; luego `--`, y al final los argumentos. Lo que sigue a `--` nunca se lee como opción, aunque empiece con guion. Se probó con Commander, que es quien lee la lista.
- **Cada petición tiene su carpeta**, vacía y privada del usuario del servidor (`0700`). Es la carpeta de trabajo del hijo y su `HOME`. El comando recibe rutas relativas a ella, siempre las mismas: una ruta que cambiara en cada intento haría distinto un reintento igual. La carpeta se borra termine como termine la corrida, y al arrancar el servidor se vacía lo que hubiera quedado.
- **La entrada estándar va cerrada.** Una pregunta de sí o no termina con el código 10 y se hace en la máquina de la persona (S13).
- **Lo que el comando escoge no se mezcla con lo que imprime:** lo deja en `resolved.json`, en la carpeta de la petición, y de ahí pasa a la respuesta.

| Qué aísla | Cómo |
|---|---|
| Las fallas | El comando termina su proceso, no el servidor. Si se cuelga, se detiene al hijo (S7) |
| La sesión y la configuración de la máquina del servidor | `HOME` y la carpeta de trabajo son los de la petición, y están vacíos |
| Las variables del servidor | Entran sólo las de la lista (e) |
| Los archivos | Cada petición lee y escribe en su propia carpeta |
| Los valores de la petición | Llegan por el canal privado. `root` y el usuario del servidor sí pueden verlos: son quienes lo operan |
| La persona | El hijo trabaja con el token de su petición y con ningún otro (S8) |
| El despacho | El hijo abre su propia conexión, con el despacho que fijó la autenticación |

Quién ve qué lo deciden, como siempre, el permiso (S9), la entidad (S10) y el aislamiento en el SQL (invariante 4 de `AGENTS.md`).

Más adelante un comando puede correr dentro del servidor, detrás del mismo contrato, sin que lo note quien llama. Está fuera de esta entrega (PRD-004 §6).

**(e) Qué contiene el entorno del hijo.** Una lista cerrada, por nombre. Es la lista de lo que entra, no de lo que se quita: una variable que no está aquí no llega, y añadir una cambia este diseño y la prueba que lo compara.

| Lado | Variables | Para qué |
|---|---|---|
| Del servidor | `DATABASE_URL`, `DATABASE_PROVIDER`, `DATABASE_SSL_MODE`, `DATABASE_SSL_CA`, `DATABASE_CONNECT_TIMEOUT_MS`, `DATABASE_LOCK_TIMEOUT_MS`, `DATABASE_STATEMENT_TIMEOUT_MS` | Conectarse a la base |
| Del servidor | `NODE_ENV`, `JWT_SECRET`, `ENCRYPTION_KEY` | En producción el programa no arranca sin ellas |
| Del servidor | `VAULT_BACKEND`, `VAULT_DIR`, `VAULT_KEY_FILE`, `VAULT_PREFIX`, `VAULT_KMS_KEY_ID`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` | Abrir la bóveda |
| Del servidor | `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`, `AUTH_OIDC_AUDIENCE`, `AUTH_OIDC_PROVIDER` | Comprobar el token (S8) |
| Del servidor | `SAT_CONSULTA_URL`, `SAT_STATUS_MODE`, `SAT_DESCARGA_AUTH_URL`, `SAT_DESCARGA_SOLICITA_URL`, `SAT_DESCARGA_VERIFICA_URL`, `SAT_DESCARGA_DESCARGA_URL`, `CONTALINK_BASE_URL`, `WEBHOOK_MAX_RETRIES`, `WEBHOOK_RETRY_INTERVAL` | Hablar con los servicios de fuera como lo hace el servidor |
| Del servidor | `HOSTNAME`, `NODE_EXTRA_CA_CERTS`, `TZ`, `LANG`, `LC_ALL`, `PATH` | La máquina que se anota al usar la e.firma, los certificados del despacho, la hora, el orden alfabético y los programas que un comando llama |
| De la pasarela | `MNEMOSINE_TENANT`, `MNEMOSINE_LOCALE`, `MNEMOSINE_NO_BANNER` | El despacho que fijó la autenticación; el idioma que la persona eligió y, si no eligió, el de la entidad de la petición o, sin entidad, `es-MX`; y sin letrero de bienvenida |
| De la pasarela | `MNEMOSINE_RUN_TOKEN`, `MNEMOSINE_RUN_REQUEST_ID`, `MNEMOSINE_RUN_RESOLVED` | Quién es la persona y cuál es la petición (c); y lo que ella confirmó, para compararlo (S13) |
| De la pasarela | `HOME`, `TMPDIR` | La carpeta de la petición |
| De la pasarela | `DATABASE_POOL_MIN`, `DATABASE_POOL_MAX` | Entre 0 y 5 conexiones por corrida (S7) |
| Nunca entra | `MIGRATION_DATABASE_URL`, `BACKUP_DATABASE_URL`, `BACKUP_KEY_FILE`, `NODE_OPTIONS`, `AUTH_OIDC_WEB_CLIENT_ID`, `AUTH_OIDC_WEB_CLIENT_SECRET`, `DATABASE_SSH_HOST`, `MNEMOSINE_DEBUG_SQL`, `ANTHROPIC_API_KEY` | Nueve ejemplos: ningún comando los necesita a distancia |

La variable que nombra un archivo o una carpeta entra con su ruta completa, porque el hijo trabaja en otra carpeta: `DATABASE_SSL_CA`, cuando no trae el certificado mismo, `NODE_EXTRA_CA_CERTS`, `VAULT_DIR` y `VAULT_KEY_FILE`. Si `VAULT_DIR` no está puesta, el servidor le pasa la carpeta que él usa. Por lo mismo, un perfil de AWS guardado en la carpeta personal no se lee.

### S13 · La confirmación, en la máquina de la persona

Un sí sólo puede darlo quien está delante de la pantalla, así que la pregunta se hace ahí:

1. **Los 75 actos que aprueba una persona (S17)** se mandan primero como ensayo (`dryRun`). La terminal enseña lo que el comando dice que haría, pregunta, y con un sí pide la aprobación y manda el acto con `yes`. Con un no, no manda nada más y sale con 10. `--yes` quita la pregunta, no el ensayo ni la aprobación.
2. **Las otras 121 escrituras** van como se teclearon. Si la corrida contesta 10, porque el comando quería preguntar, la terminal enseña lo que dijo, pregunta y, con un sí, la manda otra vez con `yes`.
3. **Si no hay a quién preguntar ni navegador que abrir**, uno de los 75 no se manda, tampoco con `--yes`: la terminal sale con 10.
4. **Con `--yes`**, en las otras 121 no hay pregunta, igual que en la terminal.

Los 65 comandos irreversibles o externos que corre el servidor tienen `--dry-run` y `--yes`. Las 131 escrituras que se deshacen tienen `--yes`, pero 68 no tienen `--dry-run`. Cinco de esas 68 son de los 75 y lo ganan (S17); por las demás, la regla 2 no empieza con un ensayo.

**Se hace lo que se confirmó, o nada.** Un comando escoge a veces lo que nadie tecleó, y toma lo que hay en ese momento: la entidad, la credencial, la cuenta bancaria, el día, el periodo o los documentos. La corrida que se enseñó, sea el ensayo o la que contestó 10, dice en `resolved` lo que escogió, y la terminal lo manda con el acto. El acto escoge de nuevo y lo compara antes de escribir nada; lo que escogió vale para toda esa corrida. Si ya no es lo mismo, porque pasó la medianoche, porque otra persona cerró el mes o porque la e.firma se cambió por otra, no se hace: el comando dice qué cambió y sale con 6. Nunca trabaja con lo que llega: sólo lo compara.

| Qué escoge | Qué comandos |
|---|---|
| La entidad, cuando la petición no la nombra | Todos los que trabajan con una (S10) |
| La e.firma activa | `sat cred revoke`; con `--live`, `sat download create`, `sat download check` y `sat package download`; y `e-accounting balance seal` y `e-accounting catalog seal` |
| La llave activa del sistema de fuera | `onboard`, y `outbox run --live` |
| La única cuenta bancaria, cuando no se nombra una | `payment create`, `receipt record` y `credit-note refund record` |
| El día, cuando falta la fecha | Los que la ponen solos |
| El periodo | `close` y `closing run` |
| Los documentos | `bill inbox run --bulk`, `rep reconcile`, `bank check reconcile`, y con `--live`, `cfdi status sync` y `sat package download` |

**La credencial se fija donde se usa.** `revokeCredential` busca hoy la activa y la destruye. En una corrida de la pasarela recibe el identificador de la que se enseñó y lo pone en esa misma búsqueda: si la activa es otra, es un conflicto, ninguna se revoca y la bóveda no se toca. `withCredential` hace lo mismo antes de firmar. Compararla antes y revocar después dejaría un hueco entre las dos cosas. Mientras el dueño no apruebe ese cambio (§6, «Lo que no se toca»), esos seis comandos contestan que se corren en el servidor.

**El contenido se fija donde se escribe.** El identificador de una póliza no dice qué lleva: sus renglones pueden pasar de 100 por lado a 200 sin que cambie ni una palabra de lo que hoy imprime `entry post --dry-run`, que no enseña importes. Por eso, en los 75:

- **El ensayo enseña el contenido entero y da su huella** en `resolved.content`. En un acto que deja asientos, es cada asiento con su fecha, su periodo, su moneda y su tipo de cambio, y cada renglón, en su orden, con su cuenta, su cargo, su abono, su tercero y su concepto. En uno que sale al mundo, lo que se mandaría y a quién. En uno que autoriza por adelantado o que firma, la regla entera o los bytes que se firman.
- **Lo que todavía no existe entra por su lugar, no por su identificador.** Muchos ensayos hacen el acto completo y deshacen la transacción, así que enseñan el identificador, el folio y la hora de renglones que nunca quedaron. Dos `batch post --dry-run --json` seguidos, sin que nada cambie, dan otros `posteadas[].entry_id`, y dos `batch reverse --dry-run --json`, otros `espejos[].espejo_id`. Esos datos son provisionales: el comando los declara, y en la huella los cambia por su lugar en el acto, «la póliza nueva 2», también donde otro renglón los nombra. Lo que ya existe entra con su identificador de verdad: el lote y sus filas, la póliza que se reversa, la cuenta, el tercero.
- **La huella lleva también los avisos del ensayo,** cada uno por su clave y con el documento del que habla. Un aviso nuevo es algo que la persona no vio.
- **El acto la calcula otra vez en la misma transacción que escribe,** con los asientos y sus renglones ya bloqueados y a partir de las filas que va a postear, no de una lectura anterior. Si no es la aprobada, es un conflicto: la transacción se deshace, no se postea nada y sale con 6. Compararla antes y postear después dejaría un hueco entre las dos cosas.
- **Lo que sale al mundo se compara antes de salir,** con el documento bloqueado, y se manda lo que se comparó: no se arma otra vez.
- **La huella es un argumento de la función que escribe,** como lo es ya el usuario: `postJournalEntry` recibe hoy el identificador y nada más. Desde la terminal no se pasa y nada cambia.
- **Un acto de varios documentos entra completo o no entra.** La huella es de todos, en su orden. El acto los bloquea todos, los compara todos y los escribe todos en una sola transacción: si uno solo ya no es el aprobado, no se escribe ninguno. `batch post` ya usa una sola. `draft approve` revisa hoy el conjunto y después confirma una transacción por borrador, y `bill inbox run` guarda documento por documento: así, un cambio en el segundo dejaría posteado el primero. `depreciation post`, `prepaid run`, `deferred-revenue run`, `rep reconcile` y los pasos de `closing run` guardan también uno por uno: si uno falla después de un ensayo que terminó con 0, lo anterior ya quedó escrito. En una corrida de la pasarela todos usan una sola, y mientras no lo hagan no tienen ruta, tampoco para un documento. En la terminal siguen como están.
- **Si varios documentos salen al mundo,** se bloquean y se comparan todos antes de que salga el primero. Lo que ya salió no se recoge: si después falla otro, los que faltan no se mandan, la respuesta dice cuáles salieron, y lo que falta pide otro ensayo y otra aprobación. Ese final nunca es un 6.

Un comando de los 75 no tiene ruta hasta que su ensayo enseña ese contenido y su acto lo compara así: lo pone en rojo la misma prueba que mira el mapa (S9). Los casos que la cierran son tres, con una póliza de 100 por lado: cambiada a 200 antes de repetir el ensayo, un 409; cambiada entre ese ensayo y la escritura, salida 6; en los dos, la póliza sigue en borrador y no hay póliza nueva, saldo movido ni aprobación que sirva otra vez. Sin cambio, se postea una sola vez.

Un acto que admite varios documentos tiene dos casos más, con dos borradores en `draft approve`: si después del último ensayo cambia sólo el segundo, sale con 6, los dos siguen en borrador, y no hay ninguna póliza ni saldo movido; si no cambia ninguno, cada uno se postea una sola vez.

En los 75, el servidor repite además el ensayo antes del acto, y si su `resolved` ya no es el mismo no se hace (S17). En las otras escrituras, lo demás que se enseñó no es una promesa: otra persona puede cambiar los libros mientras tanto; el acto lo revisa todo otra vez y puede negarse.

Cuatro opciones convierten un comando irreversible en una consulta: `close --check`, `close --list`, `close --json` y `draft approve --query`. Con una de ellas la petición va como una lectura, sin ensayo, pregunta ni llave.

**Sin `--live` no se pregunta nada.** Seis comandos llaman a un servicio de fuera sólo cuando se teclea esa opción: `cfdi status sync`, `fx rate download`, `outbox run`, `sat download check`, `sat download create` y `sat package download`. Sin ella no llaman a nadie, así que van como se teclearon, sin ensayo ni pregunta. Y lo que S3 no deja viajar, como `outbox run --live` sin identificadores, se rechaza antes del ensayo y no después del sí.

Dos comandos piden hoy escribir un nombre para confirmar: el del periodo en `close --hard` y el RFC en `sat cred revoke`. A distancia basta un sí, porque antes se vio el ensayo y el acto no puede caer en otro periodo ni en otra credencial.

**Una respuesta perdida se pregunta; el acto no se repite solo.** Se pierde cuando la conexión se corta, o cuando contesta otro, como la página de un proxy. Entonces la terminal manda los mismos bytes con la misma llave y la cabecera `Idempotency-Replay-Only`, cada 2 segundos y durante 150 como mucho. Preguntar no repite el acto. El servidor da la respuesta guardada; un 409, si la corrida sigue; la que dejó el propio comando en su registro, si es uno de los 21 que contestan de ahí; o un 412, si no hay ninguna (S12, regla 9).

- **Con la respuesta**, la terminal la enseña y sale con su código. Si viene del registro del comando, dice que el acto ya estaba hecho y no se repitió.
- **Con un 412, o cuando se acaba el tiempo**, no se sabe cómo terminó el acto. La terminal lo dice, da la llave y dónde mirar, y sale con 8.
- **Con un 401**, porque la sesión venció mientras tanto, dice lo mismo, pide `mnemosine login` y sale con 7.
- **Con cualquier otra cosa**, como el 409 de una corrida que sigue, un 502, un 503 u otro corte, sigue preguntando. Sólo la primera respuesta a un envío puede decir que no corrió nada.

**Dónde mirar** es una lectura que enseñe el resultado, casi siempre de la misma familia, como `entry show` o `pay-schedule list`; quien puede leer la bitácora tiene además `audit list`. **Para seguir a mano** se teclea el mismo comando con `--idempotency-key <llave>`. Con una llave tecleada, la terminal pregunta primero: si hay respuesta, la enseña y no corre nada; si la llave es de otra petición del mismo comando, lo dice y sale con 6; si no hay nada, sigue como la primera vez. En los 75 eso es un ensayo nuevo, que no lleva la llave: si el acto ya estaba hecho, el ensayo no termina con 0, dice en qué estado está el documento y no ofrece aprobación, y no se escribe nada. Por eso la pregunta va antes: el ensayo no puede contestar cómo terminó.

Si la conexión nunca se abrió, no se mandó nada, y la terminal lo dice. Las lecturas y los ensayos no se vuelven a pedir solos.

### Flujo 1 · Una lectura (RF-01, RF-02, RF-06, RF-10)

`mnemosine --remote https://conta.example.com report trial-balance show --period 2026-11 --json`

1. La terminal lee la línea. La ayuda, el autocompletado y los errores de tecleo se contestan aquí, sin red.
2. Revisa la sesión que dejó `mnemosine login`. Si está vencida, sale con 7 y dice qué hacer, sin conectarse.
3. Si la entidad se tecleó por su nombre o su RFC, pide `GET /v1/cli` y lo cambia por su `id`.
4. Manda lo que se tecleó, no lo que el programa entendió: el comando lo lee en el servidor con sus propias reglas.
5. El servidor comprueba el token, el permiso, la forma de la petición, la entidad y si hay lugar. Si algo falla, contesta y no arranca nada.
6. Crea la carpeta y arranca al hijo, que vuelve a comprobar el token y corre el comando.
7. Junta lo que dijo, borra la carpeta y contesta.
8. La terminal escribe la salida y los errores tal como vinieron, y sale con el mismo código.

La suite de conformidad (C10) recorre este camino con las 155 lecturas y compara sus bytes con los de la terminal en la misma máquina. Las dos corridas parten del mismo estado: cada una corre sobre su propia copia de la misma base, nunca de la que dejó la otra, y al final las dos copias siguen como la original. Sobre una sola base, la primera corrida podría cambiar lo que contesta la segunda: con `batch check`, la primera deja el lote revisado y la segunda contesta un conflicto.

### Flujo 2 · Una escritura que no se deshace (RF-03, RF-05, RF-07, RF-13)

`mnemosine --remote https://conta.example.com entry post POL-1`

1. La terminal manda el ensayo, sin llave, enseña lo que haría y pregunta (S13).
2. Con un sí, abre el navegador: la persona entra otra vez en su proveedor de identidad, y esa entrada aprueba este acto y ningún otro (S17).
3. La terminal manda el acto con `yes`, la aprobación y una llave nueva.
4. El servidor busca la llave. Si ya tiene respuesta, la devuelve; si la corrida sigue, contesta 409; si no hay nada, sigue.
5. Comprueba la aprobación y la gasta. Después repite el ensayo y compara su `resolved` con el del que se enseñó. Si algo no es igual, contesta y no corre nada, y esa aprobación ya no sirve. Si todo lo es, anota quién aprobó qué, y corre.
6. El hijo bloquea la póliza, compara sus renglones con los aprobados y la postea en la misma transacción (S13). Firma con la persona del token: es ella quien postea, en la póliza y en la bitácora.
7. Al terminar, el servidor escribe el renglón de la corrida (S14), guarda la respuesta bajo la llave (S12) y contesta.
8. Si la respuesta se pierde, la terminal pregunta por ella con la misma llave y recibe la misma. La póliza se posteó una vez.

### Flujo 3 · Un comando con archivos (RF-04)

De ida, `entry import ./enero/asientos.csv`:

1. La terminal lee el archivo aquí. Si no existe o pasa del límite, lo dice antes de conectarse.
2. Manda su nombre y sus bytes. Si dos archivos de carpetas distintas se llaman igual, le cambia el nombre al segundo y lo dice.
3. El servidor revisa el nombre (b), lo escribe en `in/` y le da al comando `in/asientos.csv`.

De vuelta, `diot export --period 2026-11 -o ./diot.txt`:

1. Si el archivo ya existe en la máquina de la persona y el comando lo cuida, la terminal se niega antes de mandar, como en la terminal; con `--yes` sigue.
2. El comando escribe en `out/diot.txt`, y el archivo vuelve con su tamaño y su `sha256`.
3. La terminal lo escribe en la ruta que se tecleó, legible sólo para la persona. Lo escribe aparte y le pone su nombre al final, así que un corte no deja medio archivo.

Una respuesta repetida bajo la llave trae el nombre, el tamaño y el `sha256`, sin los bytes. Si el archivo de la persona tiene esa huella, todo está bien; si no, la terminal lo dice, explica cómo recuperarlo y sale con 1:

- **El archivo del banco**, el de `pay-run deposit generate`, se pide de nuevo con `--replace <lote>` y `--reason <motivo>`. Sin eso, los recibos del archivo perdido no entran en otro.
- **Los demás archivos que arma un comando**, como un XML, una cédula o un paquete del SAT, salen al correrlo otra vez.
- **Una tabla guardada con `-o`** enseña lo que ya está en la base: se saca de una lectura, sin repetir el acto.

### Flujo 4 · Un comando que no viaja (RF-08)

1. La terminal ve que el comando es de los que se quedan (S11) y no manda nada.
2. Si trabaja con lo que es de la persona, como `lang` o `login`, corre en su máquina, y un aviso en la salida de errores lo dice.
3. Si no, sale con 2 y dice dónde se corre. Un `user create` tecleado en una laptop que tiene una base de prueba no crea el usuario ahí.

### Flujo 5 · Un comando nuevo (RF-11)

1. Quien lo escribe declara en él dónde corre y qué archivos usa, y en el mapa (C1), qué permiso pide.
2. El manifiesto se regenera con esos datos. Al arrancar el servidor, la ruta existe.
3. La integración continua compara comandos, permisos y rutas en los dos sentidos. Falla, y dice qué archivo editar, si un comando no dice dónde corre, si uno que corre el servidor no declara su permiso, si a una lectura le falta su caso en la suite de conformidad o si una ruta escrita a mano no tiene comando ni consumidor con nombre.
4. Lo pendiente se lista en `rest-cli-parity.json` (C10), y esa lista sólo baja.

## 5. Fallas

### S7 · Los límites

| Límite | Valor | Por qué ése | Fuera de él |
|---|---|---|---|
| Tiempo | 120 segundos por corrida | El doble de los 60 que la base da a una consulta | Se detiene al hijo y se contesta 504 (g) |
| Salida | 20 MB entre texto y archivos | Cuatro respuestas llenas a la vez caben en la memoria de un servidor pequeño | El texto se corta y el archivo que no cabe viene sin `content` (S4). Nunca se detiene una corrida por lo que escribe, pero un ensayo así no se puede aprobar (S17) |
| Corridas a la vez | 4 en todo el servidor | Con 5 conexiones cada una, más las 20 del servidor, son 40 de las 100 que PostgreSQL da de fábrica | 503: no hubo lugar y no arrancó nada. Preguntar por una respuesta sólo ocupa uno cuando hay que mirar el registro del comando (S12, regla 9) |
| Archivos | 50, que sumen 7 MB | En base64, 7 MB ocupan 9,786,712 bytes de los 10,485,760 que la API acepta | 422 por el número y 413 por el tamaño |
| Texto | 100,000 bytes cada uno y 1 MB entre todos | Lo que cabe en la terminal: Linux no acepta un argumento de 131,072 bytes | 422 |

Son constantes con su razón escrita al lado, no configuración. La respuesta dice qué límite se pasó.

**Quien cuelga no detiene la corrida:** media operación es peor que una respuesta que nadie lee. El final queda bajo la llave (S12). Ctrl-C en la máquina de la persona deja de esperar, y nada más: la terminal lo dice, da la llave y dónde mirar (S13), y sale con 130.

**(g) Una escritura que el límite de tiempo detiene.** A los 120 segundos el servidor manda al hijo la misma señal que Ctrl-C. El programa deja lo que hacía, cierra la base y sale con 130; tarda hasta 8.5 segundos, así que a los 10 se le termina por la fuerza. Entonces:

- **Decide la transacción del comando:** entra completa o no entra. La que ya se estaba confirmando puede alcanzar a entrar mientras el programa cierra. Los 75 actos de S17 entran enteros o no entran, aunque sean de varios documentos (S13). Lo que ya salió al mundo no se recoge, y otra escritura que trabaje por partes puede dejar unas hechas y otras no.
- **La respuesta dice que el final no se conoce.** Es un 504 con `data`, `exit_code` 130 y una última línea en `stderr` que dice que la detuvo el límite de tiempo y dónde mirar cómo quedó (S13): para `bill inbox run`, por ejemplo, `bill inbox list`; y `audit list`, quien puede leer la bitácora.
- **La llave hace seguro el reintento.** La misma petición con la misma llave recibe la misma respuesta y no corre nada. Quien ya miró y decide repetir el acto vuelve a teclear el comando, y ésa es una llave nueva.

### S12 · La llave que impide repetir un acto

Una sola regla para las 196 escrituras que corre el servidor:

1. **Entra sólo por su cabecera.** Hasta 200 caracteres, letras, números y `_ . : @ + / = -`.
2. **Toda escritura la acepta:** las 60 irreversibles, las 5 externas y las 131 que se deshacen. Las lecturas no la miran.
3. **La misma llave con la misma petición** recibe la respuesta guardada, con la cabecera `Idempotency-Replayed`, y no arranca nada. Con otra petición del mismo comando, 409. Si la primera sigue en curso, 409, y lo dice. «La misma» quiere decir la misma persona, la misma entidad y los mismos argumentos, opciones y archivos; `yes` y `resolved` no cuentan, ni la aprobación, porque no cambian el acto. Cada comando lleva sus propias llaves (S16): la de uno no choca con la de otro. Con `Idempotency-Replay-Only`, una llave sin respuesta nunca corre el acto (regla 9). Antes de repetir una respuesta se vuelve a pedir el permiso.
4. **Se guardan tres finales:** la corrida que terminó con 0 o con 11, porque también con 11 quedó algo hecho, la pregunta o el borrador que espera a una persona; la que no terminó por sí misma (la detuvo el límite de tiempo, el apagado o una señal), porque no se sabe si escribió; y la que al terminar no tenía a quién contestar, con cualquier otro código. Dos finales no se guardan nunca, tampoco si no había a quién contestar: el 10, y el 6 de una corrida que escogió otra cosa que el `resolved` que se le mandó (S13). En los dos no se escribió nada, tampoco en un acto de varios documentos, que entra completo o no entra, y el sí que llega después con la misma llave es la misma petición: guardados, recibiría la respuesta vieja y el acto no se haría. Cualquier otro final deja libre la llave: la persona vio el motivo, lo corrige y repite, como en la terminal.
5. **Se le pasa al comando sólo si la honra:** 31 lo hacen, bajo su propio alcance. Otros 27 no la necesitan, 10 la rechazan y 128 no la ofrecen: a ésos no les llega, y los protege lo que guarda el servidor.
6. **Se guarda el sobre sin los bytes de los archivos:** quedan su nombre, su tamaño y su `sha256`. Se guarda en la base del propio despacho, y lo impreso, sólo 30 días (S16). Quien usa la misma llave más tarde recibe el código de salida y el aviso de que el texto ya no está, y no corre nada.
7. **Un acto de los 75 pide `dryRun` o `yes`;** sin uno de los dos es un 400, y con `yes` y sin una aprobación que valga, un 403 (S17). Ninguno arranca nada. No los piden las cuatro consultas de S13, los seis comandos sin `--live`, ni quien sólo pregunta por una respuesta.
8. **La llave es de quien firmó.** La persona entra en la huella de la petición por el `id` de su usuario en mnemosine, y no por su token: renovar la sesión no la cambia, y su reintento recibe la respuesta guardada. La misma llave en manos de otra persona es un 409, también si la primera corrida sigue o si sólo se pregunta con `Idempotency-Replay-Only`. Dice lo mismo que el de otra petición: ni de quién es la llave, ni si el acto terminó, ni cómo. No corre nada. Los 31 comandos que la llevan a su propio registro comparan ahí otra huella, y en una corrida de la pasarela también lleva a la persona: si no, después de una caída la segunda recibiría lo que hizo la primera. No hace falta una columna nueva.
9. **Preguntar no es repetir.** Con `Idempotency-Replay-Only`, el servidor busca en dos lugares y en este orden. Primero, en lo que él guardó. Después, sólo si no tiene nada, si la corrida no sigue y si el comando es uno de los 21 que contestan de su propio registro, en ese registro, que está en la base y sobrevive a una caída. Para mirarlo arranca una **consulta**: el mismo comando con los mismos argumentos, el `resolved` que llegó y la llave, en una sesión de la base que no admite escrituras. Donde el comando busca su llave (`mirarLlave` y `conLlave`), si la encuentra contesta lo que tiene grabado, y si no la encuentra termina ahí: no ensaya ni hace el acto. La respuesta lleva `Idempotency-Replayed` y trae lo que el comando imprime hoy al repetirse con la misma llave; no son los mismos bytes de la primera vez, porque ésos se perdieron. Sin ningún registro, es un 412. La consulta no pide aprobación ni gasta ninguna (S17), no deja renglón en la bitácora (S14) y no guarda nada. Ocupa un lugar mientras corre; si no hay, es un 503 y la terminal vuelve a preguntar.

Un ensayo va sin llave. Si alguien usa la misma llave para el ensayo y para el acto, el acto recibe 409, porque son dos peticiones distintas: nunca recibe el texto del ensayo.

La terminal pone una llave nueva en cada escritura, salvo que la persona teclee la suya con `--idempotency-key`. Con un servidor nombrado, las 196 aceptan esa opción, también las 128 que en la terminal no la ofrecen. Las llaves en curso se llevan en la memoria del servidor, porque hay uno por instalación, y no se apartan en la base antes del acto: un servidor que cayera dejaría la llave ocupada y el reintento bloqueado.

### Qué pasa cuando algo falla

La tabla habla de la primera respuesta a un envío. Mientras la terminal pregunta por una que se perdió valen las reglas de S13, y entonces ninguno de estos renglones quiere decir que no corrió nada.

| Qué falla | Qué contesta el servidor | Qué hace la terminal |
|---|---|---|
| El token falta, no vale o está vencido | 401 | Sale con 7 y dice `mnemosine login` |
| El proveedor de identidad no contesta | 502 | Sale con 8 |
| La persona no tiene el permiso, no alcanza la entidad que nombró o no alcanza ninguna | 403 | Sale con 7 |
| Falta la aprobación de una persona, venció, ya se usó o es de otro acto (S17) | 403, que dice cuál de las cuatro | Sale con 7. No corrió nada: se ensaya y se aprueba otra vez |
| El ensayo no cabe entero en la respuesta (S4, S17) | El del código del ensayo, con `truncated` y sin `approval` | Enseña lo que llegó, dice que así no se puede aprobar, no pregunta y sale con 1. Se hace con menos documentos o en el servidor |
| El ensayo no termina con 0 (S17) | El del código del ensayo, con `data` y sin `approval` | Enseña lo que llegó, dice que así no se puede aprobar, no pregunta y sale con ese código. No se escribió nada: se corrige y se ensaya otra vez, o se hace en el servidor |
| Lo que el ensayo enseñó ya cambió (S17) | 409 | Sale con 6. No corrió nada: se ensaya y se aprueba otra vez, aunque todo vuelva a quedar como estaba |
| Lo que se iba a escribir cambió después de repetir el ensayo (S13) | El del código 6 del comando | Sale con 6. La transacción se deshizo: no se escribió nada, y se ensaya y se aprueba otra vez |
| La persona alcanza varias entidades y no nombró una | 400, con sus nombres | Sale con 2 |
| Una opción desconocida o un archivo mal nombrado | 422, que lo nombra | Sale con 4 |
| No hay lugar, o el servidor se está apagando | 503, que dice cuál de los dos | Sale con 8. No corrió nada: se puede repetir con la misma llave |
| La llave ya se usó con otra petición, o la usó otra persona | 409, el mismo en los dos casos | Sale con 6. No corrió nada |
| La corrida pasa de 120 segundos | 504 con `data` (g) | Sale con 130 |
| La conexión se corta | La corrida sigue y su final queda bajo la llave, salvo los dos que no se guardan (S12) | Pregunta por la respuesta (S13) |
| La respuesta se pierde después de salir del servidor | Para él está entregada. La tiene si la corrida terminó con 0 o con 11, o si no terminó por sí misma (S12) | Pregunta por la respuesta (S13). Con otro final recibe un 412: dice que el final no se conoce y dónde mirar |
| El servidor se apaga a media corrida | Manda la señal al hijo y guarda su final | Pregunta por la respuesta (S13) |
| El servidor cae de golpe, o no logra guardar la respuesta | Al volver, no tiene la llave. En 21 comandos mira el registro del comando (S12, regla 9) | Pregunta por la respuesta (S13): recibe la de ese registro, o un 412, y entonces dice que el final no se conoce y dónde mirar |
| El servidor es de otra versión y no tiene el comando | 404 sin `data` | Sale con 3 y dice la versión del servidor |
| Contesta otro, como la página de un proxy | — | Si mandó una escritura, pregunta por la respuesta (S13); si no, sale con 8. En los dos casos nombra la dirección |

**Después de una caída, primero se pregunta, después se mira y sólo entonces se repite:** el acto pudo quedar hecho sin que el servidor lo sepa. Con la misma llave tecleada,

- **21 de los 31 comandos que la honran** contestan de su propio registro, si alcanzaron a escribirlo. Contestan a la pregunta (S12, regla 9), no al ensayo: el ensayo va sin llave, y `batch post` y `pay-run approve` se niegan en él porque encuentran el lote ya posteado y la corrida ya aprobada;
- **los otros diez** encuentran el acto hecho y lo dicen, o por eso se niegan, y los de los 75 lo hacen ya en su ensayo: `bill inbox run`, `close`, `depreciation post`, `entry post`, `entry reverse`, `entry void`, `onboard`, `pay-run deposit generate`, `period lock` y `period reopen`;
- **los demás** corren otra vez. Una póliza posteada no se postea dos veces, pero un alta sí se puede repetir.

Lo que quedó escrito decide qué recibe la persona. Con un lote de dos filas en `batch post`, y lo mismo con `pay-run approve`:

| Qué quedó de la corrida | Qué recibe quien pregunta con la llave | Cuántas veces se escribió |
|---|---|---|
| El acto y la respuesta que guardó el servidor | Esa respuesta, la misma de la primera vez | Una: no arranca nada |
| El acto y sólo el registro del comando, porque el servidor cayó antes de guardar la suya | Lo que el comando grabó, con salida 0 y el aviso de que ya estaba hecho | Una: la consulta no puede escribir |
| El acto y ningún registro, porque cayó entre la transacción y la llave del comando | Un 412, y la terminal sale con 8. Si la persona repite, el ensayo se niega y no hay aprobación | Una: ni la pregunta ni el ensayo escriben |
| Nada | Un 412, y la terminal sale con 8. Si la persona repite, el ensayo termina con 0, lo aprueba y corre | Ninguna antes de repetir, y una después |

Los cuatro son casos de prueba, y cada uno comprueba por separado lo que se contestó y cuántas pólizas o aprobaciones hay.

`close` y `closing run` se repiten con su periodo escrito: sin él trabajan el que sigue.

No hay compensaciones automáticas. Lo que salió mal se deshace con el comando que lo deshace, como en la terminal.

## 6. Seguridad y datos personales

### S8 · Quién es la persona

A la persona la identifica su proveedor de identidad, no mnemosine. Su credencial es el *access token* que `mnemosine login` dejó en su máquina, firmado por ese proveedor. mnemosine no emite un token propio ni necesita una migración para esto (RS-2).

Se comprueba dos veces:

1. **La API**, con la autenticación que `/v1` ya tiene: firma, emisor, audiencia y vencimiento.
2. **El hijo, al empezar la corrida**, con la misma función que usa la terminal para la sesión guardada. Un token que no vale termina con 7 y no corre nada; un proveedor que no contesta, con 8. Se comprueba al principio y no a la mitad, para que una corrida no se quede sin firma con medio trabajo hecho.

`/v1/cli` acepta sólo tokens firmados por el proveedor de identidad, que son los que el hijo puede volver a comprobar. En la primera entrega son JWT que llevan el correo de la persona con `email_verified` en verdadero: es lo que la terminal ya pide para firmar.

| | Máquina del despacho (1.1) | Clúster de Sedecim (1.2) |
|---|---|---|
| Quién identifica a la persona | El proveedor OIDC del despacho, por `mnemosine login` (pregunta 13) | El gateway de Sedecim, con el Cognito de la plataforma |
| Qué llega a mnemosine | El token de la persona | El mismo: que el gateway lo reenvíe se acuerda con su dueño antes de la 1.2 (PRD-004 §7.1) |
| Qué comprueba mnemosine | El token, él mismo | El token, él mismo. `x-jwt-payload` no cuenta (ADR-0007, punto 2) |
| Despacho | `AUTH_OIDC_TENANT_ID` | `tenants.external_ref` (MNE-001-264) |
| Entidades | Las de su usuario en mnemosine | La que tenga el RFC de su organización (MNE-001-265) |
| Permisos | Los de su usuario en mnemosine | Los que la configuración dé a sus grupos (MNE-001-266) |

Con esto, ninguna de las tres tareas que tocan la identidad elige un modelo:

- **MNE-001-703** monta las rutas detrás de la autenticación de `/v1` y no añade ninguna.
- **MNE-001-707** le pasa al hijo el token de la petición, y el hijo lo comprueba. No mira ninguna sesión de la máquina del servidor, ni siquiera cuando el token no vale. `entity create` toma de ese mismo token el despacho y la firma: a distancia nadie teclea `--tenant`.
- **MNE-001-712** manda el *access token* de `mnemosine login`.

**(c) Cómo sabe el hijo quién es la persona.** Recibe el token y el identificador de la petición en dos variables de entorno, `MNEMOSINE_RUN_TOKEN` y `MNEMOSINE_RUN_REQUEST_ID`. Las lee una vez y las borra antes de hacer nada, para que no las herede ningún programa que él arranque. Nunca van en su línea, como nada de la petición (S6), ni en el registro. Recibe el token y no un nombre ni un correo, porque el token se puede comprobar.

**(d) El token viaja sólo en la cabecera `Authorization`.** Ninguna cookie abre `/v1/cli`: la API no las lee, y el servidor del tablero, que sí guarda una, sólo reenvía `GET` y `HEAD`, mientras que todo comando es un `POST`. Así ninguna otra página web puede mandar un comando en nombre de la persona. La única lectura, `GET /v1/cli`, dice quién es y no corre nada.

**A qué servidor viaja lo decide la persona:** con `--remote`, con `MNEMOSINE_REMOTE` o con la llave `remote` de su propio `~/.mnemosine/config.json`, en ese orden. Una dirección que sale de la carpeta de un proyecto (su `mnemosine.config.json` o su `.env`) se rechaza, y el mensaje dice de qué archivo salió. Tiene que ser `https://`, salvo la de la propia máquina (`localhost`, `127.0.0.1` o `::1`), y no lleva usuario, parámetros ni fragmento. Una redirección no se sigue.

### S9 · Qué permiso pide cada comando

Cada comando que corre el servidor pide uno o dos permisos, y la persona tiene que tenerlos todos. El mapa entero es el Anexo A, y el dueño lo aprueba con este documento (RS-3).

**(a) Negación por omisión, dos veces.** Un comando sin renglón en el mapa no tiene ruta: el servidor no lo sirve. Y una prueba compara el mapa, el manifiesto y las rutas en los dos sentidos: la ponen en rojo un comando sin permiso, un permiso que no existe y un renglón que no es de ningún comando.

El mapa se hizo con estas reglas, en este orden:

1. Un acto que ya tiene una ruta escrita a mano pide lo mismo que ella.
2. Los demás van por familia: una lectura pide `:read`, y una escritura, `:create` o `:update`.
3. En las familias del mayor, lo que crea un asiento y lo deja posteado pide `:create` y `:post`; lo que postea o firma algo ya preparado, sólo `:post`; y lo que deja un borrador, sólo `:create`.
4. Lo que deshace un documento pide su `:void`.
5. Lo que actúa sobre clientes y proveedores pide los dos lados.
6. Una opción, o un valor, que añade otro acto u otros datos añade su permiso:

| Comando, con su opción o su valor | Permiso que añade |
|---|---|
| `bill inbox run`, con `--action process` o sin `--action` | `invoices:create` |
| `bill inbox run --action approve` | `bills:approve` |
| `bill inbox run --action reject` | `bills:void` |
| `bill inbox run --action set-batch` | Ninguno |
| `bill support add --reopen` | `periods:reopen` |
| `opening-balance import --subledger` | `bills:create` e `invoices:create` |
| `closing explain benefits-accrued` | `payroll:read` |

El valor de `--action` se compara como lo lee el comando, y uno que no está en la tabla se rechaza. El código de `closing explain` se compara igual, pero los demás no añaden nada: sólo `benefits-accrued` enseña lo que gana cada trabajador.

7. No se crea ningún permiso. El mapa usa 26 de los 28 que existen (`src/auth/roles.ts`); `reports:export` y `users:manage` no los pide nadie. Cada usuario guarda una copia de la lista de su rol, así que uno nuevo se le negaría a todos menos al rol `owner` hasta convertir esas filas.

**La regla 7 y el plan se contradicen, y se dice cuál prevalece (P-3).** La aceptación de MNE-001-705 pide que `src/auth/roles.ts` gane «los permisos que faltan», y #1383 los nombra en su tabla. Se escribieron antes que este mapa. RS-3 dejó el mapa a este diseño y su aprobación al dueño: si lo aprueba, prevalece la regla 7. Entonces MNE-001-705 declara el mapa del Anexo A, comando por comando, y no toca `src/auth/roles.ts`. Hasta que su aceptación diga eso, nadie la toma (`docs/PROCESS.md` §5).

**Un comando que escribe no se sirve como lectura, aunque se declare así.** El registro declara `batch check` como lectura, y no lo es: sin ninguna opción anota en el lote cuántas filas son inválidas, lo pasa de `staged` a `checked` si no hay ninguna y deja un renglón en la bitácora. Es el único de los que el registro declara lectura que escribe sin que se le pida (S3). Por eso:

- **Se sirve como escritura que se deshace,** con `journal_entries:create`, el permiso de `entry import`, que prepara el mismo lote. Lleva su llave (S12) y su renglón (S14), y va sin la aprobación de S17: no postea, y `batch post` vuelve a juzgar cada fila antes de escribir.
- **Su declaración cambia antes de que tenga ruta,** en el pull request que le da su permiso (C1, MNE-001-705): pasa a escritura, y mientras diga lectura no tiene ruta. Una escritura que no deja un borrador no puede estar abierta a un agente, así que el agente deja de poder correrla solo, también en la terminal. Para una persona, ahí nada cambia.
- **Quien sólo lee no mueve un lote.** Un `viewer`, un `auditor` o un `revisor` que pide `batch check` recibe un 403, y el lote queda igual: su estado, su cuenta de filas inválidas y su bitácora. Se prueba con un lote con todas sus filas válidas y con otro con una inválida. Lo que ellos ven es `batch list` y `batch show`: en qué estado está, qué filas trae, cuáles no se pudieron leer y cuántas inválidas contó la importación o la última revisión. El motivo de cada rechazo lo da la revisión.
- **Quien tiene el permiso lo revisa una vez por llave.** Con todas las filas válidas sale con 0 y el lote queda en `checked`; la misma llave recibe la misma respuesta, no un conflicto. Con una inválida sale con 4 y el lote sigue en `staged`, con la cuenta en 1. Ese final deja libre la llave (S12), y repetirlo vuelve a juzgar las filas, que es lo que hace falta después de abrir un periodo o de dar de alta una cuenta.

El mapa dice qué pide un comando. Quién lo tiene lo dicen los roles, y en el clúster, los grupos del token (MNE-001-266): ninguno de los dos cambia al otro.

| Rol | De los 351 | En pocas palabras |
|---|---|---|
| `owner` | 351 | Todo |
| `admin` | 337 | Todo menos la bitácora (2) y cerrar o reabrir periodos (12) |
| `contador` | 293 | Opera y aprueba, salvo lo que dice P-2 |
| `controller` | 184 | El mayor, el cierre, los reportes y la bitácora. Nada de compras, ventas, nómina ni configuración, ni cambiar o archivar cuentas |
| `auditor` | 138 | Lee lo mismo que `viewer`, y además la nómina (15) y la bitácora (2) |
| `revisor` | 126 | Lee lo mismo que `viewer` y hace cinco actos: `bill approve`, `entry post`, `batch post`, `bank reconciliation approve` y `bank reconciliation post` |
| `viewer` | 121 | Sólo lee, sin nómina, configuración, bitácora ni revisión del cierre |

La tabla cuenta comandos. Una opción puede quedar fuera aunque su comando esté dentro: a `admin` se le niega `bill support add --reopen`; a `controller`, `opening-balance import --subledger` y `closing explain benefits-accrued`; y a `contador`, `bill support add --reopen` y `bill inbox run --action reject`.

Aprobar un borrador del agente (`draft approve`), rechazarlo o contestar una pregunta pide lo mismo que su ruta escrita a mano. Lo alcanzan `owner`, `admin`, `controller` y `contador`; `revisor`, no.

**P-2, propuesta que el dueño aprueba o cambia: hasta dónde llega el rol `contador`.** Alcanza 293 comandos y no alcanza 58:

- **Deshacer documentos (11):** `bill void`, `payment reverse`, `payment unapply`, `vendor-credit unapply`, `credit-note unapply`, `credit-note void`, `invoice delete`, `invoice void`, `receipt reverse`, `receipt unapply` y `entry void`.
- **La nómina (13):** los 9 de `payroll:approve`, que la aprueban, la postean, generan sus pagos y la cédula de cotejo de las cuotas (`imss sua export`) y preparan sus declaraciones; y los 4 de `payroll:update`, que cambian los datos de un empleado.
- **La configuración (30):** los de `settings:manage`. Entre ellos están pedir descargas al SAT, sellar la contabilidad electrónica, correr `onboard` y `outbox run`, definir una política (`pending define`), y capturar tipos de cambio, el INPC y las tasas estatales.
- **Otros (4):** `period reopen`, `account archive`, `audit list` y `audit show`.

*Recomendación: dejarlo así en la primera entrega.* Si una persona necesita más, recibe otro rol. Cambiar lo que un rol tiene es una decisión aparte, y no cambia este diseño.

### S10 · Para qué entidad corre

La entidad no se adivina nunca:

1. Va en `x-entity-id`, por su `id`. Una que la persona no alcanza es un 403.
2. Sin la cabecera, vale la única que la persona alcanza. Si alcanza varias, es un 400 que las nombra. No la necesita lo que no trabaja con una: `entities`, `portfolio`, la familia `entity`, cualquier comando con `--all-entities` y los siete que leen o descargan cifras que usan todas: `legal-parameter list`, `inpc list`, `inpc check`, `isn rate list`, `fx rate list`, `fx rate show` y `fx rate download`.
3. El servidor se la pasa al comando con `--entity=<id>`, su propia opción, y no con `MNEMOSINE_ENTITY`, que muchos comandos no leen. `memory teach`, `memory correct`, `memory retire` y `memory restore` la reciben también: la opción es de su grupo, y por eso el registro no la enseña en ellos. A `entities` y `portfolio` no se les pasa, porque no la tienen; con `--all-entities` y a los siete de la regla 2, sólo si la petición la trajo.
4. **Un comando que alcanza más de una entidad** corre sólo si la persona las alcanza todas, las activas del despacho; si no, es un 403, que no dice cuál falta. Son:
   - `entities`, que las lista todas, y la familia `entity`;
   - `--all-entities`, en `bank account list`, `bank reconciliation list` y `tax-deposit list`;
   - `--jurisdiction`, en `pending define`, `pending dismiss` y `pending reopen`, porque la respuesta vale para todas las entidades de ese país;
   - las cifras que usan todas: `fx rate set`, `fx rate download`, `inpc import` e `isn rate set`. Leerlas pide sólo su permiso, porque no son datos de un cliente.
5. `portfolio`, `audit list`, `audit show` y `filing list` leen lo que la persona alcanza y se limitan a eso: no necesitan la regla anterior.
6. **`entity restore` pide además la entidad archivada.** La regla 4 mira las activas, y ésta no lo es. La lista de entidades de la persona va en la misma consulta que busca la archivada y en la que la cambia, así que se autoriza antes de resolver el nombre. Una que no alcanza contesta igual que una que no existe, con 404 y salida 3, se nombre por su `id`, por su RFC o por parte de su nombre, y tampoco sale en la lista de un nombre ambiguo. Archivar una entidad no se la quita a quien la tenía, y ésa es la persona que la restaura. Por lo mismo, si `entity create` choca con el RFC de una entidad que la persona no alcanza, la negativa no dice su nombre.

En la terminal, la entidad sale de `--entity` o de `MNEMOSINE_ENTITY`, por su `id`, su nombre o su RFC, igual que hoy. La que se fijó con `entity use` es de la base de esa máquina y no viaja. Una entidad recién creada con `entity create` no la alcanza nadie hasta que se le da a una persona. Mientras tanto, los comandos de la regla 4 contestan 403 a todos, también a quien la creó: darla es el paso que sigue (S15).

### S11 · Los comandos que se quedan

Son 47: 25 ya decididos y 22 propuestos. El Anexo B los nombra con su motivo. Con un servidor nombrado:

- **11 corren en la máquina de la persona**, porque trabajan con lo que es suyo: `lang`, `completion`, `login`, `logout`, `init`, `config approve`, `providers approve`, `vault key create`, `vault key rotate`, `backup decrypt` y `web start`.
- **3 tienen su versión a distancia:** `whoami`, `status` y `doctor`. Empiezan por decir de qué máquina hablan (RF-09).
- **Los otros 33 se niegan:** la terminal sale con 2 y dice dónde correrlos.

**Cinco grupos hacen algo también cuando se teclean solos**, y el registro no los cuenta, así que no tienen ruta: la terminal sale con 2 y dice qué usar. `question` y `outbox` abren una cola: se usan `question list` y `outbox list`. `memory` y `pending` enseñan una lista que todavía no tiene su propio comando (el catálogo ya los nombra: `memory list` y `policy list`), y hasta entonces se ve en la máquina del servidor. `providers` habla de los modelos de cada máquina.

**P-1, propuesta que el dueño aprueba o cambia: los 22 que se quedan además de los decididos.** Administran la instalación (6), trabajan con archivos o con el estado de una máquina (13), piden o enseñan un secreto (2) o son una conversación (1).

*Recomendación: aprobar la lista como está.* Pasar uno al servidor más adelante es cambiar su declaración y darle su renglón en el mapa.

### S17 · La aprobación de una persona

`AGENTS.md` (invariante 1) pide que una persona apruebe lo que escribe el mayor o sale al mundo, y que su aprobación sea un registro con integridad, no una bandera. A distancia, `yes` es una bandera: la manda cualquier programa que tenga el token de la persona, y el token no dice quién lo usa. Por eso 75 de las 196 escrituras piden además una prueba que el servidor comprueba.

**Cuáles son.** Las 65 irreversibles o externas, por su clase, y diez que se deshacen, por su nombre:

| Por qué | Cuántas | Comandos |
|---|---|---|
| Dejan asientos posteados o mueven saldos | 5 | `bill inbox run`, `inventory receipt record`, `rep reconcile`, `year carry-forward run`, `year create` |
| Autorizan por adelantado que algo se postee o salga sin que nadie lo mire | 3 | `approvals grant`, `bill rule create`, `pending define` |
| Firman con la e.firma | 2 | `e-accounting balance seal`, `e-accounting catalog seal` |

No la piden los ensayos, las cuatro consultas de S13, los seis comandos sin `--live` ni quien pregunta por una respuesta. Un comando nuevo irreversible o externo la pide por su clase. Uno que se deshace se añade a la tabla, y una prueba lo reclama si declara que escribe asientos posteados o saldos. Cinco de los diez no tienen `--dry-run` (`approvals grant`, `inventory receipt record`, `pending define` y los dos sellos): lo ganan antes de tener ruta.

**Cómo se da:**

1. **El ensayo la ofrece, si se enseñó entero.** Si termina con 0 y su respuesta no va cortada, trae en `approval` un número al azar que vale 10 minutos y una sola vez. Con `truncated` no hay número, y sin número no hay nada que aprobar: la huella estaría completa, pero la persona no habría visto los renglones que faltan. El servidor recuerda a qué está atado: la persona, la entidad, el comando con sus argumentos, opciones y archivos, y el `resolved` del ensayo, con la huella del contenido que enseñó.
2. **La persona entra otra vez.** Con su sí, la terminal abre el navegador en el proveedor de identidad y pide una entrada nueva (`prompt=login` y `max_age=0`), con ese número como `nonce`. El proveedor devuelve un *ID token* firmado que trae el `nonce` y la hora de la entrada (`auth_time`). Una sesión que ya estaba abierta en el navegador no sirve: su hora es anterior.
3. **La terminal manda el acto** con `yes` y ese *ID token* en `Approval-Proof`.
4. **El servidor lo comprueba:** la firma, el emisor, que se emitió para la terminal (`AUTH_OIDC_CLIENT_ID`), que la entrada no es anterior al ensayo, que es del mismo usuario de mnemosine que el token de acceso, por su `sub` o por su correo verificado, y que el número es el de esa petición. Si falta o no vale, es un 403 y no corre nada, diga lo que diga el cliente.
5. **Gasta el número antes de repetir nada.** Ver que sigue vivo y quitarlo de la memoria es una sola operación, sin nada en medio: de dos envíos simultáneos con la misma aprobación, uno sigue y el otro recibe un 403. Desde ahí no vuelve, termine como termine lo que sigue: con un 409, con un error o con el servidor caído. Antes de gastarlo, el envío ya apartó su llave (S12) y su lugar entre las cuatro corridas (S7), así que un 409 de la llave o un 503 no se lo quitan a la persona.
6. **Repite el ensayo** y compara dos cosas con el que se enseñó: que también terminó con 0 y que su `resolved` es el mismo, con la huella del contenido. Si no, o si esta vez no cupo entero, es un 409 y no corre nada: así, una póliza que alguien editó entre la pregunta y el sí no se postea. El hijo recibe el `resolved` que el servidor recordó, no el que mande el cliente, y lo compara también (S13). El ensayo y el acto comparten los 120 segundos.
7. **Lo anota y después corre.** El renglón de la aprobación entra a la bitácora, que sólo admite añadir, antes que el acto (S14). Si no se pudo escribir, el acto no corre.

**No se compara lo impreso, letra por letra.** `stdout`, `stderr` y los archivos llevan identificadores, folios y horas de lo que el ensayo creó y deshizo, así que dos ensayos iguales nunca imprimen lo mismo y todo acto acabaría en un 409. Tampoco se deja fuera a escondidas: todo dato que el ensayo enseña está en la huella o está declarado provisional (S13). Una prueba recorre los 75: ensaya dos veces sobre los mismos datos, exige la misma huella, y se pone en rojo si cambia un dato que nadie declaró. La terminal avisa, junto al ensayo, que esos identificadores y folios son provisionales; los de verdad vienen en la respuesta del acto.

**Un ensayo que no termina con 0 no se aprueba, aunque en la terminal el acto escribiría.** Ningún otro código la ofrece, ni el 4: quiere decir «hay algo que mirar», y no dice si queda algo escrito, ni qué. Así el acto no corre a distancia. Se corrige lo que el ensayo señaló y se ensaya otra vez; si no se puede corregir, se hace en la máquina del servidor. Además de `batch post --partial`, que se rechaza antes (S3), hay cinco que en la terminal escriben después de un ensayo así:

| Acto | Cuándo termina el ensayo con 4 | Qué escribiría en la terminal |
|---|---|---|
| `bank fee post`, `bank interest post` | Un movimiento del mes no se puede postear: su signo es el contrario, su periodo está cerrado, tiene más decimales que la moneda o, en las comisiones, pasa de `--max-amount` | Los demás movimientos |
| `closing run` | La revisión previa al cierre encuentra algo que lo detiene | Los asientos de los pasos anteriores: provisiones, pagos anticipados, ingresos diferidos, depreciación y tipo de cambio |
| `pay-run approve` | La nómina tiene un hallazgo que bloquea | La aprobación, completa |
| `payroll accrue` | La ficha de un trabajador no permite calcular su provisión | La provisión de los demás |

**Los casos que lo cierran:**

- **Un ensayo con 4.** Un mes con dos comisiones, una en un periodo cerrado: el ensayo de `bank fee post` termina con 4 y sin `approval`, y el acto recibe un 403 aunque la terminal lo mande. No hay póliza nueva. Con las dos en un periodo abierto termina con 0, se aprueba, y cada una se postea una sola vez.
- **Un lote que no cambió.** Un lote revisado con dos filas válidas: los dos ensayos de `batch post` traen otros `entry_id` y la misma huella, se aprueba, y hay dos pólizas, cada una posteada una sola vez. En `batch reverse` pasa lo mismo con `espejo_id`, y cada póliza tiene un solo espejo. Si entre los dos ensayos cambia el importe o la cuenta de la segunda fila, es un 409 y no se postea ninguna; si cambia después del segundo, sale con 6 y tampoco.
- **Una aprobación que ya se negó.** Una póliza de 100 se ensaya y se aprueba; pasa a 200, y el envío recibe un 409; vuelve a 100, y el mismo envío con esa aprobación recibe un 403. Sigue en borrador, y no hay saldo movido.
- **Dos envíos a la vez** con la misma aprobación y llaves distintas: corre uno, el otro recibe un 403 y hay una sola póliza posteada. Con la misma llave, el segundo recibe el 409 de la llave (S12).
- **Un ensayo en el límite.** Con 20 MB exactos trae `approval`; con un byte más, o con un archivo que no cupo, no la trae, y el acto recibe un 403 aunque la terminal lo mande.

El *ID token* sólo aprueba: no abre ninguna ruta, no se guarda y no va al registro. Si el proveedor no devuelve el `nonce` o la hora, no hay aprobación y esos actos no corren a distancia. Tampoco sirve la entrada con código de `mnemosine login`, la de una máquina sin navegador, porque no lleva `nonce`.

**Qué prueba, y qué no:**

- **Prueba** que alguien que puede entrar como esa persona lo hizo después del ensayo y para ese acto. Un programa que sólo tiene el token no puede.
- **No prueba que fuera ella.** Un programa que tuviera también su contraseña entraría igual si no hay un segundo factor (S15).
- **No prueba que leyó lo que aprobó.** Lo enseña la terminal; la página del proveedor no lo dice.
- **No dice quién está detrás de lo demás.** En las otras 121 escrituras el servidor no distingue a la persona de un programa con su token. 13 están abiertas a un agente. Las otras 108 no, y ahí la ruta lo avisa pero no lo impide: quedan firmadas por la persona. Ninguna declara que postea o que sale al mundo.
- **Quedan unos segundos** entre repetir el ensayo y escribir. Un cambio hecho ahí lo detiene la huella del contenido, que el acto calcula en la misma transacción que escribe (S13).

**Qué queda para después:**

- **Una identidad propia para el agente** (RF-40 de PRD-003), que permite negarle un acto por ser quien es.
- **Una página del servidor que enseñe el acto** a quien lo aprueba, sin depender de la terminal.
- **La misma regla en las rutas de `/v1` escritas a mano.** Siguen su propia regla, la del permiso, y esta entrega no las cambia: si piden también esta aprobación lo decide su propia tarea.

**P-4, propuesta que el dueño aprueba o cambia: una aprobación vale para un solo acto.** *Recomendación: dejarlo así.* Con una ventana de unos minutos, lo que un programa hiciera en ella pasaría sin aprobación.

### Datos personales

Por la pasarela pasan datos de empleados, clientes y proveedores: RFC, CURP, NSS, SSN, sueldos y cuentas. Ni la Ley Federal de Protección de Datos Personales en Posesión de los Particulares (DOF 20-03-2025, última reforma DOF 14-11-2025) ni su Reglamento (DOF 21-12-2011) hablan de pasarelas. Ésta es nuestra lectura:

- **En la máquina del despacho no hay una transferencia nueva.** El servidor y la base siguen siendo del despacho, y quien recibe los datos es su propia gente. La ley llama transferencia a la comunicación «realizada a persona distinta de la titular, del responsable o de la persona encargada del tratamiento» (artículo 2, fracción XX). Vale igual para los datos que el despacho trata por cuenta de un cliente, como persona encargada (fracción XII).
- **Si quien usa la pasarela es un sistema de otra empresa, antes hay que firmar.** Cuando trata los datos por cuenta del despacho, la relación consta en «cláusulas contractuales u otro instrumento jurídico» (Reglamento, artículo 51), y si los datos son de un cliente, él lo autoriza (artículo 54). Cuando los recibe para sí, es una transferencia: pide el aviso de privacidad y el consentimiento de la persona, salvo en los casos que la ley enumera (artículos 35 y 36 de la ley).
- **La ley pone un piso, y su Reglamento, las tareas.** El artículo 18 obliga al responsable a «establecer y mantener medidas de seguridad administrativas, técnicas y físicas» contra «el uso, acceso o tratamiento no autorizado». No pueden ser menores que las que usa para su propia información, y se escogen según el riesgo, las consecuencias para las personas, lo sensible de los datos y el desarrollo tecnológico. El Reglamento pide, entre otras cosas, un inventario de los datos, un análisis de riesgos y una relación de las medidas (artículo 61), que se actualiza cuando un cambio en el tratamiento mueve el nivel de riesgo (artículo 62, fracción II). Abrir los datos a otras máquinas es uno de esos cambios: por eso es un paso antes de encender (S15).
- **Esta entrega pone sólo la parte técnica:** HTTPS (S15), un permiso por comando y negación por omisión (S9), archivos que no sobreviven a su petición (S6) y un renglón en la bitácora por cada escritura (S14).
- **Para los datos de personas en Estados Unidos hay una medida con nombre: el segundo factor**, algo más que la contraseña para entrar. La *Safeguards Rule* de la FTC cuenta como instituciones financieras a quienes llevan contabilidad e impuestos, sin importar su tamaño, y lo pide a todo el que entre a los datos de sus clientes, salvo que quien responde de la seguridad apruebe por escrito un control igual o más seguro (IRS, Publicaciones 4557 y 5708). Lo da el proveedor de identidad del despacho (S15).
- **Lo que imprimió cada escritura se guarda 30 días** en la base del propio despacho, para que la llave lo repita (S12, S16). Puede traer datos personales. La ley pide suprimirlos cuando dejan de ser necesarios (artículo 10), y el Reglamento, escribir por cuánto tiempo se conservan (artículo 38). El número es nuestro: da un mes para mirar cómo terminó un acto.
- **La bitácora ayuda a cumplir el artículo 19:** si una vulneración afecta «de forma significativa los derechos patrimoniales o morales» de una persona, el responsable le informa «de forma inmediata», y le dice qué datos fueron (Reglamento, artículo 65). De una escritura, el renglón dice quién corrió qué, y con qué archivos. De una lectura no hay renglón: el registro del servidor dice sólo quién, qué comando, para qué entidad y cuándo (S14).
- **Quien interviene en el tratamiento guarda la confidencialidad**, y la obligación sigue «aun después de finalizar sus relaciones» (artículo 20). Los controles para que su gente la guarde los pone el despacho, no el programa.
- **En el clúster es otra cosa.** Quien lo opere trataría los datos «por cuenta del responsable», que es la definición de persona encargada (artículo 2, fracción XII). Se resuelve con la 1.2, antes de encenderlo.

### Lo que no se toca

Este diseño no cambia `src/services/vault/`. En `src/services/fiscal-credentials/` cambia una sola condición, la que fija la credencial confirmada (S13). Es una ruta crítica (`AGENTS.md`, «Límites»): el dueño aprueba esas líneas en su propio pull request, y aprobar este documento no las aprueba. Fuera de eso, el hijo usa las dos como las usa la terminal. La e.firma, su contraseña y las llaves de la bóveda no viajan: `sat cred add` y `vault key` se quedan (S11).

## 7. Observabilidad

### S14 · El rastro

**Un renglón en la bitácora por cada escritura que empieza**, termine como termine y aunque quien la pidió haya colgado, salvo si el servidor cae de golpe. Lleva:

- `entity_type` `cli_run`, `entity_id` el identificador de la petición y `action` `create`;
- la persona del token y la entidad legal, si la corrida tiene una;
- el comando, sus argumentos y sus opciones, con las máscaras que la bitácora ya aplica y, en la nómina, también la del RFC;
- los archivos, por nombre, tamaño y `sha256`, nunca su contenido;
- el código de salida.

**Y otro, antes, por cada aprobación (S17):** `entity_type` `cli_approval` y `action` `approve`, con el mismo identificador de petición. Lleva la persona, la hora de su entrada, la entidad, el comando, su `resolved` y las huellas `sha256` de la petición y del ensayo que se le enseñó. Nunca el token.

Los renglones que escribe el propio comando llevan el mismo identificador de petición, así que `audit list` junta todo un acto: MNE-001-707 le da la columna de ese identificador y su filtro. Las lecturas, los ensayos y las consultas de una llave (S12, regla 9) no dejan renglón, porque no escriben nada. Si el servidor cae de golpe, quedan los que el comando alcanzó a escribir.

**Un renglón en el registro del servidor por cada corrida**, también de las lecturas: identificador, persona, entidad, comando, código de salida y milisegundos. Nunca los argumentos, la salida, el token ni el entorno del hijo.

**Las métricas** de la API ya cuentan por ruta, método y estado, y cada comando tiene su ruta: con ellas se ve cuál se usa, cuál falla y cuántas veces no hubo lugar. El tiempo de cada corrida está en el registro.

## 8. Despliegue

### S15 · El despliegue

- **Apagada mientras nadie la encienda.** La enciende `CLI_GATEWAY_ENABLED=true` en el servidor, y ningún otro valor. Apagada, `/v1/cli` contesta 404, como cualquier dirección que no existe.
- **Antes de encenderla**, el despacho pone al día su análisis de riesgos y su relación de medidas de seguridad. Si guarda datos de personas en Estados Unidos, activa además el segundo factor en su proveedor de identidad (§6).
- **Antes de que un programa use la sesión de una persona**, el despacho le activa a ella el segundo factor, y el programa no recibe ni su contraseña ni ese factor: sin eso, la aprobación de S17 no prueba nada.
- **Encendida sin lo que necesita, el servidor no arranca y dice qué falta:**
  - un proveedor OIDC, y `AUTH_OIDC_CLIENT_ID`, con el que se comprueba una aprobación (S17);
  - un solo despacho activo. `AUTH_OIDC_TENANT_ID` nombra uno (ADR-0007, punto 3), y las cifras de ley son de toda la instalación ([`docs/RUNBOOK.md`](../RUNBOOK.md)). Se vuelve a mirar antes de cada corrida;
  - la base sin túnel SSH (`DATABASE_SSH_HOST`), porque cada hijo abriría el suyo;
  - el programa compilado y el manifiesto.
- **Delante va HTTPS**, con un proxy del despacho que espere una respuesta más de 130 segundos: los 120 de la corrida y los 10 para cerrarla. `TRUST_PROXY` lleva su dirección. El tope de peticiones que la API ya tiene, de fábrica 1000 por hora y despacho, cubre también estas rutas.
- **Al apagarse**, el servidor deja de tomar corridas, manda la señal a los hijos, guarda su final y cierra dentro de los 30 segundos que ya se da.
- **Volver atrás** es quitar la variable y reiniciar. No hay migración que deshacer ni dato que convertir.

**Dar de alta a una persona** son cuatro pasos:

1. Su cuenta en el proveedor de identidad del despacho.
2. `mnemosine user create` en la máquina del servidor, con el mismo correo y su rol.
3. Sus entidades. El comando que se las da todavía no existe, y tiene que entrar antes de la primera entrega (PRD-004 §7.3).
4. En su máquina, la misma versión de mnemosine, `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID` y `AUTH_OIDC_AUDIENCE`, y `mnemosine login`.

**Una entidad nueva repite el paso 3**, en cuanto `entity create` termina: se le da a cada persona que la trabaja y a quien corre los comandos que piden alcanzarlas todas (S10, regla 4).

### El orden de la compuerta de seguridad

**Primero se cierra la compuerta, y después se enciende.** La compuerta de #952 son siete issues, por número: #96, #589, #590, #593, #599 y #674, cerradas al 25 de diciembre de 2026, y #185, que espera a MNE-001-372. No detienen la construcción: detienen el encendido en un despacho.

**La construcción va en este orden**, para que nada corra antes de que algo pueda negarse:

1. **Lo que cada comando declara:** dónde corre (MNE-001-695, 696 y 697), y `--json` en las ocho lecturas que no lo tienen (MNE-001-699, 700 y 701).
2. **Las rutas, publicadas y sin montar en el servidor:** MNE-001-703 y 710.
3. **Los permisos, que niegan por omisión:** MNE-001-704 y 705, y con ellos la declaración de `batch check` (S9).
4. **El ejecutor, detrás del interruptor apagado:** MNE-001-706.
5. **Quién firma y quién aprueba:** MNE-001-288 y 707, y la tarea nueva de S17. El dueño revisa el pull request de MNE-001-707 (RS-8).
6. **Los archivos y las llaves:** MNE-001-708 y 709.
7. **La terminal:** MNE-001-711 a 714.
8. **La conformidad y el censo:** MNE-001-718 y 719.

### El clúster de Sedecim (1.2)

El diseño es para los dos lugares (RS-7). En el clúster cambia esto:

- la persona, el despacho, la entidad y los permisos, como dice la tabla de S8;
- el prefijo `/mnemosine/` y `MNEMOSINE_SERVICE_URL` (ADR-0007, punto 6);
- las llaves en curso y las aprobaciones pendientes, que necesitan un lugar común cuando hay más de un servidor, y gastar una sigue siendo una sola operación;
- la bóveda, que ahí toma su identidad del clúster: a la lista (e) se añaden `AWS_ROLE_ARN` y `AWS_WEB_IDENTITY_TOKEN_FILE`;
- quien opera el servidor, que pasa a ser persona encargada (§6).

## 9. Alternativas y la decisión

| Alternativa | Por qué no |
|---|---|
| Escribir a mano las rutas que faltan, unas 243 según la épica | Cada una sería una segunda versión del comando, que se aparta de la primera con el tiempo |
| Una sola ruta con el comando en el cuerpo | Los comandos perderían su clase, su permiso y el alcance de su llave en el contrato publicado |
| Correr los comandos dentro del servidor | Cada comando termina el proceso y escribe directo en la consola: habría que cambiarlos todos antes de servir uno. Puede venir después, detrás del mismo contrato |
| Entrar por SSH a la máquina del despacho | Pide una cuenta por persona en el servidor y no sirve a un sistema |
| Un token propio de mnemosine | El dueño lo descartó (RS-2) |
| Pasarle al hijo lo tecleado en su línea o en un archivo | La línea la ve cualquier usuario de la máquina, y un archivo puede sobrevivir a una caída |
| Aprobar un acto con el sí de la terminal | Es la palabra del cliente: un programa con el token de la persona puede mandar lo mismo (S17) |
| Dejar en el servidor todo lo que toca el mayor | La terminal a distancia no serviría para llevar la contabilidad |
| Servir `batch check` como una consulta que se deshace al terminar, o dejarlo en el servidor | `batch post` sin `--partial` sólo toma un lote revisado: sin ese paso, un lote importado a distancia no se podría aplicar a distancia (S9) |
| Aprobar también un ensayo que termina con 4 | Ese código no dice qué queda escrito: la persona aprobaría una parte sin saber cuál (S17) |
| Un servidor MCP | PRD-003 lo dejó fuera (D-07): basta el manifiesto de comandos |
| Apartar la llave en la base antes del acto | Un proceso que cayera la dejaría ocupada y bloquearía el reintento |
| Que la terminal repita sola un acto cuya respuesta se perdió | Un cierre caería en el mes que sigue y un alta quedaría dos veces, sin que nadie lo confirmara. La terminal pregunta, y repetir lo decide una persona (S13) |
| Contestar 202 cuando un comando espera a una persona | Un estado de éxito diría que quedó hecho lo que todavía espera, y el 202 es el de las corridas largas (S5) |

**La decisión** son las elecciones S1 a S17. No lleva un ADR: la primera entrega no sale de este repositorio, el punto 4 del [ADR-0002](../adr/0002-platform-coordination.md) pide para un desarrollo nuevo este PRD y este diseño, y la identidad en el clúster ya la decidió el ADR-0007.

## 10. Trazabilidad

| Requisito | Piezas |
|---|---|
| RF-01 | C2, C3 |
| RF-02 | C1, C2 |
| RF-03 | C4 |
| RF-04 | C5, C8 |
| RF-05 | C6, C8 |
| RF-06 | C7 |
| RF-07 | C3, C8 |
| RF-08 | C7 |
| RF-09 | C9 |
| RF-10 | C10 |
| RF-11 | C1, C10 |
| RF-12 | C12 |
| RF-13 | C3, C4, C13 |
| RNF-01 | C7, C11 |
| RNF-02 | C3, C5 |
| RNF-03 | C3, C5 |
| RNF-04 | C11 |
| RNF-05 | C3, C7 |
| RNF-06 | C4, C6 |
| RNF-07 | C3, C10 |
| RNF-08 | C3 |

Las decisiones del dueño (PRD-004 §8.1) y los puntos que aprueba con estos documentos (§8.2) están aquí:

| Decisión | Dónde se cumple |
|---|---|
| RS-1 y pregunta Q1 | §8: la primera entrega en la 1.1 y la segunda en la 1.2 |
| RS-2 y pregunta 13 | S8 |
| RS-3 | S9 y Anexo A |
| RS-4, RS-5 y RS-6 | S11 y Anexo B |
| RS-7 | S8 y §8 |
| RS-8 | §8, paso 5 de la construcción |
| P-1 | S11 y Anexo B |
| P-2 | S9 |
| P-3 | S9, regla 7 |
| P-4 | S17 |

## Anexo A. Qué permiso pide cada comando

Los 351 comandos que corre el servidor, cada uno una vez. Con dos permisos, se piden los dos. Lo que añade una opción o un valor está en S9.

| Permiso | Comandos | Cuáles |
|---|---|---|
| `accounts:read` | 19 | `account balance show`, `account list`, `account map check`, `account map list`, `account role list`, `account show`, `entities`, `entity list`, `entity risk-premium list`, `entity show`, `fx rate list`, `fx rate show`, `inpc check`, `inpc list`, `legal-parameter list`, `period list`, `period show`, `year list`, `year show` |
| `accounts:read` y `journal_entries:read` | 1 | `portfolio` |
| `accounts:create` | 2 | `account create`, `chart import` |
| `accounts:update` | 8 | `account edit`, `account map import`, `account map set`, `account restore`, `account role seed`, `account role set`, `account role sync`, `account set` |
| `accounts:delete` | 1 | `account archive` |
| `journal_entries:read` | 52 | `ai stats`, `asset book diff`, `asset list`, `asset reconcile`, `asset show`, `asset tax-schedule export`, `bank account list`, `bank account show`, `bank book-item list`, `bank match preview`, `bank reconciliation generate`, `bank reconciliation list`, `bank reconciliation status`, `bank reconciling-item list`, `bank statement check`, `bank statement list`, `bank statement show`, `bank transaction list`, `bank transaction show`, `batch list`, `batch show`, `compact`, `depreciation run`, `draft explain`, `draft list`, `draft show`, `drafts`, `entry check`, `entry explain`, `entry export`, `entry line list`, `entry list`, `entry preview`, `entry show`, `entry support list`, `inventory card show`, `inventory cost-of-sales show`, `inventory item list`, `inventory item show`, `inventory reconcile`, `inventory valuation show`, `ledger auxiliary show`, `ledger balance show`, `ledger check`, `ledger stale-draft list`, `ledger subcent list`, `opening-balance check`, `prepaid list`, `prepaid show`, `question list`, `sessions`, `usage` |
| `journal_entries:create` | 55 | `annual figure record`, `annual income-tax close`, `annual income-tax record`, `annual inventory close`, `asset category create`, `asset category seed`, `asset create`, `asset dispose`, `asset edit`, `asset import`, `asset retire`, `bank account create`, `bank account edit`, `bank account set`, `bank adjustment create`, `bank match apply`, `bank match create`, `bank match run`, `bank match unapply`, `bank reconciliation close`, `bank reconciliation open`, `bank reconciliation run`, `bank reconciling-item assign`, `bank reconciling-item correct`, `bank statement import`, `bank transaction reclassify`, `batch check`, `deferred-revenue cancel`, `deferred-revenue create`, `draft reject`, `e-accounting balance generate`, `e-accounting catalog generate`, `e-accounting subledger generate`, `e-accounting voucher generate`, `entry create`, `entry edit`, `entry import`, `entry support add`, `entry trace record`, `filing balance record`, `filing correct`, `filing post`, `filing record`, `inventory count record`, `inventory item create`, `inventory nrv record`, `inventory opening record`, `ledger subcent correct`, `memory correct`, `memory restore`, `memory retire`, `memory teach`, `prepaid cancel`, `prepaid create`, `question answer` |
| `journal_entries:create` y `journal_entries:post` | 15 | `asset restore`, `asset sale apply`, `bank check reconcile`, `bank fee post`, `bank interest post`, `bank reconciliation reopen`, `batch reverse`, `deferred-revenue run`, `depreciation post`, `draft approve`, `entry reverse`, `inventory receipt record`, `inventory sale assign`, `opening-balance import`, `prepaid run` |
| `journal_entries:post` | 4 | `bank reconciliation approve`, `bank reconciliation post`, `batch post`, `entry post` |
| `journal_entries:void` | 1 | `entry void` |
| `periods:close` | 11 | `close`, `closing attestation record`, `closing check`, `closing explain`, `closing fx revalue`, `closing pack generate`, `closing run`, `period lock`, `period open`, `year carry-forward run`, `year create` |
| `periods:reopen` | 1 | `period reopen` |
| `invoices:read` | 14 | `ar check`, `ar reconcile`, `credit-note list`, `credit-note show`, `customer list`, `customer show`, `customer tax list`, `customer tax show`, `invoice list`, `invoice series check`, `invoice series list`, `invoice show`, `receipt list`, `receipt show` |
| `invoices:create` | 17 | `credit-note apply`, `credit-note create`, `customer archive`, `customer create`, `customer edit`, `customer import`, `customer restore`, `customer tax set`, `invoice create`, `invoice edit`, `invoice line set`, `receipt allocation close`, `receipt apply`, `receipt cause record`, `receipt record`, `receipt trace record`, `receipt transfer record` |
| `invoices:create` y `invoices:send` | 1 | `cfdi post` |
| `invoices:send` | 3 | `credit-note issue`, `credit-note refund record`, `invoice issue` |
| `invoices:void` | 6 | `credit-note unapply`, `credit-note void`, `invoice delete`, `invoice void`, `receipt reverse`, `receipt unapply` |
| `bills:read` | 13 | `ap check`, `ap reconcile`, `bill inbox list`, `bill list`, `bill show`, `cfdi explain`, `cfdi list`, `cfdi show`, `cfdi status show`, `payment show`, `vendor 1099 list`, `vendor list`, `vendor show` |
| `bills:read` y `invoices:read` | 1 | `rep missing list` |
| `bills:create` | 18 | `bill create`, `bill edit`, `bill inbox answer`, `bill inbox edit`, `bill inbox restore`, `bill inbox run`, `bill line set`, `bill support add`, `payment apply`, `payment create`, `payment trace record`, `vendor 1099 generate`, `vendor 1099 mark-filed`, `vendor create`, `vendor edit`, `vendor import`, `vendor tax set`, `vendor terms set` |
| `bills:create` y `invoices:create` | 1 | `rep reconcile` |
| `bills:approve` | 1 | `bill approve` |
| `bills:void` | 4 | `bill void`, `payment reverse`, `payment unapply`, `vendor-credit unapply` |
| `payroll:read` | 15 | `employee benefit-terms list`, `employee list`, `employee opening-ytd list`, `employee show`, `garnishment list`, `isn calculate`, `isn rate list`, `isr annual-adjustment calculate`, `pay-period list`, `pay-schedule list`, `payslip list`, `payslip show`, `ptu allocate`, `tax-deposit list`, `w2 reconcile` |
| `payroll:create` | 9 | `employee create`, `garnishment record`, `pay-period create`, `pay-run calculate`, `pay-run create`, `pay-schedule create`, `ptu accrue`, `ptu close`, `ptu run` |
| `payroll:update` | 4 | `employee benefit-terms set`, `employee edit`, `employee opening-ytd add`, `garnishment archive` |
| `payroll:approve` | 9 | `filing prepare`, `imss sua export`, `pay-run approve`, `pay-run deposit generate`, `pay-run post`, `payroll accrue`, `ptu void`, `tax-deposit record`, `w2 prepare` |
| `reports:read` | 21 | `annual income-tax show`, `cashflow generate`, `cashflow reconcile`, `closing pack verify`, `closing preview`, `diot check`, `diot export`, `diot generate`, `e-accounting balance check`, `filing list`, `filing workpaper generate`, `obligation list`, `report aged-payable show`, `report aged-receivable show`, `report balance-sheet show`, `report general-ledger show`, `report income-statement show`, `report trial-balance show`, `report view show`, `statement equity show`, `tie-out check` |
| `settings:read` | 12 | `approvals list`, `jobs history`, `jobs list`, `outbox list`, `pending explain`, `pending show`, `sat cred audit`, `sat cred status`, `sat download list`, `sat download reconcile`, `sat download status`, `sat quota show` |
| `settings:manage` | 30 | `approvals grant`, `approvals revoke`, `bill rule create`, `bill rule list`, `cfdi status sync`, `e-accounting balance seal`, `e-accounting catalog seal`, `entity archive`, `entity create`, `entity edit`, `entity restore`, `entity risk-premium add`, `fx rate download`, `fx rate set`, `inpc import`, `isn rate set`, `jobs disable`, `jobs enable`, `onboard`, `outbox run`, `pending define`, `pending dismiss`, `pending reopen`, `sat cred revoke`, `sat download check`, `sat download create`, `sat package download`, `webhooks deliveries`, `webhooks disable`, `webhooks list` |
| `audit:read` | 2 | `audit list`, `audit show` |

## Anexo B. Los comandos que se quedan

Los 47, cada uno una vez, con quién lo dice: una decisión del dueño, el código, que ya lo declara, o la propuesta P-1.

| Por qué se queda | Quién lo dice | Comandos | Cuáles |
|---|---|---|---|
| Gasta la credencial del modelo, y falta decidir de quién es ese gasto | RS-5 | 4 | `ask`, `chat`, `ingest`, `jobs run-due` |
| Recibe la e.firma y su contraseña | RS-4 | 1 | `sat cred add` |
| Administra toda la instalación | RS-6 | 9 | `backup create`, `backup decrypt`, `backup export`, `backup list`, `backup restore`, `backup verify`, `init`, `tenant create`, `user create` |
| Es de esta máquina: el idioma, la sesión, la terminal, el navegador o la aprobación de su configuración | Declarado en el código | 6 | `completion`, `config approve`, `lang`, `login`, `logout`, `web start` |
| Crea o cambia la llave de la bóveda, que es un archivo de la máquina | Declarado en el código | 2 | `vault key create`, `vault key rotate` |
| Es una descarga larga que la máquina corre a su hora | Declarado en el código | 1 | `sat download sync` |
| Es el consentimiento, tecleado en la terminal, para usar la e.firma sin nadie delante | Declarado en el código | 2 | `sat unattended approve`, `sat unattended withdraw` |
| Administra toda la instalación | P-1 | 6 | `legal-parameter import`, `report view sync`, `subscription delivery sweep`, `tenant list`, `user archive`, `user list` |
| Trabaja con archivos o con el estado de la máquina donde corre | P-1 | 13 | `doctor`, `entity unset`, `entity use`, `jobs adopt`, `jobs create`, `jobs unadopt`, `prompt-size`, `providers approve`, `skills drafts`, `skills list`, `skills view`, `status`, `whoami` |
| Pide o enseña un secreto en la pantalla | P-1 | 2 | `vendor w9 record`, `webhooks create` |
| Es una conversación | P-1 | 1 | `review` |
| **Total** | | **47** | |

Cuatro de RS-5 y RS-6 (`ask`, `chat`, `init` y `backup decrypt`) lo declaran además en el código. Por eso el PRD cuenta 15 declarados en el código y 10 más por decisión.
