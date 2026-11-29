import { useEffect, useState } from 'react';
import {
  createServiceKey,
  fetchProjectSchema,
  fetchServiceKeys,
  revokeServiceKey,
  rotatePublicKey,
  rotateServiceKey,
} from './api.js';

const HTTP_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];

export default function ServiceKeys({ project, onProjectUpdated }) {
  const [serviceKeys, setServiceKeys] = useState([]);
  const [tables, setTables] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const [rotatingPublicKey, setRotatingPublicKey] = useState(false);
  const [copiedPublicKey, setCopiedPublicKey] = useState(false);

  const [revealedSecret, setRevealedSecret] = useState(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [name, setName] = useState('');
  const [fullAccess, setFullAccess] = useState(false);
  const [scopeMap, setScopeMap] = useState({});
  const [customTable, setCustomTable] = useState('');
  const [customTables, setCustomTables] = useState([]);
  const [creating, setCreating] = useState(false);
  const [busyKeyId, setBusyKeyId] = useState('');

  async function loadAll(isCancelled = () => false) {
    setLoading(true);
    setError('');
    try {
      const schemaPromise =
        project.status === 'RUNNING'
          ? fetchProjectSchema(project.id).catch(() => ({ schema: { tables: [] } }))
          : Promise.resolve({ schema: { tables: [] } });
      const [keysRes, schemaRes] = await Promise.all([
        fetchServiceKeys(project.id),
        schemaPromise,
      ]);
      if (isCancelled()) return;
      setServiceKeys(keysRes.serviceKeys || []);
      setTables(schemaRes.schema?.tables || []);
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
    setRevealedSecret(null);
    setScopeMap({});
    setCustomTables([]);
    let cancelled = false;
    loadAll(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [project.id, project.status]);

  async function handleCopy(text, setCopied) {
    if (!text || !navigator.clipboard) return;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  async function handleRotatePublicKey() {
    setRotatingPublicKey(true);
    setError('');
    setFeedback('');
    try {
      const res = await rotatePublicKey(project.id);
      if (res.project && onProjectUpdated) {
        onProjectUpdated(res.project);
      }
      setFeedback('Rotated Public Key. Previous Public Key has been immediately invalidated.');
    } catch (err) {
      setError(err.message);
    } finally {
      setRotatingPublicKey(false);
    }
  }

  function toggleTableMethod(tableName, method) {
    setScopeMap((prev) => {
      const current = new Set(prev[tableName] || []);
      if (current.has(method)) {
        current.delete(method);
      } else {
        current.add(method);
      }
      const next = { ...prev };
      if (current.size === 0) {
        delete next[tableName];
      } else {
        next[tableName] = HTTP_METHODS.filter((m) => current.has(m));
      }
      return next;
    });
  }

  function handleAddCustomTable() {
    const trimmed = customTable.trim();
    if (!trimmed) return;
    const allNames = new Set([
      ...tables.map((t) => t.name),
      ...customTables,
    ]);
    if (!allNames.has(trimmed)) {
      setCustomTables((prev) => [...prev, trimmed]);
    }
    setCustomTable('');
  }

  async function handleCreateKey(event) {
    event.preventDefault();
    if (!name.trim()) return;

    const scopes = Object.entries(scopeMap)
      .filter(([, methods]) => methods.length > 0)
      .map(([table, methods]) => ({ table, methods }));

    if (!fullAccess && scopes.length === 0) {
      setError('Select at least one table and HTTP method, or enable Full Project Access.');
      return;
    }

    setCreating(true);
    setError('');
    setFeedback('');
    try {
      const res = await createServiceKey(project.id, {
        name: name.trim(),
        fullAccess,
        scopes,
      });
      setServiceKeys((prev) => [res.serviceKey, ...prev]);
      setRevealedSecret({
        name: res.serviceKey.name,
        rawKey: res.rawKey,
        action: 'created',
      });
      setName('');
      setFullAccess(false);
      setScopeMap({});
      setFeedback(`Created Service Key "${res.serviceKey.name}".`);
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function handleRotateServiceKey(key) {
    setBusyKeyId(key.id);
    setError('');
    setFeedback('');
    try {
      const res = await rotateServiceKey(project.id, key.id);
      setServiceKeys((prev) => [
        res.serviceKey,
        ...prev.map((item) =>
          item.id === key.id
            ? { ...item, active: false, revokedAt: new Date().toISOString() }
            : item,
        ),
      ]);
      setRevealedSecret({
        name: res.serviceKey.name,
        rawKey: res.rawKey,
        action: 'rotated',
      });
      setFeedback(`Rotated Service Key "${key.name}". Previous key is now revoked.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyKeyId('');
    }
  }

  async function handleRevokeServiceKey(key) {
    setBusyKeyId(key.id);
    setError('');
    setFeedback('');
    try {
      const res = await revokeServiceKey(project.id, key.id);
      setServiceKeys((prev) =>
        prev.map((item) => (item.id === key.id ? res.serviceKey : item)),
      );
      setFeedback(`Revoked Service Key "${key.name}".`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyKeyId('');
    }
  }

  const availableTables = [
    ...tables.map((t) => t.name),
    ...customTables.filter((tName) => !tables.some((t) => t.name === tName)),
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">API Keys &amp; Service Keys</h1>
          <p className="text-xs text-slate-400">
            Manage your Project Public Key for frontend traffic and server-only Service Keys scoped to explicit tables and HTTP methods.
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

      {revealedSecret && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-amber-200">
                Service Key Secret ({revealedSecret.name} — {revealedSecret.action})
              </div>
              <p className="text-xs text-amber-300/90">
                Copy this secret key now. Only a cryptographic hash is stored, so it will never be displayed again.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleCopy(revealedSecret.rawKey, setCopiedSecret)}
                className="rounded-md bg-amber-400 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-300"
              >
                {copiedSecret ? 'Copied' : 'Copy Secret'}
              </button>
              <button
                type="button"
                onClick={() => setRevealedSecret(null)}
                className="rounded-md border border-amber-400/40 px-2.5 py-1 text-xs text-amber-200 hover:bg-amber-500/20"
              >
                Dismiss
              </button>
            </div>
          </div>
          <div className="rounded-lg bg-slate-950 px-3 py-2.5 font-mono text-xs text-amber-200 break-all">
            {revealedSecret.rawKey}
          </div>
        </div>
      )}

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white">Public Key</h2>
            <p className="text-xs text-slate-400">
              Safe for browser/mobile clients via <code className="text-slate-200">x-api-key</code>. Subject to all Access Rules and row ownership.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {project.publicKey && (
              <button
                type="button"
                onClick={() => handleCopy(project.publicKey, setCopiedPublicKey)}
                className="rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
              >
                {copiedPublicKey ? 'Copied' : 'Copy Key'}
              </button>
            )}
            <button
              type="button"
              disabled={rotatingPublicKey}
              onClick={handleRotatePublicKey}
              className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
            >
              {rotatingPublicKey ? 'Rotating...' : 'Rotate Public Key'}
            </button>
          </div>
        </div>
        <div className="rounded-lg bg-slate-950 px-3 py-2.5 font-mono text-xs text-emerald-300 break-all">
          {project.publicKey || 'Unavailable'}
        </div>
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-white">Create Service Key</h2>
          <p className="text-xs text-slate-400">
            Server-side keys bypass End User JWTs and row-ownership filters strictly within their granted scopes.
          </p>
        </div>

        <form onSubmit={handleCreateKey} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-300">
                Key Name
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. billing-worker"
                className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300">
                Permission Mode
              </label>
              <div className="mt-1 grid grid-cols-2 rounded-lg border border-slate-800 bg-slate-950 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setFullAccess(false)}
                  className={`rounded-md py-1.5 font-medium transition ${
                    !fullAccess
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Scoped Tables
                </button>
                <button
                  type="button"
                  onClick={() => setFullAccess(true)}
                  className={`rounded-md py-1.5 font-medium transition ${
                    fullAccess
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Full Project Access
                </button>
              </div>
            </div>
          </div>

          {!fullAccess && (
            <div className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-300">
                  Table &amp; HTTP Method Scopes
                </span>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={customTable}
                    onChange={(e) => setCustomTable(e.target.value)}
                    placeholder="Add table name..."
                    className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs font-mono text-slate-200 placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddCustomTable}
                    className="rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    Add Table
                  </button>
                </div>
              </div>

              {availableTables.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No tables loaded yet. Create tables in Schema Builder or add a table name above.
                </p>
              ) : (
                <div className="space-y-2">
                  {availableTables.map((tableName) => {
                    const selected = scopeMap[tableName] || [];
                    return (
                      <div
                        key={tableName}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2"
                      >
                        <span className="font-mono text-xs text-slate-200">
                          public.{tableName}
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {HTTP_METHODS.map((method) => {
                            const active = selected.includes(method);
                            return (
                              <button
                                key={method}
                                type="button"
                                onClick={() => toggleTableMethod(tableName, method)}
                                className={`rounded border px-2 py-0.5 font-mono text-[11px] transition ${
                                  active
                                    ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                                    : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-slate-200'
                                }`}
                              >
                                {method}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {creating ? 'Creating...' : 'Create Service Key'}
            </button>
          </div>
        </form>
      </section>

      <section className="rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-white">
          Service Keys ({serviceKeys.length})
        </h2>

        {loading && serviceKeys.length === 0 ? (
          <div className="text-xs text-slate-400">Loading service keys...</div>
        ) : serviceKeys.length === 0 ? (
          <div className="text-xs text-slate-400">
            No Service Keys created yet.
          </div>
        ) : (
          <div className="space-y-3">
            {serviceKeys.map((sk) => {
              const isBusy = busyKeyId === sk.id;
              return (
                <div
                  key={sk.id}
                  className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white">
                        {sk.name}
                      </span>
                      <code className="rounded bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                        {sk.keyPrefix}_••••••••
                      </code>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                          sk.active
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                        }`}
                      >
                        {sk.active ? 'Active' : 'Revoked'}
                      </span>
                    </div>

                    {sk.active && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRotateServiceKey(sk)}
                          className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                        >
                          Rotate
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRevokeServiceKey(sk)}
                          className="rounded border border-rose-500/40 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/15 disabled:opacity-50"
                        >
                          Revoke
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {sk.fullAccess ? (
                      <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300">
                        Full Project Access
                      </span>
                    ) : (
                      sk.scopes.map((scope) => (
                        <span
                          key={scope.table}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          {scope.table}: {scope.methods.join(', ')}
                        </span>
                      ))
                    )}
                  </div>

                  <div className="text-[11px] text-slate-500">
                    Created {new Date(sk.createdAt).toLocaleString()}
                    {sk.revokedAt ? ` • Revoked ${new Date(sk.revokedAt).toLocaleString()}` : ''}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
