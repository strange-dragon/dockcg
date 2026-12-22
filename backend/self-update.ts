import { dockerExec } from "./docker-cli";
import { getSelfComposeTarget, pullImage, type SelfContainer } from "./image-updates";
import { rememberSelfImage } from "./stack-update-images";

let updating = false;

// Compose must outlive the old server. Only the daemon needs access to the
// host project directory. Pass labels as argv, never as shell source.
export async function updateSelf(self : SelfContainer, dataDir : string) {
    if (updating) {
        throw new Error("Dockcg update already in progress");
    }
    updating = true;
    try {
        await pullImage(self.image);
        const result = await dockerExec([ "image", "inspect", "--format", "{{.Id}}", self.image ]);
        const id = result.stdout.trim();
        if (result.exitCode !== 0 || !/^sha256:[a-f0-9]{64}$/.test(id) || !self.imageId) {
            throw new Error("Cannot identify the Dockcg image");
        }
        if (id === self.imageId) {
            return { status: "current" };
        }
        const target = getSelfComposeTarget(self);
        if (!target) {
            await rememberSelfImage(dataDir);
            return { status: "manual" };
        }
        const { project, directory, files, service } = target;
        const run = [ "run", "--rm", "--no-healthcheck", "--network", "none", "--tmpfs", "/app/data", "--pull", "never",
            "--mount", "type=bind,src=" + directory + ",dst=" + directory + ",readonly",
            "--workdir", directory ];
        const compose = [ "compose", "-p", project, "--project-directory", directory ];
        for (const file of files) {
            compose.push("-f", file);
        }
        // Validate the host configuration without granting this check a socket.
        const check = await dockerExec([ ...run, "--entrypoint", "docker", id, ...compose, "config", "--images", service ]);
        if (check.exitCode !== 0 || !check.stdout.trim().split(/\s+/).includes(self.image)) {
            throw new Error("Cannot verify the Dockcg Compose service. Check its image, project files and .env");
        }

        if (!await rememberSelfImage(dataDir)) {
            throw new Error("Cannot save the old Dockcg image for cleanup. Check the data directory and container health");
        }
        // Give the socket acknowledgement time to reach the browser. The new
        // image runs the helper so it does not keep the old image in use.
        const script = "setTimeout(() => require('node:child_process').execFileSync('docker', process.argv.slice(1), {stdio:'inherit'}), 2000)";
        const launched = await dockerExec([ ...run, "--detach", "--name", "dockcg-update-" + self.containerId.slice(0, 12),
            "--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock",
            "--entrypoint", "node", id, "-e", script, "--", ...compose,
            "up", "-d", "--no-deps", "--no-build", "--pull", "never", service ]);
        if (launched.exitCode !== 0) {
            throw new Error("Could not start the Dockcg update container");
        }
        return {
            status: "restarting",
            target: id,
        };
    } finally {
        updating = false;
    }
}
