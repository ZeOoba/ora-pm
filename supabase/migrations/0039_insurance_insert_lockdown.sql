-- 0039: tenants write COIs only through the API (OI-083 follow-up; post-merge REFUTE of #127, 2026-12-11)
--
-- #127 pinned POST /api/portal/insurance's storage_path to the caller's own insurance-certs/<tenants.id>/
-- folder. The direct PostgREST path went around it: "tenant_own_insurance_insert" (0004) let a logged-in
-- tenant INSERT into insurance_certificates with the anon key + its own JWT, choosing any document_path
-- (another tenant's folder included) and its own status. Supabase's default grants also gave anon and
-- authenticated INSERT/UPDATE/DELETE/TRUNCATE on the table.
--
-- Severity: latent. In production tenants has RLS on with no policies (0013), so the policy's
-- EXISTS (SELECT ... FROM tenants) sees no rows for a tenant JWT and every direct insert is denied today.
-- The first "tenant reads own row" policy on tenants would have made it live. Nothing in src/** writes this
-- table directly (the portal calls the API; only the file upload goes straight to Storage, under 0008).
--
-- Change: drop the insert policy and revoke write privileges from the client roles. The SELECT policy and
-- SELECT grant stay (defense-in-depth for a future direct read path; see migrations/README.md). The API
-- uses the service role and is unaffected.
--
-- PRE-FLIGHT (read-only, against the LIVE database):
--   SELECT policyname, cmd FROM pg_policies WHERE tablename = 'insurance_certificates';
--     -- expect tenant_own_insurance_insert (INSERT) and tenant_own_insurance_select (SELECT)
-- POST-CHECK: the same query returns only tenant_own_insurance_select, and
--   SELECT grantee, privilege_type FROM information_schema.role_table_grants
--   WHERE table_name = 'insurance_certificates' AND grantee IN ('anon', 'authenticated');
--     -- returns SELECT and REFERENCES only (information_schema does not show MAINTAIN; on 17+ confirm
--     -- with SELECT relacl FROM pg_class WHERE relname = 'insurance_certificates' -- anon/authenticated = r and x only)
--   and no row for grantee 'PUBLIC'.
-- Re-runnable (DROP POLICY IF EXISTS; REVOKE of an absent privilege is a no-op).
-- Rollback: re-create the policy from 0004 and GRANT INSERT, UPDATE, DELETE, TRUNCATE back -- which
-- reopens the bypass, so only alongside a fix that moves the path check into the policy.

DROP POLICY IF EXISTS "tenant_own_insurance_insert" ON insurance_certificates;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER ON insurance_certificates FROM anon, authenticated;

-- Postgres 17 added MAINTAIN (VACUUM, ANALYZE, REINDEX, CLUSTER, LOCK TABLE) and Supabase's default GRANT ALL
-- includes it. Not reachable over PostgREST, but no client role needs it. Syntax error before 17, hence the
-- guard (same pattern as 0023).
DO $$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON insurance_certificates FROM anon, authenticated';
  END IF;
END $$;
