import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

const {
    default: extension,
    CommandController,
    graphemes,
    HelixBuffer,
    HelixEditor,
    InputDecoder,
    RegisterBank,
} = await createJiti(import.meta.url).import("../index.ts");

test("root entrypoint exports the extension and usable editor primitives", () => {
    for (const exported of [extension, HelixEditor, graphemes, InputDecoder, RegisterBank]) {
        assert.equal(typeof exported, "function");
    }
    const buffer = new HelixBuffer();
    buffer.setText("abc");
    buffer.escape();
    buffer.moveTo(0);
    const controller = new CommandController(buffer);
    assert.equal(controller.handleKey("l"), true);
    assert.equal(buffer.primary.start, 1);
});
