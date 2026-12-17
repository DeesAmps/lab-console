// How every SSH connection is made, whether for a terminal or for files: the machine's key file, and its pinned host key.
import fs from 'node:fs';

/**
 * Returns the options for ssh2's connect(). `note` is called with messages meant for the person at the page.
 * Throws an Error with a plain message when the key file cannot be read.
 */
export function sshOptions(host, hostKeys, note = () => {}) {
  let privateKey;
  try {
    privateKey = fs.readFileSync(host.keyFile);
  } catch {
    throw new Error(`The key file for ${host.label} could not be read.`);
  }
  return {
    host: host.host,
    port: host.port,
    username: host.username,
    privateKey,
    readyTimeout: 10000,
    keepaliveInterval: 20000,
    hostVerifier: (key) => {
      const result = hostKeys ? hostKeys.check(host.id, key) : 'known';
      if (result === 'changed') {
        note(`${host.label} presented a different host key than before. Refusing to connect. ` +
          'If the machine was rebuilt, delete its entry from known-hosts.json and try again.');
        return false;
      }
      if (result === 'new') note(`First connection to ${host.label}: its host key is now remembered.`);
      return true;
    },
  };
}
