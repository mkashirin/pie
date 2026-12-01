import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
const exec = promisify(execFile);
const source = fileURLToPath(new URL("../../", import.meta.url));
const probe = fileURLToPath(new URL("./check-bundle.mjs", import.meta.url));
const host = import.meta.resolve("@earendil-works/pi-coding-agent");

async function copyBundle(target) {
    await cp(source, target, {
        recursive: true,
        filter: (path) =>
            !path.split(/[\\/]/).some((part) => part === "node_modules" || part === ".git"),
    });
}

export async function checkLayouts(t, { runtimeOnly }) {
    const root = await mkdtemp(join(tmpdir(), "pi-bundle-smoke-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    let installed;
    for (const nested of [false, true]) {
        const agentDir = join(root, nested ? "nested-agent" : "flat-agent");
        const cwd = join(root, nested ? "nested-project" : "flat-project");
        const bundle = nested
            ? join(agentDir, "extensions", "bundle")
            : join(agentDir, "extensions");
        await mkdir(cwd, { recursive: true });
        await copyBundle(bundle);
        if (runtimeOnly && !installed) {
            await exec("npm", ["ci", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts"], {
                cwd: bundle,
                timeout: 180000,
                maxBuffer: 4 * 1024 * 1024,
            });
            installed = join(bundle, "node_modules");
        } else {
            await symlink(
                runtimeOnly ? installed : join(source, "node_modules"),
                join(bundle, "node_modules"),
                "dir",
            );
        }
        // Isolate the package loader, agent settings and module caches for each layout.
        const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
        for (const name of Object.keys(env)) {
            if (name.startsWith("PI_OPENAI_WEB_")) delete env[name];
        }
        await exec(process.execPath, [probe, host, agentDir, cwd, bundle], {
            cwd,
            env,
            timeout: 60000,
            maxBuffer: 4 * 1024 * 1024,
        });
    }
}
