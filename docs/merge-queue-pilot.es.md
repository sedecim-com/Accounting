# Verificar una sola entrada de la cola de integración

> Gemela en español de [`merge-queue-pilot.md`](merge-queue-pilot.md) · source_sha: cbefdb7e83c7cefc813019927b35c6a0a803ddd9

Una marca verde en una solicitud de cambio (PR) no demuestra que el commit de la cola haya pasado sus pruebas ni recibido una revisión independiente.

1. Abre el PR. Anota la rama de destino, el último commit del PR y las revisiones que le corresponden.
2. Confirma que la cola solo contiene el PR previsto. Anota el commit de la base y el commit temporal del grupo. Detente si falta alguno.
3. En Actions, abre la ejecución de `merge_group` del commit del grupo, no la del commit del PR. Comprueba el número de intento y confirma que todos los trabajos obligatorios terminaron correctamente.
4. Verifica que la revisión independiente corresponde a ese mismo commit del grupo. Si cambian la base, el commit del PR, el commit del grupo, el intento o los integrantes del grupo, descarta la evidencia anterior y empieza de nuevo.
5. Incluso si recibes un mensaje de éxito, coteja manualmente el historial del PR con la rama de destino para confirmar el resultado. Si no coinciden o el resultado es incierto, detente, conserva los identificadores de ejecución y pide al responsable del repositorio que aclare la discrepancia. No reintentes la operación automáticamente.

Esta guía no activa la cola ni autoriza una fusión.
