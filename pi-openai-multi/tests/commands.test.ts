import { test } from "node:test";
import assert from "node:assert/strict";
import { completion, createExtension, ENTRY, parse } from "../index.ts";
import { Vault } from "../vault.ts";

// No auth, network, or on-disk credentials: patch only the local vault prototype,
// restoring it after each serial harness invocation.
async function harness(
    run: (h: any) => Promise<void>,
    deps: Parameters<typeof createExtension>[0] = {},
) {
    const originalList = Vault.prototype.list;
    const originalRead = Vault.prototype.read;
    const originalTransact = Vault.prototype.transact;
    const id = "87e02ee4-9219-4204-89aa-e7183bd062b7";
    const account = {
        id,
        label: "Work Team",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        credential: {
            type: "oauth",
            access: "fake",
            refresh: "fake",
            expires: 1,
            clientId: "fake",
            scopes: ["chatgpt.tokens.use.direct"],
        },
    };
    const data: any = { version: 1, deviceId: id, accounts: { [id]: account } };
    Vault.prototype.list = async () =>
        Object.values(data.accounts).map((a: any) => ({
            id: a.id,
            label: a.label,
            createdAt: a.createdAt,
            updatedAt: a.updatedAt,
            expires: a.credential.expires,
        }));
    Vault.prototype.read = async (fn: any) => fn(data);
    Vault.prototype.transact = async (fn: any) => fn(data, () => {});
    const events: Record<string, Function> = {},
        entries: any[] = [],
        notes: { text: string; kind: string }[] = [],
        flags: Record<string, unknown> = {};
    let command: any, flagName: string;
    const pi: any = {
        registerFlag: (name: string) => {
            flagName = name;
        },
        registerProvider: () => {},
        registerCommand: (name: string, c: any) => {
            assert.equal(name, "openai-accounts");
            command = c;
        },
        on: (name: string, cb: Function) => {
            events[name] = cb;
        },
        appendEntry: (type: string, value: unknown) => entries.push({ type, value }),
        getFlag: (name: string) => flags[name],
        getSettings: () => ({}),
    };
    const refreshes: unknown[] = [];
    const ctx: any = {
        modelRegistry: {
            refresh: async (options: unknown) => {
                refreshes.push(options);
            },
        },
        mode: "rpc",
        hasUI: true,
        isIdle: () => true,
        sessionManager: { getEntries: () => [] },
        ui: {
            notify: (text: string, kind: string) => notes.push({ text, kind }),
            setStatus: () => {},
            confirm: () => {
                throw Error("RPC confirmation forbidden");
            },
            custom: () => {
                throw Error("RPC login forbidden");
            },
        },
    };
    try {
        createExtension({
            runtime: (() => ({ getAuth: async () => "fake" })) as any,
            migrate: (async () => ({ rolledBack: [] })) as any,
            ...deps,
        })(pi);
        await run({
            pi,
            command,
            ctx,
            notes,
            entries,
            data,
            id,
            events,
            flags,
            refreshes,
            flagName: flagName!,
        });
    } finally {
        Vault.prototype.list = originalList;
        Vault.prototype.read = originalRead;
        Vault.prototype.transact = originalTransact;
    }
}
test("recovery notices are identical at startup and explicit move", async () =>
    harness(async (h) => {
        await h.events.session_start({}, h.ctx);
        const warning = h.notes.find((n: { text: string }) => /rolled back/.test(n.text));
        assert.ok(warning);
        h.notes.length = 0;
        h.ctx.mode = "tui";
        h.ctx.ui.confirm = async () => true;
        await h.command.handler("move-existing Native", h.ctx);
        assert.deepEqual(h.notes[0], warning);
        assert.match(h.notes[1].text, /Credential moved/);
    }, { migrate: (async () => ({ rolledBack: ["fake"] })) as any }));
test("pending login guards mutations and failed reauth preserves credential and selection", async () => {
    let finish: (value: undefined) => void = () => {};
    await harness(async (h) => {
        await h.command.handler("use \"Work Team\"", h.ctx);
        const before = structuredClone(h.data);
        h.ctx.mode = "tui";
        const pending = h.command.handler("reauth \"Work Team\"", h.ctx);
        await new Promise<void>((resolve) => setImmediate(resolve));
        for (const command of ["rename \"Work Team\" Changed", "clear", "remove \"Work Team\""]) {
            await h.command.handler(command, h.ctx);
            assert.match(h.notes.at(-1).text, /idle/);
        }
        finish(undefined);
        await pending;
        assert.deepEqual(h.data, before);
        assert.equal(h.entries.length, 1);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:.*Work Team/);
    }, {
        login: (async () =>
            new Promise<undefined>((resolve) => {
                finish = resolve;
            })) as any,
    });
});
test("session shutdown aborts pending login and prevents late credential commit", async () => {
    let finish: (value: unknown) => void = () => {};
    let signal: AbortSignal | undefined;
    await harness(async (h) => {
        const before = structuredClone(h.data);
        h.ctx.mode = "tui";
        const pending = h.command.handler("add New", h.ctx);
        await new Promise<void>((resolve) => setImmediate(resolve));
        await h.events.session_shutdown({}, h.ctx);
        assert.equal(signal?.aborted, true);
        finish(h.data.accounts[h.id].credential);
        await pending;
        assert.deepEqual(h.data, before);
        assert.equal(h.entries.length, 0);
        assert.match(h.notes.at(-1).text, /failed or was cancelled/);
    }, {
        login: (async (_ctx: unknown, _device: unknown, controller: AbortController) => {
            signal = controller.signal;
            return new Promise((resolve) => {
                finish = resolve;
            });
        }) as any,
    });
});
test("quoted and unquoted references, malformed quoting, and completions", () => {
    assert.deepEqual(parse("use \"Work Team\""), ["use", "Work Team"]);
    assert.deepEqual(parse("use abc"), ["use", "abc"]);
    assert.deepEqual(parse("rename \"a b\" \"c\\\"d\""), ["rename", "a b", "c\"d"]);
    assert.throws(() => parse("use \"unterminated"));
    assert.throws(() => parse("use \"x\"suffix"));
    assert.deepEqual(completion("use \"Wo", [{ id: "abc", label: "Work Team" }])[0], {
        value: "use \"Work Team\"",
        label: "Work Team",
    });
    assert.equal(completion("use ab", [{ id: "abc", label: "Work Team" }])[0].value, "use \"abc\"");
});
test("exact command/flag and RPC metadata management without implicit selection", async () =>
    harness(async (h) => {
        assert.equal(h.flagName, "openai-account");
        await h.command.handler("list", h.ctx);
        assert.match(h.notes.at(-1).text, /Work Team/);
        await h.command.handler("rename \"Work Team\" Personal", h.ctx);
        assert.equal(h.data.accounts[h.id].label, "Personal");
        assert.equal(h.entries.length, 0);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /No available account selected/);
        await h.command.handler("clear", h.ctx);
        assert.deepEqual(h.entries, [{ type: ENTRY, value: { version: 1, accountId: null } }]);
    }));
test("RPC login/destructive operations are refused and idle guard prevents edits", async () =>
    harness(async (h) => {
        for (
            const args of [
                "add New",
                "reauth \"Work Team\"",
                "remove \"Work Team\"",
                "move-existing Native",
            ]
        ) await h.command.handler(args, h.ctx);
        assert.equal(Object.keys(h.data.accounts).length, 1);
        assert.equal(h.entries.length, 0);
        h.ctx.isIdle = () => false;
        await h.command.handler("clear", h.ctx);
        assert.equal(h.entries.length, 0);
        assert.match(h.notes.at(-1).text, /idle/);
    }));
test("successful use refreshes availability and clear removes selection", async () =>
    harness(async (h) => {
        await h.command.handler("use \"Work Team\"", h.ctx);
        assert.deepEqual(h.entries, [{ type: ENTRY, value: { version: 1, accountId: h.id } }]);
        assert.deepEqual(h.refreshes, [{ providers: ["openai-multi"] }]);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:.*Work Team/);
        await h.command.handler("clear", h.ctx);
        assert.equal(h.refreshes.length, 2);
    }));
const refreshWarning = {
    text: "Managed model availability could not be refreshed.",
    kind: "warning",
};
test("use and clear stay committed when model refresh fails", async () =>
    harness(async (h) => {
        h.ctx.model = { provider: "openai-multi" };
        const footer: string[] = [];
        h.ctx.ui.setStatus = (_key: string, value: string) => footer.push(value);
        const entriesAtRefresh: unknown[] = [];
        h.ctx.modelRegistry.refresh = async () => {
            entriesAtRefresh.push([...h.entries]);
            throw Error("registry failure");
        };
        const before = structuredClone(h.data);
        const selection = { type: ENTRY, value: { version: 1, accountId: h.id } };
        await h.command.handler("use \"Work Team\"", h.ctx);
        assert.deepEqual(h.entries, [selection]);
        assert.deepEqual(h.notes, [refreshWarning, { text: "Account selected.", kind: "info" }]);
        assert.equal(footer.at(-1), "ChatGPT: Work Team");
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:.*Work Team/);

        h.notes.length = 0;
        await h.command.handler("clear", h.ctx);
        assert.deepEqual(h.entries, [
            selection,
            { type: ENTRY, value: { version: 1, accountId: null } },
        ]);
        assert.deepEqual(entriesAtRefresh, [[selection], h.entries]);
        assert.deepEqual(h.notes, [
            refreshWarning,
            { text: "Account selection cleared.", kind: "info" },
        ]);
        assert.match(footer.at(-1)!, /ChatGPT unavailable/);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /No available account selected/);
        assert.deepEqual(h.data, before);
    }));
test("selected removal stays committed when model refresh fails", async () =>
    harness(async (h) => {
        await h.command.handler("use \"Work Team\"", h.ctx);
        h.notes.length = 0;
        h.ctx.mode = "tui";
        h.ctx.ui.confirm = async () => true;
        let stateAtRefresh: unknown;
        h.ctx.modelRegistry.refresh = async () => {
            stateAtRefresh = { entries: [...h.entries], accounts: { ...h.data.accounts } };
            throw Error("registry failure");
        };
        await h.command.handler("remove \"Work Team\"", h.ctx);
        assert.deepEqual(h.data.accounts, {});
        assert.deepEqual(h.entries, [
            { type: ENTRY, value: { version: 1, accountId: h.id } },
            { type: ENTRY, value: { version: 1, accountId: null } },
        ]);
        assert.deepEqual(stateAtRefresh, { entries: h.entries, accounts: {} });
        assert.deepEqual(h.notes, [
            refreshWarning,
            { text: "Account removed and selection cleared.", kind: "info" },
        ]);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /No available account selected/);
    }));
test("selected removal clears live selection even when session persistence fails", async () =>
    harness(async (h) => {
        h.ctx.model = { provider: "openai-multi" };
        const footer: string[] = [];
        h.ctx.ui.setStatus = (_key: string, value: string) => footer.push(value);
        const selection = { type: ENTRY, value: { version: 1, accountId: h.id } };
        await h.command.handler("use \"Work Team\"", h.ctx);
        assert.deepEqual(h.entries, [selection]);
        assert.deepEqual(footer, ["ChatGPT: Work Team"]);
        const removed = h.data.accounts[h.id];

        h.notes.length = 0;
        h.refreshes.length = 0;
        h.ctx.mode = "tui";
        h.ctx.ui.confirm = async () => true;
        const attempted: unknown[] = [];
        h.pi.appendEntry = (type: string, value: unknown) => {
            attempted.push({ type, value });
            throw Error("session persistence failure");
        };
        await h.command.handler("remove \"Work Team\"", h.ctx);
        assert.deepEqual(h.data.accounts, {});
        assert.deepEqual(attempted, [{ type: ENTRY, value: { version: 1, accountId: null } }]);
        assert.deepEqual(h.entries, [selection]);
        assert.deepEqual(h.notes, [
            { text: "Cleared account selection could not be persisted.", kind: "warning" },
            { text: "Account removed and selection cleared.", kind: "info" },
        ]);
        assert.deepEqual(h.refreshes, [{ providers: ["openai-multi"] }]);
        assert.match(footer[1], /ChatGPT unavailable/);

        // A stale vault listing must not mask a stale live selection.
        Vault.prototype.list = async () => [{ ...removed, expires: removed.credential.expires }];
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /No available account selected/);
    }));
test("a footer failure warns without misreporting a committed rename or clear", async () =>
    harness(async (h) => {
        await h.command.handler("use \"Work Team\"", h.ctx);
        h.notes.length = 0;
        h.ctx.ui.setStatus = () => {
            throw Error("footer failure");
        };
        const warning = { text: "Managed account status could not be updated.", kind: "warning" };
        await h.command.handler("rename \"Work Team\" Personal", h.ctx);
        assert.equal(h.data.accounts[h.id].label, "Personal");
        assert.deepEqual(h.entries, [{ type: ENTRY, value: { version: 1, accountId: h.id } }]);
        assert.deepEqual(h.notes, [warning, { text: "Account renamed.", kind: "info" }]);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:.*Personal/);

        h.notes.length = 0;
        await h.command.handler("clear", h.ctx);
        assert.deepEqual(h.entries.at(-1), { type: ENTRY, value: { version: 1, accountId: null } });
        assert.deepEqual(h.notes, [warning, { text: "Account selection cleared.", kind: "info" }]);
    }));
test("use preserves the previous selection when authorization fails", async () => {
    const denied = "c59d097e-ed10-4be6-ad25-22281d6b5760";
    await harness(async (h) => {
        h.data.accounts[denied] = { ...h.data.accounts[h.id], id: denied, label: "Personal" };
        await h.command.handler("use \"Work Team\"", h.ctx);
        h.notes.length = 0;
        await h.command.handler("use Personal", h.ctx);
        assert.deepEqual(h.entries, [{ type: ENTRY, value: { version: 1, accountId: h.id } }]);
        assert.equal(h.refreshes.length, 1);
        assert.equal(h.notes.length, 1);
        assert.equal(h.notes[0].kind, "error");
        assert.match(h.notes[0].text, /Account use failed/);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:.*Work Team/);
    }, {
        runtime: ((_vault: Vault, id: string) => ({
            getAuth: async () => id === denied ? undefined : "fake",
        })) as any,
    });
});
test("startup restores physical entries, but invalid explicit flag never falls back", async () =>
    harness(async (h) => {
        h.ctx.sessionManager.getEntries =
            () => [{ type: "custom", customType: ENTRY, data: { version: 1, accountId: h.id } }];
        await h.events.session_start({}, h.ctx);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /Selected:/);
        h.flags["openai-account"] = "Missing";
        await h.events.session_start({}, h.ctx);
        await h.command.handler("status", h.ctx);
        assert.match(h.notes.at(-1).text, /No available account selected/);
        assert.equal(h.entries.length, 0);
        assert.equal(h.refreshes.length, 2);
    }));
test("invalid use and malformed commands do not persist and do not leak exceptions", async () =>
    harness(async (h) => {
        for (const args of ["use Missing", "rename", "add \"", "unknown"]) {
            await h.command.handler(args, h.ctx);
        }
        assert.equal(h.entries.length, 0);
        assert.ok(
            h.notes.every((n: { text: string; kind: string }) =>
                n.kind === "error" && /failed or was cancelled/.test(n.text)
            ),
        );
    }));
