import { AttachmentLibraryToolOutput } from "@t3tools/contracts";
import type {
  AttachmentLibraryGetUsagesInput,
  AttachmentLibraryListInput,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";
import {
  WORKSPACE_AUDIO_PREVIEW_EXTENSIONS,
  WORKSPACE_IMAGE_PREVIEW_EXTENSIONS,
} from "@t3tools/shared/mediaPreview";
import { VIDEO_FILE_EXTENSIONS } from "@t3tools/shared/video";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";
import type * as SqlClient from "effect/sql/SqlClient";

export const decodeToolOutput = Schema.decodeUnknownSync(
  Schema.fromJsonString(AttachmentLibraryToolOutput),
);

export interface OccurrenceRow {
  attachment_id: string;
  attachment_type: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  group_key: string;
  available: number;
  is_image: number;
  is_video: number;
  is_audio: number;
  width: number | null;
  height: number | null;
  message_id: MessageId;
  display_id: ThreadId;
  thread_id: ThreadId;
  project_id: ProjectId;
  project_title: string;
  thread_title: string;
  branch: string | null;
  archived: number;
  run_id: string | null;
  slot: number;
  created_at: string;
  turn_item_id: TurnItemId | null;
  question_id: string | null;
  qa_request_id: string | null;
  tool_output_json: string | null;
}

export type AttachmentLibraryFilterInput = Pick<
  AttachmentLibraryListInput & AttachmentLibraryGetUsagesInput,
  | "projectId"
  | "projectIds"
  | "includeArchived"
  | "hiddenTags"
  | "anyEnvironmentHiding"
  | "excludeThreadIds"
  | "visibleDelegatedThreadIds"
> & {
  readonly kind?: AttachmentLibraryListInput["kind"];
  readonly source?: AttachmentLibraryListInput["source"] | "messages";
  readonly localEnvironmentId?: EnvironmentId;
};

const genericMimeTypes = JSON.stringify(["", ...GENERIC_MIME_TYPES]);
const normalizedMime =
  "lower(trim(substr(a.mime_type,1,instr(a.mime_type || ';',';') - 1), char(9, 10, 13, 32)))";
const genericImageName = WORKSPACE_IMAGE_PREVIEW_EXTENSIONS.map(
  (ext) => `lower(a.name) LIKE '%${ext}'`,
).join(" OR ");
const genericVideoName = VIDEO_FILE_EXTENSIONS.map((ext) => `lower(a.name) LIKE '%.${ext}'`).join(
  " OR ",
);
const genericAudioName = WORKSPACE_AUDIO_PREVIEW_EXTENSIONS.map(
  (ext) => `lower(a.name) LIKE '%${ext}'`,
).join(" OR ");

function normalizedHiddenTags(hiddenTags: ReadonlyArray<string> | undefined): string[] {
  if (!hiddenTags || hiddenTags.length === 0) return [];
  return Array.from(new Set(hiddenTags.map((tag) => tag.trim()).filter(Boolean))).toSorted();
}

function normalizedProjectIds(
  input: Pick<AttachmentLibraryFilterInput, "projectId" | "projectIds">,
): ReadonlyArray<ProjectId> | null {
  if (input.projectIds !== undefined) {
    return Array.from(new Set(input.projectIds)).toSorted() as ReadonlyArray<ProjectId>;
  }
  if (input.projectId !== undefined) {
    return [input.projectId];
  }
  return null;
}

function normalizedThreadIds(ids: ReadonlyArray<ThreadId> | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  return Array.from(new Set(ids)).toSorted();
}

function threadHasHiddenTag(sql: SqlClient.SqlClient, alias: "t" | "dp", hiddenTagsJson: string) {
  return sql`EXISTS (
    SELECT 1 FROM json_each(
      CASE WHEN json_valid(${sql.literal(alias)}.payload_json)
        AND json_type(${sql.literal(alias)}.payload_json, '$.tags') = 'array'
        THEN json_extract(${sql.literal(alias)}.payload_json, '$.tags') ELSE '[]' END
    ) tag WHERE tag.value IN (SELECT value FROM json_each(${hiddenTagsJson}))
  )`;
}

// A fork inherits its parent's inherited prefix plus the selected local runs. Only destinations
// need to be listed and live. The immediate child supplies each ancestor's independent cutoff.
export const visibleOccurrences = (
  sql: SqlClient.SqlClient,
  input: AttachmentLibraryFilterInput,
) => {
  const projectIds = normalizedProjectIds(input);
  const projectIdsJson = projectIds !== null ? JSON.stringify(projectIds) : null;
  const hiddenTags = normalizedHiddenTags(input.hiddenTags);
  const hiddenTagsJson = hiddenTags.length > 0 ? JSON.stringify(hiddenTags) : null;
  const excludeThreadIds = normalizedThreadIds(input.excludeThreadIds);
  const excludeThreadIdsJson =
    excludeThreadIds.length > 0 ? JSON.stringify(excludeThreadIds) : null;
  const visibleDelegatedThreadIds = normalizedThreadIds(input.visibleDelegatedThreadIds);
  const visibleDelegatedThreadIdsJson =
    visibleDelegatedThreadIds.length > 0 ? JSON.stringify(visibleDelegatedThreadIds) : null;
  const enforceDelegatedVisibility = hiddenTagsJson !== null || input.anyEnvironmentHiding === true;
  const localEnvId = input.localEnvironmentId ?? null;
  const source = input.source ?? "uploads";
  const messageOccurrences = sql`
    SELECT a.*, NULL AS tool_output_json FROM orchestration_v2_projection_message_attachments a
    ${
      source === "messages"
        ? sql``
        : sql`
      LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = a.message_id
      WHERE ${
        source === "agent"
          ? sql`a.turn_item_id IS NULL AND (m.role = 'assistant' OR (m.role = 'user' AND m.payload_json ->> '$.createdBy' IS 'agent'))`
          : sql`a.turn_item_id IS NOT NULL OR (m.role = 'user' AND m.payload_json ->> '$.createdBy' IS NOT 'agent')`
      }`
    }`;
  const toolOccurrences = sql`
    SELECT 'tool-item:' || turn_item_id AS message_id, slot + 1 AS slot, thread_id, run_id, created_at,
      attachment_id, attachment_type, name, mime_type, size_bytes, turn_item_id,
      NULL AS question_id, NULL AS qa_request_id, tool_output_json
    FROM orchestration_v2_projection_tool_attachments`;
  const visible = (occurrences: Statement.Fragment) => sql`
    SELECT a.message_id, a.slot, a.thread_id, a.run_id, a.created_at, a.attachment_id,
      a.attachment_type, a.name, a.mime_type, a.turn_item_id, a.question_id,
      a.qa_request_id, a.tool_output_json, d.*,
      CASE WHEN a.tool_output_json IS NOT NULL THEN 'tool:' || a.attachment_id
        ELSE COALESCE('sha256:' || i.sha256, 'id:' || a.attachment_id) END AS group_key,
      CASE WHEN a.tool_output_json IS NOT NULL AND a.slot = 0 THEN COALESCE(i.actual_size_bytes, 0)
        ELSE a.size_bytes END AS size_bytes,
      i.width, i.height, (COALESCE(i.state = 'verified', 0) OR (a.tool_output_json IS NOT NULL AND a.slot > 0)) AS available,
      (a.attachment_type = 'image' OR (a.attachment_type = 'file' AND (
        ${sql.literal(normalizedMime)} LIKE 'image/%' OR (${sql.literal(normalizedMime)} IN (SELECT value FROM json_each(${genericMimeTypes}))
          AND (${sql.literal(genericImageName)}))))) AS is_image,
      (a.attachment_type = 'file' AND (
        (${sql.literal(normalizedMime)} LIKE 'video/%' AND ${sql.literal(normalizedMime)} NOT IN (SELECT value FROM json_each(${genericMimeTypes})))
        OR (${sql.literal(normalizedMime)} IN (SELECT value FROM json_each(${genericMimeTypes}))
          AND (${sql.literal(genericVideoName)})))) AS is_video,
      (a.attachment_type = 'file' AND (
        ${sql.literal(normalizedMime)} LIKE 'audio/%' OR (${sql.literal(normalizedMime)} IN (SELECT value FROM json_each(${genericMimeTypes}))
          AND (${sql.literal(genericAudioName)})))) AS is_audio
    FROM sources s JOIN destinations d USING(display_id)
    ${source === "agent" ? sql`CROSS JOIN` : sql`JOIN`} (${occurrences}) a ON a.thread_id = s.source_id
    LEFT JOIN orchestration_v2_attachment_identities i ON i.attachment_id = a.attachment_id
      AND (a.tool_output_json IS NULL OR a.slot = 0)
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id AND r.thread_id = a.thread_id
    LEFT JOIN orchestration_v2_projection_threads child ON child.thread_id = s.child_id
    LEFT JOIN orchestration_v2_projection_runs cutoff ON cutoff.run_id = child.payload_json ->> '$.forkedFrom.runId'
    WHERE (a.qa_request_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_message_attachments async_att
      WHERE async_att.thread_id = a.thread_id
        AND async_att.message_id = 'async-answer:' || a.qa_request_id
    )) AND (a.turn_item_id IS NOT NULL OR r.status IS NULL OR r.status NOT IN ('cancelled','queued') OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items item
      WHERE item.thread_id=a.thread_id AND item.run_id=a.run_id
        AND item.type IN ('user_message','assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json,'$.messageId') = +a.message_id
        AND (item.payload_json ->> '$.inputIntent' IS NOT 'queued_turn'
          OR (r.status <> 'queued' AND r.payload_json ->> '$.startedAt' IS NOT NULL))
    )) AND CASE WHEN s.child_id IS NULL THEN r.status IS NOT 'rolled_back'
      WHEN a.run_id IS NULL THEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads src WHERE src.thread_id = s.source_id
          AND src.payload_json ->> '$.historyOrigin' = 'v1_import')
      ELSE r.ordinal <= cutoff.ordinal AND CASE WHEN child.fork_run_ids_json IS NULL
        THEN NOT coalesce(r.status = 'rolled_back' AND julianday(r.completed_at) < julianday(child.created_at),0)
        ELSE a.run_id IN (SELECT value FROM json_each(child.fork_run_ids_json)) END END

  `;
  return sql`
  WITH RECURSIVE ${
    enforceDelegatedVisibility
      ? sql`delegated_walk(origin_id, current_id, parent_id, parent_env) AS (
          SELECT t.thread_id, t.thread_id,
            t.payload_json ->> '$.delegatedFrom.threadId',
            t.payload_json ->> '$.delegatedFrom.environmentId'
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND nullif(trim(coalesce(t.payload_json ->> '$.delegatedFrom.threadId', '')), '') IS NOT NULL
          UNION
          SELECT w.origin_id, dp.thread_id,
            dp.payload_json ->> '$.delegatedFrom.threadId',
            dp.payload_json ->> '$.delegatedFrom.environmentId'
          FROM delegated_walk w
          JOIN orchestration_v2_projection_threads dp ON dp.thread_id = w.parent_id
          WHERE w.parent_id IS NOT NULL
            AND dp.deleted_at IS NULL
            AND (${localEnvId === null ? sql`1` : sql`w.parent_env IS NULL OR w.parent_env = ${localEnvId}`})
            ${
              excludeThreadIdsJson !== null
                ? sql`AND dp.thread_id NOT IN (SELECT value FROM json_each(${excludeThreadIdsJson}))`
                : sql``
            }
            ${hiddenTagsJson !== null ? sql`AND NOT ${threadHasHiddenTag(sql, "dp", hiddenTagsJson)}` : sql``}
        ), `
      : sql``
  }destinations AS (
    SELECT t.thread_id AS display_id, t.project_id, p.title AS project_title, t.title AS thread_title,
      t.payload_json ->> '$.branch' AS branch, t.archived_at IS NOT NULL AS archived
    FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
    WHERE t.deleted_at IS NULL AND p.deleted_at IS NULL
      AND t.payload_json ->> '$.lineage.relationshipToParent' IS NOT 'subagent'
      AND t.payload_json ->> '$.lineage.workflowStep' IS NOT 1
      AND t.payload_json ->> '$.lineage.sideChat' IS NOT 1
      ${
        projectIdsJson !== null
          ? projectIds!.length === 0
            ? sql`AND 0`
            : projectIds!.length === 1
              ? sql`AND t.project_id = ${projectIds![0]!}`
              : sql`AND t.project_id IN (SELECT value FROM json_each(${projectIdsJson}))`
          : sql``
      }
      ${input.includeArchived === false ? sql`AND t.archived_at IS NULL` : sql``}
      ${
        excludeThreadIdsJson !== null
          ? sql`AND t.thread_id NOT IN (SELECT value FROM json_each(${excludeThreadIdsJson}))`
          : sql``
      }
      ${
        hiddenTagsJson !== null
          ? sql`AND NOT ${threadHasHiddenTag(sql, "t", hiddenTagsJson)}`
          : sql``
      }
      ${
        enforceDelegatedVisibility
          ? sql`AND (
              nullif(trim(coalesce(t.payload_json ->> '$.delegatedFrom.threadId', '')), '') IS NULL
              ${
                visibleDelegatedThreadIdsJson !== null
                  ? sql`OR t.thread_id IN (SELECT value FROM json_each(${visibleDelegatedThreadIdsJson}))`
                  : sql``
              }
              OR EXISTS (
                SELECT 1 FROM delegated_walk w
                WHERE w.origin_id = t.thread_id
                  AND w.current_id <> t.thread_id
                  AND nullif(trim(coalesce(w.parent_id, '')), '') IS NULL
              )
            )`
          : sql``
      }
  ), sources(display_id, source_id, child_id) AS (
    SELECT display_id, display_id, NULL FROM destinations
    UNION
    SELECT s.display_id, cutoff.thread_id, t.thread_id FROM sources s
    JOIN orchestration_v2_projection_threads t ON t.thread_id = s.source_id
    JOIN orchestration_v2_projection_runs cutoff ON cutoff.run_id = t.payload_json ->> '$.forkedFrom.runId'
      AND cutoff.thread_id = t.payload_json ->> '$.forkedFrom.threadId'
    WHERE t.payload_json ->> '$.forkedFrom.type' = 'run' AND t.payload_json ->> '$.lineage.sideChat' IS NOT 1
  ), visible AS (
    ${visible(messageOccurrences)}
    ${source === "agent" ? sql`UNION ALL ${visible(toolOccurrences)}` : sql``}
  ), eligible AS (
    SELECT * FROM visible ${
      input.kind === "images"
        ? sql`WHERE is_image`
        : input.kind === "video"
          ? sql`WHERE is_video`
          : input.kind === "audio"
            ? sql`WHERE is_audio`
            : input.kind === "files"
              ? sql`WHERE NOT is_image AND NOT is_video AND NOT is_audio`
              : sql``
    }
  )`;
};

export const momentOrder =
  "created_at DESC, display_id COLLATE BINARY, thread_id COLLATE BINARY, message_id COLLATE BINARY, slot";

export interface GroupRow extends OccurrenceRow {
  latest_used: string;
  first_used: string;
  usage_count: number;
  thread_count: number;
  latest_message_id: MessageId;
  latest_turn_item_id: TurnItemId | null;
  latest_question_id: string | null;
  latest_thread_id: ThreadId;
  latest_project_id: ProjectId;
  latest_project_title: string;
  latest_title: string;
  latest_archived: number;
}

export const grouped = (
  sql: SqlClient.SqlClient,
  filter: Statement.Fragment,
  preferredAttachmentId?: string,
) => sql`
  , selected AS (SELECT * FROM eligible WHERE ${filter}), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY group_key ORDER BY ${sql.literal(momentOrder)}) AS recent,
      row_number() OVER (PARTITION BY group_key ORDER BY available DESC${
        preferredAttachmentId
          ? sql`, CASE WHEN attachment_id = ${preferredAttachmentId} THEN 1 ELSE 0 END DESC`
          : sql``
      }, ${sql.literal(momentOrder)}) AS representative
    FROM selected
  ), summary AS (
    SELECT group_key, min(created_at) AS first_used, max(created_at) AS latest_used,
      count(DISTINCT message_id) AS usage_count, count(DISTINCT display_id) AS thread_count
    FROM selected GROUP BY group_key
  ), groups AS (
    SELECT rep.*, summary.first_used, summary.latest_used,
      summary.usage_count, summary.thread_count, latest.message_id AS latest_message_id,
      latest.turn_item_id AS latest_turn_item_id, latest.question_id AS latest_question_id,
      latest.display_id AS latest_thread_id, latest.project_id AS latest_project_id,
      latest.project_title AS latest_project_title, latest.thread_title AS latest_title,
      latest.archived AS latest_archived
    FROM summary JOIN ranked rep USING(group_key) JOIN ranked latest USING(group_key)
    WHERE rep.representative = 1 AND latest.recent = 1
  )`;
