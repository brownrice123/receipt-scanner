const API = "https://sheets.googleapis.com/v4/spreadsheets";

export const HEADER = [
  "date",
  "merchant",
  "item",
  "qty",
  "unit_price",
  "line_total",
  "category",
  "receipt_id",
  "notes",
] as const;

export type Row = [string, string, string, number, number, number, string, string, string];

/** Monthly tab name for a YYYY-MM-DD date, e.g. "2026-12". */
export function tabNameFor(date: string): string {
  return date.slice(0, 7);
}

// Tab names like 2026-12 must be quoted in A1 notation.
function a1(tab: string, range: string): string {
  return `'${tab.replace(/'/g, "''")}'!${range}`;
}

async function sheetsFetch(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    return body.error?.message ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/**
 * Make sure the tab exists. If it doesn't, create it and write the header row
 * in one batchUpdate, so a concurrent save can never append rows to a tab
 * that has no header yet.
 */
export async function ensureTab(token: string, spreadsheetId: string, tab: string): Promise<void> {
  const metaRes = await sheetsFetch(
    token,
    `${API}/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties.title`,
  );
  if (!metaRes.ok) throw new Error(`Couldn't read spreadsheet: ${await errorText(metaRes)}`);
  const meta = (await metaRes.json()) as { sheets?: { properties: { title: string } }[] };
  if (meta.sheets?.some((s) => s.properties.title === tab)) return;

  // Choosing the sheetId ourselves lets updateCells target the new tab in the
  // same atomic request.
  const sheetId = 1 + Math.floor(Math.random() * 2_000_000_000);
  const res = await sheetsFetch(token, `${API}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({
      requests: [
        {
          addSheet: {
            properties: { sheetId, title: tab, gridProperties: { frozenRowCount: 1 } },
          },
        },
        {
          updateCells: {
            start: { sheetId, rowIndex: 0, columnIndex: 0 },
            rows: [{ values: HEADER.map((h) => ({ userEnteredValue: { stringValue: h } })) }],
            fields: "userEnteredValue",
          },
        },
      ],
    }),
  });
  if (res.ok) return;

  const message = await errorText(res);
  // Another save created the tab between our check and our create.
  if (res.status === 400 && /already exists/i.test(message)) return;
  throw new Error(`Couldn't create tab ${tab}: ${message}`);
}

/**
 * Append rows below the tab's existing data. RAW stops text from the receipt
 * being interpreted as formulas; numbers stay numbers, dates stay text.
 */
export async function appendRows(
  token: string,
  spreadsheetId: string,
  tab: string,
  rows: Row[],
): Promise<void> {
  const range = encodeURIComponent(a1(tab, "A:I"));
  const res = await sheetsFetch(
    token,
    `${API}/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    { method: "POST", body: JSON.stringify({ values: rows }) },
  );
  if (!res.ok) throw new Error(`Couldn't append rows: ${await errorText(res)}`);
}
