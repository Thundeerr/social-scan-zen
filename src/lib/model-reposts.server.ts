import { createHash } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { MAX_REVIEW_BYTES } from "./content-review";
import type { ModelPublishAction, ModelPublishStatus } from "./model-publishing";

const authorization = z.object({
  id: z.string().uuid(),
  owner: z.string().uuid(),
  source_review_id: z.string().uuid(),
  review_id: z.string().uuid(),
  post_id: z.string().uuid(),
  output_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(12).max(MAX_REVIEW_BYTES),
  source_media_path: z.string(),
  review_media_path: z.string(),
  scheduled_for: z.string(),
  expires_at: z.string(),
  target_ig_user_id: z.string().regex(/^\d{5,30}$/),
  state: z.enum(["authorized", "prepared", "reserved", "consumed", "revoked"]),
});

/** Existing owner-authenticated Prepare/Schedule controls use only pre-issued approvals. */
export async function authorizedModelRepost(
  user: string,
  action: ModelPublishAction,
): Promise<ModelPublishStatus | null> {
  if (
    action.action !== "prepare" &&
    action.action !== "schedule_preview" &&
    action.action !== "schedule"
  )
    return null;
  const db = supabaseAdmin as SupabaseClient;
  const lookup = await db.rpc("model_repost_command", {
    p_user: user,
    p_action: "lookup",
    p_data: { id: action.id },
  });
  if (lookup.error)
    throw new Error("Freigabe konnte nicht geprüft werden. Bitte erneut versuchen.");
  if (!lookup.data) return null;
  const a = authorization.parse(lookup.data);
  if (
    a.owner !== user ||
    a.review_id !== action.id ||
    a.state === "revoked" ||
    (a.state !== "consumed" && Date.now() > Date.parse(a.expires_at)) ||
    !a.source_media_path.startsWith(`${user}/`) ||
    a.source_media_path.split("/").includes("..") ||
    a.review_media_path !== `${user}/${a.review_id}/video.mp4` ||
    !Number.isFinite(Date.parse(a.scheduled_for)) ||
    !Number.isFinite(Date.parse(a.expires_at))
  )
    throw new Error("Diese Wiederholung braucht eine neue, konkrete Freigabe.");
  const status = async () => {
    const r = await db.rpc("model_publish_command", {
      p_user: user,
      p_action: "status",
      p_data: action,
    });
    if (r.error) throw new Error("Veröffentlichungsstatus konnte nicht geprüft werden.");
    return r.data as ModelPublishStatus;
  };
  if (action.action === "schedule_preview") {
    return { ...(await status()), scheduled_for: a.scheduled_for, timezone: "Europe/Berlin" };
  }
  if (action.action === "schedule") {
    if (
      action.publish_mode !== "normal" ||
      action.ig_user_id !== a.target_ig_user_id ||
      Date.parse(action.scheduled_for) !== Date.parse(a.scheduled_for)
    )
      throw new Error("Bitte den exakt freigegebenen Termin und Account bestätigen.");
    const r = await db.rpc("model_repost_command", {
      p_user: user,
      p_action: "schedule",
      p_data: action,
    });
    if (r.error)
      throw new Error("Wiederholung konnte nicht eingeplant werden. Termin und Freigabe prüfen.");
    return status();
  }
  if (action.publish_mode !== "normal")
    throw new Error("Diese Freigabe gilt für einen normalen Reel-Post.");
  const current = await status();
  if (current.post_id) return current;
  const source = await db.storage.from("content-review").download(a.source_media_path);
  if (
    source.error ||
    !source.data ||
    source.data.size !== a.bytes ||
    source.data.size > MAX_REVIEW_BYTES
  )
    throw new Error("Die freigegebene Originaldatei konnte nicht gelesen werden.");
  const bytes = Buffer.from(await source.data.arrayBuffer());
  const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  if (sha(bytes) !== a.output_sha256)
    throw new Error("Die Quelldatei stimmt nicht mehr mit der Freigabe überein.");
  const publishPath = `${user}/model-review/${a.review_id}/${a.output_sha256}.mp4`;
  for (const [bucket, path] of [
    ["content-review", a.review_media_path],
    ["ig-publish", publishPath],
  ]) {
    const store = db.storage.from(bucket);
    const upload = await store.upload(path, bytes, { contentType: "video/mp4", upsert: false });
    if (upload.error) {
      // Lost upload responses and concurrent Prepare clicks reuse only identical bytes.
      const existing = await store.download(path);
      if (
        existing.error ||
        !existing.data ||
        existing.data.size !== a.bytes ||
        sha(Buffer.from(await existing.data.arrayBuffer())) !== a.output_sha256
      )
        throw new Error("Neue Videokopie konnte nicht bestätigt werden. Original bleibt erhalten.");
    }
  }
  const prepared = await db.rpc("model_repost_command", {
    p_user: user,
    p_action: "prepare",
    p_data: { id: a.review_id, sha256: a.output_sha256, storage_path: publishPath },
  });
  if (prepared.error)
    throw new Error("Kopien sind vorbereitet; Freigabe und Konto vor Veröffentlichung prüfen.");
  return status();
}
