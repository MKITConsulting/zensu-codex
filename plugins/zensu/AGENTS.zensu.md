# Zensu PLM — operating conventions

Zensu is a Product Lifecycle Manager that makes **features first-class citizens**
across the whole software lifecycle. When working in a project that uses Zensu,
follow these conventions. (Installed by `zensu-codex`; the typed `zensu` CLI,
the `zensu-*` skills, and the `zensu-*` subagents are available. Run
`zensu auth login` once if a command returns an auth error.)

## Core model
- **Products** own **Components** (domain modules), **Tiers** (pricing levels),
  **Features**, and **User Journeys**.
- **Features** carry `ZEN-XXX` IDs (e.g. `ZEN-001`). Reference them in commit
  messages as `[ZEN-001]`. Status lifecycle: `planned → in-progress → testing →
  released`, gated by security score (0–10), docs completeness, and journey health.
- Per-feature build-out has two axes: **revisions** (`zensu features revision`, v1/v2…,
  stages over time) and **subfeatures** (`zensu subfeatures add`, structural parts).

## Route Zensu work through the skills
- Run Zensu work (feature CRUD, security, journeys, tiers, bootstrap,
  ghost-scan, pulse, wiki, docs) in the main thread, through the `$zensu-*`
  skills below and the `zensu` CLI. The **`zensu-plm`** subagent only advises
  from project files: it never runs the CLI.
- Spawn a subagent with `spawn_agent`: the role goes in `agent_type` when
  `spawn_agent` lists it, and `task_name` takes lowercase letters, digits and
  underscores only and must be new in the thread, for example
  `task_name: "zensu_plm_1"`. Codex refuses a hyphenated or reused `task_name`.
- Skills (invoke with `$name`):
  `$zensu-bootstrap` (greenfield) · `$zensu-ghost-scan` (brownfield) ·
  `$zensu-implement` · `$zensu-tdd` · `$zensu-plan-review` ·
  `$zensu-security-review` · `$zensu-self-review` · `$zensu-reset-review-limit` ·
  `$zensu-pulse` · `$zensu-help` (Q&A).
- Never guess feature IDs — `zensu features list` or ask. Status transitions use
  `zensu features status <id> <new-status>`, not `zensu features update`. Set
  security classification before coding.

## Code changes and the session workflow choice
Research and plan without a workflow question. If a request also calls for
implementation, answer its research questions first. Immediately before the first
edit to executable code, rendered styles or runtime configuration, ask the user
whether to use `$zensu-tdd` or implement directly for this session, unless the
user already chose. Mark the decision pending with the session helper's
`--await-choice` flag. Use the native form described in the primer with exactly
two localized options, **Use the Zensu workflow** and **Implement directly**.
If neither form tool works, ask in chat. Wait for an explicit selection or a
clear typed choice before starting any implementation. Delivery, preselection,
cancellation and elapsed time leave the decision open. Clarify ambiguous replies.

Record the explicit choice using the session-bound helper in the plugin
primer. Apply it to later tasks without asking again. An explicit switch
updates the same preference. A new session starts with the choice open.
Questions and doc-only tasks do not require a choice. For an unattended
implementation with no saved choice, run the workflow without saving a default.

The workflow starts in vanilla mode by default, with evidence audits and the
review chain. Setting `hooks.tddImplementation=true` opts into strict RED→GREEN
discipline. `--tdd-begin` reports the frozen mode. Direct implementation skips
`--tdd-begin`.

## After implementing: run the review chain to completion
When a TDD session finishes implementation, the review chain MUST run before you
end your turn (the Stop hook backstops this):
1. Either spawn the **`zensu-code-reviewer`** subagent (5 perspectives in one
   pass), or fan out five **`zensu-review-aspect`** subagents (one per
   perspective: conventions, bugs, architecture, tests, security) and merge.
   Spawn each one with `spawn_agent` as `$zensu-tdd` Phase 6 step 10 spells
   it: `task_name: "<perspective>_<n>"` for an aspect such as
   `task_name: "conventions_<n>"`, `task_name: "zensu_code_reviewer_<n>"` for
   the reviewer, `fork_turns: "none"`, and the role in `agent_type` only when
   `spawn_agent` lists it and no project role of that name shadows it. `<n>` is
   the lowest number for which none of the round's names exists yet in the
   thread (`list_agents` lists finished agents too), so it never restarts in a
   later chain. Codex refuses a hyphenated or reused `task_name`. On the classic
   surface, where `spawn_agent` takes no `task_name`, leave `task_name` and
   `fork_turns` out and skip `list_agents`.
2. Fix any Critical/Important findings under the session's frozen mode (strict:
   under the still-active gate; vanilla: directly, keeping the evidence
   discipline), then re-run the reviewer until it PASSes or you hit the round
   cap (`hooks.autoFixMaxRounds`, default 5; `$zensu-reset-review-limit` grants more).
3. Finish with `$zensu-self-review` (a final critical self-reflection), which
   owns the chain terminus.

## Configuration
Behavior is tunable via `~/.zensu/config.json` (`hooks.*`, `context.*`,
`logging.timestampStyle`). See the zensu-codex README for the full reference.
