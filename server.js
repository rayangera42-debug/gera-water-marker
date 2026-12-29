
const express = require("express");
const crypto = require("crypto");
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
const ADMIN_CODE = process.env.ADMIN_CODE;

const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
}) : null;

async function recordVisitor(visitorId, email) {
  if (!pool) throw new Error("Database is not configured.");

  const validId = typeof visitorId === "string" &&
    /^[a-zA-Z0-9-]{16,100}$/.test(visitorId);

  if (!validId) throw new Error("Invalid visitor ID.");

  const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const safeEmail = cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
    ? cleanEmail.slice(0, 255)
    : null;

  await pool.query(
    `INSERT INTO gera_users (visitor_id, email, first_seen, last_seen)
     VALUES ($1, $2, NOW(), NOW())
     ON CONFLICT (visitor_id)
     DO UPDATE SET
       email = COALESCE(EXCLUDED.email, gera_users.email),
       last_seen = NOW()`,
    [visitorId, safeEmail]
  );
}

function requireAdmin(req, res, next) {
  const header = req.headers.authorization || "";
  const supplied = header.startsWith("Basic ")
    ? Buffer.from(header.slice(6), "base64").toString()
    : "";
  const password = supplied.startsWith("admin:")
    ? supplied.slice(6)
    : "";

  if (!ADMIN_CODE || password.length !== ADMIN_CODE.length ||
      !crypto.timingSafeEqual(Buffer.from(password), Buffer.from(ADMIN_CODE))) {
    res.set("WWW-Authenticate", 'Basic realm="GERA Private Admin"');
    return res.status(401).send("Admin authentication required.");
  }

  next();
}

app.post("/api/track", async (req, res) => {
  try {
    const { visitorId, email } = req.body || {};
    await recordVisitor(visitorId, email);
    res.json({ success: true });
  } catch (error) {
    console.error("GERA tracking error:", error.message);
    res.status(400).json({ message: "Could not record visitor activity." });
  }
});

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    if (!pool) return res.status(503).json({ message: "Database unavailable." });

    const result = await pool.query(`
      SELECT visitor_id, email, first_seen, last_seen,
             (last_seen > NOW() - INTERVAL '2 minutes') AS online
      FROM gera_users
      ORDER BY last_seen DESC
      LIMIT 500
    `);

    const counts = await pool.query(`
      SELECT COUNT(*)::int AS total_users,
             COUNT(*) FILTER (
               WHERE last_seen > NOW() - INTERVAL '2 minutes'
             )::int AS online_users
      FROM gera_users
    `);

    res.json({
      ...counts.rows[0],
      users: result.rows
    });
  } catch (error) {
    console.error("GERA admin error:", error.message);
    res.status(500).json({ message: "Could not load users." });
  }
});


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

app.post("/api/download", async (req, res) => {
  const { url, mode = "with_watermark" } = req.body || {};

  if (!isTikTokUrl(url)) {
    return res.status(400).json({ message: "Enter a valid TikTok link." });
  }
const allowedModes = ["with_watermark", "no_watermark", "hd", "mp3"];
  if (!allowedModes.includes(mode)) {
    return res.status(400).json({ message: "Choose a valid download option." });
  }
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gera-"));
  const outputTemplate = path.join(tempDir, "video.%(ext)s");

  try {
    let format = "bestvideo+bestaudio/best";

    if (mode === "with_watermark") {
      format = "best[ext=mp4]/best";
    } else if (mode === "no_watermark") {
      format = "bestvideo+bestaudio/best";
    } else if (mode === "hd") {
      format = "bestvideo[height>=720]+bestaudio/best[height>=720]/bestvideo+bestaudio/best/best";
    } else if (mode === "mp3") {
      format = "bestaudio/best";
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
    const details = String(error.stderr || error.message || "Unknown error")
      .replace(/\\x1b\\[[0-9;]*m/g, "")
      .slice(-1000);

    console.error("GERA download error:", details);

    res.status(500).json({
      message: "Download failed. Please try again or choose another option.",
      details: details
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("RS Gera AI running at http://localhost:" + PORT);
});
