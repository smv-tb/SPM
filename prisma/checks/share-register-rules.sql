-- Exercises the database-level rules of the share register: classes keep their
-- nominal value once shares exist and are archived not deleted; an event has the
-- shape its kind requires; allotments cannot be below nominal; events are
-- insert-only; no holding (or class unpaid amount) can go negative, including
-- through a backdated event; a cash allotment may carry a journal, others may not.
\set ON_ERROR_STOP on
SET client_min_messages TO WARNING;

CREATE TEMP TABLE results (label text, outcome text);

-- Each statement runs with the balance check immediate, so it fires inside the
-- statement instead of at commit.
CREATE FUNCTION pg_temp.expect_fail(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE 'SET CONSTRAINTS "share_events_balance_check" IMMEDIATE; ' || stmt;
    INSERT INTO results VALUES (label, 'FAIL — statement was allowed');
  EXCEPTION WHEN others THEN
    INSERT INTO results VALUES (label, 'pass');
  END;
END $fn$;

CREATE FUNCTION pg_temp.expect_ok(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE 'SET CONSTRAINTS "share_events_balance_check" IMMEDIATE; ' || stmt;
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

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- Events are insert-only, so earlier runs are cleared with the guards lifted, in
-- one transaction that puts them back even if a statement fails.
BEGIN;
ALTER TABLE share_events DISABLE TRIGGER "share_events_immutable";
ALTER TABLE share_classes DISABLE TRIGGER "share_classes_no_delete";
DELETE FROM share_events WHERE "classId" LIKE 'shr-%';
DELETE FROM share_classes WHERE id LIKE 'shr-%';
DELETE FROM share_members WHERE id LIKE 'shr-%';
ALTER TABLE share_events ENABLE TRIGGER "share_events_immutable";
ALTER TABLE share_classes ENABLE TRIGGER "share_classes_no_delete";
COMMIT;

INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES
  ('shr-ord', 'shr Ordinary', 0.0001, 'One vote per share; equal dividends', CURRENT_TIMESTAMP),
  ('shr-old', 'shr Old', 1, 'None', CURRENT_TIMESTAMP);
INSERT INTO share_members (id, kind, name, address, "updatedAt") VALUES
  ('shr-a', 'INDIVIDUAL', 'Member A', '1 High Street', CURRENT_TIMESTAMP),
  ('shr-b', 'INDIVIDUAL', 'Member B', '2 High Street', CURRENT_TIMESTAMP);

-- ── Classes ─────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES ('shr-x', 'x', 0, 'r', now())$$, 'class: nominal must be positive');
SELECT pg_temp.expect_fail($$INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES ('shr-x', '  ', 1, 'r', now())$$, 'class: name required');
SELECT pg_temp.expect_fail($$INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES ('shr-x', 'x', 1, ' ', now())$$, 'class: rights required');
SELECT pg_temp.expect_fail($$INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES ('shr-x', ' SHR ORDINARY ', 1, 'r', now())$$, 'class: name unique ignoring case and outer spaces') ;
SELECT pg_temp.expect_ok($$UPDATE share_classes SET "nominalValue" = 2 WHERE id = 'shr-old'$$, 'class: nominal editable while empty');
SELECT pg_temp.expect_fail($$DELETE FROM share_classes WHERE id = 'shr-old'$$, 'class: never deleted');

-- ── Allotments ──────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-e0', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 10, 0.00009, 0, 'CASH')$$, 'allotment: below nominal refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-e0', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 10, 0.0001, 0.0002, 'CASH')$$, 'allotment: unpaid above price refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-e0', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 0, 0.0001, 0, 'CASH')$$, 'allotment: zero shares refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-e0', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 10, 0.0001, 0, 'NON_CASH')$$, 'allotment: non-cash needs a description');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-e0', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 10, 0.0001, 0, 'CASH')$$, 'allotment: needs a member, not a from-member');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration, authority)
  VALUES ('shr-e1', 'ALLOTMENT', '2026-01-01', 'shr-ord', 'shr-a', 1000, 0.0001, 0, 'CASH', 'Board minute 1')$$, 'allotment: valid');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration, "considerationNote")
  VALUES ('shr-e2', 'ALLOTMENT', '2026-01-02', 'shr-ord', 'shr-b', 500, 1.5, 0.5, 'NON_CASH', 'Software licence')$$, 'allotment: valid non-cash with premium and unpaid');

-- ── Class is fixed once it has events ───────────────────────────────────────
SELECT pg_temp.expect_fail($$UPDATE share_classes SET "nominalValue" = 0.01 WHERE id = 'shr-ord'$$, 'class: nominal fixed once shares exist');
SELECT pg_temp.expect_ok($$UPDATE share_classes SET rights = 'Updated particulars' WHERE id = 'shr-ord'$$, 'class: rights still editable');

-- ── Transfers ───────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-t0', 'TRANSFER', '2026-02-01', 'shr-ord', 'shr-a', 'shr-a', 1)$$, 'transfer: to self refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares, consideration)
  VALUES ('shr-t0', 'TRANSFER', '2026-02-01', 'shr-ord', 'shr-a', 'shr-b', 1, 'CASH')$$, 'transfer: carries no consideration');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-t0', 'TRANSFER', '2026-02-01', 'shr-ord', 'shr-a', 'shr-b', 1001)$$, 'transfer: more than held refused');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-t1', 'TRANSFER', '2026-02-01', 'shr-ord', 'shr-a', 'shr-b', 400)$$, 'transfer: valid');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-t2', 'TRANSFER', '2026-02-02', 'shr-ord', 'shr-a', 'shr-b', 601)$$, 'transfer: second one over the remainder refused');
-- A backdated transfer that would have left A short on the day it happens.
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-t3', 'TRANSFER', '2025-12-31', 'shr-ord', 'shr-a', 'shr-b', 1)$$, 'transfer: backdated before the allotment refused');

-- ── Cancellations ───────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "unpaidPerShare")
  VALUES ('shr-c0', 'CANCELLATION', '2026-03-01', 'shr-ord', 'shr-b', 901, 0)$$, 'cancellation: more than held refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "unpaidPerShare")
  VALUES ('shr-c0', 'CANCELLATION', '2026-03-01', 'shr-ord', 'shr-b', 900, 0.5)$$, 'cancellation: more unpaid than the class holds refused');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares)
  VALUES ('shr-c0', 'CANCELLATION', '2026-03-01', 'shr-ord', 'shr-b', 100)$$, 'cancellation: states the unpaid amount');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "unpaidPerShare")
  VALUES ('shr-c1', 'CANCELLATION', '2026-03-01', 'shr-ord', 'shr-b', 100, 0.5)$$, 'cancellation: valid');

-- ── Insert-only ─────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$UPDATE share_events SET shares = 1 WHERE id = 'shr-e1'$$, 'event: cannot be updated');
SELECT pg_temp.expect_fail($$DELETE FROM share_events WHERE id = 'shr-e1'$$, 'event: cannot be deleted');
SELECT pg_temp.expect_fail($$DELETE FROM share_members WHERE id = 'shr-a'$$, 'member: cannot be deleted once on the register');
SELECT pg_temp.expect_fail($$UPDATE share_classes SET "archivedAt" = now() WHERE id = 'shr-nope'; INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-z', 'ALLOTMENT', '2026-04-01', 'shr-nope', 'shr-a', 1, 1, 0, 'CASH')$$, 'event: unknown class refused');

-- ── Archived class takes no new events ──────────────────────────────────────
UPDATE share_classes SET "archivedAt" = now() WHERE id = 'shr-old';
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-o1', 'ALLOTMENT', '2026-04-01', 'shr-old', 'shr-a', 1, 2, 0, 'CASH')$$, 'event: archived class refused');

-- ── Journal link ────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration, "considerationNote", "journalId")
  VALUES ('shr-j1', 'ALLOTMENT', '2026-05-01', 'shr-ord', 'shr-a', 1, 0.0001, 0, 'NON_CASH', 'IP', 'no-such-journal')$$, 'journal: refused on a non-cash allotment');

-- ── Derived figures, as the pure rules compute them ─────────────────────────
SELECT pg_temp.expect_eq(
  (SELECT sum(CASE kind WHEN 'ALLOTMENT' THEN shares WHEN 'CANCELLATION' THEN -shares ELSE 0 END)::int
     FROM share_events WHERE "classId" = 'shr-ord'), 1400, 'shares in issue after allotments and a cancellation');

-- ── Subdivisions ────────────────────────────────────────────────────────────
-- The event and the class row move together, so these run with the check deferred
-- until both are in. pg_temp.split builds the insert.
CREATE FUNCTION pg_temp.split(id text, cls text, day text, before int, nom_before numeric, after int, nom_after numeric, authority text DEFAULT 'Resolution 1')
RETURNS text LANGUAGE sql AS $fn$
  SELECT format('SET CONSTRAINTS "share_events_balance_check" DEFERRED; INSERT INTO share_events (id, kind, date, "classId", "sharesBefore", "nominalBefore", shares, "nominalAfter", authority) VALUES (%L, ''SUBDIVISION'', %L, %L, %s, %s, %s, %s, %L); ',
    id, day, cls, before, nom_before, after, nom_after, authority)
$fn$;
CREATE FUNCTION pg_temp.settle(cls text, nominal numeric) RETURNS text LANGUAGE sql AS $fn$
  SELECT format('UPDATE share_classes SET "nominalValue" = %s WHERE id = %L; SET CONSTRAINTS "share_events_balance_check" IMMEDIATE;', nominal, cls)
$fn$;

INSERT INTO share_classes (id, name, "nominalValue", rights, "updatedAt") VALUES ('shr-sub', 'shr Sub', 1, 'r', now()), ('shr-set', 'shr Set', 0.01, 'r', now());
INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration) VALUES
  ('shr-s1', 'ALLOTMENT', '2023-10-06', 'shr-sub', 'shr-a', 1, 1, 0, 'CASH'),
  ('shr-s2', 'ALLOTMENT', '2023-10-06', 'shr-set', 'shr-a', 1, 1, 0, 'CASH');

SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 100, 0.02) || pg_temp.settle('shr-sub', 0.02), 'subdivision: changed aggregate refused');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 2, 3, 3, 2) || pg_temp.settle('shr-sub', 2), 'subdivision: part ratio refused');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 1, 1) || pg_temp.settle('shr-sub', 1), 'subdivision: ratio of one refused');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 2, 1, 200, 0.01) || pg_temp.settle('shr-sub', 0.01), 'subdivision: more shares than in issue refused');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2023-10-05', 1, 1, 100, 0.01) || pg_temp.settle('shr-sub', 0.01), 'subdivision: before the allotment refused');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 2, 100, 0.02) || pg_temp.settle('shr-sub', 0.02), 'subdivision: must start from the class nominal');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 100, 0.01, ' ') || pg_temp.settle('shr-sub', 0.01), 'subdivision: authority required');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 100, 0.01) || 'SET CONSTRAINTS "share_events_balance_check" IMMEDIATE', 'subdivision: class nominal must move with it');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 100, 0.01) || pg_temp.settle('shr-sub', 0.05), 'subdivision: class nominal must move to its value');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d0', 'shr-sub', '2026-02-28', 1, 1, 100, 0.01) || $$UPDATE share_classes SET currency = 'USD', "nominalValue" = 0.01 WHERE id = 'shr-sub'$$, 'subdivision: never changes the currency');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", "sharesBefore", "nominalBefore", shares, "nominalAfter", authority)
  VALUES ('shr-d0', 'SUBDIVISION', '2026-02-28', 'shr-set', 'shr-a', 1, 1, 100, 0.01, 'R')$$, 'subdivision: names no member');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", shares, authority) VALUES ('shr-d0', 'SUBDIVISION', '2026-02-28', 'shr-set', 100, 'R')$$, 'subdivision: both sides required');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares, "sharesBefore")
  VALUES ('shr-d0', 'TRANSFER', '2026-02-01', 'shr-sub', 'shr-a', 'shr-b', 1, 1)$$, 'transfer: carries no subdivision fields');
SELECT pg_temp.expect_ok(pg_temp.split('shr-d1', 'shr-sub', '2026-02-28', 1, 1, 100, 0.01) || pg_temp.settle('shr-sub', 0.01), 'subdivision: valid, and the class nominal moves');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "sharesBefore", "nominalBefore", shares, "nominalAfter", authority)
  VALUES ('shr-d2', 'SUBDIVISION', '2026-02-28', 'shr-set', 1, 1, 100, 0.01, 'R')$$, 'subdivision: class already at the later nominal');
SELECT pg_temp.expect_eq((SELECT array_agg("share_class_nominal_at"('shr-set', d, 0)::text ORDER BY d) FROM unnest(ARRAY['2020-01-01', '2026-02-28', '2026-03-01']::date[]) d),
  ARRAY['1.000000', '1.000000', '0.010000'], 'nominal value is read from the subdivision');
SELECT pg_temp.expect_fail($$UPDATE share_classes SET "nominalValue" = 1 WHERE id = 'shr-sub'$$, 'class: nominal cannot go back');
SELECT pg_temp.expect_fail(pg_temp.split('shr-d3', 'shr-sub', '2025-01-01', 1, 1, 10, 0.1) || pg_temp.settle('shr-sub', 0.01), 'subdivision: before a later one refused');
SELECT pg_temp.expect_fail($$UPDATE share_events SET authority = 'x' WHERE id = 'shr-d1'$$, 'subdivision: cannot be updated');
SELECT pg_temp.expect_fail($$DELETE FROM share_events WHERE id = 'shr-d1'$$, 'subdivision: cannot be deleted');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-s3', 'ALLOTMENT', '2025-01-01', 'shr-sub', 'shr-b', 1, 0.01, 0, 'CASH')$$, 'allotment: backdated below the nominal of its day refused');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "memberId", shares, "pricePerShare", "unpaidPerShare", consideration)
  VALUES ('shr-s4', 'ALLOTMENT', '2026-03-01', 'shr-sub', 'shr-b', 1, 0.01, 0, 'CASH')$$, 'allotment: at the new nominal afterwards');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-s5', 'TRANSFER', '2026-02-27', 'shr-sub', 'shr-a', 'shr-b', 2)$$, 'transfer: before the subdivision, only the old number is held');
SELECT pg_temp.expect_fail($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-s5', 'TRANSFER', '2026-03-01', 'shr-sub', 'shr-a', 'shr-b', 101)$$, 'transfer: more than the subdivided holding refused');
SELECT pg_temp.expect_ok($$INSERT INTO share_events (id, kind, date, "classId", "fromMemberId", "toMemberId", shares)
  VALUES ('shr-s5', 'TRANSFER', '2026-03-01', 'shr-sub', 'shr-a', 'shr-b', 100)$$, 'transfer: all of the subdivided holding');

-- ── 3010 exists and is protected ────────────────────────────────────────────
SELECT pg_temp.expect_eq((SELECT "isSystem" FROM ledger_accounts WHERE code = '3010'), true, '3010 Share premium is a system account');
SELECT pg_temp.expect_fail($$UPDATE ledger_accounts SET code = '3011' WHERE code = '3010'$$, '3010: cannot be recoded');

SELECT label, outcome FROM results WHERE outcome <> 'pass';
SELECT count(*) FILTER (WHERE outcome = 'pass') AS passed,
       count(*) FILTER (WHERE outcome <> 'pass') AS failed
FROM results;

DO $$
DECLARE failed integer;
BEGIN
  SELECT count(*) INTO failed FROM results WHERE outcome <> 'pass';
  IF failed > 0 THEN
    RAISE EXCEPTION '% share register check(s) failed', failed;
  END IF;
END $$;
