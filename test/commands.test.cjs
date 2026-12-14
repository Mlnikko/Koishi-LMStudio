'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { App, Bot, h } = require('koishi');
const help = require('@koishijs/plugin-help');
const plugin = require('..');
const { visionPng } = require('./vision-fixture.cjs');

const baseUrl = 'http://127.0.0.1:1234/v1';
const secondUrl = 'http://127.0.0.1:2234/v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function fixture(t, { config, before, appConfig } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-lm-commands-'));
  const app = new App({ delay: { prompt: 5 }, nickname: ['小智'], ...appConfig });
  app.baseDir = root;
  t.after(async () => {
    await app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const calls = [], routes = [], sent = [];
  const models = ['a', 'b'];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    routes.push(url);
    if (url.endsWith('/api/v1/models')) {
      return Response.json({ models: models.map(key => ({ key, capabilities: { vision: true } })) });
    }
    if (url.endsWith('/v1/models')) return Response.json({ data: models.map(id => ({ id })) });
    calls.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  });

  let bot, fork, seq = 0;
  class ExampleBot extends Bot {
    async start() { this.online(); }
    async stop() {}
    async sendMessage(_id, content) {
      const text = h.normalize(content).join('');
      if (text) sent.push(text);
      return ['out'];
    }
  }
  app.plugin(ctx => {
    bot = new ExampleBot(ctx, {}, 'qq');
    bot.user = { id: 'bot' };
  });
  function load(url) {
    fork = app.plugin(plugin, {
      dataDir: root, model: 'a', allowedUsers: ['alice'], ...config, baseUrl: url,
    });
  }
  before?.(app);
  load(baseUrl);
  await app.start();
  assert.ok(fork.isActive);

  async function send(text, { user = 'alice', group = false, mention = false, quote, isBot, extra = [] } = {}) {
    const id = String(++seq);
    const elements = [h.text(text), ...extra];
    if (mention) elements.unshift(h('at', { id: bot.selfId }), h.text(' '));
    const session = bot.session({
      type: 'message', timestamp: Date.now(), user: { id: user, isBot },
      channel: { id: group ? 'group' : user, type: group ? 0 : 1 },
      guild: group ? { id: 'group' } : undefined,
      message: { id, elements, quote: quote ? { content: quote, elements: [h.text(quote)] } : undefined },
    });
    const start = sent.length;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(Error('Koishi middleware timeout')); }, 3000);
      const off = app.on('middleware', seen => {
        if (seen.messageId !== id) return;
        clearTimeout(timer);
        off();
        resolve();
      });
      bot.dispatch(session);
    });
    return sent.slice(start).join('');
  }

  return {
    root, app, send, sent, calls, routes, models,
    async reload(url = baseUrl) { await fork.dispose(); load(url); await app.lifecycle.flush(); },
    async unload() { await fork.dispose(); await app.lifecycle.flush(); },
  };
}

for (const order of ['before', 'after']) {
  test('real help loaded ' + order + ' lmstudio preserves access, literal arguments and disposal', async t => {
    let helper;
    const loadHelp = app => { helper = app.plugin(help); };
    const { app, root, send, routes, calls, unload } = await fixture(t, {
      before: order === 'before' ? loadHelp : undefined,
    });
    if (order === 'after') {
      loadHelp(app);
      await app.lifecycle.flush();
    }
    for (const denied of [{ user: 'bob' }, { group: true, mention: true }, { isBot: true }]) {
      for (const command of ['/lm 私聊', '/lm.model b', '/lm.models', '/lm.new', '/lm.skill off']) {
        assert.equal(await send(command, denied), '');
      }
    }
    assert.deepEqual(routes, []);
    assert.ok(!fs.existsSync(path.join(root, 'sessions')));
    assert.ok(!fs.existsSync(path.join(root, 'history')));
    assert.equal(await send('/lm --help 是什么'), 'ok');
    assert.equal(calls.at(-1).messages.at(-1).content, '--help 是什么');
    assert.match(await send('help lm'), /lm/);
    await helper.dispose();
    await app.lifecycle.flush();
    assert.equal(await send('/lm -h 保留'), 'ok');
    assert.equal(await send('/lm.models'), 'a\nb');
    assert.equal(await send('/lm 无权限', { user: 'bob' }), '');
    assert.equal(calls.length, 2);
    await unload();
    assert.equal(app.$commander.get('lm'), undefined);
    assert.equal(app.$commander.get('/lm.model'), undefined);
  });
}

test('qualified allowlist checks platform, group messages require an explicit mention', async t => {
  const { send, calls } = await fixture(t, {
    config: { allowedUsers: [], allowedUids: ['qq:alice', 'other:bob'], groupChat: true },
  });
  await send('/lm 私聊');
  await send('/lm 平台不符', { user: 'bob' });
  await send('小智，/lm 昵称', { group: true });
  await send('/lm 提及', { group: true, mention: true });
  assert.deepEqual(calls.map(body => body.messages.at(-1).content), ['私聊', '提及']);
});

test('upgrades preserve raw IDs containing colons and allow either list to grant access', async t => {
  const { send, calls } = await fixture(t, {
    config: { allowedUsers: ['qq:alice'], allowedUids: ['qq:bob:two'] },
  });
  await send('/lm 不应将原始 ID 当作平台账号', { user: 'alice' });
  await send('/lm 保留原始 ID', { user: 'qq:alice' });
  await send('/lm 完整平台账号', { user: 'bob:two' });
  assert.deepEqual(calls.map(body => body.messages.at(-1).content), ['保留原始 ID', '完整平台账号']);
  assert.throws(() => plugin.Config({ allowedUids: ['alice'] }));
});

test('/lm.stop replies once during image download and disposal stays silent', async t => {
  const { send, sent, routes, unload } = await fixture(t, { before: ctx => ctx.plugin(help) });
  let started;
  t.mock.method(dns.promises, 'lookup', () => { started(); return new Promise(() => {}); });
  const image = { extra: [h('img', { src: 'https://slow.example/image.png' })] };
  for (const dispose of [false, true]) {
    const ready = new Promise(resolve => { started = resolve; });
    const pending = send('/lm 看图', image);
    await ready;
    const count = sent.length;
    if (dispose) {
      await unload();
    } else {
      await send('/lm.stop', { user: 'bob' });
      assert.equal(sent.length, count);
      await send('/lm.stop');
    }
    await pending;
    assert.deepEqual(sent.slice(count), dispose ? [] : ['已停止本次请求。']);
  }
  assert.deepEqual(routes, []);
});

test('repeated stops while model discovery is cancelling send a single confirmation', async t => {
  const { send, sent, root } = await fixture(t, { config: { model: '' } });
  let started, release;
  const ready = new Promise(resolve => { started = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    started();
    await delayed;
    signal.throwIfAborted();
    return Response.json({ data: [{ id: 'a' }] });
  });
  const pending = send('/lm 自动选模');
  await ready;
  await send('/lm.stop');
  await send('/lm.stop');
  release();
  await pending;
  assert.deepEqual(sent, ['已停止本次请求。']);
  assert.ok(!fs.existsSync(path.join(root, 'history')));
});

test('only chat captures quotes, preserves code and respects strict host prefixes', async t => {
  const { send, calls } = await fixture(t, { appConfig: { prefixMode: 'strict', prefix: '!' } });
  await send('lm 缺少前缀');
  await send('/lm 也缺少前缀');
  assert.equal(calls.length, 0);
  assert.match(await send('!lm.model', { quote: 'b' }), /当前模型：a/);
  assert.match(await send('!lm.preset', { quote: 'unknown' }), /当前预设/);
  assert.match(await send('!lm.skill', { quote: 'unknown' }), /当前技能/);
  const prompt = '说明 echo $(date) 和 $(lm.model b)\n  保留缩进 & <div>';
  await send('!lm ' + prompt, { quote: '示例' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'a');
  assert.equal(calls[0].messages.at(-1).content, '示例\n' + prompt);
});

test('conflicting command is left intact, service stays available', async t => {
  let original;
  const { app, send, calls, unload } = await fixture(t, {
    before: ctx => { original = ctx.command('lm [message:text]').action(() => 'original'); },
  });
  assert.equal(app.$commander.get('lm'), original);
  assert.ok(!app.$commander.get('lm.model'));
  assert.equal(typeof app.lmstudio.chat, 'function');
  assert.equal(await send('lm hello', { user: 'bob' }), 'original');
  await unload();
  assert.equal(app.$commander.get('/lm'), undefined);
  assert.equal(await send('lm hello'), 'original');
  assert.deepEqual(calls, []);
});

test('/lm.new clears only the current model and preserves other model images across restarts', async t => {
  const { send, calls, reload, root } = await fixture(t);
  const png = visionPng({ width: 8, height: 8 }).toString('base64');
  await send('/lm A1', { extra: [h('img', { src: 'data:image/png;base64,' + png })] });
  await send('/lm.model b');
  await send('/lm B1');
  assert.equal(calls.at(-1).model, 'b');
  await send('/lm.new');
  const files = fs.readdirSync(path.join(root, 'history'));
  assert.equal(files.filter(f => f.endsWith('.json')).length, 1);
  assert.equal(files.filter(f => f.endsWith('-images')).length, 1);
  await reload();
  await send('/lm B2');
  assert.equal(calls.at(-1).model, 'b');
  assert.deepEqual(calls.at(-1).messages.map(m => m.content), ['B2']);
  await send('/lm.model a');
  await send('/lm A2');
  assert.equal(calls.at(-1).messages[0].content[1].image_url.url, 'data:image/png;base64,' + png);
  await send('/lm.new');
  assert.ok(!fs.readdirSync(path.join(root, 'history')).some(f => f.endsWith('-images')));
});

test('legacy topic and selected model survive upgrade, addresses keep distinct state', async t => {
  const { root, send, reload, calls } = await fixture(t);
  const owner = digest(['qq', 'bot', 'alice', 'alice']);
  const legacy = { topic: 'old-topic', models: ['a', 'b'], model: 'b', preset: 'role' };
  fs.mkdirSync(path.join(root, 'sessions'));
  fs.writeFileSync(path.join(root, 'sessions', owner + '.json'), JSON.stringify(legacy));
  fs.writeFileSync(path.join(root, 'presets', 'role.md'), 'my preset');
  const old = plugin.createClient({ root, baseUrl, model: 'b' });
  await old.chat({ conversation: [owner, legacy.topic], input: '旧问题' });
  await send('/lm 续聊');
  assert.equal(calls.at(-1).model, 'b');
  assert.deepEqual(calls.at(-1).messages.map(m => m.content), ['my preset', '旧问题', 'ok', '续聊']);
  await reload(secondUrl);
  await send('/lm 另一地址');
  assert.equal(calls.at(-1).model, 'a');
  assert.deepEqual(calls.at(-1).messages.map(m => m.content), ['另一地址']);
  await send('/lm.new');
  await reload(baseUrl + '/');
  await send('/lm 再次续聊');
  assert.equal(calls.at(-1).model, 'b');
  assert.deepEqual(calls.at(-1).messages.map(m => m.content), ['my preset', '旧问题', 'ok', '续聊', 'ok', '再次续聊']);
});

test('automatic selection refuses ambiguous resets and handles unusual model IDs', async t => {
  const { root, models, send, calls } = await fixture(t, { config: { model: '' } });
  models.splice(0, models.length, '__proto__');
  await send('/lm 第一轮');
  models.push('other');
  assert.match(await send('/lm.new'), /多个/);
  assert.equal(fs.readdirSync(path.join(root, 'history')).length, 1);
  models.pop();
  await send('/lm 续聊');
  assert.equal(calls.at(-1).messages.length, 3);
  await send('/lm.new');
  await send('/lm 新话题');
  assert.equal(calls.at(-1).messages.length, 1);
});
