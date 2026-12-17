import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  LocationFsError,
  buildRemoteLocationFsScript,
  createLocationFsFolder,
  defaultLocalCodebasePath,
  deleteLocationFsFolder,
  listLocationFs,
  normalizeAbsolutePath,
  renameLocationFsFolder,
  resolveLocalProjectBase,
  resolveLocationFsBase,
  resolveLocationFsSshHost,
} from "./location-fs.js";

describe("location-fs", () => {
  it("resolves local jail to vault Projects/{key}", () => {
    assert.equal(
      resolveLocalProjectBase("OS", {
        env: {},
        vaultRoot: "/Users/me/BacksterOS",
      }),
      path.resolve("/Users/me/BacksterOS/Projects/OS"),
    );
    assert.equal(
      defaultLocalCodebasePath("/Users/me/BacksterOS/Projects/OS"),
      path.join("/Users/me/BacksterOS/Projects/OS", "Codebase"),
    );
  });

  it("honors env overrides for bases and SSH hosts", () => {
    const env = {
      BACKSTEROS_LOCAL_FS_ROOT: "/tmp/vault-root",
      BACKSTEROS_DEVELOPMENT_FS_ROOT: "/data/vault/Projects",
      BACKSTEROS_PRODUCTION_FS_ROOT: "/data/vault/Projects",
      BACKSTEROS_DEVELOPMENT_SSH_HOST: "dev-alias",
      BACKSTEROS_PRODUCTION_SSH_HOST: "prod-alias",
    };
    assert.equal(
      resolveLocationFsBase("local", { env }, { projectKey: "OS" }),
      path.resolve("/tmp/vault-root/Projects/OS"),
    );
    assert.equal(
      resolveLocationFsBase("development", { env }),
      "/data/vault/Projects",
    );
    assert.equal(
      resolveLocationFsBase("production", { env }),
      "/data/vault/Projects",
    );
    assert.equal(resolveLocationFsSshHost("development", { env }), "dev-alias");
    assert.equal(resolveLocationFsSshHost("production", { env }), "prod-alias");
  });

  it("rejects relative and .. paths", () => {
    assert.throws(
      () => normalizeAbsolutePath("relative"),
      (error: unknown) =>
        error instanceof LocationFsError && error.code === "fs_path_invalid",
    );
    assert.throws(
      () => normalizeAbsolutePath("/a/../b"),
      (error: unknown) =>
        error instanceof LocationFsError &&
        error.code === "fs_path_outside_root",
    );
  });

  it("defaults local listing into Codebase and allows Up to project root only", async () => {
    const { realpath } = await import("node:fs/promises");
    const vault = await mkdtemp(path.join(tmpdir(), "location-fs-vault-"));
    const projectRoot = path.join(vault, "Projects", "OS");
    await mkdir(path.join(projectRoot, "Codebase"), { recursive: true });
    await mkdir(path.join(projectRoot, "Documents"), { recursive: true });
    await writeFile(path.join(projectRoot, "readme.txt"), "x");

    const listed = await listLocationFs(
      "local",
      undefined,
      { vaultRoot: vault },
      { projectKey: "OS" },
    );
    const baseReal = await realpath(projectRoot);
    assert.equal(listed.base, baseReal);
    assert.equal(listed.path, path.join(baseReal, "Codebase"));
    assert.equal(listed.exists, true);

    const atRoot = await listLocationFs(
      "local",
      listed.base,
      { vaultRoot: vault },
      { projectKey: "OS" },
    );
    assert.deepEqual(
      atRoot.entries.map((entry) => entry.name).sort(),
      ["Codebase", "Documents"],
    );

    await assert.rejects(
      () =>
        listLocationFs(
          "local",
          path.dirname(projectRoot),
          { vaultRoot: vault },
          { projectKey: "OS" },
        ),
      (error: unknown) =>
        error instanceof LocationFsError &&
        error.code === "fs_path_outside_root",
    );
  });

  it("creates a folder under the local project jail", async () => {
    const { realpath } = await import("node:fs/promises");
    const vault = await mkdtemp(path.join(tmpdir(), "location-fs-vault-"));
    const projectRoot = path.join(vault, "Projects", "OS");
    await mkdir(path.join(projectRoot, "Codebase"), { recursive: true });

    const created = await createLocationFsFolder(
      "local",
      path.join(projectRoot, "Codebase"),
      "worktrees",
      { vaultRoot: vault },
      { projectKey: "OS" },
    );
    assert.equal(
      created.path,
      path.join(await realpath(projectRoot), "Codebase", "worktrees"),
    );
  });

  it("renames and deletes a local folder", async () => {
    const vault = await mkdtemp(path.join(tmpdir(), "location-fs-vault-"));
    const projectRoot = path.join(vault, "Projects", "OS");
    const codebase = path.join(projectRoot, "Codebase");
    await mkdir(codebase, { recursive: true });
    const deps = { vaultRoot: vault };
    const scope = { projectKey: "OS" };

    const created = await createLocationFsFolder(
      "local",
      codebase,
      "alpha",
      deps,
      scope,
    );
    const renamed = await renameLocationFsFolder(
      "local",
      created.path,
      "beta",
      deps,
      scope,
    );
    assert.match(renamed.path, /beta$/);
    const listed = await listLocationFs("local", codebase, deps, scope);
    assert.equal(
      listed.entries.some((entry) => entry.name === "beta"),
      true,
    );
    assert.equal(
      listed.entries.some((entry) => entry.name === "alpha"),
      false,
    );
    await deleteLocationFsFolder("local", renamed.path, deps, scope);
    const after = await listLocationFs("local", codebase, deps, scope);
    assert.equal(
      after.entries.some((entry) => entry.name === "beta"),
      false,
    );
  });

  it("lists over SSH using the remote helper script", async () => {
    const script = buildRemoteLocationFsScript();
    assert.match(script, /ensure_base/);
    assert.match(script, /fs_path_outside_root/);

    const payload = JSON.stringify({
      ok: true,
      base: "/home/deploy/Projects",
      path: "/home/deploy/Projects",
      exists: true,
      writable: true,
      entries: [
        {
          name: "OS",
          path: "/home/deploy/Projects/OS",
          kind: "directory",
          hasChildren: true,
        },
      ],
    });

    const listed = await listLocationFs("development", undefined, {
      env: {
        BACKSTEROS_DEVELOPMENT_FS_ROOT: "/home/deploy/Projects",
        BACKSTEROS_DEVELOPMENT_SSH_HOST: "development",
      },
      exec: async (file, args) => {
        assert.equal(file, "/usr/bin/ssh");
        assert.ok(args.includes("development"));
        assert.ok(args.some((arg) => String(arg).includes("python3")));
        return { stdout: payload, stderr: "" };
      },
    });
    assert.equal(listed.target, "development");
    assert.equal(listed.path, "/home/deploy/Projects");
    assert.equal(listed.entries.length, 1);
    assert.equal(listed.entries[0]?.name, "OS");
    assert.equal(listed.entries[0]?.hasChildren, true);
  });

  it("marks leaf directories with hasChildren false", async () => {
    const vault = await mkdtemp(path.join(tmpdir(), "location-fs-vault-"));
    const projectRoot = path.join(vault, "Projects", "OS");
    const codebase = path.join(projectRoot, "Codebase");
    await mkdir(path.join(codebase, "empty-leaf"), { recursive: true });
    await mkdir(path.join(codebase, "with-child", "nested"), {
      recursive: true,
    });
    await writeFile(path.join(codebase, "empty-leaf", "note.txt"), "x");

    const listed = await listLocationFs(
      "local",
      codebase,
      { vaultRoot: vault },
      { projectKey: "OS" },
    );
    const byName = new Map(
      listed.entries.map((entry) => [entry.name, entry.hasChildren]),
    );
    assert.equal(byName.get("empty-leaf"), false);
    assert.equal(byName.get("with-child"), true);
  });

  it("maps remote helper errors to LocationFsError", async () => {
    await assert.rejects(
      () =>
        listLocationFs("production", "/home/deploy/Projects/OS", {
          env: {
            BACKSTEROS_PRODUCTION_FS_ROOT: "/home/deploy/Projects",
          },
          exec: async () => ({
            stdout: JSON.stringify({
              ok: false,
              code: "fs_ssh_failed",
              message: "SSH connection failed",
              status: 502,
            }),
            stderr: "",
          }),
        }),
      (error: unknown) =>
        error instanceof LocationFsError &&
        error.code === "fs_ssh_failed" &&
        error.status === 502,
    );
  });

  it("clamps remote list paths outside the jail to the base", async () => {
    let remoteCmd = "";
    const listed = await listLocationFs(
      "development",
      "/Users/remon/BacksterOS/Projects/HGP/Codebase",
      {
        env: {
          BACKSTEROS_DEVELOPMENT_FS_ROOT: "/home/deploy/Projects",
          BACKSTEROS_DEVELOPMENT_SSH_HOST: "development",
        },
        exec: async (_file, args) => {
          remoteCmd = String(args[args.length - 1] ?? "");
          return {
            stdout: JSON.stringify({
              ok: true,
              base: "/home/deploy/Projects",
              path: "/home/deploy/Projects",
              exists: true,
              writable: true,
              entries: [],
            }),
            stderr: "",
          };
        },
      },
    );
    assert.equal(remoteCmd.includes("/Users/remon"), false);
    assert.equal(listed.path, "/home/deploy/Projects");
  });
});
