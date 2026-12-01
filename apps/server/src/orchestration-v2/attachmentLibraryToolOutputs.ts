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
import type * as SqlClient from "effect/sql/SqlClient";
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
  const name = item.toolName
    ?.split(/__|[./]/u)
    .at(-1)
    ?.trim();
  const kind = classifyToolActivity({ data: { toolName: name } });
  if (kind === "read" || kind === "search") return null;
  const token = name?.replace(/[_\s-]/gu, "").toLowerCase();
  if (
    token &&
    /^(?:read(?:many|multiple)?(?:media|image|text|binary)?files?|readimages?|viewimage)$/u.test(
      token,
    )
  )
    return null;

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
  const attachmentName = html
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
      name: sanitizeField(attachmentName, 255, "Output"),
      mimeType: html || app ? "text/html" : `video/${extension}`,
      size: 0,
      output: html
        ? { ...fields, kind: "html-render", title: html.title, height: Math.round(html.height) }
        : { ...fields, kind: app ? "mcp-app" : "recording" },
    },
  ]);
}

export const upsertToolAttachments = (
  sql: SqlClient.SqlClient,
  item: {
    readonly id: string;
    readonly threadId: string;
    readonly runId: string | null;
    readonly updatedAt: string;
  },
  metadata: string,
) => sql`
  INSERT INTO orchestration_v2_projection_tool_attachments
    (turn_item_id, slot, thread_id, run_id, created_at, attachment_id, attachment_type, name, mime_type, size_bytes, tool_output_json)
  SELECT ${item.id}, asset.value ->> '$.slot', ${item.threadId}, ${item.runId}, ${item.updatedAt},
    asset.value ->> '$.attachmentId', asset.value ->> '$.type', asset.value ->> '$.name',
    asset.value ->> '$.mimeType', asset.value ->> '$.size', asset.value -> '$.output'
  FROM json_each(${metadata}) asset WHERE 1
  ON CONFLICT(turn_item_id, slot) DO UPDATE SET
    thread_id = excluded.thread_id,
    run_id = excluded.run_id,
    created_at = excluded.created_at,
    attachment_id = excluded.attachment_id,
    attachment_type = excluded.attachment_type,
    name = excluded.name,
    mime_type = excluded.mime_type,
    size_bytes = excluded.size_bytes,
    tool_output_json = excluded.tool_output_json`;
