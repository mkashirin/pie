import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
const { loadConfiguration } = await createJiti(import.meta.url).import("../src/config.ts");
test("strict timing, directory names, case preservation and invalid config files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-lang-serv-validation-"));
    try {
        const source = join(dir, "pi-lang-serv.json");
        const entry = {
            command: ["node", ""],
            extensions: ["C", ".Mixed"],
            diagnosticsSettleMs: 0.5,
            pushDiagnosticsGraceMs: 0.5,
            pullDiagnosticsGraceMs: 0.5,
        };
        const load = async (value) => {
            await writeFile(source, JSON.stringify(value));
            return loadConfiguration(dir, dir, false);
        };
        const valid = await load({ servers: { cpp: entry }, timeout: 0.5 });
        assert.equal(valid.timeout, 0.5);
        assert.deepEqual(valid.servers[0].extensions, [".C", ".Mixed"]);
        assert.deepEqual(valid.warnings, []);
        for (const bad of [0, null, -1, "1"]) {
            assert.deepEqual((await load({ servers: { cpp: entry }, timeout: bad })).servers, []);
            for (
                const key of [
                    "diagnosticsSettleMs",
                    "pushDiagnosticsGraceMs",
                    "pullDiagnosticsGraceMs",
                ]
            ) {
                const result = await load({ cpp: { ...entry, [key]: bad } });
                assert.deepEqual(result.servers, []);
                assert.match(result.warnings.join("\n"), /positive finite/);
            }
        }
        for (const name of ["", " ", ".", "..", "../hidden", "/absolute", "a/b", "a\\b"]) {
            const result = await load({ cpp: { ...entry, skipDirectories: [name] } });
            assert.deepEqual(result.servers, []);
            assert.match(result.warnings.join("\n"), /directory names/);
        }
        await writeFile(source, "{");
        assert.match(
            (await loadConfiguration(dir, dir, false)).warnings.join("\n"),
            /Invalid configuration/,
        );
        await rm(source);
        await mkdir(source);
        const unreadable = await loadConfiguration(dir, dir, false);
        assert.deepEqual(unreadable.servers, []);
        assert.match(unreadable.warnings.join("\n"), /Cannot read/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
test("trusted configuration belongs to cwd, not a separately selected tool root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-lang-serv-trust-"));
    try {
        for (const name of ["agent", "cwd", "root"]) {
            await mkdir(join(dir, name, ".pi"), { recursive: true });
        }
        for (const name of ["cwd", "root"]) {
            await writeFile(
                join(dir, name, ".pi", "pi-lang-serv.json"),
                JSON.stringify({ [name]: { command: ["node"], extensions: ["ts"] } }),
            );
        }
        assert.equal(
            (await loadConfiguration(join(dir, "agent"), join(dir, "cwd"), true)).servers[0].name,
            "cwd",
        );
        assert.deepEqual(
            (await loadConfiguration(join(dir, "agent"), join(dir, "cwd"), false)).servers,
            [],
        );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
test("trusted project configuration takes precedence and fails closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-lang-serv-config-"));
    try {
        const agent = join(dir, "agent");
        await mkdir(agent);
        await mkdir(join(dir, ".pi"));
        const entry = { command: ["node"], extensions: ["ts"] };
        const agentSource = join(agent, "pi-lang-serv.json");
        await writeFile(agentSource, JSON.stringify({ global: entry }));
        const global = await loadConfiguration(agent, dir, true);
        assert.equal(global.source, agentSource);
        assert.equal(global.servers[0].name, "global");
        assert.equal(global.timeout, 20000);

        const source = join(dir, ".pi", "pi-lang-serv.json");
        await writeFile(source, JSON.stringify({ servers: { local: entry }, timeout: 100 }));
        const canonical = await loadConfiguration(agent, dir, true);
        assert.equal(canonical.source, source);
        assert.equal(canonical.servers[0].name, "local");
        assert.equal(canonical.timeout, 100);
        assert.deepEqual(canonical.warnings, []);

        await writeFile(source, "{");
        const invalid = await loadConfiguration(agent, dir, true);
        assert.equal(invalid.source, source);
        assert.deepEqual(invalid.servers, []);
        assert.match(invalid.warnings.join("\n"), /Invalid configuration/);
        assert.equal((await loadConfiguration(agent, dir, false)).source, agentSource);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
