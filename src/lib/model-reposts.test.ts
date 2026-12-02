import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
const mock = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: mock.rpc, storage: { from: mock.from } },
}));
import { authorizedModelRepost } from "./model-reposts.server";

const owner = "e4ee414f-fbb6-4f82-b5fc-22d74ed6b3cc",
  review = "3a941d18-1845-4495-bec8-d12b70427019",
  sourceReview = "7ab005de-115a-4c98-aa4f-a40bdc9ed0e5",
  post = "8ce55c36-cfdc-4c63-9c4a-0ce009cb5a04";
const bytes = Buffer.from("verified video fixture bytes");
const sha = createHash("sha256").update(bytes).digest("hex");
const prepare = {
  action: "prepare" as const,
  id: review,
  revision: 1,
  publish_mode: "normal" as const,
};
let a: any, current: any, files: Map<string, Buffer>, uploads: any[], failUploads: boolean;
beforeEach(() => {
  vi.resetAllMocks();
  failUploads = false;
  uploads = [];
  a = {
    id: "3d7cec05-139a-45cd-8b94-c15a8efa4fe8",
    owner,
    review_id: review,
    source_review_id: sourceReview,
    post_id: post,
    output_sha256: sha,
    bytes: bytes.length,
    source_media_path: `${owner}/${sourceReview}/video.mp4`,
    review_media_path: `${owner}/${review}/video.mp4`,
    scheduled_for: new Date(Date.now() + 86400000).toISOString(),
    expires_at: new Date(Date.now() + 100800000).toISOString(),
    target_ig_user_id: "17841416918437774",
    state: "authorized",
  };
  current = { post_id: null, status: null };
  files = new Map([[`content-review/${a.source_media_path}`, bytes]]);
  mock.rpc.mockImplementation(async (name: string, args: any) => {
    if (name === "model_publish_command") return { data: current, error: null };
    if (args.p_action === "lookup") return { data: a, error: null };
    if (args.p_action === "prepare") current = { post_id: post, status: "approved" };
    if (args.p_action === "schedule") current = { post_id: post, status: "scheduled" };
    return { data: { post_id: post }, error: null };
  });
  mock.from.mockImplementation((bucket: string) => ({
    download: vi.fn(async (path: string) => ({
      data: files.has(`${bucket}/${path}`)
        ? new Blob([Uint8Array.from(files.get(`${bucket}/${path}`)!)])
        : null,
      error: null,
    })),
    upload: vi.fn(async (path: string, data: Buffer, options: any) => {
      uploads.push({ bucket, path, data, options });
      if (failUploads) return { error: { message: "ambiguous upload" } };
      files.set(`${bucket}/${path}`, data);
      return { error: null };
    }),
  }));
});
describe("authorized repost storage preparation", () => {
  it("leaves normal reviews on the unchanged publishing path", async () => {
    a = null;
    expect(await authorizedModelRepost(owner, prepare)).toBeNull();
    expect(uploads).toHaveLength(0);
  });
  it("copies only exact approved bytes to new review and post-owned paths before preparing", async () => {
    expect((await authorizedModelRepost(owner, prepare))?.status).toBe("approved");
    expect(uploads.map((x) => [x.bucket, x.path])).toEqual([
      ["content-review", `${owner}/${review}/video.mp4`],
      ["ig-publish", `${owner}/model-review/${review}/${sha}.mp4`],
    ]);
    expect(uploads.every((x) => x.options.upsert === false && x.data.equals(bytes))).toBe(true);
    expect(mock.rpc).toHaveBeenCalledWith(
      "model_repost_command",
      expect.objectContaining({
        p_action: "prepare",
        p_data: {
          id: review,
          sha256: sha,
          storage_path: `${owner}/model-review/${review}/${sha}.mp4`,
        },
      }),
    );
    expect(mock.rpc.mock.calls.some(([, args]) => args.p_action === "schedule")).toBe(false);
  });
  it("does not repeat storage work for an already prepared post", async () => {
    current = { post_id: post, status: "approved" };
    await authorizedModelRepost(owner, prepare);
    expect(uploads).toHaveLength(0);
  });
  it("rejects changed source bytes before uploading or preparing", async () => {
    files.set(`content-review/${a.source_media_path}`, Buffer.from("x".repeat(bytes.length)));
    await expect(authorizedModelRepost(owner, prepare)).rejects.toThrow();
    expect(uploads).toHaveLength(0);
  });
  it("rejects a missing source copy", async () => {
    files.clear();
    await expect(authorizedModelRepost(owner, prepare)).rejects.toThrow();
    expect(uploads).toHaveLength(0);
  });
  it("accepts lost upload responses only after hashing both existing new copies", async () => {
    failUploads = true;
    files.set(`content-review/${a.review_media_path}`, bytes);
    files.set(`ig-publish/${owner}/model-review/${review}/${sha}.mp4`, bytes);
    expect((await authorizedModelRepost(owner, prepare))?.status).toBe("approved");
  });
  it("never overwrites a conflicting destination", async () => {
    failUploads = true;
    files.set(`content-review/${a.review_media_path}`, Buffer.from("x".repeat(bytes.length)));
    await expect(authorizedModelRepost(owner, prepare)).rejects.toThrow();
    expect(mock.rpc.mock.calls.some(([, args]) => args.p_action === "prepare")).toBe(false);
  });
  it.each([
    { owner: "00000000-0000-4000-8000-000000000001" },
    { review_id: sourceReview },
    { state: "revoked" },
    { source_media_path: "another-owner/video.mp4" },
    { expires_at: "2000-01-01T00:00:00Z" },
  ])("rejects authorization scope changes %j", async (patch) => {
    Object.assign(a, patch);
    await expect(authorizedModelRepost(owner, prepare)).rejects.toThrow();
    expect(uploads).toHaveLength(0);
  });
  it("previews the approved slot rather than choosing an unapproved slot", async () => {
    const result = await authorizedModelRepost(owner, {
      action: "schedule_preview",
      id: review,
      revision: 1,
      local_time: "2030-01-01T03:00",
    });
    expect(result?.scheduled_for).toBe(a.scheduled_for);
    expect(uploads).toHaveLength(0);
  });
  it("schedules only the confirmed account and exact approved instant", async () => {
    const result = await authorizedModelRepost(owner, {
      action: "schedule",
      id: review,
      revision: 1,
      confirmation: "SCHEDULE",
      publish_mode: "normal",
      ig_user_id: a.target_ig_user_id,
      scheduled_for: a.scheduled_for,
    });
    expect(result?.status).toBe("scheduled");
    expect(uploads).toHaveLength(0);
  });
  it("rejects a mismatched account before schedule RPC", async () => {
    await expect(
      authorizedModelRepost(owner, {
        action: "schedule",
        id: review,
        revision: 1,
        confirmation: "SCHEDULE",
        publish_mode: "normal",
        ig_user_id: "123456",
        scheduled_for: a.scheduled_for,
      }),
    ).rejects.toThrow();
    expect(mock.rpc.mock.calls.some(([, args]) => args.p_action === "schedule")).toBe(false);
  });
});
