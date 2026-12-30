// src/services/ai.service.ts
// The only file that talks to AI providers:
//   Groq       -> speech-to-text (Whisper) and note summaries (small Llama)
//   OpenRouter -> question generation and answer grading (bigger free model)
import { requireEnv } from '../lib/env';
import { ApiError } from '../utils/apiErrors';

export type GeneratedQuestion = { question: string; context: string; difficulty: number };
export type TextEvaluation = { correctnessScore: number; feedback: string };
export type AudioEvaluation = TextEvaluation & { transcript: string };

const GROQ_URL = 'https://api.groq.com/openai/v1';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
const TIMEOUT_MS = 90_000;
// Groq's free tier has a small tokens-per-minute budget, so long notes are cut before summarizing
const MAX_NOTE_CHARS = 12_000;

// Model names come from .env so you can swap free models without touching code
const sttModel = () => process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo';
const summaryModel = () => process.env.GROQ_SUMMARY_MODEL || 'openai/gpt-oss-20b';
const mainModel = () => process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.3-70b-instruct:free';

// ---------- low-level HTTP ----------

async function post<T>(provider: string, url: string, key: string, body: BodyInit, isJson: boolean) {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      // For multipart bodies fetch sets Content-Type (with the boundary) itself
      headers: { Authorization: `Bearer ${key}`, ...(isJson ? { 'Content-Type': 'application/json' } : {}) },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error(`[${provider}] request failed`, error instanceof Error ? error.message : error);
    throw new ApiError(502, `${provider} is unreachable`);
  }
  if (!res.ok) {
    console.error(`[${provider}] ${res.status}`, (await res.text()).slice(0, 300));
    // 429 = free-tier rate limit; pass it through so the app can say "try again shortly"
    throw new ApiError(res.status === 429 ? 429 : 502, `${provider} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

type Msg = { role: 'system' | 'user'; content: string };
type ChatResponse = { choices?: { message?: { content?: string } }[] };

async function chat(provider: 'groq' | 'openrouter', messages: Msg[], maxTokens: number) {
  const groq = provider === 'groq';
  const data = await post<ChatResponse>(
    groq ? 'Groq' : 'OpenRouter',
    `${groq ? GROQ_URL : OPENROUTER_URL}/chat/completions`,
    requireEnv(groq ? 'GROQ_API_KEY' : 'OPENROUTER_API_KEY'),
    JSON.stringify({
      model: groq ? summaryModel() : mainModel(),
      messages,
      temperature: 0.3,
      max_tokens: maxTokens,
      // gpt-oss is a reasoning model: keep thinking short so it doesn't eat the token budget
      ...(groq ? { reasoning_effort: 'low' } : {}),
    }),
    true,
  );
  return data.choices?.[0]?.message?.content?.trim() ?? '';
}

// Free models sometimes wrap JSON in ```fences``` or add a sentence around it
function parseJson<T>(text: string): T {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON object');
  return JSON.parse(text.slice(start, end + 1)) as T;
}

// Asks OpenRouter for JSON, retrying once if the reply can't be parsed
async function chatJson<T>(messages: Msg[], maxTokens: number): Promise<T> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await chat('openrouter', messages, maxTokens);
    try {
      return parseJson<T>(text);
    } catch {
      console.warn(`[OpenRouter] unparseable JSON (attempt ${attempt})`);
    }
  }
  throw new ApiError(502, 'AI returned an invalid response');
}

// ---------- speech-to-text (Groq Whisper) ----------

// Whisper decides the format from the file extension, so it has to match the audio
const EXTENSIONS: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
};

async function transcribe(audio: Buffer, mimeType: string): Promise<string> {
  const type = mimeType.split(';')[0].trim().toLowerCase();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type }), `answer.${EXTENSIONS[type] ?? 'm4a'}`);
  form.append('model', sttModel());
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const data = await post<{ text?: string }>(
    'Groq',
    `${GROQ_URL}/audio/transcriptions`,
    requireEnv('GROQ_API_KEY'),
    form,
    false,
  );
  return (data.text ?? '').trim();
}

// ---------- summarizing (Groq small model) ----------

async function summarize(title: string, content: string): Promise<string> {
  const note = content.slice(0, MAX_NOTE_CHARS);
  const summary = await chat(
    'groq',
    [
      {
        role: 'system',
        content:
          'You condense study notes. Keep every key fact, definition, formula, name and number. ' +
          'Output concise bullet points only, no preamble. Do not add anything not in the notes.',
      },
      { role: 'user', content: `Title: ${title}\n\n${note}` },
    ],
    1500,
  );
  // If the small model returns nothing, fall back to the raw (truncated) note
  return summary || note;
}

// ---------- public API (same signatures the quiz service already uses) ----------

export async function generateQuestions(input: {
  title: string;
  content: string;
  difficulty: number;
  count: number;
}): Promise<GeneratedQuestion[]> {
  const notes = await summarize(input.title, input.content);

  const data = await chatJson<{ questions?: GeneratedQuestion[] }>(
    [
      {
        role: 'system',
        content: 'You write oral revision questions from study notes. Reply with JSON only, no other text.',
      },
      {
        role: 'user',
        content:
          `Note title: ${input.title}\n\nStudy notes:\n${notes}\n\n` +
          `Write exactly ${input.count} questions at difficulty ${input.difficulty} ` +
          `(1 = recall basic facts, 2 = explain concepts in own words, 3 = apply or connect ideas). ` +
          `Each must be answerable out loud in 1-3 sentences and use only the notes. ` +
          `"context" is the reference answer a grader will compare against, written from the notes.\n` +
          `Format: {"questions":[{"question":"...","context":"...","difficulty":${input.difficulty}}]}`,
      },
    ],
    1800,
  );
  return Array.isArray(data.questions) ? data.questions : [];
}

export async function evaluateText(input: {
  question: string;
  context: string;
  answer: string;
  difficulty: number;
}): Promise<TextEvaluation> {
  const data = await chatJson<Partial<TextEvaluation>>(
    [
      {
        role: 'system',
        content:
          "You grade a student's answer to a revision question against a reference answer. " +
          'Judge meaning, not wording. The answer may be a speech transcript, so ignore ' +
          'transcription slips and filler words. Reply with JSON only, no other text.',
      },
      {
        role: 'user',
        content:
          `Question: ${input.question}\nReference answer: ${input.context}\n` +
          `Student answer: ${input.answer}\nDifficulty (1-3): ${input.difficulty}\n\n` +
          `Return {"correctnessScore": number from 0 to 1, "feedback": "2-3 sentences: what was right, ` +
          `what was missing or wrong, addressed to the student"}`,
      },
    ],
    500,
  );
  return {
    correctnessScore: Number(data.correctnessScore) || 0,
    feedback: data.feedback ?? '',
  };
}

export async function evaluateAudio(input: {
  audio: Buffer;
  mimeType: string;
  question: string;
  context: string;
  difficulty: number;
}): Promise<AudioEvaluation> {
  const transcript = await transcribe(input.audio, input.mimeType);
  if (!transcript) throw new ApiError(422, 'No speech detected in the recording');

  const result = await evaluateText({
    question: input.question,
    context: input.context,
    answer: transcript,
    difficulty: input.difficulty,
  });
  return { ...result, transcript };
}