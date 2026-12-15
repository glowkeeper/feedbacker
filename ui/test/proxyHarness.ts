/** The real proxy, in-process, reached through the core's HTTP client (for tests and scripts). */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { createApp } from "../../proxy/src/app.ts";
import { Batches } from "../../proxy/src/batches.ts";
import { EgressLog } from "../../proxy/src/egress.ts";
import type { Provider } from "../../proxy/src/provider.ts";
import { Runs } from "../../proxy/src/runs.ts";
import { Workspaces } from "../../proxy/src/workspaces.ts";
import { HttpProxyClient } from "../src/core/index.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A new temporary folder, removed when the test file finishes. */
export const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ws-test-")));
  tempDirs.push(dir);
  return dir;
};

export function realProxy(options: { provider?: Provider | null } = {}) {
  const data = tempDir();
  const workspaces = new Workspaces(join(data, "registry.json"), join(data, "workspaces"));
  workspaces.prepareFolder();
  const app = createApp({
    session: { token: "t0ken", port: 8765 },
    provider: options.provider ?? null,
    batches: new Batches(join(data, "batches.json")),
    runs: new Runs(5),
    egress: new EgressLog(join(data, "egress.jsonl"), 90),
    workspaces,
    appDir: null,
    secrets: [],
  });
  const calls: string[] = [];
  const client = new HttpProxyClient("t0ken", {
    fetch: (async (url: string, init: RequestInit) => {
      calls.push(init.body ? `${JSON.parse(String(init.body)).action ?? "confirm"}` : "get");
      return app.request(url, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), host: "127.0.0.1:8765", origin: "http://127.0.0.1:8765" },
      });
    }) as typeof fetch,
  });
  return { client, calls, folder: workspaces.folder! };
}

/** A fresh workspace, created and opened through the real proxy, on a real temporary folder. */
export async function newWorkspace(name = "mod-1", options: { provider?: Provider | null; workspace_type?: "moderation" | "marking" } = {}) {
  const { createWorkspace, openWorkspace } = await import("../src/core/index.ts");
  const { NodeFileSystem } = await import("./nodeFileSystem.ts");
  const { client, calls } = realProxy(options);
  const registration = await createWorkspace(client, join(tempDir(), name), { workspace_type: options.workspace_type });
  const ws = await openWorkspace(new NodeFileSystem(registration.path), client);
  return { ws, path: registration.path, client, calls };
}

/** A module made and opened through the real proxy, with a way to add and open its assessments (ADR 0010). */
export async function newModule(options: { name?: string; shared_key?: boolean } = {}) {
  const { createNamedWorkspace, openWorkspace } = await import("../src/core/index.ts");
  const { NodeFileSystem } = await import("./nodeFileSystem.ts");
  const name = options.name ?? "CS101";
  const proxy = realProxy();
  const registration = await createNamedWorkspace(proxy.client, name, { workspace_type: "module", shared_key: options.shared_key ?? false });
  const module = await openWorkspace(new NodeFileSystem(registration.path), proxy.client);
  const addAssessment = async (assessment: string, type: "moderation" | "marking" = "moderation") => {
    const made = await createNamedWorkspace(proxy.client, assessment, { workspace_type: type, module: name });
    return openWorkspace(new NodeFileSystem(made.path), proxy.client, module);
  };
  return { module, addAssessment, ...proxy, registration };
}
