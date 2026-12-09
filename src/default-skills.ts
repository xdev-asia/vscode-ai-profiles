/**
 * The skills every project starts with: two ways of turning a request into tasks. Lead is given the enabled
 * skills whose name starts with "Tasks:" when it plans, and picks the one that fits the request.
 * "Superpowers plan" follows the plan-writing method of Superpowers (https://github.com/obra/superpowers);
 * "Spec Kit" follows the task breakdown of GitHub Spec Kit (https://github.com/github/spec-kit). Both are
 * written here for Squad's plan, where a task is a role with a brief.
 */
import type { Skill } from './squad-customizations';

/** A skill whose name starts with this says how to write tasks, and Lead receives it with a request. */
export const taskSkillPrefix = 'Tasks:';
/** The most task skills Lead receives, and the most characters of their instructions together. */
const taskSkillLimit = 4;
const taskSkillBudget = 6_000;

export const defaultSkills: readonly Pick<Skill, 'name' | 'description' | 'instructions'>[] = [
  {
    name: 'Tasks: Superpowers plan',
    description: 'Use for a bug fix, a refactor, or a change whose design is already clear and that has no Spec Kit spec: small test-first steps with exact files and commands.',
    instructions: `Write the plan for a worker who knows nothing about this codebase and cannot see the chat.

1. Read the code the change touches before writing a task. Name exact file paths and the symbols to change in every brief, and name the existing file to mirror when there is one.
2. Write the Implement brief as numbered steps, each one action of a few minutes:
   - write the failing test: name the test file and what it asserts
   - run it and see it fail: give the allowed command and the failure to expect
   - write the least code that makes it pass: name the file and the function
   - run the tests again and see them pass
3. One behaviour per group of steps. Build only what the request asks for, and reuse code that exists instead of repeating it.
4. End the brief with the acceptance check: the command to run and the result that means done.
5. Give Review the requirement and the risky places to look at. Give Tests the cases the steps do not cover (edge cases, regressions) and the command to run.
6. Pieces that touch different files and do not need each other's changes become separate tasks with "parallel": true. Pieces that build on one another stay in one brief, in order.
7. Something only the user can decide is a question in the reply, not a task.
8. Workers do not commit: leave commits, pushes, and merge requests out of the steps.`
  },
  {
    name: 'Tasks: Spec Kit',
    description: 'Use when the work has a Spec Kit spec (specs/<feature>/spec.md), or is a new feature described as user stories: tasks derived from the spec and plan, story by story.',
    instructions: `The spec is the source of truth. Read specs/<feature>/spec.md, and plan.md, data-model.md, contracts/ and tasks.md when they are next to it. When tasks.md exists, follow it instead of inventing tasks.

1. Order the work as Spec Kit does: setup, then the foundation every story needs, then one phase per user story in priority order (P1 first), then polish.
2. Write the Implement brief as numbered steps T001, T002, and so on. Each step names one file path and one action. Mark a step [P] when it touches a different file and needs no unfinished step, and tag the steps of a story [US1], [US2].
3. Inside a story: tests first when the spec asks for tests, then models, then services, then endpoints or screens, then wiring.
4. Each story works and can be tested by itself. End its steps with the check from its acceptance scenarios (Given, When, Then).
5. Name the requirement ids each step covers (FR-001, SC-001, or REQ-1 in an xDev workflow). Every functional requirement needs at least one step; say in the reply which are left out and why.
6. A [NEEDS CLARIFICATION] marker in the spec is a question for the user in the reply, not something to guess.
7. When the stories share no files and need no common foundation, propose one Implement task per story with "parallel": true. Otherwise keep one Implement brief in phase order.
8. Give Review each story's acceptance scenarios to check against. Give Tests the story checks and the full suite to run.
9. Workers do not commit: leave commits, pushes, and merge requests out of the steps.`
  }
];

/** The enabled task skills as Lead receives them: when to use each and how it writes tasks. */
export function taskSkills(skills: readonly Skill[]): { name: string; when: string; how: string }[] {
  let used = 0;
  return skills.filter(skill => skill.enabled && skill.name.startsWith(taskSkillPrefix)).slice(0, taskSkillLimit).flatMap(skill => {
    if (used + skill.instructions.length > taskSkillBudget) return [];
    used += skill.instructions.length;
    return [{ name: skill.name, when: skill.description?.trim() || 'When it fits the request.', how: skill.instructions }];
  });
}

/** Told to Lead with "task_skills". */
export const taskSkillRule = ' "task_skills" are this project\'s ways of writing tasks. Choose the one whose "when" fits the request best and write the tasks its way, as far as the task format allows; use one, not a mix, and name it in the reply. Plan as usual when none fits.';
