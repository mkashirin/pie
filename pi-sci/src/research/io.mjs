import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const JSON_LIMIT = 256 * 1024;
export const ARTIFACT_LIMIT = 8 * 1024 * 1024;
export const BUNDLE_LIMIT = 32 * 1024 * 1024;

export class ResearchLoopError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "ResearchLoopError";
        this.code = code;
    }
}

export function requireThat(condition, code, message) {
    if (!condition) throw new ResearchLoopError(code, message);
}

export function inspect(path) {
    return lstatSync(path, { throwIfNoEntry: false });
}

export function directory(path) {
    requireThat(inspect(path)?.isDirectory(), "unsafe-path", `Not a real directory: ${path}`);
    return path;
}

export function portablePath(value) {
    const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/;
    requireThat(
        typeof value === "string" && value.length <= 240
            && value.split("/").every((part) =>
                segment.test(part) && !part.endsWith(".")
                && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
            ),
        "unsafe-path",
        `Not a portable relative path: ${
            typeof value === "string" ? value.slice(0, 240) : "(non-string)"
        }`,
    );
    return value;
}

// Read only regular files in real directories; bound the actual read, not only the stat.
export function readBytes(root, relative, limit) {
    const parts = portablePath(relative).split("/");
    let path = directory(root);
    for (const part of parts.slice(0, -1)) path = directory(join(path, part));
    return readRegularFile(join(path, parts.at(-1)), relative, limit);
}

export function readRegularFile(path, relative, limit) {
    const expected = inspect(path);
    requireThat(expected, "missing-file", `Missing file: ${relative}`);
    requireThat(expected.isFile(), "unsafe-path", `Not a regular file: ${relative}`);
    requireThat(expected.size <= limit, "size-limit", `File exceeds byte limit: ${relative}`);
    const fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
        const stat = fstatSync(fd);
        requireThat(
            stat.isFile() && stat.dev === expected.dev && stat.ino === expected.ino
                && stat.size === expected.size,
            "file-changed",
            `File changed while opening: ${relative}`,
        );
        const bytes = Buffer.alloc(stat.size + 1);
        let count = 0;
        while (count < bytes.length) {
            const read = readSync(fd, bytes, count, bytes.length - count, null);
            if (!read) break;
            count += read;
        }
        requireThat(
            count === stat.size && fstatSync(fd).mtimeMs === stat.mtimeMs,
            "file-changed",
            `File changed while reading: ${relative}`,
        );
        return bytes.subarray(0, count);
    } finally {
        closeSync(fd);
    }
}

function decimalParts(token) {
    const [, sign, whole, fraction = "", exponent = "0"] =
        /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
    const digits = (whole + fraction).replace(/^0+/, "");
    if (!digits) return ["0", 0];
    let end = digits.length;
    while (digits[end - 1] === "0") end--;
    // The shift is at most the token length. An oversized exponent cannot match a finite
    // Number's shortest decimal, even if Number(exponent) rounds or overflows.
    return [sign + digits.slice(0, end), Number(exponent) - fraction.length + digits.length - end];
}

export function matchesDecimalToken(token, value) {
    if (!Number.isFinite(value)) return false;
    const canonical = String(value);
    if (token === canonical) return true;
    const [digits, exponent] = decimalParts(token);
    const [expectedDigits, expectedExponent] = decimalParts(canonical);
    return digits === expectedDigits && exponent === expectedExponent;
}

export function parseJson(bytes, label, sourceNumbers) {
    try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), function(
            key,
            value,
            context,
        ) {
            if (typeof value !== "number") return value;
            const token = context.source;
            if (!sourceNumbers) {
                requireThat(
                    matchesDecimalToken(token, value),
                    "invalid-json",
                    `JSON number requires rounding or is nonfinite: ${label}`,
                );
            } else if (token !== String(value)) {
                // Canonical tokens are already represented exactly by the projected value.
                if (!sourceNumbers.has(this)) sourceNumbers.set(this, new Map());
                sourceNumbers.get(this).set(key, token);
            }
            return value;
        });
    } catch (error) {
        if (error instanceof ResearchLoopError) throw error;
        throw new ResearchLoopError("invalid-json", `Invalid UTF-8 JSON: ${label}`);
    }
}

export function readJson(root, relative, limit = JSON_LIMIT) {
    return parseJson(readBytes(root, relative, limit), relative);
}

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        return `{${
            Object.keys(value).sort().map((key) =>
                `${JSON.stringify(key)}:${canonical(value[key])}`
            ).join(",")
        }}`;
    }
    return JSON.stringify(value);
}

export function sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}

export function jsonDigest(value) {
    return sha256(canonical(value));
}

export function schema(code) {
    function check(condition, message) {
        requireThat(condition, code, message);
    }
    function shape(value, keys, label) {
        check(
            value !== null && typeof value === "object" && !Array.isArray(value),
            `${label}: expected an object`,
        );
        check(
            Object.keys(value).length === keys.length
                && keys.every((key) => Object.hasOwn(value, key)),
            `${label}: expected fields ${keys.join(", ")}`,
        );
    }
    function list(value, label, min = 0, max = 128) {
        check(
            Array.isArray(value) && value.length >= min && value.length <= max,
            `${label}: expected ${min}–${max} entries`,
        );
        return value;
    }
    function text(value, label) {
        check(
            typeof value === "string" && value.length <= 4000 && value.trim().length > 0,
            `${label}: expected nonempty text (at most 4000 characters)`,
        );
    }
    function id(value, label) {
        check(
            typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value),
            `${label}: expected a lowercase identifier`,
        );
    }
    function hash(value, label) {
        check(
            typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
            `${label}: expected a SHA-256 digest`,
        );
    }
    function integer(value, label, min = 1) {
        check(
            Number.isSafeInteger(value) && value >= min,
            `${label}: expected an integer >= ${min}`,
        );
    }
    function index(items, key, label) {
        const byId = new Map(items.map((item) => [item[key], item]));
        check(byId.size === items.length, `${label}: duplicate ${key}`);
        return byId;
    }
    function references(values, known, label) {
        list(values, label, 1);
        check(
            new Set(values).size === values.length && values.every((id) => known.has(id)),
            `${label}: duplicate or unknown reference`,
        );
    }
    return { check, shape, list, text, id, hash, integer, index, references };
}
