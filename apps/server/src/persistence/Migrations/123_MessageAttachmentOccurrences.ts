import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const messages = "orchestration_v2_projection_messages";
const turnItems = "orchestration_v2_projection_turn_items";
const occurrences = "orchestration_v2_projection_message_attachments";
const attachments = (row: string) => `CASE WHEN json_valid(${row}.payload_json) THEN
  CASE WHEN json_type(${row}.payload_json, '$.attachments') = 'array'
    THEN json_extract(${row}.payload_json, '$.attachments') END END`;
const qaAttachmentsMap = (row: string) => `CASE WHEN json_valid(${row}.payload_json) THEN
  CASE WHEN json_type(${row}.payload_json, '$.questionAnswer.attachmentsByQuestionId') = 'object'
    THEN json_extract(${row}.payload_json, '$.questionAnswer.attachmentsByQuestionId') END END`;

const validAttachment = (entry: string) => `CASE WHEN ${entry}.type = 'object' THEN
  json_type(${entry}.value,'$.id') = 'text' AND length(${entry}.value ->> '$.id') BETWEEN 1 AND 128
  AND instr(${entry}.value ->> '$.id',char(0)) = 0 AND (${entry}.value ->> '$.id') NOT GLOB '*[^a-zA-Z0-9_-]*'
  AND json_type(${entry}.value,'$.name') = 'text' AND length(trim(${entry}.value ->> '$.name')) BETWEEN 1 AND 255
  AND json_type(${entry}.value,'$.type') = 'text' AND length(trim(${entry}.value ->> '$.type')) BETWEEN 1 AND 50
  AND json_type(${entry}.value,'$.mimeType') = 'text' AND length(trim(${entry}.value ->> '$.mimeType')) BETWEEN 1 AND 100
  AND json_type(${entry}.value,'$.sizeBytes') = 'integer' AND (${entry}.value ->> '$.sizeBytes') BETWEEN 0 AND 9007199254740991
END`;

// json_each yields bare SQL strings for scalar array entries. Only objects may reach json_extract.
const fill = (row: "NEW" | "m") => `
  INSERT INTO ${occurrences}
    (message_id, slot, thread_id, run_id, created_at, attachment_id, attachment_type, name, mime_type, size_bytes)
  SELECT ${row}.message_id, a.key, ${row}.thread_id, ${row}.run_id, ${row}.created_at,
    a.value ->> '$.id', trim(a.value ->> '$.type'), trim(a.value ->> '$.name'),
    trim(a.value ->> '$.mimeType'), a.value ->> '$.sizeBytes'
  FROM ${row === "m" ? `${messages} m CROSS JOIN` : ""} json_each(${attachments(row)}) a
  WHERE ${row}.streaming = 0 AND ${row}.role IN ('user', 'assistant')
    AND ${validAttachment("a")}`;

const fillQa = (row: "NEW" | "item") => `
  INSERT INTO ${occurrences}
    (message_id, slot, thread_id, run_id, created_at, attachment_id, attachment_type, name, mime_type, size_bytes, turn_item_id, question_id, qa_request_id)
  SELECT 'qa-item:' || ${row}.turn_item_id,
    (row_number() OVER (${row === "item" ? "PARTITION BY item.turn_item_id " : ""}ORDER BY q.id, a.key)) - 1,
    ${row}.thread_id,
    ${row}.run_id,
    coalesce(${row}.payload_json ->> '$.completedAt', ${row}.updated_at, ${row}.payload_json ->> '$.startedAt'),
    a.value ->> '$.id',
    trim(a.value ->> '$.type'),
    trim(a.value ->> '$.name'),
    trim(a.value ->> '$.mimeType'),
    a.value ->> '$.sizeBytes',
    ${row}.turn_item_id,
    q.key,
    ${row}.payload_json ->> '$.questionAnswer.requestId'
  FROM ${row === "item" ? `${turnItems} item CROSS JOIN` : ""} json_each(${qaAttachmentsMap(row)}) q
  CROSS JOIN json_each(q.value) a
  WHERE ${row}.type = 'user_input_request'
    AND q.type = 'array'
    AND ${validAttachment("a")}`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE ${occurrences} (
    message_id TEXT NOT NULL, slot INTEGER NOT NULL, thread_id TEXT NOT NULL, run_id TEXT,
    created_at TEXT NOT NULL, attachment_id TEXT NOT NULL, attachment_type TEXT NOT NULL,
    name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
    turn_item_id TEXT, question_id TEXT, qa_request_id TEXT,
    PRIMARY KEY(message_id, slot)
  ) WITHOUT ROWID`);
  yield* sql.unsafe(`CREATE INDEX ma_recent ON ${occurrences}(created_at DESC, message_id, slot)`);
  yield* sql.unsafe(`CREATE INDEX ma_thread ON ${occurrences}(thread_id, run_id, created_at DESC)`);
  yield* sql.unsafe(`CREATE INDEX ma_id ON ${occurrences}(attachment_id, size_bytes)`);
  yield* sql.unsafe(
    `CREATE INDEX ma_qa_request ON ${occurrences}(thread_id, qa_request_id) WHERE qa_request_id IS NOT NULL`,
  );
  yield* sql`CREATE TABLE orchestration_v2_attachment_identities (
    attachment_id TEXT PRIMARY KEY, sha256 TEXT, actual_size_bytes INTEGER, file_mtime_ms REAL,
    file_dev TEXT, file_ino TEXT, file_ctime_ms REAL,
    width INTEGER, height INTEGER, state TEXT NOT NULL, checked_at TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX ai_sha256 ON orchestration_v2_attachment_identities(sha256) WHERE sha256 IS NOT NULL`;
  yield* sql.unsafe(fill("m"));
  yield* sql.unsafe(fillQa("item"));
  // File identities can change between orchestration events. Cursors track the library itself.
  yield* sql`CREATE TABLE attachment_library_revision (revision INTEGER NOT NULL, projection_revision INTEGER NOT NULL)`;
  yield* sql`INSERT INTO attachment_library_revision VALUES (0, 0)`;
  const bump = "UPDATE attachment_library_revision SET revision = revision + 1";
  const identities = "orchestration_v2_attachment_identities";
  const threads = "orchestration_v2_projection_threads";
  for (const [name, event] of [
    ["occ_added", `INSERT ON ${occurrences}`],
    ["occ_removed", `DELETE ON ${occurrences}`],
    ["identity_added", `INSERT ON ${identities}`],
    [
      "identity_changed",
      `UPDATE ON ${identities} WHEN OLD.sha256 IS NOT NEW.sha256 OR OLD.state IS NOT NEW.state OR OLD.actual_size_bytes IS NOT NEW.actual_size_bytes`,
    ],
    [
      "prompt",
      `UPDATE OF payload_json ON ${messages} WHEN NEW.streaming = 0
      AND EXISTS (SELECT 1 FROM ${occurrences} WHERE message_id = NEW.message_id)
      AND json_valid(OLD.payload_json) AND json_valid(NEW.payload_json)
      AND OLD.payload_json ->> '$.text' IS NOT NEW.payload_json ->> '$.text'`,
    ],
    [
      "thread_added",
      `INSERT ON ${threads} WHEN NEW.payload_json ->> '$.forkedFrom.type' = 'run'
      OR EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = NEW.thread_id)`,
    ],
    ["thread_removed", `DELETE ON ${threads}`],
    [
      "thread_changed",
      `UPDATE ON ${threads} WHEN OLD.archived_at IS NOT NEW.archived_at
      OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.title IS NOT NEW.title OR OLD.project_id IS NOT NEW.project_id
      OR OLD.fork_run_ids_json IS NOT NEW.fork_run_ids_json
      OR OLD.payload_json ->> '$.lineage' IS NOT NEW.payload_json ->> '$.lineage'
      OR OLD.payload_json ->> '$.forkedFrom' IS NOT NEW.payload_json ->> '$.forkedFrom'
      OR OLD.payload_json ->> '$.historyOrigin' IS NOT NEW.payload_json ->> '$.historyOrigin'
      OR OLD.payload_json ->> '$.tags' IS NOT NEW.payload_json ->> '$.tags'
      OR OLD.payload_json ->> '$.delegatedFrom' IS NOT NEW.payload_json ->> '$.delegatedFrom'`,
    ],
    [
      "project_changed",
      "UPDATE ON projection_projects WHEN OLD.deleted_at IS NOT NEW.deleted_at OR OLD.title IS NOT NEW.title",
    ],
    [
      "project_added",
      `INSERT ON projection_projects WHEN EXISTS (SELECT 1 FROM ${threads} WHERE project_id = NEW.project_id)`,
    ],
    ["project_removed", "DELETE ON projection_projects"],
    [
      "run_changed",
      `UPDATE OF status, payload_json ON orchestration_v2_projection_runs
      WHEN (OLD.status IS NOT NEW.status
        OR (json_valid(OLD.payload_json) AND json_valid(NEW.payload_json)
          AND OLD.payload_json ->> '$.startedAt' IS NOT NEW.payload_json ->> '$.startedAt'))
      AND EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = NEW.thread_id AND run_id = NEW.run_id)`,
    ],
    [
      "turn_item_added",
      `INSERT ON ${turnItems}
      WHEN NEW.run_id IS NOT NULL AND NEW.type IN ('user_message','assistant_message')
      AND EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = NEW.thread_id AND run_id = NEW.run_id)`,
    ],
    [
      "turn_item_changed",
      `UPDATE ON ${turnItems}
      WHEN (OLD.type IN ('user_message','assistant_message') OR NEW.type IN ('user_message','assistant_message'))
      AND (OLD.type IS NOT NEW.type OR OLD.run_id IS NOT NEW.run_id OR OLD.thread_id IS NOT NEW.thread_id
        OR OLD.payload_json IS NOT NEW.payload_json)
      AND (
        EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = NEW.thread_id AND run_id = NEW.run_id)
        OR EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = OLD.thread_id AND run_id = OLD.run_id)
      )`,
    ],
    [
      "turn_item_removed",
      `DELETE ON ${turnItems}
      WHEN OLD.run_id IS NOT NULL AND OLD.type IN ('user_message','assistant_message')
      AND EXISTS (SELECT 1 FROM ${occurrences} WHERE thread_id = OLD.thread_id AND run_id = OLD.run_id)`,
    ],
  ] as const) {
    const update = name.startsWith("identity_")
      ? bump
      : bump + ", projection_revision = projection_revision + 1";
    yield* sql.unsafe(`CREATE TRIGGER library_${name} AFTER ${event} BEGIN ${update}; END`);
  }
  yield* sql.unsafe(`CREATE TRIGGER ma_insert AFTER INSERT ON ${messages}
    WHEN NEW.streaming = 0 BEGIN ${fill("NEW")}; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_update AFTER UPDATE ON ${messages}
    WHEN CASE WHEN OLD.streaming <> 0 AND NEW.streaming <> 0 THEN 0
      WHEN OLD.streaming IS NOT NEW.streaming OR OLD.role IS NOT NEW.role
        OR OLD.message_id IS NOT NEW.message_id OR OLD.thread_id IS NOT NEW.thread_id
        OR OLD.run_id IS NOT NEW.run_id OR OLD.created_at IS NOT NEW.created_at THEN 1
      ELSE ${attachments("OLD")} IS NOT ${attachments("NEW")} END
    BEGIN DELETE FROM ${occurrences} WHERE message_id = OLD.message_id; ${fill("NEW")}; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_delete AFTER DELETE ON ${messages}
    BEGIN DELETE FROM ${occurrences} WHERE message_id = OLD.message_id; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_qa_insert AFTER INSERT ON ${turnItems}
    WHEN NEW.type = 'user_input_request'
      AND json_valid(NEW.payload_json)
      AND json_type(NEW.payload_json, '$.questionAnswer.attachmentsByQuestionId') = 'object'
    BEGIN ${fillQa("NEW")}; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_qa_update AFTER UPDATE ON ${turnItems}
    WHEN (OLD.type = 'user_input_request' OR NEW.type = 'user_input_request')
      AND (OLD.type IS NOT NEW.type OR OLD.turn_item_id IS NOT NEW.turn_item_id
        OR OLD.thread_id IS NOT NEW.thread_id OR OLD.run_id IS NOT NEW.run_id
        OR OLD.updated_at IS NOT NEW.updated_at
        OR ${qaAttachmentsMap("OLD")} IS NOT ${qaAttachmentsMap("NEW")}
        OR OLD.payload_json ->> '$.completedAt' IS NOT NEW.payload_json ->> '$.completedAt'
        OR OLD.payload_json ->> '$.startedAt' IS NOT NEW.payload_json ->> '$.startedAt'
        OR OLD.payload_json ->> '$.questionAnswer.requestId' IS NOT NEW.payload_json ->> '$.questionAnswer.requestId')
    BEGIN DELETE FROM ${occurrences} WHERE message_id = 'qa-item:' || OLD.turn_item_id; ${fillQa("NEW")}; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_qa_delete AFTER DELETE ON ${turnItems}
    WHEN OLD.type = 'user_input_request'
    BEGIN DELETE FROM ${occurrences} WHERE message_id = 'qa-item:' || OLD.turn_item_id; END`);
  yield* sql.unsafe(`CREATE TRIGGER ma_identity_cleanup AFTER DELETE ON ${occurrences}
    BEGIN
      DELETE FROM ${identities}
      WHERE attachment_id = OLD.attachment_id
        AND NOT EXISTS (SELECT 1 FROM ${occurrences} WHERE attachment_id = OLD.attachment_id);
    END`);
});
