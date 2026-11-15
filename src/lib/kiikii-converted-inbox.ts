import { z } from "zod";
import { isOptOut, KIIKII_ID, RESPONSE_WINDOW_MS } from "./kiikii-dm-redirect";

export const CONVERTED_INBOX_TEXT_LIMIT = 20_000;
export const CONVERTED_REPLY_WINDOW_MS = RESPONSE_WINDOW_MS;
const id = z.string().regex(/^\d{1,40}$/);
const envelope = z.object({
  object: z.literal("instagram"),
  entry: z.array(z.object({ id, messaging: z.array(z.unknown()).max(100).optional() })).max(100),
});
const messageEvent = z.object({
  sender: z.object({ id }),
  recipient: z.object({ id }),
  timestamp: z.unknown().optional(),
  message: z.object({
    mid: z.string().min(1).max(2_000),
    text: z.unknown().optional(),
    is_echo: z.boolean().optional(),
    is_deleted: z.boolean().optional(),
    is_unsupported: z.boolean().optional(),
    attachments: z.unknown().optional(),
  }),
});

/** A normalized observation, not permission to generate or send a response. */
export type ConvertedInboxEvent = {
  kind: "inbound" | "outbound" | "deleted";
  accountId: string;
  contactId: string;
  messageId: string;
  /** Null means unknown/invalid; never substitute receipt time for message time. */
  messageAt: number | null;
  observedAt: number;
  text: string | null;
  textTruncated: boolean;
  unsupported: boolean;
  optOut: boolean;
};

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Call only after verification of the raw webhook signature. Old events,
 * outgoing echoes and deletions are retained so durable ingestion can prevent
 * stale replies. Ordering and immutable message-ID deduplication belong to the
 * transaction that stores these observations, not to delivery order here.
 * Attachment content/URLs are deliberately not retained or fetched.
 */
export function parseConvertedInboxEvents(
  body: unknown,
  observedAt = Date.now(),
): ConvertedInboxEvent[] {
  if (!validTime(observedAt)) throw new Error("Invalid observation time");
  const events = envelope.parse(body).entry.flatMap((entry) => {
    if (entry.id !== KIIKII_ID) return [];
    return (entry.messaging ?? []).flatMap((raw): ConvertedInboxEvent[] => {
      const parsed = messageEvent.safeParse(raw);
      if (!parsed.success) return [];
      const event = parsed.data;
      const outgoing = event.sender.id === KIIKII_ID;
      const incoming = event.recipient.id === KIIKII_ID;
      if (outgoing === incoming) return []; // neither our account nor self-message
      const contactId = outgoing ? event.recipient.id : event.sender.id;
      const message = event.message;
      const kind = message.is_deleted
        ? "deleted"
        : outgoing || message.is_echo
          ? "outbound"
          : "inbound";
      const sourceText = typeof message.text === "string" ? message.text : null;
      const textTruncated = (sourceText?.length ?? 0) > CONVERTED_INBOX_TEXT_LIMIT;
      // Do not reintroduce removed content if a deletion includes old fields.
      const text =
        kind === "deleted" ? null : (sourceText?.slice(0, CONVERTED_INBOX_TEXT_LIMIT) ?? null);
      const hasAttachments = Array.isArray(message.attachments) && message.attachments.length > 0;
      const malformedAttachments =
        message.attachments !== undefined && !Array.isArray(message.attachments);
      return [
        {
          kind,
          accountId: KIIKII_ID,
          contactId,
          messageId: message.mid,
          messageAt: validTime(event.timestamp) ? event.timestamp : null,
          observedAt,
          text,
          textTruncated,
          unsupported: Boolean(
            message.is_unsupported || hasAttachments || malformedAttachments || !sourceText?.trim(),
          ),
          optOut: kind === "inbound" && isOptOut(sourceText ?? ""),
        },
      ];
    });
  });
  return events.sort(compareConvertedInboxEvents);
}

/**
 * Apply blocking observations last on equal timestamps. This is processing
 * order only: different incoming IDs with the same time have unknown relative
 * chronology and the storage layer must hold that conversation for review.
 */
export function compareConvertedInboxEvents(a: ConvertedInboxEvent, b: ConvertedInboxEvent) {
  const timestampOrder = (a.messageAt ?? Infinity) - (b.messageAt ?? Infinity);
  if (timestampOrder && !Number.isNaN(timestampOrder)) return timestampOrder;
  const order = { inbound: 0, outbound: 1, deleted: 2 };
  return (
    order[a.kind] - order[b.kind] ||
    a.contactId.localeCompare(b.contactId) ||
    a.messageId.localeCompare(b.messageId)
  );
}

/** Proof must come from verified provider/account state, never from DM text. */
export type ConvertedMappingProof = {
  accountId: string;
  contactId: string;
  converted: boolean;
  verifiedAt: number;
  expiresAt: number;
};

/**
 * This is evidence of established exclusive provider suppression. Setting a
 * flag locally or seeing a quiet/Converted chat is not such evidence.
 */
export type ConvertedTakeoverProof = {
  accountId: string;
  contactId: string;
  verified: boolean;
  verifiedAt: number;
  expiresAt: number;
};

export type ConvertedReplyContext = {
  event: ConvertedInboxEvent;
  latestInboundMessageId: string | null;
  latestInboundAt: number | null;
  lastOutboundAt: number | null;
  /** An outgoing observation with no trustworthy timestamp must hold the chat. */
  outboundTimestampUnknown: boolean;
  optedOut: boolean;
  manualHold: boolean;
  deleted: boolean;
  deliveryUncertain: boolean;
  mapping: ConvertedMappingProof | null;
  takeover: ConvertedTakeoverProof | null;
};

export type ConvertedReplyReason =
  | "eligible"
  | "invalid_identity"
  | "not_inbound"
  | "invalid_time"
  | "outside_reply_window"
  | "unsupported_content"
  | "opted_out"
  | "manual_hold"
  | "deleted"
  | "delivery_uncertain"
  | "unknown_outbound_time"
  | "not_latest_inbound"
  | "already_answered"
  | "unverified_converted_mapping"
  | "unverified_takeover";

export type ConvertedReplyEligibility =
  | { eligible: true; reason: "eligible" }
  | { eligible: false; reason: Exclude<ConvertedReplyReason, "eligible"> };

function proofMatches(
  proof: ConvertedMappingProof | ConvertedTakeoverProof | null,
  event: ConvertedInboxEvent,
  now: number,
) {
  return Boolean(
    proof &&
    proof.accountId === event.accountId &&
    proof.contactId === event.contactId &&
    validTime(proof.verifiedAt) &&
    validTime(proof.expiresAt) &&
    proof.verifiedAt <= now &&
    proof.expiresAt > now &&
    proof.expiresAt > proof.verifiedAt,
  );
}

/**
 * Fail-closed policy, to re-evaluate inside the durable send-claim transaction
 * and immediately before sending. This pure function is not itself a lock and
 * cannot prevent a vendor from sending concurrently without real suppression.
 */
export function evaluateConvertedReplyEligibility(
  context: ConvertedReplyContext,
  now = Date.now(),
): ConvertedReplyEligibility {
  const event = context.event;
  const reject = (
    reason: Exclude<ConvertedReplyReason, "eligible">,
  ): ConvertedReplyEligibility => ({ eligible: false, reason });
  if (
    event.accountId !== KIIKII_ID ||
    !id.safeParse(event.contactId).success ||
    event.contactId === KIIKII_ID ||
    !event.messageId ||
    event.messageId.length > 2_000
  )
    return reject("invalid_identity");
  if (event.kind !== "inbound") return reject("not_inbound");
  if (
    !validTime(now) ||
    !validTime(event.messageAt) ||
    !validTime(event.observedAt) ||
    event.messageAt > now ||
    event.observedAt > now
  )
    return reject("invalid_time");
  if (now - event.messageAt >= CONVERTED_REPLY_WINDOW_MS) return reject("outside_reply_window");
  if (context.optedOut !== false || event.optOut !== false) return reject("opted_out");
  if (context.manualHold !== false) return reject("manual_hold");
  if (context.deleted !== false) return reject("deleted");
  if (context.deliveryUncertain !== false) return reject("delivery_uncertain");
  if (context.outboundTimestampUnknown !== false) return reject("unknown_outbound_time");
  if (event.unsupported !== false || event.textTruncated !== false || !event.text?.trim())
    return reject("unsupported_content");
  if (
    context.latestInboundMessageId !== event.messageId ||
    context.latestInboundAt !== event.messageAt
  )
    return reject("not_latest_inbound");
  if (context.lastOutboundAt !== null && !validTime(context.lastOutboundAt))
    return reject("unknown_outbound_time");
  if (context.lastOutboundAt !== null && context.lastOutboundAt >= event.messageAt)
    return reject("already_answered");
  if (context.mapping?.converted !== true || !proofMatches(context.mapping, event, now))
    return reject("unverified_converted_mapping");
  if (context.takeover?.verified !== true || !proofMatches(context.takeover, event, now))
    return reject("unverified_takeover");
  return { eligible: true, reason: "eligible" };
}
