import test from "node:test";
import { checkLayouts } from "../support/bundle-layouts.mjs";

test(
    "runtime-only install and offline SDK startup: flat and nested",
    { timeout: 360000 },
    (t) => checkLayouts(t, { runtimeOnly: true }),
);
