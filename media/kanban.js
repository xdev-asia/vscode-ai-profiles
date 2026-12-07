// The Squad board webview: renders the board the extension sends, and asks it to move a card when the card is
// dropped on a column or a move button is pressed. The extension checks every move against its own state.
(() => {
  const vscode = acquireVsCodeApi();
  const titles = { backlog: 'Backlog', running: 'Running', blocked: 'Blocked', review: 'Review', done: 'Done' };
  const statusText = { planned: 'planned', pending: 'to do', running: 'working', terminal: 'in a terminal', done: 'done', blocked: 'needs an answer', failed: 'failed', skipped: 'skipped' };
  const $ = selector => document.querySelector(selector);
  let cards = new Map();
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
    head.append(element('strong', 'role', card.role), element('span', 'badge', statusText[card.status] || card.status));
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

  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    const card = button?.closest('.card');
    if (!button || !card) return;
    if (button.dataset.move) move(card.dataset.id, button.dataset.move);
    else if (button.dataset.open) vscode.postMessage({ type: 'open', runId: button.dataset.open });
  });

  document.addEventListener('dragstart', event => {
    const card = event.target.closest?.('.card');
    if (!card) return;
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
    move(id, column.dataset.column);
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'board') {
      document.body.classList.remove('pending');
      render(data.board);
    } else if (data?.type === 'moved') {
      document.body.classList.remove('pending');
      say(data.error || data.text || '', Boolean(data.error));
    }
  });
  vscode.postMessage({ type: 'ready' });
})();
