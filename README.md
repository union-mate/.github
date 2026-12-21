# union-mate Organization Workflows

Shared, zero-hardcoding reusable GitHub Actions workflows for every product repository in the `union-mate` organization.

## 1. Reusable SDK Publisher (`.github/workflows/publish-sdk.yml`)

Publishes TypeScript/JS npm packages, embed npm packages, and verifies/builds Python wheels + sdists for PyPI Trusted Publishing. Package names and versions are read dynamically from `package.json` and `pyproject.toml`.

```yaml
name: Publish SDKs
on:
  push:
    tags: ["v*"]
  workflow_dispatch:
jobs:
  sdk:
    uses: union-mate/.github/.github/workflows/publish-sdk.yml@main
    with:
      npm_dir: ts
      embed_dir: embed
      python_dir: python
      provenance: true
    secrets: inherit

  # PyPI Trusted Publishing requires pypa/gh-action-pypi-publish in the caller repo workflow
  publish-pypi:
    needs: sdk
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: actions/download-artifact@v4
        with:
          name: python-dist
          path: dist
      - uses: pypa/gh-action-pypi-publish@release/v1
        with:
          packages-dir: dist/
```

## 2. Reusable Multi-Repo Daily Blog Publisher (`.github/workflows/publish-articles.yml`)

Any topic/product repository throws articles into the shared `union-mate/ains-blog-content` archive and posts to enabled channels under shared weekly rate caps.

Each caller repo only provides:
- `blog/product.json` (product id, name, tagline, languages, `forbidAIWord`, CTA query, channel tags)
- `blog/facts/` (`product.json`, `prices.json`, `limits.json`, `openapi*.json`)
- `blog/topics.json` (topic bank)
- A thin caller workflow:

```yaml
name: Daily Articles
on:
  schedule:
    - cron: "10 0 * * 1,4"   # pick non-overlapping UTC days per topic repo
  workflow_dispatch:
    inputs:
      dry_run: { type: boolean, default: true }
      day: { type: string, default: "" }
jobs:
  articles:
    uses: union-mate/.github/.github/workflows/publish-articles.yml@main
    with:
      config_path: blog/product.json
      dry_run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}
      day: ${{ github.event_name == 'workflow_dispatch' && inputs.day || '' }}
    secrets: inherit
```

## Organization Secrets Required

Configure once at **Organization → Settings → Secrets and variables → Actions** (scoped to participating repositories):

| Secret | Purpose |
|---|---|
| `NPM_TOKEN` | npm Granular Access Token with publish permission (PyPI uses OIDC Trusted Publishing — no token needed) |
| `CONTENT_PUSH_TOKEN` | Fine-grained PAT with `Contents: Read and write` scoped **only** to `union-mate/ains-blog-content` |
| `GEMINI_API_KEY` | Automated article writer & back-translation checker |
| `DEVTO_API_KEY`, `QIITA_TOKEN`, `BSKY_HANDLE`, `BSKY_APP_PASSWORD`, `BSKY_HANDLE_JA`, `BSKY_APP_PASSWORD_JA`, `MASTODON_URL`, `MASTODON_TOKEN` (plus optional `X_*`, `LINKEDIN_*`, `HATENA_*`, `HASHNODE_*`, `CNBLOGS_*`, `THREADS_TOKEN`) | Channel publishers (only channels with secrets present are active) |
