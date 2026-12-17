import { profile, ProviderError } from "../ig-public.server";
export class MissingApiKeyError extends Error {
  constructor() {
    super("RAPIDAPI_KEY is not configured");
    this.name = "MissingApiKeyError";
  }
}

export type ProfileStatusResult =
  | { ok: true; isPrivate: boolean; excerpt: string }
  | { ok: false; retryable: boolean; error: string; excerpt: string };

export async function fetchProfileStatus(
  username: string,
  apiKeyOverride?: string,
): Promise<ProfileStatusResult> {
  const key = apiKeyOverride ?? process.env.RAPIDAPI_KEY;
  if (!key?.trim()) throw new MissingApiKeyError();
  for (let n = 0; ; n++) {
    try {
      const p = await profile(username, key);
      return {
        ok: true,
        isPrivate: p.is_private,
        excerpt: JSON.stringify({ username: p.username, is_private: p.is_private }),
      };
    } catch (e) {
      const retryable = e instanceof ProviderError && e.retryable;
      if (retryable && n < 2) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** n));
        continue;
      }
      return {
        ok: false,
        retryable,
        error: e instanceof ProviderError ? e.message : "Unknown profile status",
        excerpt: "",
      };
    }
  }
}
