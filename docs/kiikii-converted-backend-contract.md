# Kiikii DM backend contract

The Converted-DM backend is independent of the dashboard design. Future Lovable layout or styling work should preserve this contract and never recreate these tables or replace the signed webhook with a browser-side writer.

## Stable interfaces

- Meta callback: `/api/public/instagram/inbox-webhook`; signature validation happens before durable ingestion and before acknowledging receipt.
- `src/lib/kiikii-converted-inbox.ts`: pure event parsing and reply eligibility; no UI or network dependencies.
- `src/lib/kiikii-converted-inbox.server.ts`: private server ingestion; no customer sending.
- `kiikii_converted_ingest(p_events jsonb)`: idempotent atomic receipt storage; account ownership comes from private server configuration, never request text.
- Private tables: `kiikii_converted_settings`, `kiikii_converted_contacts`, `kiikii_converted_messages`. Only service_role can access them.
- Mode is `off` or `shadow`. There is no live-sending mode. Runtime capture also requires `KIIKII_CONVERTED_INBOX_ENABLED=true`.
- Later dashboards must use an authenticated, owner-authorized server endpoint with minimal response fields. Do not grant browsers raw table access or expose credentials.

## Preservation rules

Keep message IDs, deletion tombstones, opt-outs, ownership and claim state durable across design changes and deployments. Add schema changes through forward-only migrations. No reset or replacement of stored conversations to accommodate a new layout. Pure modules and DB regression checks remain required for backend changes; styling-only changes do not need to rebuild the backend.

Shadow capture stores incoming messages but does not prove that Cupid ignores the chat. No automatic reply, generation worker, recurring worker timer or new-follower outreach is enabled by this receiver. Exclusive per-chat handoff from Cupid is a separate prerequisite before any live fallback sender is implemented.

Text retention is 30 days when `kiikii_converted_purge_text` is invoked. While draft generation is disabled, schedule this private purge independently so retention does not depend on the future UI or worker.

## Retention job

- pg_cron job `kiikii-converted-text-retention-hourly` (`41 * * * *`) runs `select public.kiikii_converted_purge_text(1000)`, recorded in migration `20261115182443_kiikii_converted_text_retention.sql`. It clears only expired message/draft text; message IDs, contacts, opt-outs and deletion tombstones are kept.
