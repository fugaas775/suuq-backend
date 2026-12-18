import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThanOrEqual, Repository } from 'typeorm';
import { PosSuspendedCart } from '../pos-sync/entities/pos-suspended-cart.entity';
import { ScopeActor } from '../school/school-class-scope.service';
import { SchoolMarksService } from '../school/school-marks.service';
import { SchoolQuizAttempt } from './entities/school-quiz-attempt.entity';
import {
  SchoolQuizExam,
  SchoolQuizExamStart,
} from './entities/school-quiz-exam.entity';
import { SchoolCurriculumService } from './school-curriculum.service';
import { SchoolGuardianService } from './school-guardian.service';
import { gradeNumberOf, pupilOf } from './school-guardian.util';
import { SchoolQuizBankService } from './school-quiz-bank.service';
import {
  betterSitting,
  cleanExamPlan,
  examState,
  HAND_IN_GRACE_MS,
  sittingDeadline,
} from './school-quiz-exam.policy';
import { markSitting, shownOrder } from './school-quiz.policy';
import { QuizTaker, SchoolQuizService } from './school-quiz.service';
import {
  SchoolStaffReachService,
  StaffReach,
} from './school-staff-reach.service';

const text = (v: unknown) => String(v ?? '').trim();
const fold = (v: unknown) => text(v).toLowerCase();

/** How far back the teachers' and the pupils' lists of exams reach. */
const EXAM_LIST_DAYS = 60;

const percentOf = (score: number, total: number) =>
  total ? Math.round((100 * score) / total) : 0;

/**
 * Planned exams, and what a teacher reads of their classes' quiz results.
 *
 * A teacher plans an exam for a class they reach, from a quiz on their own
 * shelf whose answers are all checked. The pupil's clock starts on the
 * server when they open the paper; the right answers stay on the server
 * until the exam has closed for everyone.
 */
@Injectable()
export class SchoolQuizExamService {
  constructor(
    @InjectRepository(SchoolQuizExam)
    private readonly exams: Repository<SchoolQuizExam>,
    @InjectRepository(SchoolQuizExamStart)
    private readonly starts: Repository<SchoolQuizExamStart>,
    @InjectRepository(SchoolQuizAttempt)
    private readonly attempts: Repository<SchoolQuizAttempt>,
    @InjectRepository(PosSuspendedCart)
    private readonly carts: Repository<PosSuspendedCart>,
    private readonly quizzes: SchoolQuizService,
    private readonly bank: SchoolQuizBankService,
    private readonly curriculum: SchoolCurriculumService,
    private readonly guardians: SchoolGuardianService,
    private readonly reachSvc: SchoolStaffReachService,
    private readonly marks: SchoolMarksService,
  ) {}

  // ── the class lists ──────────────────────────────────────────────────────

  /** The live pupils of the branch, by lowercased class code. */
  private async roster(branchId: number) {
    const byClass = new Map<
      string,
      { label: string; pupils: { folioId: number; name: string }[] }
    >();
    for (const row of await this.guardians.pupilRecords(branchId)) {
      const p = pupilOf(row);
      const code = fold(p.classCode);
      if (p.status !== 'ACTIVE' || !code) continue;
      const entry = byClass.get(code) ?? { label: p.classCode, pupils: [] };
      entry.pupils.push({ folioId: p.folioId, name: p.name });
      byClass.set(code, entry);
    }
    for (const entry of byClass.values())
      entry.pupils.sort((a, b) => a.name.localeCompare(b.name));
    return byClass;
  }

  private reaches(reach: StaffReach, classCode: string) {
    return reach.head || !reach.classes || reach.classes.has(fold(classCode));
  }

  private assertReaches(reach: StaffReach, classCode: string) {
    if (!this.reaches(reach, classCode))
      throw new ForbiddenException({
        code: 'SCHOOL_QUIZ_CLASS_OUT_OF_SCOPE',
        message: `${text(classCode)} is not one of your classes.`,
      });
  }

  /** The quizzes this person may set: ready, and on their own shelf. */
  private async readyQuizzesFor(branchId: number, actor: ScopeActor) {
    const [status, shelf] = await Promise.all([
      this.bank.status(),
      this.curriculum.forStaff(branchId, actor),
    ]);
    const mine = new Set(
      shelf.items
        .filter((i: { kind?: string }) => i.kind === 'ITEM_BANK')
        .map((i: { id: number }) => Number(i.id)),
    );
    return status.items.filter((i) => mine.has(i.resourceId));
  }

  private view(row: SchoolQuizExam, now = new Date()) {
    return {
      id: Number(row.id),
      resourceId: Number(row.resourceId),
      classCode: row.classCode,
      subject: row.subject,
      title: row.title,
      opensAt: row.opensAt,
      closesAt: row.closesAt,
      minutes: row.minutes ?? null,
      maxAttempts: row.maxAttempts,
      teacherName: row.teacherName ?? null,
      state: examState(row, now),
    };
  }

  private canEdit(reach: StaffReach, row: SchoolQuizExam, actor: ScopeActor) {
    if (reach.head) return true;
    if (reach.employee && Number(row.employeeId) === Number(reach.employee.id))
      return true;
    return (
      actor?.id != null && Number(row.createdByUserId) === Number(actor.id)
    );
  }

  // ── the teacher's desk ───────────────────────────────────────────────────

  /** Everything the teacher's screen needs: their classes, the quizzes they may set, and the exams so far. */
  async desk(branchId: number, actor: ScopeActor) {
    const [reach, roster, quizzes] = await Promise.all([
      this.reachSvc.resolve(branchId, actor),
      this.roster(branchId),
      this.readyQuizzesFor(branchId, actor),
    ]);
    const classes = [...roster.entries()]
      .filter(([code]) => this.reaches(reach, code))
      .map(([code, c]) => ({
        code,
        label: c.label,
        grade: gradeNumberOf(c.label),
        pupils: c.pupils.length,
      }))
      .sort((a, b) =>
        a.label.localeCompare(b.label, undefined, { numeric: true }),
      );
    const since = new Date(Date.now() - EXAM_LIST_DAYS * 86_400_000);
    const rows = await this.exams.find({
      where: { branchId, closesAt: MoreThanOrEqual(since) },
      order: { opensAt: 'DESC', id: 'DESC' },
      take: 300,
    });
    const mine = rows.filter((r) => this.reaches(reach, r.classCode));
    const sat = mine.length
      ? await this.attempts.find({
          where: { examId: In(mine.map((r) => Number(r.id))) },
        })
      : [];
    const now = new Date();
    return {
      classes,
      quizzes: quizzes.map((q) => ({
        resourceId: q.resourceId,
        subject: q.subject,
        title: q.title,
        grades: q.grades,
        questions: q.held,
        ready: q.ready,
      })),
      exams: mine.map((r) => {
        const best = new Map<number, SchoolQuizAttempt>();
        for (const a of sat)
          if (Number(a.examId) === Number(r.id))
            best.set(
              Number(a.folioId),
              betterSitting(best.get(Number(a.folioId)) ?? null, a),
            );
        const marks = [...best.values()].map((a) =>
          percentOf(a.score, a.total),
        );
        return {
          ...this.view(r, now),
          classLabel: roster.get(r.classCode)?.label ?? r.classCode,
          pupils: roster.get(r.classCode)?.pupils.length ?? 0,
          sat: marks.length,
          average: marks.length
            ? Math.round(marks.reduce((n, m) => n + m, 0) / marks.length)
            : null,
          mine: this.canEdit(reach, r, actor),
        };
      }),
    };
  }

  async plan(
    branchId: number,
    actor: ScopeActor,
    body: Record<string, unknown>,
  ) {
    const classCode = fold(body?.classCode);
    const resourceId = Number(body?.resourceId);
    if (!classCode) throw new BadRequestException('Choose the class.');
    if (!(resourceId > 0)) throw new BadRequestException('Choose the quiz.');
    const [reach, roster, quizzes] = await Promise.all([
      this.reachSvc.resolve(branchId, actor),
      this.roster(branchId),
      this.readyQuizzesFor(branchId, actor),
    ]);
    this.assertReaches(reach, classCode);
    if (!roster.get(classCode)?.pupils.length)
      throw new BadRequestException(
        `${text(body?.classCode)} has no students to sit an exam.`,
      );
    const quiz = quizzes.find((q) => q.resourceId === resourceId);
    if (!quiz)
      throw new ForbiddenException({
        code: 'SCHOOL_QUIZ_NOT_YOURS',
        message: 'That quiz is not on your shelf.',
      });
    if (!quiz.ready)
      throw new ConflictException({
        code: 'QUIZ_NOT_READY',
        message:
          'Check every answer in this quiz first — it cannot be set as an exam until then.',
      });
    const grade = gradeNumberOf(roster.get(classCode)?.label);
    if (grade != null && quiz.grades?.length && !quiz.grades.includes(grade))
      throw new BadRequestException(
        `That quiz is written for Grade ${quiz.grades.join(', ')}, not for ${roster.get(classCode)?.label}.`,
      );
    const cleaned = cleanExamPlan(body);
    if ('error' in cleaned) throw new BadRequestException(cleaned.error);
    const saved = await this.exams.save(
      this.exams.create({
        branchId,
        resourceId,
        classCode,
        subject: quiz.subject,
        title: quiz.title,
        ...cleaned.plan,
        employeeId: reach.employee?.id ?? null,
        teacherName: reach.employee?.fullName || reach.name || null,
        createdByUserId: actor?.id ?? null,
        isActive: true,
      }),
    );
    return this.view(saved);
  }

  /** Change the times, the limit or the tries — or cancel it. */
  async update(
    id: number,
    branchId: number,
    actor: ScopeActor,
    body: Record<string, unknown>,
  ) {
    const row = await this.exams.findOne({ where: { id, branchId } });
    if (!row) throw new NotFoundException('That exam is not on this school.');
    const reach = await this.reachSvc.resolve(branchId, actor);
    if (!this.canEdit(reach, row, actor))
      throw new ForbiddenException(
        'Only the teacher who set this exam, or the office, changes it.',
      );
    if (body?.isActive === false) {
      row.isActive = false;
      return this.view(await this.exams.save(row));
    }
    const cleaned = cleanExamPlan(body, new Date(), {
      opensAt: row.opensAt,
      closesAt: row.closesAt,
      minutes: row.minutes,
      maxAttempts: row.maxAttempts,
    });
    if ('error' in cleaned) throw new BadRequestException(cleaned.error);
    Object.assign(row, cleaned.plan);
    return this.view(await this.exams.save(row));
  }

  /** One exam, pupil by pupil, and which questions the class found hard. */
  async results(id: number, branchId: number, actor: ScopeActor) {
    const row = await this.exams.findOne({ where: { id, branchId } });
    if (!row) throw new NotFoundException('That exam is not on this school.');
    const reach = await this.reachSvc.resolve(branchId, actor);
    this.assertReaches(reach, row.classCode);
    const [roster, sat, begun, questions] = await Promise.all([
      this.roster(branchId),
      this.attempts.find({
        where: { examId: id },
        order: { submittedAt: 'ASC' },
      }),
      this.starts.find({ where: { examId: id }, order: { tryNo: 'ASC' } }),
      this.bank.listForStaff(Number(row.resourceId)),
    ]);
    const now = new Date();
    const pupils = (roster.get(row.classCode)?.pupils ?? []).map((p) => {
      const mine = sat.filter((a) => Number(a.folioId) === p.folioId);
      const best = mine.reduce<SchoolQuizAttempt | null>(betterSitting, null);
      const opened = begun.filter((s) => Number(s.folioId) === p.folioId);
      const loose = opened.filter((s) => s.attemptId == null);
      const sitting = loose.some(
        (s) => now.getTime() <= sittingDeadline(row, s.startedAt).getTime(),
      );
      return {
        folioId: p.folioId,
        name: p.name,
        status: best
          ? 'DONE'
          : sitting
            ? 'SITTING'
            : opened.length
              ? 'NOT_HANDED_IN'
              : 'NOT_STARTED',
        tries: opened.length,
        score: best?.score ?? null,
        total: best?.total ?? null,
        percent: best ? percentOf(best.score, best.total) : null,
        at: best?.submittedAt ?? null,
        takenBy: best?.takenBy ?? null,
        best,
      };
    });
    const done = pupils.filter((p) => p.best);
    const perQuestion = questions.questions
      .map((q) => ({
        id: Number(q.id),
        prompt: q.prompt,
        right: done.filter(
          (p) => p.best?.answers?.[String(q.id)] === q.correctIndex,
        ).length,
        sat: done.length,
      }))
      .sort((a, b) => a.right - b.right);
    return {
      exam: {
        ...this.view(row, now),
        classLabel: roster.get(row.classCode)?.label ?? row.classCode,
      },
      summary: {
        pupils: pupils.length,
        sat: done.length,
        average: done.length
          ? Math.round(
              done.reduce((n, p) => n + (p.percent ?? 0), 0) / done.length,
            )
          : null,
      },
      pupils: pupils.map(({ best: _best, ...p }) => p),
      questions: done.length ? perQuestion : [],
    };
  }

  /**
   * Hand an exam's marks to the Marks sheet, as one paper of the term the
   * teacher names. It goes through the Marks sheet's own door as the person
   * asking — the same rules on who may mark which class, and a draft the
   * office still approves. Each pupil's best paper counts; a pupil who did
   * not hand one in is left without a mark, not given a zero.
   */
  async toMarks(
    id: number,
    branchId: number,
    actor: ScopeActor,
    body: Record<string, unknown>,
  ) {
    const row = await this.exams.findOne({ where: { id, branchId } });
    if (!row) throw new NotFoundException('That exam is not on this school.');
    const reach = await this.reachSvc.resolve(branchId, actor);
    this.assertReaches(reach, row.classCode);
    const term = text(body?.term);
    const assessment = text(body?.assessment);
    if (!term) throw new BadRequestException('Choose the term.');
    if (!assessment)
      throw new BadRequestException('Name the paper, for example "Quiz 1".');
    const sat = await this.attempts.find({ where: { examId: id } });
    const best = new Map<number, SchoolQuizAttempt>();
    for (const a of sat)
      best.set(
        Number(a.folioId),
        betterSitting(best.get(Number(a.folioId)) ?? null, a),
      );
    if (!best.size)
      throw new BadRequestException(
        'Nobody has handed this exam in yet, so there are no marks to send.',
      );
    const total = [...best.values()][0].total || 1;
    const outOf =
      body?.outOf === undefined || body?.outOf === null || body?.outOf === ''
        ? total
        : Number(body.outOf);
    if (!(outOf >= 1 && outOf <= 1000))
      throw new BadRequestException('"Out of" is a number from 1 to 1000.');
    const roster = await this.roster(branchId);
    const live = new Set(
      (roster.get(row.classCode)?.pupils ?? []).map((p) => p.folioId),
    );
    const entries = [...best.entries()]
      .filter(([folioId]) => live.has(folioId))
      .map(([folioId, a]) => ({
        folioId,
        // Scaled to the paper's "out of", to one decimal place.
        score: Math.round((a.score / (a.total || 1)) * outOf * 10) / 10,
      }));
    if (!entries.length)
      throw new BadRequestException(
        'The students who sat this exam are no longer in the class.',
      );
    const saved = await this.marks.save(
      {
        branchId,
        term,
        subject: row.subject,
        assessment,
        outOf,
        entries,
      },
      actor,
    );
    return { ...saved, sent: entries.length };
  }

  /** A class's practice on one quiz: who has tried it, how often, and their best. */
  async practiceResults(
    branchId: number,
    actor: ScopeActor,
    resourceId: number,
    classCodeRaw: unknown,
  ) {
    const classCode = fold(classCodeRaw);
    if (!classCode) throw new BadRequestException('Choose the class.');
    const reach = await this.reachSvc.resolve(branchId, actor);
    this.assertReaches(reach, classCode);
    const [roster, sat] = await Promise.all([
      this.roster(branchId),
      this.attempts.find({
        where: { branchId, resourceId, examId: IsNull() },
        order: { submittedAt: 'ASC' },
      }),
    ]);
    const pupils = (roster.get(classCode)?.pupils ?? []).map((p) => {
      const mine = sat.filter((a) => Number(a.folioId) === p.folioId);
      const best = mine.reduce<SchoolQuizAttempt | null>(betterSitting, null);
      const last = mine[mine.length - 1] ?? null;
      return {
        folioId: p.folioId,
        name: p.name,
        tries: mine.length,
        score: best?.score ?? null,
        total: best?.total ?? null,
        percent: best ? percentOf(best.score, best.total) : null,
        lastAt: last?.submittedAt ?? null,
      };
    });
    const done = pupils.filter((p) => p.tries > 0);
    return {
      resourceId,
      classCode,
      classLabel: roster.get(classCode)?.label ?? classCode,
      summary: {
        pupils: pupils.length,
        sat: done.length,
        average: done.length
          ? Math.round(
              done.reduce((n, p) => n + (p.percent ?? 0), 0) / done.length,
            )
          : null,
      },
      pupils,
    };
  }

  // ── the pupil's side ─────────────────────────────────────────────────────

  private async classOf(taker: { branchId: number; folioId: number }) {
    const row = await this.carts.findOne({
      where: { id: taker.folioId, branchId: taker.branchId },
    });
    return row ? fold(pupilOf(row).classCode) : '';
  }

  private async examsForClass(branchId: number, classCode: string) {
    if (!classCode) return [];
    const since = new Date(Date.now() - EXAM_LIST_DAYS * 86_400_000);
    return this.exams.find({
      where: {
        branchId,
        classCode,
        isActive: true,
        closesAt: MoreThanOrEqual(since),
      },
      order: { opensAt: 'ASC', id: 'ASC' },
    });
  }

  /** The exams set for this pupil's class, with how they stand on each. */
  async listForPupil(taker: { branchId: number; folioId: number }) {
    const rows = await this.examsForClass(
      taker.branchId,
      await this.classOf(taker),
    );
    if (!rows.length) return { items: [], now: new Date() };
    const ids = rows.map((r) => Number(r.id));
    const [sat, begun] = await Promise.all([
      this.attempts.find({
        where: { examId: In(ids), folioId: taker.folioId },
      }),
      this.starts.find({ where: { examId: In(ids), folioId: taker.folioId } }),
    ]);
    const now = new Date();
    return {
      now,
      items: rows.map((r) => {
        const mine = sat.filter((a) => Number(a.examId) === Number(r.id));
        const best = mine.reduce<SchoolQuizAttempt | null>(betterSitting, null);
        const opened = begun.filter((s) => Number(s.examId) === Number(r.id));
        const inProgress = opened.some(
          (s) =>
            s.attemptId == null &&
            now.getTime() <= sittingDeadline(r, s.startedAt).getTime(),
        );
        return {
          ...this.view(r, now),
          triesUsed: opened.length,
          inProgress,
          result: best
            ? {
                score: best.score,
                total: best.total,
                percent: percentOf(best.score, best.total),
              }
            : null,
        };
      }),
    };
  }

  /**
   * The quizzes this pupil may not practise just now: the ones set as an
   * exam for their class that has not closed. Practice shows the right
   * answers; the exam would be sat with them in hand.
   */
  async lockedForPractice(taker: { branchId: number; folioId: number }) {
    const rows = await this.examsForClass(
      taker.branchId,
      await this.classOf(taker),
    );
    const now = new Date();
    return new Set(
      rows
        .filter((r) => ['UPCOMING', 'OPEN'].includes(examState(r, now)))
        .map((r) => Number(r.resourceId)),
    );
  }

  async assertPracticeOpen(
    taker: { branchId: number; folioId: number },
    resourceId: number,
  ) {
    if ((await this.lockedForPractice(taker)).has(Number(resourceId)))
      throw new ConflictException({
        code: 'QUIZ_SET_AS_EXAM',
        message:
          'Your teacher has set this quiz as an exam. Practice opens again when the exam has closed.',
      });
  }

  private async examFor(
    taker: { branchId: number; folioId: number },
    examId: number,
  ) {
    const row = await this.exams.findOne({
      where: { id: examId, branchId: taker.branchId, isActive: true },
    });
    if (!row || row.classCode !== (await this.classOf(taker)))
      throw new NotFoundException({
        code: 'EXAM_NOT_FOUND',
        message: 'That exam is not set for this class.',
      });
    return row;
  }

  /** Open the paper: start the clock, or carry on a sitting already begun. */
  async start(taker: QuizTaker, examId: number) {
    const exam = await this.examFor(taker, examId);
    const now = new Date();
    const state = examState(exam, now);
    if (state === 'UPCOMING')
      throw new ConflictException({
        code: 'EXAM_NOT_OPEN',
        message: 'This exam has not opened yet.',
      });
    if (state !== 'OPEN')
      throw new ConflictException({
        code: 'EXAM_CLOSED',
        message: 'This exam has closed.',
      });
    const { bank, rows } = await this.quizzes.readyBank(
      Number(exam.resourceId),
    );
    const opened = await this.starts.find({
      where: { examId, folioId: taker.folioId },
      order: { tryNo: 'ASC' },
    });
    let sitting =
      opened.find(
        (s) =>
          s.attemptId == null &&
          now.getTime() <= sittingDeadline(exam, s.startedAt).getTime(),
      ) ?? null;
    if (!sitting) {
      if (opened.length >= exam.maxAttempts)
        throw new ConflictException({
          code: 'EXAM_NO_TRIES_LEFT',
          message:
            exam.maxAttempts === 1
              ? 'You have already sat this exam.'
              : `You have used all ${exam.maxAttempts} tries at this exam.`,
        });
      try {
        sitting = await this.starts.save(
          this.starts.create({
            examId,
            branchId: taker.branchId,
            folioId: taker.folioId,
            tryNo: opened.length + 1,
            seed: Math.floor(Math.random() * 2 ** 31),
            takenBy: taker.takenBy,
            attemptId: null,
          }),
        );
      } catch {
        // Two taps at once: the other one made this try — carry on with it.
        sitting = await this.starts.findOne({
          where: {
            examId,
            folioId: taker.folioId,
            tryNo: opened.length + 1,
          },
        });
        if (!sitting)
          throw new ConflictException({
            code: 'EXAM_START_FAILED',
            message: 'The paper could not be opened. Try again.',
          });
      }
      sitting.startedAt = sitting.startedAt ?? now;
    }
    return {
      examId: Number(exam.id),
      resourceId: Number(bank.id),
      subject: bank.subject,
      title: bank.title,
      seed: sitting.seed,
      tryNo: sitting.tryNo,
      maxAttempts: exam.maxAttempts,
      minutes: exam.minutes ?? null,
      startedAt: sitting.startedAt,
      deadline: sittingDeadline(exam, sitting.startedAt),
      now,
      questions: rows.map((r) => ({
        id: Number(r.id),
        prompt: r.prompt,
        options: shownOrder(sitting.seed, Number(r.id), r.options.length).map(
          (i) => r.options[i],
        ),
      })),
    };
  }

  private handedIn(exam: SchoolQuizExam, a: SchoolQuizAttempt) {
    return {
      examId: Number(exam.id),
      attemptId: Number(a.id),
      title: exam.title,
      score: a.score,
      total: a.total,
      percent: percentOf(a.score, a.total),
      // The right answers stay with the school until nobody can still sit it.
      review: null,
      reviewAt: exam.closesAt,
    };
  }

  /** Hand the paper in. Marked at once; the answers are shown when the exam has closed. */
  async submit(
    taker: QuizTaker,
    examId: number,
    body: { answers?: Record<string, unknown> | null },
  ) {
    const exam = await this.examFor(taker, examId);
    const opened = await this.starts.find({
      where: { examId, folioId: taker.folioId },
      order: { tryNo: 'DESC' },
    });
    const sitting = opened.find((s) => s.attemptId == null) ?? null;
    if (!sitting) {
      // Handed in already and the answer never reached the phone: say it again.
      const last = opened[0];
      const kept = last?.attemptId
        ? await this.attempts.findOne({ where: { id: Number(last.attemptId) } })
        : null;
      if (kept) return this.handedIn(exam, kept);
      throw new ConflictException({
        code: 'EXAM_NOT_STARTED',
        message: 'Open the exam paper first.',
      });
    }
    const deadline = sittingDeadline(exam, sitting.startedAt).getTime();
    if (Date.now() > deadline + HAND_IN_GRACE_MS)
      throw new ConflictException({
        code: 'EXAM_TIME_OVER',
        message:
          'The time for this paper is over, so it was not taken. Tell your teacher.',
      });
    const { rows } = await this.quizzes.readyBank(Number(exam.resourceId));
    const marked = markSitting(
      rows.map((r) => ({
        id: Number(r.id),
        prompt: r.prompt,
        options: r.options,
        correctIndex: r.correctIndex,
      })),
      sitting.seed,
      body?.answers ?? null,
    );
    const saved = await this.attempts.save(
      this.attempts.create({
        resourceId: Number(exam.resourceId),
        branchId: taker.branchId,
        folioId: taker.folioId,
        examId,
        answers: marked.answers,
        score: marked.score,
        total: marked.total,
        takenBy: taker.takenBy,
      }),
    );
    sitting.attemptId = Number(saved.id);
    await this.starts.save(sitting);
    return this.handedIn(exam, saved);
  }

  /** After the exam has closed: the pupil's best paper, question by question. */
  async review(taker: { branchId: number; folioId: number }, examId: number) {
    const exam = await this.examFor(taker, examId);
    if (examState(exam) !== 'CLOSED')
      throw new ConflictException({
        code: 'EXAM_STILL_OPEN',
        message: 'The answers are shown when the exam has closed.',
      });
    const sat = await this.attempts.find({
      where: { examId, folioId: taker.folioId },
      order: { submittedAt: 'ASC' },
    });
    const best = sat.reduce<SchoolQuizAttempt | null>(betterSitting, null);
    if (!best)
      throw new NotFoundException({
        code: 'EXAM_NOT_SAT',
        message: 'This exam was not sat.',
      });
    const { rows } = await this.quizzes.readyBank(Number(exam.resourceId));
    return {
      ...this.handedIn(exam, best),
      reviewAt: null,
      review: rows.map((r) => {
        const chosen = best.answers?.[String(r.id)] ?? null;
        return {
          id: Number(r.id),
          prompt: r.prompt,
          options: r.options,
          chosen,
          correct: Number(r.correctIndex),
          right: chosen != null && chosen === r.correctIndex,
        };
      }),
    };
  }
}
