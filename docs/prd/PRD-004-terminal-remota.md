# PRD-004 — La terminal contra otra máquina

Estado: en revisión; queda aprobado cuando el dueño fusiona el pull request que lo trae (§9) · Versión: 1.0 · Owner: @vic2099
Informe de contexto: en la épica, [#952](https://github.com/sedecim-com/Accounting/issues/952), y resumido en §7.1 · Entrevista: las respuestas del dueño en la misma épica, del 26 de noviembre y del 12 de diciembre de 2026, recogidas en §8.1.

Su diseño de sistema es [SD-004](../design/SD-004-terminal-remota.md), con el mismo número, y se aprueba junto con este documento.

Las cifras se midieron en el commit `36218a34`, salvo las que dicen otra fecha. Son una foto: el programa sigue creciendo y este documento no se recalcula.

## 1. Problema y objetivo

El dueño lo pidió así el 24 de noviembre de 2026:

> hay que tener listos los endpoints para que el CLI pueda funcionar remotamente como un microservicio

La terminal abre la base de datos ella misma. Por eso se usa en la máquina del despacho, o donde alguien haya puesto la conexión a su base. La API `/v1` sí se alcanza desde otra máquina, pero cubre sólo una parte de lo que la terminal hace, y cada ruta se escribe a mano.

**El objetivo**, tomado de la épica: quien no está en la máquina de la base de datos, sea una persona o un sistema, hace por endpoints de servicio todo lo que hace la terminal, con las mismas negativas, la misma bitácora y el mismo idioma. Y la terminal misma puede correr contra otra máquina: `mnemosine --remote <url> <cualquier comando>`.

### 1.1 Qué existe hoy

| | La terminal | La API `/v1` |
|---|---|---|
| Tamaño | 398 comandos, cada uno con su clase de riesgo declarada (`docs/command-manifest.json`) | 191 operaciones publicadas en `docs/openapi.json`. 35 son la segunda dirección de otra: quedan 156 distintas, 66 de lectura (`GET`) y 90 de otros verbos |
| Salida para una máquina | `--json`, un sobre de error y un código de salida por cada final. A ocho lecturas les falta todavía `--json` (MNE-001-699, 700 y 701) | El sobre `{data, meta}`, o `{errors, meta}` cuando algo falla |
| Lo que ya se construyó para este objetivo | El manifiesto de comandos, el sobre de error, la tabla entre códigos de salida y estados HTTP (MNE-001-702) y el dato de dónde corre cada comando, declarado en 84 de los 398 | Nada: no existe ninguna ruta `/v1/cli` ni la opción `--remote` |

El 24 de noviembre, con 293 comandos y 152 manejadores en la API (`develop` en `8c1fd7bd`), la épica contó unos 50 comandos con un endpoint sobre la misma función de servicio, 133 sin ningún alcance a distancia y unos 95 manejadores sin comando. Esa cuenta no se ha repetido: la hará en cada cambio el censo de MNE-001-719.

### 1.2 Cuántos comandos viajan

| Clase | Comandos | Los corre el servidor | Se quedan |
|---|---|---|---|
| Lectura | 169 | 155 | 14 |
| Escritura | 156 | 131 | 25 |
| Irreversible | 64 | 60 | 4 |
| Externo | 9 | 5 | 4 |
| **Total** | **398** | **351** | **47** |

«Escritura» es lo que se puede deshacer, y «externo» lo que habla con un tercero. `batch check` está contado como escritura: el registro lo declara lectura, pero cambia el lote (SD-004, S9). Los 47 que se quedan, con el motivo de cada uno, están en SD-004. 25 ya estaban decididos: 15 lo declaran en el código y 10 son de RS-4, RS-5 y RS-6. Los otros 22 se aprueban con estos documentos (§8.2).

Cinco grupos de comandos (`memory`, `outbox`, `pending`, `providers` y `question`) hacen algo también cuando se teclean solos. El registro no los cuenta y así no corren a distancia: SD-004 (S11) dice qué se usa en su lugar.

### 1.3 Tres cosas que se llaman «gateway»

En este repositorio y en la plataforma hay tres, y no se confunden:

| Nombre en estos documentos | Qué es | Dónde vive |
|---|---|---|
| **El servidor del tablero** | Sirve el tablero web y sólo reenvía lecturas a la API | `src/gateway/` |
| **La pasarela de la terminal** | Las rutas `/v1/cli`, una por comando: lo que pide este PRD | La API de este repositorio, por construir |
| **El gateway de Sedecim** | El nginx de la plataforma, que identifica a la persona en el clúster antes de pasar la petición al servicio | Otro repositorio de Sedecim |

Donde estos documentos dicen «la pasarela» a secas, hablan de la segunda.

## 2. Métricas de éxito

| Métrica | Meta de la primera entrega | Lo mide | Hoy |
|---|---|---|---|
| Alcance | Los 351 comandos que corre el servidor se alcanzan a distancia, y los otros 47 dicen por qué no | El censo de paridad (MNE-001-719), cuya lista sólo baja | 0 |
| Fidelidad | Las 155 lecturas contestan los mismos bytes en la terminal y por el servidor, como dice RF-10 | La suite de conformidad (MNE-001-718) | No existe |
| Firma | Toda escritura que empieza a distancia deja su renglón en la bitácora con la persona del token, como dice RNF-06 | Las pruebas de MNE-001-707 | No existe |
| Permiso | Ningún comando se sirve sin un permiso declarado | Las pruebas de MNE-001-704 y MNE-001-705 | No existe |
| Costo de un comando nuevo | Ninguna ruta escrita a mano: el comando declara dónde corre y qué permiso pide, y con eso se alcanza a distancia | El mismo censo de paridad | Cada ruta se escribe a mano |

## 3. Usuarios y roles

- **El contador que no está en la máquina del despacho.** Usa la misma terminal, desde la suya.
- **Quien revisa y aprueba**, también a distancia.
- **Un sistema que actúa por una persona**, con el token de ella. Para el servidor es esa persona: alcanza lo que ella alcanza y nada más, y ella responde de lo que se firma con su token. La regla de que la IA propone y una persona dispone no cambia, y no se deja a la palabra del programa: puede leer, preparar y ensayar, pero un acto sobre el mayor o hacia afuera sólo corre si la persona entra otra vez en su proveedor de identidad para aprobarlo (RF-13). Un agente con identidad propia, el de RF-40 de PRD-003, queda fuera de esta entrega.
- **Quien administra la instalación.** Instala el servidor, lo enciende y da de alta a la gente. Trabaja en la máquina del servidor, y sus comandos no viajan.

Los roles son los siete que ya existen, con los 28 permisos que ya existen (`src/auth/roles.ts`): este PRD no crea ninguno. La aceptación de MNE-001-705 y la issue #1383 piden permisos nuevos: se escribieron antes, y prevalece este PRD si el dueño lo aprueba así (P-3). Lo que alcanza cada rol está en el mapa de permisos de SD-004, que el dueño aprueba (RS-3).

## 4. Requisitos funcionales

Cada criterio se escribe para que una prueba lo ejecute. «El servidor» es la API de este repositorio con la pasarela encendida.

| ID | Requisito | Prioridad (MoSCoW) | Criterio de aceptación (Dado / Cuando / Entonces) |
|---|---|---|---|
| RF-01 | Un comando que corre el servidor se alcanza a distancia y hace lo mismo que en la terminal | Must | Dado un comando de los que corre el servidor y una persona con su permiso, cuando lo pide por su ruta con los argumentos y las opciones que teclearía, entonces recibe la misma salida, los mismos errores y el mismo código de salida que en la terminal de esa máquina, salvo lo que SD-004 rechaza (S3) o no deja aprobar (S17). |
| RF-02 | Cada comando pide su permiso, y uno sin permiso declarado no se sirve | Must | (a) Dada una persona sin el permiso de un comando, cuando lo pide, entonces recibe un 403, el comando no corre y ningún dato cambia. (b) Dado un comando que no tiene fila en el mapa de permisos, cuando arranca el servidor, entonces ese comando no tiene ruta. (c) Dada una persona que alcanza todas las entidades activas y no una archivada, cuando pide `entity restore` con el `id`, el RFC o el nombre de ésta, entonces recibe la misma respuesta que con una que no existe, y la entidad sigue archivada. (d) Dado un lote importado, válido o con una fila inválida, cuando quien sólo lee pide `batch check`, entonces recibe un 403 y el lote queda como estaba. |
| RF-03 | Lo que se escribe lo firma la persona del token | Must | (a) Dada una escritura hecha a distancia, cuando se consulta la bitácora, entonces nombra a la persona del token, el comando y cómo terminó. (b) Dada una petición que dice en una opción quién firma, cuando llega, entonces se rechaza sin escribir nada, aunque nombre a la misma persona. |
| RF-04 | Los archivos viajan con la petición y vuelven con la respuesta | Must | (a) Dado un comando que lee un archivo, cuando la persona lo corre a distancia con uno de su máquina, entonces el servidor trabaja con ese contenido. (b) Dado un comando con `-o`, cuando termina, entonces el archivo queda en la máquina de la persona con los mismos bytes. (c) Dada una petición que trae la ruta de un archivo donde va su nombre, cuando llega, entonces se rechaza y no corre nada. |
| RF-05 | Repetir una petición no repite su efecto | Must | (a) Dada una escritura que quedó hecha, también la que espera a una persona, y cuya respuesta guardó el servidor, cuando se manda otra vez con la misma llave y el mismo contenido, entonces no corre de nuevo y se recibe esa respuesta, sin los bytes de sus archivos; pasado el plazo de RNF-06, sólo cómo terminó. (b) Dada una escritura que el servidor detuvo, o que terminó cuando quien la pidió ya no estaba, cuando se repite con la misma llave, entonces tampoco corre de nuevo, salvo la que no hizo nada porque le faltaba un sí o porque ya no era lo confirmado. (c) Dada una llave que ya tiene respuesta, o cuya corrida sigue, cuando llega con otro contenido, entonces se rechaza con 409. (d) Dada una respuesta que se perdió, cuando la terminal pregunta por ella, entonces la enseña si el servidor la tiene, o si el comando dejó su resultado en su propio registro, sin correr el acto otra vez; si no la tiene ninguno de los dos, como puede pasar después de una caída, dice que el final no se conoce y dónde mirar. Repetir el acto lo decide una persona, nunca la terminal. (e) Dada una llave que ya usó una persona, cuando otra manda lo mismo con ella, entonces recibe un 409 que no dice de quién es la llave ni cómo terminó el acto, y no corre nada; y cuando la repite la primera, aunque haya renovado su sesión, entonces recibe su respuesta. |
| RF-06 | La misma terminal, contra otra máquina | Must | (a) Dados un servidor encendido y una sesión iniciada con `mnemosine login`, cuando la persona corre `mnemosine --remote <url> <comando>`, entonces ve lo que vería en esa máquina, sin base de datos en la suya. (b) Dada la misma terminal sin un servidor nombrado, cuando corre cualquier comando, entonces hace lo mismo que hoy. |
| RF-07 | Lo que no se deshace se confirma en la máquina de la persona | Must | (a) Dado un acto que no se deshace o que llama a un servicio de fuera, cuando la persona lo pide a distancia sin `--yes`, entonces la terminal enseña lo que haría, pregunta, y sólo con un sí lo manda. (b) Dada una terminal que no puede preguntar ni abrir un navegador, cuando se le pide ese acto, también con `--yes`, entonces no se manda y sale con el código 10. (c) Dado un acto que la persona confirmó, cuando al correr tomaría otra entidad, otra credencial, otra cuenta bancaria, otro día, otro periodo u otros documentos que los que se le enseñaron, entonces no se hace y la terminal sale con el código 6. |
| RF-08 | Lo que no viaja lo dice | Must | Dado un comando de los que se quedan, cuando se pide con un servidor nombrado, entonces no se manda nada: si es de la máquina de la persona (el idioma, la sesión, el autocompletado) corre ahí, y si no, la terminal dice dónde corre y sale con el código 2. `whoami`, `status` y `doctor` tienen su propio requisito, RF-09. |
| RF-09 | El diagnóstico dice de qué máquina habla | Should | Dada una terminal con un servidor nombrado, cuando la persona corre `whoami`, `status` o `doctor`, entonces la respuesta empieza por la dirección del servidor y dice si contesta, quién es la persona para él y qué entidades alcanza. |
| RF-10 | Toda lectura contesta los mismos bytes | Must | Dadas todas las lecturas que corre el servidor y dos copias iguales de una base, cuando cada una se corre en la terminal sobre una copia y por su ruta sobre la otra, sin partir de lo que dejó la otra, entonces son iguales los bytes de la salida, los de los errores y el código, fuera de las diferencias que nombra SD-004 (S4), y las dos copias quedan como estaban. Entre ellas, `entity list` no marca la entidad fijada en la máquina, ni `entity show` dice por qué se escogió la suya. Y con cualquiera de las opciones que viajan, ninguna llama a un servicio de fuera ni cambia un dato: `cfdi status show --refresh`, que hace las dos cosas, se rechaza con su remedio. |
| RF-11 | Ningún comando se queda sin decir si viaja, y ninguna ruta sin decir para quién es | Must | Dado un cambio que añade un comando o una ruta, cuando corre la integración continua, entonces falla si el comando no dice dónde corre o no declara su permiso, o si la ruta no tiene ni comando ni consumidor con nombre; y la lista de lo pendiente sólo baja. |
| RF-12 | Lo que tarda más que una petición se acepta y se consulta después (segunda entrega, 1.2) | Could | Dado un comando de larga duración, cuando se pide a distancia, entonces la respuesta trae un número de corrida; y cuando la corrida termina, entonces con ese número se recoge la misma respuesta que da un comando corto. |
| RF-13 | Un acto sobre el mayor o hacia afuera sólo corre con la aprobación de una persona, comprobada por el servidor | Must | (a) Dado un programa con el token de una persona, cuando pide uno de esos actos sin la aprobación de ella, entonces recibe un 403, no corre nada y ningún dato cambia, aunque mande `yes` o diga que ella ya confirmó. (b) Dado el ensayo de uno de esos actos, cuando la persona entra otra vez en su proveedor para aprobarlo, entonces ese acto corre una vez, y la bitácora ya tenía desde antes quién lo aprobó, a qué hora y qué. (c) Dada esa aprobación, cuando se usa en otro acto, en otra entidad, con el token de otra persona, por segunda vez, aunque la primera no haya hecho nada, o después de 10 minutos, entonces recibe un 403 y no corre nada; y de dos envíos a la vez con ella corre uno solo. (d) Dada una aprobación, cuando lo que el acto escribiría o mandaría ya no es lo que se enseñó, aunque sólo haya cambiado el importe de un renglón y aunque cambie entre el último ensayo y la escritura, entonces no se escribe ni se manda nada y la terminal sale con el código 6; y si nada cambió, se hace una sola vez, aunque el ensayo repetido dé otro identificador a lo que todavía no existe. (e) Dado un acto de varios documentos, cuando uno solo ya no es el que se enseñó, entonces no se escribe ninguno. (f) Dado un ensayo que no cabe entero en la respuesta, cuando termina, entonces el servidor no ofrece aprobación y el acto no corre a distancia. (g) Dado un ensayo que no termina con 0, cuando la persona pide el acto, aunque en la terminal escribiría una parte, entonces el servidor no ofrece aprobación y el acto no corre a distancia. |

## 5. Requisitos no funcionales

| ID | Requisito | Meta medible |
|---|---|---|
| RNF-01 | La conexión va cifrada | 0 peticiones en claro a otra máquina: la terminal rechaza antes de conectarse toda dirección que no empiece por `https://`, salvo la de la propia máquina |
| RNF-02 | Ningún archivo sobrevive a su petición | 0 archivos de la petición en el servidor después de cualquiera de sus cinco finales: bien, con error, detenida por el límite de tiempo, con la llamada cortada o al apagarse el servidor |
| RNF-03 | Los límites son conocidos y se dicen | 120 segundos por corrida, 20 MB de salida, 4 corridas a la vez y 50 archivos que sumen 7 MB por petición. Fuera de un límite, la respuesta dice cuál |
| RNF-04 | Apagado mientras nadie lo encienda | 0 rutas `/v1/cli` en una instalación que no lo pidió. Encendido sin lo que necesita, el servidor no arranca y dice qué falta |
| RNF-05 | El mismo idioma y las mismas palabras | En los 2 idiomas, `es-MX` y `en-US`, la negativa de un comando dice a distancia lo mismo que en la terminal |
| RNF-06 | Rastro sin datos de más | 1 renglón en la bitácora por cada escritura que empieza, termine como termine, salvo si el servidor cae de golpe; 1 más, antes del acto, por cada aprobación (RF-13); 0 argumentos y 0 salidas en el registro del servidor. Lo que imprimió una escritura se guarda 30 días bajo su llave; después queda sólo cómo terminó |
| RNF-07 | Los siete invariantes de `AGENTS.md` no se negocian | 0 caminos nuevos para postear: el que escribe es el mismo comando. Ningún criterio del plan que hoy está en verde retrocede (`npm run plan:status -- --piso`) |
| RNF-08 | Lo que se teclea no se ve desde otra cuenta de la máquina | 0 apariciones de una marca sintética, puesta en cada argumento, en cada opción y en el nombre de un archivo, en la lista de procesos que ve otro usuario del servidor mientras el comando corre, y en el registro del servidor después, también si el comando falla |

RNF-01, RNF-02, RNF-06 y RNF-08 son además parte de las medidas de seguridad con las que el despacho cuida los datos personales que trata. Son sólo la parte técnica: la ley pone un piso, y su Reglamento, las tareas que hace el despacho. SD-004 §6 cita los artículos, y S15 dice cuáles van antes de encender.

## 6. Dentro y fuera de alcance

**Primera entrega, en la 1.1.** RF-01 a RF-11 y RF-13, con el servidor en la máquina del despacho.

**Segunda entrega, en la 1.2.** Las corridas largas (RF-12, [#1386](https://github.com/sedecim-com/Accounting/issues/1386)) y el clúster de Sedecim ([#371](https://github.com/sedecim-com/Accounting/issues/371), [#372](https://github.com/sedecim-com/Accounting/issues/372) y [#379](https://github.com/sedecim-com/Accounting/issues/379)). La respuesta en flujo de `ask` y `chat` (MNE-001-717) espera además una decisión nueva sobre RS-5.

**Fuera:**

- un servidor MCP: sigue en pie la D-07 de PRD-003, y basta el manifiesto de comandos (RF-41 de PRD-003);
- reemplazar el tablero web o las rutas escritas a mano: las 156 se quedan, para el tablero y las integraciones;
- correr los comandos dentro del proceso del servidor: puede venir después, detrás del mismo contrato;
- un token propio de mnemosine para las personas (RS-2).

### 6.1 Lo que una sola petición no puede llevar

| Qué | Por qué | Qué hace la primera entrega |
|---|---|---|
| Archivos: de los 351 comandos, 25 leen uno y 208 pueden escribir uno con `-o` | La ruta de un archivo en la máquina de la persona no significa nada en el servidor | Viaja el contenido, nunca una ruta (RF-04) |
| La e.firma y su contraseña: `sat cred add` | Con ellas se firma en nombre del contribuyente | No viajan. El comando se queda en el servidor (RS-4) |
| Una conversación: `chat`, `review`, `init`, `login` | Van y vienen muchas veces | Se quedan. `onboard` sí viaja, porque con `--yes` no pregunta nada |
| Una confirmación | Sólo puede darla quien está delante de la pantalla | Se pregunta en la máquina de la persona (RF-07). Si el acto toca el mayor o sale al mundo, el servidor comprueba además que ella lo aprobó (RF-13) |
| Un lote aplicado a medias: `batch post --partial` | Sólo se aprueba un acto que entra completo, y su ensayo no dice qué queda escrito | Se rechaza. Se corrigen o se quitan las filas inválidas y se importa otra vez, o se hace en el servidor |
| Corridas largas: `ingest`, `jobs run-due`, la espera de una descarga del SAT, los respaldos | Duran más que una petición | `ingest`, `jobs run-due` y los respaldos se quedan. Un cierre viaja, con el límite de 120 segundos. Esperar al SAT es de la 1.2: mientras tanto se pregunta otra vez más tarde |
| Lo que gasta la credencial del modelo: `ask`, `chat`, `ingest`, `jobs run-due` | Falta decidir de quién es el gasto | Se quedan (RS-5) |
| Actos de quien administra la instalación: `backup`, `restore`, `tenant create`, `user create` | Alcanzan a toda la instalación, no a una entidad | Se quedan (RS-6) |
| Lo que es de una máquina: `lang`, `completion`, `web start`, `entity use`, `jobs adopt` | Trabaja sobre los archivos de esa máquina | Corre en esa máquina |

## 7. Reutilización y dependencias de plataforma

### 7.1 Informe de contexto

El informe completo está en la épica (#952). Sale de [`docs/platform/inventory.md`](../platform/inventory.md), [`docs/platform/harmony-review.md`](../platform/harmony-review.md) y el [ADR-0007](../adr/0007-platform-identity.md). Ningún otro repositorio de Sedecim llama a éste ([`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)): ninguno cambia con la primera entrega.

| Capacidad | ¿Existe? | Repo o contrato | Decisión |
|---|---|---|---|
| Identificar a la persona en la máquina del despacho | Sí | Aquí: `mnemosine login` y la comprobación del token contra el proveedor OIDC del despacho | Reutilizar |
| Identificar a la persona en el clúster | Sí | El gateway de Sedecim y el Cognito de la plataforma (ADR-0007) | Reutilizar, en la 1.2: MNE-001-264, 265 y 266 |
| Que el token de la persona llegue hasta el servicio, que lo comprueba él mismo | Por confirmar. La revisión de armonía lo propone para todo servicio que maneje dinero o datos personales (§5, punto 5) | El gateway de Sedecim | Acordarlo con su dueño antes de la 1.2 |
| Correr a distancia los comandos de mnemosine | No | Ninguno | Construir aquí: es del dominio contable |
| No repetir un acto, pedir un permiso y dejar rastro | Sí | Aquí: `/v1` | Reutilizar |

### 7.2 El diseño que se recomienda

SD-004 lo fija. En una frase cada parte:

1. **Una ruta por comando, generada** del registro de comandos. Cada una hereda la clase de riesgo de su comando y pide su propio permiso.
2. **El servidor corre el comando como un proceso hijo.** Es el mismo programa de la terminal, así que contesta lo mismo y nadie lo escribe dos veces.
3. **La terminal gana un perfil remoto.** La ayuda y el autocompletado siguen siendo locales; lo que viaja es la orden, con el token de la persona.
4. **Las rutas escritas a mano se quedan** para el tablero y las integraciones.

Se descartó escribir a mano las rutas que faltan: la épica contó unas 243, y cada comando nuevo habría pedido una segunda versión que se puede apartar de la primera. La D-04 de PRD-003, enmendada el 18 de noviembre (MNE-001-544), permite que la API vuelva a crecer. La RNF-03 de PRD-003 se cumple por construcción: una ruta que corre un comando no puede hacer nada que el comando no haga.

### 7.3 De qué depende

- **El dato de dónde corre cada comando**, que falta en 314 de los 398: MNE-001-695, 696 y 697 ([#1381](https://github.com/sedecim-com/Accounting/issues/1381)).
- **Un comando que le dé a una persona sus entidades.** Todavía no existe, y el catálogo lo nombra (`user access add`). Tiene que entrar antes de la primera entrega: el servidor no atiende a una persona sin entidades.
- **`--json` en las ocho lecturas que no lo tienen:** MNE-001-699, 700 y 701 ([#1398](https://github.com/sedecim-com/Accounting/issues/1398)).
- **Una tarea para la aprobación de una persona** (RF-13; SD-004, S17). El plan todavía no la tiene.
- **La compuerta de seguridad.** Antes de la primera entrega se cierran #96, #185, #589, #590, #593, #599 y #674. Al 25 de diciembre de 2026 seis están cerradas, y de #185 falta MNE-001-372.

## 8. Supuestos, riesgos y preguntas abiertas

### 8.1 Decisiones del dueño, ya tomadas

Las ocho primeras son del 26 de noviembre de 2026 (#952, comentario 7194459710). Las otras dos son del 12 de diciembre.

| ID | Decisión | Dónde está |
|---|---|---|
| RS-1 | La superficie remota es la primera entrega de la v1.0, no parte del MVP final. La respuesta Q1, al final de esta tabla, la pasó después a la 1.1 y la 1.2 | Comentario 7194459710; MNE-001-683 |
| RS-2 | A la persona la identifica el gateway de Sedecim, fuera de mnemosine: no hay un token propio ni una migración para él | Comentario 7194459710; MNE-001-684 |
| RS-3 | El mapa de comandos a permisos se propone en el diseño, niega por omisión, y el dueño lo aprueba | Comentario 7194459710; MNE-001-685 |
| RS-4 | `sat cred add` se queda en el servidor al principio: ninguna llave de e.firma viaja por la red | Comentario 7194459710; MNE-001-686 |
| RS-5 | `ask`, `chat`, `ingest` y `jobs run-due` también se quedan al principio | Comentario 7194459710; MNE-001-687 |
| RS-6 | `backup`, `restore`, `tenant create`, `user create` e `init` nunca son remotos en la primera entrega | Comentario 7194459710; MNE-001-688 |
| RS-7 | Se diseña para la máquina del despacho y para el clúster de Sedecim, y se entrega primero la máquina del despacho | Comentario 7194459710; MNE-001-689 |
| RS-8 | El dueño revisa el pull request que pasa la identidad de la persona al comando (MNE-001-707) | Comentario 7194459710; MNE-001-690 |
| Pregunta 13 | En la máquina del despacho, sin el gateway de Sedecim delante, a la persona la identifica el proveedor OIDC del despacho, por `mnemosine login` | #952, comentario 7645496632 |
| Pregunta Q1 | Lo que no es de la 1.0 va a la 1.1 y a la 1.2, como diga el hito de cada issue. Aquí, la primera entrega en la 1.1 y la segunda en la 1.2 ([`docs/SCOPE.md`](../SCOPE.md)) | #1289, comentario 7645363556 |

RS-2 y la pregunta 13 se leen juntas: en los dos lugares la persona llega con un token que firmó su proveedor de identidad, y mnemosine lo comprueba. Sólo cambia quién es ese proveedor.

### 8.2 Los puntos que se aprueban con este documento

No están decididos. Van como propuesta, con su recomendación, y el dueño puede cambiarlos. Sólo P-4 cambiaría un requisito.

| ID | Punto | Recomendación | Qué requisito Must bloquea |
|---|---|---|---|
| P-1 | Los 22 comandos que se quedan además de los 25 ya decididos | Aprobar la lista de SD-004 como está: administran la instalación, trabajan con archivos de esa máquina, enseñan o piden un secreto, o son una conversación. Pasar uno después al servidor es cambiar una línea y darle su permiso | Ninguno: cambia la lista, no la regla |
| P-2 | Hasta dónde llega el rol `contador` a distancia: 293 de los 351 comandos | Dejarlo así en la primera entrega. No podrá, por ejemplo, anular una factura o una póliza, aprobar una nómina, pedir descargas al SAT, sellar la contabilidad electrónica ni reabrir un periodo. Quien necesite más recibe otro rol | Ninguno: cambia lo que alcanza un rol, no la regla |
| P-3 | Si se crean permisos nuevos para los comandos. La aceptación de MNE-001-705 y #1383 dicen que sí; este PRD y SD-004 (S9), que no | No crearlos: el mapa se hace con los 28 que existen. Cada usuario guarda una copia de los permisos de su rol, así que uno nuevo se le negaría a casi todos hasta convertir esas filas. Aprobado, prevalece sobre las dos, y la aceptación de MNE-001-705 se corrige antes de que alguien la tome (`docs/PROCESS.md` §5) | Ninguno: cambia el mapa, no la regla |
| P-4 | Cuánto vale una aprobación: un solo acto, con una entrada nueva cada vez, o todos los de unos minutos | Un solo acto. Una ventana es más cómoda, pero lo que un programa hiciera en esos minutos con el token de la persona pasaría sin que ella lo aprobara. `batch post`, `draft approve` y `bill inbox run --bulk` aprueban varios documentos en un solo acto, y entran todos o ninguno | RF-13: una ventana cambia su caso (c) |

### 8.3 Supuestos

- El despacho tiene un proveedor de identidad OIDC y da de alta ahí a su gente. Sin él, la pasarela no enciende.
- Ese proveedor, cuando se le pide una entrada nueva, devuelve el `nonce` y la hora de la entrada. Se comprueba con el suyo antes de encender: sin eso, los actos de RF-13 no corren a distancia.
- Un servidor atiende a un solo despacho.
- La terminal y el servidor son de la misma versión, o la diferencia se dice: un comando que ese servidor no tiene se contesta con su versión.

### 8.4 Riesgos

| Riesgo | Qué se hace |
|---|---|
| Cada petición arranca un programa, y eso cuesta tiempo y memoria | Corren cuatro a la vez. El tiempo se mide con la suite de conformidad; si pide más, el comando puede pasar a correr dentro del servidor sin que cambie el contrato |
| Una corrida pasa de 120 segundos | La respuesta dice que se detuvo y que su final no se conoce, y la llave impide repetirla por accidente. Las que siempre pasan son de la 1.2 |
| El mapa de permisos envejece | Un comando sin permiso no tiene ruta, y una prueba compara el mapa, el manifiesto y las rutas en los dos sentidos |
| Alguien toma por suyo el diagnóstico del servidor, o al revés | RF-09: cada respuesta empieza por decir de qué máquina habla |
| Un programa usa la sesión de una persona | El servidor no puede saberlo. Lo que toca el mayor o sale al mundo pide una entrada nueva (RF-13), y lo demás queda firmado por ella. Las rutas de `/v1` escritas a mano siguen su propia regla, y si la piden lo decide una tarea aparte (SD-004, S17) |

## 9. Aprobaciones

La fusión, por el dueño, del pull request que trae este documento es su aprobación. Con ella quedan aprobados este PRD y SD-004, el mapa de permisos (RS-3), con `batch check` como escritura, la lista de los comandos que se quedan (P-1), el alcance del rol `contador` (P-2), que no haya permisos nuevos (P-3) y que cada aprobación valga para un solo acto (P-4).

Más adelante, el dueño revisa también el pull request de MNE-001-707, que pasa la identidad de la persona al comando (RS-8).
