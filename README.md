# Vietnamese AI Subtitles v2

Stremio subtitle addon translating English subtitles into contextual Vietnamese. Version 2.3 offers exactly two profiles:

- **AI Cân bằng · Khuyến nghị** — builds a compact Dialogue Bible within a 15-second budget, translates with Flash-Lite, aggregates missing lines into at most one recovery request and permits at most one whole-title repair request. If context analysis is rate-limited or too slow, it immediately falls back to the Fast pipeline.
- **AI Nhanh** — translates directly with Flash-Lite, without analysis, recovery or repair. Missing model output is safely reconciled with the original English line.

The addon preserves the existing addon ID and access-key manifest route. Listing subtitles schedules one queue-limited Balanced prefetch after 2.5 seconds. Selecting either track during that window cancels the prefetch. If a translation for the same source is already running, both requests share that singleton job instead of starting duplicate Gemini pipelines.

Each subtitle response keeps the valid Vietnamese language code `vie` and supplies an explicit `label` for Cân bằng and Nhanh. Current Stremio clients render that label so tracks remain distinguishable without breaking Android language handling; older clients that predate subtitle-label support may still show only the language and addon name.

## Railway defaults

The defaults target Railway Free (1 vCPU / 512 MB RAM / 0.5 GB volume): one active title, up to three model requests in flight inside that title, and a 350 MB LRU-style cache ceiling. A cold title is partitioned into at most five translation chunks, keeping Balanced within eight logical model calls and Fast within five. Adaptive rate limiting applies a shared cooldown after HTTP 429 and temporarily reduces concurrency from three to two, then one if throttling continues. Mount the Railway volume at the directory configured by `CACHE_DIR`.

Cold-cache subtitle requests keep the selected HTTP response open for up to `CLIENT_DEADLINE_MS` (180 seconds by default), allowing Stremio to receive the completed SRT without selecting the track a second time. Delayed Balanced prefetch can reduce that wait without competing with an immediate Fast selection. If the safety timeout is exceeded, the deduplicated translation job continues in the background and the response is marked as a non-cacheable timeout.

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

