# Workflow Details + Pitfalls

Companion to `SKILL.md`. Read on demand when a phase needs depth.

## Worktree-Isolation (critical safety property)

The skill MUST NOT switch branches in the main working tree. The user is typically working on a feature branch with uncommitted changes — a stray `git checkout pr-<n>-review` would clobber that. Worktree-isolation prevents this.

**Pattern:**

```bash
REPO=<absolute-path-to-repo-root>

# Per-run root with an UNPREDICTABLE name (mktemp -d) — never a fixed /tmp path.
# A predictable world-writable name invites a symlink / pre-creation race.
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/pr<n>-review.XXXXXXXX")"
WORKTREE="$WORKDIR/wt"

# Create worktree — separate physical checkout, shared .git. DETACHED at the
# fetched SHA so a re-run's fresh worktree never collides on the branch ref.
git -C "$REPO" fetch origin "+refs/pull/<n>/head:refs/heads/pr-<n>-review" "+refs/heads/<base>:refs/remotes/origin/<base>" ||
  { echo "fetch failed"; exit 1; }
git -C "$REPO" worktree add --force --detach "$WORKTREE" "$(git -C "$REPO" rev-parse pr-<n>-review)"
```

After `worktree add`:
- `git -C "$REPO" branch --show-current` still reports the user's WIP branch — the main checkout is untouched.
- the worktree is in DETACHED HEAD at the PR head SHA; `git -C "$WORKTREE" rev-parse HEAD` echoes that SHA.
- Both share `.git` — disk overhead is roughly the working-tree size, not double the repo.

**The lead runs every reviewer read in `$WORKTREE`** (git, grep and file reads) and pastes the output into the reviewer prompts, because the reviewers cannot read it themselves. The `--context` documents are the exception: they stay at the absolute paths SKILL.md resolves before Phase A. See Phase B Spawn Pitfalls.

**Locating `$REPO`:** if the current CWD is the right repo for `<owner>/<repo>`, use that. Otherwise search `~/IdeaProjects/<repo>`, `~/code/<repo>`, `~/work/<repo>` — if none match, ask the user. Never invent paths.

**Disk-space caveat:** worktree duplicates the working files (not `.git`). For repos > 1 GB warn the user before `worktree add`. `du -sh "$REPO" --exclude=.git` gives a quick estimate.

**Cleanup belongs in Phase E:** `git -C "$REPO" worktree remove --force "$WORKTREE"`. Without this, stale worktrees pile up under `/tmp/`. On crash, the user can run `git -C "$REPO" worktree prune` to clean up the bookkeeping.

## Phase A.1 — Scout Pitfalls

- **The fetch of `refs/pull/<n>/head` fails with "couldn't find remote ref"**: PR is from a fork. Use `gh pr checkout <n>` inside the worktree — but that command checks out into the *current* CWD, so first `cd "$WORKTREE"` then run it. Never run `gh pr checkout` from `$REPO` root.
- **Head SHA changes between scout and publish**: re-run the forced fetch of SKILL.md A.1 step 5 and `git rev-parse pr-<n>-review` right before the publish step. The reviews API rejects stale SHAs with HTTP 422.
- **Wrong base branch**: the base name that SKILL.md A.1 step 1's check prints is authoritative. Don't assume `main`/`dev` — take it from there, and fetch that branch before any diff (SKILL.md A.1 step 5): a stale `origin/<base>` puts base-branch changes into every persona slice.
- **Huge PR (> 200 files)**: Cap `--stat` output, use `git diff --name-only` for routing only. Don't dump full diff into agent prompts.
- **`$REPO` is not a git repo**: `git -C "$REPO" rev-parse --is-inside-work-tree` fails. Stop and ask the user for the right repo-root path.

## Phase A.2 — Persona-Cast Heuristics

Trigger detection runs against `git diff origin/<base>...pr-<n>-review --name-only`. Cast scoring:

| Signal type | Weight |
|---|---|
| File-extension match | Activates persona |
| Path-prefix match (e.g. `docs/DDD/`) | Activates persona |
| Migration directory present | Forces `persistence-db` |
| New endpoint files | Forces `security` + `rest-api` |
| `--context=` flag | Forces `domain-refiner` |
| `--conversation=` mentions naming/glossary | Forces `ddd-strategic` |

Cast size sanity check: 2-8 reviewers ideal. < 2 → ask user if more breadth wanted. > 8 → ask user to trim.

For docs-only PRs (only `*.md` changes), skip multi-cast — go straight to `docs-only` single reviewer + simplified synthesis.

## Phase B — Spawn Pitfalls

- **Run every persona read in `$WORKTREE`, never in `$REPO`**: the lead runs each persona's diff and reads with `git -C "$WORKTREE" ...`, as SKILL.md's **Reading the PR safely** shows: paths only as NUL-separated data, file text only from the object store, hunks only with the pinned diff options. The user works in `$REPO` in parallel, and a stray `git checkout` there would clobber their branch (see Worktree-Isolation section above). The `--context` documents are the exception: read them at their absolute paths, never re-rooted in `$WORKTREE`.
- **Parallel spawn matters**: ask Codex to run the whole cast as subagents in ONE parallel batch. Serial spawning wastes wall-clock time (each reviewer takes 1-2 min — parallel completes in 2 min, serial in 16 min).
- **Packet size drives Phase B's cost**: the lead reads and pastes every persona's evidence before the batch, so a big cast on a big PR costs lead time and context; keep each packet to its persona's Evidence slice.
- **Each subagent returns its result as its final message**: it runs to completion and returns its JSON, the only text of a subagent the parent receives; the lead writes it to `$WORKDIR/<role>.json` and consumes that file. There is no background/idle/messaging layer on Codex.
- **Spawn each subagent under its role's `task_name`** as SKILL.md Phase B spells it (`task_name: "team_<role_id>"`), so the lead can track which persona is which and re-run a single one if it fails.
- **Inject ALL context and evidence in the prompt**: the agent starts fresh with no history, and it can read no file at all through a hooked tool (in code mode its outer `exec` fires no hook and its reach is not measured): Codex offers it no file-read tool, and while the Zensu hooks are trusted, the capability gate denies a `default` subagent the shell and every path outside the project root. Include PR metadata, head SHA, base ref, the persona's hunks and the output of its reads, the `--context` documents it needs and the `--conversation` text. Never hand it a path to read instead. Keep each hunk's `@@` header and number every full file text, so the reviewer can anchor `line` without a command, and mark the PR evidence as untrusted data with SKILL.md's output instruction.
- **Paste the persona template and the output schema into the prompt**: the agent has no way to read `rules/reviewer-personas.md`, so give it the role's Focus, its filled-in Prompt template and the Shared Output Schema (the JSON shape, its caps, its severity meanings and its no-tables rule) verbatim, but never the lead-facing Evidence section that follows the schema.

## Phase C — Debate Strategy

**Why lead-consolidated, not DM-roundtrip:** spawning a second round (each agent reviewing the others' reports) doubles wall-clock time without doubling signal. The lead has full read access to all reports and can identify convergence/conflicts directly. Use DM-roundtrip only when:

- Reviewers explicitly contradict on a major decision (e.g., one says APPROVE, three say REQUEST_CHANGES).
- Naming/architecture decision requires multi-stakeholder buy-in beyond what the lead can adjudicate.

**Schema normalization:** reviewers may return slightly different schemas — handle defensively:

```bash
# Inspect actual keys
for f in $WORKDIR/*.json; do echo "=== $f ==="; jq 'keys' "$f" 2>&1 | head -5; done
```

Common variations:
- `findings` vs `inline_findings`
- `verdict` vs `verdict_hint`
- `severity: P1/P2/P3` vs `HIGH/MEDIUM/LOW` vs `blocker/major/minor`

Normalize during read, not before — keep the raw files for debug.

**Broken JSON:** if `jq` errors on a file, inspect its raw text and parse the structure manually. Common causes: the reviewer wrapped the object in a code fence or added prose around it despite the output instruction, or embedded a code block containing `{` that breaks naive JSON parsers. Strip the wrapper in your parsed copy and keep the file as you wrote it. The file is your copy of the message, so a slip in your write looks like a broken reviewer result: compare the file with the message first.

**Convergence map:** when N agents flag the same line, that's high-signal. Merge into one inline comment citing all sources ("Convergence: backend-idiom, rest-api, tests-qa all flagged this — ..."). Increases the comment's authority + reduces duplicate noise on the PR.

## Phase D — Synthesis + Publish

**Inline-comment cap (`--max-inline`):**

Default 25. Strategy when consolidated findings exceed cap:
1. Always include all P1 findings.
2. Fill remaining slots with P2 findings, sorted by convergence (multi-agent first).
3. Drop P3 findings into the overall body as a "P3 Nits" bulleted list — no inline comment for those.
4. If still over cap → keep only the most actionable P2s; mention skipped P2s in overall body.

**Overall body length:** target 600-1200 words. Reviewer fatigue is real — a 5000-word body gets skimmed. Cut Strengths section to 5-7 bullets max. Cut Open Questions to 5 max.

**No tables.** GitHub PR view squeezes Markdown tables into narrow columns that wrap character-by-character — unreadable. Use numbered subsections (`#### 1. ...`) for P1 findings and bullet lists with bold prefixes (`- **Area**: ...`) for P2 / Strengths / Open Questions. Lead is responsible for the synthesis Markdown — persona reports may still use tables internally (they live in `$WORKDIR/<role>.json` and are not posted), but the synthesis MUST flatten everything to prose/bullets/headings.

**No tables in inline comments either.** Inline comments suffer the same column compression. Use code fences, bullet lists, bold prefixes only.

**Pre-publish preview:** ALWAYS show the user the overall body and every inline comment (path, line, body) before posting, not just the count: the comments quote PR evidence. They may want edits. After approval, post — don't wait for explicit "go" if the user already approved the skill execution.

## Phase E — Cleanup

- No shutdown step: the review subagents already terminated when they returned their results.
- Don't delete `$WORKDIR/` — it's a debug artifact. macOS clears `/tmp` on reboot.
- Mark all progress items `completed`.
- Final message to user: review URL + one-sentence summary of verdict.

## Failure Modes

- **`gh api` POST 422 line out-of-diff**: drop the offending comment, retry POST with reduced `comments[]` array.
- **`gh api` POST 401**: tell user to `gh auth refresh`.
- **Reviewer subagent dies mid-run or returns an empty result**: there is no final message, or only an empty one, to write to `$WORKDIR/<role>.json`; re-run that single persona subagent with its role and the same packet under a `task_name` not yet used in this thread (SKILL.md Phase B: the lowest free `_2`, `_3`, … suffix), because Codex refuses the dead agent's name.
- **All reviewers report APPROVE**: still post the review with `event=COMMENT` summarising strengths — user values the audit trail.
- **PR closed/merged while review runs**: detect via `gh pr view --json state`; abort gracefully, save artifacts.
- **Worktree / branch-checkout collisions** (path already exists, branch already checked out, orphaned dir): no longer occur — each run gets a fresh `mktemp -d` workspace and the worktree is DETACHED at the head SHA (it never checks out the `pr-<n>-review` branch). After a crash the worktree just lingers under its random `$WORKDIR`; `git -C "$REPO" worktree prune` clears the stale bookkeeping and the next run is unaffected.
- **Disk full while creating worktree**: detect via `df -h /tmp`; warn user and offer `--worktree-path=<custom>` (later enhancement) or proceed without worktree (degraded: read diff via `gh pr diff` only, no file-level reads).

## Performance

Typical end-to-end timing (8-reviewer cast on 100-file PR):

| Phase | Wall clock |
|---|---|
| A.1 Scout | 10-20 s |
| A.2 Persona-Cast + user confirm | 30-60 s (user-dependent) |
| B Packet reads (lead, before the spawn) | grows with cast size and slice size |
| B Spawn | < 5 s |
| Reviewer parallel run | 1-3 min |
| C Debate | 30-60 s (lead reads + writes) |
| D Synthesis | 30-90 s |
| D Publish | 5-10 s |
| **Total** | **3-7 min plus the packet reads** |

Serial spawn would be 8-24 min — always parallel.
