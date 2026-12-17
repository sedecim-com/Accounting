-- ============================================================
-- 384 · A BILL LINE CAN STATE WHERE ITS VAT IS CREDITED (decision review #1516)
--
-- LIVA art. 5o. fr. V: the VAT paid on what is used only for taxed or 0 %
-- acts is credited whole (inc. a), on what is used only for acts that pay no
-- VAT it is not credited (inc. b), and only what is used for both goes by the
-- proportion (inc. c). Migration 383 lets the entity's administrator say it
-- per expense account; an account can hold expenses of more than one kind,
-- so one line of a bill may serve other acts than its account's.
--
-- bill_lines.iva_credit_destination says it for one line, and wins over its
-- account's (credit-destination.ts reads COALESCE(line, account)):
--   'taxed_only' | 'exempt_only' | 'mixed'  as in 383;
--   NULL  the line follows its account, which every line did before.
-- Writers: `bill create --line "... iva-credit=..."` (bill-service.ts) and
-- `bill line set <bill> --line <n> --iva-credit ...`, audited, for a user
-- with settings:manage on the entity. A CFDI or opening bill line is born
-- NULL and takes its override through `bill line set`.
--
-- ADDITIVE. One nullable column with no default, so no row is rewritten; one
-- new CHECK every existing row satisfies. No other column, constraint, index
-- or trigger changes; bill_lines keeps its policies and rls-policies.sql does
-- not change. Rollback: drop the constraint, then the column.
--
-- CONTRACT: schema, compatible. One nullable column.
-- ============================================================

ALTER TABLE bill_lines
    ADD COLUMN IF NOT EXISTS iva_credit_destination VARCHAR(20);

ALTER TABLE bill_lines
    DROP CONSTRAINT IF EXISTS bill_lines_iva_credit_destination_domain,
    ADD CONSTRAINT bill_lines_iva_credit_destination_domain
        CHECK (iva_credit_destination IS NULL OR iva_credit_destination IN ('taxed_only', 'exempt_only', 'mixed'));

COMMENT ON COLUMN bill_lines.iva_credit_destination IS
    'LIVA art. 5o. fr. V (decision review #1516): taxed_only, exempt_only or mixed for this line; NULL follows accounts.iva_credit_destination.';
