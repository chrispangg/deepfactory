import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const CODE_CLASS = "rounded bg-zinc-800/80 px-1 py-0.5 font-mono text-[0.85em] text-zinc-200";

const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noreferrer"
      className="text-emerald-300 underline underline-offset-4 hover:text-emerald-200"
    />
  ),
  // Loading an image an agent chose would tell that server who is reading.
  img: ({ alt, src }) => <span>{alt || (typeof src === "string" ? src : "Image")}</span>,
  pre: ({ node: _node, ...props }) => (
    <pre
      {...props}
      tabIndex={0}
      className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 font-mono text-xs leading-5 text-zinc-200 [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-xs"
    />
  ),
  code: ({ node: _node, ...props }) => (
    <code {...props} className={`${CODE_CLASS} [overflow-wrap:anywhere]`} />
  ),
  table: ({ node: _node, ...props }) => (
    <div className="overflow-x-auto" tabIndex={0} role="group" aria-label="Table">
      <table {...props} className="w-full text-left text-[13px]" />
    </div>
  ),
  th: ({ node: _node, ...props }) => (
    <th {...props} className="border-b border-zinc-700 py-1.5 pr-4 font-medium" />
  ),
  td: ({ node: _node, ...props }) => (
    <td {...props} className="border-b border-zinc-800 py-1.5 pr-4 align-top" />
  ),
};

/** Text an agent wrote. HTML in it is shown as text. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="space-y-3 break-words [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(h1,h2,h3,h4)]:text-zinc-100 [&_blockquote]:border-l-2 [&_blockquote]:border-zinc-700 [&_blockquote]:pl-3 [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

/** One line of our own text, with `code` marks. */
export function InlineCode({ text }: { text: string }) {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className={CODE_CLASS}>
        {part}
      </code>
    ) : (
      part
    ),
  );
}
