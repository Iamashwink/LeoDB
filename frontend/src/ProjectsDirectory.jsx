import { useState } from 'react';

export const STATUS_STYLES = {
  RUNNING: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  PROVISIONING: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  PAUSED: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  STOPPED: 'border-slate-600/50 bg-slate-800 text-slate-300',
  ERROR: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
};

export default function ProjectsDirectory({
  projects,
  loading,
  error,
  onCreateProject,
  onOpenProject,
}) {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState('');

  const filteredProjects = projects.filter((project) =>
    project.name.toLowerCase().includes(search.trim().toLowerCase()),
  );

  async function handleSubmit(event) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setCreating(true);
    try {
      const ok = await onCreateProject(trimmed);
      if (ok) {
        setName('');
      }
    } finally {
      setCreating(false);
    }
  }

  async function handleCopyKey(projectId, keyValue) {
    if (!keyValue || !navigator.clipboard) return;
    await navigator.clipboard.writeText(keyValue);
    setCopiedId(projectId);
    setTimeout(() => setCopiedId(''), 1500);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Projects
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Each Project owns an isolated PostgreSQL container, persistent volume, and reserved{' '}
            <code className="text-slate-200">auth</code> schema.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="New project name..."
            disabled={creating}
            className="w-60 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-60"
          >
            {creating ? 'Provisioning...' : 'Create Project'}
          </button>
        </form>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {projects.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter projects..."
            className="w-full max-w-sm rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <span className="text-xs text-slate-400">
            {filteredProjects.length} of {projects.length}{' '}
            {projects.length === 1 ? 'project' : 'projects'}
          </span>
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-8 text-center text-sm text-slate-400">
          Loading projects...
        </div>
      ) : projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/50 p-10 text-center">
          <h2 className="text-sm font-semibold text-slate-200">No projects yet</h2>
          <p className="mt-1 text-sm text-slate-400">
            Create your first Project above to provision a dedicated Project Database.
          </p>
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-8 text-center text-sm text-slate-400">
          No projects match &ldquo;{search}&rdquo;.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wider text-slate-400">
              <tr>
                <th className="px-4 py-3">Project</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Public Key</th>
                <th className="px-4 py-3 text-right">Workspace</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {filteredProjects.map((project) => (
                <tr key={project.id} className="hover:bg-slate-800/40 transition">
                  <td className="px-4 py-3.5 align-top">
                    <button
                      type="button"
                      onClick={() => onOpenProject(project.id)}
                      className="font-medium text-white hover:text-emerald-300 text-left"
                    >
                      {project.name}
                    </button>
                    <div className="mt-0.5 font-mono text-xs text-slate-500">
                      {project.containerName}
                    </div>
                    {project.errorMessage && (
                      <div className="mt-2 rounded border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300">
                        {project.errorMessage}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3.5 align-top">
                    <span
                      className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                        STATUS_STYLES[project.status] || STATUS_STYLES.STOPPED
                      }`}
                    >
                      {project.status}
                    </span>
                  </td>
                  <td className="px-4 py-3.5 align-top">
                    {project.publicKey ? (
                      <div className="flex items-center gap-2">
                        <code className="max-w-[240px] truncate rounded bg-slate-950 px-2 py-1 font-mono text-xs text-emerald-300">
                          {project.publicKey}
                        </code>
                        <button
                          type="button"
                          onClick={() => handleCopyKey(project.id, project.publicKey)}
                          className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-800"
                        >
                          {copiedId === project.id ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    ) : (
                      <span className="text-xs text-slate-500">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3.5 align-top text-right">
                    <button
                      type="button"
                      onClick={() => onOpenProject(project.id)}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                    >
                      Open →
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
