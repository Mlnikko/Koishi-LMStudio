'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Publish a complete JSON snapshot, or leave the previous snapshot intact.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, JSON.stringify(value, null, 2));
}

// Text, JSON and media use the same exclusive staging and atomic publication.
function writeAtomic(file, value, { exclusive = false } = {}) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, value);
    fs.closeSync(descriptor); descriptor = undefined;
    // A hard link publishes a fully written new file without replacing a
    // concurrent creator's token. Ordinary snapshots atomically replace it.
    if (exclusive) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch {}
  }
}

module.exports = { writeJson, writeAtomic };
