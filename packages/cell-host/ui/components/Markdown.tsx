import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Markdown for one answer bubble.
 *
 * Raw HTML is not enabled: the model's text is rendered as markdown only, so a
 * `<script>` in it stays text. A stream that is still arriving may end in the
 * middle of a construct; the renderer shows whatever is parseable so far.
 * Links open in a new tab, because the cell page itself is a single page.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
