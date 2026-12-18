import { lineChanges } from "./line-diff";

self.onmessage = ({ data }: MessageEvent<{ version: number; bases: [string, string]; text: string }>) => {
  self.postMessage({ version: data.version, changes: lineChanges(...data.bases, data.text) });
};
