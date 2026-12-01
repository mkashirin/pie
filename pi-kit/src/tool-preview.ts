import type { Theme } from "@earendil-works/pi-coding-agent";
import { type PresentationOptions, ThemedLines } from "./components.ts";
import { clipText, sanitizeDisplayText } from "./text.ts";

const states = {
    pending: ["…", "warning"],
    running: ["…", "warning"],
    succeeded: ["✓", "success"],
    failed: ["✗", "error"],
    blocked: ["⊘", "warning"],
    cancelled: ["⊘", "muted"],
} as const;

export type ToolPreviewState = keyof typeof states;
type PreviewTheme = Pick<Theme, "fg" | "bold">;

export interface ToolPreviewSpec {
    readonly title: string;
    readonly target?: string;
    /** Optional display range attached to the target, for example `:20-29`. */
    readonly range?: string;
    readonly detail?: string;
    readonly status?: { readonly kind: ToolPreviewState; readonly label?: string };
    /** Bounded proposed changes, not tool results or a verified diff. */
    readonly changes?: readonly { readonly sign: "+" | "-"; readonly text: string }[];
}

const singleLine = { multiline: false, tabs: "space", controls: "space" } as const;

function label(value: string | undefined, columns = 240): string {
    if (typeof value !== "string") return "";
    // Keep literal spaces; a partial terminal string at the input cap stays hidden.
    const clean = sanitizeDisplayText(value.slice(0, 4096), singleLine).trim();
    // Clipping may add a terminal reset. Strip it before the host applies semantic colors.
    return sanitizeDisplayText(clipText(clean, columns), singleLine);
}

/** Native-style call title and optional nested status/diff preview, without a tool shell. */
export function toolPreviewLines(spec: ToolPreviewSpec, theme: PreviewTheme): string[] {
    const title = label(spec.title, 256) || "...";
    const target = label(spec.target);
    const range = target ? label(spec.range, 48) : "";
    const detail = label(spec.detail, 160);
    const status = spec.status;
    const style = status && states[status.kind];
    let heading = style ? `${theme.fg(style[1], style[0])} ` : "";
    heading += theme.fg("toolTitle", theme.bold(title));
    if (target) heading += ` ${theme.fg("accent", target)}`;
    if (range) heading += theme.fg("warning", range);
    if (status && style) {
        heading += ` · ${theme.fg(style[1], label(status.label, 48) || status.kind)}`;
    }
    if (detail) heading += ` · ${theme.fg("muted", detail)}`;

    const changes = spec.changes?.slice(0, 4).map((change) =>
        theme.fg(
            change.sign === "+" ? "toolDiffAdded" : "toolDiffRemoved",
            `${change.sign === "+" ? "+" : "-"} ${label(change.text, 160) || "(empty)"}`,
        )
    );
    return changes?.length
        ? [heading, "", theme.fg("muted", "..."), ...changes, theme.fg("muted", "...")]
        : [heading];
}

/** No background or padding: Pi's outer tool row owns those. */
export class ToolPreview extends ThemedLines {
    constructor(spec: ToolPreviewSpec, theme: PreviewTheme, wrap?: PresentationOptions["wrap"]) {
        super(() => toolPreviewLines(spec, theme), { wrap });
    }
}
