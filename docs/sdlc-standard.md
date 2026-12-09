# How work runs in this project

Every task goes through Lead. Lead writes the spec and splits the work; workers build; the reviewer decides at each gate.
Lead is Squad's own Lead in VS Code, or the Claude Code session that **xDev AI: Start Remote SDLC Review** opens, which the reviewer drives from claude.ai/code or the Claude app.

## The flow

| Step | Who | What | Gate |
| --- | --- | --- | --- |
| 1. Request | Reviewer | One sentence, an issue, or a spec path, sent to Lead | |
| 2. Choose the way | Lead | Reads the task skills (`xdev_skills_list`) and picks one | |
| 3. Spec | Implement + Review | Writes the spec only, no code | **Reviewer approves the spec plan, then the spec** |
| 4. Plan | Lead | Splits the spec into one to eight tasks (`xdev_squad_submit_plan`) | **Reviewer approves the plan** |
| 5. Build | Implement, Review, Tests | Work in a git worktree on `xdev/squad/<id>` | **Reviewer resolves each stage** |
| 6. Ship | Lead | Merge, push, merge request | **Reviewer approves each** |

Step 3 is skipped for a bug fix or a refactor whose design is clear, and when a spec already exists.

## Which way to write tasks

| Request | Task skill | Spec it writes or reads |
| --- | --- | --- |
| New feature, user stories | **Tasks: Spec Kit** | `specs/<NNN-feature>/spec.md` (+ `plan.md`, `tasks.md`) |
| New behaviour, small, no stories | **Tasks: Superpowers plan** | `docs/specs/<YYYY-MM-DD>-<topic>-design.md` |
| Bug fix, refactor, clear design | **Tasks: Superpowers plan** | none: straight to test-first steps |

Both skills are defaults in every workspace (`src/default-skills.ts`). A workspace whose default skill text was never edited gets the new text when VS Code starts; an edited one is kept.

### Spec Kit spec

User stories with priorities (P1, P2), acceptance scenarios (Given, When, Then), functional requirements (`FR-001`), success criteria (`SC-001`), and `[NEEDS CLARIFICATION]` where only the reviewer can decide. Tasks follow Spec Kit's order: setup, foundation, one phase per story, polish. Steps are `T001`, `T002`, with `[P]` for parallel and `[US1]` for the story.

### Superpowers design spec

```markdown
# <Topic> design

## Goal
## Non-goals
## Design
<the chosen design, and the options turned down with why>
## Files and symbols to change
## Acceptance checks
<commands and the result that means done>
## Open questions
```

Tasks from it are test-first steps of a few minutes: write the failing test, see it fail, write the least code, see it pass. Every brief names the spec's path.

## Rules for every plan

- A brief stands alone: exact paths and symbols, the command to run, the result that means done.
- Independent pieces that touch different files get `"parallel": true`; pieces that build on each other stay in one brief.
- The cheapest model and lowest effort that can do each task.
- Workers do not commit, push, or open merge requests; Squad commits the worktree and the reviewer merges.
- What only the reviewer can decide is a question in Lead's reply, never a guess in a task.

## This repository

- Build and test: `npm test` (runs `npm run build`, then `node --test`). End-to-end: `node e2e/run.cjs`.
- Tests live in `test/*.test.cjs` and run against `dist/`.
- Every user-facing change gets a line under **Unreleased** in `CHANGELOG.md`.
- Branch from `main`; one pull request per run or per spec.
