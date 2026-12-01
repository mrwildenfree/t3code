import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachmentId } from "./chatAttachment.ts";

const groupKey = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const cursor = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const name = TrimmedNonEmptyString.check(Schema.isMaxLength(255));
const mimeType = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const title = Schema.String.check(Schema.isMaxLength(256));
const snippet = Schema.String.check(Schema.isMaxLength(240));
const operation = Schema.Literals(["list", "usages"]);
const hiddenTags = Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
  Schema.isMaxLength(5000),
);
const projectIds = Schema.Array(ProjectId).check(Schema.isMaxLength(200));
const threadIds = Schema.Array(ThreadId).check(Schema.isMaxLength(2000));

export const AttachmentLibraryKind = Schema.Literals(["all", "images", "video", "audio", "files"]);
export type AttachmentLibraryKind = typeof AttachmentLibraryKind.Type;
const AttachmentLibrarySource = Schema.Literals(["uploads", "agent"]);
export type AttachmentLibrarySource = typeof AttachmentLibrarySource.Type;

const toolFields = {
  toolName: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  threadId: ThreadId,
  turnItemId: TurnItemId,
};
export const AttachmentLibraryToolOutput = Schema.Union([
  Schema.Struct({ ...toolFields, kind: Schema.Literal("image"), index: NonNegativeInt }),
  Schema.Struct({ ...toolFields, kind: Schema.Literal("html-render"), title, height: PositiveInt }),
  Schema.Struct({ ...toolFields, kind: Schema.Literals(["mcp-app", "recording"]) }),
]);
export type AttachmentLibraryToolOutput = typeof AttachmentLibraryToolOutput.Type;

export const AttachmentLibraryMomentTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("message"),
    messageId: MessageId,
    attachmentId: Schema.optionalKey(ChatAttachmentId),
    slot: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    kind: Schema.Literal("sent-message"),
    turnItemId: TurnItemId,
    attachmentId: Schema.optionalKey(ChatAttachmentId),
  }),
  Schema.Struct({
    kind: Schema.Literal("tool-output"),
    turnItemId: TurnItemId,
    work: Schema.optionalKey(
      Schema.Struct({ sourceThreadId: ThreadId, runId: RunId, ordinal: NonNegativeInt }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("question-answer"),
    turnItemId: TurnItemId,
    questionId: TrimmedNonEmptyString,
    attachmentId: ChatAttachmentId,
  }),
]);
export type AttachmentLibraryMomentTarget = typeof AttachmentLibraryMomentTarget.Type;
export const AttachmentLibraryListInput = Schema.Struct({
  source: Schema.optionalKey(AttachmentLibrarySource),
  projectId: Schema.optionalKey(ProjectId),
  projectIds: Schema.optionalKey(projectIds),
  kind: Schema.optionalKey(AttachmentLibraryKind),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  hiddenTags: Schema.optionalKey(hiddenTags),
  anyEnvironmentHiding: Schema.optionalKey(Schema.Boolean),
  excludeThreadIds: Schema.optionalKey(threadIds),
  visibleDelegatedThreadIds: Schema.optionalKey(threadIds),
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(200))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  cursor: Schema.optionalKey(cursor),
});
export type AttachmentLibraryListInput = typeof AttachmentLibraryListInput.Type;
export const AttachmentLibraryDimensions = Schema.Struct({
  width: PositiveInt,
  height: PositiveInt,
});

export type AttachmentLibraryDimensions = typeof AttachmentLibraryDimensions.Type;

const fileFields = {
  groupKey,
  attachmentType: TrimmedNonEmptyString.check(Schema.isMaxLength(50)),
  isImage: Schema.Boolean,
  name,
  mimeType,
  sizeBytes: NonNegativeInt,
  fileAvailable: Schema.Boolean,
  dimensions: Schema.NullOr(AttachmentLibraryDimensions),
  toolOutput: Schema.optionalKey(AttachmentLibraryToolOutput),
};
const momentFields = {
  projectId: ProjectId,
  projectTitle: title,
  threadTitle: title,
  threadArchived: Schema.Boolean,
  createdAt: IsoDateTime,
  promptSnippet: snippet,
};
export const AttachmentLibraryGroupItem = Schema.Struct({
  ...fileFields,
  attachmentId: ChatAttachmentId,
  latestUsedAt: IsoDateTime,
  firstUsedAt: IsoDateTime,
  usageCount: PositiveInt,
  threadCount: PositiveInt,
  latestUsage: Schema.Struct({ ...momentFields, threadId: ThreadId, messageId: MessageId }),
});
export type AttachmentLibraryGroupItem = typeof AttachmentLibraryGroupItem.Type;
export const AttachmentLibraryListResult = Schema.Struct({
  items: Schema.Array(AttachmentLibraryGroupItem),
  nextCursor: Schema.NullOr(cursor),
  totalCount: NonNegativeInt,
  revision: NonNegativeInt,
});
export type AttachmentLibraryListResult = typeof AttachmentLibraryListResult.Type;
export const AttachmentLibraryGetUsagesInput = Schema.Struct({
  source: Schema.optionalKey(AttachmentLibrarySource),
  groupKey,
  projectId: Schema.optionalKey(ProjectId),
  projectIds: Schema.optionalKey(projectIds),
  includeArchived: Schema.optionalKey(Schema.Boolean),
  hiddenTags: Schema.optionalKey(hiddenTags),
  anyEnvironmentHiding: Schema.optionalKey(Schema.Boolean),
  excludeThreadIds: Schema.optionalKey(threadIds),
  visibleDelegatedThreadIds: Schema.optionalKey(threadIds),
  fallbackAttachmentId: Schema.optionalKey(ChatAttachmentId),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25 }))),
  cursor: Schema.optionalKey(cursor),
});
export type AttachmentLibraryGetUsagesInput = typeof AttachmentLibraryGetUsagesInput.Type;
export const AttachmentLibraryUsage = Schema.Struct({
  ...momentFields,
  occurrenceKey: TrimmedNonEmptyString.check(Schema.isMaxLength(300)),
  attachmentId: ChatAttachmentId,
  attachmentName: name,
  mimeType,
  sizeBytes: NonNegativeInt,
  fileAvailable: Schema.Boolean,
  displayThreadId: ThreadId,
  sourceThreadId: ThreadId,
  inherited: Schema.Boolean,
  threadBranch: Schema.NullOr(Schema.String.check(Schema.isMaxLength(255))),
  messageRole: Schema.Literals(["user", "assistant"]),
  createdBy: Schema.Literals(["user", "agent", "system"]),
  target: AttachmentLibraryMomentTarget,
  toolName: Schema.optionalKey(toolFields.toolName),
  assistantReplySnippet: Schema.NullOr(snippet),
  runStatus: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  editedFileCount: NonNegativeInt,
  toolCallCount: NonNegativeInt,
});
export type AttachmentLibraryUsage = typeof AttachmentLibraryUsage.Type;
export const AttachmentLibraryGetUsagesResult = Schema.Struct({
  ...fileFields,
  representativeAttachmentId: ChatAttachmentId,
  totalUsages: NonNegativeInt,
  totalThreads: NonNegativeInt,
  usages: Schema.Array(AttachmentLibraryUsage),
  nextCursor: Schema.NullOr(cursor),
});
export type AttachmentLibraryGetUsagesResult = typeof AttachmentLibraryGetUsagesResult.Type;

export class AttachmentLibraryReadError extends Schema.TaggedError<AttachmentLibraryReadError>()(
  "AttachmentLibraryReadError",
  { operation, cause: Schema.Defect() },
) {
  override get message() {
    return `Failed to read the attachment library (${this.operation}).`;
  }
}
export class AttachmentLibraryCursorExpiredError extends Schema.TaggedError<AttachmentLibraryCursorExpiredError>()(
  "AttachmentLibraryCursorExpiredError",
  { operation },
) {
  override get message() {
    return "The attachment library changed. Refresh to continue.";
  }
}
export class AttachmentLibraryInvalidCursorError extends Schema.TaggedError<AttachmentLibraryInvalidCursorError>()(
  "AttachmentLibraryInvalidCursorError",
  { operation },
) {
  override get message() {
    return "Invalid attachment library cursor.";
  }
}
export class AttachmentLibraryGroupNotFoundError extends Schema.TaggedError<AttachmentLibraryGroupNotFoundError>()(
  "AttachmentLibraryGroupNotFoundError",
  { groupKey },
) {
  override get message() {
    return "The attachment group could not be found.";
  }
}
export const AttachmentLibraryError = Schema.Union([
  AttachmentLibraryReadError,
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryInvalidCursorError,
  AttachmentLibraryGroupNotFoundError,
]);
export type AttachmentLibraryError = typeof AttachmentLibraryError.Type;
