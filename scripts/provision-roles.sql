-- ============================================================
-- PROVISIÓN DE ROLES DE BASE  (idempotente)
--
-- Tres principales, dos roles de Postgres:
--   · mnemosine_app    → la API. Solo DML, no posee nada, sujeta a RLS.
--   · mnemosine_owner  → el operador. Posee el esquema, corre migraciones,
--                       entra por túnel. Es también el break-glass.
--   · el cron de ingesta NO necesita rol: entra por la API.
--
-- Esto NO es una migración: crea objetos de nivel clúster y necesita
-- superusuario, así que vive aparte de la cadena de migraciones.
--
-- Ejecutar una vez:
--   psql "$SUPERUSER_URL" \
--     -v app_pw="$MNEMOSINE_APP_PASSWORD" \
--     -v owner_pw="$MNEMOSINE_OWNER_PASSWORD" \
--     -f scripts/provision-roles.sql
-- ============================================================

\set ON_ERROR_STOP on

-- ── 1. Los roles ──
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_owner') THEN
    CREATE ROLE mnemosine_owner LOGIN;
    RAISE NOTICE 'creado rol mnemosine_owner';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mnemosine_app') THEN
    CREATE ROLE mnemosine_app LOGIN;
    RAISE NOTICE 'creado rol mnemosine_app';
  END IF;
  -- R2: el rol de la verificación pública. SIN LOGIN: solo se asume con
  -- SET LOCAL ROLE dentro de la transacción de una consulta pública
  -- (src/database/consulta-publica.ts). Sus privilegios y políticas los
  -- reconcilia rls-policies.sql tras cada migración.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mnemosine_verifier') THEN
    CREATE ROLE mnemosine_verifier NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
    RAISE NOTICE 'creado rol mnemosine_verifier';
  END IF;
  GRANT mnemosine_verifier TO mnemosine_app;
  -- R3: el dueño de las vistas MATERIALIZADAS. Un REFRESH corre la consulta
  -- definitoria como el dueño de la vista; si ese dueño está sujeto a la RLS
  -- por inquilino, el refresco reconstruye la vista GLOBAL con los lentes del
  -- inquilino que casualmente traiga la sesión — o vacía, si no trae ninguno.
  -- BYPASSRLS aquí no abre ninguna lectura: el rol es NOLOGIN, nadie se
  -- conecta con él, y una vista materializada no re-corre su consulta al
  -- leerse (es una tabla-instantánea; su lectura se gobierna por GRANTs).
  -- La membresía a mnemosine_owner es para que refresh_reporting_views()
  -- (SECURITY DEFINER del operador) pase el chequeo de propiedad del REFRESH.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mnemosine_refresher') THEN
    CREATE ROLE mnemosine_refresher NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB BYPASSRLS;
    RAISE NOTICE 'creado rol mnemosine_refresher';
  END IF;
  GRANT mnemosine_refresher TO mnemosine_owner;
END $$;

-- NOBYPASSRLS es la línea que hace que las políticas signifiquen algo.
ALTER ROLE mnemosine_owner
  PASSWORD :'owner_pw' NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
ALTER ROLE mnemosine_app
  PASSWORD :'app_pw'   NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;

-- ── 2. Privilegios sobre el esquema ──
GRANT USAGE  ON SCHEMA public TO mnemosine_owner, mnemosine_app;
GRANT CREATE ON SCHEMA public TO mnemosine_owner;
-- El refresher necesita USAGE para correr la consulta del REFRESH y CREATE
-- porque ALTER ... OWNER exige que el dueño ENTRANTE pueda crear el objeto
-- en el esquema. No abre nada: es NOLOGIN y nadie puede conectarse con él.
GRANT USAGE, CREATE ON SCHEMA public TO mnemosine_refresher;
REVOKE CREATE ON SCHEMA public FROM mnemosine_app;

-- La app hace DML y nada más: sin DDL, sin TRUNCATE, sin REFERENCES.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO mnemosine_app;
GRANT USAGE, SELECT                  ON ALL SEQUENCES IN SCHEMA public TO mnemosine_app;
GRANT EXECUTE                        ON ALL FUNCTIONS IN SCHEMA public TO mnemosine_app;

-- Menos las bitácoras de sólo agregar. El GRANT de arriba dice ALL TABLES
-- y lo dice en serio: reprovisionar sobre una base ya migrada le devolvía
-- a la app UPDATE y DELETE sobre audit_log y sobre la bitácora que prueba
-- quién descifró la e.firma, deshaciendo en silencio lo que las
-- migraciones 033 y 035 habían revocado. El disparador seguía deteniendo
-- el acto, pero la barrera barata quedaba muerta sin que nada lo dijera.
--
-- Va guardado por la existencia de cada tabla porque este guion también
-- se corre sobre un clúster recién creado, antes de la primera migración.
-- La lista se declara con la misma forma que en src/database/rls-policies.sql
-- a propósito: son dos sitios que tienen que decir lo mismo, y el criterio
-- E0.3 de src/plan/criterios.ts las lee a las dos con el mismo patrón y falla
-- si divergen o si nombran una tabla sin disparador que la respalde.
DO $append_only$
DECLARE
  append_only text[] := ARRAY['audit_log', 'fiscal_credential_access_log', 'closing_packs', 'income_tax_annual_inputs', 'sat_download_packages', 'filed_tax_returns', 'filed_tax_return_credits', 'tax_balance_uses', 'journal_entry_payment_traces', 'migration_source_files', 'inventory_movements', 'income_tax_annual_return_totals', 'payroll_opening_ytd', 'income_tax_returns_without_coefficient', 'employee_benefit_terms', 'year_close_attestations', 'income_tax_annual_workpaper_items', 'policy_decision_history', 'income_tax_pending_losses'];
  t text;
BEGIN
  FOREACH t IN ARRAY append_only LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM mnemosine_app', t);
    END IF;
  END LOOP;
END
$append_only$;

-- And minus the law tables (MNE-001-655): the application adds law with its
-- date and does not rewrite it, and it only reads the two that no command
-- writes. The same two lists, in the same shape, as in
-- src/database/rls-policies.sql, where the reason is written; the criterion
-- law-tables-are-added-to-not-rewritten compares them. Guarded by existence for
-- the same reason as above.
DO $law_tables$
DECLARE
  law_tables           text[] := ARRAY['legal_parameters', 'inpc_serie', 'mx_isn_tasas_estatales'];
  law_tables_read_only text[] := ARRAY['tax_tables', 'tax_parameters'];
  t text;
BEGIN
  FOREACH t IN ARRAY law_tables || law_tables_read_only LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM mnemosine_app', t);
      IF t = ANY (law_tables_read_only) THEN
        EXECUTE format('REVOKE INSERT ON public.%I FROM mnemosine_app', t);
      END IF;
    END IF;
  END LOOP;
END
$law_tables$;

-- ── 3. Privilegios por defecto ──
-- Sin esto, cada tabla que cree una migración futura sería invisible
-- para la app hasta que alguien recordara concederla a mano.
ALTER DEFAULT PRIVILEGES FOR ROLE mnemosine_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mnemosine_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mnemosine_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO mnemosine_app;
ALTER DEFAULT PRIVILEGES FOR ROLE mnemosine_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO mnemosine_app;

-- ── 4. Traspaso de propiedad al operador ──
-- Necesario para que FORCE ROW LEVEL SECURITY tenga a quién forzar: si las
-- tablas siguen siendo de postgres (superusuario), RLS nunca se evalúa.
DO $$
DECLARE
  r       record;
  moved   int := 0;
  skipped int := 0;
BEGIN
  -- Las MATERIALIZADAS van a mnemosine_refresher, no al operador: el dueño
  -- es quien corre la consulta definitoria en cada REFRESH, y bajo RLS
  -- forzada un dueño sin BYPASSRLS reconstruye la vista global filtrada por
  -- el inquilino de la sesión (o vacía). Todo lo demás sí al operador.
  FOR r IN
    SELECT c.relname, c.relkind,
           CASE WHEN c.relkind = 'm' THEN 'mnemosine_refresher'
                ELSE 'mnemosine_owner' END AS dueno
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
      AND NOT c.relispartition
      AND c.relowner <> (SELECT oid FROM pg_roles
                          WHERE rolname = CASE WHEN c.relkind = 'm'
                                               THEN 'mnemosine_refresher'
                                               ELSE 'mnemosine_owner' END)
    ORDER BY CASE c.relkind WHEN 'r' THEN 0 WHEN 'p' THEN 0 ELSE 1 END
  LOOP
    BEGIN
      EXECUTE format('ALTER %s public.%I OWNER TO %I',
        CASE r.relkind
          WHEN 'S' THEN 'SEQUENCE'
          WHEN 'v' THEN 'VIEW'
          WHEN 'm' THEN 'MATERIALIZED VIEW'
          ELSE 'TABLE'
        END, r.relname, r.dueno);
      moved := moved + 1;
    EXCEPTION WHEN others THEN
      -- Las secuencias de columnas serial/identity cambian de dueño junto
      -- con su tabla; al llegar aquí ya están y la orden falla sin daño.
      skipped := skipped + 1;
    END;
  END LOOP;
  RAISE NOTICE 'objetos reasignados a mnemosine_owner: % (omitidos: %)', moved, skipped;
END $$;

-- The functions go to the operator too (MNE-001-387). Only the owner of a
-- function may drop it or replace it, and the migrations do both: on a database
-- migrated by another role before this script ran, 042 and 084 (DROP FUNCTION)
-- and 069 (CREATE OR REPLACE) fail with «must be owner of function». The remedy
-- for such a database is to run this script again, and then the migrations; an
-- applied migration is never edited.
-- The functions of an extension stay with whoever installed it. No error is
-- swallowed: a function left behind stops the next upgrade halfway.
DO $$
DECLARE
  f     record;
  moved int := 0;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS signature
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proowner <> 'mnemosine_owner'::regrole
       AND NOT EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_proc'::regclass
                          AND d.objid = p.oid
                          AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER ROUTINE %s OWNER TO mnemosine_owner', f.signature);
    moved := moved + 1;
  END LOOP;
  RAISE NOTICE 'functions given to mnemosine_owner: %', moved;
END $$;

-- ── 5. Verificación ──
SELECT rolname,
       rolsuper    AS es_superusuario,
       rolbypassrls AS ignora_rls,
       rolcanlogin AS puede_entrar
FROM pg_roles
WHERE rolname IN ('mnemosine_app', 'mnemosine_owner', 'mnemosine_refresher')
ORDER BY rolname;
