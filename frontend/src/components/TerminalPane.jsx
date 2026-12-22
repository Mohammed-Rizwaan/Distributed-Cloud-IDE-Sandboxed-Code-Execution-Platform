import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { getWsUrl } from '../services/lspClient.js';

const MAX_TERMINALS = 4;

const TERM_THEMES = {
  dark: {
    background: '#0b0f17',
    foreground: '#f1f5f9',
    cursor: '#3b82f6',
    selectionBackground: '#1d4ed8',
  },
  light: {
    background: '#ffffff',
    foreground: '#0f172a',
    cursor: '#2563eb',
    selectionBackground: '#bfdbfe',
  },
};

/**
 * Interactive Container Terminal powered by xterm.js -> WebSocket -> node-pty -> docker exec -it /bin/bash.
 * Never spawns a host shell.
 */
export function TerminalPane({ workspaceId, visible, theme = 'dark' }) {
  const containerRef = useRef(null);
  const termRef = useRef(null);
  const fitRef = useRef(null);
  const wsRef = useRef(null);
  const [status, setStatus] = useState('disconnected');
  const [reconnectTick, setReconnectTick] = useState(0);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
      theme: TERM_THEMES[theme] || TERM_THEMES.dark,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(containerRef.current);
    termRef.current = term;
    fitRef.current = fitAddon;

    const onResize = () => {
      try {
        fitAddon.fit();
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows })
          );
        }
      } catch {
        // Ignore fit while hidden
      }
    };
    window.addEventListener('resize', onResize);

    return () => {
      window.removeEventListener('resize', onResize);
      wsRef.current?.close();
      term.dispose();
    };
  }, []);

  useEffect(() => {
    if (!workspaceId || !termRef.current) return;
    const term = termRef.current;

    wsRef.current?.close();
    setStatus('connecting');
    const ws = new WebSocket(
      getWsUrl(
        `/ws/pty?workspaceId=${encodeURIComponent(workspaceId)}&cols=${term.cols}&rows=${term.rows}`
      )
    );
    wsRef.current = ws;

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    ws.onopen = () => {
      setStatus('connecting');
      setTimeout(() => {
        try {
          fitRef.current?.fit();
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        } catch {
          // Ignore hidden fit
        }
      }, 50);
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'ready') {
          setStatus('connected');
        } else if (msg.type === 'output') {
          term.write(msg.data);
        } else if (msg.type === 'exit') {
          term.writeln(`\r\n[session exited with code ${msg.exitCode}]`);
          setStatus('disconnected');
        } else if (msg.type === 'error') {
          term.writeln(`\r\n\x1b[1;31m[error] ${msg.error}\x1b[0m`);
          setStatus('error');
        }
      } catch {
        term.write(event.data);
      }
    };

    ws.onclose = () => setStatus('disconnected');
    ws.onerror = () => setStatus('error');

    return () => {
      dataDisposable.dispose();
      ws.close();
    };
  }, [workspaceId, reconnectTick]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = TERM_THEMES[theme] || TERM_THEMES.dark;
    }
  }, [theme]);

  useEffect(() => {
    if (visible) {
      setTimeout(() => {
        try {
          fitRef.current?.fit();
          termRef.current?.focus();
          if (wsRef.current?.readyState === WebSocket.OPEN && termRef.current) {
            wsRef.current.send(
              JSON.stringify({
                type: 'resize',
                cols: termRef.current.cols,
                rows: termRef.current.rows,
              })
            );
          }
        } catch {
          // Ignore fit errors
        }
      }, 40);
    }
  }, [visible]);

  return (
    <div style={{ display: visible ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
      <div className="output-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className={`badge ${status === 'connected' ? 'running' : ''}`}>
            PTY (/bin/bash): {status}
          </span>
          <span style={{ fontSize: 11, color: '#f59e0b' }}>
            Network disabled (npm/pip install won&apos;t work). Files created in terminal are NOT saved to MongoDB.
          </span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            className="icon-btn"
            title="Clear terminal"
            onClick={() => termRef.current?.clear()}
          >
            <Trash2 size={13} />
          </button>
          <button
            className="icon-btn"
            title="Reconnect PTY session"
            onClick={() => setReconnectTick((n) => n + 1)}
          >
            <RefreshCw size={13} />
          </button>
        </div>
      </div>
      <div ref={containerRef} style={{ flex: 1, minHeight: 0, padding: 4 }} />
    </div>
  );
}

/**
 * Multi-terminal manager supporting up to MAX_TERMINALS concurrent /ws/pty sessions
 * per workspace, with tab switching and clean per-tab disconnect cleanup.
 */
export function MultiTerminalPane({ workspaceId, visible, theme = 'dark' }) {
  const nextIdRef = useRef(2);
  const [tabs, setTabs] = useState([{ id: 1, label: 'Terminal 1' }]);
  const [activeId, setActiveId] = useState(1);

  useEffect(() => {
    nextIdRef.current = 2;
    setTabs([{ id: 1, label: 'Terminal 1' }]);
    setActiveId(1);
  }, [workspaceId]);

  const handleAddTerminal = () => {
    if (tabs.length >= MAX_TERMINALS) return;
    const id = nextIdRef.current++;
    setTabs((prev) => [...prev, { id, label: `Terminal ${id}` }]);
    setActiveId(id);
  };

  const handleCloseTerminal = (id) => {
    setTabs((prev) => {
      if (prev.length <= 1) return prev;
      const filtered = prev.filter((t) => t.id !== id);
      if (activeId === id) {
        setActiveId(filtered[filtered.length - 1].id);
      }
      return filtered;
    });
  };

  return (
    <div style={{ display: visible ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
      <div
        className="output-toolbar"
        style={{ borderBottom: '1px solid #21262d', padding: '4px 10px', gap: 6, justifyContent: 'flex-start' }}
      >
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`output-tab ${tab.id === activeId ? 'active' : ''}`}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 8px',
              borderRadius: 4,
              cursor: 'pointer',
              background: tab.id === activeId ? '#1f2937' : 'transparent',
            }}
            onClick={() => setActiveId(tab.id)}
          >
            <span>{tab.label}</span>
            {tabs.length > 1 && (
              <button
                className="icon-btn"
                title={`Close ${tab.label}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleCloseTerminal(tab.id);
                }}
              >
                <X size={12} />
              </button>
            )}
          </div>
        ))}
        <button
          className="icon-btn"
          title="New Terminal"
          disabled={tabs.length >= MAX_TERMINALS}
          onClick={handleAddTerminal}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}
        >
          <Plus size={13} /> New Terminal
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {tabs.map((tab) => (
          <TerminalPane
            key={`${workspaceId || 'none'}-${tab.id}`}
            workspaceId={workspaceId}
            visible={visible && tab.id === activeId}
            theme={theme}
          />
        ))}
      </div>
    </div>
  );
}
