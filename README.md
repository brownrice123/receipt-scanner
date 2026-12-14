# Receipt Scanner

Snap a photo of a receipt on your phone, check the line items, and append them to a Google Sheet.

A Cloudflare Worker serves a single-page app (installable to your home screen). The photo goes to Claude (`claude-sonnet-5-5`), which returns the merchant, date, total and line items as JSON. You edit them on a confirm screen, and Save writes one row per line item to a monthly tab in your sheet.

> [!WARNING]
> **This Worker has no authentication of its own.** Anyone who has the URL can spend your Anthropic credits and write to your sheet. **Put Cloudflare Access in front of it before you deploy it anywhere reachable** (step 7). The `/oauth/*` routes must be behind Access too. Protecting the whole hostname covers them.

## How it works

| Route | What it does |
|---|---|
| `GET /` | The app (`public/index.html`), served from Workers Assets |
| `POST /ingest` | Raw image body (`image/jpeg`, `png`, `gif` or `webp`, up to 5 MB) → receipt JSON |
| `POST /commit` | Confirmed receipt JSON → rows appended to the sheet |
| `GET /oauth/start` | Redirects to Google's consent screen (run once) |
| `GET /oauth/callback` | Stores the Google refresh token in KV |

**Extraction.** The app shrinks the photo to at most 2000 px on the long edge and converts it to JPEG before uploading. That keeps it under Claude's image size limit, converts formats Claude doesn't accept (such as HEIC), and keeps cost and latency down. The Worker calls Claude with a JSON schema (structured outputs) at `effort: "low"`. The response looks like this:

```json
{
  "merchant": "…", "date": "YYYY-MM-DD", "subtotal": 0, "tax": 0, "tip": 0, "total": 0,
  "line_items": [{ "name": "…", "qty": 1, "unit_price": 0, "line_total": 0, "category": "…" }]
}
```

`subtotal`, `tax` and `tip` appear only when they're printed on the receipt. Tax and tip also come back as their own line items (category `tax` / `tip`), and discounts as line items with a negative `line_total` (category `discount`), so the line items should add up to the total. The confirm screen shows whether they do.

If a photo isn't a receipt or can't be read, `/ingest` returns an error instead of a guess. Requests use server-side fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`): if a safety classifier declines a request, the API retries it on the recommended fallback model. For Sonnet 5.5 this covers only some decline categories. Any refusal that remains is shown as an error.

To change the model or effort, edit `MODEL` / `EFFORT` in `src/claude.ts`. If long or faded receipts miss items, try `"medium"`.

**Sheet layout.** Each receipt goes into a tab named for the **receipt's** month (`2026-12`). The tab is created with a frozen header row if it doesn't exist:

```
date | merchant | item | qty | unit_price | line_total | category | receipt_id | notes
```

`receipt_id` is a short ID shared by all rows from one receipt. `notes` is left empty for you to fill in the sheet. Values are written as RAW, so text from a receipt can never be run as a formula. Numbers stay numbers, and dates are stored as `YYYY-MM-DD` text, which sorts correctly.

## Setup

You need a Cloudflare account, a Google account, and an Anthropic API key from the [Claude Console](https://platform.claude.com/).

### 1. Create the Google Sheet

Create an empty Google Sheet. Its ID is the long string in the URL between `/d/` and `/edit`:

```
https://docs.google.com/spreadsheets/d/<SHEET_ID>/edit
```

### 2. Decide the Worker URL

The Worker will be at `https://receipt-scanner.<your-subdomain>.workers.dev`. Your workers.dev subdomain is shown in the Cloudflare dashboard under **Workers & Pages**. The OAuth redirect URI is that URL plus `/oauth/callback`. (If you'll use a custom domain instead, use it here and in step 3.)

### 3. Create the Google OAuth client

In the [Google Cloud console](https://console.cloud.google.com/):

1. Create a project (or pick one).
2. **APIs & Services → Library**: enable the **Google Sheets API**.
3. **OAuth consent screen**: choose **External**, fill in the required fields, and add yourself as a test user.
4. **Credentials → Create credentials → OAuth client ID**: type **Web application**. Under *Authorized redirect URIs*, add `https://receipt-scanner.<your-subdomain>.workers.dev/oauth/callback`.
5. Copy the **client ID** and **client secret**.

> [!IMPORTANT]
> **Set the consent screen's publishing status to "In production".** While it is in "Testing", Google expires refresh tokens after 7 days and saving starts failing ("Google access expired or was revoked"). The app doesn't need Google's verification for personal use. You'll click through an "unverified app" warning once when you connect.

### 4. Fill in `wrangler.toml`

| Key | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | from step 3 |
| `GOOGLE_REDIRECT_URI` | `https://receipt-scanner.<your-subdomain>.workers.dev/oauth/callback`, exactly as registered in step 3 |
| `SHEET_ID` | from step 1 |
| `[[kv_namespaces]] id` | from step 5 |

These are plain config values, not secrets. Commit them. (If the repo is public, keep in mind the client ID and sheet ID will be visible. Neither grants access by itself.)

### 5–6. Create the KV namespace, set secrets, deploy

Do either route A or route B.

#### Route A: command line

```sh
npm install
npx wrangler login

# KV namespace: copy the printed id into wrangler.toml
npx wrangler kv namespace create OAUTH

# Secrets (each command prompts for the value)
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put GOOGLE_CLIENT_SECRET

npx wrangler deploy
```

`npm run typecheck` runs the TypeScript checker. `npx wrangler dev` runs the Worker locally. For local dev, put the two secrets in a `.dev.vars` file (git-ignored):

```
ANTHROPIC_API_KEY=...
GOOGLE_CLIENT_SECRET=...
```

#### Route B: Cloudflare dashboard (Git-connected builds)

1. **Storage & Databases → KV → Create**: name it `OAUTH`, then copy its **ID** into `wrangler.toml` and commit.
2. **Workers & Pages → Create → Import a repository**: pick this repo. The build installs dependencies and runs `npx wrangler deploy`, which reads `wrangler.toml`. Keep the Worker name `receipt-scanner` so it matches `wrangler.toml` and your redirect URI.
3. After the first deploy, open the Worker's **Settings → Variables and Secrets** and add two **Secret**s: `ANTHROPIC_API_KEY` and `GOOGLE_CLIENT_SECRET`.
4. Change plain variables (`GOOGLE_CLIENT_ID`, `GOOGLE_REDIRECT_URI`, `SHEET_ID`) in `wrangler.toml`, not the dashboard. Each deploy from Git applies `wrangler.toml` and replaces dashboard edits to plain variables. Secrets are kept.

The first build may deploy before the secrets exist. That's fine, since nothing works until step 8 anyway.

### 7. Put Cloudflare Access in front (required)

In the Cloudflare dashboard, open **Zero Trust → Access → Applications → Add an application → Self-hosted**:

- **Domain**: `receipt-scanner.<your-subdomain>.workers.dev` (the whole hostname, no path), or your custom domain.
- **Policy**: Allow, with an *Include* rule for your own email address.

Alternatively, the Worker's **Settings → Domains & Routes** page has an option to enable Cloudflare Access on the workers.dev route, which creates an equivalent application.

`wrangler.toml` sets `preview_urls = false`, so there are no per-version preview hostnames that could bypass Access. If you add a custom domain, protect it too, or disable `workers_dev`.

Open the Worker URL in a private window and confirm you get the Access login page before anything else.

### 8. Connect Google (once)

Visit `https://receipt-scanner.<your-subdomain>.workers.dev/oauth/start`, sign in with the Google account that owns the sheet, and approve. You should see "Google Sheets connected." The refresh token is stored in KV under `refresh_token`. Re-run this any time saving reports that Google access expired.

### 9. Install on your phone

Open the Worker URL on your phone, sign in through Access, and use **Add to Home Screen** (iOS Safari: Share menu; Android Chrome: menu → *Add to Home screen* / *Install app*).

## Notes and known limitations

- **Signing in on iOS.** An app installed to the iOS home screen keeps its own cookies, so you'll sign in to Access once inside it. When the Access session expires, the app shows "Your sign-in may have expired" with a **Reload** button.
- **The manifest needs credentials.** `index.html` links the manifest with `crossorigin="use-credentials"`. Without it, Access blocks the manifest request and the home-screen install loses its name and icon.
- **Icon.** Only an SVG icon is included. Android/Chrome use it. iOS doesn't use SVG for home-screen icons and falls back to a page screenshot. Add a 180×180 PNG at `public/apple-touch-icon.png` and a `<link rel="apple-touch-icon" href="/apple-touch-icon.png">` line if you want a proper one.
- **Access tokens aren't cached.** Each save exchanges the refresh token for a new access token. That's one extra request per save, which is fine at personal volume.
- **Dates.** Claude is told today's date (UTC) so it can fill in a missing or two-digit year. Check the date on the confirm screen. It decides which monthly tab the rows go to.

### Deliberately left out of v1

Confidence flagging, storing images (R2), cookie-based login (use Cloudflare Access), an offline queue, and a fixed category list (categories are free-form, one lowercase word).
