// Status, pause and resume for one Hugging Face Inference Endpoint.
// The token is read from its file on every call and is never sent to the browser.
import fs from 'node:fs';

const API = 'https://api.endpoints.huggingface.cloud/v2/endpoint';

export class Endpoint {
  constructor({ namespace, name, tokenFile, pricePerHour }, fetchImpl = fetch) {
    this.url = `${API}/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
    this.name = name;
    this.tokenFile = tokenFile;
    this.pricePerHour = pricePerHour;
    this.fetch = fetchImpl;
  }

  async call(method, suffix = '') {
    const token = fs.readFileSync(this.tokenFile, 'utf8').trim();
    const res = await this.fetch(this.url + suffix, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hugging Face answered ${res.status}`);
    return res.json();
  }

  /** What the page shows: the state, whether money is being spent, and nothing secret. */
  summarise(body) {
    const state = body?.status?.state ?? 'unknown';
    return {
      name: this.name,
      state,
      message: body?.status?.message ?? '',
      billing: ['running', 'initializing', 'pending', 'updating'].includes(state),
      pricePerHour: this.pricePerHour,
    };
  }

  async status() {
    return this.summarise(await this.call('GET'));
  }

  async pause() {
    return this.summarise(await this.call('POST', '/pause'));
  }

  async resume() {
    return this.summarise(await this.call('POST', '/resume'));
  }
}
