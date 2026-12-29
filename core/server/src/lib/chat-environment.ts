/** Firm chat environments (FIR-6). Anything unset is production. */
import type { Context } from "hono";

import type { ChatEnvironment } from "@backsteros/contracts";

export const CHAT_ENVIRONMENT_HEADER = "x-chat-environment";

export const DEV_CHAT_INSTRUCTIONS =
  "DEV TEST CHAT: this message comes from the Firm development environment. " +
  "Treat it as a test. Do not change real data, do not send emails or messages, " +
  "do not make payments, and do not contact anyone. Only reply in this chat.";

export function toChatEnvironment(value: unknown): ChatEnvironment {
  return value === "dev" ? "dev" : "production";
}

/**
 * Environment named by the request header or `environment` query.
 * Returns null when unset and "invalid" for an unknown value.
 */
export function requestedChatEnvironment(
  c: Context,
): ChatEnvironment | null | "invalid" {
  const raw =
    c.req.header(CHAT_ENVIRONMENT_HEADER)?.trim() ||
    c.req.query("environment")?.trim() ||
    "";
  if (!raw) return null;
  if (raw === "production" || raw === "dev") return raw;
  return "invalid";
}

/** A thread never changes environment, so this cache cannot go stale. */
const threadEnvironments = new Map<string, ChatEnvironment>();
const MAX_CACHED = 5_000;

export function rememberThreadEnvironment(
  threadId: string,
  environment: unknown,
): void {
  if (threadEnvironments.size >= MAX_CACHED && !threadEnvironments.has(threadId)) {
    threadEnvironments.clear();
  }
  threadEnvironments.set(threadId, toChatEnvironment(environment));
}

export function cachedThreadEnvironment(
  threadId: string,
): ChatEnvironment | undefined {
  return threadEnvironments.get(threadId);
}

/**
 * Forward only events from one chat environment, in arrival order.
 * `threadIdOf` returns null for events that are not chat events.
 */
export function chatEnvironmentEventFilter<T>(input: {
  environment: ChatEnvironment;
  threadIdOf: (event: T) => string | null;
  lookup: (threadId: string) => Promise<ChatEnvironment>;
  forward: (event: T) => void;
}): (event: T) => void {
  let queue: Promise<void> | null = null;
  const deliver = (event: T, environment: ChatEnvironment) => {
    if (environment === input.environment) input.forward(event);
  };
  return (event) => {
    const threadId = input.threadIdOf(event);
    if (!threadId) {
      input.forward(event);
      return;
    }
    const known = cachedThreadEnvironment(threadId);
    if (known && !queue) {
      deliver(event, known);
      return;
    }
    const next = (queue ?? Promise.resolve()).then(async () => {
      try {
        deliver(event, cachedThreadEnvironment(threadId) ?? (await input.lookup(threadId)));
      } catch {
        /* drop the wake; clients resync on reconnect */
      }
    });
    queue = next;
    void next.then(() => {
      if (queue === next) queue = null;
    });
  };
}
