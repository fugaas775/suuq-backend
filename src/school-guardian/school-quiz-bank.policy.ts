/**
 * The item banks' questions — the rules for writing one and for saying when
 * a bank's answers can be trusted. Pure; the service does the saving.
 */
import { BadRequestException } from '@nestjs/common';

export const QUIZ_MIN_OPTIONS = 2;
export const QUIZ_MAX_OPTIONS = 6;
export const QUIZ_PROMPT_MAX = 2000;
export const QUIZ_OPTION_MAX = 500;

export type QuizQuestionInput = {
  prompt?: unknown;
  options?: unknown;
  correctIndex?: unknown;
};

export type CleanQuizQuestion = {
  prompt: string;
  options: string[];
  correctIndex: number | null;
};

const refuse = (message: string): never => {
  throw new BadRequestException({ code: 'QUIZ_QUESTION_INVALID', message });
};

/** Text as a person would compare it: one case, one kind of space. */
export function foldText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** An index into `count` options, or null for "no answer". Throws otherwise. */
export function cleanCorrectIndex(
  value: unknown,
  count: number,
): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n >= count)
    return refuse('The correct answer must be one of the choices.');
  return n;
}

/**
 * A question as it may be stored: a wording, two to six different choices,
 * and (optionally) which one is right.
 */
export function cleanQuizQuestion(input: QuizQuestionInput): CleanQuizQuestion {
  const prompt = String(input?.prompt ?? '').trim();
  if (!prompt) return refuse('Write the question.');
  if (prompt.length > QUIZ_PROMPT_MAX)
    return refuse(
      `The question is too long (${QUIZ_PROMPT_MAX} characters at most).`,
    );
  if (!Array.isArray(input?.options)) return refuse('Give the choices.');
  const options = input.options.map((o) => String(o ?? '').trim());
  if (options.some((o) => !o)) return refuse('A choice is empty.');
  if (options.length < QUIZ_MIN_OPTIONS || options.length > QUIZ_MAX_OPTIONS)
    return refuse(
      `A question needs ${QUIZ_MIN_OPTIONS} to ${QUIZ_MAX_OPTIONS} choices.`,
    );
  if (options.some((o) => o.length > QUIZ_OPTION_MAX))
    return refuse(
      `A choice is too long (${QUIZ_OPTION_MAX} characters at most).`,
    );
  if (new Set(options.map(foldText)).size !== options.length)
    return refuse('Two choices are the same.');
  return {
    prompt,
    options,
    correctIndex: cleanCorrectIndex(input.correctIndex, options.length),
  };
}

/** A bank can mark pupils only when every question's answer is CHECKED. */
export function bankIsReady(counts: {
  held: number;
  checked: number;
}): boolean {
  return counts.held > 0 && counts.checked === counts.held;
}
