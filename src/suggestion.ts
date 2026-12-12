import type { DatabaseType } from './db.js';

export interface Suggestion {
  instanceId: number;
  original: string;
  rewrite: string;
  reason: string;
  issueClass: string | null;
  createdAt: string;
}

/** A suggestion or failure notice is shown for this long after it was produced. */
export const SUGGESTION_TTL_MS = 15 * 60 * 1000;

export function isFresh(at: string, now: Date): boolean {
  const t = Date.parse(at);
  return Number.isFinite(t) && now.getTime() - t <= SUGGESTION_TTL_MS;
}

/** The latest stored suggestion, if any. Read-only; it never triggers analysis. */
export function latestSuggestion(db: DatabaseType): Suggestion | null {
  const row = db
    .prepare(
      `SELECT id, original_text, rewrite_text, reason, issue_class, created_at
         FROM instances
        WHERE issue_class IS NOT NULL AND rewrite_text IS NOT NULL AND rewrite_text <> ''
        ORDER BY id DESC
        LIMIT 1`,
    )
    .get() as
    | {
        id: number;
        original_text: string;
        rewrite_text: string;
        reason: string | null;
        issue_class: string | null;
        created_at: string;
      }
    | undefined;
  if (!row) return null;
  return {
    instanceId: row.id,
    original: row.original_text,
    rewrite: row.rewrite_text,
    reason: row.reason ?? '',
    issueClass: row.issue_class,
    createdAt: row.created_at,
  };
}

/** Strip terminal escapes and control characters from captured text. */
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Count wide glyphs twice when limiting mixed Chinese and English overlay text. */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f],
  [0x1f900, 0x1f9ff],
  [0x20000, 0x3fffd],
];

function charWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 0x1100) return 1;
  for (const [from, to] of WIDE_RANGES) {
    if (codePoint >= from && codePoint <= to) return 2;
  }
  return 1;
}

/** Columns a string occupies, ignoring control characters. */
function displayWidth(text: string): number {
  let total = 0;
  for (const char of text) total += charWidth(char.codePointAt(0) ?? 0);
  return total;
}

function sanitizeOneLine(text: string): string {
  return text
    .replace(ANSI_CSI_RE, '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cuts to a column budget, protecting `[code]` and marking the cut with `…`. */
export function cutToWidth(text: string, maxColumns: number): string {
  const oneLine = sanitizeOneLine(text);
  if (displayWidth(oneLine) <= maxColumns) return oneLine;
  if (maxColumns <= 1) return '';
  let cut = '';
  let used = 0;
  for (const char of oneLine) {
    const width = charWidth(char.codePointAt(0) ?? 0);
    if (used + width > maxColumns - 1) break;
    cut += char;
    used += width;
  }
  // Never emit half a redaction placeholder. `[code]` is the filter's visible marker, so a
  // truncation that lands inside it would print `[c…`, which reads as corruption rather
  // than as a placeholder. Drop an unterminated token before adding the ellipsis.
  const open = cut.lastIndexOf('[');
  if (open !== -1 && cut.indexOf(']', open) === -1) cut = cut.slice(0, open);
  // Prefer a word boundary when one is close, so a cut reads as "(Chinese mixed with…)"
  // rather than "(Chinese mixed with Engli…)".
  const space = cut.lastIndexOf(' ');
  if (space > 0 && cut.length - space <= Math.max(4, Math.ceil(cut.length * 0.25))) {
    cut = cut.slice(0, space);
  }
  return `${cut.trimEnd()}…`;
}
