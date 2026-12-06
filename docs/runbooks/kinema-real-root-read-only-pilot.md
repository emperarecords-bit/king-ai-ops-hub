# KINEMA Gate 3 real-root read-only pilot

## Status and authorization boundary

This runbook defines Gate 3A repository code and the separately authorized Gate 3B single foreground execution. Merging Gate 3A does not authorize Gate 3B, real-root access, writes, scheduling, a Windows service, a Hub receiver, credentials, or process launch beyond the reviewed foreground Node runner.

The real absolute root remains owner-controlled and is never committed. Both KINEMA manifests remain OFF. The pilot is inventory-only and does not validate completed jobs or shot evidence.

## Immutable Gate 3A policy

The owner-approved sentinel SHA-256 is `27e500d14acad29c3b473e9977718b38edb6b690aa2587fd7c943d4b04d015f8`. The sentinel must be a BOM-free, single-link regular file containing only schema version 1, bridge `kinema-local-v1`, workspace `cosmic-core`, and a 64-character lowercase hexadecimal nonce.

The only approved relative prefixes are:

1. `COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/01_SCREENPLAYS`
2. `COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/02_BIBLES`
3. `COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE`

The pilot requires exactly 1 Markdown screenplay, 5 Markdown bible files, and 15 PNG visual-reference files beneath four visual-reference subdirectories. A root-level archive and manifest remain outside these prefixes and cannot be enumerated. Hidden, system, offline/cloud-placeholder, archive, special, linked, reparse, hard-linked, case-colliding, unstable, oversized, unexpected-extension, or unexpected-count entries block the run.

## Zero-mutation contract

- No ACL or ownership inspection/change through `icacls`, `Set-Acl`, or equivalent mutation.
- No create, append, replace, rename, delete, timestamp, lock, temporary, log, TLS, outbox, or evidence file under the approved root.
- No Hub request, listener, credential, firewall rule, service, scheduled task, shell helper, Blender, Python, ffmpeg, or worker launch.
- The PowerShell entrypoint performs bounded metadata checks and starts exactly one reviewed foreground Node runner.
- The TypeScript runner imports no network, child-process, or filesystem-write API.
- Any future temporary state must remain under a validated, non-reparse `C:\%TEMP%` path. This pilot creates none.

## Hard limits

The runner permits at most 3 prefixes, 256 examined entries, 64 opened files, 4 root-relative path segments, 8 MiB per file, 32 MiB total content, 32 KiB JSON output, and 55 seconds internally. The PowerShell entrypoint terminates the process tree at 60 seconds. It never retries.

The approved inventory geometry is stricter than the global limits:

| Prefix | Entries | Files | Extension | Per-file maximum | Prefix-byte maximum |
|---|---:|---:|---|---:|---:|
| `01_SCREENPLAYS` | 1 | 1 | `.md` | 23 KiB | 23 KiB |
| `02_BIBLES` | 5 | 5 | `.md` | 21 KiB | 77 KiB |
| `07_VISUAL_REFERENCE` | 19 | 15 | `.png` | 375 KiB | 3,193 KiB |

The four-segment visual-reference form `package/07_VISUAL_REFERENCE/subdirectory/file.png` is accepted; a fifth segment is rejected.

## Gate 3B command template — not authorized by Gate 3A

Only after a separate owner approval, an authorized operator may calculate the lowercase SHA-256 of the normalized owner-controlled root string and run once from clean protected `main`:

```powershell
pwsh.exe -NoProfile -File scripts/kinema/run-real-root-read-only-pilot.ps1 `
  -ConfirmRealRootReadOnlyPilot `
  -RootPath '<OWNER_APPROVED_ROOT>' `
  -ExpectedRootPathSha256 '<NORMALIZED_ROOT_PATH_SHA256>' `
  -ExpectedRootIdentity '27e500d14acad29c3b473e9977718b38edb6b690aa2587fd7c943d4b04d015f8'
```

Any failure is final for that authorization: do not retry. Stop and preserve only the bounded stdout summary.

## Bounded evidence

The single JSON record includes the bridge/workspace, result, duration, OFF-manifest assertion, configured-path and sentinel hashes, applied caps, directory/file/byte counts, Markdown/PNG classifications, per-prefix inventory hashes, and at most 64 `{relativePathSha256,sizeBytes,contentSha256,classification}` entries. Rejected evidence contains one enumerated anomaly code and never an exception, raw path, filename, content byte, nonce, environment value, credential, or stack trace.

A successful result must report 4 directories, 21 files, 6 Markdown files, 15 PNG files, zero completed-job/report classifications, `writesAttempted=0`, `rawContentLogged=false`, and `secretsLogged=false`.
