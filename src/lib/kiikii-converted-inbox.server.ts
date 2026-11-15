import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { parseConvertedInboxEvents } from "./kiikii-converted-inbox";

/** Called only by the signed webhook. Independent of the old redirect responder. */
export async function ingestConvertedInbox(body: unknown) {
  // Deploying code before the migration must not break existing comments/DMs.
  if (process.env.KIIKII_CONVERTED_INBOX_ENABLED !== "true") return;
  const events = parseConvertedInboxEvents(body);
  if (!events.length) return;
  const result = await (supabaseAdmin as SupabaseClient).rpc("kiikii_converted_ingest", {
    p_events: events,
  });
  // Never acknowledge a signed DM before durable storage succeeds. Meta retries
  // this batch; message IDs make repeated ingestion safe.
  if (result.error) throw new Error("Converted inbox could not be persisted");
}
