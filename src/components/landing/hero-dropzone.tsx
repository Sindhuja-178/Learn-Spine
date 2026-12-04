'use client';

import { useState, useRef, useMemo } from 'react';
import {
  Upload,
  FileText,
  Sparkles,
  X,
  FileUp,
  Type,
  ChevronRight,
  Lock,
  BookOpen,
  SlidersHorizontal,
  Loader2,
} from 'lucide-react';
import type { StudyMaterial, PDFMetadata } from '@/types';
import {
  extractPDFWithMetadata,
  inspectPDFClient,
  parsePageRangeString,
  extractPageRangeHintFromPrompt,
  type PDFOutlineChapter,
} from '@/lib/pdf-client';
import { getAuthHeaders } from '@/lib/supabase';
import { ErrorPopup } from '@/components/error-popup';
import type { ProcessingProgress } from '@/components/workspace/processing-stepper';

interface HeroDropzoneProps {
  onSuccess: (title: string, materials: StudyMaterial, sourceText?: string) => void;
  onSelectSample: (sampleKey: 'medicalCaseStudy' | 'corporateLawBrief' | 'systemsArchitecture') => void;
  onStartProcessing?: (fileName: string) => void;
  onProgressUpdate?: (progress: ProcessingProgress) => void;
  onFinishProcessing?: () => void;
  isPro?: boolean;
  onRequirePro?: (pageCount?: number) => void;
  onRequireAuth?: () => void;
}

export function HeroDropzone({
  onSuccess,
  onSelectSample,
  onStartProcessing,
  onProgressUpdate,
  onFinishProcessing,
  isPro = false,
  onRequirePro,
  onRequireAuth,
}: HeroDropzoneProps) {
  const [inputMode, setInputMode] = useState<'upload' | 'paste'>('upload');
  const [title, setTitle] = useState('');
  const [rawText, setRawText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [quizCount, setQuizCount] = useState(10);
  const [flashcardCount, setFlashcardCount] = useState(10);
  const [flowchartDetail, setFlowchartDetail] = useState<'elaborate' | 'standard'>('elaborate');

  // Full-book, chapter, page-range & custom prompt state
  const [pageRange, setPageRange] = useState('');
  const [chapters, setChapters] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const [inspectingPdf, setInspectingPdf] = useState(false);
  const [detectedPageCount, setDetectedPageCount] = useState<number | null>(null);
  const [detectedChapters, setDetectedChapters] = useState<PDFOutlineChapter[]>([]);
  const [selectedChapterKeys, setSelectedChapterKeys] = useState<string[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const maxCharsForTier = isPro ? 350_000 : 25_000;

  // Live Poka-Yoke page range validation against detected PDF page count
  const pageRangeValidation = useMemo(() => {
    if (!pageRange.trim()) {
      const promptPages =
        detectedPageCount && customPrompt.trim()
          ? extractPageRangeHintFromPrompt(customPrompt, detectedPageCount)
          : [];
      return {
        valid: true,
        selectedCount: promptPages.length > 0 ? promptPages.length : null,
        errorMsg: null as string | null,
      };
    }
    if (!detectedPageCount) {
      return { valid: true, selectedCount: null, errorMsg: null as string | null };
    }
    try {
      const parsed = parsePageRangeString(pageRange, detectedPageCount);
      return {
        valid: true,
        selectedCount: parsed.length,
        errorMsg: null as string | null,
      };
    } catch (err) {
      return {
        valid: false,
        selectedCount: null,
        errorMsg: err instanceof Error ? err.message : 'Invalid page range.',
      };
    }
  }, [pageRange, customPrompt, detectedPageCount]);

  const effectivePreviewPages = pageRangeValidation.selectedCount ?? detectedPageCount;
  const exceedsFreePageCap =
    !isPro && inputMode === 'upload' && Boolean(file) && effectivePreviewPages !== null && effectivePreviewPages > 10;

  const handleSelectFile = async (candidate: File | undefined) => {
    if (!candidate) return;
    const lower = candidate.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.txt')) {
      setError('Unsupported file type. Please upload a .pdf or .txt file.');
      return;
    }
    if (candidate.size > 50 * 1024 * 1024) {
      setError('File is larger than 50 MB. Please upload a smaller PDF or paste text directly.');
      return;
    }
    setError('');
    setFile(candidate);
    setDetectedPageCount(null);
    setDetectedChapters([]);
    setSelectedChapterKeys([]);
    if (!title) {
      setTitle(candidate.name.replace(/\.[^/.]+$/, ''));
    }

    if (lower.endsWith('.pdf')) {
      setInspectingPdf(true);
      try {
        const info = await inspectPDFClient(candidate);
        setDetectedPageCount(info.pageCount);
        setDetectedChapters(info.chapters);
      } catch (err) {
        console.warn('Background PDF inspection failed:', err);
      } finally {
        setInspectingPdf(false);
      }
    }
  };

  const handleToggleChapterChip = (ch: PDFOutlineChapter) => {
    const key = `${ch.startPage}-${ch.title}`;
    const nextKeys = selectedChapterKeys.includes(key)
      ? selectedChapterKeys.filter((k) => k !== key)
      : [...selectedChapterKeys, key];

    setSelectedChapterKeys(nextKeys);

    const chosen = detectedChapters.filter((c) => nextKeys.includes(`${c.startPage}-${c.title}`));
    if (chosen.length === 0) {
      setChapters('');
      setPageRange('');
    } else {
      setChapters(chosen.map((c) => c.title).join(', '));
      setPageRange(
        chosen
          .map((c) => (c.startPage === c.endPage ? `${c.startPage}` : `${c.startPage}-${c.endPage}`))
          .join(', ')
      );
    }
  };

  const handleClearFile = (e: React.MouseEvent) => {
    e.stopPropagation();
    setFile(null);
    setDetectedPageCount(null);
    setDetectedChapters([]);
    setSelectedChapterKeys([]);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    void handleSelectFile(e.dataTransfer.files[0]);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (inputMode === 'upload' && !file) {
      setError('Please upload a PDF or TXT file.');
      return;
    }
    if (inputMode === 'paste' && rawText.trim().length < 50) {
      setError('Please paste at least 50 characters of study content.');
      return;
    }
    if (!pageRangeValidation.valid && pageRangeValidation.errorMsg) {
      setError(pageRangeValidation.errorMsg);
      return;
    }
    if (!isPro && (quizCount > 10 || flashcardCount > 10)) {
      onRequirePro?.();
      return;
    }
    if (exceedsFreePageCap && effectivePreviewPages) {
      onRequirePro?.(effectivePreviewPages);
      return;
    }

    setLoading(true);
    const effectiveTitle = title || (file ? file.name.replace(/\.[^/.]+$/, '') : 'Pasted Document');
    onStartProcessing?.(file ? file.name : effectiveTitle);

    try {
      let rawTextToSend = rawText;
      let fileBase64ToSend: string | undefined = undefined;
      let pdfInfo: PDFMetadata | undefined = undefined;

      if (file && inputMode === 'upload') {
        if (file.name.toLowerCase().endsWith('.pdf')) {
          try {
            const pdfResult = await extractPDFWithMetadata(file, {
              maxChars: maxCharsForTier,
              pageRange: pageRange.trim() || undefined,
              chapters: chapters.trim() || undefined,
              customPrompt: customPrompt.trim() || undefined,
            });
            const selectedPages = pdfResult.metadata.selectedPageCount || pdfResult.metadata.pageCount || 0;
            if (!isPro && selectedPages > 10) {
              setLoading(false);
              onFinishProcessing?.();
              onRequirePro?.(selectedPages);
              return;
            }
            if (isPro && selectedPages > 1500) {
              setError(
                `Selected scope has ${selectedPages} pages. Pro supports up to 1,500 pages per generation — narrow with a page range or chapter filter.`
              );
              setLoading(false);
              onFinishProcessing?.();
              return;
            }
            rawTextToSend = pdfResult.text;
            pdfInfo = pdfResult.metadata;
          } catch (pdfErr) {
            const msg = pdfErr instanceof Error ? pdfErr.message : '';
            // If user entered an invalid page range, show the clear error immediately instead of uploading 50MB
            if (msg.toLowerCase().includes('page range') || msg.toLowerCase().includes('out of bounds') || msg.toLowerCase().includes('exceeds')) {
              setError(msg);
              setLoading(false);
              onFinishProcessing?.();
              return;
            }

            console.warn('Client extraction failed, uploading base64 fallback:', pdfErr);
            if (file.size > 4 * 1024 * 1024) {
              setError('This book PDF could not be parsed in your browser and exceeds the 4 MB server fallback upload limit.');
              setLoading(false);
              onFinishProcessing?.();
              return;
            }
            fileBase64ToSend = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                const res = reader.result as string;
                resolve(res.split(',')[1] || res);
              };
              reader.onerror = reject;
              reader.readAsDataURL(file);
            });
            pdfInfo = { fileName: file.name, fileSize: file.size };
          }
        } else {
          rawTextToSend = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsText(file);
          });
          pdfInfo = { fileName: file.name, fileSize: file.size };
        }
      }

      const authHeaders = await getAuthHeaders();
      const response = await fetch('/api/process', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          title: effectiveTitle,
          sourceType:
            file && inputMode === 'upload'
              ? file.name.toLowerCase().endsWith('.pdf')
                ? 'pdf_upload'
                : 'txt_upload'
              : 'text_paste',
          rawText: rawTextToSend || undefined,
          fileBase64: fileBase64ToSend || undefined,
          fileName: file && inputMode === 'upload' ? file.name : undefined,
          pdfInfo,
          pageRange: pageRange.trim() || undefined,
          chapters: chapters.trim() || undefined,
          customPrompt: customPrompt.trim() || undefined,
          flowchartDetail,
          quizCount: Number(quizCount),
          flashcardCount: Number(flashcardCount),
          stream: true,
        }),
      });

      const contentType = response.headers.get('content-type') || '';

      if (response.ok && contentType.includes('application/x-ndjson') && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let finalResult: { success: boolean; materials?: StudyMaterial; error?: string } | null = null;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const evt = JSON.parse(trimmed);
              if (evt.type === 'progress') {
                onProgressUpdate?.({
                  stage: evt.stage,
                  completedChunks: evt.completedChunks,
                  totalChunks: evt.totalChunks,
                  message: evt.message,
                });
              } else if (evt.type === 'result') {
                finalResult = evt;
              }
            } catch {
              // Ignore partial parse
            }
          }
        }

        if (finalResult?.success && finalResult.materials) {
          const materialsWithSource: StudyMaterial = {
            ...finalResult.materials,
            sourceText: rawTextToSend,
          };
          onSuccess(effectiveTitle, materialsWithSource, rawTextToSend);
        } else {
          setError(finalResult?.error || 'Failed to generate study materials.');
        }
        return;
      }

      if (!response.ok || !contentType.includes('application/json')) {
        const errText = await response.text();
        let errMsg = 'Failed to process document.';
        let errCode = '';
        let pageCount: number | undefined;
        try {
          const parsed = JSON.parse(errText);
          errMsg = parsed.error || errText;
          errCode = parsed.code || '';
          pageCount = parsed.pageCount;
        } catch {
          errMsg = errText;
        }

        if (errCode === 'AUTH_REQUIRED' && onRequireAuth) {
          setError(errMsg);
          onRequireAuth();
          return;
        }
        if (errCode === 'PRO_REQUIRED' && onRequirePro) {
          onRequirePro(pageCount);
          return;
        }

        setError(errMsg);
        return;
      }

      const result = await response.json();
      if (result.success) {
        const materialsWithSource: StudyMaterial = {
          ...result.materials,
          sourceText: rawTextToSend,
        };
        onSuccess(effectiveTitle, materialsWithSource, rawTextToSend);
      } else {
        setError(result.error || 'Failed to generate study materials.');
      }
    } catch (err: unknown) {
      console.error('Processing error:', err);
      setError(err instanceof Error ? err.message : 'An unexpected error occurred. Please try again.');
    } finally {
      setLoading(false);
      onFinishProcessing?.();
    }
  };

  const canSubmit =
    !loading &&
    pageRangeValidation.valid &&
    ((inputMode === 'upload' && Boolean(file)) ||
      (inputMode === 'paste' && rawText.trim().length >= 50));

  return (
    <div style={{ width: '100%', maxWidth: '720px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <ErrorPopup
        message={error}
        onClose={() => setError('')}
        autoHideDuration={15000}
        onUpgrade={() => {
          onRequirePro?.(effectivePreviewPages ?? undefined);
        }}
      />

      <div
        className="card"
        style={{
          backgroundColor: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '16px',
          padding: '1.75rem',
          boxShadow: 'var(--shadow-md)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1.25rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div
            style={{
              display: 'inline-flex',
              padding: '0.25rem',
              backgroundColor: '#f1f5f9',
              borderRadius: '8px',
              border: '1px solid #e2e8f0',
              gap: '0.25rem',
            }}
          >
            <button
              type="button"
              onClick={() => setInputMode('upload')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.4rem',
                padding: '0.4rem 0.85rem',
                borderRadius: '6px',
                border: 'none',
                fontSize: '0.8rem',
                fontWeight: 600,
                cursor: 'pointer',
                backgroundColor: inputMode === 'upload' ? '#ffffff' : 'transparent',
                color: inputMode === 'upload' ? '#4f46e5' : '#64748b',
                boxShadow: inputMode === 'upload' ? 'var(--shadow-sm)' : 'none',
              }}
            >
              <FileUp className="w-3.5 h-3.5" />
              <span>Upload Book / PDF / TXT</span>
            </button>

            <button
              type="button"
              onClick={() => setInputMode('paste')}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.4rem',
                padding: '0.4rem 0.85rem',
                borderRadius: '6px',
                border: 'none',
                fontSize: '0.8rem',
                fontWeight: 600,
                cursor: 'pointer',
                backgroundColor: inputMode === 'paste' ? '#ffffff' : 'transparent',
                color: inputMode === 'paste' ? '#4f46e5' : '#64748b',
                boxShadow: inputMode === 'paste' ? 'var(--shadow-sm)' : 'none',
              }}
            >
              <Type className="w-3.5 h-3.5" />
              <span>Paste Text</span>
            </button>
          </div>

          <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
            {isPro ? 'Pro: Full books up to 1,500 pages' : 'Free: up to 10 pages per run (slice any book!)'}
          </span>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Book or Document Title (optional)..."
              style={{
                width: '100%',
                padding: '0.625rem 0.875rem',
                fontSize: '0.875rem',
                borderRadius: '8px',
                border: '1px solid #e2e8f0',
                backgroundColor: '#f8fafc',
                color: '#0f172a',
                outline: 'none',
              }}
            />
          </div>

          {inputMode === 'upload' ? (
            <div
              onDrop={handleDrop}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onClick={() => fileInputRef.current?.click()}
              style={{
                border: `2px dashed ${isDragging ? '#4f46e5' : '#cbd5e1'}`,
                borderRadius: '12px',
                padding: '2rem 1.5rem',
                textAlign: 'center',
                cursor: 'pointer',
                backgroundColor: isDragging ? '#eef2ff' : '#f8fafc',
                transition: 'all 0.2s ease',
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.txt"
                onChange={(e) => void handleSelectFile(e.target.files?.[0])}
                style={{ display: 'none' }}
              />

              {file ? (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.75rem' }}>
                    <FileText className="w-6 h-6 text-indigo-600" />
                    <div style={{ textAlign: 'left' }}>
                      <div style={{ fontSize: '0.875rem', fontWeight: 600, color: '#0f172a' }}>{file.name}</div>
                      <div style={{ fontSize: '0.75rem', color: '#64748b' }}>
                        {(file.size / 1024 / 1024).toFixed(2)} MB
                        {inspectingPdf && ' • Scanning book structure...'}
                        {!inspectingPdf && detectedPageCount !== null && ` • ${detectedPageCount} pages`}
                        {!inspectingPdf && detectedChapters.length > 0 && ` • ${detectedChapters.length} chapters found`}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleClearFile}
                      className="btn-ghost"
                      style={{ padding: '0.25rem', marginLeft: '0.5rem' }}
                      title="Remove file"
                    >
                      <X className="w-4 h-4 text-slate-400 hover:text-red-600" />
                    </button>
                  </div>

                  {inspectingPdf && (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.75rem', color: '#4f46e5' }}>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Reading table of contents & page count...</span>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' }}>
                  <div
                    style={{
                      width: '44px',
                      height: '44px',
                      borderRadius: '50%',
                      backgroundColor: '#eef2ff',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Upload className="w-5 h-5 text-indigo-600" />
                  </div>
                  <div>
                    <span style={{ fontSize: '0.9rem', fontWeight: 600, color: '#0f172a' }}>
                      Drag and drop an entire book PDF, textbook, or notes,
                    </span>{' '}
                    <span style={{ fontSize: '0.9rem', color: '#4f46e5', fontWeight: 600 }}>or browse files</span>
                  </div>
                  <p style={{ fontSize: '0.78rem', color: '#64748b' }}>
                    Supports full-length PDFs (up to 50 MB) — target specific chapters or pages below
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div>
              <textarea
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="Paste chapters, articles, lecture transcripts, or study guides here (min 50 characters)..."
                style={{
                  width: '100%',
                  minHeight: '150px',
                  padding: '0.875rem',
                  fontSize: '0.875rem',
                  borderRadius: '10px',
                  border: '1px solid #e2e8f0',
                  backgroundColor: '#f8fafc',
                  color: '#0f172a',
                  outline: 'none',
                  fontFamily: 'inherit',
                  resize: 'vertical',
                }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '0.35rem', fontSize: '0.72rem', color: rawText.length > maxCharsForTier ? '#b45309' : '#94a3b8' }}>
                <span>
                  {rawText.trim().length < 50
                    ? `Minimum 50 characters (${Math.max(0, 50 - rawText.trim().length)} more needed)`
                    : 'Ready to process'}
                </span>
                <span>
                  {rawText.length.toLocaleString()} / {maxCharsForTier.toLocaleString()} chars
                </span>
              </div>
            </div>
          )}

          {/* Detected Book Chapters Quick-Select Pills */}
          {inputMode === 'upload' && detectedChapters.length > 0 && (
            <div
              style={{
                padding: '0.75rem',
                borderRadius: '10px',
                backgroundColor: '#f8fafc',
                border: '1px solid #e2e8f0',
                textAlign: 'left',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <BookOpen className="w-3.5 h-3.5 text-indigo-600" />
                  Detected Chapters (click to target specific chapters)
                </span>
                {selectedChapterKeys.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedChapterKeys([]);
                      setChapters('');
                      setPageRange('');
                    }}
                    style={{ border: 'none', background: 'none', fontSize: '0.72rem', color: '#4f46e5', fontWeight: 600, cursor: 'pointer' }}
                  >
                    Clear selection (use whole book)
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', maxHeight: '110px', overflowY: 'auto' }}>
                {detectedChapters.map((ch) => {
                  const key = `${ch.startPage}-${ch.title}`;
                  const isSelected = selectedChapterKeys.includes(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => handleToggleChapterChip(ch)}
                      style={{
                        padding: '0.25rem 0.6rem',
                        borderRadius: '999px',
                        border: `1px solid ${isSelected ? '#4f46e5' : '#cbd5e1'}`,
                        backgroundColor: isSelected ? '#4f46e5' : '#ffffff',
                        color: isSelected ? '#ffffff' : '#334155',
                        fontSize: '0.72rem',
                        fontWeight: 500,
                        cursor: 'pointer',
                        transition: 'all 0.12s ease',
                      }}
                    >
                      {ch.title} (p.{ch.startPage}–{ch.endPage})
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Book Scope & Custom Prompt Box */}
          <div
            style={{
              padding: '0.9rem 1rem',
              borderRadius: '12px',
              backgroundColor: '#f8fafc',
              border: '1px solid #e2e8f0',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.75rem',
              textAlign: 'left',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <SlidersHorizontal className="w-3.5 h-3.5 text-indigo-600" />
                <span>Chapter / Page Limit &amp; Custom Prompt (optional)</span>
              </span>
              {effectivePreviewPages !== null && inputMode === 'upload' && file && (
                <span style={{ fontSize: '0.72rem', fontWeight: 600, color: exceedsFreePageCap ? '#b45309' : '#4f46e5' }}>
                  Scope: {effectivePreviewPages} page{effectivePreviewPages === 1 ? '' : 's'}
                </span>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 600, color: '#475569', marginBottom: '0.25rem' }}>
                  Page Limit / Range
                </label>
                <input
                  type="text"
                  value={pageRange}
                  onChange={(e) => setPageRange(e.target.value)}
                  placeholder={detectedPageCount ? `e.g. 1-${Math.min(10, detectedPageCount)} or 25-40` : 'e.g. 1-10 or 45-70'}
                  style={{
                    width: '100%',
                    padding: '0.48rem 0.7rem',
                    fontSize: '0.8rem',
                    borderRadius: '6px',
                    border: `1px solid ${pageRangeValidation.valid ? '#cbd5e1' : '#ef4444'}`,
                    backgroundColor: '#ffffff',
                    color: '#0f172a',
                    outline: 'none',
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 600, color: '#475569', marginBottom: '0.25rem' }}>
                  Chapter(s)
                </label>
                <input
                  type="text"
                  value={chapters}
                  onChange={(e) => setChapters(e.target.value)}
                  placeholder="e.g. Chapter 3, Chapter 5"
                  style={{
                    width: '100%',
                    padding: '0.48rem 0.7rem',
                    fontSize: '0.8rem',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                    backgroundColor: '#ffffff',
                    color: '#0f172a',
                    outline: 'none',
                  }}
                />
              </div>
            </div>

            {!pageRangeValidation.valid && pageRangeValidation.errorMsg && (
              <div style={{ fontSize: '0.75rem', color: '#dc2626', fontWeight: 500 }}>
                {pageRangeValidation.errorMsg}
              </div>
            )}

            {exceedsFreePageCap && (
              <div
                style={{
                  padding: '0.55rem 0.75rem',
                  borderRadius: '8px',
                  backgroundColor: '#fffbeb',
                  border: '1px solid #fde68a',
                  fontSize: '0.75rem',
                  color: '#92400e',
                  lineHeight: 1.45,
                }}
              >
                This scope covers <strong>{effectivePreviewPages} pages</strong>. Free tier processes up to 10 pages per run — narrow the Page Range (e.g. <code>1-10</code>) or select a chapter, or{' '}
                <button
                  type="button"
                  onClick={() => onRequirePro?.(effectivePreviewPages ?? undefined)}
                  style={{ border: 'none', background: 'none', color: '#b45309', fontWeight: 700, textDecoration: 'underline', cursor: 'pointer', padding: 0 }}
                >
                  upgrade to Pro
                </button>{' '}
                for entire books.
              </div>
            )}

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                <label style={{ fontSize: '0.72rem', fontWeight: 600, color: '#475569' }}>
                  Prompt Box — Specific Needs &amp; Study Instructions
                </label>
                <span style={{ fontSize: '0.68rem', color: '#94a3b8' }}>
                  {customPrompt.length} / 1000
                </span>
              </div>
              <textarea
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value.slice(0, 1000))}
                rows={2}
                placeholder='e.g. "Focus only on Chapters 4 and 6 (pages 85-130). Emphasize key formulas, build exam-level quiz questions, and keep flashcards concise."'
                style={{
                  width: '100%',
                  padding: '0.55rem 0.75rem',
                  fontSize: '0.8rem',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  backgroundColor: '#ffffff',
                  color: '#0f172a',
                  outline: 'none',
                  fontFamily: 'inherit',
                  resize: 'vertical',
                }}
              />
            </div>
          </div>

          {/* Question, Card & Flowchart Depth Controls */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0.75rem' }}>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '0.25rem' }}>
                <span>Flowchart Depth</span>
              </label>
              <select
                value={flowchartDetail}
                onChange={(e) => setFlowchartDetail(e.target.value as 'elaborate' | 'standard')}
                style={{
                  width: '100%',
                  padding: '0.5rem 0.75rem',
                  fontSize: '0.8125rem',
                  borderRadius: '6px',
                  border: '1px solid #e2e8f0',
                  backgroundColor: '#ffffff',
                  color: '#0f172a',
                }}
              >
                <option value="elaborate">Elaborate Map (Deep Subgraphs)</option>
                <option value="standard">Concise Overview</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '0.25rem' }}>
                <span>Quiz Questions</span>
                {!isPro && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', color: '#b45309', fontSize: '0.68rem' }}>
                    <Lock className="w-2.5 h-2.5" /> 20+ Pro
                  </span>
                )}
              </label>
              <select
                value={quizCount}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (!isPro && val > 10) {
                    onRequirePro?.();
                    return;
                  }
                  setQuizCount(val);
                }}
                style={{
                  width: '100%',
                  padding: '0.5rem 0.75rem',
                  fontSize: '0.8125rem',
                  borderRadius: '6px',
                  border: '1px solid #e2e8f0',
                  backgroundColor: '#ffffff',
                  color: '#0f172a',
                }}
              >
                <option value={10}>10 Questions (Quick Review)</option>
                <option value={20}>20 Questions {isPro ? '(Standard)' : '(Pro)'}</option>
                <option value={30}>30 Questions {isPro ? '(Deep Assessment)' : '(Pro)'}</option>
                <option value={50}>50 Questions {isPro ? '(Comprehensive)' : '(Pro)'}</option>
                <option value={75}>75 Questions {isPro ? '(Exam Prep)' : '(Pro)'}</option>
                <option value={100}>100 Questions {isPro ? '(Full Mastery)' : '(Pro)'}</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '0.75rem', fontWeight: 600, color: '#475569', marginBottom: '0.25rem' }}>
                <span>Flashcard Deck</span>
                {!isPro && (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '2px', color: '#b45309', fontSize: '0.68rem' }}>
                    <Lock className="w-2.5 h-2.5" /> 20+ Pro
                  </span>
                )}
              </label>
              <select
                value={flashcardCount}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (!isPro && val > 10) {
                    onRequirePro?.();
                    return;
                  }
                  setFlashcardCount(val);
                }}
                style={{
                  width: '100%',
                  padding: '0.5rem 0.75rem',
                  fontSize: '0.8125rem',
                  borderRadius: '6px',
                  border: '1px solid #e2e8f0',
                  backgroundColor: '#ffffff',
                  color: '#0f172a',
                }}
              >
                <option value={10}>10 Flashcards (Core Concepts)</option>
                <option value={20}>20 Flashcards {isPro ? '(Comprehensive)' : '(Pro)'}</option>
                <option value={30}>30 Flashcards {isPro ? '(Exam Mastery)' : '(Pro)'}</option>
                <option value={50}>50 Flashcards {isPro ? '(Extensive Deck)' : '(Pro)'}</option>
                <option value={75}>75 Flashcards {isPro ? '(Deep Recall)' : '(Pro)'}</option>
                <option value={100}>100 Flashcards {isPro ? '(Complete Bank)' : '(Pro)'}</option>
              </select>
            </div>
          </div>

          <button
            type="submit"
            disabled={!canSubmit}
            className="btn-primary"
            style={{
              width: '100%',
              padding: '0.85rem 1.5rem',
              fontSize: '0.95rem',
              fontWeight: 700,
              backgroundColor: canSubmit ? '#4f46e5' : '#cbd5e1',
              marginTop: '0.25rem',
            }}
          >
            <Sparkles className="w-4 h-4" />
            <span>Generate Study Kit</span>
          </button>
        </form>
      </div>

      {/* 3 Clickable Sample Document Pills */}
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.65rem' }}>
        <span style={{ fontSize: '0.78rem', color: '#64748b', fontWeight: 500 }}>
          Or explore an instant zero-latency sample:
        </span>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => onSelectSample('medicalCaseStudy')}
            style={{
              padding: '0.4rem 0.85rem',
              borderRadius: '999px',
              border: '1px solid #e2e8f0',
              backgroundColor: '#ffffff',
              color: '#0f172a',
              fontSize: '0.8rem',
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              boxShadow: 'var(--shadow-sm)',
              transition: 'all 0.15s ease',
            }}
          >
            <span>🩺 Medical Case Study</span>
            <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
          </button>

          <button
            type="button"
            onClick={() => onSelectSample('corporateLawBrief')}
            style={{
              padding: '0.4rem 0.85rem',
              borderRadius: '999px',
              border: '1px solid #e2e8f0',
              backgroundColor: '#ffffff',
              color: '#0f172a',
              fontSize: '0.8rem',
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              boxShadow: 'var(--shadow-sm)',
              transition: 'all 0.15s ease',
            }}
          >
            <span>⚖️ Corporate Law Brief</span>
            <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
          </button>

          <button
            type="button"
            onClick={() => onSelectSample('systemsArchitecture')}
            style={{
              padding: '0.4rem 0.85rem',
              borderRadius: '999px',
              border: '1px solid #e2e8f0',
              backgroundColor: '#ffffff',
              color: '#0f172a',
              fontSize: '0.8rem',
              fontWeight: 500,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.35rem',
              boxShadow: 'var(--shadow-sm)',
              transition: 'all 0.15s ease',
            }}
          >
            <span>💻 Systems Architecture</span>
            <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
          </button>
        </div>
      </div>
    </div>
  );
}
