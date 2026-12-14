'use strict';
const path = require('node:path');
const { readJsonFile, writeJson } = require('./storage.cjs');

const invalid = () => Error('本地会话状态文件损坏，请检查或恢复备份后重试。');
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isTopic = value => typeof value === 'string' && !!value.trim();

function checkState(state) {
  if (!isObject(state)
    || ['model', 'preset', 'skill'].some(key => state[key] !== undefined && typeof state[key] !== 'string')
    || (state.topics !== undefined && (!isObject(state.topics) || !Object.values(state.topics).every(isTopic)))) {
    throw invalid();
  }
}

// Keep the owner and conversation keys stable so existing histories and images stay reachable.
// Pre-v2 selections had no endpoint. Assign them to the first endpoint that saves this session.
function openSession(root, owner, baseUrl) {
  const file = path.join(root, 'sessions', owner + '.json');
  let data = readJsonFile(file, { invalidError: invalid });
  const legacy = data !== undefined && isObject(data) && data.version === undefined;
  if (legacy) {
    checkState(data);
    const { topic = 'default', model, preset, skill } = data;
    data = { version: 2, initialTopic: topic, endpoints: { [baseUrl]: { model, preset, skill } } };
  } else if (data === undefined) {
    data = { version: 2, initialTopic: 'default', endpoints: {} };
  }
  if (data?.version !== 2 || !isTopic(data.initialTopic) || !isObject(data.endpoints)) throw invalid();
  const fresh = !Object.hasOwn(data.endpoints, baseUrl);
  if (fresh) data.endpoints[baseUrl] = {};
  const state = data.endpoints[baseUrl];
  checkState(state);
  // Model IDs are opaque and may be names such as "constructor" or "__proto__".
  state.topics = Object.assign(Object.create(null), state.topics);
  return {
    state,
    needsSave: legacy || fresh,
    topicFor: model => state.topics[model] ?? data.initialTopic,
    save: () => writeJson(file, data),
  };
}

module.exports = { openSession };
