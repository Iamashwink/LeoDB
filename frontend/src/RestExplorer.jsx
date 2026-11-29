import { useEffect, useState } from 'react';
import { fetchAccessRules, fetchProjectSchema } from './api.js';
import {
  buildTableRestDocs,
  FILTER_OPERATORS,
  STATUS_CODES,
} from './rest-docs.js';

const METHOD_STYLES = {
  GET: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
  POST: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  PATCH: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  DELETE: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
};

function CopyButton({ value, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    if (!value || !navigator.clipboard) return;
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="rounded border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800"
    >
      {copied ? 'Copied' : label}
    </button>
  );
}

function EndpointExampleCard({
  method,
  endpoint,
  summary,
  requestBody = null,
  rule = null,
}) {
  const isProtected = rule?.mode === 'protected';
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
              METHOD_STYLES[method] || METHOD_STYLES.GET
            }`}
          >
            {method}
          </span>
          <code className="font-mono text-xs text-emerald-300 break-all">{endpoint}</code>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
              isProtected
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
            }`}
          >
            {isProtected ? 'protected' : 'public'}
          </span>
          {isProtected && rule.allowedRoles?.length > 0 && (
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              roles: {rule.allowedRoles.join(', ')}
            </span>
          )}
          {isProtected && rule.ownershipColumn && (
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              owner: {rule.ownershipColumn}
            </span>
          )}
          <CopyButton value={endpoint} label="Copy route" />
        </div>
      </div>

      <p className="text-xs text-slate-400">{summary}</p>

      {requestBody && (
        <div className="text-[11px] text-slate-500">
          Sample payload:{' '}
          <code className="font-mono text-slate-300">
            {JSON.stringify(requestBody)}
          </code>
        </div>
      )}
    </div>
  );
}

export default function RestExplorer({ project, onOpenSchemaBuilder, onOpenAccessRules }) {
  const [activeTab, setActiveTab] = useState('routes');
  const [tables, setTables] = useState([]);
  const [rules, setRules] = useState([]);
  const [selectedTable, setSelectedTable] = useState('__all__');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost:3000';
  const apiKeyPlaceholder = project.publicKey || '<YOUR_PUBLIC_OR_SERVICE_KEY>';

  async function loadExplorerData(isCancelled = () => false) {
    if (project.status !== 'RUNNING') {
      setTables([]);
      setRules([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError('');
    try {
      const [schemaRes, rulesRes] = await Promise.all([
        fetchProjectSchema(project.id),
        fetchAccessRules(project.id).catch(() => ({ rules: [] })),
      ]);
      if (isCancelled()) return;
      const loadedTables = schemaRes.schema?.tables || [];
      setTables(loadedTables);
      setRules(rulesRes.rules || []);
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
    setSelectedTable('__all__');
    let cancelled = false;
    loadExplorerData(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [project.id, project.status]);

  const rulesMap = new Map(
    rules.map((rule) => [`${rule.tableName}:${rule.method}`, rule]),
  );

  const visibleTables =
    selectedTable === '__all__'
      ? tables
      : tables.filter((t) => t.name === selectedTable);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">Dynamic REST Explorer</h1>
          <p className="text-xs text-slate-400">
            Project-specific REST route documentation generated from your{' '}
            <code className="text-slate-200">public</code> schema and Access Rules, alongside PostgREST-style query and filter options.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {project.status === 'RUNNING' && (
            <button
              type="button"
              onClick={() => loadExplorerData()}
              disabled={loading}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              {loading ? 'Refreshing...' : 'Refresh Schema'}
            </button>
          )}
        </div>
      </div>

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Data-Plane Base URL
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-950 px-3 py-2">
              <code className="font-mono text-xs text-slate-200 truncate">
                {origin}
              </code>
              <CopyButton value={origin} />
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Required Routing Header (x-api-key)
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-950 px-3 py-2">
              <code className="font-mono text-xs text-emerald-300 truncate">
                {apiKeyPlaceholder}
              </code>
              {project.publicKey && <CopyButton value={project.publicKey} />}
            </div>
          </div>
        </div>
        <p className="text-[11px] text-slate-400">
          All <code className="text-slate-200">/rest/*</code> and{' '}
          <code className="text-slate-200">/auth/*</code> requests use flat URLs and route by{' '}
          <code className="text-slate-200">x-api-key</code>. Protected routes also require{' '}
          <code className="text-slate-200">Authorization: Bearer &lt;end_user_jwt&gt;</code>{' '}
          unless authenticated with a scoped <code className="text-slate-200">Service Key</code>.
        </p>
      </section>

      <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-1 text-xs">
        <button
          type="button"
          onClick={() => setActiveTab('routes')}
          className={`rounded-md px-3 py-1.5 font-medium transition ${
            activeTab === 'routes'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Example Routes ({tables.length} {tables.length === 1 ? 'table' : 'tables'})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('filters')}
          className={`rounded-md px-3 py-1.5 font-medium transition ${
            activeTab === 'filters'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Query &amp; Filter Options
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('auth')}
          className={`rounded-md px-3 py-1.5 font-medium transition ${
            activeTab === 'auth'
              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          End User Auth Routes
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
          {error}
        </div>
      )}

      {activeTab === 'routes' && (
        <div className="space-y-5">
          {project.status !== 'RUNNING' ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-200">
              Per-table REST route examples require the Project Database to be{' '}
              <strong>RUNNING</strong> (current status: {project.status}). You can still inspect the{' '}
              <button
                type="button"
                onClick={() => setActiveTab('filters')}
                className="underline font-semibold hover:text-white"
              >
                Query &amp; Filter Options
              </button>{' '}
              reference.
            </div>
          ) : loading && tables.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-xs text-slate-400">
              Loading schema routes...
            </div>
          ) : tables.length === 0 ? (
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 space-y-3">
              <p className="text-sm text-slate-300">
                No <code className="text-slate-100">public</code> tables exist in{' '}
                <strong>{project.name}</strong> yet.
              </p>
              <p className="text-xs text-slate-400">
                Create a table in Schema Builder and LeoDB will immediately generate{' '}
                <code className="text-slate-200">/rest/&lt;table&gt;</code> CRUD routes and example queries here.
              </p>
              {onOpenSchemaBuilder && (
                <button
                  type="button"
                  onClick={onOpenSchemaBuilder}
                  className="rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                >
                  Open Schema Builder →
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setSelectedTable('__all__')}
                    className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                      selectedTable === '__all__'
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    All Tables ({tables.length})
                  </button>
                  {tables.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => setSelectedTable(t.name)}
                      className={`rounded-lg border px-2.5 py-1 font-mono text-xs transition ${
                        selectedTable === t.name
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-800 bg-slate-900 text-slate-300 hover:text-white'
                      }`}
                    >
                      /rest/{t.name}
                    </button>
                  ))}
                </div>

                {onOpenAccessRules && (
                  <button
                    type="button"
                    onClick={onOpenAccessRules}
                    className="rounded-lg border border-slate-700 px-3 py-1 text-xs text-slate-300 hover:bg-slate-800"
                  >
                    Configure Access Rules →
                  </button>
                )}
              </div>

              {visibleTables.map((table) => {
                const cols = table.columns || [];
                const docs = buildTableRestDocs(table, tables, {
                  origin,
                  rulesMap,
                });

                return (
                  <section
                    key={table.name}
                    className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-mono text-base font-semibold text-white">
                            public.{table.name}
                          </h2>
                          <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                            /rest/{table.name}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {cols.map((col) => (
                            <span
                              key={col.name}
                              className="rounded bg-slate-950 px-2 py-0.5 font-mono text-[10px] text-slate-300"
                            >
                              {col.name}: <span className="text-slate-500">{col.type}</span>
                              {col.isPrimaryKey ? ' (PK)' : ''}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-3">
                      <EndpointExampleCard
                        method="GET"
                        endpoint={docs.get.url}
                        summary={`Query rows from public.${table.name} with column projection, filter operator, sorting, and pagination.`}
                        rule={docs.get.rule}
                      />

                      {docs.embeds.length > 0 && (
                        <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-4 space-y-2.5">
                          <div className="text-xs font-semibold text-slate-200">
                            Relationship Embedding Examples (via Foreign Keys)
                          </div>
                          <div className="space-y-2">
                            {docs.embeds.map((rel) => (
                              <div
                                key={`${rel.direction}-${rel.select}`}
                                className="rounded border border-slate-800 bg-slate-950 p-3 space-y-1.5"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2">
                                    <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
                                      {rel.direction}
                                    </span>
                                    <span className="font-mono text-[11px] text-slate-400">
                                      {rel.label}
                                    </span>
                                  </div>
                                  <CopyButton value={rel.url} label="Copy route" />
                                </div>
                                <code className="block font-mono text-xs text-emerald-300 break-all">
                                  GET {rel.url}
                                </code>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      <EndpointExampleCard
                        method="POST"
                        endpoint={docs.post.url}
                        summary={`Insert one JSON object (or an array of objects for bulk insert) into public.${table.name}. Returns inserted rows (201).`}
                        requestBody={docs.post.payload}
                        rule={docs.post.rule}
                      />

                      <EndpointExampleCard
                        method="PATCH"
                        endpoint={docs.patch.url}
                        summary={`Update rows in public.${table.name} matching filter query parameters. Only filter params are allowed on PATCH.`}
                        requestBody={docs.patch.payload}
                        rule={docs.patch.rule}
                      />

                      <EndpointExampleCard
                        method="DELETE"
                        endpoint={docs.delete.url}
                        summary={`Delete rows from public.${table.name} matching filter query parameters and return deleted rows.`}
                        rule={docs.delete.rule}
                      />
                    </div>
                  </section>
                );
              })}
            </>
          )}
        </div>
      )}

      {activeTab === 'filters' && (
        <div className="space-y-6">
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                Filter Operators (<code>?&lt;column&gt;=&lt;op&gt;.&lt;value&gt;</code>)
              </h2>
              <p className="text-xs text-slate-400">
                Supported on <code className="text-slate-200">GET</code>,{' '}
                <code className="text-slate-200">PATCH</code>, and{' '}
                <code className="text-slate-200">DELETE</code>. Multiple filters on the same or different columns combine with{' '}
                <code className="text-slate-200">AND</code> (for example{' '}
                <code className="text-slate-200">?price=gte.20&amp;price=lte.100</code>). All values are strictly parameterized.
              </p>
            </div>

            <div className="overflow-x-auto rounded-lg border border-slate-800">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-950 text-[11px] uppercase tracking-wider text-slate-400">
                  <tr>
                    <th className="px-3 py-2.5">Operator</th>
                    <th className="px-3 py-2.5">Syntax</th>
                    <th className="px-3 py-2.5">SQL</th>
                    <th className="px-3 py-2.5">Example</th>
                    <th className="px-3 py-2.5">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800 bg-slate-900/60">
                  {FILTER_OPERATORS.map((item) => (
                    <tr key={item.op} className="align-top">
                      <td className="px-3 py-2.5 font-mono font-semibold text-emerald-300">
                        {item.op}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-slate-200 whitespace-nowrap">
                        {item.syntax}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-slate-400 whitespace-nowrap">
                        {item.sql}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-sky-300">
                        {item.example}
                      </td>
                      <td className="px-3 py-2.5 text-slate-400">{item.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-3">
              <h2 className="text-base font-semibold text-white">
                Column Projection &amp; FK Embedding (<code>select=</code>)
              </h2>
              <ul className="space-y-2 text-xs text-slate-300">
                <li>
                  <strong className="text-white">All columns (default):</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=*</code>
                </li>
                <li>
                  <strong className="text-white">Specific columns:</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=id,title,created_at</code>
                </li>
                <li>
                  <strong className="text-white">M:1 parent or 1:M child embed:</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=id,title,categories(id,name)</code>
                </li>
                <li>
                  <strong className="text-white">Combine wildcard &amp; nested embeds:</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=*,teams(name,tasks(title))</code>
                </li>
                <li>
                  <strong className="text-white">FK disambiguation hint (<code>!</code>):</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=id,addresses!billing_address_id(city)</code>
                </li>
                <li>
                  <strong className="text-white">Output alias (<code>alias:relation</code>):</strong>{' '}
                  <code className="font-mono text-emerald-300">?select=id,billing:addresses!billing_address_id(city)</code>
                </li>
              </ul>
              <p className="text-[11px] text-slate-400 pt-1">
                Default max join depth is <strong>3</strong>, embedded 1:M arrays cap at <strong>100</strong> rows by default, and{' '}
                <code className="text-slate-200">auth.users</code> cannot be embedded over REST (<code className="text-slate-200">400</code>). Embedded tables also enforce Access Rules and row ownership.
              </p>
            </section>

            <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
              <div className="space-y-2">
                <h2 className="text-base font-semibold text-white">
                  Sorting (<code>order=</code>) &amp; Pagination (<code>limit=</code>, <code>offset=</code>)
                </h2>
                <ul className="space-y-2 text-xs text-slate-300">
                  <li>
                    <strong className="text-white">Single / multi-column sort:</strong>{' '}
                    <code className="font-mono text-emerald-300">?order=category.asc,price.desc</code>{' '}
                    <span className="text-slate-400">(direction defaults to <code>asc</code>)</span>
                  </li>
                  <li>
                    <strong className="text-white">Pagination:</strong>{' '}
                    <code className="font-mono text-emerald-300">?limit=25&amp;offset=50</code>
                  </li>
                  <li>
                    <strong className="text-white">Defaults &amp; caps:</strong>{' '}
                    <span className="text-slate-400">
                      Default <code>limit</code> is <strong>100</strong>; maximum <code>limit</code> is <strong>1000</strong> (higher values are clamped). Non-integer or negative values return <code>400</code>.
                    </span>
                  </li>
                </ul>
              </div>

              <div className="space-y-2 border-t border-slate-800 pt-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  HTTP Status Codes
                </h3>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {STATUS_CODES.map((s) => (
                    <div
                      key={s.code}
                      className="rounded bg-slate-950 px-2.5 py-1.5 text-[11px] text-slate-300"
                    >
                      <span className="font-mono font-semibold text-emerald-300">{s.code}</span>{' '}
                      <span className="text-slate-400">— {s.meaning}</span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {activeTab === 'auth' && (
        <div className="space-y-4">
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                Built-in End User Authentication Endpoints (<code>/auth/*</code>)
              </h2>
              <p className="text-xs text-slate-400">
                Use your Project&apos;s <strong className="text-slate-200">Public Key</strong> in{' '}
                <code className="text-slate-200">x-api-key</code> to register, sign in, and refresh End User JWTs stored in{' '}
                <code className="text-slate-200">auth.users</code>.
              </p>
            </div>

            <div className="space-y-3">
              <EndpointExampleCard
                method="POST"
                endpoint={`${origin}/auth/signup`}
                summary="Create an End User account in auth.users and receive an accessToken (JWT) and refreshToken."
                requestBody={{ email: 'user@example.com', password: 'super-secret-password' }}
              />
              <EndpointExampleCard
                method="POST"
                endpoint={`${origin}/auth/login`}
                summary="Authenticate an End User and obtain a fresh role-bearing JWT and rotating refreshToken."
                requestBody={{ email: 'user@example.com', password: 'super-secret-password' }}
              />
              <EndpointExampleCard
                method="POST"
                endpoint={`${origin}/auth/refresh`}
                summary="Rotate a refreshToken and issue a new End User JWT reflecting any updated role."
                requestBody={{ refreshToken: '<REFRESH_TOKEN>' }}
              />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
