import { useEffect, useState } from 'react';
import { fetchProjectSchema, fetchTableRows } from './api.js';

const PAGE_SIZE = 50;

function formatCellValue(value) {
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

export default function TableDataViewer({
  project,
  selectedTableName,
  onSelectTable,
  onOpenSchemaBuilder,
}) {
  const [tables, setTables] = useState([]);
  const [schemaLoading, setSchemaLoading] = useState(true);
  const [tableData, setTableData] = useState(null);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setSchemaLoading(true);
    setError('');
    fetchProjectSchema(project.id)
      .then((data) => {
        if (!active) return;
        const list = data?.schema?.tables || [];
        setTables(list);
        if (list.length > 0 && (!selectedTableName || !list.some((t) => t.name === selectedTableName))) {
          onSelectTable(list[0].name);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setSchemaLoading(false);
      });
    return () => {
      active = false;
    };
  }, [project.id]);

  useEffect(() => {
    setOffset(0);
  }, [project.id, selectedTableName]);

  async function loadRows(targetTable, targetOffset) {
    if (!targetTable) return;
    setRowsLoading(true);
    setError('');
    try {
      const data = await fetchTableRows(project.id, targetTable, {
        limit: PAGE_SIZE,
        offset: targetOffset,
      });
      setTableData(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setRowsLoading(false);
    }
  }

  useEffect(() => {
    if (!selectedTableName) {
      setTableData(null);
      return;
    }
    loadRows(selectedTableName, offset);
  }, [project.id, selectedTableName, offset]);

  const activeTableMeta =
    tableData?.table || tables.find((t) => t.name === selectedTableName) || null;
  const rows = tableData?.rows || [];
  const totalCount = tableData?.totalCount ?? 0;
  const startRow = totalCount === 0 ? 0 : offset + 1;
  const endRow = Math.min(offset + rows.length, totalCount);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-white">Table Data</h1>
          <p className="text-xs text-slate-400">
            Browse rows stored in your Project&apos;s <code className="text-slate-200">public</code> tables.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {selectedTableName && (
            <button
              type="button"
              disabled={rowsLoading}
              onClick={() => loadRows(selectedTableName, offset)}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              {rowsLoading ? 'Refreshing...' : 'Refresh'}
            </button>
          )}
          <button
            type="button"
            onClick={onOpenSchemaBuilder}
            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Schema Builder →
          </button>
        </div>
      </div>

      {schemaLoading ? (
        <div className="rounded-xl border border-slate-800 bg-slate-900 p-6 text-sm text-slate-400">
          Loading tables...
        </div>
      ) : tables.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-800 bg-slate-900/50 p-8 text-center space-y-3">
          <p className="text-sm text-slate-300">
            No tables exist in <code className="text-slate-100">public</code> yet.
          </p>
          <button
            type="button"
            onClick={onOpenSchemaBuilder}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Create Table in Schema Builder
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {tables.map((t) => {
              const active = t.name === selectedTableName;
              return (
                <button
                  key={t.name}
                  type="button"
                  onClick={() => onSelectTable(t.name)}
                  className={`rounded-lg border px-3 py-1.5 font-mono text-xs transition ${
                    active
                      ? 'border-emerald-500/40 bg-emerald-500/15 font-semibold text-emerald-300'
                      : 'border-slate-800 bg-slate-900 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  {t.name}
                </button>
              );
            })}
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          {activeTableMeta && (
            <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-900">
              <div className="flex items-center justify-between border-b border-slate-800 bg-slate-950/60 px-4 py-2.5 text-xs">
                <span className="font-mono font-semibold text-white">
                  public.{activeTableMeta.name}
                </span>
                <span className="text-slate-400">
                  {totalCount} {totalCount === 1 ? 'row' : 'rows'}
                </span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead className="border-b border-slate-800 bg-slate-950/40 text-xs">
                    <tr>
                      <th className="w-12 border-r border-slate-800/80 px-3 py-2.5 font-mono text-[11px] font-medium text-slate-500">
                        #
                      </th>
                      {activeTableMeta.columns.map((col) => (
                        <th
                          key={col.name}
                          className="border-r border-slate-800/80 last:border-r-0 px-3 py-2.5 whitespace-nowrap"
                        >
                          <div className="flex items-center gap-1.5 font-mono text-xs font-semibold text-slate-200">
                            <span>{col.name}</span>
                            {col.isPrimaryKey && (
                              <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-300">
                                PK
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[10px] font-normal text-slate-500">
                            {col.type}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {rowsLoading && rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={activeTableMeta.columns.length + 1}
                          className="px-4 py-8 text-center text-xs text-slate-400"
                        >
                          Loading rows...
                        </td>
                      </tr>
                    ) : rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={activeTableMeta.columns.length + 1}
                          className="px-4 py-8 text-center text-xs text-slate-400"
                        >
                          No rows in <code className="text-slate-200">public.{activeTableMeta.name}</code> yet.
                        </td>
                      </tr>
                    ) : (
                      rows.map((row, rowIndex) => (
                        <tr
                          key={rowIndex}
                          className="hover:bg-slate-800/35 transition"
                        >
                          <td className="border-r border-slate-800/60 px-3 py-2 font-mono text-[11px] text-slate-500">
                            {offset + rowIndex + 1}
                          </td>
                          {activeTableMeta.columns.map((col) => (
                            <td
                              key={col.name}
                              className="max-w-xs truncate border-r border-slate-800/60 last:border-r-0 px-3 py-2 align-top"
                              title={
                                row[col.name] === null || row[col.name] === undefined
                                  ? 'NULL'
                                  : typeof row[col.name] === 'object'
                                    ? JSON.stringify(row[col.name])
                                    : String(row[col.name])
                              }
                            >
                              {formatCellValue(row[col.name])}
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {totalCount > PAGE_SIZE && (
                <div className="flex items-center justify-between border-t border-slate-800 bg-slate-950/50 px-4 py-2.5 text-xs text-slate-400">
                  <span>
                    Showing {startRow}–{endRow} of {totalCount}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={offset === 0 || rowsLoading}
                      onClick={() => setOffset((prev) => Math.max(prev - PAGE_SIZE, 0))}
                      className="rounded border border-slate-700 px-2.5 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={offset + PAGE_SIZE >= totalCount || rowsLoading}
                      onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                      className="rounded border border-slate-700 px-2.5 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
