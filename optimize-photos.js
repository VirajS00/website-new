import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PHOTOS_DIR = path.join(__dirname, 'public', 'photos');
const METADATA_FILE = path.join(PHOTOS_DIR, 'metadata.json');
const MANIFEST_FILE = path.join(__dirname, '.optimized-photos.json');

const MAX_WIDTH = 1920;
const CONCURRENCY = 6;
const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|avif)$/i;

const ENCODER_OPTIONS = {
  jpeg: { quality: 78, mozjpeg: true, progressive: true },
  webp: { quality: 75, effort: 5 },
  png: { compressionLevel: 9, palette: true, quality: 80 },
  avif: { quality: 48, effort: 4 },
};

const force = process.argv.includes('--force');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function collectImageFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectImageFiles(fullPath)));
    } else if (entry.isFile() && IMAGE_EXTENSIONS.test(entry.name)) {
      files.push(fullPath);
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

async function loadManifest() {
  if (force) return {};
  try {
    const raw = await fs.readFile(MANIFEST_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function optimizeImage(filePath, manifest) {
  const relPath = path.relative(PHOTOS_DIR, filePath).split(path.sep).join('/');
  const inputBuffer = await fs.readFile(filePath);
  const inputHash = sha256(inputBuffer);
  const cached = manifest[relPath];

  // Skip images that were already optimized and have not changed on disk
  if (!force && cached && cached.sha256 === inputHash && cached.maxWidth === MAX_WIDTH) {
    return {
      relPath,
      skipped: true,
      origBytes: inputBuffer.length,
      newBytes: inputBuffer.length,
      resized: false,
      manifestEntry: cached,
    };
  }

  const meta = await sharp(inputBuffer).metadata();
  const isRotated90 = meta.orientation && meta.orientation >= 5 && meta.orientation <= 8;
  const orientedWidth = isRotated90 ? meta.height : meta.width;
  const needsResize = Boolean(orientedWidth && orientedWidth > MAX_WIDTH);

  let pipeline = sharp(inputBuffer)
    .rotate()
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .keepExif()
    .keepIccProfile();

  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') {
    pipeline = pipeline.jpeg(ENCODER_OPTIONS.jpeg);
  } else if (ext === '.webp') {
    pipeline = pipeline.webp(ENCODER_OPTIONS.webp);
  } else if (ext === '.png') {
    pipeline = pipeline.png(ENCODER_OPTIONS.png);
  } else if (ext === '.avif') {
    pipeline = pipeline.avif(ENCODER_OPTIONS.avif);
  }

  const { data: outputBuffer, info } = await pipeline.toBuffer({ resolveWithObject: true });

  // Always write if resized to MAX_WIDTH; otherwise only overwrite when smaller
  const shouldWrite = needsResize || outputBuffer.length < inputBuffer.length;
  const finalBuffer = shouldWrite ? outputBuffer : inputBuffer;
  const finalWidth = shouldWrite ? info.width : orientedWidth ?? info.width;
  const finalHeight = shouldWrite ? info.height : (isRotated90 ? meta.width : meta.height) ?? info.height;

  if (shouldWrite) {
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tempPath, finalBuffer);
    await fs.rename(tempPath, filePath);
  }

  return {
    relPath,
    skipped: false,
    written: shouldWrite,
    resized: needsResize,
    origBytes: inputBuffer.length,
    newBytes: finalBuffer.length,
    width: finalWidth,
    height: finalHeight,
    manifestEntry: {
      sha256: sha256(finalBuffer),
      maxWidth: MAX_WIDTH,
      width: finalWidth,
      height: finalHeight,
      bytes: finalBuffer.length,
    },
  };
}

async function syncMetadataDimensions(results) {
  const dimensionMap = new Map();
  for (const r of results) {
    if (!r.skipped && r.width && r.height) {
      dimensionMap.set(`/photos/${r.relPath}`, { width: r.width, height: r.height });
    }
  }
  if (dimensionMap.size === 0) return 0;

  let metadata;
  try {
    metadata = JSON.parse(await fs.readFile(METADATA_FILE, 'utf-8'));
  } catch {
    return 0;
  }
  if (!Array.isArray(metadata)) return 0;

  let updatedCount = 0;
  for (const item of metadata) {
    const dims = dimensionMap.get(item.path);
    if (dims && (item.width !== dims.width || item.height !== dims.height)) {
      item.width = dims.width;
      item.height = dims.height;
      updatedCount++;
    }
  }

  if (updatedCount > 0) {
    await fs.writeFile(METADATA_FILE, `${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
  }
  return updatedCount;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function next() {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return results;
}

async function main() {
  const start = Date.now();
  const manifest = await loadManifest();
  const files = await collectImageFiles(PHOTOS_DIR);

  if (files.length === 0) {
    console.log('No images found in public/photos.');
    return;
  }

  const results = await runWithConcurrency(files, CONCURRENCY, (file) =>
    optimizeImage(file, manifest)
  );

  const nextManifest = {};
  let optimizedCount = 0;
  let resizedCount = 0;
  let skippedCount = 0;
  let origTotal = 0;
  let newTotal = 0;

  for (const r of results) {
    nextManifest[r.relPath] = r.manifestEntry;
    origTotal += r.origBytes;
    newTotal += r.newBytes;

    if (r.skipped) {
      skippedCount++;
    } else if (r.written) {
      optimizedCount++;
      if (r.resized) resizedCount++;
      const savedPct = (((r.origBytes - r.newBytes) / r.origBytes) * 100).toFixed(1);
      console.log(
        `Optimized ${r.relPath}: ${formatBytes(r.origBytes)} -> ${formatBytes(r.newBytes)} (-${savedPct}%${r.resized ? `, resized to ${r.width}x${r.height}` : ''})`
      );
    } else {
      skippedCount++;
    }
  }

  const metadataUpdated = await syncMetadataDimensions(results);
  const nextManifestJson = `${JSON.stringify(nextManifest, null, 2)}\n`;
  const prevManifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  if (force || nextManifestJson !== prevManifestJson) {
    await fs.writeFile(MANIFEST_FILE, nextManifestJson, 'utf-8');
  }

  const elapsed = ((Date.now() - start) / 1000).toFixed(2);
  if (optimizedCount === 0) {
    console.log(
      `Photos already optimized (${skippedCount} checked in ${elapsed}s, total ${formatBytes(newTotal)}).`
    );
  } else {
    const savedBytes = origTotal - newTotal;
    const savedPct = origTotal > 0 ? ((savedBytes / origTotal) * 100).toFixed(1) : '0.0';
    console.log(
      `\nOptimized ${optimizedCount} photo(s) (${resizedCount} resized to <=${MAX_WIDTH}px, ${skippedCount} skipped) in ${elapsed}s.`
    );
    console.log(
      `Total public/photos size: ${formatBytes(origTotal)} -> ${formatBytes(newTotal)} (saved ${formatBytes(savedBytes)}, -${savedPct}%).`
    );
    if (metadataUpdated > 0) {
      console.log(`Updated dimensions for ${metadataUpdated} photo(s) in public/photos/metadata.json.`);
    }
  }
}

main().catch((err) => {
  console.error('Photo optimization failed:', err);
  process.exit(1);
});
