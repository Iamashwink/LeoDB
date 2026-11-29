import { useEffect, useState } from 'react';
import {
  createProject,
  fetchCurrentDeveloper,
  listProjects,
  loginDeveloper,
  logoutDeveloper,
  registerDeveloper,
} from './api.js';
import ProjectWorkspace from './ProjectWorkspace.jsx';
import ProjectsDirectory from './ProjectsDirectory.jsx';

const VALID_PROJECT_SECTIONS = new Set([
  'overview',
  'schema',
  'data',
  'rest',
  'auth',
  'rules',
  'keys',
  'sql',
  'health',
]);

function parseRoute(pathname) {
  if (pathname === '/account') {
    return { view: 'account' };
  }
  const match = pathname.match(/^\/projects\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/);
  if (match) {
    const projectId = decodeURIComponent(match[1]);
    const rawSection = match[2] ? decodeURIComponent(match[2]) : 'overview';
    const section = VALID_PROJECT_SECTIONS.has(rawSection) ? rawSection : 'overview';
    const tableName = match[3] ? decodeURIComponent(match[3]) : '';
    return { view: 'project', projectId, section, tableName };
  }
  return { view: 'projects' };
}

function buildRoutePath(route) {
  if (route.view === 'account') return '/account';
  if (route.view === 'project') {
    const sec = route.section && route.section !== 'overview' ? `/${route.section}` : '';
    const tbl =
      route.section === 'data' && route.tableName
        ? `/${encodeURIComponent(route.tableName)}`
        : '';
    return `/projects/${encodeURIComponent(route.projectId)}${sec}${tbl}`;
  }
  return '/';
}

function AuthView({ initialError = '', onAuthenticated }) {
  const [mode, setMode] = useState('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      const data =
        mode === 'register'
          ? await registerDeveloper({ name, email, password })
          : await loginDeveloper({ email, password });
      onAuthenticated(data.developer);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center px-4">
      <div className="w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-8 shadow-2xl">
        <div className="mb-6">
          <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-400">
            LeoDB Control Plane
          </div>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-white">
            {mode === 'login' ? 'Developer Sign In' : 'Create Developer Account'}
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Manage dedicated PostgreSQL Projects, schemas, and access rules.
          </p>
        </div>

        <div className="mb-6 grid grid-cols-2 rounded-lg bg-slate-950 p-1 text-sm">
          <button
            type="button"
            onClick={() => {
              setMode('login');
              setError('');
            }}
            className={`rounded-md py-2 font-medium transition ${
              mode === 'login'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Sign In
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('register');
              setError('');
            }}
            className={`rounded-md py-2 font-medium transition ${
              mode === 'register'
                ? 'bg-slate-800 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Register
          </button>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'register' && (
            <div>
              <label className="block text-sm font-medium text-slate-300">
                Name
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ada Lovelace"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-slate-300">
              Email
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="developer@example.com"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-slate-300">
              Password
            </label>
            <input
              type="password"
              required
              minLength={mode === 'register' ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-60"
          >
            {submitting
              ? 'Working...'
              : mode === 'login'
                ? 'Sign In'
                : 'Create Account'}
          </button>
        </form>
      </div>
    </div>
  );
}

function AccountView({ developer }) {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">
          Developer Account
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Your control-plane operator profile and session details.
        </p>
      </div>

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-6">
        <dl className="grid gap-4 sm:grid-cols-3">
          <div>
            <dt className="text-xs uppercase tracking-wider text-slate-400">Name</dt>
            <dd className="mt-1 text-sm font-medium text-slate-100">
              {developer.name}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-slate-400">Email</dt>
            <dd className="mt-1 text-sm font-medium text-slate-100">
              {developer.email}
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-slate-400">
              Developer ID
            </dt>
            <dd className="mt-1 font-mono text-xs text-slate-300">
              {developer.id}
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

function HomeShell({
  developer,
  projects,
  projectsLoading,
  error,
  activeView,
  onNavigate,
  onCreateProject,
  onSignOut,
}) {
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="border-b border-slate-800 bg-slate-900/90 px-4 sm:px-6 h-14 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => onNavigate({ view: 'projects' })}
            className="text-lg font-bold tracking-tight text-white hover:text-emerald-300"
          >
            LeoDB
          </button>
          <span className="rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
            Management Portal
          </span>
        </div>
        <div className="flex items-center gap-4">
          <span className="hidden sm:inline text-xs text-slate-400">
            {developer.email}
          </span>
          <button
            type="button"
            onClick={onSignOut}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
          >
            Sign Out
          </button>
        </div>
      </header>

      <div className="flex flex-1 min-h-0 flex-col md:flex-row">
        <aside className="w-full md:w-60 shrink-0 border-b md:border-b-0 md:border-r border-slate-800 bg-slate-900/40 p-4 space-y-6">
          <div>
            <div className="px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Platform
            </div>
            <nav className="mt-1.5 space-y-1">
              <button
                type="button"
                onClick={() => onNavigate({ view: 'projects' })}
                className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition ${
                  activeView === 'projects'
                    ? 'border border-emerald-500/30 bg-emerald-500/15 font-medium text-emerald-300'
                    : 'text-slate-300 hover:bg-slate-800/70'
                }`}
              >
                <span>Projects</span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                  {projects.length}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onNavigate({ view: 'account' })}
                className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition ${
                  activeView === 'account'
                    ? 'border border-emerald-500/30 bg-emerald-500/15 font-medium text-emerald-300'
                    : 'text-slate-300 hover:bg-slate-800/70'
                }`}
              >
                <span>Account</span>
              </button>
            </nav>
          </div>

          {projects.length > 0 && (
            <div>
              <div className="px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Your Projects
              </div>
              <nav className="mt-1.5 space-y-1">
                {projects.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    onClick={() =>
                      onNavigate({
                        view: 'project',
                        projectId: project.id,
                        section: 'overview',
                      })
                    }
                    className="w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-300 hover:bg-slate-800/70 hover:text-white"
                  >
                    <span className="truncate">{project.name}</span>
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        project.status === 'RUNNING'
                          ? 'bg-emerald-400'
                          : project.status === 'ERROR'
                            ? 'bg-rose-400'
                            : 'bg-slate-500'
                      }`}
                    />
                  </button>
                ))}
              </nav>
            </div>
          )}
        </aside>

        <main className="flex-1 p-6 overflow-y-auto">
          <div className="mx-auto max-w-5xl">
            {activeView === 'account' ? (
              <AccountView developer={developer} />
            ) : (
              <ProjectsDirectory
                projects={projects}
                loading={projectsLoading}
                error={error}
                onCreateProject={onCreateProject}
                onOpenProject={(projectId) =>
                  onNavigate({
                    view: 'project',
                    projectId,
                    section: 'overview',
                  })
                }
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  const [developer, setDeveloper] = useState(null);
  const [loading, setLoading] = useState(true);
  const [portalError, setPortalError] = useState('');
  const [projects, setProjects] = useState([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [route, setRoute] = useState(() => parseRoute(window.location.pathname));

  useEffect(() => {
    function handlePopState() {
      setRoute(parseRoute(window.location.pathname));
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    fetchCurrentDeveloper()
      .then((data) => setDeveloper(data.developer))
      .catch((err) => {
        setDeveloper(null);
        if (err.status && err.status !== 401) {
          setPortalError(err.message);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  async function refreshProjects() {
    setProjectsLoading(true);
    try {
      const data = await listProjects();
      setProjects(data.projects || []);
    } catch (err) {
      setPortalError(err.message);
    } finally {
      setProjectsLoading(false);
    }
  }

  useEffect(() => {
    if (!developer) {
      setProjects([]);
      return;
    }
    refreshProjects();
  }, [developer]);

  function navigate(nextRoute) {
    const nextPath = buildRoutePath(nextRoute);
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setRoute(nextRoute);
  }

  async function handleCreateProject(name) {
    setPortalError('');
    try {
      const data = await createProject({ name });
      setProjects((prev) => [data.project, ...prev]);
      return true;
    } catch (err) {
      setPortalError(err.message);
      await refreshProjects().catch(() => {});
      return false;
    }
  }

  async function handleSignOut() {
    setPortalError('');
    try {
      await logoutDeveloper();
      setDeveloper(null);
      navigate({ view: 'projects' });
    } catch (err) {
      setPortalError(err.message);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-400">
        Loading LeoDB portal...
      </div>
    );
  }

  if (!developer) {
    return (
      <AuthView
        initialError={portalError}
        onAuthenticated={setDeveloper}
      />
    );
  }

  if (route.view === 'project') {
    const activeProject =
      projects.find((p) => p.id === route.projectId) || null;

    if (projectsLoading && !activeProject) {
      return (
        <div className="min-h-screen flex items-center justify-center text-sm text-slate-400">
          Loading Project workspace...
        </div>
      );
    }

    return (
      <ProjectWorkspace
        developer={developer}
        projects={projects}
        activeProject={activeProject}
        activeSection={route.section}
        selectedTableName={route.tableName || ''}
        onBackHome={() => navigate({ view: 'projects' })}
        onSelectProject={(projectId) =>
          navigate({ view: 'project', projectId, section: route.section })
        }
        onSelectSection={(section) =>
          navigate({
            view: 'project',
            projectId: route.projectId,
            section,
          })
        }
        onSelectTableData={(tableName) =>
          navigate({
            view: 'project',
            projectId: route.projectId,
            section: 'data',
            tableName,
          })
        }
        onProjectUpdated={(updatedProject) =>
          setProjects((prev) =>
            prev.map((p) => (p.id === updatedProject.id ? updatedProject : p)),
          )
        }
        onProjectDeleted={(deletedId) => {
          setProjects((prev) => prev.filter((p) => p.id !== deletedId));
          navigate({ view: 'projects' });
        }}
        onSignOut={handleSignOut}
      />
    );
  }

  return (
    <HomeShell
      developer={developer}
      projects={projects}
      projectsLoading={projectsLoading}
      error={portalError}
      activeView={route.view}
      onNavigate={navigate}
      onCreateProject={handleCreateProject}
      onSignOut={handleSignOut}
    />
  );
}
