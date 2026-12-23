# Contributing

Thank you for helping improve Vietnamese AI Subtitles. Contributions are welcome, including reproducible bug reports, Vietnamese translation examples, accessibility feedback, documentation and tests.

## Bug reports

Use GitHub Issues. Include:

- Addon version, Stremio client/device (especially Android TV), and Node.js version if self-hosted.
- Balanced or Fast profile, expected behavior, actual behavior, and steps to reproduce.
- Relevant redacted diagnostics. Use a short original or openly licensed subtitle sample rather than sharing a full copyrighted subtitle or personal media.
- Never include API keys, credentials, access-key manifest URLs, or private source URLs.

For sensitive vulnerabilities, follow [SECURITY.md](SECURITY.md) instead of filing a public issue.

## Development

Use a supported Node.js LTS release, pnpm, and the checked-in lockfile.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
```

Tests use local fixtures and mocked providers. They should not need live keys. Keep provider requests out of tests and never commit the real `.env`.

Changes that affect subtitle delivery should have regression tests for cue order and timing, language code (`vie`), profile names and manifest paths, or provider failure handling as applicable. Maintain compatibility with existing installation URLs.

## Pull requests

Fork the repository, create a focused branch and explain the user-facing problem and how you tested the fix. Keep unrelated refactors separate. If a change affects data handling or external provider usage, describe the privacy and cost implications. Contributions are made under the project's MIT license; submit only material you have the right to contribute.
