import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  FilePlus2,
  FolderPlus,
  HelpCircle,
  Keyboard,
  Loader2,
  LogOut,
  Moon,
  Play,
  Plus,
  Save,
  Share2,
  Square,
  Sun,
  Terminal,
  Trash2,
  Users,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import { api } from './api/client.js';
import { CodeCrateLogo } from './components/CodeCrateLogo.jsx';
import { VirtualizedFileTree } from './components/VirtualizedFileTree.jsx';
import { EditorTabs } from './components/EditorTabs.jsx';
import { MultiTerminalPane } from './components/TerminalPane.jsx';
import { LspClient } from './services/lspClient.js';
import { YjsCollabClient } from './services/yjsClient.js';
import { preloadOfflineRunner, runOfflineInBrowser } from './services/offlineRunner.js';

const TOUR_STEPS = [
  {
    title: '1. Explorer & Docker Volume',
    body: 'Create, open, and delete files here. Every save writes to MongoDB and syncs into your isolated Docker volume.',
  },
  {
    title: '2. Monaco Editor & Real LSP',
    body: 'Write JS, TS, Python, or C++. Autocomplete and errors in Problems come from real language servers inside read-only Docker containers.',
  },
  {
    title: '3. Container Run & Offline Mode',
    body: 'Click Run (or Ctrl+Enter) for a fresh locked-down container, or Run in browser (offline) to run JS/TS in a CSP-locked iframe even without the backend.',
  },
  {
    title: '4. Multi-Terminal & Pair Programming',
    body: 'Open multiple bash terminals inside the container, or click Pair to edit live with teammates via Yjs CRDTs.',
  },
];

function readStoredNumber(key, fallback, min, max) {
  try {
    const raw = Number.parseInt(window.localStorage.getItem(key) || '', 10);
    if (Number.isFinite(raw)) return Math.min(max, Math.max(min, raw));
  } catch {}
  return fallback;
}

export default function App() {
  const [templates, setTemplates] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [activeWorkspace, setActiveWorkspace] = useState(null);
  const [files, setFiles] = useState([]);
  const [openTabPaths, setOpenTabPaths] = useState([]);
  const [activeFilePath, setActiveFilePath] = useState(null);
  const [dirtyContents, setDirtyContents] = useState(new Map());

  // First-load intro splash (non-blocking, fades out after 4.5s)
  const [showSplash, setShowSplash] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setShowSplash(false), 4550);
    return () => clearTimeout(t);
  }, []);

  // Theme & layout sizing
  const [theme, setTheme] = useState(() => {
    try {
      return window.localStorage.getItem('cloudide.theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  });
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readStoredNumber('cloudide.sidebarWidth', 260, 180, 480)
  );
  const [bottomHeight, setBottomHeight] = useState(() =>
    readStoredNumber('cloudide.bottomHeight', 235, 140, 520)
  );
  const [draggingAxis, setDraggingAxis] = useState(null);

  // Real system health (from GET /api/health)
  const [health, setHealth] = useState({ backend: 'checking', docker: 'checking' });

  // Loading & toast feedback
  const [isLoadingApp, setIsLoadingApp] = useState(true);
  const [isCreatingWs, setIsCreatingWs] = useState(false);
  const [isStoppingContainer, setIsStoppingContainer] = useState(false);
  const [toasts, setToasts] = useState([]);

  // Output / Terminal / Diagnostics bottom panel
  const [panelTab, setPanelTab] = useState('output');
  const [output, setOutput] = useState('');
  const [runStderr, setRunStderr] = useState('');
  const [runExitCode, setRunExitCode] = useState(null);
  const [runFlags, setRunFlags] = useState([]);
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

  // Authentication state
  const [authUser, setAuthUser] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState('login');
  const [authEmail, setAuthEmail] = useState('');
  const [authName, setAuthName] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);

  // Collaborators modal (owner-only)
  const [showShareModal, setShowShareModal] = useState(false);
  const [collaborators, setCollaborators] = useState([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [shareLoading, setShareLoading] = useState(false);

  // Modals & First-time tour
  const [showNewModal, setShowNewModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsTemplate, setNewWsTemplate] = useState('node-22');
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [tourStep, setTourStep] = useState(() => {
    try {
      return window.localStorage.getItem('cloudide.tourDone') === '1' ? -1 : 0;
    } catch {
      return -1;
    }
  });

  const pushToast = useCallback((type, message) => {
    const id = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  // Sync theme to <html> and localStorage
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('cloudide.theme', theme);
    } catch {}
  }, [theme]);

  // Persist layout sizes
  useEffect(() => {
    try {
      window.localStorage.setItem('cloudide.sidebarWidth', String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem('cloudide.bottomHeight', String(bottomHeight));
    } catch {}
  }, [bottomHeight]);

  // Real backend + Docker health polling
  const refreshHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth({
        backend: h.status === 'ok' ? 'ok' : 'degraded',
        docker: h.docker === 'ok' ? 'ok' : 'unavailable',
      });
    } catch {
      setHealth({ backend: 'unreachable', docker: 'unknown' });
    }
  }, []);

  useEffect(() => {
    refreshHealth();
    const timer = setInterval(refreshHealth, 10_000);
    return () => clearInterval(timer);
  }, [refreshHealth]);

  // Preload esbuild-wasm once on page mount so offline runs work even if backend stops later
  useEffect(() => {
    preloadOfflineRunner().catch((err) => {
      console.error('[offline-runner] Failed to preload esbuild-wasm:', err);
    });
  }, []);

  // Resizer drag handlers
  useEffect(() => {
    if (!draggingAxis) return;
    const onMove = (e) => {
      if (draggingAxis === 'v') {
        setSidebarWidth(Math.min(480, Math.max(180, e.clientX)));
      } else if (draggingAxis === 'h') {
        setBottomHeight(Math.min(520, Math.max(140, window.innerHeight - e.clientY)));
      }
    };
    const onUp = () => setDraggingAxis(null);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingAxis]);

  // Load authenticated user + workspaces (guarded against React StrictMode double-mount)
  const loadUserWorkspaces = useCallback(async () => {
    setIsLoadingApp(true);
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
      pushToast('error', `Backend unavailable: ${err.message}`);
      refreshHealth();
    } finally {
      setIsLoadingApp(false);
    }
  }, []);

  useEffect(() => {
    if (didInitRef.current) return;
    didInitRef.current = true;

    (async () => {
      try {
        const { user } = await api.auth.me();
        setAuthUser(user);
        setAuthChecked(true);
        await loadUserWorkspaces();
      } catch {
        setAuthUser(null);
        setAuthChecked(true);
        setIsLoadingApp(false);
      }
    })();
  }, [loadUserWorkspaces]);

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    if (authSubmitting) return;
    setAuthError('');
    setAuthSubmitting(true);
    try {
      const res =
        authMode === 'register'
          ? await api.auth.register({
              name: authName.trim(),
              email: authEmail.trim(),
              password: authPassword,
            })
          : await api.auth.login({
              email: authEmail.trim(),
              password: authPassword,
            });
      setAuthUser(res.user);
      setAuthPassword('');
      await loadUserWorkspaces();
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.auth.logout();
    } catch {}
    setAuthUser(null);
    setWorkspaces([]);
    setActiveWorkspace(null);
    setFiles([]);
    setOpenTabPaths([]);
    setActiveFilePath(null);
    setDirtyContents(new Map());
    setCollabEnabled(false);
  };

  const openShareModal = async () => {
    if (!activeWorkspace) return;
    setShowShareModal(true);
    setShareLoading(true);
    try {
      const data = await api.listCollaborators(activeWorkspace._id);
      setCollaborators(data.collaborators || []);
    } catch (err) {
      pushToast('error', err.message);
    } finally {
      setShareLoading(false);
    }
  };

  const handleInviteCollaborator = async (e) => {
    e.preventDefault();
    if (!activeWorkspace || !inviteEmail.trim()) return;
    setShareLoading(true);
    try {
      const res = await api.addCollaborator(activeWorkspace._id, inviteEmail.trim());
      setCollaborators((prev) =>
        prev.some((c) => c.id === res.collaborator.id) ? prev : [...prev, res.collaborator]
      );
      setInviteEmail('');
      pushToast('success', `Invited ${res.collaborator.email}`);
    } catch (err) {
      pushToast('error', err.message);
    } finally {
      setShareLoading(false);
    }
  };

  const handleRemoveCollaborator = async (userId) => {
    if (!activeWorkspace) return;
    setShareLoading(true);
    try {
      await api.removeCollaborator(activeWorkspace._id, userId);
      setCollaborators((prev) => prev.filter((c) => c.id !== userId));
      pushToast('success', 'Collaborator removed and open connections closed.');
    } catch (err) {
      pushToast('error', err.message);
    } finally {
      setShareLoading(false);
    }
  };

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
      refreshHealth();
    } catch (err) {
      setOutput(`[docker error] ${err.message}`);
      pushToast('error', err.message);
      refreshHealth();
    }
  };

  const selectWorkspace = async (workspaceId) => {
    const data = await api.getWorkspace(workspaceId);
    applyWorkspaceLoad(data.workspace, data.files);
    await startWorkspaceContainer(workspaceId);
  };

  const handleCreateWorkspace = async (e) => {
    e.preventDefault();
    if (!newWsName.trim() || isCreatingWs) return;
    setIsCreatingWs(true);
    try {
      const created = await api.createWorkspace({
        name: newWsName.trim(),
        templateSlug: newWsTemplate,
      });
      setWorkspaces((prev) => [created.workspace, ...prev]);
      applyWorkspaceLoad(created.workspace, created.files);
      setNewWsName('');
      setShowNewModal(false);
      pushToast('success', `Workspace "${created.workspace.name}" created.`);
      await startWorkspaceContainer(created.workspace._id);
    } catch (err) {
      pushToast('error', err.message);
    } finally {
      setIsCreatingWs(false);
    }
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

  const activeFile = activeFilePath ? fileMap.get(activeFilePath) || null : null;

  const activeEditorValue = activeFile
    ? dirtyContents.has(activeFile.path)
      ? dirtyContents.get(activeFile.path)
      : activeFile.content
    : '';

  const toLspUri = (filePath) =>
    `file:///workspace${filePath.startsWith('/') ? filePath : `/${filePath}`}`;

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
  useEffect(() => {
    if (!collabEnabled || !activeWorkspace || !activeFile || !editorRef.current) {
      if (yjsRef.current) {
        yjsRef.current.destroy();
        yjsRef.current = null;
      }
      setCollabStatus('disconnected');
      setPeers([]);
      return;
    }

    const filePathAtMount = activeFile.path;
    const editor = editorRef.current;
    const client = new YjsCollabClient({
      workspaceId: activeWorkspace._id,
      filePath: filePathAtMount,
      editor,
      onStatus: setCollabStatus,
      onPeersChange: setPeers,
      onRemoteUpdate: (syncedText) => {
        setFiles((prev) =>
          prev.map((f) => (f.path === filePathAtMount ? { ...f, content: syncedText } : f))
        );
        lspRef.current?.didChange(toLspUri(filePathAtMount), syncedText);
      },
      onControl: (ctrl) => {
        if (ctrl.type === 'saved') {
          setSaveState({ state: 'saved', error: null });
          setDirtyContents((prev) => {
            const next = new Map(prev);
            next.delete(filePathAtMount);
            return next;
          });
        } else if (ctrl.type === 'save-error') {
          setSaveState({ state: 'error', error: ctrl.error });
          setRunStderr(`[collab save failed] ${ctrl.error}`);
          pushToast('error', `Collab save failed: ${ctrl.error}`);
        }
      },
    });
    client.connect();
    yjsRef.current = client;

    return () => {
      if (client.yText) {
        const latest = client.yText.toString();
        setFiles((prev) =>
          prev.map((f) => (f.path === filePathAtMount ? { ...f, content: latest } : f))
        );
      }
      client.destroy();
      if (yjsRef.current === client) yjsRef.current = null;
    };
  }, [collabEnabled, activeWorkspace?._id, activeFile?.path]);

  // Register Monaco completion & hover providers linked ONLY to the real LSP container.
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
          provideCompletionItems: async (m, position) => {
            const filePath = m?.uri?.path;
            if (!lspRef.current?.connected || !filePath) return { suggestions: [] };
            const items = await lspRef.current.complete(
              toLspUri(filePath),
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
          provideHover: async (m, position) => {
            const filePath = m?.uri?.path;
            if (!lspRef.current?.connected || !filePath) return null;
            const res = await lspRef.current.hover(
              toLspUri(filePath),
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
      setOutput((prev) => `${prev ? `${prev}\n` : ''}[saved] ${file.path}`);
    } catch (err) {
      setSaveState({ state: 'error', error: err.message });
      setRunStderr(`[save failed] ${err.message}`);
      setPanelTab('output');
      pushToast('error', `Save failed: ${err.message}`);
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
    try {
      await api.upsertFile(activeWorkspace._id, { path: raw, type, content: '' });
      const data = await api.getWorkspace(activeWorkspace._id);
      setFiles(data.files);
      if (type === 'file') {
        const created = data.files.find((f) => f.path === (raw.startsWith('/') ? raw : `/${raw}`));
        if (created) handleSelectFile(created);
      }
      pushToast('success', `Created ${raw}`);
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const handleDeleteNode = async (nodePath) => {
    if (!activeWorkspace) return;
    try {
      await api.deleteFile(activeWorkspace._id, nodePath);
      const data = await api.getWorkspace(activeWorkspace._id);
      setFiles(data.files);
      setOpenTabPaths((prev) => prev.filter((p) => p !== nodePath && !p.startsWith(`${nodePath}/`)));
      if (activeFilePath === nodePath) setActiveFilePath(null);
      pushToast('success', `Deleted ${nodePath}`);
    } catch (err) {
      pushToast('error', err.message);
    }
  };

  const handleRun = async () => {
    if (!activeWorkspace || !activeFile || isRunning) return;
    setPanelTab('output');
    setIsRunning(true);
    setOutput('');
    setRunStderr('');
    setRunExitCode(null);
    setRunFlags([]);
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
          ].filter(Boolean);
          setRunFlags(flags);
          setLastLatency(`${ev.durationMs}ms · exit=${ev.exitCode}${flags.length ? ` (${flags.join(', ')})` : ''}`);
        } else if (ev.type === 'error') {
          setRunStderr((prev) => `${prev ? `${prev}\n` : ''}${ev.error}`);
        }
      });
    } catch (err) {
      setRunExitCode(1);
      setRunStderr(err.message);
      pushToast('error', err.message);
      refreshHealth();
    } finally {
      setIsRunning(false);
    }
  };

  const handleRunOffline = async () => {
    if (!activeFile || isRunning) return;
    setPanelTab('output');
    setIsRunning(true);
    setOutput('');
    setRunStderr('');
    setRunExitCode(null);
    setRunFlags([]);
    setLastLatency(null);

    try {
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
      ].filter(Boolean);
      setRunFlags(flags);
      setLastLatency(
        `${res.durationMs}ms · offline (sandboxed iframe) · exit=${res.exitCode}${flags.length ? ` (${flags.join(', ')})` : ''}`
      );
    } catch (err) {
      setRunExitCode(1);
      setRunStderr(err.message || 'Offline run failed');
    } finally {
      setIsRunning(false);
    }
  };

  const handleStopContainer = async () => {
    if (!activeWorkspace || isStoppingContainer) return;
    setIsStoppingContainer(true);
    try {
      const { workspace } = await api.stopContainer(activeWorkspace._id);
      setActiveWorkspace(workspace);
      setOutput((prev) => `${prev ? `${prev}\n` : ''}[docker] Container stopped.`);
      pushToast('success', 'Workspace container stopped.');
    } catch (err) {
      pushToast('error', err.message);
    } finally {
      setIsStoppingContainer(false);
    }
  };

  // Global keyboard shortcuts (Ctrl+S, Ctrl+Enter, Ctrl+/, Escape)
  const shortcutRefs = useRef({});
  shortcutRefs.current = { handleSaveFile, handleRun };

  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        shortcutRefs.current.handleSaveFile?.();
      } else if (mod && e.key === 'Enter') {
        e.preventDefault();
        shortcutRefs.current.handleRun?.();
      } else if (mod && e.key === '/') {
        e.preventDefault();
        setShowShortcutsModal((v) => !v);
      } else if (e.key === 'Escape') {
        setShowNewModal(false);
        setShowShortcutsModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const finishTour = () => {
    setTourStep(-1);
    try {
      window.localStorage.setItem('cloudide.tourDone', '1');
    } catch {}
  };

  const dirtySet = useMemo(() => new Set(dirtyContents.keys()), [dirtyContents]);
  const isOwner = Boolean(authUser && activeWorkspace && String(activeWorkspace.ownerId) === String(authUser.id));

  if (authChecked && !authUser) {
    return (
      <div className="auth-screen">
        {showSplash && (
          <div className="intro-splash" aria-hidden="true">
            <div className="intro-splash-brand">
              <CodeCrateLogo size={46} />
              <span>CodeCrate</span>
            </div>
            <span className="intro-splash-sub">Sandboxed Cloud IDE</span>
          </div>
        )}
        <form className="auth-card" onSubmit={handleAuthSubmit}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span className="brand-title">
              <CodeCrateLogo size={24} />
              <span>CodeCrate</span>
            </span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
          <h2 style={{ fontSize: 18 }}>{authMode === 'register' ? 'Create Account' : 'Sign In'}</h2>
          {authError && <div className="badge error">{authError}</div>}
          {authMode === 'register' && (
            <input
              className="text-input"
              placeholder="Full name"
              value={authName}
              onChange={(e) => setAuthName(e.target.value)}
              required
            />
          )}
          <input
            className="text-input"
            type="email"
            placeholder="Email address"
            value={authEmail}
            onChange={(e) => setAuthEmail(e.target.value)}
            required
          />
          <input
            className="text-input"
            type="password"
            placeholder="Password (min 8 characters)"
            value={authPassword}
            onChange={(e) => setAuthPassword(e.target.value)}
            minLength={8}
            required
          />
          <button type="submit" className="btn btn-primary" disabled={authSubmitting}>
            {authSubmitting ? <Loader2 size={14} className="spin" /> : null}
            {authMode === 'register' ? 'Create Account' : 'Sign In'}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setAuthMode((m) => (m === 'login' ? 'register' : 'login'));
              setAuthError('');
            }}
          >
            {authMode === 'login' ? 'Need an account? Register' : 'Already have an account? Sign In'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="ide-shell">
      {showSplash && (
        <div className="intro-splash" aria-hidden="true">
          <div className="intro-splash-brand">
            <CodeCrateLogo size={46} />
            <span>CodeCrate</span>
          </div>
          <span className="intro-splash-sub">Sandboxed Cloud IDE</span>
        </div>
      )}
      <header className="ide-topbar">
        <div className="brand">
          <span className="brand-title">
            <CodeCrateLogo size={22} />
            <span>CodeCrate</span>
          </span>

          <div className="status-group" aria-label="Live system status">
            <span
              className={`badge ${health.backend === 'ok' ? 'ok' : health.backend === 'checking' ? '' : 'error'}`}
              title="Live backend API status from /api/health"
            >
              <span className="status-dot" />
              Backend: {health.backend}
            </span>

            <span
              className={`badge ${health.docker === 'ok' ? 'ok' : health.docker === 'checking' ? '' : 'error'}`}
              title="Live Docker daemon status from /api/health"
            >
              <span className="status-dot" />
              Docker: {health.docker}
            </span>

            {activeWorkspace && (
              <span
                className={`badge ${activeWorkspace.status === 'running' ? 'running' : ''}`}
                title="Current workspace container status"
              >
                {activeWorkspace.status} ({activeWorkspace.containerMode})
              </span>
            )}

            <span
              className={`badge ${
                lspStatus === 'connected' ? 'running' : lspStatus === 'error' ? 'error' : ''
              }`}
              title="Real containerized Language Server status"
            >
              LSP: {lspStatus}
            </span>

            {collabEnabled && (
              <span className="online-peers-bar" title="Active collaborators in this file">
                <Users size={12} />
                <span>Online ({peers.length || 1}):</span>
                {peers.length > 0 ? (
                  peers.slice(0, 4).map((p) => (
                    <span key={p.clientId} className="peer-chip">
                      <span className="peer-dot" style={{ background: p.color }} />
                      {p.name}
                    </span>
                  ))
                ) : (
                  <span className="peer-chip">You</span>
                )}
              </span>
            )}
          </div>
        </div>

        <div className="topbar-controls">
          <select
            className="select-input"
            value={activeWorkspace?._id || ''}
            onChange={(e) => selectWorkspace(e.target.value)}
            title="Active workspace"
            aria-label="Active workspace"
            disabled={isLoadingApp || workspaces.length === 0}
          >
            {workspaces.map((ws) => (
              <option key={ws._id} value={ws._id}>
                {ws.name} ({ws.templateSlug})
              </option>
            ))}
          </select>

          <button
            className="btn"
            onClick={() => setShowNewModal(true)}
            title="Create a new workspace"
          >
            <Plus size={14} /> New
          </button>

          {isOwner && (
            <button
              className="btn"
              onClick={openShareModal}
              title="Invite or remove workspace collaborators"
            >
              <Share2 size={14} /> Share
            </button>
          )}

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
            <span className="badge error" title={saveState.error || ''}>
              Save failed: {saveState.error}
            </span>
          )}
          {saveState.state === 'saved' && <span className="badge running">Saved</span>}
          {saveState.state === 'saving' && (
            <span className="badge">
              <Loader2 size={11} className="spin" /> Saving...
            </span>
          )}

          <button
            className="btn"
            onClick={handleSaveFile}
            disabled={!activeFile || (!collabEnabled && !dirtySet.has(activeFile.path))}
            title="Save active file to MongoDB and container volume (Ctrl+S)"
          >
            <Save size={14} /> Save
          </button>

          <button
            className="btn btn-success"
            onClick={handleRun}
            disabled={isRunning || !activeWorkspace || !activeFile}
            title="Run in a fresh isolated Docker container (Ctrl+Enter). Network is disabled."
          >
            {isRunning ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
            {isRunning ? 'Running...' : 'Run'}
          </button>

          <button
            className="btn"
            onClick={handleRunOffline}
            disabled={isRunning || !activeFile}
            title="Run JS/TS in a sandboxed browser iframe (works with backend stopped; no npm packages)"
          >
            <WifiOff size={14} />
            Run in browser (offline)
          </button>

          {activeWorkspace?.status === 'running' && (
            <button
              className="btn btn-danger-outline"
              onClick={handleStopContainer}
              disabled={isStoppingContainer}
              title="Stop the workspace's Docker container (keeps saved files in volume)"
            >
              {isStoppingContainer ? <Loader2 size={14} className="spin" /> : <Square size={14} />}
              Stop
            </button>
          )}

          <button
            className="icon-btn"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
            aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
          >
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>

          <button
            className="icon-btn"
            onClick={() => setShowShortcutsModal(true)}
            title="Keyboard shortcuts (Ctrl+/)"
            aria-label="Keyboard shortcuts"
          >
            <HelpCircle size={16} />
          </button>

          <button
            className="icon-btn"
            onClick={() => setTourStep(0)}
            title="Start guided tour"
            aria-label="Start guided tour"
          >
            <Compass size={16} />
          </button>

          {authUser && (
            <button
              className="btn"
              onClick={handleLogout}
              title={`Signed in as ${authUser.email} — Click to sign out`}
            >
              <LogOut size={14} /> {authUser.name}
            </button>
          )}
        </div>
      </header>

      <main className="ide-main">
        <aside className="sidebar" style={{ width: sidebarWidth }}>
          <div className="sidebar-header">
            <span>Explorer</span>
            <div className="sidebar-actions">
              <button
                className="icon-btn"
                title="New File"
                aria-label="New File"
                onClick={() => handleCreateNode('file')}
              >
                <FilePlus2 size={15} />
              </button>
              <button
                className="icon-btn"
                title="New Folder"
                aria-label="New Folder"
                onClick={() => handleCreateNode('directory')}
              >
                <FolderPlus size={15} />
              </button>
            </div>
          </div>

          {isLoadingApp ? (
            <div className="empty-state">
              <Loader2 size={20} className="spin" />
              <p>Loading workspace files...</p>
            </div>
          ) : (
            <VirtualizedFileTree
              files={files}
              activeFilePath={activeFilePath}
              onSelectFile={handleSelectFile}
              onDeleteNode={handleDeleteNode}
            />
          )}
        </aside>

        <div
          className={`resizer-v ${draggingAxis === 'v' ? 'dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize file explorer"
          tabIndex={0}
          title="Drag to resize Explorer (or use Left/Right arrows)"
          onMouseDown={() => setDraggingAxis('v')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setSidebarWidth((w) => Math.max(180, w - 16));
            if (e.key === 'ArrowRight') setSidebarWidth((w) => Math.min(480, w + 16));
          }}
        />

        <section className="workspace-area">
          <EditorTabs
            openTabs={openTabs}
            activePath={activeFilePath}
            dirtyPaths={dirtySet}
            onSelect={setActiveFilePath}
            onClose={handleCloseTab}
          />

          <div className="editor-container">
            {isLoadingApp ? (
              <div className="empty-state">
                <Loader2 size={24} className="spin" />
                <h4>Connecting to CodeCrate...</h4>
                <p>Checking MongoDB and starting your isolated Docker container.</p>
              </div>
            ) : activeFile ? (
              <Editor
                height="100%"
                theme={theme === 'dark' ? 'vs-dark' : 'vs'}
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
              <div className="empty-state">
                <FilePlus2 size={26} />
                <h4>No file selected</h4>
                <p>Select a file from the Explorer on the left, or click New File to create one.</p>
              </div>
            )}
          </div>

          <div
            className={`resizer-h ${draggingAxis === 'h' ? 'dragging' : ''}`}
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize bottom panel"
            tabIndex={0}
            title="Drag to resize bottom panel (or use Up/Down arrows)"
            onMouseDown={() => setDraggingAxis('h')}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') setBottomHeight((h) => Math.min(520, h + 16));
              if (e.key === 'ArrowDown') setBottomHeight((h) => Math.max(140, h - 16));
            }}
          />

          <div className="output-panel" style={{ height: bottomHeight }}>
            <div className="output-header">
              <div className="output-tabs">
                <button
                  className={`output-tab ${panelTab === 'output' ? 'active' : ''}`}
                  onClick={() => setPanelTab('output')}
                  title="View Run stdout, stderr, and exit code"
                >
                  <Play size={13} /> Output
                </button>
                <button
                  className={`output-tab ${panelTab === 'terminal' ? 'active' : ''}`}
                  onClick={() => setPanelTab('terminal')}
                  title="Interactive bash terminals inside the workspace container"
                >
                  <Terminal size={13} /> Terminal (xterm.js)
                </button>
                <button
                  className={`output-tab ${panelTab === 'diagnostics' ? 'active' : ''}`}
                  onClick={() => setPanelTab('diagnostics')}
                  title="Live LSP errors and warnings"
                >
                  <AlertTriangle size={13} /> Problems ({diagnostics.length})
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {collabEnabled && (
                  <span className={`badge ${collabStatus === 'connected' ? 'running' : ''}`}>
                    CRDT: {collabStatus}
                  </span>
                )}
                {runExitCode !== null && (
                  <span className={`badge ${runExitCode === 0 ? 'ok' : 'error'}`}>
                    {runExitCode === 0 ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                    {runExitCode === 0
                      ? 'Success'
                      : runFlags.length > 0
                      ? runFlags.join(', ')
                      : 'Failed'}
                  </span>
                )}
                {lastLatency && <span className="badge">{lastLatency}</span>}
                {panelTab === 'output' && (
                  <button
                    className="icon-btn"
                    onClick={() => {
                      setOutput('');
                      setRunStderr('');
                      setRunExitCode(null);
                      setRunFlags([]);
                      setLastLatency(null);
                    }}
                    title="Clear output"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {panelTab === 'output' && (
              <div className="output-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ fontSize: 11, color: 'var(--warning)' }}>
                  Network disabled in container (npm install and pip install will not work).
                  {runExitCode !== null && (
                    <span
                      style={{
                        marginLeft: 10,
                        color: runExitCode === 0 ? 'var(--success)' : 'var(--danger)',
                        fontWeight: 600,
                      }}
                    >
                      exit={runExitCode}
                    </span>
                  )}
                </div>
                {!output && !runStderr && !isRunning ? (
                  <div style={{ color: 'var(--text-muted)', fontFamily: 'inherit' }}>
                    Ready. Select a <code>.js</code>, <code>.ts</code>, <code>.py</code>, <code>.cpp</code>, or <code>package.json</code> file and click <strong>Run</strong> (or press <kbd>Ctrl+Enter</kbd>).
                  </div>
                ) : (
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                    {output || (isRunning ? 'Running inside isolated container...' : '(no stdout)')}
                  </pre>
                )}
                {runStderr && (
                  <pre
                    style={{
                      margin: 0,
                      whiteSpace: 'pre-wrap',
                      color: 'var(--danger)',
                      borderTop: '1px solid var(--border)',
                      paddingTop: 6,
                    }}
                  >
                    [stderr]
                    {'\n'}
                    {runStderr}
                  </pre>
                )}
              </div>
            )}

            <MultiTerminalPane
              workspaceId={activeWorkspace?._id}
              visible={panelTab === 'terminal'}
              theme={theme}
            />

            {panelTab === 'diagnostics' && (
              <div className="diag-list">
                {diagnostics.length === 0 ? (
                  <div className="empty-state" style={{ padding: 16 }}>
                    <CheckCircle2 size={20} color="var(--success)" />
                    <p>
                      No LSP diagnostics reported for {activeFile?.path || 'active file'}.
                    </p>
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
            <div className="modal-header">
              <h3>Create Cloud Workspace</h3>
              <button type="button" className="icon-btn" onClick={() => setShowNewModal(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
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
              <button type="submit" className="btn btn-primary" disabled={isCreatingWs}>
                {isCreatingWs ? <Loader2 size={14} className="spin" /> : null}
                {isCreatingWs ? 'Creating...' : 'Create'}
              </button>
            </div>
          </form>
        </div>
      )}

      {showShareModal && (
        <div className="modal-backdrop" onClick={() => setShowShareModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Share2 size={16} /> Workspace Collaborators
              </h3>
              <button type="button" className="icon-btn" onClick={() => setShowShareModal(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="auth-warning">
              <strong>Warning:</strong> Terminal access lets a collaborator change or delete shared files inside <code>/workspace</code>. Only invite people you trust.
            </div>
            <form onSubmit={handleInviteCollaborator} style={{ display: 'flex', gap: 8 }}>
              <input
                className="text-input"
                type="email"
                style={{ flex: 1 }}
                placeholder="Registered user email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                required
              />
              <button type="submit" className="btn btn-primary" disabled={shareLoading}>
                Invite
              </button>
            </form>
            <div className="shortcut-grid">
              {collaborators.length === 0 ? (
                <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>No collaborators invited yet.</p>
              ) : (
                collaborators.map((c) => (
                  <div key={c.id} className="shortcut-row">
                    <span>{c.name} ({c.email})</span>
                    <button
                      type="button"
                      className="icon-btn"
                      title={`Remove ${c.email}`}
                      onClick={() => handleRemoveCollaborator(c.id)}
                      disabled={shareLoading}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {showShortcutsModal && (
        <div className="modal-backdrop" onClick={() => setShowShortcutsModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Keyboard size={17} /> Keyboard Shortcuts
              </h3>
              <button type="button" className="icon-btn" onClick={() => setShowShortcutsModal(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="shortcut-grid">
              <div className="shortcut-row">
                <span>Save active file</span>
                <kbd>Ctrl + S</kbd>
              </div>
              <div className="shortcut-row">
                <span>Run active file in Docker</span>
                <kbd>Ctrl + Enter</kbd>
              </div>
              <div className="shortcut-row">
                <span>Trigger LSP autocomplete</span>
                <kbd>Ctrl + Space</kbd>
              </div>
              <div className="shortcut-row">
                <span>Toggle shortcuts help</span>
                <kbd>Ctrl + /</kbd>
              </div>
              <div className="shortcut-row">
                <span>Close modal</span>
                <kbd>Esc</kbd>
              </div>
            </div>
          </div>
        </div>
      )}

      {tourStep >= 0 && tourStep < TOUR_STEPS.length && (
        <aside className="tour-card" aria-label="First-time guided tour">
          <div className="modal-header">
            <strong style={{ fontSize: 14 }}>{TOUR_STEPS[tourStep].title}</strong>
            <button className="icon-btn" onClick={finishTour} title="Skip tour" aria-label="Skip tour">
              <X size={15} />
            </button>
          </div>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
            {TOUR_STEPS[tourStep].body}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Step {tourStep + 1} of {TOUR_STEPS.length}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              {tourStep > 0 && (
                <button className="btn" onClick={() => setTourStep((s) => s - 1)}>
                  Back
                </button>
              )}
              {tourStep < TOUR_STEPS.length - 1 ? (
                <button className="btn btn-primary" onClick={() => setTourStep((s) => s + 1)}>
                  Next
                </button>
              ) : (
                <button className="btn btn-primary" onClick={finishTour}>
                  Done
                </button>
              )}
            </div>
          </div>
        </aside>
      )}

      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.type}`}>
              <span>{t.message}</span>
              <button
                className="icon-btn"
                onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                aria-label="Dismiss notification"
              >
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
