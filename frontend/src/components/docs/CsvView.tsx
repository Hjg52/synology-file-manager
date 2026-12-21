import { useEffect, useMemo, useState } from "react";
import { endpoints } from "../../api/client";
import { parseCsv } from "../../lib/docs/csv";
import { ext } from "../../lib/media";
import { Grid } from "./Grid";
import { Notice, TOOL, type DocProps } from "./shared";

const MAX = 2 * 1024 * 1024;
const MAX_COLUMNS = 256;

export default function CsvView({ item, onReady, onError }: DocProps) {
  const [data, setData] = useState<{ text: string; truncated: boolean } | null>(null);
  const [header, setHeader] = useState(true);
  useEffect(() => {
    const ctl = new AbortController();
    endpoints.readText(item.ref, MAX, ctl.signal).then(
      (d) => (setData(d), onReady()),
      () => ctl.signal.aborted || onError(),
    );
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.ref]);
  const table = useMemo(() => {
    if (!data) return null;
    // A cut-off file ends mid-row: leave that row out.
    const text = data.truncated ? data.text.slice(0, data.text.lastIndexOf("\n") + 1) || data.text : data.text;
    const rows = parseCsv(text, ext(item.name) === "tsv" ? "\t" : undefined);
    let columns = 0;
    for (const r of rows) columns = Math.max(columns, r.length);
    return {
      wide: columns > MAX_COLUMNS,
      columns: Math.min(columns, MAX_COLUMNS),
      rows: rows.map((r) => r.slice(0, MAX_COLUMNS).map((text) => ({ text, numeric: /^\s*[-+]?[\d.,]*\d%?\s*$/.test(text) }))),
    };
  }, [data, item.name]);
  if (!table) return null;
  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex shrink-0 items-center justify-end gap-2 pb-1 text-xs text-white/50">
        <span className="tabular">
          {(table.rows.length - (header && table.rows.length ? 1 : 0)).toLocaleString()} rows, {table.columns} columns
        </span>
        <button className={`${TOOL} ${header ? "bg-white/15" : ""}`} aria-pressed={header} onClick={() => setHeader((h) => !h)}>
          First row is a header
        </button>
      </div>
      <Grid rows={table.rows} columns={table.columns} header={header} letters={!header} />
      {(data?.truncated || table.wide) && <Notice>{data?.truncated ? "Showing the first 2 MB." : `Showing the first ${MAX_COLUMNS} columns.`} Download the file to see all of it.</Notice>}
    </div>
  );
}
