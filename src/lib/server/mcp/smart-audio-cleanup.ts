import { createTwoFilesPatch } from 'diff';
import type { SmartAudioProfile } from '@/types/client';
import { dispatchMcpTextTask } from './queue';
import {
  clampMcpClaimTimeoutSec,
  clampMcpExecutionTimeoutSec,
  normalizeMcpJsonResult,
  normalizeMcpPreferredAgent,
} from './types';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Exact TypeScript port of academic_pre_clean() from audiobook_worker.py /
 * biblical_scholar_worker.py.
 */
export function academicPreClean(
  text: string,
  userAbbreviations: Record<string, string> = {},
  biblicalBooks: Record<string, string> = {},
): string {
  let pt = text;

  for (const [short, full] of Object.entries(biblicalBooks)) {
    const pattern = new RegExp(`\\b${escapeRegex(short)}\\.?\\s+(\\d+):(\\d+)([-–](\\d+))?`, 'g');
    pt = pt.replace(pattern, (_match, chapter: string, verseStart: string, _range: string | undefined, verseEnd: string | undefined) => {
      if (verseEnd) {
        return `${full} chapter ${chapter} verse ${verseStart} through ${verseEnd}`;
      }
      return `${full} chapter ${chapter} verse ${verseStart}`;
    });
  }

  pt = pt.replace(/\bvv\.\s*(\d+)/g, 'verses $1');
  pt = pt.replace(/\bv\.\s*(\d+)/g, 'verse $1');

  const keys = Object.keys(userAbbreviations).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (!key) continue;
    const replacement = userAbbreviations[key];
    const pattern = new RegExp(`(?<!\\w)${escapeRegex(key)}(?!\\w)`, 'g');
    pt = pt.replace(pattern, () => replacement);
  }

  return pt;
}

const CHAPTER_TITLE_INSTRUCTION =
  "CHAPTER TITLE GENERATION: For narratable text, you MUST summarize the provided text into a unique 3 to 5 word descriptive title based on its actual contents. DO NOT just copy the existing chapter title (e.g. 'Foreword' or 'Chapter 1'). At the very end of your response, after the cleaned text, you MUST add exactly one blank line and then output the title wrapped in tags exactly like this: [CHAPTER_TITLE: Three Word Summary]. Do not include the chapter number or 'continued'. If the correct result is [OMIT], return only [OMIT] and do not add a chapter title.\n\n";

const CORRECTION_PASS_HEADER =
  'CORRECTION PASS: Reader rejected the previous cleaned output. Correct the complete output using the exact validation feedback below. Preserve all valid cleanup decisions and change only what is needed to satisfy the rules. Never explain the correction. Return the complete corrected audiobook text, not a patch or excerpt. If a pronunciation cannot be made safe, remove only its [word](/IPA/) markup and leave the corrected visible word as ordinary text. If validation says substantial source text was omitted, do not return [OMIT]; preserve every narratable sentence.\n\n';

export const CHARACTER_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    characters: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact character name, or Narrator' },
          description: { type: 'string', description: 'Brief age, personality, and speaking-style description' },
          sample_text: { type: 'string', description: 'A short direct quote spoken by this character' },
          importance: { type: 'string', enum: ['main', 'minor'] },
          casting_traits: {
            type: 'object',
            properties: {
              gender_presentation: { type: 'string', enum: ['female', 'male', 'neutral', 'unknown'] },
              age_band: {
                type: 'string',
                enum: ['child', 'teen', 'young_adult', 'adult', 'middle_aged', 'older_adult', 'unknown'],
              },
              pitch_preference: { type: 'string', enum: ['low', 'medium', 'high', 'unknown'] },
              temperament: { type: 'array', items: { type: 'string' } },
              vocal_traits: { type: 'array', items: { type: 'string' } },
              accent_hint: { type: ['string', 'null'] },
            },
            required: ['gender_presentation', 'age_band', 'pitch_preference', 'temperament', 'vocal_traits', 'accent_hint'],
          },
        },
        required: ['name', 'description', 'sample_text', 'importance', 'casting_traits'],
      },
    },
  },
  required: ['characters'],
} as const;

export const VOICE_ASSIGNMENT_SCHEMA = {
  type: 'object',
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          speaker: { type: 'string', description: 'Exact primary character or alias name from the supplied cast' },
          voice_id: { type: 'string', description: 'Exact voice ID assigned to that character' },
          text: { type: 'string', description: 'Complete narration or dialogue for this consecutive speaker segment' },
          omit_from_audio: {
            type: 'boolean',
            description: 'True only for a redundant attribution retained for review but skipped by TTS',
          },
        },
        required: ['speaker', 'voice_id', 'text', 'omit_from_audio'],
      },
    },
    continuity_state: { type: 'string', description: 'Brief scene and final-speaker context for the next chunk' },
    chapter_title: { type: 'string', description: 'A unique three-to-five-word descriptive title' },
  },
  required: ['segments', 'continuity_state', 'chapter_title'],
} as const;

export function parseSmartAudioCleanupResponse(rawText: string, aiOutput: string) {
  let finalText = aiOutput.trim();
  const titleMatch = /\[\s*CHAPTER_TITLE\s*:\s*(.*?)\]/i.exec(finalText);
  let chapterTitle = '';
  if (titleMatch) {
    chapterTitle = titleMatch[1].trim();
    finalText = finalText.slice(0, titleMatch.index).trim();
  }

  const outcome = finalText.toUpperCase() === '[OMIT]' || finalText.toUpperCase() === '[OMITTED]'
    ? 'omitted'
    : 'cleaned';
  if (outcome === 'omitted') {
    finalText = '';
    chapterTitle = '';
  }

  // Strip the heteronym bypass exclamation mark so TTS receives valid markup.
  finalText = finalText.replace(/\[([^\]]+)\]\(!(\/[^/]+\/)\)/g, '[$1]($2)');

  const changelog = createTwoFilesPatch('Original', 'AI Cleaned', rawText, finalText, '', '', { context: 3 });

  return {
    status: 'success' as const,
    outcome,
    cleaned_text: finalText,
    changelog,
    chapter_title: chapterTitle,
  };
}

export async function runSmartAudioCleanupViaMcp(input: {
  userId: string;
  profile: SmartAudioProfile;
  hasApiFallback: boolean;
  rawText: string;
  prompt: string;
  pronunciationPrompt?: string;
  finalCleanupRules?: string;
  validationFeedback?: string;
  rejectedOutput?: string;
  pronunciations?: Record<string, string>;
  abbreviations?: Record<string, string>;
  books?: Record<string, string>;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  const preCleanedText = academicPreClean(
    input.rawText,
    input.abbreviations || {},
    input.books || {},
  );
  const dictString = JSON.stringify(input.pronunciations || {}, null, 2);
  const dynamicConstraints = `CRITICAL CONTINUITY RULE: Use these exact phonetic spellings:\n${dictString}\n\n`;
  const repairInstruction = input.validationFeedback && input.rejectedOutput
    ? `${CORRECTION_PASS_HEADER}VALIDATION FEEDBACK:\n${input.validationFeedback}\n\nREJECTED CLEANED OUTPUT:\n${input.rejectedOutput}\n\n`
    : '';
  const fullPrompt = `${input.prompt}\n\n${dynamicConstraints}${input.pronunciationPrompt || ''}\n\n${CHAPTER_TITLE_INSTRUCTION}${input.finalCleanupRules || ''}\n\n${repairInstruction}Original text to clean:\n${preCleanedText}`;

  const result = await dispatchMcpTextTask({
    userId: input.userId,
    taskType: 'smart_audio_cleanup',
    prompt: fullPrompt,
    responseMimeType: 'text/plain',
    metadata: input.metadata,
    preferredAgent: normalizeMcpPreferredAgent(input.profile.mcpPreferredAgent),
    claimTimeoutSec: clampMcpClaimTimeoutSec(input.profile.mcpClaimTimeoutSec),
    executionTimeoutSec: clampMcpExecutionTimeoutSec(input.profile.mcpExecutionTimeoutSec),
    hasApiFallback: input.hasApiFallback,
    signal: input.signal,
  });

  if (!result.text.trim()) {
    throw new Error('MCP agent returned no text; expected cleaned text or [OMIT].');
  }

  return {
    ...parseSmartAudioCleanupResponse(input.rawText, result.text),
    model_used: result.modelUsed,
    provider: 'mcp' as const,
  };
}

export async function runMultiVoiceAssignViaMcp(input: {
  userId: string;
  profile: SmartAudioProfile;
  hasApiFallback: boolean;
  rawText: string;
  characters: unknown;
  continuityState?: string;
  pronunciations?: Record<string, string>;
  pronunciationPrompt?: string;
  finalCleanupRules?: string;
  validationFeedback?: string;
  rejectedOutput?: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  const castJson = JSON.stringify(input.characters || [], null, 2);
  const repairContext = input.validationFeedback && input.rejectedOutput
    ? `\n\nCORRECTION PASS: Reader rejected the previous structured response. Return the complete corrected response using the same schema. Preserve valid speaker assignments and text; change only what the validation feedback requires. If pronunciation markup cannot be made safe, remove only that markup and keep the corrected visible word as ordinary text. If validation says substantial source text was omitted, preserve every narratable sentence.\n\nVALIDATION FEEDBACK:\n${input.validationFeedback}\n\nREJECTED STRUCTURED OUTPUT:\n${input.rejectedOutput}\n`
    : '';
  const prompt =
    'You are assigning speakers for a LitRPG audiobook. Return structured JSON only. Split the supplied text '
    + 'into consecutive speaker segments. Use only exact primary names or aliases from REVIEWED CAST, and copy '
    + "that cast member's exact voiceId into voice_id. Narrative prose belongs to Narrator. Preserve every "
    + 'narratable sentence and its order: do not summarize, omit, invent, or duplicate text, with ONE strictly narrow exception:\n'
    + 'You may set omit_from_audio=true for a Narrator segment ONLY if it meets ALL of the following criteria:\n'
    + "1. It is a very short, redundant speech attribution (like 'he said', 'she replied').\n"
    + '2. It is wedged DIRECTLY between two speech turns spoken by the EXACT SAME character (e.g., "Hello," he said, "taco taco.").\n'
    + '3. It contains ZERO action, setting description, or internal thoughts.\n'
    + "FORBIDDEN: You must NEVER omit attributions when transitioning between different characters (e.g., 'Rina said. Charles replied.'). "
    + "You must NEVER omit attributions that contain narrative action (e.g., 'Rina said harshly. A pause followed.'). "
    + 'These MUST remain intact and be spoken by the TTS.\n'
    + 'You may make only minor punctuation changes for speaking cadence. Never emit XML, HTML, bracketed control markers, stage '
    + 'directions, or commentary. Apply pronunciation overrides using Kokoro markup only where supplied.\n\n'
    + `REVIEWED CAST:\n${castJson}\n\n`
    + `CONTINUITY FROM PREVIOUS CHUNK:\n${input.continuityState || 'Beginning of book.'}\n\n`
    + `PRONUNCIATION OVERRIDES:\n${JSON.stringify(input.pronunciations || {})}\n`
    + `${input.pronunciationPrompt || ''}\n\n`
    + `${input.finalCleanupRules || ''}\n\n`
    + `${repairContext}`
    + `TEXT TO ASSIGN:\n${input.rawText}`;

  const result = await dispatchMcpTextTask({
    userId: input.userId,
    taskType: 'multivoice_assign',
    prompt,
    responseMimeType: 'application/json',
    responseSchema: VOICE_ASSIGNMENT_SCHEMA,
    metadata: input.metadata,
    preferredAgent: normalizeMcpPreferredAgent(input.profile.mcpPreferredAgent),
    claimTimeoutSec: clampMcpClaimTimeoutSec(input.profile.mcpClaimTimeoutSec),
    executionTimeoutSec: clampMcpExecutionTimeoutSec(input.profile.mcpExecutionTimeoutSec),
    hasApiFallback: input.hasApiFallback,
    signal: input.signal,
  });

  const normalized = normalizeMcpJsonResult(result.text);
  if (!normalized.ok) {
    throw new Error(normalized.error);
  }
  const parsed = JSON.parse(normalized.text) as Record<string, unknown>;
  return {
    status: 'success' as const,
    segments: Array.isArray(parsed.segments) ? parsed.segments : [],
    continuity_state: typeof parsed.continuity_state === 'string' ? parsed.continuity_state : '',
    chapter_title: typeof parsed.chapter_title === 'string' ? parsed.chapter_title : '',
    model_used: result.modelUsed,
    provider: 'mcp' as const,
  };
}

export async function runCharacterExtractViaMcp(input: {
  userId: string;
  profile: SmartAudioProfile;
  hasApiFallback: boolean;
  rawText: string;
  metadata?: Record<string, unknown>;
  signal?: AbortSignal;
}) {
  const prompt =
    'You are casting a LitRPG audiobook. Extract every distinct speaking character visible in the supplied '
    + 'chapter excerpts. Always include one character named Narrator. Merge obvious spelling variants only when '
    + 'they clearly identify the same person; otherwise keep them separate so the user can review aliases. '
    + 'Do not treat chapter headings, stat names, classes, skills, monsters without dialogue, footnotes, authors, '
    + 'or publishers as speakers. Preserve exact character-name spelling and provide one real short quote when available. '
    + "Classify each character's importance as 'main' (for central protagonists, major antagonists, Narrator, or frequent core speakers) "
    + "or 'minor' (for secondary, incidental, single-scene, or background speakers). Return structured casting_traits for each character. "
    + "Use only explicit textual evidence or cautious inference; never force gender, age, pitch, or accent. Use 'unknown' or null when ambiguous. "
    + "Treat gender_presentation as perceived voice-presentation guidance, not biological sex.\n\n"
    + `BOOK EXCERPTS:\n${input.rawText}`;

  const result = await dispatchMcpTextTask({
    userId: input.userId,
    taskType: 'character_extract',
    prompt,
    responseMimeType: 'application/json',
    responseSchema: CHARACTER_EXTRACTION_SCHEMA,
    metadata: input.metadata,
    preferredAgent: normalizeMcpPreferredAgent(input.profile.mcpPreferredAgent),
    claimTimeoutSec: clampMcpClaimTimeoutSec(input.profile.mcpClaimTimeoutSec),
    executionTimeoutSec: clampMcpExecutionTimeoutSec(input.profile.mcpExecutionTimeoutSec),
    hasApiFallback: input.hasApiFallback,
    signal: input.signal,
  });

  const normalized = normalizeMcpJsonResult(result.text);
  if (!normalized.ok) {
    throw new Error(normalized.error);
  }
  const parsed = JSON.parse(normalized.text) as Record<string, unknown>;
  return {
    status: 'success' as const,
    characters: Array.isArray(parsed.characters) ? parsed.characters : [],
    model_used: result.modelUsed,
    provider: 'mcp' as const,
  };
}
