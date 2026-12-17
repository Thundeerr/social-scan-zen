export type ProviderPost = {
  external_id: string;
  carousel?: boolean;
  media_type: "image" | "video";
  caption: string;
  thumbnail_url: string | null;
  media_url: string | null;
  source_url: string | null;
  likes: number;
  comments: number;
  posted_at: string | null;
};

export type ProviderResponse = {
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  posts: ProviderPost[];
  total: number | null;
};

import { profile, post, mediaUrl, row, codeOf, ProviderError } from "./ig-public.server";
import { canonicalReel } from "./reel-inbox";
const text = (v: unknown) => (typeof v === "string" ? v : "");
const count = (v: unknown) => (Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : 0);
export function describeProviderRequest(username: string) {
  return "IG Public Data · @" + username + " · latest 12 posts";
}
export function getInstagramProviderFromEnv() {
  async function fetchAccount(username: string): Promise<ProviderResponse> {
    const p = await profile(username);
    if (p.is_private) throw new ProviderError("Private Instagram account");
    if (!Array.isArray(p.recent_posts)) throw new ProviderError("Missing recent posts");
    const seen = new Set<string>();
    const posts: ProviderPost[] = [];
    for (const raw of p.recent_posts.slice(0, 12)) {
      const r = row(raw),
        code = codeOf(r.url);
      if (!code || code !== r.shortcode || seen.has(code)) continue;
      seen.add(code);
      posts.push({
        external_id: code,
        carousel: r.type === "carousel",
        media_type: r.type === "video" ? "video" : "image",
        caption: text(r.caption),
        thumbnail_url: mediaUrl(r.thumbnail),
        media_url: null,
        source_url: canonicalReel(text(r.url)).url,
        likes: 0,
        comments: 0,
        posted_at: null,
      });
    }
    if (p.recent_posts.length && !posts.length)
      throw new ProviderError("Unrecognised Instagram posts");
    return {
      username: p.username,
      display_name: text(p.full_name) || null,
      avatar_url: mediaUrl(p.profile_pic_url),
      total: typeof p.posts === "number" ? count(p.posts) : null,
      posts,
    };
  }
  async function fetchPost(link: string, preferred?: string) {
    const { data, items } = await post(link);
    const target = canonicalReel(link);
    const media = items.find((i) => i.type === preferred) ?? items[0];
    const date = Date.parse(text(data.taken_at));
    const result: ProviderPost = {
      external_id: target.shortcode,
      source_url: target.url,
      media_type: media.type,
      media_url: media.url,
      thumbnail_url:
        media.thumbnail ?? mediaUrl(data.thumbnail) ?? (media.type === "image" ? media.url : null),
      caption: text(data.caption),
      posted_at: Number.isFinite(date) ? new Date(date).toISOString() : null,
      likes: count(data.like_count),
      comments: count(data.comment_count),
    };
    return { result, items };
  }
  return { fetchAccount, fetchPost };
}
export async function expandNewPosts(
  posts: ProviderPost[],
  existing: { external_id: string | null; source_url: string | null }[],
  resolve: (link: string) => Promise<ProviderPost>,
) {
  const byCode = new Map(
    existing.map((a) => [codeOf(a.source_url) ?? a.external_id, a.external_id]),
  );
  const output: ProviderPost[] = [];
  for (let i = 0; i < posts.length; i += 3) {
    const batch = await Promise.allSettled(
      posts.slice(i, i + 3).map(async (p) => {
        const id = byCode.get(p.external_id);
        if (id) return { ...p, external_id: id };
        const detail = await resolve(p.source_url!);
        return {
          ...detail,
          thumbnail_url: detail.thumbnail_url ?? p.thumbnail_url,
          caption: detail.caption || p.caption,
        };
      }),
    );
    for (const r of batch) {
      if (r.status === "rejected") throw r.reason;
      output.push(r.value);
    }
  }
  return output;
}
