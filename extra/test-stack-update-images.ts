import assert from "node:assert/strict";
import { copyFile, chmod, mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DockerSocketHandler } from "../backend/agent-socket-handlers/docker-socket-handler";
import { AgentSocket } from "../common/agent-socket";
import type { DockcgServer } from "../backend/dockcg-server";
import type { DockcgSocket } from "../backend/util-server";
import type { CleanupReport } from "../backend/stack-update-images";

const root = await mkdtemp(path.join(os.tmpdir(), "dockcg-update-test-"));
const stacks = path.join(root, "stacks");
const cwd = path.join(stacks, "app");
const down = path.join(stacks, "down");
const stateFile = path.join(root, "state.json");
const digest = "sha256:" + "d".repeat(64);
const old = "sha256:" + "a".repeat(64);
await mkdir(cwd, { recursive: true });
await mkdir(down, { recursive: true });
await writeFile(path.join(cwd, "compose.yaml"), "services:\n  web:\n    image: app-web:stable\n  db:\n    image: app-db:current\n");
await copyFile(fileURLToPath(new URL("./fixtures/stack-update-docker.cjs", import.meta.url)), path.join(root, "docker"));
await chmod(path.join(root, "docker"), 0o755);
process.env.DOCKCG_UPDATE_FIXTURE = stateFile;
process.env.PATH = root + path.delimiter + process.env.PATH;
const agent = new AgentSocket();
const socket = { userID: 1,
    endpoint: "fixture",
    id: "fixture",
    connected: true,
    emitAgent() {} } as unknown as DockcgSocket;
new DockerSocketHandler().create(socket, { stacksDir: stacks,
    config: { dataDir: root },
    sendStackList() {} } as unknown as DockcgServer, agent);

interface Res {
    ok : boolean;
    cleanup? : CleanupReport;
}
const request = { name: "app",
    cleanupReplacedImages: true };
async function update(mode : string, arg : unknown = request) {
    await writeFile(path.join(down, "compose.yaml"), "services:\n  hold:\n    image: " +
        (mode === "pinned" ? "other@" + digest : mode === "idpin" ? old : mode === "dynamic" ? "${IMAGE}" : "busybox:latest") + "\n");
    await writeFile(stateFile, JSON.stringify({ mode,
        cwd,
        stage: "old",
        calls: [],
        userTags: [],
        handle: null,
        deleted: [] }));
    const res = await new Promise<Res>(resolve => agent.call("updateStack", arg, resolve));
    const data = JSON.parse(await readFile(stateFile, "utf8"));
    assert(data.calls.every((a : string[]) => !a.includes("--force") && !a.includes("prune") &&
        (!a.includes("rm") || (a.length === 4 && a[0] === "image" && a[2] === "--no-prune" && a[3].includes(":dockcg-update-hold-")))));
    return { res,
        data };
}

for (const mode of [ "ok", "replicas", "no-digest", "no-health", "already-dangling", "starting" ]) {
    const { res, data } = await update(mode);
    assert(res.ok && !res.cleanup?.incomplete);
    assert.deepEqual(data.deleted, [ old ]);
    assert.equal(data.handle, null);
    assert.equal(res.cleanup?.removed, 1);
}
for (const mode of [ "tagged", "unchanged", "shared-stopped", "shared-running", "stopped", "pull-fail", "up-fail",
    "unhealthy", "invalid-health", "partial", "two-repos", "foreign-directory", "project-changed", "missing", "pinned", "idpin", "dynamic" ]) {
    const { res, data } = await update(mode);
    assert.equal(res.ok, !(mode === "pull-fail" || mode === "up-fail"), mode);
    assert(!data.calls.some((a : string[]) => a[0] === "image" && a[1] === "tag"), mode);
    assert.deepEqual(data.deleted, [], mode);
}
const own = await update("named-self");
assert(own.res.ok && own.res.cleanup?.skippedSelf);
assert(!own.data.calls.some((a : string[]) => a[0] === "image" && (a[1] === "tag" || a[1] === "rm")));
const scheduled = await update("self-update");
assert(scheduled.res.ok && scheduled.res.cleanup?.selfTarget === "sha256:" + "b".repeat(64));
const helper = scheduled.data.calls.filter((args : string[]) => args.includes("--detach"));
assert.equal(helper.length, 1);
assert(helper[0].includes("--rm") && !helper[0].includes(old));
assert.deepEqual(helper[0].slice(-7), [ "up", "-d", "--no-deps", "--no-build", "--pull", "never", "dockcg" ]);
assert(!scheduled.data.calls.some((args : string[]) => args[0] === "compose" && args[1] === "up"));
const mismatch = await update("self-mismatch");
assert(!mismatch.res.ok && !mismatch.data.calls.some((args : string[]) => args.includes("--detach")));
const legacy = await update("legacy", "app");
assert(legacy.res.ok && legacy.res.cleanup?.removed === 1);
assert.deepEqual(legacy.data.deleted, [ old ]);
for (const arg of [{ name: "app" }, { name: "app",
    cleanupReplacedImages: "yes" }]) {
    const r = await update("invalid", arg);
    assert(!r.res.ok && !r.data.calls.length);
}
const retag = await update("race-tag");
assert.deepEqual(retag.data.deleted, []);
assert.deepEqual(retag.data.userTags, [ "registry.example/app:keep" ]);
assert.equal(retag.data.handle, null);
assert.equal(retag.res.cleanup?.kept, 1);
const busy = await update("race-container");
assert(busy.res.ok && busy.res.cleanup?.incomplete);
assert.deepEqual(busy.data.deleted, []);
assert.deepEqual(busy.res.cleanup.recoveryTags, [ busy.data.handle ]);
const rebound = await update("guard-rebound");
assert(rebound.res.ok && rebound.res.cleanup?.incomplete);
assert(!rebound.data.calls.some((a : string[]) => a[0] === "image" && a[1] === "rm"));
assert.deepEqual(rebound.data.deleted, []);
socket.userID = 0;
const loggedOut = await update("logged-out");
assert(!loggedOut.res.ok && !loggedOut.data.calls.length);
console.log("Scoped image cleanup: updateStack slot/replica, pins, health, auth, races, legacy and failure cases passed.");
