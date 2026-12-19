import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import yaml from "yaml";
import { dockerExec } from "./docker-cli";
import { log } from "./log";
import { acceptedComposeFileNames } from "../common/util-common";

const imageID = /^sha256:[a-f0-9]{64}$/;
const containerID = /^[a-f0-9]{64}$/;
// Project only the values we use: never transfer Config.Env, health-check log
// output or other private inspect fields. Docker's raw-template fallback uses
// missingkey=error; index does not throw for an absent optional Health member.
const label = (name : string) => "{{json (index .Config.Labels \"com.docker.compose." + name + "\")}}";
const fields = "[" + [ "{{json .Id}}", "{{json .Image}}", label("project"), label("service"), label("container-number"),
    label("oneoff"), "{{json .State.Status}}", "{{$h := index .State \"Health\"}}{{if eq $h nil}}null{{else}}{\"status\":{{json (index $h \"Status\")}}}{{end}}",
    label("project.working_dir") ].join(",") + "]";
const imageFields = "{{.Id}} {{json .RepoTags}} {{json .RepoDigests}}";

type Slot = { container : string, image : string };
type Snapshot = Map<string, Slot>;
type Claims = { tags : string[], digests : string[], hashes : string[] };
export type Capture = { slots : Snapshot, images : Map<string, Claims> };
export type CleanupReport = { removed : number, kept : number, incomplete : boolean, skippedSelf : boolean, recoveryTags : string[] };

export const emptyCleanupReport = () : CleanupReport => ({
    removed: 0,
    kept: 0,
    incomplete: false,
    skippedSelf: false,
    recoveryTags: [],
});

// Never log raw Docker or YAML parser errors: they can contain service config.
class CleanupCheckError extends Error {}
export const cleanupCheckReason = (e : unknown) => e instanceof CleanupCheckError ? e.message : "invalid-or-unavailable-data";

async function output(args : string[], cwd? : string) {
    const r = await dockerExec(args, undefined, cwd);
    if (r.exitCode !== 0) {
        const step = args[0] === "compose" ? "compose-ps" : args[0] === "container" ? "container-inspect" :
            args[0] === "ps" ? "container-use" : args[1] === "tag" ? "private-image-tag" : "image-inspect";
        throw new CleanupCheckError(step + "-unavailable");
    }
    return r.stdout.trim();
}

// Use the same Compose project configuration/directory as pull/up. Match actual
// project/service/replica identities, not a folder-derived project or display tag.
async function snapshot(composePS : string[], cwd : string) : Promise<Snapshot> {
    const raw = await output(composePS, cwd);
    const ids = raw ? raw.split(/\s+/) : [];
    if (!ids.length || !ids.every(id => containerID.test(id)) || new Set(ids).size !== ids.length) {
        throw new CleanupCheckError("compose-ps-incomplete");
    }
    const rows = (await output([ "container", "inspect", "--format", fields, ...ids ])).split("\n");
    const found = new Set<string>();
    const slots : Snapshot = new Map();
    for (const row of rows) {
        const data : unknown = JSON.parse(row);
        if (!Array.isArray(data) || data.length !== 9) {
            throw new CleanupCheckError("container-inspect-shape");
        }
        const [ container, image, project, service, number, oneoff, state, health, workingDir ] = data;
        if (workingDir !== path.resolve(cwd)) {
            throw new CleanupCheckError("compose-directory-mismatch");
        }
        if (typeof container !== "string" || typeof image !== "string" || !ids.includes(container) || found.has(container) || !imageID.test(image)) {
            throw new CleanupCheckError("container-identity-mismatch");
        }
        found.add(container);
        if (typeof oneoff === "string" && oneoff.toLowerCase() === "true") {
            continue;
        }
        const key = [ project, service, number ].join("/");
        if (typeof oneoff !== "string" || oneoff.toLowerCase() !== "false" || typeof project !== "string" || typeof service !== "string" ||
            typeof number !== "string" || !/^[\w.-]+$/.test(project) || !/^[\w.-]+$/.test(service) ||
            !/^[1-9]\d*$/.test(number) || slots.has(key) || state !== "running" || (health !== null && (typeof health !== "object" || health?.status !== "healthy"))) {
            throw new CleanupCheckError("slot-unready-or-ambiguous");
        }
        slots.set(key, { container,
            image });
    }
    if (found.size !== ids.length || !slots.size) {
        throw new CleanupCheckError("container-set-incomplete");
    }
    return slots;
}

async function imageClaims(ids : string[]) : Promise<Map<string, Claims>> {
    const result = new Map<string, Claims>();
    const raw = await output([ "image", "inspect", "--format", imageFields, ...ids ]);
    for (const row of raw.split("\n")) {
        const match = /^(sha256:[a-f0-9]{64}) (null|\[[^\]]*\]) (null|\[[^\]]*\])$/.exec(row.trim());
        if (!match || !ids.includes(match[1]) || result.has(match[1])) {
            throw new CleanupCheckError("image-set-incomplete");
        }
        const tags = JSON.parse(match[2]) ?? [];
        const digests = JSON.parse(match[3]) ?? [];
        if (![ ...tags, ...digests ].every(ref => typeof ref === "string") ||
            !digests.every((ref : string) => imageID.test(ref.split("@")[1] || ""))) {
            throw new CleanupCheckError("image-reference-invalid");
        }
        result.set(match[1], { tags,
            digests,
            hashes: [ match[1], ...digests.map((ref : string) => ref.split("@")[1]) ] });
    }
    if (result.size !== ids.length) {
        throw new CleanupCheckError("image-set-incomplete");
    }
    return result;
}

export async function captureStackImages(args : string[], cwd : string) : Promise<Capture> {
    const slots = await snapshot(args, cwd);
    const images = await imageClaims([ ...new Set([ ...slots.values() ].map(slot => slot.image)) ]);
    return { slots,
        images };
}

// A down stack can still pin an image ID/manifest without a container. Do not
// guess about interpolation or other composition sources that we cannot see.
async function managedPins(root : string) {
    const pins = new Set<string>();
    for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
            throw new CleanupCheckError("unverified-stack-link");
        }
        if (!entry.isDirectory()) {
            continue;
        }
        const files = await readdir(path.join(root, entry.name), { withFileTypes: true });
        const configs = files.filter(f => acceptedComposeFileNames.includes(f.name) ||
            /^(docker-)?compose\.override\.ya?ml$/.test(f.name));
        for (const file of configs) {
            if (!file.isFile()) {
                throw new CleanupCheckError("unverified-compose-file");
            }
            const doc = yaml.parse(await readFile(path.join(root, entry.name, file.name), "utf8"));
            if (!doc?.services || doc.include) {
                throw new CleanupCheckError("unverified-compose-source");
            }
            for (const s of Object.values(doc.services) as { extends? : unknown, image? : unknown }[]) {
                if (!s || s.extends || (s.image !== undefined && (typeof s.image !== "string" || s.image.includes("$")))) {
                    throw new CleanupCheckError("unresolved-compose-image");
                }
                if (typeof s.image === "string") {
                    const ref = s.image.trim().split("@").pop() || "";
                    if (imageID.test(ref)) {
                        pins.add(ref);
                    } else if (/^[a-f0-9]{12,64}$/.test(ref)) {
                        pins.add("sha256:" + ref);
                    }
                }
            }
        }
    }
    return pins;
}

export async function cleanupStackImages(before : Capture, args : string[], cwd : string, stacksDir : string, report : CleanupReport) {
    const after = await snapshot(args, cwd);
    if (before.slots.size !== after.size || [ ...before.slots.keys() ].some(k => !after.has(k))) {
        throw new CleanupCheckError("stack-membership-changed");
    }
    const replaced = new Set<string>();
    for (const [ key, old ] of before.slots) {
        const current = after.get(key)!;
        if (old.container !== current.container && old.image !== current.image && before.images.get(old.image)?.tags.length) {
            replaced.add(old.image);
        }
    }
    if (!replaced.size) {
        return;
    }
    let pins : Set<string>;
    try {
        pins = await managedPins(stacksDir);
    } catch (e) {
        throw new CleanupCheckError("managed-pins/" + cleanupCheckReason(e));
    }
    for (const id of replaced) {
        try {
            const was = before.images.get(id)!;
            if ([ ...pins ].some(pin => was.hashes.some(hash => hash.startsWith(pin))) ||
                (await output([ "ps", "--all", "--quiet", "--filter", "ancestor=" + id ])) !== "") {
                report.kept++;
                continue;
            }
            const refs = (await imageClaims([ id ])).get(id)!;
            if (refs.tags.length || [ ...pins ].some(pin => refs.hashes.some(hash => hash.startsWith(pin)))) {
                report.kept++;
                continue;
            }
            // Removing by ID can strip a concurrent, newly-added single tag.
            // Dispose only a unique tag we own. Non-force Engine removal guards
            // container references; --no-prune prevents deleting parent images.
            // Removing the last tag in the same repository also releases its
            // matching digest reference. Never take over a new or multi-repo
            // digest claim, nor remove a digest directly (that can untag users).
            const repos = new Set(refs.digests.map(d => d.split("@")[0]));
            if (repos.size > 1 || refs.digests.some(d => !was.digests.includes(d))) {
                report.kept++;
                continue;
            }
            const repo = [ ...repos ][0] || "dockcg-update-hold";
            if (!/^[a-z0-9][a-z0-9./:_-]*$/.test(repo) ||
                (repos.size && !was.tags.some(tag => tag.slice(0, tag.lastIndexOf(":")) === repo))) {
                report.kept++;
                continue;
            }
            const handle = repo + ":dockcg-update-hold-" + randomUUID();
            await output([ "image", "tag", id, handle ]);
            const ownership = await dockerExec([ "image", "inspect", "--format", "{{.Id}}", handle ]);
            if (ownership.exitCode !== 0 || ownership.stdout.trim() !== id) {
                // If our handle vanished or was rebound, never remove its new target.
                report.incomplete = true;
                report.recoveryTags.push(handle);
                report.kept++;
                continue;
            }
            const rm = await dockerExec([ "image", "rm", "--no-prune", handle ]);
            if (rm.exitCode !== 0) {
                report.incomplete = true;
                report.recoveryTags.push(handle);
                report.kept++;
            } else if (rm.stdout.split("\n").some(line => line.trim() === "Deleted: " + id)) {
                report.removed++;
            } else {
                report.kept++;
            }
        } catch (e) {
            log.warn("update", "Skipped image cleanup: candidate/" + cleanupCheckReason(e));
            report.incomplete = true;
            report.kept++;
        }
    }
}
