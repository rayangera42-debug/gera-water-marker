
const express = require("express");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");

const app = express();
const PORT = 3000;
const execFileAsync = promisify(execFile);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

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

function readPayments() {
  try {
    return JSON.parse(fs.readFileSync(PAYMENTS_FILE, "utf8"));
  } catch {
    return [];
  }
}

function savePayments(payments) {
  fs.writeFileSync(PAYMENTS_FILE, JSON.stringify(payments, null, 2));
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

function getVipUntil(userId) {
  const payments = readPayments();
  const now = Date.now();

  return payments
    .filter(p => p.userId === userId && p.status === "APPROVED")
    .reduce((latest, p) => Math.max(latest, p.vipUntil || 0), 0);
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/api/plans", (req, res) => {
  res.json(plans);
});

app.post("/api/vip/submit", (req, res) => {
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

  const payments = readPayments();
  const ref = reference.trim().toUpperCase();

  if (payments.some(p => p.reference === ref)) {
    return res.status(409).json({ message: "That reference was already submitted." });
  }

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

  payments.push(payment);
  savePayments(payments);

  res.json({
    message: "Payment request submitted. VIP will activate after admin verification.",
    paymentId: payment.id,
    status: payment.status
  });
});

app.get("/api/vip/status", (req, res) => {
  const userId = req.query.userId;

  if (!validUserId(userId)) {
    return res.status(400).json({ message: "User ID is invalid." });
  }

  const vipUntil = getVipUntil(userId);
  res.json({
    vip: vipUntil > Date.now(),
    vipUntil: vipUntil > 0 ? new Date(vipUntil).toISOString() : null
  });
});

app.post("/api/admin/payments", (req, res) => {
  const { code } = req.body || {};
  if (code !== ADMIN_CODE) {
    return res.status(401).json({ message: "Admin code is incorrect." });
  }

  const payments = readPayments().map(p => ({
    id: p.id,
    userId: p.userId,
    plan: p.plan,
    amount: p.amount,
    reference: p.reference,
    status: p.status,
    submittedAt: p.submittedAt
  }));

  res.json({ payments });
});

app.post("/api/admin/approve", (req, res) => {
  const { code, paymentId, decision } = req.body || {};

  if (code !== ADMIN_CODE) {
    return res.status(401).json({ message: "Admin code is incorrect." });
  }
  if (!["approve", "reject"].includes(decision)) {
    return res.status(400).json({ message: "Invalid decision." });
  }

  const payments = readPayments();
  const payment = payments.find(p => p.id === paymentId);

  if (!payment) {
    return res.status(404).json({ message: "Payment not found." });
  }
  if (payment.status !== "PENDING") {
    return res.status(400).json({ message: "This payment was already reviewed." });
  }

  if (decision === "reject") {
    payment.status = "REJECTED";
  } else {
    payment.status = "APPROVED";
    const duration = plans[payment.plan].days * 24 * 60 * 60 * 1000;
    payment.vipUntil = Math.max(Date.now(), getVipUntil(payment.userId)) + duration;
  }

  payment.reviewedAt = new Date().toISOString();
  savePayments(payments);

  res.json({ message: "Payment marked " + payment.status + "." });
});

app.post("/api/download", async (req, res) => {
  const { url, userId, adWatched, mode = "with_watermark" } = req.body || {};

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

  const vip = getVipUntil(userId) > Date.now();
  if (!vip) {
    return res.status(403).json({
      message: "Free downloads will be available after ad integration. Please use VIP for now."
    });
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gera-"));
  const outputTemplate = path.join(tempDir, "video.%(ext)s");

  try {
    let format = "best[ext=mp4]/best";
    if (mode === "hd") {
      format = "bestvideo[height>=720]+bestaudio/best[height>=720]/best";
    } else if (mode === "no_watermark") {
      format = "best[format_note*=clean][ext=mp4]/best[ext=mp4]/best";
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
