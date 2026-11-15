import { describe, expect, it } from "vitest";
import { KIIKII_ID } from "./kiikii-dm-redirect";
import {
  CONVERTED_INBOX_TEXT_LIMIT,
  CONVERTED_REPLY_WINDOW_MS,
  evaluateConvertedReplyEligibility,
  parseConvertedInboxEvents,
  type ConvertedReplyContext,
} from "./kiikii-converted-inbox";

const now = 1_800_000_000_000;
const contact = "20";
const event = (patch = {}) => ({
  sender: { id: contact },
  recipient: { id: KIIKII_ID },
  timestamp: now - 1_000,
  message: { mid: "inbound-1", text: "  how much is it? 👀  " },
  ...patch,
});
const payload = (...events: unknown[]) => ({
  object: "instagram",
  entry: [{ id: KIIKII_ID, messaging: events.length ? events : [event()] }],
});
const context = (): ConvertedReplyContext => ({
  event: parseConvertedInboxEvents(payload(), now)[0],
  latestInboundMessageId: "inbound-1",
  latestInboundAt: now - 1_000,
  lastOutboundAt: now - 60_000,
  outboundTimestampUnknown: false,
  optedOut: false,
  manualHold: false,
  deleted: false,
  deliveryUncertain: false,
  mapping: {
    accountId: KIIKII_ID,
    contactId: contact,
    converted: true,
    verifiedAt: now - 5_000,
    expiresAt: now + 60_000,
  },
  takeover: {
    accountId: KIIKII_ID,
    contactId: contact,
    verified: true,
    verifiedAt: now - 5_000,
    expiresAt: now + 60_000,
  },
});

describe("Converted inbox observations", () => {
  it("preserves the exact text and scoped identity of a real inbound message", () => {
    expect(parseConvertedInboxEvents(payload(), now)).toEqual([
      {
        kind: "inbound",
        accountId: KIIKII_ID,
        contactId: contact,
        messageId: "inbound-1",
        messageAt: now - 1_000,
        observedAt: now,
        text: "  how much is it? 👀  ",
        textTruncated: false,
        unsupported: false,
        optOut: false,
      },
    ]);
  });

  it("does not ingest another account or messages addressed to neither side", () => {
    const otherAccount = payload();
    otherAccount.entry[0].id = "999";
    expect(parseConvertedInboxEvents(otherAccount, now)).toEqual([]);
    expect(parseConvertedInboxEvents(payload(event({ recipient: { id: "999" } })), now)).toEqual(
      [],
    );
    expect(parseConvertedInboxEvents(payload(event({ sender: { id: KIIKII_ID } })), now)).toEqual(
      [],
    );
  });

  it("retains outgoing messages with or without echo flags so they suppress stale drafts", () => {
    for (const is_echo of [undefined, true]) {
      const observed = parseConvertedInboxEvents(
        payload(
          event({
            sender: { id: KIIKII_ID },
            recipient: { id: contact },
            message: { mid: "outgoing", text: "already replied", is_echo },
          }),
        ),
        now,
      )[0];
      expect(observed).toMatchObject({
        kind: "outbound",
        contactId: contact,
        messageId: "outgoing",
      });
    }
    // A contradictory echo must still never become a new inbound opportunity.
    expect(
      parseConvertedInboxEvents(
        payload(
          event({
            message: { mid: "echo", text: "hi", is_echo: true },
          }),
        ),
        now,
      )[0].kind,
    ).toBe("outbound");
  });

  it("retains deletions without reintroducing removed message content", () => {
    expect(
      parseConvertedInboxEvents(
        payload(
          event({
            timestamp: now - 3 * 86_400_000,
            message: { mid: "inbound-1", is_deleted: true, text: "removed private text" },
          }),
        ),
        now,
      )[0],
    ).toMatchObject({ kind: "deleted", text: null, messageId: "inbound-1" });
  });

  it.each([undefined, null, -1, 0, NaN, Infinity, "1800000000000", now + 0.5])(
    "keeps unknown/invalid time %s instead of pretending receipt time is message time",
    (timestamp) => {
      const observations = parseConvertedInboxEvents(payload(event({ timestamp })), now);
      expect(observations).toHaveLength(1);
      expect(observations[0].messageAt).toBeNull();
    },
  );

  it("keeps old opt-outs and reuses decorated STOP detection", () => {
    const observations = parseConvertedInboxEvents(
      payload(
        event({
          timestamp: now - 10 * 86_400_000,
          message: { mid: "stop", text: "Bitte keine Nachrichten mehr 🖤" },
        }),
      ),
      now,
    );
    expect(observations[0].optOut).toBe(true);
    expect(
      parseConvertedInboxEvents(
        payload(
          event({
            message: { mid: "casual", text: "i can't stop playing overwatch" },
          }),
        ),
        now,
      )[0].optOut,
    ).toBe(false);
  });

  it("bounds text and records truncation instead of authorizing an answer to incomplete content", () => {
    const observations = parseConvertedInboxEvents(
      payload(
        event({
          message: { mid: "long", text: "x".repeat(CONVERTED_INBOX_TEXT_LIMIT + 1) },
        }),
      ),
      now,
    );
    expect(observations[0].text).toHaveLength(CONVERTED_INBOX_TEXT_LIMIT);
    expect(observations[0].textTruncated).toBe(true);
    const candidate = { ...context(), event: observations[0], latestInboundMessageId: "long" };
    expect(evaluateConvertedReplyEligibility(candidate, now).reason).toBe("unsupported_content");
  });

  it.each([
    { attachments: [{ type: "image", payload: { url: "https://private.invalid/image" } }] },
    { text: "look at this", attachments: [{ type: "image" }] },
    { text: "hi", is_unsupported: true },
    { text: "hi", attachments: "invalid attachment list" },
    { text: { untrusted: "text" } },
    { text: "   " },
  ])("retains unreadable/attachment content as held observations without URLs: %j", (message) => {
    const observations = parseConvertedInboxEvents(
      payload(event({ message: { mid: "media", ...message } })),
      now,
    );
    expect(observations).toHaveLength(1);
    expect(observations[0].unsupported).toBe(true);
    expect(JSON.stringify(observations)).not.toContain("private.invalid");
  });

  it("orders equal-time blocking events after inbound observations, independently of delivery order", () => {
    const incoming = event();
    const outgoing = event({
      sender: { id: KIIKII_ID },
      recipient: { id: contact },
      message: { mid: "out", text: "done", is_echo: true },
    });
    const deleted = event({ message: { mid: "inbound-1", is_deleted: true } });
    const unknown = event({ timestamp: undefined, message: { mid: "unknown", is_echo: true } });
    const parsed = parseConvertedInboxEvents(payload(unknown, deleted, outgoing, incoming), now);
    expect(parsed.map(({ kind }) => kind)).toEqual(["inbound", "outbound", "deleted", "outbound"]);
    expect(parsed).toEqual(
      parseConvertedInboxEvents(payload(incoming, outgoing, deleted, unknown), now),
    );
  });

  it("does not silently discard retries; durable ingestion owns immutable-ID dedupe", () => {
    const repeated = event();
    const observations = parseConvertedInboxEvents(payload(repeated, repeated), now);
    expect(observations).toHaveLength(2);
    expect(observations[0]).toEqual(observations[1]);
  });

  it("ignores non-message events and rejects malformed envelopes or clocks", () => {
    expect(
      parseConvertedInboxEvents(
        payload({ sender: { id: contact }, read: { watermark: now } }),
        now,
      ),
    ).toEqual([]);
    expect(() => parseConvertedInboxEvents({ object: "page", entry: [] }, now)).toThrow();
    expect(() => parseConvertedInboxEvents(payload(), NaN)).toThrow();
  });
});

describe("Converted reply eligibility", () => {
  it("permits only the latest supported inbound with both verified proofs", () => {
    expect(evaluateConvertedReplyEligibility(context(), now)).toEqual({
      eligible: true,
      reason: "eligible",
    });
    expect(
      evaluateConvertedReplyEligibility({ ...context(), lastOutboundAt: null }, now).eligible,
    ).toBe(true);
  });

  it.each([
    [{ optedOut: true }, "opted_out"],
    [{ optedOut: undefined }, "opted_out"],
    [{ manualHold: true }, "manual_hold"],
    [{ deleted: true }, "deleted"],
    [{ deliveryUncertain: true }, "delivery_uncertain"],
    [{ outboundTimestampUnknown: true }, "unknown_outbound_time"],
    [{ outboundTimestampUnknown: undefined }, "unknown_outbound_time"],
    [{ lastOutboundAt: NaN }, "unknown_outbound_time"],
    [{ lastOutboundAt: undefined }, "unknown_outbound_time"],
    [{ lastOutboundAt: now - 1_000 }, "already_answered"],
    [{ lastOutboundAt: now }, "already_answered"],
    [{ latestInboundMessageId: "newer" }, "not_latest_inbound"],
    [{ latestInboundAt: now }, "not_latest_inbound"],
    [{ latestInboundAt: null }, "not_latest_inbound"],
    [{ mapping: null }, "unverified_converted_mapping"],
    [{ takeover: null }, "unverified_takeover"],
  ])("rejects unsafe durable state %j", (patch, reason) => {
    const candidate = { ...context(), ...patch } as ConvertedReplyContext;
    expect(evaluateConvertedReplyEligibility(candidate, now)).toEqual({ eligible: false, reason });
  });

  it.each(["mapping", "takeover"] as const)(
    "requires %s proof for this exact account and contact, within its validity",
    (proofName) => {
      for (const patch of [
        { accountId: "999" },
        { contactId: "21" },
        { verifiedAt: now + 1 },
        { verifiedAt: NaN },
        { expiresAt: now },
        { expiresAt: now - 1 },
        { expiresAt: Infinity },
        { expiresAt: undefined },
        proofName === "mapping" ? { converted: false } : { verified: false },
      ]) {
        const candidate = context();
        candidate[proofName] = { ...candidate[proofName], ...patch } as never;
        expect(evaluateConvertedReplyEligibility(candidate, now)).toMatchObject({
          eligible: false,
        });
      }
    },
  );

  it.each([
    [{ kind: "outbound" }, "not_inbound"],
    [{ kind: "deleted" }, "not_inbound"],
    [{ accountId: "999" }, "invalid_identity"],
    [{ contactId: "not-a-meta-id" }, "invalid_identity"],
    [{ messageId: "" }, "invalid_identity"],
    [{ messageAt: null }, "invalid_time"],
    [{ messageAt: now + 1 }, "invalid_time"],
    [{ observedAt: NaN }, "invalid_time"],
    [{ observedAt: now + 1 }, "invalid_time"],
    [{ optOut: true }, "opted_out"],
    [{ optOut: undefined }, "opted_out"],
    [{ unsupported: true }, "unsupported_content"],
    [{ textTruncated: true }, "unsupported_content"],
    [{ text: "   " }, "unsupported_content"],
  ])("rejects ineligible observation %j", (patch, reason) => {
    const candidate = context();
    candidate.event = { ...candidate.event, ...patch } as typeof candidate.event;
    expect(evaluateConvertedReplyEligibility(candidate, now)).toEqual({ eligible: false, reason });
  });

  it("reserves a minute before the platform deadline and rejects exact boundary", () => {
    const candidate = context();
    candidate.event.messageAt = now - CONVERTED_REPLY_WINDOW_MS;
    candidate.latestInboundAt = candidate.event.messageAt;
    candidate.lastOutboundAt = null;
    expect(evaluateConvertedReplyEligibility(candidate, now).reason).toBe("outside_reply_window");
    candidate.event.messageAt += 1;
    candidate.latestInboundAt = candidate.event.messageAt;
    expect(evaluateConvertedReplyEligibility(candidate, now).eligible).toBe(true);
  });

  it("does not mutate opt-outs, provider proofs or durable state during evaluation", () => {
    const candidate = context();
    candidate.optedOut = true;
    const before = structuredClone(candidate);
    evaluateConvertedReplyEligibility(candidate, now);
    expect(candidate).toEqual(before);
    expect(evaluateConvertedReplyEligibility(candidate, now).reason).toBe("opted_out");
  });
});
