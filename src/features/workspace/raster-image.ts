import { invoke } from "@tauri-apps/api/core";

export type RasterImage = Uint8Array<ArrayBuffer>;

export function isRasterPath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(path);
}

export async function readRasterImage(path: string, previous: RasterImage | null): Promise<RasterImage> {
  const bytes = new Uint8Array(await invoke<ArrayBuffer>("open_image", { path }));
  if (previous?.length === bytes.length) {
    let index = 0;
    while (index < bytes.length && bytes[index] === previous[index]) index++;
    if (index === bytes.length) return previous;
  }
  return bytes;
}
