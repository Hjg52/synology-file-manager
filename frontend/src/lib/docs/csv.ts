/** CSV/TSV parser (RFC 4180 quoting). Values are only ever text: nothing is evaluated. */

export function guessDelimiter(text: string): string {
  const counts = new Map([[",", 0], [";", 0], ["\t", 0], ["|", 0]]);
  let quoted = false;
  // Only the first line outside quotes counts: later lines hold free text.
  for (const c of text.slice(0, 20_000)) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === "\n") break;
    else if (!quoted && counts.has(c)) counts.set(c, counts.get(c)! + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return best[1] > 0 ? best[0] : ",";
}

export function parseCsv(input: string, delimiter?: string, maxRows = Infinity): string[][] {
  const text = input.replace(/^\ufeff/, "");
  const d = delimiter ?? guessDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i < text.length && rows.length < maxRows) {
    let cell = "";
    if (text[i] === '"') {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) {
          cell += text.slice(i);
          i = text.length;
          break;
        }
        cell += text.slice(i, q);
        i = q + 1;
        if (text[i] !== '"') break;
        cell += '"';
        i++;
      }
    }
    // Unquoted text (also anything stray after a closing quote).
    const from = i;
    while (i < text.length && text[i] !== d && text[i] !== "\n" && text[i] !== "\r") i++;
    row.push(cell + text.slice(from, i));
    if (text[i] === d) {
      i++;
      if (i < text.length) continue;
      row.push("");
    }
    if (text[i] === "\r") i++;
    if (text[i] === "\n") i++;
    rows.push(row);
    row = [];
  }
  return rows;
}
