// Loads the ES modules in public/arcface/ from Node tests without a package.json "type": "module" and without
// publishing one: the whole directory is copied to a temp folder that carries its own {"type":"module"}.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const SRC = path.join(__dirname, "..", "public", "arcface");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arcface-esm-"));
fs.cpSync(SRC, tmp, { recursive: true });
fs.writeFileSync(path.join(tmp, "package.json"), '{"type":"module"}');
const cache = new Map();

function esm(name) {
  if (!cache.has(name)) cache.set(name, import(pathToFileURL(path.join(tmp, name)).href));
  return cache.get(name);
}
module.exports = { esm, dir: tmp };
