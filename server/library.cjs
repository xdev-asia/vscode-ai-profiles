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
  notes: 200, noteText: 300, artifacts: 100, artifactName: 80, artifactDescription: 300, artifactContent: 200_000
};
const kinds = ['markdown', 'html', 'text', 'json'];
const notePattern = /^[A-Za-z0-9-]{1,64}$/;
const hashOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const single = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && value === value.trim() && !/[\r\n\u0000]/.test(value);
const items = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
const names = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.length <= 100).slice(0, 500) : [];

class Library {
  constructor(dir, now = Date.now) {
    this.dir = join(dir, 'library');
    this.file = join(dir, 'library.json');
    this.now = now;
    this.projects = new Map();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) return;
    for (const [id, saved] of JSON.parse(readFileSync(this.file, 'utf8')).projects ?? []) {
      this.projects.set(id, {
        rev: saved.rev ?? 0, skills: new Map(saved.skills.map(item => [item.name.toLowerCase(), item])),
        memory: new Map(saved.memory.map(item => [item.id, item])), artifacts: new Map(saved.artifacts.map(item => [item.name.toLowerCase(), item]))
      });
    }
  }

  save() {
    const data = JSON.stringify({ v: 1, projects: [...this.projects].map(([id, shelf]) => [id, {
      rev: shelf.rev, skills: [...shelf.skills.values()], memory: [...shelf.memory.values()], artifacts: [...shelf.artifacts.values()]
    }]) });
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

  /** Removes everything a project's library holds. */
  forget(project) {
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
