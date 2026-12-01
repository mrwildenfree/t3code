// @effect-diagnostics-next-line nodeBuiltinImport:off -- the synthetic ID hashes coordinates, never image data.
import * as NodeCrypto from "node:crypto";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { mcpAppFileName } from "@t3tools/shared/mcpApp";
import { classifyToolActivity } from "@t3tools/shared/toolActivity";
import {
  htmlRenderFromToolItem,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  mcpAppFromToolItem,
  previewRecordingIdFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import {
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { sanitizeField } from "./attachmentLibraryMoments.ts";

export function toolAttachmentMetadata(
  threadId: string,
  itemId: string,
  item: {
    readonly toolName: string | null;
    readonly output?: unknown;
    readonly viewedImagePath?: string | undefined;
  },
) {
  if (item.output === undefined || item.viewedImagePath !== undefined) return null;
  const kind = classifyToolActivity({ data: { toolName: item.toolName } });
  if (kind === "read" || kind === "search") return null;

  const toolName = sanitizeField(item.toolName ?? "", 160, "Tool");
  const fields = { toolName, turnItemId: itemId, threadId };
  const images = toolOutputImages(item.output).flatMap(({ data, mimeType }, index) => {
    if (!data?.length || data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH) return [];
    const id = NodeCrypto.createHash("sha256")
      .update(JSON.stringify([threadId, itemId, index]))
      .digest("hex");
    const size =
      Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    if (size <= 0) return [];
    return [
      {
        slot: index,
        attachmentId: `tool-${id}`,
        type: "image",
        name: `image-${index + 1}.${mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6)}`,
        mimeType,
        size,
        output: { ...fields, kind: "image", index },
      },
    ];
  });

  const html = htmlRenderFromToolItem(item);
  const app = mcpAppFromToolItem(item);
  const recording = previewRecordingIdFromToolItem(item);
  const attachmentId = html?.attachmentId ?? app?.attachmentId ?? recording;
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (
    attachmentId === undefined ||
    threadSegment === null ||
    parseThreadSegmentFromAttachmentId(attachmentId) !== threadSegment
  )
    return images.length > 0 ? JSON.stringify(images) : null;

  const extension = parseAttachmentFileExtension(attachmentId);
  if (html || app ? extension !== "html" : extension !== "mp4" && extension !== "webm") {
    return images.length > 0 ? JSON.stringify(images) : null;
  }
  const name = html
    ? htmlRenderFileName(html.title)
    : app
      ? mcpAppFileName(app)
      : `recording.${extension}`;
  return JSON.stringify([
    ...images,
    {
      slot: -1,
      attachmentId,
      type: "file",
      name: sanitizeField(name, 255, "Output"),
      mimeType: html || app ? "text/html" : `video/${extension}`,
      size: 0,
      output: html
        ? { ...fields, kind: "html-render", title: html.title, height: Math.round(html.height) }
        : { ...fields, kind: app ? "mcp-app" : "recording" },
    },
  ]);
}
