import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { RefreshCw, Trash2 } from 'lucide-react';
import { getWsUrl } from '../services/lspClient.js';

/**
 * Interactive Browser Terminal powered by xterm.js + WebSocket PTY multiplexing (/ws/pty).
 * Streams bidirectional stdin/stdout/stderr and resize events.
 */
export function TerminalPane({ workspaceId, visible }) {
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
      theme: {
        background: '#0d1117',
        foreground: '#e6edf3',
        cursor: '#3b82f6',
        selectionBackground: '#264f78',
      },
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
      setStatus('connected');
      setTimeout(() => {
        try {
          fitRef.current?.fit();
        } catch {
          // Ignore hidden fit
        }
      }, 50);
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'output') {
          term.write(msg.data);
        } else if (msg.type === 'exit') {
          term.writeln(`\r\n[session exited with code ${msg.exitCode}]`);
          setStatus('disconnected');
        } else if (msg.type === 'error') {
          term.writeln(`\r\n\x1b[1;31m[error] ${msg.error}\x1b[0m`);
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
    if (visible) {
      setTimeout(() => {
        try {
          fitRef.current?.fit();
          termRef.current?.focus();
        } catch {
          // Ignore fit errors
        }
      }, 40);
    }
  }, [visible]);

  return (
    <div style={{ display: visible ? 'flex' : 'none', flexDirection: 'column', height: '100%' }}>
      <div className="output-toolbar">
        <span className={`badge ${status === 'connected' ? 'running' : ''}`}>PTY: {status}</span>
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
