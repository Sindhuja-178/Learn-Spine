import type { PDFMetadata } from '@/types';

export interface PDFOutlineChapter {
  title: string;
  startPage: number;
  endPage: number;
}

export interface PDFInspectionResult {
  pageCount: number;
  chapters: PDFOutlineChapter[];
}

export interface PDFClientExtractionResult {
  text: string;
  metadata: PDFMetadata;
}

export interface PDFClientExtractionOptions {
  maxChars?: number;
  pageRange?: string;
  chapters?: string;
  customPrompt?: string;
}

type PDFJSLib = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument: (params: { data: Uint8Array; disableWorker: boolean }) => {
    promise: Promise<PDFJSDocument>;
  };
};

type PDFJSOutlineNode = {
  title?: string;
  dest?: string | unknown[];
  items?: PDFJSOutlineNode[];
};

type PDFTextItem = {
  str?: string;
  hasEOL?: boolean;
  transform?: number[];
  height?: number;
};

type PDFJSDocument = {
  numPages: number;
  getOutline: () => Promise<PDFJSOutlineNode[] | null>;
  getDestination: (dest: string) => Promise<unknown[] | null>;
  getPageIndex: (ref: unknown) => Promise<number>;
  getPage: (pageNumber: number) => Promise<{
    getTextContent: () => Promise<{ items: PDFTextItem[] }>;
  }>;
};

async function ensurePDFJSLoaded(): Promise<PDFJSLib> {
  const win = window as unknown as { pdfjsLib?: PDFJSLib };
  if (!win.pdfjsLib) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.min.js';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Failed to load PDF parser library.'));
      document.head.appendChild(script);
    });
  }

  const pdfjsLib = win.pdfjsLib!;
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.4.120/pdf.worker.min.js';
  return pdfjsLib;
}

/**
 * Parses a human page range expression such as "1-12, 15, 20-25" into sorted unique 1-based page numbers.
 */
export function parsePageRangeString(rangeInput: string, totalPages: number): number[] {
  const clean = rangeInput
    .replace(/\b(pages?|pp?\.?)\b/gi, '')
    .replace(/\bto\b/gi, '-')
    .replace(/[–—]/g, '-')
    .trim();

  if (!clean) return [];

  const pages = new Set<number>();
  const tokens = clean
    .split(/[,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (start < 1) {
        throw new Error(`Invalid page range "${token}": page numbers start at 1.`);
      }
      if (start > end) {
        throw new Error(`Invalid page range "${token}": start page cannot exceed end page.`);
      }
      if (end > totalPages) {
        throw new Error(
          `Page ${end} exceeds this PDF's total length of ${totalPages} pages.`
        );
      }
      for (let p = start; p <= end; p++) {
        pages.add(p);
      }
      continue;
    }

    const singleMatch = token.match(/^(\d+)$/);
    if (singleMatch) {
      const pageNum = parseInt(singleMatch[1], 10);
      if (pageNum < 1 || pageNum > totalPages) {
        throw new Error(
          `Page ${pageNum} is out of bounds for this ${totalPages}-page PDF.`
        );
      }
      pages.add(pageNum);
      continue;
    }

    throw new Error(
      `Invalid page range "${token}". Use formats like "1-10" or "5, 12-18".`
    );
  }

  return Array.from(pages).sort((a, b) => a - b);
}

/**
 * Detects an explicit page range inside a natural-language prompt (e.g., "pages 25-40", "p. 10 to 18").
 */
export function extractPageRangeHintFromPrompt(prompt: string, totalPages: number): number[] {
  if (!prompt) return [];
  const match = prompt.match(/\b(?:pages?|pp?\.?)\s*(\d+\s*(?:-|–|—|to)\s*\d+(?:\s*,\s*\d+(?:\s*(?:-|–|—|to)\s*\d+)?)*)/i);
  if (!match) return [];
  try {
    return parsePageRangeString(match[1], totalPages);
  } catch {
    return [];
  }
}

async function resolveOutlineChapters(pdf: PDFJSDocument): Promise<PDFOutlineChapter[]> {
  try {
    const outline = await pdf.getOutline();
    if (!outline || outline.length === 0) return [];

    const rawChapters: { title: string; startPage: number }[] = [];
    for (const item of outline.slice(0, 60)) {
      const title = (item.title || '').replace(/\s+/g, ' ').trim();
      if (!title || !item.dest) continue;
      try {
        const dest =
          typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
        if (Array.isArray(dest) && dest[0]) {
          const pageIndex = await pdf.getPageIndex(dest[0]);
          const startPage = Math.max(1, Math.min(pdf.numPages, pageIndex + 1));
          rawChapters.push({ title, startPage });
        }
      } catch {
        // Ignore unresolvable bookmark entries
      }
    }

    if (rawChapters.length === 0) return [];

    // Deduplicate and sort by startPage
    rawChapters.sort((a, b) => a.startPage - b.startPage);
    return rawChapters.map((ch, idx) => {
      const next = rawChapters[idx + 1];
      const endPage = next ? Math.max(ch.startPage, next.startPage - 1) : pdf.numPages;
      return {
        title: ch.title,
        startPage: ch.startPage,
        endPage,
      };
    });
  } catch {
    return [];
  }
}

function matchRequestedChapters(
  chaptersInput: string,
  outlineChapters: PDFOutlineChapter[]
): PDFOutlineChapter[] {
  if (!chaptersInput.trim() || outlineChapters.length === 0) return [];

  const tokens = chaptersInput
    .split(/[,;\n]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  const matched = new Map<string, PDFOutlineChapter>();

  for (const token of tokens) {
    const numMatch = token.match(/(?:chapter|ch\.?|section|unit|part)?\s*(\d+)/i);
    const chapterNum = numMatch ? parseInt(numMatch[1], 10) : null;

    for (let idx = 0; idx < outlineChapters.length; idx++) {
      const ch = outlineChapters[idx];
      const titleLower = ch.title.toLowerCase();

      const matchesTitle = titleLower.includes(token) || token.includes(titleLower);
      const matchesExplicitNumber =
        chapterNum !== null &&
        (new RegExp(`\\b(?:chapter|ch\\.?|section|part)?\\s*0?${chapterNum}\\b`, 'i').test(ch.title) ||
          idx + 1 === chapterNum);

      if (matchesTitle || matchesExplicitNumber) {
        matched.set(`${ch.startPage}-${ch.title}`, ch);
      }
    }
  }

  return Array.from(matched.values());
}

/**
 * Inspects a PDF file in the browser to return total page count and any embedded chapter outline.
 */
export async function inspectPDFClient(file: File): Promise<PDFInspectionResult> {
  if (typeof window === 'undefined') {
    return { pageCount: 0, chapters: [] };
  }

  const pdfjsLib = await ensurePDFJSLoaded();
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    disableWorker: true,
  });

  const pdf = await loadingTask.promise;
  const chapters = await resolveOutlineChapters(pdf);

  return {
    pageCount: pdf.numPages,
    chapters,
  };
}

function buildUniformPageSample(totalPages: number, targetPageCount: number): number[] {
  if (totalPages <= targetPageCount) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages = new Set<number>();
  for (let i = 0; i < targetPageCount; i++) {
    const pageNum = 1 + Math.round((i * (totalPages - 1)) / Math.max(1, targetPageCount - 1));
    pages.add(Math.max(1, Math.min(totalPages, pageNum)));
  }
  return Array.from(pages).sort((a, b) => a - b);
}

function formatPageItemsIntoParagraphs(items: PDFTextItem[]): string {
  if (!items || items.length === 0) return '';

  const lines: { y: number; height: number; text: string }[] = [];
  let currentLineText = '';
  let currentY: number | null = null;
  let currentHeight = 12;

  for (const item of items) {
    const str = item.str ?? '';
    const y: number = Array.isArray(item.transform) && typeof item.transform[5] === 'number'
      ? item.transform[5]
      : (currentY ?? 0);
    const h: number = typeof item.height === 'number' && item.height > 4 ? item.height : currentHeight;

    if (currentY !== null && Math.abs(y - currentY) > Math.max(4, currentHeight * 0.6)) {
      if (currentLineText.trim()) {
        lines.push({ y: currentY, height: currentHeight, text: currentLineText.trim() });
      }
      currentLineText = str;
      currentY = y;
      currentHeight = h;
    } else {
      currentLineText += (currentLineText && str && !currentLineText.endsWith(' ') && !str.startsWith(' ') ? ' ' : '') + str;
      if (currentY === null) currentY = y;
      currentHeight = h;
    }

    if (item.hasEOL && currentLineText.trim()) {
      lines.push({ y: currentY ?? 0, height: currentHeight, text: currentLineText.trim() });
      currentLineText = '';
      currentY = null;
    }
  }

  if (currentLineText.trim()) {
    lines.push({ y: currentY ?? 0, height: currentHeight, text: currentLineText.trim() });
  }

  if (lines.length === 0) return '';

  const paragraphs: string[] = [];
  let activePara = lines[0].text;

  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const curr = lines[i];
    const yGap = Math.abs(prev.y - curr.y);
    const lineSpacingThreshold = Math.max(18, prev.height * 1.65);

    const isParagraphBreak =
      yGap > lineSpacingThreshold ||
      (/[.!?:"]$/.test(prev.text) && prev.text.length < 65 && curr.text.length > 25);

    if (isParagraphBreak) {
      paragraphs.push(activePara.replace(/\s+/g, ' ').trim());
      activePara = curr.text;
    } else {
      if (activePara.endsWith('-')) {
        activePara = activePara.slice(0, -1) + curr.text;
      } else {
        activePara += ' ' + curr.text;
      }
    }
  }

  if (activePara.trim()) {
    paragraphs.push(activePara.replace(/\s+/g, ' ').trim());
  }

  return paragraphs.filter(Boolean).join('\n\n');
}

/**
 * Extract text and metadata from a PDF file in the browser using PDF.js.
 * Supports entire books, explicit page ranges, embedded chapter outlines, and prompt-driven focus.
 */
export async function extractPDFWithMetadata(
  file: File,
  options: PDFClientExtractionOptions = {}
): Promise<PDFClientExtractionResult> {
  const maxChars = options.maxChars ?? 350_000;
  if (typeof window === 'undefined') {
    return {
      text: '',
      metadata: { fileName: file.name, fileSize: file.size, pageCount: 0 },
    };
  }

  const pdfjsLib = await ensurePDFJSLoaded();
  const arrayBuffer = await file.arrayBuffer();

  try {
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(arrayBuffer),
      disableWorker: true,
    });

    const pdf = await loadingTask.promise;
    const numPages = pdf.numPages;
    const outlineChapters = await resolveOutlineChapters(pdf);

    // 1. Determine target pages: explicit pageRange > prompt page hint > chapter outline match > entire book
    let targetPages: number[] = [];
    const matchedChapterTitles: string[] = [];

    if (options.pageRange && options.pageRange.trim()) {
      targetPages = parsePageRangeString(options.pageRange, numPages);
    } else if (options.customPrompt) {
      targetPages = extractPageRangeHintFromPrompt(options.customPrompt, numPages);
    }

    // Check chapters input or chapter mentions inside customPrompt
    const chapterQuery =
      options.chapters?.trim() ||
      (options.customPrompt && /\b(chapter|ch\.?)\s*\d+/i.test(options.customPrompt)
        ? (options.customPrompt.match(/\b(?:chapter|ch\.?)\s*\d+(?:\s*(?:,|and|&|-|to)\s*(?:chapter|ch\.?)?\s*\d+)*/gi) || []).join(', ')
        : '');

    if (targetPages.length === 0 && chapterQuery && outlineChapters.length > 0) {
      const matched = matchRequestedChapters(chapterQuery, outlineChapters);
      if (matched.length > 0) {
        const pageSet = new Set<number>();
        matched.forEach((ch) => {
          matchedChapterTitles.push(ch.title);
          for (let p = ch.startPage; p <= ch.endPage; p++) {
            pageSet.add(p);
          }
        });
        targetPages = Array.from(pageSet).sort((a, b) => a - b);
      }
    }

    // If still empty (entire book or unindexed chapters)
    let samplingNotice: string | undefined;
    if (targetPages.length === 0) {
      // For huge books (> 120 pages), sample evenly across the full book if sequential reading would miss later chapters
      const maxSequentialPagesEstimate = Math.max(15, Math.floor(maxChars / 2200));
      if (numPages > maxSequentialPagesEstimate) {
        targetPages = buildUniformPageSample(numPages, maxSequentialPagesEstimate);
        samplingNotice = `Full ${numPages}-page book sampled across ${targetPages.length} evenly spaced pages so every section of the book is represented.`;
      } else {
        targetPages = Array.from({ length: numPages }, (_, i) => i + 1);
      }
    } else if (targetPages.length > Math.max(25, Math.floor(maxChars / 2000))) {
      const capPages = Math.max(20, Math.floor(maxChars / 2000));
      const originalSelected = targetPages.length;
      const sampledIndices = buildUniformPageSample(originalSelected, capPages);
      targetPages = sampledIndices.map((idx) => targetPages[idx - 1]);
      samplingNotice = `Selected ${originalSelected}-page range sampled across ${targetPages.length} pages to fit the AI processing budget.`;
    }

    // Extract selected pages with [Page N] markers and preserved paragraph breaks
    let fullText = '';
    const extractedPages: number[] = [];
    const blankPages: number[] = [];
    let stoppedByCharLimit = false;

    for (const pageNum of targetPages) {
      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = formatPageItemsIntoParagraphs(textContent.items);

      if (pageText) {
        const block = `[Page ${pageNum}]\n${pageText}\n\n`;
        if (fullText.length + block.length > maxChars) {
          const remaining = maxChars - fullText.length;
          if (remaining > 200) {
            fullText += block.slice(0, remaining);
            extractedPages.push(pageNum);
          }
          stoppedByCharLimit = true;
          break;
        }
        fullText += block;
        extractedPages.push(pageNum);
      } else {
        blankPages.push(pageNum);
      }
    }

    const noticeParts: string[] = [];
    if (samplingNotice) noticeParts.push(samplingNotice);
    if (blankPages.length > 0) {
      const previewList = blankPages.slice(0, 5).join(', ');
      noticeParts.push(
        `${blankPages.length} blank/image-only page${blankPages.length > 1 ? 's' : ''} had no extractable text (p.${previewList}${blankPages.length > 5 ? '...' : ''}); ${extractedPages.length} of ${targetPages.length} selected pages included.`
      );
    }
    if (stoppedByCharLimit) {
      noticeParts.push(
        `Reached the ${maxChars.toLocaleString()}-character extraction limit at page ${extractedPages[extractedPages.length - 1]}.`
      );
    }
    const finalNotice = noticeParts.length > 0 ? noticeParts.join(' ') : undefined;

    const trimmedText = fullText.trim();
    if (trimmedText.length === 0) {
      throw new Error(
        'Could not extract text from the selected PDF pages. The PDF may be scanned/image-based or those pages are blank.'
      );
    }

    return {
      text: trimmedText,
      metadata: {
        fileName: file.name,
        fileSize: file.size,
        pageCount: numPages,
        selectedPageCount: extractedPages.length,
        ...(matchedChapterTitles.length > 0 ? { matchedChapters: matchedChapterTitles } : {}),
        ...(finalNotice ? { samplingNotice: finalNotice } : {}),
      },
    };
  } catch (err: unknown) {
    console.error('PDF JS client-side extraction error:', err);
    const msg = err instanceof Error ? err.message : '';
    throw new Error(
      msg || 'Failed to parse PDF file. Please ensure it is a valid text-based PDF.'
    );
  }
}

/**
 * Backward-compatible helper extracting text only.
 */
export async function extractTextFromPDFClient(file: File): Promise<string> {
  const result = await extractPDFWithMetadata(file);
  return result.text;
}
