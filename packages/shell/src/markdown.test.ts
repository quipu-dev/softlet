import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./components/Markdown.js";

function html(text: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text }));
}

describe("answer markdown", () => {
  it("renders headings, lists and fenced code", () => {
    const out = html("## 结果\n\n- 一\n- 二\n\n```ts\nconst a = 1;\n```");
    expect(out).toContain("<h2>结果</h2>");
    expect(out).toContain("<li>一</li>");
    expect(out).toContain("<pre><code class=\"language-ts\">const a = 1;");
  });

  it("renders gfm tables and task lists", () => {
    const out = html("| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] 做完\n- [ ] 没做");
    expect(out).toContain("<table>");
    expect(out).toContain("<td>1</td>");
    expect(out).toContain('type="checkbox"');
  });

  it("opens links away from the cell page", () => {
    const out = html("[看这里](https://example.com/x)");
    expect(out).toContain('href="https://example.com/x"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noreferrer noopener"');
  });

  it("keeps raw html as text instead of markup", () => {
    const out = html('<img src=x onerror="alert(1)">');
    expect(out).not.toContain("<img");
    expect(out).not.toContain("onerror=\"alert");
  });

  it("renders only cell-hosted markdown images", () => {
    const local = html("![图](/api/attachment/sha256:abc)");
    expect(local).toContain("<img");
    expect(local).toContain('src="/api/attachment/sha256:abc"');
    expect(local).toContain('loading="lazy"');
    const remote = html("![remote](https://tracker.example/pixel.png)");
    expect(remote).not.toContain("<img");
    expect(remote).toContain("remote");
  });

  it("survives a stream that stops inside a construct", () => {
    expect(() => html("```ts\nconst a = 1")).not.toThrow();
    expect(() => html("**还没写完")).not.toThrow();
  });
});
