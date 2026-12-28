
const express = require("express");
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = process.env.PORT || 3000;
const execFileAsync = promisify(execFile);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("GERA ERROR: Set DATABASE_URL before starting the server.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const DATA_DIR = path.join(__dirname, "private-data");
const PAYMENTS_FILE = path.join(DATA_DIR, "payments.json");
const ADMIN_CODE = process.env.ADMIN_CODE;
if (!ADMIN_CODE) {
  console.error("GERA ERROR: Set ADMIN_CODE before starting the server.");
  process.exit(1);
}

const plans = {
  daily:   { name: "Daily",   price: 1100, days: 1 },
  weekly:  { name: "Weekly",  price: 5200, days: 7 },
  monthly: { name: "Monthly", price: 10800, days: 30 },
  yearly:  { name: "Yearly",  price: 52000, days: 365 }
};

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(PAYMENTS_FILE)) fs.writeFileSync(PAYMENTS_FILE, "[]");

async function getVipUntil(userId) {
  const result = await pool.query(
    "SELECT COALESCE(MAX(vip_until), 0) AS vip_until FROM gera_payments WHERE user_id = $1 AND status = 'APPROVED'",
    [userId]
  );

  return Number(result.rows[0].vip_until || 0);
}

function validUserId(value) {
  return typeof value === "string" &&
    /^[a-zA-Z0-9_-]{8,100}$/.test(value);
}

function isTikTokUrl(value) {
  try {
    const url = new URL(value);
    return ["tiktok.com", "www.tiktok.com", "vm.tiktok.com",
      "vt.tiktok.com", "m.tiktok.com"].includes(url.hostname) ||
      url.hostname.endsWith(".tiktok.com");
  } catch {
    return false;
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/plans", (req, res) => {
  res.json(plans);
});

app.get("/api/health/db", async (req, res) => {
  try {
    await pool.query("SELECT 1 FROM gera_payments LIMIT 1");
    res.json({ database: "connected", paymentsTable: "accessible" });
  } catch (error) {
    console.error("GERA DB health check failed:", error.code || "unknown");
    res.status(503).json({ database: "unavailable", paymentsTable: "inaccessible" });
  }
});

app.post("/api/vip/submit", async (req, res) => {
  const { userId, plan, reference } = req.body || {};

  if (!validUserId(userId)) {
    return res.status(400).json({ message: "User ID is invalid." });
  }
  if (!plans[plan]) {
    return res.status(400).json({ message: "Choose a valid VIP plan." });
  }
  if (typeof reference !== "string" || reference.trim().length < 5) {
    return res.status(400).json({ message: "Enter a valid payment reference." });
  }

  const ref = reference.trim().toUpperCase();
  const payment = {
    id: "pay_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
    userId,
    plan,
    amount: plans[plan].price,
    reference: ref,
    status: "PENDING",
    submittedAt: new Date().toISOString(),
    vipUntil: 0
  };

  try {
    await pool.query(
      `INSERT INTO gera_payments
       (id, user_id, plan, amount, reference, status, submitted_at, vip_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        payment.id, payment.userId, payment.plan, payment.amount,
        payment.reference, payment.status, payment.submittedAt, payment.vipUntil
      ]
    );

    res.json({
      message: "Payment request submitted. VIP will activate after admin verification.",
      paymentId: payment.id,
      status: payment.status
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ message: "That reference was already submitted." });
    }
    console.error("GERA payment submission error:", error.message);
    res.status(500).json({ message: "Could not submit payment. Please try again." });
  }
});

app.get("/api/vip/status", async (req, res) => {
  const userId = req.query.userId;

  if (!validUserId(userId)) {
    return res.status(400).json({ message: "User ID is invalid." });
  }

  try {
    const vipUntil = await getVipUntil(userId);
    res.json({
      vip: vipUntil > Date.now(),
      vipUntil: vipUntil > 0 ? new Date(vipUntil).toISOString() : null
    });
  } catch (error) {
    console.error("GERA VIP status error:", error.message);
    res.status(503).json({ message: "VIP status is temporarily unavailable." });
  }
});

app.post("/api/admin/payments", async (req, res) => {
  const { code } = req.body || {};
  if (code !== ADMIN_CODE) {
    return res.status(401).json({ message: "Admin code is incorrect." });
  }

  try {
    const result = await pool.query(
      `SELECT id, user_id, plan, amount, reference, status, submitted_at
       FROM gera_payments ORDER BY submitted_at DESC`
    );

    const payments = result.rows.map(p => ({
      id: p.id,
      userId: p.user_id,
      plan: p.plan,
      amount: p.amount,
      reference: p.reference,
      status: p.status,
      submittedAt: new Date(p.submitted_at).toISOString()
    }));

    res.json({ payments });
  } catch (error) {
    console.error("GERA admin payment list error:", error.message);
    res.status(503).json({ message: "Payment records are temporarily unavailable." });
  }
});

app.post("/api/admin/approve", async (req, res) => {
  const { code, paymentId, decision } = req.body || {};

  if (code !== ADMIN_CODE) {
    return res.status(401).json({ message: "Admin code is incorrect." });
  }
  if (!["approve", "reject"].includes(decision)) {
    return res.status(400).json({ message: "Invalid decision." });
  }

  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      "SELECT * FROM gera_payments WHERE id = $1 FOR UPDATE",
      [paymentId]
    );
    const payment = result.rows[0];

    if (!payment) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Payment not found." });
    }
    if (payment.status !== "PENDING") {
      await client.query("ROLLBACK");
      return res.status(400).json({ message: "This payment was already reviewed." });
    }

    let status = "REJECTED";
    let vipUntil = Number(payment.vip_until || 0);

    if (decision === "approve") {
      const plan = plans[payment.plan];
      if (!plan) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: "Payment has an invalid plan." });
      }

      const previous = await client.query(
        "SELECT COALESCE(MAX(vip_until), 0) AS vip_until FROM gera_payments WHERE user_id = $1 AND status = 'APPROVED'",
        [payment.user_id]
      );

      status = "APPROVED";
      vipUntil = Math.max(Date.now(), Number(previous.rows[0].vip_until || 0)) +
        plan.days * 24 * 60 * 60 * 1000;
    }

    await client.query(
      "UPDATE gera_payments SET status = $1, vip_until = $2, reviewed_at = NOW() WHERE id = $3",
      [status, vipUntil, paymentId]
    );

    await client.query("COMMIT");
    res.json({ message: "Payment marked " + status + "." });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("GERA rollback error:", rollbackError.message);
      }
    }
    console.error("GERA payment approval error:", error.message);
    if (!res.headersSent) {
      res.status(503).json({ message: "Could not review payment. Please try again." });
    }
  } finally {
    if (client) client.release();
  }
});

app.post("/api/download", async (req, res) => {
  const { url, userId, mode = "with_watermark" } = req.body || {};

  if (!isTikTokUrl(url)) {
    return res.status(400).json({ message: "Enter a valid TikTok link." });
  }
  if (!validUserId(userId)) {
    return res.status(400).json({ message: "User ID is invalid." });
  }

  const allowedModes = ["with_watermark", "no_watermark", "hd", "mp3"];
  if (!allowedModes.includes(mode)) {
    return res.status(400).json({ message: "Choose a valid download option." });
  }

  let vip;
  try {
    vip = (await getVipUntil(userId)) > Date.now();
  } catch (error) {
    console.error("GERA download VIP lookup error:", error.message);
    return res.status(503).json({ message: "VIP verification is temporarily unavailable." });
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gera-"));
  const outputTemplate = path.join(tempDir, "video.%(ext)s");

  try {
    let format = "best[ext=mp4]/best";
    if (mode === "hd") {
      format = "bestvideo[height>=720]+bestaudio/best[height>=720]/best";
    } else if (mode === "no_watermark") {
      format = "best[format_note*=clean][ext=mp4]/best[format_note*=without watermark][ext=mp4]";
    }

    await execFileAsync("yt-dlp", [
      "--no-playlist",
      "--no-warnings",
      "--merge-output-format", "mp4",
      "--format", format,
      "--output", outputTemplate,
      url
    ], { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });

    const files = fs.readdirSync(tempDir);
    const video = files.find(name => name.startsWith("video."));

    if (!video) throw new Error("Downloaded file was not found.");

    let filePath = path.join(tempDir, video);
    let downloadName = "GERA-TikTok.mp4";

    if (mode === "mp3") {
      const mp3Path = path.join(tempDir, "audio.mp3");
      await execFileAsync("ffmpeg", [
        "-y", "-i", filePath, "-vn", "-q:a", "2", mp3Path
      ], { timeout: 180000, maxBuffer: 2 * 1024 * 1024 });
      filePath = mp3Path;
      downloadName = "GERA-TikTok.mp3";
    }

    res.download(filePath, downloadName, () => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    res.status(500).json({
      message: "Download failed. This TikTok link may not support the selected option."
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("RS Gera AI running at http://localhost:" + PORT);
});
