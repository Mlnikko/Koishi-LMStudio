'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Config, createClient } = require('..');
const { LMStudioClient } = require('../lib/chat.cjs');
const { LIMITS } = require('../lib/limits.cjs');
const { parseSkill, skillContext } = require('../lib/skills.cjs');
const { Presets } = require('../lib/presets.cjs');
const { visionPng } = require('./vision-fixture.cjs');

async function fixture(t, handler, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmstudio-test-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    requests.push({ url: req.url, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/models') {
      return res.end(JSON.stringify({
        models: [{
          key: 'local-chat',
          loaded_instances: [{ id: 'loaded-alias' }],
          capabilities: { vision: options.vision !== false },
        }],
      }));
    }
    if (handler) return handler(req, res, body);
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: [{ id: 'local-chat' }, { id: 'text-embedding-nomic' }] }));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '本地回复' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const client = new LMStudioClient({ root, baseUrl, model: 'local-chat', ...options });
  const req = (overrides = {}) => ({
    conversation: ['alice', 'topic-1'],
    input: '记住暗号 8427',
    ...overrides,
  });
  return { root, baseUrl, requests, client, req };
}

const chats = requests => requests.filter(r => r.url === '/v1/chat/completions');

function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { open, promise };
}

test('standalone clients enforce Koishi numeric limits and validate request timeouts before discovery', async t => {
  const defaults = Config({});
  for (const [key, [min, max, fallback]] of Object.entries(LIMITS)) {
    assert.equal(defaults[key], fallback, key);
    for (const value of [min, max]) {
      assert.doesNotThrow(() => createClient({ [key]: value }));
    }
    for (const value of [min - 1, max + 1, min + 0.5, NaN, '10', null]) {
      assert.throws(() => createClient({ [key]: value }), { code: 'lmstudio_config', message: new RegExp(key) });
    }
  }

  const { client, req, requests } = await fixture(t, null, { model: '' });
  for (const timeoutMs of [0, 1.5, 2147483648, Infinity, '1000', null]) {
    await assert.rejects(client.chat(req({ timeoutMs })), { code: 'lmstudio_config', message: /timeoutMs/ });
  }
  assert.equal(requests.length, 0);
  // Replay avoids relying on a one-millisecond round trip to the fixture.
  const turn = req({ model: 'local-chat', id: 'first' });
  const reply = await client.chat(turn);
  assert.deepEqual(await client.chat({ ...turn, timeoutMs: 1 }), reply);
});

test('plain text without presets or skills must fit the local context budget', async t => {
  const { client, req, requests } = await fixture(t, null, { historyChars: 1500 });
  await assert.rejects(client.chat(req({ input: 'x'.repeat(1800) })), err => err.code === 'lmstudio_context');
  assert.equal(requests.length, 0);
  await client.chat(req({ input: 'x'.repeat(1500) }));
  assert.equal(chats(requests).length, 1);
});

test('model selection excludes embeddings, validates requested models, and requires choice when ambiguous', async t => {
  const { client } = await fixture(t, null, { model: '' });
  assert.equal(await client.resolveModel(), 'local-chat');
  await assert.rejects(client.resolveModel('missing'), /未提供聊天模型/);
  client.api.models = async () => ['a', 'b'];
  await assert.rejects(client.resolveModel(), /指定.*模型编号/);
  assert.equal(await client.resolveModel('b'), 'b');
  client.api.models = async () => [];
  await assert.rejects(client.resolveModel(), /尚无聊天模型/);
});

test('stateless chat works without root and memory guardrail rejection saves nothing', async t => {
  const { baseUrl, requests } = await fixture(t);
  const stateless = new LMStudioClient({ baseUrl });
  const reply = await stateless.chat({ input: '你好' });
  assert.deepEqual(reply, { text: '本地回复', truncated: false, model: 'local-chat' });
  assert.equal(chats(requests).length, 1);

  const oom = await fixture(t, (_req, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { message: 'Failed to load model: insufficient system resources; requires 28.99 GB of memory' } }));
  });
  await assert.rejects(oom.client.chat(oom.req()), err => err.code === 'lmstudio_memory' && /内存不足/.test(err.message));
  assert.equal(oom.client.history.load([oom.baseUrl, ['alice', 'topic-1'], 'local-chat']).turns.length, 0);
});

test('history persists across restart, isolates conversations/models, replays idempotent IDs, and clears cleanly', async t => {
  const { root, baseUrl, client, requests, req } = await fixture(t, null, { apiKey: 'local-secret' });
  const first = await client.chat(req({ id: 'msg-1' }));
  assert.deepEqual(first, { text: '本地回复', truncated: false, model: 'local-chat' });

  const { file } = client.history.location([baseUrl, req().conversation, first.model]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved.turns[0], 'input'), false);
  // Older v1 records stored a redundant text segment next to the user string.
  saved.turns[0].input = [{ type: 'text', text: saved.turns[0].user }];
  fs.writeFileSync(file, JSON.stringify(saved));

  const rebooted = new LMStudioClient({ root, baseUrl, apiKey: 'local-secret', model: 'local-chat' });
  await rebooted.chat(req({ id: 'msg-2', input: '暗号是什么？' }));
  assert.deepEqual(chats(requests)[1].body.messages, [
    { role: 'user', content: '记住暗号 8427' },
    { role: 'assistant', content: '本地回复' },
    { role: 'user', content: '暗号是什么？' },
  ]);
  assert.equal(requests[0].headers.authorization, 'Bearer local-secret');

  for (const overrides of [
    { conversation: ['bob', 'topic-1'] },
    { conversation: ['alice', 'topic-2'] },
    { model: 'other-model' },
  ]) {
    await rebooted.chat(req(overrides));
    assert.equal(chats(requests).at(-1).body.messages.length, 1);
  }

  const beforeReplay = requests.length;
  const replayed = await rebooted.chat(req({ id: 'msg-1' }));
  assert.equal(requests.length, beforeReplay, 'committed turn ID must replay without regenerating');
  assert.equal(replayed.text, '本地回复');

  rebooted.clearHistory(['alice', 'topic-1'], 'local-chat');
  await rebooted.chat(req({ id: 'msg-3', input: '清空后的新消息' }));
  assert.equal(chats(requests).at(-1).body.messages.length, 1);
});

test('reusing a nested conversation key cannot redirect reads or writes during model discovery or queuing', async t => {
  const { client, req, requests } = await fixture(t, null, { model: '' });
  const key = user => ['plugin', { user, topic: [1, null, true] }];
  for (const model of ['local-chat', undefined]) {
    const conversation = key('alice');
    await client.chat(req({ conversation: key('bob'), model, input: 'B1' }));
    const first = client.chat(req({ conversation, model, input: 'A1' }));
    conversation[1].user = 'bob';
    await first;
    await client.chat(req({ conversation: key('alice'), model, input: 'A2' }));
    await client.chat(req({ conversation, model, input: 'B2' }));
    assert.deepEqual(chats(requests).slice(-4).map(r => r.body.messages.map(m => m.content)), [
      ['B1'], ['A1'], ['A1', '本地回复', 'A2'], ['B1', '本地回复', 'B2'],
    ]);
    client.clearHistory(key('alice'));
    client.clearHistory(key('bob'));
  }
});

test('invalid JSON conversation keys cannot query or clear the history of a valid null key', async t => {
  const { client, req, requests } = await fixture(t, null, { model: '' });
  const conversation = ['plugin', null];
  await client.chat(req({ conversation, input: '第一轮' }));
  const before = requests.length;
  const cycle = [];
  cycle.push(cycle);
  const error = { code: 'lmstudio_input', message: /conversation/ };
  for (const part of [undefined, NaN, Infinity, -Infinity, Symbol(), () => {}, 1n, { user: undefined }, Array(1), cycle]) {
    const invalid = ['plugin', part];
    await assert.rejects(client.chat(req({ conversation: invalid })), error);
    assert.throws(() => client.clearHistory(invalid), error);
  }
  assert.equal(requests.length, before);
  await client.chat(req({ conversation, input: '第二轮' }));
  assert.deepEqual(chats(requests).at(-1).body.messages.map(m => m.content), ['第一轮', '本地回复', '第二轮']);
});

test('clearHistory scopes explicit and configured models and clears every persisted model in auto mode', async t => {
  const { root, baseUrl, client, req } = await fixture(t, null, { model: '' });
  const topic = req().conversation;
  const sibling = ['bob', 'topic-1'];
  const location = (model, conversation = topic) => client.history.location([baseUrl, conversation, model]);
  const selected = (await client.chat(req())).model;
  const selectedFile = location(selected).file;
  const otherFile = location('other-model').file;
  await client.chat(req({ model: 'other-model' }));
  await client.chat(req({ conversation: sibling }));

  const configured = new LMStudioClient({ root, baseUrl, model: selected });
  configured.clearHistory(topic, 'other-model');
  assert.equal(fs.existsSync(selectedFile), true);
  assert.equal(fs.existsSync(otherFile), false);

  await client.chat(req({ model: 'other-model' }));
  configured.clearHistory(topic);
  assert.equal(fs.existsSync(selectedFile), false);
  assert.equal(fs.existsSync(otherFile), true);

  const image = { type: 'image', bytes: visionPng({ width: 16, height: 16 }) };
  await client.chat(req({ input: [image] }));
  // Run in a fresh process so cleanup cannot rely on a process-wide model registry.
  execFileSync(process.execPath, ['-e', `
    const { LMStudioClient } = require('./lib/chat.cjs');
    const [root, baseUrl, topic] = process.argv.slice(1);
    new LMStudioClient({ root, baseUrl }).clearHistory(JSON.parse(topic));
  `, root, baseUrl, JSON.stringify(topic)], { cwd: path.join(__dirname, '..') });
  assert.equal(fs.existsSync(selectedFile), false);
  assert.equal(fs.existsSync(location(selected).assets), false);
  assert.equal(fs.existsSync(otherFile), false);
  assert.equal(fs.existsSync(location(selected, sibling).file), true);
});

test('a failed image cleanup hides old turns and can be retried without a model', async t => {
  const { root, baseUrl, client, req } = await fixture(t);
  const { conversation } = req();
  const bytes = visionPng({ width: 16, height: 16 });
  const { model } = await client.chat(req({ input: [{ type: 'image', bytes }] }));
  const identity = [baseUrl, conversation, model];
  const { assets } = client.history.location(identity);
  const remove = fs.rmSync;
  const blocked = t.mock.method(fs, 'rmSync', (file, options) => {
    if (file === assets) throw Object.assign(Error('image directory is busy'), { code: 'EACCES' });
    return remove(file, options);
  });
  assert.throws(() => client.clearHistory(conversation), { code: 'EACCES' });
  blocked.mock.restore();
  assert.deepEqual(client.history.load(identity).turns, []);
  assert.equal(fs.readdirSync(assets).length, 1);

  new LMStudioClient({ root, baseUrl }).clearHistory(conversation);
  assert.deepEqual(fs.readdirSync(path.dirname(assets)), []);
});

test('history budget drops whole pairs by turns and char limits', async t => {
  const { client, requests, req } = await fixture(t, null, { historyTurns: 1 });
  await client.chat(req({ input: '第一轮' }));
  await client.chat(req({ input: '第二轮' }));
  await client.chat(req({ input: '第三轮' }));
  assert.deepEqual(chats(requests).at(-1).body.messages.map(m => m.content), ['第二轮', '本地回复', '第三轮']);

  client.history.historyChars = 4;
  await client.chat(req({ input: '短消息!' }));
  assert.equal(chats(requests).at(-1).body.messages.length, 1);
});

test('multimodal budgets count exactly the text segments sent, including whitespace in stored turns', async t => {
  const { client, requests, req } = await fixture(t, null, { historyChars: 1500 });
  const image = { type: 'image', bytes: visionPng({ width: 16, height: 16 }) };
  const input = [{ type: 'text', text: ' '.repeat(1492) + 'A' }, image, { type: 'text', text: 'BC' }];
  await assert.rejects(client.chat(req({ input, system: '123456' })), { code: 'lmstudio_context' });
  assert.equal(requests.length, 0);
  await client.chat(req({ input, system: '12345' }));
  assert.equal(chats(requests)[0].body.messages.at(-1).content[0].text, input[0].text);

  // The stored 1495 characters and four-character answer leave room for just one more character.
  await client.chat(req({ input: '继续' }));
  assert.deepEqual(chats(requests)[1].body.messages, [{ role: 'user', content: '继续' }]);

  // Unlike plain text, separate multimodal segments have no implicit newline.
  await client.chat(req({ input: [{ type: 'text', text: 'x'.repeat(1499) }, image, { type: 'text', text: 'y' }] }));
  assert.equal(chats(requests)[2].body.messages.length, 1);
});

test('cancellation and timeout leave no committed history and never auto-retry', async t => {
  let reached;
  const started = new Promise(resolve => { reached = resolve; });
  const { baseUrl, client, req, requests } = await fixture(t, () => reached());
  const controller = new AbortController();
  const running = client.chat(req({ signal: controller.signal }));
  await started;
  controller.abort();
  await assert.rejects(running, err => err.code === 'cancelled');
  assert.equal(fs.existsSync(client.history.location([baseUrl, ['alice', 'topic-1'], 'local-chat']).file), false);

  await assert.rejects(client.chat(req({ timeoutMs: 25 })), err => err.code === 'timeout');
  assert.ok(requests.length >= 1 && requests.length <= 2);
  assert.equal(fs.existsSync(client.history.location([baseUrl, ['alice', 'topic-1'], 'local-chat']).file), false);
});

test('HTTP/auth/empty/oversized/stream errors and non-JSON 502 produce domain errors', async t => {
  let mode = 'auth-json';
  const { client, req } = await fixture(t, (httpReq, res) => {
    if (httpReq.url === '/v1/models') {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain');
      return res.end('Bad Gateway');
    }
    if (mode === 'auth-json') { res.statusCode = 401; return res.end('{"error":{"message":"unauthorized"}}'); }
    if (mode === 'auth-html') { res.statusCode = 401; return res.end('<html>auth required</html>'); }
    if (mode === 'http') { res.statusCode = 400; return res.end('{"error":{"message":"context window exceeded"}}'); }
    if (mode === 'empty') return res.end('{"choices":[{"message":{"content":""}}]}');
    if (mode === 'large') return res.end(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(1024 * 1024 + 32) } }] }));
    res.socket.destroy();
  });

  await assert.rejects(client.models(), err => err.code === 'lmstudio_protocol' && /HTTP 502/.test(err.message));
  await assert.rejects(client.chat(req()), err => err.code === 'lmstudio_auth' && /apiKey/.test(err.message));
  mode = 'auth-html';
  await assert.rejects(client.chat(req()), err => err.code === 'lmstudio_auth');
  mode = 'http';
  await assert.rejects(client.chat(req()), /context window exceeded/);
  mode = 'empty';
  await assert.rejects(client.chat(req()), err => err.code === 'empty_reply');
  mode = 'large';
  await assert.rejects(client.chat(req()), err => err.code === 'lmstudio_reply_large');
  mode = 'reset';
  await assert.rejects(client.chat(req()), err => err.code === 'lmstudio_offline');
});

test('length-limited responses disclose truncation and check reply size before committing history', async t => {
  let content = '半段回复';
  const { baseUrl, client, req } = await fixture(t, (_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'length' }] }));
  });
  const reply = await client.chat(req({ conversation: ['alice', 'trunc-1'] }));
  assert.equal(reply.truncated, true);
  assert.match(reply.text, /生成上限/);

  content = 'a'.repeat(65530);
  await assert.rejects(client.chat(req({ conversation: ['alice', 'trunc-2'] })), err => err.code === 'reply_too_large');
  assert.equal(fs.existsSync(client.history.location([baseUrl, ['alice', 'trunc-2'], 'local-chat']).file), false);

  await assert.rejects(client.chat(req({ input: '   ' })), err => err.code === 'lmstudio_input');
});

test('truncated replies expose raw content and replay the original hint across preset changes', async t => {
  const { root, baseUrl, client, requests, req } = await fixture(t, (_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: '原始文本' }, finish_reason: 'length' }] }));
  });
  const capped = { request: { max_tokens: 64 } };
  const first = await client.chat(req({ id: 'uncapped' }));
  const second = await client.chat(req({ id: 'capped', preset: capped }));
  assert.equal(first.rawText, '原始文本');
  assert.equal(second.rawText, '原始文本');
  assert.doesNotMatch(first.text, /预设/);
  assert.match(second.text, /预设/);
  assert.equal(chats(requests)[1].body.messages[1].content, first.rawText);

  const peer = createClient({ root, baseUrl, model: 'local-chat' });
  assert.deepEqual(await peer.chat(req({ id: 'uncapped', preset: capped })), first);
  assert.deepEqual(await peer.chat(req({ id: 'capped' })), second);
  assert.equal(requests.length, 2);
});

test('presets and skills pin system prompt, apply sampling params, and reserve context budget', async t => {
  const { root, baseUrl, client, req, requests } = await fixture(t, null, { historyChars: 1500, maxTokens: 1024 });
  const presets = new Presets(path.join(root, 'presets'));
  fs.writeFileSync(path.join(presets.dir, 'role.md'), '保持角色口吻');
  const preset = { ...presets.read('role'), request: { temperature: 0.5, max_tokens: 4096 } };
  const skill = parseSkill('---\nname: summarize\ndescription: 整理材料\n---\n保留事实与数值。', 'summarize');
  const expectedSystem = preset.prompt + '\n\n' + skillContext(skill);

  const img = visionPng({ width: 32, height: 32 });
  await client.chat(req({ input: [{ type: 'image', bytes: img }], preset, skill }));
  assert.equal(chats(requests)[0].body.messages[0].content, expectedSystem);
  assert.equal(chats(requests)[0].body.messages[1].content[0].type, 'image_url');
  assert.equal(chats(requests)[0].body.temperature, 0.5);
  assert.equal(chats(requests)[0].body.max_tokens, 1024, 'preset max_tokens must be capped by client maxTokens');

  const rebooted = new LMStudioClient({ root, baseUrl, model: 'local-chat', historyChars: 1500 });
  await rebooted.chat(req({ input: '接着原图说', preset, skill }));
  const messages = chats(requests).at(-1).body.messages;
  assert.equal(messages[0].content, expectedSystem);
  assert.equal(messages.at(-1).content, '接着原图说');
  assert.equal(messages.filter(m => m.role === 'system').length, 1);

  const before = requests.length;
  await assert.rejects(
    client.chat(req({ input: 'x'.repeat(1501 - expectedSystem.length), preset, skill })),
    err => err.code === 'lmstudio_context',
  );
  assert.equal(requests.length, before);
});

test('multimodal history preserves order and pixels, caches within a request, checks vision, and prunes assets', async t => {
  const { root, baseUrl, client, req, requests } = await fixture(t);
  const left = visionPng({ width: 64, height: 40, variant: 0 });
  const right = visionPng({ width: 64, height: 40, variant: 1 });
  await client.chat(req({
    input: [
      { type: 'text', text: '左图' }, { type: 'image', bytes: left },
      { type: 'text', text: '右图' }, { type: 'image', bytes: right },
      { type: 'text', text: '比较它们' },
    ],
  }));
  const payload = chats(requests)[0].body.messages[0].content;
  assert.deepEqual(payload.map(s => s.type), ['text', 'image_url', 'text', 'image_url', 'text']);
  assert.deepEqual(
    payload.filter(s => s.type === 'image_url').map(s => Buffer.from(s.image_url.url.split(',')[1], 'base64')),
    [left, right],
  );

  const saved = client.history.load([baseUrl, ['alice', 'topic-1'], 'local-chat']);
  assert.doesNotMatch(fs.readFileSync(saved.file, 'utf8'), /base64/);
  assert.equal(fs.readdirSync(saved.assets).length, 2);

  // Send same image twice in history and verify single disk read per request & vision capability cache.
  await client.chat(req({ input: [{ type: 'image', bytes: left }] }));
  const readSpy = t.mock.method(client.history, 'readAsset');
  await client.chat(req({ input: '再描述一次' }));
  assert.equal(readSpy.mock.calls.length, 2, 'unique assets are read once each per request');
  assert.equal(requests.filter(r => r.url === '/api/v1/models').length, 1, 'positive vision capability is cached');

  // Tampering, missing asset, and symlink detection.
  const firstAsset = path.join(saved.assets, saved.turns[0].input[1].asset);
  fs.writeFileSync(firstAsset, right);
  await assert.rejects(client.chat(req({ input: 'tampered' })), /校验失败/);
  fs.unlinkSync(firstAsset);
  await assert.rejects(client.chat(req({ input: 'missing' })), /文件缺失/);
  const decoy = path.join(root, 'decoy.png');
  fs.writeFileSync(decoy, left);
  fs.symlinkSync(decoy, firstAsset);
  await assert.rejects(client.chat(req({ input: 'symlink' })), /文件无效/);

  // Loaded model alias + vision rejection.
  const noVision = await fixture(t, null, { vision: false });
  await assert.rejects(noVision.client.chat(noVision.req({ input: [{ type: 'image', bytes: left }] })), /不支持图片/);
  assert.equal(chats(noVision.requests).length, 0);

  const aliasFixture = await fixture(t);
  await aliasFixture.client.chat(aliasFixture.req({ model: 'loaded-alias', input: [{ type: 'image', bytes: left }] }));
  assert.equal(chats(aliasFixture.requests)[0].body.model, 'loaded-alias');

  // Budget pruning cleans unreferenced assets.
  const tight = await fixture(t, null, { historyImages: 1 });
  await tight.client.chat(tight.req({ input: [{ type: 'image', bytes: left }] }));
  const tightStore = tight.client.history.load([tight.baseUrl, ['alice', 'topic-1'], 'local-chat']);
  const oldAsset = fs.readdirSync(tightStore.assets)[0];
  await tight.client.chat(tight.req({ input: [{ type: 'text', text: '新图' }, { type: 'image', bytes: right }] }));
  assert.equal(chats(tight.requests)[1].body.messages.length, 1);
  assert.equal(fs.existsSync(path.join(tightStore.assets, oldAsset)), false);
  await assert.rejects(
    tight.client.chat(tight.req({ input: [{ type: 'image', bytes: left }, { type: 'image', bytes: right }] })),
    /图片超过/,
  );
});

test('queued cancellation preserves order across clients and corrupt histories fail safely', { timeout: 5000 }, async t => {
  let count = 0;
  const firstEntered = gate();
  const finishFirst = gate();
  const { root, baseUrl, req, requests } = await fixture(t, (_req, res) => {
    const idx = ++count;
    if (idx === 1) {
      firstEntered.open();
      return finishFirst.promise.then(() => res.end(JSON.stringify({ choices: [{ message: { content: '回复1' }, finish_reason: 'stop' }] })));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: `回复${idx}` }, finish_reason: 'stop' }] }));
  });

  const parent = path.join(root, 'store');
  const alias = path.join(root, 'linked-store');
  fs.mkdirSync(parent);
  fs.symlinkSync(parent, alias, 'junction');
  const client = new LMStudioClient({ root: path.join(parent, 'data'), baseUrl, model: 'local-chat' });
  const peer = new LMStudioClient({ root: path.join(alias, 'data'), baseUrl, model: 'local-chat' });
  const p1 = client.chat(req({ input: '问题1' }));
  await firstEntered.promise;
  const controller = new AbortController();
  const skipped = client.chat(req({ input: '已取消', signal: controller.signal }));
  controller.abort();
  await assert.rejects(skipped, err => err.code === 'cancelled');

  const p2 = client.chat(req({ input: '问题2' }));
  const p3 = peer.chat(req({ input: '问题3' }));
  finishFirst.open();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(chats(requests).map(r => r.body.messages.map(m => m.content)), [
    ['问题1'],
    ['问题1', '回复1', '问题2'],
    ['问题1', '回复1', '问题2', '回复2', '问题3'],
  ]);

  const loc = client.history.location([baseUrl, ['alice', 'bad'], 'local-chat']);
  fs.mkdirSync(path.dirname(loc.file), { recursive: true });
  fs.writeFileSync(loc.file, '{broken');
  await assert.rejects(client.chat(req({ conversation: ['alice', 'bad'] })), err => err.code === 'lmstudio_history');
});

test('a second client can clear an in-flight conversation before its first history file exists', async t => {
  const firstEntered = gate();
  const finishFirst = gate();
  let call = 0;
  const { root, baseUrl, client, req, requests } = await fixture(t, (_req, res) => {
    call++;
    if (call === 1) {
      firstEntered.open();
      return finishFirst.promise.then(() => res.end(JSON.stringify({ choices: [{ message: { content: '旧回复' }, finish_reason: 'stop' }] })));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '新回复' }, finish_reason: 'stop' }] }));
  });

  const first = client.chat(req({ conversation: ['alice', 'race'], input: '旧问题' }));
  await firstEntered.promise;
  const peer = new LMStudioClient({ root, baseUrl });
  peer.clearHistory(['alice', 'race']);
  const second = client.chat(req({ conversation: ['alice', 'race'], input: '新问题' }));
  finishFirst.open();
  await first;
  await second;

  const history = client.history.load([baseUrl, ['alice', 'race'], 'local-chat']).turns;
  assert.equal(history.length, 1);
  assert.equal(history[0].user, '新问题');
  assert.deepEqual(chats(requests)[1].body.messages, [{ role: 'user', content: '新问题' }]);
});

test('clearing during model discovery discards only turns covered by that clear', async t => {
  const { root, baseUrl, client, req } = await fixture(t, null, { model: '' });
  const peer = new LMStudioClient({ root, baseUrl });
  for (const target of [undefined, 'local-chat', 'other-model']) {
    const conversation = ['alice', target || 'all'];
    const started = gate();
    const selected = gate();
    client.api.resolveModel = async () => { started.open(); return selected.promise; };
    const chat = client.chat(req({ conversation }));
    await started.promise;
    peer.clearHistory(conversation, target);
    selected.open('local-chat');
    await chat;
    const { file } = client.history.location([baseUrl, conversation, 'local-chat']);
    assert.equal(fs.existsSync(file), target === 'other-model', `cleared ${target || 'all models'}`);
  }
});

test('cleared requests cannot read or replay newer history after delayed model discovery', async t => {
  const { root, baseUrl, client, req, requests } = await fixture(t, null, { model: '' });
  const peer = createClient({ root, baseUrl, model: 'local-chat' });
  const selected = gate();
  client.api.resolveModel = () => selected.promise;
  const previous = client.chat(req({ id: 'same-id', input: '旧问题' }));
  peer.clearHistory(req().conversation);
  await peer.chat(req({ id: 'same-id', input: '新问题' }));
  selected.open('local-chat');
  await previous;
  await peer.chat(req({ input: '下一轮' }));
  assert.deepEqual(chats(requests).map(r => r.body.messages.map(m => m.content)), [
    ['新问题'],
    ['旧问题'],
    ['新问题', '本地回复', '下一轮'],
  ]);
});

test('a request cleared while in the history queue proceeds without reading or writing history', async t => {
  const { baseUrl, client, req, requests } = await fixture(t);
  const identity = [baseUrl, req().conversation, 'local-chat'];
  const release = gate();
  const running = client.history.withLock(identity, undefined, () => release.promise);
  const load = t.mock.method(client.history, 'load');
  const queued = client.chat(req({ input: '排队问题' }));
  client.clearHistory(req().conversation);
  release.open();
  await Promise.all([running, queued]);
  assert.equal(load.mock.calls.length, 0);
  assert.equal(fs.existsSync(client.history.location(identity).file), false);
  assert.deepEqual(chats(requests)[0].body.messages, [{ role: 'user', content: '排队问题' }]);
});
