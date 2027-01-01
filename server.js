
const express = require("express");
const crypto = require("crypto");
const { Pool } = require("pg");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile, spawn } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = process.env.PORT || 3000;
const execFileAsync = promisify(execFile);

const downloadJobs = new Map();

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

  await pool.query(
    `INSERT INTO gera_visitor_activity (visitor_id, visited_at)
     VALUES ($1, NOW())`,
    [visitorId]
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
      SELECT
        COUNT(*)::int AS total_users,
        COUNT(*) FILTER (
          WHERE last_seen > NOW() - INTERVAL '2 minutes'
        )::int AS online_users,
        (
          SELECT COUNT(DISTINCT visitor_id)::int
          FROM gera_visitor_activity
          WHERE (visited_at AT TIME ZONE 'Africa/Kampala')::date =
                (NOW() AT TIME ZONE 'Africa/Kampala')::date
        ) AS today_visitors,
        (
          SELECT COUNT(DISTINCT activity.visitor_id)::int
          FROM gera_visitor_activity activity
          JOIN gera_users users
            ON users.visitor_id = activity.visitor_id
          WHERE (activity.visited_at AT TIME ZONE 'Africa/Kampala')::date =
                (NOW() AT TIME ZONE 'Africa/Kampala')::date
            AND (users.first_seen AT TIME ZONE 'Africa/Kampala')::date <
                (NOW() AT TIME ZONE 'Africa/Kampala')::date
        ) AS returning_visitors
      FROM (SELECT 1) AS singleton
    `);

    const traffic = await pool.query(`
      SELECT
        TO_CHAR(days.day, 'YYYY-MM-DD') AS date,
        COUNT(DISTINCT activity.visitor_id)::int AS visitors
      FROM GENERATE_SERIES(
        (NOW() AT TIME ZONE 'Africa/Kampala')::date - 6,
        (NOW() AT TIME ZONE 'Africa/Kampala')::date,
        INTERVAL '1 day'
      ) AS days(day)
      LEFT JOIN gera_visitor_activity activity
        ON (activity.visited_at AT TIME ZONE 'Africa/Kampala')::date = days.day::date
      GROUP BY days.day
      ORDER BY days.day
    `);

    res.json({
      ...counts.rows[0],
      traffic: traffic.rows,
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

app.get("/api/download-progress/:jobId", (req, res) => {
  const jobId = req.params.jobId;

  if (!/^[a-f0-9-]{36}$/i.test(jobId)) {
    return res.status(400).json({ message: "Invalid download ID." });
  }

  const job = downloadJobs.get(jobId);

  if (!job) {
    return res.status(404).json({ message: "Download progress not found." });
  }

  res.json(job);
});

app.post("/api/download", async (req, res) => {
  const { url, mode = "with_watermark", jobId } = req.body || {};

  if (!isTikTokUrl(url)) {
    return res.status(400).json({ message: "Enter a valid TikTok link." });
  }

  if (typeof jobId !== "string" || !/^[a-f0-9-]{36}$/i.test(jobId)) {
    return res.status(400).json({ message: "Invalid download ID." });
  }

  const allowedModes = ["with_watermark", "no_watermark", "hd", "mp3"];
  if (!allowedModes.includes(mode)) {
    return res.status(400).json({ message: "Choose a valid download option." });
  }

  if (downloadJobs.has(jobId)) {
    return res.status(409).json({ message: "This download ID is already in use." });
  }

  downloadJobs.set(jobId, { phase: "preparing", percent: 0 });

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

    await new Promise((resolve, reject) => {
      const args = [
        "--no-playlist",
        "--no-warnings",
        "--newline",
        "--progress",
        "--progress-delta", "0.5",
        "--progress-template", "download:%(progress._percent_str)s",
        "--retries", "3",
        "--fragment-retries", "3",
        "--concurrent-fragments", "8",
        "--socket-timeout", "20",
        "--merge-output-format", "mp4",
        "--format", format,
        "--output", outputTemplate,
        url
      ];

      const child = spawn("yt-dlp", args, {
        stdio: ["ignore", "pipe", "pipe"]
      });

      let buffer = "";
      let errorText = "";
      let settled = false;

      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("Download timed out. Please try again."));
      }, 180000);

      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      }

      function readProgress(chunk) {
        buffer += chunk.toString();

        const matches = buffer.match(/\d+(?:\.\d+)?%/g);
        if (matches && matches.length) {
          const latest = matches[matches.length - 1];
          const value = Math.max(0, Math.min(99, Math.round(parseFloat(latest))));
          downloadJobs.set(jobId, { phase: "downloading", percent: value });
        }

        buffer = buffer.slice(-200);
      }

      child.stdout.on("data", readProgress);

      child.stderr.on("data", chunk => {
        readProgress(chunk);
        errorText = (errorText + chunk.toString()).slice(-4000);
      });

      child.on("error", error => finish(error));

      child.on("close", code => {
        if (code === 0) finish();
        else finish(new Error(errorText.trim() || "yt-dlp exited with code " + code));
      });
    });

    downloadJobs.set(jobId, { phase: "processing", percent: 99 });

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

    downloadJobs.set(jobId, { phase: "sending", percent: 99 });

    res.download(filePath, downloadName, error => {
      fs.rmSync(tempDir, { recursive: true, force: true });

      if (error) {
        downloadJobs.set(jobId, {
          phase: "failed",
          message: "The file could not be sent."
        });
      } else {
        downloadJobs.set(jobId, { phase: "complete", percent: 100 });
      }

      setTimeout(() => downloadJobs.delete(jobId), 60000);
    });
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true });

    const details = String(error.stderr || error.message || "Unknown error")
      .replace(/\x1b\[[0-9;]*m/g, "")
      .slice(-1000);

    console.error("GERA download error:", details);

    downloadJobs.set(jobId, {
      phase: "failed",
      message: "Download failed. Please try again."
    });

    setTimeout(() => downloadJobs.delete(jobId), 60000);

    if (!res.headersSent) {
      res.status(500).json({
        message: "Download failed. Please try again or choose another option.",
        details: details
      });
    }
  }
});


function normalizePhone(phone) {
  if (typeof phone !== "string") return "";
  return phone.replace(/[\s()-]/g, "");
}

function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, key) => {
      if (err) reject(err);
      else resolve(key.toString("hex"));
    });
  });
}

app.post("/api/account/register", async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const password = req.body.password;

    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
      return res.status(400).json({
        message: "Enter your phone number with country code, e.g. +256..."
      });
    }

    if (typeof password !== "string" || password.length < 8 || password.length > 128) {
      return res.status(400).json({
        message: "Password must be 8 to 128 characters."
      });
    }

    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = salt + ":" + await hashPassword(password, salt);

    const result = await pool.query(
      `INSERT INTO gera_accounts (phone, password_hash)
       VALUES ($1, $2)
       RETURNING id, phone, phone_verified, created_at`,
      [phone, passwordHash]
    );

    res.status(201).json({
      message: "Account created. Phone verification is still required.",
      account: result.rows[0]
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        message: "An account with that phone number already exists."
      });
    }
    console.error("GERA account register error:", error.message);
    res.status(500).json({ message: "Could not create account." });
  }
});

app.post("/api/account/login", async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const password = req.body.password;

    if (!/^\+[1-9]\d{7,14}$/.test(phone) ||
        typeof password !== "string" || password.length > 128) {
      return res.status(401).json({ message: "Invalid phone number or password." });
    }

    const result = await pool.query(
      `SELECT id, phone, password_hash, phone_verified
       FROM gera_accounts WHERE phone = $1`,
      [phone]
    );

    if (!result.rows.length || !result.rows[0].password_hash) {
      return res.status(401).json({ message: "Invalid phone number or password." });
    }

    const account = result.rows[0];

    if (!account.phone_verified) {
      return res.status(403).json({
        message: "Please verify your phone number before logging in."
      });
    }

    const parts = account.password_hash.split(":");
    if (parts.length !== 2) {
      return res.status(401).json({ message: "Invalid phone number or password." });
    }

    const calculated = await hashPassword(password, parts[0]);
    const a = Buffer.from(calculated, "hex");
    const b = Buffer.from(parts[1], "hex");

    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ message: "Invalid phone number or password." });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    await pool.query(
      `INSERT INTO gera_account_sessions (account_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
      [account.id, tokenHash]
    );

    await pool.query(
      "UPDATE gera_accounts SET last_login = NOW() WHERE id = $1",
      [account.id]
    );

    res.json({
      message: "Login successful.",
      token,
      account: {
        id: account.id,
        phone: account.phone,
        phone_verified: account.phone_verified
      }
    });
  } catch (error) {
    console.error("GERA account login error:", error.message);
    res.status(500).json({ message: "Could not log in." });
  }
});


app.post("/api/account/request-code", async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);

    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
      return res.status(400).json({
        message: "Enter your phone number with country code."
      });
    }

    const account = await pool.query(
      "SELECT id FROM gera_accounts WHERE phone = $1",
      [phone]
    );

    if (!account.rows.length) {
      return res.status(404).json({
        message: "Account not found. Create an account first."
      });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");

    await pool.query(
      `DELETE FROM gera_login_codes WHERE phone = $1`,
      [phone]
    );

    await pool.query(
      `INSERT INTO gera_login_codes (phone, code_hash, expires_at, attempts)
       VALUES ($1, $2, NOW() + INTERVAL '60 seconds', 0)`,
      [phone, codeHash]
    );

    console.log("GERA OTP generated for", phone);

    res.json({
      message: "Verification code created. SMS/WhatsApp delivery is not connected yet."
    });
  } catch (error) {
    console.error("GERA OTP request error:", error.message);
    res.status(500).json({ message: "Could not create verification code." });
  }
});

app.post("/api/account/verify-code", async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const code = req.body.code;

    if (!/^\+[1-9]\d{7,14}$/.test(phone) ||
        typeof code !== "string" || !/^\d{6}$/.test(code)) {
      return res.status(400).json({
        message: "Enter a valid phone number and 6-digit code."
      });
    }

    const result = await pool.query(
      `SELECT id, code_hash, expires_at, attempts
       FROM gera_login_codes
       WHERE phone = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [phone]
    );

    if (!result.rows.length) {
      return res.status(400).json({ message: "No active verification code." });
    }

    const record = result.rows[0];

    if (new Date(record.expires_at).getTime() <= Date.now()) {
      await pool.query("DELETE FROM gera_login_codes WHERE id = $1", [record.id]);
      return res.status(400).json({ message: "Code expired. Request a new one." });
    }

    if (record.attempts >= 5) {
      await pool.query("DELETE FROM gera_login_codes WHERE id = $1", [record.id]);
      return res.status(429).json({ message: "Too many attempts. Request a new code." });
    }

    const submittedHash = crypto.createHash("sha256").update(code).digest("hex");

    if (!crypto.timingSafeEqual(
      Buffer.from(submittedHash, "hex"),
      Buffer.from(record.code_hash, "hex")
    )) {
      await pool.query(
        "UPDATE gera_login_codes SET attempts = attempts + 1 WHERE id = $1",
        [record.id]
      );
      return res.status(400).json({ message: "Incorrect verification code." });
    }

    await pool.query(
      "UPDATE gera_accounts SET phone_verified = TRUE WHERE phone = $1",
      [phone]
    );
    await pool.query("DELETE FROM gera_login_codes WHERE id = $1", [record.id]);

    res.json({ message: "Phone number verified. You can now log in." });
  } catch (error) {
    console.error("GERA OTP verification error:", error.message);
    res.status(500).json({ message: "Could not verify code." });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("RS Gera AI running at http://localhost:" + PORT);
});
