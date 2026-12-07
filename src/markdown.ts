import MarkdownIt from "markdown-it";
import { isMap, parseDocument } from "yaml";

const markdown = new MarkdownIt({ html: false, linkify: true });

markdown.renderer.rules.image = (tokens, index) => {
  const alt = tokens[index].content;
  return `<span class="muted">[Image${alt ? `: ${markdown.utils.escapeHtml(alt)}` : ""}]</span>`;
};

markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const link = tokens[index];
  const href = link.attrIndex("href");
  if (href !== -1) link.attrs![href][0] = "data-url";
  link.attrSet("tabindex", "0");
  link.attrSet("role", "link");
  return renderer.renderToken(tokens, index, options);
};

function renderBody(text: string, offset = 0): string {
  const env = {};
  const tokens = markdown.parse(text, env);
  for (const token of tokens) {
    if (!token.block || !token.map || token.hidden || token.nesting < 0 || token.type === "inline") continue;
    token.attrSet("data-source-line", String(offset + token.map[0]));
  }
  return markdown.renderer.render(tokens, markdown.options, env);
}

export function renderMarkdown(text: string): string {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening) return renderBody(text);

  const rest = text.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) return renderBody(text);

  const metadata = rest.slice(0, closing.index);
  const document = parseDocument(metadata, { prettyErrors: false });
  if (document.errors.length || !isMap(document.contents)) return renderBody(text);

  const bodyStart = opening[0].length + closing.index + closing[0].length;
  const offset = text.slice(0, bodyStart).split("\n").length - 1;
  return `<details class="frontmatter"><summary>Frontmatter</summary><pre><code>${markdown.utils.escapeHtml(metadata.trimEnd())}</code></pre></details>${renderBody(text.slice(bodyStart), offset)}`;
}
