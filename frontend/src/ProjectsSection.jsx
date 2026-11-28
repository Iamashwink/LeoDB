import { useEffect, useState } from 'react';
import { createProject, listProjects } from './api.js';

const STATUS_STYLES = {
  RUNNING: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  PROVISIONING: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  PAUSED: 'border-slate-600/50 bg-slate-800 text-slate-300',
  STOPPED: 'border-slate-600/50 bg-slate-800 text-slate-300',
  ERROR: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
};

export default function ProjectsSection() {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');

  async function refreshProjects() {
    const data = await listProjects();
    setProjects(data.projects || []);
  }

  useEffect(() => {
    refreshProjects()
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  async function handleCreateProject(event) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;

    setError('');
    setCreating(true);
    try {
      const data = await createProject({ name: trimmed });
      setProjects((prev) => [data.project, ...prev]);
      setName('');
    } catch (err) {
      setError(err.message);
      await refreshProjects().catch(() => {});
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
    <section className="space-y-6">
      <div className="rounded-xl border border-slate-800 bg-slate-900 p-6">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-base font-semibold text-white">
              Create Project
            </h3>
            <p className="text-sm text-slate-400">
              Provisions an isolated 1:1 PostgreSQL Project Database with a reserved{' '}
              <code className="text-slate-200">auth</code> schema and initial Public Key.
            </p>
          </div>
        </div>

        {error && (
          <div className="mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {error}
          </div>
        )}

        <form onSubmit={handleCreateProject} className="mt-4 flex flex-col gap-3 sm:flex-row">
          <input
            type="text"
            required
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Acme Storefront"
            disabled={creating}
            className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none disabled:opacity-60"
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

      <div className="rounded-xl border border-slate-800 bg-slate-900 p-6">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-white">Your Projects</h3>
          <span className="text-xs text-slate-400">
            {projects.length} {projects.length === 1 ? 'project' : 'projects'}
          </span>
        </div>

        {loading ? (
          <p className="mt-4 text-sm text-slate-400">Loading projects...</p>
        ) : projects.length === 0 ? (
          <p className="mt-4 text-sm text-slate-400">
            No projects yet. Create your first Project above to provision a dedicated database.
          </p>
        ) : (
          <div className="mt-4 space-y-4">
            {projects.map((project) => (
              <div
                key={project.id}
                className="rounded-lg border border-slate-800 bg-slate-950/70 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-sm font-semibold text-white">
                      {project.name}
                    </h4>
                    <p className="font-mono text-xs text-slate-500">{project.id}</p>
                  </div>
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                      STATUS_STYLES[project.status] || STATUS_STYLES.STOPPED
                    }`}
                  >
                    {project.status}
                  </span>
                </div>

                {project.errorMessage && (
                  <p className="mt-3 rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {project.errorMessage}
                  </p>
                )}

                <dl className="mt-4 grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt className="uppercase tracking-wider text-slate-500">
                      Container
                    </dt>
                    <dd className="mt-1 font-mono text-slate-300">
                      {project.containerName}
                    </dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-slate-500">
                      Volume
                    </dt>
                    <dd className="mt-1 font-mono text-slate-300">
                      {project.volumeName}
                    </dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-slate-500">
                      Network
                    </dt>
                    <dd className="mt-1 font-mono text-slate-300">
                      {project.networkName}
                    </dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-slate-500">
                      SQL Role
                    </dt>
                    <dd className="mt-1 font-mono text-slate-300">
                      {project.dbRoleName}
                    </dd>
                  </div>
                </dl>

                {project.publicKey && (
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-800 bg-slate-900 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <span className="text-[11px] uppercase tracking-wider text-slate-500">
                        Public Key
                      </span>
                      <p className="truncate font-mono text-xs text-emerald-300">
                        {project.publicKey}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopyKey(project.id, project.publicKey)}
                      className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                    >
                      {copiedId === project.id ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
