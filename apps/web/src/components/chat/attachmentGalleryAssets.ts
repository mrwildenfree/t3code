import type { AssetResource, AttachmentLibraryGroupItem } from "@t3tools/contracts";
import { resolveT3McpToolPresentation } from "@t3tools/shared/t3McpToolPresentation";

export function attachmentGalleryAsset(
  item: AttachmentLibraryGroupItem,
  disposition: "inline" | "attachment",
): AssetResource {
  if (item.toolOutput?.kind === "image") {
    return {
      _tag: "tool-output-image",
      threadId: item.toolOutput.threadId,
      itemId: item.toolOutput.turnItemId,
      index: item.toolOutput.index,
    };
  }
  return {
    _tag: "attachment",
    attachmentId: item.attachmentId,
    fileName: item.name,
    mimeType: item.mimeType,
    disposition,
  };
}

export function attachmentGalleryToolLabel(toolName: string): string {
  return (
    resolveT3McpToolPresentation(toolName)?.displayName ??
    toolName
      .replace(/^mcp__/u, "")
      .replace(/__|[./]/gu, " · ")
      .replace(/_/gu, " ")
  );
}
