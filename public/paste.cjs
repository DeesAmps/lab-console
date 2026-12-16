// Decides what a paste may contain before it reaches a shell. Loaded by the page and by the tests.
(function (root) {
  const LARGE = 5000;

  /**
   * Makes clipboard text safe to hand to a terminal:
   * - control characters are removed (an escape sequence in copied text could otherwise end the
   *   terminal's "this is a paste" marker early and have the rest run as typed commands);
   * - line endings become plain newlines;
   * - trailing newlines are dropped, so pasting a copied line never runs it by itself.
   */
  function cleanPaste(text) {
    return String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
      .replace(/\n+$/, '');
  }

  /** Why a cleaned paste should be confirmed first, or null when it can go straight in. */
  function pasteWarning(clean) {
    const lines = clean.split('\n').length;
    if (lines > 1) return `This paste has ${lines} lines. In a shell, each line may run as a command.`;
    if (clean.length > LARGE) return `This paste is ${clean.length.toLocaleString('en-US')} characters long.`;
    return null;
  }

  /** A short preview for the confirmation box. */
  function pastePreview(clean, maxLines = 12, maxWidth = 160) {
    const lines = clean.split('\n');
    const shown = lines.slice(0, maxLines).map((l) => (l.length > maxWidth ? l.slice(0, maxWidth) + '…' : l));
    if (lines.length > maxLines) shown.push(`… ${lines.length - maxLines} more lines`);
    return shown.join('\n');
  }

  const api = { cleanPaste, pasteWarning, pastePreview };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LabPaste = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
