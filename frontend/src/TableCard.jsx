import { useEffect, useState } from 'react';

export const COLUMN_TYPES = [
  'uuid',
  'text',
  'integer',
  'bigint',
  'numeric',
  'boolean',
  'timestamptz',
  'date',
  'jsonb',
  'serial',
];

export const FK_DELETE_ACTIONS = ['NO ACTION', 'CASCADE', 'SET NULL', 'RESTRICT'];

export function makeEmptyColumn() {
  return {
    name: '',
    type: 'text',
    nullable: true,
    primaryKey: false,
    unique: false,
    defaultValue: '',
    fkTarget: '',
    fkOnDelete: 'NO ACTION',
  };
}

export function buildFkReference(fkTarget, fkOptions, fkOnDelete) {
  if (!fkTarget) return undefined;
  const match = fkOptions.find((opt) => opt.id === fkTarget);
  if (!match) return undefined;
  return {
    schema: match.schema,
    table: match.table,
    column: match.column,
    onDelete: fkOnDelete || 'NO ACTION',
  };
}

export default function TableCard({ table, fkOptions, busy, onAlter, onDrop }) {
  const [newTableName, setNewTableName] = useState(table.name);
  const [addCol, setAddCol] = useState(makeEmptyColumn);
  const [editingCol, setEditingCol] = useState(null);
  const [colPatch, setColPatch] = useState({
    newName: '',
    type: 'text',
    nullable: true,
    defaultValue: '',
  });
  const [cascadeDrop, setCascadeDrop] = useState(false);
  const [uniqueColsInput, setUniqueColsInput] = useState('');

  useEffect(() => {
    setNewTableName(table.name);
  }, [table.name]);

  function startEditCol(col) {
    setEditingCol(col);
    setColPatch({
      newName: col.name,
      type: col.type,
      nullable: col.nullable,
      defaultValue: col.defaultValue || '',
    });
  }

  async function handleAddColumn(event) {
    event.preventDefault();
    if (!addCol.name.trim()) return;
    await onAlter(table.name, {
      addColumns: [
        {
          name: addCol.name.trim(),
          type: addCol.type,
          nullable: addCol.primaryKey ? false : addCol.nullable,
          primaryKey: addCol.primaryKey,
          unique: addCol.unique,
          defaultValue: addCol.defaultValue.trim() || undefined,
          references: buildFkReference(addCol.fkTarget, fkOptions, addCol.fkOnDelete),
        },
      ],
    });
    setAddCol(makeEmptyColumn());
  }

  async function handleSaveColumn(event) {
    event.preventDefault();
    if (!editingCol) return;

    const patch = { name: editingCol.name };
    if (colPatch.newName.trim() !== editingCol.name) {
      patch.newName = colPatch.newName.trim();
    }
    if (colPatch.type !== editingCol.type) {
      patch.type = colPatch.type;
    }
    if (colPatch.nullable !== editingCol.nullable) {
      patch.nullable = colPatch.nullable;
    }
    const initialDefault = editingCol.defaultValue || '';
    if (colPatch.defaultValue.trim() !== initialDefault) {
      patch.defaultValue = colPatch.defaultValue.trim() || null;
    }

    if (Object.keys(patch).length > 1) {
      await onAlter(table.name, { alterColumns: [patch] });
    }
    setEditingCol(null);
  }

  async function handleAddUniqueConstraint(event) {
    event.preventDefault();
    const cols = uniqueColsInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (cols.length === 0) return;
    await onAlter(table.name, {
      addUniqueConstraints: [{ columns: cols }],
    });
    setUniqueColsInput('');
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (newTableName.trim() && newTableName.trim() !== table.name) {
              onAlter(table.name, { newName: newTableName.trim() });
            }
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <span className="font-mono text-xs text-slate-500">public.</span>
          <input
            type="text"
            value={newTableName}
            onChange={(e) => setNewTableName(e.target.value)}
            className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-sm text-white focus:border-emerald-500 focus:outline-none"
          />
          {newTableName.trim() !== table.name && (
            <button
              type="submit"
              disabled={busy}
              className="rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
            >
              Rename
            </button>
          )}
        </form>

        <div className="flex items-center gap-2 text-xs">
          <label className="flex items-center gap-1 text-slate-400">
            <input
              type="checkbox"
              checked={cascadeDrop}
              onChange={(e) => setCascadeDrop(e.target.checked)}
            />
            Cascade
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => onDrop(table.name, cascadeDrop)}
            className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
          >
            Drop Table
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-800 text-slate-400">
            <tr>
              <th className="py-1.5 pr-3">Column</th>
              <th className="py-1.5 pr-3">Type</th>
              <th className="py-1.5 pr-3">Constraints</th>
              <th className="py-1.5 pr-3">Default</th>
              <th className="py-1.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {table.columns.map((col) => {
              const typeOptions = COLUMN_TYPES.includes(col.type)
                ? COLUMN_TYPES
                : [col.type, ...COLUMN_TYPES];

              return (
                <tr key={col.name}>
                  {editingCol?.name === col.name ? (
                    <td colSpan={5} className="py-2">
                      <form onSubmit={handleSaveColumn} className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          required
                          value={colPatch.newName}
                          onChange={(e) => setColPatch({ ...colPatch, newName: e.target.value })}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-white"
                        />
                        <select
                          value={colPatch.type}
                          onChange={(e) => setColPatch({ ...colPatch, type: e.target.value })}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                        >
                          {typeOptions.map((t) => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                        <label className="flex items-center gap-1 text-slate-300">
                          <input
                            type="checkbox"
                            checked={colPatch.nullable}
                            onChange={(e) => setColPatch({ ...colPatch, nullable: e.target.checked })}
                          />
                          Nullable
                        </label>
                        <input
                          type="text"
                          placeholder="Default"
                          value={colPatch.defaultValue}
                          onChange={(e) => setColPatch({ ...colPatch, defaultValue: e.target.value })}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-xs text-white"
                        />
                        <button
                          type="submit"
                          disabled={busy}
                          className="rounded bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950"
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingCol(null)}
                          className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300"
                        >
                          Cancel
                        </button>
                      </form>
                    </td>
                  ) : (
                    <>
                      <td className="py-1.5 pr-3 font-mono text-slate-100">{col.name}</td>
                      <td className="py-1.5 pr-3 font-mono text-slate-300">{col.type}</td>
                      <td className="py-1.5 pr-3 space-x-1">
                        {col.isPrimaryKey && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            PK
                          </span>
                        )}
                        {col.isUnique && !col.isPrimaryKey && (
                          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                            UNIQUE
                          </span>
                        )}
                        <span className="text-slate-400">
                          {col.nullable ? 'NULL' : 'NOT NULL'}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 font-mono text-slate-400">
                        {col.defaultValue || '—'}
                      </td>
                      <td className="py-1.5 text-right space-x-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => startEditCol(col)}
                          className="text-slate-300 hover:text-white"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onAlter(table.name, { dropColumns: [col.name] })}
                          className="text-rose-400 hover:text-rose-300"
                        >
                          Drop
                        </button>
                      </td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {(table.foreignKeys.length > 0 || table.uniqueConstraints.length > 0) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {table.foreignKeys.length > 0 && (
            <div className="rounded border border-slate-800/80 bg-slate-900/60 px-3 py-2 text-xs">
              <div className="font-medium text-slate-300 mb-1">Foreign Keys</div>
              <ul className="space-y-1 font-mono text-slate-400">
                {table.foreignKeys.map((fk) => (
                  <li key={fk.name} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      ({fk.columns.join(', ')}) → {fk.referencedSchema}.{fk.referencedTable}(
                      {fk.referencedColumns.join(', ')}) ON DELETE {fk.onDelete}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAlter(table.name, { dropForeignKeys: [fk.name] })}
                      className="text-rose-400 hover:text-rose-300 shrink-0"
                    >
                      Drop
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {table.uniqueConstraints.length > 0 && (
            <div className="rounded border border-slate-800/80 bg-slate-900/60 px-3 py-2 text-xs">
              <div className="font-medium text-slate-300 mb-1">Unique Constraints</div>
              <ul className="space-y-1 font-mono text-slate-400">
                {table.uniqueConstraints.map((uc) => (
                  <li key={uc.name} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {uc.name}: ({uc.columns.join(', ')})
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onAlter(table.name, { dropUniqueConstraints: [uc.name] })}
                      className="text-rose-400 hover:text-rose-300 shrink-0"
                    >
                      Drop
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <form onSubmit={handleAddColumn} className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3 text-xs">
        <span className="font-medium text-slate-300">Add Column:</span>
        <input
          type="text"
          required
          placeholder="column_name"
          value={addCol.name}
          onChange={(e) => setAddCol({ ...addCol, name: e.target.value })}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-white"
        />
        <select
          value={addCol.type}
          onChange={(e) => setAddCol({ ...addCol, type: e.target.value })}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
        >
          {COLUMN_TYPES.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
        <input
          type="text"
          placeholder="Default (optional)"
          value={addCol.defaultValue}
          onChange={(e) => setAddCol({ ...addCol, defaultValue: e.target.value })}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-white"
        />
        <select
          value={addCol.fkTarget}
          onChange={(e) => setAddCol({ ...addCol, fkTarget: e.target.value })}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-white"
        >
          <option value="">No FK</option>
          {fkOptions.map((opt) => (
            <option key={opt.id} value={opt.id}>FK → {opt.label}</option>
          ))}
        </select>
        {addCol.fkTarget && (
          <select
            value={addCol.fkOnDelete}
            onChange={(e) => setAddCol({ ...addCol, fkOnDelete: e.target.value })}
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
            checked={addCol.nullable}
            onChange={(e) => setAddCol({ ...addCol, nullable: e.target.checked })}
          />
          Nullable
        </label>
        <label className="flex items-center gap-1 text-slate-300">
          <input
            type="checkbox"
            checked={addCol.unique}
            onChange={(e) => setAddCol({ ...addCol, unique: e.target.checked })}
          />
          Unique
        </label>
        <button
          type="submit"
          disabled={busy || !addCol.name.trim()}
          className="rounded bg-slate-800 px-3 py-1 font-medium text-white hover:bg-slate-700 disabled:opacity-50"
        >
          + Add
        </button>
      </form>

      <form onSubmit={handleAddUniqueConstraint} className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-slate-300">Add Unique Index:</span>
        <input
          type="text"
          placeholder="col1, col2"
          value={uniqueColsInput}
          onChange={(e) => setUniqueColsInput(e.target.value)}
          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-white"
        />
        <button
          type="submit"
          disabled={busy || !uniqueColsInput.trim()}
          className="rounded bg-slate-800 px-3 py-1 font-medium text-white hover:bg-slate-700 disabled:opacity-50"
        >
          + Unique
        </button>
      </form>
    </div>
  );
}
