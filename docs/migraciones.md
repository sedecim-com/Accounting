# Migraciones: numeración y reparto de rangos

## Regla

Cada migración lleva prefijo de tres dígitos. `npm run migrate` **falla** si dos
archivos comparten número (`assertNumeracionUnica` en `src/database/migrate.ts`),
y el test `tests/database/migration-numbering.spec.ts` lo fija.

## Una sola corrida a la vez

`npm run migrate` toma un advisory lock de sesión
(`pg_advisory_lock(hashtextextended('mnemosyne:migrate', 0))`) antes de leer
`public.migrations`, y lo suelta en el `finally`, después del endurecimiento,
aunque una migración falle. Dos réplicas o dos despliegues que lo lancen a la
vez contra la misma base se forman: el segundo espera, relee la tabla y
aplica sólo lo que siga pendiente. El candado es por base, así que dos bases
del mismo clúster no se esperan. No tiene tiempo límite propio: lo acota el
paso de despliegue. Lo fija `tests/integration/migrate-advisory-lock.int.spec.ts` (#373).

Por eso `MIGRATION_DATABASE_URL` debe ser una conexión directa (de sesión),
nunca un pooler en modo transacción (el `-pooler` de Neon, el puerto 6543 de
Supabase): ahí el candado se toma en un backend y se suelta en otro, queda
tomado y la corrida siguiente espera sin decir por qué. Si al final
`pg_advisory_unlock` devuelve falso, la corrida sale en rojo con ese aviso.

## Duplicados históricos

Estos cuatro números quedaron duplicados antes de que existiera la guarda y **ya
están aplicados en bases desplegadas**. Renumerarlos rompería esas instalaciones,
así que se toleran de forma explícita:

| Número | Archivos |
|---|---|
| 012 | `012_ai_drafts_unique_source.sql`, `012_fix_mv_account_balance_summary.sql` |
| 014 | `014_ai_external_ops.sql`, `014_fiscal_credentials.sql`, `014_rls_tenant_isolation.sql` |
| 015 | `015_account_roles.sql`, `015_identities.sql` |
| 018 | `018_ai_sessions.sql`, `018_fix_account_roles_unique.sql` |

## A merged migration does not change

`npm run migrate` skips a file by its name, so a database that applied a
migration keeps the text it ran. A file edited afterwards changes the databases
created later and none created before. That is why an applied migration is
corrected with a new one, and why AGENTS.md reserves the edit of an old one to
an explicit human approval.

`docs/migration-fingerprints.txt` records the SHA-256 of every merged migration,
and `tests/database/migration-fingerprints.spec.ts` compares it with the tree
in every unit run (#1822):

- **A PR that adds a migration** adds its line with
  `npx tsx scripts/migration-fingerprints.ts --add`. The command only adds
  lines. Two PRs that add a migration conflict on the last line of the file,
  which is how the second one learns that its number was taken.
- **A PR that changes, deletes or renames a recorded migration** turns the spec
  red, and the failure names the file. The way out is a new migration.
- **An edit the owner approved** is recorded in the same PR with
  `--accept <file>`, which rewrites that line and no other. The PR says who
  approved it.

The file is in the format of `sha256sum`, so
`(cd src/database/migrations && sha256sum -c ../../../docs/migration-fingerprints.txt)`
checks it without the script.

**The one time all of this was set aside: the product's name (30 December 2026,
MNE-001-1459).** The owner authorized editing 35 applied migrations once, only to
spell the name Mnemosyne in their comments, their messages, the database roles and
the setup user, and to keep nothing that recognizes the earlier spelling. Every
database that existed then was a test one. A database created before that change
does not continue: `npm run migrate` skips those files by their name and would
leave it half way between the two spellings. Create a new one, and keep the old
one with the version that made it. Nothing deletes it.

What this does not do: a database does not know yet that a migration it applied
changed afterwards. `public.migrations` holds the file name only, and recording
the fingerprint there is the second task of #1822.

## El reparto de rangos, retirado

Aquí vivía una tabla que reservaba los números 031–053 por etapa del plan de
cierre («Última migración existente: **030**»). **Murió sin que nadie la
tocara**: las migraciones 031–037 las quemó el trabajo correctivo —auditorías,
bitácoras, la ligadura del REP, el etiquetado— y ninguna pertenecía a los
paquetes que los rangos reservaban. Una reserva que nadie consulta no
coordina: desinforma, porque promete un orden que el historial ya contradice.

La regla vigente es la simple:

- **Secuencial estricto.** El siguiente número es `max + 1` sobre lo que hay
  en `src/database/migrations/`. Este número no se escribe aquí: se pregunta
  al directorio, que es el único que no se desincroniza.
- **Los tres saltos son historia.** Antes de que esta regla tuviera guarda hubo
  tres saltos: 176 → 250, 250 → 310 y 310 → 324. Están aplicados en bases
  desplegadas y no se renumeran. El dueño decidió el 15 nov 2026 en #158 que
  manda `max + 1` desde ahí: desde la 325, `assertNextIsMaxPlusOne` en
  `src/database/migrate.ts` hace fallar `npm run migrate` ante cualquier número
  que no sea el siguiente, y `tests/database/migration-numbering.spec.ts` lo
  fija, junto con que ninguna migración nueva ocupe un número de 324 o menos.
- **La guarda decide, no este documento.** `assertNumeracionUnica` falla ante
  cualquier duplicado nuevo; los cuatro históricos de arriba son los únicos
  tolerados.
- **Dos sesiones que colisionen** en el mismo número lo descubren en el
  primer `npm run migrate` o en CI — que es más pronto y más fuerte que una
  tabla de reservas que había que recordar leer.

## Migraciones de datos bajo RLS: el piso y el opt-in

### La trampa

`npm run migrate` conecta como `mnemosyne_owner`, que **no** ignora RLS
(NOBYPASSRLS es deliberado: es también el rol de break-glass). Las tablas de
inquilino llevan `FORCE ROW LEVEL SECURITY`, que somete **también al dueño**, y
la política evalúa `app_current_tenant()` — un GUC que la sesión del migrador
no trae. Resultado: cualquier `INSERT...SELECT`, `UPDATE` o `DELETE` sobre una
tabla de inquilino lee **cero filas y termina «bien»**. Pasó tres veces antes
de volverse regla: la 025 (lo confesó la 026), y el 2026-08-31 se descubrió —
por una colisión de folio — que la 043, la 037 y la 040 corrieron igual de
mudas.

### El piso

`migrate.ts` ejecuta `SET row_security = off` al abrir la sesión. Eso **no**
desactiva RLS: le pide a Postgres que **lance 42501** («query would be
affected by row-level security policy») en cuanto una política fuera a
aplicarse, en vez de filtrar en silencio. Es el default de `pg_dump`, por esta
misma razón. Una migración de datos que olvide la RLS ahora truena nombrando
la tabla; el cuarto olvido no callará.

Lo fijan el criterio E0.2 del tablero («Una migración de datos que olvide la
RLS truena en vez de correr filtrada») y
`tests/integration/migracion-bajo-rls.int.spec.ts`, que reproduce la
semántica con un rol de utilería NOBYPASSRLS — la suite corre como
superusuario a propósito y por eso nunca vio el no-op.

### El patrón sancionado

Una migración de datos sobre tablas de inquilino declara el opt-in e itera
inquilinos (`tenants` está excluida de RLS) fijando el GUC por vuelta:

```sql
-- El opt-in: migrate.ts corre la sesión con row_security=off. Este bucle SÍ
-- maneja RLS a propósito; SET LOCAL muere con la transacción del archivo.
SET LOCAL row_security = on;
DO $seed$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    -- ...el DML, que ahora ve las filas de ESTE inquilino...
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$seed$;
```

El `SET LOCAL` es transaccional: `migrate.ts` envuelve cada archivo en
`BEGIN`/`COMMIT`, así que el opt-in de una migración no alcanza a la
siguiente. El criterio E0.2 falla si un archivo usa el bucle sin declarar el
opt-in — contra el piso moriría en el primer catch-up de una base rezagada.

**No** hay rol de migración con BYPASSRLS y es a propósito: un credencial
LOGIN que ignora RLS en el `.env` es exactamente lo que `rls-guard.ts` existe
para impedir, y `SECURITY DEFINER` del dueño no resuelve nada — bajo FORCE el
dueño sigue sujeto.

### Ensayadas como el dueño

Que un archivo declare el opt-in no prueba que su bucle alcance a cada
inquilino: la suite migra como superusuario, y ahí un bucle que nunca fija el
GUC pasa igual. Una migración con el opt-in queda **ensayada** cuando una
integración la aplica, con datos de inquilinos, como un rol NOBYPASSRLS dueño
de las tablas de una base endurecida (el banco de
`tests/integration/migration-340-under-rls.int.spec.ts`).
`tests/integration/migration-365-367-under-rls.int.spec.ts` lo hace con la 365
y la 367 sobre dos inquilinos, y muestra que el mismo archivo sin su bucle por
inquilino falla ahí (MNE-001-1142). Ese archivo lleva también el **censo**: cada
migración con el opt-in está en la lista de ensayadas, con la prueba que la
corre, o en la de no ensayadas, con lo que escribe; una nueva con el opt-in
hace fallar la prueba hasta que alguien la apunte en una de las dos. El
conteo se pregunta a ese archivo, no a este.

### Una migración que borra o sustituye una función

`DROP FUNCTION` y `CREATE OR REPLACE FUNCTION` sólo los puede correr el **dueño**
de la función. Donde el administrador migró antes de aprovisionar, las funciones
eran suyas, y la 042, la 069 y la 084 fallaban como `mnemosyne_owner` con
«must be owner of function». `scripts/provision-roles.sql` pasa hoy a
`mnemosyne_owner` toda función de `public` que no sea de una extensión, y
volver a correrlo repara una base que ya estaba así (MNE-001-387).
`tests/integration/mne-001-387-drop-function-ownership.int.spec.ts` lo ensaya
hasta la punta de la cadena, y lleva el censo de las migraciones con
`DROP FUNCTION`: una nueva la hace fallar hasta que alguien la cubra ahí.

### Censo del daño y su reparación (2026-08-31)

Auditadas todas las migraciones con DML en tiempo de migración (las 033/035/041
definen triggers: corren en tiempo de aplicación, con contexto):

| Migración | Bajo RLS al correr | Veredicto en la base de desarrollo |
|---|---|---|
| 009 | n/a | Tablas globales (`tax_*`), sin RLS: intacta. |
| 017, 018-fix | Sí | **Auto-verificantes**: si su `DELETE` de duplicados hubiera filtrado dejando alguno, el `CREATE UNIQUE INDEX` del mismo archivo habría tronado (el DDL no está sujeto a RLS). Registradas y sin duplicados residuales: limpias. |
| 025 | Sí | Sembró nada; ya reparada por la 026 (el precedente del patrón). |
| 037 | Sí | **No-op parcial**: 3 `bills` sin `cfdi_uuid` teniendo puente, 1 cliente intercompañía sin marca. |
| 040 | Sí | **No-op total**: 15 `range_proof` y 15 `zkverify_proof` seguían conteniendo `_test_value` — el secreto que la migración decía purgar. |
| 043 | Sí | Sembró nada; colisión de folio al crear la primera póliza post-R3. Re-corrida a mano como superusuario ese mismo día. |

La **048** re-corre las tres reparaciones (037 + 040 + 043) con el patrón
sancionado; cada paso es idempotente (`ON CONFLICT`/`GREATEST`, guardas `IS
NULL`, guardas por contenido), así que es inocua sobre bases sanas y sobre la
base de desarrollo ya reparada a mano. La 025/026/043 quedaron además
enmendadas en el árbol (el precedente de enmendar en sitio es la propia 025)
para que una base rezagada que llegue a ellas con RLS y datos siembre de
verdad en vez de errar contra el piso. Reparar una base = `npm run migrate`.

## Migraciones deliberadamente incompletas

Una migración que entrega MENOS de lo que su tabla espejo tendría no siempre
es un descuido. A veces es la regla de la casa aplicada: una columna que
ningún código escribe es capacidad declarada sin entregar, y `doctor` la marca
como huérfana. La alternativa —añadirla «para cuando llegue»— convierte el
esquema en una lista de intenciones.

Se registran aquí para que una auditoría futura no las cuente como huecos. Si
mañana alguien mira la 050 y ve medio espejo, la respuesta está escrita.

| Migración | Qué deja fuera | Por qué, y cuándo llega |
|---|---|---|
| **050** · `pagar` (F04) | `unapplied_at`, `unapplied_by` y `unapply_reason` en `payment_applications` — el espejo completo de `payment_allocations` sí las tiene. | `payment unapply` y `payment void` son de la fase 2 del catálogo. La clausura de una aplicación llegará en la migración que traiga el comando que la clausura, no antes. **Consecuencia deliberada mientras tanto**: las sumas de `payment_applications` NO filtran por `unapplied_at IS NULL`, porque no hay nada que filtrar. Son **tres** sitios: `postVendorPaymentEntry` (`ar-ap-posting.ts`), `remanenteDeVendorPago` y `applyVendorPayment` (`payment-service.ts`) — este último alimenta el objetivo acumulado del IVA, así que es el que peor derivaría. La fase 2 tiene que añadir el filtro en los tres el mismo día que añada la columna. **Completed by 105** (`a_payment_application_can_be_unapplied`, T11 · #98): the three columns arrive with `payment unapply`, the command that writes them, and the three sums —plus `billsAppliedBy` in `iva-cash-basis.ts`, the IVA base of a later payment on the same bill— read live rows only from the same commit. |

La cabecera de cada una de estas migraciones lleva su propio razonamiento
completo. Esta tabla es el índice, no el argumento.
