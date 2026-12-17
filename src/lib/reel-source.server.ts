import { canonicalReel } from "./reel-inbox";

type Failure = "unavailable" | "interrupted" | "setup" | "unsupported";
type AccessFailure =
  | "subscription_required"
  | "invalid_key"
  | "quota_exceeded"
  | "endpoint_access_denied";
type FailureReason =
  | `provider_http_${number}`
  | `provider_http_${401 | 403}_${AccessFailure}`
  | "provider_timeout"
  | "provider_aborted"
  | "provider_type_error"
  | "provider_network";
export class ReelSourceError extends Error {
  constructor(
    readonly code: Failure,
    readonly reason?: FailureReason,
  ) {
    super(code);
  }
}

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : null;
}

async function accessFailure(response: Response): Promise<AccessFailure | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 8192) return;
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder().decode(bytes);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
    const body = record(payload);
    const messages = [
      typeof payload === "string" ? payload : null,
      body?.message,
      body?.error,
      record(body?.error)?.message,
    ];
    for (const value of messages) {
      if (typeof value !== "string") continue;
      const message = value.trim();
      if (/^you are not subscribed to this api(?:[.!]|$)/i.test(message))
        return "subscription_required";
      if (/^(?:invalid|missing) api key(?:[.!]|$)/i.test(message)) return "invalid_key";
      if (
        /^(?:quota exceeded(?:[.!]|$)|you have exceeded (?:the )?(?:(?:daily|monthly|hourly) )?(?:quota|request limit|requests limit)\b)/i.test(
          message,
        )
      )
        return "quota_exceeded";
      if (
        /^(?:endpoint access denied(?:[.!]|$)|access to this endpoint is denied(?:[.!]|$)|you (?:do not|don't) have (?:permission|access) to (?:access |use )?this endpoint\b|this endpoint is not (?:available|included) (?:on|in) your (?:current )?plan\b)/i.test(
          message,
        )
      )
        return "endpoint_access_denied";
    }
  } catch {
    // Unknown, truncated or unreadable bodies retain only the HTTP status.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const REEL_HOST = "ig-public-data-api-profile-posts-engagement.p.rapidapi.com";

export function reelProviderConfigured() {
  return Boolean(process.env.RAPIDAPI_KEY?.trim());
}

function allowedVideoUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 16000) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      ["cdninstagram.com", "fbcdn.net"].some(
        (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
      )
    );
  } catch {
    return false;
  }
}

// IG Public Data returns a single post at the root. Never search recommendations.
export function parseReelSource(payload: unknown, shortcode: string) {
  const post = record(payload);
  const owner = record(post?.owner);
  if (
    post?.success !== true ||
    post.partial === true ||
    post.shortcode !== shortcode ||
    post.is_private === true ||
    owner?.is_private === true ||
    typeof post.url !== "string"
  )
    throw new ReelSourceError("unavailable");
  try {
    if (canonicalReel(post.url).shortcode !== shortcode) throw new Error();
  } catch {
    throw new ReelSourceError("unavailable");
  }
  if (post.type !== "video" || post.product_type === "carousel_container")
    throw new ReelSourceError("unsupported");
  if (!Array.isArray(post.media) || !post.media.length) throw new ReelSourceError("unavailable");
  const video = record(post.media[0]);
  if (post.media.length !== 1 || video?.type !== "video") throw new ReelSourceError("unsupported");
  if ((video.shortcode != null && video.shortcode !== shortcode) || !allowedVideoUrl(video.url))
    throw new ReelSourceError("unavailable");
  return {
    url: video.url,
    metadata: {
      title:
        typeof post.caption === "string" && post.caption
          ? post.caption.slice(0, 500)
          : "Instagram Reel",
      creator: typeof owner?.username === "string" ? owner.username.slice(0, 200) : "",
    },
  };
}

export async function resolveReelSource(canonicalUrl: string, shortcode: string) {
  const parsed = canonicalReel(canonicalUrl);
  if (parsed.shortcode !== shortcode) throw new ReelSourceError("unsupported");
  if (!reelProviderConfigured()) throw new ReelSourceError("setup");
  const endpoint = new URL("https://" + REEL_HOST + "/api/v1/rapid/igdata/post");
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      body: JSON.stringify({ url: parsed.url }),
      headers: {
        "Content-Type": "application/json",
        "x-rapidapi-key": process.env.RAPIDAPI_KEY!.trim(),
        "x-rapidapi-host": REEL_HOST,
        Accept: "application/json",
      },
      // Cloudflare Workers supports manual redirects, not redirect: "error".
      // Reject the returned 3xx below without forwarding the provider key.
      redirect: "manual",
      signal: AbortSignal.timeout(22000),
    });
    if (!response.ok) {
      let reason: FailureReason = `provider_http_${response.status}`;
      if (response.status === 401 || response.status === 403) {
        const access = await accessFailure(response);
        if (access) reason = `provider_http_${response.status}_${access}`;
      } else {
        // A body cleanup failure must not hide the HTTP status already received.
        await response.body?.cancel().catch(() => undefined);
      }
      throw new ReelSourceError(
        response.status === 429 || response.status >= 500
          ? "interrupted"
          : response.status === 401 || response.status === 403
            ? "setup"
            : "unavailable",
        reason,
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ReelSourceError("unavailable");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new ReelSourceError("unavailable");
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ReelSourceError("unavailable");
    }
    return parseReelSource(payload, shortcode);
  } catch (error) {
    // Provider bodies, API keys and signed CDN links must never enter logs/errors.
    if (error instanceof ReelSourceError) throw error;
    const name = error instanceof Error ? error.name : "";
    const reason =
      name === "TimeoutError"
        ? "provider_timeout"
        : name === "AbortError"
          ? "provider_aborted"
          : name === "TypeError"
            ? "provider_type_error"
            : "provider_network";
    throw new ReelSourceError("interrupted", reason);
  }
}
