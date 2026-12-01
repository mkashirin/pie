import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";

// Release metadata checked against OpenAI model docs and pi.dev's OpenAI catalog, 2026-11-17.
// Keep Pi's conservative context limit; prefer native definitions once the host includes them.
const releaseModels: Model<"openai-responses">[] = [
    {
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        cost: {
            input: 2,
            output: 10,
            cacheRead: 0.1,
            cacheWrite: 2.5,
            tiers: [{
                inputTokensAbove: 272000,
                input: 4,
                output: 15,
                cacheRead: 0.2,
                cacheWrite: 5,
            }],
        },
    },
    {
        id: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        cost: {
            input: 8,
            output: 40,
            cacheRead: 0.4,
            cacheWrite: 10,
            tiers: [{
                inputTokensAbove: 272000,
                input: 16,
                output: 60,
                cacheRead: 0.8,
                cacheWrite: 20,
            }],
        },
    },
].map((definition) => ({
    ...definition,
    type: "chat",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 272000,
    maxTokens: 128000,
    thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
    },
    compat: {
        supportsStrictMode: true,
        supportsOpenAIGrammarTools: true,
        supportsAdditionalTools: true,
        supportsToolSearch: true,
        supportsMidConvoSystemMessages: true,
        supportsExplicitPromptCacheMode: true,
        supportsMidConvoEffort: true,
    },
    inputLimits: {
        maxRequestBytes: 536870912,
        images: {
            maxPerRequest: 1500,
            resize: {
                maxWidth: 2000,
                maxHeight: 2000,
                maxBytes: 4718592,
                jpegQuality: 80,
            },
        },
    },
}));

export function openaiModels(native: Provider): Model<Api>[] {
    const models = native.getModels();
    return [
        ...models,
        ...releaseModels.filter((model) => !models.some((entry) => entry.id === model.id)),
    ];
}
