
'use strict';

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const exec = promisify(execFile);
const app = express();

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const DIR = path.join(__dirname, 'uploads');
const OUTPUT = path.join(__dirname, 'outputs');

fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(OUTPUT, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(__dirname));

const upload = multer({
  dest: DIR,
  limits: { fileSize: 1024 * 1024 * 1024 }
});

const jobs = {};

async function command(program, args, timeout = 600000) {
  return exec(program, args, {
    timeout,
    maxBuffer: 30 * 1024 * 1024
  });
}

function update(id, data) {
  jobs[id] = {
    ...jobs[id],
    ...data,
    updatedAt: new Date().toISOString()
  };
}

function parseJSON(text) {
  text = text.replace(/```json/gi, '').replace(/```/g, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < 0) {
    throw new Error('AI JSON response invalid');
  }
  return JSON.parse(text.substring(start, end + 1));
}

// GEMINI AUDIO TRANSLATION
async function translateAudio(audioFile, keys) {
  const key = API_KEY || keys;

  if (!key) {
    throw new Error('GEMINI_API_KEY មិនទាន់បានកំណត់ទេ។');
  }

  const audio = fs.readFileSync(audioFile).toString('base64');

  const prompt = `
Listen carefully to the audio.
Transcribe all spoken Chinese or foreign language.
Translate every spoken sentence into natural Khmer.

IMPORTANT:
- Do not require subtitles.
- Listen directly to the audio.
- Identify male and female speakers.
- Keep the correct sentence timing.
- Do not invent dialogue.
- Return JSON only.

Format:
{
 "cues": [
  {
   "start": 0.5,
   "end": 2.5,
   "gender": "M",
   "speaker": "speaker1",
   "khmer": "សួស្តី"
  }
 ]
}
`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${key}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: 'audio/mpeg',
                data: audio
              }
            }
          ]
        }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json'
        }
      }),
      signal: AbortSignal.timeout(180000)
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result.error?.message || 'Gemini API failed'
    );
  }

  const text = result.candidates?.[0]?.content?.parts
    ?.map(x => x.text || '').join('');

  if (!text) throw new Error('Gemini returned empty response');

  return parseJSON(text);
}

// KHMER MALE / FEMALE VOICE
async function createVoice(text, gender, output) {
  const voice = gender === 'F'
    ? 'km-KH-SreymomNeural'
    : 'km-KH-PisethNeural';

  await command('python3', [
    '-m', 'edge_tts',
    '--voice', voice,
    '--text', text,
    '--write-media', output
  ], 90000);

  if (!fs.existsSync(output) ||
      fs.statSync(output).size < 200) {
    throw new Error('Khmer voice generation failed');
  }
}

// VIDEO PROCESSING
async function processVideo(id, input, options) {
  const work = path.join(DIR, id);
  fs.mkdirSync(work, { recursive: true });

  try {
    update(id, {
      status: 'processing',
      progress: 5,
      step: 'កំពុងពិនិត្យវីដេអូ'
    });

    const probe = await command('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      input
    ]);

    const duration = Number(probe.stdout.trim());

    if (!duration) throw new Error('Cannot read video duration');

    const audio = path.join(work, 'audio.mp3');

    await command('ffmpeg', [
      '-y', '-i', input,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-b:a', '48k',
      audio
    ], 600000);

    update(id, {
      progress: 25,
      step: 'AI កំពុងស្តាប់សំឡេង និងបកប្រែ'
    });

    const translated = await translateAudio(audio, options.apiKey);

    const cues = translated.cues || [];

    if (!cues.length) {
      throw new Error('មិនរកឃើញសន្ទនាក្នុងវីដេអូទេ');
    }

    const clips = [];

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];

      update(id, {
        progress: 30 + Math.round(i / cues.length * 35),
        step: `កំពុងបង្កើតសំឡេងខ្មែរ ${i + 1}/${cues.length}`
      });

      const gender = options.voice === 'male'
        ? 'M'
        : options.voice === 'female'
          ? 'F'
          : cue.gender === 'F' ? 'F' : 'M';

      const voiceFile = path.join(work, `voice_${i}.mp3`);

      await createVoice(
        String(cue.khmer),
        gender,
        voiceFile
      );

      clips.push({
        file: voiceFile,
        start: Math.max(0, Number(cue.start) || 0)
      });
    }

    update(id, {
      progress: 70,
      step: 'កំពុងផ្គុំសំឡេងខ្មែរ'
    });

    const args = ['-y', '-i', audio];

    clips.forEach(c => {
      args.push('-i', c.file);
    });

    let graph = '[0:a]volume=0.12[original];';
    let labels = ['[original]'];

    clips.forEach((c, i) => {
      const delay = Math.round(c.start * 1000);
      const label = `[voice${i}]`;

      graph += `[${i + 1}:a]adelay=${delay}|${delay},volume=2${label};`;
      labels.push(label);
    });

    graph += labels.join('') +
      `amix=inputs=${labels.length}:duration=first:normalize=0[mix]`;

    const mixed = path.join(work, 'khmer_audio.m4a');

    args.push(
      '-filter_complex', graph,
      '-map', '[mix]',
      '-c:a', 'aac',
      '-b:a', '160k',
      mixed
    );

    await command('ffmpeg', args, 600000);

    update(id, {
      progress: 85,
      step: 'កំពុងបង្កើតវីដេអូ 9:16'
    });

    const outputName = `Khmer_${id}.mp4`;
    const output = path.join(OUTPUT, outputName);

    await command('ffmpeg', [
      '-y',
      '-i', input,
      '-i', mixed,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-vf',
      'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '25',
      '-c:a', 'aac',
      '-b:a', '160k',
      '-t', String(duration),
      '-movflags', '+faststart',
      output
    ], 1200000);

    update(id, {
      status: 'done',
      progress: 100,
      step: 'បកប្រែសំឡេងខ្មែររួចរាល់',
      downloadUrl: `/api/download/${outputName}`,
      cueCount: cues.length
    });

  } catch (error) {
    update(id, {
      status: 'error',
      error: error.message,
      step: 'ការបកប្រែបរាជ័យ'
    });
  } finally {
    try {
      fs.rmSync(input, { force: true });
      fs.rmSync(work, { recursive: true, force: true });
    } catch (e) {}
  }
}

// SERVER STATUS
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'Khmer AI Video Dub Pro',
    geminiConfigured: Boolean(API_KEY),
    model: MODEL
  });
});

// START TRANSLATION
app.post('/api/dub', (req, res, next) => {
  upload.single('video')(req, res, error => {
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }
    next();
  });
}, (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      success: false,
      error: 'សូមជ្រើសរើសវីដេអូ'
    });
  }

  const id = 'khmer_' + Date.now();

  jobs[id] = {
    status: 'processing',
    progress: 1,
    step: 'ទទួលបានវីដេអូ'
  };

  res.json({
    success: true,
    jobId: id
  });

  processVideo(id, req.file.path, {
    voice: req.body.voiceMode || 'dual',
    apiKey: req.body.apiKey || ''
  });
});

// CHECK PROGRESS
app.get('/api/status/:id', (req, res) => {
  const job = jobs[req.params.id];

  if (!job) {
    return res.status(404).json({
      error: 'រកមិនឃើញការងារ'
    });
  }

  res.json(job);
});

// DOWNLOAD MP4
app.get('/api/download/:name', (req, res) => {
  const name = path.basename(req.params.name);
  const file = path.join(OUTPUT, name);

  if (!fs.existsSync(file)) {
    return res.status(404).send('រកមិនឃើញវីដេអូ');
  }

  res.download(file);
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log('Khmer AI Video Dub Pro running on ' + PORT);
});
