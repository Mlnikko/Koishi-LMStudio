'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { App, Bot, h } = require('koishi');
const plugin = require('..');
const { visionPng } = require('./vision-fixture.cjs');

// Early Koishi 4.18 versions can send an empty fragment after a command reply.
function recordReply(sent, content) {
  const elements = h.normalize(content);
  if (elements.length) sent.push(elements);
}

test('standalone Koishi routes scoped commands, multimodal history, presets, skills and resets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-standalone-lm-'));
  const requests = [];
  const routes = [];
  let models = ['model-a', 'model-b'];
  let rejection;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader('Content-Type', 'application/json');
    routes.push(req.url);
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
    if (req.url === '/api/v1/models') return res.end(JSON.stringify({ models: [{ key: 'model-a', capabilities: { vision: true } }] }));
    assert.equal(req.url, '/v1/chat/completions');
    requests.push(JSON.parse(Buffer.concat(chunks)));
    if (rejection) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { message: rejection } }));
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '收到 <at id="fixture"/>' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const app = new App();
  app.baseDir = root;
  const sent = [];
  class TestBot extends Bot {
    async start() { this.online(); }
    async stop() {}
    async sendMessage(_channel, content) { recordReply(sent, content); return ['outgoing-id']; }
  }
  let bot;
  app.plugin(ctx => { bot = new TestBot(ctx, {}, 'qq'); bot.user = { id: 'bot' }; });
  const config = {
    dataDir: 'local',
    model: 'model-b',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    allowedUsers: ['alice'],
    groupChat: true,
  };
  let fork = app.plugin(plugin, config);
  await app.start();
  t.after(() => app.stop());

  let sequence = 0;
  async function send(text, { user = 'alice', direct = true } = {}) {
    const id = String(++sequence);
    const s = bot.session({
      type: 'message',
      timestamp: Date.now(),
      user: { id: user },
      channel: { id: direct ? user : 'group', type: direct ? 1 : 0 },
      guild: direct ? undefined : { id: 'group' },
      message: { id, elements: h.parse(text) },
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(Error('Koishi command timed out')); }, 3000);
      const off = app.on('middleware', seen => { if (seen.messageId === id) { clearTimeout(timer); off(); resolve(); } });
      bot.dispatch(s);
    });
  }

  await send('/lm.models');
  assert.match(sent.at(-1)?.join('') || '', /model-a\nmodel-b/);
  await send('/lm.model model-a');
  assert.deepEqual(routes.splice(0), ['/v1/models', '/v1/models']);
  fs.writeFileSync(path.join(root, 'local/presets/role.md'), 'use this preset');
  const skillDir = path.join(root, 'local/skills/demo');
  fs.mkdirSync(skillDir);
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demonstration\n---\nuse this skill');
  await send('/lm.preset role');
  await send('/lm.skill demo');

  const png = visionPng({ width: 16, height: 16 }).toString('base64');
  await send('/lm <img src="data:image/png;base64,' + png + '"/> 第一轮');
  assert.deepEqual(routes, ['/api/v1/models', '/v1/chat/completions']);
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages[0].content, /use this preset[\s\S]*use this skill/);
  assert.equal(requests[0].messages[1].content[0].type, 'image_url');
  assert.ok(sent.at(-1).every(el => el.type === 'text'));

  await fork.dispose();
  fork = app.plugin(plugin, config);
  await app.lifecycle.flush();
  await send('/lm 第二轮');
  assert.equal(requests[1].messages[1].content[0].type, 'image_url');

  await send('/lm.new');
  await send('/lm 新话题');
  assert.equal(requests[2].messages.length, 2);

  await send('/lm secret', { user: 'bob' });
  await send('/lm ambient', { direct: false });
  assert.equal(requests.length, 3);

  routes.length = 0;
  await send('<at id="bot"/> /lm 群聊', { direct: false });
  assert.equal(requests[3].model, 'model-b');
  assert.equal(requests[3].messages.length, 1);
  assert.deepEqual(routes.splice(0), ['/v1/chat/completions']);

  await send('<at id="bot"/> /lm.model model-b', { direct: false });
  assert.deepEqual(routes.splice(0), ['/v1/models']);
  rejection = 'context window exceeded for private-prompt';
  await send('<at id="bot"/> /lm 上下文错误', { direct: false });
  assert.match(sent.at(-1).join(''), /超过模型的上下文上限/);
  assert.doesNotMatch(sent.at(-1).join(''), /private-prompt/);
  assert.deepEqual(routes.splice(0), ['/v1/chat/completions', '/v1/models']);

  models = ['model-a'];
  rejection = 'model unavailable';
  await send('<at id="bot"/> /lm 模型已卸载', { direct: false });
  assert.match(sent.at(-1).join(''), /未提供聊天模型 model-b[\s\S]*可用模型[\s\S]*model-a/);
  assert.deepEqual(routes, ['/v1/chat/completions', '/v1/models']);
});

test('rejects non-loopback endpoints before inference', () => {
  for (const baseUrl of ['http://example.org/v1', 'http://key@localhost/v1', 'http://localhost:1234/admin']) {
    assert.throws(() => plugin.createClient({ baseUrl }), /回环地址/);
  }
  assert.doesNotThrow(() => plugin.createClient());
});

test('Koishi commands work out of the box, preserve quotes/flags/tags, and support /lm.stop', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-lm-edge-'));
  const requests = [];
  let holdChat = false;
  let chatReached;
  const waitChat = new Promise(resolve => { chatReached = resolve; });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'only-model' }] }));
    requests.push(JSON.parse(Buffer.concat(chunks)));
    if (holdChat) { chatReached(); return; }
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const app = new App({ prefix: '/' });
  app.baseDir = root;
  const sent = [];
  class TestBot extends Bot {
    async start() { this.online(); }
    async stop() {}
    async sendMessage(_channel, content) { recordReply(sent, content); return ['out-id']; }
  }
  let bot;
  app.plugin(ctx => { bot = new TestBot(ctx, {}, 'qq'); bot.user = { id: 'bot' }; });
  const fork = app.plugin(plugin, {
    dataDir: 'local',
    skillsDir: 'non-existent-skills',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
  });
  await app.start();
  t.after(() => app.stop());
  assert.ok(fork.isActive);

  let seq = 0;
  function dispatchSession(elements, quote) {
    const id = String(++seq);
    const s = bot.session({
      type: 'message',
      timestamp: Date.now(),
      user: { id: 'anyone' },
      channel: { id: 'anyone', type: 1 },
      message: { id, elements, quote },
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(Error('Koishi command timed out')); }, 3000);
      const off = app.on('middleware', seen => { if (seen.messageId === id) { clearTimeout(timer); off(); resolve(); } });
      bot.dispatch(s);
    });
  }

  await dispatchSession([h.text('/lm.skill demo')]);
  assert.match(sent.at(-1).join(''), /技能目录不存在/);
  assert.doesNotMatch(sent.at(-1).join(''), /non-existent-skills/);

  await dispatchSession([h.text('/lm 解释一下')], { content: '被引用内容', elements: [h.text('被引用内容')] });
  assert.equal(requests.at(-1).messages.at(-1).content, '被引用内容\n解释一下');

  await dispatchSession([h.text('/lm -v 或 --help 是什么')]);
  assert.equal(requests.at(-1).messages.at(-1).content, '-v 或 --help 是什么');

  // Simulate @koishijs/plugin-help attaching -h/--help onto /lm.
  app.$commander.get('lm').option('help', '-h, --help', { hidden: true });
  await dispatchSession([h.text('/lm --help 是什么')]);
  assert.equal(requests.at(-1).messages.at(-1).content, '--help 是什么');
  await dispatchSession([h.text('/lm -h 是什么')]);
  assert.equal(requests.at(-1).messages.at(-1).content, '-h 是什么');
  await dispatchSession([h.text('/lm --no-cache 是什么')]);
  assert.equal(requests.at(-1).messages.at(-1).content, '--no-cache 是什么');

  // Nested Koishi elements are flattened properly.
  await dispatchSession([h.text('/lm '), h('p', [h('span', [h.text('嵌套文本')])])]);
  assert.equal(requests.at(-1).messages.at(-1).content, '嵌套文本');

  await dispatchSession([h.text('/lm 分析这段代码: <div>hello</div> 和 a < b && c > d')]);
  assert.equal(requests.at(-1).messages.at(-1).content, '分析这段代码: <div>hello</div> 和 a < b && c > d');

  // Single-model default mode tracks active model and cleans history files on /lm.new.
  const historyDir = path.join(root, 'local/history');
  assert.ok(fs.readdirSync(historyDir).some(f => f.endsWith('.json')));
  await dispatchSession([h.text('/lm.new')]);
  assert.deepEqual(fs.readdirSync(historyDir).filter(f => f.endsWith('.json')), []);

  holdChat = true;
  const slowDone = dispatchSession([h.text('/lm 慢任务')]);
  await waitChat;
  await dispatchSession([h.text('/lm.models')]);
  assert.match(sent.at(-1).join(''), /only-model/);
  const beforeStop = sent.length;
  await dispatchSession([h.text('/lm.stop')]);
  await slowDone;
  assert.deepEqual(sent.slice(beforeStop).map(msg => msg.join('')), ['已停止本次请求。']);
  assert.deepEqual(fs.readdirSync(historyDir).filter(f => f.endsWith('.json')), []);
  holdChat = false;
  await dispatchSession([h.text('/lm 继续')]);
  assert.equal(sent.at(-1).join(''), 'ok');
  assert.deepEqual(requests.at(-1).messages.map(m => m.content), ['继续']);

  const sessionDir = path.join(root, 'local/sessions');
  const [stateFile] = fs.readdirSync(sessionDir);
  fs.writeFileSync(path.join(sessionDir, stateFile), '{broken');
  // Stateless commands keep working even when the session file is corrupt.
  await dispatchSession([h.text('/lm.models')]);
  assert.match(sent.at(-1).join(''), /only-model/);
  await dispatchSession([h.text('/lm.stop')]);
  assert.match(sent.at(-1).join(''), /没有进行中/);
  // Stateful commands report the corrupt state cleanly.
  await dispatchSession([h.text('/lm.model')]);
  assert.match(sent.at(-1).join(''), /状态文件损坏/);
});

test('ctx.lmstudio service supports direct chat, service-only mode, and isolated custom clients', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-lm-service-'));
  const seenAuth = [];
  const serverA = http.createServer((req, res) => {
    seenAuth.push({ port: 'A', auth: req.headers.authorization || '' });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    res.end(JSON.stringify({ choices: [{ message: { content: 'service-ok' } }] }));
  });
  const serverB = http.createServer((req, res) => {
    seenAuth.push({ port: 'B', auth: req.headers.authorization || '' });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'm2' }] }));
  });
  await Promise.all([
    new Promise(r => serverA.listen(0, '127.0.0.1', r)),
    new Promise(r => serverB.listen(0, '127.0.0.1', r)),
  ]);
  t.after(() => {
    serverA.closeAllConnections(); serverA.close();
    serverB.closeAllConnections(); serverB.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const urlA = `http://127.0.0.1:${serverA.address().port}/v1`;
  const urlB = `http://127.0.0.1:${serverB.address().port}/v1`;

  const desktopDir = path.join(root, 'desktop-presets');
  fs.mkdirSync(desktopDir);
  fs.writeFileSync(path.join(desktopDir, 'desk.preset.json'), JSON.stringify({
    name: 'Desk',
    operation: { fields: [{ key: 'llm.prediction.systemPrompt', value: 'Desk prompt' }] },
  }));

  const app = new App();
  app.baseDir = root;
  const fork = app.plugin(plugin, {
    baseUrl: urlA,
    apiKey: 'secret-a',
    presetsDir: desktopDir,
    defaultPreset: 'lmstudio/Desk',
    enableCommands: false,
  });
  await app.start();
  try {
    const { Context } = require('koishi');
    const owner = Reflect.getOwnPropertyDescriptor(app.get('lmstudio'), Context.current)?.value;
    assert.equal(owner?.scope?.uid, fork.runtime.uid);
    assert.equal(Object.keys(app.get('lmstudio')).includes(Context.current), false);
    assert.equal(app.$commander.get('lm'), undefined, 'enableCommands: false should not register /lm');
    assert.equal(app.lmstudio.config.baseUrl, urlA);
    assert.equal(app.lmstudio.config.defaultPreset, 'lmstudio/Desk');
    assert.equal('apiKey' in app.lmstudio.config, false, 'apiKey must not leak on service config');
    assert.deepEqual(app.lmstudio.presets.listDesktop(), ['lmstudio/Desk']);
    assert.equal(app.lmstudio.presets.readDesktop('lmstudio/Desk').prompt, 'Desk prompt');

    const reply = await app.lmstudio.chat({ input: 'hello' });
    assert.deepEqual(reply, { text: 'service-ok', truncated: false, model: 'm1' });

    assert.throws(() => app.lmstudio.createClient({ historyTurns: 0 }), { code: 'lmstudio_config' });
    const custom = app.lmstudio.createClient({ baseUrl: urlB });
    assert.deepEqual(await custom.models(), ['m2']);

    // Passing empty baseUrl resets to default 1234 and must also clear inherited apiKey.
    const defaultPortClient = app.lmstudio.createClient({ baseUrl: '' });
    let capturedAuth;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:1234/v1/models');
      capturedAuth = init.headers.Authorization;
      return Response.json({ data: [{ id: 'm-default' }] });
    });
    assert.deepEqual(await defaultPortClient.models(), ['m-default']);
    assert.equal(capturedAuth, undefined);
  } finally {
    await app.stop();
  }

  assert.deepEqual(seenAuth, [
    { port: 'A', auth: 'Bearer secret-a' },
    { port: 'A', auth: 'Bearer secret-a' },
    { port: 'B', auth: '' },
  ]);
});
