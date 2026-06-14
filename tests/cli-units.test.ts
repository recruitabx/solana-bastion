/** Unit tests for the CLI's pure pieces: arg parsing, table rendering, sparklines. */
import { describe, expect, it } from 'vitest';

import {
  colors,
  formatMs,
  formatRate,
  noColors,
  padEndVisible,
  paletteFor,
  percentile,
  renderTable,
  visibleLength,
} from '../src/cli/ansi';
import { boolFlag, listFlag, numberFlag, parseArgs, stringFlag } from '../src/cli/args';
import { sparkline } from '../src/cli/monitor';
import { getMemoInstructionLocal, MEMO_PROGRAM_ADDRESS } from '../src/cli/memo';

describe('parseArgs', () => {
  it('parses commands, valued flags, = syntax, and boolean flags', () => {
    const { command, flags } = parseArgs([
      'chaos',
      '--drop',
      '0.4',
      '--duration=10',
      '--json',
      '--endpoints',
      'http://a,http://b',
    ]);
    expect(command).toBe('chaos');
    expect(numberFlag(flags, 'drop', 0)).toBe(0.4);
    expect(numberFlag(flags, 'duration', 0)).toBe(10);
    expect(boolFlag(flags, 'json')).toBe(true);
    expect(listFlag(flags, 'endpoints')).toEqual(['http://a', 'http://b']);
    expect(stringFlag(flags, 'missing')).toBeUndefined();
    expect(numberFlag(flags, 'missing', 7)).toBe(7);
  });

  it('rejects non-numeric values for numeric flags', () => {
    const { flags } = parseArgs(['doctor', '--rounds', 'soon']);
    expect(() => numberFlag(flags, 'rounds', 1)).toThrow(/expects a number/);
  });

  it('treats a flag followed by another flag as boolean', () => {
    const { flags } = parseArgs(['monitor', '--json', '--interval', '500']);
    expect(boolFlag(flags, 'json')).toBe(true);
    expect(numberFlag(flags, 'interval', 0)).toBe(500);
  });
});

describe('ansi helpers', () => {
  it('strips escapes when measuring visible length', () => {
    const painted = colors.green(colors.bold('ok'));
    expect(visibleLength(painted)).toBe(2);
    expect(padEndVisible(painted, 5).endsWith('   ')).toBe(true);
  });

  it('renders aligned tables', () => {
    const table = renderTable([
      ['NAME', 'VALUE'],
      ['a', '1'],
      ['longer-name', '22'],
    ]);
    const lines = table.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('NAME');
    // All rows align on the second column.
    const valueColumn = lines.map((line) => line.indexOf(line.trim().split(/\s{2,}/)[1] ?? ''));
    expect(new Set(valueColumn).size).toBe(1);
  });

  it('computes percentiles and formats values', () => {
    expect(percentile([], 0.5)).toBeUndefined();
    expect(percentile([10], 0.95)).toBe(10);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(6);
    expect(formatMs(undefined)).toBe('-');
    expect(formatMs(12.4)).toBe('12ms');
    expect(formatRate(3, 4)).toBe('75.0%');
    expect(formatRate(0, 0)).toBe('-');
  });

  it('paletteFor returns plain text off-TTY', () => {
    expect(paletteFor(false)).toBe(noColors);
    expect(noColors.red('x')).toBe('x');
    expect(paletteFor(true).red('x')).not.toBe('x');
  });
});

describe('sparkline', () => {
  it('scales samples into block characters', () => {
    expect(sparkline([])).toBe('-');
    const line = sparkline([1, 50, 100]);
    expect(line).toHaveLength(3);
    expect(line.endsWith('█')).toBe(true);
  });

  it('windows to the most recent samples', () => {
    expect(
      sparkline(
        Array.from({ length: 40 }, (_, i) => i),
        12,
      ),
    ).toHaveLength(12);
  });
});

describe('local memo instruction', () => {
  it('targets the memo program with utf-8 data and no accounts', () => {
    const instruction = getMemoInstructionLocal('hello');
    expect(instruction.programAddress).toBe(MEMO_PROGRAM_ADDRESS);
    expect(new TextDecoder().decode(instruction.data as Uint8Array)).toBe('hello');
    expect(instruction.accounts).toBeUndefined();
  });
});
