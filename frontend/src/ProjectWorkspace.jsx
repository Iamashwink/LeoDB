import { useEffect, useState } from 'react';
import AccessRules from './AccessRules.jsx';
import { fetchProject, fetchProjectSchema, startProject } from './api.js';
import EndUsersAuth from './EndUsersAuth.jsx';
import LifecycleHealth from './LifecycleHealth.jsx';
import { STATUS_STYLES } from './ProjectsDirectory.jsx';
import RestExplorer from './RestExplorer.jsx';
import SchemaBuilder from './SchemaBuilder.jsx';
import ServiceKeys from './ServiceKeys.jsx';
import SqlEditor from './SqlEditor.jsx';
import TableDataViewer from './TableDataViewer.jsx';

export const PROJECT_SIDEBAR_GROUPS = [
  {
    group: 'Project',
    items: [
      { id: 'overview', label: 'Overview' },
      { id: 'health', label: 'Lifecycle & Health' },
    ],
  },
  {
    group: 'Database',
    items: [
      { id: 'schema', label: 'Schema Builder' },
      { id: 'data', label: 'Table Data' },
      { id: 'sql', label: 'SQL Editor' },
    ],
  },
  {
    group: 'API & Security',
    items: [
      { id: 'rest', label: 'REST Explorer' },
      { id: 'auth', label: 'End Users & Auth' },
      { id: 'rules', label: 'Access Rules' },
      { id: 'keys', label: 'Service Keys' },
    ],
  },
];

const PREDEFINED_AUTH_TABLES = [
  {
    name: 'users',
    schema: 'auth',
    description: 'End User accounts and role assignments (FK target: auth.users(id)).',
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'email', type: 'text' },
      { name: 'password_hash', type: 'text (hidden)' },
      { name: 'role', type: 'text' },
      { name: 'metadata', type: 'jsonb' },
      { name: 'created_at', type: 'timestamptz' },
    ],
  },
  {
    name: 'roles',
    schema: 'auth',
    description: 'Predefined End User role metadata (authenticated, admin).',
    columns: [
      { name: 'name', type: 'text', isPrimaryKey: true },
      { name: 'description', type: 'text' },
      { name: 'created_at', type: 'timestamptz' },
    ],
  },
  {
    name: 'refresh_tokens',
    schema: 'auth',
    description: 'Hashed refresh tokens for End User session rotation.',
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'user_id', type: 'uuid' },
      { name: 'token_hash', type: 'text (hidden)' },
      { name: 'expires_at', type: 'timestamptz' },
      { name: 'revoked_at', type: 'timestamptz' },
    ],
  },
];

export default function ProjectWorkspace({
  developer,
  projects,
  activeProject,
  activeSection,
  selectedTableName,
  onBackHome,
  onSelectProject,
  onSelectSection,
  onSelectTableData,
  onProjectUpdated,
  onProjectDeleted,
  onSignOut,
}) {
  const [copiedKey, setCopiedKey] = useState(false);
  const [waking, setWaking] = useState(false);
  const [overviewTables, setOverviewTables] = useState([]);
  const [overviewTablesLoading, setOverviewTablesLoading] = useState(false);
  const [overviewTablesError, setOverviewTablesError] = useState('');

  useEffect(() => {
    if (!activeProject || activeProject.status !== 'RUNNING' || activeSection !== 'overview') {
      return;
    }
    let active = true;
    setOverviewTablesLoading(true);
    setOverviewTablesError('');
    fetchProjectSchema(activeProject.id)
      .then((data) => {
        if (active) {
          setOverviewTables(data?.schema?.tables || []);
        }
      })
      .catch((err) => {
        if (active) {
          setOverviewTablesError(err.message);
        }
      })
      .finally(() => {
        if (active) {
          setOverviewTablesLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [activeProject?.id, activeProject?.status, activeSection]);

  if (!activeProject) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-center space-y-3">
          <p className="text-sm text-slate-300">Project not found.</p>
          <button
            type="button"
            onClick={onBackHome}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950"
          >
            ← Back to Projects
          </button>
        </div>
      </div>
    );
  }

  const canUseDatabaseTools =
    activeProject.status === 'RUNNING' || activeProject.status === 'PAUSED';

  async function handleQuickStart() {
    setWaking(true);
    try {
      const data = await startProject(activeProject.id);
      if (data.project && onProjectUpdated) {
        onProjectUpdated(data.project);
      }
    } catch {
      await fetchProject(activeProject.id)
        .then((d) => d.project && onProjectUpdated?.(d.project))
        .catch(() => {});
    } finally {
      setWaking(false);
    }
  }

  async function handleCopyKey() {
    if (!activeProject.publicKey || !navigator.clipboard) return;
    await navigator.clipboard.writeText(activeProject.publicKey);
    setCopiedKey(true);
    setTimeout(() => setCopiedKey(false), 1500);
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="border-b border-slate-800 bg-slate-900/90 px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBackHome}
            className="text-base font-bold tracking-tight text-white hover:text-emerald-300"
          >
            LeoDB
          </button>
          <span className="text-slate-600">/</span>
          <button
            type="button"
            onClick={onBackHome}
            className="hidden sm:inline text-xs text-slate-400 hover:text-white"
          >
            Projects
          </button>
          <span className="hidden sm:inline text-slate-600">/</span>
          <select
            value={activeProject.id}
            onChange={(e) => onSelectProject(e.target.value)}
            aria-label="Switch active project"
            className="max-w-[200px] rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-medium text-white focus:border-emerald-500 focus:outline-none"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              STATUS_STYLES[activeProject.status] || STATUS_STYLES.STOPPED
            }`}
          >
            {activeProject.status}
          </span>
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden md:inline text-xs text-slate-400">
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
        <aside className="w-full md:w-60 shrink-0 border-b md:border-b-0 md:border-r border-slate-800 bg-slate-900/40 p-4 space-y-5">
          <button
            type="button"
            onClick={onBackHome}
            className="w-full rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-left text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            ← All Projects
          </button>

          {PROJECT_SIDEBAR_GROUPS.map((group) => (
            <div key={group.group}>
              <div className="px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                {group.group}
              </div>
              <nav className="mt-1.5 space-y-1">
                {group.items.map((item) => {
                  const active = activeSection === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectSection(item.id)}
                      className={`w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm transition ${
                        active
                          ? 'border border-emerald-500/30 bg-emerald-500/15 font-medium text-emerald-300'
                          : 'text-slate-300 hover:bg-slate-800/70'
                      }`}
                    >
                      <span>{item.label}</span>
                      {item.badge && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </div>
          ))}
        </aside>

        <main className="flex-1 p-6 overflow-y-auto">
          <div className="mx-auto max-w-5xl space-y-6">
            {activeProject.status === 'PAUSED' && activeSection !== 'health' && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
                <span>
                  This Project is <strong>PAUSED</strong> due to inactivity. Schema, SQL, or
                  API requests will auto-wake it, or you can wake it manually.
                </span>
                <button
                  type="button"
                  onClick={handleQuickStart}
                  disabled={waking}
                  className="rounded-lg bg-amber-400 px-3 py-1 font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                >
                  {waking ? 'Waking...' : 'Wake Now'}
                </button>
              </div>
            )}

            {activeSection === 'overview' && (
              <div className="space-y-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h1 className="text-xl font-semibold text-white">
                      {activeProject.name}
                    </h1>
                    <p className="font-mono text-xs text-slate-500">
                      {activeProject.id}
                    </p>
                  </div>
                  {activeProject.status === 'RUNNING' && (
                    <button
                      type="button"
                      onClick={() => onSelectSection('schema')}
                      className="rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                    >
                      Open Schema Builder →
                    </button>
                  )}
                </div>

                {activeProject.errorMessage && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300">
                    {activeProject.errorMessage}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                    <div className="text-xs uppercase tracking-wider text-slate-500">
                      Container
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-200 break-all">
                      {activeProject.containerName}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                    <div className="text-xs uppercase tracking-wider text-slate-500">
                      Volume
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-200 break-all">
                      {activeProject.volumeName}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                    <div className="text-xs uppercase tracking-wider text-slate-500">
                      Network
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-200">
                      {activeProject.networkName}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-900 p-4">
                    <div className="text-xs uppercase tracking-wider text-slate-500">
                      SQL Role
                    </div>
                    <div className="mt-1 font-mono text-xs text-slate-200">
                      {activeProject.dbRoleName}
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-900 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-white">
                        Public Key
                      </h2>
                      <p className="text-xs text-slate-400">
                        Use in the <code className="text-slate-200">x-api-key</code> header for data-plane requests.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {activeProject.publicKey && (
                        <button
                          type="button"
                          onClick={handleCopyKey}
                          className="rounded border border-slate-700 px-3 py-1 text-xs text-slate-200 hover:bg-slate-800"
                        >
                          {copiedKey ? 'Copied' : 'Copy Key'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onSelectSection('keys')}
                        className="rounded border border-slate-700 px-3 py-1 text-xs text-emerald-300 hover:bg-slate-800"
                      >
                        Manage Keys →
                      </button>
                    </div>
                  </div>
                  <div className="mt-3 rounded-lg bg-slate-950 px-3 py-2.5 font-mono text-xs text-emerald-300 break-all">
                    {activeProject.publicKey || 'Unavailable while project is not RUNNING'}
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-base font-semibold text-white">Tables</h2>
                      <p className="text-xs text-slate-400">
                        Click any <code className="text-slate-200">public</code> table card to inspect its rows, or view predefined <code className="text-slate-200">auth</code> tables.
                      </p>
                    </div>
                    {activeProject.status === 'RUNNING' && (
                      <button
                        type="button"
                        onClick={() => onSelectSection('schema')}
                        className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                      >
                        Manage Schema →
                      </button>
                    )}
                  </div>

                  {overviewTablesError && (
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
                      {overviewTablesError}
                    </div>
                  )}

                  {activeProject.status !== 'RUNNING' ? (
                    <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 text-xs text-slate-400">
                      Public tables are unavailable while Project status is {activeProject.status}.
                    </div>
                  ) : overviewTablesLoading ? (
                    <div className="rounded-xl border border-slate-800 bg-slate-900 p-5 text-xs text-slate-400">
                      Loading tables...
                    </div>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                      {overviewTables.map((tbl) => (
                        <button
                          key={`public.${tbl.name}`}
                          type="button"
                          onClick={() => onSelectTableData(tbl.name)}
                          className="group rounded-xl border border-slate-800 bg-slate-900 p-4 text-left transition hover:border-emerald-500/40 hover:bg-slate-900/90 flex flex-col justify-between gap-3"
                        >
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-sm font-semibold text-white group-hover:text-emerald-300 truncate">
                                {tbl.name}
                              </span>
                              <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                                public
                              </span>
                            </div>
                            <div className="text-xs text-slate-400">
                              {tbl.columns.length}{' '}
                              {tbl.columns.length === 1 ? 'column' : 'columns'}
                              {tbl.foreignKeys.length > 0
                                ? ` • ${tbl.foreignKeys.length} FK`
                                : ''}
                            </div>
                            <div className="flex flex-wrap gap-1">
                              {tbl.columns.slice(0, 4).map((col) => (
                                <span
                                  key={col.name}
                                  className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
                                >
                                  {col.name}
                                </span>
                              ))}
                              {tbl.columns.length > 4 && (
                                <span className="px-1 text-[10px] text-slate-500">
                                  +{tbl.columns.length - 4} more
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="text-xs font-medium text-emerald-300">
                            View Data →
                          </div>
                        </button>
                      ))}

                      {PREDEFINED_AUTH_TABLES.map((authTbl) => (
                        <button
                          key={`auth.${authTbl.name}`}
                          type="button"
                          onClick={() => onSelectSection('auth')}
                          className="group rounded-xl border border-slate-800 bg-slate-900/70 p-4 text-left transition hover:border-slate-700 flex flex-col justify-between gap-3"
                        >
                          <div className="space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-sm font-semibold text-slate-200 group-hover:text-white truncate">
                                {authTbl.name}
                              </span>
                              <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                                auth • predefined
                              </span>
                            </div>
                            <p className="text-xs text-slate-400">
                              {authTbl.description}
                            </p>
                            <div className="flex flex-wrap gap-1">
                              {authTbl.columns.slice(0, 4).map((col) => (
                                <span
                                  key={col.name}
                                  className="rounded bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                                >
                                  {col.name}
                                </span>
                              ))}
                              {authTbl.columns.length > 4 && (
                                <span className="px-1 text-[10px] text-slate-500">
                                  +{authTbl.columns.length - 4} more
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="text-xs text-slate-400 group-hover:text-slate-200">
                            Reserved Auth Schema →
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeSection === 'schema' &&
              (canUseDatabaseTools ? (
                <SchemaBuilder project={activeProject} />
              ) : (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
                  Schema Builder requires the Project Database to be{' '}
                  <strong>RUNNING</strong> (current status: {activeProject.status}).
                </div>
              ))}

            {activeSection === 'data' &&
              (canUseDatabaseTools ? (
                <TableDataViewer
                  project={activeProject}
                  selectedTableName={selectedTableName}
                  onSelectTable={onSelectTableData}
                  onOpenSchemaBuilder={() => onSelectSection('schema')}
                />
              ) : (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
                  Table Data requires the Project Database to be{' '}
                  <strong>RUNNING</strong> (current status: {activeProject.status}).
                </div>
              ))}

            {activeSection === 'sql' &&
              (canUseDatabaseTools ? (
                <SqlEditor
                  project={activeProject}
                  onOpenAccessRules={() => onSelectSection('rules')}
                  onOpenTableData={(tableName) => onSelectTableData(tableName)}
                  onOpenRestExplorer={() => onSelectSection('rest')}
                />
              ) : (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
                  SQL Editor requires the Project Database to be{' '}
                  <strong>RUNNING</strong> (current status: {activeProject.status}).
                </div>
              ))}

            {activeSection === 'rest' && (
              <RestExplorer
                project={activeProject}
                onOpenSchemaBuilder={() => onSelectSection('schema')}
                onOpenAccessRules={() => onSelectSection('rules')}
              />
            )}

            {activeSection === 'auth' &&
              (canUseDatabaseTools ? (
                <EndUsersAuth project={activeProject} />
              ) : (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
                  End Users &amp; Auth requires the Project Database to be{' '}
                  <strong>RUNNING</strong> (current status: {activeProject.status}).
                </div>
              ))}

            {activeSection === 'rules' &&
              (canUseDatabaseTools ? (
                <AccessRules project={activeProject} />
              ) : (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
                  Access Rules requires the Project Database to be{' '}
                  <strong>RUNNING</strong> (current status: {activeProject.status}).
                </div>
              ))}

            {activeSection === 'keys' && (
              <ServiceKeys
                project={activeProject}
                onProjectUpdated={onProjectUpdated}
              />
            )}

            {activeSection === 'health' && (
              <LifecycleHealth
                project={activeProject}
                onProjectUpdated={onProjectUpdated}
                onProjectDeleted={onProjectDeleted}
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
