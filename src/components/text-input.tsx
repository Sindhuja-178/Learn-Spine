'use client';

import { useState, useRef } from 'react';
import { Upload, FileText, Sparkles, X } from 'lucide-react';
import type { StudyMaterial, PDFMetadata } from '@/types';
import { extractPDFWithMetadata } from '@/lib/pdf-client';
import { getAuthHeaders } from '@/lib/supabase';
import { ErrorPopup } from '@/components/error-popup';

function formatErrorMessage(raw: string): string {
  if (!raw) return 'An error occurred. Please try again.';
  
  if (raw.includes('503') || raw.includes('high demand') || raw.includes('Service Unavailable')) {
    return 'Google AI is currently experiencing high demand (503). Please wait a few seconds and try again.';
  }
  if (raw.includes('429') || raw.includes('prepayment credits') || raw.includes('ResourceExhausted')) {
    return 'Google AI API rate limit reached (429). Please check your Gemini API quota or try again in a moment.';
  }
  if (raw.includes('Gemini API key is missing')) {
    return 'Gemini API key is missing in Vercel Project Settings.';
  }
  if (raw.includes('Load failed') || raw.includes('Failed to fetch') || raw.includes('NetworkError')) {
    return 'Connection interrupted or file could not be loaded. Please check your connection or paste text directly.';
  }

  // Strip out ugly Google raw trace prefixes if any
  let clean = raw.replace(/\[GoogleGenerativeAI Error\]:\s*/gi, '');
  clean = clean.replace(/Error fetching from https?:\/\/[^\s]+:\s*/gi, '');
  return clean.trim() || 'An error occurred while generating study materials.';
}

interface TextInputProps {
  onSuccess: (title: string, materials: StudyMaterial) => void;
  isPro?: boolean;
  onRequirePro?: (pageCount: number) => void;
}

export function TextInput({ onSuccess, isPro = false, onRequirePro }: TextInputProps) {
  const [title, setTitle] = useState('');
  const [rawText, setRawText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [quizCount, setQuizCount] = useState(10);
  const [flashcardCount, setFlashcardCount] = useState(10);
  const [pageRange, setPageRange] = useState('');
  const [chapters, setChapters] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (!rawText && !file) {
      setError('Please paste some text or upload a file.');
      return;
    }

    setLoading(true);

    try {
      let rawTextToSend = rawText;
      let fileBase64ToSend: string | undefined = undefined;
      let pdfInfo: PDFMetadata | undefined = undefined;

      if (file) {
        if (file.name.toLowerCase().endsWith('.pdf')) {
          try {
            const pdfResult = await extractPDFWithMetadata(file, {
              maxChars: isPro ? 350000 : 25000,
              pageRange: pageRange.trim() || undefined,
              chapters: chapters.trim() || undefined,
              customPrompt: customPrompt.trim() || undefined,
            });
            const selectedPages = pdfResult.metadata.selectedPageCount || pdfResult.metadata.pageCount || 0;
            if (!isPro && selectedPages > 10) {
              setLoading(false);
              if (onRequirePro) {
                onRequirePro(selectedPages);
                return;
              }
            }
            rawTextToSend = pdfResult.text;
            pdfInfo = pdfResult.metadata;
          } catch (pdfErr) {
            console.warn('Client PDF extraction failed, using server fallback:', pdfErr);
            // Fallback: convert file to base64 and let server parse it
            fileBase64ToSend = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                const res = reader.result as string;
                resolve(res.split(',')[1] || res);
              };
              reader.onerror = reject;
              reader.readAsDataURL(file);
            });
            pdfInfo = {
              fileName: file.name,
              fileSize: file.size,
            };
          }
        } else {
          // TXT file extraction
          rawTextToSend = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = (err) => reject(err);
            reader.readAsText(file);
          });
          pdfInfo = {
            fileName: file.name,
            fileSize: file.size,
          };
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
          title: title || (file ? file.name.replace(/\.[^/.]+$/, "") : 'Pasted Document'),
          sourceType: file ? (file.name.toLowerCase().endsWith('.pdf') ? 'pdf_upload' : 'txt_upload') : 'text_paste',
          rawText: rawTextToSend || undefined,
          fileBase64: fileBase64ToSend || undefined,
          fileName: file?.name || undefined,
          pdfInfo,
          pageRange: pageRange.trim() || undefined,
          chapters: chapters.trim() || undefined,
          customPrompt: customPrompt.trim() || undefined,
          quizCount: Number(quizCount),
          flashcardCount: Number(flashcardCount)
        })
      });

      const contentType = response.headers.get('content-type');
      if (!response.ok || !contentType || !contentType.includes('application/json')) {
        const errorText = await response.text();
        console.error('Server error response:', errorText);

        let errorMessage = 'An unexpected server error occurred.';
        if (response.status === 504 || response.status === 502) {
          errorMessage = 'Request timed out. Please try with fewer questions or a shorter text segment.';
        } else {
          try {
            const parsed = JSON.parse(errorText);
            const errStr = parsed.error || '';
            errorMessage = errStr;
          } catch {
            errorMessage = errorText;
          }
        }

        setError(formatErrorMessage(errorMessage));
        return;
      }

      const result = await response.json();

      if (result.success) {
        onSuccess(title || (file ? file.name.replace(/\.[^/.]+$/, "") : 'Pasted Document'), result.materials);
      } else {
        setError(formatErrorMessage(result.error || 'Failed to generate study materials.'));
      }
    } catch (err: unknown) {
      console.error('Document processing error:', err);
      const msg = err instanceof Error ? err.message : 'An unexpected error occurred. Please try again.';
      setError(formatErrorMessage(msg));
    } finally {
      setLoading(false);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile && (droppedFile.name.endsWith('.pdf') || droppedFile.name.endsWith('.txt'))) {
      setFile(droppedFile);
    }
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Minimalist Floating Error Popup */}
      <ErrorPopup 
        message={error} 
        onClose={() => setError('')} 
        onUpgrade={() => {
          if (onRequirePro) onRequirePro(20);
        }} 
      />

      {/* Title */}
      <div>
        <label htmlFor="title" style={{ display: 'block', fontSize: '0.875rem', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: '0.375rem' }}>
          Title (optional)
        </label>
        <input
          id="title"
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="input-field"
          placeholder="Give your study material a name..."
        />
      </div>

      {/* Quiz & Flashcard Length Selects */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
        <div>
          <label htmlFor="quiz-count" style={{ display: 'block', fontSize: '0.875rem', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: '0.375rem' }}>
            Quiz Questions
          </label>
          <select
            id="quiz-count"
            value={quizCount}
            onChange={(e) => setQuizCount(Number(e.target.value))}
            className="input-field"
            style={{ appearance: 'none', backgroundImage: 'url("data:image/svg+xml;charset=UTF-8,%3csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%2378716c\' stroke-width=\'2\' stroke-linecap=\'round\' stroke-linejoin=\'round\'%3e%3cpolyline points=\'6 9 12 15 18 9\'%3e%3c/polyline%3e%3c/svg%3e")', backgroundRepeat: 'no-repeat', backgroundPosition: 'right 1rem center', backgroundSize: '1rem' }}
          >
            <option value={10}>10 Questions</option>
            <option value={20}>20 Questions (Standard)</option>
            <option value={30}>30 Questions (Deep Assessment)</option>
            <option value={50}>50 Questions (Comprehensive)</option>
            <option value={75}>75 Questions (Exam Prep)</option>
            <option value={100}>100 Questions (Full Mastery)</option>
          </select>
        </div>

        <div>
          <label htmlFor="flashcard-count" style={{ display: 'block', fontSize: '0.875rem', fontWeight: 500, color: 'var(--color-text-secondary)', marginBottom: '0.375rem' }}>
            Flashcards Count
          </label>
          <select
            id="flashcard-count"
            value={flashcardCount}
            onChange={(e) => setFlashcardCount(Number(e.target.value))}
            className="input-field"
            style={{ appearance: 'none', backgroundImage: 'url("data:image/svg+xml;charset=UTF-8,%3csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%2378716c\' stroke-width=\'2\' stroke-linecap=\'round\' stroke-linejoin=\'round\'%3e%3cpolyline points=\'6 9 12 15 18 9\'%3e%3c/polyline%3e%3c/svg%3e")', backgroundRepeat: 'no-repeat', backgroundPosition: 'right 1rem center', backgroundSize: '1rem' }}
          >
            <option value={10}>10 Flashcards</option>
            <option value={20}>20 Flashcards (Comprehensive)</option>
            <option value={30}>30 Flashcards (Exam Mastery)</option>
            <option value={50}>50 Flashcards (Extensive Deck)</option>
            <option value={75}>75 Flashcards (Deep Recall)</option>
            <option value={100}>100 Flashcards (Complete Bank)</option>
          </select>
        </div>
      </div>

      {/* File Upload Zone */}
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        style={{
          border: '2px dashed var(--color-border-default)',
          borderRadius: '12px',
          padding: '2rem',
          textAlign: 'center',
          cursor: 'pointer',
          transition: 'all 0.2s ease',
          backgroundColor: 'var(--color-bg-secondary)'
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.borderColor = 'rgba(79, 70, 229, 0.4)';
          e.currentTarget.style.backgroundColor = 'var(--color-accent-indigo-light)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.borderColor = 'var(--color-border-default)';
          e.currentTarget.style.backgroundColor = 'var(--color-bg-secondary)';
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.txt"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) setFile(f);
          }}
          className="hidden"
          style={{ display: 'none' }}
        />

        {file ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.75rem' }}>
            <FileText className="w-5 h-5" style={{ color: 'var(--color-accent-indigo)' }} />
            <span style={{ fontSize: '0.875rem', fontWeight: 500 }}>{file.name}</span>
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setFile(null); }}
              className="btn-ghost"
              style={{ padding: '0.25rem' }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <>
            <Upload className="w-8 h-8 mx-auto mb-2" style={{ color: 'var(--color-text-muted)', display: 'block', margin: '0 auto 0.5rem' }} />
            <p style={{ fontSize: '0.875rem', color: 'var(--color-text-secondary)' }}>
              Drag & drop a <strong>PDF</strong> or <strong>TXT</strong> file here, or click to browse
            </p>
          </>
        )}
      </div>

      {/* Divider */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
        <div style={{ flex: 1, height: '1px', backgroundColor: 'var(--color-border-default)' }} />
        <span style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>or paste text</span>
        <div style={{ flex: 1, height: '1px', backgroundColor: 'var(--color-border-default)' }} />
      </div>

      {/* Text Area */}
      <textarea
        value={rawText}
        onChange={(e) => setRawText(e.target.value)}
        className="input-field"
        style={{ minHeight: '160px', fontFamily: 'inherit', resize: 'vertical' }}
        placeholder="Paste your study content here (articles, notes, lectures)..."
      />

      {/* Book Scope & Prompt Box */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
        <input
          type="text"
          value={pageRange}
          onChange={(e) => setPageRange(e.target.value)}
          className="input-field"
          placeholder="Page range (e.g. 1-10, 24-35)"
        />
        <input
          type="text"
          value={chapters}
          onChange={(e) => setChapters(e.target.value)}
          className="input-field"
          placeholder="Chapters (e.g. Chapter 2, Chapter 5)"
        />
      </div>
      <textarea
        value={customPrompt}
        onChange={(e) => setCustomPrompt(e.target.value.slice(0, 1000))}
        className="input-field"
        style={{ minHeight: '72px', fontFamily: 'inherit', resize: 'vertical' }}
        placeholder="Optional prompt: specify chapters, page limits, or custom study focus..."
      />

      {/* Submit */}
      <button
        type="submit"
        disabled={loading || (!rawText && !file)}
        className="btn-primary"
        style={{ width: '100%', padding: '0.85rem 1.5rem', fontSize: '1rem', marginTop: '0.5rem' }}
      >
        {loading ? (
          <>
            <div className="loading-spinner">
              <div className="dot" style={{ background: 'white' }} />
              <div className="dot" style={{ background: 'white' }} />
              <div className="dot" style={{ background: 'white' }} />
            </div>
            Generating Study Materials...
          </>
        ) : (
          <>
            <Sparkles className="w-5 h-5" />
            Generate Study Materials
          </>
        )}
      </button>
    </form>
  );
}
