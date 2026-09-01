# Vietnamese AI Subtitles v2

Stremio subtitle addon translating English subtitles into contextual Vietnamese. Version 2 offers three explicit profiles:

- **AI Cân bằng · Khuyến nghị** — Gemini Flash builds a cached Dialogue Bible; Flash-Lite translates in parallel; suspicious chunks receive selective repair. If context analysis is unavailable, it falls back to Fast.
- **AI Nhanh** — Flash-Lite translation with neighbouring dialogue context and no global analysis.
- **AI Tối đa** — Gemini Flash performs analysis, translation and review. It is never preloaded automatically.

The addon preserves the existing addon ID and access-key manifest route. Listing subtitles starts one deduplicated, queue-limited Balanced translation in the background. Fast and Maximum remain explicit choices and are never eagerly generated.

Each subtitle response keeps the valid Vietnamese language code `vie`. Android TV ignores per-track `label` and `name` fields and displays the addon manifest name instead, so each profile is exposed as a separate manifest while sharing the same backend and cache:

- `<ADDON_BASE>/<ACCESS_KEY>/manifest.json` — Vietnamese AI · Cân bằng
- `<ADDON_BASE>/<ACCESS_KEY>/fast/manifest.json` — Vietnamese AI · Nhanh
- `<ADDON_BASE>/<ACCESS_KEY>/maximum/manifest.json` — Vietnamese AI · Tối đa

The original manifest URL remains the recommended Balanced profile. Install the Fast manifest as a second addon when both choices are wanted on Android TV.

## Railway defaults

The defaults target Railway Free (1 vCPU / 512 MB RAM / 0.5 GB volume): one active title, three model requests in flight inside that title, and a 350 MB LRU-style cache ceiling. Mount the Railway volume at the directory configured by `CACHE_DIR`.

Cold-cache subtitle requests keep the selected HTTP response open for up to `CLIENT_DEADLINE_MS` (180 seconds by default), allowing Stremio to receive the completed SRT without selecting the track a second time. Eager Balanced prefetch reduces that wait. If the safety timeout is exceeded, the deduplicated translation job continues in the background and the response is marked as a non-cacheable timeout.

Copy `.env.example` into Railway variables and keep every secret server-side. `GEMINI_MODEL` remains supported as a legacy alias for `GEMINI_TRANSLATION_MODEL`.

## OpenSubtitles authentication

`OPENSUBTITLES_API_KEY` and `OPENSUBTITLES_USER_AGENT` remain required. To use the authenticated account allowance, also set both optional variables:

```text
OPENSUBTITLES_USERNAME=your-opensubtitles.com-username
OPENSUBTITLES_PASSWORD=your-opensubtitles.com-password
```

The server signs in only when credentials are present, keeps the bearer token in memory, refreshes it before expiry, and retries once after an authentication rejection. If either credential is absent, it continues in API-key-only mode. Credentials and tokens are never returned by `/health` or written to logs.

## Direct English subtitle pass-through

An upstream integration may attach an English `.srt` or `.vtt` URL to the normal Stremio `extra` segment using `englishSubtitleUrl` (or `english_subtitle_url`). The generic `subtitleUrl` form is accepted only together with `subtitleLang=en`, `eng`, or `english`. The addon validates a public HTTPS destination, downloads and normalizes the subtitle, then uses OpenSubtitles only if that direct source fails.

This is an explicit integration hook, not automatic stream inspection. The standard Stremio subtitle request does not forward embedded tracks or Torrentio/Debrid stream subtitle URLs to a separate subtitle addon. Consequently, ordinary Stremio clients continue to use OpenSubtitles unless a compatible upstream caller supplies one of these parameters.

## Commands

```text
pnpm install --frozen-lockfile
pnpm test
pnpm start
```

`pnpm start` expects compiled files. Railway should use `pnpm build` as the build command and `pnpm start` as the start command.

## Privacy

The Gemini API receives subtitle dialogue and limited media identity needed for context. The addon never logs prompts, subtitle bodies, credentials or provider URLs. Free Tier Gemini usage may be used by Google to improve its products; consult Google's current Gemini API terms before use.
