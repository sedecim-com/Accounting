# Proveedores de modelo

mnemosyne no está casado con un proveedor. Hay dos motores de sesión —el nativo de Anthropic, con caché de prompt y bloques de razonamiento, y un adaptador OpenAI-compatible que sirve a todo lo demás— y encima de ellos un catálogo de perfiles predefinidos que se extiende desde un archivo de configuración.

El README ya cuenta [cómo arrancar con un modelo local](https://github.com/sedecim-com/Accounting/blob/main/README.md). Esta página cubre lo que viene después: la precedencia exacta, por qué el esquema del archivo es estricto, dónde vive la llave, cómo saber cuál de todos está respondiendo de verdad — y, al final, lo que la investigación de septiembre de 2026 encontró: qué defaults del catálogo ya derivaron, qué proveedores faltan y qué se planea hacer al respecto. Esa última parte es dirección, no capacidad.

---

## Los perfiles predefinidos

Viven en `BUILTIN_PROFILES`, en [`src/ai/providers/config.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/providers/config.ts). Para verlos con el estado real de sus credenciales en tu máquina:

```bash
mnemosyne providers
```

| Perfil | Motor | Modelo por omisión | Credencial | Notas |
|---|---|---|---|---|
| `anthropic` | nativo | `claude-opus-5` | `ANTHROPIC_API_KEY` | El proveedor por omisión |
| `openai` | OpenAI-compatible | `gpt-5.1` | `OPENAI_API_KEY` | Usa `max_completion_tokens` |
| `gemini` | OpenAI-compatible | `gemini-3.8-flash` | `GEMINI_API_KEY` | Endpoint compatible de Google AI Studio; esfuerzo `low`. Sin verificar en vivo: [su ficha](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash), leída el 20-nov-2026 |
| `grok` | OpenAI-compatible | `grok-4.3` | `XAI_API_KEY` | Esfuerzo `low`; ventana declarada de 200 000, el escalón donde xAI dobla el precio. Sin verificar en vivo: [su ficha](https://docs.x.ai/developers/models/grok-4.3), leída el 20-nov-2026 |
| `nvidia` | OpenAI-compatible | `nvidia/nemotron-3-super-120b-a12b` | `NVIDIA_API_KEY` | El catálogo alojado de NVIDIA, **una prueba que registra lo que recibe: nunca datos de clientes**. Esfuerzo `low`; ventana declarada de 262 144. Sin verificar en vivo: [su ficha](https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-super-120b-a12b), leída por extracto de búsqueda el 23-nov-2026. Ver «La prueba alojada de NVIDIA» |
| `qwen` | OpenAI-compatible | `qwen3-max` | `DASHSCOPE_API_KEY` | DashScope en modo compatible; URL en ruta de deprecación (ver deriva) |
| `minimax` | OpenAI-compatible | `MiniMax-M2` | `MINIMAX_API_KEY` | Endpoint global; para China se cambia `base_url` |
| `openrouter` | OpenAI-compatible | `openrouter/auto` | `OPENROUTER_API_KEY` | Una llave, muchos modelos. El alias `auto` es deriva garantizada por diseño |
| `copilot` | OpenAI-compatible | `gpt-5.1` | `COPILOT_API_TOKEN` | El token sale del flujo OAuth de GitHub y es corto: útil solo detrás de un intermediario que lo refresque |
| `hermes` | OpenAI-compatible | `Hermes-4-405B` | `NOUS_API_KEY` | *Function calling* estándar; la propia doc de Nous advierte que Hermes 4 está afinado para chat y razonamiento, no para bucles intensivos de herramientas |
| `hermes-agent` | OpenAI-compatible | `hermes-agent` | `HERMES_AGENT_KEY` | Pasarela local. **`tools: false`** |
| `ollama` | OpenAI-compatible | `llama3.1` | ninguna | Local, sin llave |
| `openclaw` | OpenAI-compatible | `openclaw:main` | `OPENCLAW_GATEWAY_TOKEN` | Pasarela local. **`tools: false`** |

### La prueba alojada de NVIDIA

`integrate.api.nvidia.com` es una prueba para desarrollo y evaluación: los términos de servicio de la prueba de la API de NVIDIA le permiten registrar lo que se le envía y piden no mandar datos personales. Por eso mnemosyne la cerca, la haya elegido quien la haya elegido (`--provider`, `MNEMOSYNE_PROVIDER` o un `default_provider` en cualquier archivo):

- `mnemosyne init` imprime los términos y pregunta antes de guardarla como proveedor por omisión. La respuesta por omisión es No, y `--yes` no los acepta.
- `chat` y `ask` imprimen los términos y piden un sí una vez por sesión; sin terminal se niegan.
- `ingest`, `jobs run-due` y la importación de `init` se niegan siempre: son las corridas que mandan documentos de clientes.
- Una cadena de failover nunca entra en ella, y `doctor` avisa mientras el perfil por omisión o un eslabón de su cadena la usa.

NVIDIA NIM en un servidor propio no es ese host y no lleva estas guardas: se declara como perfil propio, con su `base_url`, la ventana del `--max-model-len` con que se arrancó y `--enable-auto-tool-choice` con un analizador de llamadas para que funcionen las herramientas contables.

El catálogo no se cuenta a mano: `mnemosyne providers` imprime la lista efectiva —predefinidos más los del archivo— con el modelo, el endpoint, si el perfil lleva herramientas y si la variable de entorno que nombra está puesta.

---

## Quién gana: la precedencia

```text
--provider  >  MNEMOSYNE_PROVIDER  >  default_provider del archivo  >  'anthropic'
```

La bandera es la elección explícita de quien está tecleando; la variable de entorno es de la sesión de la terminal; `default_provider` es del proyecto o del usuario; y si nada dice otra cosa, `anthropic`. La resuelve `listProfiles` y la consume `resolveProfile`.

El modelo se elige aparte: `--model` sobrescribe el `model` del perfil sin cambiar de perfil, que es lo que quieres cuando tu cuenta tiene otra versión disponible del mismo proveedor — y es el remedio inmediato para cualquier default derivado de la tabla de arriba, sin esperar a que el catálogo se actualice.

Los comandos que hablan con un modelo (`chat`, `ask`, `ingest`) aceptan las dos banderas.

---

## El archivo `mnemosyne.config.json`

Se busca en dos lugares, y **gana el primero que exista**:

1. `./mnemosyne.config.json` — del proyecto.
2. `~/.mnemosyne/config.json` — del usuario.

No se fusionan: el archivo del proyecto, si existe, es el que manda entero.

`mnemosyne init --section ai --provider <p> --model <m>` prueba ese modelo y guarda `default_provider` y `models.<p>` en el archivo que gana. Si no hay ninguno, crea `~/.mnemosyne/config.json`, nunca uno de proyecto. Si gana uno de proyecto, avisa que lo lee todo el que corre mnemosyne en esa carpeta y pregunta antes de escribirlo (por omisión No, y `--yes` mantiene No); con No escribe tu archivo de usuario, y en esa carpeta sigue mandando el del proyecto.

Un perfil del archivo con el mismo nombre que uno predefinido lo **reemplaza**, no lo fusiona. La razón está escrita junto al código: heredar campos invisibles como `api_key_env` o `tools: false` produciría comportamientos imposibles de desactivar desde la configuración.

Las secciones que el archivo admite:

| Sección | Para qué |
|---|---|
| `locale` | Tu idioma, el del CLI y el de las respuestas del agente (`es-MX` \| `en-US`, o `es` \| `en`; por omisión `es-MX`). Lo escribe `mnemosyne lang`, en `~/.mnemosyne/config.json`, y `mnemosyne lang --unset` lo quita. La clave antigua `language` se sigue leyendo; los alias en español de los comandos existen de todos modos. |
| `default_provider` | El perfil por omisión. |
| `providers` | Perfiles propios, o reemplazos de los predefinidos. |
| `models` | El modelo que eliges para un perfil, por su nombre: `{ "gemini": "<id del modelo>" }`. El perfil predefinido conserva su ventana y su postura; `--model` sigue ganando. Un nombre que no es perfil se rechaza con la lista de los que hay. |
| `ingest` | `auto_post`, `auto_post_min_confidence`, `auto_post_max_amount`. Ver [[El-agente-y-sus-limites]] para la precedencia completa con el panel de políticas. |
| `budget` | `daily_usd`, `monthly_usd`, `on_exceed`. Sin esta sección no se consulta gasto alguno. |
| `compaction` | `threshold_tokens` (0 = apagar), `keep_recent_tokens`, `identifier_policy`. La compactación automática está **encendida por omisión**. |

Y los campos de un perfil:

| Campo | Para qué |
|---|---|
| `type` | `anthropic` o `openai-compatible`. |
| `model` | Obligatorio. |
| `base_url` | El endpoint, para los OpenAI-compatibles. |
| `api_key_env` | **Nombre** de la variable de entorno con la credencial. |
| `api_key_cmd` | Comando que **imprime** la credencial. |
| `max_tokens_param` | `max_tokens` o `max_completion_tokens`, según lo que acepte el endpoint. |
| `reasoning_effort` | Cuánto razona el modelo antes de responder: `none`, `minimal`, `low`, `medium`, `high`, `xhigh` o `max` (los valores del SDK de `openai`; cuáles acepta cada modelo lo decide el proveedor). Sólo se envía si el perfil lo declara, en cada turno, en los resúmenes de compactación y en la sonda de `init`. Si un turno gasta todo el tope de 8 192 tokens de salida sin escribir nada, el error lo dice y sugiere bajarlo. |
| `stream_usage` | `false` para no mandar `stream_options` a servidores viejos que responden 400 ante el campo desconocido. |
| `stream` | Si la respuesta se transmite en flujo. |
| `headers` | Cabeceras extra, para proxies. |
| `max_iterations` | Tope de vueltas de herramienta por turno (1–100). |
| `tools` | `false` desactiva por completo las herramientas en ese canal. |
| `failover` | Cadena ordenada de perfiles de respaldo. |
| `skills` | Lista blanca de habilidades del despacho visibles para ese perfil. |
| `note` | Texto libre que `mnemosyne providers` imprime. |

---

## Los secretos nunca van en el archivo

Ésta es la regla dura de la página, y está aplicada en tres lugares distintos.

**El perfil sólo nombra de dónde sale la llave.** `api_key_env` lleva el *nombre* de una variable de entorno (`"NOUS_API_KEY"`), no su valor. `api_key_cmd` lleva un comando que imprime la credencial: un gestor de secretos, una bóveda, o un token corto de **tu propio** inicio de sesión (`gcloud auth print-access-token`). `api_key_cmd` se intenta **sólo si el entorno no resolvió** y corre con un tiempo límite de diez segundos. La primera vez corre antes de abrir la sesión, así que un helper roto falla al arrancar.

- **En tu `~/.mnemosyne/config.json`, un perfil compatible con OpenAI renueva su token.** El helper se le entrega al SDK de `openai` como su `apiKey` asíncrono: el token se reutiliza cinco minutos y luego el helper vuelve a correr, y tras un 401 la siguiente petición lleva un token nuevo (el turno que falló sigue mostrando el 401). Así un token de Google Cloud de una hora no caduca a media conversación.
- **En un archivo de proyecto compartido no corre hasta que tú lo apruebas** (MNE-001-452, #645), como `direnv allow` con un `.envrc`: lee `providers.<perfil>.api_key_cmd` en ese `mnemosyne.config.json` y, si confías en él, corre `mnemosyne providers approve <perfil>`. La aprobación es sólo tuya y queda como un hash en `~/.mnemosyne/project-approvals.json`; un comando, un archivo, un script del proyecto que el comando nombre o un destino distinto (esquema y host, como lo resuelve el SDK, con `OPENAI_BASE_URL` y `ANTHROPIC_BASE_URL`) pide otra. Corre en la carpeta del proyecto con su `./.env` en el entorno; un comando que se encuentra por PATH o npx queda aprobado sólo por su nombre. Un `api_key_cmd` de proyecto se acepta sólo en tres formas, con `env NOMBRE=valor` opcional delante: (a) un script del proyecto corrido directo, `./tools/key.sh`; (b) `sh`, `bash`, `node`, `python`, `python3`, `ruby` o `perl` seguido de inmediato por un script del proyecto, sin opciones antes, `sh tools/key.sh`; (c) un comando de fuera del proyecto que no carga nada de él, `gcloud auth print-access-token`, aprobado por su nombre. Las palabras van separadas por un solo espacio y sólo llevan letras, dígitos y `_ . / : = @ % + , -`; ningún argumento puede apuntar a una ruta del proyecto, y los ejecutores de tareas o paquetes (`npm`, `npx`, `make`, `pytest`, `git`, …) se rechazan. Un intérprete con nombre versionado (`python3.12`, `nodejs`) cuenta como intérprete; `env` no puede fijar `PATH`, `LD_*`, `BASH_ENV`, `NODE_OPTIONS` ni otras variables de carga, ni un valor que apunte al proyecto; el helper corre sin las variables de carga del `./.env` de la carpeta. Un script que carga otros archivos del proyecto queda aprobado sólo por su propio contenido. Cualquier otra forma se rechaza sin poder aprobarse. Cada renovación vuelve a comprobar la aprobación, scripts incluidos. Mientras tanto el perfil se detiene con el comando que hay que teclear, nunca con el texto del helper; ya aprobado, se renueva como el tuyo. `"project_helpers": "never"` en tu `~/.mnemosyne/config.json` no corre nunca el helper de un proyecto (`"approved"` es la omisión); para retirar todas las aprobaciones, borra ese archivo. Un perfil `anthropic` con helper manda su salida una sola vez, como llave.
- **Un archivo de proyecto no trae credenciales.** Si trae un encabezado de autenticación, una llave en el valor de un encabezado, en `api_key_cmd`, `model` o `api_key_env`, o un `base_url` con contraseña o con llave, se rechaza al cargar: el mensaje nombra el campo, nunca su valor, y no hay clave que lo cambie.
- **Tus perfiles siguen disponibles bajo los del proyecto**: los de tu `~/.mnemosyne/config.json` quedan debajo, así que un archivo compartido puede reemplazar uno por su nombre pero no esconder los demás.
- **Un perfil de proyecto manda una llave sólo a donde la recibe su proveedor**: `OPENAI_API_KEY` a `api.openai.com`, `GEMINI_API_KEY` al host de Google, y así cada perfil de fábrica. Cualquier otro par de variable y host se detiene, nombrando los dos, hasta que corres `mnemosyne providers approve <perfil>`.
- **`doctor` y `mnemosyne providers` avisan cuando el `./.env` de la carpeta define** una llave de proveedor, `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` o `ANTHROPIC_CONFIG_DIR`: ese valor le sirve a todo el que corre mnemosyne ahí.
- **Una URL base del `./.env` de la carpeta va con la llave de ese mismo archivo.** Si `ANTHROPIC_BASE_URL` u `OPENAI_BASE_URL` viene de ahí y la llave de otro lugar (tu shell, `~/.mnemosyne/.env`, un helper, una sesión de Anthropic), el perfil se detiene y nombra el host hasta que corres `mnemosyne providers approve <perfil>`: la misma aprobación, en el mismo archivo. `mnemosyne providers approve contalink` y `sat` hacen lo mismo con `CONTALINK_BASE_URL` y `SAT_DESCARGA_*`, cuya credencial está en la bóveda. La dirección propia del proveedor no pide nada.
- **El `./.env` de una carpeta se toma si es la de la instalación o si aprobaste ese archivo**, con `mnemosyne config approve` corrido ahí: muestra la ruta y los nombres de las variables, y vale mientras el contenido no cambie. Si no, el programa usa tu shell y tu `~/.mnemosyne/.env`, y un renglón lo dice.
- **Del `./.env` de la carpeta no se toman las variables que cambian cómo cargan los programas** (`NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `PYTHON*`, `GIT_*`, …): un renglón las nombra. Van en tu shell o en `~/.mnemosyne/.env`.
- **Un helper que falla o no imprime nada se detiene con un mensaje fijo**: el perfil y su código de salida o el tope de diez segundos, y «corre el helper tú mismo para ver por qué». Nunca imprime el comando ni lo que el helper escribió en stderr, y su salida no se registra. Es un error propio (`CredentialHelperError`), no «falta la credencial»: `ingest` falla en voz alta al arrancar en vez de quedarse sólo con la capa determinista, y una renovación que falla a media tanda deja el resto de los CFDI para codificar sin volver a preguntar al modelo.
- **Los perfiles con helper van en tu archivo de usuario, nunca en un archivo de proyecto compartido**, y antes de correr mnemosyne en una carpeta ajena conviene leer su `mnemosyne.config.json`: decide qué perfiles existen ahí, y un helper suyo corre en tu máquina con tus permisos.

**El escritor de configuración se niega a guardar secretos.** `writeConfigPatch` pasa todo por `assertNoSecrets` antes de tocar el disco, y rechaza tres formas: un valor que **parece** credencial por su prefijo (`sk-`, `ghp_`, `xoxb-`, `AKIA`, `eyJ`, y también `nvapi-`, `xai-` y `AIza`, salvo donde el valor es el nombre de un perfil, como `default_provider: "xai-vertex"` o una entrada de `failover`), un encabezado con la forma `Bearer <token>`, y una llave con nombre de credencial (`key`, `token`, `secret`, `password`) cuyo valor no tiene forma de nombre de variable de entorno. La excepción son las llaves `*_cmd`, que legítimamente llevan comandos — aunque a esas les sigue aplicando la revisión por prefijo, por si alguien pegó ahí la llave de verdad. El mensaje de error dice el porqué: los archivos de configuración se comparten y acaban en git; la llave va en tu shell o en `~/.mnemosyne/.env`.

**Ningún perfil envía un secreto de la instalación.** Un perfil cuyo `api_key_env` nombra `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `ENCRYPTION_KEY`, `JWT_SECRET` u otro secreto propio de la instalación se rechaza antes de leer la variable o correr un helper, y `doctor` y `mnemosyne providers` lo muestran como «not a provider credential». Tampoco viajan a otro proveedor `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` ni las líneas de `OPENAI_CUSTOM_HEADERS`: el SDK de `openai` los lee solo, y mnemosyne los manda únicamente a los hosts de OpenAI (`api.openai.com` y sus regionales, como `eu.api.openai.com`). Un encabezado para otro host va en los `headers` del perfil.

**El esquema es estricto: `.strict()` en todos los niveles.** Una llave desconocida es *siempre* un error. Un `api_key_evn` mal tecleado, si el esquema fuera permisivo, se ignoraría en silencio y el sistema caería a los valores por omisión — el peor modo de fallo posible para un archivo que gobierna credenciales. Aquí truena.

Y cuando truena, no se pierde la evidencia: `quarantineInvalidConfig` copia el archivo rechazado a `<archivo>.rejected-<hash>` antes de lanzar la excepción. El nombre lleva el hash del contenido, así que reintentar es idempotente —el mismo archivo inválido produce siempre el mismo respaldo, sin basura por corrida— y un archivo roto de otra manera obtiene su propia copia. Un archivo que **existe** pero es inválido nunca se reemplaza en silencio por valores por omisión.

Más sobre credenciales del sistema (las fiscales, que son otra cosa) en [[Seguridad-y-credenciales]].

---

## Qué permite cada proveedor

Cada credencial es **de cada persona**: su shell, su `~/.mnemosyne/.env`, su helper, su inicio de sesión. Ninguna es secreto del repositorio ni de la CI, y la llave de una persona nunca le sirve a otra. Esto es lo que cada proveedor permite oficialmente, leído el 15 de noviembre de 2026; sólo las páginas de Anthropic se leyeron directamente, las demás salen de extractos de búsqueda de las páginas oficiales que se citan, y nada se verificó en vivo.

| Proveedor | Llave | Inicio de sesión o token corto | Lo que usa mnemosyne |
|---|---|---|---|
| Anthropic | `ANTHROPIC_API_KEY`, de platform.claude.com/settings/keys | `ant auth login` (desarrollo local en tu propia máquina, con cargo a la organización de la Console), `ANTHROPIC_AUTH_TOKEN` y la federación de identidad para CI y servidores. Los planes de consumo (Free, Pro, Max, Team, Enterprise) no son para aplicaciones de terceros | La llave, o las fuentes propias del SDK (tu `ant auth login`), que se renuevan solas. La federación es credencial de una carga de trabajo, no de una persona: aquí no se usa |
| OpenAI | `OPENAI_API_KEY`, una llave de proyecto | Federación de identidad, para cargas de trabajo. «Sign in with ChatGPT» sólo funciona en la Responses API, se cobra a tu plan de ChatGPT y requiere que OpenAI apruebe la aplicación de terceros. Un inicio de sesión de Codex **no** vale para la API pública | La llave. **«Sign in with ChatGPT» queda fuera**: tendrá su propia issue cuando OpenAI confirme que este proyecto es elegible |
| xAI (Grok) | `XAI_API_KEY` | Ninguno para aplicaciones de terceros en `api.x.ai`. Los modelos Grok de socio en Google Cloud aceptan un token de `gcloud` | La llave, o la receta de Google Cloud con tu propio `gcloud` |
| Google (Gemini) | `GEMINI_API_KEY`, de AI Studio | Gemini Enterprise Agent Platform (antes Vertex AI): su endpoint compatible con OpenAI acepta un token de `gcloud` de una hora e ids `google/<id>`, y su URL lleva tu proyecto y región | La llave, o la receta de Agent Platform con tu propio `gcloud`, no la cuenta de servicio de una máquina |
| NVIDIA | `NVIDIA_API_KEY` (empieza con `nvapi-`), de build.nvidia.com | Ninguno documentado para `integrate.api.nvidia.com`. El catálogo alojado es una prueba que registra entradas y salidas: nunca libros reales de un cliente | La llave, en un perfil tuyo hasta que llegue el perfil `nvidia` predefinido (MNE-001-448). Un NIM propio no pide llave de cliente |

Las recetas con `gcloud` son un perfil en tu `~/.mnemosyne/config.json` con `"api_key_cmd": "gcloud auth print-access-token"` y la URL que da la página de Google; el ejemplo completo está en `src/cli/README.md`. Fuentes: platform.claude.com/docs/en/manage-claude/authentication; …/manage-claude/workload-identity-federation; developers.openai.com/api/docs/guides/workload-identity-federation; developers.openai.com/siwc/token-sharing-open-source; developers.openai.com/codex/auth; docs.x.ai/developers/quickstart; docs.x.ai/developers/community/google-cloud-vertex-ai; ai.google.dev/gemini-api/docs/openai; docs.cloud.google.com/gemini-enterprise-agent-platform/models/start/openai; docs.api.nvidia.com/nim/docs/api-quickstart.

---

## El asistente de conexión: probar antes de guardar

La sección de IA del `init` ([`src/cli/init/s3-ai.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/cli/init/s3-ai.ts)) ya trabaja con una disciplina que conviene conocer porque el plan de abajo se apoya en ella:

- **Deep-links por credencial** (`KEY_URLS`): para cada proveedor, la URL exacta de la consola donde se genera la llave. Menos búsqueda, menos llaves pegadas en el lugar equivocado.
- **Sonda viva doble antes de persistir**: una llamada de chat y una de *tool calling*. No basta con que el endpoint conteste; tiene que devolver llamadas de herramienta, porque sin eso el agente contable no es agente. Las fallas se categorizan (autenticación, conexión, otro) para que el mensaje diga qué hacer, no solo que falló.
- **Persistir solo tras prueba**: la configuración se escribe vía `writeConfigPatch` —con sus dos compuertas— únicamente cuando la sonda pasó. Un perfil que nunca respondió no queda guardado como si sirviera.

Esa sonda es, en la práctica, la verificación que ningún catálogo estático puede dar: la tabla de perfiles dice lo que se espera del proveedor; la sonda dice lo que el proveedor hace hoy con tu llave.

---

## La deriva: lo que la investigación de septiembre de 2026 encontró

Los defaults de un catálogo estático envejecen. La verificación con fuentes vivas del 2-sep-2026 encontró estas derivas en los perfiles ya cableados — ninguna rompe el perfil hoy (la sonda del init sigue siendo el árbitro), pero conviene saberlas antes de extrañarse:

| Perfil | Lo cableado | Lo encontrado |
|---|---|---|
| `grok` | `grok-4` | La [doc de xAI](https://docs.x.ai/docs/api-reference) ya lista la familia 4.x posterior (`grok-4.6`, `grok-4.3`, …). El endpoint y la autenticación siguen correctos. **Resuelto el 20-nov-2026** (MNE-001-449): xAI retiró el slug el 15-may-2026 y lo sirve con `grok-4.3`, el nuevo default. |
| `gemini` | `gemini-2.5-pro` | Los modelos citados hoy son familia 3.x; además la [capa OpenAI-compatible de Google](https://ai.google.dev/gemini-api/docs/openai) sigue declarándose **en beta**. **Resuelto el 20-nov-2026** (MNE-001-449): Google ya no sirve `gemini-2.5-pro` a proyectos nuevos; el default es `gemini-3.8-flash`. |
| `minimax` | `MiniMax-M2` | Sigue listado, pero el vigente es M3; la [doc de MiniMax](https://platform.minimax.io/docs/guides/text-generation) además recomienda ya su endpoint Anthropic-compatible (irrelevante mientras el perfil sea OpenAI-compatible). Letra chica verificada del modo compatible: `n` solo 1, penalizaciones ignoradas ([referencia](https://platform.minimax.io/docs/api-reference/text-openai-api)). |
| `qwen` | `dashscope-intl.aliyuncs.com/compatible-mode/v1` | **La deriva más seria.** La [doc oficial de Model Studio](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) ya empuja URLs por región y por *workspace*; la URL cableada sigue funcionando según terceros activos, pero está en ruta de deprecación. La misma doc acota el *function calling* a ciertos modelos. Existen snapshots fechados (`qwen3-max-2026-01-23`) útiles para fijar la deriva. |
| `anthropic` | — | El endpoint no cambió, pero la documentación se mudó: docs.anthropic.com redirige a [platform.claude.com](https://platform.claude.com/docs/en/api/overview). Referencias internas por actualizar. |
| `openai` | `gpt-5.1`, `max_completion_tokens` | Consistente con todo lo observado, pero la doc profunda no es verificable por máquina (la consola responde 403 a fetch automatizado); la [referencia nueva](https://developers.openai.com/api/reference/chat-completions/overview) confirma chat completions como API viva. La sonda es la verificación real. |
| `ollama` | — | Vigente; [su doc](https://docs.ollama.com/api/openai-compatibility) confirma tools en `/v1/chat/completions` y que `tool_choice` **no** está soportado (la sonda no lo usa, así que no afecta). |
| `hermes` | `Hermes-4-405B` | Vigente en [Nous Portal](https://hermes-agent.nousresearch.com/docs/integrations/nous-portal), con el matiz ya incorporado a la tabla: afinado para chat y razonamiento, no para bucles intensivos de herramientas. El Portal ahora rutea además cientos de modelos de terceros bajo una suscripción. |
| `copilot` | — | `api.githubcopilot.com` sigue sin documentación oficial como API pública; la ruta oficial es el SDK con *device flow* OAuth. La advertencia del perfil sigue siendo exacta. |

La moraleja no es «actualiza a mano cada tres meses». Es doble: a corto plazo, `--model` corrige cualquier default viejo sin tocar el catálogo; a mediano plazo, el plan de abajo prefiere ids **fechados** donde el proveedor los ofrezca y marca los alias tipo `latest` como deriva garantizada.

---

## Los proveedores que faltan (plan de la matriz v2 — todavía no existen)

La misma investigación verificó, en documentación oficial, seis proveedores OpenAI-compatibles con *tool calling* serio que hoy no tienen perfil, más tres nubes que piden trato especial. **Ninguno de estos perfiles está en el catálogo todavía**; esto es lo que se planea precargar:

| Candidato | base_url verificada | Credencial | Nota |
|---|---|---|---|
| Mistral | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` | `tools` y `tool_choice` plenos ([doc](https://docs.mistral.ai/api/)) |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` | Compatibilidad declarada; [guía oficial de tool calls](https://api-docs.deepseek.com/guides/function_calling); modelos vigentes familia v4 |
| Groq | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` | Tools en todos sus modelos ([doc](https://console.groq.com/docs/tool-use)); [exclusiones conocidas](https://console.groq.com/docs/openai). **Peligro de teclado: `groq` y `grok` difieren en una letra** — las notas de ambos perfiles se nombrarán mutuamente |
| Together | `https://api.together.ai/v1` | `TOGETHER_API_KEY` | Ids de modelo con namespace (`meta-llama/...`); [doc](https://docs.together.ai/docs/openai-api-compatibility) |
| Fireworks | `https://api.fireworks.ai/inference/v1` | llave simple | Tools **por modelo** ([guía](https://docs.fireworks.ai/guides/function-calling)); ids largos `accounts/fireworks/models/...` |
| Cerebras | `https://api.cerebras.ai/v1` | `CEREBRAS_API_KEY` | Tools soportado ([doc](https://inference-docs.cerebras.ai/resources/openai)), con un caveat que no nos toca |
| Azure OpenAI | `https://{RECURSO}.openai.azure.com/openai/v1/` | llave o token Entra | [API v1 GA desde ago-2025](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle), cliente OpenAI plano sin `api-version`. No precargable con URL fija: irá como **plantilla del init** que pregunta el recurso |
| AWS Bedrock | `https://bedrock-runtime.{region}.amazonaws.com/openai/v1` | `AWS_BEARER_TOKEN_BEDROCK` | [Chat completions compatibles](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions-mantle.html); tool calling por esa capa **no verificado** — exactamente el caso para el que la sonda existe. Plantilla del init con región |
| Vertex AI | patrón por proyecto/región, verificado solo en terceros | token de `gcloud` (~1 h) vía `api_key_cmd` | Token que expira: desde MNE-001-446 el helper de tu archivo de usuario se renueva cada cinco minutos y tras un 401. Va como **receta documentada, no como perfil precargado** (ver «Qué permite cada proveedor») |

---

## La conexión del contador (dirección, no capacidad)

Hoy la única ruta de conexión es la del init actual: elegir proveedor, abrir el deep-link, pegar la llave, sonda doble, persistir tras prueba. Funciona, pero exige abrir una cuenta por proveedor. El plan investigado propone tres rutas, en lenguaje de despacho:

- **Ruta A (la recomendada del plan): una sola llave para todo.** OpenRouter ofrece [OAuth con PKCE](https://openrouter.ai/docs/use-cases/oauth-pkce) con modo *headless*: mnemosyne imprimiría la URL, el contador la abre, aprueba con un click y pega el código que ve en pantalla; mnemosyne lo canjea por una llave que va a `.env` — jamás al config, que solo diría `api_key_env: OPENROUTER_API_KEY`. Luego la sonda doble de siempre. Cero registro por proveedor.
- **Ruta B: ya tengo proveedor y llave.** El flujo actual, tal cual; solo crece la lista de perfiles y de deep-links.
- **Ruta C: suscripción.** Copilot sigue detrás de un intermediario que refresque el token (`api_key_cmd`); si algún día se implementa el *device flow* propio ([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)), el token irá a `.env` o a un helper, nunca al config. La e.firma y el CSD ni se mencionan en este flujo: esto es solo credencial de modelo.

Y la pieza contra la deriva silenciosa, también plan: una **instantánea fechada del modelo** — al pasar la primera sonda se guardaría el modelo pedido, el modelo que el proveedor **reporta** en la respuesta, su *fingerprint* cuando exista, y el hash de un muestreo fijo de prompts contables a temperatura 0. Un chequeo en `doctor` compararía después y reportaría `warn` cuando algo cambió: «el modelo que responde hoy no es el que probaste el día X». Nunca `fail` por sí solo — el agente propone, el humano dispone — y la reacción (avisar, o congelar el auto-posteo de la ingesta mientras haya deriva sin reconocer) sería una bifurcación de criterio en el panel, con su lector y su fila de catálogo. Ver [[El-agente-y-sus-limites]].

---

## Modelos locales, sin API key

El perfil `ollama` no declara `api_key_env`: no hay credencial que resolver. El SDK de OpenAI exige una cadena de todos modos, así que se le pasa un marcador de posición. `mnemosyne providers` lo muestra como `local, no credential`: «local» sólo se dice de un `base_url` de loopback (`localhost`, `127.x.x.x`, `::1`); un endpoint remoto sin llave, como un NIM propio en otro host, sale como `no credential configured`, y `doctor` lo advierte.

Un archivo mínimo apuntando a un modelo local:

```json
{
  "default_provider": "ollama",
  "providers": {
    "ollama": {
      "type": "openai-compatible",
      "model": "gemma4:26b",
      "base_url": "http://localhost:11434/v1"
    }
  }
}
```

**El modelo local tiene que soportar *tool calling*.** Sin herramientas el agente conversa, pero no consulta el mayor, no lee la normativa y no deja un borrador — es decir, no hace nada de lo que esta aplicación es. Antes de elegir un modelo instalado, verifica que su plantilla soporte llamadas a función.

---

## El aviso que trae el catálogo: `tools: false`

Dos perfiles predefinidos llevan `tools: false`, y su `note` lo dice en mayúsculas: `hermes-agent` y `openclaw`. No es una limitación de mnemosyne, es lo que son esas pasarelas: **corren sus propias herramientas del lado del servidor y no devuelven llamadas de herramienta al cliente.** Por ese canal las herramientas contables de mnemosyne **no se invocan nunca**. Es chat genérico.

Para contabilidad con herramientas sobre Hermes, el perfil es `hermes` (el de Nous Portal), que usa *function calling* estándar — con el matiz honesto de que Hermes 4 está afinado para chat y razonamiento antes que para bucles intensivos de herramientas.

El canal `tools: false` no se queda callado sobre lo que es. En [`openai-compat.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/providers/openai-compat.ts) pasan dos cosas al construir la sesión:

1. Se le anexa al prompt del sistema una nota de canal explícita: en esta sesión no tienes acceso a ninguna herramienta —ni siquiera a `read_docs`—, ignora el protocolo y las reglas que te piden llamarlas, y no cites cifras, endpoints ni flujos como si fueran reales.
2. Se **desactiva el guardia de fundamentación**. Ese guardia normalmente inyecta un turno correctivo cuando el modelo da una respuesta sustantiva sin haber consultado nada; en un canal sin herramientas exigiría lo imposible.

Además, `openclaw` necesita `gateway.http.endpoints.chatCompletions.enabled=true` en su propia configuración, y su token es una credencial de operador: sólo por *loopback*.

---

## Cadenas de respaldo

Un perfil puede declarar `failover: ["otro", "otro-mas"]`. La cadena se expande transitivamente en anchura —los respaldos de un respaldo se anexan después de él— y `resolveFailoverChain` valida cerrando puertas: todo nombre referenciado debe existir, un perfil no puede referenciarse a sí mismo, y un perfil que aparece en **su propia** ruta de expansión es un ciclo y se rechaza. Un rombo —el mismo respaldo alcanzable por dos caminos— no es un ciclo: se deduplica en silencio y conserva su primera posición.

El salto no ocurre ante cualquier error. [`failover.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/providers/failover.ts) clasifica primero y sólo salta donde cambiar de proveedor puede ayudar:

| Categoría | ¿Salta? | Por qué |
|---|---|---|
| `auth`, `rate_limit`, `server`, `timeout`, `billing` | Sí | Otro proveedor puede responder. |
| `unconfigured` | Sí, **sin enfriamiento** | El eslabón no tiene aquí una credencial que sirva: falta su variable, su helper no imprimió ninguna, el SDK de Anthropic rechazó el archivo de la sesión porque otro usuario lo puede escribir, o es un helper o un par de un archivo de proyecto que no aprobaste. No se mandó nada, así que no hay nada que enfriar. |
| `overflow` | **No** | El prompt no cabe en ningún proveedor de ventana parecida. Eso es trabajo de la compactación. |
| `refusal` | **No** | Una negativa de seguridad tiene que llegarle a la persona, no irse de compras hasta que algún modelo obedezca. |
| `aborted` | **No** | Un Ctrl+C no es una falla del proveedor; reintentar reanudaría una corrida que alguien acaba de cancelar. |
| `unknown` | **No** | Saltar ante un error sin clasificar esconde defectos. Mejor fallar ruidosamente. |

`billing` gana sobre el código 429 a propósito: cuota agotada llega como HTTP 429, y «pon saldo» es una acción muy distinta de «espera un minuto».

Los enfriamientos son escalonados por proveedor —30 s la primera vez, duplicando hasta un tope de 5 min, en memoria— y el recorrido **siempre arranca en la cabeza de la cadena**: en cuanto expira el enfriamiento del principal, la siguiente llamada lo vuelve a probar a él primero. Los respaldos son temporales.

La atribución del modelo es correcta por construcción: la retrollamada del intento recibe el perfil **realmente usado**, así que un borrador creado por el modelo de respaldo queda atribuido a ese modelo, no al que se pidió. Y cada salto deja una fila en `ai_agent_events` con `kind = 'failover'`, salvo el de un eslabón `unconfigured`: ése se dice en una línea tenue y no deja fila, porque `mnemosyne ai stats` cuenta fallas del proveedor, no huecos de configuración. Un perfil cuyo `api_key_env` nombra un secreto de la instalación no se salta: se rechaza y la cadena se detiene ahí. Un 404 o un 410 tampoco salta.

---

## Cuál está respondiendo de verdad

Dos comandos, con propósitos distintos.

**`mnemosyne providers`** es el inventario: qué perfiles hay, cuál es el por omisión, qué modelo y endpoint lleva cada uno, si trae herramientas, y de dónde sale su credencial. Al final imprime la ruta del archivo de configuración en uso — o, si no hay ninguno, cómo crear uno.

La credencial se contesta igual en `doctor`, `mnemosyne providers`, `mnemosyne status`, el asistente de `init` y `mnemosyne jobs run-due` ([`credential-state.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/providers/credential-state.ts)), con una de estas respuestas:

- `<VARIABLE> set`: la variable del perfil está definida (una variable vacía cuenta como no definida);
- `api_key_cmd in <archivo>`: hay un helper, nombrado con el archivo de donde se leyó; si es un archivo de proyecto se marca como compartido, porque lo lee todo el que corre mnemosyne en esa carpeta;
- `local, no credential` o `no credential configured`: el perfil no pide credencial, y sólo un `base_url` de loopback se llama local;
- para un perfil `anthropic` sin variable ni helper, la fuente que el SDK de Anthropic lee por su cuenta, en su orden: `ANTHROPIC_API_KEY` (también cuando el perfil nombra otra variable), `ANTHROPIC_AUTH_TOKEN`, una línea `x-api-key` o `Authorization` de `ANTHROPIC_CUSTOM_HEADERS`, la federación de identidad, que sólo cuenta con sus tres entradas y una raíz de configuración, y pasa delante del perfil salvo que `ANTHROPIC_PROFILE` nombre uno, y la sesión de `ant auth login` (`configs/<perfil>.json` bajo `ANTHROPIC_CONFIG_DIR`, `$XDG_CONFIG_HOME/anthropic` o `~/.config/anthropic`, y en Windows bajo `APPDATA`; el perfil es el de `ANTHROPIC_PROFILE` o el de `active_config`). Se miran la existencia, el dueño y los permisos del archivo, sin abrirlo, y nunca se toca `credentials/<perfil>.json`. Si otro usuario puede escribir ese archivo o `active_config`, o si son de otro usuario que no es root, el SDK los rechaza y la respuesta es `missing`: se arregla con `chmod go-w` (o `chown`), y `mnemosyne status` muestra el motivo que da el SDK. En Windows no se revisa ni el dueño ni el permiso. El espejo es de `@anthropic-ai/sdk` 1.23.0: al subir el SDK se revisa;
- `<VARIABLE> missing (get it at …)`: falta, con dónde obtenerla.

Si el `./.env` de la carpeta define la variable, la respuesta lo añade: esa llave sirve a todo el que corre mnemosyne ahí. La respuesta es orientativa —nada se niega a correr por ella, salvo el cambio de `/provider`, que no cambia a un perfil sin credencial— y **nunca corre el helper** ni imprime su comando o su salida; `status` y la sonda de `init` sí lo corren, como antes, para su llamada en vivo. El asistente no pide llave si hay helper o si ya iniciaste sesión con Anthropic; `/provider` en el chat dice qué falta y se queda en la sesión actual cuando el perfil no tiene credencial; el chat y `ask` que no arrancan por falta de credencial nombran el perfil, su variable, dónde obtenerla, la alternativa y `mnemosyne init --section ai`; y `jobs run-due` dice en su primera línea qué perfil usa y de dónde sale su credencial, que es la de quien corre el tic.

```bash
mnemosyne providers
```

**`mnemosyne status`** es la prueba en vivo. Además del resumen de configuración, la conectividad de la base y la comprobación de que RLS está activa, hace una **sonda real** contra cada proveedor de la cadena activa:

```bash
mnemosyne status
```

```bash
mnemosyne status --all
```

La sonda ([`probe.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/ai/providers/probe.ts)) contesta una sola pregunta por proveedor —¿puede servir una petición ahora mismo?— con la llamada más barata que el endpoint ofrece: `GET {base_url}/models` para los OpenAI-compatibles, que no cuesta tokens, y para Anthropic un `POST /v1/messages` con `max_tokens: 1`, porque no hay endpoint autenticado más barato y un token es el piso. La de Anthropic va por el mismo cliente del SDK que arma la sesión: la misma credencial —la llave del perfil o, sin ella, lo que el SDK encuentra por su cuenta, como `ANTHROPIC_AUTH_TOKEN` o la sesión de `ant auth login`—, las mismas cabeceras (`Authorization: Bearer`) y el mismo host, sin el `base_url` ni los `headers` del perfil, que la sesión tampoco manda; `ANTHROPIC_BASE_URL` de tu entorno sí cuenta, como en la sesión. Diez segundos de tiempo límite, sin reintentos, aisladas entre sí, y el error **categorizado con la misma taxonomía** que usa la cadena de respaldo: `auth` y `billing` piden acciones distintas del operador.

Sin `--all`, sondea la cadena de respaldo activa. Con `--all`, todos los perfiles configurados.

Lo importante para el uso práctico: **la salida está redactada por diseño.** [`status-command.ts`](https://github.com/sedecim-com/Accounting/blob/main/src/cli/status-command.ts) nunca imprime valores de variables de entorno, sólo **nombres** con puesta/no puesta; colapsa el directorio del usuario a `~`; y los detalles de la sonda pasan por un redactor que tacha la credencial si el endpoint la devuelve en el eco y elimina el *userinfo* de las URLs, porque un error de red puede traer de vuelta `https://usuario:secreto@host/...`. Los umbrales de auto-posteo se muestran **después** del recorte por el suelo — lo que de verdad aplica, no lo que el archivo pidió.

Eso significa que `mnemosyne status --json` es seguro de pegar en un ticket de soporte. Ése fue el criterio de diseño explícito.

Si algo no responde, el diagnóstico paso a paso está en [[Solucion-de-problemas]].

---


> **Refresco del 2026-09-06.** Esta página se escribió con la investigación del 2 de septiembre; cuatro días después se volvió a abrir cada liga y a leer el repo. El detalle está en [`practicas/conectores.md`](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores/practicas/conectores.md). Lo que cambió:

- **Anthropic autentica ahora con `Authorization: Bearer`** (`x-api-key` queda como *legacy fallback*) y publica `GET /v1/models` con capacidades; el perfil `anthropic` siguió con la cabecera vieja hasta que el SDK 1.8.0 pasó la sesión a `Authorization: Bearer` (#920), y la sonda de `status` la siguió en MNE-001-447. El deep-link de `KEY_URLS` apuntaba a `console.anthropic.com/settings/keys`, que hace 301; desde MNE-001-444 apunta a `platform.claude.com/settings/keys`.
- **Todos los proveedores relevantes exponen listado de modelos** (`GET /v1/models` o equivalente): la puerta `providers models` que la sonda del init podría usar para no adivinar el id sigue sin existir, y con ella la instantánea de deriva y una política `ia_deriva_modelo`.
- **Siguen sin perfil** Mistral, Groq, Together, DeepSeek, Cerebras y Fireworks, y sin plantilla Azure OpenAI ni AWS Bedrock; `api_key_cmd` no tiene TTL (`config.ts:712-727`); el PKCE de OpenRouter no está en el init. La nota del perfil `openclaw` está incompleta: su endpoint sí acepta herramientas (`config.ts:473`).

## Para seguir

- [[El-agente-y-sus-limites]] — qué puede y qué no puede hacer el modelo que elijas aquí.
- [[Puesta-en-marcha]] — el asistente `init`, que también configura el proveedor.
- [[Seguridad-y-credenciales]] — credenciales fiscales y qué queda registrado.
- [[Solucion-de-problemas]] — sondas en rojo, llaves faltantes y canales sin herramientas.
- [[Arquitectura]] — dónde encajan los dos motores de sesión.
- [[Hoja-de-ruta]] — dónde cae la matriz v2 y la conexión del contador.
