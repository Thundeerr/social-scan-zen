import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
export const testProviderFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: { username: string }) =>
    z
      .object({
        username: z
          .string()
          .trim()
          .regex(/^@?[a-zA-Z0-9._]{1,30}$/),
      })
      .parse(data),
  )
  .handler(async ({ data, context }): Promise<string[]> => {
    const { supabase: db, userId } = context;
    const { data: allowed } = await db.rpc("is_operator", { _user_id: userId });
    if (!allowed) throw new Error("Operator access required");
    const { getBudgetStatus, meteredLookup } = await import("./scanner-service.server");
    const budget = await getBudgetStatus(db);
    if (budget.remaining < 7) throw new Error("Insufficient budget");
    const { getInstagramProviderFromEnv, expandNewPosts } =
      await import("./instagram-provider.server");
    const { summaryFromProfile } = await import("./discovery-service.server");
    const { fetchProfileStatus } = await import("./monitor/instagram.server");
    const provider = getInstagramProviderFromEnv();
    const meter = <T>(fn: () => Promise<T>) =>
      meteredLookup(db, "provider_test", fn, { created_by: userId });
    const status = await meter(async () => fetchProfileStatus(data.username));
    const report = [
      status.ok ? "Monitor · " + (status.isPrivate ? "private" : "public") : "Monitor · unknown",
    ];
    if (status.ok && status.isPrivate) return report;
    try {
      const p = await meter(() => provider.fetchAccount(data.username));
      const summary = summaryFromProfile(p);
      report.push(
        "Account · " + p.posts.length + " recent posts",
        "Discovery · " + summary.captions.length + " captions",
      );
      const samples = [
        ...new Set([
          p.posts.find((p) => p.media_type === "video"),
          p.posts.find((p) => p.carousel),
          p.posts.find((p) => p.media_type === "image" && !p.carousel),
        ]),
      ].filter((v): v is (typeof p.posts)[number] => !!v);
      await Promise.all(
        samples.map(async (sample) => {
          const label = sample.carousel ? "Carousel" : sample.media_type;
          try {
            const { result, items } = await meter(() => provider.fetchPost(sample.source_url!));
            const [entry] = await expandNewPosts([sample], [], async () => result);
            const [duplicate] = await expandNewPosts(
              [sample],
              [{ external_id: "archive_id", source_url: sample.source_url }],
              async () => {
                throw new Error();
              },
            );
            if (
              duplicate.external_id !== "archive_id" ||
              entry.external_id !== sample.external_id ||
              !entry.posted_at
            )
              throw new Error();
            const media = items[0];
            const response = await fetch(media.url, {
              headers: { Range: "bytes=0-1023" },
              redirect: "manual",
              signal: AbortSignal.timeout(10000),
            });
            const reader = response.body?.getReader();
            const chunk = await reader?.read();
            await reader?.cancel();
            if (
              !response.ok ||
              !chunk?.value?.length ||
              !response.headers.get("content-type")?.startsWith(media.type + "/")
            )
              throw new Error();
            report.push(
              label +
                " · " +
                items.length +
                " media · download OK · " +
                entry.likes +
                " likes · " +
                entry.comments +
                " comments · dedup OK",
            );
          } catch {
            report.push(label + " · failed");
          }
        }),
      );
    } catch {
      report.push("Account lookup failed");
    }
    return report;
  });
