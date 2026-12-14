import {
  ExtractionError,
  SUPPORTED_MEDIA_TYPES,
  extractReceipt,
  type SupportedMediaType,
} from "./claude";
import { NotConnectedError, getAccessToken, oauthCallback, oauthStart } from "./oauth";
import { appendRows, ensureTab, tabNameFor, type Row } from "./sheets";

export interface Env {
  ASSETS: Fetcher;
  OAUTH: KVNamespace;
  ANTHROPIC_API_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REDIRECT_URI: string;
  SHEET_ID: string;
}

// The frontend downsizes photos to well under this before uploading.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/ingest") {
        if (request.method !== "POST") return methodNotAllowed();
        return await ingest(request, env);
      }
      if (pathname === "/commit") {
        if (request.method !== "POST") return methodNotAllowed();
        return await commit(request, env);
      }
      if (pathname === "/oauth/start") return await oauthStart(env);
      if (pathname === "/oauth/callback") return await oauthCallback(request, env);
      return env.ASSETS.fetch(request);
    } catch (err) {
      if (err instanceof ExtractionError) return json({ error: err.message }, err.status);
      if (err instanceof NotConnectedError) return json({ error: err.message, reconnect: true }, 401);
      console.error(err);
      return json({ error: err instanceof Error ? err.message : "Unexpected error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

// POST /ingest: raw image body -> extracted receipt JSON.
async function ingest(request: Request, env: Env): Promise<Response> {
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (!(SUPPORTED_MEDIA_TYPES as readonly string[]).includes(mediaType)) {
    return json({ error: `Unsupported image type "${mediaType}". Use JPEG, PNG, GIF or WebP.` }, 415);
  }

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0) return json({ error: "Empty image." }, 400);
  if (bytes.byteLength > MAX_IMAGE_BYTES) return json({ error: "Image is larger than 5 MB." }, 413);

  const receipt = await extractReceipt(
    env.ANTHROPIC_API_KEY,
    toBase64(bytes),
    mediaType as SupportedMediaType,
    todayUtc(),
  );
  return json(receipt);
}

interface CommitItem {
  name: string;
  qty: number;
  unit_price: number;
  line_total: number;
  category: string;
}

interface CommitBody {
  merchant: string;
  date: string;
  line_items: CommitItem[];
}

// POST /commit: confirmed receipt JSON -> one sheet row per line item.
async function commit(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON." }, 400);
  }
  const problem = validateCommit(body);
  if (problem) return json({ error: problem }, 400);
  const receipt = body as CommitBody;

  const receiptId = crypto.randomUUID().slice(0, 8);
  const tab = tabNameFor(receipt.date);
  const rows: Row[] = receipt.line_items.map((li) => [
    receipt.date,
    receipt.merchant.trim(),
    li.name.trim(),
    li.qty,
    li.unit_price,
    li.line_total,
    li.category.trim().toLowerCase(),
    receiptId,
    "",
  ]);

  const token = await getAccessToken(env);
  await ensureTab(token, env.SHEET_ID, tab);
  await appendRows(token, env.SHEET_ID, tab, rows);

  return json({ ok: true, receipt_id: receiptId, tab, rows: rows.length });
}

function validateCommit(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return "Body must be an object.";
  const b = body as Record<string, unknown>;
  if (typeof b.merchant !== "string" || !b.merchant.trim()) return "Merchant is required.";
  if (typeof b.date !== "string" || !isValidDate(b.date)) return "Date must be a real YYYY-MM-DD date.";
  if (!Array.isArray(b.line_items) || b.line_items.length === 0) return "At least one line item is required.";
  for (const [i, raw] of b.line_items.entries()) {
    const li = raw as Record<string, unknown>;
    const n = i + 1;
    if (typeof li?.name !== "string" || !li.name.trim()) return `Row ${n}: item name is required.`;
    for (const k of ["qty", "unit_price", "line_total"] as const) {
      if (typeof li[k] !== "number" || !Number.isFinite(li[k])) return `Row ${n}: ${k} must be a number.`;
    }
    if (typeof li.category !== "string") return `Row ${n}: category must be text.`;
  }
  return null;
}

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function methodNotAllowed(): Response {
  return json({ error: "Method not allowed." }, 405);
}
