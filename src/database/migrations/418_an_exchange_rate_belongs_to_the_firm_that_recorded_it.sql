-- ============================================================
-- 418 · AN EXCHANGE RATE BELONGS TO THE FIRM THAT RECORDED IT (#599 · MNE-001-656)
--
-- Every rate in the table was typed by a person of some firm: there is no
-- official download yet. So a rate, whatever source it names, belongs to the
-- firm of whoever recorded it, and another firm records its own. A row with no
-- tenant is a figure published for the whole installation.
--
-- 1. `tenant_id`, which can be empty. Its default is the firm of the session.
-- 2. The rates already stored go to the firm of the user who recorded them. One
--    whose user is not known here stays shared.
-- 3. The key is one figure per firm, pair, date, type and source. NULLS NOT
--    DISTINCT: the shared rows are one more owner, not a way around the key.
-- 4. A firm's session reads the shared rows and does not write them. The policy
--    of rls-policies.sql has one predicate for reading and writing, so the
--    writing half is a trigger.
-- 5. `exchange_rates_of(tenant)` says once which rates a firm reads: its own,
--    and a shared one unless it recorded the same figure (day, type, source and
--    pair, in either direction). Every reader takes its rows from there.
-- 6. `get_exchange_rate` takes the tenant. Nothing else about it changes: the
--    body is the one of 084, reading from `exchange_rates_of`. The signature
--    grows, so the old one is dropped: left in place it would be an overload.
--
-- CONTRACT: schema. A column, a wider key, and a function with one more
-- argument. No rate changes its value. `users` and, until rls-policies.sql runs
-- after this file, `exchange_rates` have no row security, so step 2 reads every
-- row without a loop over the tenants.
-- ROLLBACK: only while no two firms hold the same figure: put back the
-- constraint of 057 and the function of 084, then drop the trigger, the two
-- functions and the column.
-- ============================================================

ALTER TABLE exchange_rates
    ADD COLUMN tenant_id UUID REFERENCES tenants(id);

UPDATE exchange_rates r
   SET tenant_id = u.tenant_id
  FROM users u
 WHERE u.id = r.created_by;

ALTER TABLE exchange_rates
    ALTER COLUMN tenant_id SET DEFAULT public.app_current_tenant();

COMMENT ON COLUMN exchange_rates.tenant_id IS
    'The firm that recorded the rate, whatever source it names (MNE-001-656). Empty: a figure published for the whole '
    'installation, which every firm reads when it has not recorded its own.';

COMMENT ON TABLE inpc_serie IS
    'La serie mensual del INPC. Global por diseño: el índice de un mes es un hecho del país, no del inquilino. Lo que se acota es la escritura.';

ALTER TABLE exchange_rates
    DROP CONSTRAINT uq_exchange_rates_par_fecha_fuente;
ALTER TABLE exchange_rates
    ADD CONSTRAINT uq_exchange_rates_firm_pair_date_type_source
        UNIQUE NULLS NOT DISTINCT (tenant_id, from_currency, to_currency, effective_date, rate_type, source);

CREATE FUNCTION exchange_rates_shared_are_read_only()
RETURNS TRIGGER AS $$
DECLARE
    v_shared BOOLEAN := FALSE;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        v_shared := OLD.tenant_id IS NULL;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        v_shared := v_shared OR NEW.tenant_id IS NULL;
    END IF;
    IF v_shared AND public.app_current_tenant() IS NOT NULL THEN
        RAISE EXCEPTION 'a shared exchange rate is not written from the session of a firm: record the firm''s own rate'
            USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_exchange_rates_shared_are_read_only
    BEFORE INSERT OR UPDATE OR DELETE ON exchange_rates
    FOR EACH ROW EXECUTE FUNCTION exchange_rates_shared_are_read_only();

CREATE FUNCTION exchange_rates_of(p_tenant_id UUID)
RETURNS SETOF exchange_rates AS $$
    SELECT r.*
      FROM exchange_rates r
     WHERE r.tenant_id = p_tenant_id
        OR (r.tenant_id IS NULL
            AND NOT EXISTS (
                SELECT 1
                  FROM exchange_rates own
                 WHERE own.tenant_id = p_tenant_id
                   AND own.effective_date = r.effective_date
                   AND own.rate_type = r.rate_type
                   AND own.source = r.source
                   AND ((own.from_currency = r.from_currency AND own.to_currency = r.to_currency)
                     OR (own.from_currency = r.to_currency AND own.to_currency = r.from_currency))))
$$ LANGUAGE sql STABLE;

COMMENT ON FUNCTION exchange_rates_of(UUID) IS
    'The exchange rates a firm reads: its own, and a shared one unless the firm recorded the same figure (day, type, '
    'source and pair, in either direction). Every reader starts here (MNE-001-656).';

DROP FUNCTION get_exchange_rate(CHAR(3), CHAR(3), DATE, VARCHAR, VARCHAR);

CREATE FUNCTION get_exchange_rate(
    p_tenant_id UUID,
    p_from CHAR(3),
    p_to CHAR(3),
    p_date DATE,
    p_rate_type VARCHAR(50) DEFAULT 'spot',
    p_source VARCHAR(100) DEFAULT NULL
)
RETURNS DECIMAL(19,10) AS $$
DECLARE
    v_rate DECIMAL(19,10);
    v_day DATE;
    v_sources TEXT[];
BEGIN
    -- ── DIRECT ──────────────────────────────────────────────
    -- The applicable day is resolved first and on its own, because the
    -- ambiguity to detect is «several sources on THAT day», not «several rows
    -- in the window»: two sources on different days are not ambiguous at all,
    -- the later one wins, which is what the carry-forward always meant.
    SELECT max(effective_date) INTO v_day
    FROM exchange_rates_of(p_tenant_id)
    WHERE from_currency = p_from
      AND to_currency = p_to
      AND rate_type = p_rate_type
      AND effective_date <= p_date
      AND (effective_until IS NULL OR effective_until >= p_date)
      AND (p_source IS NULL OR source = p_source);

    IF v_day IS NOT NULL THEN
        SELECT array_agg(DISTINCT source ORDER BY source) INTO v_sources
        FROM exchange_rates_of(p_tenant_id)
        WHERE from_currency = p_from
          AND to_currency = p_to
          AND rate_type = p_rate_type
          AND effective_date = v_day
          AND (p_source IS NULL OR source = p_source);

        IF array_length(v_sources, 1) > 1 THEN
            RAISE EXCEPTION
                'exchange rate %/% for % (%) has % published sources: %. Pass the one this firm '
                'follows, or set the fuente_tipo_cambio policy: picking one here would be choosing '
                'fiscal criterion for you',
                p_from, p_to, v_day, p_rate_type, array_length(v_sources, 1),
                array_to_string(v_sources, ', ')
                USING ERRCODE = 'FX001';
        END IF;

        SELECT rate INTO v_rate
        FROM exchange_rates_of(p_tenant_id)
        WHERE from_currency = p_from
          AND to_currency = p_to
          AND rate_type = p_rate_type
          AND effective_date = v_day
          AND (p_source IS NULL OR source = p_source);

        RETURN v_rate;
    END IF;

    -- ── INVERSE ─────────────────────────────────────────────
    SELECT max(effective_date) INTO v_day
    FROM exchange_rates_of(p_tenant_id)
    WHERE from_currency = p_to
      AND to_currency = p_from
      AND rate_type = p_rate_type
      AND effective_date <= p_date
      AND (effective_until IS NULL OR effective_until >= p_date)
      AND (p_source IS NULL OR source = p_source);

    IF v_day IS NOT NULL THEN
        SELECT array_agg(DISTINCT source ORDER BY source) INTO v_sources
        FROM exchange_rates_of(p_tenant_id)
        WHERE from_currency = p_to
          AND to_currency = p_from
          AND rate_type = p_rate_type
          AND effective_date = v_day
          AND (p_source IS NULL OR source = p_source);

        IF array_length(v_sources, 1) > 1 THEN
            RAISE EXCEPTION
                'inverse exchange rate %/% for % (%) has % published sources: %. Pass the one this '
                'firm follows, or set the fuente_tipo_cambio policy: picking one here would be '
                'choosing fiscal criterion for you',
                p_to, p_from, v_day, p_rate_type, array_length(v_sources, 1),
                array_to_string(v_sources, ', ')
                USING ERRCODE = 'FX001';
        END IF;

        SELECT inverse_rate INTO v_rate
        FROM exchange_rates_of(p_tenant_id)
        WHERE from_currency = p_to
          AND to_currency = p_from
          AND rate_type = p_rate_type
          AND effective_date = v_day
          AND (p_source IS NULL OR source = p_source);

        RETURN v_rate;
    END IF;

    -- ── CROSS THROUGH USD ───────────────────────────────────
    -- The source travels down both legs. A cross rate mixing DOF on one side
    -- and FIX on the other would be a figure no publisher ever published, and
    -- the caller could not tell by looking at it.
    IF p_from != 'USD' AND p_to != 'USD' THEN
        DECLARE
            v_from_usd DECIMAL(19,10);
            v_usd_to DECIMAL(19,10);
        BEGIN
            v_from_usd := get_exchange_rate(p_tenant_id, p_from, 'USD', p_date, p_rate_type, p_source);
            v_usd_to := get_exchange_rate(p_tenant_id, 'USD', p_to, p_date, p_rate_type, p_source);
            IF v_from_usd IS NOT NULL AND v_usd_to IS NOT NULL THEN
                RETURN v_from_usd * v_usd_to;
            END IF;
        END;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION get_exchange_rate(UUID, CHAR(3), CHAR(3), DATE, VARCHAR, VARCHAR) IS
    'Resolves the rate that applies to a firm among the ones exchange_rates_of returns: direct, then inverse, then '
    'crossed through USD. Raises SQLSTATE FX001 when the resolved day has more than one published source and none was '
    'requested: which source a firm follows is decided by the fuente_tipo_cambio policy, not by physical row order.';
