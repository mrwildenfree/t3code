import {
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryMomentTarget,
  ClientSettingsSchema,
  ClientSettingsPatch,
  MessageId,
  ProjectId,
  ThreadId,
  type AttachmentLibraryGroupItem,
  type AttachmentLibraryListResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  applyAttachmentLibraryPage,
  attachmentLibraryFileLabel,
  attachmentLibraryFilters,
} from "./attachmentLibrary.ts";

const decodeSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodePatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeTarget = Schema.decodeUnknownSync(AttachmentLibraryMomentTarget);

it("reads older settings, preserves an explicit opt-out, and decodes navigation targets", () => {
  expect(decodeSettings({}).showRecentUploadsOnNewThreads).toBe(true);
  expect(decodePatch({})).not.toHaveProperty("showRecentUploadsOnNewThreads");
  const off = { showRecentUploadsOnNewThreads: false };
  expect(decodePatch(off)).toEqual(off);
  expect(decodeSettings(off).showRecentUploadsOnNewThreads).toBe(false);
  expect(decodeTarget({ kind: "sent-message", turnItemId: "tool" })).toEqual({
    kind: "sent-message",
    turnItemId: "tool",
  });
  expect(() =>
    decodeTarget({ kind: "question-answer", turnItemId: "request", questionId: "photo" }),
  ).toThrow();
});

const item = (id: string): AttachmentLibraryGroupItem => ({
  groupKey: "id:" + id,
  attachmentId: id,
  attachmentType: "file",
  isImage: false,
  name: id,
  mimeType: "text/plain",
  sizeBytes: 1024,
  fileAvailable: true,
  dimensions: null,
  latestUsedAt: "2026-11-30",
  firstUsedAt: "2026-11-30",
  usageCount: 1,
  threadCount: 1,
  latestUsage: {
    threadId: ThreadId.make("t"),
    projectId: ProjectId.make("p"),
    projectTitle: "",
    threadTitle: "",
    threadArchived: false,
    messageId: MessageId.make("m"),
    createdAt: "2026-11-30",
    promptSnippet: "",
  },
});
const page = (
  ids: string[],
  nextCursor: string | null,
  revision = 1,
): AttachmentLibraryListResult => ({ items: ids.map(item), nextCursor, revision, totalCount: 3 });

describe("attachment library pages", () => {
  it("appends unique groups in order and replaces overlapping metadata", () => {
    const first = page(["one", "two"], "next");
    const last = {
      ...page(["two", "three"], null),
      items: [{ ...item("two"), usageCount: 2 }, item("three")],
    };
    expect(applyAttachmentLibraryPage(first, "next", last)?.items).toEqual([
      item("one"),
      ...last.items,
    ]);
    expect(applyAttachmentLibraryPage(first, null, last)).toBe(last);
  });
  it("restarts expired continuations and ignores late replies from older cursors", () => {
    const first = page(["one"], "current");
    const expired = new AttachmentLibraryCursorExpiredError({ operation: "list" });
    expect(applyAttachmentLibraryPage(first, "current", expired)).toBeNull();
    expect(applyAttachmentLibraryPage(first, "old", expired)).toBe(first);
    expect(applyAttachmentLibraryPage(first, "current", page(["two"], null, 2))).toBeNull();
    expect(applyAttachmentLibraryPage(null, "old", page(["two"], null))).toBeNull();
  });
  it("produces bounded browse filters and uses the shared file-size formatter", () => {
    expect(attachmentLibraryFilters({ query: "   " })).toEqual({
      kind: "all",
      includeArchived: true,
    });
    expect(
      attachmentLibraryFilters({ includeArchived: false, kind: "images", query: "a".repeat(201) }),
    ).toEqual({ includeArchived: false, kind: "images", query: "a".repeat(200) });
    expect(attachmentLibraryFileLabel(item("one"))).toBe("text/plain · 1 KB");
  });
});
