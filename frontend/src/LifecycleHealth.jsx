import { useEffect, useState } from 'react';
import {
  deleteProject,
  fetchProjectHealth,
  startProject,
  stopProject,
} from './api.js';
import { STATUS_STYLES } from './ProjectsDirectory.jsx';

function formatTimestamp(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export default function LifecycleHealth({
  project,
  onProjectUpdated,
  onProjectDeleted,
}) {
  const [health, setHealth] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [deleteVolume, setDeleteVolume] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function loadHealth(isCancelled = () => false) {
    setLoading(true);
    setError('');
    try {
      const data = await fetchProjectHealth(project.id);
      if (!isCancelled()) {
        setHealth(data.health || null);
        if (
          data.project &&
          onProjectUpdated &&
          (data.project.status !== project.status ||
            data.project.errorMessage !== project.errorMessage)
        ) {
          onProjectUpdated(data.project);
        }
      }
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
    setFeedback('');
    setConfirmDelete(false);
    setDeleteVolume(false);
    let cancelled = false;
    loadHealth(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [project.id, project.status]);

  async function handleStart() {
    setBusyAction('start');
    setError('');
    setFeedback('');
    try {
      const data = await startProject(project.id);
      if (data.project && onProjectUpdated) {
        onProjectUpdated(data.project);
      }
      setFeedback('Project Database container started and ready.');
      await loadHealth();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction('');
    }
  }

  async function handleStop() {
    setBusyAction('stop');
    setError('');
    setFeedback('');
    try {
      const data = await stopProject(project.id);
      if (data.project && onProjectUpdated) {
        onProjectUpdated(data.project);
      }
      setFeedback(
        'Project Database stopped. Data-plane requests now fail closed with 503 and will not auto-wake.',
      );
      await loadHealth();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction('');
    }
  }

  async function handleDelete() {
    setBusyAction('delete');
    setError('');
    setFeedback('');
    try {
      await deleteProject(project.id, { deleteVolume });
      if (onProjectDeleted) {
        onProjectDeleted(project.id);
      }
    } catch (err) {
      setError(err.message);
      setBusyAction('');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">
            Lifecycle &amp; Health Monitoring
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Inspect live container and PostgreSQL health, manage manual Stop/Start state,
            or delete the Project.
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadHealth()}
          disabled={loading || Boolean(busyAction)}
          className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          {loading ? 'Checking...' : 'Refresh Health'}
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
          {error}
        </div>
      )}

      {feedback && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-300">
          {feedback}
        </div>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white">Live Health Status</h2>
            <p className="text-xs text-slate-400">
              Container state and PostgreSQL connectivity probe for{' '}
              <code className="text-slate-200">{project.containerName}</code>.
            </p>
          </div>
          <span
            className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
              STATUS_STYLES[project.status] || STATUS_STYLES.STOPPED
            }`}
          >
            {project.status}
          </span>
        </div>

        {loading && !health ? (
          <div className="text-xs text-slate-400">Checking container health...</div>
        ) : health ? (
          <div className="space-y-3">
            <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                  Container State
                </dt>
                <dd className="mt-1 font-mono text-xs text-slate-200">
                  {health.containerStatus}{' '}
                  <span
                    className={
                      health.running ? 'text-emerald-400' : 'text-slate-400'
                    }
                  >
                    ({health.running ? 'running' : 'offline'})
                  </span>
                </dd>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                  PostgreSQL Probe
                </dt>
                <dd
                  className={`mt-1 text-xs font-medium ${
                    health.databaseReachable ? 'text-emerald-300' : 'text-slate-400'
                  }`}
                >
                  {health.databaseReachable
                    ? `Reachable${health.latencyMs !== null ? ` (${health.latencyMs} ms)` : ''}`
                    : 'Unreachable'}
                </dd>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                  Last Activity
                </dt>
                <dd className="mt-1 text-xs text-slate-300">
                  {formatTimestamp(health.lastActivityAt)}
                </dd>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <dt className="text-[11px] uppercase tracking-wider text-slate-500">
                  Last Checked
                </dt>
                <dd className="mt-1 text-xs text-slate-300">
                  {formatTimestamp(health.checkedAt)}
                </dd>
              </div>
            </dl>

            {health.error && (
              <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {health.error}
              </div>
            )}
          </div>
        ) : null}
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-white">Container Lifecycle Controls</h2>
          <p className="mt-1 text-xs text-slate-400">
            Idle <code className="text-slate-200">RUNNING</code> Projects automatically
            pause (<code className="text-slate-200">PAUSED</code>) and auto-wake on valid
            API or portal activity. Manual <code className="text-slate-200">STOPPED</code>{' '}
            immediately rejects all data-plane requests with{' '}
            <code className="text-slate-200">503</code> and never auto-wakes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {(() => {
            const isContainerRunning = health
              ? health.running
              : project.status === 'RUNNING';
            return (
              <>
                <button
                  type="button"
                  onClick={handleStart}
                  disabled={
                    Boolean(busyAction) ||
                    (project.status === 'RUNNING' && isContainerRunning) ||
                    project.status === 'PROVISIONING'
                  }
                  className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  {busyAction === 'start'
                    ? 'Starting...'
                    : project.status === 'PAUSED'
                      ? 'Wake Project'
                      : 'Start Project'}
                </button>

                <button
                  type="button"
                  onClick={handleStop}
                  disabled={
                    Boolean(busyAction) ||
                    project.status === 'STOPPED' ||
                    project.status === 'PROVISIONING'
                  }
                  className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
                >
                  {busyAction === 'stop'
                    ? 'Stopping...'
                    : !isContainerRunning && project.status !== 'STOPPED'
                      ? 'Lock as STOPPED (503)'
                      : 'Stop Project (503)'}
                </button>
              </>
            );
          })()}
        </div>
      </section>

      <section className="rounded-xl border border-rose-500/30 bg-rose-950/20 p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-rose-300">Delete Project</h2>
          <p className="mt-1 text-xs text-slate-400">
            Removes the Project record, API keys, access rules, and Docker container. Choose
            whether to also delete the persistent volume{' '}
            <code className="text-slate-200">{project.volumeName}</code>.
          </p>
        </div>

        <label className="flex items-start gap-2.5 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={deleteVolume}
            onChange={(e) => setDeleteVolume(e.target.checked)}
            disabled={Boolean(busyAction)}
            className="mt-0.5 rounded border-slate-700 bg-slate-950 text-rose-500 focus:ring-rose-500"
          />
          <span>
            Also delete persistent Docker volume{' '}
            <code className="text-rose-300">{project.volumeName}</code> (irreversible)
          </span>
        </label>

        {!confirmDelete ? (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            disabled={Boolean(busyAction)}
            className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
          >
            Delete Project...
          </button>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleDelete}
              disabled={Boolean(busyAction)}
              className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            >
              {busyAction === 'delete'
                ? 'Deleting...'
                : deleteVolume
                  ? 'Confirm Delete Project & Volume'
                  : 'Confirm Delete Project (Keep Volume)'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              disabled={Boolean(busyAction)}
              className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
