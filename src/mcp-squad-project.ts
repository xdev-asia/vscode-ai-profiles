/** The xDev AI MCP tools that look after a Squad project: storage, roles, memory, skills, settings, and shared documents. */

import { defaultSkills } from './default-skills';
import { clip } from './mcp-shared';
import type { SquadContext } from './mcp-squad';
import type { McpTool } from './mcp-transport';
import { showSetupValue } from './project-setup';
import { roles, type Role } from './squad';
import { artifactContentLimit, artifactDescriptionLimit, artifactKinds, artifactNameLimit } from './squad-artifacts';
import { skillDescriptionLimit, skillInstructionsLimit, skillNameLimit } from './squad-customizations';
import { memoryTextLimit } from './squad-memory';
import { formatBytes } from './squad-storage';

/**
 * Tools that look after the project at Squad control run, after those of squadRunTools in the list: storage and
 * worktree cleanup, deploy health, roles, memory, skills, the operations web, project settings, MCP servers, artifacts,
 * Notion, and stopping work.
 */
export function squadProjectTools(ctx: SquadContext): McpTool[] {
  const { squad, needs, afterYes, runView, activity, findRun, artifacts, artifactView, runArg, squadRunTool, squadStillRuns, delivery,
    daysSince, leftoverView, oldRuns, projectPreset } = ctx;
  return [
    squadRunTool('squad_clean_worktrees', 'Remove leftover Squad worktrees from xdev_squad_worktrees: the ones on the branches named, or every merged one when none is named. Uncommitted files in a removed worktree are deleted. A merged branch is deleted with its worktree; a branch that is not merged is kept. Always asks the user first.', {
      branches: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 200 }, description: 'Branches from xdev_squad_worktrees. Without it, every leftover worktree whose branch is merged.' }
    }, async ({ branches }, signal) => {
      const names = Array.isArray(branches) ? [...new Set(branches.filter((name): name is string => typeof name === 'string').map(name => name.trim()).filter(Boolean))] : [];
      const found = await needs(delivery().leftoverWorktrees)();
      const unknown = names.filter(name => !found.some(item => item.branch === name));
      if (unknown.length) throw new Error(`No leftover worktree is on ${unknown.join(', ')}. Call xdev_squad_worktrees.`);
      const picked = found.filter(item => names.length ? names.includes(item.branch) : item.merged);
      if (!picked.length) {
        return { done: false, note: found.length ? 'No leftover worktree has a merged branch. Name the branches to remove.' : 'No leftover Squad worktrees in this workspace.' };
      }
      const lines = picked.map(item => `${item.branch} (${item.repo}) · ${item.merged ? 'merged' : 'not merged: the branch is kept'} · ${item.changed ? `last commit ${daysSince(item.changed)} days ago` : 'last commit unknown'}\n  ${item.path}`);
      return afterYes('squad_clean_worktrees', { branches: picked.map(item => item.branch) }, `Remove ${picked.length} leftover Squad worktree${picked.length === 1 ? '' : 's'}?`,
        `${lines.join('\n')}\n\nUncommitted files in a removed worktree are deleted. Another window may still use a recent one.`, 'Remove', signal, async () => {
          const { removed, keptBranches } = await needs(delivery().cleanWorktrees)(picked.map(item => item.path));
          return { removed: removed.map(leftoverView), keptBranches };
        }, squadStillRuns);
    }, []),
    squadRunTool('squad_clean_storage', 'Free disk space as the Clean up button of the Project tab does: removes the worktrees of runs whose work is merged or pushed (their branches stay on the remote), worktree folders no run uses (uncommitted files in them are deleted, unmerged branches are kept), and worker transcripts of removed runs. Without runIds, the runs settled longer ago than xdevAi.squad.cleanupAfterDays. Runs that are not merged or pushed are never removed here, nor a run whose service xDev AI may not stop (canClean false, with the reason); a run refused by the time of the yes is returned in skippedRuns. Always asks the user first.', {
      runIds: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 64 }, description: 'Runs to remove, each with canClean true in xdev_squad_storage. An empty list removes no run.' },
      folders: { type: 'boolean', description: 'Remove the worktree folders no run uses. True when omitted.' },
      transcripts: { type: 'boolean', description: 'Remove the worker transcripts of removed runs. True when omitted.' }
    }, async ({ runIds, folders, transcripts }, signal) => {
      const storage = await needs(delivery().storage)();
      const wanted = Array.isArray(runIds) ? runIds.map(id => {
        const run = storage.runs.find(candidate => candidate.id === id);
        if (!run) throw new Error('Unknown run id. Call xdev_squad_storage.');
        if (!run.disposable) {
          throw new Error(run.reason ? `The run “${clip(run.title, 80)}” cannot be cleaned up. ${run.reason}` : `The run “${clip(run.title, 80)}” has work that is not merged or pushed. Remove it with xdev_squad_remove_run.`);
        }
        return run;
      }) : oldRuns(storage);
      const runs = [...new Set(wanted)];
      const unused = folders === false ? [] : storage.folders;
      const old = transcripts !== false && storage.transcripts.folders > 0;
      if (!runs.length && !unused.length && !old) {
        return { done: false, note: 'Nothing to clean up. Runs that are not merged or pushed are removed with xdev_squad_remove_run.' };
      }
      const lines = [
        ...runs.map(run => `Run worktrees: ${clip(run.title, 80)} · ${formatBytes(run.bytes)} · merged or pushed ${daysSince(run.settled)} days ago; the branches stay on the remote`),
        ...unused.map(folder => `Unused worktree folder: ${folder.name} · ${formatBytes(folder.bytes)} · uncommitted files in it are deleted, unmerged branches are kept`),
        ...(old ? [`Worker transcripts of removed runs: ${storage.transcripts.folders} folder${storage.transcripts.folders === 1 ? '' : 's'} · ${formatBytes(storage.transcripts.bytes)}`] : [])
      ];
      const pick = { runs: runs.map(run => run.id), folders: unused.map(folder => folder.name), transcripts: old };
      return afterYes('squad_clean_storage', pick, 'Clean up Squad storage?', lines.join('\n'), 'Delete', signal, async () => {
        const { freedBytes, runs: removedRuns, folders: removedFolders, transcriptFolders, keptBranches, skipped } = await needs(delivery().cleanStorage)(pick);
        // A run refused by now, such as one whose service nothing may stop, is skipped; the rest is cleaned.
        return { freedBytes, removedRuns, removedFolders, removedTranscriptFolders: transcriptFolders, keptBranches, ...(skipped?.length ? { skippedRuns: skipped } : {}) };
      }, squadStillRuns);
    }, []),
    squadRunTool('squad_health','Call the health address of each deployed repository of a run (xdevAi.squad.deployTargets) and record the HTTP status. A deploy whose watch in GitLab had stopped is followed again for 2 hours.', runArg, async ({ runId }) => {
      const results = await needs(delivery().health)(findRun(runId).id);
      return { health: results, run: runView(findRun(runId)) };
    }),
    squadRunTool('squad_assign_role', 'Give a Squad role its account: Lead, Implement, Review, or Tests, or all for every role. The account is an id from xdev_accounts_list (a terminal account or an API profile); an empty account takes it away from one role.', {
      role: { type: 'string', enum: [...roles, 'all'] },
      account: { type: 'string', maxLength: 200 }
    }, async ({ role, account }) => {
      if (role !== 'all' && !roles.includes(role as Role)) throw new Error('Unknown role.');
      await needs(delivery().assignRole)(role as Role | 'all', typeof account === 'string' ? account.trim() : '');
      return { roles: await squad.roster() };
    }),
    squadRunTool('memory_add', `Add a note to the shared Squad memory: a durable fact every worker should know, up to ${memoryTextLimit} characters.`, {
      text: { type: 'string', minLength: 1, maxLength: memoryTextLimit }
    }, async ({ text }) => {
      if (!await squad.memory.add([String(text)], 'MCP client')) throw new Error(`Enter a new memory note up to ${memoryTextLimit} characters.`);
      await squad.delivery?.refresh?.();
      return { notes: squad.memory.read().length };
    }),
    squadRunTool('memory_edit', 'Change the text of a memory note, or pin it so it always comes first.', {
      id: { type: 'string', maxLength: 64 }, text: { type: 'string', minLength: 1, maxLength: memoryTextLimit }, pinned: { type: 'boolean' }
    }, async ({ id, text, pinned }) => {
      await squad.memory.edit(id, { text, pinned });
      await squad.delivery?.refresh?.();
      return { done: true };
    }, ['id']),
    squadRunTool('memory_remove', 'Remove a note from the shared Squad memory.', { id: { type: 'string', maxLength: 64 } }, async ({ id }) => {
      if (!squad.memory.read().some(note => note.id === id)) throw new Error('Unknown memory note id. Call xdev_memory_list.');
      await squad.memory.remove(id);
      await squad.delivery?.refresh?.();
      return { done: true };
    }),
    squadRunTool('skill_save', 'Add a workspace skill, or change one when id is given: instructions that workers and stages receive while it is enabled.', {
      id: { type: 'string', maxLength: 64, description: 'A skill id from xdev_skills_list, to change that skill.' },
      name: { type: 'string', minLength: 1, maxLength: skillNameLimit },
      instructions: { type: 'string', minLength: 1, maxLength: skillInstructionsLimit },
      description: { type: 'string', maxLength: skillDescriptionLimit },
      enabled: { type: 'boolean', description: 'true when omitted.' }
    }, async ({ id, name, instructions, description, enabled }) => {
      await squad.customizations.saveSkill({ id: typeof id === 'string' && id ? id : undefined, name, instructions, description, enabled: enabled !== false });
      await squad.delivery?.skillsChanged?.();
      const saved = squad.customizations.read().skills.find(skill => skill.name.toLowerCase() === String(name).trim().toLowerCase());
      return { skill: saved && { id: saved.id, name: saved.name, enabled: saved.enabled } };
    }, ['name', 'instructions']),
    squadRunTool('skill_remove', 'Delete a workspace skill. Always asks the user first.', { id: { type: 'string', maxLength: 64 } }, async ({ id }, signal) => {
      const skill = squad.customizations.read().skills.find(candidate => candidate.id === id);
      if (!skill) throw new Error('Unknown skill id. Call xdev_skills_list.');
      return afterYes('skill_remove', { id }, `Delete the skill “${skill.name}”?`, 'Workers and stages no longer receive it.', 'Delete Skill', signal, async () => {
        await squad.customizations.removeSkill(id);
        await squad.delivery?.skillsChanged?.();
      }, squadStillRuns);
    }),
    squadRunTool('skills_add_defaults', 'Add the default skills this workspace is missing: the ways of writing tasks ("Tasks: Superpowers plan" for a change whose design is clear, "Tasks: Spec Kit" for work with a spec or user stories). A skill of the same name is left as it is, unless it still has an earlier default text, which is brought up to date. Returns the names that were added and updated.', {}, async () => {
      const before = new Map(squad.customizations.read().skills.map(skill => [skill.name, skill.instructions]));
      const { added, updated } = await squad.customizations.addDefaults(defaultSkills, true);
      if (added || updated) await squad.delivery?.skillsChanged?.();
      const skills = squad.customizations.read().skills;
      return {
        added: skills.filter(skill => !before.has(skill.name)).map(skill => skill.name),
        updated: skills.filter(skill => before.has(skill.name) && before.get(skill.name) !== skill.instructions).map(skill => skill.name)
      };
    }),
    squadRunTool('observe_push', 'Send this window’s picture to the operations web now instead of waiting for the next round, and sync the library when it is shared. Sends only what the user agreed to when connecting. Fails when the project is not connected.', {}, async () => {
      if (!squad.observe) throw new Error('The operations web is not available in this window.');
      return squad.observe.push();
    }),
    squadRunTool('observe_sync_library', 'Sync this project’s skills, Squad memory, and shared artifacts with the operations web now: sends what changed here and brings teammates’ changes to this machine. Needs xdevAi.observe.library, which the user turns on. Returns how many items were sent, received, and removed.', {}, async () => {
      if (!squad.observe) throw new Error('The operations web is not available in this window.');
      return squad.observe.syncLibrary();
    }),
    squadRunTool('skills_sync', 'Sync workspace skills now: with the sync folder (xdevAi.squad.syncFolder) when one is set, which pulls it, merges skills and Squad memory both ways, and commits locally, and then copies the enabled skills to every Claude Code account. Returns the summary of each. Nothing is pushed; the user pushes from VS Code.', {}, async () => {
      const { folder, accounts: count } = await needs(delivery().syncSkills)();
      return {
        folder: folder
          ? { path: folder.path, summary: folder.summary, ...(folder.committed ? { note: 'Committed locally in the sync folder and not pushed. The user pushes with Sync in the Squad view.' } : {}) }
          : { note: 'No sync folder is set, so no folder was synced. The user chooses one in VS Code, in the Squad view or in xdevAi.squad.syncFolder.' },
        accounts: {
          count,
          summary: count ? `Enabled skills are available to ${count} Claude Code account${count === 1 ? '' : 's'}.`
            : 'Turn on xdevAi.squad.syncSkillsToProfiles and add a Claude Code account to share skills with workers.'
        }
      };
    }),
    squadRunTool('project_apply_preset', 'Save the recommended project settings from xdev_project_preset to the workspace’s .vscode/settings.json. Always asks the user first, showing every change. Settings that name a program to run are left out and returned as leftOut. Use only when the user asks.', {}, async (_args, signal) => {
      const { intro, changes, leftOut } = await projectPreset();
      const apply = needs(delivery().applyProjectPreset);
      if (!changes.length) {
        return { done: false, note: leftOut.length ? 'Nothing a client may save differs from the recommended settings.' : 'This project already uses the recommended settings.', ...(leftOut.length ? { leftOut } : {}) };
      }
      const detail = `${intro}:\n\n`
        + changes.map(change => `${change.label}: ${showSetupValue(change.from)} → ${showSetupValue(change.to)}`).join('\n')
        + '\n\nSaved to .vscode/settings.json.'
        + (leftOut.length ? `\n\nNot changed: ${leftOut.map(item => item.label).join(', ')}. You set which program runs yourself, in the Project tab.` : '');
      return afterYes('project_apply_preset', { keys: changes.map(change => change.key) }, `Save ${changes.length} recommended setting${changes.length === 1 ? '' : 's'}?`, detail, 'Save settings', signal, async () => ({
        // Exactly the changes the user saw.
        saved: await apply(changes.map(({ key, to }) => ({ key, to }))),
        changes: changes.map(({ key, from, to }) => ({ key, from, to })),
        ...(leftOut.length ? { leftOut } : {})
      }), squadStillRuns);
    }),
    squadRunTool('squad_mcp_server_remove', 'Stop giving Squad workers an MCP server from xdev_squad_mcp_servers: its grant is removed from this project’s settings. The server stays in .mcp.json. Always asks the user first.', {
      name: { type: 'string', maxLength: 40, description: 'The server name from xdev_squad_mcp_servers.' }
    }, async ({ name }, signal) => {
      const server = needs(delivery().mcpServers)().servers.find(candidate => candidate.name === name);
      if (!server) throw new Error('Unknown server name. Call xdev_squad_mcp_servers.');
      if (!server.removable) throw new Error('This server is not set in the project settings. The user removes it where it is defined (user settings).');
      const remove = needs(delivery().removeMcpServer);
      return afterYes('squad_mcp_server_remove', { name }, `Stop giving Squad workers the MCP server “${server.name}”?`,
        'The server stays in .mcp.json; only the Squad grant is removed from this project\'s settings.', 'Remove', signal, () => remove(server.name), squadStillRuns);
    }),
    squadRunTool('artifact_remove', 'Remove a shared artifact for every account of this project. A page on claude.ai is not changed. Always asks the user first.', {
      name: { type: 'string', maxLength: artifactNameLimit, description: 'The artifact’s name or id.' }
    }, async ({ name }, signal) => {
      const artifact = await artifacts().read(name);
      return afterYes('artifact_remove', { name }, `Remove “${artifact.name}”?`, `Every account of this project loses it. Saved last by ${artifact.author}.`, 'Remove Artifact', signal, async () => {
        await artifacts().remove(artifact.id);
        await squad.delivery?.refresh?.();
      }, squadStillRuns);
    }),
    squadRunTool('notion_publish', 'Publish a document to the project’s Notion page: the SDLC report, one shared artifact (name), or a .md, .txt, or .json file of the workspace folder (name is its path). Publishing again under the same title replaces that page’s content. Always asks the user first.', {
      what: { type: 'string', enum: ['report', 'artifact', 'file'] },
      name: { type: 'string', maxLength: 500, description: 'The artifact’s name or id, or the file’s path in the workspace folder.' }
    }, async ({ what, name }, signal) => {
      if (!squad.notion) throw new Error('Notion is not available in this window.');
      if (what !== 'report' && what !== 'artifact' && what !== 'file') throw new Error('Publish report, artifact, or file.');
      if (what !== 'report' && (typeof name !== 'string' || !name.trim())) throw new Error('Give the name of the artifact or the path of the file.');
      const subject = what === 'report' ? 'the SDLC report' : `the ${what} “${clip(String(name), 200)}”`;
      return afterYes('notion_publish', { what, name }, `Publish ${subject} to Notion?`, 'Its content is sent to Notion and shown under the project’s documents page, to everyone who can open that page.', 'Publish', signal,
        async () => ({ page: await squad.notion!.publish(what, typeof name === 'string' ? name.trim() : undefined) }), squadStillRuns);
    }, ['what']),
    squadRunTool('knowledge_update', 'Update the team’s knowledge repository of this window as “xDev AI: Update Knowledge Repository” does: ask its remote, then fast-forward the clone to its remote branch. Refused, with the reason and nothing changed, when the clone has local changes or commits of its own: the user updates it by hand then. A clone that is up to date needs no update and nothing is asked. Otherwise always asks the user first. Returns the state after it: head, behind, ahead, localChanges, askedRemote (false when the remote could not be asked; the clone then moves only to what an earlier fetch brought), canUpdate, and the message the command shows. Refused, with nothing changed, when another repository was chosen while the question waited. xdev_knowledge_status asks the remote too and does not move the clone.', {}, async (_args, signal) => {
      const knowledge = squad.knowledge;
      if (!knowledge?.update) throw new Error('The knowledge repository is not available in this window.');
      // Asked first, with nothing changed: a refusal and a clone with nothing to take need no yes.
      const now = await knowledge.update(false);
      if (now.canUpdate !== true) return { done: false, ...now };
      const commits = `${String(now.behind)} commit${now.behind === 1 ? '' : 's'}`;
      return afterYes('knowledge_update', {}, 'Update the knowledge repository?',
        `${String(now.folder)} is ${commits} behind its remote${now.branch ? ` on ${String(now.branch)}` : ''}${now.askedRemote ? '' : ', as of an earlier fetch'}. It moves forward to the remote’s commit; nothing of yours there is changed. A step that runs, or waits in a terminal, meanwhile will say that the repository changed.`,
        // The yes is for the folder it names: another one chosen while the question waited is refused.
        'Update', signal, () => knowledge.update!(true, String(now.folder)), squadStillRuns);
    }, []),
    squadRunTool('squad_stop', 'Stop Squad work that is running now: the step of one run when runId is given, otherwise every step and request.', runArg, ({ runId }) => {
      squad.cancel(typeof runId === 'string' && runId ? findRun(runId).id : undefined);
      return activity();
    }, []),
    squadRunTool('artifact_save', 'Share a document with every account of this project: a design, a report, a spec. Saving under an existing name replaces that artifact. A page you published on claude.ai belongs to your account alone, so give its full content here and its address as link; other accounts then read the content with xdev_artifact_read.', {
      name: { type: 'string', maxLength: artifactNameLimit, description: 'A short title.' },
      content: { type: 'string', maxLength: artifactContentLimit, description: 'The full document.' },
      kind: { type: 'string', enum: [...artifactKinds], description: 'markdown when omitted.' },
      description: { type: 'string', maxLength: artifactDescriptionLimit, description: 'One line on what it is.' },
      link: { type: 'string', maxLength: 500, description: 'The https://claude.ai/… address of the published page, if any.' },
      by: { type: 'string', maxLength: 60, description: 'Your account name, shown as the author.' }
    }, async ({ name, content, kind, description, link, by }) => {
      const author = typeof by === 'string' && by.trim() ? `${by.trim()} (MCP)` : 'MCP client';
      return { saved: artifactView(await artifacts().save({ name, content, kind, description, link }, author)) };
    }, ['name', 'content'])
  ];
}
