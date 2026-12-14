import Anthropic from "@anthropic-ai/sdk";

export const MODEL = "claude-sonnet-5-5";
// Low effort is enough for most receipts. Raise to "medium" if long or faded
// receipts come back with missed items.
export const EFFORT = "low" as const;

// Claude accepts these image types. Anything else (e.g. HEIC) is rejected
// before calling the API; the frontend converts photos to JPEG anyway.
export const SUPPORTED_MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;
export type SupportedMediaType = (typeof SUPPORTED_MEDIA_TYPES)[number];

export interface LineItem {
  name: string;
  qty: number;
  unit_price: number;
  line_total: number;
  category: string;
}

export interface Receipt {
  merchant: string;
  date: string; // YYYY-MM-DD
  subtotal?: number;
  tax?: number;
  tip?: number;
  total: number;
  line_items: LineItem[];
}

export class ExtractionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const nullableNumber = { anyOf: [{ type: "number" }, { type: "null" }] };

// Structured-output schema. `readable` and `problem` exist so the model has a
// way to say "this is not a receipt" instead of being forced to invent one;
// they are stripped before the result is returned to the client.
const RECEIPT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "readable",
    "problem",
    "merchant",
    "date",
    "subtotal",
    "tax",
    "tip",
    "total",
    "line_items",
  ],
  properties: {
    readable: {
      type: "boolean",
      description:
        "false if the image is not a receipt or is too unclear to read the items and total.",
    },
    problem: {
      anyOf: [{ type: "string" }, { type: "null" }],
      description: "Short reason when readable is false, otherwise null.",
    },
    merchant: { type: "string" },
    date: { type: "string", format: "date", description: "YYYY-MM-DD" },
    subtotal: nullableNumber,
    tax: nullableNumber,
    tip: nullableNumber,
    total: { type: "number" },
    line_items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "qty", "unit_price", "line_total", "category"],
        properties: {
          name: { type: "string" },
          qty: { type: "number" },
          unit_price: { type: "number" },
          line_total: { type: "number" },
          category: {
            type: "string",
            description: "One short lowercase word.",
          },
        },
      },
    },
  },
};

function buildPrompt(today: string): string {
  return [
    "Extract the data from this receipt photo.",
    "",
    `Today's date is ${today}. Return the purchase date as YYYY-MM-DD. If the receipt shows no year or a two-digit year, use the most recent matching date that is not after today.`,
    "",
    "Line items:",
    "- Include every purchased item, fee and deposit as its own line item, using the item text as printed (expand obvious abbreviations only if you are confident).",
    "- qty is the quantity or weight purchased (1 if not shown). unit_price is the price per unit; if not printed, use line_total divided by qty.",
    "- Discounts, coupons and markdowns are their own line items with a negative line_total and category \"discount\".",
    "- If tax is shown, add it as a line item named \"Tax\" with qty 1 and category \"tax\", and also put the amount in the tax field. Do the same for a tip, with category \"tip\". Use null for subtotal, tax or tip when not shown.",
    "- category is one short lowercase word describing the item.",
    "",
    "Amounts are plain numbers in the receipt's currency, without symbols. total is the final amount charged as printed on the receipt.",
    "",
    "If the image is not a receipt, or you cannot read the items and total, set readable to false, explain briefly in problem, and leave the other fields empty or zero.",
  ].join("\n");
}

export async function extractReceipt(
  apiKey: string,
  imageBase64: string,
  mediaType: SupportedMediaType,
  today: string,
): Promise<Receipt> {
  if (!apiKey) {
    throw new ExtractionError(
      "The server has no ANTHROPIC_API_KEY. Add it as a secret in the Worker's Cloudflare settings.",
      500,
    );
  }
  const client = new Anthropic({ apiKey });

  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    // Server-side fallback: if a safety classifier declines the request, the
    // API retries it on the recommended fallback model within the same call.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: {
      effort: EFFORT,
      format: { type: "json_schema", schema: RECEIPT_SCHEMA },
    },
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: mediaType, data: imageBase64 },
          },
          { type: "text", text: buildPrompt(today) },
        ],
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    throw new ExtractionError("The model declined to read this image.", 422);
  }
  if (response.stop_reason === "max_tokens") {
    throw new ExtractionError("The receipt was too long to read in one pass.", 422);
  }

  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new ExtractionError("The model returned no data.", 502);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(textBlock.text);
  } catch {
    throw new ExtractionError("The model returned malformed JSON.", 502);
  }

  return toReceipt(raw);
}

function toReceipt(raw: unknown): Receipt {
  const r = raw as Record<string, unknown>;
  if (r.readable === false) {
    const reason = typeof r.problem === "string" && r.problem ? r.problem : "unreadable image";
    throw new ExtractionError(`Couldn't read a receipt: ${reason}`, 422);
  }

  const receipt: Receipt = {
    merchant: String(r.merchant ?? ""),
    date: String(r.date ?? ""),
    total: Number(r.total),
    line_items: Array.isArray(r.line_items)
      ? r.line_items.map((li: Record<string, unknown>) => ({
          name: String(li.name ?? ""),
          qty: Number(li.qty),
          unit_price: Number(li.unit_price),
          line_total: Number(li.line_total),
          category: String(li.category ?? "").trim().toLowerCase(),
        }))
      : [],
  };
  for (const key of ["subtotal", "tax", "tip"] as const) {
    if (typeof r[key] === "number") receipt[key] = r[key] as number;
  }
  return receipt;
}
