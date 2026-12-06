# KINEMA disposable Windows host rehearsal

**Status:** Approval Gate 1 harness only. Do not run until the owner separately grants Approval Gate 2.

This runbook covers one foreground, single-process rehearsal of the read-only KINEMA observer and outbound-only HTTPS transport. It never authorizes a real KINEMA root, `E:\`, a Windows service, scheduled task, daemon, firewall rule, certificate-store write, application API route, database, deployment, Blender, or any child process other than the reviewed foreground Node runner started by the reviewed PowerShell entrypoint.

## Gate 2 prerequisites

Before a future owner authorizes execution, verify all of the following:

1. Protected `main` contains the reviewed harness commit and all five required CI gates are green.
2. `config/kinema/windows-host-transport.manifest.json` still has `enabled=false`, no registered receiver/service, no polling/reporting, and every capability false.
3. `%TEMP%` resolves to a native local Windows path that is not on `E:\` and contains no symlink, junction, mount point, or other reparse component.
4. PowerShell 7 or later is available; Windows PowerShell 5.1 is deliberately rejected because the harness uses current in-memory certificate APIs.
5. Local dependencies came from the reviewed lockfile; the entrypoint uses only `node_modules\.bin\tsx.cmd` and never downloads a runner.
6. No prior `kinema-rehearsal-*` directory remains. If one exists after a hard termination, use the bounded recovery procedure below before requesting a new run.

## Future Gate 2 command

Do **not** run this during Gate 1. After separate owner approval, from the repository root:

```powershell
pwsh -NoProfile -File .\scripts\kinema\run-disposable-host-rehearsal.ps1 -ConfirmDisposableRehearsal
```

Both layers require confirmation: PowerShell requires `-ConfirmDisposableRehearsal`, and the Node runner requires `--confirm-disposable-rehearsal`. Neither is registered in `package.json`, CI, a task, a service, or a scheduler.

## What the foreground command does

1. Resolves `%TEMP%`, walks every existing path component, and refuses `E:\` or any reparse boundary.
2. Creates one direct `%TEMP%\kinema-rehearsal-<UUID>\` child with separate `root`, `state`, `tls`, and synthetic escape-target directories.
3. Creates synthetic sentinel, source, completed-job, report, preview, locked-file, shared-open-file, and junction fixtures only.
4. Generates a one-hour self-signed loopback certificate entirely in the disposable directory. It writes no certificate store and the random PFX password exists only in process memory/environment for the foreground child.
5. Applies a deny-write NTFS ACL only to the synthetic `root`, preserving its original SDDL in process memory for teardown. `state` remains separately writable.
6. Holds one file with read sharing, then starts the foreground TypeScript runner. The runner starts a dedicated PowerShell lock holder for the second file, waits for `LOCK_READY`, verifies the holder and reader canonical file identity plus fixture hash, and releases it only with `RELEASE_LOCK`.
7. Binds HTTPS to `127.0.0.1` on an OS-assigned port; it refuses any non-loopback peer and never creates a firewall rule.
8. Proves pause, idle-with-zero-capabilities, observer reads/hashes, read-only ACL denial, a recognized bounded Windows sharing violation followed by a successful post-release read/hash, junction rejection, exact pending-envelope recovery after simulated response loss, and kill-switch stop.
9. Sends bounded live negative probes through the same loopback HTTPS receiver and requires exact rejection status/codes for malformed JSON, malformed schema, an oversized payload, a stale timestamp, a sequence gap, an out-of-order sequence, and a conflicting replay.
10. Closes and verifies the listener, releases or terminates the dedicated lock holder, restores the synthetic root ACL, closes file handles, clears the ephemeral TLS password, and deletes the exact disposable root in `finally`.

The only success output is bounded JSON containing the run UUID, hashes, sequence number, and pass/fail labels. It contains no token, authorization header, PFX password, source bytes, or real filesystem path.

## Acceptance criteria

- Receiver address is `127.0.0.1`; external/wildcard binding fails.
- Pause and kill-switch responses perform no observer work and return no jobs/capabilities.
- The observer reads the shared-open fixture. The exclusively locked read fails within two seconds with `EBUSY`, `EPERM`, or the Win32 sharing-violation code; unrelated errors fail the rehearsal. After `RELEASE_LOCK`, the same canonical file must read successfully and match its expected SHA-256.
- A write probe beneath the synthetic root fails with `EACCES`/`EPERM`.
- A junction from `root\pilot\junction` to the sibling synthetic escape target is rejected before bytes are read.
- After the Hub accepts a request and its response is synthetically lost, the append-only state journal retains the exact pending envelope. A new client instance replays it and receives the original receipt without double advancement.
- Live loopback probes return only the exact expected rejection status/code for malformed JSON/schema, oversized payload, stale timestamp, sequence gap, out-of-order sequence, and conflicting replay.
- Teardown verifies the loopback port is closed and removes the disposable root.
- No service, scheduled task, daemon, certificate-store entry, firewall rule, application route, database row, or repository file is created by the rehearsal.

## Hard-termination recovery

Normal teardown is automatic. If PowerShell or the machine terminates before `finally`, first close any surviving foreground rehearsal process. Then run this single bounded PowerShell one-liner. It refuses an `E:\` TEMP root, considers only direct non-reparse `kinema-rehearsal-<UUID>` children, resets ACLs only beneath each selected child, and deletes only those children:

```powershell
$t=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar);$ti=Get-Item -LiteralPath $t -Force;if([IO.Path]::GetPathRoot($t) -like 'E:*' -or ($ti.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Refusing unsafe TEMP'};Get-ChildItem -LiteralPath $t -Directory -Filter 'kinema-rehearsal-*' -Force | Where-Object {$_.Parent.FullName -eq $t -and $_.Name -match '^kinema-rehearsal-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$' -and ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0} | ForEach-Object {& icacls.exe $_.FullName /reset /C | Out-Null;Get-ChildItem -LiteralPath $_.FullName -Recurse -Force | Where-Object {($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0} | Sort-Object FullName -Descending | Remove-Item -Force;& icacls.exe $_.FullName /reset /T /C | Out-Null;Remove-Item -LiteralPath $_.FullName -Recurse -Force}
```

If any target fails the name, parent, drive, or reparse check, the one-liner leaves it untouched. Do not broaden the glob or substitute another root.

## Stop boundary after Gate 1

Opening or merging the harness PR does not authorize this command. Approval Gate 2 must identify the exact protected-main commit and explicitly authorize the single foreground run. Real-root read access remains a later, separate gate even if the disposable rehearsal passes.
