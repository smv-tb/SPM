-- Share subdivisions: every share of a class is split into the same whole number of
-- shares, and the nominal value divides by that number, so the aggregate nominal does
-- not change. "shares" holds the number in issue afterwards.
--
-- The class row carries today's nominal value; the nominal value at any earlier point
-- is read from the subdivision events ("share_class_nominal_at"). The same rules are in
-- src/lib/companies-house/share-register.ts.

ALTER TABLE "share_events"
  ADD COLUMN "sharesBefore" INTEGER,
  ADD COLUMN "nominalBefore" DECIMAL(18,6),
  ADD COLUMN "nominalAfter" DECIMAL(18,6);

-- ─── Shape per kind ────────────────────────────────────────────────────────

ALTER TABLE "share_events" DROP CONSTRAINT "share_events_shape_check";

ALTER TABLE "share_events"
  ADD CONSTRAINT "share_events_shape_check" CHECK (
    CASE "kind"
      WHEN 'ALLOTMENT' THEN
        "memberId" IS NOT NULL AND "fromMemberId" IS NULL AND "toMemberId" IS NULL
        AND "pricePerShare" IS NOT NULL AND "unpaidPerShare" IS NOT NULL
        AND "unpaidPerShare" <= "pricePerShare"
        AND "consideration" IS NOT NULL
        AND ("consideration" = 'CASH' OR "considerationNote" IS NOT NULL)
      WHEN 'TRANSFER' THEN
        "memberId" IS NULL AND "fromMemberId" IS NOT NULL AND "toMemberId" IS NOT NULL
        AND "fromMemberId" <> "toMemberId"
        AND "pricePerShare" IS NULL AND "unpaidPerShare" IS NULL
        AND "consideration" IS NULL AND "journalId" IS NULL
      WHEN 'CANCELLATION' THEN
        "memberId" IS NOT NULL AND "fromMemberId" IS NULL AND "toMemberId" IS NULL
        AND "pricePerShare" IS NULL AND "unpaidPerShare" IS NOT NULL
        AND "consideration" IS NULL AND "journalId" IS NULL
      WHEN 'SUBDIVISION' THEN
        "memberId" IS NULL AND "fromMemberId" IS NULL AND "toMemberId" IS NULL
        AND "pricePerShare" IS NULL AND "unpaidPerShare" IS NULL
        AND "consideration" IS NULL AND "considerationNote" IS NULL AND "journalId" IS NULL
        AND "authority" IS NOT NULL AND length(btrim("authority")) > 0
    END
  ),
  -- The subdivision columns belong to subdivisions, and to nothing else.
  ADD CONSTRAINT "share_events_subdivision_check" CHECK (
    CASE WHEN "kind" = 'SUBDIVISION' THEN
      "sharesBefore" IS NOT NULL AND "nominalBefore" IS NOT NULL AND "nominalAfter" IS NOT NULL
      AND "sharesBefore" > 0 AND "nominalBefore" > 0 AND "nominalAfter" > 0
      AND "shares" > "sharesBefore"
      AND mod("shares", "sharesBefore") = 0
      AND "sharesBefore" * "nominalBefore" = "shares" * "nominalAfter"
    ELSE
      "sharesBefore" IS NULL AND "nominalBefore" IS NULL AND "nominalAfter" IS NULL
    END
  );

-- ─── The nominal value in force at a point in a class's history ────────────
-- After the last subdivision before that point; otherwise what the first subdivision
-- started from; otherwise (never subdivided) the class's own.

CREATE FUNCTION "share_class_nominal_at"(p_class text, p_date date, p_seq bigint) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT "nominalAfter" FROM "share_events"
      WHERE "classId" = p_class AND "kind" = 'SUBDIVISION' AND ("date", "seq") < (p_date, p_seq)
      ORDER BY "date" DESC, "seq" DESC LIMIT 1),
    (SELECT "nominalBefore" FROM "share_events"
      WHERE "classId" = p_class AND "kind" = 'SUBDIVISION'
      ORDER BY "date", "seq" LIMIT 1),
    (SELECT "nominalValue" FROM "share_classes" WHERE "id" = p_class)
  )
$$;

-- ─── Classes: only a recorded subdivision moves the nominal value ──────────

CREATE OR REPLACE FUNCTION "share_classes_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."nominalValue" <> OLD."nominalValue" OR NEW."currency" <> OLD."currency")
     AND EXISTS (SELECT 1 FROM "share_events" WHERE "classId" = OLD."id")
     AND (
       NEW."currency" <> OLD."currency"
       OR NEW."nominalValue" IS DISTINCT FROM (
         SELECT "nominalAfter" FROM "share_events"
          WHERE "classId" = OLD."id" AND "kind" = 'SUBDIVISION'
          ORDER BY "date" DESC, "seq" DESC LIMIT 1)
     ) THEN
    RAISE EXCEPTION 'A share class with events cannot change its nominal value or currency, except by a subdivision'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- ─── Events: per-row rules that need the class ─────────────────────────────

CREATE OR REPLACE FUNCTION "share_events_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cls "share_classes"%ROWTYPE;
  restates boolean;
BEGIN
  IF NEW."kind" = 'SUBDIVISION' THEN
    -- Queue behind anyone else recording against this class.
    SELECT * INTO cls FROM "share_classes" WHERE "id" = NEW."classId" FOR UPDATE;
  ELSE
    SELECT * INTO cls FROM "share_classes" WHERE "id" = NEW."classId";
  END IF;
  IF cls."archivedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Share class % is archived', cls."name" USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."kind" = 'ALLOTMENT'
     AND NEW."pricePerShare" < "share_class_nominal_at"(NEW."classId", NEW."date", NEW."seq") THEN
    RAISE EXCEPTION 'Shares cannot be allotted below their nominal value'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."kind" = 'SUBDIVISION' THEN
    IF EXISTS (SELECT 1 FROM "share_events"
                WHERE "classId" = NEW."classId" AND "kind" = 'SUBDIVISION' AND "date" > NEW."date") THEN
      RAISE EXCEPTION 'Subdivisions of a class are recorded in date order' USING ERRCODE = 'check_violation';
    END IF;

    -- The class may have been set up at today's nominal value, before its history was
    -- entered; its first subdivision then says what the value used to be.
    restates := NEW."nominalBefore" <> cls."nominalValue";
    IF restates AND (NEW."nominalAfter" <> cls."nominalValue" OR EXISTS (
         SELECT 1 FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'SUBDIVISION')) THEN
      RAISE EXCEPTION 'The subdivision does not start from the class''s nominal value'
        USING ERRCODE = 'check_violation';
    END IF;

    -- A posted allotment split its price into capital and premium at a nominal value
    -- that must not change underneath the journal.
    IF EXISTS (SELECT 1 FROM "share_events"
                WHERE "classId" = NEW."classId" AND "journalId" IS NOT NULL
                  AND CASE WHEN restates THEN "date" <= NEW."date" ELSE "date" > NEW."date" END) THEN
      RAISE EXCEPTION 'The subdivision would change the nominal value of an allotment already posted to the ledger'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ─── Events: the class's whole history, re-checked at commit ───────────────
-- Holdings are compared by nominal value (shares × the nominal in force at the time).
-- A subdivision leaves that unchanged for every member, so a running sum below zero
-- still means exactly "more shares left than were held", across any subdivision.

CREATE OR REPLACE FUNCTION "share_events_balance_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "share_classes" WHERE "id" = NEW."classId" FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM "share_events"
     WHERE "classId" = NEW."classId" AND "kind" = 'ALLOTMENT'
       AND "pricePerShare" < "share_class_nominal_at"("classId", "date", "seq")
  ) THEN
    RAISE EXCEPTION 'Shares cannot be allotted below their nominal value'
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (
      SELECT sum("delta") OVER (PARTITION BY "member" ORDER BY "date", "seq") AS "balance"
      FROM (
        SELECT e."date", e."seq", m."member",
               m."sign" * e."shares" * "share_class_nominal_at"(e."classId", e."date", e."seq") AS "delta"
          FROM "share_events" e
          CROSS JOIN LATERAL (VALUES
            (e."memberId", CASE e."kind" WHEN 'ALLOTMENT' THEN 1 WHEN 'CANCELLATION' THEN -1 END),
            (e."fromMemberId", -1),
            (e."toMemberId", 1)
          ) AS m("member", "sign")
         WHERE e."classId" = NEW."classId" AND m."member" IS NOT NULL
      ) AS "d"
    ) AS "running" WHERE "balance" < 0
  ) THEN
    RAISE EXCEPTION 'That would take a member''s holding below zero'
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (
      SELECT sum("delta") OVER (ORDER BY "date", "seq") AS "balance"
      FROM (
        SELECT "date", "seq", "unpaidPerShare" * "shares" AS "delta"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'ALLOTMENT'
        UNION ALL
        SELECT "date", "seq", -"unpaidPerShare" * "shares"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'CANCELLATION'
      ) AS "d"
    ) AS "running" WHERE "balance" < 0
  ) THEN
    RAISE EXCEPTION 'Cancelled unpaid exceeds the class''s unpaid amount'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."kind" = 'SUBDIVISION' THEN
    -- It covers every share of the class in issue at that point.
    IF NEW."sharesBefore" * NEW."nominalBefore" IS DISTINCT FROM (
      SELECT sum(CASE "kind" WHEN 'ALLOTMENT' THEN "shares" ELSE -"shares" END
                 * "share_class_nominal_at"("classId", "date", "seq"))
        FROM "share_events"
       WHERE "classId" = NEW."classId" AND "kind" IN ('ALLOTMENT', 'CANCELLATION')
         AND ("date", "seq") < (NEW."date", NEW."seq")
    ) THEN
      RAISE EXCEPTION 'A subdivision must cover every share of the class in issue'
        USING ERRCODE = 'check_violation';
    END IF;

    -- And the class row has moved with it.
    IF EXISTS (
      SELECT 1 FROM "share_classes" c
       WHERE c."id" = NEW."classId"
         AND c."nominalValue" <> (
           SELECT "nominalAfter" FROM "share_events"
            WHERE "classId" = c."id" AND "kind" = 'SUBDIVISION'
            ORDER BY "date" DESC, "seq" DESC LIMIT 1)
    ) THEN
      RAISE EXCEPTION 'The class''s nominal value must be updated with its subdivision'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;
