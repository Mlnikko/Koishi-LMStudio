'use strict';
// Run from an isolated project with the packed plugin and Koishi installed.
const assert = require('node:assert/strict');
const { App, Context } = require('koishi');
const plugin = require('koishi-plugin-lmstudio');

async function main() {
  const app = new App();
  const fork = app.plugin(plugin, { allowedUids: ['qq:alice'] });
  try {
    await app.start();
    assert.ok(fork.isActive);
    assert.ifError(fork.runtime.error);
    assert.equal(typeof app.lmstudio?.chat, 'function');
    assert.equal(typeof app.lmstudio?.presets?.listDesktop, 'function');
    assert.ok(Reflect.getOwnPropertyDescriptor(app.get('lmstudio'), Context.current)?.value);
    assert.equal(app.lmstudio.config.baseUrl, 'http://127.0.0.1:1234/v1');
    assert.equal('apiKey' in app.lmstudio.config, false);
    assert.ok(app.$commander.get('lm'));
  } finally {
    await app.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
