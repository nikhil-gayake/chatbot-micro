/**
 * Shared cleanup for Node test/eval scripts that open Redis or the DB pool.
 * Call at the end of a process so it can exit with code 0 without hanging.
 */

async function closeOwnedTestResources() {
  const errors = [];
  try {
    const redis = require("../../config/redis");
    if (typeof redis.closeRedisForTests === "function") {
      await redis.closeRedisForTests();
    } else if (typeof redis.quit === "function") {
      await redis.quit();
    }
  } catch (err) {
    errors.push(err && err.message ? err.message : String(err));
  }
  try {
    const db = require("../../config/db");
    if (typeof db.closePoolForTests === "function") {
      await db.closePoolForTests();
    }
  } catch (err) {
    errors.push(err && err.message ? err.message : String(err));
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  closeOwnedTestResources,
};
