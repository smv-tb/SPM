#!/usr/bin/env bash
# S3.2: proves the application's database role can do its job and nothing more.
#
#   OWNER_URL=postgresql://owner:pw@127.0.0.1:55432/books_lp \
#   APP_URL=postgresql://svp_app:pw@127.0.0.1:55432/books_lp \
#   bash prisma/checks/app-role-privileges.sh
#
# Needs a throwaway database that has had the migrations applied by the owner and
# deploy/db/app-role.sql run against it. Never run against production (it creates
# and drops a scratch table as the owner).
set -u
: "${OWNER_URL:?set OWNER_URL}"; : "${APP_URL:?set APP_URL}"
pass=0; fail=0
ok()   { pass=$((pass+1)); echo "  pass  $1"; }
bad()  { fail=$((fail+1)); echo "  FAIL  $1 -- $2"; }
as_app()   { psql "$APP_URL"   -X -q -At -v ON_ERROR_STOP=1 -c "$1" 2>&1; }
as_owner() { psql "$OWNER_URL" -X -q -At -v ON_ERROR_STOP=1 -c "$1" 2>&1; }

can()    { local out; out="$(as_app "$2")"; [ $? -eq 0 ] && ok "$1" || bad "$1" "$out"; }
cannot() { local out; out="$(as_app "$2")"; local rc=$?
           if [ $rc -ne 0 ] && echo "$out" | grep -qiE "permission denied|must be owner|must be superuser|cannot|not permitted"; then ok "$1"
           else bad "$1" "rc=$rc: $out"; fi; }

echo; echo "Application role: what it must be able to do"
can "read ordinary tables"                    "SELECT count(*) FROM users"
can "write ordinary rows (update, in a rolled-back transaction)" "BEGIN; UPDATE company_settings SET \"legalName\" = \"legalName\"; ROLLBACK"
can "take row locks (SELECT … FOR UPDATE), as the ledger does"   "BEGIN; SELECT 1 FROM company_settings FOR UPDATE; ROLLBACK"
can "read the audit log"                      "SELECT count(*) FROM audit_logs"
can "append to the audit log" "INSERT INTO audit_logs (id, \"actorType\", action, \"entityType\", \"entityId\") VALUES (gen_random_uuid(), 'SYSTEM', 'check.s3_2', 'Check', 'x')"

echo; echo "Application role: what it must not be able to do"
cannot "change an audit row"                  "UPDATE audit_logs SET action = 'x'"
cannot "delete an audit row"                  "DELETE FROM audit_logs"
cannot "truncate the audit log"               "TRUNCATE audit_logs"
cannot "drop a table"                         "DROP TABLE users"
cannot "alter a table"                        "ALTER TABLE users ADD COLUMN scratch int"
cannot "create a table"                       "CREATE TABLE public.scratch_table (id int)"
cannot "truncate an ordinary table"           "TRUNCATE users"
cannot "switch off the audit trigger"         "ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update_delete"
cannot "switch off every trigger on the ledger" "ALTER TABLE journal_lines DISABLE TRIGGER ALL"
cannot "drop a trigger"                       "DROP TRIGGER audit_logs_no_update_delete ON audit_logs"
cannot "replace the audit guard function"     "CREATE OR REPLACE FUNCTION audit_logs_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS \$\$ BEGIN RETURN NEW; END \$\$"
cannot "bypass triggers via session_replication_role" "SET session_replication_role = replica"
cannot "read the migration history"           "SELECT count(*) FROM _prisma_migrations"
cannot "forge the migration history"          "INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, applied_steps_count) VALUES ('x','x','x', now(), 1)"
cannot "create roles"                         "CREATE ROLE scratch_role"
# Postgres answers a grant by a non-owner with a warning, not an error: nothing is granted.
r="$(as_app "GRANT ALL ON audit_logs TO svp_app")"; echo "$r" | grep -q "no privileges were granted" && ok "grant itself more is refused (nothing granted)" || bad "grant itself more is refused" "$r"

echo; echo "Catalogue says the same"
for p in UPDATE DELETE TRUNCATE; do
  r="$(as_app "SELECT has_table_privilege(current_user, 'audit_logs', '$p')")"; [ "$r" = "f" ] && ok "no $p privilege on audit_logs" || bad "no $p privilege on audit_logs" "$r"
done
r="$(as_app "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relname <> '_prisma_migrations' AND (has_table_privilege(c.oid, 'TRIGGER') OR has_table_privilege(c.oid, 'TRUNCATE') OR has_table_privilege(c.oid, 'REFERENCES'))")"
[ "$r" = "0" ] && ok "no TRIGGER, TRUNCATE or REFERENCES on any table" || bad "no TRIGGER, TRUNCATE or REFERENCES on any table" "$r tables"
r="$(as_app "SELECT rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication FROM pg_roles WHERE rolname = current_user")"; [ "$r" = "f" ] && ok "the role has no special attributes" || bad "the role has no special attributes" "$r"
r="$(as_app "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND pg_get_userbyid(c.relowner) = current_user")"; [ "$r" = "0" ] && ok "the role owns nothing in the schema" || bad "the role owns nothing" "$r objects"

echo; echo "A table a later migration adds"
as_owner "CREATE TABLE public.zz_future_table (id int)" >/dev/null
can "the app can use a table the owner creates afterwards (default privileges)" "INSERT INTO zz_future_table VALUES (1); SELECT * FROM zz_future_table; DELETE FROM zz_future_table"
cannot "…but still cannot drop it" "DROP TABLE zz_future_table"
as_owner "DROP TABLE public.zz_future_table" >/dev/null

echo; echo "The owner can still run migrations"
r="$(as_owner "CREATE TABLE public.zz_owner_probe (id int); ALTER TABLE public.zz_owner_probe ADD COLUMN y int; DROP TABLE public.zz_owner_probe")"; [ $? -eq 0 ] && ok "owner can create, alter and drop" || bad "owner can create, alter and drop" "$r"

echo; echo "  $pass passed, $fail failed"; [ "$fail" -eq 0 ]
