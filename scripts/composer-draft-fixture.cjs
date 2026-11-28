'use strict';

// Mirrors the store boundary and draft-only IPC: writes are readable right away,
// while mounted renderers keep the last published workspace until a broadcast.
function createComposerDraftFixture(prefix) {
  const stored = new Map();
  const published = new Map();
  const listeners = new Set();
  let clock = 0;

  function panel(id) {
    if (!stored.has(id)) {
      const updatedAt = ++clock;
      const first = {
        id, draft: '', kind: 'chat', title: prefix + id, outbox: [], createdAt: updatedAt, updatedAt,
        look: {}, spec: { body: 'messages', text: '', actions: [], fields: [] },
        fullAccess: false, mode: 'auto',
      };
      stored.set(id, first);
      published.set(id, first);
    }
    return published.get(id);
  }

  function snapshot() {
    return { workspace: 'D:/fixture', panels: Object.fromEntries(stored), models: {}, status: {}, commands: [] };
  }

  function publish() {
    for (const [id, latest] of stored) published.set(id, latest);
    const current = snapshot();
    for (const listen of listeners) listen(current);
  }

  function write(id, fields) {
    const previous = stored.get(id);
    if (!previous) return null;
    const current = { ...previous, ...fields, updatedAt: ++clock };
    stored.set(id, current);
    return current;
  }

  return {
    panel,
    get: async () => snapshot(),
    onState(listen) {
      listeners.add(listen);
      return () => listeners.delete(listen);
    },
    async patch(id, fields) {
      const current = write(id, fields);
      if (current && !(Object.keys(fields).length === 1 && Object.hasOwn(fields, 'draft'))) publish();
      return current;
    },
    setRemoteDraft(id, draft) {
      if (write(id, { draft })) publish();
    },
  };
}

module.exports = { createComposerDraftFixture };
