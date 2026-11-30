/**
 * Apply SQL migrations in chatbot-microservice/migrations (sorted by name).
 * Idempotent when statements use IF NOT EXISTS.
 *
 * Usage:
 *   node scripts/apply-migrations.js
 */

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const db = require("../config/db");

async function applyMigrations() {
  const dir = path.join(__dirname, "..", "migrations");
  if (!fs.existsSync(dir)) {
    console.log("No migrations directory found.");
    return [];
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const pool = await db.getPool();
  const applied = [];

  for (const file of files) {
    const full = path.join(dir, file);
    const raw = fs.readFileSync(full, "utf8");
    const withoutLineComments = raw.replace(/--[^\n]*/g, "");
    const statements = withoutLineComments
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const statement of statements) {
      await pool.execute(statement);
    }
    applied.push(file);
    console.log(`Applied ${file}`);
  }

  return applied;
}

if (require.main === module) {
  applyMigrations()
    .then((applied) => {
      console.log(`Done. ${applied.length} migration file(s).`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("MIGRATION_FAILED", err.message);
      process.exit(1);
    });
}

module.exports = { applyMigrations };
