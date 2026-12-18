// The Dashboard: a card per machine with live figures and graphs, the Endpoints card and the header's spending
// total. Start asks first; Pause does not. Uses LabConsole from app.js and LabDash from dash.cjs.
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
      LabConsole.setHosts(state.hosts); // this is the page's only /api/state poll: the + menu's dots come from it too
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

// ---- Machine cards: asked for every 5 s, only while the Dashboard is the shown tab and the browser tab is visible. ----
(() => {
  const { el } = LabConsole;
  const { bytes, rate, percent, uptime, sparkPoints, hot } = LabDash;
  const container = document.getElementById('machines');
  const SVG = 'http://www.w3.org/2000/svg';
  const EVERY = 5000;
  const SPARK_W = 120;
  const SPARK_H = 24;
  const cards = new Map(); // host id -> { card, dot, body }
  let shown = false;
  let polling = false;
  let timer = null;
  let asking = 0; // an answer to an older request is dropped

  const pct = (n) => (n === null ? '–' : `${Math.round(n)}%`);

  /** A piece of a figure; drawn in the warning colour when hot. */
  const part = (text, isHot = false) => el('span', { className: isHot ? 'hot' : '', textContent: text });

  /** An inline SVG graph of one or more histories on the same scale; the first is drawn in the accent colour. */
  function spark(series, max) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'spark');
    svg.setAttribute('width', SPARK_W);
    svg.setAttribute('height', SPARK_H);
    // One unit of room above and below, so a line at 0 or at the top is not cut in half.
    svg.setAttribute('viewBox', `0 -1 ${SPARK_W} ${SPARK_H}`);
    svg.setAttribute('aria-hidden', 'true');
    series.forEach((values, i) => {
      for (const points of sparkPoints(values, SPARK_W, SPARK_H - 2, max)) {
        let shape;
        if (points.includes(' ')) {
          shape = document.createElementNS(SVG, 'polyline');
          shape.setAttribute('points', points);
        } else {
          // A run of one sample has no length to draw: show it as a dot.
          const [x, y] = points.split(',');
          shape = document.createElementNS(SVG, 'circle');
          shape.setAttribute('cx', x);
          shape.setAttribute('cy', y);
          shape.setAttribute('r', '1');
        }
        shape.setAttribute('class', i === 0 ? 'line' : 'line second');
        svg.append(shape);
      }
    });
    return svg;
  }

  const row = (label, value, graph = null) => el('div', { className: 'm-row' }, el('span', { className: 'm-label', textContent: label }), el('span', { className: 'm-value' }, ...value), graph || el('span'));

  /** The largest known value, for graphs with no fixed top. */
  const highest = (...lists) => Math.max(0, ...lists.flat().filter((v) => typeof v === 'number'));

  function figureRows(m) {
    const f = m.latest;
    const h = m.history;
    const memPct = percent(f.mem.used, f.mem.total);
    const diskPct = percent(f.disk?.used, f.disk?.total);
    const rows = [
      row('CPU', [part(pct(f.cpu), hot('cpu', f.cpu))], spark([h.cpu], 100)),
      row('MEM', [part(`${bytes(f.mem.used)} / ${bytes(f.mem.total)}`, hot('mem', memPct))], spark([h.mem], 100)),
      row('DISK', [part(f.disk ? `${pct(diskPct)} of ${bytes(f.disk.total)}` : '–', hot('disk', diskPct))]),
      row('NET', [part(`↓ ${rate(f.net.down)}`), part(`↑ ${rate(f.net.up)}`)], spark([h.down, h.up], highest(h.down, h.up))),
    ];
    f.gpus.forEach((g, i) => {
      const memPctGpu = percent(g.memUsed, g.memTotal);
      const value = [
        part(pct(g.util)),
        part(g.memUsed === null && g.memTotal === null ? '–' : `${bytes(g.memUsed)} / ${bytes(g.memTotal)}`, hot('gpumem', memPctGpu)),
        part(g.temp === null ? '–' : `${Math.round(g.temp)}°C`, hot('temp', g.temp)),
      ];
      const gpuRow = row(f.gpus.length > 1 ? `GPU ${i}` : 'GPU', value, spark([h.gpus[i] || []], 100));
      gpuRow.title = g.name;
      rows.push(gpuRow);
    });
    const load = f.load === null ? '–' : f.load.toFixed(2);
    rows.push(el('div', { className: 'm-foot', textContent: `up ${uptime(f.uptime)} · load ${load}` }));
    return rows;
  }

  function seen(ms) {
    const date = new Date(ms);
    const today = date.toDateString() === new Date().toDateString();
    return date.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  /** What the card says in place of figures, or null when it has figures to show. */
  function noFigures(m) {
    if (!m.up) return m.lastSeen ? `not reachable · last seen ${seen(m.lastSeen)}` : 'not reachable';
    if (!m.available) return 'figures are not available for this machine';
    if (!m.latest) return 'waiting for figures…';
    return null;
  }

  /** A card's frame; its buttons are made once, so a redraw of the figures never takes their focus. */
  function makeCard(m) {
    const dot = el('span', { className: 'dot' });
    const title = el('h2', { id: `machine-${m.id}-title`, textContent: m.label });
    const body = el('div', { className: 'm-body' });
    const terminal = el('button', { type: 'button', textContent: 'Terminal', title: `Open a terminal on ${m.label}` });
    const files = el('button', { type: 'button', textContent: 'Files', title: `Copy files from ${m.label} to this computer` });
    terminal.addEventListener('click', () => LabConsole.openTerminal(m.id, m.label));
    files.addEventListener('click', () => LabConsole.openFiles(m.id, m.label));
    const card = el('section', { className: 'card machine', id: `machine-${m.id}` },
      el('div', { className: 'card-head' }, title, dot),
      body,
      el('div', { className: 'm-vpn', id: `machine-${m.id}-vpn` }),
      el('div', { className: 'm-actions' }, terminal, files));
    card.setAttribute('aria-labelledby', title.id);
    card.dataset.host = m.id;
    return { card, dot, body };
  }

  function render(hosts) {
    const ids = hosts.map((m) => m.id).join(' ');
    if (ids !== [...cards.keys()].join(' ')) {
      cards.clear();
      for (const m of hosts) cards.set(m.id, makeCard(m));
      container.replaceChildren(...[...cards.values()].map((c) => c.card));
    }
    for (const m of hosts) {
      const { card, dot, body } = cards.get(m.id);
      const note = noFigures(m);
      card.classList.toggle('off', !m.up);
      dot.className = `dot ${m.up ? 'up' : 'down'}`;
      dot.title = m.up ? 'reachable' : 'not reachable';
      body.replaceChildren(...(note ? [el('p', { className: 'm-note', textContent: note })] : figureRows(m)));
    }
    container.classList.remove('stale');
  }

  async function poll() {
    const mine = ++asking;
    try {
      const res = await fetch('/api/metrics');
      if (!res.ok) throw new Error();
      const body = await res.json();
      if (mine === asking) render(body.hosts);
    } catch {
      // The Endpoints card says when the console is not answering; the figures are dimmed meanwhile.
      if (mine === asking) container.classList.add('stale');
    } finally {
      if (mine === asking && polling) timer = setTimeout(poll, EVERY);
    }
  }

  /** Starts or stops asking, as the Dashboard and the browser tab are shown or hidden. */
  function sync() {
    const wanted = shown && document.visibilityState === 'visible';
    if (wanted === polling) return;
    polling = wanted;
    clearTimeout(timer);
    asking++; // an answer still on its way neither draws nor schedules the next one
    if (polling) poll();
  }

  LabConsole.onShow((visible) => {
    shown = visible;
    sync();
  });
  document.addEventListener('visibilitychange', sync);
})();
