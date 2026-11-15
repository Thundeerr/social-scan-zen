-- Private 30-day text retention for the Kiikii shadow inbox, independent of any
-- future draft worker or dashboard. pg_cron executes as the migration owner; the
-- purge RPC is SECURITY INVOKER and is executable only by service_role/owner.
-- Each run clears at most 1000 expired message/draft texts. Message IDs,
-- contacts, opt-outs and deletion tombstones are never deleted.
-- The named job is replaced on re-application.
select cron.schedule('kiikii-converted-text-retention-hourly', '41 * * * *', 'select public.kiikii_converted_purge_text(1000)');
