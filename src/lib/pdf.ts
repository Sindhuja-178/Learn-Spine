import { getDocumentProxy, extractText } from 'unpdf';

export interface ServerPDFExtractionResult {
  text: string;
  pageCount: number;
  selectedPageCount?: number;
}

export interface ServerPDFOptions {
  pageIndices?: number[]; // 1-based page numbers
  maxChars?: number;
}

/**
 * Extract plain text and page count from a PDF buffer on the server.
 * Supports optional 1-based page selection for large book PDFs.
 */
export async function extractPDFWithMetadataServer(
  buffer: Buffer,
  options: ServerPDFOptions = {}
): Promise<ServerPDFExtractionResult> {
  try {
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    const pageCount = pdf.numPages || 1;
    const maxChars = options.maxChars ?? 350_000;

    if (options.pageIndices && options.pageIndices.length > 0) {
      const result = await extractText(pdf, { mergePages: false });
      const pageTexts = Array.isArray(result.text) ? result.text : [String(result.text || '')];
      let combined = '';
      for (const pNum of options.pageIndices) {
        if (pNum >= 1 && pNum <= pageTexts.length) {
          const block = `[Page ${pNum}]\n${(pageTexts[pNum - 1] || '').trim()}\n\n`;
          if (combined.length + block.length > maxChars) break;
          combined += block;
        }
      }
      const trimmed = combined.trim();
      if (!trimmed) {
        throw new Error('Could not extract text from the selected PDF pages.');
      }
      return {
        text: trimmed,
        pageCount,
        selectedPageCount: options.pageIndices.length,
      };
    }

    const result = await extractText(pdf, { mergePages: true });
    const text = result.text;

    if (!text || text.trim().length === 0) {
      throw new Error('Could not extract text from this PDF. It may be image-based or scanned.');
    }
    return { text, pageCount, selectedPageCount: pageCount };
  } catch (error: unknown) {
    if (error instanceof Error) {
      if (error.message.includes('Invalid PDF') || error.message.includes('PDF format')) {
        throw new Error('This file does not appear to be a valid PDF.');
      }
      throw error;
    }
    throw new Error('Failed to parse PDF file. Please ensure it is a valid text-based PDF.');
  }
}

/**
 * Extract plain text from a PDF buffer.
 */
export async function extractTextFromPDF(buffer: Buffer): Promise<string> {
  const result = await extractPDFWithMetadataServer(buffer);
  return result.text;
}
