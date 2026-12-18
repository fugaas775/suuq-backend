/**
 * Reading an item bank's questions out of its Google Form, and matching an
 * answer key to them. Pure: the service does the fetching and the saving.
 */

export type ParsedQuizQuestion = {
  prompt: string;
  options: string[];
  sourceItemId: string | null;
};

export type AnswerKeyForm = {
  formId?: string | null;
  publishedUrl?: string | null;
  editUrl?: string | null;
  title?: string | null;
  items?: Array<{
    itemId?: string | number | null;
    title?: string | null;
    choices?: Array<{ value?: string | null; isCorrect?: boolean | null }>;
  }>;
};

const GOOGLE_FORM_URL =
  /^https:\/\/(docs\.google\.com\/forms\/|forms\.gle\/)[\w\-./?=&%]+$/i;

/** Only a Google Form is ever fetched — never an address an admin typed. */
export function isGoogleFormUrl(url: unknown): boolean {
  return GOOGLE_FORM_URL.test(String(url ?? '').trim());
}

/** Text as a person would compare it: one case, one kind of space. */
export function foldText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const CHOICE_TYPES = new Set([2, 3]); // multiple choice, drop-down

/**
 * The multiple-choice questions on a form's public page. The page carries
 * them as one JSON literal; the name and class boxes, section headers and
 * anything that is not a single-answer choice are left out.
 */
export function parseGoogleFormQuestions(html: string): ParsedQuizQuestion[] {
  const m = /FB_PUBLIC_LOAD_DATA_\s*=\s*([\s\S]*?);\s*<\/script>/.exec(
    String(html ?? ''),
  );
  if (!m) return [];
  let data: unknown;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return [];
  }
  const items = (data as unknown[] | undefined)?.[1] as unknown[] | undefined;
  const list = Array.isArray(items?.[1]) ? (items[1] as unknown[][]) : [];
  const out: ParsedQuizQuestion[] = [];
  for (const item of list) {
    if (!Array.isArray(item) || !CHOICE_TYPES.has(Number(item[3]))) continue;
    const entry = (item[4] as unknown[][] | undefined)?.[0];
    const raw = Array.isArray(entry?.[1]) ? (entry[1] as unknown[][]) : [];
    const options = raw
      .map((o) => String(o?.[0] ?? '').trim())
      .filter((o) => o.length > 0);
    const prompt = String(item[1] ?? '').trim();
    if (!prompt || options.length < 2) continue;
    out.push({
      prompt,
      options,
      sourceItemId: item[0] != null ? String(item[0]) : null,
    });
  }
  return out;
}

/** "…/forms/d/<id>/edit" → the id. Not the published ("/d/e/…") id. */
export function formIdFromEditUrl(url: unknown): string {
  const m = /\/forms\/d\/(?!e\/)([\w-]{20,})/.exec(String(url ?? ''));
  return m ? m[1] : '';
}

/** The published id of a respondent link, however its tail is written. */
export function publishedIdFromUrl(url: unknown): string {
  const m = /\/forms\/d\/e\/([\w-]{20,})/.exec(String(url ?? ''));
  return m ? m[1] : '';
}

/** Which answer-key form is this item bank's, if any. */
export function answerKeyFor(
  resource: { studentUrl?: string | null; teacherUrl?: string | null },
  forms: AnswerKeyForm[],
): AnswerKeyForm | null {
  const editId = formIdFromEditUrl(resource.teacherUrl);
  const publishedId = publishedIdFromUrl(resource.studentUrl);
  return (
    forms.find(
      (f) =>
        (editId &&
          (String(f.formId ?? '') === editId ||
            formIdFromEditUrl(f.editUrl) === editId)) ||
        (publishedId && publishedIdFromUrl(f.publishedUrl) === publishedId),
    ) ?? null
  );
}

/**
 * The correct option of one question, from its form's answer key: the item
 * found by its Google id, else by its wording; the answer by the option's
 * wording. `null` when the key does not settle it — no item, no option marked
 * correct, more than one, or an option the bank does not hold.
 */
export function correctIndexFor(
  question: { prompt: string; options: string[]; sourceItemId?: string | null },
  form: AnswerKeyForm,
): number | null {
  const items = form.items ?? [];
  const item =
    items.find(
      (i) =>
        question.sourceItemId &&
        i.itemId != null &&
        String(i.itemId) === String(question.sourceItemId),
    ) ?? items.find((i) => foldText(i.title) === foldText(question.prompt));
  if (!item) return null;
  const correct = (item.choices ?? []).filter((c) => c.isCorrect === true);
  if (correct.length !== 1) return null;
  const want = foldText(correct[0].value);
  const hits = question.options
    .map((o, i) => (foldText(o) === want ? i : -1))
    .filter((i) => i >= 0);
  return hits.length === 1 ? hits[0] : null;
}
