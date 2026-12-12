import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BranchEmployee } from '../payroll/entities/branch-employee.entity';
import { SchoolClass } from './entities/school-class.entity';
import { SchoolTimetable } from './entities/school-timetable.entity';
import { ScopeActor } from './school-class-scope.service';
import { SchoolStaffWarningService } from './school-staff-warning.service';
import {
  FeedbackSlot,
  examResults,
  openSchoolDays,
  teacherFacts,
} from './school-teacher-feedback.policy';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SPAN_DAYS = 124;
const text = (v: unknown) => String(v ?? '').trim();
const fold = (v: unknown) => text(v).toLowerCase();

type NoteRow = {
  id: number | string;
  employeeId: number | string;
  employeeName: string | null;
  body: string;
  reply: string | null;
  repliedByName: string | null;
  repliedAt: string | Date | null;
  createdAt: string | Date;
};

type StatusCount = {
  ref: string;
  status: string;
  n: string | number;
  day?: string;
};

/** One person's marks by status: how many days (or lessons) of each. */
function tally(rows: StatusCount[], employeeId: number) {
  const out = { marked: 0, present: 0, late: 0, absent: 0, excused: 0 };
  for (const r of rows) {
    if (String(r.ref) !== String(employeeId)) continue;
    const n = Number(r.n) || 0;
    out.marked += n;
    const key = String(r.status).toLowerCase();
    if (
      key === 'present' ||
      key === 'late' ||
      key === 'absent' ||
      key === 'excused'
    )
      out[key] += n;
  }
  return out;
}

/** Today on the school's wall calendar (EAT). */
const eatToday = () =>
  new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Teacher feedback — see the policy file for what is read and why.
 *
 * The heads (the people who decide leave and give warnings) read every
 * teacher's; a teacher reads their own with `mine`. The figures are the same
 * either way.
 */
@Injectable()
export class SchoolTeacherFeedbackService {
  constructor(
    @InjectRepository(SchoolTimetable)
    private readonly timetables: Repository<SchoolTimetable>,
    @InjectRepository(SchoolClass)
    private readonly classes: Repository<SchoolClass>,
    @InjectRepository(BranchEmployee)
    private readonly employees: Repository<BranchEmployee>,
    private readonly warnings: SchoolStaffWarningService,
  ) {}

  private window(from?: string, to?: string) {
    const today = eatToday();
    const end = DAY_RE.test(text(to)) && text(to) < today ? text(to) : today;
    const start = DAY_RE.test(text(from)) ? text(from) : null;
    if (!start) throw new BadRequestException('Say which day to read from.');
    if (start > end)
      throw new BadRequestException('The window ends before it starts.');
    const span =
      (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) /
      86_400_000;
    if (span > MAX_SPAN_DAYS)
      throw new BadRequestException('Read at most four months at a time.');
    return { from: start, to: end };
  }

  async read(
    query: { branchId: number; from?: string; to?: string; mine?: string },
    actor: ScopeActor,
  ) {
    const branchId = Number(query.branchId);
    const { from, to } = this.window(query.from, query.to);
    const who = await this.warnings.who(branchId, actor);
    const mine = String(query.mine ?? '') === '1';
    if (!mine && !who.head) {
      throw new ForbiddenException({
        code: 'SCHOOL_FEEDBACK_NOT_HEAD',
        message:
          'Only the Director, the Deputy Director, a manager or the owner reads every teacher’s feedback.',
      });
    }
    const empty = {
      from,
      to,
      openDays: 0,
      exam: { term: null as string | null, assessment: null as string | null },
      teachers: [] as Array<
        ReturnType<typeof teacherFacts> & {
          attendance: ReturnType<typeof tally>;
          lessons: ReturnType<typeof tally>;
        }
      >,
    };
    if (mine && !who.employee) return empty;

    // Typed on the way out: `manager.query` answers `any`, and a lint pass
    // that strips a cast from it leaves every row below `unknown`.
    const q = async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      const rows: T[] = await this.timetables.manager.query(sql, params);
      return rows;
    };

    const [
      staff,
      registry,
      timetable,
      takenRows,
      planRows,
      folios,
      watchRows,
      dayRows,
      lessonRows,
    ] = await Promise.all([
      this.employees.find({ where: { branchId } }),
      this.classes.find({ where: { branchId } }),
      this.timetables.findOne({ where: { branchId } }),
      // The pupils' registers: one row per class per day it was taken.
      q<{ day: string; classCode: string }>(
        `SELECT DISTINCT a."attendanceDate"::text AS day, LOWER(TRIM(a."classCode")) AS "classCode"
             FROM pos_branch_attendance a
            WHERE a."branchId" = $1 AND a."subjectType" = 'STUDENT'
              AND a."attendanceDate" BETWEEN $2::date AND $3::date
              AND COALESCE(a."classCode", '') <> ''`,
        [branchId, from, to],
      ),
      q<{
        employeeId: number;
        day: string;
        period: string;
        classCode: string;
      }>(
        `SELECT p."employeeId", p."lessonDate"::text AS day, UPPER(p."periodCode") AS period, LOWER(TRIM(p."classCode")) AS "classCode"
             FROM pos_school_lesson_plans p
            WHERE p."branchId" = $1 AND p."lessonDate" BETWEEN $2::date AND $3::date`,
        [branchId, from, to],
      ),
      // Live pupils only — the same count the class registry keeps.
      q<{ classCode: string; record: unknown }>(
        `SELECT c."cartSnapshot"->>'hotelRoomNumber' AS "classCode", c."cartSnapshot"->'schoolAcademicRecord' AS record
             FROM pos_suspended_carts c
            WHERE c."branchId" = $1 AND c.status = 'SUSPENDED'
              AND COALESCE(c."cartSnapshot"->>'paid', '') <> 'voided'
              AND COALESCE(c."cartSnapshot"->>'hotelRoomNumber', '') <> ''
              AND UPPER(COALESCE(c."cartSnapshot"->>'schoolStatus', '')) <> 'INACTIVE'`,
        [branchId],
      ),
      q<{ userId: number; n: string }>(
        `SELECT w."userId", COUNT(*) AS n
             FROM pos_school_video_watches w
            WHERE w."branchId" = $1 AND w."watchedAt" >= $2::date AND w."watchedAt" < ($3::date + 1)
            GROUP BY w."userId"`,
        [branchId, from, to],
      ).catch(() => [] as Array<{ userId: number; n: string }>),
      // Their OWN attendance — the staff day register and the lesson
      // register — so the report a teacher reads is whole (2026-12-13).
      q<StatusCount>(
        `SELECT a."subjectRef" AS ref, a.status, a."attendanceDate"::text AS day, COUNT(*) AS n
             FROM pos_branch_attendance a
            WHERE a."branchId" = $1 AND a."subjectType" = 'STAFF'
              AND a."attendanceDate" BETWEEN $2::date AND $3::date
            GROUP BY 1, 2, 3`,
        [branchId, from, to],
      ),
      q<StatusCount>(
        `SELECT l."subjectRef" AS ref, l.status, COUNT(*) AS n
             FROM pos_branch_lesson_attendance l
            WHERE l."branchId" = $1 AND l."subjectType" = 'STAFF'
              AND l."attendanceDate" BETWEEN $2::date AND $3::date
            GROUP BY 1, 2`,
        [branchId, from, to],
      ),
    ]);

    // A class with nobody in it has no register to take and no lesson to plan.
    const occupied = new Set(
      folios.map((f) => fold(f.classCode)).filter(Boolean),
    );
    const lived = registry.filter((c) => occupied.has(fold(c.code)));
    /* Days that are OVER. Today is not: at 08:15 the afternoon shift has
       not taken a register it is not yet due to take, and a lesson at 14:00
       has not been "taught without a plan". */
    const today = eatToday();
    const open = openSchoolDays(
      takenRows.filter((r) => occupied.has(fold(r.classCode))),
      lived.length,
    ).filter((day) => day < today);
    const taken = new Set(
      takenRows.map((r) => `${r.day}|${fold(r.classCode)}`),
    );
    const slots: FeedbackSlot[] = (
      Array.isArray(timetable?.slots) ? timetable.slots : []
    )
      .filter((s) => occupied.has(fold(s.classCode)))
      .map((s) => ({
        day: Number(s.day),
        period: text(s.period),
        classCode: text(s.classCode),
        subject: text(s.subject),
        employeeId: s.employeeId == null ? null : Number(s.employeeId),
      }));
    const exam = examResults(folios);
    const watchedBy = new Map(
      watchRows.map((r) => [Number(r.userId), Number(r.n) || 0]),
    );

    const active = staff.filter(
      (e) => String(e.status).toUpperCase() !== 'INACTIVE',
    );
    const wanted = mine
      ? active.filter((e) => Number(e.id) === Number(who.employee.id))
      : active;
    const teachers = wanted
      .map((e) => {
        const id = Number(e.id);
        const plans = new Set(
          planRows
            .filter((p) => Number(p.employeeId) === id)
            .map((p) => `${p.day}|${p.period}|${fold(p.classCode)}`),
        );
        return {
          attendance: tally(dayRows, id),
          lessons: tally(lessonRows, id),
          ...teacherFacts({
            employee: {
              id,
              fullName: e.fullName,
              jobTitle: e.jobTitle ?? null,
            },
            slots,
            homerooms: lived
              .filter((c) => Number(c.homeroomEmployeeId) === id)
              .map((c) => c.code),
            homeroomSince: Object.fromEntries(
              lived
                .filter((c) => Number(c.homeroomEmployeeId) === id)
                .map((c) => [
                  fold(c.code),
                  String(
                    (c.metadata as { homeroomSince?: unknown } | null)
                      ?.homeroomSince ?? '',
                  ),
                ]),
            ),
            open,
            taken,
            plans,
            exam: exam.cells,
            examSat: exam.cells.length > 0,
            away: new Set<string>(
              dayRows
                .filter(
                  (r) =>
                    String(r.ref) === String(id) &&
                    ['ABSENT', 'EXCUSED'].includes(
                      String(r.status).toUpperCase(),
                    ),
                )
                .map((r) => String(r.day || '').slice(0, 10)),
            ),
            watched:
              e.userId != null ? watchedBy.get(Number(e.userId)) || 0 : 0,
          }),
        };
      })
      // On the heads' board only people the facts say something about: a
      // cleaner with no class, no lesson and no paper has no feedback here.
      .filter(
        (t) =>
          mine ||
          t.registers.length > 0 ||
          t.plans.expected > 0 ||
          t.exam.length > 0,
      );

    return {
      from,
      to,
      openDays: open.length,
      exam: { term: exam.term, assessment: exam.assessment },
      teachers,
    };
  }

  /**
   * A member of staff opened a video lesson. One row per person per video,
   * stamped with the LATEST time they opened it — so a month's count is the
   * videos used that month, and watching one again counts again.
   */
  async videoWatched(
    dto: { branchId: number; videoId: string },
    actor: ScopeActor,
  ) {
    const branchId = Number(dto.branchId);
    const videoId = text(dto.videoId).slice(0, 120);
    const userId = Number(actor?.id);
    if (!videoId || !Number.isFinite(userId) || userId <= 0)
      throw new BadRequestException('Say which video.');
    await this.timetables.manager.query(
      `INSERT INTO pos_school_video_watches ("branchId", "userId", "videoId")
       VALUES ($1, $2, $3)
       ON CONFLICT ("branchId", "userId", "videoId") DO UPDATE SET "watchedAt" = now()`,
      [branchId, userId, videoId],
    );
    return { recorded: true };
  }

  /* ── A teacher's note about their own report, and the office's answer ── */

  private noteView(r: NoteRow) {
    return {
      id: Number(r.id),
      employeeId: Number(r.employeeId),
      employeeName: r.employeeName ?? null,
      body: r.body,
      reply: r.reply ?? null,
      repliedByName: r.repliedByName ?? null,
      repliedAt: r.repliedAt ? new Date(r.repliedAt).toISOString() : null,
      createdAt: new Date(r.createdAt).toISOString(),
    };
  }

  /** The caller's own notes (`mine`), or — for the heads — everybody's. */
  async notes(query: { branchId: number; mine?: string }, actor: ScopeActor) {
    const branchId = Number(query.branchId);
    const who = await this.warnings.who(branchId, actor);
    const mine = String(query.mine ?? '') === '1';
    if (!mine && !who.head) {
      throw new ForbiddenException({
        code: 'SCHOOL_FEEDBACK_NOT_HEAD',
        message:
          'Only the Director, the Deputy Director, a manager or the owner reads every teacher’s notes.',
      });
    }
    if (mine && !who.employee) return { items: [], open: 0 };
    const rows: NoteRow[] = mine
      ? await this.timetables.manager.query(
          `SELECT * FROM pos_school_feedback_notes WHERE "branchId" = $1 AND "employeeId" = $2 ORDER BY "createdAt" DESC LIMIT 50`,
          [branchId, Number(who.employee.id)],
        )
      : await this.timetables.manager.query(
          `SELECT * FROM pos_school_feedback_notes WHERE "branchId" = $1 ORDER BY ("repliedAt" IS NOT NULL), "createdAt" DESC LIMIT 200`,
          [branchId],
        );
    const items = rows.map((r) => this.noteView(r));
    return { items, open: items.filter((n) => !n.repliedAt).length };
  }

  /** Write one. Only somebody on the staff list has a report to write about. */
  async addNote(dto: { branchId: number; body: string }, actor: ScopeActor) {
    const branchId = Number(dto.branchId);
    const body = text(dto.body).slice(0, 2000);
    if (body.length < 3) throw new BadRequestException('Say what is wrong.');
    const who = await this.warnings.who(branchId, actor);
    if (!who.employee) {
      throw new BadRequestException(
        'This login is not linked to a member of staff, so it has no report to write about.',
      );
    }
    const rows: NoteRow[] = await this.timetables.manager.query(
      `INSERT INTO pos_school_feedback_notes ("branchId", "employeeId", "employeeName", "userId", "body")
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [
        branchId,
        Number(who.employee.id),
        who.employee.fullName ?? null,
        who.actorId,
        body,
      ],
    );
    return this.noteView(rows[0]);
  }

  /** The office's answer. Heads only; an answer can be rewritten. */
  async answerNote(
    id: number,
    dto: { branchId: number; reply: string },
    actor: ScopeActor,
  ) {
    const branchId = Number(dto.branchId);
    const reply = text(dto.reply).slice(0, 2000);
    if (reply.length < 2) throw new BadRequestException('Write the answer.');
    const who = await this.warnings.who(branchId, actor);
    if (!who.head) {
      throw new ForbiddenException({
        code: 'SCHOOL_FEEDBACK_NOT_HEAD',
        message:
          'Only the Director, the Deputy Director, a manager or the owner answers a teacher’s note.',
      });
    }
    const rows: NoteRow[] = await this.timetables.manager.query(
      `UPDATE pos_school_feedback_notes SET "reply" = $3, "repliedByName" = $4, "repliedAt" = now()
        WHERE "id" = $1 AND "branchId" = $2 RETURNING *`,
      [Number(id), branchId, reply, who.name || null],
    );
    // node-postgres answers an UPDATE … RETURNING as [rows, count].
    const row =
      (Array.isArray(rows[0])
        ? (rows[0] as unknown as NoteRow[])[0]
        : rows[0]) ?? null;
    if (!row) throw new NotFoundException('No such note.');
    return this.noteView(row);
  }
}
