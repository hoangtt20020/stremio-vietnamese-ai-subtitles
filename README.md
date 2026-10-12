# Vietnamese AI Subtitles v2

Stremio subtitle addon translating English subtitles into contextual Vietnamese. Version 2.4.1 offers two profiles:

- **AI Cân bằng · Khuyến nghị** — Gemini Flash builds a compact, cached Dialogue Bible; Flash-Lite translates in parallel. If context analysis is unavailable or overloaded, the same request degrades safely to the Fast pipeline.
- **AI Nhanh** — Flash-Lite translation with neighbouring dialogue context and no global analysis, recovery or repair pass.

The addon preserves the existing addon ID and access-key manifest route. Listing Balanced subtitles schedules one deduplicated, queue-limited translation after a short delay. Selecting either track cancels that delay; an already-running translation is shared instead of starting a duplicate pipeline.

Each subtitle response keeps the valid Vietnamese language code `vie`. Android TV ignores per-track `label` and `name` fields and displays the addon manifest name instead, so each profile is exposed as a separate manifest while sharing the same backend and cache:

- `<ADDON_BASE>/<ACCESS_KEY>/manifest.json` — Vietnamese AI · Cân bằng
- `<ADDON_BASE>/<ACCESS_KEY>/fast/manifest.json` — Vietnamese AI · Nhanh

The original manifest URL remains the recommended Balanced profile. Install the Fast manifest as a second addon when both choices are wanted on Android TV.

## Railway defaults

The defaults target Railway Free (1 vCPU / 512 MB RAM / 0.5 GB volume): one active title, three model requests in flight inside that title, and a 350 MB LRU-style cache ceiling. Mount the Railway volume at the directory configured by `CACHE_DIR`.

Cold-cache subtitle requests keep the selected HTTP response open for up to `CLIENT_DEADLINE_MS` (180 seconds by default), allowing Stremio to receive the completed SRT without selecting the track a second time. Delayed Balanced prefetch reduces that wait. Transient Gemini timeouts and 5xx responses are retried once; individual failed chunks fall back to the original English lines so one provider failure cannot discard the whole subtitle. Successful chunks remain cached for the next request. If the client deadline is exceeded, the deduplicated translation job continues in the background and the response is marked as a non-cacheable timeout.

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
