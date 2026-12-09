/**
 * The team library on the operations web: skills, Squad memory and shared artifacts of a project, kept on the
 * server and brought to every machine that works on the project. This decides what one sync sends, takes and
 * removes. Kept free of the VS Code API so tests can run it.
 */
import { createHash } from 'node:crypto';
import { mergeSkills, skillHash } from './skill-sync';
import type { ArtifactKind } from './squad-artifacts';
import type { Skill } from './squad-customizations';
import type { MemoryNote } from './squad-memory';

export type LibrarySkill = Pick<Skill, 'name' | 'description' | 'instructions'>;
export interface LibraryArtifact {
  name: string;
  kind: ArtifactKind;
  description: string;
  hash: string;
  by?: string;
}

/** What the server holds for a project. A document comes without its content. */
export interface LibraryIndex {
  rev: number;
  skills: LibrarySkill[];
  memory: MemoryNote[];
  artifacts: LibraryArtifact[];
}

/** The hash of each item when this machine and the server last agreed on it. */
export interface LibraryBase {
  skills: Record<string, string>;
  memory: Record<string, string>;
  artifacts: Record<string, string>;
}

export const emptyLibraryBase = (): LibraryBase => ({ skills: {}, memory: {}, artifacts: {} });

const hashOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
/** The same hash the server gives a document, so both sides can tell whether theirs differ. */
export const artifactHash = (kind: string, description: string, content: string) => hashOf(kind, description, content);
export const noteHash = (note: Pick<MemoryNote, 'text' | 'pinned'>) => hashOf(note.text, note.pinned === true);
const noteText = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

export type SyncAction = 'same' | 'push' | 'pull' | 'removeLocal' | 'removeRemote';

/**
 * What to do with one item, from its hash here, on the server, and when both last agreed. A side that still
 * matches the base takes the other side's change, and a side where the item is gone while the other did not
 * change it since means it was deleted there. When both changed, this machine's copy wins.
 */
export function syncAction(local: string | undefined, remote: string | undefined, base: string | undefined): SyncAction {
  if (local === remote) return 'same';
  if (local === undefined) return base !== undefined && base === remote ? 'removeRemote' : 'pull';
  if (remote === undefined) return base !== undefined && base === local ? 'removeLocal' : 'push';
  return local === base ? 'pull' : 'push';
}

export interface LibraryLocal {
  skills: readonly Skill[];
  memory: readonly MemoryNote[];
  /** Each artifact by name with the hash of its kind, description and content. */
  artifacts: readonly { name: string; hash: string }[];
}

export interface LibraryPlan {
  skills: {
    /** The skill list of this machine after the sync, with a teammate's conflicting copy kept as a disabled "(sync copy)". */
    merged: Skill[];
    changed: boolean;
    upsert: LibrarySkill[];
    remove: string[];
    pulled: number;
    conflicts: number;
    /** Skills a teammate deleted, which leave this machine too. */
    removedLocal: number;
  };
  memory: { upsert: MemoryNote[]; remove: string[]; pull: MemoryNote[]; removeLocal: string[] };
  /** Names of artifacts to send, to ask the server to remove, to fetch, and to remove here. */
  artifacts: { upsert: string[]; remove: string[]; pull: LibraryArtifact[]; removeLocal: string[] };
}

const syncCopy = (name: string) => name.endsWith('(sync copy)');

export function planLibrarySync(local: LibraryLocal, remote: LibraryIndex, base: LibraryBase): LibraryPlan {
  const merge = mergeSkills(local.skills, remote.skills, base.skills);
  const wanted = merge.skills.filter(skill => !syncCopy(skill.name));
  const remoteSkills = new Map(remote.skills.map(skill => [skill.name.toLowerCase(), skill]));
  const wantedNames = new Set(wanted.map(skill => skill.name.toLowerCase()));
  const skills: LibraryPlan['skills'] = {
    merged: merge.skills, pulled: merge.pulled, conflicts: merge.conflicts,
    changed: JSON.stringify(merge.skills) !== JSON.stringify(local.skills),
    removedLocal: local.skills.filter(skill => !merge.skills.some(kept => kept.id === skill.id)).length,
    upsert: wanted.filter(skill => {
      const theirs = remoteSkills.get(skill.name.toLowerCase());
      return !theirs || skillHash(theirs) !== skillHash(skill);
    }).map(({ name, description, instructions }) => ({ name, description: description ?? '', instructions })),
    remove: remote.skills.filter(skill => !wantedNames.has(skill.name.toLowerCase())).map(skill => skill.name)
  };

  const memory: LibraryPlan['memory'] = { upsert: [], remove: [], pull: [], removeLocal: [] };
  const localNotes = new Map(local.memory.map(note => [note.id, note]));
  const remoteNotes = new Map(remote.memory.map(note => [note.id, note]));
  // Two machines that noted the same thing by themselves hold it under two ids: neither copy travels.
  const sameText = (notes: readonly MemoryNote[], note: MemoryNote) => notes.some(other => other.id !== note.id && noteText(other.text) === noteText(note.text));
  for (const id of new Set([...localNotes.keys(), ...remoteNotes.keys()])) {
    const mine = localNotes.get(id), theirs = remoteNotes.get(id);
    const action = syncAction(mine && noteHash(mine), theirs && noteHash(theirs), base.memory[id]);
    if (action === 'push') {
      if (theirs || !sameText(remote.memory, mine!)) memory.upsert.push(mine!);
    } else if (action === 'pull') {
      if (mine || !sameText(local.memory, theirs!)) memory.pull.push(theirs!);
    }
    else if (action === 'removeLocal') memory.removeLocal.push(id);
    else if (action === 'removeRemote') memory.remove.push(id);
  }

  const artifacts: LibraryPlan['artifacts'] = { upsert: [], remove: [], pull: [], removeLocal: [] };
  const localArtifacts = new Map(local.artifacts.map(item => [item.name.toLowerCase(), item]));
  const remoteArtifacts = new Map(remote.artifacts.map(item => [item.name.toLowerCase(), item]));
  for (const key of new Set([...localArtifacts.keys(), ...remoteArtifacts.keys()])) {
    const mine = localArtifacts.get(key), theirs = remoteArtifacts.get(key);
    const action = syncAction(mine?.hash, theirs?.hash, base.artifacts[key]);
    if (action === 'push') artifacts.upsert.push(mine!.name);
    else if (action === 'pull') artifacts.pull.push(theirs!);
    else if (action === 'removeLocal') artifacts.removeLocal.push(mine!.name);
    else if (action === 'removeRemote') artifacts.remove.push(theirs!.name);
  }
  return { skills, memory, artifacts };
}

/**
 * The base after a sync: every item that is the same here and on the server. An item the server did not take,
 * or one this machine could not save, is left out, so the next sync tries it again instead of reading it as deleted.
 */
export function libraryBase(local: LibraryLocal, remote: LibraryIndex): LibraryBase {
  const base = emptyLibraryBase();
  const remoteSkills = new Map(remote.skills.map(skill => [skill.name.toLowerCase(), skillHash(skill)]));
  for (const skill of local.skills) if (!syncCopy(skill.name) && remoteSkills.get(skill.name.toLowerCase()) === skillHash(skill)) base.skills[skill.name] = skillHash(skill);
  const remoteNotes = new Map(remote.memory.map(note => [note.id, noteHash(note)]));
  for (const note of local.memory) if (remoteNotes.get(note.id) === noteHash(note)) base.memory[note.id] = noteHash(note);
  const remoteArtifacts = new Map(remote.artifacts.map(item => [item.name.toLowerCase(), item.hash]));
  for (const item of local.artifacts) if (remoteArtifacts.get(item.name.toLowerCase()) === item.hash) base.artifacts[item.name.toLowerCase()] = item.hash;
  return base;
}

/** How many items a plan moves, for the summary and to tell whether anything happened. */
export function planCounts(plan: LibraryPlan): { sent: number; received: number; removed: number } {
  return {
    sent: plan.skills.upsert.length + plan.memory.upsert.length + plan.artifacts.upsert.length,
    received: plan.skills.pulled + plan.skills.conflicts + plan.memory.pull.length + plan.artifacts.pull.length,
    removed: plan.skills.remove.length + plan.skills.removedLocal + plan.memory.remove.length + plan.memory.removeLocal.length + plan.artifacts.remove.length + plan.artifacts.removeLocal.length
  };
}
