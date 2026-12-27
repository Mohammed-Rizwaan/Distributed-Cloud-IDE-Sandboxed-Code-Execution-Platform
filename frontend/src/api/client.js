const API_BASE = import.meta.env.VITE_API_URL || '/api';

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  health: () => request('/health'),
  listTemplates: () => request('/templates'),
  listWorkspaces: () => request('/workspaces'),
  createWorkspace: (payload) =>
    request('/workspaces', { method: 'POST', body: JSON.stringify(payload) }),
  getWorkspace: (id) => request(`/workspaces/${id}`),
  deleteWorkspace: (id) => request(`/workspaces/${id}`, { method: 'DELETE' }),
  upsertFile: (workspaceId, payload) =>
    request(`/workspaces/${workspaceId}/files`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  deleteFile: (workspaceId, filePath) =>
    request(`/workspaces/${workspaceId}/files?path=${encodeURIComponent(filePath)}`, {
      method: 'DELETE',
    }),
  startContainer: (workspaceId) =>
    request(`/workspaces/${workspaceId}/container/start`, { method: 'POST' }),
  stopContainer: (workspaceId) =>
    request(`/workspaces/${workspaceId}/container/stop`, { method: 'POST' }),
  runCommand: (workspaceId, command) =>
    request(`/workspaces/${workspaceId}/run`, {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  executeScript: (payload) =>
    request('/runner/execute', { method: 'POST', body: JSON.stringify(payload) }),
  runSecurityAudit: () => request('/runner/security-audit'),
};
