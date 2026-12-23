# Security

## Reporting a vulnerability

Please report sensitive issues privately via the repository's **Security → Report a vulnerability** feature if enabled. If private reporting is unavailable, contact the repository owner privately through their GitHub profile. Do not open a public issue containing exploit details or secrets.

Include the affected version, a concise description, and safe reproduction steps using synthetic data. Redact API keys, account credentials, access-key URLs, and private subtitle/media identifiers. Do not test against deployments you do not own or have permission to assess.

## Safe deployment

- Keep `.env` and provider credentials outside version control.
- Use a unique, high-entropy addon access key and HTTPS; the manifest and subtitle URLs contain it.
- Set a canonical public base URL and securely configure the reverse proxy.
- Treat cached subtitles and diagnostic output as potentially sensitive.
- Use authorized source material and review external provider terms.
- Rotate exposed keys promptly and review existing deployment access.

Report findings without publishing real credentials or private media information.
