import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

const attachment = {
  id: "one",
  type: "file",
  mimeType: "text/plain",
  name: "One.txt",
  sizeBytes: 42,
};
const payload = (attachments: unknown, text = "") => JSON.stringify({ attachments, text });

it.effect(
  "backfills valid settled slots and maintains them through message UPSERTs and deletion",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });
      const put = (id: string, body: string, streaming = 0) => sql`
      INSERT INTO orchestration_v2_projection_messages(message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id},'t','user',${streaming},'2026-11-01','2026-11-01',${body})
      ON CONFLICT(message_id) DO UPDATE SET payload_json=excluded.payload_json, streaming=excluded.streaming`;
      yield* put("corrupt", "{");
      yield* put("absent", "{}");
      yield* put("object", payload({ id: "wrong shape" }));
      yield* put(
        "existing",
        payload(["bad entry", attachment, null, attachment, { ...attachment, id: "../bad" }]),
      );
      yield* put("stream", payload([attachment]), 1);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 123 }), [
        [123, "MessageAttachmentOccurrences"],
      ]);
      const rows = () =>
        sql`SELECT message_id,slot,attachment_id FROM orchestration_v2_projection_message_attachments ORDER BY message_id,slot`;
      const expected = [
        { message_id: "existing", slot: 1, attachment_id: "one" },
        { message_id: "existing", slot: 3, attachment_id: "one" },
      ];
      assert.deepStrictEqual(yield* rows(), expected);
      const another = { ...attachment, id: "two" };
      yield* put("stream", payload([another]), 1);
      assert.deepStrictEqual(yield* rows(), expected);
      yield* put("stream", payload([another]));
      assert.deepStrictEqual(yield* rows(), [
        ...expected,
        { message_id: "stream", slot: 0, attachment_id: "two" },
      ]);
      yield* sql`CREATE TABLE occurrence_writes(op TEXT)`;
      yield* sql`CREATE TRIGGER audit_insert AFTER INSERT ON orchestration_v2_projection_message_attachments
      BEGIN INSERT INTO occurrence_writes VALUES ('insert'); END`;
      yield* sql`CREATE TRIGGER audit_delete AFTER DELETE ON orchestration_v2_projection_message_attachments
      BEGIN INSERT INTO occurrence_writes VALUES ('delete'); END`;
      yield* put("stream", payload([another], "edited words"));
      assert.deepStrictEqual(yield* sql`SELECT * FROM occurrence_writes`, []);
      yield* put("stream", payload([attachment, another]));
      assert.deepStrictEqual((yield* rows()).slice(2), [
        { message_id: "stream", slot: 0, attachment_id: "one" },
        { message_id: "stream", slot: 1, attachment_id: "two" },
      ]);
      yield* put("stream", payload([]));
      assert.deepStrictEqual(yield* rows(), expected);
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id='existing'`;
      assert.deepStrictEqual(yield* rows(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "indexes provider-native questionAnswer attachments, bumps revision on turn-item eligibility transitions, and prunes orphaned identities",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 122 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES
          ('qa-1', 't', 'r1', 1, 'user_input_request', 'completed', '2026-11-01T00:00:00.000Z', ${JSON.stringify(
            {
              type: "user_input_request",
              questions: [{ id: "q1", question: "Attach screenshot" }],
              questionAnswer: {
                requestId: "req-1",
                answers: { q1: "Attached" },
                attachmentsByQuestionId: { q1: [attachment] },
                questionTextById: { q1: "Attach screenshot" },
              },
            },
          )})`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 123 }), [
        [123, "MessageAttachmentOccurrences"],
      ]);

      const qaRows = yield* sql<{
        message_id: string;
        turn_item_id: string | null;
        question_id: string | null;
        qa_request_id: string | null;
        attachment_id: string;
      }>`SELECT message_id, turn_item_id, question_id, qa_request_id, attachment_id FROM orchestration_v2_projection_message_attachments`;
      assert.deepStrictEqual(qaRows, [
        {
          message_id: "qa-item:qa-1",
          turn_item_id: "qa-1",
          question_id: "q1",
          qa_request_id: "req-1",
          attachment_id: "one",
        },
      ]);

      yield* sql`
        INSERT INTO orchestration_v2_attachment_identities
          (attachment_id, sha256, actual_size_bytes, file_mtime_ms, width, height, state, checked_at)
        VALUES ('one', 'abc', 42, 1000, null, null, 'verified', '2026-11-01')`;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'qa-1'`;
      assert.deepStrictEqual(
        yield* sql`SELECT attachment_id FROM orchestration_v2_attachment_identities`,
        [],
      );

      yield* sql`
        INSERT INTO orchestration_v2_projection_messages(message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('m1', 't', 'r-queued', 'user', 0, '2026-11-01', '2026-11-01', ${payload([attachment])})`;
      const [revBefore] = yield* sql<{
        revision: number;
      }>`SELECT revision FROM attachment_library_revision`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-q', 't', 'r-queued', 1, 'user_message', 'completed', '2026-11-01', '{"messageId":"m1","inputIntent":"turn_start"}')`;
      const [revAfter] = yield* sql<{
        revision: number;
      }>`SELECT revision FROM attachment_library_revision`;
      assert.isAbove(revAfter!.revision, revBefore!.revision);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
