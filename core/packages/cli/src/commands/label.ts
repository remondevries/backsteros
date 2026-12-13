import type { CliClient, CliConfig } from "../config.js";
import { emitResult } from "../output.js";

type TaskLabel = {
	id: string;
	name: string;
	description: string | null;
	color: string | null;
	isGroup: boolean;
	parentId: string | null;
	sortOrder: number;
};

function mergeBody(
	base: Record<string, unknown>,
	bodyFlag: string | boolean | undefined,
): Record<string, unknown> {
	if (typeof bodyFlag !== "string" || !bodyFlag.trim()) return base;
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyFlag);
	} catch {
		throw new Error("--body must be valid JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("--body must be a JSON object");
	}
	return { ...base, ...(parsed as Record<string, unknown>) };
}

async function listLabels(client: CliClient): Promise<TaskLabel[]> {
	const res = await client.requestJson<{ labels: TaskLabel[] }>(
		"/api/v1/task-labels",
	);
	return Array.isArray(res.labels) ? res.labels : [];
}

function depthOf(
	label: TaskLabel,
	byId: Map<string, TaskLabel>,
): number {
	let depth = 0;
	let cursor: string | null = label.parentId;
	const seen = new Set<string>();
	while (cursor) {
		if (seen.has(cursor)) break;
		seen.add(cursor);
		const parent = byId.get(cursor);
		if (!parent) break;
		depth += 1;
		cursor = parent.parentId;
	}
	return depth;
}

function formatLabelLine(
	label: TaskLabel,
	byId: Map<string, TaskLabel>,
): string {
	const depth = depthOf(label, byId);
	const indent = "  ".repeat(depth);
	const color = label.color?.trim() || "-";
	const parent = label.parentId ?? "-";
	return `${label.sortOrder}\t${indent}${label.name}\t${color}\t${label.id}\tparent=${parent}`;
}

async function resolveLabelId(
	client: CliClient,
	ref: string,
): Promise<string> {
	const trimmed = ref.trim();
	if (!trimmed) throw new Error("Label id or name is required");
	const labels = await listLabels(client);
	const byId = labels.find((row) => row.id === trimmed);
	if (byId) return byId.id;
	const needle = trimmed.toLowerCase();
	const matches = labels.filter(
		(row) => row.name.trim().toLowerCase() === needle,
	);
	if (matches.length === 1) return matches[0]!.id;
	if (matches.length > 1) {
		throw new Error(
			`Ambiguous label name "${trimmed}" (${matches.length} matches); use id`,
		);
	}
	throw new Error(`Label not found: ${trimmed}`);
}

function optionalParent(
	value: string | boolean | undefined,
): string | null | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.toLowerCase() === "null") return null;
	return trimmed;
}

function optionalSortOrder(
	value: string | boolean | undefined,
): number | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	const n = Number(value);
	if (!Number.isFinite(n) || !Number.isInteger(n)) {
		throw new Error(`Invalid --sort-order: ${value}`);
	}
	return n;
}

export async function runLabelCommand(
	client: CliClient,
	config: CliConfig,
	action: string | undefined,
	positionals: string[],
	values: Record<string, string | boolean | undefined>,
): Promise<void> {
	switch (action) {
		case "list": {
			const labels = await listLabels(client);
			const byId = new Map(labels.map((row) => [row.id, row] as const));
			const sorted = labels
				.slice()
				.sort((a, b) => {
					if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
					return a.name.localeCompare(b.name, undefined, {
						sensitivity: "base",
					});
				});
			emitResult(
				config.json,
				{ labels: sorted },
				sorted.map((row) => formatLabelLine(row, byId)).join("\n") ||
					"(no labels)",
			);
			return;
		}
		case "get": {
			const ref = positionals[0];
			if (!ref) throw new Error("Usage: backsteros label get <id|name>");
			const id = await resolveLabelId(client, ref);
			const labels = await listLabels(client);
			const label = labels.find((row) => row.id === id);
			if (!label) throw new Error(`Label not found: ${ref}`);
			emitResult(
				config.json,
				label,
				`${label.name}  ${label.color ?? "-"}  parent=${label.parentId ?? "-"}  sort=${label.sortOrder}  (${label.id})`,
			);
			return;
		}
		case "create": {
			const name =
				typeof values.name === "string" ? values.name.trim() : "";
			if (!name) {
				throw new Error(
					'Usage: backsteros label create --name "…" [--color #RRGGBB] [--parent id|name] [--description …]',
				);
			}
			const body: Record<string, unknown> = { name };
			if (typeof values.color === "string") body.color = values.color;
			if (typeof values.description === "string") {
				body.description = values.description;
			}
			const parentRef = optionalParent(values.parent);
			if (parentRef === null) body.parentId = null;
			else if (typeof parentRef === "string") {
				body.parentId = await resolveLabelId(client, parentRef);
			}
			const created = await client.requestJson<TaskLabel>(
				"/api/v1/task-labels",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			emitResult(
				config.json,
				created,
				`created ${created.name}  ${created.color ?? "-"}  (${created.id})`,
			);
			return;
		}
		case "update": {
			const ref = positionals[0];
			if (!ref) {
				throw new Error(
					"Usage: backsteros label update <id|name> [--name …] [--color …] [--parent …] [--sort-order N] [--body '{…}']",
				);
			}
			const id = await resolveLabelId(client, ref);
			const patch: Record<string, unknown> = {};
			if (typeof values.name === "string") patch.name = values.name;
			if (typeof values.color === "string") {
				const color = values.color.trim();
				patch.color = color.toLowerCase() === "null" ? null : color;
			}
			if (typeof values.description === "string") {
				patch.description = values.description;
			}
			const parentRef = optionalParent(values.parent);
			if (parentRef === null) patch.parentId = null;
			else if (typeof parentRef === "string") {
				patch.parentId = await resolveLabelId(client, parentRef);
			}
			const sortOrder = optionalSortOrder(values["sort-order"]);
			if (sortOrder !== undefined) patch.sortOrder = sortOrder;
			const body = mergeBody(patch, values.body);
			if (Object.keys(body).length === 0) {
				throw new Error("Provide at least one field to update");
			}
			const updated = await client.requestJson<TaskLabel>(
				`/api/v1/task-labels/${encodeURIComponent(id)}`,
				{
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			emitResult(
				config.json,
				updated,
				`updated ${updated.name}  ${updated.color ?? "-"}  (${updated.id})`,
			);
			return;
		}
		case "delete": {
			const ref = positionals[0];
			if (!ref) throw new Error("Usage: backsteros label delete <id|name>");
			const id = await resolveLabelId(client, ref);
			await client.requestJson<null>(
				`/api/v1/task-labels/${encodeURIComponent(id)}`,
				{ method: "DELETE" },
			);
			emitResult(config.json, { ok: true, id }, `deleted label ${ref} (${id})`);
			return;
		}
		default:
			throw new Error(
				`Unknown label action "${action ?? ""}". Use list|get|create|update|delete.`,
			);
	}
}
