// @effect-diagnostics-next-line nodeBuiltinImport:off -- occurrence fingerprints must stay bounded for imported IDs.
import * as NodeCrypto from "node:crypto";
import {
  RunId,
  type AttachmentLibraryMomentTarget,
  type AttachmentLibraryUsage,
  type TurnItemId,
} from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { upgradeLegacyContextMessage } from "@t3tools/shared/composerContextLegacy";
import {
  composerContextProviderTextForDisplay,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { decodeToolOutput, type OccurrenceRow } from "./attachmentLibraryQuery.ts";

export function cleanMessage(text: string): string {
  const display = composerContextProviderTextForDisplay(upgradeLegacyContextMessage(text).text);
  const plain = replaceComposerContextReferences(display, () => "").trim();
  return isAttachmentOnlyBootstrapPrompt(plain)
    ? ""
    : assistantCitationsToPlainText(plain).replace(/\s+/gu, " ").trim();
}

export const bounded = (value: string, limit: number) =>
  value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");

export function sanitizeField(value: string, limit: number, fallback: string): string {
  const sanitized = bounded(value.trim(), limit).trim();
  return sanitized.length > 0 ? sanitized : fallback;
}

const snippet = (text: string) => bounded(cleanMessage(text), 240);

export function qaPromptTextFromPayload(
  payloadJson: string | null | undefined,
  questionId: string | null,
): string {
  if (!payloadJson) return "";
  try {
    const parsed = JSON.parse(payloadJson) as {
      readonly questionAnswer?: {
        readonly answers?: Record<string, string>;
        readonly questionTextById?: Record<string, string>;
      };
      readonly questions?: ReadonlyArray<{ readonly id?: string; readonly question?: string }>;
    };
    const qa = parsed.questionAnswer;
    const questionText =
      (questionId ? qa?.questionTextById?.[questionId] : undefined) ??
      (questionId
        ? parsed.questions?.find((entry) => entry.id === questionId)?.question
        : parsed.questions?.[0]?.question) ??
      "";
    const answerText = questionId ? qa?.answers?.[questionId] : undefined;
    return [questionText, answerText]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(": ");
  } catch {
    return "";
  }
}

export const occurrenceKey = (row: OccurrenceRow) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([row.display_id, row.thread_id, row.message_id, row.slot]))
    .digest("hex");

interface CachedMessage {
  readonly text: string;
  readonly role: AttachmentLibraryUsage["messageRole"];
  readonly actor: AttachmentLibraryUsage["createdBy"];
}

interface CachedRun {
  readonly status: string;
  readonly tools: number;
  readonly files: number;
}

export interface UsageLookupCaches {
  readonly messages: Map<string, CachedMessage | null>;
  readonly replies: Map<string, string | null>;
  readonly runs: Map<string, CachedRun | null>;
  readonly qaItems: Map<string, string | null>;
}

export function createUsageLookupCaches(): UsageLookupCaches {
  return {
    messages: new Map(),
    replies: new Map(),
    runs: new Map(),
    qaItems: new Map(),
  };
}

export const readUsage = Effect.fn("AttachmentLibrary.readUsage")(function* (
  sql: SqlClient.SqlClient,
  row: OccurrenceRow,
  caches: UsageLookupCaches = createUsageLookupCaches(),
) {
  let messageData: CachedMessage | null | undefined = caches.messages.get(row.message_id);
  let target: AttachmentLibraryMomentTarget = {
    kind: "message",
    messageId: row.message_id,
    slot: row.slot,
    attachmentId: row.attachment_id,
  };

  const toolOutput = row.tool_output_json === null ? null : decodeToolOutput(row.tool_output_json);
  if (toolOutput !== null) {
    messageData = { text: "", role: "assistant", actor: "agent" };
    const [item] =
      row.run_id === null
        ? []
        : yield* sql<{ ordinal: number }>`
      SELECT ordinal FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${toolOutput.turnItemId}`;
    target = {
      kind: "tool-output",
      turnItemId: toolOutput.turnItemId,
      ...(item === undefined || row.run_id === null
        ? {}
        : {
            work: {
              sourceThreadId: row.thread_id,
              runId: RunId.make(row.run_id),
              ordinal: item.ordinal,
            },
          }),
    };
  } else if (row.turn_item_id !== null && row.question_id !== null) {
    let payloadJson = caches.qaItems.get(row.turn_item_id);
    if (payloadJson === undefined) {
      const [qaRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${row.turn_item_id}`;
      payloadJson = qaRow?.payload_json ?? null;
      caches.qaItems.set(row.turn_item_id, payloadJson);
    }
    messageData = {
      text: qaPromptTextFromPayload(payloadJson, row.question_id),
      role: "user",
      actor: "user",
    };
    target = {
      kind: "question-answer",
      turnItemId: row.turn_item_id,
      questionId: row.question_id,
      attachmentId: row.attachment_id,
    };
  } else if (messageData === undefined) {
    const [message] = yield* sql<{
      text: string;
      role: AttachmentLibraryUsage["messageRole"];
      actor: AttachmentLibraryUsage["createdBy"];
    }>`
      SELECT coalesce(m.payload_json ->> '$.text','') AS text, role,
        coalesce(m.payload_json ->> '$.createdBy', CASE role WHEN 'user' THEN 'user' ELSE 'agent' END) AS actor
      FROM orchestration_v2_projection_messages m WHERE message_id = ${row.message_id}`;
    messageData = message ?? null;
    caches.messages.set(row.message_id, messageData);
  }

  const replyCacheKey =
    row.run_id !== null
      ? `run\0${row.run_id}\0${row.thread_id}\0${row.message_id}\0${row.created_at}`
      : `legacy\0${row.thread_id}\0${row.message_id}\0${row.created_at}`;
  let replySnippet: string | null | undefined = caches.replies.get(replyCacheKey);
  if (replySnippet === undefined) {
    const replies =
      row.run_id !== null
        ? yield* sql<{
            text: string;
          }>`SELECT payload_json ->> '$.text' AS text FROM orchestration_v2_projection_messages
          WHERE run_id = ${row.run_id} AND thread_id = ${row.thread_id} AND role = 'assistant'
            AND streaming = 0 AND message_id <> ${row.message_id} AND created_at >= ${row.created_at}
          ORDER BY created_at DESC, message_id DESC LIMIT 1`
        : yield* sql<{
            text: string;
          }>`SELECT m.payload_json ->> '$.text' AS text FROM orchestration_v2_projection_messages m
          WHERE m.thread_id = ${row.thread_id} AND m.role = 'assistant' AND m.run_id IS NULL AND m.streaming = 0
            AND m.created_at > ${row.created_at} AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages u WHERE u.thread_id = m.thread_id AND u.role = 'user'
                AND u.message_id <> ${row.message_id} AND u.created_at BETWEEN ${row.created_at} AND m.created_at)
          ORDER BY m.created_at, m.message_id LIMIT 2`;
    replySnippet =
      replies.length === 1 && replies[0]?.text ? snippet(replies[0].text) || null : null;
    caches.replies.set(replyCacheKey, replySnippet);
  }

  let run: CachedRun | null = null;
  if (row.run_id !== null) {
    const runCacheKey = `${row.run_id}\0${row.thread_id}`;
    const cachedRun = caches.runs.get(runCacheKey);
    if (cachedRun !== undefined) {
      run = cachedRun;
    } else {
      const [runRow] = yield* sql<{ status: string; tools: number; files: number }>`
        SELECT status, (SELECT count(*) FROM orchestration_v2_projection_turn_items
          WHERE run_id = r.run_id AND type IN ('command_execution','dynamic_tool','web_search','subagent')) AS tools,
          (SELECT count(DISTINCT path) FROM (
            SELECT coalesce(change.value ->> '$.path', item.payload_json ->> '$.fileName') AS path
            FROM orchestration_v2_projection_turn_items item LEFT JOIN json_each(item.payload_json,'$.changes') change
            WHERE item.run_id = r.run_id AND item.type = 'file_change')) AS files
        FROM orchestration_v2_projection_runs r WHERE run_id = ${row.run_id} AND thread_id = ${row.thread_id}`;
      run = runRow ?? null;
      caches.runs.set(runCacheKey, run);
    }
  }

  if (row.message_id.startsWith("async-answer:") && row.turn_item_id === null) {
    const [question] = yield* sql<{ id: TurnItemId; question: string }>`
      SELECT id, question FROM (
      SELECT item.turn_item_id AS id, q.key AS question, a.value ->> '$.id' AS attachment,
        row_number() OVER (PARTITION BY item.turn_item_id ORDER BY q.id, a.key) - 1 AS slot
      FROM orchestration_v2_projection_turn_items item,
        json_each(item.payload_json,'$.questionAnswer.attachmentsByQuestionId') q, json_each(q.value) a
      WHERE item.thread_id = ${row.thread_id} AND item.run_id IS ${row.run_id}
        AND item.type = 'user_input_request'
        AND item.payload_json ->> '$.questionAnswer.requestId' = ${row.message_id.slice("async-answer:".length)}
      ) WHERE slot = ${row.slot} AND attachment = ${row.attachment_id} LIMIT 1`;
    if (question) {
      target = {
        kind: "question-answer",
        turnItemId: question.id,
        questionId: question.question,
        attachmentId: row.attachment_id,
      };
    }
  }

  return {
    occurrenceKey: occurrenceKey(row),
    attachmentId: row.attachment_id,
    attachmentName: sanitizeField(row.name, 255, row.attachment_id),
    mimeType: sanitizeField(row.mime_type, 100, "application/octet-stream"),
    sizeBytes: row.size_bytes,
    fileAvailable: Boolean(row.available),
    displayThreadId: row.display_id,
    sourceThreadId: row.thread_id,
    inherited: row.display_id !== row.thread_id,
    projectId: row.project_id,
    projectTitle: bounded(row.project_title, 256),
    threadTitle: bounded(row.thread_title, 256),
    threadArchived: Boolean(row.archived),
    threadBranch: row.branch === null ? null : bounded(row.branch, 255),
    messageRole: messageData?.role ?? "user",
    createdBy: messageData?.actor ?? "user",
    createdAt: row.created_at,
    target,
    ...(toolOutput === null ? {} : { toolName: toolOutput.toolName }),
    promptSnippet: snippet(messageData?.text ?? ""),
    assistantReplySnippet: replySnippet,
    runStatus: run ? bounded(run.status, 64) : null,
    editedFileCount: run?.files ?? 0,
    toolCallCount: run?.tools ?? 0,
  } satisfies AttachmentLibraryUsage;
});
