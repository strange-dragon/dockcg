#!/usr/bin/env node
// Exact, disposable Docker CLI for the real updateStack socket/PTY path.
const fs = require("node:fs");
const file = process.env.DOCKCG_UPDATE_FIXTURE;
if (!file) process.exit(99);
const s = JSON.parse(fs.readFileSync(file, "utf8"));
const a = process.argv.slice(2);
s.calls.push(a);
const mode = s.mode;
const id = n => n.repeat(64);
const old = "sha256:" + id("a"), fresh = "sha256:" + id("b"), same = "sha256:" + id("c");
const digest = "sha256:" + id("d");
let v = "", rc = 0;
const cmd = a[0] + " " + a[1];
const after = s.stage === "up";
const own = "ghcr.io/strange-dragon/dockcg:edge";
const updatingSelf = mode === "self-update" || mode === "self-mismatch";
if (a[0] === "inspect" && a.length === 2) {
    const labels = {"com.docker.compose.project":mode === "named-self" ? "custom-project" : "dockcg"};
    if (updatingSelf) {
        labels["com.docker.compose.project.working_dir"] = s.cwd;
        labels["com.docker.compose.project.config_files"] = s.cwd + "/compose.yaml";
        labels["com.docker.compose.service"] = "dockcg";
    }
    v = JSON.stringify([{Id:id("7"),Image:old,Config:{Image:own,Labels:labels}}]);
} else if (updatingSelf && a[0] === "pull") {
    s.stage = "pulled";
} else if (updatingSelf && cmd === "image inspect" && a[4] === own) {
    v = fresh;
} else if (updatingSelf && cmd === "container inspect") {
    v = JSON.stringify([id("7"),old,own,"dockcg","dockcg","running","healthy"]);
} else if (updatingSelf && a[0] === "run" && a.includes("--rm") && a.includes(fresh)) {
    v = a.includes("--detach") ? id("8") : mode === "self-mismatch" ? "other:tag" : own;
} else if (mode === "named-self" && a[0] === "pull") {
    s.stage = "pulled";
} else if (mode === "named-self" && cmd === "image inspect" && a[3] === "{{.Id}}") {
    v = old;
} else if (cmd === "compose ps") {
    if (process.cwd() !== s.cwd || a.slice(2).join(" ") !== "--all --quiet --no-trunc") rc = 91;
    else v = [after ? id("2") : id("1"), id("3"), ...(mode === "replicas" ? [after ? id("5") : id("4")] : [])].join("\n");
} else if (cmd === "compose ls") {
    v = JSON.stringify([{Name: "app", Status: mode === "stopped" ? "exited(2)" : "running(2)"}]);
} else if (cmd === "compose pull") {
    s.stage = "pulled";
    if (mode === "pull-fail") rc = 14;
} else if (cmd === "compose up") {
    s.stage = "up";
    if (mode === "up-fail") rc = 15;
} else if (cmd === "container inspect") {
    const ids = a.slice(4);
    v = ids.map(i => {
        const db = i === id("3"), uploaded = i === id("2") || i === id("5");
        const im = db ? same : (mode !== "unchanged" && uploaded ? fresh : old);
        const service = db ? "db" : "web";
        const project = after && mode === "project-changed" ? "different" : "custom-project";
        const active = mode === "stopped" || (after && mode === "partial" && db) ? "exited" : "running";
        const health = after && mode === "unhealthy" && !db ? "unhealthy" : after && mode === "starting" && !db && !s.waited ? "starting" : "healthy";
        if (health === "starting") s.waited = true;
        if (mode === "no-health" && !a[3].includes('index .State "Health"')) rc = 92;
        const reported = mode === "no-health" ? null : {status:mode === "invalid-health" ? null : health};
        return JSON.stringify([i, im, project, service, (i === id("4") || i === id("5")) ? "2" : "1", "False", active, reported, mode === "foreign-directory" ? s.cwd + "-elsewhere" : s.cwd]);
    }).join("\n");
    if (mode === "missing" && after) v = "";
} else if (cmd === "image inspect" && a[3] === "{{.Id}}" && a[4] === s.handle) {
    v = mode === "guard-rebound" ? same : old;
} else if (cmd === "image inspect") {
    v = a.slice(4).map(i => {
        const tags = (i === same) ? ["app-db:current"] : ((!after && mode !== "already-dangling") || mode === "tagged" ? ["registry.example/app:stable"] : []);
        return i + " " + JSON.stringify(tags) + " " + JSON.stringify(mode === "no-digest" ? [] : ["registry.example/app@" + digest, ...(mode === "two-repos" && after ? ["other/image@" + digest] : [])]);
    }).join("\n");
} else if (cmd === "ps --all" && a[4] === "ancestor=" + old) {
    if (mode === "shared-stopped" || mode === "shared-running") v = id("9");
} else if (cmd === "image tag" && a[2] === old && /^(registry\.example\/app|dockcg-update-hold):dockcg-update-hold-[a-f0-9-]+$/.test(a[3])) {
    s.handle = a[3];
    if (mode === "race-tag") s.userTags.push("registry.example/app:keep");
} else if (cmd === "image rm" && a[2] === "--no-prune" && a.length === 4 && a[3] === s.handle) {
    if (mode === "race-container") rc = 9;
    else {
        v = "Untagged: " + s.handle;
        s.handle = null;
        if (!s.userTags.length) {
            v += "\nDeleted: " + old;
            s.deleted.push(old);
        }
    }
} else rc = 98;
fs.writeFileSync(file, JSON.stringify(s));
if (rc) process.stderr.write("fixture refused " + a.join(" ") + "\n");
process.stdout.write(v);
process.exitCode = rc;
