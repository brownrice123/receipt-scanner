import type { Env } from "./index";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const REFRESH_TOKEN_KEY = "refresh_token";
const STATE_PREFIX = "oauth_state:";
const STATE_TTL_SECONDS = 600;

export class NotConnectedError extends Error {}

// GET /oauth/start: redirect to Google's consent screen.
export async function oauthStart(env: Env): Promise<Response> {
  const state = crypto.randomUUID();
  await env.OAUTH.put(STATE_PREFIX + state, "1", { expirationTtl: STATE_TTL_SECONDS });

  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
  }).toString();
  return Response.redirect(url.toString(), 302);
}

// GET /oauth/callback: exchange the code and store the refresh token in KV.
export async function oauthCallback(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;

  const error = params.get("error");
  if (error) return page(`Google returned an error: ${error}`, 400);

  const state = params.get("state");
  if (!state || !(await env.OAUTH.get(STATE_PREFIX + state))) {
    return page("Invalid or expired state. Start again at /oauth/start.", 400);
  }
  await env.OAUTH.delete(STATE_PREFIX + state);

  const code = params.get("code");
  if (!code) return page("Missing authorization code.", 400);

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: env.GOOGLE_REDIRECT_URI,
      grant_type: "authorization_code",
    }),
  });
  const body = (await res.json()) as { refresh_token?: string; error?: string; error_description?: string };
  if (!res.ok) {
    return page(`Token exchange failed: ${body.error_description ?? body.error ?? res.status}`, 502);
  }
  if (!body.refresh_token) {
    return page("Google did not return a refresh token. Start again at /oauth/start.", 502);
  }

  await env.OAUTH.put(REFRESH_TOKEN_KEY, body.refresh_token);
  return page("Google Sheets connected. You can close this tab.", 200);
}

// Exchange the stored refresh token for a fresh access token. Not cached:
// at personal volume one extra request per save is not worth the complexity.
export async function getAccessToken(env: Env): Promise<string> {
  const refreshToken = await env.OAUTH.get(REFRESH_TOKEN_KEY);
  if (!refreshToken) {
    throw new NotConnectedError("Google is not connected. Visit /oauth/start.");
  }

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      grant_type: "refresh_token",
    }),
  });
  const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };

  if (body.error === "invalid_grant") {
    // Revoked, or expired (Google expires refresh tokens after 7 days while
    // the OAuth consent screen is in "Testing" status).
    throw new NotConnectedError(
      "Google access expired or was revoked. Visit /oauth/start to reconnect.",
    );
  }
  if (!res.ok || !body.access_token) {
    throw new Error(`Google token refresh failed: ${body.error_description ?? body.error ?? res.status}`);
  }
  return body.access_token;
}

function page(message: string, status: number): Response {
  const escaped = message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt Scanner</title><p style="font-family:system-ui;padding:1rem">${escaped}</p><p style="font-family:system-ui;padding:0 1rem"><a href="/">Back to the app</a></p>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
