import React from 'react';
import { X } from 'lucide-react';
import { getFileIcon } from './VirtualizedFileTree.jsx';

export function EditorTabs({ openTabs, activePath, dirtyPaths, onSelect, onClose }) {
  if (openTabs.length === 0) return <div className="tab-bar" />;

  return (
    <div className="tab-bar" role="tablist" aria-label="Open files">
      {openTabs.map((tab) => {
        const isActive = tab.path === activePath;
        const isDirty = dirtyPaths.has(tab.path);
        return (
          <div
            key={tab.path}
            role="tab"
            aria-selected={isActive}
            tabIndex={0}
            className={`editor-tab ${isActive ? 'active' : ''}`}
            onClick={() => onSelect(tab.path)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect(tab.path);
              }
            }}
            title={tab.path}
          >
            {getFileIcon(tab.name)}
            <span>{tab.name}</span>
            {isDirty && <span className="dirty-dot" title="Unsaved changes" />}
            <button
              className="icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.path);
              }}
              title={`Close ${tab.name}`}
              aria-label={`Close ${tab.name}`}
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
