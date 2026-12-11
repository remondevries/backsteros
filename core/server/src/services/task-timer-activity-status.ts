function asDataRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function statusFromActivityData(data: unknown): string | null {
  const status = asDataRecord(data).status;
  if (typeof status !== "string") return null;
  const trimmed = status.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve which task status a timer session belongs to.
 * Starts use the task's status at activation; stops prefer the open start's
 * stamped status so mid-session status changes do not re-attribute time.
 */
export function resolveTimerActivityStatus(input: {
  type: "timer_started" | "timer_stopped";
  taskStatus: string | null | undefined;
  openStartData?: unknown;
}): string | null {
  if (input.type === "timer_stopped") {
    const fromStart = statusFromActivityData(input.openStartData);
    if (fromStart) return fromStart;
  }
  if (typeof input.taskStatus !== "string") return null;
  const trimmed = input.taskStatus.trim();
  return trimmed.length > 0 ? trimmed : null;
}
