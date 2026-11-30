import React from 'react';
import { X } from 'lucide-react';

export function EditorTabs({ openTabs, activePath, dirtyPaths, onSelect, onClose }) {
  if (openTabs.length === 0) return <div className="tab-bar" />;

  return (
    <div className="tab-bar">
      {openTabs.map((tab) => {
        const isActive = tab.path === activePath;
        const isDirty = dirtyPaths.has(tab.path);
        return (
          <div
            key={tab.path}
            className={`editor-tab ${isActive ? 'active' : ''}`}
            onClick={() => onSelect(tab.path)}
          >
            <span>
              {tab.name}
              {isDirty ? ' *' : ''}
            </span>
            <button
              className="icon-btn"
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.path);
              }}
              title="Close tab"
            >
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
