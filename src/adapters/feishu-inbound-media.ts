/**
 * Feishu Inbound Media Materializer (Permanent Retention — ZERO TTL / ZERO auto-purge).
 * Extracts image/file/media/post attachments from Feishu messages, downloads them idempotently
 * by `(message_id, file_key)` into `<workspace>/inbound-media/`, sniffs MIME via magic bytes,
 * and formats structured local file references for injection into the agent turn.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { field, type FeishuRawClient, type FeishuSdkMessage } from "./feishu-helpers";

export interface FeishuMediaAttachmentSpec {
  readonly resourceType: "image" | "file";
  readonly fileKey: string;
  readonly fileName?: string;
}

export interface MaterializedMediaItem {
  readonly resourceType: "image" | "file";
  readonly fileKey: string;
  readonly fileName?: string;
  readonly ok: boolean;
  readonly localPath?: string;
  readonly mimeType?: string;
  readonly reused?: boolean;
  readonly error?: string;
}

export interface FeishuInboundMediaClient {
  readonly im?: {
    readonly v1?: {
      readonly messageResource?: {
        get(payload: {
          path: { message_id: string; file_key: string };
          params: { type: "image" | "file" };
        }): Promise<unknown>;
      };
    };
  };
  readonly request?: (payload: { url: string; method: string; responseType?: string }) => Promise<unknown>;
}

const SAFE_EXT_RE = /^\.[a-z0-9]{1,10}$/i;

export function sniffMimeAndExt(
  bytes: Uint8Array,
  originalFileName?: string,
): { mimeType: string; ext: string } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mimeType: "image/png", ext: ".png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { mimeType: "image/gif", ext: ".gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return { mimeType: "application/pdf", ext: ".pdf" };
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const origExt = originalFileName ? extname(originalFileName).toLowerCase() : "";
    if (origExt === ".docx" || origExt === ".xlsx" || origExt === ".pptx") {
      return { mimeType: "application/zip", ext: origExt };
    }
    return { mimeType: "application/zip", ext: ".zip" };
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return { mimeType: "application/gzip", ext: ".gz" };
  }
  if (originalFileName) {
    const origExt = extname(originalFileName).toLowerCase();
    if (SAFE_EXT_RE.test(origExt)) {
      const mimeByExt: Record<string, string> = {
        ".txt": "text/plain",
        ".log": "text/plain",
        ".md": "text/markdown",
        ".json": "application/json",
        ".csv": "text/csv",
        ".xml": "application/xml",
        ".yaml": "text/yaml",
        ".yml": "text/yaml",
        ".ts": "text/typescript",
        ".js": "text/javascript",
        ".py": "text/x-python",
        ".go": "text/x-go",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
      };
      return { mimeType: mimeByExt[origExt] ?? "application/octet-stream", ext: origExt };
    }
  }
  // Plain UTF-8 text heuristic (no NUL bytes in sample)
  const sampleLen = Math.min(bytes.length, 512);
  let hasNul = false;
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) {
      hasNul = true;
      break;
    }
  }
  if (sampleLen > 0 && !hasNul) {
    return { mimeType: "text/plain", ext: ".txt" };
  }
  return { mimeType: "application/octet-stream", ext: ".bin" };
}

function parseRawContentJson(rawContent: unknown): Record<string, unknown> | null {
  if (typeof rawContent === "string") {
    const trimmed = rawContent.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (rawContent && typeof rawContent === "object" && !Array.isArray(rawContent)) {
    return rawContent as Record<string, unknown>;
  }
  return null;
}

function collectPostAttachments(
  node: unknown,
  out: FeishuMediaAttachmentSpec[],
  seen: Set<string>,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectPostAttachments(item, out, seen);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.tag === "img" && typeof rec.image_key === "string" && rec.image_key.trim()) {
    const key = rec.image_key.trim();
    if (!seen.has(`image:${key}`)) {
      seen.add(`image:${key}`);
      out.push({ resourceType: "image", fileKey: key });
    }
  } else if (rec.tag === "media" && typeof rec.file_key === "string" && rec.file_key.trim()) {
    const key = rec.file_key.trim();
    if (!seen.has(`file:${key}`)) {
      seen.add(`file:${key}`);
      out.push({
        resourceType: "file",
        fileKey: key,
        ...(typeof rec.file_name === "string" ? { fileName: rec.file_name } : {}),
      });
    }
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object") collectPostAttachments(val, out, seen);
  }
}

/** Extracts all image/file/post attachment specs from a Feishu inbound SDK message. */
export function extractFeishuMediaSpecs(message: FeishuSdkMessage): FeishuMediaAttachmentSpec[] {
  const rawEvent = field(message.raw, "event");
  const rawMsg = field(rawEvent, "message") ?? field(message.raw, "message");
  const msgType = typeof field(rawMsg, "message_type") === "string"
    ? String(field(rawMsg, "message_type")).trim().toLowerCase()
    : "";
  const rawContent = field(rawMsg, "content");
  const parsed = parseRawContentJson(rawContent);
  if (!parsed) return [];

  const specs: FeishuMediaAttachmentSpec[] = [];
  const seen = new Set<string>();

  if (msgType === "image") {
    const imageKey = typeof parsed.image_key === "string" ? parsed.image_key.trim() : "";
    if (imageKey) specs.push({ resourceType: "image", fileKey: imageKey });
    return specs;
  }

  if (msgType === "file" || msgType === "media" || msgType === "audio") {
    const fileKey = typeof parsed.file_key === "string" ? parsed.file_key.trim() : "";
    const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : undefined;
    if (fileKey) {
      specs.push({
        resourceType: "file",
        fileKey,
        ...(fileName ? { fileName } : {}),
      });
    }
    return specs;
  }

  if (msgType === "post") {
    collectPostAttachments(parsed, specs, seen);
    return specs;
  }

  return specs;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function coerceToBytes(response: unknown): Promise<Uint8Array> {
  if (response instanceof Uint8Array) return response;
  if (response instanceof ArrayBuffer) return new Uint8Array(response);
  if (response && typeof response === "object") {
    const rec = response as Record<string, unknown>;
    if (rec.data instanceof Uint8Array) {
      return rec.data;
    }
    if (rec.data instanceof ArrayBuffer) {
      return new Uint8Array(rec.data);
    }
    if (typeof rec.getReadableStream === "function") {
      const stream = (rec.getReadableStream as () => AsyncIterable<Uint8Array>)();
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      }
      return concatUint8Arrays(chunks);
    }
    if (Symbol.asyncIterator in rec) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of rec as AsyncIterable<Uint8Array>) {
        chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      }
      return concatUint8Arrays(chunks);
    }
  }
  throw new Error("unsupported_feishu_media_response");
}

function deterministicBaseName(messageId: string, fileKey: string): string {
  const hash = createHash("sha256").update(`${messageId}:${fileKey}`).digest("hex").slice(0, 16);
  const safeKey = fileKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24) || "media";
  return `${hash}_${safeKey}`;
}

function findExistingMaterializedFile(mediaDir: string, baseName: string): string | null {
  if (!existsSync(mediaDir)) return null;
  try {
    const entries: string[] = readdirSync(mediaDir);
    const match = entries.find((name: string) => name === baseName || name.startsWith(`${baseName}.`));
    return match ? join(mediaDir, match) : null;
  } catch {
    return null;
  }
}

/**
 * Materializes Feishu inbound attachments idempotently to `<workspace>/inbound-media/`
 * with PERMANENT retention (zero TTL / zero auto-purge). Never throws on individual download errors.
 */
export async function materializeFeishuInboundMedia(params: {
  client: FeishuRawClient | FeishuInboundMediaClient;
  message: FeishuSdkMessage;
  workspaceDir?: string;
  inboundMediaDir?: string;
}): Promise<MaterializedMediaItem[]> {
  const specs = extractFeishuMediaSpecs(params.message);
  if (specs.length === 0) return [];

  const mediaDir = resolve(
    params.inboundMediaDir ?? join(params.workspaceDir ?? process.cwd(), "inbound-media"),
  );
  mkdirSync(mediaDir, { recursive: true });

  const mediaClient = params.client as FeishuInboundMediaClient;
  const results: MaterializedMediaItem[] = [];

  for (const spec of specs) {
    const baseName = deterministicBaseName(params.message.messageId, spec.fileKey);
    const existing = findExistingMaterializedFile(mediaDir, baseName);
    if (existing) {
      results.push({
        resourceType: spec.resourceType,
        fileKey: spec.fileKey,
        ...(spec.fileName ? { fileName: spec.fileName } : {}),
        ok: true,
        localPath: existing,
        reused: true,
      });
      continue;
    }

    try {
      let rawResponse: unknown;
      if (typeof mediaClient.im?.v1?.messageResource?.get === "function") {
        rawResponse = await mediaClient.im.v1.messageResource.get({
          path: { message_id: params.message.messageId, file_key: spec.fileKey },
          params: { type: spec.resourceType },
        });
      } else if (typeof mediaClient.request === "function") {
        rawResponse = await mediaClient.request({
          method: "GET",
          url: `/open-apis/im/v1/messages/${encodeURIComponent(params.message.messageId)}/resources/${encodeURIComponent(spec.fileKey)}?type=${spec.resourceType}`,
          responseType: "arraybuffer",
        });
      } else {
        throw new Error("feishu_media_download_api_unavailable");
      }

      const bytes = await coerceToBytes(rawResponse);
      const { mimeType, ext } = sniffMimeAndExt(bytes, spec.fileName);
      const targetPath = join(mediaDir, `${baseName}${ext}`);
      writeFileSync(targetPath, bytes);
      results.push({
        resourceType: spec.resourceType,
        fileKey: spec.fileKey,
        ...(spec.fileName ? { fileName: spec.fileName } : {}),
        ok: true,
        localPath: targetPath,
        mimeType,
        reused: false,
      });
    } catch (err) {
      results.push({
        resourceType: spec.resourceType,
        fileKey: spec.fileKey,
        ...(spec.fileName ? { fileName: spec.fileName } : {}),
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

/** Formats materialized inbound attachments into a structured context block for the agent turn. */
export function formatInboundMediaContext(items: readonly MaterializedMediaItem[]): string {
  if (items.length === 0) return "";
  const lines = ["[飞书入站附件]"];
  for (const item of items) {
    if (item.ok && item.localPath) {
      const label = item.fileName ? `${item.resourceType} (${item.fileName})` : item.resourceType;
      const mime = item.mimeType ? ` [${item.mimeType}]` : "";
      lines.push(`- ${label}${mime}: ${item.localPath}`);
    } else {
      lines.push(`- [附件下载失败: ${item.fileKey}]`);
    }
  }
  return lines.join("\n");
}
