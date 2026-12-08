import assert from "node:assert/strict";
import test from "node:test";
import { call, harness, report, stream } from "./helpers.mjs";

test("Designer requires Worker criteria and receives the design contract on scoped dispatch", async (t) => {
    let child;
    const h = await harness(t, {
        stream: (model, context) => {
            child = context;
            return stream(model, [call("agent_report", report())]);
        },
    });
    const task = {
        agent: "designer",
        task: "Align the email field",
        writePaths: ["EmailField.tsx"],
    };
    const rejected = await h.execute("subagents_run", { tasks: [task] });
    assert.equal(rejected.isError, true);
    assert.match(rejected.result.content[0].text, /supply acceptance/i);
    assert.equal(child, undefined);

    const acceptance = [{ id: "invalid", assertion: "An invalid email uses the error token." }];
    const dispatched = await h.execute("subagents_run", { tasks: [{ ...task, acceptance }] });
    assert.equal(dispatched.isError, false);
    const [result] = dispatched.result.details.results;
    assert.equal(result.agent, "designer");
    assert.equal(result.profile, "worker");
    assert.equal(result.status, "complete");
    assert.deepEqual(result.report, report());
    assert.deepEqual(result.acceptance, acceptance);
    const prompt = child.messages.find((m) => m.role === "system").content.replace(/\s+/g, " ");
    assert.match(prompt, /Respect assigned writePaths/);
    assert.match(prompt, /Owned writePaths: \["EmailField\.tsx"\]/);
    assert.match(prompt, /read the applicable .*DESIGN\.md.*first/i);
    assert.match(prompt, /absent or ambiguous, stop before editing UI/i);
    assert.match(prompt, /token or component is missing, propose the smallest addition/i);
    assert.match(prompt, /resume dependent work only after approval/i);
});
