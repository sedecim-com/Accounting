# ADR-0009 · Se retiran la atestación simulada y los pagos simulados; un sello se ancla con la NOM-151

- **Fecha:** 2026-12-23
- **Estado:** aceptada por el owner (@vic2099). Recoge D-04 de [PRD-003](../prd/PRD-003-producto-completo.md) (#603, 2026-11-17, enmendada el 2026-11-18; MNE-001-537 y 544) y su respuesta Q11 del 2026-12-12 (#1289).
- **Relacionada:** #251 (el publicador de cifras públicas) y #374 (la constancia NOM-151).

## Contexto

El producto tiene dos piezas que aparentan un acto que no ocurre:

- **La atestación en blockchain.** Los adaptadores de cadena y el cliente de zkVerify declaran `simulado = true` (`src/services/blockchain/`): inventan el bloque, el costo y las confirmaciones, y no hay transacción en ninguna red. La migración 034 marcó esas filas, y `/public/v1` se niega a servirlas.
- **Los adaptadores de Stripe y Conekta.** Devuelven un cobro «exitoso» con un folio al azar (`src/services/integrations/payments/`). Ningún comando ni ruta cobra con ellos, pero se pueden configurar con la llave real de un cliente.

En el mismo módulo vive algo que sí sirve: el hash de cada asiento, el sello del periodo y el publicador de cifras. El owner decidió que eso no se retira. Lo que le falta es una prueba de tercero con fecha cierta. En México esa prueba es la constancia de conservación de la NOM-151, no una cadena pública.

## Decisión

1. **Se retiran** los adaptadores de cadena, zkVerify, el anclaje en Bitcoin, los compromisos y pruebas de rango simulados, sus rutas en `/v1` y en `/public/v1`, y los adaptadores de Stripe y Conekta.
2. **Se quedan** el hash del asiento, el sello del periodo, y el publicador con su configuración de divulgación.
3. **Las tablas de la migración 006 y sus filas se quedan como registro.** Ninguna se borra ni se reescribe, y lo simulado sigue marcado como simulado. La única excepción son las columnas que nadie lee, que retira la MNE-001-380.
4. **Un sello se ancla sólo con la constancia NOM-151,** pedida por `hash-stamper` (#374). zkVerify no queda ni como opción.
5. **Mientras un sello no tenga su constancia, no se sirve al público.** Es la regla de hoy, que se niega a servir lo simulado, con otro motivo.

**Qué cambia en las issues:**

| Issue | Se conserva | Se quita |
|---|---|---|
| #251 | MNE-001-380 y MNE-001-381 | De la 380, la alternativa de construir el retardo de publicación |
| #374 | MNE-001-268, y de la 269, guardar la constancia junto al sello | De la 269 y de los criterios de la issue, zkVerify como capa opcional |

**Lo que se descartó:**

- Conectar una cadena real: cuesta por transacción y no es la prueba que pide la norma mexicana.
- Dejar el código apagado: una simulación que nadie usa se sigue probando, documentando y explicando.
- Borrar las tablas: es historia, y la historia se conserva ([ADR-0006](0006-configurable-options-best-practice-default.md), decisión 2).

## Consecuencias

- Este ADR no cambia código. La 1.0 sale con las dos piezas y sus notas lo dicen; el retiro es de la 1.1, en dos tareas nuevas de #251: la atestación, y los adaptadores de pago.
- El hash del asiento lo escribe hoy la misma función que atesta (`orchestrator.ts`, `attestJournalEntry`), y sólo si la cadena está activa. El retiro tiene que separarlo primero, o ningún periodo podrá sellarse.
- Quitar rutas de `/v1` rompe un contrato publicado: `docs/openapi.json` y las notas de la 1.1 lo dicen.
- El retiro dice qué se hace con las llaves de Stripe o Conekta que alguien haya guardado en la bóveda.
- Entre la 1.1 y la 1.2 el publicador puede preparar cifras, pero no servirlas: la constancia depende de un endpoint que `hash-stamper` no tiene, según #374.
- Se revisa si `hash-stamper` no puede dar la constancia, o si un cliente pide cobrar desde el sistema: sería un adaptador real, con su propio plan.
