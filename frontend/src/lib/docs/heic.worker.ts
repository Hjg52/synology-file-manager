import createDecoder from "libheif-js/libheif/libheif.js";

/**
 * Decodes one HEIC picture to JPEG and answers with it (null on failure).
 * Uses libheif's plain-JavaScript build: the WebAssembly one would need a
 * looser Content-Security-Policy. A worker keeps the page responsive and
 * can be stopped at any moment.
 */
interface HeifImage {
  is_primary(): boolean;
  get_width(): number;
  get_height(): number;
  display(into: ImageData, done: (data: ImageData | null) => void): void;
}
/** The package's own typings leave the decoder class out. */
type Heif = { HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] } };

const MAX_PIXELS = 64_000_000;
const MAX_EDGE = 4096;
const scope = self as unknown as { onmessage: (e: MessageEvent<Uint8Array>) => void; postMessage(m: Blob | null): void };

scope.onmessage = (e) => {
  decode(e.data).then(
    (b) => scope.postMessage(b),
    () => scope.postMessage(null),
  );
};

async function decode(bytes: Uint8Array): Promise<Blob> {
  const lib = createDecoder() as unknown as Heif;
  const images = new lib.HeifDecoder().decode(bytes);
  const image = images.find((i) => i.is_primary()) ?? images[0];
  if (!image) throw new Error("no picture");
  const width = image.get_width();
  const height = image.get_height();
  if (!width || !height || width * height > MAX_PIXELS) throw new Error("size");
  const data = new ImageData(width, height);
  await new Promise<void>((resolve, reject) => image.display(data, (d) => (d ? resolve() : reject(new Error("decode")))));
  const full = new OffscreenCanvas(width, height);
  full.getContext("2d")!.putImageData(data, 0, 0);
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  if (scale === 1) return full.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  const small = new OffscreenCanvas(Math.round(width * scale), Math.round(height * scale));
  small.getContext("2d")!.drawImage(full, 0, 0, small.width, small.height);
  return small.convertToBlob({ type: "image/jpeg", quality: 0.92 });
}
