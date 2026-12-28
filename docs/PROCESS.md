# PROCESS — cómo trabajamos

Este documento describe el flujo real, no uno aspiracional. Si algo aquí no coincide con `CONTRIBUTING.md` o con lo que la CI exige hoy, gana la CI, y este archivo se corrige en el mismo PR.

## El ciclo

```
plan (issues + criterios ejecutables)
  → default orquesta en Kanban / un ejecutor toma UNA issue (status:agent-working)
  → implementa contra src/plan/criteria/<paquete>.ts (si cierra o reabre un paquete)
  → PR contra develop (o claude/next-1-1 para 1.1) con los 9 checks de CI en verde
  → revisión independiente de sedecim-warden[bot] (status check requerido warden/review)
  → auto-merge solo en D1–D2/A1–A2 fuera de CODEOWNERS; APPROVE y merge de @vic2099 en CODEOWNERS y D3–D4/A3
  → merge a develop
  → release se corta de develop y se fusiona a main con un tag (ADR-0008)
  → docs/HISTORY.md se actualiza si el PR cierra un sprint/hito
```

## 1. El plan escribe issues, no código

Una issue describe **qué** debe ser cierto al terminar, con criterios de aceptación verificables — no una lista de archivos a tocar (eso lo decide quien implementa). Usa `.github/ISSUE_TEMPLATE/ticket.md`.

Toda issue pasa por la **Definition of Ready** antes de que alguien la tome. Qué exige está en la plantilla `.github/ISSUE_TEMPLATE/ticket.md`: objetivo, criterios Dado/Cuando/Entonces, impacto en contratos, fuera de alcance, cómo probar y tamaño de menos de ~400 líneas. Lleva además tres etiquetas:

- `difficulty:D1`…`D4`, un puntaje de 5 dimensiones que decide modelo y presupuesto;
- `autonomy:A1`…`A3`, que decide la supervisión;
- un `status:*` (§7).

La rúbrica está en [`docs/ROUTING.md`](ROUTING.md) y el porqué en [ADR-0001](adr/0001-agentic-framework-adoption.md). Las de la ruta al MVP llevan también `ola-N` ([`docs/MVP.md`](MVP.md) §6).

Si la issue proviene de un tramo ya redactado en la secuencia del plan (Vía A o Vía B — ver `docs/HISTORY.md` y los artefactos archivados en `docs/archive/claude-artifacts/`), copia su "por qué aquí" y su dependencia declarada: no los reinventes.

## 2. Un ejecutor implementa UNA issue

Un PR = una issue = un tema. Un PR que arregla tres cosas no se puede revisar ni revertir (`CONTRIBUTING.md`). Rama con nombre propio, nunca `patch-1`.

**Ramas y coexistencia** ([ADR-0008](adr/0008-develop-release-branches.md)): la rama de trabajo nace de `develop` y su PR va contra `develop` (o contra `claude/next-1-1` mientras esté abierto el hito `1.1`). `release` se corta de `develop` y se fusiona a `main` con un tag; `main` no recibe PRs de trabajo. La excepción es un arreglo urgente, que nace del último tag en `hotfix/*` y vuelve a `develop` el mismo día. Para evitar colisiones entre herramientas, cada actor usa su prefijo propio (`wright/*` para Hermes `wright`, `claude/*` para Claude Code Desktop, `feat/*` / `fix/*` / `web/*` para Antigravity y trabajo manual web) y **dos herramientas nunca editan la misma rama simultáneamente**.

Si el cambio cierra un paquete del tablero (`src/plan/criteria/<paquete>.ts`), el criterio (o el nuevo criterio que lo prueba) se añade a `--exigir` en `.github/workflows/ci.yml` **en el mismo commit**. Si lo reabre, se quita ahí mismo y se dice por qué en el cuerpo del PR — la reapertura viaja en el diff, a la vista, nunca en un comentario aparte.

## 3. PR + CI

Las puertas, en el orden en que fallan más barato. `scripts/verify.sh` las corre todas, igual que CI, con una línea por puerta y los logs en `.agent-logs/`; la lista `--exigir` la lee de `ci.yml`:

```bash
npm run typecheck          # tsc --noEmit sobre src/
npm run typecheck:tests    # tsc -p tsconfig.test.json --noEmit
npm test                   # vitest run (unitarias, con cobertura por archivo sobre el motor contable)
npm run lint                # ESLint 10 con información de tipos; advertencias con trinquete (--max-warnings)
npm run plan:status         # el estado del plan no se escribe: se pregunta
npm run test:integration     # necesita Postgres real; corre en CI aparte (aislamiento por inquilino)
```

CI y el ruleset `branch rules` (`id: 8202428`, que protege `develop`, `release`, `main`, `dev`, `uat`, `beta` y temporalmente `claude/next-1-1`) exigen en verde los **9 checks de CI** (**Tipos**, **Pruebas unitarias**, **Integración contra Postgres**, **Aislamiento por inquilino**, **Estado del plan**, **Lint**, **Commit subjects**, **Branch flow** y **Ensayo de restauración**) más el status check requerido **`warden/review`** emitido por `sedecim-warden[bot]` (App `6425894`), además de `require_code_owner_review: true` para las rutas listadas en `.github/CODEOWNERS`. Un rojo se arregla, no se explica en un comentario (`CONTRIBUTING.md`).

**Los archivos del idioma se fusionan solos** (MNE-001-818, #311). Dos PRs que bajan el español de archivos distintos y corren `language:status -- --tighten` y `--write` ya no chocan en `docs/language-baseline.json`, `docs/language.md` ni `docs/language.es.md` con la fusión de tres vías de GitHub, sin driver ni configuración local: un carril contado por archivo no guarda total (su techo es la suma de sus suelos), el bloque publicado no imprime cifras que muevan esas corridas, y el `source_sha` de la gemela se calcula sin el bloque generado. Siguen chocando, y es a propósito, dos PRs que bajan el **mismo** archivo (o dos archivos vecinos en el desglose) y cualquier línea escrita a mano; `--check` sigue en rojo ante un bloque o un sello viejos.

## 4. Revisión independiente con `sedecim-warden[bot]` y retiro de Witness

Witness (`witness-vic[bot]`, App `4789054`, el workflow `witness-triage.yml` deshabilitado desde el 2026-11-16 y las etiquetas `witness:*`) queda **retirado definitivamente**. Ningún agente espera etiquetas `witness:*` ni un dictamen de Witness para avanzar.

La separación de funciones en `Accounting` se apoya en dos GitHub Apps con identidades distintas y sin bypass:

- **Implementación (`sedecim-wright[bot]`, App `6425867`, perfil `wright`):** abre PRs con etiqueta `agent-authored` (`contents: write`, `pull_requests: write`, `issues: write`, **sin `workflows: write`**, **sin `administration`**, **sin bypass**). Nunca aprueba ni fusiona su propio trabajo.
- **Revisión independiente (`sedecim-warden[bot]`, App `6425894`, perfil `warden`):** estrictamente **solo lectura de código** (`contents: read`, `pull_requests: write`, `statuses: write`, `security_events: read`). Verifica diff completo, HEAD SHA exacto, CI verde, invariantes de `AGENTS.md` y contratos; emite review formal en GitHub (`APPROVE` / `REQUEST_CHANGES`) y publica el status check obligatorio **`warden/review`** (fijado a `integration_id: 6425894`).

Reglas de fusión y rutas reservadas (`docs/ROUTING.md`, «Quién revisa»):

- **Auto-merge acotado (política 1A):** sólo está permitido en PRs **D1–D2 / A1–A2** que **no toquen rutas de `.github/CODEOWNERS`**, una vez en verde los 9 checks de CI y `warden/review`.
- **Revisión y fusión humana obligatoria:** todo PR que toque una ruta listada en `.github/CODEOWNERS` o sea **D3–D4 / A3** exige `APPROVE` explícito y fusión de `@vic2099` (`require_code_owner_review: true` + `dismiss_stale_reviews_on_push: true`).
- **Migraciones bajo `CODEOWNERS` (política 2A):** toda migración en `/src/database/migrations/` —aditiva o destructiva— permanece en `.github/CODEOWNERS` y exige `APPROVE` de `@vic2099` en GitHub (superando la propuesta previa de delegación de migraciones aditivas de `#1281`).

## 5. Si el plan está mal: comentar y PARAR

Si al implementar descubres que la issue pide algo que el código ya no necesita, que contradice un invariante de `AGENTS.md`, o que su "por qué" ya no es cierto (verifícalo contra el árbol real, no contra la memoria de un artefacto viejo — ver la lección de `docs/HISTORY.md` sobre las Sprint 1/2/3 que el propio Plan de cierre citaba con hashes de commit que ya no existen en `main`): **comenta la issue explicando qué encontraste y detente.** No la reinterpretes en silencio ni la cierres sin decirlo. Quien mantiene el plan decide si la issue se reescribe, se cierra sin implementar, o se confirma tal cual.

## 6. Historia

Cuando un PR cierra el último ítem de un sprint (milestone), añade su fila a `docs/HISTORY.md` y cierra el milestone. No se reescribe el pasado: un sprint cerrado con deuda conocida se documenta con esa deuda, no se retoca para parecer limpio.

## 7. Estados de una issue, y la capacidad de quien revisa

Una issue está en **un solo** estado, que es su etiqueta `status:*`. En la operación con Hermes, **`default`** orquesta el tablero Kanban `mnemosine` (`default` → `wright` → `warden`) y refleja cada transición en las etiquetas `status:*` de GitHub Issues (con comentario `[claim]` al tomar `status:agent-working`), de modo que GitHub sea la fuente única de verdad compartida con Claude Code Desktop (`claude/*`) y Antigravity (`feat/*`). Si una issue tiene `status:agent-working` con actividad `< 24 h`, ninguna otra herramienta la toma.

| Estado | Etiqueta | Quién la pone | Sale cuando |
|---|---|---|---|
| Triage | `status:triage` | Quien la abre (la plantilla la trae) | Cumple la DoR y está clasificada; en D3–D4, un humano comenta `/confirmar` |
| Aclaración | `status:needs-clarification` | Quien encuentra la pregunta, escrita en la issue con su destinatario | El dueño contesta en la issue |
| Lista | `status:agent-ready` | Triage (D1–D2) o el humano que confirma (D3–D4) | Alguien la toma |
| En trabajo | `status:agent-working` | Quien la toma. Es un candado: dos agentes no toman la misma | Abre el PR. Tras 24 h sin actividad, vuelve a Lista |
| Revisión de plan | `status:plan-review` | El agente, en A2 y A3, con su plan escrito en la issue | Un humano comenta `/aprobar-plan` |
| En revisión | `status:in-review` | Quien abre el PR con CI en verde | Se fusiona (`Closes #n` cierra la issue) o se piden cambios |
| Cambios pedidos | `status:changes-requested` | Quien revisa (`sedecim-warden[bot]` o `@vic2099`) | El autor responde cada comentario con un commit o una justificación |
| Escalada | `status:escalated` | El agente, al agotar su tope o tras 3 fallas (`docs/ROUTING.md`) | Un humano decide en un día hábil |
| Bloqueada | `status:blocked` | Cualquiera, nombrando lo que bloquea | Se cierra lo que bloqueaba |

Bajo la delegación del dueño del 2026-11-16 (`#644`) y el esquema de identidades separadas (`#1823`), `default` (con autorización trazada de Victor) o el coordinador autorizado pueden comentar `/confirmar` y `/aprobar-plan` fuera de rutas críticas; pero **ninguna ruta listada en `.github/CODEOWNERS`** —incluidas `/src/database/migrations/`, `/src/database/rls-policies.sql`, `/scripts/provision-roles.sql`, `/src/ai/floor.ts`, `/src/services/fiscal-credentials/`, `/src/services/vault/`, `/.github/workflows/`, `/.github/CODEOWNERS`, `/docs/ROUTING.md` y `/AGENTS.md`— queda delegada, y GitHub exige técnicamente `APPROVE` de `@vic2099` antes de fusionar. El detalle está en «Quién revisa» en [`docs/ROUTING.md`](ROUTING.md).

**Capacidad de revisión.** Los agentes producen PRs más rápido de lo que una persona los revisa. Sin límite, la cola crece y los PRs acaban aprobándose sin leerse. Por eso:

- como máximo **2 PRs de agente abiertos por revisor humano activo**; al llegar al límite no se toma trabajo nuevo;
- la primera revisión llega en 1 día hábil para D1–D2 y en 2 para D3;
- un PR de más de 400 líneas se puede rechazar sin revisarlo;
- un PR sin actividad humana en 5 días hábiles se cierra con un checkpoint y su issue vuelve a Lista.

**Categorías en la revisión.** Cada comentario humano en un PR de agente empieza con una:

- `[estilo]`, `[arquitectura]`, `[regla-de-negocio]`, `[pruebas]`, `[seguridad]` o `[contexto-faltante]`.

Lo que se repite 3 veces o más en un mes se convierte en algo, en este orden de preferencia: un check de CI, un ejemplo de referencia, una aclaración en `SCOPE.md` y, sólo al final, una regla en `AGENTS.md`. Una regla escrita consume contexto en cada sesión; un check, no.

## Mensajes de commit

Con el código del tramo cuando exista (ver `CONTRIBUTING.md` para ejemplos). El cuerpo explica el **porqué**, no el diff.

El idioma **es inglés desde I22** del epic [#141](https://github.com/sedecim-com/Accounting/issues/141) — entregado, no pendiente. Rige por la **fecha de autor** del commit, contra el corte que declara `scripts/language/commit-subjects.ts`; lo anterior a ese corte **no se reescribe**: un mensaje de commit es registro, y el registro no se retoca. El PR lo comprueba con el job `Commit subjects`, que juzga los commits propios del PR y su título.

## Frescura del corpus normativo

El corpus de normas del agente (`src/ai/docs/ifrs-registry.json`) lleva un `verified_at`: la fecha en que alguien lo contrastó con las fuentes vigentes. Una norma vigente se nos pasó porque nada avisaba de que esa fecha envejecía.

- **Plazo máximo (N): 6 meses.** Decidido por el dueño el 2026-09-30 (#133, MNE-001-123). La prueba de frescura de `tests/ai/niif-registry.spec.ts` lee este valor de la última línea de esta sección y se pone en rojo cuando `verified_at` es más viejo, o está en el futuro. Depende del calendario (`new Date()`): se pondrá en rojo solo, a propósito, al cumplirse el plazo.
- **Qué hacer cuando se pone en rojo:** revisar NIF y leyes del corpus contra su fuente vigente y actualizar `verified_at`, con los pasos de `docs/RUNBOOK.md` («Renovación semestral del corpus normativo», MNE-001-149). No subas la fecha sin revisar: es la mentira que la prueba existe para evitar.

FRESHNESS_MAX_MONTHS: 6
