# NIF — Registro por tipo de operación (Series B, C y D)

Guía operativa: cómo se registra cada operación común y qué NIF lo fundamenta.
Los asientos usan roles de cuenta genéricos; resuelve los códigos reales con el
catálogo de la entidad (y los roles sembrados del módulo CFDI).

## D-1 / D-2 — Ingresos por contratos con clientes

El ingreso se reconoce al **transferir el control** del bien o servicio (modelo
de 5 pasos: contrato → obligaciones → precio → asignación → reconocimiento al
cumplir). Consecuencias de registro:

- **Venta devengada (CFDI I emitido, entrega hecha):**
  Cargo Clientes · Abono Ingresos · Abono IVA trasladado (cobrado si PUE,
  no cobrado si PPD).
- **Anticipo de cliente (no hay entrega aún):** Cargo Bancos · Abono
  **Anticipos de clientes (PASIVO)** · Abono IVA trasladado (el IVA sí se
  causa al cobro — LIVA). El ingreso NO se toca. Al facturar la venta real se
  aplica el anticipo (TipoRelacion 07): Cargo Anticipos de clientes · Abono
  Ingresos.
- **Devolución/descuento sobre venta (CFDI E):** Cargo Devoluciones y rebajas
  sobre ventas (cuenta de resultados deudora) · Cargo IVA trasladado · Abono
  Clientes. No se borra la venta original (NIF B-1: nada se edita).
- **Servicio cobrado o facturado por adelantado que se presta durante meses
  (suscripción, soporte, mantenimiento):** Abono **2158 Ingresos Cobrados por
  Anticipado** (rol `ingreso_cobrado_por_anticipado`, pasivo de contrato) por
  el subtotal; el IVA va a 2120 al cobro, como siempre. `deferred-revenue
  create` adopta ese abono y `deferred-revenue run` (o el paso
  `recognize-deferred-revenue` de `closing run`) reconoce cada mes: Cargo 2158 ·
  Abono Ingresos, sin IVA. El corte del primer mes lo fija la política
  `deferred_revenue_recognition_convention` (por días, por omisión). Para el
  ISR el ingreso se acumula completo al primero de CFDI, prestación o cobro
  (LISR art. 17 fr. I): el papel del pago provisional suma el abono neto del año
  a la 2158, así que no lo restes a mano.
- **Anticipo de clientes cobrado (2150, rol `anticipo_clientes`):** en libros
  es pasivo hasta que se aplica a su factura; para el ISR es ingreso al
  cobrarse. La LISR, en el texto de la Cámara de Diputados
  (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, «Última Reforma DOF
  13-11-2026», leído el 2026-12-17), art. 17: «se considera que los ingresos
  se obtienen, en aquellos casos no previstos en otros artículos de la misma,
  en las fechas que se señalan conforme a lo siguiente tratándose de: I.
  Enajenación de bienes o prestación de servicios, cuando se dé cualquiera de
  los siguientes supuestos, el que ocurra primero: a) Se expida el
  comprobante fiscal que ampare el precio o la contraprestación pactada. b)
  Se envíe o entregue materialmente el bien o cuando se preste el servicio.
  c) Se cobre o sea exigible total o parcialmente el precio o la
  contraprestación pactada, aun cuando provenga de anticipos.» Qué hace con
  eso el papel del pago provisional (`filing workpaper generate --form isr`)
  lo decide la clave del panel `provisional_isr_customer_advances`
  (MNE-001-914). Con `add` (por omisión: el pago nunca queda corto) suma a los
  ingresos nominales el abono neto del año a las cuentas de ese rol de los
  cobros registrados con su tratamiento de IVA (`receipt record --tax-rate`,
  o el excedente de un cobro que toma el de sus facturas), por su base y ya
  sin IVA: el cobro abona la base, su aplicación a
  la factura la carga mientras la factura abona el ingreso, así que la venta
  cuenta una sola vez; un traspaso entre clientes no suma nada. Lo nombra el
  aviso `ISR-WP-ADVANCES-ADDED` con cuenta e importe, y el renglón de ingresos
  nominales se traza a la 2150 y a las pólizas de esos cobros. El efectivo a
  cuenta sin tratamiento todavía lleva su IVA y un CFDI de anticipo se abonó
  por su documento: siguen en el aviso `ISR-WP-ADVANCES` con su importe, para
  que una persona los sume sin IVA al declarar, menos los ya facturados. Con
  `warn_only` no se suma nada y el aviso lista todo lo abonado a la 2150 en el
  año, como antes de la clave. Ejemplo: ventas 800,000.00, coeficiente
  0.1000, tasa 30 %: 80,000.00 y 24,000.00 sin el anticipo; con un anticipo de
  116,000.00 al 16 % (base 100,000.00 en la 2150), 90,000.00 y 27,000.00.
- **Utilidad en venta de activo fijo (4330, rol `utilidad_venta_activo`):** es
  la utilidad CONTABLE que deja `asset dispose --proceeds`, no un ingreso del
  pago provisional (revisión de decisiones #1505). La LISR, en el texto de la
  Cámara de Diputados (https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf,
  «Última Reforma DOF 13-11-2026», leído el 2026-12-16), acumula otra cifra:
  art. 18 fr. IV, «La ganancia derivada de la enajenación de activos fijos y
  terrenos, …»; art. 14, «Los ingresos nominales a que se refiere este
  artículo serán los ingresos acumulables, excepto el ajuste anual por
  inflación acumulable»; y art. 31, «Cuando el contribuyente enajene los
  bienes … deducirá, en el ejercicio en que esto ocurra, la parte aún no
  deducida», actualizada por el factor del párrafo siguiente. Por eso el papel
  del pago provisional (`filing workpaper generate --form isr`) deja fuera de
  los ingresos nominales las cuentas de ese rol y las muestra aparte, y en su
  lugar suma la ganancia fiscal de cada venta del año hasta el mes del pago,
  que da una cédula por activo vendido (MNE-001-1045,
  `src/services/fiscal/asset-sale-tax-schedule.ts`; no postea nada y la lee
  también el papel anual). La cédula sigue el art. 31 en el mismo texto (copia
  del sitio de la Cámara de Diputados descargada el 2026-12-15): el monto
  original de la inversión (el costo de adquisición, o la base topada de un
  automóvil), menos lo que dedujo el
  libro fiscal (su columna de `asset book diff`), da «la parte aún no
  deducida», y «Los contribuyentes ajustarán la deducción determinada en los
  términos de los párrafos primero y sexto de este artículo, multiplicándola
  por el factor de actualización correspondiente al periodo comprendido desde
  el mes en el que se adquirió el bien y hasta el último mes de la primera
  mitad del periodo en el que el bien haya sido utilizado durante el ejercicio
  por el que se efectúe la deducción»; «Cuando sea impar el número de meses
  comprendidos en el periodo en el que el bien haya sido utilizado en el
  ejercicio, se considerará como último mes de la primera mitad de dicho
  periodo el mes inmediato anterior al que corresponda la mitad del periodo».
  El factor es el del art. 6 fr. II, «dividiendo el Índice Nacional de Precios
  al Consumidor del mes más reciente del periodo, entre el citado índice
  correspondiente al mes más antiguo de dicho periodo», a cuatro decimales, y
  nunca menor que 1: el CFF art. 17-A (https://www.diputados.gob.mx/LeyesBiblio/pdf/CFF.pdf,
  «Última Reforma DOF 09-04-2026», misma copia) dice que «Cuando el resultado
  de la operación a que se refiere el primer párrafo de este artículo sea
  menor a 1, el factor de actualización que se aplicará … a los valores de
  bienes u operaciones de que se traten, será 1». La cédula da el monto
  original, lo deducido, lo pendiente, el periodo de uso, el mes del factor,
  el factor, lo actualizado, el precio sin IVA y la ganancia (o la pérdida,
  negativa). El periodo de uso del año de la venta va de enero (o del mes en
  que el activo empezó a depreciarse) al último mes que deprecia
  `asset_disposal_month_depreciation`: el mes anterior a la venta por
  omisión, que es el de meses completos del primer párrafo del art. 31 y da el
  factor menor y la ganancia mayor; el mes de la venta con
  `through_disposal_month`, o cuando ese mes ya tiene renglón, y sólo si se
  vendió su último día: si no, no se usó completo y no cuenta ni en lo
  deducido ni en el periodo (MNE-001-1354, ver C-6). Sin poder
  calcularla, la venta bloquea el papel con `ISR-WP-ASSET-SALE-FISCAL-GAIN`,
  que nombra el activo, la fecha, el precio, el resultado contable y el
  motivo: ningún mes de uso en el año, un INPC que falta o en otra base, el activo con renglones vivos
  en el libro que el panel no contabiliza, meses que el libro contabilizado
  corrió sin renglón fiscal, o un activo que se depreciaba antes del año de
  la venta sin renglón fiscal de su primer mes (lo deducido en declaraciones
  anteriores no está en el sistema). La venta de un automóvil dado de alta con
  `--automobile` se mide sobre su base topada (`fixed_assets.tax_base`,
  MNE-001-1232, ver C-6) y no sobre su costo, porque el art. 31 dice que «Para
  determinar la ganancia por la enajenación de bienes cuya inversión es
  parcialmente deducible en los términos de las fracciones II y III del
  artículo 36 de esta Ley, se considerará la diferencia entre el monto original
  de la inversión deducible disminuido por las deducciones efectuadas sobre
  dicho monto y el precio en que se enajenen los bienes». Ejemplo: un automóvil
  de 400,000.00 con base de 175,000.00 y 43,750.00 deducidos, vendido en
  300,000.00, deja 131,250.00 pendientes y una ganancia de 168,750.00. Lo
  pendiente de esos bienes no se actualiza (MNE-001-1353): el ajuste es para la
  deducción «de los párrafos primero y sexto», y el sexto, el que deduce «la
  parte aún no deducida», dice que «Lo anterior no es aplicable a los casos
  señalados en los párrafos penúltimo y último de este artículo». Con
  175,000.00 de base, 87,500.00 deducidos y un precio de 200,000.00 la ganancia
  es 112,500.00, sea cual sea el INPC, y la cédula no pide ni meses de uso ni
  índices. Un automóvil cuyo costo no pasa del tope es deducible completo y se
  actualiza como cualquier otro activo. Las inversiones de la fr. III
  del art. 36 no se modelan. Un movimiento de esas cuentas que no es una venta de `asset dispose` (ni su reversa por `asset restore`)
  bloquea el papel con `ISR-WP-ASSET-GAIN-UNTRACED`. Una venta deshecha con
  `asset restore` dentro del mismo rango no cuenta. Una pérdida fiscal es
  deducción de la declaración anual, nunca una resta a los ingresos
  nominales.
- **Ingresos que no son acumulables para el ISR (rol
  `ingreso_no_acumulable_isr`):** en libros son ingreso, pero no entran a los
  ingresos nominales del pago provisional (revisión de decisiones #1507). La
  LISR (mismo texto de la Cámara de Diputados, «Última Reforma DOF
  13-11-2026»): art. 14, «Los ingresos nominales a que se refiere este
  artículo serán los ingresos acumulables, excepto el ajuste anual por
  inflación acumulable»; art. 16, último párrafo, «No serán acumulables para
  los contribuyentes de este Título, los ingresos por dividendos o utilidades
  que perciban de otras personas morales residentes en México». Qué cuenta
  lleva esos ingresos lo decide el administrador de la entidad, no el sistema:
  ninguna siembra mapea el rol (`account role seed` no lo toca), y se asigna
  cuenta por cuenta con `account role set ingreso_no_acumulable_isr <cuenta>
  --qualifier <nombre>`, un calificador por cuenta, que deja su fila de
  auditoría. El papel del pago provisional (`filing workpaper generate --form
  isr`) deja fuera de los ingresos nominales las cuentas de ingresos con ese
  rol y las lista con el aviso `ISR-WP-NON-ACCUMULABLE`: cuenta, nombre y lo
  que movió en el año hasta el mes del pago (abonos menos cargos, sin la
  póliza de cierre). Todo lo que la cuenta movió queda fuera, así que en ella
  sólo van esos ingresos. Sin el rol, todas las cuentas de ingresos entran,
  como antes. Una cuenta que no es de ingresos no cambia nada aunque lleve el
  rol, y una cuenta de mayor no arrastra a sus subcuentas: se marca la cuenta
  que recibe las pólizas.
- **Ingreso por avance de obra (D-2):** requiere medir el grado de avance —
  registro solo con confirmación del usuario.
- **ONIF 7** (30-ago-2024, en el libro NIF 2026): orientación NO obligatoria
  sobre contratos de construcción y de compraventa de bienes de capital; aplica
  D-1 / D-2 a esos contratos (identificar el contrato y sus obligaciones, y medir
  el avance). Cítala como orientación, nunca como requisito. Fuente secundaria
  (el CINIF la publica sólo en su sección de pago).

Precisiones D-1: **emitir factura NO equivale a devengar** (un CFDI por bienes
no entregados no genera ingreso contable — genera pasivo del contrato); el
ingreso se registra por el **subtotal sin IVA** (el IVA trasladado es pasivo,
nunca ingreso); las devoluciones y descuentos van en cuentas complementarias
de ingresos, no como gastos.

## C-3 — Cuentas por cobrar

Se reconocen al facturar. La **estimación para incobrables** usa pérdidas
crediticias esperadas: Cargo Gasto por estimación · Abono Estimación de cuentas
incobrables (contra-activo). Cancelar una cuenta incobrable consume la
estimación, no genera gasto nuevo (si la estimación alcanza). Es juicio del
usuario: propón, no impongas.

## C-4 — Inventarios

Costo de adquisición: precio + gastos directos para ponerlo en condiciones de
venta (fletes, aranceles). Fórmulas aceptadas: costos identificados, promedios,
PEPS (**UEPS no está permitido**). Valuación posterior: costo o valor neto de
realización, el menor. Registro:

- Compra de mercancía (inventario perpetuo): Cargo Inventarios · Cargo IVA ·
  Abono Proveedores.
- Venta: además del ingreso, Cargo Costo de ventas · Abono Inventarios
  (postulado de asociación de costos con ingresos, NIF A-1, cap. 20).

Lo de arriba es la norma. Este sistema postea ese costo de ventas al emitir
una factura cuya línea nombra un artículo (`invoice issue`, MNE-001-1207), lo
regresa con la nota de crédito que devuelve unidades y con la anulación de la
factura (MNE-001-1208) y lleva las existencias de cada artículo. La tarjeta del
artículo, la valuación a una fecha y el costo de ventas por artículo y periodo
se leen de esos movimientos (MNE-001-1215). Qué hace y qué no, en la tabla «Lo
que este sistema devenga».

Para una entidad que no lleva su inventario por artículo, el costo del
ejercicio sale del **conteo al cierre**: `annual inventory close` deja un
borrador que lleva la cuenta de inventarios al inventario contado contra costo
de ventas (renglón «Ajuste de fin de año al inventario contado» de esa tabla).

## C-5 — Pagos anticipados

Erogaciones por bienes/servicios AÚN no recibidos (seguros, rentas, licencias
pagadas por adelantado): son **activo** y se llevan a resultados conforme se
devengan. Cargo Pagos anticipados al pagar; cada mes Cargo Gasto · Abono Pagos
anticipados. Un seguro anual cargado 100% a gasto el día 1 viola NIF A-1,
cap. 20 (asociación); adviértelo y ofrece la tabla de devengo.

## C-6 — Propiedades, planta y equipo

Es PPyE si: bien tangible, para uso en la operación (no para venta), y con
beneficio económico por más de un periodo. Costo inicial: precio + todo lo
necesario para dejarlo funcionando (instalación, fletes, honorarios).
**Depreciación**: sistemática sobre vida útil, desde que está disponible para
uso, componente por componente si son significativos. Cargo Gasto por
depreciación · Abono Depreciación acumulada (contra-activo). El umbral
gasto-vs-activo es política de la entidad (pendiente de política si no está
definida) — la NIF define QUÉ es PPyE, no el monto mínimo.

- **El tope de la inversión en automóviles (LISR art. 36 fr. II;
  MNE-001-916).** Texto vigente (Cámara de Diputados, «Última Reforma DOF
  13-11-2026», https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído
  el 2026-12-18): «Las inversiones en automóviles sólo serán deducibles hasta
  por un monto de $175,000.00. Tratándose de inversiones realizadas en
  automóviles cuya propulsión sea a través de baterías eléctricas
  recargables, así como los automóviles eléctricos que además cuenten con
  motor de combustión interna o con motor accionado por hidrógeno, sólo serán
  deducibles hasta por un monto de $250,000.00.» Segundo párrafo: «Lo
  dispuesto en esta fracción no será aplicable tratándose de contribuyentes
  cuya actividad consista en el otorgamiento del uso o goce temporal de
  automóviles, siempre y cuando los destinen exclusivamente a dicha
  actividad.» Las fechas salen de los decretos del índice de reformas
  (https://www.diputados.gob.mx/LeyesBiblio/ref/lisr.htm): 130,000.00 en la
  ley del DOF 11-12-2013 (vigor 1-ene-2014); 175,000.00 por el decreto del DOF
  18-11-2015 («entrará en vigor el 1 de enero de 2016»); los 250,000.00 de
  eléctricos e híbridos por el del DOF 30-11-2016 (vigor 1-ene-2017). La
  reforma del DOF 13-11-2026 deja la fracción igual. Están en
  `legal_parameters` (`income_tax.investment_cap.automobile` y
  `.electric_automobile`, migración 396). Cómo lo usa el sistema: `asset
  create --automobile combustion|electric|hybrid` guarda la base fiscal (el
  costo, a lo más el tope vigente en la fecha de adquisición; antes de 2017 un
  eléctrico toma el tope general) y la fila del tope de la que salió; `asset
  edit` la vuelve a medir si cambia el costo o la fecha. Sólo el calendario
  fiscal aplica la tasa sobre esa base: un automóvil de 400,000.00 al 25 %
  deduce 43,750.00 al año (3,645.83 al mes) y no 100,000.00, y el contable
  no cambia. Si el panel postea el calendario fiscal (`base_depreciacion =
  tasa_lisr`), el mayor lleva lo deducible y la parte no deducible se queda en
  la ficha. Un camión de la misma clase (art. 34 fr. VI) y el automóvil de una
  arrendadora que lo destina sólo a arrendar se dan de alta sin la bandera.

- **La tasa máxima por tipo de bien y por actividad (LISR arts. 34 y 35;
  MNE-001-1231).** Texto vigente (Cámara de Diputados, «Última Reforma DOF
  13-11-2026», https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído
  el 2026-12-22). Art. 34: «Los por cientos máximos autorizados, tratándose de
  activos fijos por tipo de bien son los siguientes»: fr. I, construcciones,
  a) 10% monumentos con certificado de restauración, b) 5% las demás, incluso
  en un lote minero; II, ferrocarriles, a) 3% bombas de combustible, b) 5%
  vías, c) 6% carros y locomotoras, d) 7% maquinaria de vías, e) 10%
  señalización; III, 10% mobiliario y equipo de oficina; IV, 6%
  embarcaciones; V, aviones, a) 25% aerofumigación agrícola, b) 10% los demás;
  VI, 25% automóviles, camiones, montacargas y remolques; VII, 30% cómputo;
  VIII, 35% dados, troqueles, moldes y herramental; IX, 100% semovientes y
  vegetales; X, comunicación telefónica, a) 5% torres y cables, b) 8% sistemas
  de radio, c) 10% transmisión, d) 25% conmutación no electromecánica, e) 10%
  los demás; XI, satelital, a) 8% en el espacio, b) 10% en tierra; XII, 100%
  adaptaciones para personas con discapacidad; XIII, 100% generación con
  fuentes renovables o cogeneración eficiente, «siempre que la maquinaria y
  equipo se encuentren en operación o funcionamiento durante un periodo mínimo
  de 5 años inmediatos siguientes al ejercicio en el que se efectúe la
  deducción»; XIV, 25% bicicletas y motocicletas eléctricas (vigor
  1-ene-2017); XV, 5% usufructo de un inmueble (vigor 1-ene-2022). Art. 35:
  «Para la maquinaria y equipo distintos de los señalados en el artículo
  anterior, se aplicarán, de acuerdo a la actividad en que sean utilizados,
  los por cientos siguientes»: fr. I, 5% electricidad, molienda de granos,
  azúcar, aceites comestibles, transporte marítimo, fluvial y lacustre; II, 6%
  metal de primer proceso, tabaco, derivados del carbón natural; III, 7%
  pulpa y papel; IV, 8% vehículos y sus partes, ferrocarriles y navíos,
  productos de metal, maquinaria e instrumentos, los demás alimentos y
  bebidas; V, 9% piel, químicos, petroquímicos y farmacobiológicos, caucho y
  plástico, impresión; VI, 10% transporte eléctrico e infraestructura fija,
  plataformas y embarcaciones de hidrocarburos; VII, 11% textiles y vestido;
  VIII, 12% minería (salvo lo de la fr. II), aeronaves, transporte terrestre;
  IX, 16% transporte aéreo, telégrafo, radio y televisión; X, 20%
  restaurantes; XI, 25% construcción, agricultura, ganadería, silvicultura y
  pesca; XII, 35% investigación y desarrollo en el país; XIII, 50% componentes
  magnéticos y tarjetas electrónicas de cómputo; XIV, 10% otras actividades.
  Con dos o más actividades, «se aplicará el por ciento que le corresponda a
  la actividad en la que hubiera obtenido más ingresos en el ejercicio
  inmediato anterior». Cómo lo usa el sistema: `asset category seed` da a la
  maquinaria la fr. XIV, porque no conoce la actividad. El administrador crea
  la clase de la suya con `asset category create --lisr-rate <fracción>` (la
  ayuda lista los nombres), que lee la tasa de `legal_parameters` (088 y 412)
  y nunca la recibe tecleada. Una máquina de 1,000,000.00 deduce 50,000.00 al
  año en una generadora de electricidad y 120,000.00 en una minera; en la
  clase sembrada, 100,000.00. Crear una clase no cambia las que ya hay ni sus
  activos, y un activo no cambia de clase: `asset edit` no la corrige. Que la
  fracción sea la correcta, la actividad de más ingresos y los 5 años de la
  fr. XIII del art. 34 los vigila el administrador; el sistema no los revisa.

- **La deducción del año cuenta sólo meses completos de uso (LISR art. 31;
  MNE-001-1354).** Primer párrafo del texto vigente (Cámara de Diputados,
  «Última Reforma DOF 13-11-2026»,
  https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído el 2026-12-24):
  «la deducción correspondiente se efectuará en el por ciento que represente el
  número de meses completos del ejercicio en los que el bien haya sido
  utilizado por el contribuyente, respecto de doce meses. Cuando el bien se
  comience a utilizar después de iniciado el ejercicio y en el que se termine
  su deducción, ésta se efectuará con las mismas reglas que se aplican para los
  ejercicios irregulares». El calendario fiscal empieza en el primer mes usado
  completo: una máquina de 120,000.00 al 10 % en uso desde el 20 de marzo
  deduce de abril a diciembre, 9 meses, 9,000.00; en uso desde el 1 de marzo,
  10 meses, 10,000.00. La política `convencion_primer_mes` rige sólo los
  libros, que siguen cargando marzo como el panel diga. `asset create` imprime
  el primer mes fiscal (`tax_start_date`). Un activo dado de alta antes de esta
  regla conserva los meses con que se corrió: `asset tax-schedule export --year
  <año>` lo nombra con lo que tiene y lo que daría la regla
  (`complete_months`, `complete_months_deduction`), y no lo mueve. Lo mueve
  `asset edit --in-service <fecha>` (o `--acquired`), mientras no tenga meses
  contabilizados. En libros que no son mexicanos nada cambia.

- **La deducción del año se actualiza por el INPC (LISR art. 31;
  MNE-001-917).** Texto vigente (Cámara de Diputados, «Última Reforma DOF
  13-11-2026», https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído
  el 2026-12-22): «Los contribuyentes ajustarán la deducción determinada en
  los términos de los párrafos primero y sexto de este artículo,
  multiplicándola por el factor de actualización correspondiente al periodo
  comprendido desde el mes en el que se adquirió el bien y hasta el último
  mes de la primera mitad del periodo en el que el bien haya sido utilizado
  durante el ejercicio por el que se efectúe la deducción.» Con meses
  impares, el último mes de la primera mitad es «el mes inmediato anterior
  al que corresponda la mitad del periodo»; un solo mes es impar, así que un
  activo usado sólo en enero se actualiza hasta diciembre del año anterior
  (MNE-001-1360). Uno adquirido en el único mes en que se usó no tiene qué
  actualizar: el art. 6o. actualiza lo que varió «por el transcurso del
  tiempo» y el factor mínimo es 1 (CFF art. 17-A), así que deduce su mes con
  factor 1. Lo mismo vale en la venta. `asset tax-schedule export --year
  <año>` da la cédula por activo: la deducción del calendario fiscal en el
  año, los meses de uso, el INPC del mes de adquisición y el del último mes
  de la primera mitad con su base, el factor a cuatro decimales (art. 6 fr.
  II) y la deducción actualizada. Ejemplo: 43,750.00 con índices 130.0000 y
  136.5000 da factor 1.0500 y 45,937.50. Un factor menor que 1 se muestra y
  se aplica 1 (CFF art. 17-A, citado arriba en la venta de activo fijo). Los
  meses de uso son los que dedujo el calendario fiscal en el año: en el año
  en que termina la deducción, el periodo acaba con ella, porque el primer
  párrafo la mide por meses «con las mismas reglas que se aplican para los
  ejercicios irregulares». Falla cerrado por activo, nombra el motivo, lo
  deja fuera del total y sale con 4: un mes sin correr,
  un INPC que falta o en otra base, o renglones vivos en el libro que el
  panel no contabiliza. De un activo vendido en el año trae sólo los meses
  anteriores a la venta; lo pendiente está en la cédula de la venta
  (MNE-001-1045). Lo pendiente de un activo que se desechó o se retiró no lo
  calcula. No postea nada ni cambia ninguno de los dos calendarios.

## C-8 — Intangibles

Se capitalizan si son identificables, controlados y con beneficios futuros
(licencias, software adquirido, marcas compradas). Los gastos de investigación
van a resultados; desarrollo solo se capitaliza con requisitos estrictos. La
publicidad y la capacitación NUNCA se capitalizan.

## C-9 — Provisiones, contingencias y compromisos

Provisión = pasivo de monto o fecha inciertos pero **obligación presente
probable y estimable** (garantías, litigios probables, reestructuras): Cargo
Gasto · Abono Provisión. Contingencia solo se revela, no se registra. No
registres provisiones sin confirmación del usuario: son estimaciones.

## C-11 — Capital contable

Movimientos SOLO por actos formales: aportaciones (acta de asamblea),
reembolsos, dividendos decretados (Cargo Utilidades acumuladas · Abono
Dividendos por pagar al DECRETO, no al pago), reserva legal (5% de la utilidad
neta anual hasta 20% del capital social — LGSM art. 20). Ante cualquier póliza
manual al capital, pide el documento que la soporta.

## B-4 — Estado de cambios en el capital contable (lo que el corpus sabe)

**El texto de la NIF B-4 vigente no está en el corpus** y ningún párrafo suyo
se cita aquí: está en el libro NIF 2026, de pago (como la B-3, decisión del
dueño del 17-dic-2026, #1308). Lo que sí se leyó, y dónde:
- La obligación de formularlo: RCFF art. 33, apartado B, fr. VI, «Formular los
  estados de posición financiera, de resultados, de variaciones en el capital
  contable, [...]» (accounting.md, con la liga y la huella del texto).
- Sus componentes, por la C-11 y la B-6: capital contribuido y capital ganado;
  en el ganado, las reservas, los resultados acumulados y los ORI (esta
  sección, C-11, y la fila «Capital ganado» de la tabla de abajo).
- Que las Mejoras 2026 precisan la B-4 sobre el capital ganado y los ORI
  netos, sin cambio contable, y que la B-4 de 2028 presenta aparte los
  ajustes retrospectivos por cambios en políticas y por correcciones de
  errores, como ajuste al saldo inicial de resultados acumulados (proyecto;
  «Cambios del CINIF 2026-2028», al final).
- Que los dividendos a los propietarios van en el estado de cambios en el
  capital o en notas, nunca en resultados (NIC 1, niif-marco-presentacion.md).

**Lo que este sistema presenta** (`statement equity show`, MNE-001-871,
src/services/reporting/equity-statement.ts): una columna por componente
(capital contribuido, reservas, resultados acumulados, resultado del
ejercicio y ORI) y cinco renglones (saldo inicial, movimientos de
propietarios, traspasos, resultado integral y saldo final), con el saldo
final amarrado al capital del balance general; si no casa, sale con código 4.
Las columnas salen de `fs_category` y de los roles del cierre
(`resultados_acumulados`, `resultado_del_ejercicio`, `resumen_de_resultados`),
nunca de un código. El barrido del cierre es un traspaso, no resultado. No hay
todavía renglón de ajustes retrospectivos: una corrección de errores asentada
contra resultados acumulados se lee como movimiento de propietarios; dilo si la
ves.

## B-15 — Moneda extranjera

- Reconocimiento inicial: tipo de cambio de la FECHA de la transacción.
- Al cierre: partidas monetarias (bancos, clientes, proveedores en USD) se
  revalúan al tipo de cierre; la diferencia va a resultados como fluctuación
  cambiaria (Cargo/Abono Pérdida/Utilidad cambiaria).
- Al cobrar/pagar: la diferencia entre el histórico y el tipo del día es
  fluctuación realizada.
- Partidas NO monetarias (inventario, PPyE comprados en USD) se quedan al
  histórico: no se revalúan.

## D-3 — Beneficios a los empleados

- Nómina devengada: Cargo Sueldos y salarios (+ carga social: IMSS patronal,
  Infonavit, SAR, impuesto sobre nómina) · Abono Sueldos por pagar · Abono
  ISR retenido · Abono IMSS retenido.
  El sistema lo hace en la póliza de `pay-run post` (MNE-001-941): lleva el
  ISN por estado (cargo 6119, abono 2137, lo mismo que `tax-deposit list`) y,
  con la clave del panel `payroll_wages_recognition` en
  `accrue_at_period_end` (la de omisión), se fecha al fin del periodo y abona
  el neto a 2160 Sueldos por pagar; una segunda póliza en la fecha de pago
  carga 2160 contra el banco. Con `on_payment_date`, una sola póliza en la
  fecha de pago, el neto al banco. El entero del ISN al estado no se registra ahí.
- **Aguinaldo, vacaciones, prima vacacional**: se devengan DURANTE el año
  (provisión mensual), no de golpe en diciembre (NIF A-1, cap. 20, devengación). El sistema
  lo hace: `runMonthlyProvisions` postea un asiento por corrida y deja la
  cédula por trabajador y periodo, y se pide con `mnemosine payroll accrue
  --period <YYYY-MM>` (con `--dry-run` para ver la cédula antes de postear).
- **PTU**: 10% de la renta gravable; la causada del ejercicio se provisiona
  contra resultados del mismo ejercicio. La base es de la ENTIDAD, no del
  salario de cada trabajador, así que NO cae en la corrida mensual de
  prestaciones: la propone `ptu close` al cierre del ejercicio — ver la
  tabla de abajo.
- **El tope por trabajador de la PTU, LFT art. 127 fr. VIII** (#1419,
  MNE-001-889; fuente: Cámara de Diputados, «Ley Federal del Trabajo»,
  «Última Reforma DOF 14-05-2026»,
  https://www.diputados.gob.mx/LeyesBiblio/pdf/LFT.pdf, leída el
  2026-12-15). «Artículo 127.- El derecho de los trabajadores a participar
  en el reparto de utilidades, reconocido en la Constitución Política de los
  Estados Unidos Mexicanos, se ajustará a las normas siguientes:». Fr. VIII
  («Fracción adicionada DOF 23-04-2021. Reformada DOF 24-12-2024»): «El monto de la participación de utilidades tendrá como límite máximo tres meses del salario del trabajador o el promedio de la participación recibida en los últimos tres años; se aplicará el monto que resulte más favorable al trabajador, y».
  El tope es POR TRABAJADOR: sólo el reparto lo calcula. `ptu close` no lo
  calcula: lo recibe como cifra capturada con su fuente (`--capped-amount` y
  `--cap-source`), y esa cifra es el total repartido de la hoja de
  `ptu allocate` (MNE-001-943; el texto de los arts. 120 a 127 y su
  lectura están en el manual de nómina, payroll.md). La paga `ptu run`:
  cargo Provisión de PTU · abono ISR retenido · abono Sueldos por pagar.
- Beneficios post-empleo / prima de antigüedad: cálculo actuarial — fuera del
  registro automático; refiere al actuario.

## D-4 — Impuestos a la utilidad

ISR causado: Cargo Gasto por ISR · Abono ISR por pagar. Los impuestos
DIFERIDOS (método de activos y pasivos por diferencias temporales) son cálculo
de cierre anual con juicio: propónlo solo como borrador de cierre y explica la
diferencia temporal que lo origina.

**La PTU pagada en el pago provisional (revisión de decisiones #1507).** La
LISR, en el texto de la Cámara de Diputados («Última Reforma DOF 13-11-2026»,
https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído el 2026-12-17),
art. 14 fr. II a), disminuye de la utilidad del pago «El monto de la
participación de los trabajadores en las utilidades de las empresas pagada en
el mismo ejercicio», «por partes iguales, en los pagos provisionales
correspondientes a los meses de mayo a diciembre del ejercicio fiscal», y «de
manera acumulativa». El mayor no dice cuánto se pagó, así que la cifra la
captura una persona: `filing workpaper generate --ptu-paid <importe>`. Desde el
pago de mayo, sin `--ptu-paid` el papel se bloquea con
`ISR-WP-PTU-NOT-CAPTURED` y no liquida nada; antes la tomaba como cero sin
decirlo, y el pago salía de más. Si en el ejercicio no se pagó PTU, se captura
`--ptu-paid 0`. De enero a abril no se resta nada y la bandera no se pide.
Ejemplo: PTU pagada 80,000.00, mayo resta 10,000.00 (un octavo); a la tasa del
30 % el ISR causado baja 3,000.00. Nunca digas una cifra de PTU pagada que la
persona no dio.

**El coeficiente de utilidad del pago provisional (revisión de decisiones
#1507).** La LISR (mismo texto, leído el 2026-12-17), art. 14 fr. I, toma «el
coeficiente de utilidad correspondiente al último ejercicio de doce meses por
el que se hubiera o debió haberse presentado declaración», y uno anterior sólo
«Cuando en el último ejercicio de doce meses no resulte coeficiente de
utilidad», «sin que ese ejercicio sea anterior en más de cinco años». La anual
se presenta «dentro de los tres meses siguientes a la fecha en que termine
dicho ejercicio» (art. 76 fr. V): la de 2026, a más tardar el 31 de marzo de
2027. El papel (`filing workpaper generate --form isr`) compara el coeficiente
capturado con la última declaración presentada o exigible al vencer el pago (el
día 17 del mes siguiente): si el coeficiente es de un ejercicio anterior y
ninguna captura dice que las declaraciones de en medio no dieron coeficiente, se
bloquea con `ISR-WP-COEFFICIENT-STALE`, nombra esos ejercicios y no liquida
nada; antes calculaba con el coeficiente viejo sin decirlo. Ejemplo: con el
coeficiente de 2025 (0.1000) e ingresos de 1,000,000.00, enero y febrero de
2027 (vencen el 17 de febrero y el 17 de marzo) liquidan 100,000.00 de utilidad;
marzo y abril (vencen el 17 de abril y el 17 de mayo) se bloquean y nombran
2026. La salida es capturar el coeficiente de 2026 (`annual figure record
--kind profit_coefficient --year 2026`) o, si esa declaración dio pérdida
fiscal y ningún coeficiente, decirlo: `annual figure record --kind
no_profit_coefficient --year 2026 --filed-on <fecha> --source <operación>`, sin
`--value` (tabla `income_tax_returns_without_coefficient`, de sólo agregar).
Entonces el papel usa el de 2025. La captura más reciente de un ejercicio
manda: un coeficiente capturado después del «no dio coeficiente» lo deja sin
efecto, y al revés. Nunca digas que una declaración dio pérdida: lo dice la
persona.

**Un coeficiente de cero no se usa (MNE-001-913).** El texto (Cámara de
Diputados, «Ley del Impuesto sobre la Renta», «Última Reforma DOF 13-11-2026»,
https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leído el 2026-12-18),
art. 14 fr. I, primer párrafo: «Se calculará el coeficiente de utilidad
correspondiente al último ejercicio de doce meses por el que se hubiera o debió
haberse presentado declaración. Para este efecto, la utilidad fiscal del
ejercicio por el que se calcule el coeficiente, se dividirá entre los ingresos
nominales del mismo ejercicio.» Cuarto párrafo: «Cuando en el último ejercicio
de doce meses no resulte coeficiente de utilidad conforme a lo dispuesto en
esta fracción, se aplicará el correspondiente al último ejercicio de doce meses
por el que se tenga dicho coeficiente, sin que ese ejercicio sea anterior en más
de cinco años a aquél por el que se deban efectuar los pagos provisionales.» Un
ejercicio sin utilidad no da coeficiente, y un cero liquidaría en nada todos los
pagos del año. Por eso `annual figure record --kind profit_coefficient --value
0` se niega (`annual.figure.coefficient_zero`, salida 4) y remite a `--kind
no_profit_coefficient`. Un cero ya guardado antes de esa negativa no se edita:
el lector lo salta como una declaración que no dio coeficiente, usa el último
coeficiente distinto de cero dentro de cinco años y el papel lo dice con el
aviso `ISR-WP-COEFFICIENT-ZERO-SKIPPED`. Ejemplo: 2025 capturado en 0 (la
anual presentada el 10 de febrero de 2026) y 2024 en 0.1250; con 1,000,000.00
de ingresos nominales en enero de 2026, la utilidad estimada es 125,000.00 y el
impuesto, a la tasa del 30 %, 37,500.00; antes el papel daba 0. Si el
coeficiente más reciente distinto de cero tiene más de cinco años, no hay
coeficiente y el papel se bloquea con `ISR-WP-NO-COEFFICIENT`.

**Los pagos provisionales ya hechos salen de lo declarado (MNE-001-912).** La
LISR, en el mismo texto de la Cámara de Diputados (leído el 2026-12-17), art.
14 fr. III: «Los pagos provisionales serán las cantidades que resulten de
aplicar la tasa […] pudiendo acreditarse contra el impuesto a pagar los pagos
provisionales del mismo ejercicio efectuados con anterioridad». El papel del
ISR provisional resta, sin bandera, el pago que determinó cada declaración de
ISR provisional vigente de los meses anteriores del mismo ejercicio, registrada
con `filing record --form isr` (una complementaria, con `filing correct`, la
sustituye), y nombra sus acuses. Resta lo determinado y no sólo lo pagado,
porque el pago es acumulativo desde enero: lo que quedó sin pagar se sigue
debiendo aparte, y el papel lo avisa con `ISR-WP-PRIOR-PROVISIONAL-UNPAID`.
`--prior-provisional <importe>` con `--prior-provisional-reason <motivo>`
sobrescribe la cifra, y el papel dice lo que daban las declaraciones. La
declaración anual y la PTU pagada no se registran ahí.

**Las pérdidas pendientes por ejercicio de origen (MNE-001-921).** La LISR
(Cámara de Diputados, «Última Reforma DOF 13-11-2026»,
https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf, leída el 2026-12-29),
art. 57: «La pérdida fiscal ocurrida en un ejercicio podrá disminuirse de la
utilidad fiscal de los diez ejercicios siguientes hasta agotarla.» «Cuando el
contribuyente no disminuya en un ejercicio la pérdida fiscal de ejercicios
anteriores, pudiendo haberlo hecho conforme a este artículo, perderá el derecho
a hacerlo en los ejercicios posteriores y hasta por la cantidad en la que pudo
haberlo efectuado.» Y sobre la actualización: «el monto de la pérdida fiscal
ocurrida en un ejercicio, se actualizará multiplicándolo por el factor de
actualización correspondiente al periodo comprendido desde el primer mes de la
segunda mitad del ejercicio en el que ocurrió y hasta el último mes del mismo
ejercicio», y lo pendiente «desde el mes en el que se actualizó por última vez y
hasta el último mes de la primera mitad del ejercicio en el que se aplicará». El
criterio 27/ISR/N del SAT (Anexo 7 de la RMF 2026, DOF 09-01-2026,
https://www.sat.gob.mx/minisitio/NormatividadRMFyRGCE/documentos2026/rmf/anexos/Anexo_7_RMF2026-09012026.pdf)
da el primer factor: el INPC de diciembre del ejercicio de la pérdida entre el de
julio. El 28/ISR/N dice que una declaración que aumenta la utilidad no pierde el
derecho a disminuir esa cantidad adicional.

`annual figure record --kind pending_tax_losses --loss-year <año> --value
<importe> --updated-through <AAAA-MM> --year <declaración>` captura la pérdida de
UN ejercicio (tabla `income_tax_pending_losses`, de sólo agregar): se capturan
todas las que la declaración deja pendientes, una por ejercicio de origen, y 0
la que ya se agotó. Rige la última captura de cada una. El papel provisional y
el anual las leen igual:

- Una pérdida sirve hasta el ejercicio de origen + 10. La de 2016 sirve en 2026 y
  no en 2027. En su último ejercicio entra y se avisa (`ISR-WP-LOSSES-LAST-YEAR`,
  `ISR-ANNUAL-LOSSES-LAST-YEAR`); después queda fuera y se nombra
  (`…-LOSSES-LAPSED`).
- Cada una se actualiza con su propio factor, y se toma primero la más antigua.
- Si el cociente de los INPC sale menor que 1, el factor que se aplica es 1 (CFF
  art. 17-A, citado arriba en la venta de activo fijo). Los dos papeles imprimen
  el factor aplicado y, a su lado, el cociente: `x 1.0000 …; INPC 0.9900 < 1, CFF
  17-A`. En `filing workpaper generate --json`, `factor` es el cociente y
  `factorApplied` lo que multiplicó la pérdida.
- El total se redondea una sola vez, sobre la suma: a centavos en el papel anual
  y a cuatro decimales en el provisional, que así entra a su liquidación, con la
  misma cifra que da una sola captura de todas. Los últimos decimales de cada
  línea son los del total: dos pérdidas de 100.20 a 1.0250 (102.705 cada una)
  suman 205.41 en el anual, que imprime 102.71 la más antigua y 102.70 la otra, y
  205.4100 en el provisional, que imprime 102.7050 y 102.7050. En el anual, lo
  aplicado más lo que queda es siempre la pérdida actualizada de su línea.
- Si falta el INPC de una, el papel retiene el impuesto y la nombra
  (`…-LOSSES-NOT-UPDATED`), y da igual los demás avisos: la que venció, la que
  está en su último ejercicio y la diferencia con la cifra única.
- Ejemplo, ya actualizadas: 2016 por 100,000.00 y 2023 por 50,000.00. El papel de
  2026 aplica 150,000.00 y avisa de 2016; el de 2027 aplica 50,000.00. Con una
  utilidad de 120,000.00 en 2026, 2016 se agota y quedan 30,000.00 de 2023: el
  papel anual imprime `losses_left_2016` y `losses_left_2023`.
- Si la declaración también tiene la cifra única, rigen las de por ejercicio, y
  si no suman lo mismo el papel lo dice (`…-LOSSES-DIFFER`), con cuatro decimales
  cuando el centavo no basta: 101.4699 y 101.4700. Con sólo la cifra
  única todo sigue como antes: esa cifra no dice qué parte venció, así que el
  papel no lo puede avisar.

Desde 2027 el art. 78-C limita, a quien pasa de 50 millones de ingresos
acumulables, lo que puede disminuir de pérdidas, y lo que ese límite no dejó
tomar «podrán disminuirse en los veinte ejercicios siguientes hasta agotarlas».
Ese plazo no se calcula: el aviso lo dice. Nunca digas de qué ejercicio es una
pérdida: lo dice la persona.

**Sin régimen fiscal declarado no hay pago (MNE-001-1312).** El papel es el del
régimen general (601, LISR art. 14: ingresos nominales por el coeficiente de
utilidad); en RESICO (626) el pago sale de lo cobrado menos lo pagado (art. 211)
y este papel no lo calcula. Una entidad que no declara su régimen bloquea el
papel con `ISR-WP-REGIME-UNDECLARED`: se declara con `mnemosine entity edit
<entidad> --tax-regime <código>`. Nunca supongas el 601 por ella.

**El pago provisional desde 2027: el control de deducciones (#1486).** El papel
del ISR provisional (`filing workpaper generate --form isr`) aplica desde el
pago de enero de 2027 dos reglas de la reforma a la LISR del DOF 13-11-2026,
leídas de `legal_parameters` al último día del mes del pago:

- **Ejercicio 2027 (Artículo Segundo fr. I del decreto).** Si la última
  declaración anual PRESENTADA a la fecha de vencimiento del pago (no una sólo
  exigible) muestra ingresos acumulables de más de 50 millones de pesos, el
  coeficiente capturado se multiplica por 1.0658 cuando sus deducciones
  autorizadas son a lo más 0.9667 × esos ingresos, y por 2.6162 si no; el
  coeficiente resultante NO se trunca a cuatro decimales (el RLISR art. 10 trunca
  el del art. 14 fr. I, que es el capturado). Las pérdidas pendientes se topan
  en 0.5000 × la utilidad del pago después de la PTU.
- **Art. 78-D, de 2027 en adelante.** Si los ingresos acumulables del ejercicio
  anterior (la declaración de la que vienen las pérdidas) pasaron de 50 millones,
  las pérdidas se topan en 0.5000 × esa misma utilidad. Cuando aplican las dos
  reglas el tope es UNO: no se aplica la mitad de la mitad.

Las cifras se capturan con `annual figure record --kind accumulable_income` y
`--kind authorized_deductions` (tabla `income_tax_annual_return_totals`, de sólo
agregar). Sin la cifra que la regla necesita, el papel se bloquea por clave
(`ISR-WP-NO-ACCUMULABLE-INCOME`, `ISR-WP-NO-AUTHORIZED-DEDUCTIONS`) y nombra el
comando. La política `isr_deduction_control_exclusion` (por omisión `none`, el
pago mayor) declara una exclusión del art. 78-E (fr. IV, VI, VII, VIII o IX):
con ella el papel calcula con el art. 14 solo y lo avisa. Fuera de este papel
quedan el límite anual de deducciones y de pérdidas de los arts. 78-A a 78-C
(#1422, #1388) y la base de la PTU, que toma las deducciones completas. Nunca
digas que una sociedad cae en una fracción del art. 78-E: lo decide el despacho.

Textos (Cámara de Diputados, «Ley del Impuesto sobre la Renta», «Última
Reforma DOF 13-11-2026», https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf,
leído el 2026-12-15). Art. 78-D: «Para los efectos del artículo 14, fracción II,
inciso c), de esta Ley, las personas morales residentes en México que en el
ejercicio inmediato anterior hayan obtenido ingresos acumulables de los
señalados en este Título superiores a 50 millones de pesos, que cuenten con
pérdida fiscal de ejercicios anteriores pendiente de disminuir de las utilidades
fiscales, sólo podrán disminuir por concepto de dicha pérdida fiscal el monto
que se obtenga como resultado de multiplicar la utilidad fiscal para el pago
provisional determinada en términos del artículo 14, fracción II, incisos a) y
b), de esta Ley, por el factor de 0.5000. Cuando la pérdida fiscal de ejercicios
anteriores pendiente de aplicar contra las utilidades fiscales sea inferior al
resultado obtenido en términos de este párrafo, únicamente se podrá disminuir
dicha pérdida.» Art. 78-E: «No aplicarán lo dispuesto en este Capítulo los
siguientes contribuyentes:» fr. IV: «Que sean declarados en quiebra en términos
de la Ley de Concursos Mercantiles.» fr. VI: «Que en el ejercicio de que se
trate tengan menos de cinco ejercicios fiscales de haber obtenido su inscripción
en el Registro Federal de Contribuyentes.» y «No será aplicable lo establecido
en esta fracción a los contribuyentes que de una persona moral preexistente
reciban, adquieran o por cualquier medio utilicen activos, inventarios,
derechos, contratos, concesiones, marcas, cartera de clientes o cualquier otro
bien indispensable para realizar actividades económicas similares a la de dicha
persona moral y cuenten con los mismos socios, accionistas o integrantes o que
los socios, accionistas o integrantes de la referida persona moral mantengan,
directa o indirectamente, el control o la administración de la que recibe,
adquiere o utilice los citados elementos.» fr. VII: «Que se trate de sociedades
que subsistan o surjan con motivo de la fusión de dos o más sociedades o la
escisión de una sociedad, que se encuentren dentro de los cinco ejercicios
fiscales a que se refiere la fracción VI de este artículo.» fr. VIII: «Las
instituciones de seguros en la realización de las operaciones propias de su
objeto.» fr. IX: «Que realicen la actividad de expendio al público,
distribución o comercialización de gasolinas y diésel, que cuenten con el
permiso correspondiente a que se refiere el artículo 76, fracción II, inciso b)
de la Ley del Sector Hidrocarburos.» (Las fr. I a III son los regímenes de
coordinados y agrícola y la maquila, que este sistema no lleva; la fr. V excluye
sólo el beneficio que nombra.) Decreto, Artículo Segundo fr. I: «Para efectos
del cálculo de los pagos provisionales establecidos en el artículo 14 de la Ley
del Impuesto sobre la Renta correspondientes al ejercicio fiscal de 2027, las
personas morales residentes en México que, en su última declaración anual
presentada, hayan obtenido ingresos acumulables de los señalados en el Título II
de la Ley del Impuesto sobre la Renta, superiores a 50 millones de pesos,
estarán a lo siguiente:» a) i.: «Cuando el total de las deducciones autorizadas
correspondiente a la última declaración anual presentada sea menor o igual al
resultado que se obtenga de multiplicar los ingresos acumulables del ejercicio
que corresponda por el factor de 0.9667, multiplicarán el coeficiente de
utilidad que resulte en términos del artículo 14, fracción I, de la Ley del
Impuesto sobre la Renta por el factor de 1.0658 y el coeficiente de utilidad
resultante se aplicará para el cálculo de los pagos provisionales establecidos
en el artículo 14 de dicha Ley.» a) ii. dice lo mismo «Cuando el total de las
deducciones autorizadas […] sea mayor», con el factor de 2.6162. b): «Los
contribuyentes que cuenten con pérdida fiscal de ejercicios anteriores
pendiente de aplicar contra las utilidades fiscales, sólo podrán disminuir por
concepto de pérdida fiscal a que se refiere el artículo 14, fracción II, inciso
c) de la Ley del Impuesto sobre la Renta, el monto que se obtenga como resultado
de multiplicar el factor de 0.5000, por la utilidad fiscal para el pago
provisional determinada en términos del artículo 14, fracción II, incisos a) y
b) de la citada Ley, después de aplicar el coeficiente de utilidad resultante a
que se refiere el inciso anterior.» Y: «Lo establecido en esta fracción no será
aplicable a los contribuyentes a que se refiere el artículo 78-E de la Ley del
Impuesto sobre la Renta.» Transitorio: «Único. El presente Decreto entrará en
vigor el 1 de enero de 2027.» RLISR art. 10 (Cámara de Diputados, «Última
Reforma DOF 06-05-2016»,
https://www.diputados.gob.mx/LeyesBiblio/regley/Reg_LISR_060516.pdf, leído el
2026-12-15): «Se calculará hasta el diezmilésimo el coeficiente de utilidad a
que se refiere el artículo 14, fracción I de la Ley.»

## D-5 — Arrendamientos

El arrendatario reconoce **activo por derecho de uso y pasivo por
arrendamiento** para casi todos los arrendamientos (excepciones: corto plazo
≤12 meses y bajo valor, que van directo a gasto). La renta simple mensual como
gasto solo es correcta bajo esas excepciones — si detectas rentas recurrentes
grandes de largo plazo, sugiere evaluar D-5 con el contador.

## C-13 — Partes relacionadas

Una operación con parte relacionada se registra como cualquier otra, pero
**exige revelación**: naturaleza de la relación, monto, saldos pendientes y
condiciones. Lo que la norma prohíbe es afirmar que fueron condiciones de
mercado sin sustento. Desde las Mejoras a las NIF 2026, toda entidad revela
además el total de beneficios del personal gerencial clave (ver «Cambios del
CINIF 2026-2028» abajo).

**Este sistema no la cubre.** No hay marca de parte relacionada en clientes ni
proveedores, ni informe que las agrupe. Si el contador identifica una, el
registro es correcto y la revelación se redacta fuera. Se nombra aquí para que
la ausencia sea medible: lo que no se nombra no se echa de menos.

## Lo que este sistema devenga, y lo que declara no devengar

La sección de cada NIF describe la NORMA. Ésta describe el MOTOR, que es otra
cosa y conviene no confundir.

**«Sin motor» quiere decir siempre lo mismo:** no hay registro, corrida ni
comando. El contador lo registra a mano; tú lo propones como borrador, nombras
la norma y dices qué parte es estimación. Nunca digas que el sistema lo
calcula, lo devenga o lo hará.

Los comandos de esta tabla que escriben los corre una persona: el catálogo de
comandos los declara no invocables por el agente. Los de consulta sí puedes
correrlos: `prepaid list`, `prepaid show`, `depreciation run` y
`report aged-receivable show`.

| Concepto | NIF | El sistema |
|---|---|---|
| Anticipos y pagos anticipados (1160) | NIF A-1 cap. 20, C-5 | **Devenga**, corrida mensual idempotente por entidad-periodo. `prepaid create` registra el calendario de un cargo que ya está en la 1160 (no postea); `prepaid run --period` o el paso `amortize-prepaids` de `closing run` postean el mes, al centavo: el último mes lleva el resto, y un calendario que empezó a cuatro decimales postea lo que queda recortado al centavo (MNE-001-862; vale igual para la 2158); `prepaid list` y `prepaid show` lo consultan. `prepaid cancel <id> --date --reason [--refund-account] [--dry-run]` termina un calendario antes de tiempo (MNE-001-888): deja en `mnemosine review` UN borrador por lo que el mayor todavía tiene del calendario (su total menos sus renglones vivos, al centavo), Cargo Gasto (o la cuenta que la persona nombre si el proveedor devuelve la prima: un banco o una cuenta por cobrar que no sea la de control) · Abono 1160, y deja su fila de auditoría con el motivo; un mes corrido después del mes de la cancelación se niega nombrando su póliza. No postea nada: el calendario sigue corriendo hasta que una persona aprueba el borrador; al aprobarlo queda `cancelled` y la corrida y la casilla del cierre lo saltan, y la aprobación se niega si el remanente o la fecha cambiaron desde el borrador. El corpus no trae el párrafo de la C-5 sobre un anticipo que deja de dar beneficio: el borrador sólo mueve lo que el mayor tiene a donde la persona dice. Ningún comando acorta un calendario sin terminarlo |
| Ingreso cobrado por anticipado (2158) | D-1 | **Devenga** por calendario. `deferred-revenue create` adopta un abono que ya está en la 2158 y registra su calendario (no postea); `deferred-revenue run --period` o el paso `recognize-deferred-revenue` de `closing run` postean el mes: Cargo 2158 · Abono Ingresos. El corte del primer mes lo fija `deferred_revenue_recognition_convention`. `deferred-revenue cancel <id> --date --remainder return|recognize --reason [--refund-account] [--dry-run]` es el espejo de `prepaid cancel` (MNE-001-888): el borrador carga la 2158 por lo que queda y abona Ingresos (`recognize`) o la cuenta que la persona nombre (`return`, obligatoria; ni la de control de clientes ni la de proveedores). Si el remanente se devuelve o se reconoce es un hecho del contrato, no una política: se pregunta cada vez, sin valor por omisión ni clave del panel. No emite la nota de crédito. El corpus no trae el párrafo de la D-1 sobre un contrato terminado antes de tiempo. Ningún comando lista ni acorta un calendario. Asignar el precio entre obligaciones, la contraprestación variable y el grado de avance: **sin motor** |
| Depreciación de propiedades, planta y equipo | C-6 | **Devenga.** `asset create` da de alta el activo (no postea) y niega un costo o un valor de rescate más fino que la unidad mínima de la moneda de los libros, nombrando el importe y sin recortarlo (MNE-001-1043), y `asset edit` niega por la misma clave el que la persona teclea así, mientras un activo guardado a cuatro decimales antes se sigue editando en lo demás (MNE-001-1179); un activo que llega de otro sistema trae su depreciación acumulada de apertura (`asset create --opening-accumulated`, MNE-001-886): se registra y no se postea (ya está en la balanza de apertura), al centavo, sin pasar de lo que su calendario reparte, y `asset edit` no deja la base por debajo de ella; `asset import --file <csv>` (MNE-001-1269) da de alta así el registro completo que hay detrás de la balanza de apertura, todos los activos o ninguno: no postea nada, niega un renglón sin fecha de adquisición o comprado después de la apertura, y con una diferencia en cualquier cuenta de control, por un centavo, nombra la cuenta y el importe y no carga; lo corre una persona; `asset list` y `asset show` imprimen por activo el costo, la acumulada (la de apertura más la de sus renglones vivos) y el valor en libros; `asset reconcile --as-of <fecha>` (MNE-001-886) concilia el registro con sus cuentas de control: por cuenta de activo y de depreciación acumulada, el costo y la acumulada (la de apertura más los meses cuya póliza tenía el mayor a esa fecha) de los activos adquiridos y no dados de baja a la fecha, contra el saldo del mayor; imprime ambos y la diferencia (mayor − registro) y sale con 4 si alguna cuenta difiere, y la casilla `asset-register-delta` del cierre compara lo mismo al último día del periodo y sólo avisa; `depreciation run --period` calcula la corrida y la muestra sin escribir; `depreciation post --period` o el paso `depreciate-assets` de `closing run` postean una póliza por activo. Cada mes se postea al centavo: el acumulado se redondea al centavo y el mes es la diferencia, así que 10,000.00 a 36 meses son 277.78, 277.78, 277.77…; el último mes cierra contra lo posteado y la vida suma su base, y un mes que nunca se posteó no se recupera; la acumulada de apertura cuenta como posteada, los meses anteriores al primero que este sistema posteó son suyos, y el último mes cierra la vida contra costo menos desecho con ella incluida (una apertura distinta del calendario la cierra ese último mes, o termina antes la vida); un activo que empezó a cuatro decimales sigue al centavo y su fracción queda para la póliza de ajuste de `ledger subcent correct` (MNE-001-862). La base (`base_depreciacion`: vida útil o tasa de la LISR) y el primer mes de los libros (`convencion_primer_mes`) los fija el panel; el calendario fiscal mexicano empieza en el primer mes usado completo (LISR art. 31, MNE-001-1354); se postea UN solo calendario; cada corrida escribe además el renglón del mes de la otra base (contable o fiscal) con `is_posted = false` y sin póliza, que nunca llega al mayor, y los meses ya corridos lo reciben en la siguiente corrida (MNE-001-885); `asset book diff --as-of` imprime por activo lo contable, lo fiscal y su diferencia temporal (fiscal − contable, insumo de la NIF D-4), en los meses que el libro contabilizado tiene vivos o pasado el fin de su calendario. **Sin componentes:** cada activo es una ficha, sin padre ni partes. **Unidades de producción:** `asset create` rechaza ese método, contable o fiscal, porque nada captura la producción del periodo. A un activo que ya estaba registrado así la corrida no le calcula ni le postea nada: lo omite y lo nombra, en `depreciation post` y en el paso `depreciate-assets`, que ya no falla por eso. `asset edit` lo saca de ahí cambiándole el método (hacia unidades de producción se niega, como en el alta). Su cargo del mes se registra a mano, y la casilla de depreciación del cierre lo cuenta según `depreciacion_faltante_al_cierre`. **MACRS** (Estados Unidos, MNE-001-989): un activo con método `macrs` lleva escrita su clase (`asset create --macrs-class 7-year`); sin ella el alta, `asset edit` y la corrida se niegan nombrando las clases, y cada por ciento de la tabla A-1 de la IRS Pub. 946 es de un ejercicio fiscal de la entidad, sea cual sea el mes de puesta en servicio (fuente citada en mnemosine.md). Capturar la producción: **sin motor** |
| Baja, venta o retiro de un activo | C-6 | **Baja sin importe y venta: borrador.** La familia `asset` tiene `asset create`, `asset edit`, `asset retire`, `asset dispose`, `asset restore`, `asset list`, `asset show`, `asset reconcile`, `asset category seed` y `asset category create`. `asset edit` corrige la ficha (costo, valor de rescate, vida, método, clase MACRS, fechas, cuentas) sólo mientras el activo no tenga una fila de depreciación viva: con una fila viva se niega y nombra las pólizas que hay que reversar antes; no postea nada y deja su fila de auditoría con el motivo. `asset retire <activo> --effective <fecha> --reason` SACA DE USO: deja el activo `inactive` con su fecha y su motivo en la auditoría; la corrida, su plan y el paso `depreciate-assets` dejan de depreciarlo, y la casilla de depreciación del cierre lo nombra como retirado; no postea nada, el activo sigue en los libros con su costo y su depreciación acumulada, y los meses ya contabilizados desde esa fecha se quedan y se nombran. `asset retire --undo --reason` lo devuelve al uso y nombra los meses que quedaron sin depreciación, sin correrlos. `asset dispose <activo> --date <fecha> --reason [--dry-run]` DA DE BAJA sin recibir nada (desecho, donación, siniestro): deja en `mnemosine review` UN borrador que abona el costo a la cuenta del activo, carga la depreciación acumulada de sus renglones vivos, más la de apertura (MNE-001-886), a su cuenta (costo y acumulada leídos al centavo) y lleva el valor en libros a pérdida (rol `perdida_baja_activo`, 6330; `account role seed` lo agrega a una entidad anterior); el corpus no trae el párrafo de baja de la C-6, y el resultado es el de la IAS 16 que resume niif-activos.md (contraprestación menos valor en libros, en resultados). No postea nada: el activo se sigue depreciando hasta que una persona aprueba el borrador; al aprobarlo queda `disposed` con su fecha, importe 0, método `no_proceeds` y la pérdida, la corrida lo salta y la casilla lo nombra como dado de baja. Qué meses se deprecian antes lo decide `asset_disposal_month_depreciation`: `through_previous_month` (por omisión) hasta el mes anterior a la baja, `through_disposal_month` hasta el mes de la baja, que debe contabilizarse primero; un mes vivo posterior se niega nombrando su póliza, y los meses de su vida sin renglón se nombran y la pérdida los absorbe (no los anteriores a su primer renglón vivo de un activo con acumulada de apertura: son de ella). Un activo retirado se puede dar de baja; uno dado de baja, ni retirarse ni darse de baja otra vez. La aprobación se niega si la depreciación acumulada, el costo o la fecha cambiaron desde el borrador. La venta (MNE-001-879 parte 3) es la misma orden con `--proceeds <importe> --proceeds-account <cuenta>`: el importe va sin IVA y al centavo, se carga a la cuenta que la persona nombra (un banco, o una cuenta por cobrar que no sea la de control de clientes, que se niega porque un renglón sin factura abriría la diferencia del auxiliar al cierre), y la diferencia contra el valor en libros va a utilidad (rol `utilidad_venta_activo`, 4330, otros ingresos) o a pérdida (6330); al aprobarse el activo queda con el importe, método `sale` y la utilidad o pérdida, y una corrección que cambie el importe o su cuenta se niega. Con `--cfdi-uuid <uuid>` en lugar de `--proceeds` (MNE-001-1028), el precio (SubTotal menos Descuento) y el IVA salen del CFDI de Ingreso que la entidad emitió por la venta (LIVA arts. 1o., 8o., 9o. fr. IV y 12: la venta de un bien usado por una empresa causa IVA): el borrador carga el total a la cuenta nombrada, abona el IVA al rol `iva_trasladado` (2120) y queda ligado al pre-registro del CFDI; mientras espera, `cfdi post` lo niega, y al aprobarse el CFDI se cierra como esa venta, sin factura de cliente, de modo que el precio nunca entra a 4100. Se niegan un PPD en libros mexicanos (el IVA se causa al cobrarse, art. 1o.-B, y la baja no tiene factura cuyo cobro lo libere), otra moneda y otros impuestos. Sin el CFDI, la venta va sin IVA, y en libros mexicanos `--proceeds` declara su tratamiento con `--vat-treatment` (revisión de decisiones #1505; LIVA art. 9o., texto leído el 2026-12-15 en https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf, última reforma DOF 12-11-2021): la fr. IV exenta «Bienes muebles usados, a excepción de los enajenados por empresas», así que la venta de un activo usado por una empresa causa IVA a la tasa del art. 1o.; sólo `exempt_land` («El suelo», fr. I) y `exempt_housing` (construcciones «destinadas o utilizadas para casa habitación», fr. II) van sin IVA, y `cfdi_to_follow` es la venta gravada cuyo CFDI está por llegar (CFF art. 29: se expide por el acto). Sin tratamiento se niega nombrando la fr. IV (`dispose_vat_treatment_required`); con `--cfdi-uuid`, sin venta o en libros que no son mexicanos, el tratamiento se niega como sobrante. El tratamiento queda en el `sale` del borrador. Una venta `cfdi_to_follow`, pendiente o aprobada y no reversada, sale en el papel de trabajo del IVA de su mes como hallazgo bloqueante `IVA-WP-ASSET-SALE-AWAITS-CFDI`, con su precio y su IVA pendiente a la tasa de `vat.standard_rate` en la fecha de la venta (50,000.00 → 8,000.00; migración 383), hasta que un CFDI quede ligado a su borrador (`ai_drafts.pre_registration_id`, la liga de la MNE-001-1061); aprobada la venta, `asset sale apply <activo> --cfdi-uuid <uuid> --reason` liga el CFDI que llegó después (MNE-001-1061): su precio (SubTotal menos Descuento) debe ser el importe aprobado, su IVA se contabiliza en una póliza propia (`source_type` `asset_sale_vat`, cargo a la cuenta del importe y abono a `iva_trasladado`) con la fecha de la venta, porque un PUE se cobra al venderse (LIVA arts. 1o.-B y 11), el borrador toma el CFDI y su pre-registro se cierra como esa venta; `cfdi post` lo niega nombrando el activo, y un CFDI que contradice el tratamiento declarado (exenta con IVA, `cfdi_to_follow` sin IVA) o de otro precio se niega; mientras el borrador espera, se rechaza y se da de baja otra vez con `--cfdi-uuid`. La ganancia fiscal (LISR art. 31, con INPC) no va en esta póliza, y el papel de trabajo del IVA cuenta el IVA de la venta en el mes en que su póliza lo abona a 2120 (LIVA arts. 1o.-B y 11: un PUE se cobra al venderse) y deja la venta fuera de la proporción del IVA acreditable (art. 5o.-C fr. II). Si la Fecha del CFDI es de otro mes que esa póliza, el papel no mueve el IVA: lo nombra con el aviso `IVA-WP-ASSET-SALE-CFDI-OTHER-MONTH` y las dos fechas, porque el IVA se causa el día en que se cobra el precio y ninguna de las dos lo prueba; una persona revisa ese día y, si fue de otro mes, lo declara en ese mes (MNE-001-1062). En qué mes sale ese IVA cuando `asset restore` deshace la venta lo decide `asset_sale_restore_iva` (revisión de decisiones #1507): con `keep_caused` (por omisión) el IVA de un CFDI cuenta una sola vez, en el mes de su primera baja, y se queda ahí mientras el CFDI siga vigente, porque una restauración no devuelve dinero y sólo una restitución documentada que identifique el CFDI original lo saca (LIVA art. 7o.): ni el mes de la restauración ni el de una baja posterior con el mismo CFDI lo mueven, una nota de crédito lo saca en el mes de su póliza y un CFDI cancelado ante el SAT sale en el mes de la restauración; con `restore_month` el papel sigue al mayor, lo resta en el mes de la restauración y lo vuelve a contar con la siguiente baja; con `sale_month` una venta restaurada no cuenta en ningún mes y el mes de la venta, si ya se declaró, necesita una complementaria (CFF art. 32). El mayor reversa la póliza entera con cualquier respuesta; donde el papel se aparta de la 2120, un aviso nombra el activo (`IVA-WP-ASSET-RESTORE-VAT-KEPT`, `IVA-WP-ASSET-SALE-VAT-ALREADY-CAUSED`, `IVA-WP-ASSET-SALE-UNDONE`) y el cotejo explica la diferencia. La póliza de una baja aprobada no se reversa ni se anula sola: `entry reverse`, `entry void` y toda otra puerta que reversa una póliza la rechazan mientras el activo siga dado de baja (`ASSET_DISPOSAL_NOT_REVERSIBLE`), nombrando el activo y sin escribir nada. Una persona deshace la baja con `asset restore <activo> --reason [--date]`: en una sola transacción el activo vuelve al estado que tenía antes de la baja, se limpian sus cuatro columnas de baja y la póliza se reversa en un periodo abierto; los meses de su vida desde la baja sin renglón vivo se nombran y la corrida los vuelve a tomar, y si uno de ellos, o el de la reversa, está cerrado (`hard_close` o `locked`) se niega nombrándolo. Un activo que estaba retirado vuelve retirado. Deshacer una venta reversa la póliza entera, con su importe, su IVA y su utilidad o pérdida (y la póliza del IVA de `asset sale apply`, el mismo día), y deja abierto otra vez el CFDI que tenía ligado |
| Inventarios y costo de ventas | C-4 | **Motor de costo por artículo: entradas, costo de ventas al facturar, recosteo y sus reportes.** `inventory item create`, `list` y `show` (MNE-001-1204, #1464) dan a la entidad artículos de mercancía sólo con `lleva_inventarios = perpetuos`; cada artículo nace con la fórmula de la clave `inventory_cost_formula` (promedio ponderado por omisión, o PEPS; UEPS se niega por clave, citando esta sección y la NIC 2 en libros NIF e IFRS, y nombrando la 1.2 en libros US GAAP) y con las cuentas de los roles `inventario` (1140), `costo_ventas` (5100) e `ingreso` (4100); un artículo de manufactura se niega. Nacen también los roles `ajuste_inventario` (5100) y `estimacion_inventario` (1149). **Movimientos y recosteo** (MNE-001-1205): `inventory opening record` carga las existencias de un artículo como su primer movimiento, sin póliza (el valor ya está en 1140 desde el saldo inicial). Todo movimiento pasa por el escritor de `inventory_movements`, que recalcula el historial entero del artículo por su fórmula: si un documento con fecha anterior, o una compra que cubre unidades vendidas sin existencia, cambia lo que debió costar una salida ya registrada, la diferencia se postea como póliza propia (Cargo/Abono Costo de ventas contra Inventarios) en un periodo abierto, o queda como borrador fechado en el primer periodo abierto si el del hecho está cerrado; nunca se reescribe una póliza posteada. **Entradas desde los gastos** (MNE-001-1206): la línea de un gasto que nombra un artículo (`bill create --line "…;item=<código>"`) debe ir a su cuenta de inventario, y `bill approve` escribe su entrada, fechada en la póliza del gasto y valuada en lo que la línea posteó (costo de adquisición, sin el IVA acreditable); `inventory receipt record --bill --line --item` da entrada a la línea de un gasto ya posteado que fue a 1140 sin nombrar el artículo, sin póliza; `bill void` reversa las entradas del gasto y el artículo se recalcula como si la compra no hubiera llegado. **Costo que llega después de su mercancía** (MNE-001-1213): la línea de un gasto que dice `landed=<gasto>:<línea>` (flete, aranceles; REST `landed_bill_line_id`) no es una compra de unidades: `bill approve` suma lo que posteó al costo de la entrada que nombra. Lo que sigue en existencia conserva su parte en la capa o en el promedio, y lo ya vendido la lleva a costo de ventas: con póliza propia fechada en la venta si su periodo está abierto, o con un borrador en el primer periodo abierto si está cerrado. `bill void` lo devuelve igual, y el gasto de la mercancía no se anula mientras lleve encima un costo así. Una rebaja de precio y un flete que llega como CFDI de la bandeja todavía no tienen este camino. **Costo de ventas al facturar** (MNE-001-1207): la línea de una factura que nombra un artículo (`invoice create --line "…;item=<código>"`, REST `item_id`) es una venta de él; `invoice issue`, en la misma transacción que la póliza de ingreso y con la fecha de la factura, escribe la salida por la fórmula del artículo y postea una segunda póliza (`auto_invoice`, origen `invoice_cost`): Cargo Costo de ventas · Abono Inventarios por línea, en las cuentas del artículo. Se permite vender sin existencia (respuesta 3 del dueño, 12 dic 2026): las unidades que faltan salen al costo actual y la compra que las cubra recostea la venta; un artículo que nunca tuvo costo sale en 0.00, no postea costo y la orden lo nombra. Una línea que nombra algo que no es un artículo de la entidad niega toda la emisión. **Devolución y anulación** (MNE-001-1208): `credit-note create --type devolucion --return <línea>=<cantidad>` dice las unidades que regresan y `credit-note issue`, con la fecha de la nota y en la transacción de su póliza, las regresa al costo que la venta debió tener y postea una segunda póliza (origen `credit_note_cost`): Cargo Inventarios · Abono Costo de ventas; una nota sin `--return` no mueve unidades. `invoice void` reversa la póliza de costo junto con la de ingreso, el mismo día, y las unidades vuelven a las capas de las que salieron al costo con que salieron; se niega si una nota ya regresó unidades de esa factura (se anula antes esa nota con `credit-note void`, que vuelve a sacarlas; MNE-001-1220). **Venta con CFDI emitido fuera del sistema** (MNE-001-1209): `cfdi post` registra su ingreso y `inventory sale assign --invoice --line --item --unit [--quantity]` dice qué artículo vendió cada línea; en una sola transacción escribe la salida con la fecha de la factura, cuyo periodo debe estar abierto, postea la misma póliza de costo (origen `invoice_cost`) y recostea las ventas posteriores del artículo. La unidad debe ser la del CFDI y la cantidad no pasa de la suya; una línea se asigna una vez. **Identificación específica** (MNE-001-1210): `inventory item create --specific` da de alta un artículo que no es intercambiable (NIC 2: para ellos es obligatoria), sin leer `inventory_cost_formula`; su apertura y cada entrada abren un lote, `inventory item show` los lista con su número y la venta nombra el suyo (`lot=` en la línea de la factura, `--lot` en `inventory sale assign`) y sale al costo de ese lote. Se niega una venta sin lote, de un lote no recibido a su fecha o por más unidades de las que tiene: un lote nunca queda en negativo. La devolución y la anulación regresan las unidades a su lote, y el gasto de un lote vendido no se anula. **Conteo físico** (MNE-001-1211): `inventory count record <artículo> --counted --as-of --source` compara lo contado con las unidades que los movimientos del artículo tienen a esa fecha; si cuadra no escribe nada, y si no, deja un borrador fechado en el conteo (`mnemosine/inventory-count`): un faltante se propone como merma, Cargo al rol `ajuste_inventario` (5100) · Abono Inventarios, a lo que costaría la venta de esas unidades por la fórmula del artículo, y un sobrante al revés, a su costo unitario actual. El IVA de un faltante no se calcula en la versión 1.0, y el borrador lo dice. La póliza y el movimiento nacen juntos cuando una persona aprueba el borrador, y la aprobación se niega si el artículo se movió después. Un artículo que se vende por lotes se cuenta lote por lote (MNE-001-1214): `--lot <número>` es obligatorio, el conteo se compara con lo que le queda a ese lote y el faltante sale de él a su propio costo; un sobrante de un lote se niega (`INVENTORY_COUNT_LOT_SURPLUS`), porque ninguna otra unidad le da un costo: se deshace la venta registrada contra ese lote por error o se registra la compra que falta. **Valor neto de realización** (MNE-001-1212): `inventory nrv record <artículo> --nrv --as-of --source` compara el importe que una persona captura, con su fuente, por todas las unidades en existencia a esa fecha, contra su costo; el sistema nunca lo estima. Si el costo es mayor, deja un borrador (`mnemosine/inventory-nrv`) con la baja: Cargo al rol `ajuste_inventario` (5100) · Abono según la clave `inventory_nrv_writedown_credit`, a la estimación (rol `estimacion_inventario`, 1149; `allowance`, por omisión: el artículo conserva su costo y la siguiente captura libera lo que las unidades vendidas ya no necesitan) o al inventario del artículo (`direct`: las ventas posteriores salen al costo rebajado). Si una captura posterior necesita menos baja, propone la recuperación, que nunca excede lo que se dio de baja (NIC 2, en `niif-activos.md`); en libros US GAAP no la propone, porque estos manuales no llevan esa regla. Que el importe sea por el total de las unidades, y que en PEPS la baja se reparta entre las capas por su valor, es lectura del sistema y no texto de la norma. También lo es que un artículo que se vende por lotes lleve una sola cifra por todos los que tiene (MNE-001-1214): la que se captura es la suma, lote por lote, del menor entre su costo y su valor neto de realización, para que un lote que vale más que su costo no esconda la pérdida de otro; con `direct` la baja se reparte entre los lotes por su valor. Nada se postea sin que una persona apruebe, y un periodo con ese borrador pendiente no se cierra. Nadie avisa todavía de un artículo sin captura al cierre. **El auxiliar contra su cuenta de control** (MNE-001-1214): `inventory reconcile --as-of <fecha>` compara, al final de un día, el saldo de las cuentas de inventario de los artículos (1140) con el valor de sus movimientos, y reparte la diferencia al centavo entre lo que la causa: una póliza que tocó la cuenta sin un movimiento que la nombre (registrada a mano, o una compra que ningún artículo recibió), la apertura, o un movimiento sin póliza. Nombra además los borradores del motor sin revisar, las ventas que siguen sin costo y los artículos cuyos totales no son los de sus movimientos. La lista de cierre lee lo mismo al último día del periodo (casilla `inventory-subledger-delta`): una diferencia bloquea el cierre (`inventory_subledger_difference_at_close` = `block`, por omisión) o sólo avisa (`warn`). La NIF C-4, como la resume este manual, y la NIC 2 miden el inventario al menor entre costo y valor neto de realización, pero no dicen qué hace un cierre con esa diferencia: el bloqueo es la opción conservadora por lectura del sistema. La estimación (1149) no entra en la comparación. Sólo aplica con `perpetuos` y al menos un artículo. **Los reportes** (MNE-001-1215), todos de lectura y sobre los movimientos como se postearon: `inventory card show <artículo> [--since --until]` es la tarjeta, con cada recosteo bajo el movimiento que corrige; `inventory valuation show --as-of <fecha>` da unidades, costo, estimación (1149) y neto de cada artículo al final de un día, y los compara con el mayor; `inventory cost-of-sales show --period <periodo>` da el costo de ventas por artículo y periodo fiscal (vendido, devuelto, anulado, recosteado), que es lo que el motor posteó a la 5100: el faltante de un conteo y una baja a valor neto no están ahí, aunque por omisión van a la misma cuenta. Una corrección cuenta en la fecha de su propia póliza, así que un mes cerrado no cambia por lo que se aprueba después; la que espera como borrador no está en ninguno de los tres hasta que se aprueba. **Límites del motor**: la apertura de un artículo es un solo lote, aunque la mercancía venga de varias compras; un flete que llega como CFDI de la bandeja no puede decir `landed=`; el gasto de una mercancía no se anula mientras un costo tardío siga sobre su entrada; una baja a valor neto no nombra un lote; no hay almacenes; una factura con unidades ya devueltas no se anula hasta anular la nota con `credit-note void`, que la saca también de cuentas por cobrar; una nota ya aplicada no se anula, y todavía no hay comando que deshaga su aplicación (MNE-001-1220). Una nota de crédito que llega como CFDI emitido todavía no regresa unidades. La política `lleva_inventarios` (por omisión `perpetuos`, LISR art. 76 fr. XIV; #1508): con `perpetuos`, el clasificador de CFDI ofrece cargar la compra a Inventarios (1140), a cualquier importe si el proveedor está marcado como de mercancía para reventa (`vendor edit --supplies-merchandise yes`); con `periodico` (RLISR art. 83, sólo para las actividades de la regla 3.3.3.2 de la RMF) o `directo`, la compra a ese proveedor va a Costo de ventas (5100, rol `costo_ventas`) y no se ofrece inventario. El ajuste anual de la 1140 a un solo total contado lo propone `annual inventory close` (MNE-001-884, el renglón siguiente), y no este motor: con `perpetuos` y sin artículos, las compras se quedan en la 1140 sin costo hasta ese ajuste; con `periodico` o `directo`, son costo desde el principio y el ajuste regresa a la 1140 lo que quedó. Ese ajuste no lo hace ninguno de los comandos de este renglón. Con `perpetuos` y artículos no hace falta: cada venta saca su costo y cada artículo se cuenta con `inventory count record` |
| Ajuste de fin de año al inventario contado | C-4 | **Motor al cierre, como borrador** (MNE-001-884, #1464). `annual inventory close --year --counted --source` toma el inventario contado al cierre, al costo y con su fuente, y propone para `mnemosine review` lo que lleva la cuenta de inventarios (1140, rol `inventario`) a ese total contra costo de ventas (5100, rol `costo_ventas`); no postea nada. Conteo por debajo de los libros: Cargo 5100 · Abono 1140; por encima: al revés; igual: no hay borrador. Con 500,000.00 de compras y 120,000.00 contados, el costo queda en 380,000.00 con `perpetuos` (borrador de 380,000.00 a costo) y con `periodico` o `directo` (borrador de 120,000.00 a inventarios). Avisa si con `perpetuos` el conteo rebasa los libros, o si el costo del ejercicio quedaría por debajo de cero: falta registrar una compra. Aprobado, la póliza queda en el periodo 13 como ajuste; la aprobación se rechaza si la 1140 cambió después del borrador. La clave `inventory_period_end_method` lo decide: `counted_adjustment_draft` (por omisión) o `no_adjustment`, con la que el comando se niega. Una entidad cuyos artículos tienen movimientos se rechaza: su conteo es por artículo. En el último periodo del ejercicio, la casilla `inventory-outflow-recorded` avisa, sin bloquear, de una 1140 con cargos y sin abonos en el año. No es herramienta del agente: el conteo es de una persona. No calcula el valor neto de realización, el IVA de un faltante ni el costo de lo vendido para el ISR |
| Intangibles | C-8 | **Amortiza por clase.** `asset category seed` siembra seis clases, todas tangibles (LISR arts. 34 y 35 a una entidad mexicana; tabla B-1 de la IRS Pub. 946 a una de Estados Unidos, MNE-001-990). `asset category create <nombre> --life-months|--life-years --asset-account --accum-account --expense-account` (MNE-001-887) da de alta otra clase —una licencia, una mejora a un local arrendado, cualquier intangible— con su vida y sus tres cuentas, cada una por código o id de la entidad, activa y que acepte movimientos; el nombre es único en la entidad sin importar mayúsculas, porque `asset create --category` la busca por él. `asset create` la toma y la corrida mensual la amortiza con el mismo motor: una licencia de 180,000.00 a 36 meses postea 5,000.00 al mes. Una clase sin tasa fiscal corre sobre su vida en cualquier base; en libros mexicanos la orden lo avisa al crearla, porque con `tasa_lisr` sus activos se deducirían más rápido de lo que la ley permite si caen en una fracción de los arts. 33 a 35. En libros mexicanos `--lisr-rate` le da la tasa máxima de su fracción: las de los arts. 34 y 35 están en la sección C-6 (MNE-001-1231); `deferred_charges|preoperative_expenses|deferred_expenses` son las de la LISR (texto de la Cámara de Diputados, «Última Reforma DOF 13-11-2026»), art. 33: «I. 5% para cargos diferidos. II. 10% para erogaciones realizadas en periodos preoperativos. III. 15% para regalías, para asistencia técnica, así como para otros gastos diferidos, a excepción de los señalados en la fracción IV», leída de `legal_parameters` (migración 392), nunca tecleada; con `tasa_lisr` la licencia de arriba al 15 % postea 2,250.00 al mes. La fr. IV (una concesión: la unidad entre sus años) no se carga. Qué fracción corresponde es lectura del art. 32 que hace el administrador. En una entidad de Estados Unidos la clase lleva su clase MACRS (`--macrs-class`), que toma un activo en MACRS que no escribe ninguna, y nunca una tasa de la LISR. El catálogo base sigue sin cuenta de intangibles: se crean con `account create`. No juzga qué se capitaliza (la C-8 y la IAS 38 de niif-activos.md dicen qué nunca) ni prueba deterioro. **Terrenos: se registran y no se deprecian** (la IAS 16 de niif-activos.md: «el terreno no se deprecia»). `asset category create Terrenos --non-depreciable` con sus tres cuentas da la clase sin vida, sin tasa fiscal y sin clase MACRS (las niega si se escriben); `asset create` registra el terreno sin vida, y la corrida mensual, su plan y la casilla de depreciación del cierre lo dejan fuera, sin asiento ni error (MNE-001-887 parte 2, migración 401, que relaja con autorización del dueño la vida mayor que cero que 003 exigía a todo activo y la conserva para los depreciables). Su venta no tiene deducción pendiente: la cédula fiscal sigue el art. 19 de la LISR (texto de la Cámara de Diputados, «Última Reforma DOF 13-11-2026»), «restarán del ingreso obtenido por su enajenación el monto original de la inversión, el cual se podrá ajustar multiplicándolo por el factor de actualización correspondiente al periodo comprendido desde el mes en el que se realizó la adquisición y hasta el mes inmediato anterior a aquél en el que se realice la enajenación»; un terreno de 2,000,000.00 vendido en 2,500,000.00 con factor 1.0500 deja 400,000.00. **Intangibles de vida indefinida: sin motor**: una clase `--non-depreciable` los registra, pero nada prueba su deterioro |
| Provisiones, contingencias y compromisos (garantías, litigios) | C-9 | **Sin motor.** No hay registro de provisiones ni revisión al cierre |
| Deterioro de activos de larga duración | C-15 | **Sin motor.** No hay prueba de deterioro ni cuenta de deterioro acumulado en el catálogo base; y como `asset edit` corrige los datos de alta de un activo sin depreciación posteada y no captura un deterioro, la corrida sigue calculando sobre el costo registrado después de un deterioro llevado a mano al mayor |
| Estimación para incobrables y cancelación de cuentas incobrables | C-3, C-16 | **Cuenta sembrada** (1129) y **sin motor.** `report aged-receivable show` da la antigüedad de saldos; nada calcula la estimación, y ningún comando cancela una factura por incobrable |
| Préstamos y otros pasivos financieros | C-19 | **Sin motor.** No hay registro de préstamos, tabla de pagos ni devengo de intereses. Un préstamo en moneda extranjera se revalúa al cierre sólo si el despacho marca su cuenta como monetaria (`account set <código> currency=USD monetary=true`, MNE-001-866); sin la marca, `closing fx revalue` la lista aparte y no la revalúa |
| Aguinaldo, vacaciones, prima vacacional | D-3 | **Devenga**, corrida mensual idempotente por entidad-periodo (`provisions-run.ts`): un asiento por corrida con cargo a 6116 y abono a 2202/2203/2204, cuentas resueltas por rol. El mes del aniversario se parte en dos tramos del art. 76. La base salarial (`provision_base_salarial`), el momento del reconocimiento de vacaciones (`devengo_vacaciones`) y los días de vacaciones por año de servicio (`vacation_days_schedule`: la tabla del art. 76 LFT por omisión, esa tabla más días o la tabla del despacho, nunca por debajo del art. 76; el finiquito lee la misma) y el divisor del salario diario (`daily_salary_divisor`: el sueldo anual ÷ 360 por omisión, art. 89 LFT, o ÷ 365; el finiquito divide igual) los fija el panel. **Un trabajador con condiciones propias** (`employee_benefit_terms`, `employee benefit-terms set`, que declara el administrador de la entidad: días de aguinaldo, prima vacacional y días de vacaciones adicionales, con su fuente y su fecha; revisión de decisiones #1502) devenga con las vigentes al último día del mes, y el finiquito con las vigentes a la baja; una cifra que no declara es la de la entidad, y el piso de la ley (LFT arts. 87 y 80) se comprueba sobre la cifra que se usa: el trabajador cuya fila quede por debajo sale nombrado en los errores de la corrida y no devenga. Se pide con `payroll accrue --period`, o corre en el paso `accrue-benefits` de `closing run`. **El pago en nómina consume primero la provisión**, según la política `benefit_payment_against_provision`. Con `consume_provision` (por omisión), la póliza de `pay-run post` carga a cada provisión lo que la corrida paga en renglones de tipo `aguinaldo`, `pto` o `vacaciones` (días de vacaciones) y `prima_vacacional`, hasta lo que la provisión tiene; el excedente va al gasto de sueldos en un renglón aparte. **El mes es la unidad:** el devengo del mes descuenta, prestación por prestación y nunca por debajo de cero, lo que las corridas fechadas en ese mes pagaron por encima de la provisión, así que un aguinaldo pagado el día 15 y devengado al cierre de ese mes queda una sola vez en resultados; su resultado dice cuánto descontó y cuánto no. Una corrida cuya póliza sigue como borrador en revisión no se cuenta y se nombra: el mes se devenga completo por ella, así que pide resolver el borrador antes del cierre, o reversar el devengo y correrlo otra vez. Con `expense_on_payment` todo el bruto va a sueldos, y la póliza se rechaza mientras la provisión de una prestación que la corrida paga tenga saldo. Las vacaciones pagadas dentro del renglón `salary` no se distinguen del sueldo y quedan en gasto: pide que se desglosen como `pto` o `vacaciones`. **Las pólizas anteriores a la regla se censan y se corrigen con un borrador:** `npm run census:benefit-payments -- --tenant <uuid> [--entity <uuid>]` nombra, por entidad, cada póliza de nómina que pagó una de estas prestaciones a sueldos cuando su provisión la tenía, con su mes, lo pagado y lo que una corrección movería, calculado de los hechos (`paycheck_earnings` y los cargos de la póliza a la provisión), nunca de una descripción; `npm run correct:benefit-payments -- --tenant <uuid> --entity <uuid>` enseña el borrador (cargo a cada provisión, abono a sueldos) y con `--draft --reason` lo deja para `mnemosine review`, uno por entidad y nunca dos veces; la política `benefit_payment_correction_period` lo fecha. Sólo pagos de un ejercicio abierto: los de un ejercicio cerrado se nombran y los corrige el contador contra resultados de ejercicios anteriores (B-1). El censo además AVISA, sin bloquear, cuando la provisión de vacaciones (2203) o la de su prima (2204) guarda lo devengado hace más del plazo del art. 81 de la LFT (seis meses tras cumplir el año de servicios; dieciocho meses si la empresa devenga día a día) y ninguna corrida lo ha consumido: el importe es de la entidad, no por trabajador. Los dos comandos los corre una persona, no son herramienta tuya, y ninguno postea |
| PTU causada | D-3, LFT 117, 120 y 127 fr. VIII, LISR 9 | **Motor al cierre.** `ptu close --year` propone la PTU del ejercicio como póliza BORRADOR en el periodo 13 y no postea nada. La base son tres cifras que captura el contador con su fuente (ingresos acumulables, deducciones autorizadas y la parte no deducible de los pagos exentos), sin restar la PTU pagada ni las pérdidas; el porcentaje se lee de `legal_parameters` (`ptu.rate`) al 31 de diciembre; el borrador es la PTU menos lo que el ejercicio ya abonó a la provisión (2205, rol `provision_ptu`), contra el gasto (6117, rol `ptu_gasto`). La fila `ptu.rate` vale 10 % desde el 2009-02-04 (Quinta Resolución de la Comisión Nacional, DOF 03-02-2009, que la Sexta, DOF 18-09-2020, mantuvo) y la carga la migración 353 (MNE-001-854). Desde el 1997-01-01 y hasta esa fecha también es 10 %, por la Cuarta Resolución (DOF 26-12-1996, https://dof.gob.mx/nota_detalle.php?codigo=4907063&fecha=26/12/1996: «Los trabajadores participarán en un diez por ciento de las utilidades de las empresas en las que presten sus servicios», en vigor «el día 1 de enero de 1997»), que carga la migración 413 (MNE-001-1050). Para un ejercicio anterior a 1997, o en una base sin migrar, se rechaza por clave (`LEGAL_PARAMETER_NOT_IN_FORCE`), nombrando la fecha desde la que hay fila y `npm run migrate`; el comando acepta `--year` desde 2000. **La base anterior a 2014 es otra:** el art. 9 de la LISR rige desde 2014, y de 2002 a 2013 la fijaba el art. 16 de la LISR 2002 (https://www.diputados.gob.mx/LeyesBiblio/abro/lisr/LISR_abro.pdf), que excluye el ajuste anual por inflación, toma las inversiones a su monto original y suma los dividendos en acciones. El comando calcula igual y avisa `PTU-BASE-LAW-BEFORE-2014`: el contador da como ingresos el resultado de la fracción I y como deducciones el total de la fracción II de ese artículo. La ley anterior a 2002 no se ha leído. Sólo para el régimen 601; con otro régimen declarado se niega. En una entidad que no lleva libros mexicanos (ni tiene a México como país ni lleva sus libros en NIF), `ptu close` y `ptu accrue` se niegan antes de exigir un periodo abierto y los roles, y nombran su país (MNE-001-995): la PTU es una obligación de la LFT (arts. 1o. y 117). **El tope de la LFT art. 127 fr. VIII** (texto arriba, en D-3) entra como cifra capturada: con `--capped-amount <importe al centavo> --cap-source "<cédula del reparto>"` el borrador es esa cifra menos lo provisionado, nunca por encima de la PTU bruta (si la excede, se niega), y el `calculation_metadata` guarda la PTU bruta (`ptu`), la cifra con tope y su fuente (`cap`) y `provision_cap: 'capped'`; la descripción de la póliza dice «capped by LFT art. 127 fr. VIII». Ejemplo: PTU bruta 110,600.00, reparto con tope 80,000.00: el borrador lleva 80,000.00, y no los 30,600.00 de pasivo de más. Sin la bandera el borrador es bruto, como antes (`provision_cap: 'gross'`), con el hallazgo PTU-CAP-NOT-APPLIED; con la clave del panel `ptu_provision_cap` = `capped_amount_required` (la de omisión es `gross`) se niega sin la cifra. El tope lo calcula la hoja de lectura `ptu allocate --year` (MNE-001-943), que reparte la PTU bruta de la póliza del cierre por días y salarios (LFT arts. 123 y 124) con los topes del art. 127 y dice lo que queda sin repartir; su total repartido es la cifra de `--capped-amount`. **El devengo mensual** (MNE-001-849): con la clave del panel `provision_ptu_mensual` en `si` (la de omisión es `no`, y con ella el comando se niega), `ptu accrue --period <AAAA-MM> --estimated-ptu <importe>` propone como BORRADOR del mes 1/12 de la estimación anual de la PTU que da el despacho, al centavo, contra los mismos roles (cargo a `ptu_gasto`, abono a `provision_ptu`), fechado el último día del mes; uno por entidad y mes (la misma estimación lo encuentra, otra se niega hasta anularlo o revertirlo). El sistema no estima la PTU: la cifra es del despacho. Ejemplo: estimación 96,000.00, 8,000.00 al mes; con los doce meses posteados, el cierre propone 110,600.00 − 96,000.00 = 14,600.00. Lo provisionado que resta el cierre son los abonos posteados del ejercicio a la provisión, sin los asientos revertidos ni sus reversas: un devengo de 8,000.00 revertido no cuenta, y el ajuste sube en 8,000.00; mientras haya un devengo mensual del ejercicio sin postear, `ptu close` se niega y lo nombra. La corrida mensual de prestaciones no toca la 2205, tampoco con `provision_ptu_mensual` encendida: lo declara en su resultado y, encendida, nombra `ptu accrue`. Reparto por trabajador: **hoja de lectura** (`ptu allocate`), sin escribir nada; su pago: `ptu run` calcula la corrida desde esa hoja (MNE-001-943, parte 2) y su póliza carga la provisión (2205, rol `provision_ptu`) por toda la PTU, nunca el gasto otra vez; `ptu void` la deshace antes de pagarla y la provisión regresa. PTU diferida: **sin motor** |
| Prima de antigüedad | D-3, LFT 162 | **Fuera de alcance, declarado.** Exige valuación actuarial —rotación, mortalidad, descuento—; una cuenta sin motor que la alimente es peor que ninguna, porque parece cobertura |
| ISR causado del ejercicio | D-4, LISR 9 | **Motor al cierre, como borrador.** `annual income-tax close --year` propone el ISR causado como borrador para `mnemosine review` y no postea nada: el resultado fiscal que captura el contador con su fuente por la tasa de `legal_parameters` (`income_tax.corporate_rate`) al 31 de diciembre, menos lo que el ejercicio ya cargó al gasto (6410, rol `isr_causado_gasto`), contra el ISR por pagar (2130, rol `isr_por_pagar`). También captura los pagos provisionales: dice lo que pedirá la declaración (causado menos pagos) y avisa si la 2130 no quedaría en esa cifra. Aprobado, la póliza queda en el periodo 13 como ajuste. Sólo para el régimen 601. No es herramienta del agente: las cifras son del contador. **El papel de trabajo del ISR anual** (MNE-001-850, parte 1): `annual income-tax show --year` lee del mayor el resultado contable del ejercicio (sin asientos de cierre) y lo lleva a los ingresos acumulables y las deducciones autorizadas con las partidas que el contador captura con su fuente en `annual income-tax record` (no deducibles del art. 28 y la parte no deducible de los pagos exentos de su fr. XXX, depreciación contable y deducción fiscal de inversiones de los arts. 31 a 35, ajuste anual por inflación de los arts. 44 a 46, costo de lo vendido del art. 39, anticipos del art. 17 fr. I, PTU pagada; tabla de sólo agregar de la migración 433; mientras nadie capture los pagos exentos no deducibles, el papel toma los que `annual exempt-pay calculate` da con los recibos de nómina, y si alguien los capturó manda la captura y nombra la diferencia, MNE-001-944, ver payroll.md); resta la PTU pagada (utilidad fiscal; la pérdida es la del art. 57) y las pérdidas pendientes de la declaración anterior que guarda `annual figure record`, por ejercicio de origen si se capturaron así (MNE-001-921, arriba), actualizadas a junio, hasta agotar la utilidad (resultado fiscal), y da el ISR a la tasa vigente y la base de la PTU. Desde 2027, por encima del umbral del art. 78-A, retiene las cifras del impuesto porque todavía no aplica sus límites, salvo que `isr_deduction_control_exclusion` excluya a la entidad. Es lectura: `ptu close` y `annual income-tax close` todavía reciben sus cifras por bandera. No calcula el diferido |
| Impuestos diferidos | D-4 | **Cuentas sembradas** (1310, 2300); el cálculo es de cierre anual y con juicio, se propone como borrador |
| Determinación mensual del IVA | A-1 cap. 20, LIVA 5o.-D y 6o. | **Motor mensual, como borrador** (MNE-001-915). La ley, de su texto oficial (Ley del Impuesto al Valor Agregado de la Cámara de Diputados, https://www.diputados.gob.mx/LeyesBiblio/pdf/LIVA.pdf, «Última reforma publicada DOF 12-11-2021», leída el 2026-12-21), art. 5o.-D: «El impuesto se calculará por cada mes de calendario» y «El pago mensual será la diferencia entre el impuesto que corresponda al total de las actividades realizadas en el mes por el que se efectúa el pago, a excepción de las importaciones de bienes tangibles, y las cantidades por las que proceda el acreditamiento determinadas en los términos de esta Ley. En su caso, el contribuyente disminuirá del impuesto que corresponda al total de sus actividades, el impuesto que se le hubiere retenido en dicho mes.» `filing post --form iva --period AAAA-MM` lee el papel de trabajo del mes y propone UN borrador para `mnemosine review`; no postea nada: cada renglón de la liquidación del papel sale de su rol al centavo (el trasladado de 2120, el acreditado de 1130 —con proporción, sólo la parte acreditada—, lo que retuvieron los clientes de 1146 y el saldo a favor anterior acreditado de 1131 `iva_a_favor`) y el resultado entra a 2122 `iva_por_pagar` o, si es a favor, a 1131: con 16,000.00 trasladado y 9,600.00 acreditable, Cargo 2120 16,000.00 · Abono 1130 9,600.00 · Abono 2122 6,400.00. Lo fecha la clave del panel `tax_settlement_entry_date`: `month_end` (por omisión, el último día del mes) o `filing_date` (el día de la declaración registrada con `filing record`, y sin ella se niega). Se niega con un hallazgo bloqueante en el papel, con otro borrador del mes en revisión o con uno posteado sin revertir. Aprobada, la póliza lleva `source_type = 'iva_settlement'` y el papel la deja fuera de sus amarres (ella y su reversa). El IVA retenido a terceros (2142) no entra: se entera aparte. El pago contra el banco, el del ISR provisional (1147 `isr_pagos_provisionales`) y el de las retenciones son de la parte 2 (1.1). Es la excepción a la regla de arriba: el catálogo te deja correrlo, porque las cifras son del papel y sólo escribe un borrador; nunca lo apruebes tú |
| Arrendamientos | D-5 | **Sin motor.** No hay activo por derecho de uso ni pasivo por arrendamiento; la renta se registra como gasto, que sólo es correcto bajo las excepciones de corto plazo y bajo valor |
| Partes relacionadas | C-13 | **Sin motor ni revelación** (ver arriba) |
| Otros Resultados Integrales | B-3 | **Categoría y cuenta existen** (3600, `fs_category = 'ori'`); qué se lleva al ORI lo decide cada caso |
| Capital ganado | B-6, C-11 | **Categoría existe** (`fs_category = 'earned_capital'`): la reserva legal 3150, los resultados 3200 y 3300 y el resumen 3900 se presentan aparte del capital contribuido (`equity`), con el rótulo «Reservas y resultados acumulados». El balance general presenta primero el capital contribuido y después el capital ganado, cuyo total («Total de Capital ganado», `earned_capital` en el informe, renglón `line = 'group'` en csv/json) suma esa categoría, el resultado del ejercicio aún no cerrado y el ORI, como lo define la C-11. El resultado de un ejercicio anterior cuyo asiento de cierre todavía no se registra no es del ejercicio: va en su propio renglón del capital ganado, «Resultados de ejercicios anteriores sin traspasar» (`unswept_prior_years`), y el balance avisa nombrando ese ejercicio (#1504). El cierre anual barre por rol (MNE-001-867): `resumen_de_resultados`, `resultado_del_ejercicio` y `resultados_acumulados`, sembrados en 3900, 3300 y 3200, y que `account role set` apunta a las cuentas del cliente (su 304.01, por ejemplo). En una entidad anterior a la migración 346, una de esas cuentas que alguien editó (otro código u otro subtipo) se quedó en `equity` hasta que una persona la reclasifique |

## B-1 — Cambios contables y correcciones de errores

- **Error del ejercicio EN CURSO** (detectado antes de emitir estados): se
  corrige en el propio ejercicio — en este sistema, REVERSA del asiento
  erróneo + asiento correcto contra los rubros originales, nunca edición.
- **Error de un ejercicio YA CERRADO**: no se reabre ni se borra nada — póliza
  de ajuste en el periodo actual con cargo/abono a **resultados de ejercicios
  anteriores / utilidades acumuladas**, aplicación retrospectiva en las cifras
  comparativas, y revelación.
- **Cambio de estimación** (vida útil, valor residual, % incobrables):
  prospectivo — solo afecta presente y futuro; JAMÁS recalcular
  retroactivamente la depreciación ya registrada.
- **Cambio de norma o política**: retrospectivo contra utilidades acumuladas,
  con revelación.
Distinguir error vs estimación decide si hay reversa: pregunta cuando sea
ambiguo.

## B-10 — Efectos de la inflación

Entorno **inflacionario** = inflación acumulada del trienio ≥ 26% (INPC);
hoy México está en entorno NO inflacionario: no se registran pólizas de
reexpresión ni REPOMO, pero las reexpresiones históricas previas se conservan
como parte del costo. En cada cierre anual se documenta la verificación del
entorno con el INPC: una persona la firma con `mnemosine closing attestation record
inflationary_environment <año> --text "…"` y el sello del ejercicio la espera
(MNE-001-869). El sistema no calcula la inflación del trienio.

## B-13 — Hechos posteriores al cierre

Entre la fecha de los estados y su emisión: hechos que evidencian condiciones
que YA existían al cierre **ajustan** las cifras con fecha del ejercicio que se
cierra (quiebra de un cliente que confirma incobrabilidad al cierre); hechos de
condiciones surgidas DESPUÉS solo se **revelan**, jamás modifican saldos. Un
dividendo decretado después del cierre NO es pasivo del ejercicio cerrado.
La revisión de hechos posteriores la firma una persona (`mnemosine closing
attestation record subsequent_events <año> --text "…"`) y el sello del ejercicio la espera
(MNE-001-869).

## C-15 — Deterioro de activos de larga duración

Con indicios (pérdidas recurrentes, obsolescencia, caída de demanda), se
compara valor en libros contra valor de recuperación (el mayor entre valor
razonable menos costos de disposición y valor de uso): el exceso es pérdida
por deterioro — Cargo Resultados · Abono Deterioro acumulado (complementaria
del activo), y la depreciación futura se recalcula. Es estimación con juicio:
propón solo con confirmación del usuario.

## B-3 — Estado de resultado integral: presentación (resumen propio)

Resumen propio, en nuestras palabras: no copia texto del CINIF. Por decisión
del dueño del 17-dic-2026 (#1308), la NIF se vende y su texto no entra al
corpus; se resume lo que pide, con el número de párrafo sólo donde se leyó en
una fuente abierta del CINIF. Hay dos normas, y no se mezclan.

**La NIF B-3 vigente** (desde el 1-ene-2013; rige hasta que entra la nueva).
Su texto está sólo en el libro NIF 2026, de pago: la página del libro,
https://www.cinif.org.mx/info_libro2026.php (leída el 2026-12-17), dice que el
libro la incluye. **Ningún número de párrafo de la B-3 vigente se verificó en
fuente abierta**, y aquí no se cita ninguno. Lo que se sabe de ella, y de
dónde:
- Desde 2013 los ORI van enseguida de la utilidad o pérdida neta, existe el
  resultado integral (de ahí el nombre del estado) y ya no se segregan
  partidas no ordinarias: lo cuenta la introducción del proyecto de la nueva
  B-3 (párr. IN2, fuente abajo).
- Tiene el rubro «resultado integral de financiamiento» (RIF), que la nueva
  elimina (proyecto, IN8). Que el RIF agrupa intereses, fluctuaciones
  cambiarias y REPOMO es resumen del corpus (niif-marco-presentacion, NIC 1,
  «vs NIF mexicanas»), no texto leído.
- Costos y gastos por función o por naturaleza, y uno o dos estados: resumen
  del corpus (niif-pymes-convergencia, B-3 ↔ NIC 1), no texto leído. La
  utilidad de operación es opcional y, si se presenta, deja fuera el RIF y la
  participación en otras entidades: resumen del corpus
  (niif-ingresos-arrendamientos), no texto leído.
- Qué renglones pide la B-3 vigente a cada clasificación, sus niveles mínimos
  y dónde pone la PTU y los otros ingresos y gastos: **no se verificó en
  fuente abierta**. No lo digas como norma.

**La nueva NIF B-3** (para ejercicios desde el 1-ene-2028; aplicación
anticipada desde el 1-ene-2027 sólo junto con la nueva NIF B-1, párr. 70.1).
Leída en el proyecto para auscultación del 31-jul-2025, que el CINIF publica
en abierto: https://www.cinif.org.mx/uploads/NIF_B-3_proyecto_auscultacion.pdf
(sha256 2b9c80cc15bdfb529529989437ff2716d026a06085451a5a63c489485eefe2e0,
leído el 2026-12-17). Es proyecto: el texto promulgado en dic-2025 está en el
libro NIF 2026 y no se verificó en fuente abierta, así que un número de abajo
pudo cambiar al promulgarse. Lo que pide, por párrafo del proyecto:
- **Uno o dos estados (51.6).** Dos: el estado de resultados, hasta la
  utilidad o pérdida neta, y el estado de otros resultados integrales, que
  parte de esa cifra, presenta los ORI y la participación en los ORI de otras
  entidades y cierra con el resultado integral. O uno solo, con las dos partes
  seguidas. Sin ORI en el periodo basta el estado de resultados, salvo que un
  comparativo se haya presentado en un solo estado (51.7). Es política
  contable: se usa con consistencia y cambiarla es retrospectivo por la NIF
  B-1 (51.8).
- **Cinco categorías (52.1.1; IN7):** operación, inversión, financiamiento,
  impuestos a la utilidad y operaciones discontinuadas. Operación es la
  residual: lo de las actividades principales y lo que no cabe en otra,
  frecuente o no (52.2.1); lleva las ventas o ingresos netos de descuentos,
  bonificaciones y devoluciones (52.2.4), los costos y gastos de operación, y
  los otros ingresos, costos y gastos (52.2.2, 52.2.7). Inversión: lo de las
  inversiones permanentes, el efectivo y sus equivalentes y los activos que
  rinden por sí solos (52.3.1). Financiamiento: lo de los pasivos que sólo
  obtienen financiamiento, y el interés de los demás pasivos cuando una NIF
  pide determinarlo (52.4.4, 52.4.6). El RIF desaparece: cada partida suya va
  a la categoría de la partida que la originó (IN8). Quien invierte o financia
  a clientes como actividad principal lo lleva a operación (52.1.2, 52.8).
- **Costos y gastos de la categoría de operación**, por naturaleza, por
  función o combinados (52.2.8, 52.2.18-52.2.19). Cada rubro usa un solo
  criterio, y rubros distintos pueden usar criterios distintos (52.2.9). Se
  elige lo más útil: lo que mueve la rentabilidad, cómo gestiona e informa la
  administración, la práctica del sector; y va por naturaleza lo que por
  función se repartiría de forma arbitraria (52.2.10). La elección es
  consistente y cambiarla es cambio de política contable retrospectivo
  (52.2.11).
  - Por naturaleza (52.2.12-52.2.13): según el recurso consumido, sin decir
    en qué actividad, desglosado en sus componentes principales; el proyecto
    da de ejemplo consumo de inventarios, beneficios a los empleados,
    depreciación con deterioro y baja de propiedades, comisiones,
    mantenimiento, rentas de corto plazo o bajo valor, publicidad y otros.
    **No presenta costo de ventas** (52.2.16).
  - Por función (52.2.14-52.2.17): según la actividad en que se consumió el
    recurso. Presenta el **costo de ventas aparte de los demás costos y gastos generales**
    (52.2.15), y ese costo de ventas lleva todo el costo de los inventarios
    vendidos según la NIF C-4. La utilidad bruta (ventas netas menos costo de
    ventas) es subtotal opcional (52.2.16). Los gastos generales van en rubros
    genéricos, comúnmente venta y distribución, administración e
    investigación (52.2.17). En notas, una descripción cualitativa de la
    naturaleza de lo que lleva cada rubro por función (61.1 b).
- **Subtotales y totales mínimos (52.7.1):** utilidad o pérdida de operación
  (toda la categoría de operación, 52.7.2); antes de financiamiento
  (operación más inversión, 52.7.3, salvo el caso del 52.8.14); antes de
  impuestos a la utilidad (52.7.5); de operaciones continuas, sólo si hay
  discontinuadas (52.7.6); y neta (52.7.7). Fuera de las categorías, la
  utilidad neta se reparte entre participación controladora y no
  controladora (52.7.9). Renglones mínimos del estado de resultados (54.1.1):
  ingresos ordinarios netos, gastos de operación según su categoría,
  participación en los resultados de asociadas y negocios conjuntos, impuesto
  a la utilidad, un solo importe de operaciones discontinuadas, y los que piden
  las NIF de instrumentos financieros (intereses por el método de interés
  efectivo y deterioro, entre otros).
- **ORI (53.1-53.14):** el estado de ORI parte de la utilidad o pérdida neta,
  presenta los ORI del periodo por naturaleza con su impuesto a la utilidad y
  su PTU (antes de efectos fiscales con esos efectos en renglones aparte, o
  netos con el desglose en notas, 53.2), la participación en los ORI de otras
  entidades (53.11) y el resultado integral, suma de los tres (53.13),
  repartido entre controladora y no controladora (53.14). Un ORI se recicla a
  resultados cuando se realiza (53.5, que remite a la NIF A-1 cap. 50); el
  reciclaje se presenta aparte en el estado o se revela en notas, y entonces
  el estado muestra los ORI netos de reciclaje (53.9-53.10).
- **Revelaciones de una entidad de interés público (67.1-67.2):** por qué
  eligió función, naturaleza o combinada, y, cualquiera que sea el rubro, la
  depreciación, la amortización, los beneficios a los empleados y los
  deterioros por naturaleza. Las MDM (sección 68) están en
  niif-marco-presentacion.
- **Transición (80.1-80.2):** deja sin efecto la B-3 vigente desde el
  1-ene-2013, y su aplicación inicial es cambio de política contable por la
  NIF B-1.

**Qué cambia en 2028**, en corto: de un estado con el bloque del RIF a cinco
categorías sin RIF (IN7-IN8), con subtotales mínimos (52.7.1); la utilidad de
operación, opcional hoy según el corpus, pasa a ser obligatoria.

**Lo que este sistema presenta hoy.** `getIncomeStatement`
(src/services/reporting/report-service.ts) devuelve los dos bloques de
siempre, ingresos y gastos, con la misma utilidad neta, y además los niveles
que esta sección sostiene (MNE-001-870;
src/services/reporting/income-statement-levels.ts): por función, la opción de
omisión de la clave `income_statement_classification`, el costo de ventas
aparte y la utilidad bruta (52.2.15-52.2.16); por naturaleza, sin costo de
ventas ni utilidad bruta (52.2.16); en los dos, la utilidad de operación con
los otros ingresos y gastos dentro (52.2.7, 52.7.2), el resultado de
financiamiento fuera de ella (el RIF de la vigente; la categoría de
financiamiento de la nueva, IN8 y 52.4), la utilidad antes de impuestos a la
utilidad (52.7.5) y la neta (52.7.7). Una cuenta está en el resultado de
financiamiento cuando lo dice (`account set <código>
income-statement-category=financing`, migración 397); la 6300 sembrada nace
marcada. Qué partidas lleva el RIF de la B-3 vigente (intereses,
fluctuaciones, REPOMO) no se leyó en fuente abierta: ninguna otra cuenta se
marca sola.

Debajo de la neta, una entidad con libros NIF presenta los ORI del periodo,
una cuenta por renglón, y el resultado integral, que es la neta más los ORI
(53.1, 53.13; src/services/reporting/comprehensive-income.ts). Los ORI son los
del estado de cambios en el capital contable, leídos de la misma función
(«B-4»): sin el cierre y sin los asientos que sólo mueven capital. La clave
`comprehensive_income_presentation` decide si va en un estado (la omisión: los
ORI siempre se ven, también en 0.00) o en dos (51.6, 51.8): el segundo parte
de la neta y cierra con el resultado integral, y no sale si ningún periodo
presentado tiene ORI (51.7). Ninguna cifra cambia con la respuesta. Cada
cuenta de ORI sale como está en libros: no se separan su impuesto ni su PTU
(53.2) ni el reciclaje (53.9-53.10), y no hay renglón de la participación en
los ORI de otras entidades (53.11) ni reparto entre controladora y no
controladora (53.14). Una entidad con libros US GAAP o NIIF conserva el estado
que tenía, que termina en la neta.

El texto por omisión de
`received_credit_note_cost` sigue sin citar la NIF B-3: el único párrafo leído
que pone el costo de ventas aparte de los gastos (52.2.15) es del proyecto de
la nueva B-3, no de la vigente.

## Cambios del CINIF 2026-2028: Mejoras 2026, Mejoras 2027 y B-4/B-6

Resumen de documentos del CINIF en abierto, leídos el 2026-11-24; no copia su
texto. El texto promulgado vive en el libro NIF 2026, que es de pago, así que
donde sólo hay proyecto se dice «proyecto» y se cita como tal.

- **Mejoras a las NIF 2026**, vigentes para ejercicios desde el 1-ene-2026,
  con aplicación anticipada en 2025. La página del libro NIF 2026 dice que el
  libro las incluye. Sección I (generan cambio contable):
  - **NIF B-11** (párr. 50.4): los flujos de efectivo de la disposición de
    activos de larga duración y de las operaciones discontinuadas se presentan
    de forma prospectiva; los estados de flujos de periodos anteriores que se
    presentan comparativos no se reformulan.
  - **NIF C-10** (párr. 32.6): un contrato de bienes de uso propio se trata
    como IFD sólo si al valuarlo inicialmente se designa a valor razonable con
    efecto en resultados, para eliminar o reducir una asimetría contable; el
    proyecto lo presenta como alineación con NIIF 9. Párr. 35.2.4 y 62.2.2: un
    instrumento contratado con una parte relacionada (p. ej. una permuta de
    tasa de la subsidiaria con su controladora) puede ser instrumento de
    cobertura en los estados individuales; en los consolidados esa cobertura se
    elimina, y la revelación dice si se celebró con partes relacionadas.
  - **NIF C-13** (párr. 61.10, nuevo, y 66.1): toda entidad revela el importe
    total de los beneficios a empleados del personal gerencial clave; la EIP lo
    segrega en beneficios directos a corto y largo plazo, pagos basados en
    acciones, beneficios por terminación y post-empleo. Es revelación de
    partes relacionadas, no un cambio a NIF D-3.
  - Sección II (precisiones sin cambio contable ni fecha de vigencia): NIF A-1
    y B-4 (capital ganado; en B-4 también los ORI netos), B-6 (párr. 56.1,
    pasivos a corto plazo), C-20 (cambio de modelo de negocio), D-4 (alcance:
    impuestos sobre una utilidad fiscal de base neta, no bruta), el párr. 60.1
    de revelación de todas las NIF particulares y el glosario.
  Fuentes: proyecto de auscultación del 15-sep-2025,
  https://www.cinif.org.mx/uploads/Mejoras_NIF_2026_PROYECTO_AUSCULTACION.pdf
  y la página del libro, https://www.cinif.org.mx/info_libro2026.php (leídos
  el 2026-11-24). El texto promulgado no se verificó en fuente abierta.
- **Mejoras a las NIF 2027: proyecto en auscultación**, fechado el
  31-ago-2026, con comentarios hasta el 30-sep-2026; propone vigencia para
  ejercicios desde el 1-ene-2027, con aplicación anticipada en 2026. El
  2026-11-24 la página de auscultación del CINIF lo seguía listando como
  proyecto y ninguna fuente abierta mostraba su promulgación: es propuesta, no
  requisito. Sección I del proyecto:
  - **NIF B-7**: cómo evaluar si lo adquirido es un negocio. Define sus
    elementos (insumos, procesos sustantivos y productos, párr. 32.1, nuevo);
    pide como mínimo un insumo y un proceso sustantivo (41.3.3); si casi todo
    el valor razonable de los activos brutos adquiridos está en un solo activo
    o grupo de activos similares, no es negocio (41.3.5), y entonces se
    reconocen activos y pasivos uno a uno, y el costo restante se reparte
    entre los activos no monetarios según sus valores razonables relativos
    (41.3.6). El párr. 49.1 precisa las fusiones entre entidades bajo control
    común (método de valor en libros).
  - **NIF D-1** (párr. 42.4.42, nuevo): anticipos de clientes en moneda
    extranjera. Por regla es partida no monetaria y queda al tipo de cambio
    histórico de la fecha de la transacción; sólo es monetaria cuando no obliga
    a entregar bienes o servicios en cantidad y características fijas y su
    precio no está garantizado, y entonces se convierte al tipo de cambio de
    cierre y la fluctuación va al estado de resultado integral.
  - **NIF D-4** (párr. 20.1 y 20.1A, nuevo): alcance. Lo que decide si un
    impuesto es a la utilidad es su base de cálculo fiscal (neta de ingresos
    menos costos y gastos), no la forma de pago ni quién lo recibe; un impuesto
    fuera de alcance se trata con NIF C-9.
  - Sección II (precisiones sin cambio contable):
    NIF A-2 Incertidumbres sobre negocio en marcha, C-8, C-9, C-19 y C-20.
  Fuentes: https://www.cinif.org.mx/uploads/Auscultacion_Mejoras_NIF_2027.pdf
  y https://www.cinif.org.mx/normatividad_nifenauscultacion.php (leídos el
  2026-11-24).
- **NIF B-4 y NIF B-6, cambios con vigencia 2028.** Van en los párrafos
  transitorios de la nueva NIF B-1 (en su proyecto, párr. 80.4 para B-4 y 80.5
  para B-6). La carta de auscultación del 31-jul-2025 propone que entren en
  vigor con las nuevas B-1 y B-3, el 1-ene-2028, con aplicación anticipada
  desde el 1-ene-2027. En B-4: remite a los requisitos de la nueva B-1 (10.2),
  presenta por separado los ajustes retrospectivos por cambios en políticas
  contables y por correcciones de errores (52.3.4), los trata como ajuste al
  saldo inicial de resultados acumulados (52.3.5) y elimina los párr. 53.1 y
  53.2. En B-6: remite también a la B-1 (10.2), amplía los criterios para
  presentar rubros adicionales por separado (52.14) y elimina los párr. 20.2,
  20.3, 52.4 y 59.3. Fuentes:
  https://www.cinif.org.mx/uploads/2025-Carta_Invitacion_Auscultacion_B1_B3.pdf
  y https://www.cinif.org.mx/uploads/NIF_B-1_proyecto_auscultacion.pdf
  (proyecto; leídos el 2026-11-24). El texto promulgado está en el libro NIF
  2026 y no se verificó en fuente abierta.
- **Qué páginas del CINIF son fuente abierta** (comprobado el 2026-11-24):
  `normatividad_listadonormas.php` (listado de normas promulgadas),
  `normatividad_plandetrabajo.php` (plan de trabajo), `exclusivo_mejoras.php`
  (Mejoras a las NIF) y `exclusivo_orientacion.php` (Orientaciones a las NIF)
  responden con una redirección HTTP 302 a `usuario_login.php?info=DENIED`,
  una pantalla que pide usuario y contraseña; el libro NIF 2026
  (`normatividad_NIF2026.php`) se consulta con usuario tras pagar una cuota.
  Una página tras login no es fuente abierta: no se cita como fuente de una
  afirmación. Las fuentes abiertas son la página de auscultación, la página
  informativa del libro y los PDF que el CINIF publica en `/uploads/`.

## Recordatorios transversales

- El registro contable sigue la NIF; el momento FISCAL (IVA acreditable al
  pago con REP en PPD, deducciones al pago para personas físicas) puede
  diferir — de ahí las cuentas puente "IVA pendiente de acreditar" / "IVA
  trasladado no cobrado" (ver mexico-cfdi).
- Sin documento soporte (CFDI, contrato, acta), un gasto es probablemente
  **no deducible** (6900) aunque contablemente sea gasto real.
- Ante la duda entre dos tratamientos: postulados, NIF A-1 cap. 20 (sustancia
  económica y devengación) → ver nif-marco.
