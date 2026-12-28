# ROUTING — quién ejecuta, con qué modelo y con cuánta supervisión

Este archivo decide **quién implementa y bajo qué supervisión**. No decide **qué** se implementa (eso vive en la issue) ni **cómo** se trabaja (eso es [`PROCESS.md`](PROCESS.md)). Sigue el [Framework de Desarrollo Agéntico](https://claude.ai/artifact/V5nLbNQmVkbCDpZfMkUx6A), §5 y §10; la adaptación está en [ADR-0001](adr/0001-agentic-framework-adoption.md).

Son **dos ejes independientes**:

- la **dificultad** (D1–D4) decide el modelo, el esfuerzo de razonamiento y el presupuesto;
- la **autonomía** (A1–A3) decide cuánta supervisión humana hay.

Una issue puede ser D1 con A3 (fácil pero toca una ruta reservada) o D3 con A2 (compleja pero fuera de esas rutas).

## Dificultad: el puntaje

Cada dimensión se califica de 0 a 3 y se suman (0–15). El triage deja una línea de justificación por dimensión en la issue.

| Dimensión | 0 | 1 | 2 | 3 |
|---|---|---|---|---|
| Alcance | 1 archivo | 2–5 archivos, 1 módulo | Varios módulos del repo | Contratos: API publicada, entregables SAT/IMSS, esquema |
| Ambigüedad | Especificación exacta | Detalles menores abiertos | Requiere decisiones de diseño | Requiere investigar el problema |
| Novedad | Copia un patrón existente | Adapta un patrón | Patrón nuevo en el repo | Sin precedente |
| Riesgo técnico | Sin estado ni datos | Toca estado propio | Migración, concurrencia, rendimiento | Contrato breaking, dinero en el mayor, seguridad o PII |
| Verificabilidad | Tests existentes lo cubren | Tests nuevos simples | Integración contra Postgres o e2e | Difícil de probar automáticamente |

**Pisos:** una dimensión en 3 sube la issue a D3 como mínimo. Un contrato breaking o PII la sube a D4.

Mientras `catalog-info.yaml` declare `lifecycle: experimental`, el cambio de un valor por omisión que deja una salida al comportamiento anterior y lleva su línea `CONTRACT:` no cuenta como contrato breaking para el piso de D4: la issue queda en D3 como mínimo. Lo decidió el dueño el 2026-11-16: «No: D3 con salida» ([#645](https://github.com/sedecim-com/Accounting/issues/645#issuecomment-6904197043)).

En D4, el dueño sigue decidiendo si se implementa; esa autorización no se delega. No es un `APPROVE` del PR. La decisión de [#695](https://github.com/sedecim-com/Accounting/issues/695#issuecomment-6964686748) sobre la segunda persona se retoma al endurecer la política antes de salir de la etapa de pruebas.

## Dificultad: el ruteo

| Nivel | Puntaje | Perfil típico | Modelo | Esfuerzo | Tokens por intento · intentos · tope | Al agotar el tope | Revisión |
|---|---|---|---|---|---|---|---|
| **D1** | 0–3 | Docs, tests faltantes, renombres, dependencias menores | `claude-sonnet-5-6` | Bajo | 150 mil · 3 · 450 mil | Sube a D2 con el checkpoint | Según las rutas del PR |
| **D2** | 4–7 | Bugs acotados, hojas del CLI siguiendo un patrón, refactors locales | `claude-sonnet-5-6` | Medio | 600 mil · 3 · 1.8 millones | Sube a D3 con el checkpoint | Según las rutas del PR |
| **D3** | 8–11 | Motor contable, migraciones, varios módulos, bugs difíciles de reproducir | `claude-opus-5-6` | Alto, con plan aprobado | 2 millones · 3 · 6 millones | Pasa a un humano con resumen | Según las rutas del PR |
| **D4** | 12–15 | Contrato breaking, RLS, credenciales fiscales, arquitectura | `claude-opus-5-6` (modo investigación y propuesta) | Máximo | 2 millones por fase, aprobación entre fases | El dueño decide | Según las rutas del PR |

Los presupuestos son valores iniciales y se recalibran con medición ([#336](https://github.com/sedecim-com/Accounting/issues/336)). El orquestador `default` despacha tarjetas en el tablero Kanban `mnemosine` hacia `wright` y `warden`, y cada agente respeta el semáforo de presupuesto:

- **50 %:** checkpoint en la issue;
- **80 %:** deja de explorar y sólo cierra lo que está en curso;
- **100 %:** se detiene, deja el checkpoint y pone la etiqueta `budget-exceeded`.

**Escalamiento:** si `scripts/verify.sh` no sale en verde tras 3 intentos, o se agota el tope, la issue sube un nivel y cambia de modelo. En D4, pasa a un humano. Una D3 que resulta trivial se reclasifica hacia abajo: eso también calibra.

## Autonomía

| Nivel | El agente puede | Cuándo en este repo |
|---|---|---|
| **A1 — Autónomo** | Implementar y abrir el PR; `warden` lo revisa de forma independiente | Documentación y tests puros fuera de las rutas reservadas |
| **A2 — Supervisado** | Proponer un plan en la issue, esperar `/aprobar-plan` y luego implementar | **El valor por omisión.** El coordinador autorizado puede aprobar el plan dentro de su delegación |
| **A3 — Asistido** | Investigar y redactar la propuesta; el dueño autoriza la implementación o co-implementa | Cambios en las rutas reservadas; la etiqueta por sí sola no impone condiciones de fusión |

Toda ruta con dueño reforzado en [`.github/CODEOWNERS`](../.github/CODEOWNERS) es A3. Los niveles de autonomía y dificultad regulan el trabajo anterior al PR; las rutas del diff determinan cómo se fusiona.

## Quién revisa

Witness (`witness-vic[bot]`, App `4789054`, el workflow `witness-triage.yml` y las etiquetas `witness:*`) está retirado definitivamente (`PROCESS.md` §4). Todo PR en este repositorio se gobierna hoy mediante identidades máquina separadas sin bypass, revisión independiente obligatoria con `warden/review` y protección técnica de rutas reservadas en GitHub (`#1823`):

- **Implementación autónoma (`sedecim-wright[bot]`, App `6425867`, perfil `wright`):** abre PRs con la etiqueta `agent-authored` en ramas `wright/*`. Tiene `contents: write`, `pull_requests: write`, `issues: write`, **sin `workflows: write`**, **sin `administration`** y **sin bypass** en el ruleset. Nunca aprueba ni fusiona su propio trabajo.
- **Revisión independiente (`sedecim-warden[bot]`, App `6425894`, perfil `warden`):** estrictamente **solo lectura de código** (`contents: read`, `pull_requests: write`, `statuses: write`, `security_events: read`). Verifica diff completo, HEAD SHA exacto, CI verde, invariantes de `AGENTS.md` y contratos; emite review formal en GitHub (`APPROVE` / `REQUEST_CHANGES`) y publica el status check requerido **`warden/review`** fijado a `integration_id: 6425894`.
- **Coexistencia con sesiones interactivas asistidas:** Claude Code Desktop (`claude/*`) y Antigravity (`feat/*` / `fix/*` / `web/*`) pueden operar bajo `vic2099` cuando trabajan interactivamente con Victor, pero **dos herramientas nunca editan la misma rama simultáneamente**, respetan el candado `status:agent-working` en GitHub Issues y sus PRs también pasan por revisión independiente de `sedecim-warden[bot]` (`warden/review`). Todo trabajo autónomo entra exclusivamente vía `sedecim-wright[bot]`.

**Qué hace cumplir GitHub en el ruleset `branch rules` (`id: 8202428`, política 3A):**

- **Ramas protegidas:** `develop`, `release`, `main`, `dev`, `uat`, `beta` y temporalmente `claude/next-1-1` (hasta la fusión de `#1772`).
- **Bypass:** únicamente `OrganizationAdmin` (Victor); **cero bots** tienen bypass.
- **Revisión de PR:** `required_approving_review_count: 0`, **`require_code_owner_review: true`**, **`dismiss_stale_reviews_on_push: true`** y `required_review_thread_resolution: true`.
- **Checks requeridos:** los 9 checks de `ci.yml` (**Tipos**, **Pruebas unitarias**, **Integración contra Postgres**, **Aislamiento por inquilino**, **Estado del plan**, **Lint**, **Commit subjects**, **Branch flow** y **Ensayo de restauración**) **más `warden/review`** (fijado a App `sedecim-warden`, `integration_id: 6425894`). `strict_required_status_checks_policy` permanece en `false` mientras se completa `#1824` (sharding de CI).

**Política de fusión de la etapa de pruebas (1A; `lifecycle: experimental` en `catalog-info.yaml`).** Sólo se trabaja con datos y credenciales sintéticos. Es obligatorio endurecer esta política antes de usar datos o credenciales reales, aunque el catálogo todavía diga `experimental`.

- **Auto-merge (1A):** fuera de las rutas reservadas, los 9 checks de CI y `warden/review` en verde para el HEAD exacto bastan para que GitHub fusione. Esto incluye migraciones, RLS, provisión de roles y `src/ai/floor.ts`, y no cambia por ser D3 o D4. Ningún agente ejecuta una fusión directa.
- **Aprobación y fusión humana:** Sólo si el diff toca una ruta reservada, se deja el auto-merge desactivado y se requiere `APPROVE` formal de `@vic2099` para ese HEAD. Después de CI y `warden/review` en verde, `@vic2099` fusiona manualmente. El autor del PR debe ser una identidad distinta del dueño para que éste pueda aprobarlo sin bypass.
- **`FUSION-HUMANA` en la review:** si el diff toca una ruta reservada, `warden` escribe el marcador literal y la ruta que lo motiva para el HEAD exacto. Mantiene `warden/review` en `pending` hasta verificar el `APPROVE` de `@vic2099` para ese HEAD y que el auto-merge está desactivado. Publica `success` sólo si también pasan su revisión técnica y CI. Se reevalúa con cada HEAD nuevo.

**Las seis rutas reservadas (2A)** coinciden exactamente con [`.github/CODEOWNERS`](../.github/CODEOWNERS):

- `/AGENTS.md`
- `/.github/CODEOWNERS`
- `/.github/workflows/`
- `/docs/ROUTING.md`
- `/src/services/fiscal-credentials/`
- `/src/services/vault/`

**La delegación del dueño (`#644`).** El 2026-11-16 el dueño dejó una decisión que sigue en pie, transcrita en [#644](https://github.com/sedecim-com/Accounting/issues/644#issuecomment-6903949612): «Siempre autoriza y confirma automáticamente. Considera las mejores prácticas de diseño de sistemas cli para responder. Considera que el usuario pueda configurar las cuestiones que puedan funcionar en dos opciones distintas.» Preguntado hasta dónde llega, eligió «Todo menos rutas críticas».

- **Orquestación (`default` / coordinador autorizado):** `default` (bajo autorización directa de Victor en Hermes) coordina el tablero Kanban `mnemosine` y despacha tarjetas a `wright` y `warden`. Ningún agente implementador hereda esta delegación: `wright` sigue estrictamente `AGENTS.md`.
- **Alcance:** en D1–D3 fuera de las rutas reservadas, el coordinador autorizado puede comentar `/confirmar`, `/aprobar-plan` y respuestas de diseño CLI (siguiendo la mejor práctica de sistemas CLI y exponiendo opciones alternativas como configuración por persona, nunca como clave del panel de políticas, que sigue rigiéndose por [ADR-0006](adr/0006-configurable-options-best-practice-default.md)); cada comentario cita `#644` y pierde efecto si el dueño objeta en la issue.
- **Límite:** `/confirmar` y `/aprobar-plan` quedan con el dueño en D4 o si se toca una ruta reservada. Esto regula la implementación, no la fusión: el `APPROVE` y la fusión manual sólo se requieren en las seis rutas listadas arriba.

**La regla contable del dueño.** El 2026-11-17 el dueño dejó una segunda decisión que sigue en pie, transcrita en [#644](https://github.com/sedecim-com/Accounting/issues/644#issuecomment-6936233059): «Define todo según las mejores prácticas contables jurisdiccionales, cuando se pueda hacer de más de una manera déjalo a criterio del usuario.» Con ella, cada pregunta contable, fiscal o de política del despacho se responde con la mejor práctica de la jurisdicción de la entidad, citando la norma. «A criterio del usuario» quiere decir [ADR-0006](adr/0006-configurable-options-best-practice-default.md): una bifurcación contable con más de un tratamiento legítimo se vuelve una clave del panel de políticas, con la mejor práctica de esa jurisdicción por omisión y, donde la norma deja margen, la opción más conservadora; la clave se fija por entidad y no por persona, porque la NIC 8 pide aplicar las políticas contables de manera uniforme y la NIF B-1 sólo admite un cambio por su propio procedimiento; una elección de diseño de sistemas nunca es una clave; y un comportamiento del CLI que funciona de dos maneras sigue siendo un ajuste de cada persona, como dice la delegación de arriba. No decide el alcance del producto: qué jurisdicción viene después y en qué orden se entrega cada cosa quedan con el dueño. Tampoco cambia lo que la delegación le reserva al dueño: en las rutas reservadas el `/confirmar`, el `/aprobar-plan` y la fusión siguen siendo suyos. Cada respuesta dada con ella es un comentario en su propia issue que cita la regla, enlaza #644 y nombra la clave del panel cuando deja más de una opción. Cada una de estas lecturas pierde efecto si el dueño la objeta en #644.

## Nada de esto corre sin supervisión

El cierre automático no sustituye la aprobación del plan, la revisión independiente ni los invariantes de seguridad y producto. Las migraciones ya aplicadas siguen siendo inmutables: se añade una nueva en vez de editar una aplicada.

## Equivalencia con los niveles anteriores

Hasta el 2026-09-25 este archivo usaba L1, L2 y L3, y el triage de ese día puso etiquetas `nivel-L*` y `size-*`. La equivalencia aproximada es:

- **L1** → D1 con A1;
- **L2** → D2 con A2;
- **L3** → D3 o más, con A3.

Las etiquetas viejas quedan sin uso nuevo. Las issues de la ruta al MVP (#329) ya llevan `difficulty:*`, `autonomy:*` y `status:*`.
