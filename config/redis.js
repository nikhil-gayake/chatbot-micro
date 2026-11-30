const Redis = require("ioredis");

let redis = null;

try {
  redis = new Redis(
    process.env.REDIS_URL || "redis://127.0.0.1:6379"
  );

  redis.on("connect", () => {
    console.log("✅ Redis Connected");
  });

  redis.on("error", (err) => {
    console.log("❌ Redis Error:", err.message);
  });
} catch (err) {
  console.log("Redis Init Failed");
}

/**
 * Test-process cleanup only. Application servers keep the shared client open.
 * Quitting closes the ioredis connection so Node can exit naturally.
 */
async function closeRedisForTests() {
  if (!redis) return;
  const client = redis;
  try {
    if (typeof client.quit === "function") {
      await client.quit();
    } else if (typeof client.disconnect === "function") {
      client.disconnect();
    }
  } catch {
    try {
      if (typeof client.disconnect === "function") client.disconnect();
    } catch {
      // ignore
    }
  }
}

if (redis && typeof redis === "object") {
  redis.closeRedisForTests = closeRedisForTests;
  module.exports = redis;
} else {
  module.exports = { closeRedisForTests };
}
