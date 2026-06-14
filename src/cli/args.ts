/** Tiny flag parser: `--name value`, `--name=value`, and boolean `--flag`. */

export type ParsedArgs = Readonly<{
  command: string | undefined;
  flags: ReadonlyMap<string, string | true>;
}>;

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(token.slice(2), next);
          i += 1;
        } else {
          flags.set(token.slice(2), true);
        }
      }
    } else if (command === undefined) {
      command = token;
    }
  }
  return { command, flags };
}

export function numberFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
  fallback: number,
): number {
  const raw = flags.get(name);
  if (raw === undefined || raw === true) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`--${name} expects a number, got "${raw}"`);
  }
  return value;
}

export function stringFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
): string | undefined {
  const raw = flags.get(name);
  return typeof raw === 'string' ? raw : undefined;
}

export function listFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
): string[] | undefined {
  const raw = stringFlag(flags, name);
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function boolFlag(flags: ReadonlyMap<string, string | true>, name: string): boolean {
  const raw = flags.get(name);
  return raw === true || raw === 'true';
}
