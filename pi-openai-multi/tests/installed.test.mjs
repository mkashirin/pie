import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createJiti } from 'jiti';

test('installed SDK discovery, isolated session startup and RPC status', async () => {
  const dir = await mkdtemp(resolve(import.meta.dirname, '.fixture-installed-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const { discoverAndLoadExtensions } = await import('@earendil-works/pi-coding-agent');
    const loaded = await discoverAndLoadExtensions([resolve(import.meta.dirname, '../index.ts')], dir, dir);
    assert.deepEqual(loaded.errors, []);
    const extension = loaded.extensions.find(e => e.commands.has('openai-accounts'));
    assert.ok(extension);
    const notes = [];
    const ctx = { mode: 'rpc', isIdle: () => true, modelRegistry: { refresh: async () => {} }, sessionManager: { getEntries: () => [] }, ui: { notify: text => notes.push(text), setStatus: () => {} } };
    for (const handler of extension.handlers.get('session_start') ?? []) await handler({ type: 'session_start' }, ctx);
    await extension.commands.get('openai-accounts').handler('status', ctx);
    assert.match(notes.at(-1), /No available account selected/);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Fail a stalled preflight without leaving its timeout alive after success. */
async function withinDeadline(promise, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), 2000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function drain(stream) {
  for await (const _event of stream) { /* Consume queued events before returning the result. */ }
  return stream.result();
}

test('installed ModelRuntime composes managed auth, transport and pending header guard', async () => {
  const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all');
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const jiti = createJiti(import.meta.url);
  const { bridge, managedActivity } = await jiti.import('../bridge.ts');
  const native = builtinProviders().find(p => p.id === 'openai');
  let selected = 'A';
  const calls = [];
  const provider = bridge({}, () => selected, (_vault, id) => ({ getAuth: async () => ({ auth: { apiKey: `token-${id}` }, source: 'test' }) }), {
    ...native,
    stream() { throw new Error('Expected the fake simple transport'); },
    streamSimple(model, _context, options) {
      calls.push({ model, options });
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message: { role: 'assistant', provider: 'openai', model: model.id, api: model.api, content: [], timestamp: 0, stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } }); stream.end(); });
      return stream;
    },
  });
  const registry = await ModelRuntime.create({ credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} }, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  registry.registerNativeProvider(provider);
  for (const id of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
    const model = registry.getModel('openai-multi', id);
    assert.ok(model, id);
    selected = 'A';
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let stream, result;
    try {
      stream = registry.streamSimple(model, { messages: [] }, {
        transformHeaders: async headers => {
          entered.resolve();
          await release.promise;
          return { ...headers, 'x-safe': 'yes' };
        },
      });
      await withinDeadline(entered.promise, `${id} header preflight`);
      assert.ok(managedActivity(provider) > 0);
      selected = 'B';
    } finally {
      release.resolve();
      if (stream) result = await withinDeadline(drain(stream), `${id} stream to finish`);
    }
    assert.equal(calls.length, 1, id);
    const call = calls.pop();
    assert.equal(call.model.id, id);
    assert.equal(call.model.provider, 'openai');
    assert.equal(call.options.apiKey, 'token-A');
    assert.equal(call.options.headers['x-safe'], 'yes');
    assert.ok(!Object.keys(call.options.headers).some(key => key.toLowerCase() === 'x-pi-openai-multi-request'));
    assert.equal(result.stopReason, 'stop');
    assert.equal(result.provider, 'openai-multi');
    assert.equal(result.model, id);
    assert.equal(managedActivity(provider), 0);
  }

  // Two host preflights with the very same native token own independent guards.
  const model = registry.getModel('openai-multi', 'gpt-6.2-sol');
  selected = 'A';
  const first = new AbortController();
  const bothEntered = Promise.withResolvers();
  const releaseBoth = Promise.withResolvers();
  let waiting = 0;
  const hook = async headers => {
    if (++waiting === 2) bothEntered.resolve();
    await releaseBoth.promise;
    return headers;
  };
  const streams = [];
  let results;
  try {
    streams.push(registry.streamSimple(model, { messages: [] }, { signal: first.signal, transformHeaders: hook }));
    streams.push(registry.streamSimple(model, { messages: [] }, { transformHeaders: hook }));
    await withinDeadline(bothEntered.promise, 'both overlapping header preflights');
    assert.equal(managedActivity(provider), 2);
    first.abort();
    assert.equal(managedActivity(provider), 1);
  } finally {
    releaseBoth.resolve();
    results = await withinDeadline(Promise.all(streams.map(drain)), 'overlapping streams to finish');
  }
  assert.notEqual(results[0].stopReason, 'stop');
  assert.equal(results[1].stopReason, 'stop');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.apiKey, 'token-A');
  assert.equal(managedActivity(provider), 0);

  const auth = await provider.auth.apiKey.resolve({});
  selected = 'B';
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 30001;
    assert.throws(() => provider.streamSimple(model, { messages: [] }, { ...auth.auth }), /overrides/);
  } finally { Date.now = originalNow; }
  assert.equal(managedActivity(provider), 0);
  assert.throws(() => provider.streamSimple(model, { messages: [] }, { ...auth.auth }), /overrides/);
  assert.throws(() => provider.streamSimple(model, { messages: [] }, { apiKey: 'token-A' }), /overrides/);

  const consumed = await provider.auth.apiKey.resolve({});
  await withinDeadline(drain(provider.streamSimple(model, { messages: [] }, { ...consumed.auth })), 'consumed lease stream to finish');
  assert.throws(() => provider.streamSimple(model, { messages: [] }, { ...consumed.auth }), /overrides/);
  const modified = await provider.auth.apiKey.resolve({});
  assert.throws(() => provider.streamSimple(model, { messages: [] }, { ...modified.auth, apiKey: 'wrong' }), /overrides/);
  assert.equal(managedActivity(provider), 0);
  const shadowed = await provider.auth.apiKey.resolve({});
  assert.throws(() => provider.streamSimple({ ...model, headers: { 'X-Pi-OpenAI-Multi-Request': 'forged' } }, { messages: [] }, { ...shadowed.auth }), /overrides/);
  assert.equal(managedActivity(provider), 0);
});
