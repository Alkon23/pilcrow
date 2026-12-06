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

export function renderMarkdown(text: string): string {
  const opening = /^\uFEFF?---[ \t]*\r?\n/.exec(text);
  if (!opening) return markdown.render(text);

  const rest = text.slice(opening[0].length);
  const closing = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) return markdown.render(text);

  const metadata = rest.slice(0, closing.index);
  const document = parseDocument(metadata, { prettyErrors: false });
  if (document.errors.length || !isMap(document.contents)) return markdown.render(text);

  const body = rest.slice(closing.index + closing[0].length);
  return `<details class="frontmatter"><summary>Frontmatter</summary><pre><code>${markdown.utils.escapeHtml(metadata.trimEnd())}</code></pre></details>${markdown.render(body)}`;
}
