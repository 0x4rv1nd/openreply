import { z } from "zod";

const API = "https://generativelanguage.googleapis.com/v1beta";
// The fallback is an older light model that has stayed quick when the first
// one is slow or busy. It must be a model the API key can call.
export const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-2.5-flash-lite";
// The first model sometimes takes over 20 s; a slow reply beats none.
const TIMEOUT_MS = 40_000;

export class GeminiError extends Error {
  constructor(
    message: string,
    /** Worth trying again later: rate limit, outage or timeout. */
    public retryable: boolean
  ) {
    super(message);
    this.name = "GeminiError";
  }
}

async function request(path: string, apiKey: string, body?: unknown) {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        "x-goog-api-key": apiKey,
        ...(body
          ? { "Content-Type": "application/json", "Api-Revision": "2026-05-20" }
          : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GeminiError("Could not reach Gemini. Try again in a moment.", true);
  }
  if (response.ok) return response.json() as Promise<unknown>;

  // Never include Google's response body: it can echo the request.
  if (response.status === 429)
    throw new GeminiError("The Gemini usage limit is reached. Try again later.", true);
  if (response.status >= 500)
    throw new GeminiError("Gemini is temporarily unavailable. Try again later.", true);
  if (response.status === 404)
    throw new GeminiError("The Gemini model is not available for this key.", false);
  if ([400, 401, 403].includes(response.status) && !body)
    throw new GeminiError("Google rejected this Gemini API key.", false);
  if ([401, 403].includes(response.status))
    throw new GeminiError("Google rejected the saved Gemini API key.", false);
  throw new GeminiError(`Gemini refused the request (${response.status}).`, false);
}

/** Free check that the key is valid and can see the model. */
export async function verifyGeminiKey(apiKey: string): Promise<void> {
  await request(`/models/${encodeURIComponent(GEMINI_MODEL)}`, apiKey);
}

const interactionSchema = z.object({
  status: z.string().optional(),
  steps: z.array(
    z.looseObject({
      type: z.string().optional(),
      content: z
        .union([
          z.string(),
          z.array(z.looseObject({ type: z.string().optional(), text: z.string().optional() })),
        ])
        .optional(),
    })
  ),
});

export async function generateJson<T extends z.ZodType>({
  apiKey,
  system,
  input,
  schema,
}: {
  apiKey: string;
  system: string;
  input: string;
  schema: T;
}): Promise<z.output<T>> {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema);
  void _ignored;
  const body = {
    // Customer conversations are not kept in Google's interaction history.
    store: false,
    system_instruction: system,
    input,
    generation_config: { thinking_level: "low", max_output_tokens: 4000 },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: jsonSchema,
    },
  };
  let raw: unknown;
  try {
    raw = await request("/interactions", apiKey, { model: GEMINI_MODEL, ...body });
  } catch (error) {
    if (!(error instanceof GeminiError) || !error.retryable) throw error;
    // The older model rejects thinking_level "low" (its smallest thinking
    // budget is larger), so it keeps its own default.
    const { thinking_level: _level, ...fallbackConfig } = body.generation_config;
    void _level;
    raw = await request("/interactions", apiKey, {
      model: FALLBACK_MODEL,
      ...body,
      generation_config: fallbackConfig,
    });
  }

  const interaction = interactionSchema.safeParse(raw);
  const text = interaction.success
    ? interaction.data.steps
        .filter((step) => step.type === "model_output")
        .flatMap((step) =>
          typeof step.content === "string"
            ? [step.content]
            : (step.content ?? []).map((part) => part.text ?? "")
        )
        .join("")
    : "";
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GeminiError("Gemini did not return a usable reply.", false);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success)
    throw new GeminiError("Gemini did not return a usable reply.", false);
  return parsed.data;
}
