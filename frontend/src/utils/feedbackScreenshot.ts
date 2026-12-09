export const SCREENSHOT_LIMIT = 2 * 1024 * 1024;
export const BROKEN_SCREENSHOT = "Не удалось прочитать изображение. Выберите другой файл или уберите его.";
const SIZE_ERROR = "Общий размер изображений больше 2 МиБ. Уменьшите изображения или выберите меньше файлов.";
const MAX_SOURCE_SIZE = 20 * 1024 * 1024;
const MAX_OUTPUT_SIDE = 1600;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

async function screenshotType(file: File) {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const tag = (offset: number) => String.fromCharCode(...head.slice(offset, offset + 4));
  if (PNG_SIGNATURE.every((byte, index) => head[index] === byte) && tag(12) === "IHDR") return "image/png";
  if (head[0] === 255 && head[1] === 216 && head[2] === 255) return "image/jpeg";
  if (tag(0) === "RIFF" && tag(8) === "WEBP") return "image/webp";
  return null;
}

function encodePng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(png => {
    if (png?.type === "image/png") resolve(png);
    else reject(new Error(BROKEN_SCREENSHOT));
  }, "image/png"));
}

/** The file picker accepts the same formats as the task editor, while feedback still stores PNG.
 * Original PNG bytes stay intact. Other formats are decoded one at a time into a bounded canvas. */
export async function prepareScreenshot(file: File, remaining: number): Promise<Blob> {
  if (remaining <= 0) throw new Error(SIZE_ERROR);
  if (file.size > MAX_SOURCE_SIZE) throw new Error("Выберите изображение размером до 20 МиБ.");
  const mime = await screenshotType(file).catch(() => null);
  if (!mime) throw new Error("Выберите исправное изображение PNG, JPEG или WebP.");
  const source = file.type === mime ? file : new Blob([file], { type: mime });
  if (mime === "image/png") {
    if (source.size > remaining) throw new Error(SIZE_ERROR);
    return source;
  }

  const url = URL.createObjectURL(source);
  const canvas = document.createElement("canvas");
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error(BROKEN_SCREENSHOT); });
    const { naturalWidth: width, naturalHeight: height } = image;
    const longest = Math.max(width, height);
    const context = canvas.getContext("2d");
    if (!width || !height || !context) throw new Error(BROKEN_SCREENSHOT);

    const render = (scale: number) => {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return encodePng(canvas);
    };
    const scale = Math.min(1, MAX_OUTPUT_SIDE / longest);
    let png = await render(scale);
    if (png.size > remaining) {
      // One additional pass leaves margin for PNG metadata and non-linear compression.
      const fit = scale * Math.min(0.9, Math.sqrt(remaining / png.size) * 0.85);
      if (longest * fit < 480) throw new Error(SIZE_ERROR);
      png = await render(fit);
    }
    if (!png.size || png.size > remaining) throw new Error(SIZE_ERROR);
    return png;
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

export function screenshotUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(BROKEN_SCREENSHOT));
    reader.readAsDataURL(blob);
  });
}
