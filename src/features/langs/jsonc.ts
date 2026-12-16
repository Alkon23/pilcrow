import { StreamLanguage } from "@codemirror/language";

export const jsonc = StreamLanguage.define({
  startState: () => ({ comment: false }),
  token(stream, state) {
    if (state.comment || stream.match("/*")) {
      state.comment = true;
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.comment = false;
          break;
        }
        stream.next();
      }
      return "blockComment";
    }
    if (stream.eatSpace()) return null;
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match(/"(?:\\.|[^"\\])*"/)) {
      return stream.match(/\s*:/, false) ? "propertyName" : "string";
    }
    if (stream.match(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return "number";
    if (stream.match(/(?:true|false)\b/)) return "bool";
    if (stream.match(/null\b/)) return "null";
    stream.next();
    return null;
  },
  languageData: { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
});
