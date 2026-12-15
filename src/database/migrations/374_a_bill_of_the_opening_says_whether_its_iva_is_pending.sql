-- ============================================================
-- 374 · A BILL OF THE OPENING SAYS WHETHER ITS IVA IS PENDING (#1078, MNE-001-1005)
--
-- The payable twin of 348. A vendor bill that came open with a migration
-- (`opening-balance import --subledger`) carries its base, its IVA and its
-- rate, and hangs from the opening entry, which holds the IVA pending credit
-- of ALL of them as one line on the account of `iva_pendiente_acreditar`.
-- The readers took every such bill's IVA as parked there, so a document
-- whose IVA the previous system had already credited could only come in as
-- `"ivaRate": "0"`, losing its rate and its base (LIVA art. 5 fr. III).
--
-- opening_iva_pending is that fact, written by the load:
--   true   the bill came open with its IVA still pending credit: a payment
--          releases its share from the pending account to creditable;
--   false  the previous system had already credited it (`"ivaPending":
--          false` on the document): it keeps its true rate, parks nothing,
--          and no payment credits it again;
--   NULL   every other bill: not of an opening, or loaded before the load
--          wrote the column.
--
-- A fiscal treatment hangs from this column and from nothing a person edits:
-- `terms` and `memo` stay the bill's own.
--
-- NULLABLE, AND NOT BACKFILLED. No existing row is touched. A bill an opening
-- loaded before this column existed keeps NULL, and the readers take it as
-- they always did: its IVA parked in the opening while that opening stands.
--
-- NO INDEX. Both readers reach the bill by its primary key
-- (`resolveBillMetodoPago`, `ivaStillParked` in iva-cash-basis.ts).
--
-- CONTRACT: schema, compatible. Additive: one nullable column, no default, no
-- CHECK. No row is read or written, so there is no row-level-security opt-in,
-- and the table's policy and rls-policies.sql are untouched. Rollback: drop
-- the column.
--
-- IDEMPOTENT. IF NOT EXISTS: a second run adds nothing.
-- ============================================================

ALTER TABLE bills
    ADD COLUMN IF NOT EXISTS opening_iva_pending BOOLEAN;

COMMENT ON COLUMN bills.opening_iva_pending IS
    'Written by the opening load (MNE-001-1005) on the bills it creates: true = came open from the migration with its IVA still pending credit (a payment releases it), false = the previous system had already credited it ("ivaPending": false; parks and releases nothing), NULL = every other bill.';
