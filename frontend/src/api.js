async function request(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (response.status === 204) {
    return null;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error || `Request failed (${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    error.details = data.details;
    error.pgCode = data.pgCode || null;
    error.pgDetail = data.detail || null;
    error.pgHint = data.hint || null;
    error.pgPosition = data.position || null;
    throw error;
  }

  return data;
}

export function fetchCurrentDeveloper() {
  return request('/portal/auth/me', { method: 'GET' });
}

export function registerDeveloper(payload) {
  return request('/portal/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function loginDeveloper(payload) {
  return request('/portal/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function logoutDeveloper() {
  return request('/portal/auth/logout', {
    method: 'POST',
  });
}

export function listProjects() {
  return request('/portal/projects', { method: 'GET' });
}

export function fetchProject(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}`, {
    method: 'GET',
  });
}

export function createProject(payload) {
  return request('/portal/projects', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchProjectHealth(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/health`, {
    method: 'GET',
  });
}

export function startProject(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/start`, {
    method: 'POST',
  });
}

export function stopProject(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/stop`, {
    method: 'POST',
  });
}

export function deleteProject(projectId, { deleteVolume = false } = {}) {
  const query = deleteVolume ? '?deleteVolume=true' : '';
  return request(`/portal/projects/${encodeURIComponent(projectId)}${query}`, {
    method: 'DELETE',
  });
}

export function fetchProjectSchema(projectId, { refresh = false } = {}) {
  const query = refresh ? '?refresh=true' : '';
  return request(`/portal/projects/${encodeURIComponent(projectId)}/schema${query}`, {
    method: 'GET',
  });
}

export function createSchemaTable(projectId, payload) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/schema/tables`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function alterSchemaTable(projectId, tableName, payload) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/schema/tables/${encodeURIComponent(tableName)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export function dropSchemaTable(projectId, tableName, { cascade = false } = {}) {
  const query = cascade ? '?cascade=true' : '';
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/schema/tables/${encodeURIComponent(tableName)}${query}`,
    { method: 'DELETE' },
  );
}

export function fetchTableRows(projectId, tableName, { limit = 50, offset = 0 } = {}) {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/schema/tables/${encodeURIComponent(tableName)}/rows?${params.toString()}`,
    { method: 'GET' },
  );
}

export function executeProjectSql(projectId, sql) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/sql`, {
    method: 'POST',
    body: JSON.stringify({ sql }),
  });
}

export function fetchEndUsers(projectId, { limit = 50, offset = 0, search = '' } = {}) {
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  if (search) {
    params.set('search', search);
  }
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/auth/users?${params.toString()}`,
    { method: 'GET' },
  );
}

export function fetchEndUserRoles(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/auth/roles`, {
    method: 'GET',
  });
}

export function createEndUserRole(projectId, payload) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/auth/roles`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateEndUserRole(projectId, userId, role) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/auth/users/${encodeURIComponent(userId)}/role`,
    {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    },
  );
}

export function fetchAccessRules(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/rules`, {
    method: 'GET',
  });
}

export function upsertAccessRule(projectId, tableName, method, payload) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/rules/${encodeURIComponent(tableName)}/${encodeURIComponent(method)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export function deleteAccessRule(projectId, tableName, method) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/rules/${encodeURIComponent(tableName)}/${encodeURIComponent(method)}`,
    {
      method: 'DELETE',
    },
  );
}

export function rotatePublicKey(projectId) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/public-key/rotate`,
    { method: 'POST' },
  );
}

export function fetchServiceKeys(projectId) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/keys`, {
    method: 'GET',
  });
}

export function createServiceKey(projectId, payload) {
  return request(`/portal/projects/${encodeURIComponent(projectId)}/keys`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function rotateServiceKey(projectId, keyId) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/rotate`,
    { method: 'POST' },
  );
}

export function revokeServiceKey(projectId, keyId) {
  return request(
    `/portal/projects/${encodeURIComponent(projectId)}/keys/${encodeURIComponent(keyId)}/revoke`,
    { method: 'POST' },
  );
}
