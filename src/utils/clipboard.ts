import {
  readImage,
  readText,
  writeImage,
  writeText,
} from "@tauri-apps/plugin-clipboard-manager";
import { isTauriRuntime } from "../repository";

/**
 * 读取剪贴板文本：Tauri 环境必须走插件（WebView2 会拒绝 navigator.clipboard.readText），
 * 网页预览兜底 navigator.clipboard。失败返回空串。
 */
export async function readClipboardText(): Promise<string> {
  try {
    if (isTauriRuntime()) return await readText();
    return (await navigator.clipboard?.readText?.()) ?? "";
  } catch {
    return "";
  }
}

/** 写入剪贴板文本：Tauri 环境走插件，网页预览兜底 navigator.clipboard；返回是否写入成功 */
export async function writeClipboardText(value: string): Promise<boolean> {
  if (!value) return false;
  try {
    if (isTauriRuntime()) {
      await writeText(value);
      return true;
    }
    const write = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    if (!write) return false;
    await write(value);
    return true;
  } catch {
    return false;
  }
}

/** 生成图片的 Markdown 文本，作为系统图片剪贴板不可用时的兜底内容 */
export function imageToMarkdown(src: string, alt = "", title?: string): string {
  const safeAlt = alt.replace(/([\\[\]])/g, "\\$1");
  const safeTitle = title
    ? ` "${title.replace(/"/g, "&quot;")}"`
    : "";
  return `![${safeAlt}](${src}${safeTitle})`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** 将任意浏览器可解码图片统一转成 PNG Blob，便于写入系统图片剪贴板 */
async function loadPngBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`图片加载失败：${response.status}`);
  const sourceBlob = await response.blob();
  if (sourceBlob.type === "image/png") return sourceBlob;

  const bitmap = await createImageBitmap(sourceBlob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 上下文不可用");
  context.drawImage(bitmap, 0, 0);
  bitmap.close?.();

  const pngBlob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png")
  );
  if (!pngBlob) throw new Error("图片编码为 PNG 失败");
  return pngBlob;
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * 复制图片：优先写系统位图；网页环境同时写 HTML/Markdown，
 * 位图写入失败时退化为 Markdown 文本，保证应用内复制/剪切不丢内容。
 */
export async function writeClipboardImage(
  src: string,
  markdownFallback?: string
): Promise<boolean> {
  if (!src) return false;
  const markdown = markdownFallback || imageToMarkdown(src);

  try {
    const pngBlob = await loadPngBlob(src);

    if (isTauriRuntime()) {
      await writeImage(new Uint8Array(await pngBlob.arrayBuffer()));
      return true;
    }

    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([
        new ClipboardItem({
          "image/png": pngBlob,
          "text/html": new Blob(
            [`<img src="${escapeHtmlAttribute(src)}" alt=""/>`],
            { type: "text/html" }
          ),
          "text/plain": new Blob([markdown], { type: "text/plain" }),
        }),
      ]);
      return true;
    }
  } catch {
    // 跨域污染、图片解码失败或系统剪贴板拒绝图片格式时，走 Markdown 兜底
  }

  return writeClipboardText(markdown);
}

/** 读取剪贴板图片并转为 dataURL；没有图片或读取失败时返回 null */
export async function readClipboardImageDataUrl(): Promise<string | null> {
  try {
    if (isTauriRuntime()) {
      const image = await readImage();
      const [rgba, size] = await Promise.all([image.rgba(), image.size()]);
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) return null;

      const pixels = new Uint8ClampedArray(rgba.length);
      pixels.set(rgba);
      context.putImageData(
        new ImageData(pixels, size.width, size.height),
        0,
        0
      );
      return canvas.toDataURL("image/png");
    }

    if (!navigator.clipboard?.read) return null;
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imageType = item.types.find((type) => type.startsWith("image/"));
      if (!imageType) continue;
      const blob = await item.getType(imageType);
      return blobToDataUrl(blob);
    }
    return null;
  } catch {
    return null;
  }
}
