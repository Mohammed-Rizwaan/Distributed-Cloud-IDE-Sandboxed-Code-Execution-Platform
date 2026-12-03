import React, { useEffect, useMemo, useState } from 'react';
import Editor from '@monaco-editor/react';
import {
  FilePlus2,
  FolderPlus,
  Play,
  Plus,
  Save,
  Square,
  Terminal,
  Cpu,
} from 'lucide-react';
import { api } from './api/client.js';
import { VirtualizedFileTree } from './components/VirtualizedFileTree.jsx';
import { EditorTabs } from './components/EditorTabs.jsx';

export default function App() {
  const [templates, setTemplates] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [activeWorkspace, setActiveWorkspace] = useState(null);
  const [files, setFiles] = useState([]);
  const [openTabPaths, setOpenTabPaths] = useState([]);
  const [activeFilePath, setActiveFilePath] = useState(null);
  const [dirtyContents, setDirtyContents] = useState(new Map());
  const [output, setOutput] = useState('Ready. Select or create a workspace to begin.');
  const [isRunning, setIsRunning] = useState(false);
  const [showNewModal, setShowNewModal] = useState(false);
  const [newWsName, setNewWsName] = useState('');
  const [newWsTemplate, setNewWsTemplate] = useState('node-22');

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
          // Auto-provision a starter workspace on first visit
          const created = await api.createWorkspace({
            name: 'starter-node-sandbox',
            templateSlug: 'node-22',
          });
          setWorkspaces([created.workspace]);
          applyWorkspaceLoad(created.workspace, created.files);
        }
      } catch (err) {
        setOutput(`Initialization error: ${err.message}`);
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
    setDirtyContents((prev) => {
      const next = new Map(prev);
      next.set(activeFile.path, val ?? '');
      return next;
    });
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
      type === 'directory' ? 'New folder path (e.g. /src/utils):' : 'New file path (e.g. /src/app.js):'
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

  const handleRunWorkspace = async () => {
    if (!activeWorkspace) return;
    setIsRunning(true);
    setOutput('Provisioning sandbox and executing...');
    try {
      // Save any dirty active file first
      if (activeFile && dirtyContents.has(activeFile.path)) {
        await handleSaveFile();
      }
      const { result } = await api.runCommand(activeWorkspace._id);
      const updated = await api.getWorkspace(activeWorkspace._id);
      setActiveWorkspace(updated.workspace);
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
        </div>

        <div className="topbar-controls">
          <select
            className="select-input"
            value={activeWorkspace?._id || ''}
            onChange={(e) => selectWorkspace(e.target.value)}
          >
            {workspaces.map((ws) => (
              <option key={ws._id} value={ws._id}>
                {ws.name} ({ws.templateSlug})
              </option>
            ))}
          </select>

          <button className="btn" onClick={() => setShowNewModal(true)}>
            <Plus size={14} /> New Workspace
          </button>

          <button
            className="btn"
            onClick={handleSaveFile}
            disabled={!activeFile || !dirtySet.has(activeFile.path)}
          >
            <Save size={14} /> Save
          </button>

          <button
            className="btn btn-success"
            onClick={handleRunWorkspace}
            disabled={!activeWorkspace || isRunning}
          >
            <Play size={14} /> {isRunning ? 'Running...' : 'Run'}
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
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Terminal size={14} /> Execution Output
              </span>
              <button className="icon-btn" onClick={() => setOutput('')}>
                Clear
              </button>
            </div>
            <pre className="output-body">{output}</pre>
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
