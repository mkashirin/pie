import { test } from "node:test";
import assert from "node:assert/strict";
import {
    type Api,
    type AssistantMessage,
    clampThinkingLevel,
    createAssistantMessageEventStream,
    getSupportedThinkingLevels,
    hasApi,
    type Model,
    normalizeContext,
} from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { bridge, managedActivity, runtime } from "../bridge.ts";
import { openaiModels } from "../models.ts";
import { Vault } from "../vault.ts";

const ids = ["gpt-6.2-sol", "gpt-6.2-astra"];
const factory = (() => ({
    getAuth: () => Promise.resolve({ auth: { apiKey: "fake-oauth-token" }, source: "test" }),
})) as unknown as typeof runtime;

function beforeRelease(): Provider {
    const native = builtinProviders().find((provider) => provider.id === "openai")!;
    const models = native.getModels().filter((model) => !ids.includes(model.id));
    return { ...native, getModels: () => models };
}

function completed(model: Model<Api>) {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
        role: "assistant",
        provider: model.provider,
        model: model.id,
        api: model.api,
        timestamp: 0,
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
    };
    queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
    });
    return stream;
}

test("release models supplement an older catalog without changing its native models", () => {
    const native = beforeRelease();
    const previous = structuredClone(native.getModels());
    const catalog = openaiModels(native);
    assert.deepEqual(catalog.slice(0, previous.length), previous);
    assert.deepEqual(native.getModels(), previous);
    assert.deepEqual(catalog.slice(previous.length).map((model) => model.id), ids);
    for (const id of ids) {
        const model = catalog.find((entry) => entry.id === id)!;
        assert.equal(model.name, id === ids[0] ? "GPT-6.2 Sol" : "GPT-6.2 Astra");
        assert.equal(model.provider, "openai");
        assert.ok(hasApi(model, "openai-responses"));
        assert.equal(model.baseUrl, "https://api.openai.com/v1");
        assert.deepEqual(model.input, ["text", "image"]);
        assert.equal(model.contextWindow, 272000);
        assert.equal(model.maxTokens, 128000);
        assert.equal(model.reasoning, true);
        assert.deepEqual(getSupportedThinkingLevels(model), [
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
        ]);
        assert.equal(clampThinkingLevel(model, "off"), "low");
        assert.equal(clampThinkingLevel(model, "minimal"), "low");
        assert.equal(model.compat?.supportsToolSearch, true);
        assert.equal(model.compat?.supportsMidConvoEffort, true);
        const rates = id === ids[0]
            ? { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }
            : { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
        assert.deepEqual(model.cost, {
            ...rates,
            tiers: [{
                inputTokensAbove: 272000,
                input: rates.input * 2,
                output: rates.output * 1.5,
                cacheRead: rates.cacheRead * 2,
                cacheWrite: rates.cacheWrite * 2,
            }],
        });
    }
});

test("native release definitions win without duplicates or replacement metadata", () => {
    for (const present of [[ids[0]], [ids[1]], ids]) {
        const older = beforeRelease();
        const available = openaiModels(older).filter((model) => present.includes(model.id)).map((
            model,
        ) => ({
            ...model,
            name: "Native " + model.name,
            contextWindow: 1050000,
            cost: { input: 3, output: 4, cacheRead: 0.5, cacheWrite: 0 },
        }));
        const native = { ...older, getModels: () => [...older.getModels(), ...available] };
        const catalog = openaiModels(native);
        for (const id of ids) assert.equal(catalog.filter((model) => model.id === id).length, 1);
        for (const model of available) {
            assert.equal(catalog.find((entry) => entry.id === model.id), model);
        }
    }
});

test("both stream entrypoints delegate release IDs through the trusted native catalog", async () => {
    const seen: string[] = [];
    const native = beforeRelease();
    const spy: Provider["stream"] = (model, _context, options) => {
        assert.equal(model.provider, "openai");
        assert.equal(model.baseUrl, "https://api.openai.com/v1");
        assert.equal(options?.apiKey, "fake-oauth-token");
        assert.equal(options?.headers?.["x-pi-openai-multi-request"], undefined);
        seen.push(model.id);
        return completed(model);
    };
    const provider = bridge(new Vault("unused"), () => "selected", factory, {
        ...native,
        stream: spy,
        streamSimple: spy,
    });
    for (const id of ids) {
        const model = provider.getModels().find((entry) => entry.id === id)!;
        assert.equal(model.provider, "openai-multi");
        for (const method of ["stream", "streamSimple"] as const) {
            const result = await provider[method](model, normalizeContext({ messages: [] }))
                .result();
            assert.equal(result.stopReason, "stop");
            assert.equal(result.model, id);
            assert.equal(result.provider, "openai-multi");
        }
    }
    assert.deepEqual(seen, [ids[0], ids[0], ids[1], ids[1]]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(managedActivity(provider), 0);
});

test("release models retain selection, endpoint, unknown-ID and auth override defenses", () => {
    let calls = 0;
    const native = beforeRelease();
    const provider = bridge(new Vault("unused"), () => "selected", factory, {
        ...native,
        streamSimple: () => {
            calls++;
            throw Error("Must not reach transport");
        },
    });
    const context = normalizeContext({ messages: [] });
    for (const id of ids) {
        const model = provider.getModels().find((entry) => entry.id === id)!;
        for (
            const changes of [
                { id: "gpt-6.2-unlisted" },
                { baseUrl: "https://invalid.example" },
                { api: "openai-completions" },
                { provider: "openai" },
            ]
        ) {
            assert.throws(
                () => provider.streamSimple({ ...model, ...changes }, context),
                /overrides/,
            );
        }
        for (
            const options of [
                { apiKey: "arbitrary-token" },
                { headers: { Authorization: "Bearer arbitrary-token" } },
                { baseUrl: "https://invalid.example" },
            ]
        ) assert.throws(() => provider.streamSimple(model, context, options), /overrides/);
        const unselected = bridge(new Vault("unused"), () => undefined, factory, native);
        assert.throws(() => unselected.streamSimple(model, context), /Select an account/);
    }
    assert.equal(calls, 0);
    assert.equal(managedActivity(provider), 0);
});

test("native Responses request builder accepts both release models without a network call", async (t) => {
    let requests = 0;
    t.mock.method(globalThis, "fetch", () => {
        requests++;
        return Promise.reject(Error("Network is forbidden in this test"));
    });
    const provider = bridge(new Vault("unused"), () => "selected", factory, beforeRelease());
    for (const id of ids) {
        const model = provider.getModels().find((entry) => entry.id === id)!;
        for (const method of ["stream", "streamSimple"] as const) {
            let inspected = false;
            const result = await provider[method](model, normalizeContext({ messages: [] }), {
                ...(method === "streamSimple"
                    ? { reasoning: "high" }
                    : { reasoningEffort: "high" }),
                onPayload: (payload, hookModel) => {
                    const body = payload as { model: string; reasoning?: { effort: string } };
                    assert.equal(body.model, id);
                    assert.equal(body.reasoning?.effort, "high");
                    assert.equal(hookModel.provider, "openai-multi");
                    inspected = true;
                    throw Error("Stop after inspecting payload, before transport");
                },
            }).result();
            assert.equal(inspected, true, `${id} ${method} must build a native payload`);
            assert.equal(result.stopReason, "error");
            assert.equal(result.provider, "openai-multi");
        }
    }
    assert.equal(requests, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(managedActivity(provider), 0);
});
