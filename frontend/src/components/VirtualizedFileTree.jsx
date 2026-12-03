import React, { useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, Trash2 } from 'lucide-react';

const ROW_HEIGHT = 28;
const OVERSCAN = 6;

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

  // Build ordered visible list of nodes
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

  const viewportHeight = containerRef.current?.clientHeight || 500;
  const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const endIndex = Math.min(visibleNodes.length, startIndex + visibleCount);
  const slice = visibleNodes.slice(startIndex, endIndex);

  return (
    <div
      ref={containerRef}
      className="file-tree-viewport"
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
              className={`tree-row ${isActive ? 'active' : ''}`}
              style={{
                position: 'absolute',
                top,
                left: 0,
                right: 0,
                paddingLeft: `${10 + node.depth * 14}px`,
              }}
              onClick={() => (isDir ? toggleDir(node.path) : onSelectFile(node))}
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
                    <span style={{ width: 14 }} />
                    <FileCode2 size={15} color="#94a3b8" />
                  </>
                )}
                <span>{node.name}</span>
              </span>
              <button
                className="icon-btn"
                title={`Delete ${node.name}`}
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
