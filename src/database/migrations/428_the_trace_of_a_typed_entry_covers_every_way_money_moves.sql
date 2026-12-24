-- ============================================================
-- 428 · THE TRACE OF A TYPED ENTRY COVERS EVERY WAY MONEY MOVES (#1532 · MNE-001-1285)
--
-- journal_entry_payment_traces (370) keeps the payment node of a bank entry
-- that comes from no payment. It admitted one shape: pesos that went out of
-- one of our accounts by transfer or by check. PolizasPeriodo 1.3 asks for the
-- node in more cases, and the entry of each had nowhere to keep it:
--
--   money that comes in      the payer's bank and account are the origin
--   between own accounts     the schema asks for Transferencia between the
--                            taxpayer's own accounts too
--   another currency         Moneda, TipCamb and the amount in that currency
--   another means of payment OtrMetodoPago, with its c_MetPagos code
--
-- Nine columns hold them, and the two CHECKs on the method are replaced by
-- wider ones. Every row 370 let in is money out in pesos, by transfer or
-- check, so the defaults of `direction` and `currency_code` state what it
-- already said, and each branch of 370 is a branch here with the new columns
-- empty.
--
-- THIS WIDENS TWO CHECKS OF AN APPEND-ONLY TABLE, AUTHORIZED BY THE OWNER for
-- 1.1 on the condition that a migration which finds stored rows that do not
-- comply stops, names them and touches nothing. A row that does not comply got
-- in with a CHECK of 370 replaced by hand: ADD CONSTRAINT alone would stop too,
-- but without saying which rows.
--
-- UNDER RLS. The table has row security forced and migrations run as its owner,
-- which does not bypass it: the count opts in with SET LOCAL and reads one
-- tenant at a time, naming it in the WHERE so that a superuser reads each row
-- once. ADD CONSTRAINT reads every row, whatever the policies say.
--
-- CONTRACT: schema, compatible. No stored value changes. The insert-only
-- triggers, the privileges and the tenant_isolation policy do not depend on
-- these columns and stay as they are, and rls-policies.sql does not change.
-- ROLLBACK: put the CHECKs of 370 back and drop the columns, while no row uses
-- them. After that the table keeps them: it is append-only.
-- ============================================================

SET LOCAL row_security = on;

DO $unknown$
DECLARE
  t record;
  found text[];
  named text[] := '{}';
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    SELECT array_agg(format('%s (entity %s, entry %s, method %s)', id, entity_id, journal_entry_id, method) ORDER BY id)
      INTO found
      FROM journal_entry_payment_traces
     WHERE tenant_id = t.id
       AND NOT (
         (method = 'check' AND check_number IS NOT NULL AND cuenta_destino IS NULL
              AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL)
         OR (method = 'transfer' AND check_number IS NULL AND cuenta_destino IS NOT NULL
              AND (banco_destino_sat IS NULL) <> (banco_destino_extranjero IS NULL)));
    named := named || COALESCE(found, '{}');
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);

  IF cardinality(named) > 0 THEN
    RAISE EXCEPTION 'journal_entry_payment_traces holds % row(s) of a shape it does not admit: %. Nothing was changed. A CHECK of migration 370 was replaced by hand in this installation: a person decides what those rows are, and then the migrations run again.',
      cardinality(named),
      array_to_string(named[1:10], '; ') || CASE WHEN cardinality(named) > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'check_violation';
  END IF;
END
$unknown$;

ALTER TABLE journal_entry_payment_traces
    ADD COLUMN direction VARCHAR(3) NOT NULL DEFAULT 'out'
        CONSTRAINT journal_entry_payment_trace_direction CHECK (direction IN ('out', 'in', 'own')),
    ADD COLUMN to_bank_account_id UUID REFERENCES bank_accounts(id),
    ADD COLUMN payer_account VARCHAR(50),
    ADD COLUMN payer_bank_code VARCHAR(3),
    ADD COLUMN payer_foreign_bank VARCHAR(150),
    ADD COLUMN sat_method_code VARCHAR(2),
    ADD COLUMN currency_code VARCHAR(3) NOT NULL DEFAULT 'MXN',
    ADD COLUMN exchange_rate DECIMAL(19,10),
    ADD COLUMN foreign_amount DECIMAL(19,4);

-- Without IF EXISTS on purpose: where a CHECK has another name, this must fail
-- here and not leave the narrow one in place beside the new one.
ALTER TABLE journal_entry_payment_traces
    DROP CONSTRAINT journal_entry_payment_traces_method_check,
    ADD CONSTRAINT journal_entry_payment_traces_method_check
        CHECK (method IN ('transfer', 'check', 'other')),
    DROP CONSTRAINT journal_entry_payment_trace_by_method,
    ADD CONSTRAINT journal_entry_payment_trace_by_method CHECK (
        -- Our check: its number, and our bank account gives the rest.
        (direction = 'out' AND method = 'check' AND check_number IS NOT NULL
             AND cuenta_destino IS NULL AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL
             AND payer_account IS NULL AND payer_bank_code IS NULL AND payer_foreign_bank IS NULL
             AND to_bank_account_id IS NULL AND sat_method_code IS NULL)
        -- Our transfer: where it went, a national code or a foreign name.
        OR (direction = 'out' AND method = 'transfer' AND check_number IS NULL
             AND cuenta_destino IS NOT NULL AND (banco_destino_sat IS NULL) <> (banco_destino_extranjero IS NULL)
             AND payer_account IS NULL AND payer_bank_code IS NULL AND payer_foreign_bank IS NULL
             AND to_bank_account_id IS NULL AND sat_method_code IS NULL)
        -- A check received: its number, and the bank and account it was drawn on.
        OR (direction = 'in' AND method = 'check' AND check_number IS NOT NULL
             AND payer_account IS NOT NULL AND (payer_bank_code IS NULL) <> (payer_foreign_bank IS NULL)
             AND cuenta_destino IS NULL AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL
             AND to_bank_account_id IS NULL AND sat_method_code IS NULL)
        -- A transfer received: the payer's bank, and their account when it is known.
        OR (direction = 'in' AND method = 'transfer' AND check_number IS NULL
             AND (payer_bank_code IS NULL) <> (payer_foreign_bank IS NULL)
             AND cuenta_destino IS NULL AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL
             AND to_bank_account_id IS NULL AND sat_method_code IS NULL)
        -- Between own accounts: the other one is ours too.
        OR (direction = 'own' AND method = 'transfer' AND check_number IS NULL
             AND to_bank_account_id IS NOT NULL AND to_bank_account_id <> bank_account_id
             AND cuenta_destino IS NULL AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL
             AND payer_account IS NULL AND payer_bank_code IS NULL AND payer_foreign_bank IS NULL
             AND sat_method_code IS NULL)
        -- Any other means: its c_MetPagos code. 02 and 03 have nodes of their own.
        OR (direction IN ('out', 'in') AND method = 'other' AND check_number IS NULL
             AND sat_method_code IS NOT NULL AND sat_method_code ~ '^[0-9]{2}$' AND sat_method_code NOT IN ('02', '03')
             AND cuenta_destino IS NULL AND banco_destino_sat IS NULL AND banco_destino_extranjero IS NULL
             AND payer_account IS NULL AND payer_bank_code IS NULL AND payer_foreign_bank IS NULL
             AND to_bank_account_id IS NULL)
    ),
    -- Pesos carry no rate; any other currency carries its rate and its amount.
    ADD CONSTRAINT journal_entry_payment_trace_currency CHECK (
        (currency_code = 'MXN' AND exchange_rate IS NULL AND foreign_amount IS NULL)
        OR (currency_code <> 'MXN' AND exchange_rate IS NOT NULL AND exchange_rate > 0
             AND foreign_amount IS NOT NULL AND foreign_amount > 0)
    );

COMMENT ON TABLE journal_entry_payment_traces IS
  'The payment trace of a posted entry with no payment behind it (MNE-001-595, MNE-001-1285): money out, money in or a transfer between own accounts, with its instrument, its currency and the other party with their RFC, read by the Anexo 24 journal file. One per entry, insert-only (trigger).';
COMMENT ON COLUMN journal_entry_payment_traces.bank_account_id IS
  'Our bank account the money went out of or, when direction is in, came into: its c_Banco code and CLABE are read when the file is generated, as for a payment.';
COMMENT ON COLUMN journal_entry_payment_traces.direction IS
  'out, in, or own (a transfer between two accounts of this entity), as the entry moved its money accounts.';
COMMENT ON COLUMN journal_entry_payment_traces.to_bank_account_id IS 'Our bank account that received the transfer, when direction is own.';
COMMENT ON COLUMN journal_entry_payment_traces.payer_account IS 'The account the money came from, when direction is in (CtaOri).';
COMMENT ON COLUMN journal_entry_payment_traces.payer_bank_code IS 'The payer''s bank in c_Banco (BancoOriNal, BanEmisNal); never together with payer_foreign_bank.';
COMMENT ON COLUMN journal_entry_payment_traces.payer_foreign_bank IS 'The name of the payer''s bank when it is foreign (BancoOriExt, BanEmisExt).';
COMMENT ON COLUMN journal_entry_payment_traces.sat_method_code IS 'MetPagoPol, a c_MetPagos code, when the method is other.';
COMMENT ON COLUMN journal_entry_payment_traces.foreign_amount IS 'Monto in currency_code, when it is not MXN; the entry keeps the pesos.';
COMMENT ON COLUMN journal_entry_payment_traces.beneficiario IS
  'Benef of the payment node: who received the money, who paid it when direction is in, or this entity between its own accounts.';
COMMENT ON COLUMN journal_entry_payment_traces.beneficiario_rfc IS 'The RFC of the party beneficiario names.';
