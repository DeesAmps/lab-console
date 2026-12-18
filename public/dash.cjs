// What the Dashboard says about endpoints: badge, detail, button and the spending total.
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

  /** What is being spent now: the sum of the prices of the billing rows. */
  function spending(rows) {
    const billing = rows.filter((row) => row.billing);
    const perHour = billing.filter(priced).reduce((sum, row) => sum + row.pricePerHour, 0);
    const unpriced = billing.some((row) => !priced(row));
    const tone = billing.some((row) => MOVING.includes(row.state)) ? 'wait' : billing.length ? 'ok' : 'idle';
    const text = billing.length ? `${dollars(perHour)}/h${unpriced ? ' + unpriced' : ''}` : 'endpoints idle';
    return { perHour, unpriced, tone, text };
  }

  const api = { endpointView, spending, startQuestion, minutes };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LabDash = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
