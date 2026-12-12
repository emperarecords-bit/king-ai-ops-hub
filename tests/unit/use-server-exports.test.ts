import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../..');
const SRC_ROOT = join(REPO_ROOT, 'src');

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

function hasTopLevelUseServerDirective(source: string): boolean {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }
    return /^['"]use server['"];?$/.test(trimmed);
  }
  return false;
}

describe('Next.js "use server" module export rules', () => {
  it('only exports async functions and TypeScript types/interfaces from "use server" files', () => {
    const useServerFiles = collectTsFiles(SRC_ROOT).filter((f) =>
      hasTopLevelUseServerDirective(readFileSync(f, 'utf8'))
    );

    expect(useServerFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of useServerFiles) {
      const rel = relative(REPO_ROOT, file).replace(/\\/g, '/');
      const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');

      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('export ')) return;

        const isAllowed =
          /^export\s+async\s+function\s+[A-Za-z0-9_]+/.test(trimmed) ||
          /^export\s+(type|interface)\s+/.test(trimmed);

        if (!isAllowed) {
          violations.push(`${rel}:${idx + 1} -> ${trimmed}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
});