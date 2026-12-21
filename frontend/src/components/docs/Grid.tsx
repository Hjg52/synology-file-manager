import { useState } from "react";
import { columnName, type SheetCell } from "../../lib/docs/xlsx";

const STEP = 200;

/** Spreadsheet-style grid with sticky headers. Rows are added as you ask, so a long file opens fast on a phone. */
export function Grid({ rows, columns, letters, header }: { rows: (SheetCell | null | undefined)[][]; columns: number; letters?: boolean; header?: boolean }) {
  const [shown, setShown] = useState(STEP);
  const first = header ? rows[0] : undefined;
  const body = header ? rows.slice(1) : rows;
  const head = "sticky top-0 z-10 border-b border-r border-black/15 bg-[#eef1f3] px-2 py-1 text-left font-medium text-[#4a565e]";
  const side = "sticky left-0 border-b border-r border-black/10 bg-[#eef1f3] px-2 py-1 text-right text-[#7b878f] tabular";
  return (
    <div tabIndex={0} data-own-swipe className="doc-page min-h-0 flex-1 overflow-auto rounded-md text-[12.5px]" aria-label="Table">
      <table className="border-separate border-spacing-0">
        <thead>
          <tr>
            <th className={`${head} left-0 z-20`} aria-label="Row" />
            {Array.from({ length: columns }, (_, c) => (
              <th key={c} scope="col" className={`${head} ${letters ? "text-center font-normal" : "whitespace-pre"}`}>
                {letters ? columnName(c) : (first?.[c]?.text ?? "")}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {Array.from({ length: Math.min(shown, body.length) }, (_, r) => (
            <tr key={r}>
              <th scope="row" className={`${side} font-normal`}>{r + 1}</th>
              {Array.from({ length: columns }, (_, c) => {
                const cell = body[r]?.[c];
                if (cell === null) return null;
                const s = cell?.style;
                return (
                  <td
                    key={c}
                    colSpan={cell?.colSpan}
                    rowSpan={cell?.rowSpan && Math.min(cell.rowSpan, shown - r)}
                    className="max-w-[28rem] whitespace-pre-wrap break-words border-b border-r border-black/10 px-2 py-1 align-top"
                    style={{ textAlign: s?.align ?? (cell?.numeric ? "right" : undefined), fontWeight: s?.bold ? 600 : undefined, fontStyle: s?.italic ? "italic" : undefined, color: s?.color, background: s?.background }}
                  >
                    {cell?.text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {body.length > shown && (
        <button className="sticky left-0 m-3 h-9 rounded-lg bg-[#0e7c86] px-3.5 text-[13px] text-white pointer-coarse:h-11" onClick={() => setShown((n) => n + STEP * 2)}>
          Show more rows ({(body.length - shown).toLocaleString()} left)
        </button>
      )}
    </div>
  );
}
