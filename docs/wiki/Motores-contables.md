# Motores contables

Qué motor existe para cada jurisdicción, con qué huecos, y cuál no existe bajo ningún nombre. La fuente es el inventario verificado del 2026-09-06 —nueve lectores de código y nueve escépticos con la instrucción de refutar—: [`motores-inventario.md`](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores/motores-inventario.md), con un informe largo por subsistema en [`motores/`](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores/motores). Esta página es el resumen, puesto al día con la 1.0; las tablas con `archivo:línea` de aquella fecha están allí.

## Cómo se lee el inventario

Cuatro estados: **completo** (existe, tiene puerta y hace lo que dice), **parcial** (existe con huecos nombrados), **inerte** (existe sin puerta, o con puerta y sin escribir nada) y **ausente** (se buscó por grep bajo otros nombres y no está). Y para cada motor, dónde vive el número que usa: en una **tabla de ley**, en el **panel** del despacho, como **constante de la casa**, o **quemado** en código cuando debería estar en uno de los dos primeros.

## Lo que está completo

El núcleo: partida doble y posteo por una sola puerta, las siete reglas de validación, reversión y anulación, arrastre de saldos, integridad del mayor, conversión FX. El CFDI de punta a punta: analizador, hechos, taxonomía, decisiones de deducibilidad con cita de ley, clasificador y plan de posteo; el IVA sobre base de flujo y la ligadura del REP; la consulta de estatus ante el SAT; la custodia de e.firma en bóveda. La nómina mexicana y la estadounidense tienen todos sus motores escritos —ISR, subsidio, IMSS, INFONAVIT, finiquito, CFDI N, la cédula de cotejo de cuotas (que no es el archivo de importación del SUA), el borrador de movimientos del IDSE; FIT, FICA, Medicare, FUTA, SUTA, SIT, SDI, 941/940/W-2/W-3/EFW2, NACHA, beneficios—, pero la mayoría queda en **parcial** por lo que dice la sección siguiente: sólo FICA y Medicare están completos de punta a punta. Conciliación bancaria con cotejo, sesiones y partidas conciliatorias. Los ciclos de clientes y proveedores con sus controles auxiliares.

## Lo que está parcial, y por qué importa

- **El calendario** es siempre el año natural: el mes de inicio del ejercicio existe en el esquema y nadie lo lee.
- **El catálogo** de Estados Unidos es deliberadamente somero.
- **Los informes** no tienen notas, y sólo el balance general y el estado de resultados salen comparativos.
- **El impuesto a la utilidad** (NIF D-4) propone la provisión del impuesto causado; el diferido no.
- **La nómina y los impuestos de Estados Unidos** no son parte de la 1.0: la 1.1 corrige lo que ya existe y las declaraciones del año (941, 940, W-2, 1099) llegan en la 1.2. No los uses todavía para una empresa real.
- **La nómina mexicana** calcula su corrida desde la terminal (`mnemosyne pay-run`) o por REST, con el calendario y los periodos de pago creados también desde la terminal (`mnemosyne pay-schedule`, `mnemosyne pay-period`, #587, #613), y no tiene herramientas del agente; el sueldo de cada trabajador en el periodo lo capturas tú; una corrida que llegue al 1 de febrero de 2027 se niega hasta que se cargue la UMA de 2027 (MNE-001-638); `imss sua export` entrega una cédula de cotejo de las cuotas del mes contra el pasivo patronal, que el SUA no importa (MNE-001-929; el layout oficial es la MNE-001-930), y el lote del IDSE es un borrador de los movimientos afiliatorios para revisarlos, que lo dice en su primera línea y no se sube al IMSS (MNE-001-1222; el layout oficial no está en el repositorio).

## Lo que está ausente

**En ambas jurisdicciones:** estimación de incobrables (NIF C-16 / ASC 326), deterioro, arrendamientos (que además quedaron fuera del propio censo), retención de registros, reexpresión retrospectiva.

**Sólo México:** ajuste anual del art. 97, cancelación con acuse, sellado propio del CFDI.

**Sólo Estados Unidos:** *sales & use tax*, 1099-MISC/K, impuesto de la entidad (1120/1065) y su provisión, deducibilidad del IRC, MACRS más allá de *half-year* (§179, *bonus*), FLSA, credenciales del IRS.

## Lo transversal

Casi todo lo que existe es **mexicano en semántica**. Las cifras de ley viven en una tabla con vigencia por jurisdicción (`legal-parameter list`) y las preguntas del panel dicen a qué país aplican. El diseño y su orden: [[Jurisdicciones]]. Lo que falta por país está indexado en [#124](https://github.com/sedecim-com/Accounting/issues/124) (Estados Unidos) y [#125](https://github.com/sedecim-com/Accounting/issues/125) (México); los cinco defectos nuevos, en [#126](https://github.com/sedecim-com/Accounting/issues/126)–[#130](https://github.com/sedecim-com/Accounting/issues/130).

## Para seguir

- [[Jurisdicciones]] — el diseño que ordena lo anterior.
- [[Hoja-de-ruta]] — qué va antes de qué.
- [[Auditorias]] — de dónde salen los rojos.
