-- Exercises the database-level rules added by the customer-payment
-- migration: a payment is posted when recorded and only ever voided, it
-- moves money through a live 12xx bank account, its allocations never
-- settle an invoice past its total (counting credit notes too) nor spend
-- more than the payment, and a refund must be fully drawn from unused credit.
\set ON_ERROR_STOP on
SET client_min_messages TO WARNING;

CREATE TEMP TABLE results (label text, outcome text);

CREATE FUNCTION pg_temp.expect_fail(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE stmt;
    INSERT INTO results VALUES (label, 'FAIL — statement was allowed');
  EXCEPTION WHEN others THEN
    INSERT INTO results VALUES (label, 'pass');
  END;
END $fn$;

CREATE FUNCTION pg_temp.expect_ok(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE stmt;
    INSERT INTO results VALUES (label, 'pass');
  EXCEPTION WHEN others THEN
    INSERT INTO results VALUES (label, 'FAIL — ' || SQLERRM);
  END;
END $fn$;

CREATE FUNCTION pg_temp.expect_eq(actual anyelement, expected anyelement, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF actual IS NOT DISTINCT FROM expected THEN
    INSERT INTO results VALUES (label, 'pass');
  ELSE
    INSERT INTO results VALUES (label, format('FAIL — got %s, expected %s', actual, expected));
  END IF;
END $fn$;

-- A posted two-line journal with a fresh id each run (posted journals are
-- never deleted), and the service's counter moved past it.
CREATE FUNCTION pg_temp.post(name text, amount numeric, dr text, cr text) RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
  jid text := name || '-' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
BEGIN
  INSERT INTO journal_entries (id, date, memo, status, "sourceType", "sourceId", "updatedAt")
  VALUES (jid, DATE '2026-06-01', 'payment-rules ' || jid, 'DRAFT', 'SYSTEM', 'pay-check:' || jid, now());
  INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit) VALUES
    (jid || '-1', jid, 1, (SELECT id FROM ledger_accounts WHERE code = dr), amount, 0),
    (jid || '-2', jid, 2, (SELECT id FROM ledger_accounts WHERE code = cr), 0, amount);
  UPDATE journal_entries
     SET status = 'POSTED', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries)
   WHERE id = jid;
  UPDATE company_settings
     SET "nextJournalNumber" = GREATEST("nextJournalNumber", (SELECT MAX(number) + 1 FROM journal_entries));
  RETURN jid;
END $fn$;

CREATE FUNCTION pg_temp.account(code text) RETURNS text LANGUAGE sql AS $fn$
  SELECT id FROM ledger_accounts WHERE ledger_accounts.code = account.code
$fn$;

-- ── Fixtures ────────────────────────────────────────────────────────────────
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE payment_allocations DISABLE TRIGGER "payment_allocations_guard";
ALTER TABLE credit_allocations DISABLE TRIGGER "credit_allocations_guard";
ALTER TABLE customer_payments DISABLE TRIGGER "customer_payments_guard";
ALTER TABLE credit_notes DISABLE TRIGGER "credit_notes_guard";
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
DELETE FROM payment_allocations WHERE "paymentId" LIKE 'payc-%' OR "invoiceId" LIKE 'payc-%';
DELETE FROM credit_allocations WHERE "creditNoteId" LIKE 'payc-%';
DELETE FROM customer_payments WHERE id LIKE 'payc-%';
DELETE FROM credit_notes WHERE id LIKE 'payc-%';
DELETE FROM invoices WHERE id LIKE 'payc-%';
ALTER TABLE payment_allocations ENABLE TRIGGER "payment_allocations_guard";
ALTER TABLE credit_allocations ENABLE TRIGGER "credit_allocations_guard";
ALTER TABLE customer_payments ENABLE TRIGGER "customer_payments_guard";
ALTER TABLE credit_notes ENABLE TRIGGER "credit_notes_guard";
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'payc-%';

INSERT INTO contacts (id, name, "updatedAt") VALUES
  ('payc-customer', 'Payment Check Ltd', now()),
  ('payc-other', 'Someone Else Pays Ltd', now());

-- An approved £1,000 invoice, and a £100 credit note against it.
INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", "updatedAt")
VALUES ('payc-inv', 'payc-customer', DATE '2026-06-01', DATE '2026-07-01', 'Payment Check Ltd', now()),
       ('payc-inv-draft', 'payc-customer', DATE '2026-06-01', DATE '2026-06-01', 'Payment Check Ltd', now());
UPDATE invoices SET status = 'APPROVED', number = 'PAYCHECK-INV1', subtotal = 1000, total = 1000,
       "journalEntryId" = pg_temp.post('payc-j-inv', 1000, '1100', '4000')
 WHERE id = 'payc-inv';
INSERT INTO credit_notes (id, "contactId", "invoiceId", "issueDate", "billToName", "updatedAt")
VALUES ('payc-cn', 'payc-customer', 'payc-inv', DATE '2026-06-02', 'Payment Check Ltd', now());
UPDATE credit_notes SET status = 'APPROVED', number = 'PAYCHECK-CN1', subtotal = 100, total = 100,
       "journalEntryId" = pg_temp.post('payc-j-cn', 100, '4000', '1100')
 WHERE id = 'payc-cn';
INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
VALUES ('payc-ca1', 'payc-cn', 'payc-inv', 100, DATE '2026-06-02');

CREATE TEMP TABLE j AS SELECT
  pg_temp.post('payc-j-r1', 950, '1200', '1100') AS r1,
  pg_temp.post('payc-j-r2', 50, '1200', '1100') AS r2,
  pg_temp.post('payc-j-bad', 10, '1200', '1100') AS bad,
  pg_temp.post('payc-j-ref', 50, '1100', '1200') AS ref,
  pg_temp.post('payc-j-ref2', 5, '1100', '1200') AS ref2;

-- ── Recording a payment ─────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-into-debtors', 'RECEIPT', 'payc-customer', DATE '2026-06-10', 10, %L, %L, now())$$,
         pg_temp.account('1100'), (SELECT bad FROM j)),
  'payment: money cannot be received into trade debtors');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-zero', 'RECEIPT', 'payc-customer', DATE '2026-06-10', 0, %L, %L, now())$$,
         pg_temp.account('1200'), (SELECT bad FROM j)),
  'payment: must be more than zero');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO customer_payments (id, kind, status, "voidedAt", "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-born-void', 'RECEIPT', 'VOID', now(), 'payc-customer', DATE '2026-06-10', 10, %L, %L, now())$$,
         pg_temp.account('1200'), (SELECT bad FROM j)),
  'payment: is recorded as posted, not void');
SELECT pg_temp.expect_ok(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-r1', 'RECEIPT', 'payc-customer', DATE '2026-06-10', 950, %L, %L, now()),
                  ('payc-r2', 'RECEIPT', 'payc-customer', DATE '2026-06-11', 50, %L, %L, now())$$,
         pg_temp.account('1200'), (SELECT r1 FROM j), pg_temp.account('1210'), (SELECT r2 FROM j)),
  'payment: receipts into the bank and the savings account');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-same-journal', 'RECEIPT', 'payc-customer', DATE '2026-06-10', 950, %L, %L, now())$$,
         pg_temp.account('1200'), (SELECT r1 FROM j)),
  'payment: one journal backs one payment');

-- ── Allocations ─────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa-draft', 'payc-r1', 'payc-inv-draft', 10, DATE '2026-06-10')$$,
  'allocation: not to a draft invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", amount, date)
    VALUES ('payc-pa-none', 'payc-r1', 10, DATE '2026-06-10')$$,
  'allocation: must name an invoice or a refund');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa-over', 'payc-r1', 'payc-inv', 900.01, DATE '2026-06-10')$$,
  'allocation: cannot settle past the total, counting the £100 credit');
SELECT pg_temp.expect_ok(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa1', 'payc-r1', 'payc-inv', 900, DATE '2026-06-10')$$,
  'allocation: £900 settles the rest of the invoice');
SELECT pg_temp.expect_eq(invoice_settled('payc-inv'), 1000.00::numeric,
  'allocation: credit and payment together settle £1,000');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa2', 'payc-r2', 'payc-inv', 0.01, DATE '2026-06-11')$$,
  'allocation: a settled invoice takes no more');
SELECT pg_temp.expect_fail(
  $$UPDATE payment_allocations SET amount = 1 WHERE id = 'payc-pa1'$$,
  'allocation: cannot be edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM payment_allocations WHERE id = 'payc-pa1'$$,
  'allocation: is never deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE payment_allocations SET "releasedOn" = DATE '2026-06-30' WHERE id = 'payc-pa1'$$,
  'allocation: cannot be released while the payment is live');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET status = 'VOID' WHERE id = 'payc-inv'$$,
  'invoice: cannot be voided while payments or credit settle it');

-- ── A payment is fixed once recorded ────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE customer_payments SET amount = 1 WHERE id = 'payc-r1'$$,
  'payment: the amount is fixed');
SELECT pg_temp.expect_fail(
  $$UPDATE customer_payments SET date = DATE '2026-01-01' WHERE id = 'payc-r1'$$,
  'payment: the date is fixed');
SELECT pg_temp.expect_fail(
  $$DELETE FROM customer_payments WHERE id = 'payc-r1'$$,
  'payment: cannot be deleted');
SELECT pg_temp.expect_ok(
  $$UPDATE customer_payments SET notes = 'Paid by BACS' WHERE id = 'payc-r1'$$,
  'payment: notes can still be added');

-- ── Refunds ─────────────────────────────────────────────────────────────────
-- The £50 left of the first receipt is paid back; written in either order,
-- the refund must be fully drawn from credit by commit.
SELECT pg_temp.expect_ok(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-ref', 'REFUND', 'payc-customer', DATE '2026-06-12', 50, %L, %L, now());
           INSERT INTO payment_allocations (id, "paymentId", "refundId", amount, date)
           VALUES ('payc-pa-ref', 'payc-r1', 'payc-ref', 50, DATE '2026-06-12')$$,
         pg_temp.account('1200'), (SELECT ref FROM j)),
  'refund: pays back what is left of a receipt');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "refundId", amount, date)
    VALUES ('payc-pa-ref-more', 'payc-r2', 'payc-ref', 0.01, DATE '2026-06-12')$$,
  'refund: cannot draw more than its amount');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa-from-refund', 'payc-ref', 'payc-inv', 1, DATE '2026-06-12')$$,
  'refund: is not itself money to allocate');
SELECT pg_temp.expect_fail(
  $$UPDATE payment_allocations SET "releasedOn" = DATE '2026-06-30' WHERE id = 'payc-pa-ref'$$,
  'refund: its source cannot be released while it stands');

-- A refund that draws on nothing cannot be committed. Run in its own
-- transaction so the deferred check fires at its COMMIT.
SELECT pg_temp.expect_fail(
  format($$INSERT INTO customer_payments (id, kind, "contactId", date, amount, "bankAccountId", "journalEntryId", "updatedAt")
           VALUES ('payc-ref-unsourced', 'REFUND', 'payc-customer', DATE '2026-06-12', 5, %L, %L, now());
           SET CONSTRAINTS "refunds_sourced_check" IMMEDIATE$$,
         pg_temp.account('1200'), (SELECT ref2 FROM j)),
  'refund: one drawing on no credit is refused');
SET CONSTRAINTS ALL DEFERRED;

-- ── Voids ───────────────────────────────────────────────────────────────────
UPDATE customer_payments SET status = 'VOID', "voidedAt" = now() WHERE id = 'payc-ref';
SELECT pg_temp.expect_ok(
  $$UPDATE payment_allocations SET "releasedOn" = DATE '2026-06-30' WHERE "refundId" = 'payc-ref'$$,
  'void: a voided refund releases the credit it drew');
SELECT pg_temp.expect_fail(
  $$UPDATE customer_payments SET status = 'POSTED', "voidedAt" = NULL WHERE id = 'payc-ref'$$,
  'void: is final');
SELECT pg_temp.expect_fail(
  $$UPDATE customer_payments SET status = 'VOID' WHERE id = 'payc-r2'$$,
  'void: needs the time it was voided');
UPDATE customer_payments SET status = 'VOID', "voidedAt" = now() WHERE id = 'payc-r1';
SELECT pg_temp.expect_fail(
  $$UPDATE payment_allocations SET "releasedOn" = DATE '2026-06-09' WHERE id = 'payc-pa1'$$,
  'void: a release cannot be dated before the allocation it ends');
SELECT pg_temp.expect_ok(
  $$UPDATE payment_allocations SET "releasedOn" = DATE '2026-06-30'
     WHERE "paymentId" = 'payc-r1' AND "releasedOn" IS NULL$$,
  'void: a voided receipt releases its allocations');
SELECT pg_temp.expect_eq(invoice_settled('payc-inv'), 100.00::numeric,
  'void: only the credit note still settles the invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO payment_allocations (id, "paymentId", "invoiceId", amount, date)
    VALUES ('payc-pa-void', 'payc-r1', 'payc-inv', 1, DATE '2026-06-13')$$,
  'void: a voided receipt cannot be allocated');

-- ── Clean up so the check is re-runnable ────────────────────────────────────
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE payment_allocations DISABLE TRIGGER "payment_allocations_guard";
ALTER TABLE credit_allocations DISABLE TRIGGER "credit_allocations_guard";
ALTER TABLE customer_payments DISABLE TRIGGER "customer_payments_guard";
ALTER TABLE credit_notes DISABLE TRIGGER "credit_notes_guard";
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
DELETE FROM payment_allocations WHERE "paymentId" LIKE 'payc-%' OR "invoiceId" LIKE 'payc-%';
DELETE FROM credit_allocations WHERE "creditNoteId" LIKE 'payc-%';
DELETE FROM customer_payments WHERE id LIKE 'payc-%';
DELETE FROM credit_notes WHERE id LIKE 'payc-%';
DELETE FROM invoices WHERE id LIKE 'payc-%';
-- The journals stay: posted entries are never deleted, which is the point.
ALTER TABLE payment_allocations ENABLE TRIGGER "payment_allocations_guard";
ALTER TABLE credit_allocations ENABLE TRIGGER "credit_allocations_guard";
ALTER TABLE customer_payments ENABLE TRIGGER "customer_payments_guard";
ALTER TABLE credit_notes ENABLE TRIGGER "credit_notes_guard";
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'payc-%';

-- ── Report ──────────────────────────────────────────────────────────────────
\echo ''
SELECT label, outcome FROM results ORDER BY ctid;
\echo ''
SELECT count(*) FILTER (WHERE outcome = 'pass') AS passed,
       count(*) FILTER (WHERE outcome <> 'pass') AS failed
FROM results;

DO $$
DECLARE failed integer;
BEGIN
  SELECT count(*) INTO failed FROM results WHERE outcome <> 'pass';
  IF failed > 0 THEN
    RAISE EXCEPTION '% payment rule check(s) failed', failed;
  END IF;
END $$;
