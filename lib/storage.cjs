'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, value);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch {}
  }
}

function writeJson(file, value) {
  writeAtomic(file, JSON.stringify(value, null, 2));
}

function readJsonFile(file, { missing, invalidError }) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (err) {
    if (err.code === 'ENOENT') return missing;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw invalidError();
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw invalidError(); }
}

module.exports = { writeAtomic, writeJson, readJsonFile };
