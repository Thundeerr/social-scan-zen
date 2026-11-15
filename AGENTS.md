<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.
<!-- LOVABLE:END -->

## Architecture rules

- The Kiikii Converted-DM inbox is a design-independent backend: keep `docs/kiikii-converted-backend-contract.md` (signed-webhook ingestion, service_role-only tables/RPCs, `off`/`shadow` modes only, no sending) intact across UI work, because stored conversations and dedupe/opt-out state must survive redesigns.
