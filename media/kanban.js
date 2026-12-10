// The Squad board webview: renders the board the extension sends, and asks it to move a card when the card is
// dropped on a column or a move button is pressed. The extension checks every move against its own state.
(() => {
  const vscode = acquireVsCodeApi();
  const titles = { backlog: 'Backlog', running: 'Running', blocked: 'Blocked', review: 'Review', done: 'Done' };
  const checkText = { unchecked: 'not checked', passed: 'checked', failed: 'checks failed', overridden: 'merged unchecked' };
  // An overridden run says what the person went ahead with: a merge, a push, or both.
  const overriddenText = actions => (pushed => pushed && (actions ?? []).includes('merge') ? 'merged and pushed unchecked' : pushed ? 'pushed unchecked' : checkText.overridden)((actions ?? []).includes('push'));
  const statusText = { planned: 'planned', pending: 'to do', running: 'working', terminal: 'in a terminal', done: 'done', blocked: 'needs an answer', failed: 'failed', skipped: 'skipped' };
  const $ = selector => document.querySelector(selector);
  let cards = new Map();
  let teamCards = new Map();
  let dragged;

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const say = (text, error) => {
    const status = $('#status');
    status.textContent = text || '';
    status.classList.toggle('error', Boolean(error));
  };

  const move = (id, to) => {
    const card = cards.get(id);
    if (!card || card.column === to) return;
    if (!card.moves.includes(to)) {
      say(`${card.role} cannot move to ${titles[to]}.`, true);
      return;
    }
    say(`Moving ${card.role} to ${titles[to]}…`);
    document.body.classList.add('pending');
    vscode.postMessage({ type: 'move', id, to });
  };

  const renderCard = card => {
    const item = element('li', `card status-${card.status}${card.busy ? ' busy' : ''}`);
    item.dataset.id = card.id;
    item.tabIndex = 0;
    item.draggable = card.moves.length > 0;
    item.setAttribute('aria-label', `${card.role}: ${card.brief}`);
    const head = element('div', 'card-head');
    const badges = element('span', 'badges');
    badges.append(element('span', 'badge', statusText[card.status] || card.status));
    if (card.check) {
      const words = card.check.state === 'overridden' ? overriddenText(card.check.actions) : checkText[card.check.state] || card.check.state;
      const check = element('span', 'badge check', words);
      check.title = card.check.reasons.join('\n');
      badges.append(check);
    }
    head.append(element('strong', 'role', card.role), badges);
    item.append(head, element('p', 'brief', card.brief));
    const meta = element('p', 'meta subtle', [card.title, card.profile, card.branch].filter(Boolean).join(' · '));
    item.append(meta);
    if (card.question) item.append(element('p', 'question', `Asks: ${card.question}`));
    else if (card.summary) item.append(element('p', 'summary subtle', card.summary));
    if (card.moves.length) {
      const actions = element('div', 'moves');
      for (const to of card.moves) {
        const button = element('button', 'link', `→ ${titles[to]}`);
        button.type = 'button';
        button.dataset.move = to;
        button.title = `Move to ${titles[to]}`;
        actions.append(button);
      }
      item.append(actions);
    }
    if (card.runId) {
      const open = element('button', 'link open', 'Open in Squad');
      open.type = 'button';
      open.dataset.open = card.runId;
      item.append(open);
    }
    return item;
  };

  const render = board => {
    cards = new Map(board.columns.flatMap(column => column.cards).map(card => [card.id, card]));
    for (const column of board.columns) {
      const list = document.querySelector(`[data-cards="${column.id}"]`);
      list.replaceChildren(...column.cards.map(renderCard));
      if (!column.cards.length) list.append(element('li', 'empty subtle', column.id === 'backlog' ? 'Ask Lead for a plan in Squad chat.' : 'No tasks'));
      document.querySelector(`[data-count="${column.id}"]`).textContent = String(column.cards.length);
    }
    const workflow = $('#workflow');
    workflow.hidden = !board.workflow;
    if (board.workflow) {
      workflow.textContent = `SDLC: ${board.workflow.stage ?? 'complete'}${board.workflow.issue ? ` · ${board.workflow.issue}` : ''}`;
    }
  };


  const ago = time => {
    const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
    return seconds < 60 ? 'just now' : seconds < 3600 ? `${Math.round(seconds / 60)} min ago` : `${Math.round(seconds / 3600)} h ago`;
  };

  const requestLabel = { approvePlan: 'Approve plan', answer: 'Answer…' };

  const renderTeamCard = card => {
    const item = element('li', `card team-card status-${card.status}`);
    item.dataset.team = card.id;
    item.tabIndex = 0;
    item.draggable = Boolean(card.request);
    item.setAttribute('aria-label', `${card.owner}, ${card.role}: ${card.brief}`);
    const head = element('div', 'card-head');
    head.append(element('strong', 'role', card.role), element('span', 'badge', statusText[card.status] || card.status));
    item.append(head, element('p', 'brief', card.brief), element('p', 'meta subtle', `${card.owner} · ${card.title}`));
    if (card.question) item.append(element('p', 'question', `Asks: ${card.question}`));
    if (card.request) {
      const button = element('button', 'link', requestLabel[card.request]);
      button.type = 'button';
      button.dataset.request = card.id;
      item.append(button);
    }
    return item;
  };

  const renderTeam = team => {
    $('#team-off').hidden = Boolean(team);
    $('#team-sync').hidden = !team;
    $('#team-board').hidden = !team;
    const members = $('#team-members');
    members.replaceChildren();
    teamCards = new Map();
    if (!team) {
      $('#team-status').textContent = '';
      return;
    }
    const status = $('#team-status');
    status.textContent = team.error ? `Sync failed: ${team.error}` : team.synced ? `You are ${team.me ?? 'signed in'} · synced ${ago(team.synced)}` : 'Syncing…';
    status.classList.toggle('error', Boolean(team.error));
    if (!team.members.length) members.append(element('li', 'subtle', 'No teammate has shared a board on this branch yet.'));
    for (const member of team.members) {
      const item = element('li', 'member');
      item.append(element('strong', '', member.name), element('span', 'subtle', ` · updated ${ago(member.updated)}`));
      const workflow = member.workflow;
      if (workflow) item.append(element('span', '', ` · SDLC: ${workflow.stage ?? 'complete'}${workflow.issue ? ` · ${workflow.issue}` : ''}`));
      if (member.requested) item.append(element('span', 'subtle', ` · ${member.requested} request${member.requested > 1 ? 's' : ''} waiting`));
      if (workflow?.stage && workflow.draftHash) {
        const button = element('button', 'link', `Review and approve ${workflow.stage}…`);
        button.type = 'button';
        button.dataset.stage = member.id;
        item.append(' ', button);
      }
      members.append(item);
    }
    for (const column of team.columns) {
      for (const card of column.cards) teamCards.set(card.id, card);
      const list = document.querySelector(`[data-team-cards="${column.id}"]`);
      list.replaceChildren(...column.cards.map(renderTeamCard));
      if (!column.cards.length) list.append(element('li', 'empty subtle', 'No tasks'));
      document.querySelector(`[data-team-count="${column.id}"]`).textContent = String(column.cards.length);
    }
  };

  const request = id => {
    const card = teamCards.get(id);
    if (!card?.request) {
      say(card ? `Only ${card.owner} can move this task.` : 'This task has changed.', true);
      return;
    }
    say(`Asking ${card.owner}…`);
    vscode.postMessage({ type: 'teamRequest', id });
  };

  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.id === 'team-sync') vscode.postMessage({ type: 'teamSync' });
    else if (button.id === 'team-settings') vscode.postMessage({ type: 'teamSettings' });
    else if (button.dataset.request) request(button.dataset.request);
    else if (button.dataset.stage) vscode.postMessage({ type: 'teamStage', member: button.dataset.stage });
  });

  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    const card = button?.closest('.card');
    if (!button || !card) return;
    if (button.dataset.move) move(card.dataset.id, button.dataset.move);
    else if (button.dataset.open) vscode.postMessage({ type: 'open', runId: button.dataset.open });
  });

  // The live view: clicking a task (not one of its buttons) shows what its worker does, as it happens.
  const kindText = { read: 'read', search: 'search', edit: 'edit', run: 'run', tool: 'tool', denied: 'denied', failed: 'failed', prompt: 'asked', text: 'says', result: 'result', error: 'error' };
  let watched;
  let lastSeen = 0;

  const clock = time => time ? new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';

  const watch = id => {
    if (watched === id) return;
    watched = id;
    lastSeen = 0;
    for (const card of document.querySelectorAll('.card.watched')) card.classList.remove('watched');
    $('#watch').hidden = !id;
    document.body.classList.toggle('watching', Boolean(id));
    if (!id) {
      vscode.postMessage({ type: 'unwatch' });
      return;
    }
    $('#watch-title').textContent = cards.get(id)?.role ?? 'Task';
    $('#watch-meta').textContent = '';
    $('#watch-state').textContent = 'Loading…';
    $('#watch-brief').textContent = cards.get(id)?.brief ?? '';
    $('#watch-log').replaceChildren();
    $('#watch-note').textContent = '';
    vscode.postMessage({ type: 'watch', id });
    $('#watch-close').focus();
  };

  const renderWatch = ({ id, activity, error }) => {
    if (id !== watched) return;
    for (const card of document.querySelectorAll('.card[data-id]')) card.classList.toggle('watched', card.dataset.id === id);
    if (error || !activity) {
      $('#watch-state').textContent = error || 'This task is no longer on the board.';
      return;
    }
    $('#watch-title').textContent = `${activity.role} · ${statusText[activity.status] || activity.status}`;
    $('#watch-meta').textContent = [activity.title, activity.account].filter(Boolean).join(' · ');
    $('#watch-brief').textContent = activity.brief;
    const counts = activity.counts;
    $('#watch-state').textContent = activity.source === 'live'
      ? `Working for ${Math.max(0, Math.round((Date.now() - activity.since) / 1000))} s · ${counts.reads} reads · ${counts.edits} edits · ${counts.commands} commands${counts.problems ? ` · ${counts.problems} problems` : ''}`
      : activity.source === 'session' ? `What the worker did in its last session (${activity.total} entries).`
        : activity.working ? 'Working in another window: its activity shows there.' : 'Nothing recorded for this task yet.';
    $('#watch').classList.toggle('live', activity.source === 'live');
    const log = $('#watch-log');
    // Follow the newest line unless the reader scrolled up to read.
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.replaceChildren(...activity.items.map(item => {
      const line = element('li', `line kind-${item.kind}`);
      line.append(element('span', 'line-time', clock(item.time)), element('span', 'line-kind', kindText[item.kind] || item.kind), element('span', 'line-text', item.text));
      return line;
    }));
    if (follow || activity.total !== lastSeen && lastSeen === 0) log.scrollTop = log.scrollHeight;
    lastSeen = activity.total;
    $('#watch-note').textContent = activity.question ? `Asks: ${activity.question}` : activity.summary ? `Result: ${activity.summary}` : activity.note ?? '';
  };

  document.addEventListener('click', event => {
    if (event.target.closest('#watch-close')) {
      watch(undefined);
      return;
    }
    const card = event.target.closest('.card[data-id]');
    if (card && !event.target.closest('button')) watch(card.dataset.id);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && watched) watch(undefined);
    else if (event.key === 'Enter' && event.target.matches?.('.card[data-id]')) watch(event.target.dataset.id);
  });

  document.addEventListener('dragstart', event => {
    const card = event.target.closest?.('.card');
    if (!card) return;
    if (card.dataset.team) {
      dragged = `team:${card.dataset.team}`;
      event.dataTransfer?.setData('text/plain', dragged);
      document.querySelector('[data-team-column="running"]')?.classList.add('can-drop');
      return;
    }
    dragged = card.dataset.id;
    event.dataTransfer?.setData('text/plain', dragged);
    const allowed = cards.get(dragged)?.moves ?? [];
    for (const column of document.querySelectorAll('.column')) column.classList.toggle('can-drop', allowed.includes(column.dataset.column));
  });
  document.addEventListener('dragend', () => {
    dragged = undefined;
    for (const column of document.querySelectorAll('.column')) column.classList.remove('can-drop', 'over');
  });
  document.addEventListener('dragover', event => {
    const column = event.target.closest?.('.column');
    if (column?.dataset.teamColumn === 'running' && dragged?.startsWith('team:')) {
      event.preventDefault();
      column.classList.add('over');
      return;
    }
    if (!column || !dragged || !cards.get(dragged)?.moves.includes(column.dataset.column)) return;
    event.preventDefault();
    for (const other of document.querySelectorAll('.column.over')) if (other !== column) other.classList.remove('over');
    column.classList.add('over');
  });
  document.addEventListener('drop', event => {
    const column = event.target.closest?.('.column');
    const id = event.dataTransfer?.getData('text/plain') || dragged;
    if (!column || !id) return;
    event.preventDefault();
    if (id.startsWith('team:')) {
      if (column.dataset.teamColumn === 'running') request(id.slice(5));
      return;
    }
    if (!column.dataset.column) return;
    move(id, column.dataset.column);
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'board') {
      document.body.classList.remove('pending');
      render(data.board);
      renderTeam(data.team);
    } else if (data?.type === 'watch') {
      renderWatch(data);
    } else if (data?.type === 'moved') {
      document.body.classList.remove('pending');
      say(data.error || data.text || '', Boolean(data.error));
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
