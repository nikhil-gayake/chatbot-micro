require("dotenv").config();
const db = require("../config/db");

async function main() {
  const pool = await db.getPool();

  const colsRes = await pool.execute(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'encounters'
     ORDER BY ordinal_position`,
  );
  const cols = (Array.isArray(colsRes[0]) ? colsRes[0] : []).map(
    (x) => x.column_name,
  );
  console.log("is_not_seen?", cols.includes("is_not_seen"));
  console.log("visit_status?", cols.includes("visit_status"));

  const encId = "fd32c709-289a-4e0b-900c-9980fc9ec043";
  const sel = await pool.execute(
    `SELECT id, visit_status, patient_id, is_not_seen FROM public.encounters WHERE id = ? LIMIT 1`,
    [encId],
  );
  console.log("SELECT normalize:", JSON.stringify(sel, null, 2).slice(0, 500));

  const upd = await pool.execute(
    `UPDATE public.encounters SET visit_status = visit_status WHERE id = ? RETURNING id, visit_status`,
    [encId],
  );
  console.log("UPDATE RETURNING normalize:", JSON.stringify(upd, null, 2).slice(0, 500));
  console.log("updated[0] type", typeof upd[0], Array.isArray(upd[0]));
  console.log("rows path", upd[0]?.rows?.[0] || upd[0]?.[0]);

  const actions = await pool.execute(
    `SELECT id, state, action_type, error_message, encounter_id, payload
     FROM chatbot_action_requests
     ORDER BY created_at DESC
     LIMIT 5`,
  );
  console.log("recent actions:", JSON.stringify(actions[0], null, 2).slice(0, 2000));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
