import { GoogleGenerativeAI, SchemaType, GenerativeModel, Schema } from '@google/generative-ai';
import {
  sanitizeMermaid,
  buildMermaidFromStructuredGraph,
  countMermaidNodes,
  type StructuredFlowchartNode,
  type StructuredFlowchartEdge,
} from './mermaid-utils';
import type { Flashcard, QuizQuestion } from '@/types';

let _genAI: GoogleGenerativeAI | null = null;

export function getGenAI(): GoogleGenerativeAI {
  if (!_genAI) {
    const key = process.env.GEMINI_API_KEY?.trim() || '';
    if (!key) {
      throw new Error(
        'Gemini API key is missing. If you are running locally, make sure you have added GEMINI_API_KEY to your .env.local file. ' +
        'If you are running on Vercel, make sure you have added the GEMINI_API_KEY environment variable in your Vercel Project Settings.'
      );
    }
    _genAI = new GoogleGenerativeAI(key);
  }
  return _genAI;
}

export interface StudyFocusContext {
  pageRange?: string;
  chapters?: string;
  customPrompt?: string;
  matchedChapters?: string[];
  elaborate?: boolean;
}

export function getSystemPrompt(
  quizCount: number,
  flashcardCount: number,
  focusContext?: StudyFocusContext
): string {
  const isElaborate = Boolean(focusContext?.elaborate);
  const targetNodeGuidance = isElaborate
    ? '- Create **16 to 24 interconnected nodes** in `flowchart_nodes` and matching connections in `flowchart_edges`, organized across **4 to 5 hierarchical levels** (`topic` root -> 3-5 `branch` major pathways -> `detail` mechanisms/criteria/thresholds -> `decision` conditional branches -> `evidence` page-cited rules/contraindications like `p.238`).'
    : '- Create **10 to 15 interconnected nodes** in `flowchart_nodes` and matching connections in `flowchart_edges` across 3 to 4 hierarchical levels.';

  const focusLines: string[] = [];
  if (focusContext?.chapters?.trim()) {
    focusLines.push(`- Target Chapter(s): ${focusContext.chapters.trim()}`);
  }
  if (focusContext?.matchedChapters && focusContext.matchedChapters.length > 0) {
    focusLines.push(`- Matched Book Sections: ${focusContext.matchedChapters.join(', ')}`);
  }
  if (focusContext?.pageRange?.trim()) {
    focusLines.push(`- Target Page Limit / Range: ${focusContext.pageRange.trim()} (pay special attention to [Page N] markers in the text)`);
  }
  if (focusContext?.customPrompt?.trim()) {
    focusLines.push(`- User Custom Request: "${focusContext.customPrompt.trim()}"`);
  }

  const focusBlock =
    focusLines.length > 0
      ? `\n\n4. **USER FOCUS & SCOPE INSTRUCTIONS (HIGHEST PRIORITY)**:\n${focusLines.join('\n')}\nStrictly tailor the flowchart, flashcards, and quiz to satisfy these user instructions, requested chapters, and page limits using only facts grounded in the provided text.`
      : '';

  return `You are an expert educational content designer. Given a text, you must generate structured metadata and three types of study materials:

0. **Metadata**:
   - **subject**: One concise academic discipline (e.g., "Medicine", "Law", "Computer Science", "Biology", "Economics", "History", "Engineering").
   - **tags**: 2 to 4 concise topic keywords.

1. **Structured Flowchart (flowchart_nodes + flowchart_edges)**:
   ${targetNodeGuidance}
   - Each node has:
     - id: simple alphanumeric ID ("N1", "N2", "N3", ...).
     - label: concise scannable text (3 to 7 words, starting with a relevant emoji like 🎯, 📌, 💡, ❓, 📚). Include concrete thresholds, numbers, or page refs (p.238) when present in the text.
     - kind: one of "topic", "branch", "detail", "decision", "evidence".
   - Each edge has "from" (node id), "to" (node id), and "label" (short transition verb/condition like "causes", "if SBP < 90", "Yes", "No").

2. **Flashcards**: Create exactly ${flashcardCount} active-recall flashcards. Questions should be specific and answers should be concise (1-2 sentences). For each flashcard, include **sourceExcerpt**: an exact, verbatim 8-20 word quote copied directly from the input text that proves the answer.

3. **Quiz**: Create exactly ${quizCount} multiple-choice questions with 4 options each. Include a 1-sentence explanation for each correct answer and **sourceExcerpt**: an exact, verbatim 8-20 word quote copied directly from the input text supporting the correct answer.${focusBlock}

Focus on core concepts. Generate cleanly and concisely.`;
}

function buildStudyItemSchemas(quizCount: number, flashcardCount: number) {
  return {
    flashcards: {
      type: SchemaType.ARRAY,
      description: `Exactly ${flashcardCount} Q&A flashcards`,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          question: {
            type: SchemaType.STRING,
            description: 'A clear, specific question testing a key concept from the text',
          },
          answer: {
            type: SchemaType.STRING,
            description: 'A concise, accurate answer to the question',
          },
          sourceExcerpt: {
            type: SchemaType.STRING,
            description: 'An exact verbatim 8-20 word quote from the source text supporting this answer',
          },
        },
        required: ['question', 'answer', 'sourceExcerpt'],
      },
    } satisfies Schema,
    quiz: {
      type: SchemaType.ARRAY,
      description: `Exactly ${quizCount} multiple-choice questions`,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          question: {
            type: SchemaType.STRING,
            description: 'A multiple-choice question testing understanding',
          },
          options: {
            type: SchemaType.ARRAY,
            items: {
              type: SchemaType.STRING,
            },
            description: 'Exactly 4 answer options',
          },
          correct_option: {
            type: SchemaType.INTEGER,
            description: 'Zero-based index of the correct option (0 to 3)',
          },
          explanation: {
            type: SchemaType.STRING,
            description: 'Brief explanation of why the correct answer is right',
          },
          sourceExcerpt: {
            type: SchemaType.STRING,
            description: 'An exact verbatim 8-20 word quote from the source text supporting this explanation',
          },
        },
        required: ['question', 'options', 'correct_option', 'explanation', 'sourceExcerpt'],
      },
    } satisfies Schema,
  };
}

// Dynamically define the structured schema based on requested counts
export function getStudyMaterialSchema(
  quizCount: number,
  flashcardCount: number,
  elaborate = false
): Schema {
  const { flashcards, quiz } = buildStudyItemSchemas(quizCount, flashcardCount);
  return {
    type: SchemaType.OBJECT,
    properties: {
      subject: {
        type: SchemaType.STRING,
        description: 'Primary academic subject or domain (e.g. Medicine, Law, Computer Science, Biology)'
      },
      tags: {
        type: SchemaType.ARRAY,
        items: { type: SchemaType.STRING },
        description: '2 to 4 concise topic tags'
      },
      flowchart_nodes: {
        type: SchemaType.ARRAY,
        description: elaborate
          ? '16 to 24 hierarchical flowchart nodes covering topics, branches, mechanisms, decisions, and page-cited evidence'
          : '10 to 15 hierarchical flowchart nodes covering main concepts and steps',
        items: {
          type: SchemaType.OBJECT,
          properties: {
            id: { type: SchemaType.STRING, description: 'Simple node ID like N1, N2, N3' },
            label: { type: SchemaType.STRING, description: 'Concise 3-7 word label starting with an emoji' },
            kind: {
              type: SchemaType.STRING,
              description: 'One of: topic, branch, detail, decision, evidence'
            }
          },
          required: ['id', 'label', 'kind']
        }
      },
      flowchart_edges: {
        type: SchemaType.ARRAY,
        description: 'Directed edges connecting flowchart_nodes into a hierarchical tree/flow',
        items: {
          type: SchemaType.OBJECT,
          properties: {
            from: { type: SchemaType.STRING, description: 'Source node ID' },
            to: { type: SchemaType.STRING, description: 'Target node ID' },
            label: { type: SchemaType.STRING, description: 'Short relationship or condition label' }
          },
          required: ['from', 'to', 'label']
        }
      },
      flashcards,
      quiz,
    },
    required: ['subject', 'tags', 'flowchart_nodes', 'flowchart_edges', 'flashcards', 'quiz']
  };
}

export function getTopUpGeminiModel(
  quizCount: number,
  flashcardCount: number,
  modelName: string = 'gemini-3.1-flash-lite'
): GenerativeModel {
  const { flashcards, quiz } = buildStudyItemSchemas(quizCount, flashcardCount);
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  if (flashcardCount > 0) {
    properties.flashcards = flashcards;
    required.push('flashcards');
  }
  if (quizCount > 0) {
    properties.quiz = quiz;
    required.push('quiz');
  }
  const maxOutputTokens = Math.min(8192, Math.max(1536, (quizCount + flashcardCount) * 320));

  return getGenAI().getGenerativeModel({
    model: modelName,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: SchemaType.OBJECT,
        properties,
        required,
      },
      temperature: 0.35,
      maxOutputTokens,
    },
  });
}

export function getGeminiModel(
  quizCount: number,
  flashcardCount: number,
  modelName: string = 'gemini-flash-latest',
  elaborate = false
): GenerativeModel {
  const maxOutputTokens = Math.min(8192, Math.max(elaborate ? 4096 : 3072, (quizCount + flashcardCount) * 280 + 2000));

  return getGenAI().getGenerativeModel({
    model: modelName,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: getStudyMaterialSchema(quizCount, flashcardCount, elaborate),
      temperature: 0.35,
      maxOutputTokens,
    }
  });
}

export interface ValidatedChunkOutput {
  subject: string;
  tags: string[];
  mermaid_code: string;
  flashcards: Flashcard[];
  quiz: QuizQuestion[];
}

function sanitizeStudyItems(obj: Record<string, unknown>): {
  flashcards: Flashcard[];
  quiz: QuizQuestion[];
} {
  const rawFlashcards = Array.isArray(obj.flashcards) ? obj.flashcards : [];
  const flashcards: Flashcard[] = rawFlashcards
    .filter((item): item is Record<string, unknown> => {
      if (!item || typeof item !== 'object') return false;
      const f = item as Record<string, unknown>;
      return typeof f.question === 'string' && typeof f.answer === 'string';
    })
    .map((f) => ({
      question: String(f.question).trim(),
      answer: String(f.answer).trim(),
      sourceExcerpt:
        typeof f.sourceExcerpt === 'string' && f.sourceExcerpt.trim()
          ? f.sourceExcerpt.trim()
          : undefined,
    }));

  const rawQuiz = Array.isArray(obj.quiz) ? obj.quiz : [];
  const quiz: QuizQuestion[] = rawQuiz
    .filter((item): item is Record<string, unknown> => {
      if (!item || typeof item !== 'object') return false;
      const q = item as Record<string, unknown>;
      return typeof q.question === 'string' && Array.isArray(q.options) && q.options.length >= 2;
    })
    .map((q) => {
      const options = (q.options as unknown[])
        .slice(0, 4)
        .map((o) => String(o ?? '').trim())
        .filter(Boolean);
      while (options.length < 4) {
        options.push(`Option ${options.length + 1}`);
      }
      const rawIdx = typeof q.correct_option === 'number' ? Math.round(q.correct_option) : 0;
      const clampedIdx = Math.max(0, Math.min(options.length - 1, rawIdx));

      return {
        question: String(q.question).trim(),
        options,
        correct_option: clampedIdx,
        explanation:
          typeof q.explanation === 'string' && q.explanation.trim()
            ? q.explanation.trim()
            : 'Based on the source material.',
        sourceExcerpt:
          typeof q.sourceExcerpt === 'string' && q.sourceExcerpt.trim()
            ? q.sourceExcerpt.trim()
            : undefined,
      };
    });

  return { flashcards, quiz };
}

export function validateTopUpOutput(raw: unknown): {
  flashcards: Flashcard[];
  quiz: QuizQuestion[];
} {
  if (!raw || typeof raw !== 'object') {
    throw new Error('AI returned a non-object top-up payload.');
  }
  return sanitizeStudyItems(raw as Record<string, unknown>);
}

/**
 * Poka-Yoke sanitizer for AI-generated study material chunks.
 * Builds deterministic Mermaid syntax from structured nodes/edges and validates bounds.
 */
export function validateAndSanitizeChunkOutput(raw: unknown): ValidatedChunkOutput {
  if (!raw || typeof raw !== 'object') {
    throw new Error('AI returned a non-object JSON payload.');
  }
  const obj = raw as Record<string, unknown>;

  let mermaidCode = '';
  if (Array.isArray(obj.flowchart_nodes) && obj.flowchart_nodes.length > 0) {
    const nodes: StructuredFlowchartNode[] = obj.flowchart_nodes
      .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === 'object'))
      .map((n, idx) => ({
        id: String(n.id || `N${idx + 1}`),
        label: String(n.label || `Concept ${idx + 1}`),
        kind: typeof n.kind === 'string' ? n.kind : 'detail',
      }));
    const edges: StructuredFlowchartEdge[] = Array.isArray(obj.flowchart_edges)
      ? obj.flowchart_edges
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
          .map((e) => ({
            from: String(e.from || ''),
            to: String(e.to || ''),
            label: typeof e.label === 'string' ? e.label : '',
          }))
      : [];
    mermaidCode = buildMermaidFromStructuredGraph(nodes, edges);
  } else if (typeof obj.mermaid_code === 'string') {
    mermaidCode = sanitizeMermaid(obj.mermaid_code);
  }

  if (!mermaidCode || countMermaidNodes(mermaidCode) < 2) {
    throw new Error('AI response did not produce enough valid flowchart nodes.');
  }

  const { flashcards, quiz } = sanitizeStudyItems(obj);

  const subject = typeof obj.subject === 'string' && obj.subject.trim() ? obj.subject.trim() : 'General';
  const tags = Array.isArray(obj.tags)
    ? obj.tags.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 5)
    : [];

  return {
    subject,
    tags,
    mermaid_code: mermaidCode,
    flashcards,
    quiz,
  };
}
