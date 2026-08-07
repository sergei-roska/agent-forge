import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

export interface BaselineComparisonResult {
  match: boolean;
  verdict: 'PASS' | 'FAIL' | 'BLOCKED';
  diff_percentage: number;
  diff_pixels: number;
  total_pixels: number;
  tolerance: number;
  dimensions_match: boolean;
  current: { path: string; width: number; height: number };
  baseline: { path: string; width: number; height: number };
  diff_path: string | null;
  reason?: string;
}

/**
 * Perform a real perceptual comparison between a freshly captured screenshot and a
 * baseline PNG on disk. Uses pixelmatch over decoded RGBA pixel buffers. A missing or
 * unreadable baseline is BLOCKED (never silently PASS). A dimension mismatch is a real
 * FAIL because the rendered surface changed shape.
 */
export function compareAgainstBaseline(
  currentPath: string,
  baselinePath: string,
  options: { tolerance?: number; diffOutputPath?: string } = {},
): BaselineComparisonResult {
  const tolerance = clampUnit(options.tolerance ?? 0.05);

  if (!existsSync(baselinePath)) {
    return blocked(currentPath, baselinePath, tolerance, `Baseline image not found at ${baselinePath}.`);
  }
  if (!existsSync(currentPath)) {
    return blocked(currentPath, baselinePath, tolerance, `Current capture not found at ${currentPath}.`);
  }

  let current: PNG;
  let baseline: PNG;
  try {
    current = PNG.sync.read(readFileSync(currentPath));
  } catch (error) {
    return blocked(currentPath, baselinePath, tolerance, `Failed to decode current PNG: ${errText(error)}`);
  }
  try {
    baseline = PNG.sync.read(readFileSync(baselinePath));
  } catch (error) {
    return blocked(currentPath, baselinePath, tolerance, `Failed to decode baseline PNG: ${errText(error)}`);
  }

  const dimensionsMatch = current.width === baseline.width && current.height === baseline.height;

  // Compare over the intersecting region so we always run a real pixel diff, but a size
  // mismatch is still reported as a genuine failure of the visual contract.
  const width = Math.min(current.width, baseline.width);
  const height = Math.min(current.height, baseline.height);
  const totalPixels = width * height;

  const diff = new PNG({ width, height });
  const currentCropped = dimensionsMatch ? current.data : cropRgba(current, width, height);
  const baselineCropped = dimensionsMatch ? baseline.data : cropRgba(baseline, width, height);

  // pixelmatch threshold is a per-pixel color-distance sensitivity (0..1), independent of
  // the caller's aggregate tolerance. Keep it fixed and reasonable; the caller's tolerance
  // gates the aggregate diff ratio below.
  const diffPixels = pixelmatch(currentCropped, baselineCropped, diff.data, width, height, {
    threshold: 0.1,
    includeAA: false,
  });

  const diffPercentage = totalPixels > 0 ? diffPixels / totalPixels : 1;

  let diffPath: string | null = null;
  const outPath = options.diffOutputPath ?? defaultDiffPath(currentPath);
  try {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, PNG.sync.write(diff));
    diffPath = outPath;
  } catch {
    diffPath = null;
  }

  const withinTolerance = dimensionsMatch && diffPercentage <= tolerance;

  return {
    match: withinTolerance,
    verdict: withinTolerance ? 'PASS' : 'FAIL',
    diff_percentage: round4(diffPercentage),
    diff_pixels: diffPixels,
    total_pixels: totalPixels,
    tolerance,
    dimensions_match: dimensionsMatch,
    current: { path: currentPath, width: current.width, height: current.height },
    baseline: { path: baselinePath, width: baseline.width, height: baseline.height },
    diff_path: diffPath,
    reason: dimensionsMatch
      ? undefined
      : `Dimension mismatch: current ${current.width}x${current.height} vs baseline ${baseline.width}x${baseline.height}. Compared the ${width}x${height} overlap only.`,
  };
}

function cropRgba(png: PNG, width: number, height: number): Buffer {
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcIdx = (png.width * y + x) * 4;
      const dstIdx = (width * y + x) * 4;
      png.data.copy(out, dstIdx, srcIdx, srcIdx + 4);
    }
  }
  return out;
}

function blocked(
  currentPath: string,
  baselinePath: string,
  tolerance: number,
  reason: string,
): BaselineComparisonResult {
  return {
    match: false,
    verdict: 'BLOCKED',
    diff_percentage: 1,
    diff_pixels: 0,
    total_pixels: 0,
    tolerance,
    dimensions_match: false,
    current: { path: currentPath, width: 0, height: 0 },
    baseline: { path: baselinePath, width: 0, height: 0 },
    diff_path: null,
    reason,
  };
}

function defaultDiffPath(currentPath: string): string {
  const dir = dirname(currentPath);
  const name = basename(currentPath).replace(/\.png$/i, '');
  return resolve(dir, `${name}_diff.png`);
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.05;
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
