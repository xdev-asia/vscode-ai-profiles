'use strict';
/**
 * The team library of each project: skills, Squad memory notes and shared documents. A machine sends what it
 * changed and takes what teammates changed, so every machine of a project ends up with the same library.
 * An item is kept as it was sent or not at all: a changed copy would look like a teammate's edit to the sender.
 */
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const limits = {
  skills: 40, skillName: 80, skillDescription: 200, skillInstructions: 8_000,
  notes: 200, noteText: 300, artifacts: 100, artifactName: 80, artifactDescription: 300, artifactContent: 200_000,
  knowledgeEntries: 2_000, knowledgeTitle: 200, knowledgePath: 300, knowledgeRecent: 200, knowledgeMachines: 200, knowledgeTotal: 1_000_000
};
const kinds = ['markdown', 'html', 'text', 'json'];
const notePattern = /^[A-Za-z0-9-]{1,64}$/;
const hashOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const single = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && value === value.trim() && !/[\r\n\u0000]/.test(value);
const items = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
const names = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.length <= 100).slice(0, 500) : [];
const commitPattern = /^[0-9a-f]{7,64}$/;
const datePattern = /^\d{4}-\d\d-\d\dT[\d:.+Z-]{5,30}$/;
/**
 * The moment a date of git names (`2026-12-09T09:00:00+07:00`), or undefined when it is not a date or lies more than
 * a day after `now`: a commit is not made in the future, and a clock may be off by hours, not by more.
 */
function timeOf(value, now) {
  const time = typeof value === 'string' && datePattern.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= now + 86_400_000 ? time : undefined;
}
/** A path inside a repository: forward slashes, no drive, no leading slash, no `..`. */
const insidePath = value => single(value, limits.knowledgePath) && !/^([A-Za-z]:|[\\/])/.test(value) && !value.split(/[\\/]/).includes('..');
/** An https address without sign-in data, or undefined. It is kept as a page of the git host: without the `.git` and the slashes a clone's address may end in. */
function webAddress(value) {
  if (!single(value, 300)) return undefined;
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? `https://${url.host}${path}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The list of documents of a workspace's knowledge repository, as a machine read it from its clone. It holds paths
 * and titles, never content. Returns undefined when the list is not usable.
 */
function readKnowledge(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.head !== 'string' || !commitPattern.test(input.head)) return undefined;
  const entries = [];
  const seen = new Set();
  for (const item of items(input.entries).slice(0, limits.knowledgeEntries)) {
    if (!insidePath(item.path)) continue;
    // One document, however the machine wrote its path.
    const path = item.path.replace(/\\/g, '/');
    if (seen.has(path)) continue;
    seen.add(path);
    const title = typeof item.title === 'string' ? item.title.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, limits.knowledgeTitle) : '';
    entries.push({
      path, title: title || path.split('/').at(-1),
      size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : 0,
      ...(typeof item.hash === 'string' && /^[0-9a-f]{7,64}$/.test(item.hash) ? { hash: item.hash } : {}),
      ...(typeof item.commit === 'string' && commitPattern.test(item.commit) ? { commit: item.commit } : {}),
      ...(timeOf(item.date, now) !== undefined ? { date: item.date } : {})
    });
  }
  const recent = Array.isArray(input.recent) ? input.recent.filter(item => typeof item === 'string' && commitPattern.test(item)).slice(0, limits.knowledgeRecent) : [];
  const remote = webAddress(input.remote);
  return {
    head: input.head, recent: recent.includes(input.head) ? recent : [input.head, ...recent].slice(0, limits.knowledgeRecent),
    ...(remote ? { remote } : {}), ...(single(input.branch, 200) ? { branch: input.branch } : {}),
    ...(timeOf(input.headDate, now) !== undefined ? { headDate: input.headDate } : {}),
    ...(insidePath(input.entry) ? { entry: input.entry.replace(/\\/g, '/') } : {}),
    total: Math.max(entries.length, Number.isSafeInteger(input.total) ? Math.min(input.total, limits.knowledgeTotal) : 0), entries
  };
}

class Library {
  constructor(dir, now = Date.now) {
    this.dir = join(dir, 'library');
    this.file = join(dir, 'library.json');
    this.now = now;
    this.projects = new Map();
    /** The knowledge repository of each workspace, by the id of the shelf the workspace shares. */
    this.knowledge = new Map();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) return;
    const data = JSON.parse(readFileSync(this.file, 'utf8'));
    for (const [id, saved] of data.knowledge ?? []) this.knowledge.set(id, saved);
    for (const [id, saved] of data.projects ?? []) {
      this.projects.set(id, {
        rev: saved.rev ?? 0, skills: new Map(saved.skills.map(item => [item.name.toLowerCase(), item])),
        memory: new Map(saved.memory.map(item => [item.id, item])), artifacts: new Map(saved.artifacts.map(item => [item.name.toLowerCase(), item]))
      });
    }
  }

  save() {
    const data = JSON.stringify({ v: 1, projects: [...this.projects].map(([id, shelf]) => [id, {
      rev: shelf.rev, skills: [...shelf.skills.values()], memory: [...shelf.memory.values()], artifacts: [...shelf.artifacts.values()]
    }]), knowledge: [...this.knowledge] });
    writeFileSync(`${this.file}.tmp`, data, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  shelf(project) {
    let shelf = this.projects.get(project);
    if (!shelf) this.projects.set(project, shelf = { rev: 0, skills: new Map(), memory: new Map(), artifacts: new Map() });
    return shelf;
  }

  artifactFile(project, name) {
    return join(this.dir, project, `${hashOf(name.toLowerCase())}.txt`);
  }

  /** Everything in a project's library; a document comes without its content, which is asked for by name. */
  index(project) {
    const shelf = this.projects.get(project);
    return {
      rev: shelf?.rev ?? 0, skills: [...(shelf?.skills.values() ?? [])], memory: [...(shelf?.memory.values() ?? [])],
      artifacts: [...(shelf?.artifacts.values() ?? [])]
    };
  }

  artifact(project, name) {
    const item = this.projects.get(project)?.artifacts.get(String(name).toLowerCase());
    const file = item && this.artifactFile(project, item.name);
    return file && existsSync(file) ? { ...item, content: readFileSync(file, 'utf8') } : undefined;
  }

  /** Applies one machine's changes. An item that does not fit is left out and named in `skipped`. */
  apply(project, by, changes) {
    const shelf = this.shelf(project), now = this.now(), skipped = [];
    let applied = 0;
    const stamp = { by, updated: now };

    for (const skill of items(changes?.skills?.upsert).slice(0, limits.skills)) {
      const description = skill.description ?? '';
      const fits = single(skill.name, limits.skillName) && typeof description === 'string' && description.length <= limits.skillDescription && !/[\r\n]/.test(description)
        && typeof skill.instructions === 'string' && skill.instructions.trim() && skill.instructions.length <= limits.skillInstructions;
      const key = fits ? skill.name.toLowerCase() : '';
      if (!fits || (!shelf.skills.has(key) && shelf.skills.size >= limits.skills)) {
        skipped.push(`skill ${String(skill.name).slice(0, 80)}`);
        continue;
      }
      shelf.skills.set(key, { name: skill.name, description, instructions: skill.instructions, ...stamp });
      applied++;
    }
    for (const name of names(changes?.skills?.remove)) applied += Number(shelf.skills.delete(name.toLowerCase()));

    for (const note of items(changes?.memory?.upsert).slice(0, limits.notes)) {
      const fits = typeof note.id === 'string' && notePattern.test(note.id) && single(note.text, limits.noteText);
      if (!fits || (!shelf.memory.has(note.id) && shelf.memory.size >= limits.notes)) {
        skipped.push(`note ${String(note.id).slice(0, 64)}`);
        continue;
      }
      shelf.memory.set(note.id, {
        id: note.id, text: note.text, source: typeof note.source === 'string' ? note.source.replace(/\s+/g, ' ').slice(0, 40) : '',
        pinned: note.pinned === true, time: typeof note.time === 'number' && Number.isFinite(note.time) && note.time > 0 ? note.time : now, ...stamp
      });
      applied++;
    }
    for (const id of names(changes?.memory?.remove)) applied += Number(shelf.memory.delete(id));

    for (const artifact of items(changes?.artifacts?.upsert).slice(0, limits.artifacts)) {
      const description = artifact.description ?? '';
      const fits = single(artifact.name, limits.artifactName) && kinds.includes(artifact.kind) && typeof description === 'string' && description.length <= limits.artifactDescription
        && typeof artifact.content === 'string' && artifact.content.trim() && artifact.content.length <= limits.artifactContent;
      const key = fits ? artifact.name.toLowerCase() : '', old = shelf.artifacts.get(key);
      if (!fits || (!old && shelf.artifacts.size >= limits.artifacts)) {
        skipped.push(`document ${String(artifact.name).slice(0, 80)}`);
        continue;
      }
      const file = this.artifactFile(project, artifact.name);
      mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(file, artifact.content, { mode: 0o600 });
      shelf.artifacts.set(key, {
        name: artifact.name, kind: artifact.kind, description, size: artifact.content.length, version: (old?.version ?? 0) + 1,
        hash: hashOf(artifact.kind, description, artifact.content), ...stamp
      });
      applied++;
    }
    for (const name of names(changes?.artifacts?.remove)) {
      const key = name.toLowerCase(), old = shelf.artifacts.get(key);
      if (!old) continue;
      rmSync(this.artifactFile(project, old.name), { force: true });
      shelf.artifacts.delete(key);
      applied++;
    }

    if (applied) {
      shelf.rev++;
      this.save();
    }
    return { applied, skipped, ...this.index(project) };
  }

  /**
   * Takes the list of documents a machine read from its clone of the workspace's knowledge repository. The list of
   * the newest commit is kept: a clone that is behind does not turn the list back, and is shown as behind.
   * Returns whether this list is the one kept now, or undefined when it is not usable.
   */
  setKnowledge(shelf, machine, by, input) {
    const now = this.now(), next = readKnowledge(input, now);
    if (!next) return undefined;
    const kept = this.knowledge.get(shelf);
    // Of two lines of commits the later head wins, by its moment: the dates carry time zones, so their text does not sort by time.
    const when = list => timeOf(list.headDate, now) ?? -Infinity;
    const newer = !kept || kept.head === next.head || next.recent.includes(kept.head)
      || (!kept.recent.includes(next.head) && when(next) > when(kept));
    const machines = { ...(kept?.machines ?? {}) };
    machines[machine.id] = { label: machine.label, head: next.head, at: now };
    const newest = Object.entries(machines).sort((a, b) => b[1].at - a[1].at).slice(0, limits.knowledgeMachines);
    const changed = newer && (!kept || kept.head !== next.head || JSON.stringify(kept.entries) !== JSON.stringify(next.entries) || kept.entry !== next.entry || kept.remote !== next.remote);
    this.knowledge.set(shelf, { ...(newer ? { ...next, by, updated: changed ? now : kept.updated } : kept), machines: Object.fromEntries(newest) });
    this.save();
    return { kept: newer, changed, head: this.knowledge.get(shelf).head };
  }

  /** The knowledge of a workspace with the commit each machine's clone is at, or undefined when no machine sent one. */
  knowledgeOf(shelf) {
    const kept = this.knowledge.get(shelf);
    if (!kept) return undefined;
    const { machines, recent, ...index } = kept;
    return {
      ...index,
      machines: Object.values(machines).sort((a, b) => b.at - a.at).map(machine => ({
        ...machine, state: machine.head === kept.head ? 'current' : recent.includes(machine.head) ? 'behind' : 'other'
      }))
    };
  }

  forgetKnowledge(shelf) {
    if (this.knowledge.delete(shelf)) this.save();
  }

  /** Takes a machine that was removed out of every knowledge list. The lists stay. Returns whether a list named it. */
  forgetMachine(id) {
    let named = false;
    for (const kept of this.knowledge.values()) {
      if (!kept.machines || !Object.hasOwn(kept.machines, id)) continue;
      delete kept.machines[id];
      named = true;
    }
    if (named) this.save();
    return named;
  }

  /** Removes everything a project's library holds. */
  forget(project) {
    this.forgetKnowledge(project);
    if (!this.projects.delete(project)) return;
    rmSync(join(this.dir, project), { recursive: true, force: true });
    this.save();
  }

  /** How much the library holds, for the storage figures; with `wanted`, only the shelves it accepts. */
  totals(wanted = () => true) {
    let skills = 0, notes = 0, artifacts = 0, bytes = 0;
    for (const [id, shelf] of this.projects) {
      if (!wanted(id)) continue;
      skills += shelf.skills.size;
      notes += shelf.memory.size;
      artifacts += shelf.artifacts.size;
      for (const item of shelf.artifacts.values()) bytes += item.size;
      for (const item of shelf.skills.values()) bytes += item.instructions.length;
    }
    return { skills, notes, artifacts, bytes };
  }
}

module.exports = { Library, libraryLimits: limits, artifactHash: (kind, description, content) => hashOf(kind, description, content) };
