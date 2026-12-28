# ROUTING — quién ejecuta, con qué modelo y con cuánta supervisión

Este archivo decide **quién implementa y bajo qué supervisión**. No decide **qué** se implementa (eso vive en la issue) ni **cómo** se trabaja (eso es [`PROCESS.md`](PROCESS.md)). Sigue el [Framework de Desarrollo Agéntico](https://claude.ai/artifact/V5nLbNQmVkbCDpZfMkUx6A), §5 y §10; la adaptación está en [ADR-0001](adr/0001-agentic-framework-adoption.md).

Son **dos ejes independientes**:

- la **dificultad** (D1–D4) decide el modelo, el esfuerzo de razonamiento y el presupuesto;
- la **autonomía** (A1–A3) decide cuánta supervisión humana hay.

Una issue puede ser D1 con A3 (fácil pero toca dinero) o D3 con A2 (compleja pero sin riesgo sobre el mayor).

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

Mientras `catalog-info.yaml` declare `lifecycle: experimental`, una issue D4 tampoco exige la segunda persona de la tabla: avanza con la decisión y la revisión del dueño, y la segunda persona vuelve a exigirse cuando ese archivo deje de decir `experimental`. «El dueño decide» no cambia, y su delegación en el coordinador sigue sin ocupar ese lugar en una D4. Lo decidió el dueño el 2026-11-17, entre esperar a una segunda persona, nombrarla o decidir él solo: «C» ([#695](https://github.com/sedecim-com/Accounting/issues/695#issuecomment-6964686748)).

## Dificultad: el ruteo

| Nivel | Puntaje | Perfil típico | Modelo | Esfuerzo | Tokens por intento · intentos · tope | Al agotar el tope | Revisión |
|---|---|---|---|---|---|---|---|
| **D1** | 0–3 | Docs, tests faltantes, renombres, dependencias menores | `claude-sonnet-5-6` | Bajo | 150 mil · 3 · 450 mil | Sube a D2 con el checkpoint | `warden/review` (auto-merge fuera de `CODEOWNERS`) |
| **D2** | 4–7 | Bugs acotados, hojas del CLI siguiendo un patrón, refactors locales | `claude-sonnet-5-6` | Medio | 600 mil · 3 · 1.8 millones | Sube a D3 con el checkpoint | `warden/review` (auto-merge fuera de `CODEOWNERS`) |
| **D3** | 8–11 | Motor contable, migraciones, varios módulos, bugs difíciles de reproducir | `claude-opus-5-6` | Alto, con plan aprobado | 2 millones · 3 · 6 millones | Pasa a un humano con resumen | `warden/review` + `@vic2099` (`CODEOWNER`) |
| **D4** | 12–15 | Contrato breaking, RLS, credenciales fiscales, arquitectura | `claude-opus-5-6` (modo investigación y propuesta) | Máximo | 2 millones por fase, aprobación entre fases | El dueño decide | `warden/review` + `@vic2099` (2 humanos al salir de `experimental`) |

Los presupuestos son valores iniciales y se recalibran con medición ([#336](https://github.com/sedecim-com/Accounting/issues/336)). El orquestador `default` despacha tarjetas en el tablero Kanban `mnemosine` hacia `wright` y `warden`, y cada agente respeta el semáforo de presupuesto:

- **50 %:** checkpoint en la issue;
- **80 %:** deja de explorar y sólo cierra lo que está en curso;
- **100 %:** se detiene, deja el checkpoint y pone la etiqueta `budget-exceeded`.

**Escalamiento:** si `scripts/verify.sh` no sale en verde tras 3 intentos, o se agota el tope, la issue sube un nivel y cambia de modelo. En D4, pasa a un humano. Una D3 que resulta trivial se reclasifica hacia abajo: eso también calibra.

## Autonomía

| Nivel | El agente puede | Cuándo en este repo |
|---|---|---|
| **A1 — Autónomo** | Implementar y abrir el PR; el humano sólo revisa | Documentación pura, tests puros |
| **A2 — Supervisado** | Proponer un plan en la issue, esperar `/aprobar-plan` y luego implementar | Sin tocar dinero, esquema, credenciales, RLS, `src/ai/floor.ts` ni CI: hojas del CLI, texto, el instrumento del plan, parsers que no escriben al mayor |
| **A3 — Asistido** | Investigar y redactar la propuesta; un humano implementa o co-implementa | **El valor por omisión.** Este repo maneja PII (RFC, SSN) y funciones financieras reguladas. Todo lo que toca el mayor, migraciones, RLS, credenciales o los contratos |

Toda ruta con dueño reforzado en [`.github/CODEOWNERS`](../.github/CODEOWNERS) es A3 como mínimo. No es una opinión: la organización ya la declaró de alto riesgo.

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

**Política de fusión (1A) y rutas reservadas en `.github/CODEOWNERS` (2A):**

- **Auto-merge (1A):** se permite `--auto --squash` **únicamente** en PRs **D1–D2 / A1–A2** que **no toquen ninguna ruta listada en `.github/CODEOWNERS`**, una vez en verde los 9 checks de CI y `warden/review`.
- **Aprobación y fusión humana obligatoria:** todo PR que toque una ruta listada en `.github/CODEOWNERS` o corresponda a **D3–D4 / A3** exige `APPROVE` explícito y fusión de `@vic2099`. Al abrir el PR con `sedecim-wright[bot]` (autor distinto de `vic2099`), `@vic2099` puede y debe registrar su `APPROVE` formal en GitHub, y GitHub bloquea el merge hasta recibirlo (`require_code_owner_review: true`).
- **Rutas críticas bajo `.github/CODEOWNERS` (2A):** `/src/services/fiscal-credentials/`, `/src/services/vault/`, `/src/database/migrations/` (toda migración —aditiva o destructiva— exige `APPROVE` de `@vic2099`, superando la delegación previa de migraciones aditivas planteada en `#1281`), `/src/database/rls-policies.sql`, `/scripts/provision-roles.sql`, `/src/ai/floor.ts`, `/.github/workflows/`, `/.github/CODEOWNERS`, `/docs/ROUTING.md` y `/AGENTS.md`.

**La delegación del dueño (`#644`).** El 2026-11-16 el dueño dejó una decisión que sigue en pie, transcrita en [#644](https://github.com/sedecim-com/Accounting/issues/644#issuecomment-6903949612): «Siempre autoriza y confirma automáticamente. Considera las mejores prácticas de diseño de sistemas cli para responder. Considera que el usuario pueda configurar las cuestiones que puedan funcionar en dos opciones distintas.» Preguntado hasta dónde llega, eligió «Todo menos rutas críticas».

- **Orquestación (`default` / coordinador autorizado):** `default` (bajo autorización directa de Victor en Hermes) coordina el tablero Kanban `mnemosine` y despacha tarjetas a `wright` y `warden`. Ningún agente implementador hereda esta delegación: `wright` sigue estrictamente `AGENTS.md`.
- **Alcance:** fuera de rutas críticas, el coordinador autorizado puede comentar `/confirmar`, `/aprobar-plan` y respuestas de diseño CLI (siguiendo la mejor práctica de sistemas CLI y exponiendo opciones alternativas como configuración por persona, nunca como clave del panel de políticas, que sigue rigiéndose por [ADR-0006](adr/0006-configurable-options-best-practice-default.md)); cada comentario cita `#644` y pierde efecto si el dueño objeta en la issue.
- **Enforcement técnico en rutas críticas:** a diferencia del esquema anterior, GitHub **sí hace cumplir técnicamente** la reserva de rutas críticas mediante `require_code_owner_review: true` sobre `.github/CODEOWNERS` y la identidad separada `sedecim-wright[bot]` sin bypass. En cualquier ruta crítica y en D3–D4, `/confirmar`, el `APPROVE` y la fusión pertenecen exclusivamente a `@vic2099`.

**La regla contable del dueño.** El 2026-11-17 el dueño dejó una segunda decisión que sigue en pie, transcrita en [#644](https://github.com/sedecim-com/Accounting/issues/644#issuecomment-6936233059): «Define todo según las mejores prácticas contables jurisdiccionales, cuando se pueda hacer de más de una manera déjalo a criterio del usuario.» Con ella, cada pregunta contable, fiscal o de política del despacho se responde con la mejor práctica de la jurisdicción de la entidad, citando la norma. «A criterio del usuario» quiere decir [ADR-0006](adr/0006-configurable-options-best-practice-default.md): una bifurcación contable con más de un tratamiento legítimo se vuelve una clave del panel de políticas, con la mejor práctica de esa jurisdicción por omisión y, donde la norma deja margen, la opción más conservadora; la clave se fija por entidad y no por persona, porque la NIC 8 pide aplicar las políticas contables de manera uniforme y la NIF B-1 sólo admite un cambio por su propio procedimiento; una elección de diseño de sistemas nunca es una clave; y un comportamiento del CLI que funciona de dos maneras sigue siendo un ajuste de cada persona, como dice la delegación de arriba. No decide el alcance del producto: qué jurisdicción viene después y en qué orden se entrega cada cosa quedan con el dueño. Tampoco cambia lo que la delegación le reserva al dueño: en las rutas críticas el `/confirmar`, el `/aprobar-plan` y la fusión siguen siendo suyos, y una D4 sigue pidiendo la segunda persona al salir de `experimental`. Cada respuesta dada con ella es un comentario en su propia issue que cita la regla, enlaza #644 y nombra la clave del panel cuando deja más de una opción. Cada una de estas lecturas pierde efecto si el dueño la objeta en #644.

## Nada de esto corre sin supervisión

Una issue D3, D4 o A3 no se deja correr desatendida durante la noche ni se aprueba sola al amanecer. Alguien la revisa despierto.

No es desconfianza en el modelo: es la misma regla que `AGENTS.md` aplica al agente del producto. Un cambio que puede tocar el dinero de alguien espera a una persona.

Incluso bajo la delegación de `#644` descrita en «Quién revisa», todo PR que toque una ruta de `.github/CODEOWNERS` o sea D3–D4 / A3 exige `APPROVE` y fusión explícita de `@vic2099` (respaldado técnicamente por `require_code_owner_review: true` en el ruleset `8202428`). En D4 vuelve a exigirse la segunda persona en cuanto `catalog-info.yaml` deje de declarar `lifecycle: experimental`.

## Equivalencia con los niveles anteriores

Hasta el 2026-09-25 este archivo usaba L1, L2 y L3, y el triage de ese día puso etiquetas `nivel-L*` y `size-*`. La equivalencia aproximada es:

- **L1** → D1 con A1;
- **L2** → D2 con A2;
- **L3** → D3 o más, con A3.

Las etiquetas viejas quedan sin uso nuevo. Las issues de la ruta al MVP (#329) ya llevan `difficulty:*`, `autonomy:*` y `status:*`.
