# Accounting Core — Guia Funcional

Qué hace la versión 1.0 de `mnemosine`, contado para un contador. Lleva desde la terminal el mes de una persona moral mexicana del régimen general, con las NIF. Lo que aún no hace está en las [notas de la versión](docs/releases/1.0.0.es.md).

---

## Contenido

1. [Qué es Accounting Core](#qué-es-accounting-core)
2. [Catálogo de Cuentas](#catálogo-de-cuentas)
3. [Pólizas Contables (Asientos de Diario)](#pólizas-contables-asientos-de-diario)
4. [Cuentas por Cobrar (Clientes y Facturación)](#cuentas-por-cobrar-clientes-y-facturación)
5. [Cuentas por Pagar (Proveedores y Gastos)](#cuentas-por-pagar-proveedores-y-gastos)
6. [Conciliación Bancaria](#conciliación-bancaria)
7. [Activos Fijos y Depreciación](#activos-fijos-y-depreciación)
8. [Control de Inventarios](#control-de-inventarios)
9. [Cierre de Periodo](#cierre-de-periodo)
10. [Reportes Financieros](#reportes-financieros)
11. [Ingesta Automática de XML (CFDI de Proveedores)](#ingesta-automática-de-xml-cfdi-de-proveedores)
12. [Cumplimiento Fiscal México (CFDI / SAT)](#cumplimiento-fiscal-méxico-cfdi--sat)
13. [Multimoneda](#multimoneda)
14. [Multi-Empresa](#multi-empresa)
15. [Seguridad y Control de Acceso](#seguridad-y-control-de-acceso)
16. [Pista de Auditoría](#pista-de-auditoría)
17. [Notificaciones Automáticas (Webhooks)](#notificaciones-automáticas-webhooks)
18. [Huella de la Póliza y Sello del Periodo](#huella-de-la-póliza-y-sello-del-periodo)

---

## Qué es Accounting Core

Accounting Core es un motor contable de partida doble que registra, valida y reporta las operaciones de una empresa. Se opera con el comando `mnemosine`. Está diseñado para:

- Empresas mexicanas (SA, SAPI, SC) que requieren cumplimiento con el SAT: es lo que cubre la 1.0
- Un despacho que lleva varias entidades legales en la misma instalación. No consolida: los reportes son por entidad
- Empresas estadounidenses, sólo en parte: la 1.0 no promete su nómina ni sus impuestos. La 1.1 corrige lo que existe y la 1.2 trae el año completo
- Operaciones en pesos, dólares u otra divisa

Las NIIF (IFRS) son algo que el agente puede consultar; ninguna entidad se da de alta con ellas.

El sistema garantiza que **cada transacción se registre como partida doble**: todo cargo tiene un abono correspondiente y viceversa. No es posible contabilizar una póliza desbalanceada.

---

## Catálogo de Cuentas

### Qué puede hacer

- **Crear un catálogo de cuentas jerárquico** con cuentas padre e hijas a cualquier nivel de profundidad (ejemplo: 1000 Activo > 1100 Activo Circulante > 1110 Bancos > 1111 BBVA MXN)
- **Clasificar cada cuenta** por tipo: Activo, Pasivo, Capital, Ingreso, Gasto, Contra-cuenta
- **Asignar la categoría para estados financieros** (el catálogo base ya la trae; en tus cuentas la indicas): activo circulante, activo fijo, pasivo a corto plazo, pasivo a largo plazo, capital, capital ganado, ORI, ingresos, costo de ventas, gastos de operación, otros ingresos, otros gastos, impuestos
- **Asignar el código agrupador del SAT** a cada cuenta: es el que usa el Anexo 24
- **Establecer la naturaleza de la cuenta** (deudora o acreedora)
- **Cuentas de encabezado**: marcar cuentas que solo sirven como agrupadores y no permiten movimientos directos
- **Cuentas de sistema**: cuentas creadas automáticamente (Capital Social, Resultado de Ejercicios Anteriores, Resumen de Ingresos y Gastos) que el sistema protege
- **Archivar cuentas** sin perder histórico: con motivo y, salvo que lo fuerces, saldo en cero. La cuenta conserva sus pólizas y se puede restaurar
- **Buscar cuentas** por código o nombre

### Catálogo de ejemplo incluido (México)

El sistema siembra un catálogo base mexicano al dar de alta la entidad. También puedes cargar el tuyo desde el XML del Anexo 24. Algunas de sus cuentas:

| Código | Cuenta | Tipo |
|--------|--------|------|
| 1000 | Activo | Encabezado |
| 1110 | Caja y Bancos | Activo circulante |
| 1111 | Banco Nacional - MXN | Activo circulante |
| 1112 | Banco Nacional - USD | Activo circulante |
| 1120 | Cuentas por Cobrar | Activo circulante |
| 1130 | IVA Acreditable | Activo circulante |
| 1140 | Inventarios | Activo circulante |
| 1210 | Mobiliario y Equipo | Activo fijo |
| 1220 | Equipo de Cómputo | Activo fijo |
| 1290 | Depreciación Acumulada | Contra-activo |
| 2110 | Cuentas por Pagar | Pasivo circulante |
| 2120 | IVA Trasladado | Pasivo circulante |
| 2130 | ISR por Pagar | Pasivo circulante |
| 3100 | Capital Social | Capital |
| 3200 | Resultado de Ejercicios Anteriores | Capital |
| 4100 | Ventas | Ingreso |
| 4200 | Ingresos por Servicios | Ingreso |
| 5100 | Costo de Ventas | Gasto |
| 6110 | Sueldos y Salarios | Gasto de administración |
| 6120 | Renta de Oficina | Gasto de administración |
| 6140 | Depreciación | Gasto de administración |
| 6300 | Gastos Financieros | Otros gastos |

---

## Pólizas Contables (Asientos de Diario)

### Qué puede hacer

- **Crear pólizas manuales** con mínimo dos líneas (cargos y abonos)
- **Validación automática de partida doble**: el sistema no permite contabilizar una póliza donde los cargos no sean iguales a los abonos
- **Tipos de póliza**:
  - Estándar, de ajuste y de corrección: las que capturas tú
  - De cierre (generadas automáticamente al cerrar el ejercicio)
  - De reversión (cancelan una póliza previa)
  - Automáticas por factura, pago, depreciación, conciliación o nómina
- **Ciclo de vida**: toda póliza manual nace como borrador, y una persona la contabiliza. Lo que propone el agente de IA lo aprueba una persona en `mnemosine review`

```
Borrador → Contabilizada → Anulada
```

- **Contabilizar**: al contabilizar una póliza, los saldos de las cuentas se actualizan inmediatamente
- **Anular**: anular una póliza contabilizada genera automáticamente una póliza de reversión (invierte cargos y abonos) y requiere un motivo
- **Reversar**: crear manualmente una póliza de reversión con fecha específica. La póliza de una factura, un pago u otro documento se deshace con el comando de ese documento
- **Asociar documentos**: la póliza que genera una factura, nota de crédito o pago queda vinculada a su documento
- **Vincular un CFDI** ya ingresado a una póliza (`mnemosine entry support add`). No se adjuntan PDF
- **Dimensiones contables**: las líneas de facturas de venta y de compra aceptan centro de costos y proyecto, por su identificador. No hay departamento ni clase

### Pólizas automáticas

El sistema genera pólizas automáticamente cuando se registran:

| Operación | Cargo | Abono |
|-----------|-------|-------|
| Factura de venta | Cuentas por Cobrar | Ingresos + IVA Trasladado |
| Factura de compra | Gasto + IVA | Cuentas por Pagar |
| Cobro de cliente | Bancos | Cuentas por Cobrar |
| Pago a proveedor | Cuentas por Pagar | Bancos (+ Descuento si aplica) |
| Depreciación mensual | Gasto por Depreciación | Depreciación Acumulada |
| Venta de inventario (dos pólizas) | Cuentas por Cobrar; Costo de Ventas | Ingresos + IVA; Inventario |

El IVA sigue al dinero: el de una venta PPD espera en 2125 y el del CFDI de un proveedor en 1135, y al cobrar o pagar pasan a 2120 (trasladado) y 1130 (acreditable).

---

## Cuentas por Cobrar (Clientes y Facturación)

### Gestión de clientes

- Registrar clientes con nombre de empresa o persona física
- RFC o Tax ID con validación de tipo (RFC México, EIN Estados Unidos, VAT internacional)
- Condiciones de pago por defecto (Neto 30, Neto 15, etc.)
- Por la API, no desde la terminal: domicilios, cuentas contables por defecto y límite de crédito con su estado. El límite es informativo: no detiene una venta
- Historial de facturas y pagos por cliente

### Facturación

- **Crear facturas** con múltiples líneas, cada una con cantidad, precio unitario, cuenta de ingreso, código de impuesto y tasa de IVA
- El sistema calcula automáticamente subtotal, IVA y total
- Numeración automática secuencial (INV-2026-00001, INV-2026-00002, ...)
- **Emitir** (`mnemosine invoice issue`) contabiliza la factura. No la timbra ni la envía
- **Ciclo de vida de factura**:

```
Borrador → Emitida → Pago Parcial → Pagada
                   → Anulada
```

- **Registrar cobros**: parciales o totales, el sistema actualiza automáticamente el saldo pendiente y cambia el estado
- **Métodos de cobro**: efectivo, cheque, tarjeta de crédito, ACH, transferencia, SPEI u otro. Es una etiqueta que dice cómo te pagaron: el sistema no cobra. No hay conexión real con Stripe, Conekta ni PayPal
- **Anular factura**: se niega si tiene cobros aplicados o si su CFDI no consta como cancelado
- **Notas de crédito**: crear, emitir, aplicar a facturas y anular
- No envía facturas por correo ni genera su PDF: hazlo desde donde se emite el CFDI

### Timbrado CFDI (México)

La 1.0 no timbra ni cancela. Eso llega en la 1.1, y más proveedores en la 1.2. Mientras tanto:

- Tu cliente emite y cancela sus CFDI en su propio sistema, también los recibos de nómina
- Traes aquí el XML con `mnemosine ingest`, y `mnemosine cfdi post` registra la factura de venta con su UUID y su póliza
- `mnemosine cfdi status sync --live` pregunta al SAT cuáles se cancelaron

---

## Cuentas por Pagar (Proveedores y Gastos)

### Gestión de proveedores

- Registrar proveedores con RFC, EIN o VAT
- Marcar como proveedor 1099 (EE.UU.); su declaración informativa es de la 1.2
- Datos bancarios almacenados con encriptación (número de cuenta, CLABE, número de ruta). Se capturan por la API
- Condiciones de pago por defecto
- Cuenta de gasto por defecto

### Gestión de facturas de compra (bills)

- **Crear facturas de compra** con múltiples líneas y asignación a cuentas de gasto
- El CFDI del proveedor entra por la [ingesta de XML](#ingesta-automática-de-xml-cfdi-de-proveedores), que crea la factura. No se adjuntan PDF
- **Ciclo de aprobación**:

```
Borrador → Aprobada → Pago Parcial → Pagada
         → Anulada
```

- **Aprobar facturas**: aprobar es lo que contabiliza, y sólo puede hacerlo un usuario con ese permiso

### Pagos a proveedores

El sistema registra el pago que ya hiciste en el banco: no manda dinero ni programa pagos a futuro.

- Registrar el pago total o parcial de una factura. Un saldo a cuenta se reparte entre varias; un solo pago a varias se captura por la API
- Descuento por pronto pago: tú indicas el importe. Al aplicar un saldo a cuenta, el sistema lee los términos (por ejemplo, "2/10 Neto 30" significa 2% si se paga en 10 días) y se niega a un descuento mayor
- Métodos de pago: efectivo, cheque, ACH, transferencia, SPEI, tarjeta u otro
- Registro del número de cheque, que capturas tú

---

## Conciliación Bancaria

### Importación de movimientos bancarios

- Importar el estado de cuenta desde un archivo CSV, OFX/QFX, MT940 o CAMT.053. Lo descargas de tu banca en línea: no hay conexión directa con ningún banco
- Detección automática de duplicados (no importa el mismo movimiento dos veces)
- Cada transacción importada incluye: fecha, monto, tipo (cargo/abono), descripción, nombre del comercio

### Conciliación automática

Cuando lo pides (`mnemosine bank match run`), el sistema intenta emparejar cada movimiento bancario con su registro contable con 4 reglas:

1. **Monto exacto + misma fecha**: si hay un solo registro contable con el mismo monto y la misma fecha, se propone con 100% de confianza
2. **Monto exacto + fecha cercana (3 días)**: si el monto coincide exactamente pero la fecha varía hasta 3 días, y es el único, se propone con 90% de confianza
3. **Coincidencia por descripción**: compara la descripción del movimiento con nombres de clientes, proveedores y descripciones de facturas, por similitud de texto. Sólo se aplica sola si el monto es exacto
4. **Puntaje combinado**: pondera la diferencia de monto, la de fechas y la similitud de descripción. Es una sugerencia; nunca se aplica sola

Se concilian solos los movimientos con confianza de 85% o más y de hasta 50,000. Los demás se presentan como sugerencias para revisión manual.

### Sesiones de conciliación

- Crear una sesión de conciliación para un periodo específico (por ejemplo, marzo 2026)
- Ingresar el saldo según el estado de cuenta del banco
- El sistema calcula: saldo según libros, cheques en tránsito, depósitos en tránsito, cargos bancarios, intereses, y diferencia
- Cerrar la conciliación cuando la diferencia sea cero o quepa en la tolerancia de tu despacho, aprobarla y contabilizarla
- Reabrirla, con motivo: lo contabilizado se reversa
- Historial de las sesiones de conciliación

---

## Activos Fijos y Depreciación

### Registro de activos

- Registrar activos con: nombre, fecha de adquisición, costo, proveedor, número de serie, ubicación física
- Asignar clase (mobiliario, equipo de cómputo, vehículos, maquinaria, etc.)
- Establecer valor residual y vida útil en años/meses
- Asignar cuentas contables: activo fijo, depreciación acumulada, gasto por depreciación

### 5 métodos de depreciación

| Método | Descripción | Cuándo usarlo |
|--------|-------------|---------------|
| **Línea recta** | Gasto igual cada mes durante toda la vida útil | Método más común, aceptado por NIF y GAAP |
| **Saldos decrecientes 150%** | Depreciación acelerada al inicio, se reduce con el tiempo | Cuando el activo pierde valor rápidamente al inicio |
| **Saldos decrecientes 200%** | Depreciación doblemente acelerada | Depreciación agresiva en los primeros años |
| **Suma de dígitos de los años** | Depreciación mayor al inicio, menor al final | Alternativa a saldos decrecientes |
| **MACRS** | Tablas del IRS de EE.UU. con convención de medio año | Depreciación fiscal en Estados Unidos |

No deprecia por unidades de producción.

### Depreciación mensual

- `mnemosine depreciation run` calcula la depreciación de todos los activos en uso del mes, y `mnemosine depreciation post` la contabiliza. No corre sola
- Genera una póliza por cada activo: cargo a Gasto por Depreciación, abono a Depreciación Acumulada
- Actualiza el valor en libros del activo
- MACRS incluye las tablas del IRS para activos de 3, 5, 7, 10, 15 y 20 años

### Estados de activos

```
Activo → Totalmente Depreciado
       → Dado de Baja (con registro de ganancia o pérdida)
       → Inactivo
```

---

## Control de Inventarios

> **Si la entidad no lleva su inventario por artículo,** ninguna venta postea su costo. Al cierre del ejercicio, `mnemosine annual inventory close --year <año> --counted <importe> --source "<hoja de conteo>"` deja un borrador que lleva inventarios (1140) al inventario contado contra costo de ventas (5100), y una persona lo aprueba en `mnemosine review`. Lo que sigue es para la entidad que sí lo lleva.

### Registro de artículos

- Cada artículo tiene un código, un nombre, una fórmula de costo y sus tres cuentas (inventario, costo de ventas, ingresos). Sólo para la entidad con `lleva_inventarios = perpetuos`
- El sistema lleva la cantidad y el valor del artículo desde sus movimientos: apertura, entradas, ventas, devoluciones, conteos y correcciones

### Fórmulas de costo

| Fórmula | Cómo funciona |
|--------|--------------|
| **Costo promedio ponderado** (por omisión) | Un solo costo promedio para todas las unidades |
| **PEPS (FIFO)** | Sale primero lo que entró primero |
| **Identificación específica** | La venta dice qué lote sale; para artículos que no son intercambiables |

UEPS (LIFO) se niega: la NIF C-4 no lo admite.

### Qué hace con cada documento

1. **Compra**: la línea del gasto que nombra el artículo le da entrada a su costo, sin el IVA acreditable. Un flete que se factura después se suma a la entrada que nombra
2. **Venta**: al emitir la factura cuya línea nombra el artículo postea dos pólizas, la del ingreso y la del costo (Cargo a Costo de Ventas, Abono a Inventarios). Si la venta llegó como CFDI, el costo se postea al decir qué artículo salió, con `mnemosine inventory sale assign`
3. **Devolución y anulación**: las unidades regresan con el costo de su venta, y ese costo sale de Costo de Ventas
4. **Documento con fecha anterior**: recalcula lo que debió costar lo ya vendido y postea la diferencia aparte, o la deja como borrador si ese mes está cerrado. Nunca reescribe una póliza
5. **Conteo físico y valor neto de realización**: dejan un borrador que una persona aprueba

Los reportes (tarjeta del artículo, valuación a una fecha, costo de ventas por artículo y periodo) y los límites del motor están en el manual «Reportes y entregables» del wiki.

---

## Cierre de Periodo

### Cierre suave (soft close)

Antes de cerrar un periodo, el sistema recorre una lista de verificación (`mnemosine close --period 2026-07 --check`). Detienen el cierre:

- Pólizas en borrador
- Cuentas de banco sin conciliar
- Balanza de comprobación descuadrada (cargos distintos de abonos)
- El mes anterior todavía abierto
- Saldos en moneda extranjera sin revaluar, prestaciones sin provisionar e inventario que no cuadra con el mayor

Otras sólo avisan, como las facturas de venta en borrador o la depreciación pendiente. Varias se cambian con `mnemosine pending define`.

Si hay problemas bloqueantes, el sistema indica exactamente qué falta. El cierre suave permite aún registrar pólizas de ajuste.

### Cierre duro (hard close)

- Solo se puede ejecutar después del cierre suave
- Las pólizas de cierre del ejercicio salen al cerrar el **periodo 13**, el de ajustes de fin de año:
  1. Cierra las cuentas de ingresos contra Resumen de Ingresos y Gastos (3900)
  2. Cierra las cuentas de gastos contra la misma cuenta
  3. Lleva el resultado a Resultado del Ejercicio (3300). El traspaso a Resultado de Ejercicios Anteriores (3200) es un acto aparte, salvo que tu despacho elija que vaya directo
- Bloquea todas las pólizas del periodo (no se pueden modificar)
- Registra quién cerró el periodo y cuándo
- Se puede reabrir con `mnemosine period reopen --force`, con motivo. Un periodo bloqueado con `period lock` no se reabre nunca

---

## Reportes Financieros

Todos salen en pantalla o en archivo CSV, TSV, JSON o Markdown. No hay PDF ni Excel.

### Balanza de comprobación

- Muestra todas las cuentas con sus saldos de cargos, abonos y saldo final
- Filtrar por periodo fiscal, fecha de corte o nivel de cuenta
- Muestra que el total de cargos sea igual al total de abonos

### Estado de situación financiera (Balance General)

- Muestra activos, pasivos y capital contable a una fecha determinada
- Desglosa por subsecciones: activo circulante, activo fijo, pasivo a corto plazo, pasivo a largo plazo, capital
- Dentro de cada sección, lista las cuentas individuales con su saldo
- El estado de cambios en el capital contable es un reporte aparte (`mnemosine statement equity show`)

### Estado de resultados (PyG)

- Ingresos, costos, gastos de operación y utilidad neta para un rango de fechas, con los niveles de la NIF B-3 y el resultado integral
- Detalle cuenta por cuenta dentro de cada sección

### Estado de flujo de efectivo

- Método indirecto (por omisión) o directo
- El indirecto parte de la utilidad neta y ajusta la depreciación y los cambios en cuentas por cobrar, por pagar y demás capital de trabajo
- Actividades de inversión y de financiamiento
- Resultado: flujo neto de efectivo del periodo, comparado con el efectivo real

### Libro mayor (Mayor General)

- Todas las pólizas contabilizadas que afectan una cuenta específica
- Filtrar por rango de fechas
- Muestra: fecha, número de póliza, tipo, descripción, cargo, abono

### Antigüedad de saldos

- **Cuentas por cobrar**: facturas pendientes por cliente, por tramos: al corriente, 1-30, 31-60, 61-90 y más de 90 días
- **Cuentas por pagar**: facturas pendientes por proveedor, con los mismos tramos

---

## Ingesta Automática de XML (CFDI de Proveedores)

Este módulo recibe los XML de los CFDI de los proveedores y los convierte en facturas de compra y pólizas contables, sin captura manual.

### Flujo de trabajo

1. **Traer el XML**: con `mnemosine ingest`, desde los archivos o el ZIP del portal. También los descarga del SAT con la e.firma, aunque sólo se ha probado contra un simulador: empieza con un periodo corto
2. **Validación automática**: revisa que el CFDI esté timbrado, que sea de la entidad, la forma de los RFC y que sus importes sumen; rechaza el duplicado. El estado ante el SAT se consulta aparte
3. **Pre-registro**: el documento queda almacenado con toda la información extraída: emisor, receptor, conceptos, impuestos, total
4. **Reglas y agente**: primero se aplican tus reglas y, si ninguna lo resuelve, el agente de IA propone la cuenta. Las reglas pueden:
   - Asignar la cuenta contable de gasto según el proveedor o la descripción
   - Decidir si requiere aprobación o se procesa automáticamente
   - Poner en espera o rechazar documentos
5. **Aprobar**: por omisión todo queda como borrador. Una persona lo aprueba en `mnemosine review`, o procesa el pre-registro con `mnemosine bill inbox run`, que crea la factura de compra y su póliza

El centro de costos no lo pone una regla: se captura por línea con `mnemosine bill inbox edit`.

### Reglas de procesamiento automatizado

Se pueden configurar reglas con condiciones simples:

| Condición | Ejemplo |
|-----------|---------|
| RFC del proveedor | Si RFC = `ABC010101XYZ` → cuenta 6120 Renta de Oficina |
| Descripción del primer concepto | Si contiene "Honorarios" → requiere aprobación |
| Monto total | Si total > $50,000 → poner en espera para revisión |

Las reglas se aplican en orden de prioridad y, si dos coinciden, gana la última. Se crean con `mnemosine bill rule create`, sin programar; cambiarlas o borrarlas es por la API.

### Procesamiento por lotes

`mnemosine bill inbox run --bulk` procesa, aprueba o rechaza en una sola operación los CFDI pendientes que selecciones, y dice qué pasó con cada uno.

---

## Cumplimiento Fiscal México (CFDI / SAT)

### Facturación electrónica CFDI 4.0

- Lee los CFDI versión 4.0 y 3.3, emitidos y recibidos, con sus complementos de pago (REP)
- No los genera, no los timbra ni los cancela: es de la 1.1. Ver [Timbrado CFDI](#timbrado-cfdi-méxico)

### Catálogos del SAT incluidos

- **Régimen Fiscal**: 23 códigos (601 General de Ley PM, 612 Personas Físicas con AE y P, 625 Actividades Empresariales con ingresos a través de Plataformas Tecnológicas, 626 Régimen Simplificado de Confianza (RESICO), etc.)
- **Uso del CFDI**: 25 códigos (G01 Adquisición de mercancías, G03 Gastos en general, S01 Sin efectos fiscales, etc.)
- **Método de Pago**: PUE (pago en una sola exhibición), PPD (pago en parcialidades)
- **Forma de Pago**: 22 códigos (01 Efectivo, 02 Cheque nominativo, 03 Transferencia electrónica, 04 Tarjeta de crédito, etc.)
- **Tasas de IVA**: 16% (general), 8% (región fronteriza, mientras rija su decreto), 0% (tasa cero)

### Reportes fiscales

Son archivos y papeles de trabajo. El sistema no presenta nada: tú los subes o los capturas en el portal del SAT.

- **DIOT** (Declaración Informativa de Operaciones con Terceros): el papel de trabajo por proveedor y, con `--layout sat`, el archivo de carga por lotes, delimitado por pipes
- **Contabilidad electrónica (Anexo 24)**: catálogo, balanza, pólizas y auxiliares en XML, revisados contra los esquemas del SAT. El catálogo y la balanza se pueden sellar con la e.firma, si tu despacho lo decide
- **IVA mensual e ISR provisional**: papel de trabajo con las pólizas detrás de cada renglón

---

## Multimoneda

### Tipos de cambio

- Capturar tipos de cambio y decir quién los publicó: manual, DOF, Banco de México, BCE, Fed, XE, Open Exchange Rates. El sistema no los descarga
- Tipos de cambio: spot, promedio, presupuesto, histórico
- Cada tipo de cambio tiene una fecha de vigencia

### Conversión automática

- En una póliza manual en moneda extranjera capturas el monto original, el tipo de cambio y el monto en moneda funcional; el sistema exige que la multiplicación dé exacta, al centavo
- Una factura en otra moneda se convierte con el tipo de la fuente que eligió tu despacho (por omisión, el DOF) en la fecha del documento. Si no está capturado, se detiene
- Al cierre, `mnemosine closing fx revalue` revalúa los saldos en moneda extranjera y lo reversa el día 1 del mes siguiente

### Moneda funcional por entidad

Cada entidad legal tiene su propia moneda funcional (MXN, USD, EUR, etc.). Una operación en otra moneda se registra en la original y en la funcional.

---

## Multi-Empresa

### Estructura organizacional

```
Compañía (Tenant)
  └── Organización (Holding o Operadora)
        └── Entidad Legal
              ├── País de constitución (México o Estados Unidos)
              ├── Moneda funcional
              ├── Norma contable, según el país (NIF o US GAAP)
              └── Mes de inicio del ejercicio fiscal (enero en México)
```

### Aislamiento de datos

- Un usuario puede tener acceso a una o varias entidades legales
- Los reportes se generan por entidad legal
- Cada despacho y cada empresa ve sólo sus libros

---

## Seguridad y Control de Acceso

### Roles predefinidos

| Rol | Qué puede hacer |
|-----|-----------------|
| **Propietario** | Todo, incluidas las credenciales fiscales. |
| **Administrador** | Gestionar cuentas, pólizas, facturas, nómina, reportes, usuarios y configuración. No cierra periodos. |
| **Contralor** | Ver y crear cuentas, crear, contabilizar y anular pólizas, cerrar y reabrir periodos, generar reportes, ver la bitácora. |
| **Contador** | Ver y crear cuentas, crear y contabilizar pólizas, gestionar facturas, gastos y nómina, ver reportes, cerrar periodos. No configura. |
| **Revisor** | Aprueba borradores y facturas de compra, y responde dudas. No configura. |
| **Auditor** | Solo lectura, incluidas la nómina y la bitácora de auditoría. |
| **Visualizador** | Solo lectura de cuentas, pólizas, facturas, compras y reportes. |

### Separación de funciones

Tu despacho decide en el panel si exige que dos personas intervengan, con la clave `segregacion_de_funciones`. Si contestas `exigir`:

- Quien captura una póliza **no puede** contabilizarla
- Quien cierra una conciliación bancaria **no puede** aprobarla

Con `alertar`, el acto procede y la bitácora lo anota.

### Datos sensibles encriptados

Los datos bancarios de proveedores (número de cuenta, CLABE, número de ruta) se almacenan encriptados. Ni siquiera un administrador de base de datos puede leerlos sin la llave de encriptación.

De los empleados se almacenan encriptados el SSN y la cuenta bancaria. **Su RFC, su CURP, su NSS y su sueldo no:** quien administra la base de datos puede leerlos. Encriptar el RFC, la CURP y el NSS está previsto para la 1.1.

---

## Pista de Auditoría

Los cambios a los libros, los documentos y los catálogos quedan registrados automáticamente:

- **Quién** realizó la acción (usuario)
- **Qué** se hizo (crear, modificar, eliminar, contabilizar, anular, aprobar, cerrar, reabrir)
- **Sobre qué** (tipo de registro e identificador)
- **Cuándo** (fecha y hora exacta)
- **Valores anteriores y nuevos** del registro, y el motivo cuando el acto lo pide
- **Desde dónde** (dirección IP), en lo que se hace por la API

Esta bitácora es inmutable — no se puede borrar ni modificar. Se consulta con `mnemosine audit list` y `mnemosine audit show`. La lista es la de una empresa; si el despacho lleva varias, cada persona ve las que tiene asignadas.

---

## Notificaciones Automáticas (Webhooks)

El sistema puede enviar notificaciones automáticas a sistemas externos. Hoy avisa de tres eventos, los tres de la nómina:

| Evento | Cuándo se dispara |
|--------|-------------------|
| Nómina calculada (`payroll.run.calculated`) | Al calcular una corrida de nómina |
| Nómina aprobada (`payroll.run.approved`) | Al aprobar la corrida |
| Nómina pagada (`payroll.run.paid`) | Al marcar la corrida como pagada |

Ningún otro evento (pólizas, facturas, CFDI, cobros, pagos, bancos, cierre del periodo) envía avisos todavía, y el sistema niega la suscripción a uno de ellos.

---

## Huella de la Póliza y Sello del Periodo

Son dos piezas opcionales, y vienen apagadas. Hoy sólo se manejan por la API, no desde la terminal.

- **Huella de la póliza:** un código (hash SHA-256) calculado con los datos de la póliza y sus líneas. Si un dato cambia, el código cambia. Se guarda al contabilizar, y sólo si la administración encendió la función.
- **Sello del periodo:** un solo código que resume las huellas de todas las pólizas contabilizadas del periodo. Lo pide una persona con permiso de cerrar periodos; cerrar el periodo no lo hace solo. Si a una póliza le falta su huella, el sistema se niega a sellar.

**Lo que no son.** Ni la huella ni el sello salen del sistema: nada se publica en una blockchain ni en Bitcoin. El código que aparenta hacerlo es una simulación. Por eso no sirven como prueba ante un tercero, un auditor o un juez, ni dan fecha cierta.

La simulación se retira en la 1.1. Más adelante, un sello se anclará con la constancia NOM-151, que es la prueba de fecha e integridad que reconoce la norma mexicana. La decisión está en el [ADR-0009](docs/adr/0009-retire-the-simulated-attestation.md).

---

## Resumen de Capacidades

| Módulo | Funcionalidades principales |
|--------|---------------------------|
| **Catálogo de Cuentas** | Jerárquico, código agrupador del SAT, categorías para estados financieros |
| **Pólizas** | Partida doble validada, borrador y contabilización por una persona, generación automática |
| **Cuentas por Cobrar** | Clientes, facturación sin timbrado, cobros parciales/totales, notas de crédito, antigüedad de saldos |
| **Cuentas por Pagar** | Proveedores, facturas de compra, aprobación, registro de pagos, descuentos por pronto pago |
| **Bancos** | Importación de estados de cuenta en archivo, conciliación automática por reglas, sesiones de conciliación |
| **Activos Fijos** | 5 métodos de depreciación, corrida mensual, bajas con ganancia o pérdida |
| **Inventarios** | Costo por artículo (promedio, PEPS, identificación específica), costo de ventas al facturar, recosteo, conteo, tarjeta y valuación; sin artículos, ajuste de fin de año al inventario contado, como borrador |
| **Cierre** | Cierre suave y duro, lista de verificación automática, pólizas de cierre del ejercicio en el periodo 13 |
| **Reportes** | Balanza, balance general, estado de resultados, cambios en el capital, flujo de efectivo, mayor general, antigüedad |
| **Ingesta XML** | CFDI de proveedores desde archivo, reglas de enrutamiento, propuesta del agente con aprobación de una persona, procesamiento por lotes |
| **Fiscal México** | Lectura de CFDI y su estado ante el SAT, catálogos SAT, DIOT, Anexo 24, papeles de IVA e ISR. El timbrado es de la 1.1 |
| **Multimoneda** | Tipos de cambio por fuente, conversión, revaluación al cierre, moneda funcional por entidad |
| **Seguridad** | 7 roles, separación de funciones a elección del despacho, encriptación, pista de auditoría inmutable |
| **Huella y Sello** | Huella por póliza y sello del periodo, opcionales, apagados y sólo por la API; no son prueba ante terceros |
