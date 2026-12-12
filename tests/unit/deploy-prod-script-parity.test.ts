import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  const fullPath = resolve(REPO_ROOT, relPath);
  expect(existsSync(fullPath), `Expected repository file to exist: ${relPath}`).toBe(true);
  return readFileSync(fullPath, 'utf8');
}

/**
 * Extracts top-level keys under `on.workflow_dispatch.inputs` from a GitHub Actions workflow YAML
 * without requiring an external YAML dependency.
 */
function extractWorkflowDispatchInputs(yamlText: string): string[] {
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  let inWorkflowDispatch = false;
  let dispatchIndent = -1;
  let inInputs = false;
  let inputsIndent = -1;
  let keyIndent: number | null = null;
  const keys: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inWorkflowDispatch) {
      if (/^workflow_dispatch\s*:/.test(trimmed)) {
        inWorkflowDispatch = true;
        dispatchIndent = indent;
      }
      continue;
    }

    if (indent <= dispatchIndent) {
      break;
    }

    if (!inInputs) {
      if (/^inputs\s*:/.test(trimmed)) {
        inInputs = true;
        inputsIndent = indent;
      }
      continue;
    }

    if (indent <= inputsIndent) {
      break;
    }

    const keyMatch = /^([a-zA-Z0-9_-]+)\s*:/.exec(trimmed);
    const keyName = keyMatch?.[1];
    if (!keyName) continue;

    if (keyIndent === null) {
      keyIndent = indent;
    }
    if (indent === keyIndent) {
      keys.push(keyName);
    }
  }

  return keys;
}

/**
 * Extracts `-f "key=..."` input names from a named PowerShell array block (e.g. `$signArgs = @(...)`).
 */
function extractPsWorkflowInputs(psText: string, arrayVarName: string): string[] {
  const escaped = arrayVarName.replace(/\$/g, '\\$');
  const blockRegex = new RegExp(`${escaped}\\s*=\\s*@\\(([\\s\\S]*?)\\n\\)`, 'm');
  const match = blockRegex.exec(psText);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(`Could not locate ${arrayVarName} = @(...) block in scripts/deploy-prod.ps1`);
  }

  const keys: string[] = [];
  const flagRegex = /'-f'\s*,\s*"([a-zA-Z0-9_]+)=/g;
  let m: RegExpExecArray | null;
  while ((m = flagRegex.exec(body)) !== null) {
    const flagKey = m[1];
    if (flagKey !== undefined) {
      keys.push(flagKey);
    }
  }
  return keys;
}

describe('scripts/deploy-prod.ps1 production ceremony parity', () => {
  const script = readRepoFile('scripts/deploy-prod.ps1');
  const dockerfile = readRepoFile('Dockerfile');
  const migrateTs = readRepoFile('scripts/migrate.ts');
  const signWorkflow = readRepoFile('.github/workflows/sign-production-receipt.yml');
  const publishWorkflow = readRepoFile('.github/workflows/publish-production-receipt.yml');

  it('pins production app, volume, DB identity, key ID, and fly.production.toml config', () => {
    const prodFlyToml = readRepoFile('fly.production.toml');
    expect(prodFlyToml).not.toContain('king-ai-ops-hub-staging');

    expect(script).toMatch(/\[string\]\$App\s*=\s*'king-ai-ops-hub-prod'/);
    expect(script).toMatch(/\[string\]\$FlyConfig\s*=\s*'fly\.production\.toml'/);
    expect(script).toMatch(/\[string\]\$DbApp\s*=\s*'king-ai-hub-db-prod'/);
    expect(script).toMatch(/\[string\]\$VolumeId\s*=\s*'vol_vlye16958n6x6ed4'/);
    expect(script).toMatch(/\[string\]\$DatabaseSystemIdentifier\s*=\s*'7673854635852591781'/);
    expect(script).toMatch(/\[string\]\$KeyId\s*=\s*'prod-dbr-2026-08'/);

    const configFlagMatches = script.match(/'-c'\s*,\s*\$FlyConfig/g) ?? [];
    expect(configFlagMatches.length).toBeGreaterThanOrEqual(2);
    expect(script).toContain('Refusing to fall back to staging fly.toml');
  });

  it('bakes every required Dockerfile source-identity ARG during image build', () => {
    expect(dockerfile).toMatch(/^ARG\s+SOURCE_COMMIT=/m);
    expect(dockerfile).toMatch(/^ARG\s+PORTABLE_MIGRATION_SET_HASH=/m);

    expect(script).toContain('./scripts/backup/source-manifest');
    expect(script).toContain('buildSourceManifestFromGit');
    expect(script).toMatch(/'--build-arg'\s*,\s*"SOURCE_COMMIT=\$sourceCommit"/);
    expect(script).toMatch(/'--build-arg'\s*,\s*"PORTABLE_MIGRATION_SET_HASH=\$portableMigrationSetHash"/);
  });

  it('stages DEPLOYMENT_NONCE via fly secrets set --stage prior to release deploy', () => {
    expect(migrateTs).toContain('deploymentNonce: env.DEPLOYMENT_NONCE');

    const stageRegex =
      /'secrets'\s*,\s*'set'\s*,\s*"DEPLOYMENT_NONCE=\$deploymentNonce"\s*,\s*'--stage'\s*,\s*'-a'\s*,\s*\$App/;
    const deployRegex =
      /'deploy'\s*,\s*'-c'\s*,\s*\$FlyConfig\s*,\s*'-a'\s*,\s*\$App\s*,\s*'--image'\s*,\s*\$targetImageRef/;

    const stageMatch = stageRegex.exec(script);
    const deployMatch = deployRegex.exec(script);

    expect(stageMatch, 'Expected fly secrets set DEPLOYMENT_NONCE=... --stage call').not.toBeNull();
    expect(deployMatch, 'Expected digest-bound fly deploy -c $FlyConfig --image $targetImageRef call').not.toBeNull();
    expect(stageMatch!.index).toBeLessThan(deployMatch!.index);
  });

  it('passes all 20 workflow_dispatch inputs to sign-production-receipt.yml in exact set parity', () => {
    const workflowInputs = extractWorkflowDispatchInputs(signWorkflow);
    const scriptInputs = extractPsWorkflowInputs(script, '$signArgs');

    expect(workflowInputs).toHaveLength(20);
    expect(scriptInputs).toHaveLength(20);
    expect(new Set(scriptInputs)).toEqual(new Set(workflowInputs));
  });

  it('passes all 9 workflow_dispatch inputs to publish-production-receipt.yml in exact set parity', () => {
    const workflowInputs = extractWorkflowDispatchInputs(publishWorkflow);
    const scriptInputs = extractPsWorkflowInputs(script, '$publishArgs');

    expect(workflowInputs).toHaveLength(9);
    expect(scriptInputs).toHaveLength(9);
    expect(new Set(scriptInputs)).toEqual(new Set(workflowInputs));
  });

  it('retains Windows PowerShell 5.1 safety guards (Invoke-NativeCaptured, Parse-JsonArray, zero-time guard)', () => {
    expect(script).toContain('function Invoke-NativeCaptured');
    expect(script).toContain("if ($line -eq 'System.Management.Automation.RemoteException') { return }");
    expect(script).toContain('function Parse-JsonArray');
    expect(script).toContain("StartsWith('0001-01-01')");
  });
});