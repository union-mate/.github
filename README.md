# union-mate Reusable Workflows

Shared, zero-hardcoding reusable GitHub Actions workflows for every product repository under `union-mate`.

## 1. Reusable SDK Publisher (`.github/workflows/publish-sdk.yml`)

Publishes TypeScript/JS npm packages, embed npm packages, and builds/tests/twine-checks Python wheels & sdists for caller-repo PyPI OIDC Trusted Publishing. Package names and versions are read dynamically from `package.json` and `pyproject.toml`.

```yaml
name: Publish SDKs
on:
  push:
    tags: ["v*"]
  workflow_dispatch:
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    uses: union-mate/.github/.github/workflows/publish-sdk.yml@main
    with:
      npm_dir: ts
      embed_dir: embed
      python_dir: python
      provenance: true
    secrets: inherit

  # PyPI Trusted Publishing requires pypa/gh-action-pypi-publish in the caller repo workflow
  publish-pypi:
    needs: publish
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      id-token: write
      contents: read
    steps:
      - uses: actions/download-artifact@v8
        with:
          name: python-dist
          path: dist/
      - uses: pypa/gh-action-pypi-publish@release/v1
        with:
          packages-dir: dist/
          skip-existing: true
```

## 2. Reusable Multi-Repo Daily Blog Publisher (`.github/workflows/publish-articles.yml`)

Any service/product repository publishes verified developer tutorials into the shared [`union-mate/ains-blog-content`](https://github.com/union-mate/ains-blog-content) archive and posts to enabled external channels under shared weekly rate caps.

### How to add a brand-new service repo to the blog pipeline

1. **Create `blog/` inside the new service repo:**
   - `blog/product.json` — product metadata:
     ```json
     {
       "id": "my-service",
       "name": "My Service",
       "tagline": "one-line description of what the API does",
       "langs": ["en", "ja"],
       "codeMode": "rest-http",
       "apiBase": "https://api.my-service.ai-no-te.io",
       "apiKeyEnv": "MY_SERVICE_API_KEY",
       "site": "https://dev-brain.ai-no-te.io",
       "ctaPath": "/",
       "ctaQuery": "?product=my-service",
       "requireLanguageGate": false,
       "forbidAIWord": true,
       "allowEnglishInvite": true,
       "factsDir": "facts",
       "topicsFile": "topics.json",
       "tags": {
         "devto": ["api", "developers"],
         "qiita": ["API", "開発効率化"],
         "hatena": ["API"]
       }
     }
     ```
   - `blog/facts/` — 4 verified JSON files: `product.json`, `prices.json`, `limits.json`, and `openapi.<name>.json` (any `openapi*.json` filename is auto-discovered).
   - `blog/topics.json` — `{ "topics": [...] }` referencing verified endpoints and fact keys.
2. **Add `.github/workflows/articles.yml`** in the new repo with a **non-overlapping UTC day-of-week schedule** (current layout: `ains-project-mate-sdk` runs Mon/Thu `10 0 * * 1,4`; pick unused days such as Wed/Sat `10 0 * * 3,6`):
   ```yaml
   name: My Service Articles
   on:
     schedule:
       - cron: "10 0 * * 3,6"
     workflow_dispatch:
       inputs:
         task: { type: choice, default: daily, options: [daily, check-keys] }
         dry_run: { type: boolean, default: true }
         day: { type: string, default: "" }
   permissions:
     contents: read
   jobs:
     articles:
       uses: union-mate/.github/.github/workflows/publish-articles.yml@main
       with:
         config_path: blog/product.json
         content_repo: union-mate/ains-blog-content
         content_branch: main
         task: ${{ inputs.task || 'daily' }}
         dry_run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run || false }}
         day: ${{ github.event_name == 'workflow_dispatch' && inputs.day || '' }}
       secrets: inherit
   ```
3. **Grant secrets to the new repo** (per-repo under a User account, or org-wide if under a GitHub Organization):
   - `GEMINI_API_KEY` (article writer), or no key at all: see "Writer without a key" in step 5
   - `CONTENT_DEPLOY_KEY` (write-enabled SSH deploy key registered on `union-mate/ains-blog-content`) **or** `CONTENT_PUSH_TOKEN` (fine-grained PAT scoped only to `union-mate/ains-blog-content`)
   - Any external channel secrets you want enabled (`DEVTO_API_KEY`, `QIITA_TOKEN`, `BSKY_*`, `MASTODON_*`, etc.)
4. **Register the product ID in `ains-brain-console` (`shared/products.json`):**
   - `site/plugins/blog/posts.mjs` validates `product` front matter against `shared/products.json` (`console.param`) so every blog article's `Start free` CTA links to `?product=<id>`. Add your new service entry to `shared/products.json` before `ops/daily-site.sh` syncs its articles to `dev-brain.ai-no-te.io/blog/`.
5. **Optional settings in `blog/product.json`** (each off when absent, so other products are unchanged):
   - `"claimCheck": true`: every sentence and sample must be proven. A second reader quotes the product's facts for each statement; `scripts/daily/claims.mjs` checks that each quote stands in the facts and has the sentence's numbers. Samples must also have the shape the API description gives. Unproven sentences go back to the writer twice; what still stands holds the article. A post must be proven by its article. Adds about three writer calls.
   - `"review": "held"`: an article its checks hold back is offered as a pull request in the content repository; merging publishes it. `"all"`: every article waits for that. Default `"none"`.
   - `"postWhenLive": true`: channels link to an article only once its page answers. Schedule a daily run with `task: post` after the site's deploy.
   - **Writer without a key** (inputs of the reusable workflow, off when empty): `google_provider` and `google_service_account` sign the writer in to Google Cloud for one run through Workload Identity Federation. The calling job then needs `permissions: { contents: read, id-token: write }`, and the account needs only `aiplatform.endpoints.predict`. The key is not read in this case, so a failed sign-in writes nothing. `google_model` names the model (default `gemini-3.8-flash`).
   - A topic's `search`: the phrase readers look for, used once in the title and first paragraph.
6. **Test safely before waiting for cron:**
   - Run **Actions → My Service Articles → Run workflow** with `dry_run: true` first to verify facts, topic selection, and SSH checkout cleanly.
   - `task: preview` with `dry_run: false` writes and checks the next article and shows it in the log. Nothing is committed or posted; it costs one article's writer calls.

## 3. Reusable Weekly Dependency & Security Upgrader for SDKs (`.github/workflows/weekly-deps.yml`)

Automated weekly dependency & security upgrade engine for published SDK repositories:
- **5-day cooldown** (`cooldown_days: 5`) on normal updates so brand-new compromised releases are never auto-ingested.
- **Immediate security bypass:** active advisories detected by `npm audit` / `pip-audit` bypass the cooldown immediately.
- **Dev vs. Runtime split:** devDependency-only updates open/update a PR on `chore/weekly-deps` (never spamming empty releases); runtime/security updates run full typecheck + unit tests + build + `npm audit --omit=dev` / `pip-audit`, bump the patch version (`version_bump: patch`), commit to `main`, publish updated npm packages with `--provenance`, and emit `outputs.publish_python == 'true'` + `python-dist-deps` for caller PyPI Trusted Publishing inside `publish.yml`.

## 4. Reusable Weekly Dependency & Security Upgrader for Production Services (`.github/workflows/weekly-service-deps.yml`)

Org-wide weekly dependency & security upgrade workflow for Go and Node/TS production service repositories (`ains-tracker-svc`, `ains-brain-gateway`, `ains-brain-billing`, `ains-brain-console`, and any future service repo):
- **5-day supply-chain cooldown** (`cooldown_days: 5`) on routine updates (`go list -m -u -json all` + Go module proxy timestamps / npm registry publish timestamps).
- **Immediate 0-day security bypass:** reachable advisories detected by `govulncheck` or `npm audit` bypass the cooldown immediately (including indirect Go modules and exact-pinned npm packages).
- **Full verification gates:** runs `go vet ./...` + `go test -race ./...` + post-upgrade `govulncheck ./...` for Go services, and configured `typecheck` / `build` / `test` scripts + `npm audit --omit=dev` for Node/TS services. `dir:none` skips a dir's scripts where GitHub's machines can't run them; the pull request then lists it as not tested.
- **PR-only production safety:** **NEVER** pushes directly to the default branch and **NEVER** auto-deploys production. Opens or updates a single PR on `chore/weekly-deps` with a staging-first deployment checklist.
- **Families move together:** packages that ask for exactly each other's version (such as `@tiptap`) are unlocked and upgraded in one step. A real conflict still fails the run; nothing is forced.
- **Live branch other than the default one:** put the workflow on the default branch (GitHub starts schedules only from there) and name the live one in `branch`. `pr_note` puts a line on top of the PR, for instance that merging it releases.

```yaml
name: Weekly Dependency & Security Upgrades
on:
  schedule:
    - cron: "30 2 * * 0"
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: true
permissions:
  contents: write
  pull-requests: write
jobs:
  weekly-deps:
    uses: union-mate/.github/.github/workflows/weekly-service-deps.yml@main
    with:
      go_dirs: "." # or node_dirs: "portal:typecheck+test+build\nportal/functions:build+test:unit\nsite:build+test"
      dry_run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run || false }}
```
