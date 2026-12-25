import React, { useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  AlertTriangle,
  Cpu,
  FilePlus2,
  FolderPlus,
  Play,
  Plus,
  Save,
  ShieldCheck,
  Square,
  Terminal,
  Users,
  Zap,
} from 'lucide-react';
import { api } from './api/client.js';
import { VirtualizedFileTree } from './components/VirtualizedFileTree.jsx';
import { EditorTabs } from './components/EditorTabs.jsx';
import { TerminalPane } from './components/TerminalPane.jsx';
import { SecurityAuditModal } from './components/SecurityAuditModal.jsx';
import { LspClient, getWsUrl } from './services/lspClient.js';
import { YjsCollabClient } from './services/yjsClient.js';
import { runOfflineFallback } from './services/wasmRunner.js';

export default function App() {
  const [templates, setTemplates] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [activeWorkspace, setActiveWorkspace] = useState(null);
  const [files, setFiles] = useState([]);
  const [openTabPaths, setOpenTabPaths] = useState([]);
  const [activeFilePath, setActiveFilePath] = useState(null);
  const [dirtyContents, setDirtyContents] = useState(new Map());

  // Output / Terminal / Diagnostics bottom panel
  const [panelTab, setPanelTab] = useState('output');
  const [execMode, setExecMode] = useState('stream'); // 'stream' | 'container' | 'wasm'
  const [output, setOutput] = useState('Ready. Select a workspace and click Run.');
  const [lastLatency, setLastLatency] = useState(null);
  const [isRunning, setIsRunning] = useState(false);

  // LSP intelligence
  const [lspStatus, setLspStatus] = useState('disconnected');
  const [diagnostics, setDiagnostics] = useState([]);
  const monacoRef = useRef(null);
  const editorRef = useRef(null);
  const lspRef = useRef(null);
  const providersRef = useRef([]);

  // Yjs CRDT pair programming
  const [collabEnabled, setCollabEnabled] = useState(false);
  const [collabStatus, setCollabStatus] = useState('disconnected');
  const [peers, setPeers] = useState([]);
  const yjsRef = useRef(null);

  // Workspace creation modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsTemplate, setNewWsTemplate] = useState('node-22');

  // Security Audit modal
  const [showAuditModal, setShowAuditModal] = useState(false);
  const [auditReport, setAuditReport] = useState(null);
  const [auditLoading, setAuditLoading] = useState(false);

  // Initial load of templates & workspaces
  useEffect(() => {
    (async () => {
      try {
        const [tplData, wsData] = await Promise.all([
          api.listTemplates(),
          api.listWorkspaces(),
        ]);
        setTemplates(tplData.templates || []);
        setWorkspaces(wsData.workspaces || []);

        if (wsData.workspaces?.length > 0) {
          await selectWorkspace(wsData.workspaces[0]._id);
        } else {
          const created = await api.createWorkspace({
            name: 'starter-node-sandbox',
            templateSlug: 'node-22',
          });
          setWorkspaces([created.workspace]);
          applyWorkspaceLoad(created.workspace, created.files);
        }
      } catch (err) {
        setOutput(`Backend offline (${err.message}). You can still use Offline WASM mode!`);
        setExecMode('wasm');
      }
    })();
  }, []);

  const applyWorkspaceLoad = (workspace, fileList) => {
    setActiveWorkspace(workspace);
    setFiles(fileList);
    setDirtyContents(new Map());
    const firstFile = fileList.find((f) => f.type === 'file');
    if (firstFile) {
      setOpenTabPaths([firstFile.path]);
      setActiveFilePath(firstFile.path);
    } else {
      setOpenTabPaths([]);
      setActiveFilePath(null);
    }
  };

  const selectWorkspace = async (workspaceId) => {
    const data = await api.getWorkspace(workspaceId);
    applyWorkspaceLoad(data.workspace, data.files);
  };

  const handleCreateWorkspace = async (e) => {
    e.preventDefault();
    if (!newWsName.trim()) return;
    const created = await api.createWorkspace({
      name: newWsName.trim(),
      templateSlug: newWsTemplate,
    });
    setWorkspaces((prev) => [created.workspace, ...prev]);
    applyWorkspaceLoad(created.workspace, created.files);
    setNewWsName('');
    setShowNewModal(false);
  };

  const fileMap = useMemo(() => {
    const m = new Map();
    for (const f of files) m.set(f.path, f);
    return m;
  }, [files]);

  const openTabs = useMemo(
    () => openTabPaths.map((p) => fileMap.get(p)).filter(Boolean),
    [openTabPaths, fileMap]
  );

  const activeFile = activeFilePath ? fileMap.get(activeFilePath) : null;
  const activeEditorValue = activeFile
    ? dirtyContents.has(activeFile.path)
      ? dirtyContents.get(activeFile.path)
      : activeFile.content
    : '';

  // Connect LSP proxy whenever active file language changes
  useEffect(() => {
    if (!activeFile) return;
    const uri = `file://${activeFile.path}`;

    const client = new LspClient({
      language: activeFile.language,
      onStatus: setLspStatus,
      onDiagnostics: (_diagUri, diags) => {
        setDiagnostics(diags);
        const monaco = monacoRef.current;
        const model = editorRef.current?.getModel();
        if (monaco && model) {
          monaco.editor.setModelMarkers(
            model,
            'cloudide-lsp',
            diags.map((d) => ({
              startLineNumber: d.range.start.line + 1,
              startColumn: d.range.start.character + 1,
              endLineNumber: d.range.end.line + 1,
              endColumn: Math.max(d.range.end.character + 1, d.range.start.character + 2),
              message: d.message,
              source: d.source,
              severity:
                d.severity === 1
                  ? monaco.MarkerSeverity.Error
                  : d.severity === 2
                  ? monaco.MarkerSeverity.Warning
                  : monaco.MarkerSeverity.Info,
            }))
          );
        }
      },
    });
    client.connect();
    lspRef.current = client;

    // Send initial document once socket opens
    const openTimer = setTimeout(() => {
      client.didOpen(uri, activeFile.language, activeEditorValue);
    }, 150);

    return () => {
      clearTimeout(openTimer);
      client.disconnect();
      lspRef.current = null;
    };
  }, [activeFile?.path, activeFile?.language]);

  // Connect / disconnect Yjs CRDT collaboration room
  useEffect(() => {
    if (!collabEnabled || !activeWorkspace || !activeFile) {
      yjsRef.current?.destroy();
      yjsRef.current = null;
      setPeers([]);
      setCollabStatus('disconnected');
      return;
    }

    const room = `${activeWorkspace._id}:${activeFile.path}`;
    const yjsClient = new YjsCollabClient({
      room,
      initialContent: activeEditorValue,
      onStatus: setCollabStatus,
      onPeersChange: setPeers,
      onRemoteChange: (syncedText) => {
        setDirtyContents((prev) => {
          const next = new Map(prev);
          next.set(activeFile.path, syncedText);
          return next;
        });
        lspRef.current?.didChange(`file://${activeFile.path}`, syncedText);
      },
    });
    yjsClient.connect();
    yjsRef.current = yjsClient;

    return () => {
      yjsClient.destroy();
      yjsRef.current = null;
    };
  }, [collabEnabled, activeWorkspace?._id, activeFile?.path]);

  // Register Monaco completion & hover providers linked to LSP proxy
  const handleEditorMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;

    for (const d of providersRef.current) d.dispose();
    providersRef.current = [];

    const langs = ['javascript', 'typescript', 'python', 'cpp', 'json', 'shell'];
    for (const lang of langs) {
      providersRef.current.push(
        monaco.languages.registerCompletionItemProvider(lang, {
          triggerCharacters: ['.', ':', '<', '"'],
          provideCompletionItems: async (model, position) => {
            if (!lspRef.current?.connected) return { suggestions: [] };
            const items = await lspRef.current.complete(
              model.uri.toString(),
              position.lineNumber - 1,
              position.column - 1
            );
            return {
              suggestions: items.map((item) => ({
                label: item.label,
                kind: item.kind || monaco.languages.CompletionItemKind.Keyword,
                detail: item.detail,
                insertText: item.insertText || item.label,
              })),
            };
          },
        })
      );

      providersRef.current.push(
        monaco.languages.registerHoverProvider(lang, {
          provideHover: async (model, position) => {
            if (!lspRef.current?.connected) return null;
            const res = await lspRef.current.hover(
              model.uri.toString(),
              position.lineNumber - 1,
              position.column - 1
            );
            if (!res?.contents) return null;
            return {
              contents: [{ value: res.contents.value }],
            };
          },
        })
      );
    }
  };

  const handleSelectFile = (node) => {
    if (node.type !== 'file') return;
    if (!openTabPaths.includes(node.path)) {
      setOpenTabPaths((prev) => [...prev, node.path]);
    }
    setActiveFilePath(node.path);
  };

  const handleCloseTab = (filePath) => {
    setOpenTabPaths((prev) => {
      const next = prev.filter((p) => p !== filePath);
      if (activeFilePath === filePath) {
        setActiveFilePath(next.length > 0 ? next[next.length - 1] : null);
      }
      return next;
    });
  };

  const handleEditorChange = (val) => {
    if (!activeFile) return;
    const text = val ?? '';
    setDirtyContents((prev) => {
      const next = new Map(prev);
      next.set(activeFile.path, text);
      return next;
    });
    lspRef.current?.didChange(`file://${activeFile.path}`, text);
    if (collabEnabled && yjsRef.current) {
      yjsRef.current.applyLocalChange(text);
    }
  };

  const handleSaveFile = async () => {
    if (!activeWorkspace || !activeFile) return;
    const content = dirtyContents.has(activeFile.path)
      ? dirtyContents.get(activeFile.path)
      : activeFile.content;

    const { file } = await api.upsertFile(activeWorkspace._id, {
      path: activeFile.path,
      type: 'file',
      content,
    });

    setFiles((prev) => prev.map((f) => (f.path === file.path ? file : f)));
    setDirtyContents((prev) => {
      const next = new Map(prev);
      next.delete(file.path);
      return next;
    });
    setOutput((prev) => `${prev}\n[saved] ${file.path}`);
  };

  const handleCreateNode = async (type) => {
    if (!activeWorkspace) return;
    const raw = window.prompt(
      type === 'directory'
        ? 'New folder path (e.g. /src/utils):'
        : 'New file path (e.g. /src/app.js):'
    );
    if (!raw) return;
    await api.upsertFile(activeWorkspace._id, { path: raw, type, content: '' });
    const data = await api.getWorkspace(activeWorkspace._id);
    setFiles(data.files);
    if (type === 'file') {
      const created = data.files.find((f) => f.path === (raw.startsWith('/') ? raw : `/${raw}`));
      if (created) handleSelectFile(created);
    }
  };

  const handleDeleteNode = async (nodePath) => {
    if (!activeWorkspace) return;
    await api.deleteFile(activeWorkspace._id, nodePath);
    const data = await api.getWorkspace(activeWorkspace._id);
    setFiles(data.files);
    setOpenTabPaths((prev) => prev.filter((p) => p !== nodePath && !p.startsWith(`${nodePath}/`)));
    if (activeFilePath === nodePath) setActiveFilePath(null);
  };

  // Run using selected execution engine: Fast Stream (/ws/exec), Container (/run), or Offline WASM
  const handleRun = async () => {
    setPanelTab('output');
    setIsRunning(true);
    setLastLatency(null);

    try {
      // 1. Offline WebAssembly / Web Worker fallback
      if (execMode === 'wasm') {
        setOutput('Executing locally in Offline WebAssembly / Worker...');
        const res = await runOfflineFallback({
          language: activeFile?.language || 'javascript',
          code: activeEditorValue,
        });
        setLastLatency(`${res.totalMs}ms (${res.engine})`);
        const text = [
          `[${res.engine}] exit=${res.exitCode} | ${res.totalMs}ms`,
          res.stdout || '',
          res.stderr ? `[stderr]\n${res.stderr}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        setOutput(text);
        return;
      }

      if (!activeWorkspace) return;
      if (activeFile && dirtyContents.has(activeFile.path)) {
        await handleSaveFile();
      }

      // 2. Sub-second WebSocket incremental streaming runner (/ws/exec)
      if (execMode === 'stream' && activeFile) {
        setOutput(`[stream] Running ${activeFile.path} (${activeFile.language})...\n`);
        await new Promise((resolve) => {
          const ws = new WebSocket(getWsUrl('/ws/exec'));
          ws.onopen = () => {
            ws.send(
              JSON.stringify({
                type: 'run',
                requestId: Date.now(),
                language: activeFile.language,
                code: activeEditorValue,
              })
            );
          };
          ws.onmessage = (event) => {
            const msg = JSON.parse(event.data);
            if (msg.type === 'chunk') {
              setOutput((prev) => prev + msg.data);
            } else if (msg.type === 'done') {
              const r = msg.result;
              setLastLatency(`${r.totalMs}ms (compile ${r.compileMs}ms · exec ${r.execMs}ms)`);
              setOutput(
                (prev) =>
                  `${prev}\n[${r.engine}] exit=${r.exitCode} | total=${r.totalMs}ms`
              );
              ws.close();
              resolve();
            } else if (msg.type === 'error') {
              setOutput((prev) => `${prev}\n[error] ${msg.error}`);
              ws.close();
              resolve();
            }
          };
          ws.onerror = () => {
            setOutput((prev) => `${prev}\n[stream error] WebSocket failed; falling back to REST runner.`);
            resolve();
          };
        });
        return;
      }

      // 3. Full ephemeral sandbox container execution
      setOutput('Provisioning sandbox container and executing...');
      const { result } = await api.runCommand(activeWorkspace._id);
      const updated = await api.getWorkspace(activeWorkspace._id);
      setActiveWorkspace(updated.workspace);
      setLastLatency(`${result.durationMs}ms (${result.mode})`);
      const formatted = [
        `$ ${updated.workspace.templateSlug} (${result.mode}) | exit=${result.exitCode} | ${result.durationMs}ms`,
        result.stdout ? result.stdout.trimEnd() : '',
        result.stderr ? `[stderr]\n${result.stderr.trimEnd()}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      setOutput(formatted);
    } catch (err) {
      setOutput(`Execution error: ${err.message}`);
    } finally {
      setIsRunning(false);
    }
  };

  const handleStopContainer = async () => {
    if (!activeWorkspace) return;
    const { workspace } = await api.stopContainer(activeWorkspace._id);
    setActiveWorkspace(workspace);
    setOutput((prev) => `${prev}\n[sandbox] Container stopped.`);
  };

  const handleOpenSecurityAudit = async () => {
    setShowAuditModal(true);
    setAuditLoading(true);
    try {
      const report = await api.runSecurityAudit();
      setAuditReport(report);
    } catch (err) {
      setAuditReport({ status: 'FAIL', passed: 0, total: 1, score: 0, checks: [{ id: 'ERR', category: 'API', title: 'Audit request failed', status: 'FAIL', detail: err.message }] });
    } finally {
      setAuditLoading(false);
    }
  };

  const dirtySet = useMemo(() => new Set(dirtyContents.keys()), [dirtyContents]);

  return (
    <div className="ide-shell">
      <header className="ide-topbar">
        <div className="brand">
          <Cpu size={18} color="#3b82f6" />
          <span>NimbusIDE</span>
          {activeWorkspace && (
            <span className={`badge ${activeWorkspace.status === 'running' ? 'running' : ''}`}>
              {activeWorkspace.status} ({activeWorkspace.containerMode})
            </span>
          )}
          <span className={`badge ${lspStatus === 'connected' ? 'running' : ''}`}>
            LSP: {lspStatus}
          </span>
        </div>

        <div className="topbar-controls">
          <select
            className="select-input"
            value={activeWorkspace?._id || ''}
            onChange={(e) => selectWorkspace(e.target.value)}
            title="Active workspace"
          >
            {workspaces.map((ws) => (
              <option key={ws._id} value={ws._id}>
                {ws.name} ({ws.templateSlug})
              </option>
            ))}
          </select>

          <button className="btn" onClick={() => setShowNewModal(true)}>
            <Plus size={14} /> New
          </button>

          <button
            className={`btn ${collabEnabled ? 'btn-collab-active' : ''}`}
            onClick={() => setCollabEnabled((v) => !v)}
            title="Toggle real-time Yjs CRDT pair programming"
          >
            <Users size={14} />
            {collabEnabled ? `Live (${peers.length || 1})` : 'Pair'}
            {collabEnabled && peers.length > 0 && (
              <span className="peer-pills">
                {peers.slice(0, 4).map((p) => (
                  <span
                    key={p.clientId}
                    className="peer-dot"
                    style={{ background: p.color }}
                    title={p.name}
                  />
                ))}
              </span>
            )}
          </button>

          <button className="btn" onClick={handleOpenSecurityAudit} title="Run security audit">
            <ShieldCheck size={14} /> Audit
          </button>

          <select
            className="select-input"
            value={execMode}
            onChange={(e) => setExecMode(e.target.value)}
            title="Execution engine"
          >
            <option value="stream">Fast Runner (WS Stream)</option>
            <option value="container">Sandbox Container</option>
            <option value="wasm">Offline WASM / Worker</option>
          </select>

          <button
            className="btn"
            onClick={handleSaveFile}
            disabled={!activeFile || !dirtySet.has(activeFile.path)}
          >
            <Save size={14} /> Save
          </button>

          <button
            className="btn btn-success"
            onClick={handleRun}
            disabled={isRunning || (!activeWorkspace && execMode !== 'wasm')}
          >
            {execMode === 'wasm' ? <Zap size={14} /> : <Play size={14} />}
            {isRunning ? 'Running...' : 'Run'}
          </button>

          {activeWorkspace?.status === 'running' && (
            <button className="btn" onClick={handleStopContainer}>
              <Square size={14} /> Stop
            </button>
          )}
        </div>
      </header>

      <main className="ide-main">
        <aside className="sidebar">
          <div className="sidebar-header">
            <span>Explorer</span>
            <div className="sidebar-actions">
              <button
                className="icon-btn"
                title="New File"
                onClick={() => handleCreateNode('file')}
              >
                <FilePlus2 size={15} />
              </button>
              <button
                className="icon-btn"
                title="New Folder"
                onClick={() => handleCreateNode('directory')}
              >
                <FolderPlus size={15} />
              </button>
            </div>
          </div>

          <VirtualizedFileTree
            files={files}
            activeFilePath={activeFilePath}
            onSelectFile={handleSelectFile}
            onDeleteNode={handleDeleteNode}
          />
        </aside>

        <section className="workspace-area">
          <EditorTabs
            openTabs={openTabs}
            activePath={activeFilePath}
            dirtyPaths={dirtySet}
            onSelect={setActiveFilePath}
            onClose={handleCloseTab}
          />

          <div className="editor-container">
            {activeFile ? (
              <Editor
                height="100%"
                theme="vs-dark"
                path={activeFile.path}
                language={activeFile.language}
                value={activeEditorValue}
                onChange={handleEditorChange}
                onMount={handleEditorMount}
                options={{
                  minimap: { enabled: false },
                  fontSize: 14,
                  fontLigatures: true,
                  automaticLayout: true,
                  tabSize: 2,
                  scrollBeyondLastLine: false,
                }}
              />
            ) : (
              <div className="empty-editor">
                <p>Select a file from the Explorer to start editing</p>
              </div>
            )}
          </div>

          <div className="output-panel">
            <div className="output-header">
              <div className="output-tabs">
                <button
                  className={`output-tab ${panelTab === 'output' ? 'active' : ''}`}
                  onClick={() => setPanelTab('output')}
                >
                  <Zap size={13} /> Output
                </button>
                <button
                  className={`output-tab ${panelTab === 'terminal' ? 'active' : ''}`}
                  onClick={() => setPanelTab('terminal')}
                >
                  <Terminal size={13} /> Terminal (xterm.js)
                </button>
                <button
                  className={`output-tab ${panelTab === 'diagnostics' ? 'active' : ''}`}
                  onClick={() => setPanelTab('diagnostics')}
                >
                  <AlertTriangle size={13} /> Problems ({diagnostics.length})
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {collabEnabled && (
                  <span className={`badge ${collabStatus === 'connected' ? 'running' : ''}`}>
                    CRDT: {collabStatus}
                  </span>
                )}
                {lastLatency && <span className="badge">{lastLatency}</span>}
                {panelTab === 'output' && (
                  <button className="icon-btn" onClick={() => setOutput('')}>
                    Clear
                  </button>
                )}
              </div>
            </div>

            {panelTab === 'output' && <pre className="output-body">{output}</pre>}

            <TerminalPane
              workspaceId={activeWorkspace?._id}
              visible={panelTab === 'terminal'}
            />

            {panelTab === 'diagnostics' && (
              <div className="diag-list">
                {diagnostics.length === 0 ? (
                  <div style={{ color: 'var(--text-muted)' }}>
                    No LSP diagnostics reported for {activeFile?.path || 'active file'}.
                  </div>
                ) : (
                  diagnostics.map((d, i) => (
                    <div key={i} className="diag-item">
                      <span>{d.message}</span>
                      <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                        Ln {d.range.start.line + 1}:{d.range.start.character + 1} · {d.source}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </section>
      </main>

      {showNewModal && (
        <div className="modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateWorkspace}
          >
            <h3>Create Cloud Workspace</h3>
            <input
              className="text-input"
              placeholder="Workspace name (e.g. api-service)"
              value={newWsName}
              onChange={(e) => setNewWsName(e.target.value)}
              autoFocus
            />
            <select
              className="select-input"
              value={newWsTemplate}
              onChange={(e) => setNewWsTemplate(e.target.value)}
            >
              {templates.map((t) => (
                <option key={t.slug} value={t.slug}>
                  {t.name} — {t.dockerImage}
                </option>
              ))}
            </select>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setShowNewModal(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary">
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {showAuditModal && (
        <SecurityAuditModal
          report={auditReport}
          loading={auditLoading}
          onClose={() => setShowAuditModal(false)}
        />
      )}
    </div>
  );
}
