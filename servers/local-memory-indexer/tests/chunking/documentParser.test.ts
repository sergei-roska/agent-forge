import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePdf } from '../../src/indexer/chunking/DocumentParser.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTextPdf(text: string): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(`BT /F1 18 Tf 72 720 Td (${text}) Tj ET`, 'ascii')} >>\nstream\nBT /F1 18 Tf 72 720 Td (${text}) Tj ET\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'ascii'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmi-pdf-'));
  tempDirs.push(dir);
  return dir;
}

describe('parsePdf', () => {
  it('extracts text through pdf-parse PDFParse API', async () => {
    const filePath = path.join(makeTempDir(), 'sample.pdf');
    fs.writeFileSync(filePath, makeTextPdf('Retryable PDF extraction'));

    await expect(parsePdf(filePath)).resolves.toContain('Retryable PDF extraction');
  });

  it('propagates read and extraction failures for retryable indexing', async () => {
    const dir = makeTempDir();
    const invalidPdf = path.join(dir, 'invalid.pdf');
    fs.writeFileSync(invalidPdf, 'not a PDF');

    await expect(parsePdf(path.join(dir, 'missing.pdf'))).rejects.toBeDefined();
    await expect(parsePdf(invalidPdf)).rejects.toBeDefined();
  });
});
