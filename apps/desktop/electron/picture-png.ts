import { nativeImage } from "electron";

/**
 * A picture as the image worker keeps it: a PNG no larger than the size the
 * call asked for, in its own shape. ChatGPT's image tool draws at its own
 * size (1254 pixels square), above the 1,024 Roblox keeps.
 */
export function pictureToPng(bytes: Buffer, size: string): Buffer | undefined {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return undefined;
  const [width, height] = size.split("x").map(Number);
  const current = image.getSize();
  const scale = Math.min(width / current.width, height / current.height);
  if (!(scale < 1)) return image.toPNG();
  return image.resize({ width: Math.round(current.width * scale), height: Math.round(current.height * scale), quality: "best" }).toPNG();
}
