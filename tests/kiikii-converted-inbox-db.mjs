import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

// Exercises the actual migration in an isolated in-memory PostgreSQL engine.
// No provider calls, credentials, production database or real messages.
const db = new PGlite();
const account = "17841416918437774";
const owner = "925752b4-a0c4-4d31-af6b-d493d77d7d02";
let checks = 0;
let sequence = 0;
const now = Date.now();
const eq = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };
const rejected = async (task, label) => { await assert.rejects(task, undefined, label); checks++; };
const value = async (sql, args = []) => (await db.query(sql, args)).rows[0]?.v;
const event = (overrides = {}) => ({
  kind: "inbound", accountId: account, contactId: "20", messageId: `mid-${++sequence}`,
  messageAt: now - 1000, observedAt: now, text: "Hello", textTruncated: false,
  unsupported: false, optOut: false, ...overrides,
});
const ingest = async (...events) => value("select kiikii_converted_ingest($1) v", [JSON.stringify(events)]);
const contact = async (id = "20") => value("select to_jsonb(c) v from kiikii_converted_contacts c where account_id=$1 and contact_id=$2", [account, id]);
const message = async (id) => value("select to_jsonb(m) v from kiikii_converted_messages m where account_id=$1 and message_id=$2", [account, id]);
const claim = async (e) => value("select kiikii_converted_claim_draft($1,$2,$3) v", [account, e.contactId, e.messageId]);
const finish = async (e, token, text = "Draft only", error = null) => value(
  "select kiikii_converted_finish_draft($1,$2,$3,$4,$5,$6) v", [account, e.contactId, e.messageId, token, text, error]);
const map = async (id, overrides = {}) => db.query("update kiikii_converted_contacts set mapping=$3 where account_id=$1 and contact_id=$2", [account, id, JSON.stringify({
  accountId: account, contactId: id, converted: true, verifiedAt: now - 5000, expiresAt: now + 600000, ...overrides,
})]);

try {
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create table user_roles(user_id uuid,role text);
    create table ig_connections(user_id uuid,destination text,ig_user_id text,ig_username text,status text);
    grant select on user_roles,ig_connections to service_role;`);
  await db.exec(await readFile(new URL("../supabase/migrations/20261115180239_kiikii_converted_inbox.sql", import.meta.url), "utf8"));
  await db.query("insert into auth.users values($1)", [owner]);
  await db.query("insert into user_roles values($1,'owner')", [owner]);
  await db.query("insert into ig_connections values($1,'kiikii',$2,'kiikii.bat','active')", [owner, account]);
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`);
    await rejected(() => ingest(event()), `${role} cannot call ingest`);
    await rejected(() => claim(event()), `${role} cannot claim`);
    await rejected(() => value("select kiikii_converted_next_draft() v"), `${role} cannot select next draft`);
    await rejected(() => finish(event(), crypto.randomUUID()), `${role} cannot finish`);
    await rejected(() => db.query("select kiikii_converted_purge_text()"), `${role} cannot purge`);
    for (const table of ["settings", "contacts", "messages"])
      await rejected(() => db.query(`select * from kiikii_converted_${table}`), `${role} cannot read private ${table}`);
    await db.exec("reset role");
  }
  eq(await value("select count(*)::int v from pg_class where relname like 'kiikii_converted_%' and relkind='r' and relrowsecurity"), 3, "RLS enabled on every table");
  await db.exec("set role service_role");
  eq((await ingest(event())).ignored, true, "no settings does nothing");
  await db.query("insert into kiikii_converted_settings(account_id,user_id) values($1,$2)", [account, owner]);
  eq((await ingest(event())).ignored, true, "off by default");
  await db.exec("update kiikii_converted_settings set mode='shadow'");
  await rejected(() => db.exec("update kiikii_converted_settings set mode='live'"), "no live/send mode exists");
  await rejected(() => ingest(event({ accountId: "111" })), "other receiver rejected");
  await rejected(() => ingest(event({ contactId: account })), "self event rejected");
  await rejected(() => ingest(event({ text: "x".repeat(20001) })), "oversized text rejected");
  const first = event();
  eq((await ingest(first)).inserted, 1, "first inbound saved");
  eq((await contact()).latest_inbound_message_id, first.messageId, "latest is exact immutable ID");
  eq((await contact()).mapping, null, "Converted mapping is not inferred");
  eq((await contact()).takeover, null, "takeover is not inferred");
  const replays = await Promise.all(Array.from({ length: 8 }, () => ingest(first)));
  eq(replays.reduce((sum, r) => sum + r.inserted, 0), 0, "competing retries create nothing");
  eq(await value("select count(*)::int v from kiikii_converted_messages"), 1, "single durable message");
  eq((await claim(first)).reason, "unverified_converted_mapping", "no generation without Converted proof");
  await map("20", { contactId: "99" });
  eq((await claim(first)).claimed, false, "mapping binds exact recipient");
  await map("20", { expiresAt: now - 1 });
  eq((await claim(first)).claimed, false, "expired mapping cannot claim");
  await map("20", { expiresAt: 9007199254740992 });
  eq((await claim(first)).claimed, false, "unsafe integer mapping proof cannot claim");
  await map("20");
  const claims = await Promise.all(Array.from({ length: 8 }, () => claim(first)));
  eq(claims.filter((r) => r.claimed).length, 1, "only one draft claim");
  const firstToken = claims.find((r) => r.claimed).claim_token;
  eq((await finish(first, crypto.randomUUID())).finished, false, "wrong claim cannot finish");
  eq((await finish(first, firstToken)).status, "drafted", "draft saved without sending");
  eq((await claim(first)).claimed, false, "completed draft cannot be regenerated by replay");
  eq((await finish(first, firstToken)).finished, false, "finish is single use");
  const immutable = await message(first.messageId);
  await ingest({ ...first, text: "Changed" });
  eq((await message(first.messageId)).text, immutable.text, "same ID never overwrites text");
  eq((await contact()).manual_hold, true, "conflicting retry holds conversation");

  const paired = event({ contactId: "30", messageAt: now - 3000 });
  const newer = event({ contactId: "30", messageAt: now - 2000 });
  await ingest(newer, paired);
  eq((await contact("30")).latest_inbound_message_id, newer.messageId, "reverse arrival ordering preserves newer inbound");
  await map("30");
  const staleClaim = await claim(newer);
  eq(staleClaim.claimed, true, "newest can claim");
  await ingest(event({ contactId: "30", kind: "outbound", messageAt: now - 1000 }));
  eq((await finish(newer, staleClaim.claim_token)).status, "held", "later outgoing invalidates in-flight draft");
  eq((await message(newer.messageId)).draft_text, null, "invalidated draft text not retained");
  const tiedA = event({ contactId: "40" });
  await ingest(tiedA, event({ contactId: "40" }));
  eq((await contact("40")).manual_hold, true, "same-time distinct inbound IDs require review");
  const unknown = event({ contactId: "50" });
  await ingest(unknown, event({ contactId: "50", kind: "outbound", messageAt: null }));
  eq((await contact("50")).outbound_timestamp_unknown, true, "unknown outgoing timestamp is sticky");
  await ingest(event({ contactId: "50", kind: "outbound", messageAt: now }));
  eq((await contact("50")).outbound_timestamp_unknown, true, "newer known outgoing cannot erase unknown state");

  const removed = event({ contactId: "60", text: "STOP", optOut: true });
  await ingest({ ...removed, kind: "deleted", text: null, optOut: false });
  await ingest(removed);
  eq((await message(removed.messageId)).text, null, "deletion-before-original tombstone prevents resurrection");
  eq((await message(removed.messageId)).deleted, true, "tombstone remains deleted");
  eq((await contact("60")).opted_out, true, "delayed original STOP stays authoritative after deletion");
  const stop = event({ contactId: "70", text: "STOP", optOut: true });
  await ingest(stop);
  await ingest({ ...stop, kind: "deleted", text: null, optOut: false });
  await ingest(event({ contactId: "70", messageAt: now }));
  eq((await contact("70")).opted_out, true, "STOP persists through deletion and later ordinary inbound");
  const unknownInbound = event({ contactId: "80", messageAt: null });
  await ingest(unknownInbound);
  eq((await contact("80")).manual_hold, true, "unknown inbound timestamp held");
  const future = event({ contactId: "90", messageAt: now + 30000 });
  await ingest(future);
  eq((await contact("90")).manual_hold, true, "future inbound held");
  const old = event({ contactId: "100", messageAt: now - 86400000 });
  await ingest(old); await map("100");
  eq((await claim(old)).claimed, false, "old inbound captured but never claimed");
  const attachment = event({ contactId: "110", unsupported: true });
  await ingest(attachment); await map("110");
  eq((await claim(attachment)).claimed, false, "unsupported attachments cannot claim");
  const rollback = event({ contactId: "120" });
  await rejected(() => ingest(rollback, { ...first, contactId: "121" }), "identity conflict rolls back entire batch");
  eq(await message(rollback.messageId), undefined, "no partial batch persisted");

  const abandoned = event({ contactId: "130" });
  await ingest(abandoned); await map("130");
  const abandonedClaim = await claim(abandoned);
  await db.query("update kiikii_converted_messages set claim_at=now()-interval '2 days' where message_id=$1", [abandoned.messageId]);
  eq((await claim(abandoned)).claimed, false, "abandoned claim never silently reclaims");
  eq((await finish(abandoned, abandonedClaim.claim_token, null, "provider_timeout")).status, "failed", "generation error is stored without auto-retry");
  eq((await claim(abandoned)).claimed, false, "failed generation requires explicit future retry workflow");
  const proofRevoked = event({ contactId: "131" });
  await ingest(proofRevoked); await map("131");
  const revokedClaim = await claim(proofRevoked);
  await map("131", { converted: false });
  eq((await finish(proofRevoked, revokedClaim.claim_token)).status, "held", "revoked Converted proof invalidates in-flight draft");
  const proofExpired = event({ contactId: "132" });
  await ingest(proofExpired); await map("132");
  const expiredClaim = await claim(proofExpired);
  await map("132", { expiresAt: now - 1 });
  eq((await finish(proofExpired, expiredClaim.claim_token)).status, "held", "expired Converted proof invalidates in-flight draft");
  const disconnected = event({ contactId: "133" });
  await ingest(disconnected); await map("133");
  const disconnectedClaim = await claim(disconnected);
  await db.exec("reset role; update ig_connections set status='expired'; set role service_role");
  eq((await finish(disconnected, disconnectedClaim.claim_token)).status, "held", "disconnected account invalidates in-flight draft");
  await db.exec("reset role; update ig_connections set status='active'; set role service_role");
  const reassigned = event({ contactId: "134" });
  await ingest(reassigned); await map("134");
  const reassignedClaim = await claim(reassigned);
  await db.exec("reset role");
  const otherOwner = "f75a2727-ceca-4717-b975-74030ead80a6";
  await db.query("insert into auth.users values($1);", [otherOwner]);
  await db.query("insert into user_roles values($1,'owner')", [otherOwner]);
  await db.query("update ig_connections set user_id=$1", [otherOwner]);
  await db.query("update kiikii_converted_settings set user_id=$1", [otherOwner]);
  await db.exec("set role service_role");
  await rejected(() => ingest(event({ contactId: "134", messageAt: now })), "reassigned owner cannot ingest old contact history");
  eq((await claim(reassigned)).reason, "owner_conflict", "reassigned owner cannot claim old contact");
  eq((await finish(reassigned, reassignedClaim.claim_token)).status, "held", "owner reassignment invalidates in-flight draft");
  await db.exec("reset role");
  await db.query("update ig_connections set user_id=$1", [owner]);
  await db.query("update kiikii_converted_settings set user_id=$1", [owner]);
  await db.exec("set role service_role");
  const nextCandidate = event({ contactId: "200", messageAt: now - 5000 });
  await ingest(nextCandidate); await map("200");
  // More than a worker's recent-row bound of unmapped messages cannot hide the
  // older eligible candidate. SQL filters eligible contacts before LIMIT.
  await ingest(...Array.from({ length: 120 }, (_, i) => event({ contactId: `${300 + i}`, messageAt: now - 1000 })));
  const next = await value("select kiikii_converted_next_draft() v");
  eq(next.claimed, true, "next draft finds an eligible candidate");
  eq(next.message.message_id, nextCandidate.messageId, "120 unmapped newer rows cannot starve mapped older candidate");
  eq((await finish(nextCandidate, next.claim_token, null, "review_opt_out")).status, "held", "model opt-out review holds conversation");
  eq((await contact("200")).manual_hold, true, "review creates sticky manual hold");
  eq((await contact("200")).opted_out, true, "opt-out review also persists optout");
  await ingest(event({ contactId: "200", messageAt: now }));
  eq((await contact("200")).opted_out, true, "new ordinary inbound cannot erase review optout");
  for (const [id, reason] of [["201", "review_age"], ["202", "review_safety"]]) {
    const review = event({ contactId: id });
    await ingest(review); await map(id);
    const reviewClaim = await claim(review);
    eq((await finish(review, reviewClaim.claim_token, null, reason)).status, "held", `${reason} draft held`);
    eq((await contact(id)).manual_hold, true, `${reason} persists hold`);
  }
  eq((await value("select kiikii_converted_next_draft() v")).claimed, false, "no eligible draft is falsely claimed from unmapped/held backlog");
  await db.query("update kiikii_converted_messages set received_at=now()-interval '31 days' where message_id=$1", [first.messageId]);
  eq(await value("select kiikii_converted_purge_text(1) v"), 1, "retention purges bounded old text");
  eq((await message(first.messageId)).text, null, "retention removes message body");
  eq((await message(first.messageId)).draft_text, null, "retention removes draft body");
  await ingest(first);
  eq((await message(first.messageId)).text, null, "replay cannot restore purged body");
  eq((await contact()).manual_hold, true, "retention keeps contact safeguards");
  await rejected(() => value("select kiikii_converted_purge_text(1001) v"), "retention is bounded");

  await db.exec("update kiikii_converted_settings set mode='off'");
  eq((await ingest(event({ contactId: "140" }))).ignored, true, "pause stops capture");
  await db.exec("update kiikii_converted_settings set mode='shadow'; reset role; update ig_connections set status='expired'; set role service_role");
  eq((await ingest(event({ contactId: "140" }))).ignored, true, "inactive account stops capture");
  await db.exec("reset role; update ig_connections set status='active'; delete from user_roles; set role service_role");
  eq((await ingest(event({ contactId: "140" }))).ignored, true, "removed owner stops capture");
  console.log(`PASS: ${checks} durable inbox checks; permissions, dedupe, ordering, STOP, echo, deletion, draft claims, invalidation and retention. No live calls or sends.`);
} finally { await db.close(); }
