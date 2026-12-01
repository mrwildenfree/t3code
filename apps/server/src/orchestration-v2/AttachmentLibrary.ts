// @effect-diagnostics-next-line nodeBuiltinImport:off -- small synchronous cursor fingerprints.
import * as NodeCrypto from "node:crypto";
import {
  AttachmentLibraryCursorExpiredError,
  AttachmentLibraryGroupNotFoundError,
  AttachmentLibraryInvalidCursorError,
  AttachmentLibraryReadError,
  type AttachmentLibraryDimensions,
  type AttachmentLibraryError,
  type AttachmentLibraryGetUsagesInput,
  type AttachmentLibraryGetUsagesResult,
  type AttachmentLibraryGroupItem,
  type AttachmentLibraryListInput,
  type AttachmentLibraryListResult,
  type AttachmentLibraryUsage,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { makeIdentityResolver } from "./attachmentLibraryIdentities.ts";
import {
  bounded,
  cleanMessage,
  createUsageLookupCaches,
  occurrenceKey,
  qaPromptTextFromPayload,
  readUsage,
  sanitizeField,
} from "./attachmentLibraryMoments.ts";
import {
  decodeToolOutput,
  grouped,
  momentOrder,
  visibleOccurrences,
  type AttachmentLibraryFilterInput,
  type GroupRow,
  type OccurrenceRow,
} from "./attachmentLibraryQuery.ts";

type Operation = "list" | "usages";
const ListPosition = Schema.Tuple([Schema.String, Schema.String]);
const UsageDirectPosition = Schema.Tuple([
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.Int,
]);
const CursorPosition = Schema.Union([ListPosition, UsageDirectPosition]);
const Cursor = Schema.fromJsonString(
  Schema.Struct({
    scope: Schema.String,
    revision: Schema.Int,
    position: CursorPosition,
  }),
);
const decodeCursor = Schema.decodeOption(Cursor);
type Position = typeof Cursor.Type.position;
const MAX_CONSISTENCY_ATTEMPTS = 4;
const MAX_MATCH_CACHE_ENTRIES = 16;
const MAX_COUNT_CACHE_ENTRIES = 32;
const MAX_CURSOR_CHARS = 2048;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const scopeKey = (values: readonly unknown[]) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(values)).digest("hex");
const normalizedHiddenTags = (tags: ReadonlyArray<string> | undefined) =>
  tags ? Array.from(new Set(tags.map((tag) => tag.trim()).filter(Boolean))).toSorted() : [];
const normalizedProjectScope = (input: {
  readonly projectId?: ProjectId;
  readonly projectIds?: ReadonlyArray<ProjectId>;
}): ReadonlyArray<ProjectId> | null =>
  input.projectIds !== undefined
    ? (Array.from(new Set(input.projectIds)).toSorted() as ReadonlyArray<ProjectId>)
    : input.projectId !== undefined
      ? [input.projectId]
      : null;
const normalizedThreadScope = (ids: ReadonlyArray<ThreadId> | undefined): ReadonlyArray<ThreadId> =>
  ids && ids.length > 0 ? (Array.from(new Set(ids)).toSorted() as ReadonlyArray<ThreadId>) : [];
const encodeCursor = (scope: string, revision: number, position: Position) =>
  Buffer.from(JSON.stringify({ scope, revision, position })).toString("base64url");

function setBoundedCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

const readCursor = Effect.fn("AttachmentLibrary.readCursor")(function* (
  operation: Operation,
  token: string | undefined,
  scope: string,
  revision: number,
) {
  if (token === undefined) return null;
  const bytes = Buffer.from(token, "base64url");
  const decoded = decodeCursor(bytes.toString("utf8"));
  if (
    bytes.toString("base64url") !== token ||
    decoded._tag === "None" ||
    decoded.value.scope !== scope
  )
    return yield* new AttachmentLibraryInvalidCursorError({ operation });
  if (decoded.value.revision !== revision)
    return yield* new AttachmentLibraryCursorExpiredError({ operation });
  return decoded.value.position;
});

function fileFields(row: GroupRow) {
  const dimensions: AttachmentLibraryDimensions | null =
    row.width && row.height ? { width: row.width, height: row.height } : null;
  return {
    groupKey: row.group_key,
    attachmentType: sanitizeField(row.attachment_type, 50, "file"),
    isImage: Boolean(row.is_image),
    name: sanitizeField(row.name, 255, row.attachment_id),
    mimeType: sanitizeField(row.mime_type, 100, "application/octet-stream"),
    sizeBytes: row.size_bytes,
    fileAvailable: Boolean(row.available),
    dimensions,
    ...(row.tool_output_json === null
      ? {}
      : { toolOutput: decodeToolOutput(row.tool_output_json) }),
  };
}

function encodeUsageCursor(scope: string, revision: number, row: OccurrenceRow): string {
  const direct = encodeCursor(scope, revision, [
    row.created_at,
    row.display_id,
    row.thread_id,
    row.message_id,
    row.slot,
  ]);
  return direct.length <= MAX_CURSOR_CHARS
    ? direct
    : encodeCursor(scope, revision, [row.created_at, occurrenceKey(row)]);
}

export interface AttachmentLibraryServerContext {
  readonly localEnvironmentId?: EnvironmentId;
  readonly serverHiddenTags?: ReadonlyArray<string>;
}

export class AttachmentLibrary extends Context.Service<
  AttachmentLibrary,
  {
    readonly list: (
      input: AttachmentLibraryListInput,
      serverContext?: AttachmentLibraryServerContext,
    ) => Effect.Effect<AttachmentLibraryListResult, AttachmentLibraryError>;
    readonly getUsages: (
      input: AttachmentLibraryGetUsagesInput,
      serverContext?: AttachmentLibraryServerContext,
    ) => Effect.Effect<AttachmentLibraryGetUsagesResult, AttachmentLibraryError>;
  }
>()("t3/orchestration-v2/AttachmentLibrary") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const { refresh, refreshGroup, refreshLibrary } = yield* makeIdentityResolver;
  const searchMatchCache = new Map<string, string>();
  const totalCountCache = new Map<string, number>();

  const snapshot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    NodeSqliteClient.readOnly(sql.withTransaction(effect));
  const revisionRow = sql<{
    revision: number;
    projection_revision: number;
  }>`SELECT revision, projection_revision FROM attachment_library_revision`;
  const consistentPage = Effect.fn("AttachmentLibrary.consistentPage")(function* <
    A extends object,
    E,
  >(
    refreshStep: Effect.Effect<void, SqlError.SqlError>,
    page: (revision: number) => Effect.Effect<A, E>,
    prepare: Effect.Effect<void, SqlError.SqlError> = Effect.void,
  ) {
    // File reads never hold SQLite. If the projection changed while hashing, retry within a small bound.
    for (let attempt = 0; attempt < MAX_CONSISTENCY_ATTEMPTS; attempt += 1) {
      const [before] = yield* NodeSqliteClient.readOnly(revisionRow);
      yield* refreshStep;
      yield* prepare;
      const result = yield* snapshot(
        Effect.gen(function* () {
          const [after] = yield* revisionRow;
          if (
            after!.projection_revision === before!.projection_revision ||
            attempt + 1 === MAX_CONSISTENCY_ATTEMPTS
          ) {
            return yield* page(after!.revision);
          }
          return null;
        }),
      );
      if (result !== null) return result;
    }
    return yield* snapshot(
      Effect.gen(function* () {
        const [after] = yield* revisionRow;
        return yield* page(after!.revision);
      }),
    );
  });

  const matchingFilter = Effect.fn("AttachmentLibrary.matchingFilter")(function* (
    visible: ReturnType<typeof visibleOccurrences>,
    query: string,
    cacheKey: string,
  ) {
    const cached = searchMatchCache.get(cacheKey);
    if (cached !== undefined) {
      return sql`group_key IN (SELECT value FROM json_each(${cached}))`;
    }
    const occurrences = yield* sql<
      Pick<
        OccurrenceRow,
        | "group_key"
        | "name"
        | "mime_type"
        | "thread_title"
        | "project_title"
        | "message_id"
        | "turn_item_id"
        | "question_id"
      > & { tool_name: string | null }
    >`
      ${visible} SELECT group_key, name, mime_type, thread_title, project_title, message_id, turn_item_id, question_id,
        tool_output_json ->> '$.toolName' AS tool_name FROM eligible`;
    const matching = new Set<string>();
    const groupsByMessage = new Map<string, Set<string>>();
    const groupsByQaItem = new Map<
      string,
      Array<{ readonly groupKey: string; readonly questionId: string | null }>
    >();
    for (const row of occurrences) {
      if (
        [row.name, row.mime_type, row.thread_title, row.project_title, row.tool_name ?? ""].some(
          (field) => field.toLowerCase().includes(query),
        )
      ) {
        matching.add(row.group_key);
      } else if (row.turn_item_id !== null && row.question_id !== null) {
        const list = groupsByQaItem.get(row.turn_item_id) ?? [];
        list.push({ groupKey: row.group_key, questionId: row.question_id });
        groupsByQaItem.set(row.turn_item_id, list);
      } else if (row.tool_name === null) {
        const groups = groupsByMessage.get(row.message_id) ?? new Set<string>();
        groups.add(row.group_key);
        groupsByMessage.set(row.message_id, groups);
      }
    }
    // Long prompts are read once per message, in batches, even when many forks display them.
    const ids = Array.from(groupsByMessage.keys());
    for (let start = 0; start < ids.length; start += 64) {
      const batch = ids
        .slice(start, start + 64)
        .filter((id) => [...groupsByMessage.get(id)!].some((key) => !matching.has(key)));
      if (!batch.length) continue;
      const messages = yield* sql<{ message_id: string; text: string }>`
        SELECT m.message_id, coalesce(m.payload_json ->> '$.text','') AS text
        FROM json_each(${encodeStrings(batch)}) ids JOIN orchestration_v2_projection_messages m ON m.message_id = ids.value`;
      for (const message of messages) {
        if (cleanMessage(message.text).toLowerCase().includes(query)) {
          for (const key of groupsByMessage.get(message.message_id)!) matching.add(key);
        }
      }
    }
    const qaIds = Array.from(groupsByQaItem.keys());
    for (let start = 0; start < qaIds.length; start += 64) {
      const batch = qaIds
        .slice(start, start + 64)
        .filter((id) => groupsByQaItem.get(id)!.some((entry) => !matching.has(entry.groupKey)));
      if (!batch.length) continue;
      const qaItems = yield* sql<{ turn_item_id: string; payload_json: string }>`
        SELECT ti.turn_item_id, ti.payload_json
        FROM json_each(${encodeStrings(batch)}) ids JOIN orchestration_v2_projection_turn_items ti ON ti.turn_item_id = ids.value`;
      for (const item of qaItems) {
        for (const entry of groupsByQaItem.get(item.turn_item_id) ?? []) {
          if (matching.has(entry.groupKey)) continue;
          const qaText = qaPromptTextFromPayload(item.payload_json, entry.questionId);
          if (cleanMessage(qaText).toLowerCase().includes(query)) {
            matching.add(entry.groupKey);
          }
        }
      }
    }
    const matchingKeysJson = encodeStrings([...matching]);
    setBoundedCache(searchMatchCache, cacheKey, matchingKeysJson, MAX_MATCH_CACHE_ENTRIES);
    return sql`group_key IN (SELECT value FROM json_each(${matchingKeysJson}))`;
  });

  const buildFilterInput = (
    input: Pick<
      AttachmentLibraryListInput & AttachmentLibraryGetUsagesInput,
      | "source"
      | "projectId"
      | "projectIds"
      | "includeArchived"
      | "hiddenTags"
      | "anyEnvironmentHiding"
      | "excludeThreadIds"
      | "visibleDelegatedThreadIds"
    > & { readonly kind?: AttachmentLibraryListInput["kind"] },
    serverContext?: AttachmentLibraryServerContext,
  ): {
    readonly filterInput: AttachmentLibraryFilterInput;
    readonly projectScope: ReadonlyArray<ProjectId> | null;
    readonly hiddenTags: ReadonlyArray<string>;
    readonly anyEnvironmentHiding: boolean;
    readonly excludeThreadIds: ReadonlyArray<ThreadId>;
    readonly visibleDelegatedThreadIds: ReadonlyArray<ThreadId>;
  } => {
    const projectScope = normalizedProjectScope(input);
    const hiddenTags = normalizedHiddenTags([
      ...(input.hiddenTags ?? []),
      ...(serverContext?.serverHiddenTags ?? []),
    ]);
    const anyEnvironmentHiding = input.anyEnvironmentHiding === true;
    const excludeThreadIds = normalizedThreadScope(input.excludeThreadIds);
    const visibleDelegatedThreadIds = normalizedThreadScope(input.visibleDelegatedThreadIds);
    const filterInput: AttachmentLibraryFilterInput = {
      source: input.source ?? "uploads",
      ...(projectScope !== null ? { projectIds: projectScope } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.includeArchived !== undefined ? { includeArchived: input.includeArchived } : {}),
      hiddenTags,
      ...(anyEnvironmentHiding ? { anyEnvironmentHiding: true } : {}),
      ...(excludeThreadIds.length > 0 ? { excludeThreadIds } : {}),
      ...(visibleDelegatedThreadIds.length > 0 ? { visibleDelegatedThreadIds } : {}),
      ...(serverContext?.localEnvironmentId !== undefined
        ? { localEnvironmentId: serverContext.localEnvironmentId }
        : {}),
    };
    return {
      filterInput,
      projectScope,
      hiddenTags,
      anyEnvironmentHiding,
      excludeThreadIds,
      visibleDelegatedThreadIds,
    };
  };

  const listPage = Effect.fn("AttachmentLibrary.listPage")(function* (
    input: AttachmentLibraryListInput,
    revision: number,
    serverContext?: AttachmentLibraryServerContext,
  ) {
    const limit = input.limit ?? 24;
    const query = input.query?.trim().toLowerCase() ?? "";
    const {
      filterInput,
      projectScope,
      hiddenTags,
      anyEnvironmentHiding,
      excludeThreadIds,
      visibleDelegatedThreadIds,
    } = buildFilterInput(input, serverContext);
    const scope = scopeKey([
      "list",
      input.source ?? "uploads",
      serverContext?.localEnvironmentId ?? null,
      projectScope,
      input.kind ?? "all",
      input.includeArchived ?? true,
      hiddenTags,
      anyEnvironmentHiding,
      excludeThreadIds,
      visibleDelegatedThreadIds,
      query,
    ]);
    const position = yield* readCursor("list", input.cursor, scope, revision);
    if (position && position.length !== 2) {
      return yield* new AttachmentLibraryInvalidCursorError({ operation: "list" });
    }
    const listPosition = position as readonly [string, string] | null;
    const visible = visibleOccurrences(sql, filterInput);
    const revScopeKey = `${revision}:${scope}`;
    const filter = query ? yield* matchingFilter(visible, query, revScopeKey) : sql`1`;
    let totalCount = totalCountCache.get(revScopeKey);
    if (totalCount === undefined) {
      const [count] = yield* sql<{
        n: number;
      }>`${visible} SELECT count(DISTINCT group_key) AS n FROM eligible WHERE ${filter}`;
      totalCount = count!.n;
      setBoundedCache(totalCountCache, revScopeKey, totalCount, MAX_COUNT_CACHE_ENTRIES);
    }
    const rows = yield* sql<GroupRow & { prompt: string; qa_payload_json: string | null }>`
      ${visible} ${grouped(sql, filter)}
      SELECT g.*, coalesce(m.payload_json ->> '$.text','') AS prompt, ti.payload_json AS qa_payload_json
      FROM groups g
      LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = g.latest_message_id
      LEFT JOIN orchestration_v2_projection_turn_items ti ON ti.turn_item_id = g.latest_turn_item_id AND g.latest_question_id IS NOT NULL
      WHERE 1 ${listPosition ? sql`AND (latest_used < ${listPosition[0]} OR (latest_used = ${listPosition[0]} AND group_key COLLATE BINARY > ${listPosition[1]}))` : sql``}
      ORDER BY latest_used DESC, group_key COLLATE BINARY LIMIT ${limit + 1}`;
    const items: AttachmentLibraryGroupItem[] = [];
    let nextCursor: string | null = null;
    let bytes = jsonBytes({ items, nextCursor: null, totalCount, revision });
    for (const [index, row] of rows.slice(0, limit).entries()) {
      const promptText =
        row.latest_question_id !== null
          ? qaPromptTextFromPayload(row.qa_payload_json, row.latest_question_id)
          : row.prompt;
      const item: AttachmentLibraryGroupItem = {
        ...fileFields(row),
        attachmentId: row.attachment_id,
        latestUsedAt: row.latest_used,
        firstUsedAt: row.first_used,
        usageCount: row.usage_count,
        threadCount: row.thread_count,
        latestUsage: {
          threadId: row.latest_thread_id,
          projectId: row.latest_project_id,
          projectTitle: bounded(row.latest_project_title, 256),
          threadTitle: bounded(row.latest_title, 256),
          threadArchived: Boolean(row.latest_archived),
          messageId: row.latest_message_id,
          createdAt: row.latest_used,
          promptSnippet: bounded(cleanMessage(promptText), 240),
        },
      };
      const cursor =
        index + 1 < rows.length
          ? encodeCursor(scope, revision, [row.latest_used, row.group_key])
          : null;
      const itemBytes = jsonBytes(item) + (index === 0 ? 0 : 1);
      if (bytes + itemBytes + (cursor === null ? 0 : cursor.length - 2) > 64 * 1024) {
        if (!items.length)
          return yield* new AttachmentLibraryReadError({
            operation: "list",
            cause: new RangeError("Attachment item exceeds the page budget"),
          });
        break;
      }
      items.push(item);
      bytes += itemBytes;
      nextCursor = cursor;
    }
    return { items, nextCursor, totalCount, revision };
  });

  const list = Effect.fn("AttachmentLibrary.list")(
    function* (input: AttachmentLibraryListInput, serverContext?: AttachmentLibraryServerContext) {
      return yield* consistentPage(
        refreshLibrary({
          onlyUncached: input.cursor !== undefined,
          includeToolFiles: input.source === "agent",
        }),
        (revision) => listPage(input, revision, serverContext),
      );
    },
    Effect.catchTags({
      SqlError: (cause) =>
        Effect.fail(new AttachmentLibraryReadError({ operation: "list", cause })),
    }),
  );

  const resolveGroupRow = Effect.fn("AttachmentLibrary.resolveGroupRow")(function* (
    input: AttachmentLibraryGetUsagesInput,
    filterInput: AttachmentLibraryFilterInput,
  ) {
    const visible = visibleOccurrences(sql, filterInput);
    const [direct] = yield* sql<GroupRow>`${visible}
      ${grouped(sql, sql`group_key = ${input.groupKey}`, input.fallbackAttachmentId)} SELECT * FROM groups`;
    if (direct) return direct;
    if (!input.fallbackAttachmentId) return null;
    const [promoted] = yield* sql<{ group_key: string }>`${visible}
      SELECT group_key FROM eligible WHERE attachment_id = ${input.fallbackAttachmentId} LIMIT 1`;
    if (!promoted) return null;
    const [fallbackGroup] = yield* sql<GroupRow>`${visible}
      ${grouped(sql, sql`group_key = ${promoted.group_key}`, input.fallbackAttachmentId)} SELECT * FROM groups`;
    return fallbackGroup ?? null;
  });

  const usagesPage = Effect.fn("AttachmentLibrary.usagesPage")(function* (
    input: AttachmentLibraryGetUsagesInput,
    revision: number,
    serverContext?: AttachmentLibraryServerContext,
  ) {
    const {
      filterInput,
      projectScope,
      hiddenTags,
      anyEnvironmentHiding,
      excludeThreadIds,
      visibleDelegatedThreadIds,
    } = buildFilterInput(input, serverContext);
    const group = yield* resolveGroupRow(input, filterInput);
    if (!group) return yield* new AttachmentLibraryGroupNotFoundError({ groupKey: input.groupKey });
    const resolvedGroupKey = group.group_key;
    const scope = scopeKey([
      "usages",
      input.source ?? "uploads",
      serverContext?.localEnvironmentId ?? null,
      resolvedGroupKey,
      projectScope,
      input.includeArchived ?? true,
      hiddenTags,
      anyEnvironmentHiding,
      excludeThreadIds,
      visibleDelegatedThreadIds,
    ]);
    const position = yield* readCursor("usages", input.cursor, scope, revision);
    let anchorTuple: readonly [string, string, string, string, number] | null = null;
    if (position) {
      if (position.length === 5) {
        anchorTuple = position;
      } else {
        // Imported IDs exceeding the direct keyset length limit recover the tuple from timestamp peers.
        const peers = yield* sql<OccurrenceRow>`${visibleOccurrences(sql, filterInput)}
          SELECT * FROM eligible WHERE group_key=${resolvedGroupKey} AND created_at=${position[0]}`;
        const peer = peers.find((row) => occurrenceKey(row) === position[1]);
        if (!peer) return yield* new AttachmentLibraryInvalidCursorError({ operation: "usages" });
        anchorTuple = [
          peer.created_at,
          peer.display_id,
          peer.thread_id,
          peer.message_id,
          peer.slot,
        ];
      }
    }
    const limit = input.limit ?? 10;
    const rows = yield* sql<OccurrenceRow>`${visibleOccurrences(sql, filterInput)}
      SELECT e.* FROM eligible e
      WHERE group_key=${resolvedGroupKey}
      ${
        anchorTuple
          ? sql`AND (e.created_at < ${anchorTuple[0]} OR (e.created_at = ${anchorTuple[0]}
        AND (e.display_id,e.thread_id,e.message_id,e.slot) > (${anchorTuple[1]},${anchorTuple[2]},${anchorTuple[3]},${anchorTuple[4]})))`
          : sql``
      }
      ORDER BY ${sql.literal(momentOrder)} LIMIT ${limit + 1}`;
    const caches = createUsageLookupCaches();
    const baseResult: AttachmentLibraryGetUsagesResult = {
      ...fileFields(group),
      representativeAttachmentId: group.attachment_id,
      totalUsages: group.usage_count,
      totalThreads: group.thread_count,
      usages: [],
      nextCursor: null,
    };
    const usages: AttachmentLibraryUsage[] = [];
    let nextCursor: string | null = null;
    let bytes = jsonBytes(baseResult);
    for (const [index, row] of rows.slice(0, limit).entries()) {
      const usage = yield* readUsage(sql, row, caches);
      const cursor = index + 1 < rows.length ? encodeUsageCursor(scope, revision, row) : null;
      const itemBytes = jsonBytes(usage) + (index === 0 ? 0 : 1);
      if (bytes + itemBytes + (cursor === null ? 0 : cursor.length - 2) > 64 * 1024) {
        if (usages.length === 0) {
          return yield* new AttachmentLibraryReadError({
            operation: "usages",
            cause: new RangeError("Attachment usage exceeds the page budget"),
          });
        }
        break;
      }
      usages.push(usage);
      bytes += itemBytes;
      nextCursor = cursor;
    }
    return {
      ...baseResult,
      usages,
      nextCursor,
    };
  });

  const loadDimensions = Effect.fn("AttachmentLibrary.loadDimensions")(function* (
    input: AttachmentLibraryGetUsagesInput,
    serverContext?: AttachmentLibraryServerContext,
  ) {
    const group = yield* NodeSqliteClient.readOnly(
      resolveGroupRow(input, buildFilterInput(input, serverContext).filterInput),
    );
    if (
      group?.available &&
      group.is_image &&
      group.width === null &&
      group.tool_output_json === null
    )
      yield* refresh(group.attachment_id, false, true);
  });

  const getUsages = Effect.fn("AttachmentLibrary.getUsages")(
    function* (
      input: AttachmentLibraryGetUsagesInput,
      serverContext?: AttachmentLibraryServerContext,
    ) {
      return yield* consistentPage(
        refreshGroup({
          groupKey: input.groupKey,
          ...(input.fallbackAttachmentId !== undefined
            ? { fallbackAttachmentId: input.fallbackAttachmentId }
            : {}),
        }),
        (revision) => usagesPage(input, revision, serverContext),
        loadDimensions(input, serverContext),
      );
    },
    Effect.catchTags({
      SqlError: (cause) =>
        Effect.fail(new AttachmentLibraryReadError({ operation: "usages", cause })),
    }),
  );

  return AttachmentLibrary.of({ list, getUsages });
});
export const layer = Layer.effect(AttachmentLibrary, make);
