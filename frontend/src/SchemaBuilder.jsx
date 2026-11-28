import { useEffect, useState } from 'react';
import {
  alterSchemaTable,
  createSchemaTable,
  dropSchemaTable,
  fetchProjectSchema,
} from './api.js';
import TableCard, {
  COLUMN_TYPES,
  FK_DELETE_ACTIONS,
  buildFkReference,
  makeEmptyColumn,
} from './TableCard.jsx';

function makeStarterColumns() {
  return [
    {
      name: 'id',
      type: 'uuid',
      nullable: false,
      primaryKey: true,
      unique: false,
      defaultValue: 'gen_random_uuid()',
      fkTarget: '',
      fkOnDelete: 'NO ACTION',
    },
    makeEmptyColumn(),
  ];
}

function buildFkOptions(tables) {
  const options = [
    {
      id: 'auth:users:id',
      schema: 'auth',
      table: 'users',
      column: 'id',
      label: 'auth.users(id)',
    },
  ];
  for (const tbl of tables) {
    for (const col of tbl.columns) {
      if (col.isPrimaryKey || col.isUnique) {
        options.push({
          id: `public:${tbl.name}:${col.name}`,
          schema: 'public',
          table: tbl.name,
          column: col.name,
          label: `public.${tbl.name}(${col.name})`,
        });
      }
    }
  }
  return options;
}

export default function SchemaBuilder({ project }) {
  const [schema, setSchema] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [tableName, setTableName] = useState('');
  const [columns, setColumns] = useState(makeStarterColumns);

  async function runSchemaAction(action) {
    setError('');
    setBusy(true);
    try {
      const data = await action();
      setSchema(data.schema);
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function loadSchema(refresh = false) {
    setError('');
    try {
      const data = await fetchProjectSchema(project.id, { refresh });
      setSchema(data.schema);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    loadSchema(false);
  }, [project.id]);

  function updateColumn(index, patch) {
    setColumns((prev) => prev.map((col, idx) => (idx === index ? { ...col, ...patch } : col)));
  }

  const fkOptions = buildFkOptions(schema?.tables || []);

  async function handleCreateTable(event) {
    event.preventDefault();
    const validCols = columns.filter((c) => c.name.trim());
    if (!tableName.trim() || validCols.length === 0) return;

    const ok = await runSchemaAction(() =>
      createSchemaTable(project.id, {
        name: tableName.trim(),
        columns: validCols.map((col) => ({
          name: col.name.trim(),
          type: col.type,
          nullable: col.primaryKey ? false : col.nullable,
          primaryKey: col.primaryKey,
          unique: col.unique,
          defaultValue: col.defaultValue.trim() || undefined,
          references: buildFkReference(col.fkTarget, fkOptions, col.fkOnDelete),
        })),
      }),
    );

    if (ok) {
      setTableName('');
      setColumns(makeStarterColumns());
    }
  }

  return (
    <div className="mt-4 space-y-4 rounded-lg border border-slate-800 bg-slate-900/90 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-white">
            Visual Schema Builder — {project.name}
          </h4>
          <p className="text-xs text-slate-400">
            Manage tables in <code className="text-slate-200">public</code>. Foreign keys can reference{' '}
            <code className="text-slate-200">auth.users(id)</code>; the{' '}
            <code className="text-slate-200">auth</code> schema is reserved and protected.
          </p>
        </div>
        <button
          type="button"
          disabled={loading || busy}
          onClick={() => loadSchema(true)}
          className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
        >
          Refresh Schema
        </button>
      </div>

      {error && (
        <div className="rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      <form onSubmit={handleCreateTable} className="space-y-3 rounded-lg border border-slate-800 bg-slate-950/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Create Table
          </span>
          <input
            type="text"
            required
            placeholder="table_name"
            value={tableName}
            onChange={(e) => setTableName(e.target.value)}
            className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs text-white focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="space-y-2">
          {columns.map((col, idx) => (
            <div key={idx} className="flex flex-wrap items-center gap-2 text-xs">
              <input
                type="text"
                placeholder="column_name"
                value={col.name}
                onChange={(e) => updateColumn(idx, { name: e.target.value })}
                className="w-32 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-white"
              />
              <select
                value={col.type}
                onChange={(e) => updateColumn(idx, { type: e.target.value })}
                className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
              >
                {COLUMN_TYPES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              <input
                type="text"
                placeholder="Default"
                value={col.defaultValue}
                onChange={(e) => updateColumn(idx, { defaultValue: e.target.value })}
                className="w-32 rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-white"
              />
              <select
                value={col.fkTarget}
                onChange={(e) => updateColumn(idx, { fkTarget: e.target.value })}
                className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
              >
                <option value="">No FK</option>
                {fkOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>FK → {opt.label}</option>
                ))}
              </select>
              {col.fkTarget && (
                <select
                  value={col.fkOnDelete}
                  onChange={(e) => updateColumn(idx, { fkOnDelete: e.target.value })}
                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
                >
                  {FK_DELETE_ACTIONS.map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              )}
              <label className="flex items-center gap-1 text-slate-300">
                <input
                  type="checkbox"
                  checked={col.primaryKey}
                  onChange={(e) => updateColumn(idx, { primaryKey: e.target.checked })}
                />
                PK
              </label>
              <label className="flex items-center gap-1 text-slate-300">
                <input
                  type="checkbox"
                  checked={col.primaryKey ? false : col.nullable}
                  disabled={col.primaryKey}
                  onChange={(e) => updateColumn(idx, { nullable: e.target.checked })}
                />
                Null
              </label>
              <label className="flex items-center gap-1 text-slate-300">
                <input
                  type="checkbox"
                  checked={col.unique}
                  onChange={(e) => updateColumn(idx, { unique: e.target.checked })}
                />
                Unique
              </label>
              {columns.length > 1 && (
                <button
                  type="button"
                  onClick={() => setColumns((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-rose-400 hover:text-rose-300"
                >
                  Remove
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between pt-1">
          <button
            type="button"
            onClick={() => setColumns((prev) => [...prev, makeEmptyColumn()])}
            className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
          >
            + Add Column
          </button>
          <button
            type="submit"
            disabled={busy || !tableName.trim()}
            className="rounded bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy ? 'Applying...' : 'Create Table'}
          </button>
        </div>
      </form>

      {loading ? (
        <p className="text-xs text-slate-400">Introspecting public schema...</p>
      ) : !schema || schema.tables.length === 0 ? (
        <p className="text-xs text-slate-400">
          No tables in <code className="text-slate-300">public</code> yet.
        </p>
      ) : (
        <div className="space-y-3">
          {schema.tables.map((tbl) => (
            <TableCard
              key={tbl.name}
              table={tbl}
              fkOptions={fkOptions}
              busy={busy}
              onAlter={(targetTable, payload) =>
                runSchemaAction(() => alterSchemaTable(project.id, targetTable, payload))
              }
              onDrop={(targetTable, cascade) =>
                runSchemaAction(() => dropSchemaTable(project.id, targetTable, { cascade }))
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
