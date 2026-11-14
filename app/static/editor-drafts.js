/* Local recovery copies are separate from approved server data. */
window.StudioDrafts = class {
  constructor(read, restore, status, sync) {
    this.read = read; this.restore = restore; this.status = status;
    this.sync = sync; this.pending = Promise.resolve();
    this.dirty = new Set(); this.versions = {}; this.id = null; this.timer = null;
    window.addEventListener('beforeunload', (event) => {
      this.flush();
      if (this.dirty.size) { event.preventDefault(); event.returnValue = ''; }
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.flush(); });
  }
  key(id = this.id) { return `studio-draft-v2:${id}`; }
  load() { try { return JSON.parse(localStorage.getItem(this.key()) || '{}'); } catch { return {}; } }
  persist(draft, history = []) {
    if (!this.sync || !this.id) return;
    const id = this.id;
    this.pending = this.pending.catch(() => {}).then(() => this.sync(id, draft, history)).catch(() => { this.status('Recovery copy is saved in this window; synchronization needs the local server'); });
  }
  mark(part) {
    if (!this.id) return;
    this.dirty.add(part); this.versions[part] = (this.versions[part] || 0) + 1;
    clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), 350);
    this.status('Unsaved changes · saving a recovery copy…');
  }
  flush() {
    clearTimeout(this.timer);
    if (!this.id || !this.dirty.size) return;
    const previous = this.load();
    const next = { ...previous, ...this.read(this.dirty), saved_at: Date.now() };
    try {
      const history = JSON.parse(localStorage.getItem(`${this.key()}:history`) || '[]');
      if (previous.saved_at && JSON.stringify({ ...previous, saved_at: 0 }) !== JSON.stringify({ ...next, saved_at: 0 })) {
        history.push(previous); localStorage.setItem(`${this.key()}:history`, JSON.stringify(history.slice(-12)));
      }
      localStorage.setItem(this.key(), JSON.stringify(next));
      this.persist(next, history);
      this.status('Recovery copy saved · approve your edits to use them in the export');
    } catch { this.status('Recovery storage is full · save your edits before leaving'); }
  }
  beforeReplace() { this.flush(); }
  open(id) {
    if (this.id !== id) { this.dirty.clear(); this.versions = {}; this.id = id; }
    const draft = this.load();
    for (const part of ['package', 'metadata', 'captions', 'settings', 'sources']) if (draft[part]) this.dirty.add(part);
    this.restore(draft);
    this.status(this.dirty.size ? 'Recovered local edits · review and save them' : 'All edits saved');
  }
  saved(part, version) {
    if (version !== (this.versions[part] || 0)) return;
    const draft = this.load(); delete draft[part]; draft.saved_at = Date.now(); this.dirty.delete(part);
    try { localStorage.setItem(this.key(), JSON.stringify(draft)); } catch {}
    this.persist(draft);
  }
  undo() {
    try {
      const history = JSON.parse(localStorage.getItem(`${this.key()}:history`) || '[]');
      const previous = history.pop(); if (!previous) return this.status('No earlier recovery copy is available');
      localStorage.setItem(`${this.key()}:history`, JSON.stringify(history));
      localStorage.setItem(this.key(), JSON.stringify(previous));
      this.persist(previous, history);
      this.restore(previous);
      for (const part of ['package', 'metadata', 'captions', 'settings', 'sources']) if (previous[part]) this.mark(part);
    } catch { this.status('Could not restore the previous recovery copy'); }
  }
};
