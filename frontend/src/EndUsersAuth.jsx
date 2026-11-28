import { useEffect, useState } from 'react';
import {
  createEndUserRole,
  fetchEndUserRoles,
  fetchEndUsers,
  updateEndUserRole,
} from './api.js';

const PAGE_SIZE = 50;

export default function EndUsersAuth({ project }) {
  const [users, setUsers] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [roles, setRoles] = useState([]);
  const [queryState, setQueryState] = useState({
    projectId: project.id,
    offset: 0,
    search: '',
  });
  const [searchInput, setSearchInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [updatingUserId, setUpdatingUserId] = useState('');

  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleDesc, setNewRoleDesc] = useState('');
  const [creatingRole, setCreatingRole] = useState(false);

  const offset = queryState.projectId === project.id ? queryState.offset : 0;
  const activeSearch = queryState.projectId === project.id ? queryState.search : '';

  async function loadData(targetOffset, targetSearch, isCancelled = () => false) {
    setLoading(true);
    setError('');
    try {
      const [usersData, rolesData] = await Promise.all([
        fetchEndUsers(project.id, {
          limit: PAGE_SIZE,
          offset: targetOffset,
          search: targetSearch,
        }),
        fetchEndUserRoles(project.id),
      ]);
      if (isCancelled()) return;
      setUsers(usersData.users || []);
      setTotalCount(usersData.totalCount ?? 0);
      setRoles(rolesData.roles || []);
    } catch (err) {
      if (!isCancelled()) {
        setError(err.message);
      }
    } finally {
      if (!isCancelled()) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    if (queryState.projectId !== project.id) {
      setSearchInput('');
      setFeedback('');
      setQueryState({ projectId: project.id, offset: 0, search: '' });
      return;
    }
    let cancelled = false;
    loadData(queryState.offset, queryState.search, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [project.id, queryState.projectId, queryState.offset, queryState.search]);

  async function handleRoleChange(userId, nextRole) {
    setUpdatingUserId(userId);
    setError('');
    setFeedback('');
    try {
      const { user } = await updateEndUserRole(project.id, userId, nextRole);
      setUsers((prev) => prev.map((u) => (u.id === userId ? user : u)));
      setFeedback(`Updated role for ${user.email} to "${user.role}".`);
    } catch (err) {
      setError(err.message);
    } finally {
      setUpdatingUserId('');
    }
  }

  async function handleCreateRole(event) {
    event.preventDefault();
    if (!newRoleName.trim()) return;
    setCreatingRole(true);
    setError('');
    setFeedback('');
    try {
      const { role } = await createEndUserRole(project.id, {
        name: newRoleName.trim().toLowerCase(),
        description: newRoleDesc.trim() || undefined,
      });
      setRoles((prev) =>
        [...prev, role].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setNewRoleName('');
      setNewRoleDesc('');
      setFeedback(`Created role "${role.name}".`);
    } catch (err) {
      setError(err.message);
    } finally {
      setCreatingRole(false);
    }
  }

  function handleSearchSubmit(event) {
    event.preventDefault();
    setQueryState({
      projectId: project.id,
      offset: 0,
      search: searchInput.trim(),
    });
  }

  const startRow = totalCount === 0 ? 0 : offset + 1;
  const endRow = Math.min(offset + users.length, totalCount);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">End Users &amp; Roles</h1>
          <p className="text-xs text-slate-400">
            Accounts stored in <code className="text-slate-200">auth.users</code> and isolated to{' '}
            <span className="text-slate-200">{project.name}</span>.
          </p>
        </div>

        <button
          type="button"
          onClick={() => loadData(offset, activeSearch)}
          disabled={loading}
          className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
          {error}
        </div>
      )}

      {feedback && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-300">
          {feedback}
        </div>
      )}

      <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-2.5">
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Data-Plane Auth Endpoints (send header <code className="text-slate-200">x-api-key</code>)
        </div>
        <div className="grid gap-2 sm:grid-cols-3 font-mono text-xs">
          <div className="rounded-lg bg-slate-950 px-3 py-2 text-emerald-300">
            POST /auth/signup
          </div>
          <div className="rounded-lg bg-slate-950 px-3 py-2 text-emerald-300">
            POST /auth/login
          </div>
          <div className="rounded-lg bg-slate-950 px-3 py-2 text-emerald-300">
            POST /auth/refresh
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-white">End User Roles</h2>
          <p className="text-xs text-slate-400">
            Assigned roles are embedded in the <code className="text-slate-200">role</code> claim of issued End User JWTs.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          {roles.map((r) => (
            <div
              key={r.name}
              className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs"
            >
              <span className="font-mono font-semibold text-emerald-300">{r.name}</span>
              {r.description && (
                <span className="ml-2 text-slate-400">— {r.description}</span>
              )}
            </div>
          ))}
        </div>

        <form onSubmit={handleCreateRole} className="flex flex-wrap items-end gap-2 pt-1">
          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              New Role Name
            </label>
            <input
              type="text"
              value={newRoleName}
              onChange={(e) => setNewRoleName(e.target.value)}
              placeholder="e.g. moderator"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <div className="flex-1 min-w-[180px]">
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Description (optional)
            </label>
            <input
              type="text"
              value={newRoleDesc}
              onChange={(e) => setNewRoleDesc(e.target.value)}
              placeholder="What this role can access"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={creatingRole || !newRoleName.trim()}
            className="rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {creatingRole ? 'Adding...' : 'Add Role'}
          </button>
        </form>
      </div>

      <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-white">
              End Users ({totalCount})
            </h2>
            <p className="text-xs text-slate-400">
              Showing {startRow}–{endRow} of {totalCount}
            </p>
          </div>

          <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
            <input
              type="search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Filter by email..."
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              Search
            </button>
          </form>
        </div>

        {loading && users.length === 0 ? (
          <div className="p-6 text-xs text-slate-400">Loading End Users...</div>
        ) : users.length === 0 ? (
          <div className="p-6 text-xs text-slate-400">
            No End Users have signed up yet via <code className="text-slate-200">POST /auth/signup</code>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-800 text-left text-xs">
              <thead className="bg-slate-950/60 text-slate-400 uppercase tracking-wider text-[11px]">
                <tr>
                  <th className="px-4 py-3 font-medium">Email</th>
                  <th className="px-4 py-3 font-medium">User ID (sub)</th>
                  <th className="px-4 py-3 font-medium">Role</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80">
                {users.map((user) => (
                  <tr key={user.id} className="hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-medium text-white">{user.email}</td>
                    <td className="px-4 py-3 font-mono text-slate-400">{user.id}</td>
                    <td className="px-4 py-3">
                      <select
                        aria-label={`Role for ${user.email}`}
                        value={user.role}
                        disabled={updatingUserId === user.id}
                        onChange={(e) => handleRoleChange(user.id, e.target.value)}
                        className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-emerald-300 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
                      >
                        {roles.map((roleOption) => (
                          <option key={roleOption.name} value={roleOption.name}>
                            {roleOption.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-3 text-slate-400">
                      {new Date(user.createdAt).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalCount > PAGE_SIZE && (
          <div className="flex items-center justify-between border-t border-slate-800 px-5 py-3 text-xs text-slate-400">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() =>
                setQueryState({
                  projectId: project.id,
                  offset: Math.max(offset - PAGE_SIZE, 0),
                  search: activeSearch,
                })
              }
              className="rounded border border-slate-700 px-3 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={offset + users.length >= totalCount}
              onClick={() =>
                setQueryState({
                  projectId: project.id,
                  offset: offset + PAGE_SIZE,
                  search: activeSearch,
                })
              }
              className="rounded border border-slate-700 px-3 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
            >
              Next
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
