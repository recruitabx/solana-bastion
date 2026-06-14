/** Minimal ANSI helpers: zero dependencies, disabled automatically when not a TTY. */

export type Palette = Readonly<{
  bold(text: string): string;
  dim(text: string): string;
  green(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
}>;

function wrap(open: number, close: number): (text: string) => string {
  return (text) => `[${open}m${text}[${close}m`;
}

export const colors: Palette = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  green: wrap(32, 39),
  red: wrap(31, 39),
  yellow: wrap(33, 39),
  cyan: wrap(36, 39),
};

export const noColors: Palette = {
  bold: (t) => t,
  dim: (t) => t,
  green: (t) => t,
  red: (t) => t,
  yellow: (t) => t,
  cyan: (t) => t,
};

export function paletteFor(isTty: boolean): Palette {
  return isTty ? colors : noColors;
}

/** Moves the cursor home and clears below: cheap full-frame redraw for live views. */
export const CLEAR_FRAME = '[H[J';

/** Visible length of a string with ANSI escapes stripped (for column padding). */
export function visibleLength(text: string): number {
  // Matches the CSI sequences this module emits.
  return text.replace(/\[[0-9;]*m/g, '').length;
}

export function padEndVisible(text: string, width: number): string {
  const pad = Math.max(0, width - visibleLength(text));
  return text + ' '.repeat(pad);
}

/** Renders rows into an aligned table. The first row is treated as the header. */
export function renderTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return '';
  const columnCount = Math.max(...rows.map((row) => row.length));
  const widths = Array.from({ length: columnCount }, (_, column) =>
    Math.max(...rows.map((row) => visibleLength(row[column] ?? ''))),
  );
  return rows
    .map((row) => widths.map((width, i) => padEndVisible(row[i] ?? '', width)).join('  '))
    .join('\n');
}

/** Computes a percentile from raw samples (p in [0,1]). */
export function percentile(samples: readonly number[], p: number): number | undefined {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

export function formatMs(value: number | undefined): string {
  return value === undefined ? '-' : `${Math.round(value)}ms`;
}

export function formatRate(ok: number, total: number): string {
  if (total === 0) return '-';
  return `${((ok / total) * 100).toFixed(1)}%`;
}
