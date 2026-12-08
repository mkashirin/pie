import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = new URL("../", import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const manifest = readJson("package.json");
const shared = readJson("pi-kit/package.json");
const lock = readJson("package-lock.json");

test("eight workspaces keep six default Pi entrypoints, opt-in pi-sci, and host-only pi-kit", () => {
    assert.equal(manifest.name, "pi-extensions");
    assert.equal(lock.name, manifest.name);
    assert.equal(lock.packages[""].name, manifest.name);
    const bundledExtensions = [
        "pi-helix-editor",
        "pi-subagents",
        "pi-openai-multi",
        "pi-openai-web",
        "pi-plan",
        "pi-lang-serv",
    ];
    assert.deepEqual(manifest.pi.extensions, bundledExtensions.map((name) => `./${name}/index.ts`));
    assert.deepEqual(
        manifest.workspaces.toSorted(),
        [...bundledExtensions, "pi-kit", "pi-sci"].sort(),
    );
    assert.deepEqual(manifest.pi.skills, ["./skills"]);
    const sci = readJson("pi-sci/package.json");
    assert.equal(sci.private, true);
    assert.deepEqual(sci.pi, { extensions: ["./index.ts"] });
    const subagents = readJson("pi-subagents/package.json");
    assert.deepEqual(subagents.pi, { extensions: ["./index.ts"] });
    assert.deepEqual(sci.dependencies, { "@pi-extensions/pi-kit": "0.1.0" });
    assert.equal(shared.name, "@pi-extensions/pi-kit");
    assert.equal(shared.version, "0.1.0");
    assert.equal(lock.packages["pi-kit"].name, shared.name);
    assert.equal(shared.private, true);
    assert.equal(shared.pi, undefined);
    assert.equal(shared.exports["."], "./src/index.ts");
    assert.deepEqual(shared.dependencies ?? {}, {});
    assert.equal(lock.packages["node_modules/@narumitw/pi-tui-kit"], undefined);
    for (const [path, metadata] of Object.entries(lock.packages)) {
        for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
            assert.ok(
                !Object.keys(metadata[field] ?? {}).some((name) => name.startsWith("@narumitw/")),
                `${path || "root"} ${field}: third-party Pi extension dependency`,
            );
        }
    }
    assert.deepEqual(lock.packages["node_modules/@pi-extensions/pi-kit"], {
        resolved: "pi-kit",
        link: true,
    });
    assert.deepEqual(lock.packages[""].workspaces, manifest.workspaces);
    for (const workspace of manifest.workspaces.filter((name) => name !== "pi-kit")) {
        const consumer = readJson(`${workspace}/package.json`);
        assert.equal(consumer.name, workspace);
        assert.deepEqual(lock.packages[`node_modules/${consumer.name}`], {
            resolved: workspace,
            link: true,
        });
        assert.equal(consumer.dependencies[shared.name], shared.version, workspace);
        assert.equal(consumer.dependencies["@narumitw/pi-tui-kit"], undefined, workspace);
        assert.equal(lock.packages[workspace].dependencies[shared.name], shared.version, workspace);
    }
});

/** Check the published file set without installing dependencies or writing a tarball. */
function packedFiles(workspace) {
    const result = spawnSync("npm", [
        "pack",
        "--dry-run",
        "--json",
        "--ignore-scripts",
        "--offline",
        ...(workspace ? ["--workspace", workspace] : []),
    ], {
        cwd: fileURLToPath(root),
        encoding: "utf8",
        env: { ...process.env, npm_config_logs_max: "0" },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout)[0].files.map((file) => file.path);
}

const sciSources = [
    "index.ts",
    ...["bundle", "contract", "io", "project", "quality", "roles", "stages", "study"].map(
        (name) => `src/${name}.ts`,
    ),
];
const sciRolePrompts = ["writer", "visualizer", "editor"].map((name) => `agents/${name}.md`);

test("source-only shared package and root bundle pack the typed runtime closure", () => {
    const files = packedFiles("@pi-extensions/pi-kit");
    assert.ok(files.includes("src/index.ts"));
    assert.ok(files.includes("src/interaction.ts"));
    for (
        const name of [
            "types",
            "lifetime",
            "editor",
            "layout",
            "menu-components",
            "menu",
            "questionnaire",
        ]
    ) {
        assert.ok(files.includes(`src/interaction/${name}.ts`), name);
    }
    assert.ok(files.includes("LICENSE"));
    assert.ok(!files.some((path) => /\.(?:js|d\.ts)$/u.test(path)));
    assert.equal(existsSync(new URL("pi-kit/vendor/", root)), false);
    assert.equal(existsSync(new URL("pi-kit/src/chunks/", root)), false);
    // Check the published sources, not the larger set that happens to resolve in a checkout.
    const shipped = new Set(files.map((path) => new URL(`pi-kit/${path}`, root).href));
    for (const path of files.filter((path) => path.startsWith("src/"))) {
        const file = new URL(`pi-kit/${path}`, root);
        const content = readFileSync(file, "utf8");
        assert.doesNotMatch(
            content,
            /@ts-nocheck|node_modules|\/tmp\/|pi-independent-baseline/u,
            path,
        );
        for (
            const [, , specifier] of content.matchAll(
                /(?:from\s*|import\s*\(|require\s*\()(["'])([^"']+)\1/gu,
            )
        ) {
            const present = specifier.startsWith(".")
                ? shipped.has(new URL(specifier, file).href)
                : /^(?:node:|@earendil-works\/)/u.test(specifier);
            assert.ok(present, `${path}: ${specifier}`);
        }
    }
    const bundle = packedFiles();
    for (const path of files) assert.ok(bundle.includes(`pi-kit/${path}`), path);
    for (const path of manifest.pi.extensions) assert.ok(bundle.includes(path.slice(2)), path);
    for (const workspace of manifest.workspaces) {
        assert.ok(bundle.includes(`${workspace}/package.json`), workspace);
    }
    for (const path of [...sciSources, ...sciRolePrompts]) {
        assert.ok(bundle.includes(`pi-sci/${path}`), path);
    }
});

test("pi-lang-serv packs its Pi entrypoint and linked reference", () => {
    const files = packedFiles("pi-lang-serv");
    for (const path of ["index.ts", "README.md", "docs/reference.md"]) {
        assert.ok(files.includes(path), path);
    }
});

test("standalone Subagents packs its runtime and wire contract without Sci roles", () => {
    const files = packedFiles("pi-subagents");
    for (
        const path of [
            "index.ts",
            "src/role-providers.ts",
            "agents/worker.md",
            "docs/role-providers.md",
        ]
    ) {
        assert.ok(files.includes(path), path);
    }
    for (const path of sciRolePrompts) assert.ok(!files.includes(path), path);
    assert.doesNotMatch(
        readFileSync(new URL("pi-sci/src/roles.ts", root), "utf8"),
        /from\s+["'][^"']*pi-subagents/u,
    );
});

test("pi-sci packs its TypeScript extension, research modules, and workflow docs", () => {
    const files = packedFiles("pi-sci");
    assert.deepEqual(
        files.filter((path) => path === "index.ts" || path.startsWith("src/")).sort(),
        [...sciSources].sort(),
    );
    for (const path of sciRolePrompts) assert.ok(files.includes(path), path);
    for (const name of ["transfer", "quality", "verification", "workflow"]) {
        assert.ok(files.includes(`docs/${name}.md`), name);
    }
    assert.ok(files.includes("README.md"));
    assert.ok(files.includes("LICENSE"));
});
