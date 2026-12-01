'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ENTRIES = 512;
const MAX_DEPTH = 8;
const MAX_NESTING = 64;
const KEPT_SEGMENTS = 2;
const MAX_LABEL_CHARS = 160;
const BYTE_ORDER_MARK = 0xfeff;
const PLAIN_LABEL_CHAR = /^[A-Za-z0-9._/-]$/;
const BARE_KEY = /[A-Za-z0-9_-]+/y;
const SCALAR = /[A-Za-z0-9_+\-.:]+(?: [0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:Z|[+-][0-9]{2}:[0-9]{2})?)?/y;
const SIMPLE_ESCAPES = new Map([
  ['b', '\b'],
  ['t', '\t'],
  ['n', '\n'],
  ['f', '\f'],
  ['r', '\r'],
  ['e', String.fromCharCode(0x1b)],
  ['"', '"'],
  ['\\', '\\'],
]);
const HEX_ESCAPES = new Map([['x', 2], ['u', 4], ['U', 8]]);

function visitToml(text, visit) {
  const src = text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
  const n = src.length;
  let i = 0;
  let table = [];
  let nesting = 0;

  const fail = (why) => {
    throw new Error(`${why} at offset ${i}`);
  };
  const spaces = () => {
    while (src[i] === ' ' || src[i] === '\t') i += 1;
  };
  const skipComment = () => {
    if (src[i] !== '#') return;
    while (i < n && src[i] !== '\n') i += 1;
  };
  const newlineWidth = () => {
    if (src[i] === '\n') return 1;
    if (src[i] === '\r' && src[i + 1] === '\n') return 2;
    return 0;
  };
  const skipBlank = () => {
    for (;;) {
      spaces();
      skipComment();
      const width = newlineWidth();
      if (width === 0) return;
      i += width;
    }
  };
  const endOfLine = () => {
    spaces();
    skipComment();
    if (i >= n) return;
    const width = newlineWidth();
    if (width === 0) fail('expected the end of the line');
    i += width;
  };
  const escape = () => {
    const kind = src[i + 1];
    if (SIMPLE_ESCAPES.has(kind)) {
      i += 2;
      return SIMPLE_ESCAPES.get(kind);
    }
    const width = HEX_ESCAPES.get(kind);
    if (!width) fail('invalid escape');
    const hex = src.slice(i + 2, i + 2 + width);
    if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) fail('invalid escape');
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('invalid escape');
    i += 2 + width;
    return String.fromCodePoint(code);
  };
  const basicString = () => {
    i += 1;
    let out = '';
    for (;;) {
      if (i >= n || src[i] === '\n' || src[i] === '\r') fail('unterminated string');
      if (src[i] === '"') {
        i += 1;
        return out;
      }
      if (src[i] === '\\') {
        out += escape();
      } else {
        out += src[i];
        i += 1;
      }
    }
  };
  const literalString = () => {
    const start = i + 1;
    const end = src.indexOf("'", start);
    if (end === -1 || /[\r\n]/.test(src.slice(start, end))) fail('unterminated literal string');
    i = end + 1;
    return src.slice(start, end);
  };
  const multilineBasicString = () => {
    i += 3;
    i += newlineWidth();
    let out = '';
    for (;;) {
      if (i >= n) fail('unterminated multi-line string');
      if (src.startsWith('"""', i)) {
        let quotes = 3;
        while (quotes < 5 && src[i + quotes] === '"') quotes += 1;
        i += quotes;
        return out + '"'.repeat(quotes - 3);
      }
      if (src[i] !== '\\') {
        out += src[i];
        i += 1;
        continue;
      }
      let next = i + 1;
      while (src[next] === ' ' || src[next] === '\t') next += 1;
      if (src[next] === '\n' || (src[next] === '\r' && src[next + 1] === '\n')) {
        i = next;
        while (i < n && /[ \t\r\n]/.test(src[i])) i += 1;
      } else {
        out += escape();
      }
    }
  };
  const multilineLiteralString = () => {
    i += 3;
    i += newlineWidth();
    const end = src.indexOf("'''", i);
    if (end === -1) fail('unterminated multi-line literal string');
    let quotes = 3;
    while (quotes < 5 && src[end + quotes] === "'") quotes += 1;
    const out = src.slice(i, end) + "'".repeat(quotes - 3);
    i = end + quotes;
    return out;
  };
  const keySegment = () => {
    if (src.startsWith('"""', i) || src.startsWith("'''", i)) fail('invalid key');
    if (src[i] === '"') return basicString();
    if (src[i] === "'") return literalString();
    BARE_KEY.lastIndex = i;
    const match = BARE_KEY.exec(src);
    if (!match) fail('expected a key');
    i += match[0].length;
    return match[0];
  };
  const dottedKey = () => {
    const parts = [keySegment()];
    for (;;) {
      spaces();
      if (src[i] !== '.') return parts;
      i += 1;
      spaces();
      const part = keySegment();
      if (parts.length < KEPT_SEGMENTS) parts.push(part);
    }
  };
  const keyPath = (prefix, key) => [...prefix, ...key].slice(0, KEPT_SEGMENTS);
  const nested = (body) => {
    nesting += 1;
    if (nesting > MAX_NESTING) fail(`values nest more than ${MAX_NESTING} levels deep`);
    body();
    nesting -= 1;
  };
  let value;
  const array = () => {
    i += 1;
    skipBlank();
    if (src[i] === ']') {
      i += 1;
      return;
    }
    for (;;) {
      value(null);
      skipBlank();
      if (src[i] === ',') {
        i += 1;
        skipBlank();
        if (src[i] === ']') {
          i += 1;
          return;
        }
      } else if (src[i] === ']') {
        i += 1;
        return;
      } else {
        fail('expected , or ] in an array');
      }
    }
  };
  const inlineTable = (prefix) => {
    i += 1;
    skipBlank();
    if (src[i] === '}') {
      i += 1;
      return;
    }
    for (;;) {
      const key = dottedKey();
      spaces();
      if (src[i] !== '=') fail('expected = in an inline table');
      i += 1;
      spaces();
      const full = prefix ? keyPath(prefix, key) : null;
      const parsed = value(full);
      if (full) visit(full, parsed.type, parsed.text);
      skipBlank();
      if (src[i] === ',') {
        i += 1;
        skipBlank();
        if (src[i] === '}') {
          i += 1;
          return;
        }
      } else if (src[i] === '}') {
        i += 1;
        return;
      } else {
        fail('expected , or } in an inline table');
      }
    }
  };
  value = (full) => {
    if (src.startsWith('"""', i)) return { type: 'string', text: multilineBasicString() };
    if (src.startsWith("'''", i)) return { type: 'string', text: multilineLiteralString() };
    if (src[i] === '"') return { type: 'string', text: basicString() };
    if (src[i] === "'") return { type: 'string', text: literalString() };
    if (src[i] === '[') {
      nested(array);
      return { type: 'array' };
    }
    if (src[i] === '{') {
      nested(() => inlineTable(full));
      return { type: 'table' };
    }
    SCALAR.lastIndex = i;
    const match = SCALAR.exec(src);
    if (!match) fail('expected a value');
    i += match[0].length;
    return { type: 'scalar' };
  };

  for (;;) {
    skipBlank();
    if (i >= n) return;
    if (src[i] === '[') {
      const arrayTable = src[i + 1] === '[';
      i += arrayTable ? 2 : 1;
      spaces();
      table = dottedKey();
      spaces();
      if (arrayTable ? !src.startsWith(']]', i) : src[i] !== ']') fail('expected ] after a table header');
      i += arrayTable ? 2 : 1;
      visit(table, 'header');
    } else {
      const key = dottedKey();
      spaces();
      if (src[i] !== '=') fail('expected =');
      i += 1;
      spaces();
      const full = keyPath(table, key);
      const parsed = value(full);
      visit(full, parsed.type, parsed.text);
    }
    endOfLine();
  }
}

function shownLabel(label) {
  const chars = Array.from(label);
  const kept = chars.slice(0, MAX_LABEL_CHARS).map((char) => (
    PLAIN_LABEL_CHAR.test(char) ? char : `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`
  ));
  return `${kept.join('')}${chars.length > MAX_LABEL_CHARS ? '...' : ''}`;
}

function readRegularFile(file) {
  const before = fs.statSync(file);
  if (!before.isFile()) throw new Error('is not a regular file');
  if (before.size > MAX_FILE_BYTES) throw new Error('is larger than 1 MiB');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('changed while it was read');
    if (stat.size > MAX_FILE_BYTES) throw new Error('is larger than 1 MiB');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function missing(error) {
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

function describe(error) {
  return error.code || error.message;
}

function danglingLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch (_) {
    return false;
  }
}

function relativeLabel(origin, target) {
  return shownLabel(path.relative(origin, target).split(path.sep).join('/'));
}

function roleFiles(base, origin) {
  const files = [];
  const visited = new Set();
  let count = 0;
  const label = (file) => relativeLabel(origin, file);
  const agents = path.join(base, '.codex', 'agents');
  const walk = (directory, depth) => {
    let real;
    try {
      real = fs.realpathSync.native(directory);
    } catch (error) {
      if (missing(error)) return;
      throw new Error(`${label(directory)}: ${describe(error)}`);
    }
    if (visited.has(real)) return;
    visited.add(real);
    let names;
    try {
      names = fs.readdirSync(directory, { encoding: 'buffer' });
    } catch (error) {
      if (missing(error)) return;
      throw new Error(`${label(directory)}: ${describe(error)}`);
    }
    names.sort(Buffer.compare);
    for (const raw of names) {
      count += 1;
      if (count > MAX_ENTRIES) throw new Error(`${label(agents)} holds more than ${MAX_ENTRIES} entries`);
      const name = raw.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(raw)) {
        throw new Error(`${label(directory)} holds an entry whose name is not valid UTF-8`);
      }
      const full = path.join(directory, name);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (error) {
        if (error.code === 'ENOENT' && danglingLink(full)) continue;
        throw new Error(`${label(full)}: ${describe(error)}`);
      }
      if (stat.isDirectory()) {
        if (depth >= MAX_DEPTH) throw new Error(`${label(full)} is nested more than ${MAX_DEPTH} levels deep`);
        walk(full, depth + 1);
      } else if (/\.toml$/i.test(name)) {
        files.push({ file: full, label: label(full) });
      }
    }
  };
  walk(agents, 0);
  return files;
}

function roleDirectories(projectRoot) {
  const directories = [];
  for (let directory = projectRoot; ; directory = path.dirname(directory)) {
    directories.push(directory);
    if (path.dirname(directory) === directory) return directories;
  }
}

function codexHomes({ home, codexHome, pluginRoot }) {
  const homes = [path.join(home, '.codex')];
  if (typeof codexHome === 'string' && codexHome !== '') homes.push(path.resolve(codexHome));
  const parts = pluginRoot.split(path.sep);
  if (parts.length > 5 && parts[parts.length - 5] === 'plugins' && parts[parts.length - 4] === 'cache') {
    homes.push(parts.slice(0, -5).join(path.sep));
  }
  return homes;
}

function scanFile(file, label, visit) {
  let text;
  try {
    text = readRegularFile(file);
  } catch (error) {
    if (missing(error)) return;
    throw new Error(`${label} ${error.code ? `cannot be read (${error.code})` : error.message}`);
  }
  try {
    visitToml(text, visit);
  } catch (error) {
    throw new Error(`${label} is not readable TOML (${error.message})`);
  }
}

function realDirectory(directory) {
  try {
    return fs.realpathSync.native(directory);
  } catch (_) {
    return null;
  }
}

function definitionIn(directory, origin, role) {
  for (const { file, label } of roleFiles(directory, origin)) {
    let named = false;
    let malformed = false;
    scanFile(file, label, (keyPath, type, text) => {
      if (keyPath.length !== 1 || keyPath[0] !== 'name') return;
      if (type !== 'string') malformed = true;
      else if (text === role) named = true;
    });
    if (named) return label;
    if (malformed) throw new Error(`${label} has a name that is not a string`);
  }
  const config = path.join(directory, '.codex', 'config.toml');
  const label = relativeLabel(origin, config);
  let defined = false;
  scanFile(config, label, (keyPath) => {
    if (keyPath.length === KEPT_SEGMENTS && keyPath[0] === 'agents' && keyPath[1] === role) defined = true;
  });
  return defined ? label : null;
}

function projectRoleDefinition(projectRoot, role, homeDirectories = []) {
  const homes = new Set(homeDirectories.map(realDirectory).filter((home) => home !== null));
  for (const directory of roleDirectories(projectRoot)) {
    const codex = realDirectory(path.join(directory, '.codex'));
    if (codex !== null && homes.has(codex)) continue;
    const label = definitionIn(directory, projectRoot, role);
    if (label !== null) return { label, above: directory !== projectRoot };
  }
  return null;
}

function main(argv, env) {
  const roles = argv.slice(2);
  if (roles.length === 0 || roles.some((role) => role === '' || role.startsWith('-'))) {
    process.stderr.write('usage: codex-project-roles-v1.js <role> [<role> ...]\n');
    return 2;
  }
  if (typeof env.HOME !== 'string' || env.HOME === '') {
    process.stderr.write('codex-project-roles-v1.js: HOME is not set\n');
    return 2;
  }
  let projectRoot;
  let pluginRoot;
  try {
    projectRoot = fs.realpathSync.native(process.cwd());
    pluginRoot = fs.realpathSync.native(path.resolve(__dirname, '..', '..'));
  } catch (error) {
    process.stderr.write(`codex-project-roles-v1.js: ${describe(error)}\n`);
    return 2;
  }
  const homes = codexHomes({ home: env.HOME, codexHome: env.CODEX_HOME, pluginRoot });
  let status = 0;
  for (const role of roles) {
    let line;
    try {
      const source = projectRoleDefinition(projectRoot, role, homes);
      line = source ? `${role} defined ${source.label}` : `${role} undefined`;
      if (source) status = 1;
    } catch (error) {
      line = `${role} unreadable ${error.message}`;
      status = 1;
    }
    process.stdout.write(`${line}\n`);
  }
  return status;
}

if (require.main === module) process.exitCode = main(process.argv, process.env);

module.exports = {
  codexHomes,
  projectRoleDefinition,
};
