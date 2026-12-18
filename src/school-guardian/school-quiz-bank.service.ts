import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SchoolCurriculumResource } from './entities/school-curriculum-resource.entity';
import { SchoolQuizQuestion } from './entities/school-quiz-question.entity';
import {
  QuizQuestionInput,
  bankIsReady,
  cleanCorrectIndex,
  cleanQuizQuestion,
} from './school-quiz-bank.policy';

export type QuizActor = { name: string | null };

/**
 * The item banks' questions, held and kept in Suuq POS — nothing here reads
 * from or writes to anything outside it (owner 2026-12-18).
 *
 * The platform's admins write the questions. An answer is SUGGESTED until a
 * person confirms it: a school's teacher or office, or an admin. Only CHECKED
 * answers may ever mark a pupil.
 */
@Injectable()
export class SchoolQuizBankService {
  constructor(
    @InjectRepository(SchoolCurriculumResource)
    private readonly resources: Repository<SchoolCurriculumResource>,
    @InjectRepository(SchoolQuizQuestion)
    private readonly questions: Repository<SchoolQuizQuestion>,
  ) {}

  private async bank(resourceId: number): Promise<SchoolCurriculumResource> {
    const bank = await this.resources.findOne({
      where: { id: resourceId, kind: 'ITEM_BANK' },
    });
    if (!bank)
      throw new NotFoundException({
        code: 'QUIZ_BANK_NOT_FOUND',
        message: 'That quiz is not on the shelf.',
      });
    return bank;
  }

  private async question(id: number): Promise<SchoolQuizQuestion> {
    const q = await this.questions.findOne({ where: { id } });
    if (!q)
      throw new NotFoundException({
        code: 'QUIZ_QUESTION_NOT_FOUND',
        message: 'That question is no longer in the bank.',
      });
    return q;
  }

  /** How far each bank has got: questions held, answers suggested, checked. */
  async status() {
    const [banks, counts] = await Promise.all([
      this.resources.find({
        where: { kind: 'ITEM_BANK', isActive: true },
        order: { sortOrder: 'ASC', id: 'ASC' },
      }),
      this.questions
        .createQueryBuilder('q')
        .select('q.resourceId', 'resourceId')
        .addSelect('COUNT(*)', 'held')
        .addSelect(
          `COUNT(*) FILTER (WHERE q."answerStatus" = 'CHECKED')`,
          'checked',
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE q."answerStatus" = 'SUGGESTED')`,
          'suggested',
        )
        .addSelect(
          `COUNT(*) FILTER (WHERE q."answerStatus" = 'SUGGESTED' AND q."answerUnsure")`,
          'unsure',
        )
        .groupBy('q.resourceId')
        .getRawMany<Record<string, string>>(),
    ]);
    const byId = new Map(counts.map((c) => [Number(c.resourceId), c]));
    const items = banks.map((b) => {
      const c = byId.get(Number(b.id));
      const held = Number(c?.held ?? 0);
      const checked = Number(c?.checked ?? 0);
      return {
        resourceId: Number(b.id),
        subject: b.subject,
        series: b.series,
        title: b.title,
        grades: b.grades,
        held,
        checked,
        suggested: Number(c?.suggested ?? 0),
        unsure: Number(c?.unsure ?? 0),
        ready: bankIsReady({ held, checked }),
      };
    });
    return {
      banks: items.length,
      banksReady: items.filter((i) => i.ready).length,
      questions: items.reduce((n, i) => n + i.held, 0),
      checked: items.reduce((n, i) => n + i.checked, 0),
      suggested: items.reduce((n, i) => n + i.suggested, 0),
      items,
    };
  }

  /** One bank's questions WITH their answers — staff and admins only. */
  async listForStaff(resourceId: number) {
    const bank = await this.bank(resourceId);
    const rows = await this.questions.find({
      where: { resourceId },
      order: { position: 'ASC' },
    });
    const checked = rows.filter((r) => r.answerStatus === 'CHECKED').length;
    return {
      resourceId: Number(bank.id),
      subject: bank.subject,
      series: bank.series,
      title: bank.title,
      ready: bankIsReady({ held: rows.length, checked }),
      checked,
      questions: rows.map((r) => ({
        id: Number(r.id),
        position: r.position,
        prompt: r.prompt,
        options: r.options,
        correctIndex: r.correctIndex,
        answerStatus: r.answerStatus,
        answerUnsure: r.answerUnsure,
        checkedByName: r.checkedByName,
        checkedAt: r.checkedAt,
      })),
    };
  }

  /* ── Checking answers: a school's teacher or office, or an admin ─────── */

  /** Say which choice is right. Setting it is checking it. */
  async setAnswer(questionId: number, correctIndex: unknown, actor: QuizActor) {
    const q = await this.question(questionId);
    const idx = cleanCorrectIndex(correctIndex, q.options.length);
    q.correctIndex = idx;
    q.answerStatus = idx == null ? 'NONE' : 'CHECKED';
    q.answerUnsure = false;
    q.checkedByName = idx == null ? null : actor.name;
    q.checkedAt = idx == null ? null : new Date();
    await this.questions.save(q);
    return this.listForStaff(Number(q.resourceId));
  }

  /**
   * Confirm every suggested answer of a bank as it stands — after reading
   * them. Questions with no answer are left for the checker to answer.
   */
  async confirmBank(resourceId: number, actor: QuizActor) {
    await this.bank(resourceId);
    const rows = await this.questions.find({ where: { resourceId } });
    const now = new Date();
    const pending = rows.filter(
      (r) => r.answerStatus === 'SUGGESTED' && r.correctIndex != null,
    );
    for (const r of pending) {
      r.answerStatus = 'CHECKED';
      r.answerUnsure = false;
      r.checkedByName = actor.name;
      r.checkedAt = now;
    }
    if (pending.length) await this.questions.save(pending);
    return this.listForStaff(resourceId);
  }

  /* ── Writing questions: the platform's admins ────────────────────────── */

  async createQuestion(
    resourceId: number,
    input: QuizQuestionInput,
    actor: QuizActor,
  ) {
    await this.bank(resourceId);
    const clean = cleanQuizQuestion(input);
    const last = await this.questions.findOne({
      where: { resourceId },
      order: { position: 'DESC' },
    });
    await this.questions.save(
      this.questions.create({
        resourceId,
        position: (last?.position ?? 0) + 1,
        prompt: clean.prompt,
        options: clean.options,
        correctIndex: clean.correctIndex,
        answerStatus: clean.correctIndex == null ? 'NONE' : 'CHECKED',
        answerUnsure: false,
        checkedByName: clean.correctIndex == null ? null : actor.name,
        checkedAt: clean.correctIndex == null ? null : new Date(),
        sourceItemId: null,
      }),
    );
    return this.listForStaff(resourceId);
  }

  /**
   * Rewrite a question. The answer the editor gives is a checked answer; a
   * rewrite that gives none leaves the question unanswered, because the old
   * answer was to the old wording.
   */
  async updateQuestion(id: number, input: QuizQuestionInput, actor: QuizActor) {
    const q = await this.question(id);
    const clean = cleanQuizQuestion(input);
    q.prompt = clean.prompt;
    q.options = clean.options;
    q.correctIndex = clean.correctIndex;
    q.answerStatus = clean.correctIndex == null ? 'NONE' : 'CHECKED';
    q.answerUnsure = false;
    q.checkedByName = clean.correctIndex == null ? null : actor.name;
    q.checkedAt = clean.correctIndex == null ? null : new Date();
    await this.questions.save(q);
    return this.listForStaff(Number(q.resourceId));
  }

  /** Take a question out and close the gap in the numbering. */
  async deleteQuestion(id: number) {
    const q = await this.question(id);
    const resourceId = Number(q.resourceId);
    await this.questions.manager.transaction(async (em) => {
      const repo = em.getRepository(SchoolQuizQuestion);
      await repo.delete({ id: q.id });
      const rest = await repo.find({
        where: { resourceId },
        order: { position: 'ASC' },
      });
      // Two passes: positions are unique per bank, so move them out of the
      // way before closing up.
      for (const [i, r] of rest.entries()) {
        if (r.position !== i + 1)
          await repo.update({ id: r.id }, { position: -(i + 1) });
      }
      await em.query(
        `UPDATE "pos_school_quiz_questions" SET "position" = -"position" WHERE "resourceId" = $1 AND "position" < 0`,
        [resourceId],
      );
    });
    return this.listForStaff(resourceId);
  }
}
