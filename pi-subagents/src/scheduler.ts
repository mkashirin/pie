import { readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export async function canonical(path: string, depth = 0): Promise<string> {
    if (depth > 40) throw new Error("Too many symbolic links in ownership path");
    let current = resolve(path);
    const suffix: string[] = [];
    for (;;) {
        try {
            return resolve(await realpath(current), ...suffix.reverse());
        } catch (error) {
            if (
                !["ENOENT", "ENOTDIR", "ELOOP"].includes(
                    (error as NodeJS.ErrnoException).code ?? "",
                )
            ) {
                throw error;
            }
            // Resolve dangling links too: realpath alone would silently skip them while walking upward.
            let link: string | undefined;
            try {
                link = await readlink(current);
            } catch (linkError) {
                if (
                    !["ENOENT", "ENOTDIR", "EINVAL"].includes(
                        (linkError as NodeJS.ErrnoException).code ?? "",
                    )
                ) throw linkError;
            }
            if (link !== undefined) {
                return canonical(resolve(dirname(current), link, ...suffix.reverse()), depth + 1);
            }
            if ((error as NodeJS.ErrnoException).code === "ELOOP") throw error;
            const parent = dirname(current);
            if (parent === current) throw error;
            suffix.push(relative(parent, current));
            current = parent;
        }
    }
}

export function contains(root: string, path: string) {
    const rel = relative(root, path);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export async function ownership(cwd: string, paths: string[]): Promise<string[]> {
    if (!paths.length) return [];
    const root = await canonical(cwd);
    const result: string[] = [];
    for (const path of paths) {
        if (!path.trim() || isAbsolute(path) || /[*?\[\]{}]/.test(path)) {
            throw new Error(
                `writePaths must be explicit workspace-relative files/directories: ${path}`,
            );
        }
        const resolved = await canonical(resolve(cwd, path));
        if (!contains(root, resolved)) throw new Error(`writePaths escapes the workspace: ${path}`);
        result.push(resolved);
    }
    return [...new Set(result)];
}

export interface Job {
    id: string;
    slot: "shared" | "exclusive";
    signal?: AbortSignal;
}
interface Queued {
    job: Job;
    start: () => void;
    reject: (reason: Error) => void;
    cleanup: () => void;
}

export class Scheduler {
    private active = 0;
    private exclusive = false;
    private queue: Queued[] = [];

    constructor(public concurrency = 4) {}

    private pump() {
        while (!this.exclusive && this.active < this.concurrency && this.queue.length) {
            const q = this.queue[0];
            const exclusive = q.job.slot === "exclusive";
            if (exclusive && this.active) return; // Later readers cannot jump this barrier.
            this.queue.shift();
            q.cleanup();
            this.active++;
            this.exclusive = exclusive;
            q.start();
        }
    }

    async run<T>(job: Job, fn: () => Promise<T>): Promise<T> {
        await new Promise<void>((start, reject) => {
            if (job.signal?.aborted) {
                reject(new Error("Cancelled before execution"));
                return;
            }

            const cancel = () => {
                this.queue = this.queue.filter((q) => q.job !== job);
                cleanup();
                reject(new Error("Cancelled while queued"));
                this.pump();
            };
            const cleanup = () => job.signal?.removeEventListener("abort", cancel);

            this.queue.push({ job, start, reject, cleanup });
            job.signal?.addEventListener("abort", cancel, { once: true });
            this.pump();
        });
        try {
            if (job.signal?.aborted) throw new Error("Cancelled before execution");
            return await fn();
        } finally {
            this.active--;
            if (job.slot === "exclusive") this.exclusive = false;
            this.pump();
        }
    }

    cancelQueued() {
        const queue = this.queue;
        this.queue = [];
        for (const q of queue) {
            q.cleanup();
            q.reject(new Error("Agent runtime stopped"));
        }
    }

    get busy() {
        return this.active > 0 || this.queue.length > 0;
    }
}
