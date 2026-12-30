# ADR-0006 · Opciones configurables, con la mejor práctica por omisión

> Gemela en español de [`0006-configurable-options-best-practice-default.md`](0006-configurable-options-best-practice-default.md) · source_sha: 9ff24231cf5929ffc68b97a2a9d3874f3af55700

- **Fecha:** 2026-09-29
- **Estado:** aceptada por el owner (@vic2099).
- **Amplía:** el invariante 6 de [`AGENTS.md`](../../AGENTS.md). No lo sustituye.
- **Primera aplicación:** las decisiones del owner sobre retenciones del 2026-09-29, en #309.

## Contexto

El invariante 6 ya dice que una bifurcación entre dos tratamientos contables legítimos no se elige en el código: se vuelve una clave del panel de políticas (`src/services/policy/`), con su porqué y su lector. No dice dos cosas:

1. **Cuál opción va por omisión.** Cada clave lleva un `defaultValue` y un `defaultRationale` (`src/services/policy/pending-catalog.ts`), y la omisión es lo que recibe una entidad mientras nadie contesta. Nada decía cómo elegirla. Lo cómodo es lo que el código ya hacía, y eso no siempre es lo correcto.
2. **Las elecciones que no son contables.** Si una corrección guarda historia o sobrescribe, cómo se acota una consulta a la entidad, si una escritura es idempotente, si una bitácora es sólo de anexar. Sin regla, un agente que duda puede mandar cualquiera de estas al panel y llamarla «configurable», y le entrega al contador una pregunta que no le toca.

El 2026-09-29, al revisar el PR de retenciones (#478, MNE-001-056), el owner decidió tres bifurcaciones en #309: en qué cuentas van el ISR y el IVA retenidos, qué pasa con las entidades existentes que lo tienen todo en 2140, y qué hacer con un CFDI de honorarios sin ISR retenido declarado. En las tres dejó en el panel todas las opciones legítimas y fijó una por omisión. Luego enunció la regla, textual:

> «Mantén las opciones configurables pero establece la que sea la mejor práctica de sistemas y con las opciones por default en la mejor práctica contable. Esto es algo que debes recordar para elegir cómo crear el sistema.»

## Decisión

1. **Una bifurcación contable, fiscal o de política del despacho es una clave del panel, y su omisión es la mejor práctica contable.**
   - La clave ofrece todas las opciones legítimas, no sólo la que el código ya implementa.
   - La omisión es lo que debe hacer un despacho mexicano según la norma: NIF, LISR, LIVA, CFF, la RMF y las reglas del SAT. Su `defaultRationale` cita el artículo, la regla o la norma que la hace la mejor práctica.
   - Cuando la norma deja margen, la omisión es la opción más conservadora: la que no postea sin revisión, no pierde deducibilidad y no reescribe historia.
2. **Una elección de diseño de sistemas no es una clave del panel. Sigue la mejor práctica de sistemas.**
   - Historia antes que sobrescritura; bitácora sólo de anexar; escrituras idempotentes; toda consulta acotada por `entity_id` / `tenant_id`; mínimo privilegio; minimización de datos; nombres en inglés (ver `docs/language.md`).
   - Volver una de estas configurable «por si acaso» se descarta: multiplica los caminos que hay que probar y le hace al contador una pregunta que no es contable.
3. **Cuando una elección es las dos cosas** (por ejemplo, reasignar los roles de las entidades existentes en #309), la parte contable va al panel y la de sistemas se fija: elija lo que elija el despacho, el cambio queda auditado, tiene `--dry-run` y nunca sobrescribe en silencio un mapeo manual.

**Descartado:**

- **Dejar por omisión el comportamiento que ya existía.** Convierte un accidente de implementación en política.
- **Sin omisión: obligar al despacho a contestar antes de que algo corra.** Bloquea el alta, y el panel ya pregunta por prioridad.
- **Todo configurable.** Las elecciones de sistemas que varían por entidad rompen los invariantes de la casa, que suponen un solo comportamiento.

## Consecuencias

- Cada clave nueva del panel nombra su omisión y cita en `defaultRationale` por qué es la mejor práctica contable. Una clave cuyo porqué es «esto hacía el código» no pasa revisión.
- Un PR que toma una de estas elecciones la lista en «Open points» en su cuerpo: la clave, sus opciones, la omisión y la cita. El owner puede cambiarla ahí; mientras tanto, rige la omisión.
- Un PR que vuelve configurable una elección de sistemas se devuelve, salvo que muestre que la elección es en realidad contable.
- El invariante 6 de `AGENTS.md` apunta aquí.
- **Se revisa** si el panel acumula claves cuya omisión hay que cambiar a menudo: sería señal de que la regla está eligiendo mal.

## Enmienda — 15 dic 2026: contesta el administrador de la entidad

El owner, al leer las preguntas que la revisión de decisiones del 15 dic 2026 le dirigía (#1485, [docs/auditorias/2026-12-15-decisiones/](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-12-15-decisiones/README.md)):

> «En este caso no es a mi criterio como creador sino al criterio del administrador del sistema que lo configura para la entidad. Establece en el diseño que estas decisiones sean configurables por el usuario administrador.»

1. **Quién contesta.** Donde la norma deja margen para elegir, la elección la contesta, por entidad, su administrador: un usuario cuyo rol en esa entidad lleva `settings:manage`, que hoy son `owner` o `admin` (`src/auth/roles.ts`). La respuesta queda registrada con quién la dio y cuándo.
2. **Qué decide el producto.** El producto pone las opciones y la omisión. La omisión sigue siendo la opción más conservadora, por la regla 1, y su porqué sigue citando la norma. Un PR ya no le pregunta al owner del producto cómo lleva sus libros una entidad. En «Open points» nombra la clave, sus opciones, la omisión y la cita, y el administrador puede cambiar la respuesta en el panel o en el wizard de su capítulo.
3. **Qué sigue yendo al owner del producto.** Sólo el alcance, la planeación de versiones y los cambios a archivos resguardados.
4. **Las omisiones que el owner ya fijó se quedan.** Donde la revisión encontró que la norma apunta a otra opción, el wizard muestra esa recomendación junto a la omisión, para que el administrador decida con la norma a la vista.

## Enmienda — 23 dic 2026: se investigan todas las fuentes y luego pregunta el wizard

El owner, sobre una duda de IVA que se le había dirigido al contador del despacho:

> «Para resolver esto primero investiga a fondo en todas las fuentes posibles en busca de la norma. Si aún así no encuentras la respuesta entonces se convierte en una opción configurable para el administrador que debe de estar en un wizard configurable. Haz esto con todas las decisiones que no tengan una norma perfectamente definida»

1. **Todas las fuentes, en este orden.** La ley; su reglamento; la RMF, sus anexos y los decretos del DOF; los criterios y las guías de llenado del SAT; la jurisprudencia y las tesis de la SCJN, los tribunales colegiados y el TFJA; los criterios de PRODECON; y las NIF, INIF o IFRS cuando la duda es contable. Un artículo leído solo no deja abierta una duda.
2. **Una fuente que contesta termina la duda.** Se aplica y se cita, sin clave.
3. **Cuando ninguna contesta, o dos se contradicen, es una clave del panel.** Cada lectura que tiene fuente es una opción, y su texto nombra esa fuente y lo que arriesga. Una lectura sin fuente no se ofrece. La omisión sigue siendo la opción más conservadora.
4. **La clave la pregunta un wizard.** `mnemosyne init` pregunta todas las claves pendientes del panel, y los wizards por capítulo de #1485 las calibran después. Una decisión que sólo vive en un comentario de código, un manual o una nota de versión no cumple esta regla.
5. **Lo que se buscó queda registrado** en el porqué de la clave: las fuentes leídas, con su fecha, y los sitios oficiales que no abrieron.
