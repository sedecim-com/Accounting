# Revisión de decisiones contra la norma — 15 dic 2026

> Gemela en español de [`README.md`](README.md) · source_sha: 77164f801627ada81745d523877754f608bb0bde

El 12 dic 2026 el owner pidió comparar cada decisión que toma el sistema contra las regulaciones, las normas y la mejor práctica contable. Donde la norma deja margen para elegir, la elección debía volverse configurable, y cada capítulo debía tener un wizard para calibrarla.

El 15 dic 2026 el owner añadió una regla: **esas elecciones son del administrador que configura el sistema para cada entidad** (un rol con `settings:manage`), no de quienes construyen el producto. Ver la enmienda al [ADR-0006](../../adr/0006-configurable-options-best-practice-default.es.md) y #1485.

## Método

1. **Fuentes.** Se reunió cada decisión que el repositorio registra: las claves del panel, los parámetros legales, las aceptaciones del backlog, los ADR, las decisiones en issues y PRs, y los manuales del agente. Cada una se asignó a uno de 18 capítulos.
2. **Inventario.** Por capítulo se leyó el código en `develop`. Cada decisión que toma el sistema quedó registrada con su mecanismo y con el archivo y la línea donde vive.
3. **Comparación con la norma.** Cada decisión se comparó con el texto publicado de la ley: LISR, LIVA, LIEPS, CFF, LFT, LSS, LINFONAVIT, Código de Comercio, LGSM, LIF 2026, sus reglamentos, la RMF, las guías del SAT y las publicaciones del IRS. Los textos son los de la Cámara de Diputados y del DOF vigentes al 13 nov 2026.
4. **Verificación adversaria.** Un segundo lector intentó refutar cada hallazgo. De 1,203 hallazgos con acción, 1,011 se confirmaron, 181 se corrigieron y 11 se refutaron.
5. **Clasificación.** Se unieron los duplicados. Cada hallazgo se cotejó con el backlog y con las issues y PRs abiertos, y se volvió a comprobar en `develop`. Se le asignó una versión: **1.0** sólo cuando hoy da una cifra, un asiento o una declaración incorrecta.

## Resultados por capítulo

| Capítulo | Decisiones | Correcciones | Ajustes (claves nuevas / ajustadas, ajustes de entidad) | Issue 1.0 | Base del wizard (1.1) |
|---|---:|---:|---:|---|---|
| Entity, jurisdiction, reporting framework and chart of accounts | 95 | 29 | 10 | #1503 | #1520 |
| Foreign currency: rates, conversion and revaluation | 62 | 20 | 7 | #1506 | #1523 |
| Receivables, revenue and issued CFDI | 99 | 27 | 15 | #1513 | #1531 |
| Payables, expenses and received CFDI | 97 | 32 | 13 | #1511 | #1528 |
| Payments, collections, advances and the payment complement (REP) | 107 | 29 | 14 | #1512 | #1529 |
| Banks, statements and reconciliation | 100 | 20 | 12 | #1501 | #1518 |
| VAT (cash basis), IEPS and the DIOT | 99 | 27 | 16 | #1516 | #1534 |
| Income tax, withholdings on third parties and deductibility | 93 | 32 | 8 | #1507 | #1524 |
| Mexican payroll: ISR, employment subsidy, IMSS, INFONAVIT, ISN and settlements | 125 | 39 | 23 | #1509 | #1526 |
| Employee benefits and payroll accruals | 71 | 24 | 9 | #1502 | #1519 |
| United States payroll, information returns and US tax | 155 | 51 | 11 | #1515 | #1533 |
| Fixed assets, depreciation, prepayments and deferred revenue | 88 | 29 | 8 | #1505 | #1522 |
| Inventory and cost of sales | 40 | 12 | 10 | #1508 | #1525 |
| Period close, year end and closed periods | 82 | 12 | 24 | — | #1530 |
| Financial statements and reports | 65 | 23 | 5 | #1504 | #1521 |
| SAT electronic accounting (Anexo 24), CFDI census and e.firma | 102 | 14 | 14 | #1514 | #1532 |
| Migration and opening balances | 78 | 20 | 15 | #1510 | #1527 |
| The agent, human review and internal controls | 127 | 20 | 18 | #1500 | #1517 |

Los nombres de capítulo y el detalle de cada decisión están en inglés, en `decisiones.json`, el registro máquina-legible.

## Cómo se usa

- **Quien implementa:** construye una corrección a partir de su issue, un renglón por PR.
- **Rebanadas del wizard (#1485):** cada una toma como base normativa la issue 1.1 de su capítulo.
- **Claves nuevas del panel:** cada una sigue el ADR-0006 enmendado. Lleva una omisión conservadora con un porqué que cita la norma, y la contesta el administrador de la entidad.
