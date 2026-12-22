import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileJson,
  FileText,
  FileType2,
  Folder,
  FolderOpen,
  Trash2,
} from 'lucide-react';

const ROW_HEIGHT = 28;
const OVERSCAN = 6;

export function getFileIcon(name) {
  const lower = (name || '').toLowerCase();
  if (lower.endsWith('.json')) return <FileJson size={15} color="#f59e0b" />;
  if (lower.endsWith('.py')) return <FileCode2 size={15} color="#38bdf8" />;
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return <FileType2 size={15} color="#60a5fa" />;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return <FileCode2 size={15} color="#facc15" />;
  }
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.h')) {
    return <FileCode2 size={15} color="#a78bfa" />;
  }
  if (lower.endsWith('.md')) return <FileText size={15} color="#94a3b8" />;
  return <FileCode2 size={15} color="#94a3b8" />;
}

/**
 * Virtualized File Tree Explorer.
 * Flattens visible tree nodes based on expanded folder state and renders
 * only the rows within the visible scroll viewport.
 */
export function VirtualizedFileTree({
  files,
  activeFilePath,
  onSelectFile,
  onDeleteNode,
}) {
  const containerRef = useRef(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [expandedDirs, setExpandedDirs] = useState(() => new Set(['/src']));

  const toggleDir = (dirPath) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const visibleNodes = useMemo(() => {
    const byParent = new Map();
    for (const node of files) {
      const parent = node.parentPath || '/';
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(node);
    }

    for (const list of byParent.values()) {
      list.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }

    const result = [];
    const walk = (parentPath, depth) => {
      const children = byParent.get(parentPath) || [];
      for (const node of children) {
        result.push({ ...node, depth });
        if (node.type === 'directory' && expandedDirs.has(node.path)) {
          walk(node.path, depth + 1);
        }
      }
    };
    walk('/', 0);
    return result;
  }, [files, expandedDirs]);

  if (visibleNodes.length === 0) {
    return (
      <div className="empty-state" style={{ padding: 16 }}>
        <p>No files yet. Use the + icons above to create a file or folder.</p>
      </div>
    );
  }

  const viewportHeight = containerRef.current?.clientHeight || 500;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const endIndex = Math.min(visibleNodes.length, startIndex + visibleCount);
  const slice = visibleNodes.slice(startIndex, endIndex);

  return (
    <div
      ref={containerRef}
      className="file-tree-viewport"
      role="tree"
      aria-label="Workspace files"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: visibleNodes.length * ROW_HEIGHT, position: 'relative' }}>
        {slice.map((node, idx) => {
          const top = (startIndex + idx) * ROW_HEIGHT;
          const isDir = node.type === 'directory';
          const isExpanded = expandedDirs.has(node.path);
          const isActive = node.path === activeFilePath;

          return (
            <div
              key={node.path}
              role="treeitem"
              aria-selected={isActive}
              tabIndex={0}
              className={`tree-row ${isActive ? 'active' : ''}`}
              style={{
                position: 'absolute',
                top,
                left: 0,
                right: 0,
                paddingLeft: `${10 + node.depth * 14}px`,
              }}
              onClick={() => (isDir ? toggleDir(node.path) : onSelectFile(node))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  isDir ? toggleDir(node.path) : onSelectFile(node);
                }
              }}
              title={node.path}
            >
              <span className="tree-row-label">
                {isDir ? (
                  <>
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    {isExpanded ? (
                      <FolderOpen size={15} color="#60a5fa" />
                    ) : (
                      <Folder size={15} color="#60a5fa" />
                    )}
                  </>
                ) : (
                  <>
                    <span style={{ width: 14, flexShrink: 0 }} />
                    {getFileIcon(node.name)}
                  </>
                )}
                <span>{node.name}</span>
              </span>
              <button
                className="icon-btn tree-row-actions"
                title={`Delete ${node.name}`}
                aria-label={`Delete ${node.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteNode(node.path);
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
