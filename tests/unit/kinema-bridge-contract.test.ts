import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeKinemaHandoff,
  canonicalizeKinemaRelativePath,
  isKinemaHandoffTarget,
  isKinemaReadPath,
} from '@/domain/kinema/bridge-contract';

const sha = 'a'.repeat(64);
const valid = {
  workspaceKey: 'cosmic-core',
  rootIdentity: 'b'.repeat(64),
  shotId: 'KC-S01E02-Sc1-01',
  jobTarget: 'jobs/pending/KC-S01E02-Sc1-01.json',
  sourceBlendPath: 'work/Sc1-00/Sc1-00_work_v003.blend',
  expectedSourceSha256: sha,
  framing: 'Medium close-up from inside the room; preserve the locked eyeline.',
  lensMm: 50,
  startFrame: 12072,
  endFrame: 12215,
  durationFrames: 144,
  assetPaths: ['pilot/02_BIBLE/SOURCE_BIBLES/story.md', 'assets/characters/Elias/Elias_Rig_v001.blend'],
  dialogueStatus: 'ready',
  dialoguePath: 'output/voice/episode_02/Sc1-01.wav',
  workingBlendPath: 'work/Sc1-01/Sc1-01_work_v001.blend',
  provenanceReportPath: 'reports/shots/Sc1-01/SC1_01_BUILD.json',
} as const;

describe('KINEMA bridge preparation contract', () => {
  it('keeps the repository manifest OFF, contract-only, and unable to launch a process', () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'config/kinema/bridge.manifest.json'), 'utf8')) as {
      enabled: boolean;
      mode: string;
      capabilities: Record<string, boolean>;
      root: Record<string, string>;
      standingWork: { enabled: boolean; scheduleId: string | null };
    };
    expect(manifest.enabled).toBe(false);
    expect(manifest.mode).toBe('contract-only');
    expect(Object.values(manifest.capabilities)).toEqual(expect.arrayContaining([false]));
    expect(Object.values(manifest.capabilities).every((value) => value === false)).toBe(true);
    expect(manifest.capabilities).toEqual(expect.objectContaining({ launchProcesses: false, launchBlender: false, stageHandoffs: false }));
    expect(manifest.standingWork).toEqual({ enabled: false, scheduleId: null });
    expect(JSON.stringify(manifest)).not.toMatch(/E:\\|C:\\|BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}/);
  });

  it('canonicalizes a complete, source-hash-bound shot packet without performing I/O', () => {
    const result = canonicalizeKinemaHandoff(valid);
    expect(result.allowed).toBe(true);
    if (!result.allowed) throw new Error(result.reason);
    expect(result.handoff.frameRange).toEqual({ start: 12072, end: 12215, duration: 144 });
    expect(result.handoff.assetPaths).toEqual([...valid.assetPaths].sort((a, b) => a.localeCompare(b, 'en-US')));
    expect(result.canonicalJson.endsWith('\n')).toBe(true);
    expect(result.canonicalSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('separates read scope from the single future write scope', () => {
    expect(isKinemaReadPath('pilot/02_BIBLE/SOURCE_BIBLES/story.md')).toBe(true);
    expect(isKinemaReadPath('reports/shots/Sc1-01/SC1_01_BUILD.json')).toBe(true);
    expect(isKinemaReadPath('jobs/pending/KC-S01E02-Sc1-01.json')).toBe(false);
    expect(isKinemaHandoffTarget(valid.jobTarget, valid.shotId)).toBe(true);
    expect(isKinemaHandoffTarget('jobs/pending/other.json', valid.shotId)).toBe(false);
  });

  it.each([
    ['../escape.json'],
    ['E:/D-Drive-Rescue/KINEMA_WORKER/jobs/pending/job.json'],
    ['jobs\\pending\\job.json'],
    ['/jobs/pending/job.json'],
    ['jobs/pending/.hidden.json'],
  ])('rejects non-canonical or escaping path %s', (path) => {
    expect(canonicalizeKinemaRelativePath(path).allowed).toBe(false);
  });

  it('fails closed on workspace, root, source, target, frame, and dialogue drift', () => {
    const rejected = [
      { ...valid, workspaceKey: 'other' },
      { ...valid, rootIdentity: 'not-a-hash' },
      { ...valid, expectedSourceSha256: 'A'.repeat(64) },
      { ...valid, jobTarget: 'jobs/pending/KC-S01E02-Sc1-02.json' },
      { ...valid, durationFrames: 143 },
      { ...valid, sourceBlendPath: 'output/source.blend' },
      { ...valid, dialogueStatus: 'silent', dialoguePath: valid.dialoguePath },
      { ...valid, dialogueStatus: 'ready', dialoguePath: null },
      { ...valid, workingBlendPath: 'pilot/Sc1-01_work_v001.blend' },
      { ...valid, provenanceReportPath: 'output/SC1_01_BUILD.json' },
    ];
    for (const candidate of rejected) expect(canonicalizeKinemaHandoff(candidate).allowed).toBe(false);
  });

  it('rejects duplicate assets under the Windows collision model', () => {
    expect(canonicalizeKinemaHandoff({
      ...valid,
      assetPaths: ['assets/characters/Elias.blend', 'assets/characters/elias.blend'],
    }).allowed).toBe(false);
  });
});
