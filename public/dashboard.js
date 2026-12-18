// The Dashboard's Endpoints card and the header's spending total. Start asks first; Pause does not.
// Uses LabConsole from app.js and LabDash from dash.cjs.
(() => {
  const { el, toast } = LabConsole;
  const { endpointView, spending, startQuestion } = LabDash;
  const list = document.getElementById('endpoints-list');
  const total = document.getElementById('endpoints-total');
  const note = document.getElementById('endpoints-note');
  const reload = document.getElementById('endpoints-reload');
  const spend = document.getElementById('spend');
  const askDialog = document.getElementById('ask-dialog');

  const SLOW = 15000;
  const FAST = 5000; // while an endpoint is initializing
  let rows = [];
  const busy = new Set(); // names with a pause or resume on its way
  let timer = null;
  let asking = 0; // counts requests, so an older answer never overwrites a newer one

  /** Asks a yes/no question in a dialog built like the paste dialog. Resolves true to go ahead. */
  function ask(title, text, confirmLabel) {
    return new Promise((resolve) => {
      document.getElementById('ask-title').textContent = title;
      document.getElementById('ask-text').textContent = text;
      const confirm = document.getElementById('ask-confirm');
      const cancel = document.getElementById('ask-cancel');
      confirm.textContent = confirmLabel;
      const finish = (ok) => {
        confirm.onclick = cancel.onclick = askDialog.onclose = null;
        if (askDialog.open) askDialog.close();
        resolve(ok);
      };
      confirm.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      askDialog.onclose = () => finish(false);
      askDialog.showModal();
      cancel.focus(); // Enter cancels: starting takes a deliberate click or Tab.
    });
  }

  function showNote(text) {
    note.textContent = text;
    note.hidden = !text;
  }

  function renderRow(row, now) {
    const view = endpointView(row, now);
    const name = el('span', { className: 'ep-label', textContent: row.label || row.name, title: `${row.namespace}/${row.name}` });
    const marks = [];
    if (row.discovered) marks.push(el('span', { className: 'mark', textContent: 'new', title: 'Found in the account, not in config.json' }));
    if (row.stale) marks.push(el('span', { className: 'mark', textContent: 'stale', title: 'Hugging Face did not answer the last list call: this is the last known state' }));
    const badge = el('span', { className: `badge ${view.tone}`, textContent: view.badge });
    const detail = el('span', { className: 'ep-detail', textContent: view.detail, title: view.detail });
    const price = el('span', { className: 'ep-price', textContent: view.price });
    const cells = [el('span', { className: 'ep-name' }, name, ...marks), badge, detail, price];
    if (view.action) {
      const button = el('button', { type: 'button', className: 'ep-action', textContent: view.button, disabled: busy.has(row.name) });
      button.addEventListener('click', () => act(row, view.action));
      cells.push(button);
    } else {
      cells.push(el('span', { className: 'ep-action' }));
    }
    const item = el('li', { className: 'ep-row' }, ...cells);
    if (row.discovered && row.pricePerHour === null) {
      item.append(el('span', { className: 'ep-hint', textContent: 'add it to config.json to set its price' }));
    }
    return item;
  }

  function render() {
    const now = Date.now();
    if (rows.length) list.replaceChildren(...rows.map((row) => renderRow(row, now)));
    else list.replaceChildren(el('li', { className: 'ep-empty', textContent: 'No endpoints are configured in config.json.' }));
    const spent = spending(rows);
    total.textContent = `spending now: ${spent.text}`;
    total.className = spent.tone;
    spend.hidden = rows.length === 0;
    document.getElementById('spend-dot').className = `dot ${spent.tone}`;
    document.getElementById('spend-text').textContent = spent.text;
  }

  const moving = () => rows.some((row) => endpointView(row, 0).badge === 'initializing');

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(load, moving() ? FAST : SLOW);
  }

  async function load(fresh = false) {
    const mine = ++asking;
    try {
      const res = await fetch(fresh ? '/api/state?fresh=1' : '/api/state');
      if (!res.ok) throw new Error();
      const state = await res.json();
      if (mine !== asking) return;
      rows = state.endpoints;
      showNote('');
      render();
    } catch {
      if (mine === asking) showNote('The console is not answering. The states shown may be old.');
    } finally {
      if (mine === asking) schedule();
    }
  }

  async function act(row, action) {
    const label = row.label || row.name;
    if (action === 'resume' && !(await ask('Start an endpoint', startQuestion(row), 'Start'))) return;
    if (busy.has(row.name)) return;
    busy.add(row.name);
    render(); // the list may have been redrawn while the question was open: disable the button shown now
    try {
      const res = await fetch(`/api/endpoint/${encodeURIComponent(row.name)}/${action}`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `The console answered ${res.status}.`);
      asking++; // an answer already on its way predates this change
      rows = rows.map((r) => (r.name === body.name && r.namespace === body.namespace ? body : r));
      showNote('');
      toast(`${action === 'resume' ? 'Starting' : 'Pausing'} ${label}`);
    } catch (e) {
      const why = e instanceof TypeError ? 'the console is not answering.' : e.message;
      showNote(`${label} could not be ${action === 'resume' ? 'started' : 'paused'}: ${why}`);
    } finally {
      busy.delete(row.name);
      render();
      schedule();
    }
  }

  reload.addEventListener('click', async () => {
    reload.disabled = true;
    await load(true);
    reload.disabled = false;
  });
  spend.addEventListener('click', () => document.getElementById('dashboard-tab').click());

  load();
})();
