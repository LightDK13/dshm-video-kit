import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';

const CACHE_DIR = '.dsh-video-kit';
const MAX_QUICK_FRAMES = 12;
const MAX_DETAIL_FRAMES = 8;
const MAX_SUBTITLE_CHARS = 6000;
const WORKER_URL = new URL('./guest/worker.py', import.meta.url);
let workerSourceCache;

const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string' },
    bytes: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['width', 'height'],
    },
  },
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
};

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: {
      type: 'string',
      description: 'Local video path; a relative path resolves against the session workspace.',
    },
    mode: {
      type: 'string',
      enum: ['quick', 'detail'],
      description: 'quick (default) returns one timestamped contact sheet; detail returns individual frames.',
    },
    frames: {
      type: 'number',
      description: 'Moments to sample: default 6 for quick (max 12), 4 for detail (max 8).',
    },
    timestamps: {
      type: 'array',
      items: { type: 'number' },
      description: 'Exact sample positions in seconds; overrides even sampling. Sorted and clamped to the clip.',
    },
    start: {
      type: 'number',
      description: 'Optional start of the sampling window in seconds; defaults to the beginning.',
    },
    end: {
      type: 'number',
      description: 'Optional end of the sampling window in seconds; defaults to the end of the clip.',
    },
    withSubtitles: {
      type: 'boolean',
      description: 'Include embedded text subtitle tracks (default true). Image-based subtitles are not OCRed.',
    },
  },
  required: ['path'],
};

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    mode: { type: 'string' },
    framesDir: { type: 'string' },
    metadata: {
      type: 'object',
      additionalProperties: false,
      properties: {
        duration: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        videoCodec: { type: 'string' },
        fps: { type: 'number' },
        audio: { type: 'boolean' },
        audioCodec: { type: 'string' },
        subtitleCodecs: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['audio', 'subtitleCodecs'],
    },
    moments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          index: { type: 'number' },
          timestamp: { type: 'number' },
        },
        required: ['index', 'timestamp'],
      },
    },
    grid: {
      type: 'object',
      additionalProperties: false,
      properties: {
        columns: { type: 'number' },
        rows: { type: 'number' },
      },
      required: ['columns', 'rows'],
    },
    images: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string' },
          timestamp: { type: 'number' },
          path: { type: 'string' },
          image: IMAGE_SCHEMA,
        },
        required: ['kind', 'path', 'image'],
      },
    },
    subtitles: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string' },
        truncated: { type: 'boolean' },
        cues: { type: 'number' },
        codec: { type: 'string' },
        language: { type: 'string' },
      },
      required: ['text', 'truncated'],
    },
    notes: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['path', 'mode', 'framesDir', 'metadata', 'moments', 'images', 'notes'],
};

function shq(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function safeExtension(filePath) {
  const ext = extname(filePath).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function imageValueFrom(ref) {
  return {
    attachmentId: String(ref.attachmentId),
    mediaType: String(ref.mediaType),
    bytes: Number(ref.bytes),
    width: Number(ref.width),
    height: Number(ref.height),
    ...(typeof ref.name === 'string' && ref.name.length > 0 ? { name: ref.name } : {}),
    ...(ref.originalDimensions && finite(ref.originalDimensions.width) && finite(ref.originalDimensions.height)
      ? { originalDimensions: { width: Number(ref.originalDimensions.width), height: Number(ref.originalDimensions.height) } }
      : {}),
  };
}

function attachmentFor(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name !== undefined ? { name: image.name } : {}),
    ...(image.originalDimensions !== undefined ? { originalDimensions: image.originalDimensions } : {}),
  };
}

function seconds(value) {
  return finite(value) ? `${value.toFixed(2)}s` : 'unknown';
}

function metadataLine(metadata) {
  const parts = [
    finite(metadata.duration) ? `duration ${seconds(metadata.duration)}` : 'duration unknown',
  ];
  if (finite(metadata.width) && finite(metadata.height)) parts.push(`${metadata.width}x${metadata.height}`);
  if (metadata.videoCodec) parts.push(metadata.videoCodec);
  if (finite(metadata.fps)) parts.push(`${metadata.fps} fps`);
  parts.push(metadata.audio ? `audio ${metadata.audioCodec ?? 'present'}` : 'no audio');
  parts.push(metadata.subtitleCodecs.length > 0 ? `subtitle streams: ${metadata.subtitleCodecs.join(', ')}` : 'no subtitle streams');
  return parts.join(', ');
}

function renderVideo(_args, value) {
  const lines = [
    `<path>${value.path}</path>`,
    '<type>video</type>',
    '<content>',
    metadataLine(value.metadata),
    '</content>',
    `<cells>${value.moments.map((moment) => `#${moment.index}=${seconds(moment.timestamp)}`).join('  ')}</cells>`,
  ];
  if (value.mode === 'quick' && value.grid) {
    const sheet = value.images.find((image) => image.kind === 'sheet');
    lines.push(
      `Contact sheet: ${value.grid.columns} columns x ${value.grid.rows} rows, filled row by row`
      + (sheet ? `; file ${sheet.path}` : '')
      + '.',
    );
  } else if (value.mode === 'detail') {
    lines.push('Individual frames follow in timestamp order.');
  }
  lines.push(`Frames directory: ${value.framesDir}`);
  for (const note of value.notes) lines.push(`Note: ${note}`);

  const blocks = [{ type: 'text', text: lines.join('\n') }];
  if (value.mode === 'quick') {
    for (const image of value.images) {
      blocks.push({ type: 'image', attachment: attachmentFor(image.image) });
    }
  } else {
    value.images.forEach((image, index) => {
      blocks.push({
        type: 'text',
        text: `Frame ${index + 1}/${value.images.length} @ ${seconds(image.timestamp)} (${image.path})`,
      });
      blocks.push({ type: 'image', attachment: attachmentFor(image.image) });
    });
  }
  if (value.subtitles !== undefined) {
    const attrs = [
      value.subtitles.codec ? `codec="${value.subtitles.codec}"` : '',
      value.subtitles.language ? `language="${value.subtitles.language}"` : '',
      finite(value.subtitles.cues) ? `cues="${value.subtitles.cues}"` : '',
      value.subtitles.truncated ? 'truncated="true"' : '',
    ].filter(Boolean).join(' ');
    blocks.push({
      type: 'text',
      text: `<subtitles${attrs ? ` ${attrs}` : ''}>\n${value.subtitles.text}\n</subtitles>`,
    });
  }
  return blocks;
}

function parseLastJson(text) {
  const lines = String(text).split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* keep looking for the worker's final JSON line */
    }
  }
  return undefined;
}

async function readWorkerSource() {
  workerSourceCache ??= await fsp.readFile(WORKER_URL, 'utf8');
  return workerSourceCache;
}

async function saveImage(ctx, imagePath) {
  const data = await fsp.readFile(imagePath);
  if (data.length === 0) throw new Error(`the worker produced an empty image: ${imagePath}`);
  const ref = await ctx.attachments.saveImage({
    data,
    mediaType: 'image/jpeg',
    name: basename(imagePath),
  });
  return imageValueFrom(ref);
}

async function readVideo(ctx, args, exec) {
  if (typeof args.path !== 'string' || args.path.trim().length === 0) {
    throw new Error('path must be a non-empty string');
  }
  const mode = args.mode === 'detail' ? 'detail' : 'quick';
  const limit = mode === 'detail' ? MAX_DETAIL_FRAMES : MAX_QUICK_FRAMES;
  const notes = [];

  let frames = finite(args.frames) ? Math.trunc(args.frames) : (mode === 'detail' ? 4 : 6);
  if (frames < 1) frames = 1;
  if (frames > limit) {
    notes.push(`${mode} mode samples at most ${limit} moments; ${frames} were requested, so the count was capped.`);
    frames = limit;
  }

  const timestamps = Array.isArray(args.timestamps)
    ? args.timestamps.filter((timestamp) => finite(timestamp))
    : [];
  if (Array.isArray(args.timestamps) && args.timestamps.length > 0 && timestamps.length === 0) {
    throw new Error('timestamps must contain at least one finite number');
  }
  if (finite(args.start) && finite(args.end) && args.end <= args.start) {
    throw new Error('end must be greater than start');
  }

  const cwd = exec.agent === undefined
    ? process.cwd()
    : await ctx.workingDirectory.ensure(exec.agent, exec.signal);
  const target = await ctx.fs.resolve(args.path, { cwd, signal: exec.signal });
  const info = await ctx.fs.stat(target, exec.signal);
  if (info === undefined) throw new Error(`cannot read video "${target.displayPath}": not found`);
  if (info.type !== 'file') throw new Error(`cannot read video "${target.displayPath}": not a regular file`);

  const hostPath = String(target.targetKey ?? target.displayPath);
  const hostStat = await fsp.stat(hostPath);
  const cacheRoot = join(cwd, CACHE_DIR);
  const key = createHash('sha1')
    .update(`${hostPath}\0${hostStat.size}\0${hostStat.mtimeMs}`)
    .digest('hex')
    .slice(0, 16);
  const inputsDir = join(cacheRoot, 'inputs');
  const binsDir = join(cacheRoot, 'bin');
  const guestDir = join(cacheRoot, 'guest');
  const outDir = join(cacheRoot, 'videos', key);
  await Promise.all([
    fsp.mkdir(inputsDir, { recursive: true }),
    fsp.mkdir(binsDir, { recursive: true }),
    fsp.mkdir(guestDir, { recursive: true }),
    fsp.mkdir(outDir, { recursive: true }),
  ]);

  const workerPath = join(guestDir, 'worker.py');
  const workerSource = await readWorkerSource();
  let existingWorker;
  try {
    existingWorker = await fsp.readFile(workerPath, 'utf8');
  } catch {
    existingWorker = undefined;
  }
  if (existingWorker !== workerSource) await fsp.writeFile(workerPath, workerSource, 'utf8');

  let guestVideoPath = hostPath;
  if (!isInside(cwd, hostPath)) {
    guestVideoPath = join(inputsDir, `${key}${safeExtension(hostPath)}`);
    try {
      const copied = await fsp.stat(guestVideoPath);
      if (copied.size !== hostStat.size) throw new Error('size mismatch');
    } catch {
      const partial = `${guestVideoPath}.part-${process.pid}-${Date.now()}`;
      try {
        await fsp.copyFile(hostPath, partial);
        await fsp.rename(partial, guestVideoPath);
      } finally {
        await fsp.rm(partial, { force: true }).catch(() => {});
      }
      notes.push('The input video was copied into the workspace cache so the guest can read it.');
    }
  }

  const cacheBin = join(binsDir, 'ffmpeg');
  const hadCachedFfmpeg = await fsp.stat(cacheBin).then(() => true, () => false);
  if (!hadCachedFfmpeg) notes.push('First use: the local ffmpeg will be downloaded into the workspace cache.');

  const requestPath = join(outDir, 'request.json');
  await fsp.writeFile(
    requestPath,
    JSON.stringify({
      video: guestVideoPath,
      outDir,
      cacheBin,
      mode,
      frames,
      timestamps: timestamps.length > 0 ? timestamps : null,
      start: finite(args.start) ? args.start : null,
      end: finite(args.end) ? args.end : null,
      withSubtitles: args.withSubtitles !== false,
      maxSubtitleChars: MAX_SUBTITLE_CHARS,
      maxFrames: limit,
    }, null, 2),
    'utf8',
  );

  const spec = ctx.shell.resolve({
    command: `python3 ${shq(workerPath)} ${shq(requestPath)}`,
    workdir: cwd,
    timeoutMs: 300000,
    stdoutMaxBytes: 262144,
    signal: exec.signal,
  });
  const handle = await ctx.shell.execute(spec);
  const result = await handle.result();
  const stdout = result.stdout.text;
  const stderr = result.stderr.text;
  const json = parseLastJson(stdout);
  if (json === undefined) {
    const tail = stderr.trim().slice(-4000);
    throw new Error(`the video worker produced no result (exit ${result.exitCode ?? 'unknown'})${tail ? `:\n${tail}` : ''}`);
  }
  if (json.ok !== true) {
    throw new Error(typeof json.error === 'string' && json.error.length > 0 ? json.error : 'the video worker failed');
  }
  if (result.timedOut) throw new Error('the video worker timed out');
  if (result.aborted) throw new Error('the video read was cancelled');

  const rawMeta = json.metadata && typeof json.metadata === 'object' ? json.metadata : {};
  const metadata = {
    audio: Boolean(rawMeta.audio),
    subtitleCodecs: Array.isArray(rawMeta.subtitleCodecs) ? rawMeta.subtitleCodecs.map(String) : [],
  };
  if (finite(rawMeta.duration)) metadata.duration = rawMeta.duration;
  if (finite(rawMeta.width)) metadata.width = Math.trunc(rawMeta.width);
  if (finite(rawMeta.height)) metadata.height = Math.trunc(rawMeta.height);
  if (typeof rawMeta.videoCodec === 'string' && rawMeta.videoCodec.length > 0) metadata.videoCodec = rawMeta.videoCodec;
  if (finite(rawMeta.fps)) metadata.fps = rawMeta.fps;
  if (typeof rawMeta.audioCodec === 'string' && rawMeta.audioCodec.length > 0) metadata.audioCodec = rawMeta.audioCodec;

  const moments = Array.isArray(json.moments)
    ? json.moments
      .filter((moment) => moment && finite(moment.timestamp))
      .map((moment, index) => ({
        index: finite(moment.index) ? Math.trunc(moment.index) : index + 1,
        timestamp: moment.timestamp,
      }))
    : [];
  if (moments.length === 0) throw new Error('the video worker returned no sampled moments');

  const images = [];
  let grid;
  if (mode === 'quick') {
    const sheet = json.sheet;
    if (!sheet || typeof sheet.path !== 'string') throw new Error('the video worker returned no contact sheet');
    const image = await saveImage(ctx, sheet.path);
    images.push({ kind: 'sheet', path: sheet.path, image });
    if (finite(sheet.columns) && finite(sheet.rows)) {
      grid = { columns: Math.trunc(sheet.columns), rows: Math.trunc(sheet.rows) };
    }
  } else {
    const framesOut = Array.isArray(json.frames) ? json.frames : [];
    if (framesOut.length === 0) throw new Error('the video worker returned no frames');
    for (const frame of framesOut) {
      if (!frame || typeof frame.path !== 'string' || !finite(frame.timestamp)) continue;
      const image = await saveImage(ctx, frame.path);
      images.push({ kind: 'frame', timestamp: frame.timestamp, path: frame.path, image });
    }
    if (images.length === 0) throw new Error('the video worker returned no usable frames');
  }

  let subtitles;
  if (json.subtitles && typeof json.subtitles === 'object' && typeof json.subtitles.text === 'string') {
    subtitles = {
      text: json.subtitles.text,
      truncated: Boolean(json.subtitles.truncated),
    };
    if (finite(json.subtitles.cues)) subtitles.cues = Math.trunc(json.subtitles.cues);
    if (typeof json.subtitles.codec === 'string' && json.subtitles.codec.length > 0) subtitles.codec = json.subtitles.codec;
    if (typeof json.subtitles.language === 'string' && json.subtitles.language.length > 0) subtitles.language = json.subtitles.language;
  }
  if (Array.isArray(json.notes)) {
    for (const note of json.notes) if (typeof note === 'string' && note.length > 0) notes.push(note);
  }

  return {
    path: target.displayPath,
    mode,
    framesDir: typeof json.framesDir === 'string' ? json.framesDir : join(outDir, 'frames'),
    metadata,
    moments,
    ...(grid !== undefined ? { grid } : {}),
    images,
    ...(subtitles !== undefined ? { subtitles } : {}),
    notes,
  };
}

export const name = 'dshm-video-kit';
export const inject = ['tools', 'shell', 'fs', 'workingDirectory', 'attachments'];

export function apply(ctx, _config) {
  return ctx.tools.register({
    name: 'read_video',
    description:
      'Look at a local video: sample frames and return timestamped images you can see, with basic video metadata '
      + 'and embedded text subtitles when present. Quick (default) returns one contact sheet; detail returns '
      + 'individual frames. Pass timestamps or start/end to inspect specific moments. Audio is not transcribed. '
      + 'Requires an image-capable model.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (args, value) => renderVideo(args, value),
      presentationMeta: (_args, value) => ({ path: value.path }),
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Read video ${args.path}`,
        kind: 'read',
        locations: [{ path: args.path }],
      };
    },
    isConcurrencySafe: () => false,
    timeoutMs: 300000,
    async execute(args, exec) {
      return readVideo(ctx, args, exec);
    },
  });
}
