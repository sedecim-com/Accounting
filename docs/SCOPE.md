# SCOPE — qué es mnemosyne, para quién, y qué no es

> Documento vivo. Si esta página y la [Issue de scope pineada](../../issues) (label `scope`) discrepan, gana este archivo, y la Issue se actualiza en el mismo PR que lo cambie.

## TL;DR

- **Qué es:** contabilidad de partida doble sobre PostgreSQL, operada desde la terminal (`mnemosyne`), con un agente de IA que **propone y nunca dispone**.
- **Para quién:** un despacho contable mexicano con varios clientes. México completo; Estados Unidos, parcial.
- **Lo que no se negocia:** los siete invariantes de [`AGENTS.md`](../AGENTS.md). La IA no escribe el mayor, las consultas llevan alcance, los `UPDATE` van guardados y el criterio contable se declara en el panel.
- **Superficies:** el CLI, que es el producto, y REST (`/v1`). Comparten `src/services/`.
- **El MVP:** el mes de una PyME, de punta a punta. Ver [`docs/MVP.md`](MVP.md) y la issue [#329](https://github.com/sedecim-com/Accounting/issues/329).
- **El objetivo:** un sistema contable CLI completo y multijurisdicción, nativo para IA, con núcleo contable, módulos de nómina y cumplimiento NIF y NIIF. Lo dictó el owner el 2026-11-13; qué significa «completo» y con qué se mide está en [PRD-003](prd/PRD-003-producto-completo.md), aprobado el 2026-12-12.
- **El estado no se escribe:** se pregunta con `npm run plan:status` y `npm run catalogo:estado`.
- **Dónde está el código:** [`docs/REPO_MAP.md`](REPO_MAP.md).
- **Cómo se trabaja con agentes:** [ADR-0001](adr/0001-agentic-framework-adoption.md), [`docs/ROUTING.md`](ROUTING.md) y [`docs/PROCESS.md`](PROCESS.md).
- **Firmado por el owner el 2026-09-30** ([#337](https://github.com/sedecim-com/Accounting/issues/337)): las secciones que un agente pre-llenó como `[inferido]` están confirmadas, y las preguntas abiertas de la entrevista, contestadas abajo.

## Visión

Un sistema contable **internacional, AI-first y operado desde la terminal**, con un agente de IA que **propone y nunca dispone**. Lleva partida doble sobre PostgreSQL — catálogo, pólizas, clientes y proveedores, bancos, periodos, reportes — y opera de forma automática al recibir la información de las fuentes definidas para cada jurisdicción (CFDI del SAT, estados de cuenta, nómina), cumpliendo las normas contables generales (NIF, US GAAP, IFRS/NIIF) — salvo que el agente aún no tiene corpus US GAAP: para una entidad con libros US GAAP lo dice, no cita NIF como fundamento y pregunta (MNE-001-993, hasta MNE-001-355 a 360) — y las particulares de cada país **dentro del motor, no encima de él**.

Empieza por **México y Estados Unidos**. México es la jurisdicción de origen y la más completa (CFDI 4.0, catálogos del SAT, IVA sobre base de flujo, nómina LFT/LSS); Estados Unidos tiene hoy la nómina federal y estatal —con tablas por corregir— y poco más. El diseño hace de cada jurisdicción un **paquete configurable** sobre un motor común, con un panel que permite ajustar sus diferencias ([`docs/jurisdicciones.md`](jurisdicciones.md)); en el código esa frontera todavía no existe (ver «El objetivo»). El inventario verificado de qué motor existe para cada país está en [docs/investigacion/2026-09-06-normas-y-motores/motores-inventario.md](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores/motores-inventario.md).

## El problema

Un despacho contable mexicano lleva varios clientes en la misma instalación. Cada CFDI que entra debe clasificarse, contabilizarse y, en varios casos, esperar a su REP antes de que el IVA se cause o se acredite. Un agente de IA puede acelerar la clasificación y la captura — pero un agente que puede escribir directamente al mayor es un riesgo de control interno, no una ayuda. mnemosyne resuelve esto separando **quién decide** de **quién escribe**.

## Para quién es

- Un despacho contable mexicano con varios clientes (multi-inquilino).
- Un contador independiente que lleva los suyos.
- El despacho o la PyME que lleva entidades en México **y** en Estados Unidos desde la misma instalación — con la salvedad de que la jurisdicción estadounidense está en el estado que declara el inventario de motores, no en el que sugiere el esquema, y de que la 1.0 no promete su nómina ni sus impuestos: salen a partir de la 1.1.
- En ambos casos, alguien que **ya sabe contabilidad**: el CLI propone una póliza y espera que un humano la juzgue; no explica qué es una póliza.

No es, hoy, un producto para quien no sabe contabilidad ni para quien nunca ha visto una terminal. Desde `W0–W1` existe un **tablero de sólo lectura** en el navegador —la cartera del despacho y la vista de una entidad—, que no sustituye al CLI: no escribe nada. Ver `docs/wiki/El-tablero-grafico.md` para lo que es y lo que falta, y la Vía B de la secuencia (§1) para el resto del plan.

## Qué lo distingue

**La IA nunca postea el mayor ni toca un sistema externo por su cuenta.** Propone en dos tiempos — `ai_drafts` para los asientos, `ai_external_ops` para todo lo que sale al mundo (timbrar, enviar, pagar) — y una persona aprueba. La aprobación es un registro con integridad (atado al hash de lo que el revisor vio), no una bandera.

Los límites que gobiernan esto viven en código — `src/ai/floor.ts` — y se combinan **sólo con `Math.min`**: ninguna configuración, política guardada, ni bandera futura de "aprobar siempre" puede subirlos. Ver los siete invariantes en [`CONTRIBUTING.md`](../CONTRIBUTING.md) y su versión-contrato en [`AGENTS.md`](../AGENTS.md).

## Stack (verificado, no memorizado — vuelve a correr esto si dudas)

```bash
node -e "const p=require('./package.json'); console.log(p.name, p.version, p.engines)"
```

- **Runtime**: Node ≥ 22.12 (`engines` en `package.json`; es lo que exige vitest 5), TypeScript 6 (el 7 espera a typescript-eslint: [ADR-0005](adr/0005-typescript-6-until-typescript-eslint-supports-7.md)), `tsx` para ejecución directa.
- **Base de datos**: PostgreSQL 15, con Row-Level Security como perímetro multi-inquilino (no un filtro en la capa de aplicación).
- **Superficies**: CLI (`src/cli/`, comando `mnemosyne`) y REST (`src/api/rest/`, Express). Hubo una tercera, GraphQL con Apollo Server, apagada tras una bandera y sin un solo consumidor: se **retiró** en T14b ([#101](https://github.com/sedecim-com/Accounting/issues/101)). Una superficie que nadie ejerce no se blinda, se quita — y mientras existía, el criterio que la vigilaba se ponía verde con sólo mudar su montaje de archivo.
- **Pruebas**: Vitest (unitarias + integración contra Postgres real), con umbrales de cobertura **por archivo** sobre el motor contable (`vitest.config.ts`) que sólo pueden endurecerse, nunca aflojarse.
- **El plan mismo es código**: `src/plan/criterios.ts` reúne los criterios ejecutables, escritos en un archivo por paquete bajo `src/plan/criteria/`, y `npm run plan:status` los evalúa contra el árbol real. **Este archivo no lleva la cuenta a propósito** — una cifra escrita aquí envejece en silencio, y ya lo hizo: decía «~130» cuando el comando respondía 179. Pregúntaselo al comando. Ver `docs/PROCESS.md`.

## Qué SÍ hace hoy (verificar, no citar de memoria)

```bash
npm run catalogo:estado   # cuántos comandos responde el binario, de cuántos declarados
npm run plan:status       # qué paquetes de trabajo tienen todos sus criterios en verde
```

Un resumen de alto nivel, agrupado por área del oficio (catálogo y asiento, banco y tesorería, clientes y cobranza, proveedores y pagos, lo fiscal mexicano, el agente, informes, activos y diferidos, puesta en marcha) vive en el artefacto **Brechas de usabilidad de mnemosyne**, archivado en [docs/archive/claude-artifacts/brechas-de-usabilidad.html](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/archive/claude-artifacts/brechas-de-usabilidad.html).

## El MVP

**Un despacho lleva, desde el CLI y con cifras correctas, el ciclo mensual completo de un cliente PyME mexicano:**

- el alta y la migración desde su sistema anterior;
- los CFDI hasta el mayor, con el agente proponiendo y una persona aprobando, o sin agente; con la e.firma del cliente, el sistema los descarga del SAT y sabe cuáles faltan y cuáles se cancelaron;
- CxC y CxP;
- banco y conciliación;
- la nómina básica;
- el cierre;
- los estados financieros;
- el Anexo 24, sellado con la e.firma si el despacho lo declara, la DIOT y el papel de trabajo de IVA e ISR;
- con aislamiento y respaldo probados.

Su prueba de aceptación es un criterio ▶ que recorre ese mes entero ([#311](https://github.com/sedecim-com/Accounting/issues/311)).

La definición completa, lo que queda fuera, la línea de trabajo por olas y las decisiones pendientes están en [`docs/MVP.md`](MVP.md). La lista viva de issues está en la issue de seguimiento [#329](https://github.com/sedecim-com/Accounting/issues/329).

El MVP se entrega como la versión 1.0. Queda fuera de ella lo que sigue, y el hito de cada issue dice en qué versión entra:

- el timbrado y la cancelación con PAC, que son de la 1.1 ([#105](https://github.com/sedecim-com/Accounting/issues/105)); más proveedores, en la 1.2;
- la nómina y los impuestos de Estados Unidos: la 1.1 corrige lo que ya existe, y la 1.2 trae el año completo (941, 940, W-2, 1099, impuesto sobre ventas y estados financieros según ASC). Lo que ya está en el código se queda, sin promesa;
- una interfaz gráfica para operar, que no tiene versión asignada;
- los canales de mensajería, que son de la 1.2 ([#116](https://github.com/sedecim-com/Accounting/issues/116));
- el renombrado interno al inglés: archivos y símbolos en la 1.1; datos guardados, contratos y esquema en la 1.2 ([#141](https://github.com/sedecim-com/Accounting/issues/141));
- la terminal como servicio remoto ([#952](https://github.com/sedecim-com/Accounting/issues/952)): la primera entrega en la 1.1, la segunda en la 1.2;
- el despliegue en la plataforma Sedecim ([#371](https://github.com/sedecim-com/Accounting/issues/371), [#372](https://github.com/sedecim-com/Accounting/issues/372) y [#379](https://github.com/sedecim-com/Accounting/issues/379)), que es de la 1.2;
- el publicador de cifras públicas (1.1, [#251](https://github.com/sedecim-com/Accounting/issues/251)) y la constancia NOM-151 (1.2, [#374](https://github.com/sedecim-com/Accounting/issues/374)), según el [ADR-0009](adr/0009-retire-the-simulated-attestation.md);
- presentar ante el SAT: la contabilidad electrónica, la DIOT y las declaraciones se suben en el portal, igual que el buzón tributario, la opinión de cumplimiento y la constancia se consultan ahí. El SAT no ofrece un servicio web público para eso, y este sistema no raspa el portal.

La e.firma **sí** se usa dentro del MVP para descargar del SAT y para sellar el Anexo 24, por decisión del dueño del 2026-09-28 (#312, MNE-001-140), que reemplazó la del 2026-09-26.

## El objetivo

El MVP es el primer hito, no el producto. El objetivo lo dictó el owner el 2026-11-13:

> un sistema contable CLI completo y multijurisdicción nativo para IA que tenga un core contable y módulos de cálculo de nóminas y cumplimiento de las reglas contables NIF y NIIF

Son siete dimensiones: núcleo contable, multijurisdicción, nómina, NIF, NIIF, CLI completo y nativo para IA. Cada una se mide con un instrumento, no con este párrafo. Qué quiere decir «completo» en cada una, sus requisitos y las decisiones del owner están en [PRD-003](prd/PRD-003-producto-completo.md), aprobado el 2026-12-12 en su versión 0.2. La foto del árbol contra el objetivo, con su evidencia, es [docs/auditorias/2026-11-13-contra-el-objetivo/](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-11-13-contra-el-objetivo/README.md).

Lo que esa revisión deja dicho, para no confundir la visión con el estado:

- **Multijurisdicción todavía no es una propiedad del motor.** El código conoce dos países (`JurisdictionCode = 'MX' | 'US'`), y el paquete por país de [`docs/jurisdicciones.md`](jurisdicciones.md) no existe como frontera.
- **NIIF es hoy conocimiento del agente, no comportamiento.** Ninguna puerta crea una entidad `ifrs`, y ningún motor de medición ni de presentación lee la norma de la entidad: hoy la norma sólo decide, junto con el país, si la entidad recibe el estrato fiscal mexicano.
- **NIF vive dentro de los motores, sin módulo.** Faltan el estado de cambios en el capital, la estructura del estado de resultado integral, los impuestos a la utilidad y las revelaciones.
- **La nómina calcula impuestos sobre importes tecleados:** corre de punta a punta desde la terminal, pero el sueldo del periodo lo captura una persona.

## No-goals (declarados, no accidentales)

- **No es un ERP genérico ni un motor «sin país».** No hay módulos fuera de la contabilidad y su cumplimiento —salvo el presupuesto por cuenta y periodo con su variación contra lo real, que lee el mayor y nunca lo escribe (enmienda del 12 dic 2026, decisión del dueño Q17); los pronósticos y los escenarios siguen fuera—, y la internacionalización se hace por **paquetes de jurisdicción** sobre un motor común (`docs/jurisdicciones.md`): catálogo fiscal, calendario, parámetros legales con vigencia, formatos y corpus del agente por país — nunca aflojando las reglas del motor a un común denominador sin normas. Hoy esa frontera es diseño, no código: hay dos países cableados —México, profundo; Estados Unidos, la nómina y poco más—, y construir el paquete es el requisito RF-10 de [PRD-003](prd/PRD-003-producto-completo.md). Sigue vigente la decisión «¿es el sistema contable del despacho, o el motor auditable que se conecta al que ya tienen?» del archivo de Brechas de usabilidad, §5.
- **La ley no se decide y el criterio no se legisla.** Lo que fija la ley (tasas, topes, tablas) va a una tabla con vigencia y fuente oficial; lo que decide el despacho va al panel de políticas con su lector; ninguno de los dos va al prompt ni al chat (`docs/jurisdicciones.md` §2).
- **No timbra ni cancela CFDI todavía.** Cuatro adaptadores de PAC están precargados (Finkok, SW Sapien, Edicom, Sovos/Reachcore) pero no hay hoja de CLI que los use. Es trabajo de la 1.1 ([#105](https://github.com/sedecim-com/Accounting/issues/105)); mientras tanto, el cliente emite los CFDI en su sistema y aquí se ingieren.
- **No tiene interfaz gráfica para operar.** El producto es el CLI. `W0–W1` entregó un tablero de **lectura** en el navegador, detrás de un gateway que sólo sostiene la sesión y reenvía lecturas (GET y HEAD) a `/v1`: la cartera del despacho y una vista de entidad. Desde el navegador no se postea, no se sella y no se cierra nada; el panel de pendientes y la revisión de borradores con el CFDI al lado siguen sin existir.
- **La IA no decide criterio contable.** Una bifurcación entre dos tratamientos legítimos va al panel de políticas (`src/services/policy/`), nunca al prompt ni al chat.

## Interacciones

| Dirección | Contrato | Contraparte | Criticidad |
|---|---|---|---|
| Expone | CLI `mnemosyne`, su superficie medida por `catalogo:estado` y `ux-status` | El contador | Alta: es el producto |
| Expone | API REST `/v1`, generada y verificada en `docs/openapi.json` | El tablero (PR #249) y las integraciones del despacho | Media |
| Expone | Cifras públicas `/public/v1` | Terceros verificadores | Baja: apagada por omisión |
| Produce | XML del Anexo 24 (catálogo, balanza y pólizas; sellado con la e.firma bajo `sellar_con_custodia`, #442), DIOT y cédula de cotejo de cuotas del IMSS y del INFONAVIT, que el SUA no importa (su archivo de importación es de la 1.1, [#1447](https://github.com/sedecim-com/Accounting/issues/1447)). El CFDI de nómina sale con el timbrado, en la 1.1 | SAT e IMSS, por medio del contribuyente, que presenta | Alta: un formato mal hecho se descubre al ser rechazado |
| Consume | CFDI 4.0 (XML) y estados de cuenta (CSV, MT940, camt053) | El SAT y los bancos, a través del cliente | Alta |
| Consume | Movimientos bancarios de sólo lectura por un agregador, para la cuenta en que el despacho lo active y con el consentimiento versionado del cliente (enmienda del 12 dic 2026, decisión del dueño Q17) | Un agregador con contrato, elegido por un ADR que firma el dueño | Media: el estado de cuenta por archivo sigue siendo el camino; el feed no mueve dinero, y nada se postea ni se concilia sin una persona |
| Consume | Servicio web de descarga masiva del SAT, autenticado con la e.firma de la bóveda (#439, #440, #441) | El SAT | Alta: sin él no hay completitud automática; el censo por ZIP del portal es el respaldo |
| Consume | Proveedores de modelo (Anthropic y compatibles con OpenAI) | Terceros | Media: hay camino manual sin modelo (#319) |
| Consume | PAC de timbrado (adaptadores precargados, sin hoja) | Terceros con contrato | Fuera de la 1.0; es de la 1.1 |
| Lee y escribe | Contalink: lee para migrar y comparar balanza; escribe sólo por la cola revisada `ai_external_ops` | Sistema contable externo | Media: `accounting-manager` escribe las comisiones de Grupo Promessa en su compañía; este repo no escribe en una compañía que ya tiene escritor (ADR-0004, #357) |
| Ninguna | Ningún contrato con otro repo de Sedecim. `accounting-manager` convive: contabiliza las comisiones de Grupo Promessa, con un solo escritor por compañía de Contalink (ADR-0004) | Plataforma Sedecim (`docs/platform/inventory.md`) | — |

## Datos y clasificación

- **Datos financieros de terceros:** el mayor, los auxiliares y los CFDI de cada cliente del despacho. La fuente de verdad es el mayor: los informes se derivan, no se guardan aparte.
- **Datos personales:**
  - RFC y domicilio fiscal de clientes y proveedores;
  - de los empleados, en nómina: RFC, CURP, NSS, SSN, cuenta bancaria y sueldo. Cuáles van cifrados lo dice «Retención y cifrado»;
  - las credenciales fiscales (e.firma, CSD), que van cifradas en `src/services/vault/` y `src/services/fiscal-credentials/` con consentimiento versionado;
  - el acceso bancario que el cliente concede al agregador, o el token que de él se deriva, con el mismo trato que la e.firma: cifrado en la bóveda y con consentimiento versionado (enmienda del 12 dic 2026, decisión del dueño Q17).
- **Aislamiento:** por inquilino con RLS en Postgres, y por entidad en el SQL (invariante 4).
- **Regulación que aplica** (confirmada el 2026-09-30, #337):
  - LFPDPPP, por los datos personales;
  - CFF, por la conservación de la contabilidad y la contabilidad electrónica (Anexo 24);
  - LISR, LIVA, LSS e INFONAVIT, por los cálculos;
  - LFT, por la nómina y las horas extra;
  - las NIF del CINIF, como norma contable.
- **Retención y cifrado** (decisión del owner, 2026-09-30):
  - la contabilidad y los CFDI se conservan 5 años desde la última declaración relacionada (CFF, art. 30), y no se borran antes;
  - las credenciales fiscales van cifradas en reposo, en la bóveda;
  - de la nómina van cifrados en reposo el SSN y la cuenta bancaria del empleado. **Su RFC, su CURP, su NSS y su sueldo no:** en la 1.0 se guardan legibles en la base, protegidos por el aislamiento y los permisos. Cifrar el RFC, la CURP y el NSS es de la 1.1 (MNE-001-1257; enmienda del 23 dic 2026, decisión del dueño);
  - la terminal enseña sólo los tres últimos caracteres del RFC, la CURP y el NSS, y así quedan en la bitácora cuando se editan; en un alta por la API, la bitácora los tapa. La API los entrega enteros a quien tiene permiso de leer la nómina;
  - el acceso bancario del agregador va cifrado en reposo, y se revoca y se borra cuando el cliente retira su consentimiento o deja el despacho (enmienda del 12 dic 2026, decisión del dueño Q17);
  - la PII se suprime al terminar la relación y su plazo legal (LFPDPPP);
  - los respaldos y las exportaciones van cifrados con la llave de respaldos de la instalación.

## Reglas de negocio invariantes

Las cinco que un cambio no debe romper jamás. Cada una tiene criterios en `src/plan/criteria/`.

1. **Partida doble cuadrada, y el mayor inviolable:** un asiento posteado no se edita, se revierte (migración 041 y paquete E1.2).
2. **Nadie más que `posting.ts` escribe el mayor, y la IA no escribe:** propone en `ai_drafts` y una persona aprueba (invariante 1).
3. **Un periodo cerrado no cambia sin reabrirse,** y la reapertura se propaga a los saldos iniciales siguientes (#99).
4. **El IVA se causa y se acredita sobre flujo:** PPD con su REP, y el IVA pendiente hasta el pago.
5. **Cada cifra que sale** (informes, XML al SAT, cédula de cotejo de cuotas) **sale de una sola capa de consulta** y coincide con el mayor (E4.2, X0).

## Zonas sensibles, que requieren revisión humana

- Las rutas con dueño reforzado de `.github/CODEOWNERS`:
  - migraciones;
  - `rls-policies.sql`;
  - `src/ai/floor.ts`;
  - `fiscal-credentials/` y `vault/`;
  - los workflows.
- `src/services/accounting/posting.ts` y el cierre (`period-close.ts`, `closing-conductor.ts`).
- Los generadores de entregables al SAT y al IMSS (`src/services/sat/`, `src/services/payroll/mx/`).
- El panel de políticas (`src/services/policy/`): cada clave nueva es una decisión contable del despacho.
- El adaptador del agregador bancario (`src/services/integrations/`) y el consentimiento que lo habilita (enmienda del 12 dic 2026, decisión del dueño Q17).

## Operación

- **Despliegue:** no hay un entorno de producción declarado en el repo. Hoy se instala en el equipo del despacho y se opera con el CLI ([`docs/wiki/Puesta-en-marcha.md`](wiki/Puesta-en-marcha.md)).
- **Ramas:** `feature → develop → release → main`, con un tag en cada fusión a `main` ([ADR-0008](adr/0008-develop-release-branches.md), #333). El owner hizo de `develop` la rama por omisión el 2026-11-15, y una misma regla del repositorio protege `develop`, `release` y `main`: PR obligatorio sin aprobaciones requeridas, los cinco checks de CI en verde, y ni borrado ni `push --force`, salvo para los administradores de la organización, que pueden saltarla siempre (`gh api repos/sedecim-com/Accounting/rules/branches/develop` y `gh api repos/sedecim-com/Accounting/rulesets/8202428`). Al 2026-11-16 todavía no hay un primer corte: `release` está en `origin` y apunta, como `main`, a `711ad88` (#511); `main` no recibe nada desde entonces, y no hay tags (`git ls-remote --symref origin`). Ejecutar lo que queda no es una decisión abierta, es una acción del owner: ese primer corte, `release` desde `develop` y su fusión a `main` con un tag ([PRD-003](prd/PRD-003-producto-completo.md) §8). Lo que sí sigue abierto es cómo se concilian esas ramas con el despliegue de la plataforma (#372).
- **Salud:** `mnemosyne doctor`, y en REST `/health` y `/ready`.
- **Respaldo:** `mnemosyne backup create|verify --restore|restore`. CI ensaya la restauración en cada corrida.
- **Rollback de código:** revertir el PR. Para el esquema, una migración nueva; nunca se edita una aplicada.
- **SLO** (decisión del owner, 2026-09-30):
  - 99.5 % de disponibilidad en horario laboral (lunes a sábado, de 8 a 20 h, hora de la Ciudad de México);
  - el CLI de lectura responde en menos de 2 s al p95;
  - la API `/v1` responde en menos de 500 ms al p95;
  - el cierre de mes no tiene límite de tiempo.

## Deuda conocida

- Los paquetes en rojo de `npm run plan:status`.
- Las issues `via-a`, de lo que ya está mal: la lista y su orden están en #329.
- `docs/criterios-minimos.json`, `SIN_ESPEJO_MAXIMO` de `tests/plan/mutacion.spec.ts` y el `--exigir` de `ci.yml`: cifras a mano en las que todavía pueden chocar dos PRs (#356). Los espejos y las anclas ya no: van en un censo generado, `src/plan/mutation-census.txt` (`npm run mutation:census`), y el tablero va en un archivo por paquete (#294).
- Los archivos de 1 000 líneas o más que lista `docs/REPO_MAP.md`: se buscan y se leen por rangos.

## Preguntas abiertas (dueño · fecha)

| Pregunta | Dueño | Fecha |
|---|---|---|
| Las decisiones pendientes de la ruta al MVP (`status:needs-clarification`) | @vic2099 | ver #329 |

## Preguntas contestadas

| Pregunta | Respuesta | Dueño | Fecha |
|---|---|---|---|
| ¿Qué SLO de disponibilidad y latencia tiene una instalación de despacho? | 99.5 % en horario laboral (L–S, 8–20 h, CDMX); CLI de lectura p95 < 2 s; API `/v1` p95 < 500 ms; cierre de mes sin límite. Ver «Operación» | @vic2099 | 2026-09-30 |
| ¿Qué retención y qué cifrado en reposo se exigen por dato (CFF, LFPDPPP)? | Contabilidad y CFDI, 5 años desde la última declaración relacionada (CFF art. 30), sin borrado antes; credenciales fiscales, SSN y cuenta bancaria del empleado cifrados en reposo, y desde la 1.1 también su RFC, su CURP y su NSS; la PII se suprime al terminar la relación y su plazo legal (LFPDPPP); respaldos cifrados. Ver «Datos y clasificación» | @vic2099 | 2026-09-30 y 2026-12-23 |
| ¿Qué carpetas no debe tocar nunca un agente, además de las de `CODEOWNERS`? | Ninguna. Las de `CODEOWNERS` tampoco están prohibidas: piden la revisión del owner | @vic2099 | 2026-09-30 |
| ¿Se adelantan `develop` y `release` (#333) para llegar a N1, o la plataforma registra una excepción para repos sin despliegue? | Se crean: existen en `origin` desde el 2026-09-30, creadas desde `main` en `70acac8`. El flujo es [ADR-0008](adr/0008-develop-release-branches.md). **Al 2026-11-16:** `develop` es la rama por omisión y recibe el trabajo, y `release` vuelve a estar en `origin`, en el commit de `main` y todavía sin un primer corte (ver «Operación», Ramas) | @vic2099 | 2026-09-30 |
| ¿Entra la región fronteriza, con IVA al 8 %? | Sí, mientras rija su decreto: hasta el 31 de diciembre de 2026, salvo que el DOF publique una prórroga. La entidad declara su región con fecha y evidencia, la DIOT usa las casillas de esa región, y un CFDI al 8 % fechado después se niega hasta que se cargue la prórroga. La retención del flete terrestre al 8 % queda como aviso, porque el texto legal no fija si es 4 % o 2 % (MNE-001-922, [#1465](https://github.com/sedecim-com/Accounting/issues/1465)) | @vic2099 | 2026-12-12 |
| ¿Qué espera la 1.0 y qué pasa a la 1.1 y la 1.2? | La 1.0 conserva lo que daría una cifra equivocada, un archivo que la autoridad rechazaría o un deber legal sin cumplir, el mes de [`docs/MVP.md`](MVP.md) §1 y la mecánica de la liberación. Lo demás sigue el hito de su issue; el timbrado y, desde el 17 de diciembre, la nómina y los impuestos de Estados Unidos salen de la 1.0 (#1289, #1364) | @vic2099 | 2026-12-12 y 2026-12-17 |
| ¿Qué pasa con la atestación en blockchain y los pagos simulados? | Se retiran; las tablas se quedan. Un sello se ancla sólo con la constancia NOM-151 ([ADR-0009](adr/0009-retire-the-simulated-attestation.md)) | @vic2099 | 2026-11-17 y 2026-12-12 |
| ¿Entran un feed bancario de sólo lectura por un agregador y el presupuesto con su variación contra lo real? | Sí, los dos, por enmienda del alcance: el feed sólo lee, con el consentimiento versionado del cliente y un proveedor que elige un ADR; el presupuesto lee el mayor y nunca lo escribe, y los pronósticos siguen fuera. Ver «No-goals», «Interacciones» y «Datos y clasificación» | @vic2099 | 2026-12-12 |

## Riesgos conocidos

- **Concentración de conocimiento.** El diseño (criterios ejecutables, el panel de políticas, los invariantes de `AGENTS.md`) vive mayormente en la cabeza de quien lo escribió y en los documentos que este PR crea; sin `docs/HISTORY.md` y sin este archivo, un colaborador nuevo no tiene por dónde entrar.
- **Cadencia de entrega comprimida.** Al 2026-09-15 son **99 PRs fusionados** (del #1 al #247) en una ventana de ~15 días (2026-09-01 → 2026-09-15), varios de ellos por sesiones de agente trabajando en paralelo sobre el mismo árbol. El riesgo no es el ritmo: es que dos sesiones toquen los mismos archivos —`src/plan/criterios.ts`, el piso ordenado, el panel de políticas y el manifiesto del corpus chocan casi siempre— y que una fusión resuelta eligiendo un lado tire trabajo medido. Ver `docs/HISTORY.md` para el detalle verificado contra `git log`, y comprobar la cifra de arriba con `gh pr list --state merged` antes de citarla.
- **Nómina (`src/services/payroll/`) fue el módulo menos auditado del árbol** hasta la auditoría de 2026-09-02 (ver Vía A, tramos T4 y T5). Los dos defectos que esa auditoría encontró **ya están corregidos, y con criterio en el tablero que los vigila**:
  - Subretención de ISR en frecuencias no quincenales — se aplicaba la tarifa MENSUAL a la base de una SEMANA, y encima la del año anterior. Corregido en **#193** (issue #91); con 3 000 semanales se retenía 0.00.
  - La cédula de cuotas de `imss sua export`, que entonces se llamaba archivo del SUA, declaraba en un mes las cuotas de toda la historia del empleado. Corregido en **#230** (issue #92), que además coteja la cédula contra `employer_tax_liabilities` y se niega a emitirla si discrepan.

  Lo que **sigue abierto** en nómina ya no lo dice E4.1, que está en verde con criterios que leen el fuente y no ejecutan una quincena. Lo dice la revisión del 2026-11-13, y es de otro tamaño: el motor no calcula las percepciones: suma importes tecleados. Son los requisitos RF-16 a RF-21 de [PRD-003](prd/PRD-003-producto-completo.md).
- **El límite de PAC/timbrado real es un contrato con un proveedor externo** (ver decisiones bloqueantes en la secuencia, §5): no lo resuelve una sesión de agente sola.

## Referencia

- Issue de scope pineada: (label `scope`, creada por este mismo PR — ver el número real en `docs/MIGRATION.md`, porque el #1 de este repositorio ya lo tiene un Pull Request).
- Plan ejecutable vivo: `src/plan/criterios.ts` (índice) + `src/plan/criteria/` + `npm run plan:status`.
- Historia de entrega: [`docs/HISTORY.md`](HISTORY.md).
- La jurisdicción como dimensión (diseño rector del panel por jurisdicción): [`docs/jurisdicciones.md`](jurisdicciones.md).
- Investigación normativa y de motores (2026-09-06): [docs/investigacion/2026-09-06-normas-y-motores/](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores).
- Cómo trabajamos: [`docs/PROCESS.md`](PROCESS.md).
- Quién ejecuta cada nivel: [`docs/ROUTING.md`](ROUTING.md).

## Historial de revisión

| Fecha | Cambio | PR |
|---|---|---|
| 2026-12-23 | El despliegue en la plataforma Sedecim sale entero en la 1.2: lo decidió el owner ese día, junto con lo demás que pasó de la 1.1 a la 1.2 ([#1763](https://github.com/sedecim-com/Accounting/issues/1763) y [`docs/MVP.md`](MVP.md) §3) | este |
| 2026-12-23 | El corte de la 1.0, la 1.1 y la 1.2 que decidió el owner; la cédula de cotejo de cuotas deja de llamarse SUA; la región fronteriza entra mientras rija su decreto; el ADR-0009 retira la atestación simulada; y «Retención y cifrado» dice qué datos de la nómina van cifrados y cuáles no hasta la 1.1 (#1364) | este |
| 2026-12-12 | Enmienda del 12 dic 2026, decisión del dueño Q17 de la revisión de ese día (#1289, comentario 7645483272): entran el feed bancario de sólo lectura por un agregador, con su contraparte, su dato y su zona sensible, y el presupuesto con su variación contra lo real; los pronósticos y los escenarios siguen fuera | este |
| 2026-11-16 | Las ramas: `develop` es la rama por omisión desde el 2026-11-15, una misma regla, que los administradores de la organización pueden saltar, protege `develop`, `release` y `main`, y `release` vuelve a estar en `origin`, todavía sin un primer corte | este |
| 2026-11-14 | El objetivo del producto, dictado por el owner el 2026-11-13, con su PRD en revisión (PRD-003) y la revisión del árbol contra él. Se corrigen las afirmaciones que el árbol ya no sostiene: los paquetes de jurisdicción, también en la Visión; las ramas, con la respuesta del 2026-09-30 anotada; y lo que sigue abierto en nómina | este |
| 2026-09-30 | Firmado por el owner (#337): sin marcas `[inferido]`, la regulación con LFT y NIF, las preguntas de SLO, retención, carpetas y ramas contestadas, y el flujo `develop → release → main` (ADR-0008, #333) | este |
| 2026-09-26 | Corregida la relación con `accounting-manager`: conviven, con un solo escritor por compañía de Contalink (ADR-0004 sustituye al 0003, #342) | este |
| 2026-09-26 | Resuelta la fuente de verdad frente a `accounting-manager`: este repo (ADR-0003, #342) | #347 |
| 2026-09-25 | Interacciones con Contalink y la plataforma Sedecim; dos preguntas abiertas de plataforma (ADR-0002) | #343 |
| 2026-09-25 | TL;DR y las secciones de la plantilla del framework agéntico, marcadas `[inferido]` hasta la entrevista (#337) | #340 |
| 2026-09-25 | Sección «El MVP» | #291 |
| 2026-09-16 | Los defectos de nómina ya corregidos dejan de figurar como abiertos; se quita la cifra de criterios | #252 |
