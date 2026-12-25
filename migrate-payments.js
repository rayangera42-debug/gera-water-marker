const fs = require("fs");
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is missing.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function main() {
  const payments = JSON.parse(
    fs.readFileSync("private-data/payments.json", "utf8")
  );

  for (const p of payments) {
    await pool.query(
      `INSERT INTO gera_payments
       (id, user_id, plan, amount, reference, status, submitted_at, vip_until, reviewed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO NOTHING`,
      [
        p.id,
        p.userId,
        p.plan,
        p.amount,
        p.reference,
        p.status,
        p.submittedAt,
        p.vipUntil || 0,
        p.reviewedAt || null
      ]
    );
  }

  const result = await pool.query(
    "SELECT status, COUNT(*) FROM gera_payments GROUP BY status"
  );

  console.log("Neon payment records:");
  console.log(result.rows);
}

main()
  .catch(err => {
    console.error("Migration failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
