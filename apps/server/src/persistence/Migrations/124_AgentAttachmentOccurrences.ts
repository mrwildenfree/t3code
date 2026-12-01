import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
// Use the live indexer so backfilled assets match assets from projection replay.
import {
  toolAttachmentMetadata,
  upsertToolAttachments,
} from "../../orchestration-v2/attachmentLibraryToolOutputs.ts";

const turnItems = "orchestration_v2_projection_turn_items";
const toolAttachments = "orchestration_v2_projection_tool_attachments";
const messages = "orchestration_v2_projection_messages";
const runs = "orchestration_v2_projection_runs";
const messageAttachments = "orchestration_v2_projection_message_attachments";
const identities = "orchestration_v2_attachment_identities";
const bump =
  "UPDATE attachment_library_revision SET revision = revision + 1, projection_revision = projection_revision + 1";

const decodeLegacyItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE ${toolAttachments} (
    turn_item_id TEXT NOT NULL, slot INTEGER NOT NULL, thread_id TEXT NOT NULL, run_id TEXT,
    created_at TEXT NOT NULL, attachment_id TEXT NOT NULL, attachment_type TEXT NOT NULL,
    name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, tool_output_json TEXT NOT NULL,
    PRIMARY KEY(turn_item_id, slot)
  ) WITHOUT ROWID`);
  yield* sql.unsafe(`CREATE INDEX ta_thread ON ${toolAttachments}(thread_id, run_id)`);
  yield* sql.unsafe(`CREATE INDEX ta_id ON ${toolAttachments}(attachment_id)`);
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    yield* sql.unsafe(`CREATE TRIGGER ta_revision_${event.toLowerCase()} AFTER ${event} ON ${toolAttachments}
      BEGIN ${bump}; END`);
  }
  yield* sql.unsafe(`CREATE TRIGGER ta_delete AFTER DELETE ON ${turnItems}
    WHEN OLD.type = 'dynamic_tool'
    BEGIN DELETE FROM ${toolAttachments} WHERE turn_item_id = OLD.turn_item_id; END`);
  yield* sql.unsafe(`CREATE TRIGGER ta_unsettled AFTER UPDATE OF type, status ON ${turnItems}
    WHEN OLD.type = 'dynamic_tool' AND OLD.status = 'completed'
      AND (NEW.type <> 'dynamic_tool' OR NEW.status <> 'completed')
    BEGIN DELETE FROM ${toolAttachments} WHERE turn_item_id = OLD.turn_item_id; END`);
  yield* sql.unsafe(`CREATE TRIGGER ta_message_actor AFTER UPDATE OF payload_json ON ${messages}
    WHEN EXISTS (SELECT 1 FROM ${messageAttachments} WHERE message_id = NEW.message_id)
      AND NEW.role = 'user' AND json_valid(OLD.payload_json) AND json_valid(NEW.payload_json)
      AND (OLD.payload_json ->> '$.createdBy' IS 'agent') IS NOT (NEW.payload_json ->> '$.createdBy' IS 'agent')
    BEGIN ${bump}; END`);
  for (const [name, event, row] of [
    ["insert", "INSERT", "NEW"],
    ["update", "UPDATE OF status, ordinal, completed_at", "NEW"],
    ["delete", "DELETE", "OLD"],
  ] as const) {
    yield* sql.unsafe(`CREATE TRIGGER ta_run_${name} AFTER ${event} ON ${runs}
      WHEN ${name === "update" ? "(OLD.status IS NOT NEW.status OR OLD.ordinal IS NOT NEW.ordinal OR OLD.completed_at IS NOT NEW.completed_at) AND " : ""}
        EXISTS (SELECT 1 FROM ${toolAttachments} WHERE thread_id = ${row}.thread_id AND run_id = ${row}.run_id)
      BEGIN ${bump}; END`);
  }
  yield* sql.unsafe(`DROP TRIGGER ma_identity_cleanup`);
  for (const table of [messageAttachments, toolAttachments]) {
    yield* sql.unsafe(`CREATE TRIGGER ${table}_identity_cleanup AFTER DELETE ON ${table}
      BEGIN DELETE FROM ${identities} WHERE attachment_id = OLD.attachment_id
        AND NOT EXISTS (SELECT 1 FROM ${messageAttachments} WHERE attachment_id = OLD.attachment_id)
        AND NOT EXISTS (SELECT 1 FROM ${toolAttachments} WHERE attachment_id = OLD.attachment_id);
      END`);
  }

  // Read old payloads in bounded batches. Recording output may retain just its attachment id.
  let after = 0;
  while (true) {
    const candidates = yield* sql<{
      rowid: number;
      turn_item_id: string;
      thread_id: string;
      run_id: string | null;
      updated_at: string;
      payload_json: string;
    }>`
      SELECT rowid, turn_item_id, thread_id, run_id, updated_at, payload_json FROM ${sql.literal(turnItems)}
      WHERE rowid > ${after} AND type = 'dynamic_tool' AND status = 'completed'
        AND instr(payload_json, '"output"') > 0
        AND ((instr(payload_json, '"image"') > 0 AND instr(payload_json, '"data"') > 0
            AND (instr(payload_json, '"mimeType"') > 0 OR instr(payload_json, '"media_type"') > 0))
          OR instr(payload_json, 'htmlRender') > 0 OR instr(payload_json, 't3McpApp') > 0
          OR instr(payload_json, 'recording_stop') > 0)
      ORDER BY rowid LIMIT 16`;
    if (candidates.length === 0) break;
    for (const row of candidates) {
      after = row.rowid;
      const item = decodeLegacyItem(row.payload_json);
      if (Option.isNone(item)) continue;
      const fields = item.value;
      const metadata = toolAttachmentMetadata(row.thread_id, row.turn_item_id, {
        toolName: typeof fields.toolName === "string" ? fields.toolName : null,
        output: fields.output,
        ...(typeof fields.viewedImagePath === "string"
          ? { viewedImagePath: fields.viewedImagePath }
          : {}),
      });
      if (metadata !== null)
        yield* upsertToolAttachments(
          sql,
          {
            id: row.turn_item_id,
            threadId: row.thread_id,
            runId: row.run_id,
            updatedAt: row.updated_at,
          },
          metadata,
        );
    }
  }
});
