import type {
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryGroupItem,
  AttachmentLibraryKind,
  AttachmentLibraryListInput,
  AttachmentLibraryListResult,
} from "@t3tools/contracts";
import { binaryPreviewKind, filePreviewKind, officePreviewKind } from "@t3tools/shared/filePreview";
import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";
import { audioMimeType } from "@t3tools/shared/mediaPreview";
import { videoMimeType } from "@t3tools/shared/video";
import { formatAttachmentSize } from "./attachments.ts";

export type AttachmentLibraryMediaKind = "image" | "video" | "audio" | "file";

export function attachmentLibraryMediaKind(
  item: Pick<AttachmentLibraryGroupItem, "isImage" | "attachmentType" | "name" | "mimeType">,
): AttachmentLibraryMediaKind {
  if (item.isImage) return "image";
  if (item.attachmentType === "file" && videoMimeType(item) !== null) return "video";
  if (item.attachmentType === "file" && audioMimeType(item) !== null) return "audio";
  return "file";
}

export function attachmentExtensionLabel(
  item: Pick<AttachmentLibraryGroupItem, "name" | "mimeType">,
): string {
  const officeKind = officePreviewKind(item);
  if (officeKind) return officeKind.toUpperCase();
  if (/\.webm-audio$/i.test(item.name)) return "WEBM";
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(item.name);
  const binaryKind = binaryPreviewKind(item);
  if (binaryKind) {
    return extMatch?.[1]
      ? extMatch[1].toUpperCase()
      : binaryKind === "sqlite"
        ? "SQLITE"
        : "ARCHIVE";
  }
  const previewKind = filePreviewKind(item);
  if (previewKind === "pdf") return "PDF";
  if (extMatch?.[1]) return extMatch[1].toUpperCase();
  switch (previewKind) {
    case "html":
      return "HTML";
    case "markdown":
      return "MD";
    case "mermaid":
      return "MMD";
    case "font":
      return "FONT";
    case "audio":
      return "AUDIO";
    case "video":
      return "VIDEO";
    case "image":
      return "IMG";
    default:
      break;
  }
  const normalizedMime = item.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const subtype = normalizedMime.split("/")[1]?.split("+")[0]?.trim();
  if (
    subtype &&
    subtype.length <= 12 &&
    !GENERIC_MIME_TYPES.has(normalizedMime) &&
    subtype !== "octet-stream" &&
    subtype !== "plain" &&
    !subtype.startsWith("vnd.")
  ) {
    return subtype.toUpperCase();
  }
  return "FILE";
}

function normalizeAttachmentLibraryHiddenTags(
  hiddenTags: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<string> | undefined {
  if (!hiddenTags || hiddenTags.length === 0) return undefined;
  const unique = Array.from(
    new Set(
      hiddenTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0 && tag.length <= 128),
    ),
  )
    .sort()
    .slice(0, 100);
  return unique.length > 0 ? unique : undefined;
}

export function attachmentLibraryFilters(
  input: Pick<
    AttachmentLibraryListInput,
    "projectId" | "kind" | "includeArchived" | "hiddenTags" | "query"
  >,
): AttachmentLibraryListInput & { kind: AttachmentLibraryKind; includeArchived: boolean } {
  const query = input.query?.trim().slice(0, 200);
  const hiddenTags = normalizeAttachmentLibraryHiddenTags(input.hiddenTags);
  return {
    kind: input.kind ?? "all",
    includeArchived: input.includeArchived ?? true,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(hiddenTags ? { hiddenTags } : {}),
    ...(query ? { query } : {}),
  };
}

export function attachmentLibraryFileLabel(
  item: Pick<AttachmentLibraryGroupItem, "sizeBytes" | "mimeType">,
  resolve?: Parameters<typeof formatAttachmentSize>[1],
) {
  return `${item.mimeType} · ${formatAttachmentSize(item.sizeBytes, resolve)}`;
}

// A late continuation belongs to the page that issued it, including when its cursor expired.
export function applyAttachmentLibraryPage(
  previous: AttachmentLibraryListResult | null,
  requestedCursor: string | null,
  result: AttachmentLibraryListResult | AttachmentLibraryCursorExpiredError,
): AttachmentLibraryListResult | null {
  if (requestedCursor !== null && previous?.nextCursor !== requestedCursor) return previous;
  if ("_tag" in result) return null;
  if (requestedCursor === null || !previous) return result;
  if (previous.revision !== result.revision) return null;
  const items = new Map(previous.items.map((item) => [item.groupKey, item]));
  for (const item of result.items) items.set(item.groupKey, item);
  return { ...result, items: [...items.values()] };
}
