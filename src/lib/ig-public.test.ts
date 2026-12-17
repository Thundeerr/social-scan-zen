import { it, expect, vi, afterEach } from "vitest";
import { fetchProfileStatus } from "./monitor/instagram.server";
import { getInstagramProviderFromEnv, expandNewPosts } from "./instagram-provider.server";
import { HOST } from "./ig-public.server";
const url = "https://www.instagram.com/reel/ABC123/",
  cdn = "https://s.cdninstagram.com/a.mp4";
const post = {
  success: true,
  shortcode: "ABC123",
  type: "video",
  url,
  media: [{ url: cdn, type: "video" }],
  like_count: 90,
  comment_count: 14,
  taken_at: "2026-01-01T00:00:00Z",
};
const profile = {
  success: true,
  username: "test",
  is_private: false,
  posts: 32,
  recent_posts: [post, post],
};
function mock(data: unknown) {
  vi.stubEnv("RAPIDAPI_KEY", "example");
  vi.stubEnv("RAPIDAPI_HOST", "old.example");
  const f = vi.fn(async (_target: string, _options: RequestInit) => Response.json(data));
  vi.stubGlobal("fetch", f);
  return f;
}
const provider = getInstagramProviderFromEnv();
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
it("uses the fixed profile host and deduplicates previews and archived URLs", async () => {
  const f = mock(profile);
  const p = await provider.fetchAccount("@TEST");
  expect(p.total).toBe(32);
  expect(p.posts).toHaveLength(1);
  expect(f.mock.calls[0][0]).toBe("https://" + HOST + "/api/v1/rapid/igdata/profile");
  expect(f.mock.calls[0][1]).toMatchObject({
    method: "POST",
    redirect: "manual",
    body: JSON.stringify({ username: "test" }),
  });
  const lookup = vi.fn();
  const result = await expandNewPosts(
    p.posts,
    [{ external_id: "old_id", source_url: "https://instagram.com/p/ABC123/?x=1" }],
    lookup,
  );
  expect(lookup).not.toHaveBeenCalled();
  expect(result[0].external_id).toBe("old_id");
});
it.each([true, false])("tracks only explicit privacy flags %s", async (priv) => {
  mock({ ...profile, is_private: priv });
  expect(await fetchProfileStatus("Test")).toMatchObject({ ok: true, isPrivate: priv });
  if (priv) await expect(provider.fetchAccount("test")).rejects.toThrow();
});
it.each([{ username: "other" }, { is_private: "false" }, { partial: true }, { success: false }])(
  "unknown status cannot trigger a change %#",
  async (patch) => {
    mock({ ...profile, ...patch });
    expect((await fetchProfileStatus("test")).ok).toBe(false);
  },
);
it("loads dates, counts and matching video rendition from carousels", async () => {
  mock({
    ...post,
    type: "carousel",
    media: [{ url: "https://s.fbcdn.net/img", type: "image" }, ...post.media],
  });
  const r = await provider.fetchPost(url, "video");
  expect(r.items).toHaveLength(2);
  expect(r.result).toMatchObject({
    media_url: cdn,
    likes: 90,
    comments: 14,
    posted_at: "2026-01-01T00:00:00.000Z",
  });
});
it.each([
  { shortcode: "other" },
  { media: [] },
  { media: [{ url: "https://cdninstagram.com.fake.test/", type: "image" }] },
  { owner: { is_private: true } },
])("rejects incorrect or unsafe media %#", async (patch) => {
  mock({ ...post, ...patch });
  await expect(provider.fetchPost(url)).rejects.toThrow();
});
