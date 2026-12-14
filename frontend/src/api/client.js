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
  renameFile: (workspaceId, oldPath, newPath) =>
    request(`/workspaces/${workspaceId}/files/rename`, {
      method: 'PATCH',
      body: JSON.stringify({ oldPath, newPath }),
    }),
  deleteFile: (workspaceId, filePath) =>
    request(`/workspaces/${workspaceId}/files?path=${encodeURIComponent(filePath)}`, {
      method: 'DELETE',
    }),
  startContainer: (workspaceId) =>
    request(`/workspaces/${workspaceId}/container/start`, { method: 'POST' }),
  stopContainer: (workspaceId) =>
    request(`/workspaces/${workspaceId}/container/stop`, { method: 'POST' }),

  /**
   * Streams NDJSON events (`stdout`, `stderr`, `done`, `error`) from `docker exec`
   * inside the workspace's container.
   */
  async runFileStream(workspaceId, filePath, onEvent, signal) {
    const res = await fetch(`${API_BASE}/workspaces/${workspaceId}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath }),
      signal,
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Run request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          onEvent(JSON.parse(line));
        } catch {
          // Ignore malformed chunk
        }
      }
    }

    if (buffer.trim()) {
      try {
        onEvent(JSON.parse(buffer));
      } catch {
        // Ignore trailing partial chunk
      }
    }
  },
};
