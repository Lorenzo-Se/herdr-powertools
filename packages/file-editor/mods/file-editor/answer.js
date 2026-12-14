// Answer in chat: a mouse selection in the editor (or in its Markdown preview) opens herdr-chat's
// small "Answer" button where the press ended (the chat-quote mod). Its click hands the text, with
// the file and lines it came from, to the chat of the editor's space as a quote card. Without
// herdr-chat installed nothing opens.

import { home, openOverlay, closeOverlay, readTextFile, appHome, spaces } from "herdr";

let popup = null;
let available = null; // whether herdr-chat's chat-quote mod is installed (checked once)

async function chatQuoteInstalled() {
  if (available === null) available = (await readTextFile(`${appHome()}/mods/chat-quote/mod.json`).catch(() => null)) !== null;
  return available;
}

// "~/repo/src/a.ts:12-18": the path under home shortened, the lines when known.
function label(path, lines) {
  const h = home();
  const p = h && (path === h || path.startsWith(`${h}/`)) ? `~${path.slice(h.length)}` : path;
  return lines ? `${p}:${lines.from}${lines.to > lines.from ? `-${lines.to}` : ""}` : p;
}

/** The 1-based lines of text[start, end) (an end at a line's start stays on the line before). */
export function linesOf(text, start, end) {
  const lineAt = (i) => text.slice(0, i).split("\n").length;
  const last = end > start && text[end - 1] === "\n" ? end - 1 : end;
  return { from: lineAt(start), to: lineAt(Math.max(start, last)) };
}

/**
 * Opens the Answer button at `at` (window pixels) for `text` from `path`.
 * `lang`: the editor's language for a code block in the message, null for plain text (a preview).
 * Returns whether the button opened.
 */
export async function offerAnswer({ tab, text, path, lines, lang, at }) {
  if (!text?.trim() || !at || !(await chatQuoteInstalled())) return false;
  const space = spaces().find((s) => (s.tabs ?? []).some((x) => x.id === tab))?.id ?? null;
  if (popup) closeOverlay(popup);
  popup = openOverlay({
    mod: "chat-quote", kind: "popup", frame: "none", width: 92, height: 32,
    at: { x: Math.max(0, at.x - 46), y: Math.max(0, at.y - 38) },
    props: { space, text, from: label(path, lines), lang: lang ?? null },
  });
  return true;
}
