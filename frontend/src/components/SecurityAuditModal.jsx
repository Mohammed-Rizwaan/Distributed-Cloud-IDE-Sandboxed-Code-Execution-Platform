import React from 'react';
import { ShieldCheck, ShieldAlert, X } from 'lucide-react';

export function SecurityAuditModal({ report, loading, onClose }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ width: 680, maxHeight: '82vh', overflow: 'hidden' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {report?.status === 'PASS' ? (
              <ShieldCheck size={20} color="#22c55e" />
            ) : (
              <ShieldAlert size={20} color="#f59e0b" />
            )}
            <h3 style={{ margin: 0 }}>Platform Security Audit</h3>
            {report && (
              <span className={`badge ${report.status === 'PASS' ? 'running' : ''}`}>
                {report.passed}/{report.total} passed ({report.score}%)
              </span>
            )}
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, paddingRight: 4 }}>
          {loading && <p style={{ color: 'var(--text-muted)' }}>Running container-escape & isolation checks...</p>}
          {report?.checks?.map((c) => (
            <div key={c.id} className="audit-row">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong>
                  {c.id} · {c.title}
                </strong>
                <span className={`badge ${c.status === 'PASS' ? 'running' : ''}`}>{c.status}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                [{c.category}] {c.detail}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
