import { useEffect, useState } from 'react';
import {
  executeProjectSql,
  fetchAccessRules,
  fetchProjectSchema,
} from './api.js';

const SQL_SNIPPETS = [
  {
    label: 'Create Table',
    sql: `CREATE TABLE public.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);`,
  },
  {
    label: 'List Public Tables',
    sql: `SELECT tablename, tableowner
FROM pg_catalog.pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;`,
  },
  {
    label: 'Test Auth Guard',
    sql: 'DROP SCHEMA auth CASCADE;',
  },
];

function formatResultCell(value) {
  if (value === null || value === undefined) {
    return (
      <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] italic text-slate-400">
        NULL
      </span>
    );
  }
  if (typeof value === 'boolean') {
    return (
      <span
        className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
          value
            ? 'bg-emerald-500/15 text-emerald-300'
            : 'bg-slate-800 text-slate-300'
        }`}
      >
        {String(value)}
      </span>
    );
  }
  if (typeof value === 'object') {
    return (
      <span className="font-mono text-xs text-sky-300">
        {JSON.stringify(value)}
      </span>
    );
  }
  return <span className="font-mono text-xs text-slate-200">{String(value)}</span>;
}

export default function SqlEditor({
  project,
  onOpenAccessRules,
  onOpenTableData,
  onOpenRestExplorer,
}) {
  const [sql, setSql] = useState(
    "SELECT tablename, tableowner FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename;",
  );
  const [tables, setTables] = useState([]);
  const [staleRules, setStaleRules] = useState([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [activeStatementIdx, setActiveStatementIdx] = useState(0);
  const [pgError, setPgError] = useState(null);
  const [history, setHistory] = useState([]);

  useEffect(() => {
    let active = true;
    setResult(null);
    setPgError(null);
    setActiveStatementIdx(0);
    setHistory([]);

    Promise.all([
      fetchProjectSchema(project.id),
      fetchAccessRules(project.id),
    ])
      .then(([schemaRes, rulesRes]) => {
        if (!active) return;
        setTables(schemaRes?.schema?.tables || []);
        setStaleRules((rulesRes?.rules || []).filter((r) => r.stale));
      })
      .catch(() => {
        // Initial context load failure will surface on execution if the Project Database is unreachable.
      });

    return () => {
      active = false;
    };
  }, [project.id]);

  async function handleRunSql(event) {
    if (event) event.preventDefault();
    if (!sql.trim() || running) return;

    setRunning(true);
    setPgError(null);

    try {
      const data = await executeProjectSql(project.id, sql);
      setResult(data);
      setActiveStatementIdx(Math.max((data.results?.length || 1) - 1, 0));
      setTables(data.schema?.tables || []);
      setStaleRules(data.staleRules || []);
      setHistory((prev) => [
        {
          id: `${Date.now()}-${prev.length}`,
          sql: sql.trim(),
          command: data.command || 'SQL',
          rowCount: data.rowCount ?? 0,
          durationMs: data.durationMs ?? 0,
          ok: true,
        },
        ...prev.slice(0, 7),
      ]);
    } catch (err) {
      setResult(null);
      setPgError({
        message: err.message,
        pgCode: err.pgCode || null,
        detail: err.pgDetail || null,
        hint: err.pgHint || null,
        position: err.pgPosition || null,
      });
      setHistory((prev) => [
        {
          id: `${Date.now()}-${prev.length}`,
          sql: sql.trim(),
          command: err.pgCode || 'ERROR',
          rowCount: null,
          durationMs: null,
          ok: false,
        },
        ...prev.slice(0, 7),
      ]);
      // Refresh stale rule status in case an explicit transaction mutated schema before failing.
      fetchAccessRules(project.id)
        .then((rulesRes) => setStaleRules((rulesRes?.rules || []).filter((r) => r.stale)))
        .catch(() => {});
    } finally {
      setRunning(false);
    }
  }

  function handleKeyDown(event) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      handleRunSql();
    }
  }

  const statements = result?.results || [];
  const activeResult = statements[activeStatementIdx] || result;
  const activeColumns = activeResult?.columns || [];
  const activeRows = activeResult?.rows || [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">Guarded SQL Editor</h1>
          <p className="text-xs text-slate-400">
            Execute PostgreSQL queries and DDL under scoped non-superuser role{' '}
            <code className="text-emerald-300">{project.dbRoleName}</code> (owns{' '}
            <code className="text-slate-200">public</code>, protects{' '}
            <code className="text-amber-300">auth</code>). Schema re-introspects immediately after every run.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenAccessRules}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Access Rules →
          </button>
          <button
            type="button"
            onClick={onOpenRestExplorer}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            REST Explorer →
          </button>
        </div>
      </div>

      {staleRules.length > 0 && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-rose-200">
              Stale / Broken Access Rules Detected ({staleRules.length}) — Affected /rest/* routes are failing closed (403)
            </div>
            <button
              type="button"
              onClick={onOpenAccessRules}
              className="rounded-md border border-rose-400/50 bg-rose-500/20 px-2.5 py-1 text-xs font-medium text-rose-100 hover:bg-rose-500/30"
            >
              Repair in Access Rules →
            </button>
          </div>
          <ul className="space-y-1 text-xs text-rose-300">
            {staleRules.map((sr) => (
              <li key={`${sr.tableName}:${sr.method}`}>
                <code className="font-mono text-rose-200">
                  {sr.method} /rest/{sr.tableName}
                </code>
                : {sr.staleReason}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 space-y-4">
          <form
            onSubmit={handleRunSql}
            className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-slate-400 mr-1">
                  Snippets:
                </span>
                {SQL_SNIPPETS.map((snippet) => (
                  <button
                    key={snippet.label}
                    type="button"
                    onClick={() => setSql(snippet.sql)}
                    className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-300 hover:border-slate-500 hover:text-white"
                  >
                    {snippet.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-slate-500">
                Cmd/Ctrl + Enter to run
              </span>
            </div>

            <textarea
              aria-label="SQL query editor"
              value={sql}
              onChange={(e) => setSql(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={9}
              spellCheck={false}
              placeholder="Write PostgreSQL queries or DDL (e.g. CREATE TABLE public.posts (...);)..."
              className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-emerald-200 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  setSql('');
                  setPgError(null);
                }}
                disabled={running}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                Clear
              </button>
              <button
                type="submit"
                disabled={running || !sql.trim()}
                className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
              >
                {running ? 'Running SQL...' : 'Run SQL'}
              </button>
            </div>
          </form>

          {pgError && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-rose-200">
                  PostgreSQL Error
                </span>
                {pgError.pgCode && (
                  <span className="rounded bg-rose-500/20 border border-rose-500/30 px-1.5 py-0.5 font-mono text-[11px] text-rose-200">
                    SQLSTATE {pgError.pgCode}
                  </span>
                )}
              </div>
              <div className="font-mono text-xs text-rose-300 whitespace-pre-wrap">
                {pgError.message}
              </div>
              {pgError.detail && (
                <div className="text-xs text-rose-300/90">
                  <strong>Detail:</strong> {pgError.detail}
                </div>
              )}
              {pgError.hint && (
                <div className="text-xs text-rose-300/90">
                  <strong>Hint:</strong> {pgError.hint}
                </div>
              )}
              {pgError.position && (
                <div className="text-xs text-rose-300/80">
                  <strong>Position:</strong> character {pgError.position}
                </div>
              )}
            </div>
          )}

          {result && (
            <div className="rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-950/60 px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 font-mono font-semibold text-emerald-300">
                    {activeResult?.command || 'OK'}
                  </span>
                  <span className="text-slate-300">
                    {activeResult?.rowCount ?? 0}{' '}
                    {(activeResult?.rowCount ?? 0) === 1 ? 'row' : 'rows'}
                  </span>
                  {typeof result.durationMs === 'number' && (
                    <span className="text-slate-500">
                      • {result.durationMs} ms
                    </span>
                  )}
                </div>

                {statements.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {statements.map((stmt, idx) => (
                      <button
                        key={`${stmt.command}-${idx}`}
                        type="button"
                        onClick={() => setActiveStatementIdx(idx)}
                        className={`rounded px-2 py-0.5 font-mono text-[11px] ${
                          idx === activeStatementIdx
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
                        }`}
                      >
                        #{idx + 1} {stmt.command || 'STMT'}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {activeColumns.length === 0 ? (
                <div className="p-4 text-xs text-slate-400">
                  Statement completed successfully ({activeResult?.rowCount ?? 0} rows affected). Schema graph refreshed.
                </div>
              ) : activeRows.length === 0 ? (
                <div className="p-4 text-xs text-slate-400">
                  Query returned 0 rows ({activeColumns.length} columns).
                </div>
              ) : (
                <div className="overflow-x-auto max-h-96">
                  <table className="w-full text-left border-collapse">
                    <thead className="bg-slate-950/90 sticky top-0">
                      <tr className="border-b border-slate-800">
                        {activeColumns.map((col) => (
                          <th
                            key={col}
                            className="px-3 py-2 font-mono text-[11px] font-semibold text-slate-300 whitespace-nowrap"
                          >
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {activeRows.map((row, rowIdx) => (
                        <tr key={rowIdx} className="hover:bg-slate-800/30">
                          {activeColumns.map((col) => (
                            <td
                              key={col}
                              className="px-3 py-2 align-top max-w-xs truncate"
                            >
                              {formatResultCell(row[col])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Public Schema ({tables.length})
              </h2>
              <span className="text-[11px] text-emerald-400">Live</span>
            </div>
            {tables.length === 0 ? (
              <p className="text-xs text-slate-500">
                No public tables yet. Run a <code className="text-slate-300">CREATE TABLE</code> statement to create one.
              </p>
            ) : (
              <ul className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {tables.map((tbl) => (
                  <li
                    key={tbl.name}
                    className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setSql(`SELECT * FROM "public"."${tbl.name}" LIMIT 50;`)
                        }
                        className="font-mono text-xs font-semibold text-white hover:text-emerald-300 truncate"
                      >
                        {tbl.name}
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenTableData(tbl.name)}
                        className="text-[11px] text-emerald-300 hover:underline shrink-0"
                      >
                        Rows →
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {tbl.columns.map((col) => (
                        <span
                          key={col.name}
                          className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
                        >
                          {col.name}: {col.type}
                        </span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {history.length > 0 && (
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Session History
              </h2>
              <ul className="space-y-1.5">
                {history.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSql(item.sql)}
                      className="w-full rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-left hover:border-slate-700 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                        <span
                          className={
                            item.ok ? 'text-emerald-300' : 'text-rose-300'
                          }
                        >
                          {item.command}
                        </span>
                        {item.durationMs !== null && (
                          <span className="text-slate-500">
                            {item.durationMs} ms
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-slate-300 truncate">
                        {item.sql}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
