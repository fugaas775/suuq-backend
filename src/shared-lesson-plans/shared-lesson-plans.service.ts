import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { IsNull, MoreThan, Repository } from 'typeorm';
import {
  ListSharedLessonPlansDto,
  ShareLessonPlanDto,
} from './dto/share-lesson-plan.dto';
import {
  SharedLesson,
  SharedLessonPlan,
} from './entities/shared-lesson-plan.entity';

/** A phone may share this many class-weeks in 24 hours. */
export const SHARES_PER_DAY = 12;
/** This many different people reporting a plan hides it until looked at. */
export const REPORTS_TO_HIDE = 3;
export const PAGE_SIZE = 24;

const DAY_MS = 86_400_000;

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** One line of plain text: no control characters, trimmed, capped. */
function line(value: unknown, max: number): string {
  return (
    String(value ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  );
}

/** Several lines of plain text: line breaks kept, other control characters dropped. */
function block(value: unknown, max: number): string {
  return (
    String(value ?? '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, max)
  );
}

function isMonday(day: string): boolean {
  const d = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.getUTCDay() === 1;
}

export interface SharedPlanSummary {
  id: number;
  grade: string;
  subjectLabel: string;
  weekFrom: string;
  school: string;
  district: string | null;
  teacherName: string | null;
  lang: string;
  lessonCount: number;
  editedCount: number;
  topics: string[];
  createdAt: Date;
}

@Injectable()
export class SharedLessonPlansService {
  constructor(
    @InjectRepository(SharedLessonPlan)
    private readonly plans: Repository<SharedLessonPlan>,
  ) {}

  private summary(plan: SharedLessonPlan): SharedPlanSummary {
    return {
      id: plan.id,
      grade: plan.grade,
      subjectLabel: plan.subjectLabel,
      weekFrom: plan.weekFrom,
      school: plan.school,
      district: plan.district,
      teacherName: plan.teacherName,
      lang: plan.lang,
      lessonCount: plan.lessonCount,
      editedCount: plan.editedCount,
      topics: (plan.lessons || []).map((l) => l.topic).filter(Boolean),
      createdAt: plan.createdAt,
    };
  }

  /**
   * Shares one class's week. Sharing the same class and week again from the
   * same phone replaces what was there, so correcting a plan never leaves
   * two copies.
   */
  async share(dto: ShareLessonPlanDto, now = new Date()) {
    if (!isMonday(dto.weekFrom)) {
      throw new BadRequestException('The week must start on a Monday.');
    }
    const weekStart = new Date(`${dto.weekFrom}T00:00:00Z`).getTime();
    if (Math.abs(weekStart - now.getTime()) > 120 * DAY_MS) {
      throw new BadRequestException('That week is too far from today.');
    }
    const school = line(dto.school, 120);
    if (school.length < 2) {
      throw new BadRequestException('Write the school name.');
    }
    const lessons: SharedLesson[] = dto.lessons
      .map((l) => ({
        day: l.day,
        topic: line(l.topic, 240),
        objectives: block(l.objectives, 2000),
        activities: block(l.activities, 5000),
        materials: block(l.materials, 1200),
        assessment: block(l.assessment, 1600),
        edited: l.edited === true,
      }))
      .filter((l) => l.topic || l.objectives || l.activities);
    if (!lessons.length) {
      throw new BadRequestException(
        'There is nothing to share yet: fill in the lessons first.',
      );
    }
    for (const l of lessons) {
      const at = new Date(`${l.day}T00:00:00Z`).getTime();
      if (!(at >= weekStart && at < weekStart + 7 * DAY_MS)) {
        throw new BadRequestException('A lesson is outside its week.');
      }
    }

    const ownerToken = randomBytes(24).toString('hex');
    const fields = {
      grade: dto.grade,
      subjectKey: line(dto.subjectKey, 80),
      subjectLabel: line(dto.subjectLabel, 80),
      bookId: line(dto.bookId, 40) || null,
      weekFrom: dto.weekFrom,
      school,
      district: line(dto.district, 80) || null,
      teacherName: line(dto.teacherName, 80) || null,
      lang: dto.lang === 'en' ? 'en' : 'so',
      lessons,
      lessonCount: lessons.length,
      editedCount: lessons.filter((l) => l.edited).length,
      clientId: dto.clientId,
      ownerKey: sha(ownerToken),
    };

    const mine = await this.plans.findOne({
      where: {
        clientId: dto.clientId,
        grade: fields.grade,
        subjectKey: fields.subjectKey,
        weekFrom: fields.weekFrom,
      },
    });
    if (mine) {
      // A plan a moderator hid stays hidden: sharing again is not an appeal.
      await this.plans.update(mine.id, fields);
      return { id: mine.id, ownerToken, replaced: true };
    }

    const recent = await this.plans.count({
      where: {
        clientId: dto.clientId,
        createdAt: MoreThan(new Date(now.getTime() - DAY_MS)),
      },
    });
    if (recent >= SHARES_PER_DAY) {
      throw new HttpException(
        'You have shared many plans today. Try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const saved = await this.plans.save(this.plans.create(fields));
    return { id: saved.id, ownerToken, replaced: false };
  }

  async list(query: ListSharedLessonPlansDto) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const qb = this.plans.createQueryBuilder('p').where('p."hiddenAt" IS NULL');
    if (query.grade) qb.andWhere('p.grade = :grade', { grade: query.grade });
    if (query.subject) {
      qb.andWhere('p."subjectLabel" = :subject', { subject: query.subject });
    }
    if (query.week) qb.andWhere('p."weekFrom" = :week', { week: query.week });
    const [rows, total] = await qb
      .orderBy('p."weekFrom"', 'DESC')
      .addOrderBy('p."createdAt"', 'DESC')
      .skip((page - 1) * PAGE_SIZE)
      .take(PAGE_SIZE)
      .getManyAndCount();

    const totals = await this.plans
      .createQueryBuilder('p')
      .select('COUNT(*)', 'plans')
      .addSelect('COUNT(DISTINCT lower(p.school))', 'schools')
      .where('p."hiddenAt" IS NULL')
      .getRawOne<{ plans: string; schools: string }>();
    const subjects = await this.plans
      .createQueryBuilder('p')
      .select('p.grade', 'grade')
      .addSelect('p."subjectLabel"', 'subject')
      .addSelect('COUNT(*)', 'plans')
      .where('p."hiddenAt" IS NULL')
      .groupBy('p.grade')
      .addGroupBy('p."subjectLabel"')
      .getRawMany<{ grade: string; subject: string; plans: string }>();

    return {
      items: rows.map((r) => this.summary(r)),
      page,
      pageSize: PAGE_SIZE,
      total,
      totals: {
        plans: Number(totals?.plans || 0),
        schools: Number(totals?.schools || 0),
      },
      subjects: subjects.map((s) => ({
        grade: s.grade,
        subject: s.subject,
        plans: Number(s.plans),
      })),
    };
  }

  async get(id: number) {
    const plan = await this.plans.findOne({
      where: { id, hiddenAt: IsNull() },
    });
    if (!plan) throw new NotFoundException('That plan is not here any more.');
    return { ...this.summary(plan), lessons: plan.lessons };
  }

  /** The teacher who shared it takes it down: gone for good. */
  async remove(id: number, ownerToken: string) {
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) return { removed: true };
    if (plan.ownerKey !== sha(ownerToken)) {
      throw new ForbiddenException(
        'Only the teacher who shared it can remove it.',
      );
    }
    await this.plans.delete(id);
    return { removed: true };
  }

  /** One person counts once; enough different people hide it by itself. */
  async report(id: number, reporter: string) {
    const plan = await this.plans.findOne({
      where: { id, hiddenAt: IsNull() },
    });
    if (!plan) return { reported: true };
    const who = sha(`shared-lesson-plan-report:${reporter}`).slice(0, 24);
    const reporters = Array.isArray(plan.reporters) ? plan.reporters : [];
    if (!reporters.includes(who)) {
      const next = [...reporters, who].slice(-50);
      const hide = next.length >= REPORTS_TO_HIDE;
      await this.plans.update(id, {
        reporters: next,
        reportCount: next.length,
        ...(hide ? { hiddenAt: new Date(), hiddenReason: 'reports' } : {}),
      });
    }
    return { reported: true };
  }

  /* ── The owner's switch ─────────────────────────────────────────────── */

  private assertModerator(key: string) {
    const expected = process.env.SHARED_LESSON_PLANS_MOD_KEY || '';
    const a = Buffer.from(sha(String(key || '')));
    const b = Buffer.from(sha(expected));
    // Unset on the server means there is no moderator: say nothing is here.
    if (expected.length < 16 || !timingSafeEqual(a, b)) {
      throw new NotFoundException();
    }
  }

  /** Everything reported or hidden, newest first. */
  async moderationList(key: string) {
    this.assertModerator(key);
    const rows = await this.plans
      .createQueryBuilder('p')
      .where('p."hiddenAt" IS NOT NULL OR p."reportCount" > 0')
      .orderBy('p."createdAt"', 'DESC')
      .take(200)
      .getMany();
    return {
      items: rows.map((r) => ({
        ...this.summary(r),
        lessons: r.lessons,
        reportCount: r.reportCount,
        hidden: Boolean(r.hiddenAt),
        hiddenReason: r.hiddenReason,
      })),
    };
  }

  async moderate(id: number, key: string, hidden: boolean) {
    this.assertModerator(key);
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('That plan is not here any more.');
    await this.plans.update(
      id,
      hidden
        ? { hiddenAt: new Date(), hiddenReason: 'moderator' }
        : // Shown again by a person: the old reports are answered.
          { hiddenAt: null, hiddenReason: null, reporters: [], reportCount: 0 },
    );
    return { id, hidden };
  }
}
