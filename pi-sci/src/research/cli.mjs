import { ResearchLoopError } from "./io.mjs";
import { quality } from "./quality.mjs";
import { exportContract, importBundle, initStudy, loadStudy, registerContract } from "./study.mjs";

const usage = "Usage: node cli.mjs init <study> | register <study> <approved-contract-source> | "
    + "export <study> [revision] | import <study> <bundle-directory> | status <study> | quality <study>";

function run([command, study, arg, ...rest]) {
    if (study && rest.length === 0) {
        switch (command) {
            case "init":
                if (arg === undefined) return initStudy(study);
                break;
            case "register":
                if (arg) return registerContract(study, arg);
                break;
            case "export":
                if (arg === undefined || /^[1-9]\d*$/.test(arg)) {
                    return exportContract(study, arg === undefined ? undefined : Number(arg));
                }
                break;
            case "import":
                if (arg) return importBundle(study, arg);
                break;
            case "quality":
                if (arg === undefined) return quality(study);
                break;
            case "status":
                if (arg === undefined) {
                    const { contract, digest, directory, result, resultDigest } = loadStudy(study);
                    return {
                        directory,
                        revision: contract?.revision ?? null,
                        mode: contract?.mode ?? null,
                        digest,
                        resultDigest,
                        variants: result?.variants.map(({ id, status }) => ({ id, status })) ?? [],
                    };
                }
                break;
        }
    }
    throw new ResearchLoopError("usage", usage);
}

try {
    console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
} catch (error) {
    // Rejections are reported to the caller, not written into the admitted study history.
    console.error(
        JSON.stringify({ code: error.code ?? "unexpected-error", message: error.message }),
    );
    process.exitCode = 1;
}
