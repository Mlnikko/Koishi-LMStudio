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

test('standalone Koishi routes scoped commands, multimodal history, presets, skills and resets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koishi-standalone-lm-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
    if (req.url === '/api/v1/models') return res.end(JSON.stringify({ models: [{ key: 'model-a', capabilities: { vision: true } }] }));
    assert.equal(req.url, '/v1/chat/completions');
    const value = JSON.parse(Buffer.concat(chunks));
    requests.push(value);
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
    async sendMessage(channel, content) { sent.push(h.normalize(content)); return ['outgoing-id']; }
  }
  let bot;
  app.plugin(ctx => { bot = new TestBot(ctx, {}, 'qq'); bot.user = { id: 'bot' }; });
  const config = { dataDir: 'local', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    allowedUsers: ['alice'], groupChat: true };
  let fork = app.plugin(plugin, config);
  await app.start();
  t.after(() => app.stop());
  let sequence = 0;
  async function send(text, { user = 'alice', direct = true } = {}) {
    const id = String(++sequence);
    const s = bot.session({ type: 'message', timestamp: Date.now(), user: { id: user },
      channel: { id: direct ? user : 'group', type: direct ? 1 : 0 }, guild: direct ? undefined : { id: 'group' },
      message: { id, elements: h.parse(text) } });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(Error('Koishi command timed out')); }, 3000);
      const off = app.on('middleware', seen => { if (seen.messageId === id) { clearTimeout(timer); off(); resolve(); } });
      bot.dispatch(s);
    });
  }
  await send('/lm.models');
  assert.match(sent.at(-1)?.join('') || '', /model-a\nmodel-b/);
  await send('/lm.model model-a');
  fs.writeFileSync(path.join(root, 'local/presets/role.md'), 'use this preset');
  const skillDir = path.join(root, 'local/skills/demo');
  fs.mkdirSync(skillDir);
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demonstration\n---\nuse this skill');
  await send('/lm.preset role');
  await send('/lm.skill demo');
  const png = visionPng({width:16,height:16}).toString('base64');
  await send('/lm <img src="data:image/png;base64,' + png + '"/> 第一轮');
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
  await send('<at id="bot"/> /lm.model model-b', { direct: false });
  await send('<at id="bot"/> /lm 群聊', { direct: false });
  assert.equal(requests[3].model, 'model-b');
  assert.equal(requests[3].messages.length, 1);
});

test('rejects non-loopback endpoints before inference', () => {
  for (const baseUrl of ['http://example.org/v1', 'http://key@localhost/v1', 'http://localhost:1234/admin'])
    assert.throws(() => plugin.createClient({ root: '.', baseUrl }), /回环地址/);
});
