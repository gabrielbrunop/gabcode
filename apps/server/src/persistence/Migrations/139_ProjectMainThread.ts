import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The thread that is a project's main session (DESIGN 4.1), so clients can show it. Memory keeps
// the authoritative record; this column follows it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN main_thread_id TEXT`;
});
