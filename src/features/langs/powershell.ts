import { StreamLanguage } from "@codemirror/language";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { tags } from "@lezer/highlight";

const declarationPrefix = /(?:^|[;{}])\s*(?:function|filter)\s+(?:(?:global|local|private|script):)?$/i;

export const powershell = StreamLanguage.define({
  ...powerShell,
  tokenTable: { functionName: tags.function(tags.variableName) },
  token(stream, state) {
    const token = powerShell.token(stream, state);
    if ((token === "variable" || token === "builtin") && stream.peek() !== ":"
      && declarationPrefix.test(stream.string.slice(0, stream.start))) return "functionName";
    return token;
  },
});
