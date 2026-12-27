import {
  ListQueryError,
  PROJECTS_LIST_PAGINATED_ONLY_KEYS,
  buildProjectRestPayload,
  can,
  circleService,
  collectQueryParams,
  commitRestEntityWrite,
  createProjectSchema,
  forbidden,
  getAuth,
  ignoredLegacyListKeys,
  isRestLeaderFirstWrite,
  LEGACY_LIST_HARD_CAP,
  listQueryErrorBody,
  newId,
  notFound,
  parseProjectsListQuery,
  projectVaultService,
  ProjectRestoreRefError,
  publishProjectLive,
  recordProjectRestSyncEvent,
  requireResolvedRef,
  requireScope,
  routeProjectId,
  routeProjectRestoreId,
  taskProjectService,
  toProject,
  unauthorized,
  updateProjectSchema,
  zValidator,
} from "../route-deps.js";
import type { Hono } from "../route-deps.js";

/** Projects CRUD, vault and relations. */
export function registerProjectCoreRoutes(app: Hono) {
  app.get("/api/v1/projects", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:read")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }

    const raw = collectQueryParams(new URL(c.req.url));
    let parsed;
    try {
      parsed = parseProjectsListQuery(raw);
      parsed = {
        ...parsed,
        organizationId: await requireResolvedRef(
          auth.workspaceId,
          parsed.organizationId,
          "organizationId",
        ),
      };
    } catch (error) {
      if (error instanceof ListQueryError) {
        return c.json(listQueryErrorBody(error), 400);
      }
      throw error;
    }

    if (parsed.mode === "legacy") {
      const ignored = ignoredLegacyListKeys(
        raw,
        PROJECTS_LIST_PAGINATED_ONLY_KEYS,
      );
      if (ignored.length) {
        c.header(
          "X-BacksterOS-Hint",
          `Ignored without paginated=true: ${ignored.join(", ")}. Add paginated=true for { items, nextCursor }.`,
        );
      }
      const page = await taskProjectService.listProjects(auth.workspaceId, {
        organizationId: parsed.organizationId,
        area: parsed.area,
        status: parsed.status,
        type: parsed.type,
        limit: LEGACY_LIST_HARD_CAP,
      });
      if (page.hasMore) {
        c.header(
          "X-BacksterOS-Hint",
          `Legacy project list capped at ${page.limit}. has_more=true - use paginated=true for cursor pages.`,
        );
      }
      return c.json({
        projects: page.rows.map(toProject),
        has_more: page.hasMore,
        limit: page.limit,
      });
    }

    const result = await taskProjectService.listProjectsPaginated(
      auth.workspaceId,
      parsed,
    );
    return c.json({
      items: result.items.map(toProject),
      nextCursor: result.nextCursor,
    });
  });

  app.get("/api/v1/projects/:id", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:read")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }

    const projectIdRaw = c.req.param("id");
    const projectId = await routeProjectId(auth.workspaceId, projectIdRaw);
    if (!projectId) return c.json(notFound("Project"), 404);

    const row = await taskProjectService.getProjectById(
      auth.workspaceId,
      projectId,
    );
    if (!row) {
      return c.json(notFound("Project"), 404);
    }

    // Vault folder + .cursor skills: never block the detail response. Awaiting
    // ensure here hung GET /projects/{id} when vault FS stalled (OS-68), while
    // list/tasks stayed fast. Dedicated POST …/ensure-vault remains available.
    void projectVaultService
      .ensureProjectVaultFoldersOnly(auth.workspaceId, projectId)
      .catch(() => null);

    c.header("Cache-Control", "no-store");
    return c.json(toProject(row));
  });

  app.post("/api/v1/projects/:id/ensure-vault", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }

    const projectIdRaw = c.req.param("id");
    const projectId = await routeProjectId(auth.workspaceId, projectIdRaw);
    if (!projectId) return c.json(notFound("Project"), 404);
    const project = await taskProjectService.getProjectById(
      auth.workspaceId,
      projectId,
    );
    if (!project) {
      return c.json(notFound("Project"), 404);
    }

    const ensured = await projectVaultService.tryEnsureProjectVaultWorkspace(
      auth.workspaceId,
      projectId,
    );
    if (!ensured) {
      return c.json({
        projectId: project.id,
        projectKey: project.key,
        projectVaultPath: "",
        localWorkingDirectory: project.localWorkingDirectory ?? null,
        assignedWorkingDirectory: false,
        createdSkill: false,
        configured: false,
      });
    }

    return c.json({
      ...ensured,
      configured: true,
    });
  });

  app.get("/api/v1/projects/:id/relations", async (c) => {
    const auth = getAuth(c);
    if (!can(auth, "projects:read")) return c.json(forbidden(), 403);
    const projectId = await routeProjectId(auth.workspaceId, c.req.param("id"));
    if (!projectId) return c.json(notFound("Project"), 404);
    const result = await circleService.getProjectRelations(auth.workspaceId, projectId);
    return result ? c.json(result) : c.json(notFound("Project"), 404);
  });

  app.post(
    "/api/v1/projects",
    zValidator("json", createProjectSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!requireScope("projects:write")(auth)) {
        return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
      }

      try {
        const body = c.req.valid("json");
        if (isRestLeaderFirstWrite()) {
          const projectId = newId();
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "project",
            entityId: projectId,
            operation: "upsert",
            payload: buildProjectRestPayload(projectId, body),
          });
          const row = await taskProjectService.getProjectById(
            auth.workspaceId,
            projectId,
          );
          if (!row) {
            throw new Error("PROJECT_CREATE_FAILED");
          }
          publishProjectLive(auth, row.id, "upsert");
          return c.json(toProject(row), 201);
        }
        const row = await taskProjectService.createProject(
          auth.workspaceId,
          body,
        );
        await recordProjectRestSyncEvent(auth.workspaceId, row, "upsert");
        publishProjectLive(auth, row.id, "upsert");
        return c.json(toProject(row), 201);
      } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_KEY_EXISTS") {
          return c.json(
            { error: "Project key already exists", code: "project_key_exists" },
            400,
          );
        }
        if (
          error instanceof Error &&
          error.message === "GITHUB_REPO_REQUIRES_CODEBASE"
        ) {
          return c.json(
            {
              error:
                "GitHub repository can only be set on codebase or domain projects",
              code: "github_repo_requires_codebase",
            },
            400,
          );
        }
        if (
          error instanceof Error &&
          error.message === "LOCATION_REQUIRES_CODEBASE"
        ) {
          return c.json(
            {
              error:
                "Development, production, and local locations can only be set on codebase projects",
              code: "location_requires_codebase",
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.patch(
    "/api/v1/projects/:id",
    zValidator("json", updateProjectSchema),
    async (c) => {
      const auth = getAuth(c);
      if (!requireScope("projects:write")(auth)) {
        return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
      }

      try {
        const projectIdRaw = c.req.param("id");
        const projectId = await routeProjectId(auth.workspaceId, projectIdRaw);
        if (!projectId) return c.json(notFound("Project"), 404);
        const patch = c.req.valid("json");
        if (isRestLeaderFirstWrite()) {
          const existing = await taskProjectService.getProjectById(
            auth.workspaceId,
            projectId,
          );
          if (!existing) {
            return c.json(notFound("Project"), 404);
          }
          await commitRestEntityWrite({
            workspaceId: auth.workspaceId,
            entity: "project",
            entityId: projectId,
            operation: "upsert",
            payload: buildProjectRestPayload(projectId, patch),
          });
          const row = await taskProjectService.getProjectById(
            auth.workspaceId,
            projectId,
          );
          // Echo request fields onto the response so clients do not briefly
          // see a pre-replication row (notably localWorkingDirectory).
          const body = toProject(row!);
          for (const [key, value] of Object.entries(patch)) {
            if (value !== undefined && Object.prototype.hasOwnProperty.call(body, key)) {
              (body as Record<string, unknown>)[key] = value;
            }
          }
          publishProjectLive(auth, projectId, "upsert");
          return c.json(body);
        }
        const row = await taskProjectService.updateProject(
          auth.workspaceId,
          projectId,
          patch,
        );
        if (!row) {
          return c.json(notFound("Project"), 404);
        }
        await recordProjectRestSyncEvent(auth.workspaceId, row, "upsert");
        publishProjectLive(auth, row.id, "upsert");
        return c.json(toProject(row));
      } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_KEY_EXISTS") {
          return c.json(
            { error: "Project key already exists", code: "project_key_exists" },
            400,
          );
        }
        if (
          error instanceof Error &&
          error.message === "PROJECT_VAULT_TARGET_EXISTS"
        ) {
          return c.json(
            {
              error:
                "Could not rename project folder — a non-empty vault folder already exists for the new key",
              code: "project_vault_target_exists",
            },
            400,
          );
        }
        if (
          error instanceof Error &&
          error.message === "GITHUB_REPO_REQUIRES_CODEBASE"
        ) {
          return c.json(
            {
              error:
                "GitHub repository can only be set on codebase or domain projects",
              code: "github_repo_requires_codebase",
            },
            400,
          );
        }
        if (
          error instanceof Error &&
          error.message === "LOCATION_REQUIRES_CODEBASE"
        ) {
          return c.json(
            {
              error:
                "Development, production, and local locations can only be set on codebase projects",
              code: "location_requires_codebase",
            },
            400,
          );
        }
        throw error;
      }
    },
  );

  app.delete("/api/v1/projects/:id", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }

    const projectIdRaw = c.req.param("id");
    const projectId = await routeProjectId(auth.workspaceId, projectIdRaw);
    if (!projectId) return c.json(notFound("Project"), 404);
    if (isRestLeaderFirstWrite()) {
      const existing = await taskProjectService.getProjectById(
        auth.workspaceId,
        projectId,
      );
      if (!existing) {
        return c.json(notFound("Project"), 404);
      }
      await commitRestEntityWrite({
        workspaceId: auth.workspaceId,
        entity: "project",
        entityId: projectId,
        operation: "delete",
        payload: { id: projectId },
      });
      publishProjectLive(auth, projectId, "delete");
      return c.body(null, 204);
    }
    const row = await taskProjectService.deleteProject(
      auth.workspaceId,
      projectId,
    );
    if (!row) {
      return c.json(notFound("Project"), 404);
    }
    await recordProjectRestSyncEvent(auth.workspaceId, row, "delete");
    publishProjectLive(auth, row.id, "delete");
    return c.body(null, 204);
  });

  app.post("/api/v1/projects/:id/restore", async (c) => {
    const auth = getAuth(c);
    if (!requireScope("projects:write")(auth)) {
      return c.json(auth ? forbidden() : unauthorized(), auth ? 403 : 401);
    }

    const projectIdRaw = c.req.param("id");
    let projectId: string | null;
    try {
      projectId = await routeProjectRestoreId(auth.workspaceId, projectIdRaw);
    } catch (error) {
      if (error instanceof ProjectRestoreRefError) {
        return c.json(
          {
            error:
              "Multiple soft-deleted projects share that key; restore by id",
            code: error.code,
          },
          409,
        );
      }
      throw error;
    }
    if (!projectId) return c.json(notFound("Project"), 404);

    try {
      if (isRestLeaderFirstWrite()) {
        const existing =
          await taskProjectService.getProjectRowByIdIncludingDeleted(
            auth.workspaceId,
            projectId,
          );
        if (!existing) {
          return c.json(notFound("Project"), 404);
        }
        if (existing.deletedAt == null) {
          return c.json(toProject(existing), 200);
        }
        const liveWithKey = await taskProjectService.getProjectByKey(
          auth.workspaceId,
          existing.key,
        );
        if (liveWithKey && liveWithKey.id !== existing.id) {
          return c.json(
            {
              error: "Project key already exists",
              code: "project_key_exists",
            },
            409,
          );
        }
        await commitRestEntityWrite({
          workspaceId: auth.workspaceId,
          entity: "project",
          entityId: projectId,
          operation: "upsert",
          payload: { id: projectId, deleted_at: null },
        });
        const row = await taskProjectService.getProjectById(
          auth.workspaceId,
          projectId,
        );
        if (!row) {
          return c.json(notFound("Project"), 404);
        }
        publishProjectLive(auth, row.id, "upsert");
        return c.json(toProject(row), 200);
      }

      const result = await taskProjectService.restoreProject(
        auth.workspaceId,
        projectId,
      );
      if (result.status === "missing") {
        return c.json(notFound("Project"), 404);
      }
      if (result.status === "restored") {
        await recordProjectRestSyncEvent(
          auth.workspaceId,
          result.row,
          "upsert",
        );
        publishProjectLive(auth, result.row.id, "upsert");
      }
      return c.json(toProject(result.row), 200);
    } catch (error) {
      if (error instanceof Error && error.message === "PROJECT_KEY_EXISTS") {
        return c.json(
          {
            error: "Project key already exists",
            code: "project_key_exists",
          },
          409,
        );
      }
      throw error;
    }
  });
}
