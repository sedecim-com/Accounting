-- ============================================================
-- 370 · A TYPED BANK ENTRY TAKES ITS TRACE (#612 · MNE-001-595)
--
-- The Anexo 24 journal file declares, inside a voucher that moves money, the
-- instrument that moved it (PolizasPeriodo 1.3: Cheque or Transferencia, with
-- the beneficiary and their RFC). The generator reads it from the payment the
-- entry comes from. An entry typed with `entry create` that moves the bank
-- comes from no payment, so it had no trace and nowhere to keep one:
--
--   · a posted entry is immutable (041): writing the trace into `notes`
--     would edit the voucher by the back door;
--   · a vendor_payments row pointing at it would enter the DIOT, the vendor's
--     balance and the cash-flow statement as a second payment;
--   · bank_transactions.raw_data is the bank's evidence as imported.
--
-- So the trace gets its own row: one per entry, written once by
-- `entry trace record` from the evidence (the CEP, the cheque stub), with a
-- reason in audit_log. The owner chose this route and authorised this
-- migration on #612 (comment 7118732138, 24 Nov 2026), as «344»; that number
-- went to MNE-001-677, so it takes the next free one, as the backlog says.
--
-- INSERT-ONLY, ENFORCED: the trigger below refuses UPDATE, DELETE and
-- TRUNCATE for everyone. A recorded trace is not corrected here (out of
-- scope, as on #612): a voucher keeps saying where the money went then.
--
-- tenant_id and entity_id: the direct loop of rls-policies.sql gives the
-- table its tenant_isolation policy. The table is listed in the append_only
-- arrays of rls-policies.sql and scripts/provision-roles.sql, as the owner
-- authorised on #612 (comment 7120158357), so mnemosine_app keeps SELECT and
-- INSERT only. The columns, their limits and their CHECK repeat
-- vendor_payments' (064) and the XSD's.
--
-- CONTRACT: schema, compatible. One new table; no existing row moves.
-- ============================================================

CREATE TABLE journal_entry_payment_traces (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    entity_id UUID NOT NULL REFERENCES legal_entities(id),
    journal_entry_id UUID NOT NULL REFERENCES journal_entries(id),
    bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
    method VARCHAR(10) NOT NULL CHECK (method IN ('transfer', 'check')),
    check_number VARCHAR(20),
    cuenta_destino VARCHAR(50),
    banco_destino_sat VARCHAR(3),
    banco_destino_extranjero VARCHAR(150),
    beneficiario VARCHAR(300) NOT NULL CHECK (btrim(beneficiario) <> ''),
    beneficiario_rfc VARCHAR(13) NOT NULL CHECK (length(beneficiario_rfc) IN (12, 13)),
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT journal_entry_payment_trace_once UNIQUE (journal_entry_id),
    -- A cheque is ours: its number, and our bank account gives the rest.
    -- A transfer names where it went: the account, and a national code or a
    -- foreign name, never both (064's rule).
    CONSTRAINT journal_entry_payment_trace_by_method CHECK (
        (method = 'check' AND check_number IS NOT NULL AND cuenta_destino IS NULL
             AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL)
        OR (method = 'transfer' AND check_number IS NULL AND cuenta_destino IS NOT NULL
             AND (banco_destino_sat IS NULL) <> (banco_destino_extranjero IS NULL))
    )
);

CREATE INDEX idx_journal_entry_payment_traces_entity ON journal_entry_payment_traces (entity_id);

CREATE OR REPLACE FUNCTION public.journal_entry_payment_traces_insert_only() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION
    '% is insert-only: % refused. A recorded trace is evidence of where the money went, and is kept as recorded.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$fn$;

CREATE TRIGGER journal_entry_payment_traces_insert_only
  BEFORE UPDATE OR DELETE ON public.journal_entry_payment_traces
  FOR EACH ROW EXECUTE FUNCTION public.journal_entry_payment_traces_insert_only();
-- A TRUNCATE fires no row trigger, so it gets a statement-level one, as 337 does.
CREATE TRIGGER journal_entry_payment_traces_no_truncate
  BEFORE TRUNCATE ON public.journal_entry_payment_traces
  FOR EACH STATEMENT EXECUTE FUNCTION public.journal_entry_payment_traces_insert_only();

COMMENT ON TABLE journal_entry_payment_traces IS
  'The payment trace of a posted entry typed with no payment behind it (MNE-001-595): the bank account, the cheque or the transfer''s destination, and the beneficiary with their RFC, read by the Anexo 24 journal file. One per entry, insert-only (trigger).';
COMMENT ON COLUMN journal_entry_payment_traces.bank_account_id IS
  'Our bank account the money went out of: its c_Banco code and CLABE are read when the file is generated, as for a payment.';
COMMENT ON COLUMN journal_entry_payment_traces.beneficiario IS 'Transferencia/@Benef or Cheque/@Benef: who received the money.';
COMMENT ON COLUMN journal_entry_payment_traces.beneficiario_rfc IS 'The beneficiary''s RFC, the «tercero vinculado» of the payment node.';
