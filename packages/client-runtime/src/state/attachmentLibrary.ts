import type {
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryGroupItem,
  AttachmentLibraryKind,
  AttachmentLibraryListInput,
  AttachmentLibraryListResult,
} from "@t3tools/contracts";
import { formatAttachmentSize } from "./attachments.ts";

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
