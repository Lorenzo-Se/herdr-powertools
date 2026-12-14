// Vim keys for a text field: normal, insert, visual and visual-line modes. A pure function of the
// text, the selection and the key pressed; nothing here touches the app. The field stays the app's
// own (TextareaState, EditorState): in insert mode it types as ever, and in the other modes this
// says what each key does to its text and selection.
//
// The same file is in herdr-chat (mods/chat) and herdr-powertools (mods/file-editor): keep the two
// the same.
//
//   const r = press(state, text, selection, key, { scroll });
//   r.state   the next state (`state` is left as it was)
//   r.text    the text now (the same string when nothing changed)
//   r.sel     the selection to show: one character in normal mode, the block cursor
//   r.handled whether the key was taken (false: the field or the app gets it)
//   r.action  null, "escape" (Esc in normal mode with nothing pending: the app's own Esc), or
//             { scroll: "down" | "up" | "half-down" | "half-up" | "top" | "bottom", count }
//             (opts.scroll and no text: j k Ctrl+D Ctrl+U gg G move the view around the field)
//
// Offsets are UTF-16, as the app's selections are. A click or a drag in the field is noticed by
// the selection differing from the one last shown: a range becomes visual mode.

/** @typedef {"normal" | "insert" | "visual" | "visual-line"} Mode */
/** @typedef {{ start: number, end: number }} Range */
/** @typedef {{ text: string, cursor: number }} Snapshot */
/**
 * @typedef {object} State
 * @property {Mode} mode
 * @property {string[]} pending the keys of a command not finished yet ("2", "d", "f")
 * @property {{ text: string, linewise: boolean }} register what y, d and c took, for p
 * @property {number} cursor
 * @property {number} anchor where visual mode began
 * @property {number | null} col the column j and k keep
 * @property {Snapshot[]} undo
 * @property {Snapshot[]} redo
 * @property {{ keys: string[], typed: string } | null} last the last change, for `.`
 * @property {{ keys: string[], base: string, snapshot: Snapshot } | null} insert the insert under way
 * @property {{ name: string, ch: string } | null} find the last f t F T, for ; and ,
 * @property {Range | null} shown the selection last shown
 * @property {boolean} [replaying] `.` is running the last change again
 */

export const LABELS = { normal: "NORMAL", insert: "INSERT", visual: "VISUAL", "visual-line": "VISUAL LINE" };
const UNDO_MOST = 200;
// Named keys this knows. Any other named key passes.
const NAMED = new Set(["esc", "enter", "backspace", "delete", "left", "right", "up", "down", "tab", "ctrl-r", "ctrl-d", "ctrl-u"]);
const MOTIONS = new Set(["h", "j", "k", "l", "w", "b", "e", "W", "B", "E", "0", "^", "$", "G", "+", "-", "_", ";", ",", " ",
  "left", "right", "up", "down", "backspace", "enter", "ctrl-d", "ctrl-u"]);
const NORMAL = new Set(["x", "X", "D", "C", "Y", "s", "S", "p", "P", "J", "u", "ctrl-r", "i", "I", "a", "A", "o", "O", "v", "V", "~", ".", "delete"]);
const VISUAL = new Set(["d", "x", "X", "D", "c", "s", "C", "S", "y", "Y", "p", "P", "J", "~", "u", "U", "o", "O", "v", "V", "delete"]);
const PAIRS = { "(": "()", ")": "()", b: "()", "[": "[]", "]": "[]", "{": "{}", "}": "{}", B: "{}", "<": "<>", ">": "<>" };
const MORE = "more", BAD = "bad";

/**
 * A new state. In insert mode, call `insert()` once the text is known, so `u` can undo the typing.
 * @param {Mode} [mode]
 * @returns {State}
 */
export function create(mode = "normal") {
  return { mode, pending: [], register: { text: "", linewise: false }, cursor: 0, anchor: 0, col: null,
    undo: [], redo: [], last: null, insert: null, find: null, shown: null };
}

/**
 * The field was put in insert mode from outside (a new state, a sent message): what is typed from
 * here is one change for `u` and `.`.
 * @param {State} state @param {string} text @param {Range} sel
 * @returns {State}
 */
export function insert(state, text, sel) {
  const s = copy(state);
  s.mode = "insert";
  s.pending = [];
  s.cursor = clampTo(text, sel.end);
  begin(s, text, ["i"], { text, cursor: s.cursor });
  s.shown = selection(s, text);
  return s;
}

/** What the mode line says: "NORMAL", "VISUAL 2d". @param {State} s */
export function label(s) {
  return LABELS[s.mode] + (s.pending.length ? ` ${s.pending.join("")}` : "");
}

/**
 * The key a KeyEvent stands for here, or null: a chord with Cmd (the app's), a named key this
 * doesn't know. A key that types a character is that character.
 * @param {{ key?: string, keystroke?: string, key_char?: string, modifiers?: Record<string, boolean> }} e
 */
export function keyOf(e) {
  const m = e.modifiers ?? {};
  if (m.platform || m.function) return null;
  const k = e.keystroke ?? "";
  if (k === "escape" || k === "ctrl-[") return "esc";
  if (m.control) return NAMED.has(k) ? k : null;
  if (!m.alt && !m.shift && NAMED.has(k)) return k;
  const ch = e.key_char;
  return ch && [...ch].length === 1 && ch >= " " ? ch : null;
}

/** The selection the state shows. @param {State} s @param {string} text @returns {Range} */
export function selection(s, text) {
  const n = text.length;
  if (s.mode === "insert") return { start: s.cursor, end: s.cursor };
  if (s.mode === "normal") return s.cursor < n ? { start: s.cursor, end: s.cursor + 1 } : { start: s.cursor, end: s.cursor };
  const a = Math.min(s.anchor, s.cursor), b = Math.max(s.anchor, s.cursor);
  if (s.mode === "visual-line") return { start: lineStart(text, a), end: lineEndIncl(text, b) };
  return { start: a, end: Math.min(b + 1, n) };
}

/**
 * The smallest edit from `a` to `b`: replace [start, end) of `a` with `insert`. Never splits a
 * surrogate pair.
 * @param {string} a @param {string} b
 */
export function diff(a, b) {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  if (p > 0 && high(a.charCodeAt(p - 1))) p--;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  if (q > 0 && low(a.charCodeAt(a.length - q))) q--;
  return { start: p, end: a.length - q, insert: b.slice(p, b.length - q) };
}

/**
 * One key. See the top of the file.
 * @param {State} state @param {string} text @param {Range} sel @param {string} key
 * @param {{ scroll?: boolean, half?: number }} [opts] half: the lines Ctrl+D and Ctrl+U move
 */
export function press(state, text, sel, key, opts = {}) {
  const s = copy(state);
  sync(s, text, sel);
  const done = (/** @type {string} */ t, handled = true, action = /** @type {any} */ (null)) => {
    s.shown = selection(s, t);
    return { state: s, text: t, sel: s.shown, handled, action };
  };
  if (key === "ctrl-[") key = "esc";
  if (key.length > 1 && !NAMED.has(key)) return done(text, false);
  if (s.mode === "insert") {
    if (key !== "esc") return { state, text, sel, handled: false, action: null };
    leave(s, text);
    s.cursor = Math.max(lineStart(text, s.cursor), s.cursor - 1);
    return done(text);
  }
  if (key === "esc") {
    if (s.pending.length) s.pending = [];
    else if (s.mode !== "normal") s.mode = "normal";
    else return done(text, false, "escape");
    s.cursor = clampNormal(text, s.cursor);
    return done(text);
  }
  s.pending.push(key);
  const cmd = parse(s.pending, s.mode !== "normal");
  if (cmd === MORE) return done(text);
  const keys = s.pending;
  s.pending = [];
  if (cmd === BAD) return done(text);
  if (opts.scroll && s.mode === "normal" && !text.trim()) {
    const to = scrollOf(cmd);
    if (to) return done(text, true, { scroll: to, count: cmd.count ?? 1 });
  }
  const next = run(s, text, cmd, keys, opts);
  if (s.mode !== "insert") s.cursor = clampNormal(next, s.cursor);
  return done(next);
}

// ---- state --------------------------------------------------------------------------------

/** @param {State} s @returns {State} */
function copy(s) {
  return { ...s, pending: [...s.pending], undo: [...s.undo], redo: [...s.redo] };
}

// The selection is not the one last shown: the person clicked or dragged in the field (or the
// app set the text). A range in normal or visual mode is visual mode; a cursor is normal mode.
/** @param {State} s @param {string} text @param {Range} sel */
function sync(s, text, sel) {
  const was = s.shown;
  s.cursor = clampTo(text, s.cursor);
  s.anchor = clampTo(text, s.anchor);
  if (was && was.start === sel.start && was.end === sel.end) return;
  s.col = null;
  if (s.mode === "insert") { s.cursor = clampTo(text, sel.end); return; }
  if (sel.end - sel.start > 1) {
    if (s.mode === "normal") s.mode = "visual";
    s.anchor = sel.start;
    s.cursor = sel.end - 1;
  } else {
    s.mode = "normal";
    s.cursor = clampNormal(text, sel.start);
  }
}

// Insert mode begins: `snapshot` is the text before the command that began it, for `u`.
/** @param {State} s @param {string} text @param {string[]} keys @param {Snapshot} snapshot */
function begin(s, text, keys, snapshot) {
  s.mode = "insert";
  s.insert = { keys, base: text, snapshot };
  remember(s, snapshot);
}

// Insert mode ends: what was typed is the change `.` repeats, and nothing typed is no undo step.
/** @param {State} s @param {string} text */
function leave(s, text) {
  const ins = s.insert;
  s.mode = "normal";
  s.insert = null;
  if (!ins) return;
  if (text === ins.snapshot.text) s.undo.pop();
  s.last = { keys: ins.keys, typed: diff(ins.base, text).insert };
}

/** @param {State} s @param {Snapshot} snap */
function remember(s, snap) {
  s.undo.push(snap);
  if (s.undo.length > UNDO_MOST) s.undo.shift();
  s.redo = [];
}

// ---- parsing ------------------------------------------------------------------------------

/** @param {string[]} keys @param {number} i @returns {[number | null, number]} */
function readCount(keys, i) {
  let n = "";
  while (i < keys.length && /^[0-9]$/.test(keys[i]) && (n || keys[i] !== "0")) n += keys[i++];
  return [n ? Number(n) : null, i];
}

/** @param {string[]} keys @param {number} i */
function readMotion(keys, i) {
  const k = keys[i];
  if (k === undefined) return MORE;
  if (k === "f" || k === "t" || k === "F" || k === "T") {
    if (i + 1 >= keys.length) return MORE;
    return keys[i + 1].length === 1 ? { name: k, ch: keys[i + 1] } : BAD;
  }
  if (k === "g") {
    if (i + 1 >= keys.length) return MORE;
    return keys[i + 1] === "g" ? { name: "gg", ch: "" } : keys[i + 1] === "e" ? { name: "ge", ch: "" } : BAD;
  }
  return MOTIONS.has(k) ? { name: k, ch: "" } : BAD;
}

/**
 * @typedef {{ name: string, ch: string }} Motion
 * @typedef {{ kind: "motion", count: number | null, motion: Motion }
 *   | { kind: "op", op: string, count: number | null, line?: boolean, motion?: Motion, obj?: { inner: boolean, ch: string } }
 *   | { kind: "cmd", name: string, count: number | null, ch?: string }} Command
 */

/** @param {string[]} keys @param {boolean} visual @returns {Command | typeof MORE | typeof BAD} */
function parse(keys, visual) {
  const [count, i] = readCount(keys, 0);
  if (i >= keys.length) return MORE;
  const k = keys[i];
  if (!visual && (k === "d" || k === "c" || k === "y")) {
    const [more, j] = readCount(keys, i + 1);
    if (j >= keys.length) return MORE;
    const total = count || more ? (count ?? 1) * (more ?? 1) : null;
    if (keys[j] === k) return { kind: "op", op: k, count: total, line: true };
    if (keys[j] === "i" || keys[j] === "a") {
      if (j + 1 >= keys.length) return MORE;
      return { kind: "op", op: k, count: total, obj: { inner: keys[j] === "i", ch: keys[j + 1] } };
    }
    const m = readMotion(keys, j);
    return typeof m === "string" ? m : { kind: "op", op: k, count: total, motion: m };
  }
  if (k === "r") {
    if (i + 1 >= keys.length) return MORE;
    return keys[i + 1].length === 1 ? { kind: "cmd", name: "r", count, ch: keys[i + 1] } : BAD;
  }
  if ((visual ? VISUAL : NORMAL).has(k)) return { kind: "cmd", name: k, count };
  const m = readMotion(keys, i);
  return typeof m === "string" ? m : { kind: "motion", count, motion: m };
}

/** @param {Command} cmd */
function scrollOf(cmd) {
  if (cmd.kind !== "motion") return null;
  const name = cmd.motion.name;
  return name === "j" ? "down" : name === "k" ? "up" : name === "ctrl-d" ? "half-down" : name === "ctrl-u" ? "half-up"
    : name === "gg" ? "top" : name === "G" ? "bottom" : null;
}

// ---- running a command ----------------------------------------------------------------------

/**
 * @param {State} s @param {string} text @param {Command} cmd @param {string[]} keys
 * @param {{ half?: number }} opts @returns {string}
 */
function run(s, text, cmd, keys, opts) {
  const before = { text, cursor: s.cursor };
  if (cmd.kind === "motion") {
    const t = target(s, text, s.cursor, cmd.motion, cmd.count, false, opts);
    if (t) s.cursor = t.to;
    return text;
  }
  const visual = s.mode === "visual" || s.mode === "visual-line";
  if (cmd.kind === "cmd" && (cmd.name === "u" && !visual || cmd.name === "ctrl-r")) return history(s, text, cmd.name === "u", cmd.count ?? 1);
  if (cmd.kind === "cmd" && cmd.name === ".") return repeat(s, text, cmd.count, opts);
  const next = visual ? visualCmd(s, text, /** @type {any} */ (cmd)) : change(s, text, cmd, opts);
  if (s.mode === "insert") begin(s, next, keys, before);
  else if (next !== text) {
    remember(s, before);
    if (!s.replaying) s.last = { keys, typed: "" };
  }
  return next;
}

/** @param {State} s @param {string} text @param {boolean} back @param {number} count */
function history(s, text, back, count) {
  const from = back ? s.undo : s.redo, to = back ? s.redo : s.undo;
  for (let i = 0; i < count && from.length; i++) {
    const snap = /** @type {Snapshot} */ (from.pop());
    to.push({ text, cursor: s.cursor });
    text = snap.text;
    s.cursor = snap.cursor;
  }
  return text;
}

// `.`: the last change's keys again, then what was typed after them.
/** @param {State} s @param {string} text @param {number | null} count @param {{ half?: number }} opts */
function repeat(s, text, count, opts) {
  if (!s.last) return text;
  const { keys, typed } = s.last;
  const [, i] = readCount(keys, 0);
  const again = count ? [...String(count), ...keys.slice(i)] : keys;
  s.replaying = true;
  let r = { state: s, text };
  for (const k of again) r = press(r.state, r.text, selection(r.state, r.text), k, opts);
  if (r.state.mode === "insert") {
    const c = r.state.cursor;
    r.text = r.text.slice(0, c) + typed + r.text.slice(c);
    r.state.cursor = c + typed.length;
    r = press(r.state, r.text, selection(r.state, r.text), "esc", opts);
  }
  Object.assign(s, r.state, { replaying: false, last: { keys, typed } });
  return r.text;
}

/** @param {State} s @param {string} text @param {Command} cmd @param {{ half?: number }} opts @returns {string} */
function change(s, text, cmd, opts) {
  const cur = s.cursor, n = cmd.count ?? 1;
  if (cmd.kind === "op") {
    let r = null;
    if (cmd.line) {
      const last = vertical(text, cur, 1, n - 1, 0);
      r = { start: lineStart(text, cur), end: lineEndIncl(text, last ?? cur), linewise: true };
    } else if (cmd.obj) r = textObject(text, cur, cmd.obj.inner, cmd.obj.ch);
    else if (cmd.motion) {
      let m = cmd.motion;
      // cw on a word is ce: it leaves the space after it.
      if (cmd.op === "c" && (m.name === "w" || m.name === "W") && cls(text[cur], false) !== 0) m = { name: m.name === "w" ? "e" : "E", ch: "" };
      const t = target(s, text, cur, m, cmd.count, true, opts);
      if (t) r = rangeOf(text, cur, t);
    }
    return r ? operate(s, text, cmd.op, r) : text;
  }
  const name = cmd.name;
  const ls = lineStart(text, cur), le = lineEnd(text, cur);
  const op = (/** @type {string} */ o, /** @type {string} */ motion, count = cmd.count) => change(s, text, { kind: "op", op: o, count, motion: { name: motion, ch: "" } }, opts);
  switch (name) {
    case "x": case "delete": return le > ls ? op("d", "l") : text;
    case "X": return op("d", "h");
    case "D": return op("d", "$");
    case "C": return op("c", "$");
    case "s": return le > ls ? op("c", "l") : (s.mode = "insert", text);
    case "S": return change(s, text, { kind: "op", op: "c", count: cmd.count, line: true }, opts);
    case "Y": return change(s, text, { kind: "op", op: "y", count: cmd.count, line: true }, opts);
    case "p": case "P": return put(s, text, cur, name === "P", n);
    case "J": return join(s, text, cur, Math.max(2, n));
    case "r": {
      if (cur + n > le) return text;
      s.cursor = cur + n - 1;
      return text.slice(0, cur) + /** @type {string} */ (cmd.ch).repeat(n) + text.slice(cur + n);
    }
    case "~": {
      const end = Math.min(cur + n, le);
      s.cursor = Math.min(end, Math.max(ls, le - 1));
      return text.slice(0, cur) + flip(text.slice(cur, end)) + text.slice(end);
    }
    case "i": s.mode = "insert"; return text;
    case "a": s.cursor = le > ls ? cur + 1 : cur; s.mode = "insert"; return text;
    case "I": s.cursor = firstNonBlank(text, ls); s.mode = "insert"; return text;
    case "A": s.cursor = le; s.mode = "insert"; return text;
    case "o": case "O": {
      const indent = text.slice(ls, firstNonBlank(text, ls));
      s.mode = "insert";
      if (name === "o") { s.cursor = le + 1 + indent.length; return `${text.slice(0, le)}\n${indent}${text.slice(le)}`; }
      s.cursor = ls + indent.length;
      return `${text.slice(0, ls)}${indent}\n${text.slice(ls)}`;
    }
    case "v": case "V": s.mode = name === "v" ? "visual" : "visual-line"; s.anchor = cur; return text;
  }
  return text;
}

// d, c or y over `r`. A linewise range holds whole lines with their line breaks.
/** @param {State} s @param {string} text @param {string} op @param {{ start: number, end: number, linewise: boolean }} r */
function operate(s, text, op, r) {
  let { start, end } = r;
  const taken = text.slice(start, end);
  s.register = { text: r.linewise && !taken.endsWith("\n") ? `${taken}\n` : taken, linewise: r.linewise };
  if (op === "y") {
    if (!r.linewise) s.cursor = start;
    return text;
  }
  if (op === "c") {
    s.mode = "insert";
    if (!r.linewise) { s.cursor = start; return text.slice(0, start) + text.slice(end); }
    const indent = text.slice(start, firstNonBlank(text, start));
    const stop = text[end - 1] === "\n" ? end - 1 : end;
    s.cursor = start + indent.length;
    return text.slice(0, start) + indent + text.slice(stop);
  }
  if (!r.linewise) { s.cursor = start; return text.slice(0, start) + text.slice(end); }
  // The last lines, with no line break after them: the one before them goes.
  if (end === text.length && text[end - 1] !== "\n" && start > 0) start--;
  const next = text.slice(0, start) + text.slice(end);
  s.cursor = firstNonBlank(next, lineStart(next, Math.min(start, next.length)));
  return next;
}

/** @param {State} s @param {string} text @param {number} cur @param {boolean} before @param {number} count */
function put(s, text, cur, before, count) {
  const reg = s.register;
  if (!reg.text) return text;
  const body = reg.text.repeat(count);
  if (reg.linewise) {
    if (before) {
      const at = lineStart(text, cur);
      s.cursor = firstNonBlank(text.slice(0, at) + body, at);
      return text.slice(0, at) + body + text.slice(at);
    }
    const le = lineEnd(text, cur);
    if (le < text.length) {
      s.cursor = firstNonBlank(text.slice(0, le + 1) + body, le + 1);
      return text.slice(0, le + 1) + body + text.slice(le + 1);
    }
    const next = `${text}\n${body.slice(0, -1)}`;
    s.cursor = firstNonBlank(next, le + 1);
    return next;
  }
  const at = before || cur >= text.length || text[cur] === "\n" ? cur : cur + 1;
  s.cursor = at + body.length - 1;
  return text.slice(0, at) + body + text.slice(at);
}

// J: `lines` lines into one, a space between (none after an empty line or before a ")").
/** @param {State} s @param {string} text @param {number} cur @param {number} lines */
function join(s, text, cur, lines) {
  const ls = lineStart(text, cur);
  for (let k = 1; k < lines; k++) {
    const le = lineEnd(text, ls);
    if (le >= text.length) break;
    const from = firstNonBlank(text, le + 1);
    const next = text.slice(from, lineEnd(text, from));
    const sep = le === ls || next === "" || next.startsWith(")") || /\s$/.test(text.slice(ls, le)) ? "" : " ";
    text = text.slice(0, le) + sep + text.slice(from);
    s.cursor = le;
  }
  return text;
}

/** @param {State} s @param {string} text @param {{ name: string, count: number | null, ch?: string }} cmd */
function visualCmd(s, text, cmd) {
  const name = cmd.name;
  const lines = s.mode === "visual-line" || "DXYCS".includes(name);
  const a = Math.min(s.anchor, s.cursor), b = Math.max(s.anchor, s.cursor);
  const r = lines ? { start: lineStart(text, a), end: lineEndIncl(text, b), linewise: true }
    : { start: a, end: Math.min(b + 1, text.length), linewise: false };
  const leaveTo = (/** @type {number} */ c) => { s.mode = "normal"; s.cursor = c; };
  switch (name) {
    case "v": case "V":
      if (s.mode === (name === "v" ? "visual" : "visual-line")) s.mode = "normal";
      else s.mode = name === "v" ? "visual" : "visual-line";
      return text;
    case "o": case "O": [s.anchor, s.cursor] = [s.cursor, s.anchor]; return text;
    case "d": case "x": case "X": case "D": case "delete": s.mode = "normal"; return operate(s, text, "d", r);
    case "c": case "s": case "C": case "S": return operate(s, text, "c", r);
    case "y": case "Y": s.mode = "normal"; operate(s, text, "y", r); s.cursor = r.start; return text;
    case "p": case "P": {
      const reg = s.register;
      s.mode = "normal";
      const cut = operate(s, text, "d", r);
      s.register = reg;
      const next = cut.slice(0, r.start) + reg.text + cut.slice(r.start);
      s.register = { text: text.slice(r.start, r.end), linewise: r.linewise };
      s.cursor = Math.max(r.start, r.start + reg.text.length - 1);
      return next;
    }
    case "J": leaveTo(a); return join(s, text, a, Math.max(2, lineIndex(text, b) - lineIndex(text, a) + 1));
    case "r": leaveTo(r.start); return text.slice(0, r.start) + text.slice(r.start, r.end).replace(/[^\n]/g, /** @type {string} */ (cmd.ch)) + text.slice(r.end);
    case "~": case "u": case "U": {
      const part = text.slice(r.start, r.end);
      leaveTo(r.start);
      return text.slice(0, r.start) + (name === "~" ? flip(part) : name === "u" ? part.toLowerCase() : part.toUpperCase()) + text.slice(r.end);
    }
  }
  return text;
}

// ---- motions ------------------------------------------------------------------------------

/**
 * Where a motion goes from `cur`, and how an operator takes it: up to it (exclusive), with it
 * (inclusive), or whole lines. Null: it can't go.
 * @param {State} s @param {string} text @param {number} cur @param {Motion} m @param {number | null} count
 * @param {boolean} forOp @param {{ half?: number }} opts
 * @returns {{ to: number, type: "exclusive" | "inclusive" | "linewise" } | null}
 */
function target(s, text, cur, m, count, forOp, opts) {
  const n = count ?? 1;
  const ls = lineStart(text, cur), le = lineEnd(text, cur);
  const name = m.name;
  const vert = (/** @type {number} */ dir, /** @type {number} */ lines) => {
    const col = s.col ?? cur - ls;
    const to = vertical(text, cur, dir, lines, col);
    if (to === null) return null;
    s.col = col;
    return { to, type: /** @type {const} */ ("linewise") };
  };
  if (!["j", "k", "up", "down", "ctrl-d", "ctrl-u"].includes(name)) s.col = null;
  switch (name) {
    case "h": case "left": case "backspace": return cur > ls ? { to: Math.max(ls, cur - n), type: "exclusive" } : null;
    case "l": case "right": case " ": {
      const last = forOp ? le : Math.max(ls, le - 1);
      return cur < last ? { to: Math.min(last, cur + n), type: "exclusive" } : null;
    }
    case "j": case "down": return vert(1, n);
    case "k": case "up": return vert(-1, n);
    case "ctrl-d": return vert(1, (count ?? opts.half ?? 10));
    case "ctrl-u": return vert(-1, (count ?? opts.half ?? 10));
    case "enter": case "+": case "-": case "_": {
      const to = name === "_" ? vertical(text, cur, 1, n - 1, 0) : vertical(text, cur, name === "-" ? -1 : 1, n, 0);
      return to === null ? null : { to: firstNonBlank(text, lineStart(text, to)), type: "linewise" };
    }
    case "0": return { to: ls, type: "exclusive" };
    case "^": return { to: firstNonBlank(text, ls), type: "exclusive" };
    case "$": {
      s.col = Infinity;
      const end = lineEnd(text, vertical(text, cur, 1, n - 1, 0) ?? cur);
      const start = lineStart(text, end);
      return end > start ? { to: end - 1, type: "inclusive" } : { to: start, type: "exclusive" };
    }
    case "gg": case "G": {
      const line = count ?? (name === "gg" ? 1 : Infinity);
      return { to: firstNonBlank(text, nthLine(text, line)), type: "linewise" };
    }
    case "w": case "W": {
      let to = cur;
      for (let i = 0; i < n; i++) to = wordStart(text, to, name === "W");
      if (to === cur) return null;
      // An operator stops at the end of the line, not at the next line's first word.
      const start = lineStart(text, to);
      if (forOp && start > cur && /^\s*$/.test(text.slice(start, to))) to = Math.max(cur, start - 1);
      return { to: forOp ? to : Math.min(to, text.length), type: "exclusive" };
    }
    case "e": case "E": {
      let to = cur;
      for (let i = 0; i < n; i++) to = wordEnd(text, to, name === "E");
      return to === cur ? null : { to, type: "inclusive" };
    }
    case "b": case "B": {
      let to = cur;
      for (let i = 0; i < n; i++) to = wordBack(text, to, name === "B");
      return to === cur ? null : { to, type: "exclusive" };
    }
    case "ge": {
      let to = cur;
      for (let i = 0; i < n; i++) to = wordEndBack(text, to);
      return to === cur ? null : { to, type: "inclusive" };
    }
    case "f": case "F": case "t": case "T": s.find = { name, ch: m.ch }; return findIn(text, cur, name, m.ch, n);
    case ";": case ",": {
      const f = s.find;
      if (!f) return null;
      const dir = name === ";" ? f.name : { f: "F", F: "f", t: "T", T: "t" }[f.name] ?? f.name;
      return findIn(text, cur, dir, f.ch, n, true);
    }
  }
  return null;
}

/** @param {string} text @param {number} cur @param {string} name @param {string} ch @param {number} n @param {boolean} [again] */
function findIn(text, cur, name, ch, n, again = false) {
  const ls = lineStart(text, cur), le = lineEnd(text, cur);
  const fwd = name === "f" || name === "t";
  // t and T again from right before the character: the next one, not the same.
  let i = cur + (again && name === "t" ? 1 : again && name === "T" ? -1 : 0);
  for (let k = 0; k < n; k++) {
    i = fwd ? text.indexOf(ch, i + 1) : i > 0 ? text.lastIndexOf(ch, i - 1) : -1;
    if (i < 0 || (fwd ? i >= le : i < ls)) return null;
  }
  if (name === "t") i--;
  if (name === "T") i++;
  return { to: i, type: fwd ? /** @type {const} */ ("inclusive") : /** @type {const} */ ("exclusive") };
}

/** @param {string} text @param {number} cur @param {{ to: number, type: string }} t */
function rangeOf(text, cur, t) {
  const a = Math.min(cur, t.to), b = Math.max(cur, t.to);
  if (t.type === "linewise") return { start: lineStart(text, a), end: lineEndIncl(text, b), linewise: true };
  return { start: a, end: t.type === "inclusive" ? Math.min(b + 1, text.length) : b, linewise: false };
}

// The line start `lines` lines away (down when dir > 0), at `col` or the line's last character.
// Null when it can't move at all.
/** @param {string} text @param {number} cur @param {number} dir @param {number} lines @param {number} col */
function vertical(text, cur, dir, lines, col) {
  let ls = lineStart(text, cur), moved = 0;
  for (; moved < lines; moved++) {
    if (dir > 0) {
      const le = lineEnd(text, ls);
      if (le >= text.length) break;
      ls = le + 1;
    } else {
      if (ls === 0) break;
      ls = lineStart(text, ls - 1);
    }
  }
  if (lines > 0 && moved === 0) return null;
  const le = lineEnd(text, ls);
  return Math.min(ls + col, Math.max(ls, le - 1));
}

// ---- words ----------------------------------------------------------------------------------

// 0 blank, 1 a word's character, 2 punctuation. W, B and E: every non-blank is a word's.
/** @param {string | undefined} c @param {boolean} big */
function cls(c, big) {
  if (c === undefined || /\s/.test(c)) return 0;
  if (big) return 1;
  return /[\p{L}\p{N}_]/u.test(c) ? 1 : 2;
}

// An empty line counts as a word.
/** @param {string} text @param {number} i */
const emptyLine = (text, i) => text[i] === "\n" && (i === 0 || text[i - 1] === "\n");

/** @param {string} text @param {number} i @param {boolean} big */
function wordStart(text, i, big) {
  const n = text.length;
  if (i >= n) return n;
  const c = cls(text[i], big);
  if (c) while (i < n && cls(text[i], big) === c) i++;
  else if (emptyLine(text, i)) i++;
  while (i < n && cls(text[i], big) === 0) {
    if (emptyLine(text, i)) return i;
    i++;
  }
  return i;
}

/** @param {string} text @param {number} i @param {boolean} big */
function wordEnd(text, i, big) {
  const n = text.length;
  i++;
  while (i < n && cls(text[i], big) === 0) i++;
  if (i >= n) return Math.max(0, n - 1);
  const c = cls(text[i], big);
  while (i + 1 < n && cls(text[i + 1], big) === c) i++;
  return i;
}

/** @param {string} text @param {number} i @param {boolean} big */
function wordBack(text, i, big) {
  i--;
  while (i > 0 && cls(text[i], big) === 0) {
    if (emptyLine(text, i)) return i;
    i--;
  }
  if (i <= 0) return 0;
  const c = cls(text[i], big);
  while (i > 0 && cls(text[i - 1], big) === c) i--;
  return i;
}

/** @param {string} text @param {number} i */
function wordEndBack(text, i) {
  const c = cls(text[i], false);
  if (c) while (i > 0 && cls(text[i - 1], false) === c) i--;
  i--;
  while (i > 0 && cls(text[i], false) === 0 && !emptyLine(text, i)) i--;
  return Math.max(0, i);
}

// ---- text objects ---------------------------------------------------------------------------

/** @param {string} text @param {number} cur @param {boolean} inner @param {string} ch */
function textObject(text, cur, inner, ch) {
  if (ch === "w" || ch === "W") return wordObject(text, cur, inner, ch === "W");
  if (ch === '"' || ch === "'" || ch === "`") return quoteObject(text, cur, inner, ch);
  const pair = PAIRS[/** @type {keyof typeof PAIRS} */ (ch)];
  return pair ? pairObject(text, cur, inner, pair[0], pair[1]) : null;
}

/** @param {string} text @param {number} cur @param {boolean} inner @param {boolean} big */
function wordObject(text, cur, inner, big) {
  const ls = lineStart(text, cur), le = lineEnd(text, cur);
  if (ls === le) return null;
  const blank = (/** @type {number} */ i) => text[i] === " " || text[i] === "\t";
  const c = cls(text[cur], big);
  let a = cur, b = cur + 1;
  while (a > ls && cls(text[a - 1], big) === c) a--;
  while (b < le && cls(text[b], big) === c) b++;
  if (!inner && c) {
    let e = b;
    while (e < le && blank(e)) e++;
    if (e > b) b = e;
    else while (a > ls && blank(a - 1)) a--;
  } else if (!inner && b < le) {
    const c2 = cls(text[b], big);
    while (b < le && cls(text[b], big) === c2) b++;
  }
  return { start: a, end: b, linewise: false };
}

/** @param {string} text @param {number} cur @param {boolean} inner @param {string} q */
function quoteObject(text, cur, inner, q) {
  const ls = lineStart(text, cur), le = lineEnd(text, cur);
  const at = [];
  for (let i = ls; i < le; i++) if (text[i] === q && text[i - 1] !== "\\") at.push(i);
  for (let k = 0; k + 1 < at.length; k += 2) {
    if (at[k + 1] < cur) continue;
    return inner ? { start: at[k] + 1, end: at[k + 1], linewise: false } : { start: at[k], end: at[k + 1] + 1, linewise: false };
  }
  return null;
}

/** @param {string} text @param {number} cur @param {boolean} inner @param {string} open @param {string} close */
function pairObject(text, cur, inner, open, close) {
  let a = -1, depth = 0;
  for (let i = text[cur] === close ? cur - 1 : cur; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open) { if (!depth) { a = i; break; } depth--; }
  }
  if (a < 0) return null;
  let b = -1;
  depth = 0;
  for (let i = a + 1; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close) { if (!depth) { b = i; break; } depth--; }
  }
  if (b < 0) return null;
  if (!inner) return { start: a, end: b + 1, linewise: false };
  // A block over several lines: its lines, not the line breaks after the brackets.
  let start = a + 1, end = b;
  if (text[start] === "\n") start++;
  const nl = text.lastIndexOf("\n", end - 1);
  if (nl >= start && /^[ \t]*$/.test(text.slice(nl + 1, end))) end = nl + 1;
  return { start, end: Math.max(start, end), linewise: false };
}

// ---- lines ----------------------------------------------------------------------------------

/** @param {string} text @param {number} i */
export function lineStart(text, i) {
  return i <= 0 ? 0 : text.lastIndexOf("\n", i - 1) + 1;
}

/** Where the line's line break is (or the text's end). @param {string} text @param {number} i */
export function lineEnd(text, i) {
  const e = text.indexOf("\n", i);
  return e < 0 ? text.length : e;
}

/** @param {string} text @param {number} i */
function lineEndIncl(text, i) {
  const e = lineEnd(text, i);
  return e < text.length ? e + 1 : e;
}

/** @param {string} text @param {number} ls */
function firstNonBlank(text, ls) {
  let i = ls;
  while (text[i] === " " || text[i] === "\t") i++;
  return i;
}

/** The start of line `n` (from 1); past the end, the last line. @param {string} text @param {number} n */
function nthLine(text, n) {
  let ls = 0;
  for (let k = 1; k < n; k++) {
    const e = text.indexOf("\n", ls);
    if (e < 0) break;
    ls = e + 1;
  }
  return ls;
}

/** @param {string} text @param {number} i */
function lineIndex(text, i) {
  let n = 0;
  for (let k = text.indexOf("\n"); k >= 0 && k < i; k = text.indexOf("\n", k + 1)) n++;
  return n;
}

/** @param {string} text @param {number} i */
function clampTo(text, i) {
  return Math.max(0, Math.min(Number.isFinite(i) ? i : 0, text.length));
}

// In normal mode the cursor stands on a character: not on a line break, unless the line is empty.
/** @param {string} text @param {number} i */
function clampNormal(text, i) {
  i = clampTo(text, i);
  const ls = lineStart(text, i), le = lineEnd(text, i);
  return le === ls ? ls : Math.min(i, le - 1);
}

/** @param {string} t */
function flip(t) {
  return [...t].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
}

/** @param {number} c */
const high = (c) => c >= 0xd800 && c <= 0xdbff;
/** @param {number} c */
const low = (c) => c >= 0xdc00 && c <= 0xdfff;
