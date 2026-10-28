import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Extract plain text from a PDF file. Errors are propagated so callers can retry. */
export async function parsePdf(filePath: string): Promise<string> {
  const { PDFParse } = require('pdf-parse') as {
    PDFParse: new (options: { data: Buffer }) => {
      getText(): Promise<{ text: string }>;
      destroy(): Promise<void>;
    };
  };
  const { readFile } = await import('node:fs/promises');
  const parser = new PDFParse({ data: await readFile(filePath) });
  try {
    const result = await parser.getText();
    return result.text;
  } finally {
    await parser.destroy();
  }
}

/** Extract plain text from a .docx file. Returns empty string on failure. */
export async function parseDocx(filePath: string): Promise<string> {
  const mammoth: { extractRawText(opts: { path: string }): Promise<{ value: string }> } =
    require('mammoth');
  try {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value ?? '';
  } catch {
    return '';
  }
}

/** Route by extension; returns extracted text or null if unsupported. */
export async function parseDocument(filePath: string): Promise<string | null> {
  const ext = filePath.split('.').pop()?.toLowerCase();
  if (ext === 'pdf') return parsePdf(filePath);
  if (ext === 'docx') return parseDocx(filePath);
  return null;
}
