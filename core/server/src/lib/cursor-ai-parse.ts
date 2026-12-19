import { z } from "zod";

import type { ResearchResponse } from "@backsteros/contracts";

const taskRewriteSchema = z.object({
  title: z.string(),
  description: z.string(),
});

export class CursorAiError extends Error {
  readonly code: "disabled" | "missing_key" | "bad_response" | "upstream";

  constructor(code: CursorAiError["code"], message: string) {
    super(message);
    this.name = "CursorAiError";
    this.code = code;
  }
}

/** Extract the `{ title, description }` object from model output (raw or fenced). */
export function extractTaskRewriteJson(text: string): ResearchResponse {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fence?.[1] ?? trimmed).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new CursorAiError(
      "bad_response",
      "Cursor model did not return JSON.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    throw new CursorAiError(
      "bad_response",
      "Cursor model returned invalid JSON.",
    );
  }
  const result = taskRewriteSchema.safeParse(parsed);
  if (!result.success) {
    throw new CursorAiError(
      "bad_response",
      "Cursor model returned unexpected JSON shape.",
    );
  }
  return {
    title: result.data.title.trim(),
    description: result.data.description,
  };
}

export const DEFAULT_RESEARCH_INSTRUCTIONS = [
  "You are a research assistant helping plan a task.",
  "Research the topic in the title and description.",
  "Enrich the description with clear findings, context, open questions, and suggested next steps.",
  "Keep useful existing content; improve structure with markdown.",
  "Keep the title concise; put research notes in the description.",
  "You may use tools when available to look things up.",
  'Respond with ONLY a JSON object: {"title":"...","description":"..."}.',
].join("\n");

export function normalizeResearchInstructions(
  value: string | null | undefined,
): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || DEFAULT_RESEARCH_INSTRUCTIONS;
}

/**
 * Build the research prompt. `instructions` is the editable preamble from
 * settings; title/description content is always appended afterward.
 */
export function buildResearchPrompt(
  title: string,
  description: string,
  instructions?: string | null,
): string {
  return [
    normalizeResearchInstructions(instructions),
    "",
    "Title:",
    title,
    "",
    "Description:",
    description,
  ].join("\n");
}

