// Lab console page: one terminal per tab, a dot per machine, the endpoint's pause/resume control,
// and copy and paste that cannot run a command by accident.
(() => {
  const tabsEl = document.getElementById('tabs');
  const panesEl = document.getElementById('terminals');
  const newButton = document.getElementById('new-button');
  const newMenu = document.getElementById('new-menu');
  const epEl = document.getElementById('endpoint');
  const epDot = document.getElementById('endpoint-dot');
  const epText = document.getElementById('endpoint-text');
  const epButton = document.getElementById('endpoint-button');
  const pasteDialog = document.getElementById('paste-dialog');
  const toastEl = document.getElementById('toast');
  const { cleanPaste, pasteWarning, pastePreview } = LabPaste;

  const sessions = [];
  let hosts = [];
  let active = null;
  let counter = 0;

  const theme = { background: '#101216', foreground: '#d7dae0', cursor: '#7aa2f7', selectionBackground: '#2f3b55' };

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  let toastTimer = null;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 1600);
  }

  /** Copies the terminal's selection. Returns false when nothing is selected. */
  function copySelection(session) {
    const text = session.term.getSelection();
    if (!text) return false;
    navigator.clipboard.writeText(text).then(
      () => toast(`Copied ${text.length.toLocaleString('en-US')} characters`),
      () => toast('The browser refused to copy'),
    );
    session.term.clearSelection();
    return true;
  }

  /** Asks before a paste that could run commands. Resolves true to go ahead. */
  function confirmPaste(session, clean, warning) {
    return new Promise((resolve) => {
      document.getElementById('paste-target').textContent = session.host.label;
      document.getElementById('paste-warning').textContent = warning;
      document.getElementById('paste-preview').textContent = pastePreview(clean);
      const confirm = document.getElementById('paste-confirm');
      const cancel = document.getElementById('paste-cancel');
      const finish = (ok) => {
        confirm.onclick = cancel.onclick = pasteDialog.onclose = null;
        if (pasteDialog.open) pasteDialog.close();
        session.term.focus();
        resolve(ok);
      };
      confirm.onclick = () => finish(true);
      cancel.onclick = () => finish(false);
      pasteDialog.onclose = () => finish(false);
      pasteDialog.showModal();
      cancel.focus(); // Enter cancels: going ahead takes a deliberate click or Tab.
    });
  }

  /** Every paste goes through here, whatever started it. */
  async function pasteText(session, raw) {
    const clean = cleanPaste(raw);
    if (!clean || pasteDialog.open) return;
    const warning = pasteWarning(clean);
    if (warning && !(await confirmPaste(session, clean, warning))) return;
    session.term.paste(clean);
  }

  async function pasteFromClipboard(session) {
    try {
      await pasteText(session, await navigator.clipboard.readText());
    } catch {
      toast('Allow clipboard access for this page, or paste with Ctrl+V');
    }
  }

  function select(session) {
    active = session;
    for (const s of sessions) {
      const on = s === session;
      s.tab.setAttribute('aria-selected', String(on));
      s.pane.hidden = !on;
    }
    if (session) {
      session.fit.fit();
      session.term.focus();
    }
    showEmpty();
  }

  function showEmpty() {
    let empty = panesEl.querySelector('.empty');
    if (sessions.length === 0 && !empty) {
      panesEl.append(el('div', { className: 'empty', textContent: 'No sessions open. Use + to start one.' }));
    } else if (sessions.length > 0 && empty) {
      empty.remove();
    }
  }

  function closeSession(session) {
    session.closed = true;
    session.socket?.close();
    session.term.dispose();
    session.tab.remove();
    session.pane.remove();
    sessions.splice(sessions.indexOf(session), 1);
    if (active === session) select(sessions[sessions.length - 1] ?? null);
    showEmpty();
  }

  function open(host) {
    const number = sessions.filter((s) => s.host.id === host.id).length + 1;
    const term = new Terminal({ cursorBlink: true, fontFamily: 'Cascadia Mono, Consolas, monospace', fontSize: 14, theme, scrollback: 5000 });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);

    const dot = el('span', { className: 'dot wait' });
    const close = el('span', { className: 'close', textContent: '×', title: 'Close session' });
    const tab = el('button', { className: 'tab', type: 'button', role: 'tab' }, dot, number > 1 ? `${host.label} ${number}` : host.label, close);
    const pane = el('div', { className: 'pane', role: 'tabpanel' });
    const session = { id: ++counter, host, term, fit, tab, pane, dot, socket: null, closed: false };

    tab.addEventListener('click', (e) => (e.target === close ? closeSession(session) : select(session)));
    tabsEl.append(tab);
    panesEl.append(pane);
    sessions.push(session);
    term.open(pane);
    select(session);

    // Copy: Ctrl+C with text selected, or Ctrl+Shift+C. Without a selection, Ctrl+C still interrupts.
    // Paste: Ctrl+V or Ctrl+Shift+V. Returning false hands the key to the browser, whose paste event is caught below.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
      const key = e.key.toLowerCase();
      if (key === 'c' && (e.shiftKey || term.hasSelection())) {
        copySelection(session);
        e.preventDefault();
        return false;
      }
      return key !== 'v';
    });
    pane.addEventListener('paste', (e) => {
      e.preventDefault();
      e.stopPropagation();
      pasteText(session, e.clipboardData?.getData('text/plain') ?? '');
    }, true);
    // Right-click: copy when text is selected, otherwise paste.
    pane.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!copySelection(session)) pasteFromClipboard(session);
    });

    term.onData((input) => session.socket?.readyState === WebSocket.OPEN && session.socket.send(JSON.stringify({ input })));
    term.onResize(({ cols, rows }) => session.socket?.readyState === WebSocket.OPEN && session.socket.send(JSON.stringify({ cols, rows })));
    connect(session);
  }

  function connect(session) {
    const { term, host } = session;
    const socket = new WebSocket(`ws://${location.host}/term?host=${encodeURIComponent(host.id)}`);
    socket.binaryType = 'arraybuffer';
    session.socket = socket;
    session.dot.className = 'dot wait';

    socket.addEventListener('open', () => {
      session.dot.className = 'dot up';
      socket.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
    });
    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        const { note } = JSON.parse(event.data);
        if (note) term.writeln(`\r\n\x1b[33m${note}\x1b[0m`);
      } else {
        term.write(new Uint8Array(event.data));
      }
    });
    socket.addEventListener('close', () => {
      if (session.closed) return;
      session.dot.className = 'dot down';
      term.writeln('\r\n\x1b[90mSession ended. Press Enter to reconnect.\x1b[0m');
      const once = term.onKey(({ domEvent }) => {
        if (domEvent.key !== 'Enter') return;
        once.dispose();
        term.reset();
        connect(session);
      });
    });
  }

  function renderMenu() {
    newMenu.replaceChildren(
      ...hosts.map((host) => {
        const button = el('button', { type: 'button', role: 'menuitem' }, el('span', { className: `dot ${host.up ? 'up' : 'down'}` }), host.label);
        button.addEventListener('click', () => {
          toggleMenu(false);
          open(host);
        });
        return button;
      }),
    );
  }

  function toggleMenu(show = newMenu.hidden) {
    newMenu.hidden = !show;
    newButton.setAttribute('aria-expanded', String(show));
  }

  function renderEndpoint(ep) {
    epEl.hidden = !ep;
    if (!ep) return;
    const price = ep.pricePerHour ? ` · $${ep.pricePerHour.toFixed(2)}/h` : '';
    const waiting = ['initializing', 'pending', 'updating'].includes(ep.state);
    epDot.className = `dot ${ep.state === 'running' ? 'up' : waiting ? 'wait' : ''}`;
    epText.textContent = `${ep.name}: ${ep.state}${ep.billing ? price : ''}`;
    epText.title = ep.message || '';
    const action = ep.state === 'paused' || ep.state === 'scaledToZero' ? 'resume' : ep.billing ? 'pause' : null;
    epButton.hidden = !action;
    epButton.disabled = false;
    epButton.textContent = action === 'resume' ? 'Resume' : 'Pause';
    epButton.dataset.action = action ?? '';
  }

  async function refresh() {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) return;
      const state = await res.json();
      hosts = state.hosts;
      renderMenu();
      renderEndpoint(state.endpoint);
    } catch {
      // The console was closed; the terminals already say so.
    }
  }

  epButton.addEventListener('click', async () => {
    const action = epButton.dataset.action;
    if (!action) return;
    epButton.disabled = true;
    try {
      const res = await fetch(`/api/endpoint/${action}`, { method: 'POST' });
      const body = await res.json();
      if (res.ok) renderEndpoint(body);
      else epText.textContent = `Could not ${action}: ${body.error}`;
    } finally {
      setTimeout(refresh, 3000);
    }
  });

  newButton.addEventListener('click', () => toggleMenu());
  document.addEventListener('click', (e) => !e.target.closest('#new') && toggleMenu(false));
  document.addEventListener('keydown', (e) => e.key === 'Escape' && toggleMenu(false));
  window.addEventListener('resize', () => active?.fit.fit());

  // Start with one session per machine that is up.
  refresh().then(() => {
    for (const host of hosts) if (host.up) open(host);
    if (sessions.length) select(sessions[0]);
    showEmpty();
  });
  setInterval(refresh, 15000);
})();
