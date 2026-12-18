import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { SchoolCurriculumResource } from './entities/school-curriculum-resource.entity';
import { SchoolQuizQuestion } from './entities/school-quiz-question.entity';
import {
  AnswerKeyForm,
  ParsedQuizQuestion,
  answerKeyFor,
  correctIndexFor,
  foldText,
  isGoogleFormUrl,
  parseGoogleFormQuestions,
} from './school-quiz-bank.policy';

export type QuizBankImportRow = {
  resourceId: number;
  title: string;
  questions: number;
  outcome: 'IMPORTED' | 'UNCHANGED' | 'FAILED';
  reason?: string;
};

type Fetcher = (url: string) => Promise<string>;

const FETCH_TIMEOUT_MS = 20_000;
const IMPORT_CONCURRENCY = 6;

async function fetchPage(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (SuuqPOS item-bank import)' },
    });
    if (!res.ok) throw new Error(`Google answered ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The item banks' questions, held here. Platform content like the shelf
 * itself: imported and answered by the platform's admins, no branch.
 */
@Injectable()
export class SchoolQuizBankService {
  private readonly logger = new Logger(SchoolQuizBankService.name);
  /** Swapped in tests; production reads the form's public page. */
  fetcher: Fetcher = fetchPage;

  constructor(
    @InjectRepository(SchoolCurriculumResource)
    private readonly resources: Repository<SchoolCurriculumResource>,
    @InjectRepository(SchoolQuizQuestion)
    private readonly questions: Repository<SchoolQuizQuestion>,
  ) {}

  private banks(ids?: number[]) {
    return this.resources.find({
      where: {
        kind: 'ITEM_BANK',
        isActive: true,
        ...(ids?.length ? { id: In(ids) } : {}),
      },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });
  }

  /** How far the bank has got: per item bank, questions held and answered. */
  async status() {
    const [banks, counts] = await Promise.all([
      this.banks(),
      this.questions
        .createQueryBuilder('q')
        .select('q.resourceId', 'resourceId')
        .addSelect('COUNT(*)', 'held')
        .addSelect('COUNT(q.correctIndex)', 'answered')
        .groupBy('q.resourceId')
        .getRawMany<{ resourceId: string; held: string; answered: string }>(),
    ]);
    const byId = new Map(counts.map((c) => [Number(c.resourceId), c]));
    const items = banks.map((b) => {
      const c = byId.get(Number(b.id));
      return {
        resourceId: Number(b.id),
        subject: b.subject,
        series: b.series,
        title: b.title,
        listed: b.questions ?? null,
        held: Number(c?.held ?? 0),
        answered: Number(c?.answered ?? 0),
      };
    });
    return {
      banks: items.length,
      banksHeld: items.filter((i) => i.held > 0).length,
      banksAnswered: items.filter((i) => i.held > 0 && i.answered === i.held)
        .length,
      questions: items.reduce((n, i) => n + i.held, 0),
      answered: items.reduce((n, i) => n + i.answered, 0),
      items,
    };
  }

  /**
   * Read each item bank's questions from its Google Form and hold them.
   *
   * Safe to run again: a bank whose questions have not changed is left alone,
   * and a question that keeps its wording and choices keeps its answer. A bank
   * that cannot be read (a closed form, a link that is not a form) is named
   * and skipped; what was held for it stays.
   */
  async importFromForms(ids?: number[]): Promise<{
    imported: number;
    unchanged: number;
    failed: number;
    rows: QuizBankImportRow[];
  }> {
    const banks = await this.banks(ids);
    // A few at a time: a hundred forms one after another outlasts the
    // gateway's patience, and all at once is unkind to Google.
    const rows: QuizBankImportRow[] = new Array(banks.length);
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= banks.length) return;
        rows[i] = await this.importOne(banks[i]);
      }
    };
    await Promise.all(Array.from({ length: IMPORT_CONCURRENCY }, worker));
    return {
      imported: rows.filter((r) => r.outcome === 'IMPORTED').length,
      unchanged: rows.filter((r) => r.outcome === 'UNCHANGED').length,
      failed: rows.filter((r) => r.outcome === 'FAILED').length,
      rows,
    };
  }

  private async importOne(
    bank: SchoolCurriculumResource,
  ): Promise<QuizBankImportRow> {
    const base = { resourceId: Number(bank.id), title: bank.title };
    if (!isGoogleFormUrl(bank.studentUrl)) {
      return {
        ...base,
        questions: 0,
        outcome: 'FAILED',
        reason: 'Its link is not a Google Form.',
      };
    }
    let parsed: ParsedQuizQuestion[];
    try {
      parsed = parseGoogleFormQuestions(await this.fetcher(bank.studentUrl));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Item bank ${bank.id} could not be read: ${reason}`);
      return {
        ...base,
        questions: 0,
        outcome: 'FAILED',
        reason: `Could not open the form (${reason}).`,
      };
    }
    if (!parsed.length) {
      return {
        ...base,
        questions: 0,
        outcome: 'FAILED',
        reason: 'No multiple-choice questions were found on the form.',
      };
    }
    const changed = await this.hold(Number(bank.id), parsed);
    return {
      ...base,
      questions: parsed.length,
      outcome: changed ? 'IMPORTED' : 'UNCHANGED',
    };
  }

  /** Replace one bank's questions with `parsed`. False when nothing differs. */
  private async hold(
    resourceId: number,
    parsed: ParsedQuizQuestion[],
  ): Promise<boolean> {
    const held = await this.questions.find({
      where: { resourceId },
      order: { position: 'ASC' },
    });
    const same =
      held.length === parsed.length &&
      held.every(
        (h, i) =>
          h.prompt === parsed[i].prompt &&
          JSON.stringify(h.options) === JSON.stringify(parsed[i].options),
      );
    if (same) return false;
    // An answer survives a re-import only where the wording and the choices
    // it was an answer TO are the same.
    const answerOf = new Map(
      held
        .filter((h) => h.correctIndex != null)
        .map((h) => [
          `${foldText(h.prompt)}|${JSON.stringify(h.options)}`,
          h.correctIndex,
        ]),
    );
    await this.questions.manager.transaction(async (em) => {
      const repo = em.getRepository(SchoolQuizQuestion);
      await repo.delete({ resourceId });
      await repo.save(
        parsed.map((q, i) =>
          repo.create({
            resourceId,
            position: i + 1,
            prompt: q.prompt,
            options: q.options,
            sourceItemId: q.sourceItemId,
            correctIndex:
              answerOf.get(
                `${foldText(q.prompt)}|${JSON.stringify(q.options)}`,
              ) ?? null,
          }),
        ),
      );
    });
    return true;
  }

  /**
   * Load the answers from the answer-key file the forms' owner exported.
   * Only questions the key settles are answered; nothing is ever cleared.
   */
  async applyAnswerKey(payload: { forms?: AnswerKeyForm[] } | AnswerKeyForm[]) {
    const forms = Array.isArray(payload) ? payload : (payload?.forms ?? []);
    if (!Array.isArray(forms) || !forms.length) {
      throw new BadRequestException({
        code: 'QUIZ_ANSWER_KEY_EMPTY',
        message: 'The answer-key file holds no forms.',
      });
    }
    const banks = await this.banks();
    let matchedBanks = 0;
    let answered = 0;
    const unsettled: Array<{
      resourceId: number;
      title: string;
      position: number;
    }> = [];
    for (const bank of banks) {
      const form = answerKeyFor(bank, forms);
      if (!form) continue;
      matchedBanks += 1;
      const held = await this.questions.find({
        where: { resourceId: Number(bank.id) },
        order: { position: 'ASC' },
      });
      for (const q of held) {
        const idx = correctIndexFor(q, form);
        if (idx == null) {
          if (q.correctIndex == null)
            unsettled.push({
              resourceId: Number(bank.id),
              title: bank.title,
              position: q.position,
            });
          continue;
        }
        if (q.correctIndex !== idx) {
          await this.questions.update({ id: q.id }, { correctIndex: idx });
        }
        answered += 1;
      }
    }
    return {
      formsInFile: forms.length,
      matchedBanks,
      unmatchedBanks: banks.length - matchedBanks,
      answered,
      unsettled: unsettled.slice(0, 200),
      unsettledCount: unsettled.length,
    };
  }
}
