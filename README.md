# Vietnamese AI Subtitles v2

[![CI](https://github.com/hoangtt20020/stremio-vietnamese-ai-subtitles/actions/workflows/ci.yml/badge.svg)](https://github.com/hoangtt20020/stremio-vietnamese-ai-subtitles/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A self-hosted Stremio subtitle addon for Vietnamese speakers. It translates English subtitle files into Vietnamese using Gemini and exposes two separate addon manifests that work with the Android TV subtitle picker.

**Tiếng Việt:** Tiện ích phụ đề AI cho Stremio, ưu tiên tiếng Việt tự nhiên, tối ưu tốc độ và có thể tự triển khai. Không lưu trữ hay cung cấp luồng phim. Xem hướng dẫn cài bên dưới.

## Why this project exists

Vietnamese subtitle availability varies by title. This addon aims to make authorized media more accessible without requiring users to leave Stremio to translate subtitle files manually. It is a software project, not a movie catalog or a subtitle redistribution service. Community usage metrics are not yet available.

## Translation profiles

Stremio subtitle addon translating English subtitles into contextual Vietnamese. Version 2.4.1 offers two profiles:

- **AI Cân bằng · Khuyến nghị** — Gemini Flash builds a compact, cached Dialogue Bible; Flash-Lite translates in parallel. If context analysis is unavailable or overloaded, the same request degrades safely to the Fast pipeline.
- **AI Nhanh** — Flash-Lite translation with neighbouring dialogue context and no global analysis, recovery or repair pass.

The addon preserves the existing addon ID and access-key manifest route. Listing Balanced subtitles schedules one deduplicated, queue-limited translation after a short delay. Selecting either track cancels that delay; an already-running translation is shared instead of starting a duplicate pipeline.

Each subtitle response keeps the valid Vietnamese language code `vie`. Android TV ignores per-track `label` and `name` fields and displays the addon manifest name instead, so each profile is exposed as a separate manifest while sharing the same backend and cache:

- `<ADDON_BASE>/<ACCESS_KEY>/manifest.json` — Vietnamese AI · Cân bằng
- `<ADDON_BASE>/<ACCESS_KEY>/fast/manifest.json` — Vietnamese AI · Nhanh

The original manifest URL remains the recommended Balanced profile. Install the Fast manifest as a second addon when both choices are wanted on Android TV.

## Quick start / Cài đặt

Requirements: Node.js 20 or later (a supported LTS release is recommended), pnpm, a Gemini API key, and an OpenSubtitles API key. A public HTTPS deployment is required for TV clients outside your local development environment.

```sh
git clone https://github.com/hoangtt20020/stremio-vietnamese-ai-subtitles.git
cd stremio-vietnamese-ai-subtitles
pnpm install --frozen-lockfile
cp .env.example .env
```

Edit `.env`: set `GEMINI_API_KEY`, `OPENSUBTITLES_API_KEY`, and `ADDON_ACCESS_KEY` (at least 16 random characters; generate one with `openssl rand -hex 24`). Set `PUBLIC_BASE_URL` to the HTTPS origin of your deployment. Do not commit this file or share your access-key URL.

```sh
pnpm build
node --env-file=.env dist/src/server.js
```

Check `http://localhost:7000/health` from the same machine: `configured: true` indicates that required settings are present; it does not confirm provider credentials or translation quality.

After deploying with HTTPS, open Stremio's Addons screen on the account used by your TV and install the Balanced manifest URL described above. Optionally install the separate Fast manifest. Select the Vietnamese AI subtitle track while playing a title for which you have lawful access. The first translation can take longer; cached results may return sooner. If neither profile works, confirm the manifest URL, provider quotas and the matching subtitle source.

## How it works

```text
Stremio  ->  addon manifest / subtitles endpoint
                      |
         English subtitle source (OpenSubtitles or explicit integration URL)
                      |
          SRT/VTT normalization -> cache lookup
                      |
          Balanced context + translation OR Fast translation
                      |
         Vietnamese SRT with original timing -> Stremio
```

Translation job deduplication, quota pacing, and bounded caching help limit repeated work. Translation accuracy depends on source timing and dialogue quality; machine-generated translations may contain mistakes.

## Railway defaults

The defaults target Railway Free (1 vCPU / 512 MB RAM / 0.5 GB volume): one active title, three model requests in flight inside that title, and a 350 MB LRU-style cache ceiling. Mount the Railway volume at the directory configured by `CACHE_DIR`.

Cold-cache subtitle requests keep the selected HTTP response open for up to `CLIENT_DEADLINE_MS` (180 seconds by default), allowing Stremio to receive the completed SRT without selecting the track a second time. Delayed Balanced prefetch reduces that wait. Transient Gemini timeouts and 5xx responses are retried once; individual failed chunks fall back to the original English lines so one provider failure cannot discard the whole subtitle. Successful chunks remain cached for the next request. If the client deadline is exceeded, the deduplicated translation job continues in the background and the response is marked as a non-cacheable timeout.

Set values from `.env.example` in Railway environment variables rather than committing actual secrets. Use `pnpm install --frozen-lockfile && pnpm build` as the build command if dependencies are not installed automatically. `GEMINI_MODEL` remains supported as a legacy alias for `GEMINI_TRANSLATION_MODEL`.

## OpenSubtitles authentication

`OPENSUBTITLES_API_KEY` and `OPENSUBTITLES_USER_AGENT` remain required. To use the authenticated account allowance, also set both optional variables:

```text
OPENSUBTITLES_USERNAME=your-opensubtitles.com-username
OPENSUBTITLES_PASSWORD=your-opensubtitles.com-password
```

The server signs in only when credentials are present, keeps the bearer token in memory, refreshes it before expiry, and retries once after an authentication rejection. If either credential is absent, it continues in API-key-only mode. The health payload is designed for diagnostics, not credential display. Treat logs and diagnostics as potentially sensitive and redact them before sharing.

## Direct English subtitle pass-through

An upstream integration may attach an English `.srt` or `.vtt` URL to the normal Stremio `extra` segment using `englishSubtitleUrl` (or `english_subtitle_url`). The generic `subtitleUrl` form is accepted only together with `subtitleLang=en`, `eng`, or `english`. The addon validates a public HTTPS destination, downloads and normalizes the subtitle, then uses OpenSubtitles only if that direct source fails.

This is an explicit integration hook, not automatic stream inspection. The standard Stremio subtitle request does not forward embedded tracks or Torrentio/Debrid stream subtitle URLs to a separate subtitle addon. Consequently, ordinary Stremio clients continue to use OpenSubtitles unless a compatible upstream caller supplies one of these parameters.

## Commands

```text
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm start
```

`pnpm start` expects compiled files. Railway should use `pnpm build` as the build command and `pnpm start` as the start command.

## Privacy

The Gemini API receives subtitle dialogue and limited media identity needed for context. The addon avoids logging subtitle contents and prompts; treat any provider error details and diagnostics as sensitive. Restrict access to your deployment and cache, and never publish your manifest access key. Free Tier Gemini usage may be used by Google to improve its products; consult Google's current Gemini API terms before use.


## Tests and contributing

`pnpm check` checks TypeScript types and `pnpm test` runs the local automated tests (parser, context and translation fallbacks, rate limits, cache, configuration, and HTTP protocol). Tests use local fixtures/stubs rather than live provider credentials. The CI workflow runs those checks on Node.js 22 and 24.

See [CONTRIBUTING.md](CONTRIBUTING.md) for reports, development and pull requests, and [SECURITY.md](SECURITY.md) for sensitive reports. See [CHANGELOG.md](CHANGELOG.md) for changes.

## License

Source code is licensed under the [MIT License](LICENSE). This license does not grant rights to third-party subtitles, films, trademarks, or provider services. Use authorized content and follow the terms of external services.
