# Vietnamese AI Subtitles v2

Stremio subtitle addon translating English subtitles into contextual Vietnamese. Version 2 offers three explicit profiles:

- **AI Cân bằng · Khuyến nghị** — Gemini Flash builds a cached Dialogue Bible; Flash-Lite translates in parallel; suspicious chunks receive selective repair. If context analysis is unavailable, it falls back to Fast.
- **AI Nhanh** — Flash-Lite translation with neighbouring dialogue context and no global analysis.
- **AI Tối đa** — Gemini Flash performs analysis, translation and review. It is never preloaded automatically.

The addon preserves the existing addon ID and access-key manifest route. Listing subtitles starts one deduplicated, queue-limited Balanced translation in the background. Fast and Maximum remain explicit choices and are never eagerly generated.

Each subtitle response keeps the valid Vietnamese language code `vie` and supplies an explicit `label` for Cân bằng, Nhanh and Tối đa. Current Stremio clients render that label so tracks remain distinguishable without breaking Android language handling; older clients that predate subtitle-label support may still show only the language and addon name.

## Railway defaults

The defaults target Railway Free (1 vCPU / 512 MB RAM / 0.5 GB volume): one active title, three model requests in flight inside that title, and a 350 MB LRU-style cache ceiling. Mount the Railway volume at the directory configured by `CACHE_DIR`.

Cold-cache subtitle requests wait up to `CLIENT_DEADLINE_MS` (750 ms by default). If translation is still running, the client receives a two-cue, non-cacheable processing subtitle while the deduplicated job continues in the background. Stremio cannot replace an SRT response that it has already loaded, so eager prefetch is what normally makes the first selection ready; when a cold job exceeds the available lead time, selecting the same profile again reuses the completed cache.

Copy `.env.example` into Railway variables and keep every secret server-side. `GEMINI_MODEL` remains supported as a legacy alias for `GEMINI_TRANSLATION_MODEL`.

## Commands

```text
pnpm install --frozen-lockfile
pnpm test
pnpm start
```

`pnpm start` expects compiled files. Railway should use `pnpm build` as the build command and `pnpm start` as the start command.

## Privacy

The Gemini API receives subtitle dialogue and limited media identity needed for context. The addon never logs prompts, subtitle bodies, credentials or provider URLs. Free Tier Gemini usage may be used by Google to improve its products; consult Google's current Gemini API terms before use.
