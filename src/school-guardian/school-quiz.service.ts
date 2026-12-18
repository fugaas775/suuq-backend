import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { SchoolCurriculumResource } from './entities/school-curriculum-resource.entity';
import { SchoolQuizAttempt } from './entities/school-quiz-attempt.entity';
import { SchoolQuizQuestion } from './entities/school-quiz-question.entity';
import { bankIsReady } from './school-quiz-bank.policy';
import { markSitting, shownOrder } from './school-quiz.policy';

export type QuizTaker = {
  branchId: number;
  folioId: number;
  takenBy: 'STUDENT' | 'GUARDIAN';
};

/**
 * A pupil sitting a quiz inside Suuq POS, and its result.
 *
 * A quiz can be sat only when it is READY — every answer in it checked by a
 * person. The correct answers leave the server only in the review of a
 * sitting the pupil has already handed in.
 */
@Injectable()
export class SchoolQuizService {
  constructor(
    @InjectRepository(SchoolCurriculumResource)
    private readonly resources: Repository<SchoolCurriculumResource>,
    @InjectRepository(SchoolQuizQuestion)
    private readonly questions: Repository<SchoolQuizQuestion>,
    @InjectRepository(SchoolQuizAttempt)
    private readonly attempts: Repository<SchoolQuizAttempt>,
  ) {}

  /**
   * For each quiz on the shelf: can it be sat yet, and how this pupil has
   * done on it so far.
   */
  async summaryForPupil(folioId: number) {
    const banks = await this.resources.find({
      where: { kind: 'ITEM_BANK', isActive: true },
      select: { id: true },
    });
    const ids = banks.map((b) => Number(b.id));
    if (!ids.length) return { items: [] };
    const [counts, mine] = await Promise.all([
      this.questions
        .createQueryBuilder('q')
        .select('q.resourceId', 'resourceId')
        .addSelect('COUNT(*)', 'held')
        .addSelect(
          `COUNT(*) FILTER (WHERE q."answerStatus" = 'CHECKED')`,
          'checked',
        )
        .where('q.resourceId IN (:...ids)', { ids })
        .groupBy('q.resourceId')
        .getRawMany<Record<string, string>>(),
      this.attempts.find({
        // Practice only — a planned exam's sittings are read with the exam.
        where: { folioId, resourceId: In(ids), examId: IsNull() },
        order: { submittedAt: 'ASC' },
      }),
    ]);
    const byBank = new Map(counts.map((c) => [Number(c.resourceId), c]));
    return {
      items: ids.map((id) => {
        const c = byBank.get(id);
        const held = Number(c?.held ?? 0);
        const sat = mine.filter((a) => Number(a.resourceId) === id);
        const last = sat[sat.length - 1] ?? null;
        const best = sat.reduce<SchoolQuizAttempt | null>(
          (b, a) =>
            !b || a.score / (a.total || 1) > b.score / (b.total || 1) ? a : b,
          null,
        );
        return {
          resourceId: id,
          questions: held,
          ready: bankIsReady({ held, checked: Number(c?.checked ?? 0) }),
          attempts: sat.length,
          best: best ? { score: best.score, total: best.total } : null,
          last: last
            ? { score: last.score, total: last.total, at: last.submittedAt }
            : null,
        };
      }),
    };
  }

  async readyBank(resourceId: number) {
    const bank = await this.resources.findOne({
      where: { id: resourceId, kind: 'ITEM_BANK', isActive: true },
    });
    if (!bank)
      throw new NotFoundException({
        code: 'QUIZ_NOT_FOUND',
        message: 'That quiz is no longer on the shelf.',
      });
    const rows = await this.questions.find({
      where: { resourceId },
      order: { position: 'ASC' },
    });
    const checked = rows.filter(
      (r) => r.answerStatus === 'CHECKED' && r.correctIndex != null,
    ).length;
    if (!bankIsReady({ held: rows.length, checked }))
      throw new ConflictException({
        code: 'QUIZ_NOT_READY',
        message:
          'This quiz is not ready yet — your teachers are still checking its answers.',
      });
    return { bank, rows };
  }

  /** The paper: the questions, each with its choices in this sitting's order. */
  async paper(resourceId: number) {
    const { bank, rows } = await this.readyBank(resourceId);
    const seed = Math.floor(Math.random() * 2 ** 31);
    return {
      resourceId: Number(bank.id),
      subject: bank.subject,
      title: bank.title,
      seed,
      questions: rows.map((r) => ({
        id: Number(r.id),
        prompt: r.prompt,
        options: shownOrder(seed, Number(r.id), r.options.length).map(
          (i) => r.options[i],
        ),
      })),
    };
  }

  /** Mark a paper handed in, keep the sitting, and show the pupil how they did. */
  async submit(
    resourceId: number,
    taker: QuizTaker,
    body: { seed?: unknown; answers?: Record<string, unknown> | null },
  ) {
    const { bank, rows } = await this.readyBank(resourceId);
    const seed = Number.isFinite(Number(body?.seed)) ? Number(body.seed) : 0;
    const marked = markSitting(
      rows.map((r) => ({
        id: Number(r.id),
        prompt: r.prompt,
        options: r.options,
        correctIndex: r.correctIndex,
      })),
      seed,
      body?.answers ?? null,
    );
    const saved = await this.attempts.save(
      this.attempts.create({
        resourceId,
        branchId: taker.branchId,
        folioId: taker.folioId,
        answers: marked.answers,
        score: marked.score,
        total: marked.total,
        takenBy: taker.takenBy,
      }),
    );
    return {
      attemptId: Number(saved.id),
      resourceId,
      title: bank.title,
      score: marked.score,
      total: marked.total,
      percent: marked.total
        ? Math.round((100 * marked.score) / marked.total)
        : 0,
      review: marked.review,
    };
  }
}
