import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  getGeminiModel,
  getTopUpGeminiModel,
  getSystemPrompt,
  validateAndSanitizeChunkOutput,
  validateTopUpOutput,
  type ValidatedChunkOutput,
} from '@/lib/gemini';
import { extractPDFWithMetadataServer } from '@/lib/pdf';
import { parsePageRangeString } from '@/lib/pdf-client';
import { ProcessingAgent } from '@/lib/processing-agent';
import { mergeMermaidFlowcharts } from '@/lib/mermaid-utils';
import {
  getVerifiedUser,
  resolveServerEntitlement,
  getUserStudyKitCount,
} from '@/lib/server-auth';
import {
  getClientIp,
  checkRateLimit,
  buildGenerationCacheKey,
  getCachedStudyMaterial,
  setCachedStudyMaterial,
  readGuestTrialCount,
  buildGuestTrialCookieHeader,
} from '@/lib/rate-limit';
import type { PDFMetadata, Flashcard, QuizQuestion, StudyMaterial } from '@/types';

export const maxDuration = 60; // Set route timeout to 60 seconds on Vercel

const ProcessRequestSchema = z.object({
  title: z.string().max(200).optional(),
  sourceType: z.string().max(50).optional(),
  rawText: z.string().max(500_000).optional(),
  fileBase64: z.string().max(20_000_000).optional(),
  fileName: z.string().max(255).optional(),
  pdfInfo: z
    .object({
      fileName: z.string().optional(),
      fileSize: z.number().optional(),
      pageCount: z.number().optional(),
      selectedPageCount: z.number().optional(),
      matchedChapters: z.array(z.string()).optional(),
      samplingNotice: z.string().optional(),
    })
    .optional(),
  pageRange: z.string().max(120).optional(),
  chapters: z.string().max(300).optional(),
  customPrompt: z.string().max(1000).optional(),
  flowchartDetail: z.enum(['standard', 'elaborate']).optional(),
  quizCount: z.number().int().min(1).max(100).optional(),
  flashcardCount: z.number().int().min(1).max(100).optional(),
  stream: z.boolean().optional(),
});

const modelCooldownUntil = new Map<string, number>();

async function generateChunkWithRetry(
  quizCount: number,
  flashcardCount: number,
  promptText: string,
  chunkIndex: number,
  totalChunks: number,
  agent: ProcessingAgent | null,
  isPro: boolean,
  elaborate: boolean
): Promise<ValidatedChunkOutput> {
  // Model routing: prioritize fastest healthy models first so 503/quota delays fail over immediately
  const candidateModels = isPro
    ? ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.6-flash', 'gemini-3.5-flash']
    : ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest'];

  const now = Date.now();
  const activeModels = candidateModels.filter((m) => {
    const until = modelCooldownUntil.get(m);
    return !until || until <= now;
  });
  const models = activeModels.length > 0 ? activeModels : candidateModels;

  let lastError: unknown = null;

  for (const modelName of models) {
    if (agent) {
      agent.setModel(modelName);
    }
    const maxRetries = 2;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const model = getGeminiModel(quizCount, flashcardCount, modelName, elaborate);
        const callPromise = model.generateContent({
          contents: [
            {
              role: 'user',
              parts: [{ text: promptText }],
            },
          ],
        });
        // 20-second per-call timeout so stalled models fail over quickly
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout after 20s on ${modelName}`)), 20_000)
        );
        const result = await Promise.race([callPromise, timeoutPromise]);

        const responseText = result.response.text();
        if (!responseText) {
          throw new Error(`AI returned an empty response for part ${chunkIndex + 1}.`);
        }

        const cleanJsonStr = responseText
          .replace(/^```json\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        const parsed = JSON.parse(cleanJsonStr);
        return validateAndSanitizeChunkOutput(parsed);
      } catch (err: unknown) {
        lastError = err;
        const errMsg = err instanceof Error ? err.message : String(err);
        const is503 =
          errMsg.includes('503') ||
          errMsg.includes('high demand') ||
          errMsg.includes('Service Unavailable') ||
          errMsg.includes('Timeout after');
        const is429 =
          errMsg.includes('429') ||
          errMsg.includes('ResourceExhausted') ||
          errMsg.includes('quota');

        if (is429 && (errMsg.includes('PerDay') || errMsg.includes('free_tier'))) {
          modelCooldownUntil.set(modelName, Date.now() + 15 * 60 * 1000);
          console.warn(`[Process Chunk ${chunkIndex + 1}/${totalChunks}] ${modelName} daily quota exhausted; failing over immediately.`);
          break;
        }

        console.warn(
          `[Process Chunk ${chunkIndex + 1}/${totalChunks}] ${modelName} attempt ${attempt} failed:`,
          errMsg
        );

        if (is503) {
          // Brief 15s cooldown so burst spikes recover quickly without starving Wave 2 chunks
          modelCooldownUntil.set(modelName, Date.now() + 15 * 1000);
          break;
        }

        if (is429) {
          modelCooldownUntil.set(modelName, Date.now() + 45 * 1000);
          break;
        }

        // Only retry once on the same model for transient JSON/validation hiccups
        if (attempt < maxRetries) {
          continue;
        }
        break; // failover to next model
      }
    }
  }

  // One brief recovery pass on the primary fast models if a burst 503 hit all candidates simultaneously
  const errText = lastError instanceof Error ? lastError.message : String(lastError);
  if (
    errText.includes('503') ||
    errText.includes('high demand') ||
    errText.includes('Service Unavailable') ||
    errText.includes('Timeout after')
  ) {
    await new Promise((r) => setTimeout(r, 1800 + Math.random() * 500));
    for (const recoveryModel of ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']) {
      try {
        agent?.setModel(recoveryModel);
        const model = getGeminiModel(quizCount, flashcardCount, recoveryModel, elaborate);
        const result = await Promise.race([
          model.generateContent({ contents: [{ role: 'user', parts: [{ text: promptText }] }] }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Recovery timeout on ${recoveryModel}`)), 20_000)
          ),
        ]);
        const responseText = result.response.text();
        if (!responseText) continue;
        const cleanJsonStr = responseText
          .replace(/^```json\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        return validateAndSanitizeChunkOutput(JSON.parse(cleanJsonStr));
      } catch (recErr) {
        lastError = recErr;
      }
    }
  }

  throw lastError;
}

/**
 * Segments 100% of text into at most `maxChunks` balanced parts at clean line boundaries
 * so no trailing pages are ever dropped.
 */
function segmentTextIntoChunks(text: string, targetChunkSize: number, maxChunks: number): string[] {
  const clean = text.trim();
  if (!clean) return [];

  const desiredCount = Math.min(
    maxChunks,
    Math.max(1, Math.ceil(clean.length / Math.max(1000, targetChunkSize)))
  );

  if (desiredCount === 1) {
    return [clean];
  }

  const chunks: string[] = [];
  let cursor = 0;

  for (let i = 0; i < desiredCount; i++) {
    if (cursor >= clean.length) break;

    if (i === desiredCount - 1) {
      const tail = clean.slice(cursor).trim();
      if (tail) chunks.push(tail);
      break;
    }

    const idealEnd = Math.round(((i + 1) * clean.length) / desiredCount);
    // Snap to nearest newline near idealEnd so we don't slice mid-sentence
    let splitAt = clean.indexOf('\n', idealEnd);
    if (splitAt === -1 || splitAt - idealEnd > 1500) {
      const prevNewline = clean.lastIndexOf('\n', idealEnd);
      if (prevNewline > cursor + 200) {
        splitAt = prevNewline;
      } else {
        splitAt = idealEnd;
      }
    }

    const piece = clean.slice(cursor, splitAt).trim();
    if (piece) chunks.push(piece);
    cursor = splitAt;
  }

  return chunks;
}

export async function POST(request: Request) {
  const agentRef: { current: ProcessingAgent | null } = { current: null };

  try {
    const rawBody = await request.json().catch(() => null);
    const parsedBody = ProcessRequestSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          success: false,
          error: 'Invalid request payload. Please check your document text and settings.',
        },
        { status: 400 }
      );
    }

    const input = parsedBody.data;
    const wantsStream = Boolean(input.stream);

    // 1. Server-side RBAC & Entitlement check (never trust client isPro flags)
    const verifiedUser = await getVerifiedUser(request);
    const entitlement = await resolveServerEntitlement(verifiedUser);
    const isPro = entitlement.isPro;
    const clientIp = getClientIp(request);

    // 2. Server-side Rate Limiting (Token & API cost protection)
    const rateConfig =
      entitlement.role === 'pro' || entitlement.role === 'admin'
        ? { key: `proc:user:${verifiedUser!.id}`, max: 40, windowMs: 3600_000 }
        : entitlement.role === 'free'
          ? { key: `proc:user:${verifiedUser!.id}`, max: 10, windowMs: 3600_000 }
          : { key: `proc:ip:${clientIp}`, max: 3, windowMs: 3600_000 };

    const rateResult = checkRateLimit(rateConfig.key, rateConfig.max, rateConfig.windowMs);
    if (!rateResult.allowed) {
      return NextResponse.json(
        {
          success: false,
          code: 'RATE_LIMITED',
          error: `Rate limit reached. Please wait ${rateResult.retryAfterSeconds}s before generating another study kit.`,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(rateResult.retryAfterSeconds) },
        }
      );
    }

    // 3. Guest trial & Free kit quota enforcement
    let guestTrialsUsed = 0;
    if (entitlement.role === 'guest') {
      guestTrialsUsed = readGuestTrialCount(request);
      if (guestTrialsUsed >= 1) {
        return NextResponse.json(
          {
            success: false,
            code: 'AUTH_REQUIRED',
            error:
              'You have used your 1 free guest preview. Create a free account to unlock 3 saved study kits.',
          },
          { status: 403 }
        );
      }
    } else if (entitlement.role === 'free' && verifiedUser) {
      const savedKitCount = await getUserStudyKitCount(verifiedUser);
      if (savedKitCount >= 3) {
        return NextResponse.json(
          {
            success: false,
            code: 'PRO_REQUIRED',
            error:
              'You have reached the Free tier limit of 3 saved study kits. Upgrade to LearnSpine Pro for unlimited kits and 100-page PDFs.',
          },
          { status: 403 }
        );
      }
    }

    const quizCount = input.quizCount || 10;
    const flashcardCount = input.flashcardCount || 10;

    if (!isPro && (quizCount > 10 || flashcardCount > 10)) {
      return NextResponse.json(
        {
          success: false,
          code: 'PRO_REQUIRED',
          error:
            'Generating 20+ flashcards or quiz questions requires LearnSpine Pro. Select 10 on the Free tier or upgrade to Pro.',
        },
        { status: 403 }
      );
    }

    // 4. Extract content (Server-side PDF fallback or client-extracted text)
    let finalText = '';
    let pdfInfo: PDFMetadata | undefined = input.pdfInfo;
    let extractionDurationMs = 0;

    const extractionStart = Date.now();
    if (input.fileBase64 && input.fileName) {
      const buffer = Buffer.from(input.fileBase64, 'base64');

      if (input.fileName.toLowerCase().endsWith('.pdf')) {
        const probePdf = await extractPDFWithMetadataServer(buffer);
        let pageIndices: number[] | undefined;
        if (input.pageRange?.trim()) {
          pageIndices = parsePageRangeString(input.pageRange, probePdf.pageCount);
        }
        const serverPdf = pageIndices?.length
          ? await extractPDFWithMetadataServer(buffer, {
              pageIndices,
              maxChars: isPro ? 350_000 : 25_000,
            })
          : probePdf;
        finalText = serverPdf.text;
        pdfInfo = {
          fileName: input.fileName,
          fileSize: buffer.length,
          pageCount: serverPdf.pageCount,
          selectedPageCount: serverPdf.selectedPageCount || serverPdf.pageCount,
        };
      } else if (input.fileName.toLowerCase().endsWith('.txt')) {
        finalText = buffer.toString('utf-8');
        pdfInfo = {
          fileName: input.fileName,
          fileSize: buffer.length,
        };
      } else {
        return NextResponse.json(
          { success: false, error: 'Unsupported file format. Only .pdf and .txt files are allowed.' },
          { status: 400 }
        );
      }
      extractionDurationMs = Date.now() - extractionStart;
    } else if (input.rawText) {
      finalText = input.rawText;
    } else {
      return NextResponse.json(
        { success: false, error: 'Please provide text content or upload a file.' },
        { status: 400 }
      );
    }

    // 5. Page count & content validation (Poka-Yoke before Gemini)
    // Allow Free users to slice <=10 pages from a larger book; Pro supports entire books up to 1,500 pages
    const effectivePageCount = pdfInfo?.selectedPageCount || pdfInfo?.pageCount || 0;
    if (!isPro && effectivePageCount > 10) {
      return NextResponse.json(
        {
          success: false,
          code: 'PRO_REQUIRED',
          pageCount: effectivePageCount,
          error: `Selected scope covers ${effectivePageCount} pages. The Free tier supports up to 10 pages per run — enter a 10-page range (e.g. "1-10") or upgrade to Pro for entire books!`,
        },
        { status: 403 }
      );
    }

    if (isPro && effectivePageCount > 1500) {
      return NextResponse.json(
        {
          success: false,
          error: `This PDF has ${effectivePageCount} pages. LearnSpine Pro supports books up to 1,500 pages (use a page range or chapter filter for larger volumes).`,
        },
        { status: 400 }
      );
    }

    if (!finalText || finalText.trim().length < 50) {
      return NextResponse.json(
        {
          success: false,
          error:
            'The text content is too short. Please provide at least 50 characters of meaningful content.',
        },
        { status: 400 }
      );
    }

    // 6. Tier-based character ceilings & transparent truncation/sampling notice
    const maxTotalChars = isPro ? 350_000 : 25_000;
    const originalLength = finalText.length;
    const notices: string[] = [];
    if (pdfInfo?.samplingNotice) {
      notices.push(pdfInfo.samplingNotice);
    }

    if (originalLength > maxTotalChars) {
      const sliced = finalText.slice(0, maxTotalChars);
      const lastBreak = sliced.lastIndexOf('\n');
      finalText = (lastBreak > maxTotalChars * 0.8 ? sliced.slice(0, lastBreak) : sliced).trim();
      notices.push(
        isPro
          ? `Book text exceeded the ${maxTotalChars.toLocaleString()}-character AI window and was trimmed from ${originalLength.toLocaleString()} characters. Use page ranges or chapter filters for targeted deep dives.`
          : `Free tier processed the first ${maxTotalChars.toLocaleString()} of ${originalLength.toLocaleString()} characters. Upgrade to Pro for entire books.`
      );
    }
    const truncationNotice = notices.length > 0 ? notices.join(' ') : undefined;

    const title =
      input.title ||
      (pdfInfo?.fileName ? pdfInfo.fileName.replace(/\.[^/.]+$/, '') : 'Study Guide');
    const sourceType =
      input.sourceType || (pdfInfo?.fileName ? 'pdf_upload' : 'text_paste');

    const isElaborateFlowchart =
      input.flowchartDetail === 'elaborate' ||
      (input.flowchartDetail !== 'standard' &&
        (isPro || effectivePageCount >= 12 || finalText.length >= 25_000));

    const focusContext = {
      pageRange: input.pageRange?.trim() || undefined,
      chapters: input.chapters?.trim() || undefined,
      customPrompt: input.customPrompt?.trim() || undefined,
      matchedChapters: pdfInfo?.matchedChapters,
      elaborate: isElaborateFlowchart,
    };

    const focusParts: string[] = [];
    if (focusContext.chapters) focusParts.push(`Chapters: ${focusContext.chapters}`);
    if (focusContext.matchedChapters && focusContext.matchedChapters.length > 0 && !focusContext.chapters) {
      focusParts.push(`Sections: ${focusContext.matchedChapters.join(', ')}`);
    }
    if (focusContext.pageRange) focusParts.push(`Pages: ${focusContext.pageRange}`);
    if (focusContext.customPrompt) focusParts.push(`Prompt: "${focusContext.customPrompt}"`);
    const focusSummary = focusParts.length > 0 ? focusParts.join(' • ') : undefined;

    // 7. Duplicate-Input Cache Check (includes focus & flowchart detail settings)
    const cacheKey = buildGenerationCacheKey(
      finalText,
      quizCount,
      flashcardCount,
      `${focusSummary || ''}|detail=${isElaborateFlowchart ? 'elaborate' : 'standard'}`
    );
    const cached = getCachedStudyMaterial(cacheKey);

    const runPipeline = async (
      emitProgress?: (payload: Record<string, unknown>) => void
    ): Promise<{ materials: StudyMaterial; metrics: unknown }> => {
      if (cached) {
        emitProgress?.({
          type: 'progress',
          stage: 'merging',
          completedChunks: 1,
          totalChunks: 1,
          message: 'Retrieved verified study kit from instant cache...',
        });
        const cachedMaterial: StudyMaterial = {
          ...cached,
          ...(truncationNotice ? { truncationNotice } : {}),
          ...(focusSummary ? { focusSummary } : {}),
        };
        return { materials: cachedMaterial, metrics: { cached: true } };
      }

      const currentAgent = new ProcessingAgent({
        title,
        sourceType,
        rawText: finalText,
        pdfInfo,
        extractionDurationMs,
      });
      agentRef.current = currentAgent;

      const maxChunks = isPro ? 7 : 2;
      const targetChunkSize = isPro
        ? Math.max(18_000, Math.ceil(finalText.length / maxChunks))
        : 12_500;
      const chunks = segmentTextIntoChunks(finalText, targetChunkSize, maxChunks);

      currentAgent.recordChunks(chunks);
      emitProgress?.({
        type: 'progress',
        stage: 'chunking',
        completedChunks: 0,
        totalChunks: chunks.length,
        message: `Segmented "${title}" into ${chunks.length} section${chunks.length > 1 ? 's' : ''}...`,
      });

      const countForChunk = (total: number, idx: number, numChunks: number) => {
        const base = Math.floor(total / numChunks);
        const remainder = total % numChunks;
        return base + (idx < remainder ? 1 : 0);
      };

      const chunkResults: Array<ValidatedChunkOutput | undefined> = new Array(chunks.length);
      const failedChunkIndices: number[] = [];
      let lastChunkError: unknown = null;
      const batchSize = 2; // Staggered 2-chunk waves keep Google AI burst 503 errors minimal
      let completedChunks = 0;

      const sectionLabels = chunks.map((chunkText, idx) => {
        const pageMatches = chunkText.match(/\[Page (\d+)\]/g);
        if (pageMatches && pageMatches.length > 0) {
          const firstP = pageMatches[0].replace(/\D+/g, '');
          const lastP = pageMatches[pageMatches.length - 1].replace(/\D+/g, '');
          return firstP === lastP
            ? `Part ${idx + 1} (p.${firstP})`
            : `Part ${idx + 1} (p.${firstP}-${lastP})`;
        }
        return `Part ${idx + 1}`;
      });

      const processOneChunk = async (index: number): Promise<ValidatedChunkOutput> => {
        const chunkQuizCount = Math.max(1, countForChunk(quizCount, index, chunks.length));
        const chunkFlashcardCount = Math.max(
          1,
          countForChunk(flashcardCount, index, chunks.length)
        );
        const systemPrompt = getSystemPrompt(chunkQuizCount, chunkFlashcardCount, focusContext);
        const promptText = `${systemPrompt}\n\n[Part ${index + 1} of ${chunks.length}]\nGenerate study materials for the following segment:\n\n${chunks[index]}`;

        const res = await generateChunkWithRetry(
          chunkQuizCount,
          chunkFlashcardCount,
          promptText,
          index,
          chunks.length,
          currentAgent,
          isPro,
          isElaborateFlowchart
        );
        completedChunks += 1;
        emitProgress?.({
          type: 'progress',
          stage: 'generating',
          completedChunks,
          totalChunks: chunks.length,
          message: `Analyzed section ${completedChunks} of ${chunks.length} with Gemini AI...`,
        });
        return res;
      };

      for (let i = 0; i < chunks.length; i += batchSize) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 700));
        }
        const batchCount = Math.min(batchSize, chunks.length - i);
        const batchPromises = Array.from({ length: batchCount }, (_, offset) => {
          const index = i + offset;
          // Stagger parallel chunk launches slightly to avoid identical-millisecond burst 503s
          const staggerMs = offset * 300;
          return (staggerMs > 0
            ? new Promise((r) => setTimeout(r, staggerMs)).then(() => processOneChunk(index))
            : processOneChunk(index)
          ).then((res) => ({ index, res }));
        });

        const settled = await Promise.allSettled(batchPromises);
        for (let offset = 0; offset < settled.length; offset++) {
          const outcome = settled[offset];
          if (outcome.status === 'fulfilled') {
            chunkResults[outcome.value.index] = outcome.value.res;
          } else {
            lastChunkError = outcome.reason;
            failedChunkIndices.push(i + offset);
          }
        }
      }

      // Sequential recovery pass for any chunk hit by a transient wave-level 503 spike
      const stillFailedNumbers: number[] = [];
      for (const failedIdx of failedChunkIndices) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          chunkResults[failedIdx] = await processOneChunk(failedIdx);
        } catch (recErr) {
          lastChunkError = recErr;
          stillFailedNumbers.push(failedIdx + 1);
        }
      }

      const parsedChunks: ValidatedChunkOutput[] = [];
      const successfulLabels: string[] = [];
      chunkResults.forEach((res, idx) => {
        if (res) {
          parsedChunks.push(res);
          successfulLabels.push(sectionLabels[idx]);
        }
      });
      const failedChunkNumbers = stillFailedNumbers;

      if (parsedChunks.length === 0) {
        throw lastChunkError || new Error('All document sections failed to process.');
      }

      emitProgress?.({
        type: 'progress',
        stage: 'merging',
        completedChunks: chunks.length,
        totalChunks: chunks.length,
        message: 'Synthesizing flowchart, flashcards & quiz...',
      });

      const mergedMermaid = mergeMermaidFlowcharts(
        parsedChunks.map((c) => c.mermaid_code),
        title,
        successfulLabels
      );

      const allFlashcards: Flashcard[] = parsedChunks.flatMap((c) => c.flashcards || []);
      const allQuiz: QuizQuestion[] = parsedChunks.flatMap((c) => c.quiz || []);

      // Top up exact flashcard/quiz counts in safe <=25-item waves if any section dropped or under-generated
      const topUpModels = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'];
      for (let pass = 0; pass < 4; pass++) {
        const missingFlashcards = Math.max(0, flashcardCount - allFlashcards.length);
        const missingQuiz = Math.max(0, quizCount - allQuiz.length);
        if (missingFlashcards === 0 && missingQuiz === 0) break;

        const batchFlashcards = Math.min(25, missingFlashcards);
        const batchQuiz = Math.min(25, missingQuiz);

        emitProgress?.({
          type: 'progress',
          stage: 'merging',
          completedChunks: chunks.length,
          totalChunks: chunks.length,
          message: `Generating remaining study items (${allFlashcards.length}/${flashcardCount} cards, ${allQuiz.length}/${quizCount} quiz)...`,
        });

        const samplePerChunk = Math.max(1500, Math.floor(18_000 / Math.max(1, chunks.length)));
        const balancedSource = chunks.map((c) => c.slice(0, samplePerChunk)).join('\n\n---\n\n');
        const avoidList = [
          ...allFlashcards.slice(-15).map((f) => f.question),
          ...allQuiz.slice(-15).map((q) => q.question),
        ]
          .map((q) => `- ${q}`)
          .join('\n');

        const topUpPrompt = `Generate ONLY the requested remaining items strictly grounded in the text below:
${batchFlashcards > 0 ? `- flashcards: Create EXACTLY ${batchFlashcards} active-recall flashcards (question, 1-2 sentence answer, verbatim 8-20 word sourceExcerpt).` : ''}
${batchQuiz > 0 ? `- quiz: Create EXACTLY ${batchQuiz} multiple-choice questions with 4 options each, 0-based correct_option, 1-sentence explanation, and verbatim 8-20 word sourceExcerpt.` : ''}
Do NOT repeat concepts already covered below:
${avoidList || '(none)'}

Source text:
${balancedSource}`;

        let toppedUp = false;
        for (const modelName of topUpModels) {
          try {
            const topUpModel = getTopUpGeminiModel(batchQuiz, batchFlashcards, modelName);
            const result = await Promise.race([
              topUpModel.generateContent({ contents: [{ role: 'user', parts: [{ text: topUpPrompt }] }] }),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error(`Top-up timeout on ${modelName}`)), 20_000)
              ),
            ]);
            const rawText = result.response.text();
            if (!rawText) continue;
            const parsedTopUp = validateTopUpOutput(
              JSON.parse(rawText.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim())
            );
            const seenFc = new Set(allFlashcards.map((f) => f.question.toLowerCase().trim()));
            for (const f of parsedTopUp.flashcards) {
              if (allFlashcards.length >= flashcardCount) break;
              const key = f.question.toLowerCase().trim();
              if (!seenFc.has(key)) {
                seenFc.add(key);
                allFlashcards.push(f);
              }
            }
            const seenQz = new Set(allQuiz.map((q) => q.question.toLowerCase().trim()));
            for (const q of parsedTopUp.quiz) {
              if (allQuiz.length >= quizCount) break;
              const key = q.question.toLowerCase().trim();
              if (!seenQz.has(key)) {
                seenQz.add(key);
                allQuiz.push(q);
              }
            }
            toppedUp = true;
            break;
          } catch (topUpErr) {
            console.warn(`[Process Top-Up pass ${pass + 1}] ${modelName} failed:`, topUpErr);
          }
        }
        if (!toppedUp) break;
      }

      const primarySubject = parsedChunks[0]?.subject || 'General';
      const mergedTags = Array.from(
        new Set(parsedChunks.flatMap((c) => c.tags || []))
      ).slice(0, 5);

      const partialNote =
        failedChunkNumbers.length > 0
          ? `Note: ${failedChunkNumbers.length} of ${chunks.length} sections (Part ${failedChunkNumbers.join(', ')}) failed due to temporary AI high demand; remaining sections are included.`
          : undefined;
      const combinedNotice = [truncationNotice, partialNote].filter(Boolean).join(' ') || undefined;

      const materials: StudyMaterial = {
        mermaid_code: mergedMermaid,
        flashcards: allFlashcards.slice(0, flashcardCount),
        quiz: allQuiz.slice(0, quizCount),
        subject: primarySubject,
        tags: mergedTags,
        ...(combinedNotice ? { truncationNotice: combinedNotice } : {}),
        ...(focusSummary ? { focusSummary } : {}),
      };

      setCachedStudyMaterial(cacheKey, materials);

      const promptLength = getSystemPrompt(quizCount, flashcardCount, focusContext).length;
      const metrics = await currentAgent.completeSuccess(materials, promptLength);

      return { materials, metrics };
    };

    const guestCookieHeader =
      entitlement.role === 'guest'
        ? buildGuestTrialCookieHeader(guestTrialsUsed + 1)
        : undefined;

    if (wantsStream) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const sendLine = (obj: unknown) => {
            controller.enqueue(encoder.encode(JSON.stringify(obj) + '\n'));
          };

          try {
            sendLine({
              type: 'progress',
              stage: 'extracting',
              completedChunks: 0,
              totalChunks: 1,
              message: 'Validated document & tier limits...',
            });
            const { materials, metrics } = await runPipeline(sendLine);
            sendLine({ type: 'result', success: true, materials, metrics });
          } catch (err: unknown) {
            let message =
              err instanceof Error ? err.message : 'An unexpected error occurred.';
            if (
              message.includes('503') ||
              message.includes('high demand') ||
              message.includes('Service Unavailable')
            ) {
              message =
                'Google AI is currently experiencing high demand (503). Please wait a few seconds and try again.';
            } else if (
              message.includes('429') ||
              message.includes('ResourceExhausted') ||
              message.includes('quota')
            ) {
              message =
                'Google AI rate limit reached (429). Please check your Gemini API quota or try again in a moment.';
            }
            if (agentRef.current) {
              await agentRef.current.completeFailure(message).catch(() => undefined);
            }
            sendLine({ type: 'result', success: false, error: message });
          } finally {
            controller.close();
          }
        },
      });

      const headers: Record<string, string> = {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
      };
      if (guestCookieHeader) {
        headers['Set-Cookie'] = guestCookieHeader;
      }
      return new Response(stream, { headers });
    }

    const { materials, metrics } = await runPipeline();
    const res = NextResponse.json({
      success: true,
      materials,
      metrics,
    });
    if (guestCookieHeader) {
      res.headers.set('Set-Cookie', guestCookieHeader);
    }
    return res;
  } catch (error: unknown) {
    console.error('Processing error:', error);
    let message =
      error instanceof Error ? error.message : 'An unexpected error occurred.';

    if (
      message.includes('503') ||
      message.includes('high demand') ||
      message.includes('Service Unavailable')
    ) {
      message =
        'Google AI is currently experiencing high demand (503). Please wait a few seconds and try again.';
    } else if (
      message.includes('429') ||
      message.includes('ResourceExhausted') ||
      message.includes('quota')
    ) {
      message =
        'Google AI rate limit reached (429). Please check your Gemini API quota or try again in a moment.';
    }

    let failureMetrics = undefined;
    if (agentRef.current) {
      try {
        failureMetrics = await agentRef.current.completeFailure(message);
      } catch (logErr) {
        console.error('Failed to log failure metrics:', logErr);
      }
    }

    return NextResponse.json(
      {
        success: false,
        error: message,
        metrics: failureMetrics,
      },
      { status: 500 }
    );
  }
}
