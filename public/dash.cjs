// What the Dashboard says about endpoints (badge, detail, button, spending total) and how it writes machine figures.
// Loaded by the page and by the tests.
(function (root) {
  const MOVING = ['initializing', 'pending', 'updating'];
  const MIN = 60000;

  /** A duration in plain words: "under a minute", "6 min", "1 h 5 min". */
  function minutes(ms) {
    const total = Math.floor(ms / MIN);
    if (!(total >= 1)) return 'under a minute';
    if (total < 60) return `${total} min`;
    const rest = total % 60;
    return rest ? `${Math.floor(total / 60)} h ${rest} min` : `${total / 60} h`;
  }

  const priced = (row) => typeof row.pricePerHour === 'number';
  const dollars = (value) => `$${value.toFixed(2)}`;

  /** How one endpoint row is shown, from its state as Hugging Face names it. */
  function endpointView(row, now) {
    const price = priced(row) ? `${dollars(row.pricePerHour)}/h` : 'price not set';
    let view;
    if (row.state === 'running') view = { badge: 'ready', tone: 'ok', detail: '', action: 'pause' };
    else if (MOVING.includes(row.state)) view = { badge: 'initializing', tone: 'wait', detail: minutes(now - row.since), action: 'pause' };
    else if (row.state === 'paused') view = { badge: 'paused', tone: 'idle', detail: '', action: 'resume' };
    else if (row.state === 'scaledToZero') view = { badge: 'asleep', tone: 'idle', detail: 'wakes on the next request', action: 'pause' };
    else if (row.state === 'failed') view = { badge: 'failed', tone: 'bad', detail: row.message, action: null };
    else view = { badge: 'offline', tone: 'bad', detail: row.message, action: null };
    const action = row.actionable ? view.action : null;
    const button = action === 'resume' ? (priced(row) ? `Start · ${price}` : 'Start') : action === 'pause' ? 'Pause' : '';
    return { badge: view.badge, tone: view.tone, detail: view.detail, price, action, button };
  }

  /** The question asked before an endpoint is started. */
  function startQuestion(row) {
    const label = row.label || row.name;
    return priced(row)
      ? `Start ${label}? It costs ${dollars(row.pricePerHour)} an hour until you pause it.`
      : `Start ${label}? Its price is not known here: check it on Hugging Face first.`;
  }

  const NOT_KNOWN = 'endpoints: status unknown';

  /**
   * What is being spent now: the sum of the prices of the billing rows. When a state could not be read (an offline
   * or stale row, or the last poll of the console failed) the total is not known, and it never says "idle".
   */
  function spending(rows, { failed = false } = {}) {
    const billing = rows.filter((row) => row.billing);
    const perHour = billing.filter(priced).reduce((sum, row) => sum + row.pricePerHour, 0);
    const unpriced = billing.some((row) => !priced(row));
    const unknown = failed || rows.some((row) => row.state === 'offline' || row.stale);
    const sum = `${dollars(perHour)}/h${unpriced ? ' + unpriced' : ''}`;
    if (unknown) return { perHour, unpriced, tone: 'bad', text: billing.length ? `${sum} + unknown` : NOT_KNOWN };
    const tone = billing.some((row) => MOVING.includes(row.state)) ? 'wait' : billing.length ? 'ok' : 'idle';
    return { perHour, unpriced, tone, text: billing.length ? sum : 'endpoints idle' };
  }

  /** The Endpoints card's heading for a total: "spending now: unknown" rather than two colons in a row. */
  function spendingHeading(spent) {
    return `spending now: ${spent.text === NOT_KNOWN ? 'unknown' : spent.text}`;
  }

  /** Why a poll of the console failed. status is the HTTP status, or null when no answer came. 403: the console restarted. */
  function pollTrouble(status) {
    return status === 403
      ? 'This page is from an earlier run. Open the new link the console printed.'
      : 'The console is not answering. The states shown may be old.';
  }

  // ---- Machine figures ----
  const NONE = '–';
  const known = (n) => typeof n === 'number' && Number.isFinite(n);
  const UNITS = ['KB', 'MB', 'GB', 'TB'];

  /** A size in bytes: "512 B", "1.5 KB", "11.2 GB". */
  function bytes(n) {
    if (!known(n)) return NONE;
    if (Math.abs(n) < 1024) return `${Math.round(n)} B`;
    let value = n / 1024;
    let unit = 0;
    while (Math.abs(value) >= 1024 && unit < UNITS.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value.toFixed(1)} ${UNITS[unit]}`;
  }

  /** Bytes per second: "2.0 MB/s". */
  const rate = (n) => (known(n) ? `${bytes(n)}/s` : NONE);

  /** part as a percent of whole, or null when either is missing or whole is not above 0. */
  const percent = (part, whole) => (known(part) && known(whole) && whole > 0 ? (100 * part) / whole : null);

  /** How long a machine has been up: "12 d", "5 h", "12 min". */
  function uptime(seconds) {
    if (!known(seconds)) return NONE;
    if (seconds >= 86400) return `${Math.floor(seconds / 86400)} d`;
    if (seconds >= 3600) return `${Math.floor(seconds / 3600)} h`;
    return `${Math.floor(seconds / 60)} min`;
  }

  const coord = (n) => String(Math.round(n * 10) / 10);

  /**
   * The points of a history, one list of [x, y] per unbroken run. Whatever history there is fills the width: the
   * first known sample is at the left edge (samples not known yet at the start are left out), the newest at the right,
   * 0 at the bottom and max at the top. A null sample breaks the line. A single sample sits at the right edge.
   */
  function sparkRuns(values, width, height, max) {
    const top = max > 0 ? max : 1;
    const first = values.findIndex(known);
    const shown = first < 0 ? [] : values.slice(first);
    const step = shown.length > 1 ? width / (shown.length - 1) : 0;
    const runs = [];
    let run = null;
    shown.forEach((v, i) => {
      if (!known(v)) {
        run = null;
        return;
      }
      if (!run) runs.push((run = []));
      const x = shown.length > 1 ? i * step : width;
      const y = height - (Math.min(Math.max(v, 0), top) / top) * height;
      run.push([x, y]);
    });
    return runs;
  }

  const join = (points) => points.map(([x, y]) => `${coord(x)},${coord(y)}`).join(' ');

  /** SVG polyline points for a history: one string per unbroken run. */
  function sparkPoints(values, width, height, max) {
    return sparkRuns(values, width, height, max).map(join);
  }

  /** SVG polygon points for the area under each run of two or more samples, down to the bottom. */
  function sparkArea(values, width, height, max) {
    return sparkRuns(values, width, height, max)
      .filter((run) => run.length > 1)
      .map((run) => join([...run, [run.at(-1)[0], height], [run[0][0], height]]));
  }

  /** What a card says for a machine that is not reachable: why, if known, and when it was last seen, if ever. */
  function notReachable(reason, lastSeen) {
    return `not reachable${reason ? `: ${reason}` : ''}${lastSeen ? ` · last seen ${lastSeen}` : ''}`;
  }

  const HOT = { cpu: 90, mem: 90, disk: 90, gpumem: 90, temp: 85 };

  /** True when a figure should be drawn in the warning colour. */
  const hot = (kind, value) => known(value) && Object.hasOwn(HOT, kind) && value >= HOT[kind];

  // ---- VPN ----
  /** The question asked before a switch; no name means a random other server. */
  function vpnQuestion(label, name) {
    const to = name ? name : 'a random other server';
    return `Switch ${label}'s VPN to ${to}? Running scans and sessions on ${label} may see dropped connections.`;
  }

  const CHECK = ' Check the server shown here once it refreshes.';

  /**
   * One line for the answer to a switch. `status` is the HTTP status, or null when no answer came at all.
   * "Not switched" only when the request was refused or the script said it failed; when the switch may have
   * happened (no answer, a timeout, an exit 0 that said nothing readable) the outcome is unknown.
   */
  function vpnResult(answer, status = 200) {
    const body = answer && typeof answer === 'object' ? answer : null;
    if (typeof status === 'number' && status !== 200) {
      return { text: `Not switched: ${(body && body.error) || `the console answered ${status}.`}`, failed: true, unknown: false };
    }
    const unknown = (why) => ({ text: `Outcome unknown: ${why}${CHECK}`, failed: false, unknown: true });
    if (status === null) return unknown('the console did not answer.');
    if (!body) return unknown("the console's answer could not be read.");
    if (body.ok === true && body.unchanged) return { text: `Already on ${body.name}`, failed: false, unknown: false };
    if (body.ok === true) {
      const where = body.to ? `${body.name} · ${body.to}` : body.name;
      return { text: `Now on ${where}${body.note ? ` ${body.note}` : ''}`, failed: false, unknown: false };
    }
    if (body.ok === false && !body.unknown) return { text: `Not switched: ${body.error || 'the switch failed.'}`, failed: true, unknown: false };
    let why = body.error || "the console's answer could not be read.";
    if (typeof body.status === 'string' && body.status) why += ` ${body.status}`;
    else if (body.status === null) why += ' The machine did not answer a status check either.';
    return unknown(why);
  }

  /** The row's info after a switch: a success moves the active server and exit IP at once; anything else leaves it. */
  function vpnAfterSwitch(info, answer) {
    if (!info || info.error || !answer || answer.ok !== true) return info;
    if (answer.unchanged) return { ...info, active: answer.name };
    return { ...info, active: answer.name, ip: answer.to || null };
  }

  /** The servers to offer in the list: all except the active one. */
  function vpnChoices(info) {
    const servers = info && Array.isArray(info.servers) ? info.servers : [];
    return servers.filter((name) => name !== info.active);
  }

  const api = { endpointView, spending, spendingHeading, startQuestion, pollTrouble, minutes, bytes, rate, percent, uptime, sparkPoints, sparkArea, notReachable, hot, vpnQuestion, vpnResult, vpnAfterSwitch, vpnChoices };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LabDash = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
