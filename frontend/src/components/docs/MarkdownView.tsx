import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Nodes, Parent, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { endpoints } from "../../api/client";
import { safeHref } from "../../lib/docs/xml";
import { DocLink, Notice, TOOL, type DocProps } from "./shared";

const MAX = 512 * 1024;

export function parseMarkdown(text: string): Root {
  return fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

/**
 * Markdown, drawn from its syntax tree with React elements. HTML inside the
 * file is shown as the text it is, never as HTML, and pictures are named
 * rather than loaded: a remote one would tell its server the file was opened.
 */
export default function MarkdownView({ item, onReady, onError }: DocProps) {
  const [data, setData] = useState<{ text: string; truncated: boolean } | null>(null);
  const [source, setSource] = useState(false);
  useEffect(() => {
    const ctl = new AbortController();
    endpoints.readText(item.ref, MAX, ctl.signal).then(
      (d) => (setData(d), onReady()),
      () => ctl.signal.aborted || onError(),
    );
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.ref]);
  const body = useMemo(() => (data ? <Markdown text={data.text} /> : null), [data]);
  if (!data) return null;
  return (
    <div className="flex h-full w-full max-w-4xl flex-col">
      <div className="flex shrink-0 justify-end pb-1">
        <button className={`${TOOL} ${source ? "bg-white/15" : ""}`} aria-pressed={source} onClick={() => setSource((s) => !s)}>
          Source
        </button>
      </div>
      {source ? (
        <pre tabIndex={0} className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[#15191c] p-4 font-mono text-[12.5px] leading-relaxed text-white/90">
          {data.text}
        </pre>
      ) : (
        <div tabIndex={0} data-own-swipe className="doc-page doc-prose min-h-0 flex-1 overflow-auto rounded-md px-5 py-6 md:px-12 md:py-10">
          {body}
        </div>
      )}
      {data.truncated && <Notice>Showing the first 512 KB. Download the file to see all of it.</Notice>}
    </div>
  );
}

export function Markdown({ text }: { text: string }) {
  const tree = parseMarkdown(text);
  const defs = new Map<string, string>();
  const notes: Extract<Nodes, { type: "footnoteDefinition" }>[] = [];
  const scan = (n: Nodes) => {
    if (n.type === "definition") defs.set(n.identifier, n.url);
    if (n.type === "footnoteDefinition") notes.push(n);
    if ("children" in n) n.children.forEach(scan);
  };
  scan(tree);

  const all = (n: Parent, depth: number): ReactNode[] => (depth > 100 ? [] : n.children.map((c, i) => <Fragment key={i}>{draw(c as Nodes, depth + 1)}</Fragment>));
  const link = (url: string | undefined, children: ReactNode) => {
    const href = safeHref(url);
    return href ? <DocLink href={href}>{children}</DocLink> : <span title={url}>{children}</span>;
  };
  const picture = (alt: string | null | undefined) => <span className="rounded bg-black/5 px-1.5 text-neutral-500">[picture{alt ? `: ${alt}` : ""}]</span>;
  const draw = (n: Nodes, depth: number): ReactNode => {
    switch (n.type) {
      case "text": return n.value;
      case "html": return n.value.startsWith("<!--") ? null : <code>{n.value}</code>;
      case "paragraph": return <p>{all(n, depth)}</p>;
      case "heading": {
        const H = `h${n.depth}` as const;
        return <H>{all(n, depth)}</H>;
      }
      case "emphasis": return <em>{all(n, depth)}</em>;
      case "strong": return <strong>{all(n, depth)}</strong>;
      case "delete": return <del>{all(n, depth)}</del>;
      case "inlineCode": return <code>{n.value}</code>;
      case "code": return <pre><code>{n.value}</code></pre>;
      case "blockquote": return <blockquote>{all(n, depth)}</blockquote>;
      case "break": return <br />;
      case "thematicBreak": return <hr />;
      case "list": return n.ordered ? <ol start={n.start ?? 1}>{all(n, depth)}</ol> : <ul>{all(n, depth)}</ul>;
      case "listItem":
        return typeof n.checked === "boolean" ? (
          <li className="list-none">
            <input type="checkbox" checked={n.checked} readOnly disabled className="float-left -ml-5 mt-1.5" />
            {all(n, depth)}
          </li>
        ) : (
          <li>{all(n, depth)}</li>
        );
      case "link": return link(n.url, all(n, depth));
      case "linkReference": return link(defs.get(n.identifier), all(n, depth));
      case "image": case "imageReference": return picture(n.alt);
      case "footnoteReference": return <sup>{notes.findIndex((x) => x.identifier === n.identifier) + 1 || "?"}</sup>;
      case "table":
        return (
          <div className="overflow-x-auto">
            <table>
              <tbody>
                {n.children.map((r, y) => (
                  <tr key={y}>
                    {r.children.map((c, x) => {
                      const C = y === 0 ? "th" : "td";
                      return <C key={x} style={{ textAlign: n.align?.[x] ?? undefined }}>{all(c, depth)}</C>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default: return null;
    }
  };
  return (
    <>
      {tree.children.map((c, i) => <Fragment key={i}>{draw(c, 0)}</Fragment>)}
      {notes.length > 0 && (
        <ol className="mt-8 border-t border-black/15 pt-3 text-sm">
          {notes.map((n) => <li key={n.identifier}>{all(n, 0)}</li>)}
        </ol>
      )}
    </>
  );
}
