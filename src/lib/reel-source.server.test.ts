import { afterEach, describe, expect, it, vi } from "vitest";
import { parseReelSource, resolveReelSource } from "./reel-source.server";

const code = "DfF6gi4RyQu";
const url = `https://www.instagram.com/reel/${code}/`;
const host = "ig-public-data-api-profile-posts-engagement.p.rapidapi.com";
const clip = { type: "video", url: "https://video.fbcdn.net/high.mp4" };
const video = {
  success: true,
  shortcode: code,
  url,
  type: "video",
  product_type: "clips",
  caption: "Original caption",
  owner: { username: "creator" },
  media: [clip],
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("exact Reel source", () => {
  it.each([url, url.replace("/reel/", "/p/")])("matches %s", (link) => {
    expect(parseReelSource({ ...video, url: link }, code)).toEqual({
      url: clip.url,
      metadata: { title: "Original caption", creator: "creator" },
    });
  });
  it("bounds metadata", () => {
    expect(
      parseReelSource({ ...video, caption: "a".repeat(900) }, code).metadata.title,
    ).toHaveLength(500);
  });
  it.each([
    { shortcode: "DifferentCode" },
    { success: false },
    { partial: true },
    { url: url.replace(code, "OtherCode") },
    { url: "https://evil.test/reel/" + code },
    { owner: { is_private: true } },
    { is_private: true },
    { media: [] },
    { media: [{ ...clip, shortcode: "OtherCode" }] },
    ...[
      "https://cdninstagram.com.evil.test/a",
      "http://video.fbcdn.net/a",
      "https://user:pass@video.fbcdn.net/a",
      "https://127.0.0.1/a",
      "https://video.fbcdn.net:8443/a",
    ].map((url) => ({ media: [{ ...clip, url }] })),
  ])("rejects unsafe or incomplete results %#", (override) => {
    expect(() => parseReelSource({ ...video, ...override }, code)).toThrow("unavailable");
  });
  it("ignores recommendations", () => {
    expect(() => parseReelSource({ recommendations: [video] }, code)).toThrow("unavailable");
  });
  it.each([
    { type: "image" },
    { type: "carousel" },
    { media: [clip, clip] },
    { media: [{ type: "image" }] },
  ])("rejects non-single videos %#", (override) => {
    expect(() => parseReelSource({ ...video, ...override }, code)).toThrow("unsupported");
  });
});

describe("provider request", () => {
  function configure() {
    vi.stubEnv("RAPIDAPI_KEY", "test-key-never-returned");
    vi.stubEnv("RAPIDAPI_HOST", "instagram-looter2.p.rapidapi.com");
  }
  it("uses one exact-media request and never follows redirects", async () => {
    configure();
    const fetcher = vi.fn().mockResolvedValue(Response.json(video));
    vi.stubGlobal("fetch", fetcher);
    expect((await resolveReelSource(url, code)).metadata.creator).toBe("creator");
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [target, init] = fetcher.mock.calls[0];
    expect(target.origin).toBe("https://" + host);
    expect(target.pathname).toBe("/api/v1/rapid/igdata/post");
    expect(target.search).toBe("");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ url });
    expect(init.headers["x-rapidapi-host"]).toBe(host);
    expect(init.headers["x-rapidapi-key"]).toBe("test-key-never-returned");
    expect(init.redirect).toBe("manual");
  });
  it("does not send a key to a missing key or caller URL", async () => {
    configure();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    vi.stubEnv("RAPIDAPI_KEY", " ");
    await expect(resolveReelSource(url, code)).rejects.toThrow("setup");
    await expect(resolveReelSource("https://evil.test/reel/ABCDE/", code)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    [429, "interrupted"],
    [503, "interrupted"],
    [401, "setup"],
    [403, "setup"],
    [404, "unavailable"],
  ])("maps HTTP %s without disclosing the provider body", async (status, message) => {
    configure();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("secret body", { status: Number(status) })),
    );
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: message,
      message,
      reason: `provider_http_${status}`,
    });
  });
  it.each([
    ["TimeoutError", "provider_timeout"],
    ["AbortError", "provider_aborted"],
    ["TypeError", "provider_type_error"],
    ["Error", "provider_network"],
  ])("records a safe %s diagnostic without the network message", async (name, reason) => {
    configure();
    const failure = new Error("https://private.invalid/video?key=secret-network-data");
    failure.name = name;
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "interrupted",
      message: "interrupted",
      reason,
    });
  });
  it("rejects a provider redirect without issuing a second fetch or forwarding credentials", async () => {
    configure();
    const fetcher = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: "https://untrusted.invalid/collect" },
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "unavailable",
      reason: "provider_http_302",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1].redirect).toBe("manual");
    expect(fetcher.mock.calls[0][0].origin).toBe("https://" + host);
  });
  it("preserves the HTTP diagnostic if response-body cleanup fails", async () => {
    configure();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        body: { cancel: vi.fn().mockRejectedValue(new Error("private cleanup detail")) },
      }),
    );
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "interrupted",
      reason: "provider_http_429",
    });
  });
  it.each([
    [401, { message: "Invalid API key. Go to https://private.invalid/?key=secret" }, "invalid_key"],
    [403, { message: "You are not subscribed to this API." }, "subscription_required"],
    [
      403,
      { message: "You have exceeded the DAILY quota for Requests on your current plan." },
      "quota_exceeded",
    ],
    [
      403,
      { error: { message: "This endpoint is not included in your current plan." } },
      "endpoint_access_denied",
    ],
  ])("classifies HTTP %s using only a fixed safe access label", async (status, body, label) => {
    configure();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json(body, { status: Number(status) })),
    );
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "setup",
      message: "setup",
      reason: `provider_http_${status}_${label}`,
    });
  });
  it.each([
    JSON.stringify({ message: "Forbidden https://private.invalid/?key=secret" }),
    "<html>You are not subscribed to this API.</html>",
    JSON.stringify({ message: "You are not subscribed to this API.", padding: "x".repeat(8192) }),
    JSON.stringify({ unrelated: "Invalid API key." }),
  ])("keeps only HTTP status for unknown or oversized access bodies", async (body) => {
    configure();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 403 })));
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "setup",
      reason: "provider_http_403",
    });
  });
  it("retains HTTP 403 if reading the bounded diagnostic body fails", async () => {
    configure();
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        body: {
          getReader: () => ({
            read: vi.fn().mockRejectedValue(new Error("secret stream detail")),
            cancel,
          }),
        },
      }),
    );
    await expect(resolveReelSource(url, code)).rejects.toMatchObject({
      code: "setup",
      reason: "provider_http_403",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it("bounds response size and rejects HTML", async () => {
    configure();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("x".repeat(2 * 1024 * 1024 + 1)))
      .mockResolvedValueOnce(new Response("<html>not media</html>"));
    vi.stubGlobal("fetch", fetcher);
    await expect(resolveReelSource(url, code)).rejects.toThrow("unavailable");
    await expect(resolveReelSource(url, code)).rejects.toThrow("unavailable");
  });
});
