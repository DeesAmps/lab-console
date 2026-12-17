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
    const copied = () => toast(`Copied ${text.length.toLocaleString('en-US')} characters`);
    const refused = () => toast(legacyCopy(session, text) ? `Copied ${text.length.toLocaleString('en-US')} characters` : 'The browser refused to copy');
    // The async clipboard is missing or refuses on some pages and browsers: fall back to the old way.
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(copied, refused);
    else refused();
    session.term.clearSelection();
    return true;
  }

  /** Copies through a hidden text box, for when navigator.clipboard is not allowed. */
  function legacyCopy(session, text) {
    const box = el('textarea', { value: text });
    box.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(box);
    box.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    box.remove();
    session.term.focus();
    return ok;
  }

  /** True when the program in the terminal has asked for mouse events, so a plain drag selects nothing. */
  const mouseTaken = (term) => (term.modes?.mouseTrackingMode ?? 'none') !== 'none';
  const SHIFT_HINT = 'This program is using the mouse: hold Shift and drag to select';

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
    syncFiles();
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
        if (!copySelection(session)) toast(mouseTaken(term) ? SHIFT_HINT : 'Nothing is selected');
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
    // A full-screen program (pi, vim, tmux) can take the mouse, and then dragging selects nothing: say how to select.
    let dragFrom = null;
    pane.addEventListener('mousedown', (e) => (dragFrom = e.button === 0 ? [e.clientX, e.clientY] : null), true);
    pane.addEventListener('mouseup', (e) => {
      const moved = dragFrom && Math.hypot(e.clientX - dragFrom[0], e.clientY - dragFrom[1]) > 12;
      dragFrom = null;
      if (moved && !e.shiftKey && mouseTaken(term) && !term.hasSelection()) toast(SHIFT_HINT);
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

  // ---- Files panel: browse the active tab's machine and copy a file to this computer. ----
  const filesEl = document.getElementById('files');
  const filesButton = document.getElementById('files-button');
  const filesList = document.getElementById('files-list');
  const filesPath = document.getElementById('files-path');
  const filesStatus = document.getElementById('files-status');
  const filesStatusText = document.getElementById('files-status-text');
  const filesProgress = document.getElementById('files-progress');
  const filesReveal = document.getElementById('files-reveal');
  const folders = new Map(); // host id -> the folder last shown for it
  let filesHost = null;
  let listing = 0; // counts requests, so a slow answer for an old folder is ignored
  let downloading = false;

  function size(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
  }

  function when(ms) {
    const date = new Date(ms);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleString([], sameYear ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { year: 'numeric', month: 'short', day: 'numeric' });
  }

  const parent = (folder) => folder.replace(/\/[^/]+\/?$/, '') || '/';
  const child = (folder, name) => (folder.endsWith('/') ? folder : `${folder}/`) + name;

  function fileStatus(text, { error = false, progress = null, reveal = false } = {}) {
    filesStatus.hidden = !text;
    filesStatus.classList.toggle('error', error);
    filesStatusText.textContent = text;
    filesProgress.hidden = progress === null;
    if (progress !== null) filesProgress.value = progress;
    filesReveal.hidden = !reveal;
  }

  function filesNote(text, error = false) {
    filesList.replaceChildren(el('li', { className: `note${error ? ' error' : ''}`, textContent: text }));
  }

  async function showFolder(folder) {
    const host = filesHost;
    if (!host) return;
    const mine = ++listing;
    filesNote('Loading…');
    let body;
    try {
      const res = await fetch(`/api/files?host=${encodeURIComponent(host.id)}&path=${encodeURIComponent(folder)}`);
      body = await res.json();
      if (!res.ok) throw new Error(body.error);
    } catch (e) {
      if (mine === listing) filesNote(e.message || 'The folder could not be listed.', true);
      return;
    }
    if (mine !== listing) return;
    folders.set(host.id, body.path);
    filesPath.value = body.path;
    const rows = body.entries.map((entry) => {
      const isDir = entry.type === 'dir';
      const button = el('button', { type: 'button', className: entry.type, disabled: entry.type === 'other' },
        el('span', { className: 'name', textContent: isDir ? `${entry.name}/` : entry.name, title: entry.name }),
        el('span', { className: 'meta', textContent: isDir ? '' : [entry.size === null ? '' : size(entry.size), entry.mtime ? when(entry.mtime) : ''].filter(Boolean).join(' · ') }),
        el('span', { className: 'get', textContent: entry.type === 'file' ? '⤓' : '' }));
      if (isDir) button.title = `Open ${entry.name}`;
      if (entry.type === 'file') button.title = `Copy ${entry.name} to this computer`;
      button.addEventListener('click', () => (isDir ? showFolder(child(body.path, entry.name)) : download(host, child(body.path, entry.name), entry.name)));
      return el('li', {}, button);
    });
    if (rows.length) filesList.replaceChildren(...rows);
    else filesNote('This folder is empty.');
  }

  async function download(host, remotePath, name) {
    if (downloading) return toast('One file at a time: wait for the current one to finish');
    downloading = true;
    fileStatus(`Copying ${name}…`, { progress: 0 });
    let result = { error: 'The console stopped answering.' };
    try {
      const res = await fetch('/api/files/download', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: host.id, path: remotePath }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'The download was refused.');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += value;
        const lines = text.split('\n');
        text = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.saved || msg.error) result = msg;
          else if (msg.size) fileStatus(`Copying ${name}… ${size(msg.received)} of ${size(msg.size)}`, { progress: msg.received / msg.size });
        }
      }
    } catch (e) {
      result = { error: e.message };
    }
    downloading = false;
    if (result.error) return fileStatus(`${name} was not copied. ${result.error}`, { error: true });
    filesReveal.dataset.host = host.id;
    fileStatus(`Saved ${result.saved} (${size(result.size)}) in ${result.folder}`, { reveal: true });
  }

  /** Points the panel at the active tab's machine. */
  function syncFiles() {
    filesButton.disabled = !active;
    if (!active && !filesEl.hidden) toggleFiles(false);
    if (filesEl.hidden || !active || filesHost?.id === active.host.id) return;
    filesHost = active.host;
    document.getElementById('files-host').textContent = filesHost.label;
    filesPath.value = folders.get(filesHost.id) ?? '';
    showFolder(filesPath.value);
  }

  function toggleFiles(show = filesEl.hidden) {
    filesEl.hidden = !show;
    filesButton.setAttribute('aria-expanded', String(show));
    if (!show) filesHost = null;
    else syncFiles();
    if (active) {
      active.fit.fit();
      active.term.focus();
    }
  }

  filesButton.addEventListener('click', () => toggleFiles());
  document.getElementById('files-close').addEventListener('click', () => toggleFiles(false));
  document.getElementById('files-up').addEventListener('click', () => showFolder(parent(filesPath.value)));
  document.getElementById('files-reload').addEventListener('click', () => showFolder(filesPath.value));
  document.getElementById('files-path-form').addEventListener('submit', (e) => {
    e.preventDefault();
    showFolder(filesPath.value.trim());
  });
  filesReveal.addEventListener('click', async () => {
    const res = await fetch('/api/files/reveal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: filesReveal.dataset.host }) }).catch(() => null);
    if (!res?.ok) toast('The folder could not be opened');
  });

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
