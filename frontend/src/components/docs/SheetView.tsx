import { Loader2 } from "lucide-react";
import { useState } from "react";
import { readXlsx } from "../../lib/docs/xlsx";
import { Grid } from "./Grid";
import { Notice, usePart, useZip, type DocProps } from "./shared";

export default function SheetView(props: DocProps) {
  const book = useZip(props, readXlsx)?.doc;
  return book ? <Book book={book} /> : null;
}

function Book({ book }: { book: Awaited<ReturnType<typeof readXlsx>> }) {
  const [at, setAt] = useState(0);
  const { value: sheet, error } = usePart(() => book.load(at), at);
  return (
    <div className="flex h-full w-full flex-col">
      {sheet ? (
        sheet.columns ? <Grid key={at} rows={sheet.rows} columns={sheet.columns} letters /> : <p className="m-auto text-sm text-white/60">This sheet is empty.</p>
      ) : (
        <div className="m-auto text-sm text-white/60">{error ?? <Loader2 className="animate-spin" aria-label="Loading" />}</div>
      )}
      <div role="tablist" aria-label="Sheets" data-own-swipe className="flex shrink-0 gap-1 overflow-x-auto pt-2">
        {book.sheets.map((name, i) => (
          <button key={i} role="tab" aria-selected={i === at} onClick={() => setAt(i)} className={`h-8 shrink-0 rounded-lg px-3 text-xs pointer-coarse:h-10 ${i === at ? "bg-white/20 text-white" : "text-white/70 hover:bg-white/10"}`}>
            {name}
          </button>
        ))}
      </div>
      {sheet?.truncated && <Notice>This sheet is large, so only its first part is shown. Download the file to see all of it.</Notice>}
    </div>
  );
}
