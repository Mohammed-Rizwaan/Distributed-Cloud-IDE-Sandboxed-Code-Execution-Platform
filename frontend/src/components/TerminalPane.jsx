import React from 'react';

/**
 * Interactive container terminal is disabled during Phase 1.
 * No host shell is ever spawned.
 */
export function TerminalPane({ visible }) {
  return (
    <div
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        height: '100%',
        padding: '16px',
        color: 'var(--text-muted)',
      }}
    >
      <div className="output-toolbar">
        <span className="badge">PTY: disabled</span>
      </div>
      <div style={{ paddingTop: '16px', fontSize: '13px' }}>
        Interactive container terminal is available in Phase 2.
      </div>
    </div>
  );
}
