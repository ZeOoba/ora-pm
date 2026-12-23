-- 0051: account totals of several companies in one read, for the financial statements.
--
-- The statements read gl_account_months (0044) once per company and period: 91 requests for 20
-- companies, over the 50 that Cloudflare's Free plan allows one request to make. This function
-- returns everything as ONE jsonb value, so PostgREST's row cap does not apply, nothing is paged,
-- and every company and period comes from one snapshot.
--
-- p_cuts: first day of each segment, ascending; the last segment ends on p_to. Entries before the
-- first cut are left out. Result: [[account_id, segment (1-based), debit_cents, credit_cents], ...].
--
-- ORDERING: requires 0023. Read-only. Re-runnable. Pins search_path = public, pg_temp.
CREATE OR REPLACE FUNCTION gl_account_totals(p_entity_ids UUID[], p_cuts DATE[], p_to DATE) RETURNS JSONB
LANGUAGE plpgsql STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  -- A wrong list of cuts would put entries in the wrong period without an error.
  IF p_entity_ids IS NULL OR p_to IS NULL OR COALESCE(cardinality(p_cuts), 0) = 0 OR array_ndims(p_cuts) <> 1 OR array_position(p_cuts, NULL) IS NOT NULL
     OR p_cuts IS DISTINCT FROM (SELECT array_agg(DISTINCT c ORDER BY c) FROM unnest(p_cuts) c) OR p_cuts[cardinality(p_cuts)] > p_to THEN
    RAISE EXCEPTION 'gl: period starts must be ascending dates up to the end date' USING ERRCODE = 'check_violation';
  END IF;
  RETURN (
    SELECT COALESCE(jsonb_agg(jsonb_build_array(t.account_id, t.seg, t.dr, t.cr) ORDER BY t.account_id, t.seg), '[]'::jsonb)
      FROM (
        SELECT l.account_id, width_bucket(e.entry_date, p_cuts) AS seg, sum(l.debit_cents)::bigint AS dr, sum(l.credit_cents)::bigint AS cr
          FROM gl_journal_entries e JOIN gl_journal_lines l ON l.entry_id = e.id
         WHERE e.entity_id = ANY (p_entity_ids) AND e.entry_date BETWEEN p_cuts[1] AND p_to
         GROUP BY 1, 2
      ) t
  );
END;
$$;
REVOKE EXECUTE ON FUNCTION gl_account_totals(uuid[], date[], date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION gl_account_totals(uuid[], date[], date) TO service_role;
COMMENT ON FUNCTION gl_account_totals(uuid[], date[], date) IS 'Debits and credits per account and period for several companies, in one value and one snapshot.';
