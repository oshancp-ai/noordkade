// Enforces the CLAUDE.md time rule: all time comes from src/clock.
// Only src/clock/real-source.ts may touch the real clock or real timers.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const SCANNED_DIRS = ['src', 'sim', 'tools'];
const ALLOWED = new Set(['src/clock/real-source.ts']);

const FORBIDDEN: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Date.now()', pattern: /\bDate\.now\s*\(/ },
  { name: 'new Date() without argument', pattern: /\bnew\s+Date\s*\(\s*\)/ },
  { name: 'performance.now()', pattern: /\bperformance\.now\s*\(/ },
  { name: 'setTimeout', pattern: /\bsetTimeout\s*\(/ },
  { name: 'setInterval', pattern: /\bsetInterval\s*\(/ },
  { name: 'timers/promises', pattern: /['"]node:timers\/promises['"]|['"]timers\/promises['"]/ },
  // A bare now() call (SQL); method declarations like `now(): number {` are not calls.
  { name: 'SQL now()', pattern: /(?<![.\w])now\s*\(\s*\)(?!\s*[:{])/i },
  {
    name: 'SQL current time',
    pattern: /\b(CURRENT_TIMESTAMP|CURRENT_DATE|LOCALTIMESTAMP|clock_timestamp|statement_timestamp|transaction_timestamp)\b/i,
  },
];

function listFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listFiles(full);
    return /\.(ts|js|mjs|cjs|sql)$/.test(name) ? [full] : [];
  });
}

export function findViolations(files: Array<{ path: string; text: string }>): string[] {
  const out: string[] = [];
  for (const { path, text } of files) {
    if (ALLOWED.has(path)) continue;
    text.split('\n').forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      for (const { name, pattern } of FORBIDDEN) {
        if (pattern.test(code)) out.push(`${path}:${i + 1} uses ${name}`);
      }
    });
  }
  return out;
}

describe('time guard', () => {
  it('no source file outside src/clock/real-source.ts reads real time or uses real timers', () => {
    const files = SCANNED_DIRS.flatMap((d) => listFiles(join(ROOT, d))).map((full) => ({
      path: relative(ROOT, full),
      text: readFileSync(full, 'utf8'),
    }));
    expect(findViolations(files)).toEqual([]);
  });

  it('intake never calls the warehouse: no worker, simulator or warehouse URL in src/intake', () => {
    const files = listFiles(join(ROOT, 'src/intake')).map((full) => ({ path: relative(ROOT, full), text: readFileSync(full, 'utf8') }));
    expect(files.length).toBeGreaterThan(0);
    const offending = files.flatMap(({ path, text }) =>
      [/from\s+['"][^'"]*\/worker\//, /from\s+['"][^'"]*\/sim\//, /warehouseUrl|WAREHOUSE_URL/, /\bfetch\s*\(/]
        .filter((p) => p.test(text))
        .map((p) => `${path} matches ${p}`),
    );
    expect(offending).toEqual([]);
  });

  it('catches each forbidden pattern (self-test)', () => {
    const planted = [
      'const t = Date.now();',
      'const d = new Date();',
      'setTimeout(() => {}, 10);',
      'setInterval(() => {}, 10);',
      "import { setTimeout } from 'node:timers/promises';",
      "await db.query('UPDATE orders SET at = now()');",
      "await db.query('SELECT CURRENT_TIMESTAMP');",
      'const p = performance.now();',
    ];
    const found = findViolations(planted.map((text, i) => ({ path: `x${i}.ts`, text })));
    expect(found).toHaveLength(planted.length);
    expect(findViolations([{ path: 'ok.ts', text: 'const t = clock.now(); new Date(t).toISOString();' }])).toEqual([]);
    expect(findViolations([{ path: 'ok.ts', text: '  now(): number {' }])).toEqual([]);
  });
});
