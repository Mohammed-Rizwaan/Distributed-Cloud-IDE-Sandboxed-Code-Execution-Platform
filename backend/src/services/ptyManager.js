/**
 * Host PTY execution has been completely removed.
 * Interactive container terminals attached via Docker exec are implemented in Phase 2.
 */
export class PtyManager {
  constructor() {
    this.sessions = new Map();
  }

  async createSession() {
    const err = new Error('Interactive container terminal is available in Phase 2.');
    err.status = 503;
    throw err;
  }

  listSessions() {
    return [];
  }

  killWorkspaceSessions() {}

  killAll() {}
}

export const ptyManager = new PtyManager();
