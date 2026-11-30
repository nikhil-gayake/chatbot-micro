require("dotenv").config();
const { Pool, types } = require("pg");

// ── Prevent pg from auto-converting DATE columns to JS Date objects.
// By default, pg parses DATE (OID 1082) as new Date("YYYY-MM-DDT00:00:00Z"),
// which causes a UTC-to-local shift (e.g. 1980-06-02 → Jun 01 in US timezones).
// Returning the raw string keeps the calendar date exact.
types.setTypeParser(1082, (val) => val); // DATE  → plain string "YYYY-MM-DD"
types.setTypeParser(1114, (val) => val); // TIMESTAMP without time zone → string
types.setTypeParser(1184, (val) => val); // TIMESTAMPTZ → string

function toPgPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

const dbConfig = {
  host: process.env.DB_HOST || "127.0.0.1",
  port: parseInt(process.env.DB_PORT || "5432", 10),
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "tiamdplus",
  max: 10,
  idleTimeoutMillis: 30000,
  ssl: {
    rejectUnauthorized: false
   },
  connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT || "60000", 10),
};


let pool = null;

function getPoolInstance() {
  if (!pool) {
    pool = new Pool(dbConfig);
    
    // Log when pool is created and connections are established
    pool.on('connect', (client) => {
      //console.log(`[${new Date().toISOString()}] Database connected successfully to ${dbConfig.database} at ${dbConfig.host}:${dbConfig.port}`);
    });

    pool.on('error', (err, client) => {
      console.error(`[${new Date().toISOString()}] Unexpected database error:`, err);
    });

    // Test the connection
    pool.connect((err, client, release) => {
      if (err) {
        console.error(`[${new Date().toISOString()}] Failed to connect to database:`, err.message);
      } else {
        console.log(`[${new Date().toISOString()}] Database connection pool initialized successfully`);
        release();
      }
    });
  }
  return pool;
}

function normalizeResult(pgResult) {
  const { rows, rowCount, command } = pgResult;
  const affectedRows = rowCount ?? 0;

  if (command === "SELECT") {
    return [rows];
  }
  if (command === "INSERT") {
    const insertId = rows && rows[0] && (rows[0].id !== undefined) ? rows[0].id : null;
    return [{ insertId, affectedRows, rows: rows || [] }];
  }
  return [{ affectedRows, rows: rows || [] }];
}

async function getPool() {
  const poolInstance = getPoolInstance();
  return {
    async execute(sql, params = []) {
      const pgSql = toPgPlaceholders(sql);
      const result = await poolInstance.query(pgSql, params);
      return normalizeResult(result);
    },
    async getConnection() {
      const client = await poolInstance.connect();
      console.log(`[${new Date().toISOString()}] New database client connection acquired`);
      
      return {
        async beginTransaction() {
          await client.query("BEGIN");
          console.log(`[${new Date().toISOString()}] Transaction started`);
        },
        async execute(sql, params = []) {
          const pgSql = toPgPlaceholders(sql);
          const result = await client.query(pgSql, params);
          return normalizeResult(result);
        },
        async commit() {
          await client.query("COMMIT");
          console.log(`[${new Date().toISOString()}] Transaction committed`);
        },
        async rollback() {
          await client.query("ROLLBACK");
          console.log(`[${new Date().toISOString()}] Transaction rolled back`);
        },
        release() {
          client.release();
          console.log(`[${new Date().toISOString()}] Database client connection released`);
        },
      };
    },
  };
}

async function query(sql, params = []) {
  const poolInstance = getPoolInstance();
  const pgSql = toPgPlaceholders(sql);
  const result = await poolInstance.query(pgSql, params);
  return result.rows;
}

async function execute(sql, params = []) {
  const poolInstance = getPoolInstance();
  const pgSql = toPgPlaceholders(sql);
  const result = await poolInstance.query(pgSql, params);
  const { rows, rowCount, command } = result;
  if (command === "SELECT") {
    return rows;
  }
  const affectedRows = rowCount ?? 0;
  const insertId = (rows && rows[0] && rows[0].id !== undefined) ? rows[0].id : null;
  return { insertId, affectedRows, rows: rows || [] };
}

/**
 * Test-process cleanup only. Ends the shared pg Pool so Node can exit.
 * Do not call from long-running application servers.
 */
async function closePoolForTests() {
  if (!pool) return;
  const active = pool;
  pool = null;
  try {
    await active.end();
  } catch {
    // ignore
  }
}

module.exports = { getPool, query, execute, closePoolForTests };
