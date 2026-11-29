import { useEffect, useState } from 'react';
import {
  deleteAccessRule,
  fetchAccessRules,
  fetchEndUserRoles,
  fetchProjectSchema,
  upsertAccessRule,
} from './api.js';

const HTTP_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];

function isCompatibleOwnershipType(colType) {
  return colType === 'uuid';
}

function ruleKey(tableName, method) {
  return `${tableName}:${method}`;
}

function buildDraftFromRule(rule) {
  if (!rule) {
    return {
      mode: 'public',
      allowedRoles: [],
      ownershipColumn: '',
    };
  }
  return {
    mode: rule.mode,
    allowedRoles: Array.isArray(rule.allowedRoles) ? [...rule.allowedRoles] : [],
    ownershipColumn: rule.ownershipColumn || '',
  };
}

function areDraftsEqual(a, b) {
  if (a.mode !== b.mode) return false;
  if ((a.ownershipColumn || '') !== (b.ownershipColumn || '')) return false;
  if (a.allowedRoles.length !== b.allowedRoles.length) return false;
  const sortedA = [...a.allowedRoles].sort();
  const sortedB = [...b.allowedRoles].sort();
  return sortedA.every((val, idx) => val === sortedB[idx]);
}

function MethodRuleRow({
  table,
  method,
  persistedRule,
  roles,
  busyKey,
  onSave,
  onReset,
}) {
  const key = ruleKey(table.name, method);
  const [draft, setDraft] = useState(() => buildDraftFromRule(persistedRule));

  useEffect(() => {
    setDraft(buildDraftFromRule(persistedRule));
  }, [persistedRule]);

  const savedDraft = buildDraftFromRule(persistedRule);
  const isDirty = !areDraftsEqual(draft, savedDraft);
  const isBusy = busyKey === key;

  const authUserFkCols = new Set(
    (table.foreignKeys || [])
      .filter(
        (fk) =>
          fk.referencedSchema === 'auth' &&
          fk.referencedTable === 'users' &&
          fk.columns.length === 1,
      )
      .map((fk) => fk.columns[0]),
  );

  const compatibleColumns = (table.columns || []).filter((col) =>
    isCompatibleOwnershipType(col.type),
  );

  function handleModeChange(nextMode) {
    if (nextMode === 'public') {
      setDraft({ mode: 'public', allowedRoles: [], ownershipColumn: '' });
    } else {
      setDraft((prev) => ({ ...prev, mode: 'protected' }));
    }
  }

  function handleToggleRole(roleName) {
    setDraft((prev) => {
      const exists = prev.allowedRoles.includes(roleName);
      return {
        ...prev,
        allowedRoles: exists
          ? prev.allowedRoles.filter((r) => r !== roleName)
          : [...prev.allowedRoles, roleName],
      };
    });
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex w-16 justify-center rounded bg-slate-900 border border-slate-700 px-2 py-1 font-mono text-xs font-semibold text-slate-200">
            {method}
          </span>
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleModeChange('public')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                draft.mode === 'public'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Public
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleModeChange('protected')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                draft.mode === 'protected'
                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Protected
            </button>
          </div>
          {persistedRule?.stale && (
            <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300">
              Stale Rule
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {persistedRule && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onReset(table.name, method)}
              className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
            >
              Reset
            </button>
          )}
          <button
            type="button"
            disabled={isBusy || !isDirty}
            onClick={() => onSave(table.name, method, draft)}
            className="rounded bg-emerald-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
          >
            {isBusy ? 'Saving...' : 'Save Rule'}
          </button>
        </div>
      </div>

      {persistedRule?.stale && persistedRule.staleReason && (
        <div className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {persistedRule.staleReason} — requests fail closed until repaired or reset.
        </div>
      )}

      {draft.mode === 'protected' && (
        <div className="grid gap-4 sm:grid-cols-2 pt-1 border-t border-slate-800/80">
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-slate-400">
              Allowed End User Roles{' '}
              <span className="text-slate-500">(empty = any authenticated role)</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {roles.map((r) => {
                const selected = draft.allowedRoles.includes(r.name);
                return (
                  <button
                    key={r.name}
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleToggleRole(r.name)}
                    className={`rounded-md border px-2 py-1 font-mono text-[11px] transition ${
                      selected
                        ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                        : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {r.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-slate-400">
              Row-Ownership Column <span className="text-slate-500">(matches jwt.sub)</span>
            </label>
            <select
              aria-label={`Ownership column for ${table.name} ${method}`}
              value={draft.ownershipColumn}
              disabled={isBusy}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, ownershipColumn: e.target.value }))
              }
              className="w-full rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-mono text-slate-200 focus:border-emerald-500 focus:outline-none"
            >
              <option value="">None (no row ownership filter)</option>
              {draft.ownershipColumn &&
                !compatibleColumns.some((col) => col.name === draft.ownershipColumn) && (
                  <option value={draft.ownershipColumn} disabled>
                    {draft.ownershipColumn} (missing column)
                  </option>
                )}
              {compatibleColumns.map((col) => (
                <option key={col.name} value={col.name}>
                  {col.name} ({col.type})
                  {authUserFkCols.has(col.name) ? ' -> auth.users(id)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}
    </div>
  );
}

export default function AccessRules({ project }) {
  const [tables, setTables] = useState([]);
  const [roles, setRoles] = useState([]);
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  async function loadAll(isCancelled = () => false) {
    setLoading(true);
    setError('');
    try {
      const [schemaRes, rolesRes, rulesRes] = await Promise.all([
        fetchProjectSchema(project.id),
        fetchEndUserRoles(project.id),
        fetchAccessRules(project.id),
      ]);
      if (isCancelled()) return;
      setTables(schemaRes.schema?.tables || []);
      setRoles(rolesRes.roles || []);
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
    setFeedback('');
    let cancelled = false;
    loadAll(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  async function handleSaveRule(tableName, method, draft) {
    const key = ruleKey(tableName, method);
    setBusyKey(key);
    setError('');
    setFeedback('');
    try {
      const payload =
        draft.mode === 'public'
          ? { mode: 'public' }
          : {
              mode: 'protected',
              allowedRoles: draft.allowedRoles,
              ownershipColumn: draft.ownershipColumn || null,
            };
      const { rule } = await upsertAccessRule(project.id, tableName, method, payload);
      setRules((prev) => {
        const filtered = prev.filter(
          (r) => !(r.tableName === tableName && r.method === method),
        );
        return [...filtered, rule];
      });
      setFeedback(`Saved ${method} rule for "public.${tableName}" (${rule.mode}).`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyKey('');
    }
  }

  async function handleResetRule(tableName, method) {
    const key = ruleKey(tableName, method);
    setBusyKey(key);
    setError('');
    setFeedback('');
    try {
      await deleteAccessRule(project.id, tableName, method);
      setRules((prev) =>
        prev.filter((r) => !(r.tableName === tableName && r.method === method)),
      );
      setFeedback(`Reset ${method} rule for "public.${tableName}" to default public.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyKey('');
    }
  }

  const rulesMap = new Map(rules.map((r) => [ruleKey(r.tableName, r.method), r]));
  const staleRules = rules.filter((r) => r.stale);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">Access Rules</h1>
          <p className="text-xs text-slate-400">
            Configure per-table HTTP route protection, allowed End User roles, and row-ownership columns enforced across root queries, writes, and relationship embeds.
          </p>
        </div>

        <button
          type="button"
          onClick={() => loadAll()}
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

      {staleRules.length > 0 && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2">
          <div className="text-xs font-semibold text-rose-200">
            Stale / Broken Access Rules Detected ({staleRules.length})
          </div>
          <ul className="space-y-1.5 text-xs text-rose-300">
            {staleRules.map((sr) => (
              <li
                key={ruleKey(sr.tableName, sr.method)}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  <code className="font-mono text-rose-200">
                    {sr.method} /rest/{sr.tableName}
                  </code>
                  : {sr.staleReason}
                </span>
                <button
                  type="button"
                  onClick={() => handleResetRule(sr.tableName, sr.method)}
                  className="rounded border border-rose-400/40 px-2 py-0.5 text-[11px] text-rose-100 hover:bg-rose-500/20"
                >
                  Clear Rule
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {loading && tables.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-xs text-slate-400">
          Loading tables and access rules...
        </div>
      ) : tables.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-xs text-slate-400">
          No <code className="text-slate-200">public</code> tables exist yet. Create a table in Schema Builder to configure access rules.
        </div>
      ) : (
        <div className="space-y-5">
          {tables.map((table) => (
            <section
              key={table.name}
              className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="font-mono text-sm font-semibold text-white">
                    public.{table.name}
                  </h2>
                  <span className="rounded-full border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[10px] text-slate-400">
                    /rest/{table.name}
                  </span>
                </div>
                <span className="text-[11px] text-slate-500">
                  Unconfigured methods default to public
                </span>
              </div>

              <div className="space-y-2.5">
                {HTTP_METHODS.map((method) => (
                  <MethodRuleRow
                    key={ruleKey(table.name, method)}
                    table={table}
                    method={method}
                    persistedRule={rulesMap.get(ruleKey(table.name, method)) || null}
                    roles={roles}
                    busyKey={busyKey}
                    onSave={handleSaveRule}
                    onReset={handleResetRule}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
