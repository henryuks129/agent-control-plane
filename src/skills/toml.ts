// A small TOML reader for Codex's `config.toml`.
//
// Node has no TOML parser and ACP adds no dependency without asking, so this
// reads the part of TOML that agent config files use: tables with dotted and
// quoted names, strings, numbers, booleans, arrays (over several lines) and
// inline tables. Arrays of tables (`[[x]]`) and dates are not read; a file
// that uses them throws, and the caller reports the file instead of guessing.

type Value = string | number | boolean | Value[] | { [key: string]: Value };
type Table = { [key: string]: Value };

class Reader {
  i = 0;
  constructor(readonly text: string) {}

  fail(message: string): never {
    const line = this.text.slice(0, this.i).split('\n').length;
    throw new Error(`line ${line}: ${message}`);
  }

  // Spaces, tabs and comments; with `lines`, newlines too.
  skip(lines: boolean) {
    for (;;) {
      const c = this.text[this.i];
      if (c === ' ' || c === '\t' || c === '\r' || (lines && c === '\n')) this.i++;
      else if (c === '#') while (this.i < this.text.length && this.text[this.i] !== '\n') this.i++;
      else return;
    }
  }

  key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.skip(false);
      const c = this.text[this.i];
      if (c === '"' || c === "'") parts.push(this.string());
      else {
        const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.i));
        if (!match) this.fail('expected a key');
        parts.push(match[0]);
        this.i += match[0].length;
      }
      // Writing a key named __proto__ would change the prototype of every object in ACP.
      if (parts[parts.length - 1] === '__proto__') this.fail('the key __proto__ is not allowed');
      this.skip(false);
      if (this.text[this.i] !== '.') return parts;
      this.i++;
    }
  }

  string(): string {
    const quote = this.text[this.i];
    if (this.text.startsWith(quote.repeat(3), this.i)) {
      const end = this.text.indexOf(quote.repeat(3), this.i + 3);
      if (end < 0) this.fail('unclosed string');
      const raw = this.text.slice(this.i + 3, end).replace(/^\r?\n/, '');
      this.i = end + 3;
      return quote === '"' ? unescape(raw) : raw;
    }
    let out = '';
    for (this.i++; ; this.i++) {
      const c = this.text[this.i];
      if (c === undefined || c === '\n') this.fail('unclosed string');
      if (c === quote) { this.i++; return quote === '"' ? unescape(out) : out; }
      if (c === '\\' && quote === '"') { out += c + this.text[++this.i]; continue; }
      out += c;
    }
  }

  value(): Value {
    this.skip(false);
    const c = this.text[this.i];
    if (c === '"' || c === "'") return this.string();
    if (c === '[') {
      this.i++;
      const items: Value[] = [];
      for (;;) {
        this.skip(true);
        if (this.text[this.i] === ']') { this.i++; return items; }
        items.push(this.value());
        this.skip(true);
        if (this.text[this.i] === ',') this.i++;
        else if (this.text[this.i] !== ']') this.fail('expected , or ]');
      }
    }
    if (c === '{') {
      this.i++;
      const table: Table = {};
      for (;;) {
        this.skip(false);
        if (this.text[this.i] === '}') { this.i++; return table; }
        const key = this.key();
        if (this.text[this.i] !== '=') this.fail('expected =');
        this.i++;
        assign(table, key, this.value(), this);
        this.skip(false);
        if (this.text[this.i] === ',') this.i++;
      }
    }
    const match = /^[^\s,\]}#]+/.exec(this.text.slice(this.i));
    if (!match) this.fail('expected a value');
    this.i += match[0].length;
    if (match[0] === 'true') return true;
    if (match[0] === 'false') return false;
    const number = Number(match[0].replaceAll('_', ''));
    if (Number.isNaN(number)) this.fail(`cannot read ${match[0]}`);
    return number;
  }
}

function unescape(raw: string): string {
  return raw.replace(/\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (_, code: string) => {
    if (code[0] === 'u' || code[0] === 'U') return String.fromCodePoint(parseInt(code.slice(1), 16));
    return ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\' } as Record<string, string>)[code] ?? code;
  });
}

// Keys are written with defineProperty and read only when they are the
// table's own. A plain `table[key] = value` with the key `__proto__` would
// change the table's prototype, and reading `table.__proto__` would return
// Object.prototype, so a config file could change every object in ACP.
function set(table: Table, key: string, value: Value) {
  Object.defineProperty(table, key, { value, enumerable: true, writable: true, configurable: true });
}

function descend(table: Table, keys: string[], reader: Reader): Table {
  let at = table;
  for (const key of keys) {
    if (!Object.hasOwn(at, key)) set(at, key, {});
    const next = at[key];
    if (typeof next !== 'object' || Array.isArray(next)) reader.fail(`${keys.join('.')} is not a table`);
    at = next as Table;
  }
  return at;
}

function assign(table: Table, keys: string[], value: Value, reader: Reader) {
  set(descend(table, keys.slice(0, -1), reader), keys[keys.length - 1], value);
}

export function parseToml(text: string): Table {
  const reader = new Reader(text);
  const root: Table = {};
  let current = root;
  for (;;) {
    reader.skip(true);
    if (reader.i >= text.length) return root;
    if (text[reader.i] === '[') {
      if (text[reader.i + 1] === '[') reader.fail('arrays of tables are not supported');
      reader.i++;
      const keys = reader.key();
      if (text[reader.i] !== ']') reader.fail('expected ]');
      reader.i++;
      current = descend(root, keys, reader);
    } else {
      const keys = reader.key();
      if (text[reader.i] !== '=') reader.fail('expected =');
      reader.i++;
      assign(current, keys, reader.value(), reader);
    }
    reader.skip(false);
    if (reader.i < text.length && text[reader.i] !== '\n') reader.fail('expected the end of the line');
  }
}
