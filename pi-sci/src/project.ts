import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { validateContract } from "./research/contract.mjs";
import {
    directory,
    inspect,
    JSON_LIMIT,
    jsonDigest,
    portablePath,
    readJson,
    schema,
} from "./research/io.mjs";
import { quality } from "./research/quality.mjs";
import { loadStudy } from "./research/study.mjs";

export type Selection = { kind: "paper"; study: string } | {
    kind: "coding";
    path: string;
    digest: string;
};

export function studyId(value: string) {
    schema("invalid-study").id(value, "study ID");
    return portablePath(value) as string;
}

export function localDirectory(cwd: string, value: string) {
    const path = portablePath(value) as string;
    let target = realpathSync(cwd);
    for (const part of path.split("/")) target = directory(join(target, part));
    return target;
}

const STUDY_STORAGE = "research-loop";
const receiptSchema = schema("invalid-receipt");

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
    const study = studyId(contract.studyId);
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
    return { study, revision: Number(contract.revision), digest };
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
            const outputs = state.result.artifacts.filter(({ id }: { id: string }) => ids.has(id));
            lines.push(
                ...outputs.slice(0, 12).map(({ path }: { path: string }) =>
                    `Output: ${result}/artifacts/${path}`
                ),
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
        ...(report.blockers.length > 20
            ? ["More blockers are available in the offline CLI quality report."]
            : []),
    ];
}
