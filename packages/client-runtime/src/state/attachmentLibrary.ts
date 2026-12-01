import type {
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryGroupItem,
  AttachmentLibraryKind,
  AttachmentLibraryListInput,
  AttachmentLibraryListResult,
  ProjectId,
  ThreadId,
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

const ATTACHMENT_UUID_EXT_PATTERN =
  /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-([a-z0-9]{1,10}))?$/i;

/**
 * Matches server-side `parseAttachmentFileExtension` (`AssetAccess.ts`) so document frames only
 * open when the server is allowed to serve `inline` HTML/PDF instead of `Content-Disposition: attachment`.
 */
export function canRenderAttachmentInlineDocument(
  attachmentId: string,
  kind: "pdf" | "html",
): boolean {
  const match = ATTACHMENT_UUID_EXT_PATTERN.exec(attachmentId);
  if (!match) {
    return true;
  }
  const ext = match[1]?.toLowerCase() ?? null;
  return kind === "pdf" ? ext === "pdf" : ext === "html" || ext === "htm";
}

function normalizeUniqueSortedIds<T extends string>(
  ids: ReadonlyArray<T> | null | undefined,
): ReadonlyArray<T> | undefined {
  if (!ids || ids.length === 0) return undefined;
  const unique = Array.from(new Set(ids)).sort() as T[];
  return unique.length > 0 ? unique : undefined;
}

function normalizeAttachmentLibraryHiddenTags(
  hiddenTags: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<string> | undefined {
  if (!hiddenTags || hiddenTags.length === 0) return undefined;
  const unique = Array.from(
    new Set(
      hiddenTags.map((tag) => tag.trim()).filter((tag) => tag.length > 0 && tag.length <= 128),
    ),
  ).sort();
  return unique.length > 0 ? unique : undefined;
}

export function attachmentLibraryFilters(
  input: Pick<
    AttachmentLibraryListInput,
    | "source"
    | "projectId"
    | "projectIds"
    | "kind"
    | "includeArchived"
    | "hiddenTags"
    | "anyEnvironmentHiding"
    | "excludeThreadIds"
    | "visibleDelegatedThreadIds"
    | "query"
  >,
): AttachmentLibraryListInput & { kind: AttachmentLibraryKind; includeArchived: boolean } {
  const query = input.query?.trim().slice(0, 200);
  const hiddenTags = normalizeAttachmentLibraryHiddenTags(input.hiddenTags);
  const normalizedProjectIds: ReadonlyArray<ProjectId> | undefined =
    input.projectIds !== undefined
      ? (Array.from(new Set(input.projectIds)).sort() as ReadonlyArray<ProjectId>)
      : undefined;
  const excludeThreadIds = normalizeUniqueSortedIds<ThreadId>(input.excludeThreadIds);
  const visibleDelegatedThreadIds = normalizeUniqueSortedIds<ThreadId>(
    input.visibleDelegatedThreadIds,
  );
  return {
    ...(input.source === "agent" ? { source: input.source } : {}),
    kind: input.kind ?? "all",
    includeArchived: input.includeArchived ?? true,
    ...(normalizedProjectIds !== undefined
      ? { projectIds: normalizedProjectIds }
      : input.projectId
        ? { projectId: input.projectId }
        : {}),
    ...(hiddenTags ? { hiddenTags } : {}),
    ...(input.anyEnvironmentHiding === true ? { anyEnvironmentHiding: true } : {}),
    ...(excludeThreadIds ? { excludeThreadIds } : {}),
    ...(visibleDelegatedThreadIds ? { visibleDelegatedThreadIds } : {}),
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
