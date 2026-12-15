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
  Square,
  Terminal,
  Users,
} from 'lucide-react';
import { api } from './api/client.js';
import { VirtualizedFileTree } from './components/VirtualizedFileTree.jsx';
import { EditorTabs } from './components/EditorTabs.jsx';
import { TerminalPane } from './components/TerminalPane.jsx';
import { LspClient } from './services/lspClient.js';
import { YjsCollabClient } from './services/yjsClient.js';
import { preloadOfflineRunner, runOfflineInBrowser } from './services/offlineRunner.js';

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
  const [output, setOutput] = useState('Ready. Select a .js, .mjs, .cjs, .py, or package.json file and click Run.');
  const [runStderr, setRunStderr] = useState('');
  const [runExitCode, setRunExitCode] = useState(null);
  const [isRunning, setIsRunning] = useState(false);
  const [lastLatency, setLastLatency] = useState(null);
  const didInitRef = useRef(false);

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
  const [saveState, setSaveState] = useState({ state: 'idle', error: null });
  const yjsRef = useRef(null);

  // Workspace creation modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsTemplate, setNewWsTemplate] = useState('node-22');

  // Preload esbuild-wasm once on page mount so offline runs work even if backend stops later
  useEffect(() => {
    preloadOfflineRunner().catch((err) => {
      console.error('[offline-runner] Failed to preload esbuild-wasm:', err);
    });
  }, []);

  // Initial load of templates & workspaces (guarded against React StrictMode double-mount)
  useEffect(() => {
    if (didInitRef.current) return;
    didInitRef.current = true;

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
          await startWorkspaceContainer(created.workspace._id);
        }
      } catch (err) {
        setOutput(`Backend unavailable: ${err.message}`);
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

  const startWorkspaceContainer = async (workspaceId) => {
    try {
      const started = await api.startContainer(workspaceId);
      setActiveWorkspace(started.workspace);
      setWorkspaces((prev) =>
        prev.map((w) => (w._id === started.workspace._id ? started.workspace : w))
      );
      setOutput(
        `[docker] Container running (${started.environment.containerId.slice(0, 12)}). Network is disabled (npm install / pip install won't work).`
      );
    } catch (err) {
      setOutput(`[docker error] ${err.message}`);
    }
  };

  const selectWorkspace = async (workspaceId) => {
    const data = await api.getWorkspace(workspaceId);
    applyWorkspaceLoad(data.workspace, data.files);
    await startWorkspaceContainer(workspaceId);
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
    await startWorkspaceContainer(created.workspace._id);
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

  const toLspUri = (filePath) => `file:///workspace${filePath.startsWith('/') ? filePath : `/${filePath}`}`;

  // Connect real containerized LSP proxy whenever workspace or active file language changes
  useEffect(() => {
    if (!activeWorkspace || !activeFile) return;
    const uri = toLspUri(activeFile.path);
    const currentText = dirtyContents.has(activeFile.path)
      ? dirtyContents.get(activeFile.path)
      : activeFile.content;

    const client = new LspClient({
      workspaceId: activeWorkspace._id,
      language: activeFile.language,
      onStatus: setLspStatus,
      onOpen: () => {
        client.didOpen(uri, activeFile.language, currentText);
      },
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

    return () => {
      client.didClose(uri);
      client.disconnect();
      if (lspRef.current === client) lspRef.current = null;
    };
  }, [activeWorkspace?._id, activeFile?.path, activeFile?.language]);

  // Connect Yjs CRDT collaboration bound directly to Monaco via `y-monaco`.
  // Destroys old binding cleanly when switching files without losing unsaved edits.
  useEffect(() => {
    if (!collabEnabled || !activeWorkspace || !activeFile || !editorRef.current) {
      if (yjsRef.current) {
        yjsRef.current.destroy();
        yjsRef.current = null;
      }
      setPeers([]);
      setCollabStatus('disconnected');
      return;
    }

    const filePathAtMount = activeFile.path;
    const yjsClient = new YjsCollabClient({
      workspaceId: activeWorkspace._id,
      filePath: filePathAtMount,
      editor: editorRef.current,
      onStatus: setCollabStatus,
      onPeersChange: setPeers,
      onSaveState: (next) => setSaveState(next),
      onFileControl: (ctrl) => {
        if (ctrl.type === 'deleted') {
          setOpenTabPaths((prev) => prev.filter((p) => p !== ctrl.path));
          setFiles((prev) => prev.filter((f) => f.path !== ctrl.path));
          setActiveFilePath((prev) => (prev === ctrl.path ? null : prev));
          setSaveState({ state: 'error', error: `File ${ctrl.path} was deleted.` });
        } else if (ctrl.type === 'renamed') {
          setOpenTabPaths((prev) => prev.map((p) => (p === ctrl.oldPath ? ctrl.newPath : p)));
          setFiles((prev) =>
            prev.map((f) =>
              f.path === ctrl.oldPath ? { ...f, path: ctrl.newPath, name: ctrl.newPath.split('/').pop() } : f
            )
          );
          setActiveFilePath((prev) => (prev === ctrl.oldPath ? ctrl.newPath : prev));
        }
      },
      onTextChange: (syncedText) => {
        lspRef.current?.didChange(toLspUri(filePathAtMount), syncedText);
      },
    });
    yjsClient.connect();
    yjsRef.current = yjsClient;

    return () => {
      const latestText = yjsClient.destroy();
      yjsRef.current = null;
      // Preserve unsaved edits in dirtyContents when switching files/tabs
      if (typeof latestText === 'string' && latestText !== activeFile.content) {
        setDirtyContents((prev) => {
          const next = new Map(prev);
          next.set(filePathAtMount, latestText);
          return next;
        });
      }
    };
  }, [collabEnabled, activeWorkspace?._id, activeFile?.path]);

  // Register Monaco completion & hover providers linked ONLY to the real LSP container.
  // Disable Monaco's built-in JS/TS completion, hover, and diagnostics.
  const handleEditorMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    const model = editor.getModel();
    if (model) {
      model.setEOL(monaco.editor.EndOfLineSequence.LF);
    }

    const disabledModeConfig = {
      completionItems: false,
      hovers: false,
      documentSymbols: false,
      definitions: false,
      references: false,
      documentHighlights: false,
      rename: false,
      diagnostics: false,
      documentRangeFormattingEdits: false,
      signatureHelp: false,
      onTypeFormattingEdits: false,
      codeActions: false,
      inlayHints: false,
    };
    const disabledDiagOptions = {
      noSemanticValidation: true,
      noSyntaxValidation: true,
      noSuggestionDiagnostics: true,
    };

    if (monaco.languages?.typescript) {
      monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions(disabledDiagOptions);
      monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions(disabledDiagOptions);
      monaco.languages.typescript.javascriptDefaults.setModeConfiguration(disabledModeConfig);
      monaco.languages.typescript.typescriptDefaults.setModeConfiguration(disabledModeConfig);
    }

    for (const d of providersRef.current) d.dispose();
    providersRef.current = [];

    const langs = ['javascript', 'typescript', 'python'];
    for (const lang of langs) {
      providersRef.current.push(
        monaco.languages.registerCompletionItemProvider(lang, {
          triggerCharacters: ['.', ':', '<', '"', "'", '/'],
          provideCompletionItems: async (_model, position) => {
            if (!lspRef.current?.connected || !activeFilePath) return { suggestions: [] };
            const items = await lspRef.current.complete(
              toLspUri(activeFilePath),
              position.lineNumber - 1,
              position.column - 1
            );
            return {
              suggestions: items.map((item) => ({
                label: item.label,
                kind: item.kind || monaco.languages.CompletionItemKind.Text,
                detail: item.detail,
                insertText: item.insertText || item.label,
              })),
            };
          },
        })
      );

      providersRef.current.push(
        monaco.languages.registerHoverProvider(lang, {
          provideHover: async (_model, position) => {
            if (!lspRef.current?.connected || !activeFilePath) return null;
            const res = await lspRef.current.hover(
              toLspUri(activeFilePath),
              position.lineNumber - 1,
              position.column - 1
            );
            if (!res?.contents) return null;
            const value = Array.isArray(res.contents)
              ? res.contents.map((c) => (typeof c === 'string' ? c : c.value)).join('\n\n')
              : typeof res.contents === 'string'
              ? res.contents
              : res.contents.value || '';
            return value ? { contents: [{ value }] } : null;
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
    lspRef.current?.didClose(toLspUri(filePath));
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
    // In collab mode, MonacoBinding owns the model and Yjs syncs edits & LSP updates.
    if (collabEnabled && yjsRef.current) return;
    const text = (val ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    setDirtyContents((prev) => {
      const next = new Map(prev);
      next.set(activeFile.path, text);
      return next;
    });
    setSaveState({ state: 'idle', error: null });
    lspRef.current?.didChange(toLspUri(activeFile.path), text);
  };

  const handleSaveFile = async () => {
    if (!activeWorkspace || !activeFile) return;
    const content = (
      collabEnabled && yjsRef.current
        ? yjsRef.current.yText.toString()
        : dirtyContents.has(activeFile.path)
        ? dirtyContents.get(activeFile.path)
        : activeFile.content
    )
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    setSaveState({ state: 'saving', error: null });
    try {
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
      setSaveState({ state: 'saved', error: null });
      setOutput((prev) => `${prev}\n[saved] ${file.path}`);
    } catch (err) {
      // Never show "saved" when save failed (size limit, symlink, DB error)
      setSaveState({ state: 'error', error: err.message });
      setRunStderr(`[save failed] ${err.message}`);
      setPanelTab('output');
    }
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

  const handleRun = async () => {
    if (!activeWorkspace || !activeFile) return;
    setPanelTab('output');
    setIsRunning(true);
    setOutput('');
    setRunStderr('');
    setRunExitCode(null);
    setLastLatency(null);

    try {
      if (dirtyContents.has(activeFile.path)) {
        await handleSaveFile();
      }
      await api.runFileStream(activeWorkspace._id, activeFile.path, (ev) => {
        if (ev.type === 'stdout') {
          setOutput((prev) => prev + ev.data);
        } else if (ev.type === 'stderr') {
          setRunStderr((prev) => prev + ev.data);
        } else if (ev.type === 'done') {
          setRunExitCode(ev.exitCode);
          const flags = [
            ev.timedOut ? 'TIMED OUT' : '',
            ev.outputLimitExceeded ? 'OUTPUT LIMIT' : '',
          ]
            .filter(Boolean)
            .join(', ');
          setLastLatency(`${ev.durationMs}ms · exit=${ev.exitCode}${flags ? ` (${flags})` : ''}`);
        } else if (ev.type === 'error') {
          setRunStderr((prev) => `${prev}${prev ? '\n' : ''}${ev.error}`);
        }
      });
    } catch (err) {
      setRunStderr(err.message);
    } finally {
      setIsRunning(false);
    }
  };

  const handleRunOffline = async () => {
    if (!activeFile) return;
    setPanelTab('output');
    setIsRunning(true);
    setOutput('');
    setRunStderr('');
    setRunExitCode(null);
    setLastLatency(null);

    try {
      // Build snapshot using the LATEST editor contents (saved + dirty + active Yjs buffer)
      const latestFiles = files
        .filter((f) => f.type === 'file')
        .map((f) => {
          if (f.path === activeFile.path && collabEnabled && yjsRef.current) {
            return { ...f, content: yjsRef.current.yText.toString() };
          }
          if (dirtyContents.has(f.path)) {
            return { ...f, content: dirtyContents.get(f.path) };
          }
          return f;
        });

      const res = await runOfflineInBrowser({
        entryPath: activeFile.path,
        files: latestFiles,
        timeoutMs: 3000,
        maxOutputBytes: 64 * 1024,
        onStdout: (data) => setOutput((prev) => prev + data),
        onStderr: (data) => setRunStderr((prev) => prev + data),
      });

      setRunExitCode(res.exitCode);
      const flags = [
        res.timedOut ? 'TIMED OUT' : '',
        res.outputLimitExceeded ? 'OUTPUT LIMIT' : '',
      ]
        .filter(Boolean)
        .join(', ');
      setLastLatency(`${res.durationMs}ms · offline (sandboxed iframe) · exit=${res.exitCode}${flags ? ` (${flags})` : ''}`);
    } catch (err) {
      setRunExitCode(1);
      setRunStderr(err.message || 'Offline run failed');
    } finally {
      setIsRunning(false);
    }
  };

  const handleStopContainer = async () => {
    if (!activeWorkspace) return;
    const { workspace } = await api.stopContainer(activeWorkspace._id);
    setActiveWorkspace(workspace);
    setOutput((prev) => `${prev}\n[docker] Container stopped.`);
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

          {saveState.state === 'error' && (
            <span className="badge" style={{ color: '#ef4444', borderColor: '#ef4444' }} title={saveState.error || ''}>
              Save failed: {saveState.error}
            </span>
          )}
          {saveState.state === 'saved' && (
            <span className="badge running">Saved</span>
          )}
          {saveState.state === 'saving' && (
            <span className="badge">Saving...</span>
          )}

          <button
            className="btn"
            onClick={handleSaveFile}
            disabled={!activeFile || (!collabEnabled && !dirtySet.has(activeFile.path))}
          >
            <Save size={14} /> Save
          </button>

          <button
            className="btn btn-success"
            onClick={handleRun}
            disabled={isRunning || !activeWorkspace || !activeFile}
            title="Run inside isolated Docker container (network disabled: npm/pip install won't work)"
          >
            <Play size={14} />
            {isRunning ? 'Running...' : 'Run'}
          </button>

          <button
            className="btn"
            onClick={handleRunOffline}
            disabled={isRunning || !activeFile}
            title="Run JS/TS in a sandboxed browser iframe (no network, no npm packages)"
          >
            <Play size={14} />
            Run in browser (offline)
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
                  <Play size={13} /> Output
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

            {panelTab === 'output' && (
              <div className="output-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 11, color: '#f59e0b' }}>
                  Network disabled in container (npm install and pip install will not work).
                  {runExitCode !== null && (
                    <span style={{ marginLeft: 10, color: runExitCode === 0 ? '#22c55e' : '#ef4444' }}>
                      exit={runExitCode}
                    </span>
                  )}
                </div>
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{output || (isRunning ? '' : '(no stdout)')}</pre>
                {runStderr && (
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap', color: '#f87171', borderTop: '1px solid #30363d', paddingTop: 6 }}>
                    [stderr]{'\n'}{runStderr}
                  </pre>
                )}
              </div>
            )}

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
    </div>
  );
}
