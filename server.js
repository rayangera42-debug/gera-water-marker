
const express = require("express");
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
