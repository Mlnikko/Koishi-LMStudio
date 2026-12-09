'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Presets, readDesktopPresets, readDesktopPreset, readPredictionFields, validatePredictionRequest } = require('../lib/presets.cjs');
const { Skills, parseSkill, skillContext } = require('../lib/skills.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmstudio-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop presets map checked/unchecked sampler fields and validate parameters', t => {
  const dir = tempDir(t);
  assert.deepEqual(readDesktopPresets(path.join(dir, 'missing')), []);

  fs.writeFileSync(path.join(dir, 'sample.preset.json'), JSON.stringify({
    name: 'Creative',
    operation: {
      fields: [
        { key: 'llm.prediction.systemPrompt', value: '  Be concise.  ' },
        { key: 'llm.prediction.temperature', value: { checked: true, value: 0.7 } },
        { key: 'llm.prediction.topPSampling', value: { checked: false, value: 0.9 } },
        { key: 'llm.prediction.repeatPenalty', value: false },
        { key: 'llm.prediction.topKSampling', value: { checked: false, value: 40 } },
        { key: 'llm.prediction.stopStrings', value: { checked: true, value: ['END'] } },
      ],
    },
  }));
  fs.writeFileSync(path.join(dir, 'broken.preset.json'), '{invalid');

  assert.deepEqual(readDesktopPresets(dir).map(item => item.name), ['lmstudio/Creative']);
  const preset = readDesktopPreset('lmstudio/Creative', dir);
  assert.deepEqual(preset, {
    name: 'lmstudio/Creative',
    prompt: 'Be concise.',
    request: { temperature: 0.7, top_p: 1, repeat_penalty: 1, stop: ['END'] },
  });
  preset.request.stop.push('LOCAL');
  assert.deepEqual(readDesktopPreset('lmstudio/Creative', dir).request.stop, ['END']);

  assert.throws(() => validatePredictionRequest({ temperature: 3 }), /temperature/);
  assert.throws(() => validatePredictionRequest({ extra: 1 }), /未知请求参数/);
  assert.throws(() => readPredictionFields(null), /格式无效/);

  fs.writeFileSync(path.join(dir, 'dup.preset.json'), JSON.stringify({ name: 'Creative', operation: { fields: [] } }));
  assert.throws(() => readDesktopPreset('lmstudio/Creative', dir), /多个同名/);

  fs.unlinkSync(path.join(dir, 'dup.preset.json'));
  assert.equal(readDesktopPreset('lmstudio/Creative', dir).prompt, 'Be concise.');
  fs.writeFileSync(path.join(dir, 'sample.preset.json'), JSON.stringify({
    name: 'Creative',
    operation: { fields: [{ key: 'llm.prediction.systemPrompt', value: 'Updated prompt' }] },
  }));
  assert.equal(readDesktopPreset('lmstudio/Creative', dir).prompt, 'Updated prompt');
});

test('Presets lists markdown and desktop presets, reads UTF-8 files, and rejects symlinks', t => {
  const dir = tempDir(t);
  const presetsDir = path.join(dir, 'presets');
  const desktopDir = path.join(dir, 'desktop');
  fs.mkdirSync(presetsDir);
  fs.mkdirSync(desktopDir);
  fs.writeFileSync(path.join(presetsDir, 'role.md'), 'Keep tone\n');
  fs.writeFileSync(path.join(presetsDir, '.hidden.md'), 'ignored');
  fs.writeFileSync(path.join(desktopDir, 'desk.preset.json'), JSON.stringify({
    name: 'Desk',
    operation: { fields: [{ key: 'llm.prediction.systemPrompt', value: 'Desktop prompt' }] },
  }));

  const presets = new Presets(presetsDir, desktopDir);
  assert.deepEqual(presets.list(), ['lmstudio/Desk', 'role']);
  assert.deepEqual(presets.read('role'), { name: 'role', prompt: 'Keep tone' });
  assert.throws(() => presets.read('missing'), /\/lm\.preset/);

  const target = path.join(dir, 'outside.md');
  fs.writeFileSync(target, 'outside');
  fs.symlinkSync(target, path.join(presetsDir, 'linked.md'));
  assert.throws(() => presets.read('linked'), /符号链接/);
});

test('Skills parses frontmatter variants, handles missing directory gracefully, and isolates invalid entries', t => {
  const dir = tempDir(t);
  const missing = new Skills(path.join(dir, 'not-created-yet'));
  assert.deepEqual(missing.list(), { skills: [], invalid: [] });
  assert.throws(() => missing.read('demo'), /技能目录不存在/);

  const skillsDir = path.join(dir, 'skills');
  fs.mkdirSync(path.join(skillsDir, 'folded'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'folded', 'SKILL.md'),
    '---\nname: "folded"\ndescription: >\n  Line one\n  Line two\n---\nFollow instructions.\n');
  fs.mkdirSync(path.join(skillsDir, 'bad-skill'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'bad-skill', 'SKILL.md'), '---\nname: wrong-name\ndescription: x\n---\nbody');

  const skills = new Skills(skillsDir);
  assert.deepEqual(skills.list(), {
    skills: [{ name: 'folded', description: 'Line one Line two' }],
    invalid: ['bad-skill'],
  });
  const loaded = skills.read('folded');
  assert.equal(loaded.description, 'Line one Line two');
  assert.match(skillContext(loaded), /【当前技能：folded】[\s\S]*Follow instructions\./);
  assert.throws(() => parseSkill('no frontmatter', 'demo'), /YAML 文件头/);
});
