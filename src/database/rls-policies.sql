-- ============================================================
-- TENANT ISOLATION POLICIES  (canonical, re-runnable)
--
-- migrate.ts runs this file AFTER every migration, for a reason
-- learned the hard way: a hardening migration is a one-shot. It
-- protects what exists when it runs, and every table created by a
-- later migration is born WITHOUT a policy, silently.
-- It actually happened with ai_external_ops, created nine minutes later.
--
-- It is idempotent: DROP POLICY IF EXISTS + CREATE on every pass.
-- ============================================================

-- ============================================================
-- LA LISTA DE HIJAS, UNA SOLA VEZ (E1b)
--
-- Vive aquí arriba y no dentro del bucle que la usa porque AMBOS bucles la
-- necesitan: el de abajo para darles su política, y el directo para NO
-- dárselas. Desde la 077 las hijas llevan `tenant_id`, así que el bucle
-- directo —que selecciona por «tiene la columna»— empezaría a reclamarlas y
-- les crearía `tenant_isolation` ADEMÁS de `tenant_isolation_child`.
--
-- Y eso no es redundancia inofensiva: dos políticas PERMISIVAS sobre la misma
-- tabla SE COMBINAN CON OR. Una fila que cualquiera de las dos admita pasa, de
-- modo que el EXISTS cuidadoso de la hija —el que comprueba que el padre sea
-- visible— queda puenteado por la comparación directa, y al revés. Medido: un
-- cotejo que apunta al movimiento bancario de OTRO inquilino se insertaba sin
-- error bajo el contexto del primero.
--
-- Copiar la lista en los dos sitios habría sido la otra forma de romperlo: dos
-- listas que se desincronizan el día que alguien añada la hija número veinte.
-- ============================================================
DROP TABLE IF EXISTS _rls_hijas;
CREATE TEMP TABLE _rls_hijas(child text, fk text, parent text);
INSERT INTO _rls_hijas(child, fk, parent) VALUES
      ('journal_entry_lines',          'journal_entry_id',           'journal_entries'),
      ('invoice_lines',                'invoice_id',                 'invoices'),
      ('bill_lines',                   'bill_id',                    'bills'),
      ('payment_allocations',          'payment_id',                 'customer_payments'),
      ('payment_applications',         'payment_id',                 'vendor_payments'),
      ('credit_note_applications',     'credit_note_id',             'credit_notes'),
      ('inventory_layers',             'item_id',                    'inventory_items'),
      ('inventory_layer_consumption',  'item_id',                    'inventory_items'),
      ('depreciation_schedules',       'asset_id',                   'fixed_assets'),
      ('bank_transactions',            'bank_account_id',            'bank_accounts'),
      -- POR EL MOVIMIENTO, NO POR LA SESIÓN.
      --
      -- Colgaba de `reconciliation_session_id`, y esa columna la insertan sus
      -- dos únicos escritores SIEMPRE EN NULL. La política es `FOR ALL USING`
      -- sin `WITH CHECK`, así que en Postgres el USING hace también de check de
      -- INSERT: con la FK nula el EXISTS es falso y **ningún cotejo se puede
      -- insertar** bajo mnemosine_app. No se notaba porque la suite de
      -- integración corre como superusuario, con RLS inerte.
      --
      -- El padre correcto es el movimiento: `bank_transaction_id` es NOT NULL y
      -- existe siempre, mientras que la sesión es opcional por diseño (se cotea
      -- antes de abrirla). Y encadena bien: `bank_transactions` tiene su propia
      -- política por `bank_account_id`, así que el inquilino se deriva en dos
      -- saltos sin duplicar el predicado.
      ('reconciliation_matches',       'bank_transaction_id',        'bank_transactions'),
      ('paycheck_earnings',            'paycheck_id',                'paychecks'),
      ('paycheck_deductions',          'paycheck_id',                'paychecks'),
      ('paycheck_taxes',               'paycheck_id',                'paychecks'),
      ('garnishments',                 'employee_id',                'employees'),
      ('employee_benefit_elections',   'employee_id',                'employees'),
      ('employee_compensation_history','employee_id',                'employees'),
      ('ai_messages',                  'session_id',                 'ai_sessions'),
      ('xml_document_lines',           'xml_document_id',            'xml_documents'),
      ('webhook_deliveries',           'webhook_id',                 'webhook_subscriptions');

DO $mig$
DECLARE
  r          record;
  pred       text;
  applied    int := 0;
  -- users and sessions are excluded on purpose: the authentication path
  -- has to read them BEFORE knowing which tenant the caller belongs to.
  -- tenants is the root of the hierarchy and migrations has no scope.
  excluded   text[] := ARRAY['users', 'sessions', 'tenants', 'migrations'];
BEGIN
  FOR r IN
    SELECT c.relname AS tbl,
           bool_or(a.attname = 'tenant_id')                      AS has_tenant,
           bool_or(a.attname = 'tenant_id' AND NOT a.attnotnull) AS tenant_nullable
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')      -- ordinary or partitioned table
      AND NOT c.relispartition         -- partitions inherit from the parent
      AND a.attname IN ('tenant_id', 'entity_id')
      AND c.relname <> ALL (excluded)
      -- Las hijas tienen la suya y dos permisivas se suman con OR (E1b).
      AND c.relname NOT IN (SELECT child FROM _rls_hijas)
    GROUP BY c.relname
    ORDER BY c.relname
  LOOP
    IF r.has_tenant THEN
      -- Direct comparison: the cheap path.
      IF r.tenant_nullable THEN
        -- tenant_id NULL = shared global row (bitcoin anchors,
        -- integration events). The app already queries it that way.
        pred := 'tenant_id = public.app_current_tenant() OR tenant_id IS NULL';
      ELSE
        pred := 'tenant_id = public.app_current_tenant()';
      END IF;
    ELSE
      -- entity_id only: the tenant is resolved via legal_entities, which
      -- is in turn protected by its own policy.
      pred := 'entity_id IN (SELECT id FROM public.legal_entities'
           || ' WHERE tenant_id = public.app_current_tenant())';
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', r.tbl);
    -- FOR ALL with USING and no WITH CHECK: Postgres reuses USING to
    -- validate new rows, so a row cannot be INSERTED or MOVED into
    -- another tenant either.
    EXECUTE format('CREATE POLICY tenant_isolation ON public.%I FOR ALL USING (%s)', r.tbl, pred);

    applied := applied + 1;
  END LOOP;

  RAISE NOTICE 'RLS applied to % tables', applied;
END
$mig$;

-- ============================================================
-- PRIVILEGIOS DE LA APLICACIÓN (auto-reparación)
--
-- Los privilegios por defecto solo alcanzan a lo que crea el dueño del
-- esquema. Una tabla creada por OTRO rol —lo que pasó con siete de ellas
-- mientras MIGRATION_DATABASE_URL no existía— nace invisible para la app,
-- y el síntoma aparece semanas después como "permission denied".
--
-- Esto vuelve a otorgar sobre todo lo que el rol actual posee, en cada
-- migración. No falla si el rol de la app no existe (desarrollo local).
-- ============================================================
DO $grants$
DECLARE r record; n int := 0;
DECLARE
  -- Las bitácoras de sólo agregar. La lista es corta a propósito y no se
  -- deriva por heurística de nombre: hay una docena de tablas que PARECEN
  -- bitácora —policy_decisions, webhook_deliveries, ai_external_ops,
  -- blockchain_attestations, integration_events— y reciben UPDATE del
  -- código o son máquinas de estado. Meterlas aquí las rompería.
  -- El criterio para entrar es tener el disparador que rechaza UPDATE y
  -- DELETE (migraciones 033 y 035); esta lista es su reflejo, y
  -- src/plan/criterios.ts falla si las dos dejan de coincidir.
  append_only text[] := ARRAY['audit_log', 'fiscal_credential_access_log', 'closing_packs', 'income_tax_annual_inputs', 'sat_download_packages', 'filed_tax_returns', 'filed_tax_return_credits', 'tax_balance_uses', 'journal_entry_payment_traces', 'migration_source_files', 'inventory_movements', 'income_tax_annual_return_totals', 'payroll_opening_ytd', 'income_tax_returns_without_coefficient', 'employee_benefit_terms', 'year_close_attestations', 'income_tax_annual_workpaper_items', 'policy_decision_history', 'income_tax_pending_losses'];
  -- The law tables (MNE-001-655). Every firm of the installation reads the same
  -- rows, so the application adds law with its date and does not rewrite it.
  --   law_tables: the ones a command adds to (legal-parameter import, inpc
  --     import, isn rate set). SELECT and INSERT.
  --   law_tables_read_only: only migrations write them. SELECT.
  -- They are not in append_only: that list mirrors a trigger that stops the
  -- schema's owner too, and a reviewed migration has to be able to correct a
  -- published figure (070, 073, 349, 359). docs/RUNBOOK.md says how whoever
  -- administers the installation corrects one by hand.
  -- scripts/provision-roles.sql carries the same two lists, and the criterion
  -- law-tables-are-added-to-not-rewritten fails when they stop matching.
  law_tables           text[] := ARRAY['legal_parameters', 'inpc_serie', 'mx_isn_tasas_estatales'];
  law_tables_read_only text[] := ARRAY['tax_tables', 'tax_parameters'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_app') THEN
    RETURN;
  END IF;
  FOR r IN
    SELECT c.relname, c.relkind
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'S')
      AND NOT c.relispartition
      AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE public.%I TO mnemosine_app', r.relname);
    ELSIF r.relname = ANY (append_only) THEN
      -- Estas tablas son de sólo agregar, y este bloque corre DESPUÉS de
      -- todas las migraciones: sin la excepción, el GRANT general deshacía
      -- en la misma corrida el REVOKE de las migraciones 033 y 035 y
      -- dejaba la bitácora modificable otra vez. El disparador seguía
      -- deteniéndolo, pero la primera capa —la barata, la que Postgres
      -- aplica antes de ejecutar nada— quedaba muerta sin que nada lo
      -- dijera. fiscal_credential_access_log vivió así desde la 014, que
      -- sólo revocó FROM PUBLIC y por tanto nunca tocó a mnemosine_app.
      EXECUTE format('REVOKE ALL ON public.%I FROM mnemosine_app', r.relname);
      EXECUTE format('GRANT SELECT, INSERT ON public.%I TO mnemosine_app', r.relname);
    ELSIF r.relname = ANY (law_tables) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM mnemosine_app', r.relname);
      EXECUTE format('GRANT SELECT, INSERT ON public.%I TO mnemosine_app', r.relname);
    ELSIF r.relname = ANY (law_tables_read_only) THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM mnemosine_app', r.relname);
      EXECUTE format('GRANT SELECT ON public.%I TO mnemosine_app', r.relname);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO mnemosine_app', r.relname);
    END IF;
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'privilegios reaplicados sobre % objetos', n;
END
$grants$;

-- ============================================================
-- CHILD-TABLE POLICIES (tables with no tenant_id/entity_id)
--
-- The loop above only covers tables that carry the column. Child
-- tables (lines, allocations, paychecks' details…) reach their
-- tenant through the parent FK, so each gets an EXISTS policy.
-- The parent's own FORCED policy filters the subquery for the
-- querying role — the child inherits tenant scoping without
-- duplicating the tenant predicate.
--
-- Deliberately EXCLUDED (global/shared or pre-tenant):
--   tax_parameters, tax_tables (reference data; exchange_rates was here until
--     418 gave it a tenant, and the first loop covers it now),
--   identities (authentication path, runs before tenant context).
-- ============================================================

DO $child$
DECLARE
  m record;
  applied int := 0;
BEGIN
  FOR m IN
    SELECT child, fk, parent FROM _rls_hijas ORDER BY child
  LOOP
    IF to_regclass('public.' || m.child) IS NULL THEN
      CONTINUE;  -- table not created yet in this environment
    END IF;
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', m.child);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', m.child);
    -- Y SE BORRA LA DIRECTA SI QUEDÓ DE UNA CORRIDA ANTERIOR. Al excluir a
    -- las hijas del bucle directo, ese bucle ya no las visita y por tanto ya
    -- no las limpia: una base que corrió la versión anterior se quedaría con
    -- las dos políticas para siempre, que es justo el defecto que se cierra.
    -- Quien deja de crear algo tiene que seguir sabiendo retirarlo.
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', m.child);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_child ON public.%I', m.child);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_child ON public.%I FOR ALL USING '
      || '(EXISTS (SELECT 1 FROM public.%I p WHERE p.id = %I.%I))',
      m.child, m.parent, m.child, m.fk
    );
    applied := applied + 1;
  END LOOP;
  RAISE NOTICE 'child RLS applied to % tables', applied;
END
$child$;

-- ============================================================
-- DUEÑO DE LAS VISTAS — plana y materializada NO son el mismo caso
--
-- Una vista PLANA re-corre su consulta con los permisos de SU DUEÑO cada vez
-- que alguien la lee: si el dueño es un superusuario, la aplicación leía a
-- través de la RLS de TODOS los inquilinos. verify-isolation.sh ya comprobaba
-- esto y era su única comprobación en rojo. Reasignarla a mnemosine_owner
-- (NOBYPASSRLS) la devuelve al régimen normal.
--
-- Una vista MATERIALIZADA es lo contrario: es una tabla-instantánea. Leerla
-- NO re-corre la consulta (la aíslan los GRANTs y el WHERE entity_id, no las
-- políticas — una MV ni siquiera admite CREATE POLICY). Donde su dueño SÍ
-- importa es en el REFRESH: la consulta definitoria corre como el dueño, y
-- bajo RLS forzada un dueño sin BYPASSRLS reconstruye la vista GLOBAL con los
-- lentes del inquilino que traiga la sesión — o VACÍA si no trae ninguno.
-- R3 lo midió: refresh_reporting_views() devolvía «hecho» y dejaba cero
-- filas para todos. Por eso las 'm' van a mnemosine_refresher (NOLOGIN,
-- BYPASSRLS, lo crea provision-roles.sql): nadie puede conectarse con él y
-- el refresco vuelve a ver el clúster entero, que es su única función.
--
-- Silencioso cuando el rol no existe (entorno sin aprovisionar) y cuando
-- quien ejecuta no puede reasignar: es una mejora de postura, no un
-- requisito para que las migraciones corran.
-- ============================================================
DO $vistas$
DECLARE
  v RECORD;
  destino TEXT;
  reasignadas INT := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_owner') THEN
    RAISE NOTICE 'mnemosine_owner no existe: no se reasignan vistas';
    RETURN;
  END IF;

  -- Para que la vista siga funcionando tras el cambio de dueño, ese dueño
  -- necesita poder leer las tablas base: sin el GRANT previo, la reasignación
  -- la rompe entera con «permission denied for table accounts». BYPASSRLS
  -- salta políticas, no GRANTs, así que el refresher también lo necesita.
  BEGIN
    EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO mnemosine_owner';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_refresher') THEN
      EXECUTE 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO mnemosine_refresher';
      -- ALTER ... OWNER exige que el dueño ENTRANTE pueda crear en el
      -- esquema; sin esto la reasignación de abajo muere con 42501. Si quien
      -- corre no puede otorgarlo (no es dueño del esquema), provision-roles
      -- ya lo dio y esto es un eco inofensivo.
      BEGIN
        EXECUTE 'GRANT USAGE, CREATE ON SCHEMA public TO mnemosine_refresher';
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'sin privilegio para dar CREATE en el esquema al refresher';
      END;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'sin privilegio para otorgar lectura; no se reasignan vistas';
    RETURN;
  END;

  FOR v IN
    SELECT c.relname, c.relkind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('v', 'm')
  LOOP
    destino := CASE WHEN v.relkind = 'm' THEN 'mnemosine_refresher' ELSE 'mnemosine_owner' END;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = destino) THEN
      -- Sin refresher NO se cae al operador: una 'm' del operador refresca
      -- filtrada, que es peor que quedarse con el dueño actual y avisar.
      RAISE NOTICE 'el rol % no existe; la vista % queda con su dueño actual', destino, v.relname;
      CONTINUE;
    END IF;
    IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE relname = v.relname
                          AND relnamespace = 'public'::regnamespace)) <> destino THEN
      BEGIN
        EXECUTE format('ALTER %s public.%I OWNER TO %I',
                       CASE WHEN v.relkind = 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END,
                       v.relname, destino);
        reasignadas := reasignadas + 1;
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'sin privilegio para reasignar la vista %; queda con su dueño actual', v.relname;
      END;
    END IF;
  END LOOP;
  RAISE NOTICE 'vistas reasignadas a su dueño de régimen: %', reasignadas;
END
$vistas$;

-- ============================================================
-- R2 · LA VERIFICACIÓN PÚBLICA TIENE CAMINO SANCIONADO.
--
-- /public/v1 corre sin contexto de inquilino; bajo RLS forzada eso era cero
-- filas con mnemosine_app, y el feature empujaba a conectar el proceso con
-- un rol que ignora RLS — el despliegue que el guardián de arranque impide.
-- El camino sancionado: mnemosine_verifier (NOLOGIN, lo crea
-- provision-roles.sql) con SELECT de columnas ENUMERADAS sobre
-- legal_entities, SELECT sobre las cuatro tablas de atestación, y políticas
-- PROPIAS con el predicado público. El router lo asume por transacción
-- (SET LOCAL ROLE, src/database/consulta-publica.ts): un paso HACIA ABAJO
-- en privilegios. Si el rol no existe (clúster sin aprovisionar), se salta
-- con aviso — el mismo contrato que el GRANT general de arriba.
-- ============================================================
DO $verifier$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mnemosine_verifier') THEN
    RAISE NOTICE 'mnemosine_verifier no existe: corre scripts/provision-roles.sql; la verificación pública queda sin camino';
    RETURN;
  END IF;

  -- Columnas públicas ENUMERADAS: un SELECT * nuevo truena en vez de exponer.
  -- El RFC no está: no es dato público de verificación.
  -- tenant_id NO se sirve nunca: entra aquí porque la POLÍTICA lo necesita.
  -- Las tablas que sólo tienen entity_id (fiscal_periods, abajo) llevan un
  -- tenant_isolation cuyo predicado es
  --   entity_id IN (SELECT id FROM legal_entities WHERE tenant_id = ...)
  -- y esa subconsulta se evalúa con los privilegios de quien pregunta. Sin la
  -- columna, leer fiscal_periods muere con «permission denied for table
  -- legal_entities» — un error que apunta a la tabla equivocada. El router
  -- proyecta columnas explícitas, así que un GRANT no la pone en ninguna
  -- respuesta.
  GRANT SELECT (id, name, entity_type, incorporation_country, accounting_standard, is_active, tenant_id)
    ON legal_entities TO mnemosine_verifier;
  GRANT SELECT ON blockchain_attestations TO mnemosine_verifier;
  GRANT SELECT ON period_commitments      TO mnemosine_verifier;
  GRANT SELECT ON published_aggregates    TO mnemosine_verifier;
  GRANT SELECT ON bitcoin_anchors         TO mnemosine_verifier;
  -- fiscal_periods entra por el JOIN de GET /public/v1/entities/:id/aggregates:
  -- published_aggregates.period_id es un UUID, y un UUID no ordena, así que el
  -- rango ?from_period=/&to_period= sólo se puede cerrar por las FECHAS del
  -- periodo al que apunta cada extremo. Sin este GRANT esa consulta muere con
  -- «permission denied for table fiscal_periods» en cuanto el router asume el
  -- rol. Columnas ENUMERADAS: las cuatro que el rango necesita. Ni el estado
  -- del cierre ni quién lo cerró son dato público de verificación.
  GRANT SELECT (id, entity_id, start_date, end_date)
    ON fiscal_periods TO mnemosine_verifier;

-- CUIDADO CON LA MEMBRESÍA: una política `TO rol` aplica a TODO MIEMBRO de ese
-- rol, no sólo a quien lo asumió. Y mnemosine_app ES miembro de
-- mnemosine_verifier —tiene que serlo para poder hacer SET LOCAL ROLE—, así
-- que estas políticas, siendo PERMISIVAS, se sumaban con OR a tenant_isolation
-- y le abrían a la aplicación TODAS las filas activas de TODOS los inquilinos,
-- sin contexto de inquilino siquiera. Es la fuga que `verify-isolation.sh`
-- detectó: «sin contexto no ve ninguna entidad — obtenido 2, esperado 0».
--
-- Por eso cada predicado exige current_user = 'mnemosine_verifier': el rol
-- ASUMIDO, no el heredado. SET LOCAL ROLE cambia current_user, de modo que el
-- router público sigue leyendo y la aplicación, actuando como ella misma,
-- vuelve a quedar sujeta sólo a tenant_isolation.
  DROP POLICY IF EXISTS verificacion_publica ON legal_entities;
  CREATE POLICY verificacion_publica ON legal_entities
    FOR SELECT TO mnemosine_verifier
    USING (is_active = true AND current_user = 'mnemosine_verifier');
  DROP POLICY IF EXISTS verificacion_publica ON blockchain_attestations;
  CREATE POLICY verificacion_publica ON blockchain_attestations
    FOR SELECT TO mnemosine_verifier
    USING (current_user = 'mnemosine_verifier');
  DROP POLICY IF EXISTS verificacion_publica ON period_commitments;
  CREATE POLICY verificacion_publica ON period_commitments
    FOR SELECT TO mnemosine_verifier
    USING (current_user = 'mnemosine_verifier');
  DROP POLICY IF EXISTS verificacion_publica ON published_aggregates;
  CREATE POLICY verificacion_publica ON published_aggregates
    FOR SELECT TO mnemosine_verifier
    USING (is_simulated = false AND current_user = 'mnemosine_verifier');
  DROP POLICY IF EXISTS verificacion_publica ON bitcoin_anchors;
  CREATE POLICY verificacion_publica ON bitcoin_anchors
    FOR SELECT TO mnemosine_verifier
    USING (current_user = 'mnemosine_verifier');
  -- Con el mismo `current_user = 'mnemosine_verifier'` que las de arriba, y por
  -- la misma razón: mnemosine_app ES miembro del rol, y una política permisiva
  -- sin ese predicado le sumaría con OR TODOS los periodos de TODOS los
  -- inquilinos a su tenant_isolation.
  DROP POLICY IF EXISTS verificacion_publica ON fiscal_periods;
  CREATE POLICY verificacion_publica ON fiscal_periods
    FOR SELECT TO mnemosine_verifier
    USING (current_user = 'mnemosine_verifier');
END $verifier$;
