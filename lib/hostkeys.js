// Remembers each machine's SSH host key the first time it is seen and refuses a different key afterwards,
// so a session cannot be silently redirected to another machine.
import crypto from 'node:crypto';
import fs from 'node:fs';

export function fingerprint(keyBuffer) {
  return 'SHA256:' + crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
}

export class HostKeys {
  constructor(file) {
    this.file = file;
    try {
      this.known = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      this.known = {};
    }
  }

  /** Returns "known", "new" (and remembers it) or "changed". */
  check(hostId, keyBuffer) {
    const print = fingerprint(keyBuffer);
    const before = this.known[hostId];
    if (before === print) return 'known';
    if (before) return 'changed';
    this.known[hostId] = print;
    fs.writeFileSync(this.file, JSON.stringify(this.known, null, 2) + '\n');
    return 'new';
  }
}
