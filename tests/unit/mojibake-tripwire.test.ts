import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Mojibake fixtures are BUILT FROM CODEPOINTS, never written literally: an editor or
 * transport that normalises \uXXXX escapes would otherwise bake real mojibake bytes
 * into this file, and the repository scan below would (correctly) flag its own fixtures.
 */
const mb = (...codes: number[]): string => String.fromCharCode(...codes);
/** cp1252 misread of an em dash (E2 80 94). */
const MB_EM_DASH = mb(0xe2, 0x20ac, 0x201d);
/** cp1252 misread of a check mark (E2 9C 93) -- the Ops Chat confirm-card regression. */
const MB_CHECK = mb(0xe2, 0x0153, 0x201c);

/**
 * MOJIBAKE TRIPWIRE — guards against double-encoded UTF-8 re-entering the repo.
 *
 * Background: `src/app/ops/ops-chat-client.tsx` once held 177 sequences where UTF-8
 * bytes had been decoded as cp1252 and re-encoded as UTF-8, so every Ops Chat confirm
 * card rendered the cp1252 misread of ✓ (three chars) instead of ✓ itself. This test makes that class of damage a hard
 * CI failure instead of something a reviewer has to spot by eye.
 *
 * What it is NOT: it does not validate that text is *correct*, well-worded, or
 * correctly localised. It proves one narrow thing — that no tracked text file
 * contains a byte run which is the cp1252-misread of a real UTF-8 character.
 *
 * Detection is two-stage, and the second stage is what keeps it quiet:
 *   1. find runs of a cp1252-artifact lead char followed by artifact continuation chars;
 *   2. map that run back to bytes and require it to decode as valid UTF-8 under a
 *      STRICT (fatal) decoder before flagging it.
 * Stage 2 is essential. Legitimate Latin-1 text trips stage 1 all the time -- Portuguese
 * "ação" contains "çã" -- but those bytes are not a well-formed UTF-8 sequence, so they
 * are never reported. Only a run that decodes cleanly to a non-Latin-1 character is
 * flagged, and that is overwhelmingly mojibake rather than intent.
 *
 * NOTE: every mojibake example in this file is written with \u escapes on purpose, so
 * the file contains no actual mojibake bytes and needs no self-exception.
 */

// cp1252 0x80-0x9F -> Unicode. The undefined slots (0x81, 0x8D, 0x8F, 0x90, 0x9D)
// decode as the raw C1 control, so codepoint === byte and they need no entry here.
const CP1252_HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

const TO_BYTE = new Map<number, number>();
for (const [byte, cp] of Object.entries(CP1252_HIGH)) TO_BYTE.set(cp, Number(byte));

const CONTINUATION =
  '[\\u0080-\\u00ff\\u2013\\u2014\\u2018\\u2019\\u201c\\u201d\\u2020\\u2021\\u2022' +
  '\\u2026\\u2030\\u2039\\u203a\\u20ac\\u2122\\u0152\\u0153\\u0160\\u0161\\u0178' +
  '\\u017d\\u017e\\u0192\\u02c6\\u02dc]';

/** Lead char covers the UTF-8 lead bytes 0xC2-0xF4 as misread through cp1252. */
const MOJIBAKE_RE = new RegExp(`[\\u00c2-\\u00f4]${CONTINUATION}+`, 'g');

function runToBytes(run: string): number[] | null {
  const bytes: number[] = [];
  for (const ch of run) {
    const cp = ch.codePointAt(0)!;
    const mapped = TO_BYTE.get(cp);
    if (mapped !== undefined) bytes.push(mapped);
    else if (cp <= 0xff) bytes.push(cp);
    else return null;
  }
  return bytes;
}

export interface MojibakeHit {
  readonly line: number;
  readonly sequence: string;
  readonly decodesTo: string;
}

/** Stage 1 + stage 2. Returns only runs that decode cleanly as UTF-8. */
export function findMojibake(text: string): MojibakeHit[] {
  const strict = new TextDecoder('utf-8', { fatal: true });
  const hits: MojibakeHit[] = [];
  for (const match of text.matchAll(MOJIBAKE_RE)) {
    const run = match[0];
    const bytes = runToBytes(run);
    if (!bytes) continue;
    let decoded: string;
    try {
      decoded = strict.decode(Uint8Array.from(bytes));
    } catch {
      continue; // not well-formed UTF-8 -> legitimate Latin-1 text, not mojibake
    }
    hits.push({
      line: text.slice(0, match.index).split('\n').length,
      sequence: run,
      decodesTo: decoded,
    });
  }
  return hits;
}

const CWD = process.cwd();

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: CWD, encoding: 'utf8', maxBuffer: 1 << 24 });
  return out.split('\0').filter(Boolean);
}

/** Buffers with a NUL byte early on are binary (images, fonts) and are skipped. */
function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0x00);
}

describe('mojibake tripwire — detector semantics', () => {
  it('flags a real double-encoded sequence and reports what it should have been', () => {
    // MB_EM_DASH is the cp1252 misread of an em dash (E2 80 94).
    const hits = findMojibake(`Recorded ${MB_EM_DASH} saved.`);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.decodesTo).toBe('—');
    expect(hits[0]!.line).toBe(1);
  });

  it('flags the check mark that regressed the Ops Chat confirm cards', () => {
    const hits = findMojibake(`${MB_CHECK} Approved`);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.decodesTo).toBe('✓');
  });

  it('reports the 1-based line number of each hit', () => {
    const hits = findMojibake(['clean', 'clean', `bad ${MB_EM_DASH} here`].join('\n'));
    expect(hits.map((h) => h.line)).toEqual([3]);
  });

  it('does NOT flag correctly-encoded text', () => {
    expect(findMojibake('Recorded — saved ✓ … → · \u201cquoted”')).toEqual([]);
    expect(findMojibake('plain ascii only')).toEqual([]);
  });

  it('does NOT flag legitimate Latin-1 words that trip the lead/continuation shape', () => {
    // "ação" and "crème brûlée" contain lead+continuation pairs whose bytes are
    // NOT well-formed UTF-8, so the strict-decode stage rejects them.
    expect(findMojibake('ação')).toEqual([]);
    expect(findMojibake('crème brûlée')).toEqual([]);
    expect(findMojibake('Übung macht den Meister')).toEqual([]);
  });

  it('does NOT flag a lone accented character', () => {
    expect(findMojibake('café')).toEqual([]);
    expect(findMojibake('naïve')).toEqual([]);
  });
});

describe('mojibake tripwire — repository scan', () => {
  it('no tracked text file contains double-encoded UTF-8', () => {
    const offenders: string[] = [];

    for (const file of trackedFiles()) {
      let buf: Buffer;
      try {
        buf = readFileSync(join(CWD, file));
      } catch {
        continue; // deleted in the working tree but still in the index
      }
      if (isBinary(buf)) continue;

      const hits = findMojibake(buf.toString('utf8'));
      for (const hit of hits) {
        offenders.push(
          `${file}:${hit.line}  ${JSON.stringify(hit.sequence)} should be ${JSON.stringify(hit.decodesTo)}`,
        );
      }
    }

    // A failure here means UTF-8 was written through a cp1252 round-trip somewhere.
    // Fix the ENCODING, not the wording: map each flagged run back to its bytes and
    // re-decode as UTF-8. Do not "fix" it by deleting the symbol.
    expect(offenders).toEqual([]);
  });
});
