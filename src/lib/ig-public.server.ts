import { canonicalReel } from "./reel-inbox";
export const HOST = "ig-public-data-api-profile-posts-engagement.p.rapidapi.com";
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
type Row = Record<string, unknown>;
export function row(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Row) : {};
}
export function mediaUrl(v: unknown) {
  if (typeof v !== "string" || v.length > 16000) return null;
  try {
    const u = new URL(v);
    if (
      u.protocol === "https:" &&
      !u.port &&
      !u.username &&
      !u.password &&
      /(^|\.)(cdninstagram\.com|fbcdn\.net)$/.test(u.hostname)
    )
      return v;
  } catch {}
  return null;
}
export function codeOf(link: unknown) {
  try {
    return typeof link === "string" ? canonicalReel(link).shortcode : null;
  } catch {
    return null;
  }
}
async function request(
  path: "profile" | "post",
  body: { username: string } | { url: string },
  key = process.env.RAPIDAPI_KEY,
) {
  if (!key?.trim()) throw new ProviderError("RAPIDAPI_KEY is not configured");
  try {
    const res = await fetch("https://" + HOST + "/api/v1/rapid/igdata/" + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-rapidapi-key": key.trim(),
        "x-rapidapi-host": HOST,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderError(
        "IG Public Data HTTP " + res.status,
        res.status === 429 || res.status >= 500,
      );
    }
    const reader = res.body?.getReader();
    if (!reader) throw new ProviderError("Empty provider response");
    const decoder = new TextDecoder();
    let text = "",
      size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2097152) {
        await reader.cancel();
        throw new ProviderError("Provider response too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    const data = row(JSON.parse(text + decoder.decode()));
    if (data.success !== true || data.partial === true)
      throw new ProviderError("Incomplete IG Public Data response");
    return data;
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError("IG Public Data request failed", true);
  }
}
export async function profile(name: string, key?: string) {
  const username = name.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(username)) throw new ProviderError("Invalid Instagram username");
  const data = await request("profile", { username }, key);
  if (
    typeof data.username !== "string" ||
    data.username.toLowerCase() !== username ||
    typeof data.is_private !== "boolean"
  )
    throw new ProviderError("Profile identity or privacy status not confirmed");
  return { ...data, username, is_private: data.is_private } as Row & {
    username: string;
    is_private: boolean;
  };
}
export async function post(link: string) {
  const target = canonicalReel(link);
  const data = await request("post", { url: target.url });
  if (
    data.shortcode !== target.shortcode ||
    codeOf(data.url) !== target.shortcode ||
    data.is_private === true ||
    row(data.owner).is_private === true ||
    !Array.isArray(data.media) ||
    !data.media.length
  )
    throw new ProviderError("Invalid or unavailable Instagram post");
  const items = data.media.map((v) => {
    const item = row(v),
      url = mediaUrl(item.url);
    if (!url || (item.type !== "image" && item.type !== "video"))
      throw new ProviderError("Invalid Instagram media");
    return { url, type: item.type as "image" | "video", thumbnail: mediaUrl(item.thumbnail) };
  });
  return { data, items };
}
