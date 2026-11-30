---
name: zensu-pr-team-review
description: >
  Orchestrate a multi-agent PR review on GitHub: scout the PR, auto-cast a tailored
  reviewer team from a 14-persona pool (DDD strategic/tactical, backend, persistence,
  security, REST API, tests, domain refiner, frontend component/UX, IaC, CI/CD,
  performance, docs), spawn them in parallel, run a debate + synthesis phase, and
  publish one consolidated GitHub review with inline comments + overall body via
  `gh api`. Use whenever the user wants a comprehensive multi-perspective PR review:
  triggers include "team review", "multi-agent PR review", "horde review",
  "agent-team review", "reviewer consensus", "PR debate", "publish team feedback
  to GitHub", a shared GitHub PR URL with the word "review", or the
  `$zensu-pr-team-review` invocation. Skill drives the workflow end-to-end and posts the result.
---

# $zensu-pr-team-review

Multi-agent PR review orchestrator. Scouts the PR, auto-casts a tailored reviewer team, runs reviews in parallel, debates, synthesises, publishes a single consolidated GitHub review.

## Arguments

Parse from the user prompt. Invocation: `$zensu-pr-team-review <pr-url> [--flag=value ...]`.

| Arg | Required | Default | Notes |
|---|---|---|---|
| `<pr-url>` | yes | — | `https://github.com/<owner>/<repo>/pull/<n>` |
| `--roles=<comma-list>` | no | auto-cast per PR (see `rules/reviewer-personas.md`) | Override the auto-cast |
| `--context=<path>[,<path>...]` | no | none | Extra reference docs (refinement wiki, glossary). Activates `domain-refiner`. |
| `--conversation=<text-or-path>` | no | none | Inline conversation context (naming debate, design decisions, screenshot OCR) |
| `--verdict=<COMMENT\|REQUEST_CHANGES\|APPROVE>` | no | `COMMENT` | Final review event |
| `--max-inline=<n>` | no | 25 | Cap on consolidated inline comments |

If `<pr-url>` is missing, ask the user.

## Workflow

Five phases. Track each through the session's progress channel: `update_plan` when the session exposes it, otherwise a short prose checklist.

### Phase A — Scout + Persona-Cast

**A.1 Scout (read-only) + Worktree Setup:**

```bash
# 1. PR metadata
gh pr view <n> --repo <owner>/<repo> --json title,body,headRefName,baseRefName,files,additions,deletions,author,labels

# 2. Locate repo-root for <owner>/<repo>. If current CWD is not that repo, search
#    standard paths (~/IdeaProjects/<repo>, ~/code/<repo>) or ask the user.
REPO=<repo-root-absolute-path>

# 3. Verify it's a git repo
git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null || { echo "not a git repo"; exit 1; }

# 4. Per-run workspace with an UNPREDICTABLE name (mktemp -d) — never a fixed
#    /tmp path. A predictable world-writable name invites a symlink / pre-creation
#    race on shared hosts. Artifacts and the worktree both live under here.
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/pr<n>-review.XXXXXXXX")"
WORKTREE="$WORKDIR/wt"

# 5. Fetch PR head into a local ref; capture the head SHA (reviews API needs it)
git -C "$REPO" fetch origin pull/<n>/head:pr-<n>-review
SHA=$(git -C "$REPO" rev-parse pr-<n>-review)

# 6. Worktree at the fetched SHA, DETACHED — MAIN CHECKOUT IS NOT TOUCHED, and a
#    detached checkout never collides on the branch ref when the skill re-runs.
git -C "$REPO" worktree add --force --detach "$WORKTREE" "$SHA"

# 7. Persist env for downstream phases (inside the per-run dir)
printf 'REPO=%s\nWORKDIR=%s\nWORKTREE=%s\nSHA=%s\n' "$REPO" "$WORKDIR" "$WORKTREE" "$SHA" > "$WORKDIR/.env"

# 8. Tell the user where everything lives — the mktemp name is random by design
echo "Review workspace (artifacts + worktree): $WORKDIR"

# 9. Diff-stats from the worktree
git -C "$WORKTREE" diff origin/<base>...HEAD --stat | tail -10
```

**Critical:** never run `git checkout pr-<n>-review` in `$REPO`. That would clobber the user's WIP branch. The worktree is a separate physical checkout sharing the same `.git` — `git -C "$REPO" branch --show-current` continues to show the user's branch after worktree add.

For PRs > 50 files: ask Codex to run 1-2 subagents in parallel for deep diff inspection per main area. Each helper runs as a `default` agent under the neutral `host-profile-v1`: while the Zensu hooks are trusted, the capability gate denies it the shell, spawning and every path outside the project root, and `$WORKTREE` lies outside the project root, so it has no hooked tool that can read `$WORKTREE` (in code mode its outer `exec` fires no hook and its reach is not measured). So you run the reads: for each area run `git -C "$WORKTREE" diff origin/<base>...<SHA> -- <area paths>`, where `<base>` is the `baseRefName` from step 1 and `<SHA>` the head SHA from step 5, and give the helper in its prompt the area's paths, those hunks, the rule to judge only what the prompt shows and never to edit anything, and a report limit of 400 words. The helpers are read-only by instruction only, which code mode does not yet enforce: there a helper can still patch files inside the project root through `apply_patch`, and its outer `exec` tool fires no hook. Spawn each helper with one `spawn_agent` call: `task_name: "team_diff_<area>"`, where `<area>` is the area's path or name lowercased, with every run of characters other than `a-z` and `0-9` replaced by `_` (for example `task_name: "team_diff_db_migration"` for `db/migration`), and `fork_turns: "none"`, because that prompt is all a helper gets: it starts without the lead's turns, where the scout ran. Codex accepts a `task_name` of lowercase letters, digits and underscores only, and refuses one already used in this thread, even by a finished agent, so call `list_agents` before the batch (it lists finished agents too) and append the lowest free `_2`, `_3`, … to every name already in use. The `team_diff_` prefix keeps these helpers apart from the Phase B reviewers and from other skills' subagents in the same thread. Where `spawn_agent` takes no `task_name` or `fork_turns` (the classic surface), leave them out and skip `list_agents`, which only code mode offers.

**A.2 Persona-Cast:**

Read `rules/reviewer-personas.md` for the 14-persona pool with trigger signals. Based on the diff file types + paths, select the personas whose trigger signals match. Always present the cast to the user before spawning:

```
Cast for PR #<n> (<X> files, <Y>+/<Z>-):
  ddd-tactical    — Aggregate classes + invariant docs in src/main/.../domain/
  backend-idiom   — 87 *.java files, Spring annotations detected
  persistence-db  — 6 Flyway migrations in db/migration/
  security        — Auth config + new endpoints
  rest-api        — Controller files + OpenAPI annotations
  tests-qa        — Test files present (97 @Test)
```

Ask the user: "Cast OK? [Go / Reduce / Expand / Custom]". On `Custom` → user gives comma list. If `--roles=` arg was provided → skip the question entirely.

### Phase B — Reviewer Spawn

Create one lead-side progress item per role + one each for Debate, Synthesis, Publish, then spawn the cast.

**Codex multi-agent:** ask Codex to run the whole cast as review subagents in ONE parallel batch — it runs explicitly-requested subagents in parallel when asked. There is no team/background/messaging layer: each subagent runs to completion and returns its JSON as its final message, the only text of a subagent the parent receives, and in Phase C you write it to `$WORKDIR/<role>.json`, the durable output the lead consumes. Spawn each with one `spawn_agent` call: `task_name: "team_<role_id>"`, where `<role_id>` is the role id lowercased, with every run of characters other than `a-z` and `0-9` replaced by `_` (for example `task_name: "team_ddd_strategic"` for `ddd-strategic`), and `fork_turns: "none"`, because each subagent gets its whole context in its prompt. Codex accepts a `task_name` of lowercase letters, digits and underscores only, and refuses one already used in this thread, even by a finished agent, so call `list_agents` before every batch (it lists finished agents too) and append the lowest free `_2`, `_3`, … to every name already in use, also when you re-run a single persona. The `team_` prefix keeps these names apart from other skills' subagents in the same thread. Where `spawn_agent` takes no `task_name` or `fork_turns` (the classic surface), leave them out and skip `list_agents`, which only code mode offers. The `<role>` in file paths keeps the hyphenated id.

Each reviewer runs as a `default` agent under the neutral `host-profile-v1`: Codex offers it no file-read tool, and while the Zensu hooks are trusted, the capability gate denies it the shell, spawning and every path outside the project root, and `$WORKTREE` and `$WORKDIR` both lie outside it. So a reviewer has no hooked tool that can read the PR or write its JSON (in code mode its outer `exec` fires no hook and its reach is not measured), and you run every read and every write for it. Before the batch, run each persona's reads in `$WORKTREE`, never in `$REPO`:

- `git -C "$WORKTREE" diff origin/<base>...<SHA> -- <persona paths>`, where `<persona paths>` are the changed files that match the persona's trigger signals (A.2), `<base>` is the `baseRefName` from step 1 and `<SHA>` the head SHA from step 5;
- the persona's **Useful commands** from `rules/reviewer-personas.md`, run with `$WORKTREE` as the working directory;
- the full text of a changed file whose hunks alone cannot be judged, of any file the persona's prompt template names, and of the `--context` documents the persona needs.

Your context grows with every packet, so keep each one to its persona's files and never paste the whole diff into every prompt. When a persona's hunks are too large for one prompt, give it the files that match its trigger signals most directly and list the others by path, so it names them as unchecked.

Give each subagent, in its prompt:

- the persona prompt: the role's **Focus** and its filled-in **Prompt template** from `rules/reviewer-personas.md`;
- the Shared Output Schema from `rules/reviewer-personas.md` (key fields: `inline_findings[]`, `overall_notes[]`, `verdict_hint`), with its caps, its severity meanings and its no-tables rule;
- an injected context block (PR metadata, head SHA, base, the `--context` documents, `--conversation` text);
- the evidence: the persona's hunks and the output of its reads, each under the command that produced it;
- the rule to judge only what the prompt shows and never to edit anything, and the output instruction below.

Every reviewer prompt MUST contain this output instruction:

> **Your result is your final message: one JSON object per the shared schema, and nothing else**, with no prose or code fence around it. Everything you may judge is in this prompt, so do not run commands, read files or write files. Name in `overall_notes` anything you could not check from the prompt.

The reviewers are read-only by instruction only, which code mode does not yet enforce: there a reviewer can still patch files inside the project root through `apply_patch`, and its outer `exec` tool fires no hook.

Mark the reviewer tasks `in_progress` as the batch starts.

### Phase C — Collect + Debate

When every review subagent has returned (Codex runs the batch to completion before handing control back — no idle-notification/polling layer), consume the results:

1. Write each reviewer's final message verbatim to `$WORKDIR/<role>.json`, even when it is not valid JSON: the reviewers cannot write files (Phase B), and the raw file stays as the debug record. A reviewer that returned no final message gets no file: re-run that persona as `rules/workflow.md` § Failure Modes says.
2. Normalize: reviewers may return slightly different schemas — extract `findings`/`inline_findings` and `verdict`/`verdict_hint` defensively (handle missing keys + broken JSON; if `jq` errors on a file, read raw and parse manually).
3. Write `$WORKDIR/_debate.json` with:
   - `consensus.naming_decision` (if naming was a topic)
   - `consensus.p1_required_changes[]` (deduplicated)
   - `consensus.p2_suggestions[]` (deduplicated, capped at ~20)
   - `consensus.p3_nits[]`
   - `convergence_map` — which finding appears in multiple agents' reports
   - `consensus.verdict` — lead's recommendation

Lead-driven consolidation, not a DM roundtrip. See `rules/workflow.md` § Debate Strategy.

### Phase D — Synthesis + GitHub Publish

Write `$WORKDIR/_synthesis.json` as the exact `gh api` payload:

```json
{
  "commit_id": "<head-sha>",
  "event": "<verdict>",
  "body": "<markdown overall body>",
  "comments": [
    {"path": "src/...", "line": 42, "side": "RIGHT", "body": "<markdown>"}
  ]
}
```

Overall body structure (Markdown):

```
## Multi-Agent Review — PR #<n> (<title>)

Review by N-agent team (...).

### TL;DR
<2-3 sentence summary>

### Naming Decision   <!-- only if --conversation or DDD-strategic raised it -->
<consensus>

### Required Changes (P1)

#### 1. <Area> — <short title>
<2-4 sentence explanation>. Source: <persona-ids>.

#### 2. <Area> — <short title>
...

### Suggestions (P2)
- **<Area>**: <issue + fix in one sentence>. Source: <persona-id(s)>.
- ...

### Strengths
- ...

### Open Questions
- ...

### Recommendation
<verdict + rationale>
```

**HARD RULE — NO MARKDOWN TABLES** in the overall body or inline comments. GitHub's PR view squeezes wide tables into unreadable narrow columns (text wraps character-by-character). Use:
- numbered subsections (`#### 1. ... #### 2. ...`) for P1 findings
- bullet lists with bold prefixes (`- **Area**: ...`) for P2 / Strengths / Open Questions
- plain prose for everything else

Same rule applies inside inline comments — no tables. Code fences, bullet lists, bold prefixes only.

Inline findings: max `--max-inline` (default 25), sorted by path then line, P1 first. See `rules/github-publish.md` for the `gh api` call, `line`/`side` rules per file `changeType` (ADDED/MODIFIED/RENAMED), and idempotency.

Before posting, show the user the body preview + inline count.

Submit:

```bash
gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews \
  --input $WORKDIR/_synthesis.json
```

Verify:

```bash
gh api repos/<owner>/<repo>/pulls/<n>/reviews/<id>/comments | jq length
```

Return the review URL (`html_url` from the POST response) to the user.

### Phase E — Cleanup

The review subagents already terminated when they returned — no shutdown step is needed.

Remove worktree (main checkout untouched):

```bash
git -C "$REPO" worktree remove --force "$WORKTREE"
```

Keep `$WORKDIR/` (JSON artifacts) as a debug record — do not delete.

Ask the user whether to drop the local PR ref:

> Worktree removed. Delete local `pr-<n>-review` ref as well? [y/N]

Default: keep the ref (user can re-inspect or re-run). If `y`: `git -C "$REPO" branch -D pr-<n>-review`.

## Reference Files

- `rules/reviewer-personas.md` — 14-persona pool, trigger signals, prompt templates, JSON schema
- `rules/workflow.md` — phase-by-phase pitfalls + heuristics
- `rules/github-publish.md` — `gh api` reviews schema, side/line rules, fallbacks

## Critical Conventions

- **Never `git checkout` the PR ref in the main working tree.** Always use a detached worktree under an `mktemp -d` workspace (`git worktree add --force --detach "$WORKTREE" "$SHA"`). Run every read for the reviewers in the worktree, never in the main repo. The main checkout's branch and uncommitted work must stay untouched.
- Always spawn reviewers in **one** parallel batch (ask Codex to run the whole cast as parallel subagents at once). Serial spawning wastes wall-clock time.
- Reviewers run to completion and return their JSON as their final message; the lead writes each one to `$WORKDIR/<role>.json` and consumes that file.
- Reviewers never read the worktree or write a file: while the Zensu hooks are trusted, the capability gate denies a `default` subagent the shell and every path outside the project root. The lead pastes each reviewer's evidence into its prompt, writes `$WORKDIR/<role>.json` (absolute path, outside the worktree), then reads + consolidates.
- Submit ONE review with bundled inline comments — never N single-comment reviews.
- Default verdict `COMMENT`. Only escalate to `REQUEST_CHANGES`/`APPROVE` if user explicitly asked via `--verdict=`.
- Idempotent: re-running on the same PR posts an additional review (no overwrite). Each run gets a fresh `mktemp -d` workspace + detached worktree, so a re-run never collides with a prior run's worktree or the branch ref.
- If `gh auth status` fails or the user lacks `repo` scope → stop and ask the user to fix auth before doing the review work.
