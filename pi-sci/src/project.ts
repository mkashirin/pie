import { realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { validateContract } from "./contract.ts";
import {
    directory,
    inspect,
    JSON_LIMIT,
    jsonDigest,
    portablePath,
    readJson,
    type ResearchSchema,
    schema,
} from "./io.ts";
import { quality } from "./quality.ts";
import { loadStudy, STUDY_STORAGE, validateStudyId } from "./study.ts";

export type Selection = { kind: "paper"; study: string } | {
    kind: "coding";
    path: string;
    digest: string;
};

export function localDirectory(cwd: string, value: string) {
    const path = portablePath(value);
    let target = realpathSync(cwd);
    for (const part of path.split("/")) target = directory(join(target, part));
    return target;
}

const receiptSchema: ResearchSchema = schema("invalid-receipt");

export function readReceipt(cwd: string, path: string, expected?: string) {
    const root = realpathSync(cwd);
    const receipt = readJson(root, path, JSON_LIMIT + 128);
    receiptSchema.shape(receipt, ["contract", "digest"], "coding receipt");
    const contract = validateContract(receipt.contract);
    const digest = jsonDigest(contract);
    receiptSchema.check(receipt.digest === digest, "Coding receipt digest mismatch");
    receiptSchema.check(
        expected === undefined || digest === expected,
        "Selected receipt changed; review and attach it again",
    );
    const study = validateStudyId(contract.studyId);
    // readJson validated a portable, symlink-free path below the canonical cwd. Check only
    // its ancestors in the trusted, quiescent workspace; this is not a filesystem sandbox.
    for (let workspace = dirname(join(root, path));; workspace = dirname(workspace)) {
        receiptSchema.check(
            basename(workspace).toLowerCase() !== STUDY_STORAGE,
            "Carry the receipt into a separate coding workspace, outside paper study storage",
        );
        const storagePath = join(workspace, STUDY_STORAGE);
        const storage = inspect(storagePath);
        const hasLocalStudy = storage?.isDirectory()
            ? Boolean(inspect(join(storagePath, study)))
            : workspace === root && storage !== undefined;
        receiptSchema.check(
            !hasLocalStudy,
            "Carry the receipt into a separate coding workspace without this local paper study",
        );
        if (dirname(workspace) === workspace) break;
    }
    return { study, revision: contract.revision, digest };
}

export const studyPath = (study: string) => `${STUDY_STORAGE}/${study}`;
export const contractPath = (root: string, revision: number) =>
    `${root}/contracts/${revision}/contract.json`;
export const resultPath = (root: string, revision: number) => `${root}/results/${revision}`;

export function paperStatus(study: string, cwd: string) {
    const state = loadStudy(study, { cwd });
    const root = studyPath(study);
    const lines = [`Paper study: ${study} (${root})`];
    if (state.contract) {
        const revision = state.contract.revision;
        lines.push(
            `Registered revision ${revision} (${state.contract.mode}) · ${state.digest}`,
            `Frozen envelope: ${contractPath(root, revision)}`,
        );
        if (state.result) {
            const result = resultPath(root, revision);
            lines.push(
                `Usable result: verified import · ${state.resultDigest}`,
                `Result envelope: ${result}/result.json`,
                `Artifact directory: ${result}/artifacts`,
            );
            const ids = new Set(state.result.run.outputArtifactIds);
            const outputs = state.result.artifacts.filter(({ id }) => ids.has(id));
            lines.push(
                ...outputs.slice(0, 12).map(({ path }) => `Output: ${result}/artifacts/${path}`),
            );
            if (outputs.length > 12) {
                lines.push(`${outputs.length - 12} more outputs in the result envelope`);
            }
        }
    } else lines.push("No registered contract");
    if (!state.result) lines.push("Usable result: none for the current revision");
    lines.push(`Draft / review locations: ${root}/draft.md · ${root}/quality.json`);
    return lines;
}

export function saveQualityReport(study: string, cwd: string, destination: string) {
    const path = portablePath(destination);
    if (path.split("/", 1)[0].toLowerCase() === STUDY_STORAGE) {
        throw new Error("Save the quality report outside research-loop study storage");
    }
    const parent = dirname(path);
    const target = parent === "." ? realpathSync(cwd) : localDirectory(cwd, parent);
    const report = quality(study, { cwd });
    writeFileSync(join(target, basename(path)), `${JSON.stringify(report, null, 2)}\n`, {
        flag: "wx",
    });
    return [`Quality: ${report.status} · full report: ${path}`];
}

export function qualityStatus(study: string, cwd: string) {
    const report = quality(study, { cwd });
    const currentCount = (items: { current: boolean }[]) =>
        `${items.filter(({ current }) => current).length}/${items.length}`;
    return [
        `Quality: ${report.status} · revision ${report.revision ?? "none"}`,
        `Current checks: ${currentCount(report.assertions)} listed assertions, ${
            currentCount(report.structure)
        } structure, ${currentCount(report.figures)} figures`,
        `Variants: ${
            Object.entries(report.variantCounts).map(([label, count]) => `${label} ${count}`).join(
                " · ",
            )
        }`,
        `Blockers: ${report.blockers.length}`,
        ...report.blockers.slice(0, 20).map((blocker) => `- ${blocker}`),
        "Full report: /sci quality --report <new-report.json>",
    ];
}
