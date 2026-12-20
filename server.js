import express from "express";
import multer from "multer";
import cors from "cors";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));

// បម្រើកម្មវិធី Web/PWA ពី Repository ដដែល
const PUBLIC_DIR = path.resolve(".");
app.use(express.static(PUBLIC_DIR, { index: false }));
app.get("/", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "video-916-pro", ffmpeg: true });
});

// បង្កើត folder សម្រាប់ទុកឯកសារបណ្តោះអាសន្ន
const TMP_DIR = path.resolve("./tmp_dub");
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({ dest: TMP_DIR });

/**
 * បំប្លែងម៉ោង SRT (00:00:02,500) ទៅជា Milliseconds
 */
function srtTimeToMs(timeStr) {
  const [hms, ms] = timeStr.trim().split(",");
  const [h, m, s] = hms.split(":").map(Number);
  return (h * 3600 + m * 60 + s) * 1000 + Number(ms);
}

/**
 * បំបែកអត្ថបទ .SRT ទៅជា Array នៃ { startMs, endMs, text }
 */
function parseSrt(srtContent) {
  const blocks = srtContent.replace(/\r/g, "").trim().split(/\n\n+/);
  const items = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    if (lines.length >= 3) {
      const timeMatch = lines[1].match(/(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})/);
      if (timeMatch) {
        items.push({
          startMs: srtTimeToMs(timeMatch[1]),
          endMs: srtTimeToMs(timeMatch[2]),
          text: lines.slice(2).join(" ").trim(),
        });
      }
    }
  }
  return items;
}

/**
 * បង្កើតសំឡេងខ្មែរតាមរយៈ edge-tts CLI
 */
async function generateKhmerTTS(text, voice, outPath) {
  await execFileAsync("edge-tts", [
    "--voice", voice,
    "--text", text,
    "--write-media", outPath,
  ]);
}

/**
 * API Endpoint សម្រាប់ផលិតវីដេអូ 9:16 ពេញ + សំឡេងខ្មែរ + បន្ថយសំឡេងដើម
 * POST /api/dub-video
 * FormData:
 *  - video: ឯកសារវីដេអូ (.mp4)
 *  - srtText: អត្ថបទ .SRT ខ្មែរ
 *  - voice: "km-KH-PisethNeural" ឬ "km-KH-SreymomNeural"
 *  - origVolume: "0.12" (កម្រិតសំឡេងដើម)
 */
app.post("/api/dub-video", upload.single("video"), async (req, res) => {
  const jobId = Date.now().toString();
  const jobFiles = [];

  try {
    if (!req.file) {
      return res.status(400).json({ error: "សូមបញ្ចូលឯកសារវីដេអូ (video)" });
    }

    const videoPath = req.file.path;
    jobFiles.push(videoPath);

    const srtText = req.body.srtText || "";
    const voice = req.body.voice || "km-KH-SreymomNeural";
    const origVolume = Number(req.body.origVolume ?? 0.12);
    const burnSrt = req.body.burnSrt !== "false";

    const srtPath = path.join(TMP_DIR, `${jobId}.srt`);
    fs.writeFileSync(srtPath, srtText, "utf8");
    jobFiles.push(srtPath);

    const lines = parseSrt(srtText);
    if (lines.length === 0) {
      return res.status(400).json({ error: "អត្ថបទ SRT មិនត្រឹមត្រូវ ឬទទេ" });
    }

    // 1. បង្កើតឯកសារសំឡេង TTS ខ្មែរតាមឃ្លានីមួយៗ
    const ttsFiles = [];
    for (let i = 0; i < lines.length; i++) {
      const mp3Path = path.join(TMP_DIR, `${jobId}_line_${i}.mp3`);
      await generateKhmerTTS(lines[i].text, voice, mp3Path);
      ttsFiles.push({ path: mp3Path, startMs: lines[i].startMs });
      jobFiles.push(mp3Path);
    }

    // 2. រៀបចំ FFmpeg Inputs និង Filter Complex
    const outPath = path.join(TMP_DIR, `${jobId}_final.mp4`);
    jobFiles.push(outPath);

    const args = ["-y", "-i", videoPath];
    for (const f of ttsFiles) {
      args.push("-i", f.path);
    }

    const filterParts = [];
    // កែវីដេអូជា 9:16 ពេញ + ដុតអក្សរខ្មែរ (បើបើក)
    if (burnSrt) {
      const escapedSrt = srtPath.replace(/\\/g, "/").replace(/:/g, "\\:");
      filterParts.push(
        `[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1,subtitles='${escapedSrt}':force_style='FontName=Noto Sans Khmer,FontSize=20,PrimaryColour=&H00FFFFFF&,OutlineColour=&H00000000&,Outline=2,Alignment=2,MarginV=180'[v]`
      );
    } else {
      filterParts.push(
        `[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2,setsar=1[v]`
      );
    }

    // បន្ថយសំឡេងដើម
    filterParts.push(`[0:a]volume=${origVolume}[orig]`);

    // ដាក់ម៉ោង adelay ឱ្យសំឡេងខ្មែរនីមួយៗ
    const mixLabels = ["[orig]"];
    for (let i = 0; i < ttsFiles.length; i++) {
      const inputIdx = i + 1;
      const delay = Math.max(0, Math.round(ttsFiles[i].startMs));
      filterParts.push(`[${inputIdx}:a]aresample=48000,adelay=${delay}|${delay},volume=1.35[tts${i}]`);
      mixLabels.push(`[tts${i}]`);
    }

    // បញ្ចូលសំឡេងទាំងអស់ចូលគ្នា
    filterParts.push(
      `${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=first:dropout_transition=2:normalize=0[a]`
    );

    args.push(
      "-filter_complex", filterParts.join(";"),
      "-map", "[v]",
      "-map", "[a]",
      "-c:v", "libx264",
      "-preset", "fast",
      "-crf", "22",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "192k",
      "-movflags", "+faststart",
      outPath
    );

    // 3. ដំណើរការ FFmpeg
    await execFileAsync("ffmpeg", args);

    // 4. ផ្ញើវីដេអូសម្រេចទៅឱ្យទូរស័ព្ទទាញយក
    res.download(outPath, "video_9x16_khmer_dub.mp4", () => {
      // លុបឯកសារបណ្តោះអាសន្នក្រោយទាញយករួច
      for (const f of jobFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    });
  } catch (err) {
    console.error("Dubbing Error:", err);
    for (const f of jobFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    res.status(500).json({ error: "បរាជ័យក្នុងការផលិតវីដេអូ", detail: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
