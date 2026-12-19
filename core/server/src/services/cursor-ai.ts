import { tmpdir } from "node:os";

import { Agent, Cursor } from "@cursor/sdk";

import type {
  CursorTestConnectionResult,
  ResearchResponse,
} from "@backsteros/contracts";

import {
  cursorModelOptionsFromCatalog,
  decodeModelSelection,
} from "../lib/cursor-model-options.js";
import {
  buildResearchPrompt,
  CursorAiError,
  extractTaskRewriteJson,
} from "../lib/cursor-ai-parse.js";
import * as cursorSettings from "./cursor-settings.js";

export { CursorAiError, extractTaskRewriteJson } from "../lib/cursor-ai-parse.js";

export async function listCursorModels(workspaceId: string): Promise<
  { id: string; displayName?: string }[]
> {
  const apiKey = await cursorSettings.getCursorApiKey(workspaceId);
  if (!apiKey) {
    throw new CursorAiError(
      "missing_key",
      "Cursor API key is not configured.",
    );
  }
  const models = await Cursor.models.list({ apiKey });
  return cursorModelOptionsFromCatalog(models);
}

export async function testCursorConnection(
  workspaceId: string,
): Promise<CursorTestConnectionResult> {
  try {
    const models = await listCursorModels(workspaceId);
    return { ok: true, error: null, modelCount: models.length };
  } catch (error) {
    if (error instanceof CursorAiError && error.code === "missing_key") {
      return {
        ok: false,
        error:
          "Cursor API key is not configured. Paste a key in Settings → Cursor.",
        modelCount: null,
      };
    }
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Cursor connection test failed.",
      modelCount: null,
    };
  }
}

async function runCursorTaskRewrite(input: {
  apiKey: string;
  model: string;
  prompt: string;
  emptyMessage: string;
  failMessage: string;
}): Promise<ResearchResponse> {
  let runResult: Awaited<ReturnType<typeof Agent.prompt>>;
  try {
    runResult = await Agent.prompt(input.prompt, {
      apiKey: input.apiKey,
      model: decodeModelSelection(input.model || "auto"),
      local: { cwd: tmpdir() },
    });
  } catch (error) {
    throw new CursorAiError(
      "upstream",
      error instanceof Error ? error.message : "Cursor SDK request failed.",
    );
  }

  if (runResult.status === "error") {
    throw new CursorAiError(
      "upstream",
      runResult.error?.message || input.failMessage,
    );
  }

  const text = runResult.result?.trim() ?? "";
  if (!text) {
    throw new CursorAiError("bad_response", input.emptyMessage);
  }
  return extractTaskRewriteJson(text);
}

export async function researchText(
  workspaceId: string,
  input: { title: string; description?: string | null },
): Promise<ResearchResponse> {
  const config = await cursorSettings.getCursorResearchConfig(workspaceId);
  if (!config.researchEnabled) {
    throw new CursorAiError(
      "disabled",
      "Research is disabled in Settings → Cursor.",
    );
  }
  if (!config.apiKey) {
    throw new CursorAiError(
      "missing_key",
      "Cursor API key is not configured.",
    );
  }

  const title = input.title ?? "";
  const description = input.description ?? "";
  const prompt = buildResearchPrompt(
    title,
    description,
    config.researchInstructions,
  );

  return runCursorTaskRewrite({
    apiKey: config.apiKey,
    model: config.researchModel,
    prompt,
    emptyMessage: "Research model returned empty output.",
    failMessage: "Cursor research run failed.",
  });
}
