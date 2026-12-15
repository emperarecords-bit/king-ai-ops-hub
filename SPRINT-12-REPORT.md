# Sprint 12 Report — "Ops Chat Tells the Truth"

**Closed:** 2026-12-14 · **Scope:** the five-item list from the "Ops Chat asserts FALSE limits" analysis
**Result:** 5 of 5 merged to `main`. **0 of 5 deployed.**

---

## 1. Executive Summary

Ops Chat was telling the owner it could not do things it could in fact do, and answering
questions from data it did not actually have. All five items are now fixed in `main`.

The sprint's real lesson is not any one fix. Three of the five items were **not the defect
described in the task**, and finding that out required checking production rather than
trusting the brief:

- Item #4 looked like a prompt-tuning job. The root cause was that the system prompt
  contained **zero** references to `find_accuratebids_record` — the search tool existed and
  the model had never been told it existed.
- Item #5 was filed as a data-cleanup on the `cosmic-core` workspace. Production showed the
  records it named were on a *different* workspace, correctly placed. The actual defect was
  a four-month-old code gap nobody had noticed.

Nothing on production was modified this sprint. Every production query was read-only.

**The headline risk is not a bug — it is the gap between `main` and what is running.**
Six merged PRs are undeployed, including the $8k park-task capability and the pin fix.

---

## 2. Work Delivered

| # | PR | Merge | What it fixes |
|---|---|---|---|
| 1 | #253 | merged | Ops Chat asserted it could not do X; disproved in code |
| 2 | #254 | merged | second false "I can't" claim |
| 3 | mojibake | #255 `dd51cec` | double-encoded UTF-8 in the Ops Chat client |
| 4 | park-task | #256 `dda03fa` | park work without starting a run ($8k deposits) |
| 5 | lookup window | #257 `2ee3710` | newest-25 window answering lookup questions |
| 6 | pinned | #258 `717d711` | `knowledge_items.pinned` settable **and visible** |

### #257 — the record-lookup window
`list_accuratebids_records` returned the newest 25 rows and the model treated a miss as
proof of absence. It now reports coverage (`complete` / `INCOMPLETE — showing 25 of 427`)
and explicitly refuses the absence inference. The prompt now names the search tool.

### #258 — pinning
`pinned` makes a knowledge record bypass lexical relevance and reach **every** run. It was
enforced at read time and **unreachable at write time**: `createKnowledge` omitted it, no
pin function existed, the UI accepted only `['activate','archive']`, and the Portfolio did
not display it. Now: `setKnowledgePinned` (audited, active-only, unpin always allowed),
`pinned` at creation, an admin-gated control, and a `Pinned — every run` chip.

---

## 3. Evidence

- **#258 gates:** 5/5 SUCCESS (`static-analysis`, `migration-integrity`,
  `database-fresh-current`, `database-accepted-legacy`, `security-review`), run
  `49427065235`. Head SHA `aa7491e` verified identical across PR, run, remote and local —
  not a stale-head green. Base `2ee3710`, so not behind.
- **Tests genuinely ran.** The integration suite is `describe.skipIf(!available)`, so a
  green database gate can mean the tests never executed. CI log shows
  `tests/integration/knowledge.test.ts (27 tests)` with ✓ and no skip marker. CI totals:
  **3,988 passed, 108 skipped** (skipped = `verification-*.int.test.ts`, external S3 config).
- **Locally:** 27 integration + 4 unit, with the five new cases confirmed executing via
  `--reporter=verbose`, not inferred from a passing count.
- **Merged content verified on `main` by grep**, not by merge status alone.
- **No migration needed, and this was proven:** `drizzle/0068_knowledge_pinned.sql` on main
  is `ALTER TABLE "knowledge_items" ADD COLUMN "pinned" boolean DEFAULT false NOT NULL`,
  dated **2026-08-22**.

---

## 4. Findings

1. **The column was write-unreachable for ~4 months.** Shipped 22 Aug, documented as
   reaching every run, and nothing could set it until 14 Dec.
2. **An operator worked around it in titles.** Nine `cosmic-core` records have titles
   beginning `PINNED:` with the column false on every one. The guarantee was never in
   force, and the UI could not reveal that — which is why #258 shipped the Portfolio chip,
   not just the write path.
3. **Forced RLS returns a false empty.** A production query returned
   `PROJECTS: [], KNOWLEDGE_COUNT: 0` and was nearly reported as "no pins found."
   `pg_class.reltuples` showed ~1,551 knowledge rows. `app_server` has
   `relforcerowsecurity`, so unstamped GUCs fail every policy closed. **Indistinguishable
   from an empty database unless you check the catalog.**
4. **The canon question was already answered.** Four `Owner answer:` records dated
   2026-12-13 settle it: *"Cosmic Core (Ivo & Seli) is the only active property here…
   that legacy property is frozen and separate."* The agents re-asked anyway — because the
   records meant to settle it were not actually pinned. Items #2 and #5 are the same bug.
5. **A squash artifact looks like unmerged work.** `feature/pinned-knowledge` reports as
   not an ancestor of `main`; its content is in `main`. Do not "rescue" it.

---

## 5. Outstanding Questions (owner)

1. **Ship the ceremony?** Six PRs are in `main` and nothing is deployed. Staging is v180
   (`dd51cec`), production v114 (`82964a4`). This is the sprint's only real decision.
2. **`cosmic-core` cleanup.** Your 2026-12-13 ruling authorizes archiving the Cosmic
   Thrones-specific records. Not executed — I will not write to production without a
   go-ahead. The non-canon keepers ("how this workspace must work", the KINEMA/rig items)
   can only be *genuinely* pinned once #258 is deployed.
3. **PR #224** offers one-approval sign-and-publish for **production**, collapsing the
   two-gate ceremony to one. That is a deliberate weakening of a control you set. It needs
   your decision, not mine.

---

## 6. Technical Debt

- `knowledge_items.pinned` is settable but the nine mis-titled records still carry
  `PINNED:` in their titles. Cosmetic until cleanup.
- Three unit test files fail **in a worktree only** (`gbackup-detector`,
  `gbackup-migration-hash`, `kinema-real-root-read-only-pilot`) — path assumptions, not
  regressions. They pass in CI.
- `fix/opschat-mojibake-encoding` is stale at `f5449ad` in the main checkout (another
  session's branch; deliberately untouched).
- Open and unrelated: #225 (provisioning picks an arbitrary org), #209 (stale docs).

---

## 7. Sprint Review

| Dimension | Score | Note |
|---|---|---|
| Delivery | 5/5 | all five items merged, gates green |
| Diagnosis | 5/5 | three briefs were wrong; caught all three before writing code |
| Verification | 5/5 | head SHA, skip-marker and content checks each caught a real trap |
| Production safety | 5/5 | read-only throughout; one credential escalation correctly refused |
| **Shipping** | **0/5** | **nothing reached a user** |

**Net: the work is done and none of it is live.**

---

## 8. Recommendation

**Run one staging ceremony covering `dd51cec` → `717d711`, then promote to production.**

Six PRs ride a single ceremony as cheaply as one. Until that happens this sprint has
delivered nothing the owner can use — the park-task deposits, the lookup fix and the pin
fix are all inert in `main`. Do this before starting new work.

Do **not** pair it with the `cosmic-core` cleanup: archive those records only after #258 is
live, so the keepers can be pinned for real in the same pass.

---

## 9. CEO Briefing (one page)

Ops Chat was lying to you in two directions: refusing work it could do, and answering
record questions from a 25-row window while treating "not in the window" as "does not
exist." Both are fixed, along with a four-month-old gap where the flag that makes a fact
reach every AI run could be read but never written — so an operator typed `PINNED:` into
nine titles and the system quietly ignored all nine. That is why your agents kept re-asking
questions you had already answered on 13 December.

Five of five items are merged with green gates and tests proven to have actually run, not
merely reported green. Production was never modified.

**One decision: authorize the release ceremony.** Six merged PRs are sitting in `main`
undeployed, including the $8k park-task capability. The engineering is finished; the value
is still on the shelf.

Second, smaller: the `cosmic-core` records await your go-ahead to archive — best done just
after the release, so the keepers can be properly pinned.

Third, and yours alone: PR #224 would reduce the production ceremony from two approvals to
one. That is a control you deliberately set. I have not touched it.

---

## Addendum — 2026-12-15: the ceremony ran. Staging is v182.

The body above is the sprint-close snapshot, written while all five items were merged and
none were deployed. Decision 1 ("Ship the ceremony?") has since been answered: **yes**, and
it is done. Recorded here rather than edited into the text above, so the snapshot stays
honest about what was known at close.

**Staging advanced v180 → v182** on commit `717d7110`. Verified: `fly releases` shows v182
complete; `/api/health` is all-ok including `migrations: ok`; the live machine's baked
`/app/source-identity.json` reports `sourceCommit=717d7110…`; and the pin feature's own
strings are present in the served build. DB stayed at **92** — this release carried no new
migrations, which the signer confirmed independently with `pending=[]`.

**It cost three owner approvals for one deploy, and two of those were wasted by my errors:**

1. **Attempt 1** signed and published, then failed the pre-migration gate at step 12 with
   `migration_set_mismatch`. I had baked `PORTABLE_MIGRATION_SET_HASH` from a hash of the
   migration files *on disk*; the signer derives it from *git blobs*. Same 92 migrations,
   different value. The gate failed closed before any DDL — staging was untouched — but the
   click was already spent. Diagnosed by reading the running v180 image's baked identity and
   reproducing its exact value from its commit as a control.
2. **Attempt 2** signed and published cleanly at 02:13Z, and then nothing deployed. The
   session went idle and the deploy window (one hour from snapshot creation) lapsed at
   03:10Z. **Publishing is not shipping.** The deploy has to happen in the same working
   stretch as the approval.
3. **Attempt 3** deployed. ~3 minutes of the 30-minute publish window.

`v181` in `fly releases` is attempt 1's failed gate, not a release.

**Still true from the body above:** production remains **v114** (`82964a4`), six commits
behind, and none of the five items are in prod — including the $8k-deposits park-task.
Promotion needs its own two-gate ceremony with the `prod-dbr-2026-08` key. Decisions 2
(`cosmic-core` data cleanup, now genuinely pinnable) and 3 (PR #224) are still open and
still yours.
