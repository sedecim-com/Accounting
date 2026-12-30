# Documentos históricos

> Gemela en español de [`historical-documents.md`](historical-documents.md) · source_sha: 9006398b01e2556142232b9242ff36e10050550c

Las auditorías, las investigaciones y los primeros planes de este proyecto son registros fechados: cada uno dice lo que era cierto en su día. El 2026-12-30 salieron del árbol, para que no se tomen por documentos vivos. Salir no cambió su texto; algunos habían recibido notas fechadas antes, y el commit de abajo las tiene.

Esta página dice dónde se lee cada uno. Los documentos vivos siguen en [`docs/`](.): empieza por [`SCOPE.md`](SCOPE.md), y en [`HISTORY.md`](HISTORY.md) está qué se entregó y cuándo.

## Cómo se lee uno

Todos siguen presentes en un commit de `develop`: [`e19b150ee0d974e8c508afd616c356beff5a3e0d`](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs).

- **En GitHub:** sigue la liga de su renglón.
- **En tu copia del repositorio:** pídele a git el archivo en ese commit. La primera orden lista los archivos; la segunda imprime uno.

```bash
git ls-tree -r --name-only e19b150ee0d974e8c508afd616c356beff5a3e0d docs
git show e19b150ee0d974e8c508afd616c356beff5a3e0d:docs/auditorias/F03.md
```

Un comentario del código, una migración aplicada o una issue vieja pueden nombrar uno de estos archivos por su ruta. La ruta sigue siendo buena en ese commit.

## Auditorías y revisiones

| Fecha | Registro | Qué es |
|---|---|---|
| 2026-08-31 | [Auditoría integral I](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-08-31-integral) | Siete revisiones del árbol completo, con su resumen. |
| 2026-09-01 | [Auditoría integral II](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii) | Doce revisiones del árbol completo. Guarda el registro de los tramos F01 y F02 ([el plan contra el código](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii/maestro-vs-codigo.md)) y de A3-A4 ([lo entregado](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii/a3a4-entregado.md)). |
| 2026-09-01 | [Auditoría integral III](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-iii) | La tercera serie de revisiones, con sus veredictos y su orden de trabajo propuesto. |
| 2026-09-01 | [Auditoría de usabilidad](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-usabilidad) | Cómo se lee y se comporta la línea de comandos para un contador. |
| 2026-11-13 | [Revisión contra el objetivo del producto](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-11-13-contra-el-objetivo) | Qué existía y qué faltaba para el objetivo del PRD-003, con los hallazgos como datos. |
| 2026-12-15 | [Revisión de decisiones](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-12-15-decisiones) | Cada decisión contable y fiscal del sistema comparada con la norma, con las decisiones como datos. |

## Auditorías de un tramo

Cada una audita un tramo del trabajo cuando se entregó. Las letras y los números son el código del tramo.

| Fecha | Registro | Qué es |
|---|---|---|
| 2026-09-01 | [F03](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F03.md) | Auditoría del tramo F03: cobrar a clientes. |
| 2026-09-01 | [F04](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F04.md) | Auditoría del tramo F04: pagar a proveedores. |
| 2026-09-01 | [F05a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05a.md) | Auditoría del tramo F05a: la cuenta bancaria y su extracto. |
| 2026-09-01 | [F05b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05b.md) | Auditoría del tramo F05b: el cotejo del banco con los libros. |
| 2026-09-01 | [F05c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05c.md) | Auditoría del tramo F05c: la sesión de conciliación. |
| 2026-09-01 | [F05d](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05d.md) | Auditoría del tramo F05d: la firma de una conciliación. |
| 2026-09-02 | [D1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/D1a.md) | Auditoría del tramo D1a: el devengo. |
| 2026-09-02 | [F06a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06a.md) | Auditoría del tramo F06a: los activos fijos y su depreciación. |
| 2026-09-02 | [F06b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06b.md) | Auditoría del tramo F06b: el cierre del periodo. |
| 2026-09-02 | [F06c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06c.md) | Auditoría del tramo F06c: la aplicación de un lote importado. |
| 2026-09-02 | [F07a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07a.md) | Auditoría del tramo F07a: la base de los archivos de contabilidad electrónica. |
| 2026-09-02 | [F07b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07b.md) | Auditoría del tramo F07b: el XML de contabilidad electrónica. |
| 2026-09-02 | [F07c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07c.md) | Auditoría del tramo F07c: la DIOT y el archivo de pólizas. |
| 2026-09-02 | [G0](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G0.md) | Auditoría del tramo G0: una lista de arreglos pequeños. |
| 2026-09-02 | [G1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G1a.md) | Auditoría del tramo G1a: los estados financieros. |
| 2026-09-02 | [G1b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G1b.md) | Auditoría del tramo G1b: el estado de flujos de efectivo. |
| 2026-09-02 | [G3](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G3.md) | Auditoría del tramo G3. |
| 2026-09-02 | [G4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G4a.md) | Auditoría del tramo G4a: la API. |
| 2026-09-02 | [G4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G4b.md) | Auditoría del tramo G4b: el contrato de la API. |
| 2026-09-02 | [R4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/R4.md) | Auditoría del tramo R4: la moneda extranjera. |
| 2026-09-02 | [S4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/S4a.md) | Auditoría del tramo S4a: los instrumentos de medición del proyecto. |
| 2026-09-03 | [F08a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F08a.md) | Auditoría del tramo F08a: las cargas patronales de la nómina. |
| 2026-09-03 | [S4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/S4b.md) | Auditoría del tramo S4b: los manuales del agente. |
| 2026-09-06 | [E1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/E1a.md) | Auditoría del tramo E1a. |
| 2026-09-06 | [J0.1](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/J0.1.md) | Auditoría del tramo J0.1: la jurisdicción de una entidad. |
| 2026-09-06 | [T1](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T1.md) | Auditoría del tramo T1: la actualización de un sistema instalado. |
| 2026-09-06 | [T20-6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T20-6.md) | Auditoría del tramo T20-6: una cuota del trabajador al seguro social. |
| 2026-09-07 | [I4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I4.md) | Auditoría del tramo I4: los nombres en inglés de los valores guardados. |
| 2026-09-07 | [T1b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T1b.md) | Auditoría del tramo T1b: la actualización de un sistema instalado, segunda parte. |
| 2026-09-07 | [T3a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3a.md) | Auditoría del tramo T3a. |
| 2026-09-07 | [T3b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3b.md) | Auditoría del tramo T3b. |
| 2026-09-07 | [T3c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3c.md) | Auditoría del tramo T3c. |
| 2026-09-07 | [T4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T4a.md) | Auditoría del tramo T4a: la tarifa del ISR de una nómina. |
| 2026-09-07 | [T13a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T13a.md) | Auditoría del tramo T13a: las comprobaciones del estado de flujos. |
| 2026-09-07 | [T13b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T13b.md) | Auditoría del tramo T13b: un informe que conserva sus cifras. |
| 2026-09-07 | [T20-6b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T20-6b.md) | Auditoría del tramo T20-6b: la migración de esa misma cuota. |
| 2026-09-08 | [I6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I6.md) | Auditoría del tramo I6: el ajuste de idioma y el catálogo de textos. |
| 2026-09-08 | [T4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T4b.md) | Auditoría del tramo T4b: una prestación de la nómina. |
| 2026-09-11 | [A6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/A6.md) | Auditoría del tramo A6: el conductor del cierre y su expediente. |
| 2026-09-11 | [I7](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I7.md) | Auditoría del tramo I7: el idioma de la línea de comandos. |
| 2026-09-15 | [I9](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I9.md) | Auditoría del tramo I9: el idioma de los errores de la API. |
| 2026-09-15 | [I10](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I10.md) | Auditoría del tramo I10: el idioma del panel de decisiones. |
| 2026-09-16 | [I11](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11.md) | Auditoría del tramo I11: los rótulos de los informes, primera parte. |
| 2026-09-16 | [I11-2](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-2.md) | Auditoría del tramo I11-2: los rótulos de los informes, segunda parte. |
| 2026-09-16 | [I11-3](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-3.md) | Auditoría del tramo I11-3: los rótulos de los informes, tercera parte. |
| 2026-09-16 | [I11-4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-4.md) | Auditoría del tramo I11-4: los rótulos de los informes, cuarta parte. |
| 2026-09-16 | [W0](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/W0.md) | Auditoría del tramo W0: el tablero web. |

## Investigación

| Fecha | Registro | Qué es |
|---|---|---|
| 2026-09-02 | [Mejores prácticas](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-02-mejores-practicas) | Proveedores de timbrado, proveedores de IA, puesta en marcha, el tablero web y los canales de mensajería. |
| 2026-09-06 | [Inventario del idioma](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-idioma) | El idioma de cada superficie del código, y los diseños detrás de la regla del idioma. |
| 2026-09-06 | [Normas y motores](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores) | Reglas contables y fiscales de México y de Estados Unidos, y el motor que existía para cada una. |
| 2026-11-27 | [Revisión para la liberación](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-11-27-revision-para-la-liberacion) | Revisiones del código antes de la versión 1.0, y el texto de las issues que salieron de ellas. |

## Planes y propuestas

| Fecha | Registro | Qué es |
|---|---|---|
| 2026-08-24 | [Plan de cierre de brechas](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/plan-cierre-brechas.md) | El primer plan de trabajo: 15 paquetes y 147 tareas. |
| 2026-08-25 | [Buenas prácticas del arnés](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/harness-best-practices.md) | Qué convenía adoptar de otros dos agentes, con su [gemela en español](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/harness-best-practices.es.md) y sus [hallazgos como datos](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/research-harness-practices.json). |
| 2026-08-25 | [Propuesta de una configuración guiada](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs) | Un diseño anterior a la configuración guiada que después se construyó. Está en esta carpeta, con el nombre que empieza por `propuesta`. |
| 2026-08-26 | [Plan para terminar el sistema](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/completion-plan.md) | La primera carta de alcance: qué significaba «terminado». |
| 2026-09-06 | [Planes archivados](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/archive/claude-artifacts) | Cuatro planes y revisiones en HTML escritos fuera del repositorio, con una página que dice qué fue de cada uno. |

## Lo que venga después

Una auditoría o una investigación nueva se archiva en el árbol, en `auditorias` o en `investigacion` dentro de `docs/`, y no tiene renglón aquí mientras esté ahí. Un registro que salga del árbol más adelante recibe su renglón, con el commit donde se lee.
