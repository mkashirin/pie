import test from "node:test";
import { checkLayouts } from "./support/bundle-layouts.mjs";

test(
    "bundle discovery and offline SDK startup: flat and nested",
    { timeout: 180000 },
    (t) => checkLayouts(t, { runtimeOnly: false }),
);
